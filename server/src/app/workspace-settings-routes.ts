import { patchJson } from "./json-file.ts";
import {
  embed,
  rerank,
  upstreamErrorDetail,
} from "../agents/memory/model-search.ts";
import {
  displaySettings,
  stageSettings,
  testRerankSettings,
  testSettings,
} from "./memory-settings.ts";
import { lightContextConfigForUi } from "../agents/context/light-context-config.ts";
import { dirname, join } from "node:path";
import {
  BUILTIN_QA_AGENT_ID,
  copyWorkspaceMdFiles,
  SUPPORTED_AGENT_LANGUAGES,
  workspaceMdTemplateId,
} from "../agents/md-templates.ts";
import { expandHome } from "../config/agent-config.ts";
import { declaredUploadTooLarge, uploadMaxSizeMb } from "../config/settings.ts";
import { mutateRootConfig } from "../config/agent-config.ts";
import type { ProviderStore } from "../providers/store.ts";
import {
  jsonResponse as json,
  profilesOf,
  readJsonBody,
  resolveAgent,
  rootConfig,
} from "./feature-routes.ts";
export interface WorkspaceSettingsDeps {
  workingDir?: string;
  providerStore?: ProviderStore;
  onAgentReload?: (agentId: string) => void;
  slashCommands?: Array<{
    name: string;
    description: string;
    category: string;
  }>;
  fetchFn?: typeof fetch;
}
function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}
function errorText(exc: unknown): string {
  const message = exc instanceof Error ? exc.message : String(exc);
  return message.replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}
function detailObject(value: unknown, status: number): Response {
  return json({ detail: value }, status);
}
const VALID_AUDIO_MODES = new Set(["auto", "native"]);
const VALID_TRANSCRIPTION_TYPES = new Set([
  "disabled",
  "whisper_api",
  "local_whisper",
]);
const KNOWN_MEMORY_BACKENDS = new Set(["remelight", "none"]);
async function loadAgentDoc(
  workingDir: string,
  agentId: string,
): Promise<{ path: string; doc: Record<string, unknown> } | null> {
  const root = await rootConfig(workingDir);
  const ref = profilesOf(root)[agentId];
  if (!ref || typeof ref.workspace_dir !== "string") return null;
  const path = join(expandHome(ref.workspace_dir), "agent.json");
  let doc: Record<string, unknown> = {};
  const file = Bun.file(path);
  if (await file.exists())
    doc = (await file.json().catch(() => ({}))) as Record<string, unknown>;
  return { path, doc };
}
function maskBackendConfigs(
  running: Record<string, unknown>,
): Record<string, unknown> {
  const masked: Record<string, unknown> = { ...running };
  const configs = running.memory_backend_configs;
  if (
    typeof configs === "object" &&
    configs !== null &&
    !Array.isArray(configs)
  ) {
    const out: Record<string, unknown> = {};
    for (const [backendId, values] of Object.entries(
      configs as Record<string, unknown>,
    )) {
      if (!KNOWN_MEMORY_BACKENDS.has(backendId)) continue;
      if (
        values &&
        typeof values === "object" &&
        "api_key" in values &&
        values.api_key
      )
        out[backendId] = { ...values, api_key: "***" };
      else out[backendId] = values;
    }
    masked.memory_backend_configs = out;
  }
  masked.reme_light_memory_config = displaySettings(running);
  return masked;
}
const RUNNING_CONFIG_DEFAULTS: Record<string, unknown> = {
  max_iters: 100,
  shell_command_timeout: 60,
  shell_command_executable: "",
  llm_retry_enabled: true,
  llm_max_retries: 3,
  llm_backoff_base: 1,
  llm_backoff_cap: 10,
  llm_max_concurrent: 10,
  llm_max_qpm: 600,
  llm_rate_limit_pause: 5,
  llm_rate_limit_jitter: 1,
  llm_acquire_timeout: 300,
  history_max_length: 10000,
  context_manager_backend: "light",
  memory_manager_backend: "remelight",
};
function runningConfigForUi(
  running: Record<string, unknown>,
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...running };
  for (const [key, fallback] of Object.entries(RUNNING_CONFIG_DEFAULTS)) {
    if (config[key] === undefined || config[key] === null)
      config[key] = fallback;
  }
  config.light_context_config = lightContextConfigForUi(running);
  return config;
}
function isWhisperCapable(rec: { id: string; chat_model?: unknown }): boolean {
  const chatModel = typeof rec.chat_model === "string" ? rec.chat_model : "";
  return (
    chatModel === "OpenAIChatModel" ||
    chatModel === "OpenAIResponseModel" ||
    rec.id === "openai" ||
    rec.id === "deepseek" ||
    rec.id.startsWith("siliconflow") ||
    rec.id === "openai-response"
  );
}
function transcriptionCreds(
  store: ProviderStore | undefined,
  providerId: string,
): { baseUrl: string; apiKey: string } | null {
  if (!store || !providerId) return null;
  const rec = store.getById(providerId);
  if (!rec) return null;
  if (!isWhisperCapable(rec)) return null;
  const requireKey = rec.require_api_key !== false;
  const apiKey = typeof rec.api_key === "string" ? rec.api_key : "";
  if (requireKey && !apiKey) return null;
  let base = (typeof rec.base_url === "string" ? rec.base_url : "").replace(
    /\/+$/,
    "",
  );
  if (!base.endsWith("/v1")) base += "/v1";
  return { baseUrl: base, apiKey };
}
export async function handleWorkspaceSettingsRoute(
  req: Request,
  deps: WorkspaceSettingsDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  const method = req.method;
  const url = new URL(req.url);
  const rest = pathname.startsWith("/api/workspace/")
    ? pathname.slice("/api/workspace/".length)
    : null;
  if (rest === null) return null;
  if (rest === "language" && method === "GET") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const loaded = await loadAgentDoc(workingDir, resolved.agentId);
    const language =
      loaded && typeof loaded.doc.language === "string"
        ? loaded.doc.language
        : "zh";
    return json({ language, agent_id: resolved.agentId });
  }
  if (rest === "language" && method === "PUT") {
    const body = await readJsonBody(req);
    const language = (typeof body.language === "string" ? body.language : "")
      .trim()
      .toLowerCase();
    if (!SUPPORTED_AGENT_LANGUAGES.has(language)) {
      return detail(
        "Invalid language '" +
          language +
          "'. Must be one of: " +
          [...SUPPORTED_AGENT_LANGUAGES].sort().join(", "),
        400,
      );
    }
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const loaded = await loadAgentDoc(workingDir, resolved.agentId);
    if (!loaded)
      return detail("Agent '" + resolved.agentId + "' not found", 404);
    const oldLanguage =
      typeof loaded.doc.language === "string" ? loaded.doc.language : "";
    loaded.doc.language = language;
    loaded.doc.id = resolved.agentId;
    await patchJson(loaded.path, loaded.doc, (current) => ({
      ...current,
      language,
      id: resolved.agentId,
    }));
    let copiedFiles: string[] = [];
    if (oldLanguage !== language) {
      const templateIdRaw =
        typeof loaded.doc.template_id === "string"
          ? loaded.doc.template_id
          : null;
      const templateId = workspaceMdTemplateId(
        templateIdRaw ??
          (resolved.agentId === BUILTIN_QA_AGENT_ID ? "qa" : null),
      );
      copiedFiles = copyWorkspaceMdFiles(
        language,
        resolved.profile.workspace_dir,
        { mdTemplateId: templateId, onlyIfMissing: false },
      );
      deps.onAgentReload?.(resolved.agentId);
    }
    return json({
      language,
      copied_files: copiedFiles,
      agent_id: resolved.agentId,
    });
  }
  if (rest === "audio-mode" && method === "GET") {
    const root = await rootConfig(workingDir);
    const agents = root.agents as unknown as Record<string, unknown>;
    return json({
      audio_mode:
        typeof agents.audio_mode === "string" ? agents.audio_mode : "auto",
    });
  }
  if (rest === "audio-mode" && method === "PUT") {
    const body = await readJsonBody(req);
    const audioMode = (
      body.audio_mode === null || body.audio_mode === undefined
        ? ""
        : String(body.audio_mode)
    )
      .trim()
      .toLowerCase();
    if (!VALID_AUDIO_MODES.has(audioMode))
      return detail(
        "Invalid audio_mode '" + audioMode + "'. Must be one of: auto, native",
        400,
      );
    await mutateRootConfig(workingDir, (cfg) => {
      (cfg.agents as unknown as Record<string, unknown>).audio_mode = audioMode;
    });
    return json({ audio_mode: audioMode });
  }
  if (rest === "transcription-provider-type" && method === "GET") {
    const root = await rootConfig(workingDir);
    const agents = root.agents as unknown as Record<string, unknown>;
    return json({
      transcription_provider_type:
        typeof agents.transcription_provider_type === "string"
          ? agents.transcription_provider_type
          : "disabled",
    });
  }
  if (rest === "transcription-provider-type" && method === "PUT") {
    const body = await readJsonBody(req);
    const providerType = (
      body.transcription_provider_type === null ||
      body.transcription_provider_type === undefined
        ? ""
        : String(body.transcription_provider_type)
    )
      .trim()
      .toLowerCase();
    if (!VALID_TRANSCRIPTION_TYPES.has(providerType))
      return detail(
        "Invalid transcription_provider_type '" +
          providerType +
          "'. Must be one of: disabled, local_whisper, whisper_api",
        400,
      );
    await mutateRootConfig(workingDir, (cfg) => {
      (
        cfg.agents as unknown as Record<string, unknown>
      ).transcription_provider_type = providerType;
    });
    return json({ transcription_provider_type: providerType });
  }
  if (rest === "local-whisper-status" && method === "GET") {
    return json({
      available: false,
      installed: false,
      status: "unavailable",
      error: "Local Whisper is not available in this deployment",
    });
  }
  if (rest === "transcription-providers" && method === "GET") {
    const root = await rootConfig(workingDir);
    const agents = root.agents as unknown as Record<string, unknown>;
    const providers: Array<{ id: string; name: string; available: boolean }> =
      [];
    if (deps.providerStore) {
      for (const rec of deps.providerStore.loadAll()) {
        if (transcriptionCreds(deps.providerStore, rec.id))
          providers.push({
            id: rec.id,
            name: typeof rec.name === "string" ? rec.name : rec.id,
            available: true,
          });
      }
    }
    return json({
      providers,
      configured_provider_id:
        typeof agents.transcription_provider_id === "string"
          ? agents.transcription_provider_id
          : "",
    });
  }
  if (rest === "transcription-provider" && method === "PUT") {
    const body = await readJsonBody(req);
    const providerId = (
      typeof body.provider_id === "string" ? body.provider_id : ""
    ).trim();
    // Empty clears the selection; anything else must name an existing
    // Whisper-capable provider, or the saved config points at a backend
    // that does not exist. The API key is not required here so a provider
    // can be selected before its key is filled in.
    const rec = providerId ? deps.providerStore?.getById(providerId) : null;
    if (providerId && (!rec || !isWhisperCapable(rec))) {
      return detail(
        "Unknown transcription provider '" +
          providerId +
          "'. Configure a Whisper-capable provider first.",
        400,
      );
    }
    await mutateRootConfig(workingDir, (cfg) => {
      (
        cfg.agents as unknown as Record<string, unknown>
      ).transcription_provider_id = providerId;
    });
    return json({ provider_id: providerId });
  }
  if (rest === "transcription-model" && method === "GET") {
    const root = await rootConfig(workingDir);
    const agents = root.agents as unknown as Record<string, unknown>;
    return json({
      transcription_model:
        typeof agents.transcription_model === "string"
          ? agents.transcription_model
          : "",
    });
  }
  if (rest === "transcription-model" && method === "PUT") {
    const body = await readJsonBody(req);
    const model = (
      body.transcription_model === null ||
      body.transcription_model === undefined
        ? ""
        : String(body.transcription_model)
    ).trim();
    await mutateRootConfig(workingDir, (cfg) => {
      (cfg.agents as unknown as Record<string, unknown>).transcription_model =
        model;
    });
    return json({ transcription_model: model });
  }
  if (rest === "transcribe" && method === "POST") {
    const root = await rootConfig(workingDir);
    const agents = root.agents as unknown as Record<string, unknown>;
    const providerType =
      typeof agents.transcription_provider_type === "string"
        ? agents.transcription_provider_type
        : "disabled";
    if (providerType === "disabled") {
      return detailObject(
        {
          code: "TRANSCRIPTION_DISABLED",
          message:
            "Transcription is disabled. Configure a transcription provider in Settings.",
        },
        400,
      );
    }
    if (providerType === "local_whisper") {
      return detailObject(
        {
          code: "TRANSCRIPTION_UNAVAILABLE",
          message: "Local Whisper is not available in this deployment",
        },
        503,
      );
    }
    let form: Awaited<ReturnType<Request["formData"]>>;
    try {
      if (declaredUploadTooLarge(req, uploadMaxSizeMb())) {
        return detail(
          "Upload exceeds the " + uploadMaxSizeMb() + " MB limit",
          413,
        );
      }
      form = await req.formData();
    } catch {
      return detail("Invalid multipart form", 400);
    }
    const file = form.get("file");
    if (!(file instanceof File)) return detail("file is required", 422);
    const allowed = new Set([
      ".webm",
      ".mp4",
      ".m4a",
      ".wav",
      ".mp3",
      ".ogg",
      ".flac",
    ]);
    const dot = file.name.lastIndexOf(".");
    const suffix = dot >= 0 ? file.name.slice(dot).toLowerCase() : ".webm";
    if (!allowed.has(suffix)) {
      return detailObject(
        {
          code: "UNSUPPORTED_FILE_TYPE",
          message:
            "Unsupported file type: " +
            suffix +
            ". Allowed: " +
            [...allowed].sort().join(", "),
        },
        400,
      );
    }
    const data = new Uint8Array(await file.arrayBuffer());
    const limitMb = uploadMaxSizeMb();
    if (limitMb !== null && data.length > limitMb * 1024 * 1024) {
      return detail("Upload exceeds the " + limitMb + " MB limit", 413);
    }
    const configuredId =
      typeof agents.transcription_provider_id === "string"
        ? agents.transcription_provider_id
        : "";
    const creds = transcriptionCreds(deps.providerStore, configuredId);
    if (!creds)
      return detail(
        "Transcription failed: no transcription provider configured.",
        500,
      );
    const modelName =
      typeof agents.transcription_model === "string" &&
      agents.transcription_model
        ? agents.transcription_model
        : "whisper-1";
    const fetchFn = deps.fetchFn ?? fetch;
    const outbound = new FormData();
    outbound.set("model", modelName);
    outbound.set("file", new Blob([data]), file.name || "audio.webm");
    let response: Response;
    try {
      response = await fetchFn(creds.baseUrl + "/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: "Bearer " + (creds.apiKey || "none") },
        body: outbound,
      });
    } catch (exc) {
      return detail(
        "Transcription failed: " +
          errorText(exc) +
          ". Check provider configuration.",
        500,
      );
    }
    if (!response.ok) {
      const detailText = upstreamErrorDetail(
        await response.text().catch(() => ""),
      );
      return detail(
        "Transcription failed: HTTP " +
          response.status +
          (detailText ? ": " + detailText : "") +
          ". Check provider configuration.",
        500,
      );
    }
    const payload = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    if (!text)
      return detail(
        "Transcription failed: empty transcription response. Check provider configuration.",
        500,
      );
    return json({ text });
  }
  if (rest === "embedding/test" && method === "POST") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const loaded = await loadAgentDoc(workingDir, resolved.agentId);
    if (!loaded) return detail("Agent not found", 404);
    const body = await readJsonBody(req);
    const start = performance.now();
    let actual: number;
    try {
      const config = testSettings(
        workingDir,
        resolved.agentId,
        body,
        (loaded.doc.running ?? {}) as Record<string, unknown>,
      );
      actual = (await embed(config, ["QwenPaw memory test"], false))[0]!.length;
    } catch (exc) {
      return json({
        success: false,
        configured_dimensions: body.dimensions,
        actual_dimensions: null,
        latency_ms: Math.round(performance.now() - start),
        message:
          "Embedding request failed: " +
          errorText(exc) +
          ". Check endpoint and key.",
      });
    }
    const success = actual === body.dimensions;
    return json({
      success,
      configured_dimensions: body.dimensions,
      actual_dimensions: actual,
      latency_ms: Math.round(performance.now() - start),
      message: success ? "OK" : "Embedding dimension mismatch",
    });
  }
  if (rest === "rerank/test" && method === "POST") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const loaded = await loadAgentDoc(workingDir, resolved.agentId);
    if (!loaded) return detail("Agent not found", 404);
    const body = await readJsonBody(req);
    const start = performance.now();
    let count: number;
    try {
      const config = testRerankSettings(
        workingDir,
        resolved.agentId,
        body,
        (loaded.doc.running ?? {}) as Record<string, unknown>,
      );
      count = (await rerank(config, "QwenPaw memory test", ["alpha", "beta"]))
        .length;
    } catch (exc) {
      return json({
        success: false,
        result_count: null,
        latency_ms: Math.round(performance.now() - start),
        message:
          "Reranker request failed: " +
          errorText(exc) +
          ". Check endpoint and key.",
      });
    }
    return json({
      success: true,
      result_count: count,
      latency_ms: Math.round(performance.now() - start),
      message: "OK",
    });
  }
  if (rest === "running-config" && method === "GET") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const loaded = await loadAgentDoc(workingDir, resolved.agentId);
    const running =
      loaded &&
      typeof loaded.doc.running === "object" &&
      loaded.doc.running !== null
        ? (loaded.doc.running as Record<string, unknown>)
        : {};
    const approval =
      loaded && typeof loaded.doc.approval_level === "string"
        ? loaded.doc.approval_level
        : "AUTO";
    const safe = runningConfigForUi(running);
    return json({
      ...maskBackendConfigs(safe),
      approval_level: approval,
    });
  }
  if (rest === "running-config" && method === "PUT") {
    const body = await readJsonBody(req);
    const backendId = (
      typeof body.memory_manager_backend === "string"
        ? body.memory_manager_backend
        : ""
    )
      .trim()
      .toLowerCase();
    if (!KNOWN_MEMORY_BACKENDS.has(backendId)) {
      if (!backendId) {
        return detail(
          "memory_manager_backend is required. Send the full running config.",
          422,
        );
      }
      return json(
        { detail: { backend: backendId, reason: "plugin_not_installed" } },
        422,
      );
    }
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const loaded = await loadAgentDoc(workingDir, resolved.agentId);
    if (!loaded)
      return detail("Agent '" + resolved.agentId + "' not found", 404);
    const submitted: Record<string, unknown> = {
      ...body,
      memory_manager_backend: backendId,
    };
    const oldRunning =
      typeof loaded.doc.running === "object" && loaded.doc.running !== null
        ? (loaded.doc.running as Record<string, unknown>)
        : {};
    try {
      stageSettings(
        workingDir,
        resolved.agentId,
        dirname(loaded.path),
        submitted,
        oldRunning,
      );
    } catch {
      return detail(
        "Invalid memory directory, schedule or key. Re-enter the key after changing endpoints.",
        422,
      );
    }
    const submittedBackends =
      typeof submitted.memory_backend_configs === "object" &&
      submitted.memory_backend_configs !== null
        ? (submitted.memory_backend_configs as Record<
            string,
            Record<string, unknown>
          >)
        : {};
    const oldBackends =
      typeof oldRunning.memory_backend_configs === "object" &&
      oldRunning.memory_backend_configs !== null
        ? (oldRunning.memory_backend_configs as Record<
            string,
            Record<string, unknown>
          >)
        : {};
    const mergedBackends: Record<string, unknown> = { ...submittedBackends };
    for (const [storedId, currentConfig] of Object.entries(oldBackends)) {
      if (
        !(storedId in mergedBackends) ||
        !KNOWN_MEMORY_BACKENDS.has(storedId)
      ) {
        if (storedId in oldBackends && !(storedId in submittedBackends))
          mergedBackends[storedId] = structuredClone(currentConfig);
      }
    }
    for (const submittedId of Object.keys(submittedBackends)) {
      if (
        !KNOWN_MEMORY_BACKENDS.has(submittedId) &&
        !(submittedId in oldBackends)
      )
        delete mergedBackends[submittedId];
      if (!KNOWN_MEMORY_BACKENDS.has(submittedId)) continue;
      const current = oldBackends[submittedId] ?? {};
      const values = {
        ...(mergedBackends[submittedId] as Record<string, unknown>),
      };
      for (const [key, value] of Object.entries(values)) {
        if (value === "***") values[key] = current[key] ?? "";
      }
      mergedBackends[submittedId] = values;
    }
    submitted.memory_backend_configs = mergedBackends;
    const level = submitted.approval_level;
    if (typeof submitted.approval_level === "string")
      loaded.doc.approval_level = submitted.approval_level;
    delete submitted.approval_level;
    loaded.doc.running = submitted;
    loaded.doc.id = resolved.agentId;
    await patchJson(loaded.path, loaded.doc, (current) => ({
      ...current,
      running: submitted,
      id: resolved.agentId,
      ...(typeof level === "string" ? { approval_level: level } : {}),
    }));
    deps.onAgentReload?.(resolved.agentId);
    const approvalLevel =
      typeof loaded.doc.approval_level === "string"
        ? loaded.doc.approval_level
        : "AUTO";
    return json({
      ...maskBackendConfigs(structuredClone(submitted)),
      approval_level: approvalLevel,
    });
  }
  if (rest === "commands/available" && method === "GET") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    return json({ commands: deps.slashCommands ?? [] });
  }
  void url;
  return null;
}
