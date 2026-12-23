import { useTranslation } from "react-i18next";
import type { TurnProgressFrame } from "./chatTransport";
import styles from "./index.module.less";

export function TurnProgress({ progress }: { progress: TurnProgressFrame }) {
  const { t } = useTranslation();
  const plan = progress.plan ?? [];
  const done = plan.filter((s) => s.status === "completed").length;
  return (
    <details className={styles.turnProgress}>
      <summary>
        {t("chat.turnProgress.title")}
        {progress.phase_detail ? ` · ${progress.phase_detail}` : ""}
      </summary>
      <div className={styles.turnProgressBody}>
        {plan.length > 0 && (
          <ol>
            {plan.map((step) => (
              <li key={step.title}>
                {step.title} · {step.status}
                {step.verified ? ` · ${t("chat.turnProgress.verified")}` : ""}
              </li>
            ))}
          </ol>
        )}
        <p>
          {t("chat.turnProgress.plan", {
            done,
            total: plan.length,
          })}
          {" · "}
          {t("chat.turnProgress.tools", { count: progress.tool_calls ?? 0 })}
          {typeof progress.tokens === "number"
            ? ` · ${t("chat.turnProgress.tokens", {
                count: progress.tokens,
                estimated: progress.estimated_tokens
                  ? t("chat.turnProgress.estimated")
                  : "",
              })}`
            : ""}
        </p>
        {progress.completion_blocker && <p>{progress.completion_blocker}</p>}
      </div>
    </details>
  );
}
