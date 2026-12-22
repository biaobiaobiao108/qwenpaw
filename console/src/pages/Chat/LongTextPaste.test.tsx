import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LongTextPasteInput } from "./LongTextPaste";

function renderComposer() {
  const ancestorKeyDown = vi.fn();
  const ownKeyDown = vi.fn();
  const pressEnter = vi.fn();
  render(
    <div onKeyDown={ancestorKeyDown}>
      <LongTextPasteInput
        value=""
        onChange={() => {}}
        onKeyDown={ownKeyDown}
        onPressEnter={pressEnter}
      />
    </div>,
  );
  return {
    ancestorKeyDown,
    ownKeyDown,
    pressEnter,
    textarea: screen.getByRole("textbox"),
  };
}

describe("LongTextPasteInput key handling", () => {
  it("stops Space and Enter from reaching the Suggestion Cascader ancestor when no menu is open", () => {
    const { ancestorKeyDown, ownKeyDown, pressEnter, textarea } =
      renderComposer();
    fireEvent.keyDown(textarea, { key: " " });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(ownKeyDown).toHaveBeenCalledTimes(2);
    expect(pressEnter).toHaveBeenCalledTimes(1);
    expect(ancestorKeyDown).not.toHaveBeenCalled();
  });

  it("lets ordinary keys bubble", () => {
    const { ancestorKeyDown, textarea } = renderComposer();
    fireEvent.keyDown(textarea, { key: "a" });
    expect(ancestorKeyDown).toHaveBeenCalledTimes(1);
  });

  it("lets Enter bubble while a suggestion item is active", () => {
    const { ancestorKeyDown, textarea } = renderComposer();
    const marker = document.createElement("div");
    marker.className = "qwenpaw-cascader-menu-item-active";
    document.body.appendChild(marker);
    try {
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(ancestorKeyDown).toHaveBeenCalledTimes(1);
    } finally {
      marker.remove();
    }
  });
});
