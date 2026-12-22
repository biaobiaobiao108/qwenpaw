// Shared error type for the MCP config/OAuth layer. status+detail mirror
// the FastAPI HTTPException shape the Python routers produced.
export class McpHttpError extends Error {
  readonly status: number;
  readonly detail: string;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}
