export interface HealthState {
  startupReady: boolean;
  startedAt: number;
  listLoadedAgents: () => string[];
}

export interface HealthOk {
  status: "ok";
  agents_loaded: string[];
  uptime_seconds: number | null;
}

export interface HealthStarting {
  status: "starting";
  detail: string;
}

export type HealthBody = HealthOk | HealthStarting;

// Mirrors src/qwenpaw/app/routers/healthz.py: 503 until startup completes,
// then 200 with the loaded agent ids and uptime. Keep the payload field
// names identical; probes and the console depend on them.
export function healthResponse(state: HealthState, now: number): Response {
  if (!state.startupReady) {
    const body: HealthStarting = {
      status: "starting",
      detail: "Background startup in progress",
    };
    return json(body, 503);
  }
  const body: HealthOk = {
    status: "ok",
    agents_loaded: state.listLoadedAgents(),
    uptime_seconds: Math.round((now - state.startedAt) * 100) / 100,
  };
  return json(body, 200);
}

function json(body: HealthBody, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
