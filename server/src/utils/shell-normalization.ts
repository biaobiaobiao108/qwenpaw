// Port of the POSIX continuation part of
// utils/shell_normalization.py. shell_execution_path is
// Python-interpreter specific and has no Bun equivalent.
export function normalizePosixLineContinuations(command: string): string {
  if (!command.includes("\\\n") && !command.includes("\\\r\n")) {
    return command;
  }
  const result: string[] = [];
  let quote: string | null = null;
  let index = 0;
  const length = command.length;
  while (index < length) {
    const char = command[index] as string;
    if (quote === "'") {
      result.push(char);
      if (char === "'") quote = null;
      index += 1;
      continue;
    }
    if (char === "\\") {
      if (index + 1 < length && command[index + 1] === "\n") {
        index += 2;
        continue;
      }
      if (
        index + 2 < length &&
        command[index + 1] === "\r" &&
        command[index + 2] === "\n"
      ) {
        index += 3;
        continue;
      }
      result.push(char);
      if (index + 1 < length) {
        result.push(command[index + 1] as string);
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    result.push(char);
    if (char === '"') {
      quote = quote === '"' ? null : '"';
    } else if (char === "'" && quote === null) {
      quote = "'";
    }
    index += 1;
  }
  return result.join("");
}
