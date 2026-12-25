import InlineHelp from "@/components/InlineHelp";
import { PolicySelector } from "@/components/interaction/PolicySelector";
import { MicOff, Cloud, Monitor } from "lucide-react";
import { Card } from "antd";
import { LocalWhisperCard } from "./LocalWhisperCard";
import { useTranslation } from "react-i18next";
import type { LocalWhisperStatus } from "../../../../api/modules/agent";
import styles from "../index.module.css";

interface ProviderTypeCardProps {
  providerType: string;
  onProviderTypeChange: (value: string) => void;
  isLocalWhisper: boolean;
  localWhisperStatus: LocalWhisperStatus | null;
  hasAvailableProviders: boolean;
}

export function ProviderTypeCard({
  providerType,
  onProviderTypeChange,
  isLocalWhisper,
  localWhisperStatus,
  hasAvailableProviders,
}: ProviderTypeCardProps) {
  const { t } = useTranslation();

  return (
    <Card className={styles.card}>
      <h3 className={styles.cardTitle}>
        {t("voiceTranscription.providerTypeLabel")}
        <InlineHelp>
          {t("voiceTranscription.providerTypeDescription")}
        </InlineHelp>
      </h3>
      <PolicySelector
        label={t("voiceTranscription.providerTypeLabel")}
        value={providerType}
        onChange={onProviderTypeChange}
        options={[
          {
            value: "disabled",
            label: t("voiceTranscription.providerTypeDisabled"),
            description: t("voiceTranscription.providerTypeDisabledDesc"),
            icon: <MicOff size={18} />,
          },
          {
            value: "whisper_api",
            label: t("voiceTranscription.providerTypeWhisperApi"),
            description: t("voiceTranscription.providerTypeWhisperApiDesc"),
            icon: <Cloud size={18} />,
            // Persisting Whisper API without a configured provider only
            // creates a setting that cannot transcribe and fails on every
            // later automatic save.
            disabled: !hasAvailableProviders,
          },
          {
            value: "local_whisper",
            label: t("voiceTranscription.providerTypeLocalWhisper"),
            description: t("voiceTranscription.providerTypeLocalWhisperDesc"),
            icon: <Monitor size={18} />,
            // The deployment reports local Whisper unavailable; offering it
            // as a selectable backend would persist a config that always
            // fails at transcription time.
            disabled:
              localWhisperStatus !== null && !localWhisperStatus.available,
          },
        ]}
      />

      {isLocalWhisper && localWhisperStatus && (
        <LocalWhisperCard status={localWhisperStatus} />
      )}
    </Card>
  );
}
