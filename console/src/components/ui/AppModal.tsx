import { Modal as AntdModal, type ModalProps } from "antd";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import styles from "./AppModal.module.less";

export type AppModalProps = Omit<ModalProps, "title" | "closable"> & {
  title?: ReactNode;
  closable?: boolean;
  /** Former SparkModal footer note, rendered at the footer's left edge. */
  info?: ReactNode;
  showDivider?: boolean;
};

function AppModalComponent({
  title,
  closable = true,
  info,
  showDivider = true,
  footer,
  onCancel,
  closeIcon,
  wrapClassName,
  rootClassName,
  className,
  styles: modalStyles,
  ...rest
}: AppModalProps) {
  const { t } = useTranslation();
  const semanticStyles =
    modalStyles &&
    typeof modalStyles === "object" &&
    !Array.isArray(modalStyles)
      ? modalStyles
      : undefined;
  const mergedFooter: ModalProps["footer"] =
    footer === undefined
      ? (originNode) =>
          info ? (
            <div className={styles.footerWrapper}>
              <span className={styles.footerInfo}>{info}</span>
              <div className={styles.footerActions}>{originNode}</div>
            </div>
          ) : (
            originNode
          )
      : footer;
  return (
    <AntdModal
      {...rest}
      title={
        title ? (
          <div className={styles.titleWrapper}>
            <div className={styles.titleText}>{title}</div>
            {closable ? (
              <button
                type="button"
                aria-label={t("common.close", { defaultValue: "Close" })}
                className={styles.titleClose}
                onClick={(event) => {
                  if (typeof onCancel === "function") onCancel(event);
                }}
              >
                <X size={16} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : undefined
      }
      closable={false}
      closeIcon={closeIcon ?? null}
      footer={mergedFooter}
      onCancel={onCancel}
      wrapClassName={`animate-in ${wrapClassName ?? ""}`.trim()}
      rootClassName={`qwenpaw-spark-modal ${showDivider ? "qwenpaw-spark-show-divider" : ""} ${rootClassName ?? ""}`.trim()}
      className={`qwenpaw-spark-modal-dialog ${className ?? ""}`}
      styles={{
        ...(semanticStyles ?? {}),
        header: {
          padding: "18px 20px",
          marginBottom: 0,
          ...(semanticStyles?.header ?? {}),
        },
        body: { padding: 20, ...(semanticStyles?.body ?? {}) },
        footer: {
          padding: "16px 20px",
          marginTop: 0,
          ...(semanticStyles?.footer ?? {}),
        },
        container: { padding: 0, ...(semanticStyles?.container ?? {}) },
      }}
    />
  );
}

type AppModalType = typeof AppModalComponent & {
  useModal: typeof AntdModal.useModal;
  confirm: typeof AntdModal.confirm;
  info: typeof AntdModal.info;
  warning: typeof AntdModal.warning;
  error: typeof AntdModal.error;
  success: typeof AntdModal.success;
  SMALL_WIDTH: number;
  MEDIUM_WIDTH: number;
  LARGE_WIDTH: number;
};

export const AppModal = Object.assign(AppModalComponent, {
  useModal: AntdModal.useModal,
  confirm: AntdModal.confirm,
  info: AntdModal.info,
  warning: AntdModal.warning,
  error: AntdModal.error,
  success: AntdModal.success,
  SMALL_WIDTH: 640,
  MEDIUM_WIDTH: 800,
  LARGE_WIDTH: 960,
}) as AppModalType;
