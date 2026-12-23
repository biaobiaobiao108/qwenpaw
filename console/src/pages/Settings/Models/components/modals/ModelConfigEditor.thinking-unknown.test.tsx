import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import api from "../../../../../api";
import type { ModelInfo, ProviderInfo } from "../../../../../api/types";
import { renderWithProviders } from "@/test/common_setup";

import { ModelConfigEditor } from "./ModelConfigEditor";

vi.mock("../../../../../api", () => ({
  default: { configureModel: vi.fn() },
}));

vi.mock("./JsonConfigEditor", () => ({
  JsonConfigEditor: () => null,
}));

const provider = { id: "custom" } as ProviderInfo;

function renderEditor() {
  const model = {
    id: "group/test",
    name: "Group Test",
    max_input_length: 131072,
    generate_kwargs: {},
    relay_reasoning: true,
    thinking_enabled: null,
    thinking_budget: null,
    reasoning_effort: null,
    thinking_control: null,
  } as unknown as ModelInfo;
  return renderWithProviders(
    <ModelConfigEditor
      providerId="custom"
      model={model}
      onSaved={vi.fn()}
      onProviderUpdated={vi.fn()}
      onClose={vi.fn()}
    />,
  );
}

describe("ModelConfigEditor unknown thinking control", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.configureModel).mockResolvedValue(provider);
  });

  it("offers effort declaration instead of hiding the control", async () => {
    const user = userEvent.setup();
    renderEditor();
    await user.click(
      screen.getByRole("button", { name: "thinkingControl.declareEffort" }),
    );
    await user.click(screen.getByRole("button", { name: "models.save" }));
    await waitFor(() => expect(api.configureModel).toHaveBeenCalledOnce());
    expect(api.configureModel).toHaveBeenCalledWith(
      "custom",
      "group/test",
      expect.objectContaining({
        thinking_control: expect.objectContaining({
          kind: "effort",
          wire: "compat_effort",
        }),
        reasoning_effort: "medium",
      }),
    );
  });
});
