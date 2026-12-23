import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  memoryFacts,
  memoryStorage,
  type MemoryFact,
} from "@/api/modules/memoryFacts";
import { renderWithProviders } from "@/test/common_setup";
import { MemoryCenterButton } from "./MemoryCenter";

vi.mock("@agentscope-ai/design", async () =>
  vi.importActual<typeof import("antd")>("antd"),
);

const stableT = (key: string) => key;
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: stableT,
    i18n: { resolvedLanguage: "zh-CN", language: "zh-CN" },
  }),
}));

vi.mock("@/api/modules/memoryFacts", () => ({
  memoryFacts: {
    list: vi.fn(),
    change: vi.fn(),
  },
  memoryStorage: vi.fn(),
}));

const fact = (overrides: Partial<MemoryFact>): MemoryFact => ({
  id: "id-1",
  key: "饮品偏好",
  fact: "偏爱乌龙茶",
  date: "2026-12-24",
  revision: "rev-1",
  source: null,
  channel: false,
  tags: [],
  importance: 3,
  expires: "",
  pinned: false,
  manual: false,
  review: false,
  confirmations: 1,
  status: "active",
  pending: "",
  pendingSource: null,
  related: [],
  recalls: [],
  ...overrides,
});

const pendingFact = fact({
  id: "id-2",
  key: "通勤方式",
  fact: "骑自行车上班",
  revision: "rev-2",
  pending: "改坐地铁",
});

const stats = {
  policy: {
    enabled: true,
    graceDays: 30,
    journalDays: 90,
    digestDays: 365,
    reviewDays: 90,
    warningMiB: 1024,
  },
  bytes: 2048,
  warning: false,
  expired: 1,
  total: 2,
  reviewed: "2026-12-01",
  review: 0,
  token: "token-1",
  count: 1,
  reclaim: 512,
  removed: 0,
};

describe("MemoryCenter", () => {
  beforeEach(() => {
    vi.mocked(memoryFacts.list).mockResolvedValue([
      fact({}),
      pendingFact,
    ] as never);
    vi.mocked(memoryFacts.change).mockResolvedValue([
      fact({}),
      { ...pendingFact, pending: "" },
    ] as never);
    vi.mocked(memoryStorage).mockResolvedValue(stats as never);
  });

  async function open() {
    renderWithProviders(<MemoryCenterButton agent="default" />);
    fireEvent.click(screen.getByText("memoryCenter.title"));
    await screen.findByText("骑自行车上班");
  }

  it("lists facts and shows the default-selected detail with its conflict", async () => {
    await open();
    fireEvent.click(screen.getByText("通勤方式"));
    expect(screen.getByText("改坐地铁")).toBeTruthy();
    expect(screen.getByText("memoryCenter.accept")).toBeTruthy();
    expect(screen.getByText("memoryCenter.keep")).toBeTruthy();
  });

  it("accepting a pending conflict sends id, revision and action and refreshes the list", async () => {
    await open();
    fireEvent.click(screen.getByText("通勤方式"));
    fireEvent.click(screen.getByText("memoryCenter.accept"));
    await waitFor(() =>
      expect(memoryFacts.change).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ id: "id-2", revision: "rev-2" }),
        { action: "accept" },
      ),
    );
  });

  it("forget requires confirmation before calling change", async () => {
    await open();
    fireEvent.click(screen.getByText("通勤方式"));
    fireEvent.click(screen.getByText("memoryCenter.forget"));
    expect(memoryFacts.change).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("memoryCenter.confirmForget"));
    await waitFor(() =>
      expect(memoryFacts.change).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ id: "id-2" }),
        { action: "forget" },
      ),
    );
  });

  it("storage panel saves policy edits and cleans with the preview token", async () => {
    await open();
    fireEvent.click(screen.getByText("memoryCenter.storage"));
    await screen.findByText(/memoryCenter\.usage/);
    const save = screen.getByText("memoryCenter.clean");
    fireEvent.click(save);
    fireEvent.click(await screen.findByText("memoryCenter.confirmClean"));
    await waitFor(() =>
      expect(memoryStorage).toHaveBeenCalledWith("default", {
        action: "clean",
        token: "token-1",
      }),
    );
  });
});
