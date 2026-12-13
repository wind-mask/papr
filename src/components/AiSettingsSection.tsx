import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import {
  cloneElement,
  isValidElement,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { LANGUAGES, type Language } from "../i18n";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { isComposingKey } from "../lib/ime";
import { saveTextFile } from "../lib/save";
import { errorText } from "../lib/errors";
import { reportError } from "../toast";
import type {
  AiProvider,
  AiRoutingConfig,
  AiSlotConfig,
  AiTaskKind,
  AiTier,
  EmbeddingIndexStatus,
  OllamaModelInfo,
} from "../types";
import ConfirmDialog from "./ConfirmDialog";
import TriagePreferencesPanel from "./TriagePreferencesPanel";

const PROVIDERS: AiProvider[] = ["anthropic", "openai", "deepseek", "ollama"];

// Module-scoped so every instance (and a remount) serialises writes to the one
// routing config instead of racing on separate per-component chains.
let aiRoutingSaveChain: Promise<void> = Promise.resolve();

const TASKS: AiTaskKind[] = [
  "summary",
  "translate",
  "triage",
  "dedup_cluster",
  "dedup_merge",
  "chat",
  "briefing",
  "topic_synthesize",
  "compile_note",
];

/** The default routing table (mirrors `AiTaskKind::default_tier`). */
const DEFAULT_TIER: Record<AiTaskKind, AiTier> = {
  summary: "fast",
  translate: "fast",
  triage: "fast",
  dedup_cluster: "fast",
  dedup_merge: "strong",
  chat: "strong",
  briefing: "strong",
  topic_synthesize: "strong",
  compile_note: "strong",
};

/** A loopback endpoint may legitimately run without an API key. */
function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

/** Locality mirrors the Rust `is_local`: it depends on the endpoint, not the
 *  provider. A blank URL means the provider default, which is loopback for
 *  Ollama and remote for the cloud providers. */
function slotIsLocal(slot: AiSlotConfig): boolean {
  const url = slot.baseUrl.trim();
  if (!url) return slot.provider === "ollama";
  return isLoopbackUrl(url);
}

function needsKey(slot: AiSlotConfig): boolean {
  return !slotIsLocal(slot);
}

/** Whether any slot can serve as the `fallback_local` budget fallback
 *  (mirrors `local_ollama_config` on the Rust side). */
function hasLocalSlot(config: AiRoutingConfig): boolean {
  return [config.strong, config.fast].some(slotIsLocal);
}

function formatUsd(v: number): string {
  return `$${v.toFixed(2)}`;
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K` : String(n);
}

function formatBytes(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(0)} MB`;
  return `${n} B`;
}

/** AI & Models — provider slots, Fast/Strong routing, budget and the usage
 *  ledger, plus the summary/translation/dedup preferences that used to live
 *  in Advanced. */
export default function AiSettingsSection({
  onToast,
}: {
  onToast: (m: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();

  const routing = useQuery({
    queryKey: ["ai-routing-config"],
    queryFn: api.getAiRoutingConfig,
  });
  const usage = useQuery({
    queryKey: ["ai-usage-summary"],
    queryFn: () => api.getAiUsageSummary(0),
  });

  const [config, setConfig] = useState<AiRoutingConfig | null>(null);
  const configRef = useRef<AiRoutingConfig | null>(null);

  useEffect(() => {
    if (!routing.data) return;
    // Seed once: a background refetch must not clobber an in-progress edit.
    if (configRef.current) return;
    configRef.current = routing.data;
    setConfig(routing.data);
  }, [routing.data]);

  /** Replace the draft and persist it, serialised so writes land in order. */
  const commit = (next: AiRoutingConfig) => {
    configRef.current = next;
    setConfig(next);
    aiRoutingSaveChain = aiRoutingSaveChain
      .then(() => api.saveAiRoutingConfig(next))
      .then(() => {
        // Keep the cached routing config in step with what was just persisted;
        // otherwise a remount can re-seed the form from the stale pre-save copy.
        qc.setQueryData(["ai-routing-config"], next);
        onToast(t("settings.advanced.aiSaved", { label: t("settings.nav.ai") }));
      })
      .catch(reportError);
  };

  /** Replace the draft without writing (typing in a text field). */
  const patch = (next: AiRoutingConfig) => {
    configRef.current = next;
    setConfig(next);
  };

  /** Commit a single top-level field, reading the latest draft. */
  const commitField = <K extends keyof AiRoutingConfig>(
    field: K,
    value: AiRoutingConfig[K],
  ) => {
    const cur = configRef.current;
    if (cur) commit({ ...cur, [field]: value });
  };

  const setSlot = (
    which: "strong" | "fast",
    field: keyof AiSlotConfig,
    value: string | number,
    persist: boolean,
  ) => {
    const cur = configRef.current;
    if (!cur) return;
    const next = { ...cur, [which]: { ...cur[which], [field]: value } };
    // Editing a slot invalidates any shown or in-flight connection test for
    // the old values; bump the revision so a late response cannot land, and
    // clear the busy state too or the button stays disabled forever.
    testRevision.current += 1;
    setTesting(null);
    setTestResult(null);
    persist ? commit(next) : patch(next);
  };

  const setTaskTier = (task: AiTaskKind, tier: AiTier) => {
    const cur = configRef.current;
    if (!cur) return;
    const taskRoutes = { ...cur.taskRoutes };
    if (tier === DEFAULT_TIER[task]) delete taskRoutes[task];
    else taskRoutes[task] = tier;
    commit({ ...cur, taskRoutes });
  };

  const resetRoutes = () => {
    const cur = configRef.current;
    if (!cur) return;
    commit({ ...cur, taskRoutes: {} });
  };

  // ── slot connection test ──
  const [testing, setTesting] = useState<"strong" | "fast" | null>(null);
  const [testResult, setTestResult] = useState<{
    which: "strong" | "fast";
    ok: boolean;
    text: string;
  } | null>(null);
  const testRevision = useRef(0);

  const runTest = (which: "strong" | "fast") => {
    const cur = configRef.current;
    if (!cur) return;
    const slot = cur[which];
    const revision = ++testRevision.current;
    setTesting(which);
    setTestResult(null);
    api
      .testAi({
        provider: slot.provider,
        apiKey: slot.apiKey.trim(),
        model: slot.model.trim(),
        baseUrl: slot.baseUrl.trim(),
        slot: which,
      })
      .then((r) => {
        if (revision !== testRevision.current) return;
        setTestResult({
          which,
          ok: true,
          text: t("settings.advanced.aiTestOk", {
            model: r.model,
            ms: r.latencyMs,
          }),
        });
      })
      .catch((e) => {
        if (revision === testRevision.current)
          setTestResult({ which, ok: false, text: errorText(e) });
      })
      .finally(() => {
        // Only the current request may clear the busy state: an earlier
        // Strong test finishing must not re-enable a Fast test still running.
        if (revision === testRevision.current) setTesting(null);
      });
  };

  // ── Ollama model probe ──
  const [models, setModels] = useState<Record<"strong" | "fast", OllamaModelInfo[]>>({
    strong: [],
    fast: [],
  });
  const [detecting, setDetecting] = useState<"strong" | "fast" | null>(null);
  const [detectError, setDetectError] = useState<"strong" | "fast" | null>(null);
  const [detectEmpty, setDetectEmpty] = useState<"strong" | "fast" | null>(null);

  const detect = async (which: "strong" | "fast") => {
    const cur = configRef.current;
    if (!cur) return;
    setDetecting(which);
    setDetectError(null);
    setDetectEmpty(null);
    try {
      const found = await api.detectOllamaModels(cur[which].baseUrl.trim() || undefined);
      setModels((m) => ({ ...m, [which]: found }));
      // A valid empty list means Ollama is up but has no models — distinct
      // from an unreachable/invalid endpoint, which rejects above.
      setDetectEmpty(found.length === 0 ? which : null);
      // Spec §5.1 chain A step 4: an empty model field adopts the first
      // non-embedding model the server reports, so the slot is usable at once.
      // Re-read the live draft: the user may have typed a model or switched
      // provider while the probe was in flight, and must not be clobbered.
      const live = configRef.current;
      const sameSlot =
        live &&
        live[which].provider === cur[which].provider &&
        live[which].baseUrl.trim() === cur[which].baseUrl.trim();
      if (sameSlot && !live[which].model.trim()) {
        const first = found.find((m) => !/embed/i.test(m.name));
        if (first) setSlot(which, "model", first.name, true);
      }
    } catch {
      setModels((m) => ({ ...m, [which]: [] }));
      setDetectEmpty(null);
      setDetectError(which);
    } finally {
      setDetecting(null);
    }
  };

  // ── summary / translation / dedup preferences (migrated from Advanced) ──
  const autoSummarize = useUi((s) => s.prefs.autoSummarize);
  const setPref = useUi((s) => s.setPref);
  const [prompt, setPrompt] = useState("");
  const [savedPrompt, setSavedPrompt] = useState("");
  // The baseline as last persisted, read inside the serialised save chain so a
  // blur compares against what the previous save actually wrote.
  const savedPromptRef = useRef("");
  // Set on the first keystroke: a late init callback must not overwrite text
  // the user already typed (and possibly saved) while settings were loading.
  const promptEdited = useRef(false);
  // Whether `savedPromptRef` holds the stored value yet. Before the init read
  // returns the baseline is UNKNOWN, not "", so a blur that clears the field
  // must still write the empty string instead of matching the placeholder.
  const promptLoaded = useRef(false);
  // Serialises prompt writes: only a persisted value becomes the new baseline,
  // and an older save can never complete after (and clobber) a newer one.
  const promptSaveChain = useRef<Promise<void>>(Promise.resolve());
  const [defaultPrompt, setDefaultPrompt] = useState("");
  const [engine, setEngine] = useState("llm");
  const [translateLang, setTranslateLang] = useState("");
  const [dedupCap, setDedupCap] = useState("100");
  const [dedupCapLoaded, setDedupCapLoaded] = useState(false);
  const savedDedupCap = useRef("");
  const dedupCapEdited = useRef(false);
  // Serialises cap writes so two quick blurs compare against the value the
  // previous save actually persisted, not the pre-save one.
  const dedupSaveChain = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    Promise.all([
      api.getSetting("ai_summary_prompt"),
      api.getSetting("translate_engine"),
      api.getSetting("translate_target_lang"),
      api.getSetting("dedup_max_candidates"),
      api.defaultSummaryPrompt().catch(() => ""),
    ])
      .then(([sp, eng, tl, cap, dp]) => {
        if (sp && !promptEdited.current) {
          setPrompt(sp);
          setSavedPrompt(sp);
          savedPromptRef.current = sp;
        }
        // Whether or not the user already edited, the stored value is now
        // known: a later blur may safely treat an equal value as "no change".
        promptLoaded.current = true;
        if (typeof dp === "string") setDefaultPrompt(dp);
        if (eng === "google" || eng === "deepl" || eng === "bing" || eng === "llm")
          setEngine(eng);
        if (tl) setTranslateLang(tl);
        if (cap) {
          setDedupCap(cap);
          savedDedupCap.current = cap;
        }
      })
      .catch(reportError)
      .finally(() => setDedupCapLoaded(true));
  }, []);

  const saveSetting = (key: string, value: string, label: string) =>
    api
      .setSetting(key, value)
      .then(() => {
        onToast(t("settings.advanced.aiSaved", { label }));
        return true;
      })
      .catch((e) => {
        reportError(e);
        return false;
      });

  // ── ledger ──
  const [confirmClear, setConfirmClear] = useState(false);

  const exportCsv = async () => {
    try {
      const csv = await api.exportAiUsageCsv(0);
      await saveTextFile(csv, "ai-usage.csv", "CSV", ["csv"]);
    } catch (e) {
      reportError(e);
    }
  };

  const clearLogs = async () => {
    try {
      await api.clearAiUsageLogs();
      await qc.invalidateQueries({ queryKey: ["ai-usage-summary"] });
    } catch (e) {
      reportError(e);
    }
  };

  if (!config) {
    // Distinguish "still loading" from "failed to load": the latter needs a
    // visible error and a retry instead of a silently blank section.
    if (routing.isError) {
      return (
        <>
          <div className="settings-group">
            <p className="settings-group-desc">{errorText(routing.error)}</p>
            <button className="s-btn" type="button" onClick={() => routing.refetch()}>
              {t("common.retry")}
            </button>
          </div>
          {/* The semantic index does not depend on the routing table, so a
              routing load failure must not take its controls away. */}
          <SemanticIndexSection onToast={onToast} />
        </>
      );
    }
    return null;
  }

  const usageData = usage.data;
  // Prefer the config being edited: the usage summary is a separate query and
  // still holds the pre-save limit/warn values until it refetches.
  const limit = config.monthlyLimitUsd;
  const used = usageData?.cloudEstimatedUsd ?? 0;
  const warnPct = config.warnPct;
  const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
  const barClass = pct >= 100 ? "is-danger" : pct >= warnPct ? "is-warn" : "";
  const maxTaskUsd = Math.max(0, ...(usageData?.byTask ?? []).map((b) => b.estimatedUsd));

  return (
    <>
      <p className="settings-group-desc">{t("settings.ai.intro")}</p>
      <SlotSection
        which="strong"
        title={t("settings.ai.strongTitle")}
        slot={config.strong}
        testing={testing === "strong"}
        testResult={testResult?.which === "strong" ? testResult : null}
        models={models.strong}
        detecting={detecting === "strong"}
        detectError={detectError === "strong"}
        detectEmpty={detectEmpty === "strong"}
        onDetect={() => detect("strong")}
        onTest={() => runTest("strong")}
        onChange={(field, value, persist) =>
          setSlot("strong", field, value, persist)
        }
      />

      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.ai.fastTitle")}</h3>
        <Row label={t("settings.ai.fastEnabled")} desc={t("settings.ai.fastEnabledDesc")}>
          <Toggle
            id="ai-fast-toggle"
            checked={config.fastEnabled}
            onChange={(v) => commitField("fastEnabled", v)}
          />
        </Row>
        {config.fastEnabled ? (
          <SlotSection
            which="fast"
            nested
            title=""
            slot={config.fast}
            testing={testing === "fast"}
            testResult={testResult?.which === "fast" ? testResult : null}
            models={models.fast}
            detecting={detecting === "fast"}
            detectError={detectError === "fast"}
            detectEmpty={detectEmpty === "fast"}
            onDetect={() => detect("fast")}
            onTest={() => runTest("fast")}
            onChange={(field, value, persist) =>
              setSlot("fast", field, value, persist)
            }
          />
        ) : (
          <p className="settings-group-desc">{t("settings.ai.fastFallbackHint")}</p>
        )}
      </div>

      <div className="settings-group">
        <div className="ai-group-head">
          <h3 className="settings-group-title">{t("settings.ai.routingTitle")}</h3>
          <button className="s-btn" type="button" onClick={resetRoutes}>
            {t("settings.ai.routingReset")}
          </button>
        </div>
        <div className="ai-route-grid">
          {TASKS.map((task) => (
            <Row key={task} label={t(`settings.ai.task.${task}`)}>
              <Select
                id={`ai-route-select-${task}`}
                value={config.taskRoutes[task] ?? DEFAULT_TIER[task]}
                options={[
                  { value: "fast", label: t("settings.ai.tierFast") },
                  { value: "strong", label: t("settings.ai.tierStrong") },
                ]}
                onChange={(v) => setTaskTier(task, v)}
              />
            </Row>
          ))}
        </div>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.ai.budgetTitle")}
          {usageData?.periodLabel ? ` · ${usageData.periodLabel}` : ""}
        </h3>
        <div className="ai-budget-card">
          <div className="ai-budget-head">
            <span>
              {t("settings.ai.budgetUsedLabel", {
                used: formatUsd(used),
                limit: limit > 0 ? formatUsd(limit) : t("settings.ai.budgetUnlimited"),
              })}
            </span>
            {usageData && usageData.localRequests > 0 && (
              <span className="ai-budget-local">
                {t("settings.ai.budgetLocalSaved", { count: usageData.localRequests })}
              </span>
            )}
          </div>
          <div
            className="ai-budget-bar"
            id="ai-budget-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
          >
            <div className={`ai-budget-fill ${barClass}`} style={{ width: `${pct}%` }} />
          </div>
          <div className="ai-budget-meta">
            {limit > 0 ? `${pct.toFixed(1)}%` : "—"}
            {usageData && (
              <span>
                {t("settings.ai.budgetTotals", {
                  input: formatTokens(usageData.totalInputTokens),
                  output: formatTokens(usageData.totalOutputTokens),
                  count: usageData.totalRequests,
                })}
              </span>
            )}
          </div>
          {usageData && usageData.totalRequests === 0 && (
            <div className="ai-budget-empty">{t("settings.ai.budgetEmpty")}</div>
          )}
          {usage.isPending && (
            <div className="ai-usage-skeleton" aria-hidden="true">
              <div className="ai-budget-bar" />
              <div className="ai-budget-bar" />
            </div>
          )}
          {usageData && usageData.byTask.length > 0 && (
            <div className="ai-usage-bars">
              {[...usageData.byTask]
                .sort((a, b) => b.estimatedUsd - a.estimatedUsd)
                .map((b) => (
                  <div className="ai-usage-row" key={b.taskKind}>
                    <span className="ai-usage-name">
                      {t(`settings.ai.task.${b.taskKind}`, { defaultValue: b.taskKind })}
                    </span>
                    <div className="ai-budget-bar">
                      <div
                        className="ai-budget-fill"
                        style={{
                          width: maxTaskUsd > 0 ? `${(b.estimatedUsd / maxTaskUsd) * 100}%` : "0%",
                        }}
                      />
                    </div>
                    <span className="ai-usage-num">
                      {formatUsd(b.estimatedUsd)} · {b.requestCount}
                    </span>
                  </div>
                ))}
            </div>
          )}
          <div className="ai-budget-actions">
            <button className="s-btn" type="button" onClick={exportCsv}>
              {t("settings.ai.budgetExportCsv")}
            </button>
            <button
              className="s-btn danger"
              type="button"
              onClick={() => setConfirmClear(true)}
            >
              {t("settings.ai.budgetClear")}
            </button>
          </div>
        </div>
        <Row label={t("settings.ai.budgetMonthlyLimit")} desc={t("settings.ai.budgetMonthlyLimitDesc")}>
          <input
            className="s-text-input"
            type="number"
            min={0}
            step={0.5}
            value={config.monthlyLimitUsd}
            onChange={(e) =>
              patch({ ...config, monthlyLimitUsd: Number(e.target.value) || 0 })
            }
            onBlur={() =>
              commitField("monthlyLimitUsd", Math.max(0, configRef.current?.monthlyLimitUsd ?? 0))
            }
          />
        </Row>
        <Row label={t("settings.ai.budgetWarnPct")}>
          <input
            className="s-text-input"
            type="number"
            min={50}
            max={99}
            step={1}
            value={config.warnPct}
            onChange={(e) => patch({ ...config, warnPct: Number(e.target.value) || 80 })}
            onBlur={() =>
              commitField(
                "warnPct",
                Math.min(99, Math.max(50, Math.round(configRef.current?.warnPct ?? 80))),
              )
            }
          />
        </Row>
        <Row label={t("settings.ai.budgetPolicy")}>
          <Select
            id="ai-budget-policy"
            value={config.exceededPolicy}
            options={[
              { value: "block", label: t("settings.ai.budgetPolicyBlock") },
              { value: "fallback_local", label: t("settings.ai.budgetPolicyFallback") },
            ]}
            onChange={(v) => commitField("exceededPolicy", v)}
          />
        </Row>
        {config.exceededPolicy === "fallback_local" && !hasLocalSlot(config) && (
          <div className="ai-budget-hint">{t("settings.ai.budgetPolicyFallbackHint")}</div>
        )}
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.advanced.aiSummary")}</h3>
        <Row label={t("settings.advanced.autoSummarize")} desc={t("settings.advanced.autoSummarizeDesc")}>
          <Toggle
            checked={autoSummarize}
            onChange={(v) => setPref({ autoSummarize: v })}
          />
        </Row>
        <div className="ai-prompt">
          <div className="ai-prompt-label">
            <span>{t("settings.advanced.aiPromptLabel")}</span>
            <button
              className="s-btn"
              type="button"
              disabled={!prompt && savedPrompt === ""}
              onClick={() => {
                promptEdited.current = true;
                setPrompt("");
                promptSaveChain.current = promptSaveChain.current.then(async () => {
                  // Only a persisted clear moves the baseline; on failure the
                  // old text stays so a refocus+blur retries the reset.
                  const ok = await saveSetting(
                    "ai_summary_prompt",
                    "",
                    t("settings.advanced.aiPromptLabel"),
                  );
                  if (ok) {
                    savedPromptRef.current = "";
                    setSavedPrompt("");
                  }
                });
              }}
            >
              {t("settings.advanced.aiPromptReset")}
            </button>
          </div>
          <p className="settings-group-desc">{t("settings.advanced.aiPromptDesc")}</p>
          <textarea
            className="rule-input ai-prompt-input"
            {...NO_AUTOCORRECT}
            value={prompt}
            placeholder={defaultPrompt}
            onChange={(e) => {
              promptEdited.current = true;
              setPrompt(e.target.value);
            }}
            onBlur={() => {
              // A blur is user interaction too: clearing the field back to ""
              // leaves the value unchanged, so `onChange` may never fire, yet a
              // late init callback must still not resurrect the stored text.
              promptEdited.current = true;
              const trimmed = prompt.trim();
              if (trimmed !== prompt) setPrompt(trimmed);
              promptSaveChain.current = promptSaveChain.current.then(async () => {
                // Compare inside the chain: a previous save may have just moved
                // the baseline, and this one must not re-send its own text.
                // Before the init read returns the baseline is unknown (not ""),
                // so an explicit clear must still be written rather than
                // matching the placeholder baseline and being dropped.
                if (promptLoaded.current && trimmed === savedPromptRef.current) return;
                const ok = await saveSetting(
                  "ai_summary_prompt",
                  trimmed,
                  t("settings.advanced.aiPromptLabel"),
                );
                // Keep the old baseline on failure so the same text can be
                // submitted again; move it only once the write landed.
                if (ok) {
                  savedPromptRef.current = trimmed;
                  setSavedPrompt(trimmed);
                }
              });
            }}
            rows={6}
          />
        </div>
        <Row label={t("settings.advanced.translateEngine")} desc={t("settings.advanced.translateEngineDesc")}>
          <Select
            value={engine}
            options={[
              { value: "llm", label: t("settings.advanced.translateEngineLlm") },
              { value: "google", label: "Google" },
              { value: "deepl", label: "DeepL" },
              { value: "bing", label: "Bing" },
            ]}
            onChange={(v) => {
              setEngine(v);
              saveSetting("translate_engine", v, t("settings.advanced.translateEngineLabel")).then(
                () => qc.invalidateQueries({ queryKey: ["setting", "translate_engine"] }),
              );
            }}
          />
        </Row>
        <Row label={t("settings.advanced.translateLang")} desc={t("settings.advanced.translateLangDesc")}>
          <Select
            value={translateLang || i18n.language}
            options={LANGUAGES.map((l) => ({ value: l.code, label: l.label }))}
            onChange={(v) => {
              setTranslateLang(v as Language);
              saveSetting(
                "translate_target_lang",
                v,
                t("settings.advanced.translateLangLabel"),
              ).then(() =>
                qc.invalidateQueries({ queryKey: ["setting", "translate_target_lang"] }),
              );
            }}
          />
        </Row>
        <Row label={t("settings.advanced.dedupMaxCandidates")} desc={t("settings.advanced.dedupMaxCandidatesDesc")}>
          <input
            className="s-text-input"
            type="number"
            min={10}
            max={1000}
            step={1}
            disabled={!dedupCapLoaded}
            value={dedupCap}
            onChange={(e) => {
              dedupCapEdited.current = true;
              setDedupCap(e.target.value);
            }}
            onBlur={(e) => {
              if (!dedupCapLoaded || !dedupCapEdited.current) return;
              const raw = e.currentTarget.valueAsNumber;
              const n = Number.isFinite(raw) ? Math.min(1000, Math.max(10, Math.round(raw))) : 100;
              const next = String(n);
              setDedupCap(next);
              dedupSaveChain.current = dedupSaveChain.current.then(async () => {
                if (next === savedDedupCap.current) return;
                const ok = await saveSetting(
                  "dedup_max_candidates",
                  next,
                  t("settings.advanced.dedupMaxCandidates"),
                );
                // Only a persisted value becomes the new baseline.
                if (ok) savedDedupCap.current = next;
              });
            }}
          />
        </Row>
      </div>

      <TriageSettingsSection onToast={onToast} />

      <SemanticIndexSection onToast={onToast} />

      {confirmClear && (
        <ConfirmDialog
          title={t("settings.ai.budgetClear")}
          message={t("settings.ai.budgetClearConfirm")}
          confirmLabel={t("settings.ai.budgetClear")}
          onConfirm={clearLogs}
          onClose={() => setConfirmClear(false)}
        />
      )}
    </>
  );
}

/** Local semantic index management: engine choice, on-demand model download,
 *  pause/resume and rebuild. Model weights are never bundled with the app. */
function SemanticIndexSection({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ["embedding-status"],
    queryFn: api.embeddingGetStatus,
    refetchInterval: (q) =>
      q.state.data?.downloading ? 1500 : false,
  });
  const scope = useQuery({
    queryKey: ["setting", "embedding_scope_days"],
    queryFn: () => api.getSetting("embedding_scope_days"),
  });

  // Live progress events push straight into the cached status query.
  useEffect(() => {
    // Unit tests and browser previews have no Tauri IPC bridge; the query's
    // own polling still keeps the card usable there.
    if (!("__TAURI_INTERNALS__" in window)) return;
    const download = listen<number>("embedding:download-progress", (event) => {
      qc.setQueryData<EmbeddingIndexStatus>(["embedding-status"], (old) =>
        old
          ? { ...old, downloading: true, downloadPct: event.payload }
          : old,
      );
    });
    const indexed = listen<EmbeddingIndexStatus>("embedding:index-progress", (event) => {
      // A batch that was already running for the previous engine can land after
      // the user switched engines; keep the newer status instead of regressing it.
      qc.setQueryData<EmbeddingIndexStatus>(["embedding-status"], (old) =>
        old && old.modelId !== event.payload.modelId ? old : event.payload,
      );
    });
    return () => {
      download.then((f) => f());
      indexed.then((f) => f());
    };
  }, [qc]);

  const refresh = () => qc.invalidateQueries({ queryKey: ["embedding-status"] });
  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      refresh();
    } catch (e) {
      onToast(errorText(e));
    }
  };

  const data = status.data;
  const builtinSupported = data?.builtinSupported === true;
  // Older builds allowed selecting E5 even without the ONNX runtime.
  const engine = data?.engine === "builtin" && !builtinSupported ? "disabled" : data?.engine;
  const ready = engine !== "disabled" && data?.modelReady && !data.downloading;
  const scopeValue = scope.data ?? "90";
  const pct = Math.round(data?.indexedCount && data.totalEligible
    ? (data.indexedCount / data.totalEligible) * 100
    : 0);

  return (
    <div className="settings-group">
      <h3 className="settings-group-title">{t("settings.ai.semanticTitle")}</h3>
      {data && (
        <p className="settings-group-desc">
          {t(builtinSupported ? "settings.ai.semanticDesc" : "settings.ai.semanticUnsupported")}
        </p>
      )}
      {status.isError && (
        <p className="settings-group-desc">
          {errorText(status.error)}{" "}
          <button type="button" className="s-btn" onClick={() => status.refetch()}>
            {t("common.retry")}
          </button>
        </p>
      )}
      {engine && (
        <Row label={t("settings.ai.semanticEngine")}>
          <Select
            value={engine}
            options={[
              ...(builtinSupported
                ? [{ value: "builtin", label: t("settings.ai.semanticEngineBuiltin") }]
                : []),
              { value: "ollama", label: t("settings.ai.semanticEngineOllama") },
              { value: "disabled", label: t("settings.ai.semanticEngineDisabled") },
            ]}
            onChange={(value) => run(() => api.setSetting("embedding_engine", value))}
          />
        </Row>
      )}
      <Row label={t("settings.ai.semanticScope")}>
        <Select
          value={scopeValue}
          options={[
            { value: "90", label: t("settings.ai.semanticScope90d") },
            { value: "365", label: t("settings.ai.semanticScope365d") },
            { value: "0", label: t("settings.ai.semanticScopeAll") },
          ]}
          onChange={(value) =>
            run(
              () =>
                api
                  .setSetting("embedding_scope_days", value)
                  .then(() =>
                    qc.invalidateQueries({ queryKey: ["setting", "embedding_scope_days"] }),
                  ),
            )
          }
        />
      </Row>

      {engine !== "disabled" && data?.lastError && (
        <div className="settings-group-desc" role="alert">{data.lastError}</div>
      )}
      {ready && (
        <>
          <div className="settings-group-desc" role="status">
            {t("settings.ai.semanticIndexProgress", {
              indexed: data.indexedCount,
              total: data.totalEligible,
              pct,
            })}
          </div>
          {data.totalEligible > 0 && (
            <div className="semantic-progress" aria-hidden="true">
              <span style={{ width: `${pct}%` }} />
            </div>
          )}
        </>
      )}

      <div className="semantic-actions">
        {engine === "builtin" && builtinSupported && !data?.modelReady && (
          <button
            type="button"
            className="s-btn"
            disabled={data?.downloading}
            onClick={() => run(api.embeddingDownloadModel)}
          >
            {data?.downloading
              ? `${t("settings.ai.semanticDownloading")} ${Math.round(data.downloadPct)}%`
              : t("settings.ai.semanticDownload")}
          </button>
        )}
        {engine === "builtin" && ready && (
          <>
            <span className="settings-group-desc">{t("settings.ai.semanticModelReady")}</span>
            <button
              type="button"
              className="s-btn"
              onClick={() => run(api.embeddingDeleteModel)}
            >
              {t("settings.ai.semanticDeleteModel")}
            </button>
          </>
        )}
        {ready && (
          <>
            <button
              type="button"
              className="s-btn"
              onClick={() =>
                run(() => api.embeddingSetPaused(!data?.paused))
              }
            >
              {data?.paused ? t("settings.ai.semanticResume") : t("settings.ai.semanticPause")}
            </button>
            <button
              type="button"
              className="s-btn"
              onClick={() => run(api.embeddingRebuildIndex)}
            >
              {t("settings.ai.semanticRebuild")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** One provider slot: provider, key, model (+ Ollama probe), Base URL, test. */
function SlotSection({
  which,
  title,
  slot,
  testing,
  testResult,
  models,
  detecting,
  detectError,
  detectEmpty,
  onDetect,
  onTest,
  onChange,
  nested,
}: {
  which: "strong" | "fast";
  title: string;
  slot: AiSlotConfig;
  testing: boolean;
  testResult: { ok: boolean; text: string } | null;
  models: OllamaModelInfo[];
  detecting: boolean;
  detectError: boolean;
  detectEmpty: boolean;
  onDetect: () => void;
  onTest: () => void;
  onChange: <K extends keyof AiSlotConfig>(field: K, value: AiSlotConfig[K], persist: boolean) => void;
  nested?: boolean;
}) {
  const { t } = useTranslation();
  // Last model/baseUrl seen per provider, so switching away and back restores
  // a custom value instead of wiping it to the provider default.
  const remembered = useRef<Partial<Record<string, { model: string; baseUrl: string }>>>({});
  const isOllama = slot.provider === "ollama";
  const canTest = !testing && (!needsKey(slot) || slot.apiKey.trim() !== "");

  const modelPlaceholder =
    slot.provider === "openai"
      ? t("settings.advanced.aiModelPlaceholderOpenai")
      : slot.provider === "deepseek"
        ? t("settings.advanced.aiModelPlaceholderDeepseek")
        : slot.provider === "ollama"
          ? "qwen2.5:7b"
          : t("settings.advanced.aiModelPlaceholderAnthropic");

  return (
    <div className={nested ? "ai-slot nested" : "settings-group"}>
      {title && <h3 className="settings-group-title">{title}</h3>}
      <Row label={t("settings.advanced.aiProvider")}>
        <Select
          id={`ai-${which}-provider`}
          value={slot.provider}
          options={PROVIDERS.map((p) => ({
            value: p,
            label: p === "ollama" ? t("settings.ai.providerOllama") : p === "openai" ? "OpenAI" : p === "deepseek" ? "DeepSeek" : "Anthropic",
          }))}
          onChange={(v) => {
            // A provider switch loads its defaults; a blank Base URL / model
            // then resolves to the new provider's own defaults backend-side.
            const defaults: Record<AiProvider, { model: string; baseUrl: string }> = {
              anthropic: { model: "", baseUrl: "" },
              openai: { model: "", baseUrl: "" },
              deepseek: { model: "", baseUrl: "" },
              // Leave the model blank: the field's placeholder shows the
              // suggested tag, and the probe fills the first installed model.
              // Pre-filling a tag that may not be pulled makes a "working"
              // config that 404s on the first call.
              ollama: { model: "", baseUrl: "http://127.0.0.1:11434/v1" },
            };
            // A key belongs to one provider — carrying a cloud key over to a
            // local Ollama slot (or vice versa) would send the wrong credential.
            remembered.current[slot.provider] = {
              model: slot.model,
              baseUrl: slot.baseUrl,
            };
            const back = remembered.current[v];
            onChange("provider", v, false);
            onChange("apiKey", "", false);
            onChange("model", back?.model ?? defaults[v as AiProvider].model, false);
            onChange("baseUrl", back?.baseUrl ?? defaults[v as AiProvider].baseUrl, true);
            // Spec §5.1 chain A: switching to Ollama probes the local server
            // straight away so the model picker fills without a second click.
            if (v === "ollama") onDetect();
          }}
        />
      </Row>
      <Row label={t("settings.advanced.aiApiKey")} desc={t("settings.advanced.aiApiKeyDesc")}>
        <input
          className="s-text-input"
          id={`ai-${which}-apikey`}
          type="password"
          {...NO_AUTOCORRECT}
          value={slot.apiKey}
          placeholder={isOllama ? t("settings.ai.apiKeyLocalPlaceholder") : "sk-…"}
          onChange={(e) => onChange("apiKey", e.target.value, false)}
          onBlur={() => onChange("apiKey", slot.apiKey.trim(), true)}
        />
      </Row>
      <Row label={t("settings.advanced.aiModel")} desc={t("settings.advanced.aiModelDesc")}>
        <div className="ai-slot-row">
          <input
            className="s-text-input"
            type="text"
            {...NO_AUTOCORRECT}
            // The Row's aria-label lands on the layout wrapper, not this input,
            // so name the control itself.
            aria-label={t("settings.advanced.aiModel")}
            value={slot.model}
            placeholder={modelPlaceholder}
            onChange={(e) => onChange("model", e.target.value, false)}
            onBlur={() => onChange("model", slot.model.trim(), true)}
          />
          {isOllama && (
            <button
              className="s-btn"
              id={which === "strong" ? "ai-ollama-detect-btn" : "ai-ollama-detect-btn-fast"}
              type="button"
              disabled={detecting}
              onClick={onDetect}
            >
              {detecting ? t("settings.ai.detectingOllama") : t("settings.ai.detectOllama")}
            </button>
          )}
        </div>
      </Row>
      {isOllama && models.length > 0 && (
        <Row label={t("settings.ai.ollamaModelsFound", { count: models.length })}>
          <Select
            value={slot.model}
            options={models.map((m) => ({
              value: m.name,
              label: `${m.name} (${formatBytes(m.sizeBytes)})`,
            }))}
            onChange={(v) => onChange("model", v, true)}
          />
        </Row>
      )}
      {isOllama && detectError && (
        <Row label={t("settings.ai.ollamaNotRunning")}>
          <span className="ai-test-err" role="status">
            {t("settings.ai.ollamaNotRunning")}
            {slot.baseUrl.trim() ? ` (${slot.baseUrl.trim()})` : ""}
          </span>
        </Row>
      )}
      {isOllama && detectEmpty && (
        <Row label={t("settings.ai.ollamaEmpty")}>
          <span className="ai-test-hint" role="status">
            {slot.baseUrl.trim() || "http://127.0.0.1:11434"}
          </span>
        </Row>
      )}
      <Row label={t("settings.advanced.aiBaseUrl")} desc={t("settings.advanced.aiBaseUrlDesc")}>
        <input
          className="s-text-input"
          type="text"
          {...NO_AUTOCORRECT}
          value={slot.baseUrl}
          placeholder={isOllama ? "http://127.0.0.1:11434/v1" : "https://api.openai.com/v1"}
          onChange={(e) => onChange("baseUrl", e.target.value, false)}
          onBlur={() => onChange("baseUrl", slot.baseUrl.trim(), true)}
        />
      </Row>
      <TokenLimits
        which={which}
        slot={slot}
        onSave={(context, output) => {
          onChange("contextTokens", context, false);
          onChange("maxOutputTokens", output, true);
        }}
      />
      <Row label={t("settings.advanced.aiTest")} desc={t("settings.advanced.aiTestDesc")}>
        <div className="ai-test">
          <button
            className="s-btn"
            type="button"
            disabled={!canTest}
            onClick={onTest}
          >
            {testing ? t("settings.advanced.aiTesting") : t("settings.advanced.aiTest")}
          </button>
          {testResult && (
            <span className={testResult.ok ? "ai-test-ok" : "ai-test-err"} role="status">
              {testResult.text}
            </span>
          )}
        </div>
      </Row>
    </div>
  );
}

// Edit the pair separately from the persisted draft. This lets a user reduce
// the window first, then lower the output cap without saving an invalid pair.
function TokenLimits({
  which,
  slot,
  onSave,
}: {
  which: "strong" | "fast";
  slot: AiSlotConfig;
  onSave: (context: number, output: number) => void;
}) {
  const { t } = useTranslation();
  const [context, setContext] = useState(String(slot.contextTokens));
  const [output, setOutput] = useState(String(slot.maxOutputTokens));
  const [showError, setShowError] = useState(false);
  const valid = [context, output].every((v) =>
    Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) <= 0xffffffff
  ) && Number(output) < Number(context);
  const save = (windowSize: number, cap: number) => {
    setContext(String(windowSize));
    setOutput(String(cap));
    setShowError(false);
    if (windowSize !== slot.contextTokens || cap !== slot.maxOutputTokens) {
      onSave(windowSize, cap);
    }
  };
  const commit = () => valid ? save(Number(context), Number(output)) : setShowError(true);
  const errorId = `ai-${which}-limits-error`;
  const inputProps = {
    type: "number",
    className: "s-text-input",
    min: 1,
    step: 1,
    "aria-invalid": showError && !valid,
    "aria-describedby": showError && !valid ? errorId : undefined,
    onBlur: commit,
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") e.currentTarget.blur();
    },
  };
  return (
    <>
      <Row label={t("settings.ai.contextTokens")} desc={t("settings.ai.contextTokensDesc")}>
        <input
          {...inputProps}
          id={`ai-${which}-context`}
          value={context}
          onChange={(e) => setContext(e.target.value)}
        />
      </Row>
      <Row label={t("settings.ai.maxOutputTokens")} desc={t("settings.ai.maxOutputTokensDesc")}>
        <input
          {...inputProps}
          id={`ai-${which}-output`}
          value={output}
          onChange={(e) => setOutput(e.target.value)}
        />
      </Row>
      <div className="ai-limit-footer">
        {showError && !valid ? (
          <span className="ai-test-err" role="alert" id={errorId}>
            {t("error.aiInvalidTokenLimits")}
          </span>
        ) : (
          <span className="settings-row-desc">{t("settings.ai.tokenLimitsHint")}</span>
        )}
        <button type="button" className="s-btn" onClick={() => save(65536, 8192)}>
          {t("settings.ai.resetTokenLimits")}
        </button>
      </div>
    </>
  );
}

/* ── local row helpers (module-private in SettingsDialog) ── */
function Row({
  label,
  desc,
  children,
}: {
  label: string;
  desc?: string;
  children: React.ReactNode;
}) {
  const control = isValidElement(children)
    ? cloneElement(children as React.ReactElement<{ "aria-label"?: string }>, {
        "aria-label": label,
      })
    : children;
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        {desc && <div className="settings-row-desc">{desc}</div>}
      </div>
      <div className="settings-row-control">{control}</div>
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  disabled,
  id,
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
}) {
  return (
    <input
      type="checkbox"
      className="s-toggle"
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

function Select<T extends string>({
  value,
  options,
  onChange,
  id,
  "aria-label": ariaLabel,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  id?: string;
  "aria-label"?: string;
}) {
  return (
    <select
      className="s-select"
      id={id}
      value={value}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.value as T)}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** "AI triage & interest profile" settings group. Kept beside the routing
 *  controls because triage consumes the Fast/local slot configured above. */
function TriageSettingsSection({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const autoQ = useQuery({
    queryKey: ["setting", "triage_auto_on_refresh"],
    queryFn: () => api.getSetting("triage_auto_on_refresh"),
  });
  const limitQ = useQuery({
    queryKey: ["setting", "triage_run_limit"],
    queryFn: () => api.getSetting("triage_run_limit"),
  });
  const imagesQ = useQuery({
    queryKey: ["setting", "triage_images"],
    queryFn: () => api.getSetting("triage_images"),
  });
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const limit = limitDraft ?? limitQ.data ?? "48";
  const validLimit = Number.isInteger(Number(limit)) && Number(limit) >= 1 && Number(limit) <= 10000;
  const highQ = useQuery({
    queryKey: ["setting", "triage_high_threshold"],
    queryFn: () => api.getSetting("triage_high_threshold"),
  });
  const lowQ = useQuery({
    queryKey: ["setting", "triage_low_threshold"],
    queryFn: () => api.getSetting("triage_low_threshold"),
  });
  const signalsQ = useQuery({
    queryKey: ["triage-interest-signals"],
    queryFn: api.triageListInterestSignals,
  });

  const [auto, setAuto] = useState(false);
  const [high, setHigh] = useState(7.5);
  const [low, setLow] = useState(4.0);
  const [seeded, setSeeded] = useState(false);
  const [newTag, setNewTag] = useState("");
  const [signalWeight, setSignalWeight] = useState(1.5);
  const [confirmReset, setConfirmReset] = useState<"learned" | "all" | null>(null);

  const settingsError = autoQ.isError || highQ.isError || lowQ.isError || limitQ.isError || imagesQ.isError;
  // Seed only after every query succeeds: `isFetched` is also true on error,
  // which would lock the defaults in until the component remounts.
  if (!seeded && autoQ.isSuccess && highQ.isSuccess && lowQ.isSuccess) {
    setAuto(autoQ.data === "1");
    // An absent setting is `null`; `Number(null)` is 0, which would override
    // the defaults with an out-of-range slider value.
    const num = (v: string | null | undefined) =>
      v == null || v === "" ? Number.NaN : Number(v);
    const h = num(highQ.data);
    const l = num(lowQ.data);
    if (Number.isFinite(h)) setHigh(h);
    if (Number.isFinite(l)) setLow(l);
    setSeeded(true);
  }

  const persist = async (key: string, value: string) => {
    try {
      await api.setSetting(key, value);
      await qc.invalidateQueries({ queryKey: ["setting", key] });
      onToast(t("settings.advanced.aiSaved", { label: t("triage.settingsHeading") }));
    } catch (e) {
      reportError(e);
    }
  };

  const refreshAfterProfile = () => {
    void qc.invalidateQueries({ queryKey: ["triage-interest-signals"] });
    void qc.invalidateQueries({ queryKey: ["triage-counts"] });
    void qc.invalidateQueries({ queryKey: ["articles"] });
    void qc.invalidateQueries({ queryKey: ["triage-low"] });
  };

  // Commit the high threshold on mouse/touch release or a keyboard change;
  // when the clamp moved the low bound, save that alongside it.
  const commitHigh = () => {
    // Always persist the low bound too: onChange may already have lowered the
    // local value while the stored setting still holds the old, higher one.
    const safeLow = Math.min(low, Math.max(2, high - 1));
    if (safeLow !== low) setLow(safeLow);
    void persist("triage_high_threshold", String(high));
    void persist("triage_low_threshold", String(safeLow));
  };
  const commitLow = () => {
    void persist("triage_low_threshold", String(low));
  };

  const addSignal = async (weight: number) => {
    const tag = newTag.trim();
    if (!tag || !Number.isFinite(weight) || Math.abs(weight) > 3) return;
    try {
      await api.triageUpsertInterestSignal(tag, weight);
      // Only clear the field if the user has not typed a new tag meanwhile;
      // a late response must not discard an unsubmitted draft.
      setNewTag((cur) => (cur.trim() === tag ? "" : cur));
      refreshAfterProfile();
    } catch (e) {
      reportError(e);
    }
  };

  return (
    <div className="settings-group triage-settings">
      <h3 className="settings-group-title">{t("triage.settingsHeading")}</h3>
      {settingsError && (
        <div className="settings-group-desc">
          {t("common.loadFailed")}{" "}
          <button
            type="button"
            onClick={() => {
              if (autoQ.isError) void autoQ.refetch();
              if (limitQ.isError) void limitQ.refetch();
              if (imagesQ.isError) void imagesQ.refetch();
              if (highQ.isError) void highQ.refetch();
              if (lowQ.isError) void lowQ.refetch();
            }}
          >
            {t("common.retry")}
          </button>
        </div>
      )}
      <Row label={t("triage.runLimit")} desc={t("triage.runLimitDesc")}>
        <input
          className="s-text-input"
          type="number"
          min={1}
          max={10000}
          step={1}
          disabled={!limitQ.isSuccess}
          value={limit}
          aria-invalid={!validLimit}
          onChange={(e) => setLimitDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
          onBlur={() => {
            if (limitDraft === null || !validLimit) return;
            void persist("triage_run_limit", String(Number(limit))).then(() => {
              setLimitDraft((current) => current === limit ? null : current);
            });
          }}
        />
      </Row>
      {!validLimit && <div role="alert" className="settings-group-desc">{t("error.triageInvalidLimit")}</div>}
      <Row label={t("triage.images")} desc={t("triage.imagesDesc")}>
        <Select
          value={imagesQ.data ?? "off"}
          options={[
            { value: "off", label: t("triage.imagesOff") },
            { value: "strong", label: t("settings.ai.tierStrong") },
            { value: "fast", label: t("settings.ai.tierFast") },
            { value: "both", label: t("triage.imagesBoth") },
          ]}
          onChange={(value) => void persist("triage_images", value)}
        />
      </Row>
      <Row label={t("triage.autoOnRefresh")} desc={t("triage.autoOnRefreshDesc")}>
        <Toggle
          checked={auto}
          disabled={!seeded}
          onChange={(v) => {
            setAuto(v);
            void persist("triage_auto_on_refresh", v ? "1" : "0");
          }}
        />
      </Row>
      <Row label={t("triage.highThreshold")} desc={t("triage.highThresholdDesc")}>
        <input
          type="range"
          min={6}
          max={9}
          step={0.5}
          value={high}
          disabled={!seeded}
          onChange={(e) => {
            const next = Math.min(9, Math.max(6, Number(e.target.value)));
            setHigh(next);
            if (next - 1 < low) setLow(Math.max(2, next - 1));
          }}
          onMouseUp={commitHigh}
          onTouchEnd={commitHigh}
          onKeyUp={(e) => {
            if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
              commitHigh();
            }
          }}
        />
      </Row>
      <Row label={t("triage.lowThreshold")} desc={t("triage.lowThresholdDesc")}>
        <input
          type="range"
          min={2}
          max={5.5}
          step={0.5}
          value={low}
          disabled={!seeded}
          onChange={(e) => {
            const next = Math.min(high - 1, Math.max(2, Number(e.target.value)));
            setLow(next);
          }}
          onMouseUp={commitLow}
          onTouchEnd={commitLow}
          onKeyUp={(e) => {
            if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
              commitLow();
            }
          }}
        />
      </Row>

      <TriagePreferencesPanel onToast={onToast} refresh={refreshAfterProfile} />
      <h4 className="settings-subtitle">{t("triage.interestProfileHeading")}</h4>
      <p className="settings-group-desc">{t("triage.weightHint")}</p>
      <div className="triage-signal-list">
        {(signalsQ.data ?? []).map((s) => (
          <span
            key={s.tagNorm}
            className={`triage-signal-chip ${s.weight < 0 ? "negative" : "positive"}`}
          >
            <button
              type="button"
              title={t("triage.editSignal")}
              onClick={() => {
                setNewTag(s.tagDisplay);
                setSignalWeight(s.weight);
              }}
            >
              #{s.tagDisplay} {s.weight >= 0 ? "+" : ""}{s.weight.toFixed(2).replace(/0$/, "")}
              {" · "}{t(s.source === "manual" ? "triage.manual" : "triage.learned")}
            </button>
            <button
              type="button"
              aria-label={t("triage.removeSignal") + " " + s.tagDisplay}
              onClick={() => {
                void api
                  .triageDeleteInterestSignal(s.tagNorm)
                  .then(refreshAfterProfile)
                  .catch(reportError);
              }}
            >
              ×
            </button>
          </span>
        ))}
        {signalsQ.isError && <button type="button" className="s-btn" onClick={() => void signalsQ.refetch()}>{t("common.retry")}</button>}
        {signalsQ.data?.length === 0 && (
          <span className="settings-group-desc">{t("triage.profileEmpty")}</span>
        )}
      </div>
      <div className="triage-signal-add">
        <input
          className="s-text-input"
          type="text"
          value={newTag}
          maxLength={24}
          aria-label={t("triage.addSignalPlaceholder")}
          placeholder={t("triage.addSignalPlaceholder")}
          onChange={(e) => setNewTag(e.target.value)}
          onKeyDown={(e) => {
            // Enter that confirms an IME candidate must not submit the tag.
            if (e.key === "Enter" && !isComposingKey(e.nativeEvent)) {
              void addSignal(signalWeight);
            }
          }}
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
        />
        <input
          className="s-text-input triage-weight"
          type="number"
          min={-3}
          max={3}
          step={0.1}
          aria-label={t("triage.weight")}
          value={Number.isFinite(signalWeight) ? signalWeight : ""}
          onChange={(e) => setSignalWeight(e.currentTarget.valueAsNumber)}
        />
        <button type="button" className="s-btn" onClick={() => void addSignal(signalWeight)}
          disabled={!newTag.trim() || !Number.isFinite(signalWeight) || Math.abs(signalWeight) > 3}>
          {t("triage.saveSignal")}
        </button>
        <button type="button" className="s-btn ghost" onClick={() => setConfirmReset("learned")}>
          {t("triage.clearLearned")}
        </button>
        <button type="button" className="s-btn ghost" onClick={() => setConfirmReset("all")}>
          {t("triage.resetProfile")}
        </button>
      </div>
      {confirmReset && (
        <ConfirmDialog
          title={t(confirmReset === "learned" ? "triage.clearLearned" : "triage.resetProfile")}
          message={t(confirmReset === "learned" ? "triage.clearLearnedConfirm" : "triage.resetConfirm")}
          confirmLabel={t("common.clear")}
          onClose={() => setConfirmReset(null)}
          onConfirm={() => {
            setConfirmReset(null);
            void api
              .triageClearInterestSignals(confirmReset === "learned")
              .then(refreshAfterProfile)
              .catch(reportError);
          }}
        />
      )}
    </div>
  );
}
