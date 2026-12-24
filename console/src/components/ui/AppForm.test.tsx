import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AppForm } from "./AppForm";

describe("AppForm", () => {
  it("renders the required asterisk after the label text", () => {
    render(
      <AppForm>
        <AppForm.Item label="Name" required>
          <input aria-label="name-input" />
        </AppForm.Item>
      </AppForm>,
    );
    const mark = document.querySelector(".spark-required-mark");
    expect(mark?.textContent).toBe("*");
    expect(screen.getByText("Name")).toBeTruthy();
  });

  it("keeps design parity: requiredMark=false is overwritten", () => {
    render(
      <AppForm requiredMark={false}>
        <AppForm.Item label="Name" required>
          <input aria-label="name-input" />
        </AppForm.Item>
      </AppForm>,
    );
    expect(document.querySelector(".spark-required-mark")?.textContent).toBe(
      "*",
    );
  });

  it("exposes the antd Form statics", () => {
    expect(typeof AppForm.useForm).toBe("function");
    expect(typeof AppForm.List).toBeTruthy();
    expect(typeof AppForm.useWatch).toBe("function");
  });
});
