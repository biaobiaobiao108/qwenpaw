# -*- coding: utf-8 -*-
"""In-process channel runtime: host proxy <-> driver over queued JSON-RPC.

Replaces the former subprocess worker. The host side (IsolatedChannelProxy)
and the driver side (SharedResponseDriver subclasses under
``app/channels/builtin/<key>/``) keep the exact wire protocol; only the
framed stdio transport is swapped for an in-memory queue pair.
"""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import inspect
import sys
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from ...channel_protocol.errors import RpcClosedError
from ...channel_protocol.models import IdentityParams
from ...channel_protocol.outbound_budget import (
    DEFAULT_SEND_TIMEOUT,
    OUTBOUND_METHODS,
    SEND_RECEIPT_MARGIN,
    validate_send_timeout,
)
from ...channel_protocol.rpc import RpcPeer
from ...channel_protocol.shared import (
    SharedChannelDescriptor,
    validate_channel_contract,
    validate_shared_hello,
)
from ...channel_protocol.shared_worker import ChannelRuntime, DriverContext
from ...shutdown import CHANNEL_SHUTDOWN_SECONDS
from .official_execution_context import validate_private_environment

__all__ = [
    "LaunchSpec",
    "ProcessError",
    "CallUnknown",
    "StopResult",
    "InProcessChannelProcess",
    "load_driver_class",
    "prepare_driver_component",
]


class ProcessError(RuntimeError):
    """Expose a safe reason code without launch data or SDK exceptions."""

    def __init__(self, reason_code: str) -> None:
        self.reason_code = reason_code
        super().__init__(reason_code)


class CallUnknown(ProcessError):
    """A transmitted request may have completed despite a lost reply."""

    def __init__(self, request_id: str, method: str, generation: int) -> None:
        super().__init__("PLATFORM_RESULT_UNKNOWN")
        self.request_id, self.method, self.generation = (
            request_id,
            method,
            generation,
        )


@dataclass(frozen=True)
class StopResult:
    """Cleanup evidence for one in-process driver generation."""

    exited: bool
    returncode: int | None
    forced: bool
    residual: tuple[str, ...] = ()
    acknowledged: bool | None = None


@dataclass(frozen=True)
class LaunchSpec:
    """Explicit trusted code roots and private launch data."""

    python_executable: str
    support_root: Path
    code_root: Path
    descriptor_path: Path
    source_revision: str
    descriptor: SharedChannelDescriptor
    requirements: tuple[str, ...]
    channel_key: str
    instance_id: str
    generation: int
    qwenpaw_version: str
    config: Any = field(repr=False, default=None)
    dependency_paths: tuple[Path, ...] = ()
    enabled: bool = True
    startup_timeout: float = 5.0
    shutdown_timeout: float = CHANNEL_SHUTDOWN_SECONDS
    runtime_identity: Any = None
    restart_limit: int = 0
    restart_backoff: float = 0.1
    plugin_id: str | None = None
    workspace_id: str | None = None
    private_env: Any = field(default_factory=dict, repr=False)
    send_timeout: float = DEFAULT_SEND_TIMEOUT
    sdk_storage_root: Path | None = None
    sdk_media_root: Path | None = None
    sdk_workspace_id: str | None = None
    verify_source_digest: bool = True

    def __post_init__(self):
        validate_send_timeout(self.send_timeout)
        object.__setattr__(
            self,
            "config",
            dict(self.config) if self.config is not None else {},
        )
        object.__setattr__(
            self,
            "private_env",
            validate_private_environment(self.private_env),
        )
        object.__setattr__(
            self,
            "descriptor",
            SharedChannelDescriptor.from_mapping(
                self.descriptor.to_mapping()
            ),
        )
        object.__setattr__(
            self, "requirements", tuple(self.requirements or ())
        )


class _QueueTransport:
    """One end of an in-memory frame queue pair (FramedTransport surface)."""

    def __init__(self, pair: "_QueuePair", *, sending: asyncio.Queue,
                 receiving: asyncio.Queue) -> None:
        self._pair = pair
        self._send_queue = sending
        self._recv_queue = receiving
        self._closed = False

    @property
    def is_closed(self) -> bool:
        return self._closed or self._pair.closed.is_set()

    async def send(
        self,
        message: str,
        *,
        prepare_write=None,
        on_write_succeeded=None,
        on_write_failed=None,
        on_write_deferred=None,
    ) -> None:
        if self.is_closed:
            if on_write_failed is not None:
                on_write_failed()
            raise RpcClosedError("transport is closed")
        try:
            if prepare_write is not None:
                prepared = prepare_write()
                if inspect.isawaitable(prepared):
                    prepared = await prepared
                message = prepared
            await self._send_queue.put(message)
        except BaseException:
            if on_write_failed is not None:
                on_write_failed()
            raise
        if on_write_succeeded is not None:
            done = on_write_succeeded()
            if inspect.isawaitable(done):
                await done

    async def receive(self) -> str:
        if self._closed and self._recv_queue.empty():
            raise RpcClosedError("transport is closed")
        item = await self._recv_queue.get()
        if item is None:
            raise RpcClosedError("transport is closed")
        return item

    async def aclose(self) -> None:
        await self._pair.close()


class _QueuePair:
    def __init__(self) -> None:
        self.closed = asyncio.Event()
        q1: asyncio.Queue = asyncio.Queue()
        q2: asyncio.Queue = asyncio.Queue()
        self.host_end = _QueueTransport(self, sending=q1, receiving=q2)
        self.driver_end = _QueueTransport(self, sending=q2, receiving=q1)

    async def close(self) -> None:
        if self.closed.is_set():
            return
        self.closed.set()
        for end in (self.host_end, self.driver_end):
            end._closed = True
            await end._recv_queue.put(None)
            await end._send_queue.put(None)


def load_driver_class(code_root: Path, entrypoint) -> Any:
    """Import the entrypoint module from a builtin channel directory."""
    root = Path(code_root).resolve()
    module_name = entrypoint.module
    top = module_name.split(".", 1)[0]
    package_dir = root / top
    if not package_dir.is_dir():
        # Builtin layout: the channel directory itself is the package.
        if (root / "__init__.py").is_file():
            package_dir = root
        else:
            raise ProcessError("ENTRYPOINT_INVALID")
    if top not in sys.modules:
        spec = importlib.util.spec_from_file_location(
            top,
            package_dir / "__init__.py",
            submodule_search_locations=[str(package_dir)],
        )
        if spec is None or spec.loader is None:
            raise ProcessError("ENTRYPOINT_INVALID")
        module = importlib.util.module_from_spec(spec)
        sys.modules[top] = module
        spec.loader.exec_module(module)
    module = importlib.import_module(module_name)
    cls = module
    for part in entrypoint.qualname.split("."):
        cls = getattr(cls, part)
    if not inspect.isclass(cls):
        raise ProcessError("ENTRYPOINT_INVALID")
    return cls


def prepare_driver_component(driver_class: Any) -> Any:
    """SDK ChannelDriver subclasses get the host wrapper; shared drivers pass through."""
    from ...channel_protocol.shared_response_driver import (
        SharedResponseDriver,
    )

    if inspect.isclass(driver_class) and issubclass(
        driver_class, SharedResponseDriver
    ):
        return driver_class
    # SDK-style drivers (ChannelDriver base) need the wrapper used by the
    # former worker; builtin channels all use SharedResponseDriver, so an
    # unexpected class here is a hard error rather than a silent pass.
    raise ProcessError("ENTRYPOINT_INVALID")


class InProcessChannelProcess:
    """PluginProcess surface with the driver running in this process."""

    identity_type = IdentityParams
    hello_method = "runner.hello"
    control_prefix = "shared."
    state_key = "platform_state"
    connecting_state = "connecting"
    component_states = {"connecting", "connected", "disconnected", "failed"}
    failed_reason = "PLATFORM_START_FAILED"
    startup_errors: frozenset[str] = frozenset()

    def __init__(self) -> None:
        self._spec: LaunchSpec | None = None
        self._mode = "run"
        self._peer: RpcPeer | None = None
        self._driver_peer: RpcPeer | None = None
        self._pair: _QueuePair | None = None
        self._component: Any = None
        self._component_task: asyncio.Task | None = None
        self._generation = 0
        self._state = "idle"
        self._platform: str | None = None
        self._last_error: str | None = None
        self._restart_enabled = False
        self._ready: asyncio.Future | None = None
        self._pending_methods: list[tuple[str, Any]] = []
        self._pending_notifications: list[tuple[str, Any]] = []
        self._worker_task: asyncio.Task | None = None
        self.dependency_snapshot = None
        self.dependency_observer = None
        self.observed_hello: dict[str, Any] | None = None
        self.last_cleanup: StopResult | None = None

    # -- registration (host side) -------------------------------------
    def register_method(self, name: str, handler: Any) -> None:
        if self._peer is None:
            self._pending_methods.append((name, handler))
            return
        self._peer.register_method(name, handler)

    def register_notification(self, name: str, handler: Any) -> None:
        if self._peer is None:
            self._pending_notifications.append((name, handler))
            return
        self._peer.register_notification(name, handler)

    # -- diagnostics ---------------------------------------------------
    def health_snapshot(self) -> dict[str, Any]:
        return {
            "state": self._state,
            self.state_key: self._platform,
            "pid": None,
            "generation": self._generation,
            "returncode": None,
            "restart_count": 0,
            "last_error": self._last_error,
            "log_bytes": 0,
            "unknown_outcomes": [],
        }

    def endpoint_observation(self) -> dict[str, Any]:
        spec = self._spec
        ready = self._ready
        return {
            **self.health_snapshot(),
            "mode": self._mode,
            "run_id": id(ready) if ready is not None else None,
            "run_requested": self._restart_enabled,
            "channel_key": spec.channel_key if spec else None,
            "instance_id": spec.instance_id if spec else None,
            "source_revision": spec.source_revision if spec else None,
            "enabled": bool(spec and spec.enabled),
            "process_alive": self._component_task is not None
            and not self._component_task.done(),
            "transport_open": bool(
                self._peer is not None and not self._peer.is_closed
            ),
            "ready_confirmed": bool(
                ready is not None
                and ready.done()
                and not ready.cancelled()
                and ready.exception() is None
            ),
            "hello": (
                {
                    key: self.observed_hello.get(key)
                    for key in (
                        "channel_key",
                        "instance_id",
                        "generation",
                        "source_revision",
                        "capabilities",
                    )
                }
                if self.observed_hello is not None
                else None
            ),
        }

    @property
    def exited_before_stop(self) -> bool:
        return (
            self._state == "ready"
            and self._component_task is not None
            and self._component_task.done()
        )

    # -- hello / control (host side) -----------------------------------
    def _identity(self, spec: LaunchSpec) -> IdentityParams:
        return IdentityParams.from_mapping(
            {
                name: getattr(spec, name)
                for name in ("channel_key", "instance_id", "generation")
            }
        )

    async def _hello(self, hello: Any, _request: Any) -> dict[str, bool]:
        spec = self._spec
        assert spec is not None
        validate_shared_hello(
            hello,
            channel_key=spec.channel_key,
            instance_id=spec.instance_id,
            generation=self._generation,
            source_revision=spec.source_revision,
            qwenpaw_version=spec.qwenpaw_version,
            expected_requirements=spec.requirements,
        )
        self.observed_hello = (
            hello.to_mapping() if hasattr(hello, "to_mapping") else dict(hello)
        )
        return {"accepted": True}

    async def _control(self, params: Any, notification: Any) -> None:
        spec = self._spec
        assert spec is not None
        try:
            expected = self._identity(spec).to_mapping()
            received = self.identity_type.from_mapping(
                {name: params.get(name) for name in expected}
            )
            if received.to_mapping() != expected:
                return
        except (ValueError, AttributeError):
            return
        method = notification.method
        if method == self.control_prefix + "ready":
            if self._mode == "run":
                self._platform = self.connecting_state
            if self._ready is not None and not self._ready.done():
                self._ready.set_result(None)
        elif method == self.control_prefix + "state":
            state = params.get(self.state_key)
            if state in self.component_states:
                self._platform = state
                if state == "failed":
                    self._last_error = self.failed_reason
        elif self._ready is not None and not self._ready.done():
            reason = params.get("reason_code")
            self._ready.set_exception(
                ProcessError(
                    reason if reason in self.startup_errors
                    else "WORKER_START_FAILED"
                )
            )

    # -- lifecycle ------------------------------------------------------
    async def start(self, spec: LaunchSpec) -> dict[str, Any]:
        return await self._start(spec, mode="run")

    async def start_management(self, spec: LaunchSpec) -> dict[str, Any]:
        if (
            any(
                not isinstance(v, str) or not v
                for v in (spec.plugin_id, spec.workspace_id)
            )
            or spec.restart_limit != 0
        ):
            raise ProcessError("MANAGEMENT_INVALID_REQUEST")
        return await self._start(spec, mode="manage")

    async def _start(self, spec: LaunchSpec, *, mode: str) -> dict[str, Any]:
        spec = replace(spec, verify_source_digest=False)
        self._spec = spec
        self._mode = mode
        self._generation = spec.generation
        self._restart_enabled = True
        self._state = "starting"
        self._platform = None
        self._last_error = None
        self._ready = asyncio.get_running_loop().create_future()
        pair = _QueuePair()
        self._pair = pair
        runtime = ChannelRuntime()
        identity = self._identity(spec)
        driver_peer = runtime.peer(pair.driver_end)
        self._driver_peer = driver_peer
        host_peer = RpcPeer(pair.host_end)
        self._peer = host_peer
        host_peer.register_method("runner.hello", self._hello)
        host_peer.register_notification("shared.ready", self._control)
        host_peer.register_notification("shared.state", self._control)
        host_peer.register_notification("shared.error", self._control)
        for _name, _handler in self._pending_methods:
            host_peer.register_method(_name, _handler)
        for _name, _handler in self._pending_notifications:
            host_peer.register_notification(_name, _handler)
        self._pending_methods.clear()
        self._pending_notifications.clear()
        await host_peer.start()
        self._worker_task = asyncio.create_task(
            self._run_driver(runtime, spec, identity, driver_peer)
        )
        _ready = self._ready

        def _fail_ready(task: asyncio.Task) -> None:
            if task.cancelled() or _ready is None or _ready.done():
                return
            exc = task.exception()
            if exc is not None and not _ready.done():
                _ready.set_exception(ProcessError("WORKER_START_FAILED"))

        self._worker_task.add_done_callback(_fail_ready)
        try:
            await asyncio.wait_for(self._peer_call_host_start(), timeout=spec.startup_timeout)
        except BaseException:
            self._state = "failed"
            raise
        self._state = "ready"
        return {"accepted": True}

    async def _peer_call_host_start(self) -> None:
        # start() is driven by _run_driver completing the hello handshake;
        # readiness arrives via the shared.ready notification -> _ready.
        if self._ready is not None:
            await self._ready

    async def _run_driver(self, runtime, spec, identity, peer) -> None:
        from ...channel_protocol.runner_host import RunnerProtocolHost
        from ...channel_protocol.outbound_budget import (
            validate_send_timeout,
        )

        stopped = asyncio.Event()
        component = None
        start_task: asyncio.Task | None = None
        self._capabilities = spec.descriptor.capabilities

        async def stop_handler(params: Any, _request: Any) -> Any:
            if type(identity).from_mapping(params) != identity:
                raise ProcessError("IDENTITY_MISMATCH")
            if start_task is not None:
                start_task.cancel()
                await asyncio.gather(start_task, return_exceptions=True)
            if component is not None:
                await component.stop()
            stopped.set()
            return {"stopped": True}

        try:
            peer.register_method("shared.stop", stop_handler)
        except Exception:
            pass
        await peer.start()
        # --- verify (no source digest in-process) ---
        runtime._send_timeout = validate_send_timeout(spec.send_timeout)
        descriptor = spec.descriptor
        validate_channel_contract(
            descriptor.channel_key, descriptor.capabilities
        )
        if descriptor.channel_key != identity.channel_key:
            raise ProcessError("IDENTITY_MISMATCH")
        runtime._capabilities = descriptor.capabilities
        hello = RunnerProtocolHost(
            spec.source_revision,
        ).create_shared_hello(
            channel_key=identity.channel_key,
            instance_id=identity.instance_id,
            generation=identity.generation,
            qwenpaw_version=spec.qwenpaw_version,
            requirements_path=None,
            requirements=spec.requirements,
            capabilities=descriptor.capabilities,
            versions=None,
        )
        accepted = await peer.call(
            "runner.hello",
            hello.to_mapping(),
            timeout=spec.startup_timeout,
        )
        if accepted != {"accepted": True}:
            raise ProcessError("HELLO_REJECTED")
        driver_class = load_driver_class(spec.code_root, descriptor.entrypoint)
        driver_class = prepare_driver_component(driver_class)
        if self._mode == "manage":
            await self._bind_management(runtime, spec, identity, peer, driver_class)
            await peer.notify(
                "shared.ready", identity.to_mapping()
            )
            await peer.wait_closed()
            return
        component = driver_class()
        self._component = component
        context = runtime.context(peer, identity)
        component.bind(context)
        await context.set_platform_state(runtime.initial_state)
        await peer.notify("shared.ready", identity.to_mapping())

        async def connect() -> None:
            try:
                await component.start(dict(spec.config))
            except asyncio.CancelledError:
                raise
            except Exception:
                await runtime.state(context, runtime.failed_state)

        start_task = asyncio.create_task(connect())
        self._component_task = start_task
        await asyncio.wait(
            (
                asyncio.create_task(peer.wait_closed()),
                asyncio.create_task(stopped.wait()),
            ),
            return_when=asyncio.FIRST_COMPLETED,
        )
        if start_task is not None:
            start_task.cancel()
            await asyncio.gather(start_task, return_exceptions=True)
        if component is not None:
            try:
                await component.stop()
            except Exception:
                pass
        await peer.aclose()

    async def _bind_management(self, runtime, spec, identity, peer, driver_class) -> None:
        from ...channel_protocol.management import (
            MANAGEMENT_CAPABILITIES,
            MANAGEMENT_METHOD,
            ManagementRequest,
            ManagementResult,
        )

        static = inspect.getattr_static(driver_class, "manage", None)
        function = static.__func__ if isinstance(static, staticmethod) else None
        if (
            function is None
            or not inspect.iscoroutinefunction(function)
            or len(tuple(inspect.signature(function).parameters.values())) != 1
        ):
            raise ProcessError("ENTRYPOINT_INVALID")

        async def execute(params: Any, _request: Any) -> Any:
            request = ManagementRequest.from_mapping(params)
            if (
                MANAGEMENT_CAPABILITIES[request.operation]
                not in spec.descriptor.capabilities
            ):
                raise ProcessError("MANAGEMENT_UNSUPPORTED")
            result = await function(request)
            if not isinstance(result, ManagementResult):
                return ManagementResult.from_mapping(result).to_mapping()
            return result.to_mapping()

        peer.register_method(MANAGEMENT_METHOD, execute)

    # -- calls ----------------------------------------------------------
    async def call(self, method, params=None, *, timeout=None):
        if self._peer is None:
            raise ProcessError("PROCESS_NOT_STARTED")
        if timeout is None:
            timeout = (
                getattr(self._spec, "send_timeout", DEFAULT_SEND_TIMEOUT)
                + SEND_RECEIPT_MARGIN
                if method in OUTBOUND_METHODS and self._spec is not None
                else 5.0
            )
        if self._mode == "manage":
            from ...channel_protocol.management import (
                MANAGEMENT_CAPABILITIES,
                MANAGEMENT_METHOD,
                ManagementRequest,
            )

            if method != MANAGEMENT_METHOD:
                raise ProcessError("MANAGEMENT_UNSUPPORTED")
            request = ManagementRequest.from_mapping(params)
            spec = self._spec
            assert spec is not None
            if any(
                getattr(request, name) != getattr(spec, name)
                for name in (
                    "plugin_id",
                    "workspace_id",
                    "channel_key",
                    "instance_id",
                    "generation",
                    "source_revision",
                )
            ):
                raise ProcessError("IDENTITY_MISMATCH")
            if (
                MANAGEMENT_CAPABILITIES[request.operation]
                not in spec.descriptor.capabilities
            ):
                raise ProcessError("MANAGEMENT_UNSUPPORTED")
        return await self._peer.call(method, params, timeout=timeout)

    async def audit(self, spec: LaunchSpec):  # pragma: no cover - builtin path never audits
        raise ProcessError("MANAGEMENT_UNSUPPORTED")

    # -- stop -----------------------------------------------------------
    async def stop(self, *, timeout: float | None = None) -> StopResult:
        self._restart_enabled = False
        budget = (
            timeout
            if timeout is not None
            else (self._spec.shutdown_timeout if self._spec else 2.0)
        )
        acknowledged: bool | None = None
        residual: tuple[str, ...] = ()
        if self._peer is not None and not self._peer.is_closed and self._spec is not None:
            try:
                result = await self.call(
                    "shared.stop",
                    self._identity(self._spec).to_mapping(),
                    timeout=budget,
                )
                acknowledged = bool(result and result.get("stopped"))
                if not acknowledged:
                    residual = ("STOP_NOT_ACKNOWLEDGED",)
            except Exception:
                residual = ("STOP_FAILED",)
        task = getattr(self, "_worker_task", None)
        exited = True
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=budget)
            except Exception:
                exited = False
                residual = (*residual, "WORKER_RUNNING")
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        if self._pair is not None:
            await self._pair.close()
        for peer in (self._peer, self._driver_peer):
            if peer is not None and not peer.is_closed:
                try:
                    await peer.aclose()
                except Exception:
                    pass
        self._state = "stopped" if exited and not residual else "residual"
        self._platform = None
        result = StopResult(
            exited=exited and not residual,
            returncode=0 if exited else None,
            forced=False,
            residual=residual,
            acknowledged=acknowledged,
        )
        self.last_cleanup = result
        return result


# -- builtin channel construction --------------------------------------
_BUILTIN_ROOT = Path(__file__).resolve().parent / "builtin"
_DESCRIPTOR_CACHE: dict[str, SharedChannelDescriptor] = {}
BUILTIN_CHANNEL_KEYS_TUPLE = ("telegram", "discord", "feishu", "qq", "wechat")


def builtin_descriptor(channel_key: str) -> SharedChannelDescriptor:
    if channel_key not in _DESCRIPTOR_CACHE:
        path = _BUILTIN_ROOT / channel_key / "channel.json"
        _DESCRIPTOR_CACHE[channel_key] = SharedChannelDescriptor.load(path)
    return _DESCRIPTOR_CACHE[channel_key]


def builtin_code_root(channel_key: str) -> Path:
    return _BUILTIN_ROOT / channel_key


_RESPONSE_FIELDS = frozenset(
    {
        "isBuiltin", "owner", "form_kind", "process_mode", "availability",
        "qrcode_available", "global_enabled", "runtime_state", "repair",
        "update", "diagnostic", "config_schema", "config_fields",
        "defaults", "label", "description", "plugin_id", "icon", "doc_url",
    }
)


def prepare_builtin_config(
    channel_key: str,
    config: Any,
    *,
    workspace_dir: Path | None = None,
    no_text_debounce: bool = True,
    environment: Any = None,
) -> dict[str, Any]:
    """Validate and project one builtin channel config (host side)."""
    from ...config.channel_config_compat import normalize_channel_config
    from ...constant import WORKING_DIR
    from .catalog import clean_channel_config
    from .channel_config import channel_config_dict, validate_channel_config

    descriptor = builtin_descriptor(channel_key)
    raw = channel_config_dict(config)
    raw = normalize_channel_config(
        channel_key, raw, dictionary=not hasattr(config, "model_dump")
    )
    raw = clean_channel_config(raw, descriptor.config_schema)
    raw["no_text_debounce"] = no_text_debounce
    values = validate_channel_config(descriptor.config_schema, raw)
    controls = set(LaunchSpec.__dataclass_fields__) - {"config", "enabled"}
    values = {k: v for k, v in values.items() if k not in controls}
    from .official_execution_context import prepare_official_execution

    values, _selected = prepare_official_execution(
        channel_key,
        values,
        official={"channel_key": channel_key},
        working_dir=Path.cwd(),
        legacy_state_dir=WORKING_DIR,
        environment=dict(environment) if environment is not None else {},
        workspace_dir=workspace_dir,
    )
    return values


def create_builtin_proxy(
    process: Any,
    channel_key: str,
    config: Any,
    *,
    on_reply_sent: Any = None,
    display_config: Any = None,
    no_text_debounce: bool = True,
    workspace_dir: Path | None = None,
    instance_id: str | None = None,
    generation: int = 1,
):
    """Build an unstarted IsolatedChannelProxy bound to an in-process driver."""
    import hashlib

    from ...__version__ import __version__
    from ...channel_protocol.artifacts import code_root_digest
    from .isolated_proxy import IsolatedChannelProxy

    descriptor = builtin_descriptor(channel_key)
    values = prepare_builtin_config(
        channel_key,
        config,
        workspace_dir=workspace_dir,
        no_text_debounce=no_text_debounce,
    )
    code_root = builtin_code_root(channel_key)
    scope = str(Path(workspace_dir).resolve()) if workspace_dir else ""
    instance_id = instance_id or (
        "channel:"
        + hashlib.sha256((scope + "\0" + channel_key).encode()).hexdigest()
    )
    spec = LaunchSpec(
        python_executable=sys.executable,
        support_root=Path(__file__).resolve().parents[2],
        code_root=code_root,
        descriptor_path=code_root / "channel.json",
        source_revision=code_root_digest(code_root),
        descriptor=descriptor,
        requirements=(),
        channel_key=channel_key,
        instance_id=instance_id,
        generation=generation,
        qwenpaw_version=__version__,
        config=values,
        enabled=bool(values.get("enabled", True)),
        plugin_id=channel_key,
        workspace_id=scope or None,
    )
    connection_timeout = {"wechat": 330.0, "feishu": 60.0}.get(channel_key)
    return IsolatedChannelProxy(
        process,
        launch_spec=spec,
        descriptor=descriptor,
        channel_process=InProcessChannelProcess(),
        workspace_dir=workspace_dir,
        on_reply_sent=on_reply_sent,
        display_config=display_config,
        connection_timeout=connection_timeout,
    )


class BuiltinChannelFactory:
    """from_config/from_env factory presenting as a channel class."""

    _channel_key: str = ""
    channel = ""  # overridden per subclass below

    @classmethod
    def from_config(
        cls,
        process: Any,
        config: Any,
        on_reply_sent: Any = None,
        display_config: Any = None,
        no_text_debounce: bool = True,
        workspace_dir: Any = None,
    ) -> Any:
        return create_builtin_proxy(
            process,
            cls._channel_key,
            config,
            on_reply_sent=on_reply_sent,
            display_config=display_config,
            no_text_debounce=no_text_debounce,
            workspace_dir=Path(workspace_dir) if workspace_dir else None,
        )

    @classmethod
    def from_env(
        cls,
        process: Any,
        on_reply_sent: Any = None,
        workspace_dir: Any = None,
    ) -> Any:
        import os

        from ...config.channel_env import read_channel_env

        values = read_channel_env(cls._channel_key, os.environ) or {}
        return create_builtin_proxy(
            process,
            cls._channel_key,
            values,
            on_reply_sent=on_reply_sent,
            workspace_dir=Path(workspace_dir) if workspace_dir else None,
        )


def _make_factory(channel_key: str) -> type[BuiltinChannelFactory]:
    return type(
        f"Builtin{channel_key.capitalize()}Channel",
        (BuiltinChannelFactory,),
        {"_channel_key": channel_key, "channel": channel_key},
    )


BUILTIN_CHANNEL_FACTORIES: dict[str, type[BuiltinChannelFactory]] = {
    key: _make_factory(key) for key in BUILTIN_CHANNEL_KEYS_TUPLE
}


# Compat aliases for callers/tests written against the subprocess supervisor.
ChannelProcess = InProcessChannelProcess
ChannelProcessError = ProcessError
ChannelCallUnknown = CallUnknown
