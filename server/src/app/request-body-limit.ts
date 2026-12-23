// Per-path request body ceilings enforced before routing. Bun
// buffers multipart bodies before route handlers run, so the check
// has to happen at the serve layer. Upload endpoints keep the
// generous cap; everything else is bounded much tighter so an
// unauthenticated client cannot force a 512 MiB allocation with a
// declared Content-Length on a JSON endpoint.
export const UPLOAD_PATH_PREFIXES = [
  "/api/workspace/file-upload",
  "/api/workspace/transcribe",
  "/api/workspace/project-directory/upload-zip",
  "/api/console/upload",
  "/api/skills/upload",
  "/api/skills/pool/upload-zip",
  "/api/backups/import",
] as const;

export const DEFAULT_BODY_LIMIT_BYTES = 16 * 1024 * 1024;
export const UPLOAD_BODY_LIMIT_BYTES = 512 * 1024 * 1024;
export function bodyLimitForPath(pathname: string): number {
  const isUpload = UPLOAD_PATH_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(p + "/"),
  );
  return isUpload ? UPLOAD_BODY_LIMIT_BYTES : DEFAULT_BODY_LIMIT_BYTES;
}

export function declaredBodyTooLarge(
  req: Request,
  limitBytes: number,
): boolean {
  const raw = req.headers.get("content-length");
  if (!raw) return false;
  const declared = Number(raw);
  return Number.isFinite(declared) && declared > limitBytes;
}

export function bodyTooLargeResponse(): Response {
  return new Response(JSON.stringify({ detail: "Request body too large" }), {
    status: 413,
    headers: { "content-type": "application/json" },
  });
}

export async function enforceRequestBodyLimit(
  req: Request,
  limitBytes: number,
): Promise<Request | Response> {
  if (declaredBodyTooLarge(req, limitBytes)) return bodyTooLargeResponse();
  if (!req.body) return req;

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => undefined);
        return bodyTooLargeResponse();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Request(req, { body: new Blob(chunks as BlobPart[]) });
}
