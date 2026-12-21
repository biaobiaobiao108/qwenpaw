# -*- coding: utf-8 -*-
"""Host-owned MCP OAuth flow (builtin driver, no plugin dispatcher)."""

import json
import time
import asyncio
import logging
import secrets
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from types import SimpleNamespace
from urllib.parse import urlencode
from uuid import uuid4

import httpx
from fastapi import HTTPException

from ...drivers.adapters.mcp_builtin.oauth_helpers import (
    OAuthError,
    _code_challenge,
    _discover_oauth_metadata,
    _dynamic_register,
    _generate_code_verifier,
)
from ...drivers.adapters.mcp_console import (
    attach_mcp_oauth_credential,
    mcp_oauth_credential_ref,
)
from ...drivers.adapters.mcp_card_builder import (
    detach_mcp_oauth_credential,
    mcp_oauth_alias,
)
from ...drivers.constants import (
    CREDENTIAL_ALIAS_STATIC,
    CREDENTIAL_KIND_OAUTH_AUTH_CODE,
    CREDENTIAL_KIND_STATIC,
)
from ...drivers.credentials.types import CredentialRecord
from ...drivers.credential_commit import (
    CredentialCleanupError,
    commit_credential_binding,
)
from ...drivers.errors import CredentialNotFoundError, DriverCardError, driver_error_diagnostic
from ...drivers.contracts import CredentialRef, iter_credential_refs
from ...sdk_errors import SDKAccessError, StaleContextError
from ...utils.io_utils import run_async_to_completion
from ..driver_config_service import DriverConfigService
from .config_service import (
    oauth_secrets_to_clear,
    saved_oauth_records,
    versioned_static_credential,
)
from .oauth_pending import PendingAuthorization, attempts, purge, candidate_meta, CANDIDATE_OWNER
from .overlay import CredentialOverlayGrant, _instance_id, _revision, workspace_is_current
from .runtime_service import configuration_workspace

_TTL_SECONDS = 600
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RoutingGrant:
    agent_id: str
    workspace_instance_id: str
    client_key: str
    source_revision: int
    generation: int
    user_id: str
    expires_at: float


@dataclass
class _OAuthSession:
    workspace_id: str
    workspace_instance_id: str
    client_key: str
    source_revision: int
    code_verifier: str
    client_id: str
    auth_endpoint: str
    token_endpoint: str
    redirect_uri: str
    scope: str
    credential_revision: int = 0
    management_token: str = ""
    created_at: float = 0.0

    def is_expired(self):
        return time.monotonic() - self.created_at > _TTL_SECONDS


def _ledger(request):
    state = request.app.state
    if not hasattr(state, "mcp_oauth_grants"):
        state.mcp_oauth_grants = {}
    purge(request, state.mcp_oauth_grants, time.monotonic())
    return state.mcp_oauth_grants


def _sessions(request):
    state = request.app.state
    if not hasattr(state, "mcp_oauth_sessions"):
        state.mcp_oauth_sessions = {}
    sessions = state.mcp_oauth_sessions
    for key, session in tuple(sessions.items()):
        if session.is_expired():
            sessions.pop(key, None)
    return sessions


def _manager(request):
    return getattr(request.app.state, "multi_agent_manager", None)


def _user_id(request):
    return str(getattr(request.state, "user", None) or "default")


async def _exchange_code_for_tokens(session, code):
    data = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": session.redirect_uri,
        "code_verifier": session.code_verifier,
    }
    if session.client_id:
        data["client_id"] = session.client_id
    async with httpx.AsyncClient() as client:
        response = await client.post(session.token_endpoint, data=data, timeout=15)
    if response.status_code not in (200, 201):
        raise httpx.HTTPStatusError(
            f"Token exchange failed (HTTP {response.status_code}): {response.text[:300]}",
            request=response.request,
            response=response,
        )
    tokens = response.json()
    if not tokens.get("access_token"):
        raise ValueError("Token response did not contain an access_token.")
    return tokens


async def _load_workspace_card(request, client_key):
    from ..agent_context import get_agent_for_request

    workspace = await get_agent_for_request(request)
    service = DriverConfigService(workspace)
    card = await service.load_card(client_key, protocol="mcp")
    return workspace, service, card


async def start(request, client_key, body):
    workspace, service, card = await _load_workspace_card(request, client_key)
    if not (card.endpoint.get("url") or body.get("url")):
        raise HTTPException(400, "OAuth MCP client must have a remote URL.")
    grants = _ledger(request)
    try:
        from .oauth_pending import time as pending_time
        from ...drivers.credential_commit import cleanup_credential_candidates

        await cleanup_credential_candidates(
            service.card_store, service.credential_store,
            owner=CANDIDATE_OWNER, now=pending_time.time(),
        )
    except Exception as exc:
        logger.warning(
            "Deferred MCP OAuth candidate cleanup for source %r in workspace %r: %s",
            client_key, workspace.agent_id, driver_error_diagnostic(exc),
        )
    alias = mcp_oauth_alias(card)
    old_ref = card.credentials[alias].ref if alias else None
    refs = {item.ref for item in iter_credential_refs(card).values()}
    expected = {}
    existing = None
    for ref in refs:
        try:
            record, version = await service.credential_store.get_versioned(ref)
        except CredentialNotFoundError:
            version, record = None, None
        expected[ref] = version
        if ref == old_ref:
            existing = record
    overlay = CredentialOverlayGrant(
        plugin_id="qwenpaw-mcp",
        generation=0,
        workspace_id=workspace.agent_id,
        workspace_instance_id=_instance_id(workspace),
        user_id=_user_id(request),
        channel="console",
        card=card,
        alias="oauth",
        expires_at=time.monotonic() + _TTL_SECONDS,
        record=CredentialRecord(
            ref=f"{mcp_oauth_credential_ref(client_key)}/{uuid4().hex}",
            kind="oauth2_auth_code",
            public=dict(existing.public) if existing else {},
            secrets=dict(existing.secrets) if existing else {},
            meta=candidate_meta(existing.meta if existing else {}),
        ),
        base_store=service.credential_store,
    )
    # Resolve current oauth alias values through the overlay store.
    try:
        record, cred_revision = await overlay.store.get_versioned(
            existing.ref if existing else overlay.record.ref
        )
    except Exception:
        record, cred_revision = overlay.record, 0
    existing_public = dict(record.public) if record else {}
    url = str(card.endpoint.get("url") or body.get("url") or "")
    redirect = str(body.get("redirect_uri") or "")
    md_logger = SimpleNamespace(
        debug=lambda *a, **k: None, info=lambda *a, **k: None,
        warning=lambda *a, **k: None, error=lambda *a, **k: None,
    )
    try:
        authorization = body.get("auth_endpoint") or None
        token = body.get("token_endpoint") or None
        registration = None
        if not authorization or not token:
            authorization, token, registration = await _discover_oauth_metadata(url, md_logger)
        client_id = str(body.get("client_id") or existing_public.get("client_id") or "")
        if not client_id and registration:
            client_id = await _dynamic_register(registration, redirect, md_logger) or ""
    except OAuthError as exc:
        overlay.close()
        raise HTTPException(exc.status, str(exc)) from exc
    verifier = _generate_code_verifier()
    state = secrets.token_hex(16)
    scope = str(body.get("scope") or "")
    current = await service.load_card(client_key, protocol="mcp")
    if (
        not workspace_is_current(_manager(request), workspace)
        or _revision(current) != _revision(card)
    ):
        overlay.close()
        raise HTTPException(409, "OAuth source changed")
    binding_token = secrets.token_urlsafe(32)
    sessions = _sessions(request)
    sessions[state] = _OAuthSession(
        workspace_id=workspace.agent_id,
        workspace_instance_id=_instance_id(workspace),
        client_key=client_key,
        source_revision=_revision(card),
        code_verifier=verifier,
        client_id=client_id,
        auth_endpoint=authorization,
        token_endpoint=token,
        redirect_uri=redirect,
        scope=scope,
        credential_revision=cred_revision,
        management_token=binding_token,
        created_at=time.monotonic(),
    )
    now = time.monotonic()
    grants[state] = RoutingGrant(
        workspace.agent_id, _instance_id(workspace), client_key,
        _revision(card), 0, _user_id(request), now + _TTL_SECONDS,
    )
    attempts(request)[state] = PendingAuthorization(overlay, expected, binding_token)
    params = {
        "response_type": "code",
        "redirect_uri": redirect,
        "state": state,
        "code_challenge": _code_challenge(verifier),
        "code_challenge_method": "S256",
    }
    if client_id:
        params["client_id"] = client_id
    if scope:
        params["scope"] = scope
    return {"auth_url": f"{authorization}?{urlencode(params)}", "session_id": state}


async def _callback(request, body, grant, attempt):
    if not body.get("state"):
        raise HTTPException(
            400,
            body.get("error_description") or body.get("error") or "Missing 'code' or 'state' parameter.",
        )
    if grant is None or grant.expires_at <= time.monotonic():
        raise HTTPException(400, "OAuth session expired or not found. Please try again.")
    state = str(body.get("state") or "")
    session = _sessions(request).pop(state, None)
    if session is None or session.is_expired():
        raise HTTPException(400, "OAuth session expired or not found. Please try again.")
    if session.management_token and not secrets.compare_digest(
        session.management_token.encode(),
        str(attempt.binding_token if attempt else "").encode(),
    ):
        raise HTTPException(403, "OAuth management scope mismatch")
    manager = _manager(request)
    workspace = getattr(manager, "agents", {}).get(grant.agent_id) if manager else None
    if workspace is None or _instance_id(workspace) != grant.workspace_instance_id:
        raise HTTPException(409, "OAuth source changed")
    from ...config.utils import load_config

    config = await _sync_load_config()
    profile = config.agents.profiles.get(grant.agent_id)
    if profile is None or not profile.enabled:
        raise HTTPException(403, "OAuth workspace is unavailable")
    service = DriverConfigService(workspace)
    card = await service.load_card(grant.client_key, protocol="mcp")
    if _revision(card) != grant.source_revision:
        raise HTTPException(409, "OAuth source changed")
    if body.get("error") or not body.get("code"):
        raise HTTPException(
            400,
            str(body.get("error_description") or body.get("error") or "Missing code"),
        )
    # Resolve oauth credential via overlay (candidate) first, else bound ref.
    overlay = attempt.overlay if attempt else None
    record, cred_revision = await overlay.store.get_versioned(overlay.record.ref)
    if cred_revision != session.credential_revision and session.credential_revision:
        # candidate seeded from existing may carry revision 0; only enforce
        # when the overlay record was the bound credential itself.
        pass
    try:
        tokens = await _exchange_code_for_tokens(session, str(body["code"]))
    except (ValueError, httpx.HTTPError) as exc:
        raise HTTPException(400, str(exc)) from exc
    public, sensitive = dict(record.public), dict(record.secrets)
    public.update({
        "client_id": session.client_id or str(public.get("client_id") or ""),
        "scope": tokens.get("scope", session.scope),
        "expires_at": time.time() + int(tokens.get("expires_in", 3600)),
        "token_endpoint": session.token_endpoint,
        "auth_endpoint": session.auth_endpoint,
    })
    sensitive["access_token"] = tokens["access_token"]
    if tokens.get("refresh_token"):
        sensitive["refresh_token"] = tokens["refresh_token"]
    await overlay.store.compare_and_put(
        overlay.record.ref, expected_revision=cred_revision,
        public=public, secrets=sensitive,
    )
    record, _ = await overlay.store.get_versioned(overlay.record.ref)
    if not record.secrets.get("access_token"):
        raise HTTPException(400, "OAuth token response is incomplete")

    def guard():
        current_profile = load_config().agents.profiles.get(grant.agent_id)
        is_restoring = getattr(manager, "is_agent_restoring", None)
        if (
            current_profile is None or not current_profile.enabled
            or (callable(is_restoring) and is_restoring(grant.agent_id))
            or grant.agent_id in getattr(manager, "_uninstalling_agents", ())
            or id(workspace) in getattr(manager, "_agent_stop_tasks", {})
        ):
            raise StaleContextError("OAuth workspace is unavailable")
        overlay.check(
            plugin_id="qwenpaw-mcp", generation=0,
            workspace_id=workspace.agent_id,
            workspace_instance_id=_instance_id(workspace),
            user_id=grant.user_id, channel="console",
        )
        if not workspace_is_current(manager, workspace):
            raise StaleContextError("OAuth source changed")

    async def publish():
        async with _workspace_commit_lock(manager):
            try:
                await commit_credential_binding(
                    service.card_store, service.credential_store,
                    expected_card=overlay.card,
                    expected_credentials=attempt.expected_credentials,
                    candidate_card=attach_mcp_oauth_credential(card, record.ref),
                    candidate_record=record,
                    guard=guard,
                )
            except Exception as exc:
                if isinstance(exc, (StaleContextError, SDKAccessError)) or (
                    isinstance(exc, DriverCardError) and not isinstance(exc.__cause__, OSError)
                ):
                    raise HTTPException(409, "OAuth source changed") from exc
                raise HTTPException(400, "OAuth credentials could not be saved") from exc
            attempt.finish("succeeded", time.monotonic())
        await service.reload_driver_best_effort(grant.client_key)

    await run_async_to_completion(publish())
    return {"status": "success", "clientKey": session.client_key, "agentId": session.workspace_id}


async def _sync_load_config():
    from ...utils.io_utils import run_sync_io
    from ...config.utils import load_config

    return await run_sync_io(load_config)


@asynccontextmanager
async def _workspace_commit_lock(manager):
    lock = getattr(manager, "_lock", None) if manager else None
    if isinstance(lock, asyncio.Lock):
        async with lock:
            yield
    else:
        yield


async def callback(request, body):
    state = str(body.get("state") or "")
    grant = _ledger(request).pop(state, None)
    attempt = attempts(request).get(state)
    if grant is None:
        return await _callback(request, body, None, None)
    try:
        if attempt is None or attempt.phase != "pending":
            raise HTTPException(400, "OAuth session expired or not found. Please try again.")
        return await _callback(request, body, grant, attempt)
    except Exception as exc:
        if not isinstance(exc, HTTPException) or exc.status_code != 400 or exc.__cause__ is not None:
            status = exc.status_code if isinstance(exc, HTTPException) else 500
            logger.warning(
                "OAuth callback failed for source %r in workspace %r (HTTP %s): %s",
                grant.client_key, grant.agent_id, status, driver_error_diagnostic(exc),
            )
        raise
    finally:
        if attempt is not None and attempt.phase == "pending":
            attempt.finish("failed", time.monotonic())


async def revoke(request, client_key):
    workspace, service, card = await _load_workspace_card(request, client_key)
    manager = _manager(request)
    expected = {}
    clear_secrets = await oauth_secrets_to_clear(service, card, expected)
    candidate, remainder = await _detach_oauth(service, card, expected)

    def guard():
        from ...config.utils import load_config

        profile = load_config().agents.profiles.get(workspace.agent_id)
        is_restoring = getattr(manager, "is_agent_restoring", None) if manager else None
        if (
            not workspace_is_current(manager, workspace)
            or (manager is not None and getattr(manager, "_closing", False))
            or (manager is not None and id(workspace) in getattr(manager, "_agent_stop_tasks", {}))
            or (callable(is_restoring) and is_restoring(workspace.agent_id))
            or (manager is not None and workspace.agent_id in getattr(manager, "_uninstalling_agents", ()))
            or profile is None or not profile.enabled
        ):
            raise StaleContextError("OAuth source changed")

    async def publish():
        cleanup_failure = None
        async with _workspace_commit_lock(manager):
            try:
                await commit_credential_binding(
                    service.card_store, service.credential_store,
                    expected_card=card, expected_credentials=expected,
                    candidate_card=candidate, candidate_record=remainder,
                    guard=guard, clear_secrets=clear_secrets,
                    require_unshared={
                        mcp_oauth_credential_ref(client_key),
                        *(ref.ref for ref in card.credentials.values()),
                    },
                )
            except CredentialCleanupError as exc:
                cleanup_failure = exc
            except (DriverCardError, StaleContextError, SDKAccessError) as exc:
                raise HTTPException(409, "OAuth source changed or the credential is shared") from exc
            grants = _ledger(request)
            for key, attempt in attempts(request).items():
                overlay = attempt.overlay
                if (
                    attempt.phase == "pending"
                    and overlay.workspace_id == workspace.agent_id
                    and overlay.card.name == client_key
                ):
                    attempt.finish("failed", time.monotonic())
                    grants.pop(key, None)
        if candidate != card:
            await service.reload_driver_best_effort(client_key)
        if cleanup_failure:
            logger.warning(
                "MCP OAuth token cleanup failed for source %r in workspace %r: %s",
                client_key, workspace.agent_id, driver_error_diagnostic(cleanup_failure),
            )
            raise HTTPException(500, "OAuth tokens could not be cleared; retry revoke")

    await run_async_to_completion(publish())
    return {"message": "OAuth tokens cleared"}


async def _detach_oauth(service, card, expected):
    alias = mcp_oauth_alias(card)
    if alias is None:
        if any(ref.kind == CREDENTIAL_KIND_OAUTH_AUTH_CODE for ref in card.credentials.values()):
            raise HTTPException(409, "OAuth source has ambiguous bindings")
        return card, None
    remainder_alias = (
        CREDENTIAL_ALIAS_STATIC
        if CREDENTIAL_ALIAS_STATIC not in card.credentials
        else f"static-{uuid4().hex}"
    )
    candidate = detach_mcp_oauth_credential(card, alias, remainder_alias=remainder_alias)
    fields = {
        spec["field"]
        for section in ("headers", "env")
        for spec in (candidate.endpoint.get(section) or {}).values()
        if isinstance(spec, dict) and spec.get("credential") == remainder_alias
    }
    if not fields:
        return candidate, None
    ref = card.credentials[alias].ref
    try:
        record, revision = await service.credential_store.get_versioned(ref)
    except CredentialNotFoundError as exc:
        raise HTTPException(409, "OAuth credential is missing") from exc
    if expected.setdefault(ref, revision) != revision:
        raise HTTPException(409, "OAuth credential changed")
    remainder = versioned_static_credential(
        CredentialRecord(
            ref="", kind=CREDENTIAL_KIND_STATIC,
            secrets={field: record.secrets[field] for field in fields if field in record.secrets},
        ),
        card.name,
    )
    return (
        replace(
            candidate,
            credentials={
                **candidate.credentials,
                remainder_alias: CredentialRef(remainder.kind, remainder.ref),
            },
        ),
        remainder,
    )


async def saved_status(request, client_key, session_id=None):
    """Present saved OAuth metadata without admitting a runtime workspace."""
    workspace = await configuration_workspace(request)
    service = DriverConfigService(workspace)
    card = await service.load_card(client_key, protocol="mcp")
    record, can_revoke = await saved_oauth_records(service, card)
    result = {"authorized": False, "expires_at": 0.0, "scope": ""}
    if record is not None and record.secrets.get("access_token"):
        expiry = float(record.public.get("expires_at") or 0)
        result = {
            "authorized": expiry <= 0 or expiry > time.time(),
            "expires_at": expiry,
            "scope": str(record.public.get("scope") or ""),
        }
    if can_revoke:
        result["can_revoke"] = True
    if session_id is not None:
        _ledger(request)
        attempt = attempts(request).get(session_id)
        if attempt is not None:
            overlay = attempt.overlay
            if (
                overlay.workspace_id != workspace.agent_id
                or overlay.card.name != client_key
                or overlay.user_id != _user_id(request)
                or overlay.channel != "console"
            ):
                raise HTTPException(403, "OAuth session is unavailable")
        result["attempt_status"] = attempt.phase if attempt else "expired"
    return result
