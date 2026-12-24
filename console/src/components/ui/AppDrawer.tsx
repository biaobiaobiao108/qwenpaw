import { Drawer as AntdDrawer, type DrawerProps } from "antd";
import { X } from "lucide-react";
import styles from "./AppDrawer.module.less";

export type AppDrawerProps = DrawerProps & {
  showDivider?: boolean;
};

/**
 * Drawer layout formerly provided by @agentscope-ai/design: divider-free
 * header/footer by default, close icon reversed to the header's end.
 */
export function AppDrawer({
  showDivider = true,
  className,
  closeIcon,
  styles: drawerStyles,
  ...rest
}: AppDrawerProps) {
  const semanticStyles =
    drawerStyles &&
    typeof drawerStyles === "object" &&
    !Array.isArray(drawerStyles)
      ? drawerStyles
      : undefined;
  return (
    <AntdDrawer
      {...rest}
      closeIcon={
        closeIcon ?? (
          <X size={24} aria-hidden="true" className={styles.closeIcon} />
        )
      }
      className={`qwenpaw-spark-drawer ${showDivider ? "qwenpaw-spark-show-divider" : ""} ${className ?? ""}`.trim()}
      styles={{
        ...(semanticStyles ?? {}),
        header: { padding: "16px 20px", ...(semanticStyles?.header ?? {}) },
        body: { padding: 20, ...(semanticStyles?.body ?? {}) },
        footer: { padding: "16px 20px", ...(semanticStyles?.footer ?? {}) },
      }}
    />
  );
}
