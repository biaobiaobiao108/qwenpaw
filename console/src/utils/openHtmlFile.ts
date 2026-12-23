/* eslint-disable no-restricted-syntax -- popup/blob handling lives here by design */
/** Open raw HTML in a new browser context across browser and desktop shells. */
import { buildAuthHeaders } from "../api/authHeaders";
import { workspaceApi } from "../api/modules/workspace";
import type { WorkspaceRoot } from "../features/files-workspace/types";
import { getPyWebViewApi } from "./pywebview";

interface OpenHtmlFileOptions {
  content: string;
  filePath: string;
  chatId?: string;
  projectDirOverride?: string;
  root?: WorkspaceRoot;
  workspaceBacked?: boolean;
}

function workspaceHeaders(
  chatId?: string,
  projectDirOverride?: string,
): Record<string, string> {
  return {
    ...buildAuthHeaders(),
    ...(chatId ? { "X-Chat-Id": chatId } : {}),
    ...(!chatId && projectDirOverride
      ? { "X-Session-Project-Dir": projectDirOverride }
      : {}),
  };
}

function openSandboxedHtml(content: string): void {
  const popup = window.open("about:blank", "_blank");
  if (!popup) return;
  popup.opener = null;
  const doc = popup.document;
  doc.open();
  doc.write(
    '<!doctype html><html><head><meta charset="utf-8"><title>HTML Preview</title>' +
      "<style>html,body{margin:0;width:100%;height:100%;overflow:hidden}" +
      "iframe{display:block;width:100%;height:100%;border:0}</style></head>" +
      '<body><iframe id="preview" sandbox="allow-scripts"></iframe></body></html>',
  );
  doc.close();
  const frame = doc.getElementById("preview");
  if (frame?.tagName === "IFRAME") {
    (frame as HTMLIFrameElement).srcdoc = content;
  }
}

export function openHtmlFile(options: OpenHtmlFileOptions): void {
  const {
    content,
    filePath,
    chatId,
    projectDirOverride,
    root = "project",
    workspaceBacked = false,
  } = options;
  const resolverUrl = workspaceApi.getHtmlFileUriUrl(filePath, root);
  const headers = workspaceHeaders(chatId, projectDirOverride);
  const pywebviewApi = getPyWebViewApi();

  if (workspaceBacked && pywebviewApi?.open_workspace_html) {
    void pywebviewApi
      .open_workspace_html(resolverUrl, headers)
      .catch((error: unknown) =>
        console.warn("[html-preview] Native open failed", error),
      );
    return;
  }

  openSandboxedHtml(content);
}
