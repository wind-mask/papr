// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

const h = vi.hoisted(() => ({ preview: vi.fn(), suggest: vi.fn() }));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, topicPreviewMatches: h.preview, topicSuggestTags: h.suggest };
});

import TopicEditorDialog from "./TopicEditorDialog";
import type { Topic } from "../types";

const noMatches = {
  totalMatches: 0,
  tagMatches: 0,
  vectorOnlyMatches: 0,
  hasVectorEngine: true,
  sampleTitles: [],
};

const suggestions = [
  {
    tagNorm: "rust",
    tagDisplay: "Rust",
    articleCount: 12,
    lastUsedAt: "2026-03-01T00:00:00Z",
    coOccurringCount: 0,
  },
  {
    tagNorm: "sqlite",
    tagDisplay: "SQLite",
    articleCount: 9,
    lastUsedAt: "2026-02-01T00:00:00Z",
    coOccurringCount: 0,
  },
];

function makeTopic(seedTags: string[]): Topic {
  return {
    id: 1,
    name: "Rust",
    description: "",
    color: "clay",
    seedTags,
    mutedTags: [],
    threshold: 0.6,
    pinned: true,
    position: 0,
    articleCount: 0,
    unreadCount: 0,
    milestoneCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("TopicEditorDialog", () => {
  beforeEach(() => {
    h.preview.mockReset();
    h.preview.mockResolvedValue(noMatches);
    h.suggest.mockReset();
    h.suggest.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("runs one preview per typing pause and none for a colour change", async () => {
    vi.useFakeTimers();
    const { container } = render(<TopicEditorDialog onSaved={() => {}} onClose={() => {}} />);
    const nameInput = container.querySelector<HTMLInputElement>(".topic-dialog-body input")!;

    for (const value of ["A", "AI", "AI A", "AI Agent"]) {
      fireEvent.change(nameInput, { target: { value } });
    }
    await vi.advanceTimersByTimeAsync(450);
    // Every keystroke re-arms the debounce; only the settled text is ranked.
    expect(h.preview).toHaveBeenCalledTimes(1);

    fireEvent.click(container.querySelectorAll(".hl-swatch")[2]);
    await vi.advanceTimersByTimeAsync(450);
    // Colour does not change the match set, so it must not re-rank the window.
    expect(h.preview).toHaveBeenCalledTimes(1);
  });

  it("uses the settings shell, a fixed preview slot and the close button", () => {
    const { container } = render(<TopicEditorDialog onSaved={() => {}} onClose={() => {}} />);
    // Reserved even with no result yet: the dialog must not resize as the
    // preview fills in.
    expect(container.querySelector(".topic-dialog .topic-preview")).not.toBeNull();
    // Same shell as the Settings dialog: header + close button + scroll body.
    expect(container.querySelector(".settings-header h2")).not.toBeNull();
    expect(container.querySelector(".settings-close")).not.toBeNull();
    expect(container.querySelector(".settings-scroll.topic-dialog-body")).not.toBeNull();
  });

  it("queries the tag table once per typing pause", async () => {
    vi.useFakeTimers();
    h.suggest.mockResolvedValue(suggestions);
    const { container } = render(<TopicEditorDialog onSaved={() => {}} onClose={() => {}} />);
    await vi.advanceTimersByTimeAsync(0);
    // The dialog opens on the library's most-used tags.
    expect(h.suggest).toHaveBeenCalledTimes(1);
    expect(h.suggest).toHaveBeenLastCalledWith(undefined, [], 40);

    const search = container.querySelector<HTMLInputElement>(".topic-tag-search input")!;
    for (const value of ["r", "ru", "rus", "rust"]) {
      fireEvent.change(search, { target: { value } });
    }
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(h.suggest).toHaveBeenCalledTimes(2);
    expect(h.suggest).toHaveBeenLastCalledWith("rust", [], 40);
  });

  it("picks a tag from the list and removes it from the chips", async () => {
    vi.useFakeTimers();
    h.suggest.mockResolvedValue(suggestions);
    const { container } = render(<TopicEditorDialog onSaved={() => {}} onClose={() => {}} />);
    await vi.advanceTimersByTimeAsync(0);

    fireEvent.click(container.querySelector<HTMLButtonElement>("#topic-tag-option-rust")!);
    expect(container.querySelector(".topic-dialog-tags .tag")?.textContent).toContain("Rust");
    // The picked tag is part of the next query: it decides co-occurrence.
    await vi.advanceTimersByTimeAsync(0);
    expect(h.suggest).toHaveBeenLastCalledWith(undefined, ["rust"], 40);

    fireEvent.click(container.querySelector<HTMLButtonElement>(".topic-dialog-tags .tag button")!);
    expect(container.querySelector(".topic-dialog-tags .tag")).toBeNull();
  });

  it("falls back to a custom tag when no existing tag matches", async () => {
    vi.useFakeTimers();
    const { container } = render(<TopicEditorDialog onSaved={() => {}} onClose={() => {}} />);
    await vi.advanceTimersByTimeAsync(0);

    const search = container.querySelector<HTMLInputElement>(".topic-tag-search input")!;
    fireEvent.change(search, { target: { value: "#EdgeCase" } });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(container.querySelector(".topic-tag-empty")?.textContent).toContain("No matching");

    fireEvent.keyDown(search, { key: "Enter" });
    const chips = container.querySelectorAll(".topic-dialog-tags .tag");
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toContain("EdgeCase");
  });

  it("disables unselected suggestions once the seed cap is reached", async () => {
    vi.useFakeTimers();
    h.suggest.mockResolvedValue(suggestions);
    const seeds = Array.from({ length: 20 }, (_, i) => `seed${i}`);
    const { container } = render(
      <TopicEditorDialog topic={makeTopic(seeds)} onSaved={() => {}} onClose={() => {}} />,
    );
    await vi.advanceTimersByTimeAsync(0);

    const option = container.querySelector<HTMLButtonElement>("#topic-tag-option-rust")!;
    expect(option.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(option);
    expect(container.querySelectorAll(".topic-dialog-tags .tag")).toHaveLength(20);
    expect(container.textContent).toContain("Up to 20 seed tags");
  });

  it("closes the editor and opens the AI settings section when turning on local vectors", async () => {
    vi.useFakeTimers();
    h.preview.mockResolvedValue({ ...noMatches, hasVectorEngine: false });
    const onClose = vi.fn();
    const events: string[] = [];
    const onOpenSettings = (e: Event) => {
      events.push((e as CustomEvent<string>).detail);
    };
    window.addEventListener("papr:open-settings", onOpenSettings);
    try {
      const { getByRole } = render(
        <TopicEditorDialog topic={makeTopic(["rust"])} onSaved={() => {}} onClose={onClose} />,
      );
      await act(() => vi.advanceTimersByTimeAsync(450));
      const cta = getByRole("button", { name: "Turn on" });
      fireEvent.click(cta);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(events).toEqual(["ai"]);
    } finally {
      window.removeEventListener("papr:open-settings", onOpenSettings);
    }
  });
});
