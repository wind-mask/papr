// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { AiEvent } from "../types";
import AIBriefingView from "./AIBriefingView";

vi.hoisted(() => {
  vi.stubGlobal("localStorage", { getItem: () => null });
});

vi.mock("../store", () => ({
  useUi: Object.assign(() => vi.fn(), {
    getState: () => ({ takeBudgetBypass: () => false }),
  }),
}));

vi.mock("../api", () => ({
  setSetting: async () => {},
  refreshTray: async () => {},
  listFolders: async () => [],
  listFeeds: async () => [],
  aiListBriefings: async () => [{
    id: 1, title: "Previous", content: "Saved briefing", createdAt: "2026-01-01", articleCount: 2,
  }],
  aiGenerateBriefing: async (_args: unknown, emit: (e: AiEvent) => void) => {
    emit({ type: "delta", data: "Partial briefing" });
    throw { code: "aiBriefingTruncated" };
  },
}));

afterEach(cleanup);

it("labels a truncated draft and lets the user return to saved history", async () => {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <AIBriefingView />
    </QueryClientProvider>,
  );
  await view.findByText("Saved briefing");
  fireEvent.click(view.getByText(i18n.t("briefing.generate")));
  expect((await view.findByRole("alert")).textContent).toBe(i18n.t("error.aiBriefingTruncated"));
  expect(view.getByText("Partial briefing")).toBeTruthy();
  expect(view.queryByText("Saved briefing")).toBeNull();
  fireEvent.click(view.getByText("Previous"));
  expect(view.getByText("Saved briefing")).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
});
