import { expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { ToolInfo } from "../../../api/modules/tools";
const mocks = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock("../../../api/request", () => ({ request: mocks.read }));
vi.mock("../../../api/modules/tools", () => ({
  toolsApi: { updateToolConfig: mocks.save },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
import { Capabilities } from "./Capabilities";
it("uses the selected agent and saves group changes in one edit", async () => {
  mocks.read.mockResolvedValue({
    native_search: "off",
    dynamic_loading: null,
    model: "gpt-5",
    auto: "responses",
  });
  mocks.save.mockResolvedValue({ status: "ok" });
  const refresh = vi.fn().mockResolvedValue(undefined);
  render(
    <Capabilities
      agent="alice"
      disabled={false}
      refresh={refresh}
      tools={
        [
          { name: "read_file", enabled: true },
          { name: "write_file", enabled: false },
        ] as ToolInfo[]
      }
    />,
  );
  const select = await screen.findByRole("combobox", {
    name: "tools.webSearchProviderLabel",
  });
  expect(mocks.read).toHaveBeenCalledWith("/tools/capabilities/config", {
    headers: { "X-Agent-Id": "alice" },
  });
  fireEvent.change(select, { target: { value: "auto" } });
  await screen.findByText(/gpt-5 · responses/);
  expect(mocks.save).toHaveBeenLastCalledWith(
    "capabilities",
    { native_search: "auto" },
    "alice",
  );
  const loading = screen.getByRole("combobox", { name: "tools.dynamic" });
  expect(loading).toHaveValue("auto");
  fireEvent.change(loading, { target: { value: "on" } });
  await waitFor(() => expect(loading).toHaveValue("on"));
  expect(mocks.save).toHaveBeenLastCalledWith(
    "capabilities",
    { dynamic_loading: true },
    "alice",
  );
  fireEvent.change(loading, { target: { value: "off" } });
  await waitFor(() => expect(loading).toHaveValue("off"));
  expect(mocks.save).toHaveBeenLastCalledWith(
    "capabilities",
    { dynamic_loading: false },
    "alice",
  );
  fireEvent.change(loading, { target: { value: "auto" } });
  await waitFor(() => expect(loading).toHaveValue("auto"));
  expect(mocks.save).toHaveBeenLastCalledWith(
    "capabilities",
    { dynamic_loading: null },
    "alice",
  );
  fireEvent.click(screen.getByRole("switch", { name: "tools.groups.files" }));
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(mocks.save).toHaveBeenLastCalledWith(
    "capabilities",
    { enabled_tools: { read_file: true, write_file: true } },
    "alice",
  );
});
