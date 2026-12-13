// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AiSettingsSection from "./AiSettingsSection";
import i18n from "../i18n";
import type { AiRoutingConfig, EmbeddingIndexStatus } from "../types";

const h = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }

  const config: AiRoutingConfig = {
    strong: { provider: "anthropic", apiKey: "sk-test", model: "", baseUrl: "", contextTokens: 65536, maxOutputTokens: 8192 },
    fastEnabled: false,
    fast: { provider: "ollama", apiKey: "", model: "qwen2.5:7b", baseUrl: "http://127.0.0.1:11434/v1", contextTokens: 65536, maxOutputTokens: 8192 },
    taskRoutes: {},
    monthlyLimitUsd: 8,
    warnPct: 80,
    exceededPolicy: "block",
  };

  return {
    config,
    triagePreferences: vi.fn(async () => ({
      config: {
        prompt: "", folderPrompts: {}, semantic: true, similarity: 0.92,
        aliases: "二次元 = anime", learnStars: true, learnTags: true, learnHighlights: true,
        learnRescues: true, learnDismissals: true, useLearned: true, halfLifeDays: 60, strength: 1,
      },
      defaultPrompt: "Article quality", artPrompt: "Art quality", localVectors: true,
    })),
    triageSavePreferences: vi.fn(async (_config: unknown) => {}),
    triageLearnHistory: vi.fn(async () => 2),
    triageUpsertInterestSignal: vi.fn(async (_tag: string, _weight: number) => {}),
    triageClearInterestSignals: vi.fn(async (_learnedOnly: boolean) => {}),
    embeddingGetStatus: vi.fn<() => Promise<EmbeddingIndexStatus>>(),
    getAiRoutingConfig: vi.fn(async () => config),
    saveAiRoutingConfig: vi.fn(async () => {}),
    getAiUsageSummary: vi.fn(async () => ({
      periodLabel: "2026-12",
      totalRequests: 3,
      localRequests: 1,
      totalInputTokens: 1200,
      totalOutputTokens: 300,
      cloudEstimatedUsd: 3.42,
      monthlyLimitUsd: 8,
      warnPct: 80,
      exceededPolicy: "block" as const,
      byTask: [],
    })),
    detectOllamaModels: vi.fn(async () => [
      { name: "qwen2.5:7b", sizeBytes: 4_700_000_000, parameterSize: "7B", family: "qwen2" },
    ]),
    testAi: vi.fn(async () => ({ model: "qwen2.5:7b", baseUrl: "", latencyMs: 92, reply: "ok" })),
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
    setSetting: vi.fn(async (_key: string, _value: string) => {}),
    defaultSummaryPrompt: vi.fn(async () => "default"),
    reportError: vi.fn(),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFolders: async () => [
      { id: 2, name: "Gallery", parentId: null },
      { id: 3, name: "daily", parentId: 2 },
    ],
    triageListInterestSignals: async () => [
      { tagNorm: "ink", tagDisplay: "Ink", source: "learned", weight: 0.9 },
    ],
    triagePreferences: h.triagePreferences,
    triageSavePreferences: h.triageSavePreferences,
    triageLearnHistory: h.triageLearnHistory,
    triageUpsertInterestSignal: h.triageUpsertInterestSignal,
    triageClearInterestSignals: h.triageClearInterestSignals,
    embeddingGetStatus: h.embeddingGetStatus,
    getAiRoutingConfig: h.getAiRoutingConfig,
    saveAiRoutingConfig: h.saveAiRoutingConfig,
    getAiUsageSummary: h.getAiUsageSummary,
    detectOllamaModels: h.detectOllamaModels,
    testAi: h.testAi,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    defaultSummaryPrompt: h.defaultSummaryPrompt,
  };
});

vi.mock("../toast", () => ({
  toast: { error: vi.fn() },
  reportError: (...args: unknown[]) => h.reportError(...args),
}));

function renderSection() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AiSettingsSection onToast={() => {}} />
    </QueryClientProvider>,
  );
}

const indexStatus: EmbeddingIndexStatus = {
  engine: "builtin",
  modelId: "builtin:multilingual-e5-small-q8",
  builtinSupported: true,
  modelReady: false,
  downloading: false,
  downloadPct: 0,
  indexedCount: 0,
  totalEligible: 5876,
  paused: false,
};

beforeEach(() => {
  h.embeddingGetStatus.mockResolvedValue(indexStatus);
  h.config.strong = { provider: "anthropic", apiKey: "sk-test", model: "", baseUrl: "", contextTokens: 65536, maxOutputTokens: 8192 };
  h.config.fast = {
    provider: "ollama",
    apiKey: "",
    model: "qwen2.5:7b",
    baseUrl: "http://127.0.0.1:11434/v1",
    contextTokens: 65536,
    maxOutputTokens: 8192,
  };
  h.config.fastEnabled = false;
  h.config.monthlyLimitUsd = 8;
  h.config.exceededPolicy = "block";
  h.getAiRoutingConfig.mockImplementation(async () => ({ ...h.config }));
  h.saveAiRoutingConfig.mockClear();
  h.detectOllamaModels.mockClear();
  h.setSetting.mockClear();
});

afterEach(cleanup);

describe("AiSettingsSection", () => {
  it("saves inherited prompts, semantic matching and feedback sources together", async () => {
    const view = renderSection();
    const scope = await view.findByLabelText(i18n.t("triage.scope"));
    const prompt = view.getByLabelText(i18n.t("triage.prompt")) as HTMLTextAreaElement;
    expect(prompt.placeholder).toBe("Article quality");
    fireEvent.change(prompt, { target: { value: "New global" } });
    fireEvent.change(scope, { target: { value: "2" } });
    expect(prompt.placeholder).toBe("New global");
    fireEvent.click(view.getByText(i18n.t("triage.artPreset")));
    expect(prompt.value).toBe("Art quality");
    fireEvent.change(prompt, { target: { value: "Prefer landscapes" } });
    fireEvent.change(scope, { target: { value: "3" } });
    expect(prompt.placeholder).toBe("Prefer landscapes");
    fireEvent.change(prompt, { target: { value: "Local criteria" } });
    fireEvent.click(view.getByText(i18n.t("triage.inherit")));
    expect(prompt.value).toBe("");
    expect(prompt.placeholder).toBe("Prefer landscapes");
    fireEvent.change(view.getByLabelText(i18n.t("triage.aliases")), { target: { value: "风景 = landscape" } });
    fireEvent.change(view.getByLabelText(i18n.t("triage.similarity")), { target: { value: "0.94" } });
    fireEvent.click(view.getByLabelText(i18n.t("triage.learnStars")));
    fireEvent.click(view.getByLabelText(i18n.t("triage.learnHighlights")));
    const history = view.getByText(i18n.t("triage.learnHistory")) as HTMLButtonElement;
    expect(history.disabled).toBe(true);
    fireEvent.click(view.getByText(i18n.t("triage.saveConfig")));
    await waitFor(() => expect(h.triageSavePreferences).toHaveBeenCalledWith(expect.objectContaining({
      prompt: "New global", folderPrompts: { "2": "Prefer landscapes" }, similarity: 0.94,
      aliases: "风景 = landscape", learnHighlights: false, learnStars: false, learnTags: true,
    })));
    await waitFor(() => expect(history.disabled).toBe(false));
    fireEvent.click(history);
    await waitFor(() => expect(h.triageLearnHistory).toHaveBeenCalledTimes(1));
  });

  it("edits learned tags as signed manual weights and can clear just the learned profile", async () => {
    const view = renderSection();
    fireEvent.click(await view.findByTitle(i18n.t("triage.editSignal")));
    const weight = view.getByLabelText(i18n.t("triage.weight"));
    fireEvent.change(weight, { target: { value: "-1.8" } });
    fireEvent.click(view.getByText(i18n.t("triage.saveSignal")));
    await waitFor(() => expect(h.triageUpsertInterestSignal).toHaveBeenCalledWith("Ink", -1.8));
    fireEvent.click(view.getByText(i18n.t("triage.clearLearned")));
    const dialog = await view.findByRole("alertdialog");
    fireEvent.click(dialog.querySelector("button.primary")!);
    await waitFor(() => expect(h.triageClearInterestSignals).toHaveBeenCalledWith(true));
  });

  it("validates the per-click limit and opts into triage images by model slot", async () => {
    const view = renderSection();
    const limit = await view.findByLabelText(i18n.t("triage.runLimit")) as HTMLInputElement;
    await waitFor(() => expect(limit.disabled).toBe(false));
    expect(limit.value).toBe("48");
    for (const value of ["0", "1.5", "10001"]) {
      fireEvent.change(limit, { target: { value } });
      fireEvent.blur(limit);
      expect(limit.getAttribute("aria-invalid")).toBe("true");
    }
    expect(h.setSetting).not.toHaveBeenCalled();
    fireEvent.change(limit, { target: { value: "125" } });
    fireEvent.blur(limit);
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledWith("triage_run_limit", "125"));
    const images = view.getByLabelText(i18n.t("triage.images")) as HTMLSelectElement;
    expect(images.value).toBe("off");
    fireEvent.change(images, { target: { value: "fast" } });
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledWith("triage_images", "fast"));
  });

  it("does not offer an unsupported engine or show a stalled index for a stale choice", async () => {
    h.embeddingGetStatus.mockResolvedValue({ ...indexStatus, builtinSupported: false });
    const view = renderSection();
    const engine = await view.findByLabelText(i18n.t("settings.ai.semanticEngine")) as HTMLSelectElement;
    expect(engine.value).toBe("disabled");
    expect(Array.from(engine.options, (o) => o.value)).toEqual(["ollama", "disabled"]);
    expect(view.getByText(i18n.t("settings.ai.semanticUnsupported"))).toBeTruthy();
    expect(view.queryByText(/5876/)).toBeNull();
    expect(view.queryByText(i18n.t("settings.ai.semanticPause"))).toBeNull();
    expect(view.queryByText(i18n.t("settings.ai.semanticRebuild"))).toBeNull();
    expect(view.queryByText(i18n.t("settings.ai.semanticDownload"))).toBeNull();
  });

  it("offers the model download before indexing controls", async () => {
    const view = renderSection();
    await view.findByText(i18n.t("settings.ai.semanticDownload"));
    expect(view.queryByText(i18n.t("settings.ai.semanticRebuild"))).toBeNull();
    expect(view.queryByText(/5876/)).toBeNull();
  });

  it("shows Ollama progress even when this build has no built-in engine", async () => {
    h.embeddingGetStatus.mockResolvedValue({
      ...indexStatus,
      engine: "ollama",
      modelId: "ollama:test",
      builtinSupported: false,
      modelReady: true,
      indexedCount: 16,
    });
    const view = renderSection();
    await view.findByText(/16.*5876/);
    expect(view.getByText(i18n.t("settings.ai.semanticPause"))).toBeTruthy();
    expect(view.getByText(i18n.t("settings.ai.semanticRebuild"))).toBeTruthy();
  });

  it("allows testing an Ollama slot with an empty API key", async () => {
    const { container } = renderSection();
    const provider = await waitFor(() => {
      const el = container.querySelector<HTMLSelectElement>("#ai-strong-provider");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(provider, { target: { value: "ollama" } });

    const key = container.querySelector<HTMLInputElement>("#ai-strong-apikey")!;
    expect(key.value).toBe("");
    const testBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === i18n.t("settings.advanced.aiTest"),
    )!;
    expect(testBtn.disabled).toBe(false);

    fireEvent.click(testBtn);
    await waitFor(() => expect(h.testAi).toHaveBeenCalled());
    expect(h.testAi).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "ollama", apiKey: "" }),
    );
  });

  it("expands and collapses the Fast slot form with the toggle", async () => {
    const { container } = renderSection();
    const toggle = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>("#ai-fast-toggle");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(container.querySelector("#ai-fast-provider")).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(container.querySelector("#ai-fast-provider")).not.toBeNull());

    fireEvent.click(toggle);
    await waitFor(() => expect(container.querySelector("#ai-fast-provider")).toBeNull());
  });

  it("saves a valid token pair together and can restore the defaults", async () => {
    const view = renderSection();
    const context = await view.findByLabelText(i18n.t("settings.ai.contextTokens")) as HTMLInputElement;
    const output = view.getByLabelText(i18n.t("settings.ai.maxOutputTokens")) as HTMLInputElement;
    expect(context.value).toBe("65536");
    expect(output.value).toBe("8192");

    fireEvent.change(context, { target: { value: "8192" } });
    fireEvent.blur(context);
    expect(view.getByText(i18n.t("error.aiInvalidTokenLimits"))).toBeTruthy();
    expect(h.saveAiRoutingConfig).not.toHaveBeenCalled();
    fireEvent.change(output, { target: { value: "2048" } });
    fireEvent.blur(output);
    await waitFor(() => expect(h.saveAiRoutingConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        strong: expect.objectContaining({ contextTokens: 8192, maxOutputTokens: 2048 }),
      }),
    ));
    expect(view.queryByText(i18n.t("error.aiInvalidTokenLimits"))).toBeNull();

    fireEvent.click(view.getByText(i18n.t("settings.ai.resetTokenLimits")));
    await waitFor(() => expect(h.saveAiRoutingConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        strong: expect.objectContaining({ contextTokens: 65536, maxOutputTokens: 8192 }),
      }),
    ));
  });

  it("keeps the fast model limits independent from the primary model", async () => {
    h.config.fastEnabled = true;
    const view = renderSection();
    const outputs = await view.findAllByLabelText(i18n.t("settings.ai.maxOutputTokens"));
    fireEvent.change(outputs[1], { target: { value: "4096" } });
    fireEvent.blur(outputs[1]);
    await waitFor(() => expect(h.saveAiRoutingConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        strong: expect.objectContaining({ maxOutputTokens: 8192 }),
        fast: expect.objectContaining({ maxOutputTokens: 4096 }),
      }),
    ));
  });

  it("persists the monthly budget limit on blur", async () => {
    const view = renderSection();
    const limit = await view.findByLabelText(i18n.t("settings.ai.budgetMonthlyLimit")) as HTMLInputElement;
    expect(limit.value).toBe("8");

    fireEvent.change(limit, { target: { value: "20" } });
    fireEvent.blur(limit);

    await waitFor(() =>
      expect(h.saveAiRoutingConfig).toHaveBeenCalledWith(
        expect.objectContaining({ monthlyLimitUsd: 20 }),
      ),
    );
  });

  it("shows the empty-ledger message when nothing was recorded", async () => {
    h.getAiUsageSummary.mockImplementationOnce(async () => ({
      periodLabel: "2026-12",
      totalRequests: 0,
      localRequests: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cloudEstimatedUsd: 0,
      monthlyLimitUsd: 8,
      warnPct: 80,
      exceededPolicy: "block" as const,
      byTask: [],
    }));
    const { container } = renderSection();
    await waitFor(() =>
      expect(container.textContent).toContain(i18n.t("settings.ai.budgetEmpty")),
    );
  });

  it("guides the user to configure a local model when fallback has none", async () => {
    h.config.strong = { provider: "anthropic", apiKey: "sk-test", model: "", baseUrl: "", contextTokens: 65536, maxOutputTokens: 8192 };
    h.config.fast = { provider: "openai", apiKey: "sk-test", model: "", baseUrl: "", contextTokens: 65536, maxOutputTokens: 8192 };
    h.config.exceededPolicy = "fallback_local";
    const { container } = renderSection();
    await waitFor(() =>
      expect(container.textContent).toContain(i18n.t("settings.ai.budgetPolicyFallbackHint")),
    );
  });

  it("does not overwrite prompt text typed before settings finish loading", async () => {
    // Hold the init read open so the user can type and save first.
    let release: (v: string | null) => void = () => {};
    const pending = new Promise<string | null>((res) => {
      release = res;
    });
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "ai_summary_prompt") return pending;
      return null;
    });
    const { container } = renderSection();
    const area = await waitFor(() => {
      const el = container.querySelector<HTMLTextAreaElement>(".ai-prompt-input");
      expect(el).not.toBeNull();
      return el!;
    });

    // User types B and blurs before the init callback returns.
    fireEvent.change(area, { target: { value: "B" } });
    fireEvent.blur(area);
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledWith("ai_summary_prompt", "B"));

    // Init finally returns A: it must not revert the text or baseline.
    release("A");
    // Let the init promise chain (and any state update it triggers) settle.
    await new Promise((r) => setTimeout(r, 20));
    expect(area.value).toBe("B");
    // Blur again: text already matches the saved baseline, no second write.
    fireEvent.blur(area);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.setSetting).toHaveBeenCalledTimes(1);
  });

  it("saves an explicit clear typed before settings finish loading", async () => {
    // The stored prompt is "A" but the init read has not returned yet, so the
    // component's baseline is unknown rather than "" — clearing the field and
    // blurring must persist the empty string, not silently match the baseline.
    let release: (v: string | null) => void = () => {};
    const pending = new Promise<string | null>((res) => {
      release = res;
    });
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "ai_summary_prompt") return pending;
      return null;
    });
    const { container } = renderSection();
    const area = await waitFor(() => {
      const el = container.querySelector<HTMLTextAreaElement>(".ai-prompt-input");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(area, { target: { value: "" } });
    fireEvent.blur(area);
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledWith("ai_summary_prompt", ""));

    // The late init result must not resurrect "A" over the explicit clear.
    release("A");
    await new Promise((r) => setTimeout(r, 20));
    expect(area.value).toBe("");
    expect(h.setSetting).toHaveBeenCalledTimes(1);
  });

  it("saves a clear typed over unsaved text before settings finish loading", async () => {
    // The reported sequence: type "B", then clear the field, then blur — all
    // before the init read returns "A". The blur must still write "".
    let release: (v: string | null) => void = () => {};
    const pending = new Promise<string | null>((res) => {
      release = res;
    });
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "ai_summary_prompt") return pending;
      return null;
    });
    const { container } = renderSection();
    const area = await waitFor(() => {
      const el = container.querySelector<HTMLTextAreaElement>(".ai-prompt-input");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(area, { target: { value: "B" } });
    fireEvent.change(area, { target: { value: "" } });
    fireEvent.blur(area);
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledWith("ai_summary_prompt", ""));

    release("A");
    await new Promise((r) => setTimeout(r, 20));
    expect(area.value).toBe("");
  });

  it("keeps the prompt baseline on a failed save so the text can be resubmitted", async () => {
    h.setSetting.mockRejectedValueOnce(new Error("write failed"));
    const { container } = renderSection();
    const area = await waitFor(() => {
      const el = container.querySelector<HTMLTextAreaElement>(".ai-prompt-input");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(area, { target: { value: "Be brief" } });
    fireEvent.blur(area);
    // First save fails; the baseline must not move.
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledTimes(1));

    // The same unchanged text blurred again must resubmit rather than compare
    // equal to a baseline that was never persisted.
    fireEvent.blur(area);
    await waitFor(() => expect(h.setSetting).toHaveBeenCalledTimes(2));
    expect(h.setSetting).toHaveBeenLastCalledWith("ai_summary_prompt", "Be brief");
  });

  it("probes Ollama as soon as the provider switches to it", async () => {
    const { container } = renderSection();
    const provider = await waitFor(() => {
      const el = container.querySelector<HTMLSelectElement>("#ai-strong-provider");
      expect(el).not.toBeNull();
      return el!;
    });
    h.detectOllamaModels.mockClear();
    fireEvent.change(provider, { target: { value: "ollama" } });
    await waitFor(() => expect(h.detectOllamaModels).toHaveBeenCalled());
  });
});
