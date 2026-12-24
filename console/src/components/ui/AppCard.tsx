import { Card as AntdCard, type CardProps } from "antd";
import type { ReactNode } from "react";
import styles from "./AppCard.module.less";

export type AppCardProps = Omit<CardProps, "title"> & {
  title?: ReactNode;
  info?: ReactNode;
};

/**
 * Card layout formerly provided by @agentscope-ai/design: the title and
 * info lines are body content, so the body padding is zero and hit-area
 * cards keep their own padding from the caller.
 */
export function AppCard({
  title,
  info,
  children,
  className,
  styles: cardStyles,
  ...rest
}: AppCardProps) {
  const bodyStyle =
    cardStyles && typeof cardStyles === "object" ? cardStyles.body : undefined;
  return (
    <AntdCard
      {...rest}
      title={null}
      className={`qwenpaw-spark-card ${className ?? ""}`}
      styles={{
        ...(cardStyles && typeof cardStyles === "object" ? cardStyles : {}),
        body: { padding: 0, ...(bodyStyle ?? {}) },
      }}
    >
      <div className={`qwenpaw-spark-card-wrapper ${styles.wrapper}`}>
        {title ? <div className={styles.title}>{title}</div> : null}
        {info ? <div className={styles.info}>{info}</div> : null}
        {children ? <div>{children}</div> : null}
      </div>
    </AntdCard>
  );
}
