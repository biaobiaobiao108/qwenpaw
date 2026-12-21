import { Alert } from "antd";
import { useTranslation } from "react-i18next";
import type { LocalWhisperStatus } from "../../../../api/modules/agent";

export function LocalWhisperCard({ status }: { status: LocalWhisperStatus }) {
  const { t } = useTranslation();
  return (
    <section style={{ marginTop: 16 }} aria-label="Local Whisper">
      <Alert
        showIcon
        type="warning"
        message={t("voiceTranscription.localWhisperUnavailable")}
        description={status.error}
      />
    </section>
  );
}
