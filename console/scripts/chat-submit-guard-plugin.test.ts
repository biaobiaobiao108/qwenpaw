import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { patchSdkSubmitGuard } from "./chat-submit-guard-plugin";

// Walk up from console/ to the installed @agentscope-ai/chat copy.
// Bun.resolveSync is intercepted by the test alias plugin, which only
// knows how to map import specifiers, not package.json lookups.
function sdkFile(spec: string): string {
  const rel = spec.slice("@agentscope-ai/chat/".length);
  let dir = join(import.meta.dir, "..");
  for (;;) {
    const pkgDir = join(dir, "node_modules", "@agentscope-ai", "chat");
    if (existsSync(join(pkgDir, "package.json"))) return join(pkgDir, rel);
    const parent = dirname(dir);
    if (parent === dir)
      throw new Error("Cannot find @agentscope-ai/chat from " + dir);
    dir = parent;
  }
}

describe("chat composer SDK submit guard", () => {
  it("guards repeated drafts in the transform", () => {
    const sdkInputPath = sdkFile(
      "@agentscope-ai/chat/lib/AgentScopeRuntimeWebUI/core/Chat/Input/index.js",
    );
    const source = patchSdkSubmitGuard(
      sdkInputPath,
      readFileSync(sdkInputPath, "utf8"),
    );
    if (source === undefined) throw new Error("No submit guard patch");
    expect(source).toContain("var submitPreparedInput = useCallback(");
    expect(source).toContain("var pendingSubmissions = useRef(new Set());");
    expect(source).toContain("senderOptions?.getSubmitScope?.(),");
    expect(source).toContain("originalContent: getContent(),");
    expect(source).toContain("draftRef.current.epoch += 1");
    expect(source).toContain(
      "senderOptions?.onDraftConsumed?.(snapshot.originalContent)",
    );
    expect(source).toContain("if (pending.has(key)) return;");
    expect(source).toContain("pending.delete(key);");
  });
});
