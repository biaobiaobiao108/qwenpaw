import { renderWithProviders } from "@/test/common_setup";
import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { chatApi } from "@/api/modules/chat";
import { HistoryTitles } from "./HistoryTitles";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, number>) =>
      key === "agentConfig.titlesDone"
        ? values?.updated + " / " + values?.total
        : key,
  }),
}));
it("asks before spending model calls and processes history sequentially", async () => {
  const first = Promise.withResolvers<{ updated: boolean }>();
  const list = vi
    .spyOn(chatApi, "titleCandidates")
    .mockResolvedValue(["one", "two"]);
  const generate = vi
    .spyOn(chatApi, "generateChatTitle")
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ updated: true });
  try {
    renderWithProviders(<HistoryTitles agentId="work" />);
    fireEvent.click(screen.getByRole("button"));
    const dialog = await screen.findByRole("dialog");
    expect(list).toHaveBeenCalledWith("work");
    expect(generate).not.toHaveBeenCalled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: /确\s*认|confirm/i }),
    );
    await waitFor(() => expect(generate).toHaveBeenCalledWith("work", "one"));
    expect(generate).toHaveBeenCalledTimes(1);
    first.resolve({ updated: true });
    await waitFor(() => expect(generate).toHaveBeenCalledWith("work", "two"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain("2 / 2"),
    );
  } finally {
    list.mockRestore();
    generate.mockRestore();
  }
});
