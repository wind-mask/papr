import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import type { Folder, TriagePreferences, TriagePreferencesView } from "../types";
import { flattenFolderOptions, getAncestorIds } from "../lib/folderTree";
import { reportError } from "../toast";

interface Props {
  onToast: (message: string) => void;
  refresh: () => void;
}

const key = ["triage-preferences"];
const learning = ["learnStars", "learnTags", "learnHighlights", "learnRescues", "learnDismissals"] as const;

export default function TriagePreferencesPanel(props: Props) {
  const { t } = useTranslation();
  const view = useQuery({ queryKey: key, queryFn: api.triagePreferences });
  const folders = useQuery({ queryKey: ["folders"], queryFn: api.listFolders });
  if (view.isError || folders.isError) {
    return <p className="settings-group-desc">{t("common.loadFailed")}{" "}
      <button type="button" className="s-btn" onClick={() => {
        void view.refetch();
        void folders.refetch();
      }}>{t("common.retry")}</button>
    </p>;
  }
  if (!view.data || !folders.data) return <p className="settings-group-desc">{t("common.loading")}</p>;
  return <Editor {...props} view={view.data} folders={folders.data} />;
}

function Editor({ onToast, refresh, view, folders }: Props & { view: TriagePreferencesView; folders: Folder[] }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [draft, setDraft] = useState<TriagePreferences | null>(null);
  const [scope, setScope] = useState("");
  const [busy, setBusy] = useState(false);
  const config = draft ?? view.config;
  const patch = (change: Partial<TriagePreferences>) => setDraft({ ...config, ...change });
  const ancestors = scope ? getAncestorIds(folders, Number(scope)) : [];
  const parentPrompt = ancestors.reverse()
    .map((id) => config.folderPrompts[id]?.trim()).find(Boolean);
  const fallback = scope
    ? parentPrompt || config.prompt.trim() || view.defaultPrompt
    : view.defaultPrompt;
  const prompt = scope ? config.folderPrompts[scope] ?? "" : config.prompt;
  function changePrompt(text: string) {
    if (!scope) return patch({ prompt: text });
    const folderPrompts = { ...config.folderPrompts };
    if (text) folderPrompts[scope] = text;
    else delete folderPrompts[scope];
    patch({ folderPrompts });
  }

  async function save() {
    setBusy(true);
    try {
      const saved = { ...config, prompt: config.prompt.trim(),
        folderPrompts: Object.fromEntries(Object.entries(config.folderPrompts)
          .filter(([id, text]) => text.trim() && folders.some((f) => String(f.id) === id))
          .map(([id, text]) => [id, text.trim()])),
      };
      await api.triageSavePreferences(saved);
      qc.setQueryData(key, { ...view, config: saved });
      setDraft(null);
      refresh();
      onToast(t("triage.saved"));
    } catch (err) { reportError(err); }
    finally { setBusy(false); }
  }

  async function learn() {
    setBusy(true);
    try {
      const count = await api.triageLearnHistory();
      refresh();
      onToast(t("triage.learnedCount", { count }));
    } catch (err) { reportError(err); }
    finally { setBusy(false); }
  }

  function toggle(field: typeof learning[number] | "useLearned" | "semantic") {
    const label = t(`triage.${field}`);
    return (
      <label key={field} className="triage-option">
        <span>{label}</span>
        <input type="checkbox" className="s-toggle" checked={config[field]}
          aria-label={label} onChange={(e) => patch({ [field]: e.target.checked })} />
      </label>
    );
  }

  return (
    <fieldset className="triage-preferences" disabled={busy}>
      <div className="triage-prompt-heading">
        <h4 className="settings-subtitle">{t("triage.prompt")}</h4>
        <select className="s-select" value={scope} aria-label={t("triage.scope")}
          onChange={(e) => setScope(e.target.value)}>
          <option value="">{t("triage.global")}</option>
          {flattenFolderOptions(folders).map((f) =>
            <option key={f.id} value={String(f.id)}>{f.path}{config.folderPrompts[f.id] ? " •" : ""}</option>)}
        </select>
      </div>
      <p className="settings-group-desc">{t("triage.promptDesc")}</p>
      <textarea className="rule-input ai-prompt-input" rows={5} maxLength={4000}
        aria-label={t("triage.prompt")} value={prompt} placeholder={fallback}
        onChange={(e) => changePrompt(e.target.value)} />
      <div className="triage-option-buttons">
        <button className="s-btn" type="button" onClick={() => changePrompt(view.artPrompt)}>{t("triage.artPreset")}</button>
        <button className="s-btn" type="button" onClick={() => changePrompt(view.defaultPrompt)}>{t("triage.articlePreset")}</button>
        <button className="s-btn ghost" type="button" onClick={() => changePrompt("")}>{t(scope ? "triage.inherit" : "triage.restorePrompt")}</button>
      </div>
      <hr />
      {toggle("semantic")}
      {config.semantic && <>
        <p className="settings-group-desc">{t(view.localVectors ? "triage.semanticActive" : "triage.semanticFallback")}</p>
        <label className="triage-option">
          <span>{t("triage.similarity")}</span>
          <input type="range" min="0.75" max="1" step="0.01" disabled={!view.localVectors}
            aria-label={t("triage.similarity")} value={config.similarity}
            onChange={(e) => patch({ similarity: Number(e.target.value) })} />
          <output>{config.similarity.toFixed(2)}</output>
        </label>
        <label className="triage-words">{t("triage.aliases")}
          <textarea className="rule-input" rows={3} maxLength={8000} value={config.aliases}
            aria-label={t("triage.aliases")} onChange={(e) => patch({ aliases: e.target.value })} />
        </label>
        <p className="settings-group-desc">{t("triage.aliasesDesc")}</p>
      </>}
      <label className="triage-option">
        <span>{t("triage.strength")}</span>
        <input type="range" min="0" max="2" step="0.1" aria-label={t("triage.strength")}
          value={config.strength} onChange={(e) => patch({ strength: Number(e.target.value) })} />
        <output>{config.strength.toFixed(1)}×</output>
      </label>
      <hr />
      <h4 className="settings-subtitle">{t("triage.sources")}</h4>
      <p className="settings-group-desc">{t("triage.sourcesDesc")}</p>
      <div className="triage-source-grid">{learning.map(toggle)}{toggle("useLearned")}</div>
      <label className="triage-option">
        <span>{t("triage.halfLife")}</span>
        <input type="number" className="s-text-input" min={1} max={3650}
          aria-label={t("triage.halfLife")} value={config.halfLifeDays || ""}
          onChange={(e) => patch({ halfLifeDays: Number(e.target.value) })} />
      </label>
      <div className="triage-option-buttons">
        <button type="button" className="s-btn primary" onClick={save} disabled={!draft || !Number.isInteger(config.halfLifeDays) || config.halfLifeDays < 1 || config.halfLifeDays > 3650}>
          {t("triage.saveConfig")}
        </button>
        {draft && <button type="button" className="s-btn ghost" onClick={() => setDraft(null)}>{t("common.cancel")}</button>}
        <button type="button" className="s-btn" disabled={!!draft || !(config.learnStars || config.learnTags)}
          onClick={learn}>{t("triage.learnHistory")}</button>
      </div>
      <p className="settings-group-desc">{t(draft ? "triage.unsaved" : "triage.historyDesc")}</p>
    </fieldset>
  );
}
