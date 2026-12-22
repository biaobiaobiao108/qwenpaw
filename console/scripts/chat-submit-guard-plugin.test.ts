import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { patchSdkSubmitGuard } from "./chat-submit-guard-plugin";

describe("chat composer SDK submit guard", () => {
  it("guards repeated drafts in the transform", () => {
    const sdkInputPath = join(
      import.meta.dir,
      "..",
      "node_modules/@agentscope-ai/chat/lib/AgentScopeRuntimeWebUI/core/Chat/Input/index.js",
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
