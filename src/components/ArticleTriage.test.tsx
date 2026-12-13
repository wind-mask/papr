// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import * as api from "../api";
import i18n from "../i18n";
import { toast } from "../toast";
import ArticleTriage from "./ArticleTriage";
import TriageBadge from "./TriageBadge";

vi.hoisted(() => {
  vi.stubGlobal("localStorage", { getItem: () => null });
});
vi.mock("../api", () => ({
  triageRunOne: vi.fn(),
  setSetting: vi.fn(async () => {}),
  refreshTray: vi.fn(async () => {}),
}));
vi.mock("../toast", () => ({ toast: { show: vi.fn(), error: vi.fn() }, reportError: vi.fn() }));

const normal = {
  status: "normal", finalScore: 4.1, baseScore: 4.1, interestDelta: 0,
  reason: "reason", aiTags: ["art"], userRescued: false,
};
const success = {
  total: 1, done: 1, failed: 0, high: 0, low: 0, cancelled: false,
  budgetPaused: false, imagesSent: 0, textFallback: false,
};

beforeEach(async () => { await i18n.changeLanguage("zh"); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("article triage", () => {
  it.each(["normal", "low", "high", "rescued"])("shows a numeric %s score", status => {
    const view = render(<TriageBadge variant="row" triage={{ ...normal, status }} />);
    const score = view.container.querySelector(`.triage-badge.${status}`);
    expect(score?.textContent).toBe(["high", "rescued"].includes(status) ? "✦ 4.1" : "4.1");
  });

  it("shows no fabricated score after a failed attempt", () => {
    const view = render(<TriageBadge variant="row" triage={{ ...normal, status: "failed", finalScore: null }} />);
    expect(view.container.textContent).toBe("");
  });

  it("re-scores only the selected ID and refreshes its cached detail even after navigation", async () => {
    const client = new QueryClient();
    client.setQueryData(["article", 41], { id: 41 });
    client.setQueryData(["article", 42], { id: 42 });
    const ui = (id: number) => (
      <QueryClientProvider client={client}>
        <ArticleTriage triage={normal} articleId={id} onRescue={vi.fn()} />
      </QueryClientProvider>
    );
    let finish!: (data: typeof success) => void;
    vi.mocked(api.triageRunOne).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(ui(41));
    expect(view.container.querySelector(".normal .triage-score")?.textContent).toBe("4.1");
    fireEvent.click(view.getByRole("button", { name: "重新分诊此文" }));
    await waitFor(() => expect(api.triageRunOne).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.triageRunOne).mock.calls[0][0]).toBe(41);
    view.rerender(ui(42));
    finish(success);
    await waitFor(() => expect(client.getQueryState(["article", 41])?.isInvalidated).toBe(true));
    expect(client.getQueryState(["article", 42])?.isInvalidated).toBe(false);
  });

  it("keeps the existing score and reports a failed re-run", async () => {
    vi.mocked(api.triageRunOne).mockResolvedValueOnce({ ...success, failed: 1 });
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <ArticleTriage triage={normal} articleId={17} onRescue={vi.fn()} />
      </QueryClientProvider>,
    );
    fireEvent.click(view.getByRole("button", { name: "重新分诊此文" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(i18n.t("triage.oneFailed")));
    expect(view.getByText("4.1")).toBeTruthy();
    expect(toast.show).not.toHaveBeenCalled();
  });
});
