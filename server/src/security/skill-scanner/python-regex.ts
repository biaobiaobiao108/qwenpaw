// Python re -> JS RegExp translation for scanner patterns. The shipped
// signature rules use leading inline flag groups `(?i)` (39 of 260
// patterns), which JS RegExp rejects; hoist them into the flags string.
// Mid-pattern inline flags and scoped groups do not occur in the
// shipped rules (verified by scan). The `u` flag is deliberately not
// added: several shipped patterns contain escapes like \' that are
// invalid in Unicode mode but legal for Python re and plain JS RegExp.
export function compilePythonPattern(
  pattern: string,
  extraFlags: string = "",
): RegExp | null {
  let flags = extraFlags;
  let rest = pattern;
  for (;;) {
    const m = /^\(\?([imsu]+)\)/.exec(rest);
    if (!m) break;
    flags += m[1] as string;
    rest = rest.slice(m[0].length);
  }
  try {
    return new RegExp(rest, flags);
  } catch {
    return null;
  }
}
