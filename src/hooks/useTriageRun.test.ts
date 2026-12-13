// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type PropsWithChildren } from "react";
import * as api from "../api";
import type { TriageProgress, TriageRequest } from "../types";
import { useTriageRun } from "./useTriageRun";

vi.mock("../api", () => ({ triageRunBatch: vi.fn(), triageCancelRun: vi.fn(async () => {}) }));
vi.mock("../toast", () => ({ reportError: vi.fn(), useToasts: {} }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const job: TriageRequest = { query: { kind: "feed", value: 3 }, unreadOnly: true, mode: "batch" };
const success: TriageProgress = {
  total: 15, done: 15, high: 1, low: 2, failed: 0, cancelled: false,
  budgetPaused: false, imagesSent: 0, textFallback: false,
};
function setup() {
  const client = new QueryClient();
  return renderHook(() => useTriageRun(vi.fn()), {
    wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
  }).result;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("triage queue", () => {
  it("serializes repeated clicks, leaving the configured limit to the backend", async () => {
    const run = vi.mocked(api.triageRunBatch);
    let finish!: (value: TriageProgress) => void;
    run.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue(success);
    const result = setup();
    act(() => {
      result.current.start(job);
      result.current.start(job);
      result.current.start(job);
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.current.queued).toBe(2);
    expect(api.triageCancelRun).not.toHaveBeenCalled();
    await act(async () => finish(success));
    await waitFor(() => expect(result.current.running).toBe(false));
    expect(run.mock.calls.map((call) => call[1])).toEqual([job, job, job]);
    expect(new Set(run.mock.calls.map((call) => call[0])).size).toBe(3);
  });

  it("resumes the unused allowance before moving on to queued clicks", async () => {
    const run = vi.mocked(api.triageRunBatch);
    run.mockResolvedValueOnce({ ...success, cancelled: true, done: 12 }).mockResolvedValue(success);
    const result = setup();
    await act(async () => {
      result.current.start(job);
      result.current.start(job);
      result.current.pause();
    });
    expect(api.triageCancelRun).toHaveBeenCalledWith(run.mock.calls[0][0]);
    expect(result.current.notice).toBe("paused");
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => result.current.resume());
    expect(run.mock.calls.map((call) => call[1])).toEqual([job, { ...job, limit: 3 }, job]);
  });

  it("keeps a paused library run within its confirmed scope and budget", async () => {
    const run = vi.mocked(api.triageRunBatch);
    const bulk: TriageRequest = { mode: "all", query: { kind: "all" }, limit: 500, unreadOnly: true };
    run.mockResolvedValueOnce({ ...success, done: 24, total: 500, budgetPaused: true }).mockResolvedValue(success);
    const result = setup();
    await act(async () => result.current.start(bulk));
    expect(result.current.notice).toBe("budget");
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => result.current.resume());
    expect(run.mock.calls[1][1]).toEqual({ ...bulk, limit: 476 });
  });
});
