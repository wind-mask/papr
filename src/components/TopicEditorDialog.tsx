import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { reportError } from "../toast";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { isComposingKey } from "../lib/ime";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { TAG_PALETTE } from "../lib/tagColors";
import Icon from "./Icon";
import type { TagSuggestion, Topic, TopicColor, TopicInput, TopicPreviewResult } from "../types";

interface Props {
  topic?: Topic | null;
  initialName?: string;
  initialSeedTag?: string;
  onSaved: (topic: Topic) => void;
  onClose: () => void;
}

const COLORS = Object.keys(TAG_PALETTE) as TopicColor[];

/** Long enough that ordinary typing settles first: each preview scans the whole
 *  candidate window, so firing per paused keystroke would queue up re-ranks. */
const PREVIEW_DEBOUNCE_MS = 400;

/** A lane with more seeds than this stops being a lane and starts being a
 *  second feed list; the backend caps nothing, so the editor does. */
const MAX_SEED_TAGS = 20;

/** Short: the tag list is a cheap indexed aggregation, and the previous rows
 *  stay on screen while the next query lands. */
const TAG_SEARCH_DEBOUNCE_MS = 180;

/** Keep in step with `topics::{MIN,MAX,DEFAULT}_THRESHOLD`: the backend
 *  clamps every write into this band, so a preset below the floor would save
 *  as 0.84 and stop matching the button that produced it. */
const SENSITIVITY: { key: "loose" | "balanced" | "strict"; value: number }[] = [
  { key: "loose", value: 0.84 },
  { key: "balanced", value: 0.86 },
  { key: "strict", value: 0.88 },
];

export default function TopicEditorDialog({
  topic,
  initialName,
  initialSeedTag,
  onSaved,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const pushTopicModal = useUi((s) => s.pushTopicModal);
  const popTopicModal = useUi((s) => s.popTopicModal);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const title = topic ? t("topics.editTitle") : t("topics.createNew");
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  const [name, setName] = useState(topic?.name ?? initialName ?? "");
  const [color, setColor] = useState<TopicColor>(topic?.color ?? "clay");
  const [seedTags, setSeedTags] = useState<string[]>(
    topic?.seedTags ?? (initialSeedTag ? [initialSeedTag] : []),
  );
  const [tagSearch, setTagSearch] = useState("");
  // Settled search text: what the visible suggestion list was ranked for.
  const [tagQuery, setTagQuery] = useState("");
  const [suggestions, setSuggestions] = useState<TagSuggestion[] | null>(null);
  // The query the settled `suggestions` were ranked for. The first answer to a
  // new query arrives asynchronously, so between the debounce firing and that
  // response landing the rows on screen still belong to the previous query —
  // Enter must not pick one of them.
  const [suggestionsFor, setSuggestionsFor] = useState("");
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [suggestError, setSuggestError] = useState(false);
  const [suggestRetry, setSuggestRetry] = useState(0);
  const [activeTagIndex, setActiveTagIndex] = useState(0);
  // Display spelling per norm, so a chip picked from the list keeps the
  // library's casing instead of the normalized key.
  const [tagDisplay, setTagDisplay] = useState<Record<string, string>>({});
  const [description, setDescription] = useState(topic?.description ?? "");
  const [threshold, setThreshold] = useState(topic?.threshold ?? 0.86);
  const [pinned, setPinned] = useState(topic?.pinned ?? true);
  const [preview, setPreview] = useState<TopicPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A save can outlive this instance: the user closes the editor and opens a
  // new one while it is in flight. The old answer may still refresh the cache,
  // but must not close the editor that replaced this instance.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Let the reader tear down its native original-page webview while we are up
  // (issue #54).
  useEffect(() => {
    pushTopicModal();
    return () => popTopicModal();
  }, [pushTopicModal, popTopicModal]);

  // Focus the name field on open, for a new lane and for an edit alike — the
  // focus trap's own "focus the first control" would otherwise land on the
  // header close button.
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Escape closes the dialog wherever focus sits inside it; an IME candidate
  // cancel (isComposingKey) must not.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e) || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const input = useMemo<TopicInput>(
    () => ({
      name,
      description,
      color,
      seedTags,
      mutedTags: topic?.mutedTags ?? [],
      threshold,
      pinned,
    }),
    [name, description, color, seedTags, threshold, pinned, topic],
  );

  // Preview pipeline state: latest payload for the debounced fire, one request
  // in flight at a time (a newer payload queues in its place), and a sequence
  // number so a slow answer never overwrites a newer one.
  const latestInputRef = useRef(input);
  latestInputRef.current = input;
  const previewSeq = useRef(0);
  const previewBusy = useRef(false);
  const previewQueued = useRef<TopicInput | null>(null);
  const seedTagsKey = seedTags.join("\u0000");

  const enqueuePreview = useCallback(function run(next: TopicInput) {
    if (previewBusy.current) {
      previewQueued.current = next;
      return;
    }
    previewBusy.current = true;
    const seq = ++previewSeq.current;
    api
      .topicPreviewMatches(next)
      .then((result) => {
        if (seq === previewSeq.current) setPreview(result);
      })
      .catch(() => {
        if (seq === previewSeq.current) setPreview(null);
      })
      .finally(() => {
        previewBusy.current = false;
        const queued = previewQueued.current;
        previewQueued.current = null;
        if (queued) run(queued);
        else if (seq === previewSeq.current) setPreviewLoading(false);
      });
  }, []);

  // Live, zero-write preview. Each call scans the candidate window and re-ranks
  // it, so it must never run once per keystroke and never run twice at once:
  // requests are debounced, coalesced to a single in-flight call, and stale
  // answers are dropped by sequence number. Only fields that change the match
  // set (name / description / tags / threshold) trigger it — recolouring or
  // pinning the lane must not re-rank anything.
  useEffect(() => {
    const trimmed = name.trim();
    if (!trimmed) {
      // Invalidate anything in flight; nothing else would clear the flag and
      // the status would stay "loading" forever on an empty name.
      previewSeq.current += 1;
      previewQueued.current = null;
      setPreview(null);
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    const handle = window.setTimeout(() => {
      // The payload carries the latest non-triggering fields too (colour,
      // pinned), so read them at fire time rather than at effect time.
      enqueuePreview(latestInputRef.current);
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, description, seedTagsKey, threshold]);

  // Tag suggestions: typing is debounced, and the picked tags are part of the
  // query because they decide which tags co-occur. The previous rows stay on
  // screen while the next answer lands, and a late answer for an older query
  // is dropped, so the 148px list never blanks or reflows mid-typing.
  useEffect(() => {
    const handle = window.setTimeout(
      () => setTagQuery(tagSearch.trim()),
      TAG_SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(handle);
  }, [tagSearch]);

  const suggestSeq = useRef(0);
  useEffect(() => {
    const seq = ++suggestSeq.current;
    setSuggestLoading(true);
    setSuggestError(false);
    api
      .topicSuggestTags(tagQuery || undefined, seedTags, 40)
      .then((rows) => {
        if (seq !== suggestSeq.current) return;
        setSuggestions(rows);
        setSuggestionsFor(tagQuery);
        setTagDisplay((prev) => {
          const next = { ...prev };
          for (const row of rows) next[row.tagNorm] = row.tagDisplay;
          return next;
        });
      })
      .catch(() => {
        if (seq === suggestSeq.current) setSuggestError(true);
      })
      .finally(() => {
        if (seq === suggestSeq.current) setSuggestLoading(false);
      });
  }, [tagQuery, seedTags, suggestRetry]);

  useEffect(() => setActiveTagIndex(0), [tagQuery]);
  // Keyboard navigation moves the active option without moving focus (focus
  // stays in the input). Keep the active row in the list's scroll viewport so
  // the tag Enter would toggle is the one the user can see.
  useEffect(() => {
    const option = document.getElementById(
      `topic-tag-option-${tagRows[activeTagIndex]?.tagNorm ?? ""}`,
    );
    // jsdom (tests) has no scrollIntoView; optional call keeps the effect a
    // no-op there instead of throwing from a passive effect.
    option?.scrollIntoView?.({ block: "nearest" });
  }, [activeTagIndex, suggestionsFor]);

  // Tag identity is case-insensitive everywhere (the library stores one norm
  // per casing variant); only the display spelling varies.
  const sameTag = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  const addTag = (raw: string) => {
    const display = raw.trim().replace(/^#+/, "").trim();
    if (!display) return;
    const norm = display.toLowerCase();
    setTagDisplay((prev) => ({ ...prev, [norm]: display }));
    setSeedTags((prev) =>
      prev.length >= MAX_SEED_TAGS || prev.some((x) => sameTag(x, norm))
        ? prev
        : [...prev, norm],
    );
  };

  const removeTag = (norm: string) =>
    setSeedTags((prev) => prev.filter((tag) => !sameTag(tag, norm)));

  const toggleSeedTag = (norm: string) => {
    setSeedTags((prev) => {
      if (prev.some((tag) => sameTag(tag, norm))) {
        return prev.filter((tag) => !sameTag(tag, norm));
      }
      if (prev.length >= MAX_SEED_TAGS) return prev;
      return [...prev, norm];
    });
  };

  const addCustomTag = () => {
    addTag(tagSearch);
    setTagSearch("");
    setTagQuery("");
  };

  const trimmedSearch = tagSearch.trim();
  // The visible list belongs to the query actually rendered, i.e. the one whose
  // answer has landed. While a newer query is in flight, keep showing the old
  // rows but do not let Enter pick them and do not claim "no match".
  const listCurrent = trimmedSearch === tagQuery && tagQuery === suggestionsFor;
  const tagRows = suggestions ?? [];
  const activeTag =
    tagRows.length > 0 ? tagRows[Math.min(activeTagIndex, tagRows.length - 1)] : null;
  const draftNorm = trimmedSearch.replace(/^#+/, "").trim().toLowerCase();
  const maxSeedReached = seedTags.length >= MAX_SEED_TAGS;
  const showCustomAdd =
    listCurrent &&
    trimmedSearch.length > 0 &&
    !tagRows.some((row) => row.tagNorm === draftNorm);

  const onTagSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // An IME candidate window owns the arrow keys and Enter until it closes.
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveTagIndex((i) => Math.min(i + 1, Math.max(tagRows.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveTagIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!listCurrent) {
        // The visible rows are ranked for an older query; Enter must not pick
        // one of them. Add the text actually typed instead.
        if (trimmedSearch) addCustomTag();
      } else if (activeTag) {
        toggleSeedTag(activeTag.tagNorm);
      } else if (trimmedSearch) {
        addCustomTag();
      }
    }
  };

  const save = async () => {
    if (saving) return;
    if (!name.trim()) {
      setError(t("error.emptyTopicName"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = topic
        ? await api.updateTopic(topic.id, input)
        : await api.createTopic(input);
      // The cache refresh is wanted either way; closing is not, when this
      // instance has been replaced by a newer editor.
      onSaved(saved);
      if (mountedRef.current) onClose();
    } catch (e) {
      if (mountedRef.current) {
        setError(String(e));
        reportError(e);
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <div className="settings-backdrop" {...backdropProps}>
      <div
        className="settings-window topic-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-content">
          <div className="settings-header">
            <h2>{title}</h2>
          </div>
          <button
            type="button"
            className="settings-close"
            onClick={onClose}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <Icon name="x" size={15} />
          </button>

          <div className="settings-scroll topic-dialog-body">
            <p className="integ-hint">{t("topics.editorIntro")}</p>

            <label className="integ-field">
              <span>{t("topics.nameLabel")}</span>
              <input
                ref={inputRef}
                className="s-text-input"
                value={name}
                placeholder={t("topics.namePlaceholder")}
                onChange={(e) => setName(e.target.value)}
                {...NO_AUTOCORRECT}
              />
            </label>
            <p className="integ-hint">{t("topics.nameHint")}</p>

            <div className="integ-field">
              <span>{t("topics.colorLabel")}</span>
              <div className="hl-swatch-row" role="radiogroup">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`hl-swatch ${color === c ? "active" : ""}`}
                    style={{ background: TAG_PALETTE[c] }}
                    aria-label={c}
                    aria-pressed={color === c}
                    onClick={() => setColor(c)}
                  />
                ))}
              </div>
              <p className="integ-hint">{t("topics.colorHint")}</p>
            </div>

            <div className="integ-field">
              <span>{t("topics.seedTagsLabel")}</span>
              <p className="integ-hint">{t("topics.seedTagsHint")}</p>
              <p className="integ-hint">{t("topics.muteHint")}</p>
              <div className="topic-dialog-tags">
                {seedTags.map((tag) => (
                  <span key={tag} className="tag">
                    #{tagDisplay[tag] ?? tag}
                    <button
                      type="button"
                      aria-label={t("common.remove")}
                      onClick={() => removeTag(tag)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>

              <div className="topic-tag-picker">
                <div className="topic-tag-search">
                  <input
                    className="s-text-input"
                    value={tagSearch}
                    placeholder={t("topics.seedTagsSearchPlaceholder")}
                    role="combobox"
                    aria-expanded={true}
                    aria-controls="topic-tag-listbox"
                    aria-autocomplete="list"
                    aria-activedescendant={
                      activeTag ? `topic-tag-option-${activeTag.tagNorm}` : undefined
                    }
                    onChange={(e) => setTagSearch(e.target.value)}
                    onKeyDown={onTagSearchKeyDown}
                    {...NO_AUTOCORRECT}
                  />
                  {tagSearch.length > 0 && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t("common.clear")}
                      onClick={() => {
                        setTagSearch("");
                        setTagQuery("");
                      }}
                    >
                      <Icon name="x" size={12} />
                    </button>
                  )}
                </div>

                <div
                  id="topic-tag-listbox"
                  className="topic-tag-list"
                  role="listbox"
                  aria-multiselectable="true"
                  aria-busy={suggestLoading}
                  aria-label={
                    suggestLoading ? t("topics.seedTagsLoading") : t("topics.seedTagsLabel")
                  }
                >
                  {suggestLoading &&
                    suggestions === null &&
                    [0, 1, 2, 3].map((i) => (
                      <div key={i} className="sk-line" style={{ width: `${88 - i * 12}%` }} />
                    ))}
                  {suggestions !== null && tagRows.length === 0 && (
                    <p className="topic-tag-empty">
                      {trimmedSearch ? t("topics.seedTagsNoMatch") : t("topics.seedTagsEmptyDb")}
                    </p>
                  )}
                  {tagRows.map((row) => {
                    const selected = seedTags.includes(row.tagNorm);
                    const disabled = !selected && maxSeedReached;
                    return (
                      <button
                        key={row.tagNorm}
                        id={`topic-tag-option-${row.tagNorm}`}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        aria-disabled={disabled || undefined}
                        className={`topic-tag-option ${selected ? "is-selected" : ""} ${
                          row === activeTag ? "is-active" : ""
                        }`}
                        onClick={() => {
                          // The rows belong to the settled query: while a newer
                          // search is still running, a click (or Enter, via the
                          // keyboard handler's own guard) must not pick a tag
                          // the user is no longer looking for.
                          if (!disabled && listCurrent) toggleSeedTag(row.tagNorm);
                        }}
                      >
                        <span className="topic-tag-label">#{row.tagDisplay}</span>
                        <span className="topic-tag-meta">
                          {row.articleCount}
                          {t("topics.seedTagsCountUnit")}
                          {row.lastUsedAt ? ` · ${row.lastUsedAt.slice(0, 10)}` : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {showCustomAdd && (
                  <button
                    type="button"
                    className="topic-tag-custom"
                    disabled={maxSeedReached}
                    onClick={addCustomTag}
                  >
                    + {t("topics.seedTagsAddCustom", { tag: draftNorm })}
                  </button>
                )}
                {maxSeedReached && <p className="integ-hint">{t("topics.seedTagsMaxHint")}</p>}
                {suggestError && (
                  <div className="topic-error" role="alert">
                    {t("articleList.loadError")}{" "}
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setSuggestRetry((n) => n + 1)}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                )}
              </div>
            </div>

            <label className="integ-field">
              <span>{t("topics.descriptionLabel")}</span>
              <textarea
                className="s-text-input topic-dialog-textarea"
                value={description}
                placeholder={t("topics.descriptionPlaceholder")}
                rows={3}
                onChange={(e) => setDescription(e.target.value)}
                {...NO_AUTOCORRECT}
              />
            </label>
            <p className="integ-hint">{t("topics.descriptionHint")}</p>

            <div className="integ-field">
              <span>{t("topics.sensitivityLabel")}</span>
              <div className="s-seg" role="group">
                {SENSITIVITY.map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    className={Math.abs(threshold - s.value) < 0.001 ? "on" : ""}
                    aria-pressed={Math.abs(threshold - s.value) < 0.001}
                    onClick={() => setThreshold(s.value)}
                  >
                    {t(`topics.sensitivity${s.key[0].toUpperCase()}${s.key.slice(1)}`)}
                  </button>
                ))}
              </div>
              <p className="integ-hint">{t("topics.sensitivityHint")}</p>
            </div>

            <label className="topic-dialog-check">
              <input
                type="checkbox"
                className="s-toggle"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
              />
              <span>{t("topics.pinnedToBriefing")}</span>
            </label>
            <p className="integ-hint">{t("topics.pinnedHint")}</p>

            {/* Fixed-height slot: the previous result stays on screen while the
                next one computes (stale-while-fetching), so the dialog neither
                resizes nor blanks out mid-typing. */}
            <div className="topic-preview" aria-live="polite" aria-busy={previewLoading}>
              <div className="topic-preview-head">
                <span>
                  {preview && preview.totalMatches > 0
                    ? t("topics.previewCount", {
                        count: preview.totalMatches,
                        tag: preview.tagMatches,
                        vector: preview.vectorOnlyMatches,
                      })
                    : t("topics.previewHint")}
                </span>
                {previewLoading && <span className="topic-preview-status">{t("common.loading")}</span>}
              </div>
              {preview && preview.totalMatches > 0 && (
                <ul>
                  {preview.sampleTitles.map(([id, sampleTitle, feed]) => (
                    <li key={id}>
                      <span className="topic-preview-feed">{feed}</span> {sampleTitle}
                    </li>
                  ))}
                </ul>
              )}
              {!previewLoading && preview && preview.totalMatches === 0 && (
                <span className="topic-preview-muted">{t("topics.previewEmpty")}</span>
              )}
              {!previewLoading && preview && !preview.hasVectorEngine && (
                <div className="topic-preview-muted">
                  {t("topics.noVectorFallbackHint")}{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      // Close this dialog, then let its host open Settings: the
                      // two must never hold a focus trap at once.
                      onClose();
                      window.dispatchEvent(
                        new CustomEvent("papr:open-settings", { detail: "ai" }),
                      );
                    }}
                  >
                    {t("topics.enableVectorCta")}
                  </button>
                </div>
              )}
            </div>
            {error && <div className="topic-error" role="alert">{error}</div>}
          </div>

          <div className="topic-dialog-actions">
            <button type="button" className="s-btn" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button type="button" className="s-btn primary" disabled={saving} onClick={save}>
              {topic ? t("topics.saveUpdate") : t("topics.saveCreate")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
