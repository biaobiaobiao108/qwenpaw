import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { AppModal } from "./AppModal";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}));

describe("AppModal", () => {
  it("renders the title-row close button and fires onCancel", () => {
    const onCancel = vi.fn();
    render(
      <AppModal open title="Settings" onCancel={onCancel}>
        Body
      </AppModal>,
    );
    expect(screen.getByText("Settings")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("hides the close button when closable is false", () => {
    render(
      <AppModal open closable={false} title="Locked">
        Body
      </AppModal>,
    );
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("exposes the antd static modal APIs", () => {
    expect(typeof AppModal.confirm).toBe("function");
    expect(typeof AppModal.useModal).toBe("function");
    expect(AppModal.SMALL_WIDTH).toBe(640);
  });
});
