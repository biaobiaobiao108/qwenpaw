import type { IAgentScopeRuntimeWebUIInputData } from "@agentscope-ai/chat";
import { toStoredName } from "./utils";

export function buildAttachmentContentItems(
  attachments: Array<{ url: string; name?: string; type?: string }> | undefined,
): Array<{ type: string; [key: string]: unknown }> {
  if (!attachments || attachments.length === 0) return [];
  return attachments.map((a) => {
    const storedUrl = toStoredName(a.url);
    if (a.type?.startsWith("image/")) {
      return { type: "image", image_url: storedUrl };
    }
    if (a.type?.startsWith("video/")) {
      return { type: "video", video_url: storedUrl };
    }
    if (a.type?.startsWith("audio/")) {
      return { type: "audio", data: storedUrl };
    }
    return { type: "file", file_url: storedUrl, file_name: a.name || "file" };
  });
}

/**
 * Read completed SDK uploads from the immutable beforeSubmit payload.
 * CoPaw still owns queue execution, but attachment identity must come from
 * the submission snapshot rather than from the textarea or DOM preview.
 */
export function getSubmissionAttachments(
  data: IAgentScopeRuntimeWebUIInputData,
): Array<{ url: string; name?: string; type?: string; size?: number }> {
  const files =
    data.attachments && data.attachments.length > 0
      ? data.attachments
      : (data.fileList ?? []);
  return files.flatMap((file) => {
    const response =
      file.response && typeof file.response === "object"
        ? (file.response as { url?: unknown; thumbUrl?: unknown })
        : undefined;
    const url =
      (typeof file.url === "string" && file.url) ||
      (typeof response?.url === "string" && response.url) ||
      (typeof file.thumbUrl === "string" && file.thumbUrl) ||
      (typeof response?.thumbUrl === "string" && response.thumbUrl) ||
      "";
    if (!url) return [];
    return [
      {
        url,
        name: file.name,
        type: file.type,
        size: file.size,
      },
    ];
  });
}

/**
 * Clear the SDK Sender's attachment preview by clicking all remove buttons.
 * Deferred to next tick so React commits pending state updates first.
 */
export function clearSenderAttachments(): void {
  setTimeout(() => {
    const senderRoot = document
      .querySelector('[class*="sender-header"] [class*="attachment-list-card"]')
      ?.closest('[class*="sender"]');
    if (senderRoot) {
      const removeBtns = senderRoot.querySelectorAll<HTMLButtonElement>(
        'button[class*="attachment-list-card-remove"]',
      );
      removeBtns.forEach((btn) => {
        btn.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
    }
  }, 0);
}
