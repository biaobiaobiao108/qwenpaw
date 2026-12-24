import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "@/test/common_setup";
import LanguageSwitcher from "./index";

// vi.hoisted ensures variables are initialized before vi.mock hoisting
const { mockChangeLanguage, mockUpdateLanguage } = vi.hoisted(() => ({
  mockChangeLanguage: vi.fn(),
  mockUpdateLanguage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: {
      language: "en",
      resolvedLanguage: "en",
      changeLanguage: mockChangeLanguage,
    },
    t: (k: string) => k,
  }),
}));

vi.mock("@/api/modules/language", () => ({
  settingsApi: { updateLanguage: mockUpdateLanguage },
}));

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole("button", { name: "sidebar.settings.language" }),
  );
}

describe("LanguageSwitcher", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.clearAllMocks());

  it("renders the language switcher button", () => {
    renderWithProviders(<LanguageSwitcher />);
    expect(screen.getByRole("button")).toBeInTheDocument();
  });

  it("shows all supported language options", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LanguageSwitcher />);
    await openMenu(user);
    expect(await screen.findByText("English")).toBeInTheDocument();
    expect(await screen.findByText("简体中文")).toBeInTheDocument();
    expect(screen.queryByText("日本語")).not.toBeInTheDocument();
    expect(screen.queryByText("Русский")).not.toBeInTheDocument();
  });

  it("calls i18n.changeLanguage when a language option is clicked", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LanguageSwitcher />);
    await openMenu(user);
    await user.click(await screen.findByText("简体中文"));
    expect(mockChangeLanguage).toHaveBeenCalledWith("zh");
  });

  it("writes selected language to localStorage", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LanguageSwitcher />);
    await openMenu(user);
    await user.click(await screen.findByText("简体中文"));
    expect(localStorage.getItem("language")).toBe("zh");
  });

  it("calls settingsApi.updateLanguage after switching language", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LanguageSwitcher />);
    await openMenu(user);
    await user.click(await screen.findByText("English"));
    expect(mockUpdateLanguage).toHaveBeenCalledWith("en");
  });
});
