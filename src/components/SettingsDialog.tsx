import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  cloneElement,
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { getVersion } from "@tauri-apps/api/app";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import * as api from "../api";
import { useUi, READER_BOUNDS, type OpenMode } from "../store";
import { useArticleActions } from "../hooks/articleActions";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { LANGUAGES, setLanguage, type Language } from "../i18n";
import {
  BUILTIN_KEYS,
  BUILTIN_META,
  MAX_ICON_BYTES,
  MAX_ICON_LENGTH,
  PLACEHOLDERS,
  WEBHOOK_METHODS,
  builtinReady,
  newIntegrationId,
  parseIntegrations,
  resolveIntegrationIcon,
  schemeStaticallyValid,
  type BuiltinConfig,
  type BuiltinKey,
  type CustomIntegration,
  type IntegrationSettings,
} from "../lib/integrations";
import { feedHost } from "../lib/feedMeta";
import {
  PARSER_FIELDS,
  PARSER_KEYS,
  PARSER_META,
  parseParsers,
  parserReady,
  type ParserConfig,
  type ParserKey,
  type ParsersSettings,
} from "../lib/parsers";
import { modKey, modCombo } from "../lib/platform";
import { isComposingKey } from "../lib/ime";
import { reportError, toast } from "../toast";
import { checkForUpdates } from "../lib/updater";
import { saveTextFile } from "../lib/save";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import { errorText } from "../lib/errors";
import type {
  Feed,
  RsshubEngineUpdateInfo,
  Rule,
  RuleAction,
  RuleCondition,
  RuleField,
  RuleOpenAction,
  RuleOperator,
  RulePreview,
  RuleRewrite,
} from "../types";
import { RULE_ACTIONS, RULE_FIELDS, RULE_OPEN_ACTIONS, RULE_OPERATORS } from "../types";
import Icon, { type IconName } from "./Icon";
import ConfirmDialog from "./ConfirmDialog";
import { useBackdropClose } from "../hooks/useBackdropClose";
import AiSettingsSection from "./AiSettingsSection";
import FeedAvatar from "./FeedAvatar";
import { qrSvgDataUrl } from "../lib/qrcode";

interface Props {
  onClose: () => void;
  onToast: (msg: string) => void;
  initialSection?: string;
  onAddFeed: () => void;
  /** Open the RSSHub route marketplace (owned by App, alongside the other
   *  top-level dialogs). */
  onOpenMarketplace: () => void;
}

// `labelKey` holds an i18n key — resolved with t() at render time. Nav icons
// stay monochrome (quiet ink, accent only on the active row) — one accent,
// used rarely, never a decorative rainbow of per-section colours.
const SECTIONS: { id: string; labelKey: string; icon: IconName }[] = [
  { id: "general", labelKey: "settings.nav.general", icon: "settings" },
  { id: "appearance", labelKey: "settings.nav.appearance", icon: "globe" },
  { id: "reading", labelKey: "settings.nav.reading", icon: "eye" },
  { id: "ai", labelKey: "settings.nav.ai", icon: "sparkle" },
  { id: "subscriptions", labelKey: "settings.nav.subscriptions", icon: "rss" },
  { id: "filters", labelKey: "settings.nav.filters", icon: "mute" },
  { id: "sync", labelKey: "settings.nav.sync", icon: "refresh" },
  { id: "integrations", labelKey: "settings.nav.integrations", icon: "link" },
  { id: "parsers", labelKey: "settings.nav.parsers", icon: "flask" },
  { id: "shortcuts", labelKey: "settings.nav.shortcuts", icon: "command" },
  { id: "notifications", labelKey: "settings.nav.notifications", icon: "inbox" },
  { id: "advanced", labelKey: "settings.nav.advanced", icon: "sort" },
  { id: "about", labelKey: "settings.nav.about", icon: "sparkle" },
];

/** The app version read from the Tauri bundle config at runtime, cached so the
 *  one IPC round-trip is shared between the sidebar footer and the About pane.
 *  Sourcing it live keeps the displayed version from drifting out of sync with
 *  `tauri.conf.json` the way a hardcoded string does on every release bump. */
let versionPromise: Promise<string> | null = null;
function useAppVersion(): string {
  const [version, setVersion] = useState("");
  useEffect(() => {
    versionPromise ??= getVersion().catch(() => "");
    let live = true;
    versionPromise.then((v) => {
      if (live) setVersion(v);
    });
    return () => {
      live = false;
    };
  }, []);
  return version;
}

const resolveSection = (id?: string) =>
  id && SECTIONS.some((s) => s.id === id) ? id : "general";

export default function SettingsDialog({
  onClose,
  onToast,
  initialSection,
  onAddFeed,
  onOpenMarketplace,
}: Props) {
  const { t } = useTranslation();
  const [section, setSection] = useState(() => resolveSection(initialSection));
  useEffect(() => {
    setSection(resolveSection(initialSection));
  }, [initialSection]);
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const windowRef = useRef<HTMLDivElement>(null);
  const version = useAppVersion();
  useFocusTrap(windowRef);

  // Escape closes the dialog from anywhere inside it. `isComposingKey`
  // skips the Escape that only cancels an IME candidate window; a nested
  // modal (parser credentials / a confirm) renders its own backdrop inside
  // this window — while one is up it owns Escape, so the outer close
  // stands down rather than tearing down both layers at once.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e) || e.defaultPrevented) return;
      if (windowRef.current?.querySelector(".modal-backdrop")) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const cur = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const feedCount = feeds.data?.length ?? 0;

  const subs: Record<string, string> = {
    general: t("settings.sub.general"),
    appearance: t("settings.sub.appearance"),
    reading: t("settings.sub.reading"),
    ai: t("settings.sub.ai"),
    subscriptions: t("settings.sub.subscriptions", { count: feedCount }),
    filters: t("settings.sub.filters"),
    sync: t("settings.sub.sync"),
    integrations: t("settings.sub.integrations"),
    parsers: t("settings.sub.parsers"),
    shortcuts: t("settings.sub.shortcuts"),
    notifications: t("settings.sub.notifications"),
    advanced: t("settings.sub.advanced"),
    about: t("settings.sub.about"),
  };

  return (
    <div className="settings-backdrop" {...useBackdropClose(onClose)}>
      <div
        className="settings-window"
        ref={windowRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-sidebar">
          <div className="settings-sidebar-title">
            {t("settings.title")}
            <span className="badge">{modCombo(",")}</span>
          </div>
          {SECTIONS.map((s) => (
            <div
              key={s.id}
              id={`settings-nav-${s.id}`}
              className={`settings-nav-item ${section === s.id ? "active" : ""}`}
              onClick={() => setSection(s.id)}
            >
              <span className="nav-ico">
                <Icon name={s.icon} size={15} />
              </span>
              {t(s.labelKey)}
            </div>
          ))}
          <div className="settings-nav-spacer" />
          <div className="settings-version">
            Papr{version && ` ${version}`}
          </div>
        </div>

        <div className="settings-content">
          <div className="settings-header">
            <h2>{t(cur.labelKey)}</h2>
            <span className="sub">{subs[section]}</span>
          </div>
          <button
            className="settings-close"
            onClick={onClose}
            title={t("settings.closeTitle")}
          >
            <Icon name="x" size={15} />
          </button>

          <div className="settings-scroll">
            {section === "general" && <GeneralSection />}
            {section === "appearance" && <AppearanceSection />}
            {section === "reading" && <ReadingSection />}
            {section === "ai" && <AiSettingsSection onToast={onToast} />}
            {section === "subscriptions" && (
              <SubscriptionsSection
                feeds={feeds.data ?? []}
                onToast={onToast}
                onAddFeed={onAddFeed}
              />
            )}
            {section === "filters" && (
              <FiltersSection feeds={feeds.data ?? []} onToast={onToast} />
            )}
            {section === "sync" && <SyncSection onToast={onToast} />}
            {section === "integrations" && <IntegrationsSection />}
            {section === "parsers" && (
              <ParsersSection onOpenMarketplace={onOpenMarketplace} />
            )}
            {section === "shortcuts" && <ShortcutsSection />}
            {section === "notifications" && <NotificationsSection />}
            {section === "advanced" && <AdvancedSection onToast={onToast} />}
            {section === "about" && <AboutSection />}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── row helpers ─────────────────────────────────────────── */
function Row({
  label,
  desc,
  children,
}: {
  label: string;
  desc?: string;
  children: React.ReactNode;
}) {
  // Name the row's control with the row label so screen readers don't just
  // announce a bare "checkbox" / "slider" / "combobox". The control
  // components forward the injected aria-label to their element.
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
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  return (
    <input
      type="checkbox"
      className="s-toggle"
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
  "aria-label": ariaLabel,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  "aria-label"?: string;
}) {
  return (
    <select
      className="s-select"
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

function Segmented<T extends string>({
  value,
  options,
  onChange,
  "aria-label": ariaLabel,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  "aria-label"?: string;
}) {
  return (
    <div className="s-seg" role="group" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          className={value === o.value ? "on" : ""}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The keys that actually move an `<input type="range">`. `onKeyUp` fires for
 *  every key release while the slider is focused — Tab (which merely lands or
 *  leaves focus), Shift, the modifier keys — so committing on a bare keyup
 *  would run `onCommit` for a key that never changed the value. For the
 *  network-timeout slider that side effect is a full HTTP-client rebuild, so a
 *  user simply Tab-navigating through Settings would trigger one. Restrict the
 *  commit to releases of a value-changing key. */
const SLIDER_KEYS = new Set([
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
  "Home", "End", "PageUp", "PageDown",
]);

function Slider({
  value,
  min,
  max,
  step = 1,
  unit = "",
  onChange,
  onCommit,
  "aria-label": ariaLabel,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  /** Fires on every drag tick — for cheap, live updates (e.g. reader preview). */
  onChange?: (v: number) => void;
  /** Fires once the drag/keypress settles — for costly side effects (a backend
   *  write, an HTTP-client rebuild) that must not run ~20× across one drag. */
  onCommit?: (v: number) => void;
  "aria-label"?: string;
}) {
  const [draft, setDraft] = useState(value);
  // Follow external changes (async settings load, reset) when not mid-drag.
  useEffect(() => setDraft(value), [value]);
  return (
    <>
      <input
        type="range"
        className="s-slider"
        min={min}
        max={max}
        step={step}
        value={draft}
        aria-label={ariaLabel}
        aria-valuetext={`${draft}${unit}`}
        onChange={(e) => {
          const v = Number(e.target.value);
          setDraft(v);
          onChange?.(v);
        }}
        onPointerUp={(e) =>
          onCommit?.(Number((e.target as HTMLInputElement).value))
        }
        onKeyUp={(e) => {
          // Only a key that can move the slider commits — a bare keyup from
          // Tab / Shift / a modifier never changed the value.
          if (SLIDER_KEYS.has(e.key)) {
            onCommit?.(Number((e.target as HTMLInputElement).value));
          }
        }}
      />
      <span className="s-value">
        {draft}
        {unit}
      </span>
    </>
  );
}

/** A toggle row backed by a persisted backend setting ("1" / "0"). */
function SettingFlag({
  settingKey,
  label,
  desc,
  fallback = false,
  onChanged,
}: {
  settingKey: string;
  label: string;
  desc?: string;
  fallback?: boolean;
  onChanged?: (v: boolean) => void;
}) {
  const [val, setVal] = useState(fallback);
  useEffect(() => {
    api
      .getSetting(settingKey)
      .then((v) => {
        if (v != null && v !== "") setVal(v === "1");
      })
      .catch(() => {});
  }, [settingKey]);
  const change = (v: boolean) => {
    setVal(v);
    api.setSetting(settingKey, v ? "1" : "0").catch(() => {});
    onChanged?.(v);
  };
  return (
    <Row label={label} desc={desc}>
      <Toggle checked={val} onChange={change} />
    </Row>
  );
}

/** Bytes → human-readable size. */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Open-at-login toggle, backed by the OS via the autostart plugin. */
function LaunchAtLogin() {
  const { t } = useTranslation();
  const [on, setOn] = useState(false);
  useEffect(() => {
    isEnabled().then(setOn).catch(() => {});
  }, []);
  const change = async (v: boolean) => {
    try {
      if (v) await enable();
      else await disable();
      setOn(v);
    } catch (e) {
      reportError(e);
    }
  };
  return (
    <Row
      label={t("settings.general.launchAtLogin")}
      desc={t("settings.general.launchAtLoginDesc")}
    >
      <Toggle checked={on} onChange={change} />
    </Row>
  );
}

/* ── general ─────────────────────────────────────────────── */
// Auto-refresh "off" is stored as a year-long interval — the only lever the
// backend scheduler exposes (it reads `refresh_interval_min`, minimum 5).
const OFF_INTERVAL = 525600;

// A persisted numeric setting, coerced into the range its `<Slider>` accepts.
// Settings live in the backend DB and are normally written numeric, but a
// stale value from an older build with different slider limits — or a corrupt
// non-numeric value — would otherwise flow straight into a `<Slider>`: an
// out-of-range value pins the thumb at the limit while the readout shows a
// contradicting number, and a NaN renders the value as a literal "NaN". This
// mirrors `store.ts`'s `ls.num`, which validates the localStorage-backed
// reader sliders for exactly the same reason.
function clampSetting(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function GeneralSection() {
  const { t } = useTranslation();
  const prefs = useUi((s) => s.prefs);
  const setPref = useUi((s) => s.setPref);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshMins, setRefreshMins] = useState(30);

  useEffect(() => {
    api
      .getSetting("refresh_interval_min")
      .then((v) => {
        const n = v ? Number(v) : 30;
        // A finite interval at/above the "off" sentinel means auto-refresh is
        // disabled; anything else is a live interval clamped to the slider's
        // 5–120 range (a stale larger value would otherwise show e.g. "150
        // minutes" with the thumb stuck at 120, and a NaN would read "NaN").
        if (Number.isFinite(n) && n >= 100000) setAutoRefresh(false);
        else {
          setAutoRefresh(true);
          setRefreshMins(clampSetting(v ?? null, 30, 5, 120));
        }
      })
      .catch(() => {});
  }, []);

  const writeInterval = (auto: boolean, mins: number) => {
    api
      .setSetting("refresh_interval_min", auto ? String(mins) : String(OFF_INTERVAL))
      .catch(() => {});
  };

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.general.refresh")}</h3>
        <Row
          label={t("settings.general.autoRefresh")}
          desc={t("settings.general.autoRefreshDesc")}
        >
          <Toggle
            checked={autoRefresh}
            onChange={(v) => {
              setAutoRefresh(v);
              writeInterval(v, refreshMins);
            }}
          />
        </Row>
        {autoRefresh && (
          <Row
            label={t("settings.general.refreshInterval")}
            desc={t("settings.general.refreshIntervalDesc")}
          >
            <Slider
              value={refreshMins}
              min={5}
              max={120}
              step={5}
              unit={t("settings.general.minutesUnit")}
              onChange={setRefreshMins}
              onCommit={(m) => writeInterval(true, m)}
            />
          </Row>
        )}
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.general.readBehavior")}</h3>
        <Row label={t("settings.general.markReadOnOpen")}>
          <Toggle
            checked={prefs.markReadOnOpen}
            onChange={(v) => setPref({ markReadOnOpen: v })}
          />
        </Row>
        <Row
          label={t("settings.general.markReadOnScroll")}
          desc={t("settings.general.markReadOnScrollDesc")}
        >
          <Toggle
            checked={prefs.markReadOnScroll}
            onChange={(v) => setPref({ markReadOnScroll: v })}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.general.startup")}</h3>
        <LaunchAtLogin />
        <Row
          label={t("settings.general.startupView")}
          desc={t("settings.general.startupViewDesc")}
        >
          <Select
            value={prefs.startupView}
            options={[
              { value: "all", label: t("settings.general.startupAll") },
              { value: "unread", label: t("smart.unread") },
              { value: "starred", label: t("smart.starred") },
              { value: "last", label: t("settings.general.startupLast") },
            ]}
            onChange={(v) => setPref({ startupView: v })}
          />
        </Row>
        <Row label={t("settings.general.hideReadOnStartup")}>
          <Toggle
            checked={prefs.hideReadOnStartup}
            onChange={(v) => setPref({ hideReadOnStartup: v })}
          />
        </Row>
      </div>
    </>
  );
}

/* ── appearance ──────────────────────────────────────────── */
function AppearanceSection() {
  const { t, i18n } = useTranslation();
  const palette = useUi((s) => s.palette);
  const setPalette = useUi((s) => s.setPalette);
  const mode = useUi((s) => s.mode);
  const setMode = useUi((s) => s.setMode);
  const density = useUi((s) => s.density);
  const setDensity = useUi((s) => s.setDensity);
  const viewMode = useUi((s) => s.viewMode);
  const setViewMode = useUi((s) => s.setViewMode);
  const prefs = useUi((s) => s.prefs);
  const setPref = useUi((s) => s.setPref);

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.appearance.language")}</h3>
        <Row
          label={t("settings.appearance.uiLanguage")}
          desc={t("settings.appearance.languageDesc")}
        >
          <Select
            value={i18n.language}
            options={LANGUAGES.map((l) => ({ value: l.code, label: l.label }))}
            onChange={(v) => setLanguage(v as Language)}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.appearance.theme")}</h3>
        <Row
          label={t("settings.appearance.palette")}
          desc={t("settings.appearance.paletteDesc")}
        >
          <Segmented
            value={palette}
            options={[
              { value: "paper", label: t("settings.appearance.palettePaper") },
              { value: "frost", label: t("settings.appearance.paletteFrost") },
              { value: "contrast", label: t("settings.appearance.paletteContrast") },
            ]}
            onChange={setPalette}
          />
        </Row>
        <Row
          label={t("settings.appearance.appearance")}
          desc={t("settings.appearance.appearanceDesc")}
        >
          <Segmented
            value={mode}
            options={[
              { value: "light", label: t("settings.appearance.light") },
              { value: "dark", label: t("settings.appearance.dark") },
              { value: "system", label: t("settings.appearance.system") },
            ]}
            onChange={setMode}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.appearance.layout")}</h3>
        <Row
          label={t("settings.appearance.density")}
          desc={t("settings.appearance.densityDesc")}
        >
          <Segmented
            value={density}
            options={[
              { value: "compact", label: t("settings.appearance.densityCompact") },
              { value: "cozy", label: t("settings.appearance.densityCozy") },
              { value: "spacious", label: t("settings.appearance.densitySpacious") },
            ]}
            onChange={setDensity}
          />
        </Row>
        <Row label={t("settings.appearance.listStyle")}>
          <Segmented
            value={viewMode}
            options={[
              { value: "list", label: t("settings.appearance.listStyleList") },
              { value: "card", label: t("settings.appearance.listStyleCard") },
            ]}
            onChange={setViewMode}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.appearance.details")}</h3>
        <Row label={t("settings.appearance.sidebarCounts")}>
          <Toggle
            checked={prefs.showSidebarCounts}
            onChange={(v) => setPref({ showSidebarCounts: v })}
          />
        </Row>
        <Row
          label={t("settings.appearance.cardThumbs")}
          desc={t("settings.appearance.cardThumbsDesc")}
        >
          <Toggle
            checked={prefs.showCardThumbs}
            onChange={(v) => setPref({ showCardThumbs: v })}
          />
        </Row>
        <Row
          label={t("settings.appearance.reduceMotion")}
          desc={t("settings.appearance.reduceMotionDesc")}
        >
          <Toggle
            checked={prefs.reduceMotion}
            onChange={(v) => setPref({ reduceMotion: v })}
          />
        </Row>
      </div>
    </>
  );
}

/* ── reading ─────────────────────────────────────────────── */
function ReadingSection() {
  const { t } = useTranslation();
  const readerFont = useUi((s) => s.readerFont);
  const setReaderFont = useUi((s) => s.setReaderFont);
  const readerSize = useUi((s) => s.readerSize);
  const readerLeading = useUi((s) => s.readerLeading);
  const readerWidth = useUi((s) => s.readerWidth);
  const setReader = useUi((s) => s.setReader);
  const prefs = useUi((s) => s.prefs);
  const setPref = useUi((s) => s.setPref);
  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.reading.font")}</h3>
        <Row
          label={t("settings.reading.bodyFont")}
          desc={t("settings.reading.bodyFontDesc")}
        >
          <Segmented
            value={readerFont}
            options={[
              { value: "serif", label: t("settings.reading.serif") },
              { value: "sans", label: t("settings.reading.sans") },
              { value: "hyperlegible", label: t("settings.reading.hyperlegible") },
            ]}
            onChange={setReaderFont}
          />
        </Row>
        <Row label={t("settings.reading.fontSize")}>
          <Slider
            value={readerSize}
            min={READER_BOUNDS.size.min}
            max={READER_BOUNDS.size.max}
            unit="px"
            onChange={(v) => setReader({ readerSize: v })}
          />
        </Row>
        <Row label={t("settings.reading.lineHeight")}>
          <Slider
            value={readerLeading}
            min={READER_BOUNDS.leading.min}
            max={READER_BOUNDS.leading.max}
            step={5}
            unit="%"
            onChange={(v) => setReader({ readerLeading: v })}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.reading.layout")}</h3>
        <Row label={t("settings.reading.maxWidth")}>
          <Slider
            value={readerWidth}
            min={READER_BOUNDS.width.min}
            max={READER_BOUNDS.width.max}
            step={20}
            unit="px"
            onChange={(v) => setReader({ readerWidth: v })}
          />
        </Row>
        <Row
          label={t("settings.reading.readingTime")}
          desc={t("settings.reading.readingTimeDesc")}
        >
          <Toggle
            checked={prefs.showReadingTime}
            onChange={(v) => setPref({ showReadingTime: v })}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.reading.openModeTitle")}</h3>
        <Row
          label={t("settings.reading.defaultOpenMode")}
          desc={t("settings.reading.defaultOpenModeDesc")}
        >
          <Select
            value={prefs.defaultOpenMode}
            options={[
              { value: "reader", label: t("settings.subscriptions.openReader") },
              {
                value: "extracted",
                label: t("settings.subscriptions.openExtracted"),
              },
              { value: "web", label: t("settings.subscriptions.openWeb") },
            ]}
            onChange={(v) => setPref({ defaultOpenMode: v as OpenMode })}
          />
        </Row>
      </div>
    </>
  );
}

/* ── subscriptions ───────────────────────────────────────── */

/** The optional Folo API token, stored under the `folo_token` setting.
 *  With it, Folo shared-list imports see a list's full feed membership;
 *  without it Folo's backend embeds only the first few feeds. Saved on
 *  blur / Enter, like the other free-text fields. */
function FoloTokenGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  // `null` while loading — the input stays empty and disabled until the
  // stored value lands, so a save can't race the initial read.
  const [stored, setStored] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  // The settled value, mirrored in a ref so a save queued behind another one
  // compares against the truth that previous save is about to produce, not
  // the value captured at its own blur time. Without the chain, blur → save
  // → clear input → blur again would skip the clear ("" == the stale stored
  // value) and leave the token in the DB while the input shows empty.
  const storedRef = useRef("");
  const saveChain = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    api
      .getSetting("folo_token")
      .then((v) => {
        const value = v ?? "";
        storedRef.current = value;
        setStored(value);
        setDraft(value);
      })
      .catch(() => setStored(""));
  }, []);

  const save = () => {
    if (stored === null) return;
    const next = draft.trim();
    saveChain.current = saveChain.current.then(async () => {
      // Re-checked inside the chain: an earlier save in flight may have
      // already written exactly this draft.
      if (next === storedRef.current.trim()) return;
      try {
        await api.setSetting("folo_token", next);
        storedRef.current = next;
        setStored(next);
        onToast(
          t(
            next
              ? "settings.subscriptions.foloTokenSaved"
              : "settings.subscriptions.foloTokenCleared",
          ),
        );
      } catch (e) {
        reportError(e);
      }
    });
  };

  return (
    <div className="settings-group" style={{ marginBottom: 18 }}>
      <h3 className="settings-group-title">
        {t("settings.subscriptions.foloTokenTitle")}
      </h3>
      <Row
        label={t("settings.subscriptions.foloTokenLabel")}
        desc={t("settings.subscriptions.foloTokenDesc")}
      >
        <input
          className="modal-input"
          type="password"
          style={{ width: 240, marginBottom: 0 }}
          {...NO_AUTOCORRECT}
          disabled={stored === null}
          value={draft}
          placeholder={t("settings.subscriptions.foloTokenPlaceholder")}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            // Enter just blurs — the blur handler performs the save, so
            // calling save() here too would fire two identical writes.
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
      </Row>
    </div>
  );
}

function SubscriptionsSection({
  feeds,
  onToast,
  onAddFeed,
}: {
  feeds: Feed[];
  onToast: (m: string) => void;
  onAddFeed: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const [search, setSearch] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const filtered = feeds.filter(
    (f) => !search || f.title.toLowerCase().includes(search.toLowerCase()),
  );

  // Per-feed refresh interval. "default" ⇒ null (follow the global setting),
  // "off" ⇒ the 525600-minute sentinel, otherwise the literal minute count.
  const REFRESH_OFF = 525600;
  const intervalOptions = [
    { value: "default", label: t("settings.subscriptions.refreshDefault") },
    { value: "15", label: t("settings.subscriptions.refresh15m") },
    { value: "30", label: t("settings.subscriptions.refresh30m") },
    { value: "60", label: t("settings.subscriptions.refresh1h") },
    { value: "360", label: t("settings.subscriptions.refresh6h") },
    { value: "720", label: t("settings.subscriptions.refresh12h") },
    { value: "1440", label: t("settings.subscriptions.refresh1d") },
    { value: "off", label: t("settings.subscriptions.refreshOff") },
  ];
  const intervalValue = (m: number | null) =>
    m == null ? "default" : m >= REFRESH_OFF ? "off" : String(m);
  const updateInterval = (f: Feed, v: string) => {
    const minutes = v === "default" ? null : v === "off" ? REFRESH_OFF : Number(v);
    api
      .setFeedRefreshInterval(f.id, minutes)
      .then(() => qc.invalidateQueries({ queryKey: ["feeds"] }))
      .catch((e) => reportError(e));
  };
  // Per-feed auto-translate: opening an article from a feed with this on
  // translates it into the configured target language straight away.
  const updateAutoTranslate = (f: Feed, enabled: boolean) => {
    api
      .setFeedAutoTranslate(f.id, enabled)
      .then(() => qc.invalidateQueries({ queryKey: ["feeds"] }))
      .catch((e) => reportError(e));
  };
  // Per-feed open mode (issue #110): how the feed's articles open in the
  // reader pane. "default" ⇒ null (reader view, honouring the global
  // auto-extract preference).
  const openModeOptions = [
    { value: "default", label: t("settings.subscriptions.openDefault") },
    { value: "reader", label: t("settings.subscriptions.openReader") },
    { value: "extracted", label: t("settings.subscriptions.openExtracted") },
    { value: "web", label: t("settings.subscriptions.openWeb") },
  ];
  const updateOpenMode = (f: Feed, v: string) => {
    const mode = v === "default" ? null : (v as "reader" | "extracted" | "web");
    api
      .setFeedOpenMode(f.id, mode)
      .then(() => qc.invalidateQueries({ queryKey: ["feeds"] }))
      .catch((e) => reportError(e));
  };

  const exportOpml = async () => {
    try {
      const xml = await api.exportOpml();
      const saved = await saveTextFile(xml, "subscriptions.opml", "OPML", [
        "opml",
        "xml",
      ]);
      if (saved) onToast(t("settings.subscriptions.opmlExported"));
    } catch (e) {
      reportError(e);
    }
  };

  const importOpml = async (file: File) => {
    try {
      const n = await api.importOpml(await file.text());
      await qc.invalidateQueries();
      onToast(t("settings.subscriptions.opmlImported", { count: n }));
    } catch (e) {
      reportError(e);
    }
  };

  const unsubscribe = (f: Feed) =>
    api
      .deleteFeed(f.id)
      .then(() => {
        // Unsubscribing touches only article-bearing caches — unlike OPML
        // import, it needs no full invalidation.
        actions.refreshAfterBulk();
        onToast(t("settings.subscriptions.unsubscribed", { title: f.title }));
      })
      .catch((e) => reportError(e));

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept=".opml,.xml"
        style={{ display: "none" }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) importOpml(f);
          e.target.value = "";
        }}
      />
      <div className="settings-group" style={{ marginBottom: 18 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <div
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "6px 10px",
              borderRadius: 7,
              border: "1px solid var(--hair-strong)",
              background: "var(--panel)",
            }}
          >
            <Icon name="search" size={13} color="var(--muted)" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("settings.subscriptions.searchPlaceholder")}
              {...NO_AUTOCORRECT}
              style={{
                flex: 1,
                border: 0,
                outline: 0,
                background: "transparent",
                fontFamily: "inherit",
                fontSize: 12.5,
                color: "var(--ink)",
              }}
            />
          </div>
          <button className="s-btn" onClick={() => fileRef.current?.click()}>
            <Icon name="arrow-down" size={12} /> {t("settings.subscriptions.importOpml")}
          </button>
          <button className="s-btn" onClick={exportOpml}>
            <Icon name="arrow-up" size={12} /> {t("settings.subscriptions.export")}
          </button>
          <button className="s-btn primary" onClick={onAddFeed}>
            <Icon name="plus" size={12} /> {t("common.add")}
          </button>
        </div>
      </div>
      <RsshubEngineGroup />
      <FoloTokenGroup onToast={onToast} />
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.subscriptions.feedsCount", { count: filtered.length })}
        </h3>
        <div>
          {filtered.map((f) => (
            <div key={f.id} className="s-feed-row">
              <FeedAvatar
                title={f.title}
                faviconUrl={f.faviconUrl}
                seed={f.id}
                style={{ width: 22, height: 22, borderRadius: 5 }}
              />
              <span className="name">{f.title}</span>
              <span className="url">{feedHost(f)}</span>
              <div className="actions">
                <label
                  className="s-feed-autotr"
                  title={t("settings.subscriptions.autoTranslateDesc")}
                >
                  <Icon name="globe" size={13} color="var(--muted)" />
                  <Toggle
                    checked={f.autoTranslate}
                    onChange={(v) => updateAutoTranslate(f, v)}
                    aria-label={t("settings.subscriptions.autoTranslate")}
                  />
                </label>
                <Select
                  value={f.openMode ?? "default"}
                  options={openModeOptions}
                  onChange={(v) => updateOpenMode(f, v)}
                  aria-label={t("settings.subscriptions.openMode")}
                />
                <Select
                  value={intervalValue(f.refreshIntervalMin)}
                  options={intervalOptions}
                  onChange={(v) => updateInterval(f, v)}
                  aria-label={t("settings.subscriptions.refreshInterval")}
                />
                <button
                  className="icon-btn"
                  title={t("settings.subscriptions.unsubscribe")}
                  onClick={() => unsubscribe(f)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ))}
          {filtered.length === 0 && (
            <div
              style={{ padding: "16px 4px", fontSize: 13, color: "var(--muted)" }}
            >
              {t("settings.subscriptions.noMatch")}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

const RSSHUB_CN_MIRROR_KEY = "papr.rsshubCnMirror";

/**
 * The local RSSHub engine (route marketplace): installs the Bun runtime and
 * official `rsshub` npm package into the app data dir and executes `rsshub://`
 * subscriptions on this machine. No hosted instance is ever contacted.
 */
type EngineAction =
  | null
  | "install"
  | "update"
  | "check"
  | "browserInstall"
  | "browserUninstall"
  | "uninstall";

// Module scope, not component state: switching settings sections unmounts the
// group, and an in-flight install must not become clickable again on return.
let enginePendingAction: EngineAction = null;
const engineActionListeners = new Set<() => void>();

function setEnginePendingAction(next: EngineAction) {
  enginePendingAction = next;
  engineActionListeners.forEach((fn) => fn());
}

const subscribeEnginePendingAction = (fn: () => void) => {
  engineActionListeners.add(fn);
  return () => {
    engineActionListeners.delete(fn);
  };
};
const getEnginePendingAction = () => enginePendingAction;

function useEnginePendingAction(): EngineAction {
  return useSyncExternalStore(
    subscribeEnginePendingAction,
    getEnginePendingAction,
    getEnginePendingAction,
  );
}

// Same reason as above: a check that finishes after the user switches panes
// must still show its result on return. The mirror travels with the result so
// a stale check made against the other registry is ignored.
type EngineUpdateResult = {
  mirror: boolean;
  info: RsshubEngineUpdateInfo;
} | null;

let engineUpdateResult: EngineUpdateResult = null;
const engineUpdateListeners = new Set<() => void>();

function setEngineUpdateResult(next: EngineUpdateResult) {
  engineUpdateResult = next;
  engineUpdateListeners.forEach((fn) => fn());
}

const subscribeEngineUpdateResult = (fn: () => void) => {
  engineUpdateListeners.add(fn);
  return () => {
    engineUpdateListeners.delete(fn);
  };
};
const getEngineUpdateResult = () => engineUpdateResult;

function useEngineUpdateResult(): EngineUpdateResult {
  return useSyncExternalStore(
    subscribeEngineUpdateResult,
    getEngineUpdateResult,
    getEngineUpdateResult,
  );
}

function RsshubEngineGroup() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ["rsshub-engine"],
    queryFn: api.engineStatus,
  });
  const [cnMirror, setCnMirror] = useState<boolean>(() => {
    try {
      return localStorage.getItem(RSSHUB_CN_MIRROR_KEY) === "true";
    } catch {
      return false;
    }
  });
  const updateResult = useEngineUpdateResult();
  const busyAction = useEnginePendingAction();

  const info = status.data?.info ?? null;
  const installed = status.data?.installed ?? false;
  const managedBrowser = info?.flavor === "browser";
  const runtime = status.data?.runtime;
  const browser = status.data?.browser;
  const source = (bundled: boolean) =>
    t(bundled ? "settings.rsshub.managedTool" : "settings.rsshub.systemTool");
  const busy = busyAction !== null;
  const updateInfo =
    updateResult?.mirror === cnMirror ? updateResult.info : null;

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["rsshub-engine"] });

  const toggleCnMirror = (next: boolean) => {
    setCnMirror(next);
    setEngineUpdateResult(null);
    try {
      localStorage.setItem(RSSHUB_CN_MIRROR_KEY, String(next));
    } catch {
      // ignore storage errors
    }
  };

  const runAction = async (
    kind: NonNullable<typeof busyAction>,
    fn: () => Promise<void>,
  ) => {
    if (enginePendingAction !== null) return;
    setEnginePendingAction(kind);
    try {
      await fn();
    } catch (e) {
      reportError(e);
    } finally {
      setEnginePendingAction(null);
    }
  };

  const installOrUpdate = () => {
    // Without a settled status we do not know whether this is a first install
    // (which may resolve `latest`) or an update the user never confirmed.
    if (!status.isSuccess) return;
    void runAction(installed ? "update" : "install", async () => {
      await api.engineInstallOrUpdate(cnMirror, updateInfo?.latestVersion);
      setEngineUpdateResult(null);
      await refresh();
    });
  };

  const checkUpdate = () =>
    runAction("check", async () => {
      const res = await api.engineCheckUpdate(cnMirror);
      setEngineUpdateResult({ mirror: cnMirror, info: res });
    });

  const installBrowser = () =>
    runAction("browserInstall", async () => {
      await api.engineInstallBrowser();
      await refresh();
    });

  const uninstallBrowser = () =>
    runAction("browserUninstall", async () => {
      await api.engineUninstallBrowser();
      await refresh();
    });

  const uninstall = () =>
    runAction("uninstall", async () => {
      await api.engineUninstall();
      setEngineUpdateResult(null);
      await refresh();
    });

  const engineDesc = (() => {
    if (busyAction === "install" || busyAction === "update") {
      return t("settings.rsshub.engineInstallingHint");
    }
    if (status.isError) return t("settings.rsshub.engineStatusError");
    if (status.isPending) return t("settings.rsshub.engineStatusLoading");
    if (!installed) return t("settings.rsshub.engineNotInstalledDesc");
    const state = t(
      status.data?.running
        ? "settings.rsshub.engineRunning"
        : "settings.rsshub.engineIdle",
    );
    return runtime ? `${state} · ${source(runtime.bundled)} · ${runtime.path}` : state;
  })();

  return (
    <div className="settings-group" style={{ marginBottom: 18 }}>
      <h3 className="settings-group-title">{t("settings.rsshub.engineTitle")}</h3>
      <p className="settings-group-desc">{t("settings.rsshub.engineDesc")}</p>
      <Row
        label={
          installed
            ? t("settings.rsshub.engineVersion", {
                rsshub: info?.rsshubVersion ?? "",
                runtime: runtime ? `${runtime.name} ${runtime.version}` : "",
              })
            : t("settings.rsshub.engineNotInstalled")
        }
        desc={engineDesc}
      >
        <div
          style={{
            display: "flex",
            gap: 8,
            alignItems: "center",
            flexWrap: "wrap",
            justifyContent: "flex-end",
          }}
        >
          {installed ? (
            <>
              {updateInfo && !updateInfo.updateAvailable && (
                <span style={{ fontSize: 12, color: "var(--muted)" }}>
                  {t("settings.rsshub.engineUpToDate")}
                </span>
              )}
              {updateInfo?.updateAvailable && (
                <button
                  className="s-btn primary"
                  disabled={busy}
                  onClick={installOrUpdate}
                >
                  <Icon name="arrow-down" size={12} />
                  {t(
                    busyAction === "update"
                      ? "settings.rsshub.engineUpdating"
                      : "settings.rsshub.engineUpdateTo",
                    { version: updateInfo.latestVersion },
                  )}
                </button>
              )}
              <button className="s-btn" disabled={busy} onClick={checkUpdate}>
                <Icon name="refresh" size={12} />
                {t(
                  busyAction === "check"
                    ? "settings.rsshub.engineChecking"
                    : "settings.rsshub.engineCheckUpdate",
                )}
              </button>
              <button
                className="icon-btn"
                title={t("settings.rsshub.engineUninstall")}
                disabled={busy}
                onClick={uninstall}
              >
                <Icon name="trash" size={13} />
              </button>
            </>
          ) : status.isError ? (
            <button
              className="s-btn"
              onClick={() => void status.refetch()}
            >
              <Icon name="refresh" size={12} />
              {t("settings.rsshub.engineStatusRetry")}
            </button>
          ) : (
            <button
              className="s-btn primary"
              disabled={busy || status.isPending}
              onClick={installOrUpdate}
            >
              <Icon name="arrow-down" size={12} />
              {t(
                busyAction === "install"
                  ? "settings.rsshub.engineInstalling"
                  : "settings.rsshub.engineInstall",
              )}
            </button>
          )}
        </div>
      </Row>
      {installed && info?.installer && (
        <Row
          label={t("settings.rsshub.installerLabel")}
          desc={`${info.installer.name} ${info.installer.version} · ${source(info.installer.bundled)} · ${info.installer.path}`}
        >
          {null}
        </Row>
      )}
      <Row
        label={t("settings.rsshub.cnMirrorLabel")}
        desc={t("settings.rsshub.cnMirrorDesc")}
      >
        <Toggle
          checked={cnMirror}
          disabled={busy}
          onChange={toggleCnMirror}
        />
      </Row>
      {installed && (
        <Row
          label={t("settings.rsshub.browserLabel")}
          desc={
            busyAction === "browserInstall"
              ? t("settings.rsshub.browserInstallingHint")
              : browser
                ? `${source(browser.bundled)} · ${browser.version} · ${browser.path}`
                : t("settings.rsshub.browserMissingDesc")
          }
        >
          {managedBrowser ? (
            <button
              className="s-btn"
              disabled={busy}
              onClick={uninstallBrowser}
            >
              {t(
                busyAction === "browserUninstall"
                  ? "settings.rsshub.browserRemoving"
                  : "settings.rsshub.browserRemove",
              )}
            </button>
          ) : browser ? null : (
            <button
              className="s-btn"
              disabled={busy}
              onClick={installBrowser}
            >
              <Icon name="arrow-down" size={12} />
              {t(
                busyAction === "browserInstall"
                  ? "settings.rsshub.browserInstalling"
                  : "settings.rsshub.browserInstall",
              )}
            </button>
          )}
        </Row>
      )}
    </div>
  );
}

/* ── sync ────────────────────────────────────────────────── */
function MobileWebGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const webStatus = useQuery({
    queryKey: ["web-server-status"],
    queryFn: api.webServerStatus,
  });
  const [portInput, setPortInput] = useState("14320");
  const [selectedUrlIdx, setSelectedUrlIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  // Server-side opt-in: the LAN token alone must not authorise exporting
  // article text to an AI provider. Off unless the owner turns it on here.
  const [dedupOnLan, setDedupOnLan] = useState(false);
  const [dedupOnLanLocked, setDedupOnLanLocked] = useState(false);

  useEffect(() => {
    api
      .getSetting("lan_dedup_enabled")
      .then((v) => setDedupOnLan(v === "1"))
      .catch((e) => {
        // The stored value may be "1": showing "off" while the server still
        // allows LAN dedup would mislead the owner. Report and lock the toggle.
        reportError(e);
        setDedupOnLanLocked(true);
      });
  }, []);

  const toggleDedupOnLan = (on: boolean) => {
    const prev = dedupOnLan;
    setDedupOnLan(on);
    api.setSetting("lan_dedup_enabled", on ? "1" : "0").catch((e) => {
      // Keep the UI honest: a failed write leaves the server on its old value.
      setDedupOnLan(prev);
      reportError(e);
    });
  };

  useEffect(() => {
    if (webStatus.data?.port) {
      setPortInput(String(webStatus.data.port));
    }
  }, [webStatus.data?.port]);

  const running = webStatus.data?.running ?? false;
  const urls = webStatus.data?.urls ?? [];
  const accessUrl = urls[selectedUrlIdx] ?? webStatus.data?.url ?? null;
  const token = webStatus.data?.token ?? null;
  // The stable link carries the long-lived token instead of the short-lived
  // pairing code, so an installed PWA never has to re-pair. The token rides in
  // the fragment: a query string would reach the server and any Referer header
  // on the first asset load, while a fragment never leaves the browser.
  const stableUrl = useMemo(() => {
    if (!accessUrl || !token) return "";
    try {
      const u = new URL(accessUrl);
      return `${u.protocol}//${u.host}/#token=${encodeURIComponent(token)}`;
    } catch {
      return "";
    }
  }, [accessUrl, token]);
  const qrDataUrl = useMemo(() => {
    if (!accessUrl) return "";
    try {
      return qrSvgDataUrl(accessUrl, 156);
    } catch {
      return "";
    }
  }, [accessUrl]);

  const toggleServer = async () => {
    setBusy(true);
    try {
      if (running) {
        await api.webServerStop();
      } else {
        const parsed = parseInt(portInput, 10);
        const validPort = Number.isFinite(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : 14320;
        await api.webServerStart(validPort);
      }
    } catch (e) {
      reportError(e);
    } finally {
      // Refresh even on failure: a start that persisted but failed to answer
      // still leaves the server running, so the UI must show the real state.
      await qc.invalidateQueries({ queryKey: ["web-server-status"] });
      setBusy(false);
    }
  };

  const copyUrl = async () => {
    if (!accessUrl) return;
    try {
      await navigator.clipboard.writeText(accessUrl);
      onToast(t("settings.sync.mobileWebCopied"));
    } catch (e) {
      reportError(e);
    }
  };

  const copyText = async (text: string, doneMsg: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      onToast(doneMsg);
    } catch (e) {
      reportError(e);
    }
  };

  return (
    <div className="settings-group">
      <h3 className="settings-group-title">{t("settings.sync.mobileWebTitle")}</h3>
      <p className="settings-group-desc" style={{ marginBottom: 12 }}>
        {t("settings.sync.mobileWebDesc")}
      </p>

      <div className="s-service" style={{ marginBottom: 12 }}>
        <div className="logo" style={{ background: running ? "#2E7D4F" : "#6B7280" }}>
          <Icon name="globe" size={16} />
        </div>
        <div className="info">
          <div className="title">{t("settings.sync.mobileWebTitle")}</div>
          <div className="desc">
            {running ? accessUrl : `${t("settings.sync.mobileWebPort")}: ${portInput}`}
          </div>
        </div>
        <span className={`status ${running ? "on" : ""}`}>
          {running ? t("settings.sync.mobileWebRunning") : t("settings.sync.mobileWebStopped")}
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <label style={{ fontSize: 13, color: "var(--muted)", display: "flex", alignItems: "center", gap: 6 }}>
          {t("settings.sync.mobileWebPort")}
          <input
            className="modal-input"
            style={{ width: 88, margin: 0 }}
            type="number"
            min={1024}
            max={65535}
            disabled={running || busy}
            value={portInput}
            onChange={(e) => setPortInput(e.target.value)}
          />
        </label>
        <button
          className={`s-btn ${running ? "" : "primary"}`}
          onClick={toggleServer}
          disabled={busy}
        >
          {running ? t("settings.sync.mobileWebStop") : t("settings.sync.mobileWebStart")}
        </button>
        {running && accessUrl && (
          <button className="s-btn" onClick={copyUrl}>
            {t("settings.sync.mobileWebCopy")}
          </button>
        )}
      </div>

      {running && accessUrl && (
        <div
          style={{
            marginTop: 14,
            padding: 14,
            borderRadius: 12,
            background: "var(--bg-elevated, rgba(128,128,128,0.08))",
            display: "flex",
            alignItems: "center",
            gap: 16,
            flexWrap: "wrap",
          }}
        >
          {qrDataUrl && (
            <img
              src={qrDataUrl}
              alt="QR Code"
              width={156}
              height={156}
              style={{
                borderRadius: 10,
                boxShadow: "0 2px 10px rgba(0,0,0,0.08)",
                flexShrink: 0,
                display: "block",
              }}
            />
          )}
          <div style={{ flex: 1, minWidth: 180 }}>
            <div className="settings-row-desc" style={{ marginBottom: 4 }}>
              {t("settings.sync.mobileWebUrl")}
            </div>
            {urls.length > 1 && (
              <select
                className="modal-input"
                style={{ marginBottom: 6 }}
                value={selectedUrlIdx}
                onChange={(e) => setSelectedUrlIdx(Number(e.target.value))}
              >
                {urls.map((u, idx) => (
                  <option key={u} value={idx}>
                    {u}
                  </option>
                ))}
              </select>
            )}
            <div
              style={{
                fontFamily: "var(--mono, monospace)",
                fontSize: 13,
                fontWeight: 600,
                wordBreak: "break-all",
                marginBottom: 8,
              }}
            >
              {accessUrl}
            </div>
            <div className="settings-row-desc">
              {t("settings.sync.mobileWebScanHint")}
            </div>

            {token && (
              <div style={{ marginTop: 10 }}>
                <div className="settings-row-desc" style={{ marginBottom: 4 }}>
                  {t("settings.sync.mobileWebToken")}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <input
                    className="s-text-input"
                    style={{ flex: 1, minWidth: 0, width: "auto", wordBreak: "break-all" }}
                    readOnly
                    value={token}
                    aria-label={t("settings.sync.mobileWebToken")}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <button
                    className="s-btn"
                    onClick={() => copyText(token, t("settings.sync.mobileWebTokenCopied"))}
                  >
                    {t("settings.sync.mobileWebCopy")}
                  </button>
                </div>
              </div>
            )}

            {stableUrl && (
              <div style={{ marginTop: 10 }}>
                <div className="settings-row-desc" style={{ marginBottom: 4 }}>
                  {t("settings.sync.mobileWebStableLink")}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontFamily: "var(--mono, monospace)",
                      fontSize: 13,
                      wordBreak: "break-all",
                    }}
                  >
                    {stableUrl}
                  </div>
                  <button
                    className="s-btn"
                    onClick={() =>
                      copyText(stableUrl, t("settings.sync.mobileWebStableLinkCopied"))
                    }
                  >
                    {t("settings.sync.mobileWebCopy")}
                  </button>
                </div>
                <div className="settings-row-desc" style={{ marginTop: 4 }}>
                  {t("settings.sync.mobileWebStableHint")}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <Row
        label={t("settings.sync.mobileWebDedup")}
        desc={t("settings.sync.mobileWebDedupDesc")}
      >
        <Toggle
          checked={dedupOnLan}
          onChange={toggleDedupOnLan}
          disabled={dedupOnLanLocked}
          aria-label={t("settings.sync.mobileWebDedup")}
        />
      </Row>
    </div>
  );
}

function SyncSection({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const status = useQuery({
    queryKey: ["freshrss-status"],
    queryFn: api.freshrssStatus,
  });
  const [provider, setProvider] = useState<api.GReaderProvider>("freshrss");
  const [url, setUrl] = useState("");
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const connected = status.data?.connected ?? false;
  const connectedProvider: api.GReaderProvider =
    status.data?.provider ?? "freshrss";
  const providerLabel = (p: api.GReaderProvider) =>
    p === "miniflux" ? "Miniflux" : "FreshRSS";

  const connect = async () => {
    if (!url.trim() || !user.trim()) return;
    setBusy(true);
    try {
      await api.freshrssConnect(url.trim(), user.trim(), pass, provider);
      await qc.invalidateQueries({ queryKey: ["freshrss-status"] });
      onToast(t("settings.sync.connected"));
      setPass("");
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await api.freshrssDisconnect();
      await qc.invalidateQueries({ queryKey: ["freshrss-status"] });
      onToast(t("settings.sync.disconnected"));
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const syncNow = async () => {
    setBusy(true);
    try {
      const n = await api.freshrssSync();
      // Sync reconciles read/starred state and may add feeds — refresh the
      // article-bearing caches, not unrelated ones (AI summaries, settings).
      actions.refreshAfterBulk();
      onToast(t("settings.sync.syncDone", { count: n }));
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const unavailable = [
    { name: "Feedly", initial: "F", color: "#2BB24C", reason: t("settings.sync.reasonOauth") },
    { name: "Inoreader", initial: "I", color: "#1976D2", reason: t("settings.sync.reasonOauth") },
    { name: "iCloud", initial: "☁", color: "#0089E0", reason: t("settings.sync.reasonEntitlements") },
  ];

  return (
    <>
      <MobileWebGroup onToast={onToast} />

      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.sync.greader")}</h3>
        {connected ? (
          <>
            <div className="s-service">
              <div
                className="logo"
                style={{
                  background:
                    connectedProvider === "miniflux" ? "#1F7AEC" : "#4A4A4A",
                }}
              >
                {connectedProvider === "miniflux" ? "M" : "⚡"}
              </div>
              <div className="info">
                <div className="title">{providerLabel(connectedProvider)}</div>
                <div className="desc">{status.data?.url}</div>
              </div>
              <span className="status on">{t("settings.sync.statusConnected")}</span>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
              <button
                className="s-btn primary"
                onClick={syncNow}
                disabled={busy}
              >
                <Icon name="refresh" size={12} />{" "}
                {busy ? t("settings.sync.syncing") : t("settings.sync.syncNow")}
              </button>
              <button className="s-btn" onClick={disconnect} disabled={busy}>
                {t("settings.sync.disconnect")}
              </button>
            </div>
            <p
              style={{
                fontSize: 12,
                color: "var(--muted)",
                marginTop: 12,
                lineHeight: 1.5,
              }}
            >
              {t("settings.sync.syncHint")}
            </p>
          </>
        ) : (
          <>
            <p className="settings-group-desc" style={{ marginBottom: 14 }}>
              {t("settings.sync.connectHint")}
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <select
                className="modal-input"
                style={{ margin: 0 }}
                value={provider}
                onChange={(e) =>
                  setProvider(e.target.value as api.GReaderProvider)
                }
                aria-label={t("settings.sync.provider")}
              >
                <option value="freshrss">
                  {t("settings.sync.providerFreshrss")}
                </option>
                <option value="miniflux">
                  {t("settings.sync.providerMiniflux")}
                </option>
              </select>
              <input
                className="modal-input"
                style={{ margin: 0 }}
                placeholder={t("settings.sync.serverPlaceholder")}
                {...NO_AUTOCORRECT}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
              <input
                className="modal-input"
                style={{ margin: 0 }}
                placeholder={t("settings.sync.userPlaceholder")}
                {...NO_AUTOCORRECT}
                value={user}
                onChange={(e) => setUser(e.target.value)}
              />
              <input
                className="modal-input"
                style={{ margin: 0 }}
                type="password"
                placeholder={
                  provider === "miniflux"
                    ? t("settings.sync.appPassPlaceholder")
                    : t("settings.sync.passPlaceholder")
                }
                {...NO_AUTOCORRECT}
                value={pass}
                onChange={(e) => setPass(e.target.value)}
              />
              {provider === "miniflux" && (
                <p
                  style={{
                    fontSize: 12,
                    color: "var(--muted)",
                    margin: "2px 0 0",
                    lineHeight: 1.5,
                  }}
                >
                  {t("settings.sync.minifluxPassHint")}
                </p>
              )}
              <div>
                <button
                  className="s-btn primary"
                  onClick={connect}
                  disabled={busy || !url.trim() || !user.trim()}
                >
                  {busy ? t("settings.sync.connecting") : t("settings.sync.connect")}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.sync.otherServices")}</h3>
        {unavailable.map((s) => (
          <div key={s.name} className="s-service" style={{ opacity: 0.6 }}>
            <div className="logo" style={{ background: s.color }}>
              {s.initial}
            </div>
            <div className="info">
              <div className="title">{s.name}</div>
              <div className="desc">{s.reason}</div>
            </div>
            <span className="status">{t("settings.sync.statusUnavailable")}</span>
          </div>
        ))}
      </div>
    </>
  );
}

/* ── integrations ────────────────────────────────────────── */
// Save-it-somewhere services (Cubox, Readwise, …) plus user-defined webhook /
// URL-scheme integrations. Configuration persists as one JSON blob under the
// `integrations` setting; the Rust side executes each run.

/** Which credential fields each built-in kind needs, in display order. Only
 *  string fields — `enabled` is the card's toggle, never a form field. */
type BuiltinField = Exclude<keyof BuiltinConfig, "enabled">;
const BUILTIN_FIELDS: Record<
  BuiltinKey,
  { key: BuiltinField; password?: boolean }[]
> = {
  cubox: [{ key: "apiUrl" }],
  readwise: [{ key: "token", password: true }],
  instapaper: [{ key: "username" }, { key: "password", password: true }],
  outline: [{ key: "endpoint" }, { key: "token", password: true }, { key: "collection" }],
  readeck: [{ key: "endpoint" }, { key: "token", password: true }],
  zotero: [{ key: "userId" }, { key: "token", password: true }],
  obsidian: [{ key: "vaultPath" }],
};

/** The one place an integration icon is drawn: an uploaded image renders as
 *  `<img>`, a library name as `<Icon>`. Shared with the reader toolbar. */
export function IntegrationIcon({
  icon,
  fallback,
  size = 17,
}: {
  icon: string | undefined;
  fallback: IconName;
  size?: number;
}) {
  const resolved = resolveIntegrationIcon(icon, fallback);
  if (resolved.kind === "image") {
    return (
      <img
        className="integ-icon-img"
        src={resolved.src}
        alt=""
        width={size}
        height={size}
      />
    );
  }
  return <Icon name={resolved.name} size={size} />;
}

/** The icons offered in the picker grid. */
const PICKER_ICONS: IconName[] = [
  "box", "book", "book-open", "doc", "link", "send", "star", "bookmark",
  "tag", "inbox", "globe", "flask", "gem", "terminal", "layers", "sparkle",
  "chat", "copy", "list", "grid", "text", "rss", "share", "more",
];

/** Icon button + inline panel: pick from the library, upload an image, or
 *  reset to the integration's default. */
function IconPicker({
  icon,
  fallback,
  onChange,
}: {
  icon: string | undefined;
  fallback: IconName;
  onChange: (icon: string | undefined) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // Bumped on every pick/reset so a slow FileReader that finishes after the
  // user chose something else cannot overwrite the newer choice.
  const pickSeq = useRef(0);

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    // Check the raw size before reading — base64 inflates it by ~4/3, so a
    // file within the stated limit would otherwise fail the encoded-length
    // check after being read.
    if (file.size > MAX_ICON_BYTES) {
      toast.error(t("settings.integrations.iconTooLarge"));
      return;
    }
    const seq = ++pickSeq.current;
    const reader = new FileReader();
    reader.onload = () => {
      if (seq !== pickSeq.current) return;
      const src = typeof reader.result === "string" ? reader.result : "";
      // `accept` is only a hint — a non-image or an empty result must fail
      // loudly here, or `cleanIcon` silently drops it on the next load.
      if (!/^data:image\//i.test(src)) {
        toast.error(t("settings.integrations.iconUploadFailed"));
      } else if (src.length > MAX_ICON_LENGTH) {
        toast.error(t("settings.integrations.iconTooLarge"));
      } else {
        onChange(src);
        setOpen(false);
      }
    };
    reader.onerror = () => {
      if (seq === pickSeq.current) toast.error(t("settings.integrations.iconUploadFailed"));
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="integ-field integ-icon-field">
      <span>{t("settings.integrations.icon")}</span>
      <div className="integ-icon-row">
        <button
          type="button"
          className="integ-icon-trigger"
          aria-expanded={open}
          aria-label={t("settings.integrations.iconChoose")}
          title={t("settings.integrations.iconChoose")}
          onClick={() => setOpen((o) => !o)}
        >
          <IntegrationIcon icon={icon} fallback={fallback} size={18} />
        </button>
      </div>
      {open && (
        <div className="integ-icon-panel">
          <div
            className="integ-icon-grid"
            role="group"
            aria-label={t("settings.integrations.iconChoose")}
          >
            {PICKER_ICONS.map((name) => (
              <button
                key={name}
                type="button"
                className={icon === name ? "on" : ""}
                aria-pressed={icon === name}
                title={name}
                onClick={() => {
                  pickSeq.current++;
                  onChange(name);
                  setOpen(false);
                }}
              >
                <Icon name={name} size={16} />
              </button>
            ))}
          </div>
          <div className="integ-icon-actions">
            <button
              type="button"
              className="s-btn"
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="open" size={12} /> {t("settings.integrations.iconUpload")}
            </button>
            <button
              type="button"
              className="s-btn"
              onClick={() => {
                pickSeq.current++;
                onChange(undefined);
                setOpen(false);
              }}
            >
              {t("settings.integrations.iconReset")}
            </button>
          </div>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/svg+xml"
            hidden
            onChange={(e) => {
              pickFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </div>
      )}
    </div>
  );
}

function IntegrationsSection() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settingsQ = useQuery({
    queryKey: ["integrations"],
    queryFn: () => api.getSetting("integrations"),
  });
  const settings = useMemo(
    () => parseIntegrations(settingsQ.data ?? null),
    [settingsQ.data],
  );
  // `null` = list view, "new" = the add form, a CustomIntegration = editing it.
  const [editing, setEditing] = useState<CustomIntegration | "new" | null>(null);
  const [deleting, setDeleting] = useState<CustomIntegration | null>(null);

  /** Persist a new blob. The query cache is patched optimistically first, so
   *  edits that land before the refetch compose instead of clobbering. */
  const update = (next: IntegrationSettings) => {
    const blob = JSON.stringify(next);
    qc.setQueryData(["integrations"], blob);
    api
      .setSetting("integrations", blob)
      .then(() => qc.invalidateQueries({ queryKey: ["integrations"] }))
      .catch((e) => {
        reportError(e);
        qc.invalidateQueries({ queryKey: ["integrations"] });
      });
  };
  /** Apply a change against the *latest* cached blob, not the render that
   *  scheduled it: an async callback (icon FileReader) can fire after the user
   *  toggled another integration or setting, and a captured `settings` would
   *  write that newer change back to its old value. */
  const patch = (f: (cur: IntegrationSettings) => IntegrationSettings) => {
    const raw = qc.getQueryData<string | null>(["integrations"]);
    // `undefined` means the settings query has not landed yet (or failed):
    // `parseIntegrations(null)` would hand back the defaults, and writing those
    // would wipe every stored integration and credential.
    if (raw === undefined) return;
    update(f(parseIntegrations(raw)));
  };
  const setBuiltin = (key: BuiltinKey, cfg: BuiltinConfig) =>
    patch((cur) => ({
      ...cur,
      builtins: { ...cur.builtins, [key]: cfg },
    }));
  /** Icon uploads land asynchronously; patch only the `icon` field on the
   *  latest config so a toggle made while the file was reading survives. */
  const setBuiltinIcon = (key: BuiltinKey, icon: string | undefined) =>
    patch((cur) => {
      const cfg = cur.builtins[key];
      const next: BuiltinConfig = { ...cfg };
      if (icon) next.icon = icon;
      else delete next.icon;
      return { ...cur, builtins: { ...cur.builtins, [key]: next } };
    });

  const saveCustom = (c: CustomIntegration) => {
    const exists = settings.customs.some((x) => x.id === c.id);
    update({
      ...settings,
      customs: exists
        ? settings.customs.map((x) => (x.id === c.id ? c : x))
        : [...settings.customs, c],
    });
    setEditing(null);
  };

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.integrations.general")}</h3>
        <p className="settings-group-desc">{t("settings.integrations.intro")}</p>
        <Row
          label={t("settings.integrations.useAiSummary")}
          desc={t("settings.integrations.useAiSummaryDesc")}
        >
          <Toggle
            checked={settings.useAiSummary}
            onChange={(v) => update({ ...settings, useAiSummary: v })}
          />
        </Row>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.integrations.builtins")}</h3>
        {BUILTIN_KEYS.map((key) => (
          <BuiltinCard
            key={key}
            idKey={key}
            cfg={settings.builtins[key]}
            onChange={(cfg) => setBuiltin(key, cfg)}
            onIconChange={(icon) => setBuiltinIcon(key, icon)}
          />
        ))}
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.integrations.customTitle")}</h3>
        {editing === "new" && (
          <CustomEditor
            custom={null}
            onCancel={() => setEditing(null)}
            onSave={saveCustom}
          />
        )}
        {settings.customs.length === 0 && editing !== "new" && (
          <div style={{ padding: "14px 4px", fontSize: 13, color: "var(--muted)" }}>
            {t("settings.integrations.customEmpty")}
          </div>
        )}
        {settings.customs.map((c) =>
          editing !== "new" &&
          typeof editing === "object" &&
          editing?.id === c.id ? (
            <CustomEditor
              key={c.id}
              custom={c}
              onCancel={() => setEditing(null)}
              onSave={saveCustom}
            />
          ) : (
            <div className="rule-row" key={c.id}>
              <div className="integ-custom-logo">
                <IntegrationIcon icon={c.icon} fallback="send" size={16} />
              </div>
              <Toggle
                checked={c.enabled}
                onChange={(v) =>
                  update({
                    ...settings,
                    customs: settings.customs.map((x) =>
                      x.id === c.id ? { ...x, enabled: v } : x,
                    ),
                  })
                }
                aria-label={c.name}
              />
              <div className="rule-text" style={{ opacity: c.enabled ? 1 : 0.5 }}>
                <div className="rule-name">{c.name || t("settings.integrations.untitled")}</div>
                <div className="rule-summary">
                  {c.kind === "webhook"
                    ? `${c.method ?? "POST"} · ${c.url ?? "—"}`
                    : c.scheme || "—"}
                </div>
              </div>
              <div className="actions">
                <button
                  className="icon-btn"
                  title={t("common.rename")}
                  onClick={() => setEditing(c)}
                >
                  <Icon name="settings" size={13} />
                </button>
                <button
                  className="icon-btn"
                  title={t("common.delete")}
                  onClick={() => setDeleting(c)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ),
        )}
        {editing !== "new" && (
          <button
            className="s-btn primary"
            style={{ marginTop: 12 }}
            onClick={() => setEditing("new")}
          >
            <Icon name="plus" size={12} /> {t("settings.integrations.addCustom")}
          </button>
        )}
      </div>

      {deleting && (
        <ConfirmDialog
          title={t("settings.integrations.deleteTitle")}
          message={t("settings.integrations.deleteMessage", {
            name: deleting.name || t("settings.integrations.untitled"),
          })}
          confirmLabel={t("common.delete")}
          onConfirm={() => {
            update({
              ...settings,
              customs: settings.customs.filter((x) => x.id !== deleting.id),
            });
            // A deleted editor must not resurrect its subject on save.
            setEditing((e) =>
              typeof e === "object" && e?.id === deleting.id ? null : e,
            );
            setDeleting(null);
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </>
  );
}

/** One built-in service card with its expandable credentials form. */
function BuiltinCard({
  idKey,
  cfg,
  onChange,
  onIconChange,
}: {
  idKey: BuiltinKey;
  cfg: BuiltinConfig;
  onChange: (cfg: BuiltinConfig) => void;
  onIconChange: (icon: string | undefined) => void;
}) {
  const { t } = useTranslation();
  const meta = BUILTIN_META[idKey];
  const ready = builtinReady(idKey, cfg);
  const [open, setOpen] = useState(false);
  const hasImage = resolveIntegrationIcon(cfg.icon, meta.icon).kind === "image";
  return (
    <div className="integ-card">
      <div className="s-service">
        <div
          className="logo"
          style={{ background: hasImage ? "var(--hover)" : meta.color }}
        >
          <IntegrationIcon icon={cfg.icon} fallback={meta.icon} size={17} />
        </div>
        <div className="info">
          <div className="title">{t(meta.nameKey)}</div>
          <div className="desc">{t(meta.descKey)}</div>
        </div>
        <span className={`status ${ready ? "on" : ""}`}>
          {t(
            ready
              ? "settings.integrations.configured"
              : "settings.integrations.notConfigured",
          )}
        </span>
        <div className="s-service-actions">
          <button
            className="icon-btn"
            title={t("settings.integrations.configure")}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <Icon name="settings" size={13} />
          </button>
          <Toggle
            checked={cfg.enabled}
            onChange={(v) => onChange({ ...cfg, enabled: v })}
            aria-label={t(meta.nameKey)}
          />
        </div>
      </div>
      {open && (
        <div className="integ-fields">
          {BUILTIN_FIELDS[idKey].map((f) => (
            <IntegTextField
              key={f.key}
              label={t(`settings.integrations.field.${f.key}`)}
              password={f.password}
              value={cfg[f.key]}
              onCommit={(v) => onChange({ ...cfg, [f.key]: v || undefined })}
            />
          ))}
          <IconPicker
            icon={cfg.icon}
            fallback={meta.icon}
            onChange={onIconChange}
          />
          <p className="integ-hint">{t(`settings.integrations.${idKey}Hint`)}</p>
        </div>
      )}
    </div>
  );
}

/** A credential field: local draft, committed on blur / Enter. The input
 *  nests inside its `<label>` so assistive tech names the field. */
function IntegTextField({
  label,
  value,
  password,
  onCommit,
}: {
  label: string;
  value: string | undefined;
  password?: boolean;
  onCommit: (v: string) => void;
}) {
  const [draft, setDraft] = useState(value ?? "");
  useEffect(() => setDraft(value ?? ""), [value]);
  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed !== (value ?? "")) onCommit(trimmed);
  };
  return (
    <label className="integ-field">
      <span>{label}</span>
      <input
        className="s-text-input"
        type={password ? "password" : "text"}
        {...NO_AUTOCORRECT}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
    </label>
  );
}

/* ── parsers ─────────────────────────────────────────────── */
// Built-in feed parsers (RSSHub-style routes): each recognizes a class of
// URLs and produces feed data by talking to the site directly. Configuration
// persists as one JSON blob under the `parsers` setting, read back by the
// Rust ingestion side — the same shape/trade-off as the `integrations` blob.

function ParsersSection({ onOpenMarketplace }: { onOpenMarketplace: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settingsQ = useQuery({
    queryKey: ["parsers"],
    queryFn: () => api.getSetting("parsers"),
  });
  const settings = useMemo(
    () => parseParsers(settingsQ.data ?? null),
    [settingsQ.data],
  );
  const [configuring, setConfiguring] = useState<ParserKey | null>(null);
  // Marketplace entry: installed route count + engine presence, so the card
  // can warn before the user goes hunting for routes they cannot run yet.
  const routes = useQuery({
    queryKey: ["rsshub-routes"],
    queryFn: api.rsshubRoutesInstalled,
  });
  const engine = useQuery({
    queryKey: ["rsshub-engine"],
    queryFn: api.engineStatus,
  });
  const routeCount = routes.data?.length ?? 0;
  const engineReady = engine.data?.installed ?? false;

  /** Persist a new blob. The query cache is patched optimistically first, so
   *  edits that land before the refetch compose instead of clobbering. */
  const update = (key: ParserKey, cfg: ParserConfig) => {
    const next: ParsersSettings = { ...settings, [key]: cfg };
    const blob = JSON.stringify(next);
    qc.setQueryData(["parsers"], blob);
    api
      .setSetting("parsers", blob)
      .then(() => qc.invalidateQueries({ queryKey: ["parsers"] }))
      .catch((e) => {
        reportError(e);
        qc.invalidateQueries({ queryKey: ["parsers"] });
      });
  };

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.parsers.title")}</h3>
        <p className="settings-group-desc">{t("settings.parsers.intro")}</p>
        {PARSER_KEYS.map((key) => (
          <ParserCard
            key={key}
            idKey={key}
            cfg={settings[key]}
            onChange={(cfg) => update(key, cfg)}
            onConfigure={() => setConfiguring(key)}
          />
        ))}
        <div className="integ-card">
          <div className="s-service">
            <div className="logo" style={{ background: "#F1471D" }}>
              <span
                style={{
                  color: "#fff",
                  fontWeight: 700,
                  fontSize: 15,
                  lineHeight: 1,
                }}
                aria-hidden="true"
              >
                R
              </span>
            </div>
            <div className="info">
              <div className="title">{t("settings.rsshub.entryTitle")}</div>
              <div className="desc">{t("settings.rsshub.entryDesc")}</div>
            </div>
            <span className={`status ${engineReady ? "on" : ""}`}>
              {engineReady
                ? t("settings.rsshub.entryCount", { count: routeCount })
                : t("settings.rsshub.entryEngineMissing")}
            </span>
            <div className="s-service-actions">
              <button
                className="s-btn"
                onClick={onOpenMarketplace}
                aria-label={t("settings.rsshub.entryOpen")}
              >
                {t("settings.rsshub.entryOpen")}
              </button>
            </div>
          </div>
        </div>
      </div>
      {configuring && (
        <ParserSettingsModal
          parserKey={configuring}
          cfg={settings[configuring]}
          onChange={(cfg) => update(configuring, cfg)}
          onClose={() => setConfiguring(null)}
        />
      )}
    </>
  );
}

/** One parser card: logo, status chip, gear (opens the credential dialog) and
 *  the enable toggle. Enabling without credentials is allowed — the status
 *  chip says so, and subscribing then fails with an actionable error. */
function ParserCard({
  idKey,
  cfg,
  onChange,
  onConfigure,
}: {
  idKey: ParserKey;
  cfg: ParserConfig;
  onChange: (cfg: ParserConfig) => void;
  onConfigure: () => void;
}) {
  const { t } = useTranslation();
  const meta = PARSER_META[idKey];
  const ready = parserReady(idKey, cfg);
  return (
    <div className="integ-card">
      <div className="s-service">
        <div className="logo" style={{ background: meta.color }}>
          <span
            style={{
              color: "#fff",
              fontWeight: 700,
              fontSize: 15,
              lineHeight: 1,
            }}
            aria-hidden="true"
          >
            {meta.glyph}
          </span>
        </div>
        <div className="info">
          <div className="title">{t(meta.nameKey)}</div>
          <div className="desc">{t(meta.descKey)}</div>
        </div>
        <span className={`status ${ready ? "on" : ""}`}>
          {t(
            ready
              ? "settings.integrations.configured"
              : "settings.integrations.notConfigured",
          )}
        </span>
        <div className="s-service-actions">
          <button
            className="icon-btn"
            title={t("settings.integrations.configure")}
            onClick={onConfigure}
          >
            <Icon name="settings" size={13} />
          </button>
          <Toggle
            checked={cfg.enabled}
            onChange={(v) => onChange({ ...cfg, enabled: v })}
            aria-label={t(meta.nameKey)}
          />
        </div>
      </div>
    </div>
  );
}

/** The parser's credential dialog: cookie fields, a real upstream "test
 *  connection" probe, and a clear button. Fields commit on blur / Enter (the
 *  same contract as the integrations fields), so closing the dialog keeps
 *  whatever was committed. */
function ParserSettingsModal({
  parserKey,
  cfg,
  onChange,
  onClose,
}: {
  parserKey: ParserKey;
  cfg: ParserConfig;
  onChange: (cfg: ParserConfig) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const meta = PARSER_META[parserKey];

  const [testHandle, setTestHandle] = useState("");
  const [testing, setTesting] = useState(false);
  const [testOk, setTestOk] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  // Escape must close the dialog regardless of which control has focus —
  // an input-level handler dies as soon as the user tabs to a button. The
  // `isComposingKey` guard skips the Escape that only cancels an IME
  // candidate window (cookie fields are the place users type CJK notes).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e) || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const runTest = async () => {
    const handle = testHandle.trim();
    if (!handle || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testParser(parserKey, handle);
      setTestOk(true);
      setTestResult(
        t("settings.parsers.testOk", {
          count: res.articleCount,
          item: t(meta.itemKey),
        }),
      );
    } catch (e) {
      setTestOk(false);
      setTestResult(errorText(e));
    } finally {
      setTesting(false);
    }
  };

  const clear = () => {
    // Wipe exactly the fields this parser shows — the others stay absent.
    const wiped = { ...cfg };
    for (const f of PARSER_FIELDS[parserKey]) {
      delete wiped[f.key];
    }
    onChange(wiped);
    setTestOk(false);
    setTestResult(null);
  };

  return (
    <div className="modal-backdrop" {...useBackdropClose(onClose)}>
      <div
        className="modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="parser-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="parser-dialog-title">
          {t(meta.nameKey)} · {t("settings.parsers.configure")}
        </h2>
        {PARSER_FIELDS[parserKey].map((f) => (
          <IntegTextField
            key={f.key}
            label={t(`settings.parsers.field.${f.key}`)}
            password={f.password}
            value={cfg[f.key]}
            onCommit={(v) => onChange({ ...cfg, [f.key]: v || undefined })}
          />
        ))}
        <p className="integ-hint">{t(meta.cookieHintKey)}</p>

        <div
          style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 10 }}
        >
          <input
            className="s-text-input"
            style={{ flex: 1 }}
            placeholder={t(meta.testPlaceholderKey)}
            aria-label={t(meta.testPlaceholderKey)}
            {...NO_AUTOCORRECT}
            value={testHandle}
            onChange={(e) => setTestHandle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) runTest();
            }}
          />
          <button
            className="s-btn"
            disabled={testing || !testHandle.trim()}
            onClick={runTest}
          >
            {t(testing ? "settings.parsers.testing" : "settings.parsers.test")}
          </button>
        </div>
        {testResult && (
          <p
            className="integ-hint"
            style={{ color: testOk ? "var(--ok, #2E7D4F)" : "var(--danger, #CC2936)" }}
          >
            {testResult}
          </p>
        )}

        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "flex-end",
            marginTop: 16,
          }}
        >
          <button className="s-btn" onClick={clear}>
            {t("settings.parsers.clear")}
          </button>
          <button className="s-btn primary" onClick={onClose}>
            {t("common.done")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Create/edit form for a custom webhook or URL-scheme integration. */
function CustomEditor({
  custom,
  onCancel,
  onSave,
}: {
  custom: CustomIntegration | null;
  onCancel: () => void;
  onSave: (c: CustomIntegration) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(custom?.name ?? "");
  const [kind, setKind] = useState<CustomIntegration["kind"]>(custom?.kind ?? "webhook");
  const [method, setMethod] = useState(custom?.method ?? "POST");
  const [url, setUrl] = useState(custom?.url ?? "");
  const [body, setBody] = useState(custom?.body ?? "");
  const [scheme, setScheme] = useState(custom?.scheme ?? "");
  const [icon, setIcon] = useState<string | undefined>(custom?.icon);
  // Header rows as an ordered list — a plain record loses insertion order.
  const [headers, setHeaders] = useState<{ k: string; v: string }[]>(
    Object.entries(custom?.headers ?? {}).map(([k, v]) => ({ k, v })),
  );

  const valid =
    name.trim().length > 0 &&
    (kind === "webhook"
      ? url.trim().length > 0 && method.length > 0
      : schemeStaticallyValid(scheme.trim()));

  const save = () => {
    if (!valid) return;
    const cleanedHeaders: Record<string, string> = {};
    for (const { k, v } of headers) {
      const key = k.trim();
      if (key) cleanedHeaders[key] = v;
    }
    onSave({
      id: custom?.id ?? newIntegrationId(),
      name: name.trim(),
      kind,
      enabled: custom?.enabled ?? true,
      icon,
      ...(kind === "webhook"
        ? {
            method,
            url: url.trim(),
            headers: cleanedHeaders,
            body: body.trim() || undefined,
          }
        : { scheme: scheme.trim() }),
    });
  };

  return (
    <div className="rule-card integ-editor">
      <input
        className="rule-input"
        {...NO_AUTOCORRECT}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t("settings.integrations.namePlaceholder")}
      />
      <IconPicker icon={icon} fallback="send" onChange={setIcon} />
      <div className="integ-kind" role="group" aria-label={t("settings.integrations.kind")}>
        <button
          type="button"
          className={kind === "webhook" ? "on" : ""}
          aria-pressed={kind === "webhook"}
          onClick={() => setKind("webhook")}
        >
          <Icon name="link" size={12} /> {t("settings.integrations.kindWebhook")}
        </button>
        <button
          type="button"
          className={kind === "urlScheme" ? "on" : ""}
          aria-pressed={kind === "urlScheme"}
          onClick={() => setKind("urlScheme")}
        >
          <Icon name="terminal" size={12} /> {t("settings.integrations.kindUrlScheme")}
        </button>
      </div>
      {kind === "webhook" ? (
        <>
          <div className="integ-row">
            <select
              className="s-select"
              value={method}
              aria-label={t("settings.integrations.methodLabel")}
              onChange={(e) => setMethod(e.target.value)}
            >
              {WEBHOOK_METHODS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            <input
              className="rule-input"
              {...NO_AUTOCORRECT}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/hook"
            />
          </div>
          {headers.map((h, i) => (
            <div className="integ-row" key={i}>
              <input
                className="rule-input"
                {...NO_AUTOCORRECT}
                value={h.k}
                aria-label={t("settings.integrations.headerKey")}
                placeholder="X-Auth"
                onChange={(e) =>
                  setHeaders(headers.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))
                }
              />
              <input
                className="rule-input"
                {...NO_AUTOCORRECT}
                value={h.v}
                aria-label={t("settings.integrations.headerValue")}
                placeholder="…"
                onChange={(e) =>
                  setHeaders(headers.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))
                }
              />
              <button
                className="icon-btn"
                title={t("settings.integrations.removeHeader")}
                onClick={() => setHeaders(headers.filter((_, j) => j !== i))}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          ))}
          <button
            className="s-btn"
            style={{ alignSelf: "flex-start" }}
            onClick={() => setHeaders([...headers, { k: "", v: "" }])}
          >
            <Icon name="plus" size={12} /> {t("settings.integrations.addHeader")}
          </button>
          <textarea
            className="rule-input integ-body"
            {...NO_AUTOCORRECT}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={'{"title": "[title]", "url": "[url]"}'}
            rows={4}
          />
        </>
      ) : (
        <input
          className="rule-input"
          {...NO_AUTOCORRECT}
          value={scheme}
          onChange={(e) => setScheme(e.target.value)}
          placeholder="obsidian://new?vault=MyVault&name=[title]&content=[content_markdown]"
        />
      )}
      <div className="integ-placeholders">
        <div className="integ-placeholders-title">
          {t("settings.integrations.placeholdersTitle")}
        </div>
        <div className="integ-ph-grid">
          {PLACEHOLDERS.map((p) => (
            <div className="integ-ph" key={p.token}>
              <code>{p.token}</code>
              <span>{t(p.descKey)}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="rule-card-actions">
        <button className="s-btn" onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button className="s-btn primary" onClick={save} disabled={!valid}>
          {t("common.save")}
        </button>
      </div>
    </div>
  );
}

/* ── shortcuts ───────────────────────────────────────────── */
function ShortcutsSection() {
  const { t } = useTranslation();
  const groups = [
    {
      title: t("settings.shortcuts.navigation"),
      items: [
        { desc: t("settings.shortcuts.nextArticle"), keys: ["J"] },
        { desc: t("settings.shortcuts.prevArticle"), keys: ["K"] },
        { desc: t("settings.shortcuts.openInBrowser"), keys: ["O"] },
        { desc: t("settings.shortcuts.toggleRead"), keys: ["U"] },
        { desc: t("settings.shortcuts.exitFocus"), keys: ["Esc"] },
      ],
    },
    {
      title: t("settings.shortcuts.actions"),
      items: [
        { desc: t("settings.shortcuts.star"), keys: ["S"] },
        { desc: t("settings.shortcuts.readLater"), keys: ["B"] },
        { desc: t("settings.shortcuts.aiSummary"), keys: ["I"] },
        { desc: t("settings.shortcuts.markAllRead"), keys: ["⇧", "A"] },
      ],
    },
    {
      title: t("settings.shortcuts.view"),
      items: [
        { desc: t("settings.shortcuts.focusReading"), keys: ["F"] },
        { desc: t("settings.shortcuts.hideRead"), keys: ["V"] },
        { desc: t("settings.shortcuts.toggleTheme"), keys: ["⇧", "D"] },
      ],
    },
    {
      title: t("settings.shortcuts.global"),
      items: [
        { desc: t("settings.shortcuts.commandPalette"), keys: [modKey, "K"] },
        { desc: t("settings.shortcuts.refreshAll"), keys: [modKey, "R"] },
        { desc: t("settings.shortcuts.addFeed"), keys: ["A"] },
        { desc: t("settings.shortcuts.openSettings"), keys: [modKey, ","] },
      ],
    },
  ];
  return (
    <>
      {groups.map((g) => (
        <div className="settings-group" key={g.title}>
          <h3 className="settings-group-title">{g.title}</h3>
          <div className="s-shortcuts">
            {g.items.map((it, i) => (
              <div className="s-shortcut" key={i}>
                <span className="desc">{it.desc}</span>
                <span className="keys">
                  {it.keys.map((k, j) => (
                    <span className="s-key" key={j}>
                      {k}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

/* ── notifications ───────────────────────────────────────── */
function NotificationsSection() {
  const { t } = useTranslation();
  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.notifications.system")}</h3>
        <SettingFlag
          settingKey="notify_enabled"
          fallback
          label={t("settings.notifications.allow")}
          desc={t("settings.notifications.allowDesc")}
        />
        <SettingFlag
          settingKey="notify_badge"
          fallback
          label={t("settings.notifications.badge")}
          desc={t("settings.notifications.badgeDesc")}
        />
        <SettingFlag
          settingKey="notify_sound"
          label={t("settings.notifications.sound")}
          desc={t("settings.notifications.soundDesc")}
        />
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.notifications.dnd")}</h3>
        <SettingFlag
          settingKey="notify_dnd_night"
          label={t("settings.notifications.dndNight")}
          desc={t("settings.notifications.dndNightDesc")}
        />
      </div>
    </>
  );
}

/* ── advanced ────────────────────────────────────────────── */
function AdvancedSection({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  return (
    <>
      <StorageGroup onToast={onToast} />
      <NetworkGroup onToast={onToast} />
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.advanced.experimental")}</h3>
        <SettingFlag
          settingKey="dedup_enabled"
          label={t("settings.advanced.dedup")}
          desc={t("settings.advanced.dedupDesc")}
        />
      </div>
      <DangerZone onToast={onToast} />
    </>
  );
}

/** Storage panel — real database size, retention cleanup, vacuum. */
function StorageGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const stats = useQuery({
    queryKey: ["storage-stats"],
    queryFn: api.storageStats,
  });
  const [retention, setRetention] = useState("forever");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .getSetting("retention_days")
      .then((v) => {
        if (v) setRetention(v);
      })
      .catch(() => {});
  }, []);

  const cleanup = async () => {
    if (retention === "forever") {
      onToast(t("settings.advanced.cleanupForever"));
      return;
    }
    setBusy(true);
    try {
      const n = await api.cleanupArticles(Number(retention));
      await qc.invalidateQueries();
      onToast(
        n > 0
          ? t("settings.advanced.cleanupDone", { count: n })
          : t("settings.advanced.cleanupNone"),
      );
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };
  const vacuum = async () => {
    setBusy(true);
    try {
      await api.vacuumDb();
      await qc.invalidateQueries({ queryKey: ["storage-stats"] });
      onToast(t("settings.advanced.vacuumDone"));
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const s = stats.data;
  return (
    <div className="settings-group">
      <h3 className="settings-group-title">{t("settings.advanced.storage")}</h3>
      <Row
        label={t("settings.advanced.dbUsage")}
        desc={
          s
            ? t("settings.advanced.dbUsageDesc", {
                articles: s.articleCount,
                feeds: s.feedCount,
              })
            : t("settings.advanced.calculating")
        }
      >
        <span className="s-value">{s ? formatBytes(s.dbBytes) : "—"}</span>
      </Row>
      <Row
        label={t("settings.advanced.retention")}
        desc={t("settings.advanced.retentionDesc")}
      >
        <Select
          value={retention}
          options={[
            { value: "30", label: t("settings.advanced.retention30") },
            { value: "90", label: t("settings.advanced.retention90") },
            { value: "180", label: t("settings.advanced.retention180") },
            { value: "forever", label: t("settings.advanced.retentionForever") },
          ]}
          onChange={(v) => {
            setRetention(v);
            api.setSetting("retention_days", v).catch(() => {});
          }}
        />
      </Row>
      <Row
        label={t("settings.advanced.cleanupNow")}
        desc={t("settings.advanced.cleanupNowDesc")}
      >
        <button className="s-btn" onClick={cleanup} disabled={busy}>
          {t("settings.advanced.cleanup")}
        </button>
      </Row>
      <Row
        label={t("settings.advanced.vacuum")}
        desc={t("settings.advanced.vacuumDesc")}
      >
        <button className="s-btn" onClick={vacuum} disabled={busy}>
          {t("settings.advanced.compress")}
        </button>
      </Row>
    </div>
  );
}

/** Network panel — proxy, fetch concurrency, request timeout. */
function NetworkGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const [proxy, setProxy] = useState("system");
  const [customProxy, setCustomProxy] = useState("");
  const [concurrency, setConcurrency] = useState(6);
  const [timeoutSec, setTimeoutSec] = useState(30);

  useEffect(() => {
    Promise.all([
      api.getSetting("net_proxy"),
      api.getSetting("net_concurrency"),
      api.getSetting("net_timeout_sec"),
    ])
      .then(([p, c, t]) => {
        if (p === "system" || p === "none") setProxy(p);
        else if (p) {
          setProxy("custom");
          setCustomProxy(p);
        }
        // Clamp to each slider's range (concurrency 1–16, timeout 5–120) so a
        // stale or corrupt stored value can't show a NaN / out-of-range readout.
        if (c) setConcurrency(clampSetting(c, 6, 1, 16));
        if (t) setTimeoutSec(clampSetting(t, 30, 5, 120));
      })
      .catch(() => {});
  }, []);

  const saveProxy = (mode: string, custom: string) => {
    const value = mode === "custom" ? custom : mode;
    api
      .setSetting("net_proxy", value)
      .then(() => api.applyNetworkSettings())
      .then(() => onToast(t("settings.advanced.proxyApplied")))
      .catch((e) => reportError(e));
  };

  return (
    <div className="settings-group">
      <h3 className="settings-group-title">{t("settings.advanced.network")}</h3>
      <Row label={t("settings.advanced.proxy")}>
        <Select
          value={proxy}
          options={[
            { value: "system", label: t("settings.advanced.proxySystem") },
            { value: "none", label: t("settings.advanced.proxyNone") },
            { value: "custom", label: t("settings.advanced.proxyCustom") },
          ]}
          onChange={(v) => {
            setProxy(v);
            if (v !== "custom") saveProxy(v, "");
          }}
        />
      </Row>
      {proxy === "custom" && (
        <Row
          label={t("settings.advanced.proxyAddress")}
          desc={t("settings.advanced.proxyAddressDesc")}
        >
          <input
            className="s-text-input"
            {...NO_AUTOCORRECT}
            value={customProxy}
            placeholder="http://host:port"
            onChange={(e) => setCustomProxy(e.target.value)}
            onBlur={() => saveProxy("custom", customProxy)}
          />
        </Row>
      )}
      <Row
        label={t("settings.advanced.concurrency")}
        desc={t("settings.advanced.concurrencyDesc")}
      >
        <Slider
          value={concurrency}
          min={1}
          max={16}
          onChange={setConcurrency}
          onCommit={(v) =>
            api.setSetting("net_concurrency", String(v)).catch(() => {})
          }
        />
      </Row>
      <Row label={t("settings.advanced.timeout")}>
        <Slider
          value={timeoutSec}
          min={5}
          max={120}
          step={5}
          unit={t("settings.advanced.secondsUnit")}
          onChange={setTimeoutSec}
          onCommit={(v) =>
            api
              .setSetting("net_timeout_sec", String(v))
              .then(() => api.applyNetworkSettings())
              .catch(() => {})
          }
        />
      </Row>
    </div>
  );
}

/** Danger zone — reset settings, wipe all local data. Each action is gated by
 *  a themed ConfirmDialog rather than the native, unstyled window.confirm. */
function DangerZone({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState<null | "reset" | "clear">(null);

  const doReset = async () => {
    try {
      await api.resetSettings();
      for (const k of Object.keys(localStorage)) {
        if (
          k.startsWith("pref.") ||
          [
            // "accent" / "darkShade" are intentionally still cleared: they
            // remove any value persisted by older builds that exposed an
            // accent picker / dark-shade picker.
            // "theme" is the pre-6-theme key; still cleared so a reset wipes it
            // for migrated installs. "palette"/"mode" are the current keys.
            "palette", "mode", "theme", "accent", "darkShade", "density", "viewMode", "readerFont",
            "useSerif", "readerSize", "readerLeading", "readerWidth",
            "collapsedFolders",
          ].includes(k)
        ) {
          localStorage.removeItem(k);
        }
      }
      onToast(t("settings.advanced.resetDone"));
      setTimeout(() => location.reload(), 900);
    } catch (e) {
      reportError(e);
    }
  };
  const doClear = async () => {
    try {
      await api.clearAllData();
      await qc.invalidateQueries();
      onToast(t("settings.advanced.clearDone"));
    } catch (e) {
      reportError(e);
    }
  };

  return (
    <div className="settings-group">
      <h3 className="settings-group-title">{t("settings.advanced.dangerZone")}</h3>
      <Row
        label={t("settings.advanced.resetSettings")}
        desc={t("settings.advanced.resetSettingsDesc")}
      >
        <button className="s-btn" onClick={() => setConfirming("reset")}>
          {t("settings.advanced.reset")}
        </button>
      </Row>
      <Row
        label={t("settings.advanced.clearData")}
        desc={t("settings.advanced.clearDataDesc")}
      >
        <button className="s-btn danger" onClick={() => setConfirming("clear")}>
          {t("settings.advanced.clear")}
        </button>
      </Row>
      {confirming === "reset" && (
        <ConfirmDialog
          title={t("settings.advanced.resetSettings")}
          message={t("settings.advanced.resetConfirm")}
          confirmLabel={t("settings.advanced.reset")}
          onConfirm={doReset}
          onClose={() => setConfirming(null)}
        />
      )}
      {confirming === "clear" && (
        <ConfirmDialog
          title={t("settings.advanced.clearData")}
          message={t("settings.advanced.clearConfirm")}
          confirmLabel={t("common.delete")}
          onConfirm={doClear}
          onClose={() => setConfirming(null)}
        />
      )}
    </div>
  );
}


/* ── filters ─────────────────────────────────────────────── */
function FiltersSection({
  feeds,
  onToast,
}: {
  feeds: Feed[];
  onToast: (m: string) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const rules = useQuery({ queryKey: ["rules"], queryFn: api.listRules });
  // `null` = not editing, "new" = the add form, a Rule = editing that rule.
  const [editing, setEditing] = useState<Rule | "new" | null>(null);

  // Any rule change — save, enable/disable toggle, delete — invalidates the
  // reader's cached open-time action sets too: open-time actions (`translate`
  // …) are re-evaluated per article open, and the reader caches them per
  // article under ["ruleActions", id].
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["rules"] });
    qc.invalidateQueries({ queryKey: ["ruleActions"] });
  };
  // Saving a rule also backfills existing articles (star / read / skip), so
  // refresh the article list, sidebar counts and per-feed counts the backfill
  // touched — not just the rule list. The editor shows the "saved"/"applied"
  // toast itself, since only it knows how many articles were affected.
  const afterSaved = () => {
    setEditing(null);
    refresh();
    qc.invalidateQueries({ queryKey: ["articles"] });
    qc.invalidateQueries({ queryKey: ["counts"] });
    qc.invalidateQueries({ queryKey: ["feeds"] });
  };
  const feedName = (id: number | null) =>
    id == null
      ? t("settings.filters.allFeeds")
      : feeds.find((f) => f.id === id)?.title ?? t("settings.filters.allFeeds");

  const toggle = (r: Rule) =>
    api
      .updateRule(
        r.id,
        r.name,
        !r.enabled,
        r.feedId,
        r.conditions,
        r.action,
        r.rewrites,
      )
      .then(refresh)
      .catch((e) => reportError(e));

  const remove = (r: Rule) =>
    api
      .deleteRule(r.id)
      .then(() => {
        refresh();
        onToast(t("settings.filters.deleted"));
      })
      .catch((e) => reportError(e));

  // "标题 包含 … 且 作者 等于 … 或 标题 包含 …" — AND joins a group,
  // OR joins groups, mirroring the When-document's evaluation order.
  const summary = (r: Rule) =>
    [
      t(`settings.filters.action.${r.action}`),
      "·",
      r.conditions
        .map((g) =>
          g
            .map(
              (c) =>
                `${t(`settings.filters.field.${c.field}`)} ${t(
                  `settings.filters.operator.${c.operator}`,
                )} “${c.value}”`,
            )
            .join(` ${t("settings.filters.and")} `),
        )
        .join(` ${t("settings.filters.or")} `),
      "·",
      feedName(r.feedId),
    ].join(" ");

  const list = rules.data ?? [];

  return (
    <>
      <div className="settings-group" style={{ marginBottom: 18 }}>
        <h3 className="settings-group-title">{t("settings.filters.title")}</h3>
        <p className="settings-group-desc">{t("settings.filters.intro")}</p>
        {editing !== "new" && (
          <button
            className="s-btn primary"
            style={{ marginTop: 10 }}
            onClick={() => setEditing("new")}
          >
            <Icon name="plus" size={12} /> {t("settings.filters.newRule")}
          </button>
        )}
      </div>

      {editing === "new" && (
        <RuleEditor
          rule={null}
          feeds={feeds}
          onCancel={() => setEditing(null)}
          onSaved={afterSaved}
          onToast={onToast}
        />
      )}

      <div className="settings-group">
        {list.length === 0 && editing !== "new" && (
          <div style={{ padding: "16px 4px", fontSize: 13, color: "var(--muted)" }}>
            {t("settings.filters.empty")}
          </div>
        )}
        {list.map((r) =>
          editing !== "new" && typeof editing === "object" && editing?.id === r.id ? (
            <RuleEditor
              key={r.id}
              rule={r}
              feeds={feeds}
              onCancel={() => setEditing(null)}
              onSaved={afterSaved}
              onToast={onToast}
            />
          ) : (
            <div className="rule-row" key={r.id}>
              <Toggle checked={r.enabled} onChange={() => toggle(r)} />
              <div className="rule-text" style={{ opacity: r.enabled ? 1 : 0.5 }}>
                <div className="rule-name">
                  {r.name || t("settings.filters.untitled")}
                </div>
                <div className="rule-summary">{summary(r)}</div>
              </div>
              <div className="actions">
                <button
                  className="icon-btn"
                  title={t("common.rename")}
                  onClick={() => setEditing(r)}
                >
                  <Icon name="settings" size={13} />
                </button>
                <button
                  className="icon-btn"
                  title={t("common.delete")}
                  onClick={() => remove(r)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ),
        )}
      </div>
    </>
  );
}

function RuleEditor({
  rule,
  feeds,
  onCancel,
  onSaved,
  onToast,
}: {
  rule: Rule | null;
  feeds: Feed[];
  onCancel: () => void;
  onSaved: () => void;
  onToast: (m: string) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(rule?.name ?? "");
  // The When-document. A new rule starts with one empty condition; editing
  // keeps the stored groups (cloned so cancelling can't mutate the query cache).
  const [groups, setGroups] = useState<RuleCondition[][]>(
    rule?.conditions.length
      ? rule.conditions.map((g) => g.map((c) => ({ ...c })))
      : [[{ field: "title", operator: "contains", value: "" }]],
  );
  const [action, setAction] = useState<RuleAction>(rule?.action ?? "skip");
  const [rewrites, setRewrites] = useState<RuleRewrite[]>(
    rule?.action === "rewrite" && rule.rewrites.length
      ? rule.rewrites.map((r) => ({ ...r }))
      : [{ from: "", to: "" }],
  );
  const [scope, setScope] = useState(rule?.feedId == null ? "" : String(rule.feedId));
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<RulePreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  // Set when the dry-run fails server-side (typically an uncompilable regex
  // — validation is authoritative on the backend, since JS `RegExp` and Rust
  // `regex` disagree on inline flags). Shown as its own state, not as a
  // "matches 0" that would read as a clean count.
  const [previewInvalid, setPreviewInvalid] = useState(false);
  // When a `skip` rule would delete existing matches, hold that count here to
  // pop a confirmation before the destructive backfill runs.
  const [pendingDelete, setPendingDelete] = useState<number | null>(null);

  const newCondition = (): RuleCondition => ({
    field: "title",
    operator: "contains",
    value: "",
  });
  const patchCond = (gi: number, ci: number, patch: Partial<RuleCondition>) =>
    setGroups((gs) =>
      gs.map((g, i) =>
        i !== gi ? g : g.map((c, j) => (j !== ci ? c : { ...c, ...patch })),
      ),
    );
  const addCond = (gi: number) =>
    setGroups((gs) => gs.map((g, i) => (i !== gi ? g : [...g, newCondition()])));
  const removeCond = (gi: number, ci: number) =>
    setGroups((gs) => {
      const next = gs
        .map((g, i) => (i !== gi ? g : g.filter((_, j) => j !== ci)))
        .filter((g) => g.length > 0);
      // Never render an empty When-document.
      return next.length > 0 ? next : [[newCondition()]];
    });
  const addGroup = () => setGroups((gs) => [...gs, [newCondition()]]);
  const patchRewrite = (i: number, patch: Partial<RuleRewrite>) =>
    setRewrites((rs) => rs.map((r, j) => (j !== i ? r : { ...r, ...patch })));

  // The draft is sent as-typed — trimming would change what the rule means
  // (a regex pattern `"foo "` must not become `"foo"`: that starts matching
  // "foobar"). A draft is complete when every condition carries a non-blank
  // value (whitespace-only needles are rejected server-side); regex syntax
  // is validated server-side too — JS `RegExp` and Rust `regex` disagree on
  // inline flags like `(?i)`, so a client check would false-red valid
  // patterns.
  const draft: RuleCondition[][] = groups;
  const draftComplete =
    draft.flat().length > 0 && draft.flat().every((c) => c.value.trim() !== "");
  const rewritesComplete =
    action !== "rewrite" || rewrites.every((r) => r.from.trim() !== "");

  // Debounced dry-run: count matching stored articles as the draft changes.
  useEffect(() => {
    if (!draftComplete) {
      setPreview(null);
      setPreviewInvalid(false);
      return;
    }
    setPreviewing(true);
    const feedId = scope === "" ? null : Number(scope);
    // `cancelled` guards against a stale response: a request started before
    // the draft changed could otherwise resolve last and overwrite the
    // preview for the current draft.
    let cancelled = false;
    const handle = window.setTimeout(() => {
      api
        .previewRule(feedId, draft)
        .then((r) => {
          if (cancelled) return;
          setPreview(r);
          setPreviewInvalid(false);
        })
        .catch(() => {
          if (cancelled) return;
          setPreview(null);
          setPreviewInvalid(true);
        })
        .finally(() => !cancelled && setPreviewing(false));
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
    // `draft` is re-created on every keystroke — exactly when the preview
    // should re-run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftComplete, JSON.stringify(draft), scope]);

  // A rule backfills the existing backlog only when it's active: new rules
  // start enabled, and an existing rule keeps its current enabled state (the
  // editor has no enabled toggle — that lives in the rule list).
  const willApply = rule ? rule.enabled : true;

  // Save the rule, then backfill the existing articles it matches. Split out
  // from `save` so the `skip` confirmation can resume here after the user agrees.
  const persist = async () => {
    setBusy(true);
    const feedId = scope === "" ? null : Number(scope);
    const pairs = action === "rewrite" ? rewrites : [];
    try {
      if (rule) {
        await api.updateRule(
          rule.id,
          name,
          rule.enabled,
          feedId,
          draft,
          action,
          pairs,
        );
      } else {
        await api.createRule(name, feedId, draft, action, pairs);
      }
      const applied = willApply
        ? await api.applyRuleToExisting(feedId, draft, action, pairs)
        : 0;
      onToast(
        applied > 0
          ? t("settings.filters.appliedExisting", { count: applied })
          : t("settings.filters.saved"),
      );
      onSaved();
    } catch (e) {
      reportError(e);
      setBusy(false);
    }
  };

  const save = async () => {
    if (!draftComplete) {
      onToast(t("settings.filters.needCondition"));
      return;
    }
    if (!rewritesComplete) {
      onToast(t("settings.filters.needRewrite"));
      return;
    }
    // `skip` deletes the existing articles it matches — confirm first, showing
    // the exact count fetched fresh (not the debounced preview, which may lag).
    if (willApply && action === "skip") {
      setBusy(true);
      const feedId = scope === "" ? null : Number(scope);
      try {
        const p = await api.previewRule(feedId, draft);
        if (p.count > 0) {
          setPendingDelete(p.count);
          return;
        }
      } catch (e) {
        // Never fall through to the destructive backfill when we couldn't
        // confirm how many articles it would delete.
        reportError(e);
        return;
      } finally {
        setBusy(false);
      }
    }
    await persist();
  };

  return (
    <div className="rule-card">
      <input
        className="rule-input"
        {...NO_AUTOCORRECT}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t("settings.filters.namePlaceholder")}
      />
      <div className="rule-when">
        <div className="rule-when-title">{t("settings.filters.whenLabel")}</div>
        {groups.map((group, gi) => (
          <div key={gi}>
            {gi > 0 && (
              <div className="rule-group-op">{t("settings.filters.or")}</div>
            )}
            <div className="rule-group">
              {group.map((c, ci) => (
                <div key={`${gi}-${ci}`}>
                  {ci > 0 && (
                    <div className="rule-cond-op">
                      {t("settings.filters.and")}
                    </div>
                  )}
                  <div className="rule-cond-row">
                    <Select
                      value={c.field}
                      onChange={(v) => patchCond(gi, ci, { field: v as RuleField })}
                      options={RULE_FIELDS.map((f) => ({
                        value: f,
                        label: t(`settings.filters.field.${f}`),
                      }))}
                    />
                    <Select
                      value={c.operator}
                      onChange={(v) =>
                        patchCond(gi, ci, { operator: v as RuleOperator })
                      }
                      options={RULE_OPERATORS.map((o) => ({
                        value: o,
                        label: t(`settings.filters.operator.${o}`),
                      }))}
                    />
                    <input
                      className="rule-input rule-cond-value"
                      {...NO_AUTOCORRECT}
                      value={c.value}
                      onChange={(e) =>
                        patchCond(gi, ci, { value: e.target.value })
                      }
                      placeholder={
                        c.operator === "regex"
                          ? t("settings.filters.regexPlaceholder")
                          : t("settings.filters.valuePlaceholder")
                      }
                    />
                    <button
                      className="icon-btn"
                      title={t("common.delete")}
                      disabled={groups.length === 1 && group.length === 1}
                      onClick={() => removeCond(gi, ci)}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                  </div>
                </div>
              ))}
              <button
                className="rule-add"
                onClick={() => addCond(gi)}
              >
                <Icon name="plus" size={11} /> {t("settings.filters.addCondition")}
              </button>
            </div>
          </div>
        ))}
        <button className="rule-add" onClick={addGroup}>
          <Icon name="plus" size={11} /> {t("settings.filters.addGroup")}
        </button>
      </div>
      <div className="rule-fields">
        <label>
          {t("settings.filters.thenLabel")}
          <Select
            value={action}
            onChange={(v) => setAction(v as RuleAction)}
            options={RULE_ACTIONS.map((a) => ({
              value: a,
              label: t(`settings.filters.action.${a}`),
            }))}
          />
        </label>
        <label>
          {t("settings.filters.scopeLabel")}
          <Select
            value={scope}
            onChange={setScope}
            options={[
              { value: "", label: t("settings.filters.allFeeds") },
              ...feeds.map((f) => ({ value: String(f.id), label: f.title })),
            ]}
          />
        </label>
      </div>
      {RULE_OPEN_ACTIONS.includes(action as RuleOpenAction) && (
        <p className="rule-rewrites-hint">{t("settings.filters.openActionsHint")}</p>
      )}
      {action === "rewrite" && (
        <div className="rule-rewrites">
          <div className="rule-when-title">{t("settings.filters.rewritesTitle")}</div>
          {rewrites.map((r, i) => (
            <div className="rule-rewrite-row" key={i}>
              <input
                className="rule-input"
                {...NO_AUTOCORRECT}
                value={r.from}
                onChange={(e) => patchRewrite(i, { from: e.target.value })}
                placeholder={t("settings.filters.rewriteFrom")}
              />
              <span className="rule-rewrite-arrow">→</span>
              <input
                className="rule-input"
                {...NO_AUTOCORRECT}
                value={r.to}
                onChange={(e) => patchRewrite(i, { to: e.target.value })}
                placeholder={t("settings.filters.rewriteTo")}
              />
              <button
                className="icon-btn"
                title={t("common.delete")}
                disabled={rewrites.length === 1}
                onClick={() =>
                  setRewrites((rs) =>
                    rs.length > 1 ? rs.filter((_, j) => j !== i) : rs,
                  )
                }
              >
                <Icon name="trash" size={13} />
              </button>
            </div>
          ))}
          <button
            className="rule-add"
            onClick={() => setRewrites((rs) => [...rs, { from: "", to: "" }])}
          >
            <Icon name="plus" size={11} /> {t("settings.filters.addRewrite")}
          </button>
          <p className="rule-rewrites-hint">{t("settings.filters.rewritesHint")}</p>
        </div>
      )}
      {draftComplete && (
        <div className="rule-preview">
          <span className="rule-preview-count">
            {previewInvalid
              ? t("settings.filters.preview.invalid")
              : previewing && !preview
                ? t("settings.filters.preview.checking")
                : t("settings.filters.preview.count", {
                    count: preview?.count ?? 0,
                  })}
          </span>
          {preview && preview.samples.length > 0 && (
            <ul className="rule-preview-samples">
              {preview.samples.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="rule-card-actions">
        <button className="s-btn" onClick={onCancel} disabled={busy}>
          {t("common.cancel")}
        </button>
        <button className="s-btn primary" onClick={save} disabled={busy}>
          {t("common.save")}
        </button>
      </div>
      {pendingDelete != null && (
        <ConfirmDialog
          title={t("settings.filters.confirmSkipTitle")}
          message={t("settings.filters.confirmSkipMessage", { count: pendingDelete })}
          confirmLabel={t("settings.filters.confirmSkipConfirm")}
          onConfirm={persist}
          onClose={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}

/* ── about ───────────────────────────────────────────────── */
function AboutSection() {
  const { t } = useTranslation();
  const version = useAppVersion();
  const [checking, setChecking] = useState(false);
  const onCheck = async () => {
    setChecking(true);
    try {
      await checkForUpdates({ silent: false });
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="s-about">
      <div className="mark">
        <Icon name="papr" size={34} color="#fff" />
      </div>
      <h1 className="app-name">Papr</h1>
      <p className="tagline">{t("settings.about.tagline")}</p>
      <div className="version">
        Version{version && ` ${version}`}
      </div>
      <button className="s-btn about-update" onClick={onCheck} disabled={checking}>
        {checking ? t("update.checking") : t("update.checkButton")}
      </button>
      <p className="credits">
        {t("settings.about.creditsFonts")}
        <br />
        {t("settings.about.creditsRender")}
        <br />
        {t("settings.about.creditsThanks")}
      </p>
    </div>
  );
}
