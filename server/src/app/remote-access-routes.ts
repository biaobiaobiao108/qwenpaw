// Port of app/routers/remote_access.py: Platform login/binding
// console routes, the OAuth callback page, and the runtime-token
// relay-runs sync endpoint. Python also supports a
// request.state.prepare_platform_login hook; it has no callers in
// the Python tree and is not ported.
import { envFlagEnabled, runtimeTokenMatches } from "./auth-store.ts";
import { RelayPlatformError } from "../remote-access/platform-client.ts";
import { isLoopbackHost } from "../remote-access/proxy.ts";
import type { RelayRuns } from "../remote-access/run-state.ts";
import type { PlatformRuntimeConnection } from "../remote-access/runtime.ts";
import { jsonResponse as json, readJsonBody } from "./feature-routes.ts";

export interface RemoteAccessRouteDeps {
  platformFor: (req: Request) => Promise<PlatformRuntimeConnection | null>;
  relayRuns: RelayRuns;
  basePath?: string;
}

const PLATFORM_PREFIX = "/api/remote-access/platform";
const RELAY_RUNS_PREFIX = "/api/remote-access/relay-runs";
const DESKTOP_CORS_ORIGINS = new Set([
  "tauri://localhost",
  "https://tauri.localhost",
  "http://tauri.localhost",
]);
const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function errorResponse(exc: unknown): Response {
  if (exc instanceof RelayPlatformError) {
    return detail(exc.message, exc.statusCode === 401 ? 409 : exc.statusCode);
  }
  return detail(exc instanceof Error ? exc.message : String(exc), 409);
}

function isFsError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code);
}

function stripBasePath(pathname: string, basePath: string): string {
  if (
    basePath &&
    (pathname === basePath || pathname.startsWith(`${basePath}/`))
  ) {
    return pathname.slice(basePath.length) || "/";
  }
  return pathname;
}

function defaultBasePath(): string {
  const raw = process.env.QWENPAW_BASE_PATH ?? "";
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed === "/" ? "" : trimmed;
}

function sameOrigin(req: Request): Response | null {
  const origin = req.headers.get("origin");
  const url = new URL(req.url);
  if (
    origin !== null &&
    DESKTOP_CORS_ORIGINS.has(origin) &&
    envFlagEnabled(process.env, "QWENPAW_DESKTOP_APP") &&
    isLoopbackHost(url.hostname)
  ) {
    return null;
  }
  if (origin !== null && origin !== `${url.protocol}//${url.host}`) {
    return detail("Invalid request origin", 403);
  }
  return null;
}

async function serviceOr503(
  req: Request,
  deps: RemoteAccessRouteDeps,
): Promise<PlatformRuntimeConnection | Response> {
  const service = await deps.platformFor(req);
  if (service === null) {
    return detail("No Runtime endpoint", 503);
  }
  return service;
}

export async function handleRemoteAccessRoute(
  req: Request,
  deps: RemoteAccessRouteDeps | null | undefined,
  pathname: string,
): Promise<Response | null> {
  if (!deps) return null;
  const basePath = deps.basePath ?? defaultBasePath();
  const path = stripBasePath(pathname, basePath);

  // Runtime-token relay-runs sync (no console session involved).
  if (path.startsWith(`${RELAY_RUNS_PREFIX}/`)) {
    if (req.method !== "POST") return null;
    return relayRunsRoute(req, deps, path.slice(RELAY_RUNS_PREFIX.length + 1));
  }

  // OAuth callback page (mounted at server root, outside /api).
  const callbackMatch = path.match(/^\/callback\/([^/]+)$/);
  if (callbackMatch && req.method === "GET") {
    return callbackRoute(req, deps, decodeURIComponent(callbackMatch[1]!));
  }

  if (path !== PLATFORM_PREFIX && !path.startsWith(`${PLATFORM_PREFIX}/`)) {
    return null;
  }
  const rest = path.slice(PLATFORM_PREFIX.length);

  if (rest === "" && req.method === "GET") {
    const service = await serviceOr503(req, deps);
    if (service instanceof Response) return service;
    try {
      return json({
        ...(await service.account.status()),
        transport_status: service.supervisor.status,
        transport_error: service.supervisor.transportError,
      });
    } catch (err) {
      return errorResponse(err);
    }
  }

  if (rest === "" && req.method === "DELETE") {
    const originBlock = sameOrigin(req);
    if (originBlock) return originBlock;
    const service = await serviceOr503(req, deps);
    if (service instanceof Response) return service;
    try {
      return json({
        remote_cleanup_confirmed: await service.disconnect(),
      });
    } catch (err) {
      if (isFsError(err)) {
        return detail("Could not remove the local Platform binding", 409);
      }
      return errorResponse(err);
    }
  }

  if (rest === "/reconnect" && req.method === "POST") {
    const originBlock = sameOrigin(req);
    if (originBlock) return originBlock;
    const service = await serviceOr503(req, deps);
    if (service instanceof Response) return service;
    service.supervisor.retryNow();
    return new Response(null, { status: 204 });
  }

  if (rest === "/login" && req.method === "POST") {
    const originBlock = sameOrigin(req);
    if (originBlock) return originBlock;
    const body = await readJsonBody(req);
    const name = body["name"];
    if (typeof name !== "string" || name.length < 1 || name.length > 128) {
      return detail("name must be 1..128 characters", 422);
    }
    const service = await serviceOr503(req, deps);
    if (service instanceof Response) return service;
    const url = new URL(req.url);
    try {
      const result = await service.account.start({
        platformUrl:
          process.env.QWENPAW_PLATFORM_URL ?? "https://platform.agentscope.io",
        name: name.trim(),
        callbackOrigin: `${url.protocol}//${url.host}`,
        callbackBasePath: basePath,
      });
      return json(result);
    } catch (err) {
      return errorResponse(err);
    }
  }

  if (rest === "/bind" && req.method === "POST") {
    const originBlock = sameOrigin(req);
    if (originBlock) return originBlock;
    const service = await serviceOr503(req, deps);
    if (service instanceof Response) return service;
    try {
      const result = await service.account.bind();
      await service.close();
      await service.start();
      return json(result);
    } catch (err) {
      return errorResponse(err);
    }
  }

  if (rest === "/mobile" && req.method === "POST") {
    const originBlock = sameOrigin(req);
    if (originBlock) return originBlock;
    const service = await serviceOr503(req, deps);
    if (service instanceof Response) return service;
    try {
      return json(await service.mobileLogin());
    } catch (err) {
      return errorResponse(err);
    }
  }

  const mobileMatch = rest.match(/^\/mobile\/([^/]+)(\/approve)?$/);
  if (mobileMatch) {
    const requestId = decodeURIComponent(mobileMatch[1]!);
    const approve = mobileMatch[2] !== undefined;
    if (approve && req.method !== "POST") return null;
    if (!approve && req.method !== "GET" && req.method !== "DELETE") {
      return null;
    }
    const originBlock = sameOrigin(req);
    if (originBlock) return originBlock;
    if (!UUID_RE.test(requestId)) {
      return detail("request_id must be a UUID", 422);
    }
    const service = await serviceOr503(req, deps);
    if (service instanceof Response) return service;
    try {
      if (approve) {
        const body = await readJsonBody(req);
        const code = body["verification_code"];
        if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
          return detail("verification_code must match ^\\d{6}$", 422);
        }
        return json(
          await service.account.accountRequest(
            "POST",
            `/api/v1/qwenpaw-web/login-requests/${requestId}/approve`,
            { verification_code: code },
          ),
        );
      }
      return json(
        await service.account.accountRequest(
          req.method,
          `/api/v1/qwenpaw-web/login-requests/${requestId}`,
        ),
      );
    } catch (err) {
      return errorResponse(err);
    }
  }

  if (rest === "/logout" && req.method === "POST") {
    const originBlock = sameOrigin(req);
    if (originBlock) return originBlock;
    const service = await serviceOr503(req, deps);
    if (service instanceof Response) return service;
    try {
      await service.account.logout();
      return json({ ok: true });
    } catch (err) {
      return errorResponse(err);
    }
  }

  return null;
}

async function relayRunsRoute(
  req: Request,
  deps: RemoteAccessRouteDeps,
  nodeIdRaw: string,
): Promise<Response> {
  const nodeId = decodeURIComponent(nodeIdRaw);
  if (!UUID_RE.test(nodeId)) {
    return detail("node_id must be a UUID", 422);
  }
  let finished: unknown;
  try {
    finished = (await req.json()) as unknown;
  } catch {
    return detail("finished must be a list of strings", 422);
  }
  if (
    !Array.isArray(finished) ||
    !finished.every((item) => typeof item === "string")
  ) {
    return detail("finished must be a list of strings", 422);
  }
  const expected = process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN ?? "";
  const supplied = req.headers.get("x-qwenpaw-runtime-token") ?? "";
  if (!runtimeTokenMatches(expected, supplied)) {
    return detail("Invalid Runtime token", 403);
  }
  deps.relayRuns.selectNode(nodeId.toLowerCase());
  deps.relayRuns.acknowledge(finished as string[]);
  return json(deps.relayRuns.report());
}

async function callbackRoute(
  req: Request,
  deps: RemoteAccessRouteDeps,
  nonce: string,
): Promise<Response> {
  const service = await serviceOr503(req, deps);
  if (service instanceof Response) return service;
  const url = new URL(req.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  try {
    await service.account.completeOauth({
      nonce,
      stateValue: state,
      code,
    });
    await service.start();
  } catch (err) {
    return errorResponse(err);
  }
  return new Response(
    "<!doctype html><meta charset=utf-8>" +
      "<title>QwenPaw Platform</title>" +
      "<p>Platform connected. Return to QwenPaw.</p>",
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}
