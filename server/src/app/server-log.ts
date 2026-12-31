import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const SERVER_LOG_BASENAME = "qwenpaw.log";

let activeRestore: (() => void) | null = null;

export function logMirrorDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = (env.QWENPAW_LOG_MIRROR ?? "").trim().toLowerCase();
  return value === "off" || value === "0" || value === "false";
}

// Mirror console/process output into <workingDir>/qwenpaw.log so the Debug
// page has content no matter how the server was launched (the Docker
// entrypoint and dev script used to do this externally). Output still goes
// to the original streams untouched. Installing twice is a no-op; the
// returned restore function unpatches everything.
export function installServerLogMirror(
  workingDir: string,
  env: NodeJS.ProcessEnv = process.env,
): (() => void) | null {
  if (activeRestore) return activeRestore;
  if (logMirrorDisabled(env)) return null;
  const logPath = join(workingDir, SERVER_LOG_BASENAME);
  try {
    mkdirSync(dirname(logPath), { recursive: true });
  } catch {
    return null;
  }
  let writing = false;
  const append = (chunk: string) => {
    if (writing || !chunk) return;
    writing = true;
    try {
      appendFileSync(logPath, chunk);
    } catch {
      // Disk full or permissions: logging must never break the server.
    } finally {
      writing = false;
    }
  };
  const format = (value: unknown): string =>
    typeof value === "string" ? value : String(value);
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const wrap =
    (original: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      append(args.map(format).join(" ") + "\n");
      inConsole = true;
      try {
        original(...args);
      } finally {
        inConsole = false;
      }
    };
  let inConsole = false;
  console.log = wrap(originalLog);
  console.info = wrap(originalInfo);
  console.warn = wrap(originalWarn);
  console.error = wrap(originalError);
  const wrapWrite =
    (original: typeof process.stdout.write) =>
    (chunk: unknown, ...rest: unknown[]) => {
      if (!inConsole) append(typeof chunk === "string" ? chunk : String(chunk));
      return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
    };
  process.stdout.write = wrapWrite(
    originalStdoutWrite,
  ) as typeof process.stdout.write;
  process.stderr.write = wrapWrite(
    originalStderrWrite,
  ) as typeof process.stderr.write;
  const restore = () => {
    if (activeRestore !== restore) return;
    activeRestore = null;
    console.log = originalLog;
    console.info = originalInfo;
    console.warn = originalWarn;
    console.error = originalError;
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
  };
  activeRestore = restore;
  return restore;
}
