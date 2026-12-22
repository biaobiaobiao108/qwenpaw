import type { BackupTrustMode } from "@/api/types/backup";
import { parseErrorDetail } from "@/utils/error";

export type { BackupTrustMode };

export function trustModeFromError(error: unknown): BackupTrustMode | null {
  const detail = parseErrorDetail(error);
  return trustModeFromErrorCode(
    typeof detail === "object" && detail !== null ? detail.code : undefined,
  );
}

export function trustModeFromErrorCode(code: unknown): BackupTrustMode | null {
  switch (String(code ?? "")) {
    case "backup_legacy_unsigned":
      return "legacy";
    case "backup_signature_mismatch":
    case "backup_unknown_signature_scheme":
      return "foreign";
    default:
      return null;
  }
}
