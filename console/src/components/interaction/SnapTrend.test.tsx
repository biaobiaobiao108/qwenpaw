import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SnapTrend } from "./SnapTrend";

vi.mock("@number-flow/react", () => ({
  default: ({ value }: { value: number }) => <b>{value}</b>,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ i18n: { language: "en" } }),
}));
vi.mock("../../contexts/ThemeContext", () => ({
  useTheme: () => ({ isDark: false, previewTheme: {} }),
}));
const data = [
  { date: "2026-09-20", model: "Qwen", value: 120 },
  { date: "2026-09-22", model: "Qwen", value: 360 },
];

describe("SnapTrend", () => {
  it("links discrete keyboard-accessible selection to the readout", () => {
    render(<SnapTrend data={data} seriesField="model" label="Date" />);
    expect(screen.getByText("360")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("slider"), { target: { value: "0" } });
    expect(screen.getByText("120")).toBeInTheDocument();
    expect(screen.getByRole("slider")).toHaveAttribute(
      "aria-valuetext",
      "2026-09-20",
    );
  });

  it("snaps pointer movement over the plot to the same point as the readout", () => {
    render(<SnapTrend data={data} seriesField="model" label="Date" compact />);
    const plot = screen.getByTestId("plot");
    const event = new Event("pointermove", { bubbles: true });
    Object.assign(event, { pointerType: "mouse", clientX: 44 });
    fireEvent(plot, event);
    expect(screen.getByText("120")).toBeInTheDocument();
    expect(screen.getByRole("slider")).toHaveAttribute(
      "aria-valuetext",
      "2026-09-20",
    );
  });

  it("resolves selection against refreshed data without inventing a missing date", () => {
    const { rerender } = render(
      <SnapTrend data={data} seriesField="model" label="Date" />,
    );
    fireEvent.change(screen.getByRole("slider"), { target: { value: "0" } });
    rerender(<SnapTrend data={[data[1]!]} seriesField="model" label="Date" />);
    expect(screen.getByText("360")).toBeInTheDocument();
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
    expect(screen.queryByText("2026-09-20")).not.toBeInTheDocument();
  });

  it("does not present missing values as zero", () => {
    render(
      <SnapTrend
        data={[{ ...data[0]!, value: null }]}
        seriesField="model"
        label="Date"
      />,
    );
    const readout = screen.getByText("—").closest("span");
    expect(readout?.textContent).toContain("Qwen");
    // The readout shows a dash for the missing value, not 0. (The chart
    // axis legitimately has a 0 tick, so scope the check to the readout.)
    expect(readout?.textContent).not.toMatch(/\b0\b/);
  });
});
