import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useNotificationPreferences } from "./preferences";
import { BrowserEventNotifier } from "./browserEvents";
import { notificationEventPath } from "./notificationEvents";

export function useSystemNotifications(openPath: (path: string) => void) {
  const { t } = useTranslation();
  const preferences = useNotificationPreferences();
  const latest = useRef({ t, openPath });
  latest.current = { t, openPath };
  const notifier = useRef<BrowserEventNotifier | undefined>(undefined);

  useEffect(() => {
    const browser = new BrowserEventNotifier(
      () => latest.current.t("systemNotifications.conversationComplete"),
      (event) => latest.current.openPath(notificationEventPath(event)),
    );
    notifier.current = browser;
    return () => browser.dispose();
  }, []);

  useEffect(() => {
    if (!preferences.enabled) notifier.current?.closeAll();
  }, [preferences]);

  return useCallback(
    (events: import("./notificationEvents").SystemNotificationEvent[]) => {
      notifier.current?.update(events);
    },
    [],
  );
}
