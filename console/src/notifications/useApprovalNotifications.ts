import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { PendingApproval } from "../api/modules/console";
import { BrowserApprovalNotifier } from "./browserApprovals";
import { useNotificationPreferences } from "./preferences";
import type { ApprovalNotificationTarget } from "./approvalNavigation";

export function useApprovalNotifications(
  openApproval: (target?: ApprovalNotificationTarget) => void,
) {
  const preferences = useNotificationPreferences();
  const enabled = preferences.enabled && preferences.approval;
  const always = preferences.approvalTiming === "always";
  const { t } = useTranslation();
  const latest = useRef({ t, openApproval });
  latest.current = { t, openApproval };
  const notifier = useRef<BrowserApprovalNotifier | undefined>(undefined);

  useEffect(() => {
    const browser = new BrowserApprovalNotifier(
      () => ({
        title: latest.current.t("approvalNotifications.title"),
        body: (tool) =>
          latest.current.t("approvalNotifications.body", { tool }),
      }),
      (approval) =>
        latest.current.openApproval({
          requestId: approval.request_id,
          rootSessionId: approval.root_session_id,
          agentId: approval.owner_agent_id || approval.agent_id,
        }),
    );
    notifier.current = browser;
    return () => browser.dispose();
  }, []);

  useEffect(() => {
    if (!enabled) notifier.current?.closeAll();
    else notifier.current?.reconsider();
  }, [enabled, always]);

  return useCallback((approvals: PendingApproval[]) => {
    notifier.current?.update(approvals);
  }, []);
}
