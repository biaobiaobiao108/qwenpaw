import { Button, Input, Select } from "antd";
import { AppForm } from "../../../../../components/ui/AppForm";
import { AppModal } from "../../../../../components/ui/AppModal";
import { useEffect, useState } from "react";
import api from "../../../../../api";
import { useTranslation } from "react-i18next";
import { useAppMessage } from "../../../../../hooks/useAppMessage";
import styles from "../../index.module.less";

interface CustomProviderModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}

export function CustomProviderModal({
  open,
  onClose,
  onSaved,
}: CustomProviderModalProps) {
  const { t } = useTranslation();
  const { message } = useAppMessage();
  const [saving, setSaving] = useState(false);
  const [form] = AppForm.useForm();

  useEffect(() => {
    if (!open) return;
    setSaving(false);
    form.resetFields();
  }, [form, open]);

  const handleSave = async () => {
    try {
      setSaving(true);
      const values = await form.validateFields();
      const providerName = values.name.trim();
      await api.createCustomProvider({
        id: values.id.trim(),
        name: providerName,
        default_base_url: values.default_base_url.trim(),
        api_key: values.api_key?.trim() || "",
        chat_model: values.chat_model || "OpenAIChatModel",
      });
      await onSaved();
      message.success(t("models.configurationSaved", { name: providerName }));
      onClose();
    } catch (error) {
      if (error && typeof error === "object" && "errorFields" in error) {
        return;
      }
      const errorMessage =
        error instanceof Error
          ? error.message
          : t("models.providerCreateFailed");
      message.error(errorMessage);
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppModal
      title={t("models.addProviderTitle")}
      open={open}
      onCancel={onClose}
      width={720}
      className={styles.modelManageModal}
      footer={
        <div className={styles.modalActionRow}>
          <Button disabled={saving} onClick={onClose}>
            {t("models.cancel")}
          </Button>
          <Button type="primary" loading={saving} onClick={handleSave}>
            {t("models.save")}
          </Button>
        </div>
      }
      destroyOnHidden
    >
      <AppForm
        form={form}
        layout="vertical"
        style={{ marginTop: 16 }}
        initialValues={{ chat_model: "OpenAIChatModel" }}
      >
        <AppForm.Item
          name="id"
          label={t("models.providerIdLabel")}
          extra={t("models.providerIdHint")}
          rules={[
            { required: true, message: t("models.providerIdLabel") },
            {
              pattern: /^[a-z][a-z0-9_-]{0,63}$/,
              message: t("models.providerIdHint"),
            },
          ]}
        >
          <Input placeholder={t("models.providerIdPlaceholder")} />
        </AppForm.Item>

        <AppForm.Item
          name="name"
          label={t("models.providerNameLabel")}
          rules={[{ required: true, message: t("models.providerNameLabel") }]}
        >
          <Input placeholder={t("models.providerNamePlaceholder")} />
        </AppForm.Item>

        <AppForm.Item
          name="default_base_url"
          label={t("models.defaultBaseUrlLabel")}
          rules={[
            {
              required: true,
              message: t("models.pleaseEnterBaseURL"),
            },
            {
              validator: (_: unknown, value?: string) => {
                if (!value?.trim()) return Promise.resolve();
                try {
                  const url = new URL(value.trim());
                  if (!["http:", "https:"].includes(url.protocol)) {
                    throw new Error();
                  }
                  return Promise.resolve();
                } catch {
                  return Promise.reject(
                    new Error(t("models.pleaseEnterValidURL")),
                  );
                }
              },
            },
          ]}
        >
          <Input placeholder={t("models.defaultBaseUrlPlaceholder")} />
        </AppForm.Item>

        <AppForm.Item name="api_key" label={t("models.apiKey")}>
          <Input.Password placeholder={t("models.enterApiKeyOptional")} />
        </AppForm.Item>

        <AppForm.Item
          name="chat_model"
          label={t("models.protocol")}
          rules={[
            {
              required: true,
              message: t("models.selectProtocol"),
            },
          ]}
          extra={t("models.protocolHint")}
        >
          <Select
            options={[
              {
                value: "OpenAIChatModel",
                label: t("models.protocolOpenAI"),
              },
              {
                value: "OpenAIResponseModel",
                label: t("models.protocolOpenAIResponse"),
              },
              {
                value: "AnthropicChatModel",
                label: t("models.protocolAnthropic"),
              },
            ]}
          />
        </AppForm.Item>
      </AppForm>
    </AppModal>
  );
}
