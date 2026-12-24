import { render, screen, fireEvent } from "@testing-library/react";
import { expect, it } from "vitest";
import { BUILTIN_CARD_REGISTRY } from "./index";

it("renders saved run_code input and output from a transcript", async () => {
  const Card = BUILTIN_CARD_REGISTRY.run_code;
  const { container } = render(
    <Card
      content={{
        id: "old",
        name: "run_code",
        type: "tool_call",
        status: "done",
        params: { code: "text(42)" },
        result: JSON.stringify([{ type: "text", text: "stored result" }]),
      }}
    />,
  );
  fireEvent.click(container.querySelector("summary")!);
  expect(await screen.findByText("stored result")).toBeInTheDocument();
  expect(screen.getByText("text(42)")).toBeInTheDocument();
});
