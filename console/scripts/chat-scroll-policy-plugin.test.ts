import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { patchSdkScroll } from "./chat-scroll-policy-plugin";

function sdkFile(...parts: string[]): string {
  return join(import.meta.dir, "..", "node_modules", ...parts);
}

function patched(path: string): string {
  const source = readFileSync(path, "utf8");
  const result = patchSdkScroll(path, source);
  if (result === undefined) throw new Error("No scroll patch for " + path);
  return result;
}

describe("chat scroll SDK patch", () => {
  it("adds a list tab stop and keeps the return-to-latest button", () => {
    const messageList = patched(
      sdkFile(
        "@agentscope-ai/chat/lib/AgentScopeRuntimeWebUI/core/Chat/MessageList/index.js",
      ),
    );
    const bubbleList = patched(
      sdkFile("@agentscope-ai/chat/lib/Bubble/BubbleList.js"),
    );

    expect(messageList).toContain("hasMoreRecent: historyRange.start > 0");
    expect(messageList).toContain(
      "showScrollToLatest: _useSimulatedMessageP.hasMoreRecent",
    );
    expect(messageList).toContain("items: visibleMessages,\n      tabIndex: 0,");
    expect(bubbleList).toContain("ref: scrollRef,\n        tabIndex: props.tabIndex,");
    expect(bubbleList).toContain("if (props.showScrollToLatest) return true;");
    expect(bubbleList).toContain("[isDesc, props.showScrollToLatest]");
    expect(bubbleList).toContain("props.onScrollToLatest();");
  });

  it("replaces the scroll policy module", () => {
    const policy = patched(
      sdkFile(
        "@agentscope-ai/chat/lib/AgentScopeRuntimeWebUI/core/Chat/MessageList/messageScrollPolicy.js",
      ),
    );
    expect(policy).toContain("shouldScrollForMessageUpdate");
    expect(policy).toContain("previousSessionId !== nextSessionId");
  });
});
