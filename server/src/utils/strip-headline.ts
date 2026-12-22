// Port of strip_headline in agents/context/scroll/serialize.py.
const OPEN = "[⟦〚]";
const CLOSE = "[⟧〛]";
const HEADLINE_RE = new RegExp(
  `^[ \\t]*(?:<!--)?[ \\t]*${OPEN}[ \\t]*(.+?)[ \\t]*${CLOSE}[ \\t]*(?:-->)?[ \\t]*$`,
  "m",
);
const TRAILING_HEADLINE_RE = new RegExp(
  `(?:<!--[ \\t]*${OPEN}|(?:^|\\n)[ \\t]*${OPEN})[^\\r\\n]*$`,
);

export function stripHeadline(
  text: string | null | undefined,
): string | null | undefined {
  if (!text) return text;
  let match = HEADLINE_RE.exec(text);
  if (!match || !match[1]!.trim()) {
    match = TRAILING_HEADLINE_RE.exec(text);
    if (!match) return text;
  }
  const start = match.index;
  const end = start + match[0].length;
  const cleaned = (text.slice(0, start) + text.slice(end)).replace(
    /\n{3,}/g,
    "\n\n",
  );
  return cleaned.trim();
}
