import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { patchSdkScroll } from "./chat-scroll-policy-plugin";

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
