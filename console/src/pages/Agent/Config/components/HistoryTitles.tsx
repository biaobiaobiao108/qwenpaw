import { AppModal } from "@/components/ui/AppModal";
import { chatApi } from "@/api/modules/chat";
import { SESSION_LIST_REFRESH_EVENT } from "@/stores/sessionListStore";
import { Button } from "antd";
import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
export function HistoryTitles({ agentId }: { agentId: string }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [candidates, setCandidates] = useState<string[]>([]);
  const stopped = useRef(false);
  useEffect(
    () => () => {
      stopped.current = true;
    },
    [],
  );
  async function generate(ids?: string[]) {
    stopped.current = false;
    setBusy(true);
    setStatus("");
    try {
      if (!ids) {
        const pending = await chatApi.titleCandidates(agentId);
        if (!pending.length) setStatus(t("agentConfig.noTitles"));
        if (!stopped.current) setCandidates(pending);
        return;
      }
      setCandidates([]);
      let updated = 0;
      for (const [index, id] of ids.entries()) {
        if (stopped.current) break;
        setStatus(
          t("agentConfig.titleProgress", { done: index, total: ids.length }),
        );
        const result = await chatApi.generateChatTitle(agentId, id);
        if (result.updated) updated++;
      }
      setStatus(t("agentConfig.titlesDone", { updated, total: ids.length }));
    } catch (error) {
      console.error("Chat title generation failed", error);
      setStatus(t("agentConfig.titlesFailed"));
    } finally {
      setBusy(false);
      if (ids) document.dispatchEvent(new Event(SESSION_LIST_REFRESH_EVENT));
    }
  }
  return (
    <div>
      <Button loading={busy} onClick={() => void generate()}>
        {t("agentConfig.historyTitles")}
      </Button>{" "}
      {busy && (
        <Button
          type="text"
          onClick={() => {
            stopped.current = true;
          }}
        >
          {t("common.cancel")}
        </Button>
      )}
      <span role="status">{status}</span>
      <AppModal
        open={candidates.length > 0}
        title={t("agentConfig.historyTitles")}
        okText={t("common.confirm")}
        cancelText={t("common.cancel")}
        onOk={() => void generate(candidates)}
        onCancel={() => setCandidates([])}
      >
        {t("agentConfig.confirmTitles", { count: candidates.length })}
      </AppModal>
    </div>
  );
}
