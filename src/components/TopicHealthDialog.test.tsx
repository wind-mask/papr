// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicHealthReport } from "../types";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

const h = vi.hoisted(() => ({
  health: vi.fn(),
  toggle: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    topicGetHealth: h.health,
    topicToggleTagRule: h.toggle,
    updateTopic: vi.fn(),
  };
});

import TopicHealthDialog from "./TopicHealthDialog";

const report = (over: Partial<TopicHealthReport> = {}): TopicHealthReport => ({
  topicId: 7,
  totalMatches: 12,
  tagMatches: 9,
  vectorOnlyMatches: 3,
  milestoneCount: 1,
  hasVectorEngine: true,
  topTags: [
    {
      tagNorm: "ai",
      tagDisplay: "AI",
      hitCount: 8,
      vectorOnlyCount: 1,
      avgScore: 0.82,
      role: "seed",
      broad: false,
    },
    {
      tagNorm: "noise",
      tagDisplay: "noise",
      hitCount: 4,
      vectorOnlyCount: 4,
      avgScore: 0.61,
      role: "suspect_noise",
      broad: false,
    },
  ],
  mutedTags: [],
  ...over,
});

function renderDialog() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TopicHealthDialog topicId={7} topicName="Agents" onClose={() => {}} />
    </QueryClientProvider>,
  );
}

describe("TopicHealthDialog", () => {
  beforeEach(() => {
    h.health.mockReset();
    h.toggle.mockReset();
  });
  afterEach(cleanup);

  it("warns when a seed tag is too broad to carry the topic", async () => {
    h.health.mockResolvedValue(
      report({
        topTags: [
          {
            tagNorm: "apple",
            tagDisplay: "apple",
            hitCount: 410,
            vectorOnlyCount: 2,
            avgScore: 0.9,
            role: "seed",
            broad: true,
          },
        ],
      }),
    );

    const { findByText } = renderDialog();
    await findByText(/#apple/);
    expect(await findByText(/Too broad/)).toBeTruthy();
  });

  it("renders top tags and mutes a noise tag with a live count update", async () => {
    h.health.mockResolvedValue(report());
    const updated = report({ totalMatches: 8, mutedTags: ["noise"] });
    h.toggle.mockResolvedValue(updated);

    const { getByText, getAllByText, findByText } = renderDialog();
    await findByText("#AI");
    expect(getByText("#noise")).toBeTruthy();

    fireEvent.click(getAllByText("✕ Mute")[1]);
    await waitFor(() => expect(h.toggle).toHaveBeenCalledWith(7, "noise", "mute"));
    await findByText(/8 recent matches/);
  });

  it("promotes an organic tag to seed and unmutes from the muted chips", async () => {
    h.health.mockResolvedValue(
      report({
        topTags: [
          {
            tagNorm: "mcp",
            tagDisplay: "mcp",
            hitCount: 3,
            vectorOnlyCount: 0,
            avgScore: 0.7,
            role: "organic",
            broad: false,
          },
        ],
        mutedTags: ["spam"],
      }),
    );
    h.toggle.mockImplementation(async (_id: number, tag: string) =>
      report({ mutedTags: tag === "spam" ? [] : ["spam"] }),
    );

    const { getByText, findByText } = renderDialog();
    await findByText("#mcp");

    fireEvent.click(getByText("↑ Promote to seed"));
    await waitFor(() =>
      expect(h.toggle).toHaveBeenCalledWith(7, "mcp", "promote_seed"),
    );

    fireEvent.click(getByText("#spam ×"));
    await waitFor(() => expect(h.toggle).toHaveBeenCalledWith(7, "spam", "unmute"));
  });

  it("closes the dialog and opens the AI settings section when turning on local vectors", async () => {
    h.health.mockResolvedValue(report({ hasVectorEngine: false }));
    const onClose = vi.fn();
    const events: string[] = [];
    const onOpenSettings = (e: Event) => {
      events.push((e as CustomEvent<string>).detail);
    };
    window.addEventListener("papr:open-settings", onOpenSettings);
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { findByRole } = render(
        <QueryClientProvider client={qc}>
          <TopicHealthDialog topicId={7} topicName="Agents" onClose={onClose} />
        </QueryClientProvider>,
      );
      const cta = await findByRole("button", { name: "Turn on" });
      fireEvent.click(cta);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(events).toEqual(["ai"]);
    } finally {
      window.removeEventListener("papr:open-settings", onOpenSettings);
    }
  });
});
