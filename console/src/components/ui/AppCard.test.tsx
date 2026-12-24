import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AppCard } from "./AppCard";

describe("AppCard", () => {
  it("renders title and info as body lines above the content", () => {
    render(
      <AppCard title="Card title" info="Card info">
        Card body
      </AppCard>,
    );
    expect(screen.getByText("Card title")).toBeTruthy();
    expect(screen.getByText("Card info")).toBeTruthy();
    expect(screen.getByText("Card body")).toBeTruthy();
    expect(document.querySelector(".ant-card-head")).toBeNull();
  });

  it("keeps the caller's body style over the zero-padding default", () => {
    render(<AppCard styles={{ body: { padding: 24 } }}>Padded</AppCard>);
    const body = document.querySelector(".ant-card-body") as HTMLElement;
    expect(body.style.padding).toBe("24px");
  });
});
