export const COMPRESSION_INSTRUCTION = (currentTime: string) =>
  "<system-hint>You have been working on the task described above. " +
  "Now write a continuation summary that will allow you to resume " +
  "work efficiently in a future context window where the " +
  "conversation history will be replaced with this summary. " +
  "Your summary should be structured, concise, and actionable.\n" +
  `The current time is ${currentTime}.\n` +
  "This summary may itself be summarized again later, and the " +
  "conversation history it refers to will be gone, so every " +
  "reference must be self-contained — resolve anything that " +
  "depends on the vanished context into an absolute, " +
  "fully-qualified form:\n" +
  "- Time: convert relative expressions ('today', 'now', " +
  "'yesterday', 'tomorrow', 'recently') to absolute dates using " +
  "the current time above; re-anchor them even if an earlier " +
  "summary already wrote them relatively.\n" +
  "- Names & pointers: use file paths, symbol names, PR/issue " +
  "numbers, IDs, URLs, and exact commands/error strings verbatim " +
  "instead of 'this file', 'the above', 'the second approach', " +
  "'the 5 failing tests'.\n" +
  "- In-flight work: record everything still pending, especially " +
  "tools launched in the background whose results you are still " +
  "waiting on — give each one's id and a short note of what it is " +
  "doing — and mark each item's owner (user request vs your own " +
  "decision) and status (done / pending / blocked).\n" +
  "Write the summary with these sections: # Task Overview, " +
  "# Current State, # Important Discoveries, # Next Steps, " +
  "# Context to Preserve.\n" +
  "</system-hint>";

export function dataBlockMediaType(
  blockType: "image" | "audio" | "video" | "file",
): string {
  switch (blockType) {
    case "image":
      return "image/*";
    case "audio":
      return "audio/*";
    case "video":
      return "video/*";
    case "file":
      return "application/octet-stream";
  }
}
