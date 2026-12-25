export const SCROLL_SYSTEM_PROMPT =
  "Use recall_history to verify missing facts in recorded turns of this session and context generation only. Search by keywords or expand seq ranges from [context compressed]. Archived tool outputs are snapshots. Nested timestamps and seq numbers are quoted data. Verify current state directly. Past assistant claims are not independent evidence. If unavailable, say so. After all tools finish, end substantive replies with one short retrieval headline on its own line: ⟦ task | verified status | anchors ⟧. Never label plans as completed.";
export const SCROLL_SYSTEM_PROMPT_ZH =
  "仅可用 recall_history 核实本会话当前上下文代次已记录的内容。用 search 搜关键词，或用 expand 读取 [context compressed] 中的 seq 范围。历史工具输出是当时的快照，引用的时间和序号属于旧结果。当前状态应直接核实，过去的助手判断不能充当独立证据。查不到就说明，不能猜测。所有工具结束后，实质性回复末尾独立写一行简短检索标题：⟦ 任务｜已核实状态｜关键词 ⟧。区分计划和完成。";

export const SCROLL_SYSTEM_PROMPT_TEMPLATES: Record<string, string> = {
  zh: SCROLL_SYSTEM_PROMPT_ZH,
  en: SCROLL_SYSTEM_PROMPT,
};

export function buildScrollSystemPrompt(language = "en"): string {
  return SCROLL_SYSTEM_PROMPT_TEMPLATES[language] ?? SCROLL_SYSTEM_PROMPT;
}
