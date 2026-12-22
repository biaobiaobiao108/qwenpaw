// Port of telegram/format_html.py: standard Markdown to Telegram HTML.

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function markdownToTelegramHtml(input: string): string {
  if (!input) return input;
  let text = input;
  const placeholders: string[] = [];
  const ph = (fragment: string): string => {
    const idx = placeholders.length;
    placeholders.push(fragment);
    return `\u0001PH${idx}\u0002`;
  };

  text = text.replace(
    /```(\w*)\n?([\s\S]*?)```/g,
    (_m, lang: string, code: string) => {
      const escaped = escapeHtml(code);
      const cleanLang = lang.trim();
      return ph(
        cleanLang
          ? `<pre><code class="language-${escapeHtml(cleanLang)}">${escaped}</code></pre>`
          : `<pre>${escaped}</pre>`,
      );
    },
  );

  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    ph(`<code>${escapeHtml(code)}</code>`),
  );

  text = text.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    (_m, linkText: string, url: string) => {
      const safeUrl = url.replace(/</g, "%3C").replace(/>/g, "%3E");
      return ph(`<a href="${safeUrl}">${escapeHtml(linkText)}</a>`);
    },
  );

  text = escapeHtml(text);

  text = text.replace(/^[*\-_]{3,}\s*$/gm, "———");
  text = text.replace(/^#{1,6}\s+(.+?)$/gm, "<b>$1</b>");

  const lines = text.split("\n");
  const resultLines: string[] = [];
  let quoteBuf: string[] = [];
  const flushQuote = () => {
    if (quoteBuf.length > 0) {
      resultLines.push(`<blockquote>${quoteBuf.join("\n")}</blockquote>`);
      quoteBuf = [];
    }
  };
  for (const line of lines) {
    const stripped = line.replace(/^\s+/, "");
    if (stripped.startsWith("&gt; ")) {
      quoteBuf.push(stripped.slice(5));
    } else if (stripped === "&gt;") {
      quoteBuf.push("");
    } else {
      flushQuote();
      resultLines.push(line);
    }
  }
  flushQuote();
  text = resultLines.join("\n");

  text = text.replace(/^(\s*)[*-]\s+/gm, "$1• ");

  text = text.replace(/\|\|(.+?)\|\|/g, "<tg-spoiler>$1</tg-spoiler>");
  text = text.replace(/\*{3}(.+?)\*{3}/g, "<b><i>$1</i></b>");
  text = text.replace(/\*{2}(.+?)\*{2}/g, "<b>$1</b>");
  text = text.replace(/__(.+?)__/g, "<b>$1</b>");
  text = text.replace(/(?<!\w)\*(.+?)\*(?!\w)/g, "<i>$1</i>");
  text = text.replace(/(?<!\w)_(.+?)_(?!\w)/g, "<i>$1</i>");
  text = text.replace(/~~(.+?)~~/g, "<s>$1</s>");

  placeholders.forEach((content, idx) => {
    text = text.replace(`\u0001PH${idx}\u0002`, content);
  });
  return text;
}

export function stripMarkdown(input: string): string {
  if (!input) return input;
  let text = input;
  text = text.replace(/```\w*\n?/g, "");
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/^#{1,6}\s+/gm, "");
  text = text.replace(/^[*\-_]{3,}\s*$/gm, "———");
  text = text.replace(/\*{1,3}(.+?)\*{1,3}/g, "$1");
  text = text.replace(/_{1,2}(.+?)_{1,2}/g, "$1");
  text = text.replace(/~~(.+?)~~/g, "$1");
  text = text.replace(/\|\|(.+?)\|\|/g, "$1");
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
  text = text.replace(/^>\s?/gm, "");
  text = text.replace(/^(\s*)[*-]\s+/gm, "$1• ");
  return text;
}
