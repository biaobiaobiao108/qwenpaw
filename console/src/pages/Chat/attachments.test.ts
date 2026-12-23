import { describe, expect, it, vi } from "vitest";
import {
  buildAttachmentContentItems,
  clearSenderAttachments,
  getSubmissionAttachments,
} from "./attachments";

describe("buildAttachmentContentItems", () => {
  it("maps media types and falls back to file with the given name", () => {
    expect(buildAttachmentContentItems(undefined)).toEqual([]);
    expect(buildAttachmentContentItems([])).toEqual([]);
    const items = buildAttachmentContentItems([
      { url: "a.png", type: "image/png" },
      { url: "b.mp4", type: "video/mp4" },
      { url: "c.mp3", type: "audio/mpeg" },
      { url: "d.pdf", name: "doc.pdf" },
      { url: "e.bin" },
    ]);
    expect(items.map((i) => i.type)).toEqual([
      "image",
      "video",
      "audio",
      "file",
      "file",
    ]);
    expect(items[3]).toMatchObject({ file_name: "doc.pdf" });
    expect(items[4]).toMatchObject({ file_name: "file" });
    expect(items[0]).toMatchObject({ image_url: expect.any(String) });
  });
});

describe("getSubmissionAttachments", () => {
  it("prefers attachments over fileList and resolves response urls", () => {
    const fromAttachments = getSubmissionAttachments({
      attachments: [
        { url: "u1", name: "a.png", type: "image/png", size: 10 },
        { name: "no-url" },
      ],
      fileList: [{ url: "ignored" }],
    } as never);
    expect(fromAttachments).toEqual([
      { url: "u1", name: "a.png", type: "image/png", size: 10 },
    ]);
    const fromResponse = getSubmissionAttachments({
      fileList: [
        { response: { url: "r1" }, name: "b.png" },
        { response: { thumbUrl: "t1" }, name: "c.png" },
      ],
    } as never);
    expect(fromResponse.map((f) => f.url)).toEqual(["r1", "t1"]);
    expect(getSubmissionAttachments({} as never)).toEqual([]);
  });
});

describe("clearSenderAttachments", () => {
  it("clicks every remove button inside the sender preview", () => {
    vi.useFakeTimers();
    try {
      const remove = document.createElement("button");
      remove.className = "attachment-list-card-remove";
      const onClick = vi.fn();
      remove.addEventListener("click", onClick);
      const sender = document.createElement("div");
      sender.className = "sender";
      const header = document.createElement("div");
      header.className = "sender-header attachment-list-card";
      header.appendChild(remove);
      sender.appendChild(header);
      document.body.appendChild(sender);
      clearSenderAttachments();
      vi.runAllTimers();
      expect(onClick).toHaveBeenCalledTimes(1);
      sender.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
