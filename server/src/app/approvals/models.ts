// Port of app/approvals/models.py.
export interface ApprovalRequestSummary {
  sourceType: string;
  name: string;
  severity?: string;
  findingsCount?: number;
  resultSummary?: string;
  payload?: Record<string, unknown>;
}
