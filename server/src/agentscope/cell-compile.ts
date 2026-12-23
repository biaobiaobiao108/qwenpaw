type AsyncFunctionConstructor = new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

function asyncFunctionConstructor(): AsyncFunctionConstructor {
  return Object.getPrototypeOf(async () => {})
    .constructor as AsyncFunctionConstructor;
}

/**
 * Compiles one model code cell. A cell that parses as a pure
 * expression returns its value; anything else runs as statements
 * and returns undefined. Shared by the browser worker (which puts
 * a persistent namespace in scope via `with`) and the coding
 * worker (which passes scope names as parameters). Both probe
 * with `new Function` first, so a syntax error in the probe falls
 * through to the statement form, whose own compile then reports
 * the real parse error.
 */
export function compileCell(
  code: string,
  build: (body: string) => (...args: unknown[]) => Promise<unknown>,
): (...args: unknown[]) => Promise<unknown> {
  const trimmed = code.trim();
  if (trimmed) {
    try {
      new Function(`return (${trimmed}\n);`);
      return build(`return (${trimmed}\n);`);
    } catch {
      // Statement body: fall through.
    }
  }
  return build(code);
}

export function browserCell(
  code: string,
): (...args: unknown[]) => Promise<unknown> {
  const AsyncFunction = asyncFunctionConstructor();
  return compileCell(
    code,
    (body) => new AsyncFunction("scope", `with (scope) { ${body}\n }`),
  );
}

export function codingCell(
  code: string,
  scopeNames: string[],
): (...args: unknown[]) => Promise<unknown> {
  const AsyncFunction = asyncFunctionConstructor();
  return compileCell(
    code,
    (body) => new AsyncFunction(...scopeNames, `"use strict";\n${body}`),
  );
}

export function isExpressionCell(code: string): boolean {
  const trimmed = code.trim();
  if (!trimmed) return false;
  try {
    new Function(`return (${trimmed}\n);`);
    return true;
  } catch {
    return false;
  }
}
