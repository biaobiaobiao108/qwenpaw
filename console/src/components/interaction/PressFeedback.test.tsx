import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { animate } from "motion";
import { PressFeedback } from "./PressFeedback";

vi.mock("motion", () => ({
  animate: vi.fn(
    (
      element: HTMLElement,
      values: { scale: number },
      options: { onComplete: () => void },
    ) => {
      element.style.scale = String(values.scale);
      queueMicrotask(options.onComplete);
      return { stop: vi.fn() };
    },
  ),
}));
afterEach(() => vi.restoreAllMocks());

describe("PressFeedback", () => {
  it("resets a held button when reduced motion becomes enabled after compression settles", async () => {
    const preference = new EventTarget();
    vi.spyOn(window, "matchMedia").mockReturnValue(
      Object.assign(preference, { matches: false }) as MediaQueryList,
    );
    render(
      <>
        <PressFeedback />
        <button data-press>Action</button>
      </>,
    );
    const button = screen.getByRole("button");
    fireEvent.keyDown(button, { key: " " });
    await act(async () => {});
    expect(button.style.scale).toBe("0.96");
    act(() => preference.dispatchEvent(new Event("change")));
    expect(button.style.scale).toBe("1");
  });
  it("releases keyboard compression when focus leaves the button", async () => {
    render(
      <>
        <PressFeedback />
        <button data-press>Action</button>
      </>,
    );
    const button = screen.getByRole("button");
    fireEvent.keyDown(button, { key: " " });
    await act(async () => {});
    fireEvent.focusOut(button);
    expect(button.style.scale).toBe("1");
  });

  it("snaps a popover trigger straight to resting size on release without a spring-back", async () => {
    render(
      <>
        <PressFeedback />
        <button data-press aria-haspopup="dialog" aria-expanded={false}>
          Menu
        </button>
      </>,
    );
    const button = screen.getByRole("button", { name: "Menu" });
    fireEvent.keyDown(button, { key: " " });
    await act(async () => {});
    expect(button.style.scale).toBe("0.96");
    vi.mocked(animate).mockClear();
    fireEvent.keyUp(button, { key: " " });
    expect(button.style.scale).toBe("1");
    expect(animate).not.toHaveBeenCalled();
  });

  it("springs a plain button back on release", async () => {
    render(
      <>
        <PressFeedback />
        <button data-press>Plain</button>
      </>,
    );
    const button = screen.getByRole("button", { name: "Plain" });
    fireEvent.keyDown(button, { key: " " });
    await act(async () => {});
    vi.mocked(animate).mockClear();
    fireEvent.keyUp(button, { key: " " });
    expect(animate).toHaveBeenCalledWith(
      button,
      { scale: 1 },
      expect.objectContaining({ type: "spring" }),
    );
  });
});
