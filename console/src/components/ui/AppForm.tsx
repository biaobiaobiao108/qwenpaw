import { Form as AntdForm, type FormProps, type FormItemProps } from "antd";
import { CircleHelp } from "lucide-react";
import React, { type ReactNode } from "react";

export type AppFormProps = Omit<FormProps, "children"> & {
  children?: ReactNode;
};

/**
 * Form layout formerly provided by @agentscope-ai/design: the required
 * asterisk renders after the label text instead of before it.
 */
function sparkRequiredMark(label: ReactNode, info: { required: boolean }) {
  return (
    <>
      {label}
      {info.required ? <span className="spark-required-mark">*</span> : null}
    </>
  );
}

const defaultTooltipIcon = <CircleHelp size={14} aria-hidden="true" />;

function AppFormItem({ tooltip, labelCol, layout, ...rest }: FormItemProps) {
  const mergedTooltip = !tooltip
    ? tooltip
    : typeof tooltip === "object" && !React.isValidElement(tooltip)
      ? {
          ...(tooltip as Record<string, unknown>),
          icon: (tooltip as { icon?: ReactNode }).icon ?? defaultTooltipIcon,
        }
      : { title: tooltip as ReactNode, icon: defaultTooltipIcon };
  return (
    <AntdForm.Item
      {...rest}
      tooltip={mergedTooltip as FormItemProps["tooltip"]}
      labelCol={
        labelCol ?? (layout === "vertical" ? { flex: "unset" } : undefined)
      }
    />
  );
}

type AppFormType = typeof AntdForm & {
  Item: typeof AppFormItem;
};

function AppFormComponent({ requiredMark, ...rest }: AppFormProps) {
  void requiredMark;
  return (
    <AntdForm
      {...rest}
      // The design Form overwrote requiredMark unconditionally, so forms
      // that pass requiredMark={false} still show the trailing asterisk.
      // Keep that rendered behavior; the prop is accepted and ignored.
      requiredMark={sparkRequiredMark}
      className={`qwenpaw-spark-form ${rest.className ?? ""}`}
    />
  );
}

const AppForm = Object.assign(AppFormComponent, AntdForm) as AppFormType;
AppForm.Item = AppFormItem;
AppFormItem.useStatus = AntdForm.Item.useStatus;

export { AppForm };
