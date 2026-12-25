const OPEN = "[⟦〚]";
const CLOSE = "[⟧〛]";
const HEADLINE_RE = new RegExp(
  `^[ \\t]*(?:<!--)?[ \\t]*${OPEN}[ \\t]*(.+?)[ \\t]*${CLOSE}[ \\t]*(?:-->)?[ \\t]*$`,
  "gm",
);
const TRAILING_HEADLINE_RE = new RegExp(
  `(?:<!--[ \\t]*${OPEN}|(?:^|\\n)[ \\t]*${OPEN})[^\\r\\n]*$`,
);

export function stripHeadline(
  text: string | null | undefined,
): string | null | undefined {
  if (!text) return text;
  const cleaned = text
    .replace(HEADLINE_RE, "")
    .replace(TRAILING_HEADLINE_RE, "");
  return cleaned === text ? text : cleaned.replace(/\n{3,}/g, "\n\n").trim();
}
