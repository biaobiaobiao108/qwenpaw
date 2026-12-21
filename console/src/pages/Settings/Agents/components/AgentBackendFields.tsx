import { useEffect } from "react";
import { Form, Input } from "antd";
import { PawPrint } from "lucide-react";
import { useTranslation } from "react-i18next";

import styles from "./AgentBackendFields.module.less";

interface AgentBackendFieldsProps {
  form: ReturnType<typeof Form.useForm>[0];
  open: boolean;
}

function StoredSettings() {
  return null;
}

export function AgentBackendFields({ form, open }: AgentBackendFieldsProps) {
  const { t } = useTranslation();
  const backend =
    (Form.useWatch("backend", form) as string | undefined) ?? "qwenpaw";

  useEffect(() => {
    if (open && !form.getFieldValue("backend")) {
      form.setFieldsValue({ backend: "qwenpaw", backend_settings: {} });
    }
  }, [form, open]);

  return (
    <section className={styles.section}>
      <Form.Item name="backend" hidden>
        <Input />
      </Form.Item>
      <Form.Item name="backend_settings" hidden>
        <StoredSettings />
      </Form.Item>
      <div className={styles.sectionHeading}>
        <span className={styles.eyebrow}>{t("agent.backend.eyebrow")}</span>
        <h3>{t("agent.backend.typeTitle")}</h3>
        <p>{t("agent.backend.typeDescription")}</p>
      </div>
      <div className={styles.typeGrid}>
        <button
          type="button"
          className={`${styles.typeCard} ${
            backend === "qwenpaw" ? styles.selected : ""
          }`}
          aria-pressed={backend === "qwenpaw"}
          onClick={() =>
            form.setFieldsValue({ backend: "qwenpaw", backend_settings: {} })
          }
        >
          <span className={styles.typeIcon}>
            <PawPrint size={20} />
          </span>
          <span className={styles.typeCopy}>
            <strong>{t("agent.backend.nativeTitle")}</strong>
            <small>{t("agent.backend.nativeDescription")}</small>
          </span>
          <span className={styles.radioMark} aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
