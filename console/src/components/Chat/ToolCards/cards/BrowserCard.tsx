/** BrowserCard — presentation for the Browser SDK tool. */

import React from "react";
import { Globe as ChromeOutlined } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { ToolCallContent } from "../shared/types";
import { DefaultBlock, ToolCardShell } from "../shared";
import { stringifyResult } from "../shared/utils";

export interface BrowserCardProps {
  content: ToolCallContent;
  isStreaming?: boolean;
}

const TEACHING_PREFIXES = ["[RETRYABLE]", "[ASK_HUMAN]"];

/** Teaching-class outcomes read as in-loop guidance, not failures. */
export function isTeachingBrowserError(resultText: string): boolean {
  const trimmed = resultText.trimStart();
  return TEACHING_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

const BrowserCard: React.FC<BrowserCardProps> = ({ content, isStreaming }) => {
  const { t } = useTranslation();
  const params = content.params || {};
  const code = typeof params.code === "string" ? params.code : "";
  const resultText = stringifyResult(content.result);
  const title = t("tool.execute", { tool: "browser" });

  const shellContent: ToolCallContent =
    content.status === "error" && isTeachingBrowserError(resultText)
      ? { ...content, status: "done" }
      : content;

  return (
    <ToolCardShell
      content={shellContent}
      isStreaming={isStreaming}
      icon={<ChromeOutlined size="1em" />}
      title={title}
    >
      {code && (
        <DefaultBlock title="Code" content={code} language="javascript" />
      )}
      {resultText && (
        <DefaultBlock title="Output" content={resultText} language="text" />
      )}
    </ToolCardShell>
  );
};

export default BrowserCard;
