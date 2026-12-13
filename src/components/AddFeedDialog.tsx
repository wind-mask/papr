import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { flattenFolderOptions } from "../lib/folderTree";
import { useArticleActions } from "../hooks/articleActions";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { errorText } from "../lib/errors";
import { isComposingKey } from "../lib/ime";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import type { DiscoveryResult, FoloListPreview } from "../types";
import Icon from "./Icon";

interface Props {
  onClose: () => void;
  onToast: (msg: string) => void;
  /** Feed URL to prefill the feed tab with — set by a `papr://` deep link. */
  initialUrl?: string;
}

/** Which kind of source the dialog is currently configuring. */
type Tab = "feed" | "newsletter" | "folo";

/** The IMAP port `add_newsletter_source` falls back to (implicit-TLS IMAP). */
const DEFAULT_IMAP_PORT = 993;

/**
 * Coerce the free-text port field into a valid TCP port. The backend command
 * argument is typed `u16`, so a value the user typed that is out of the
 * 1–65535 range (an extra digit) or non-integer (`993.5`) would otherwise fail
 * Tauri's argument deserialization with a cryptic, non-localised error before
 * `add_newsletter_source` even runs. Anything invalid falls back to 993.
 */
function parsePort(raw: string): number {
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) return DEFAULT_IMAP_PORT;
  return n;
}

/** Subscribe to a new source — feed URL or an IMAP newsletter mailbox. */
export default function AddFeedDialog({ onClose, onToast, initialUrl }: Props) {
  const { t, i18n } = useTranslation();
  const actions = useArticleActions();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const [tab, setTab] = useState<Tab>("feed");

  // ── feed tab state ──
  const [url, setUrl] = useState(initialUrl ?? "");
  const [folderId, setFolderId] = useState<number | null>(null);
  const folders = useQuery({
    queryKey: ["folders"],
    queryFn: api.listFolders,
    select: flattenFolderOptions,
  });

  // A `papr://subscribe` deep link can arrive while the dialog is already
  // open (the user opened it manually first). `useState(initialUrl)` only
  // reads the prop on mount, so without this the new feed URL would be
  // silently dropped. Sync prop changes into the input and surface the feed
  // tab so the prefilled URL is visible.
  useEffect(() => {
    if (initialUrl) {
      setUrl(initialUrl);
      setTab("feed");
    }
  }, [initialUrl]);

  // ── discovery (feature F6): debounced search of the curated directory
  // plus a live page scrape when the query looks like a URL. ──
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const handle = window.setTimeout(() => setDebounced(url.trim()), 280);
    return () => window.clearTimeout(handle);
  }, [url]);

  const discovery = useQuery({
    queryKey: ["discover", debounced, i18n.language],
    queryFn: () => api.searchFeedDirectory(debounced, i18n.language),
    // Only search once there's a meaningful query; the scrape can be slow.
    enabled: tab === "feed" && debounced.length >= 2,
    staleTime: 60_000,
  });

  // Group directory results by category; live page-scrape results (no
  // category) are kept in their own leading group.
  const grouped = useMemo(() => {
    const results = discovery.data ?? [];
    const scraped: DiscoveryResult[] = [];
    const byCategory = new Map<string, DiscoveryResult[]>();
    for (const r of results) {
      if (!r.fromDirectory || !r.category) {
        scraped.push(r);
      } else {
        const list = byCategory.get(r.category) ?? [];
        list.push(r);
        byCategory.set(r.category, list);
      }
    }
    return { scraped, byCategory };
  }, [discovery.data]);

  // ── newsletter tab state ──
  const [nlTitle, setNlTitle] = useState("");
  const [nlHost, setNlHost] = useState("");
  const [nlPort, setNlPort] = useState("993");
  const [nlUser, setNlUser] = useState("");
  const [nlPass, setNlPass] = useState("");
  const [nlFolder, setNlFolder] = useState("INBOX");

  const add = useMutation({
    mutationFn: (target: string) => api.addFeed(target, folderId),
    onSuccess: (feed) => {
      // Adding a feed touches only the article-bearing caches — refreshing
      // unrelated ones (AI summaries, settings, storage) is wasted work.
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
      onClose();
    },
  });

  const addNewsletter = useMutation({
    mutationFn: () =>
      api.addNewsletterSource({
        title: nlTitle.trim() || null,
        host: nlHost.trim(),
        port: parsePort(nlPort),
        username: nlUser.trim(),
        password: nlPass,
        folder: nlFolder.trim() || "INBOX",
      }),
    onSuccess: (feed) => {
      actions.refreshAfterBulk();
      onToast(t("addFeed.subscribed", { title: feed.title }));
      onClose();
    },
  });

  // ── folo tab state ──
  const [foloUrl, setFoloUrl] = useState("");
  // Rewrite `rsshub://twitter/user/*` to the native X parser — on by
  // default, since this fork's X parser only needs its own credentials while
  // RSSHub's Twitter routes need extra environment variables.
  const [foloMapTwitter, setFoloMapTwitter] = useState(true);
  const [foloPreview, setFoloPreview] = useState<FoloListPreview | null>(null);
  // Identity of the request currently allowed to land. TanStack mutations
  // settle whenever the response arrives — if the user retyped the URL or
  // flipped the mapping while a fetch was in flight, that response describes
  // inputs the form no longer holds, so it must be dropped, not rendered
  // (otherwise the card would show list A under input B, and a non-empty
  // preview would block ever fetching B).
  const foloReqRef = useRef<{ url: string; mapTwitter: boolean } | null>(null);

  // The preview is fetched on demand (button / Enter), not while typing —
  // each call hits Folo's API, and the import only ever runs against a
  // preview the user has actually seen.
  const fetchPreview = useMutation({
    mutationFn: (req: { url: string; mapTwitter: boolean }) => {
      foloReqRef.current = req;
      return api
        .fetchFoloList(req.url, req.mapTwitter)
        .then((p) => ({ p, req }));
    },
    onSuccess: ({ p, req }) => {
      // Land only when this exact request is still the one the form wants —
      // a newer fetch (or an edit / toggle) has meanwhile taken over.
      if (foloReqRef.current === req) {
        foloReqRef.current = null;
        setFoloPreview(p);
      }
    },
    onError: (_e, req) => {
      if (foloReqRef.current === req) {
        foloReqRef.current = null;
        setFoloPreview(null);
      }
    },
  });

  const importFolo = useMutation({
    mutationFn: () =>
      api.importFoloList(foloUrl.trim(), folderId, foloMapTwitter),
    onSuccess: (r) => {
      actions.refreshAfterBulk();
      // Compose the toast from the report — the truncation and unsupported
      // segments only apply when non-zero, and plain concatenation of
      // locale fragments reads badly, so each is its own full sentence.
      const parts = [
        t("addFeed.foloImported", { imported: r.imported, skipped: r.skipped }),
      ];
      if (r.unsupported > 0)
        parts.push(t("addFeed.foloUnsupportedNote", { count: r.unsupported }));
      if (r.truncatedTotal != null)
        parts.push(
          t("addFeed.foloTruncatedNote", { total: r.truncatedTotal }),
        );
      onToast(parts.join(" "));
      onClose();
    },
  });

  /** Editing the reference invalidates the shown preview — and drops any
   *  in-flight fetch for the previous input, so its late response can't
   *  masquerade as this one's. */
  const editFoloUrl = (v: string) => {
    setFoloUrl(v);
    setFoloPreview(null);
    foloReqRef.current = null;
  };

  /** Re-fetch the preview when the mapping toggle changes, so the card never
   *  shows a rewrite the import won't do. An in-flight fetch for the old
   *  option is dropped (its result would be accepted against inputs it
   *  wasn't asked for); a preview shown or a fetch running gets redone. */
  useEffect(() => {
    foloReqRef.current = null;
    if (foloUrl.trim() && (foloPreview || fetchPreview.isPending)) {
      fetchPreview.mutate({ url: foloUrl.trim(), mapTwitter: foloMapTwitter });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberate:
    // only the toggle re-triggers this, not the preview it re-reads
  }, [foloMapTwitter]);

  const submit = () => {
    if (tab === "feed") {
      if (url.trim() && !add.isPending) add.mutate(url.trim());
    } else if (tab === "folo") {
      // Before a preview exists, Enter / the primary button fetches it; once
      // shown, they run the import itself (the folo tab therefore never
      // submits a blind import). The pending guard matches the button's
      // disabled condition exactly: while a mapping-toggle refetch is in
      // flight the shown preview is stale, so Enter must not import against
      // it either.
      if (foloPreview) {
        if (
          foloPreview.importable > 0 &&
          !importFolo.isPending &&
          !fetchPreview.isPending
        )
          importFolo.mutate();
      } else if (foloUrl.trim() && !fetchPreview.isPending) {
        fetchPreview.mutate({ url: foloUrl.trim(), mapTwitter: foloMapTwitter });
      }
    } else {
      if (nlHost.trim() && nlUser.trim() && nlPass && !addNewsletter.isPending)
        addNewsletter.mutate();
    }
  };

  // Enter submits the newsletter form from any of its fields — matching the
  // feed tab, where Enter in the URL input subscribes. Previously only the
  // password field carried a submit handler, so a keyboard user filling the
  // form top-to-bottom (host → username → …) found Enter dead everywhere
  // except the last field. The `isComposing` guard skips the Enter that only
  // confirms an IME candidate (CJK input in the title/host/folder fields), the
  // same guard the feed URL input uses.
  const nlKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
  };

  /** Subscribe directly from a discovery result row. */
  const subscribeResult = (r: DiscoveryResult) => {
    if (!add.isPending) add.mutate(r.feedUrl);
  };

  // Escape closes the dialog from anywhere inside it, not just the input.
  // The `isComposingKey` guard skips the Escape that only cancels an IME
  // candidate window (the URL/host fields are live CJK input targets) —
  // dismissing a composition must not tear the dialog down.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e) || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const newsletterReady =
    nlHost.trim() !== "" && nlUser.trim() !== "" && nlPass !== "";

  const showDiscovery = tab === "feed" && debounced.length >= 2;
  const hasResults =
    grouped.scraped.length > 0 || grouped.byCategory.size > 0;

  return (
    <div className="modal-backdrop" {...useBackdropClose(onClose)}>
      <div
        className="modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="addfeed-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="addfeed-dialog-title">{t("addFeed.title")}</h2>

        {/* Source-type tabs: a plain feed/site URL, or an IMAP mailbox. */}
        <div className="seg" role="tablist" style={{ marginBottom: 4 }}>
          <button
            role="tab"
            aria-selected={tab === "feed"}
            className={`seg-btn${tab === "feed" ? " active" : ""}`}
            onClick={() => setTab("feed")}
          >
            {t("addFeed.tabFeed")}
          </button>
          <button
            role="tab"
            aria-selected={tab === "newsletter"}
            className={`seg-btn${tab === "newsletter" ? " active" : ""}`}
            onClick={() => setTab("newsletter")}
          >
            {t("addFeed.tabNewsletter")}
          </button>
          <button
            role="tab"
            aria-selected={tab === "folo"}
            className={`seg-btn${tab === "folo" ? " active" : ""}`}
            onClick={() => setTab("folo")}
          >
            {t("addFeed.tabFolo")}
          </button>
        </div>

        {tab === "feed" ? (
          <>
            <p className="modal-hint">{t("addFeed.hint")}</p>
            <input
              className="modal-input"
              type="text"
              autoFocus
              placeholder={t("addFeed.discoverPlaceholder")}
              aria-label={t("addFeed.urlLabel")}
              {...NO_AUTOCORRECT}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                // Ignore the Enter that only confirms an IME candidate.
                if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
              }}
            />

            {/* Discovery results — curated directory + live page scrape. */}
            {showDiscovery && (
              <div className="discover-results" role="listbox">
                {discovery.isLoading && (
                  <div className="discover-empty">
                    {t("addFeed.discoverSearching")}
                  </div>
                )}
                {/* A failed search must not masquerade as "no feeds found". */}
                {!discovery.isLoading && discovery.isError && (
                  <div className="discover-empty">
                    {t("addFeed.discoverError")}
                  </div>
                )}
                {!discovery.isLoading && !discovery.isError && !hasResults && (
                  <div className="discover-empty">
                    {t("addFeed.discoverNoResults")}
                  </div>
                )}
                {grouped.scraped.length > 0 && (
                  <div className="discover-group">
                    <div className="discover-group-label">
                      {t("addFeed.discoverFromPage")}
                    </div>
                    {grouped.scraped.map((r) => (
                      <DiscoverRow
                        key={r.feedUrl}
                        result={r}
                        disabled={add.isPending}
                        onSubscribe={() => subscribeResult(r)}
                        addLabel={t("addFeed.discoverAdd")}
                      />
                    ))}
                  </div>
                )}
                {[...grouped.byCategory.entries()].map(([cat, rows]) => (
                  <div className="discover-group" key={cat}>
                    <div className="discover-group-label">{cat}</div>
                    {rows.map((r) => (
                      <DiscoverRow
                        key={r.feedUrl}
                        result={r}
                        disabled={add.isPending}
                        onSubscribe={() => subscribeResult(r)}
                        addLabel={t("addFeed.discoverAdd")}
                      />
                    ))}
                  </div>
                ))}
              </div>
            )}

            {(folders.data?.length ?? 0) > 0 && (
              <select
                className="s-select"
                style={{ width: "100%" }}
                aria-label={t("addFeed.folderLabel")}
                value={folderId ?? ""}
                onChange={(e) =>
                  setFolderId(e.target.value ? Number(e.target.value) : null)
                }
              >
                <option value="">{t("addFeed.noFolder")}</option>
                {folders.data!.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.path}
                  </option>
                ))}
              </select>
            )}
            {add.isError && (
              <div className="modal-error">{errorText(add.error)}</div>
            )}
          </>
        ) : tab === "folo" ? (
          <>
            <p className="modal-hint">{t("addFeed.foloHint")}</p>
            <input
              className="modal-input"
              type="text"
              autoFocus
              placeholder={t("addFeed.foloUrlPlaceholder")}
              aria-label={t("addFeed.foloUrlLabel")}
              {...NO_AUTOCORRECT}
              value={foloUrl}
              onChange={(e) => editFoloUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
              }}
            />
            {fetchPreview.isError && (
              <div className="modal-error">
                {errorText(fetchPreview.error)}
              </div>
            )}
            {foloPreview && (
              <div className="folo-preview">
                <div className="folo-head">
                  <span className="folo-title">{foloPreview.title}</span>
                  {foloPreview.ownerName && (
                    <span className="folo-sub">
                      {t("addFeed.foloBy", {
                        owner: foloPreview.ownerName,
                      })}
                    </span>
                  )}
                  <span className="folo-sub">
                    {t("addFeed.foloStats", {
                      feeds: foloPreview.feedCount,
                      subscribers: foloPreview.subscriptionCount,
                    })}
                  </span>
                </div>
                {foloPreview.truncated && (
                  <div className="folo-warning">
                    {t("addFeed.foloTruncated", {
                      visible: foloPreview.feeds.length,
                      total: foloPreview.feedCount,
                    })}
                  </div>
                )}
                <div className="folo-feed-list">
                  {foloPreview.feeds.map((f, i) => (
                    <div
                      key={`${i}-${f.url}`}
                      className={`discover-row${f.unsupported ? " folo-unsupported" : ""}`}
                    >
                      <div className="discover-text">
                        <span className="discover-title">{f.title}</span>
                        <span className="discover-desc discover-url">
                          {f.url}
                        </span>
                      </div>
                      {f.mapped && (
                        <span className="folo-badge">
                          {t("addFeed.foloMappedBadge")}
                        </span>
                      )}
                      {f.unsupported && (
                        <span className="folo-badge">
                          {t("addFeed.foloUnsupportedBadge")}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
                {foloPreview.unsupported > 0 && (
                  <div className="folo-warning">
                    {t("addFeed.foloUnsupported", {
                      count: foloPreview.unsupported,
                    })}
                  </div>
                )}
              </div>
            )}
            {(folders.data?.length ?? 0) > 0 && (
              <select
                className="s-select"
                style={{ width: "100%" }}
                aria-label={t("addFeed.folderLabel")}
                value={folderId ?? ""}
                onChange={(e) =>
                  setFolderId(e.target.value ? Number(e.target.value) : null)
                }
              >
                <option value="">{t("addFeed.noFolder")}</option>
                {folders.data!.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.path}
                  </option>
                ))}
              </select>
            )}
            <label className="folo-map-row">
              <input
                type="checkbox"
                checked={foloMapTwitter}
                onChange={(e) => setFoloMapTwitter(e.target.checked)}
              />
              {t("addFeed.foloMapTwitter")}
            </label>
            {importFolo.isError && (
              <div className="modal-error">{errorText(importFolo.error)}</div>
            )}
          </>
        ) : (
          <>
            <p className="modal-hint">{t("addFeed.newsletterHint")}</p>
            <input
              className="modal-input"
              type="text"
              autoFocus
              placeholder={t("addFeed.nlTitlePlaceholder")}
              aria-label={t("addFeed.nlTitleLabel")}
              {...NO_AUTOCORRECT}
              value={nlTitle}
              onChange={(e) => setNlTitle(e.target.value)}
              onKeyDown={nlKeyDown}
            />
            <div style={{ display: "flex", gap: 8 }}>
              <input
                className="modal-input"
                type="text"
                style={{ flex: 2 }}
                placeholder={t("addFeed.nlHostPlaceholder")}
                aria-label={t("addFeed.nlHostLabel")}
                {...NO_AUTOCORRECT}
                value={nlHost}
                onChange={(e) => setNlHost(e.target.value)}
                onKeyDown={nlKeyDown}
              />
              <input
                className="modal-input"
                type="text"
                style={{ flex: 1 }}
                placeholder="993"
                aria-label={t("addFeed.nlPortLabel")}
                {...NO_AUTOCORRECT}
                value={nlPort}
                onChange={(e) => setNlPort(e.target.value)}
                onKeyDown={nlKeyDown}
              />
            </div>
            <input
              className="modal-input"
              type="text"
              placeholder={t("addFeed.nlUserPlaceholder")}
              aria-label={t("addFeed.nlUserLabel")}
              {...NO_AUTOCORRECT}
              value={nlUser}
              onChange={(e) => setNlUser(e.target.value)}
              onKeyDown={nlKeyDown}
            />
            <input
              className="modal-input"
              type="password"
              placeholder={t("addFeed.nlPassPlaceholder")}
              aria-label={t("addFeed.nlPassLabel")}
              {...NO_AUTOCORRECT}
              value={nlPass}
              onChange={(e) => setNlPass(e.target.value)}
              onKeyDown={nlKeyDown}
            />
            <input
              className="modal-input"
              type="text"
              placeholder="INBOX"
              aria-label={t("addFeed.nlFolderLabel")}
              {...NO_AUTOCORRECT}
              value={nlFolder}
              onChange={(e) => setNlFolder(e.target.value)}
              onKeyDown={nlKeyDown}
            />
            {addNewsletter.isError && (
              <div className="modal-error">
                {errorText(addNewsletter.error)}
              </div>
            )}
          </>
        )}

        <div className="modal-actions">
          <button className="s-btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          {tab === "feed" ? (
            <button
              className="s-btn primary"
              onClick={submit}
              disabled={!url.trim() || add.isPending}
            >
              <Icon name="plus" size={12} />
              {add.isPending ? t("addFeed.adding") : t("addFeed.subscribe")}
            </button>
          ) : tab === "folo" ? (
            <button
              className="s-btn primary"
              onClick={submit}
              disabled={
                foloPreview
                  ? foloPreview.importable === 0 ||
                    importFolo.isPending ||
                    fetchPreview.isPending
                  : !foloUrl.trim() || fetchPreview.isPending
              }
            >
              <Icon name="plus" size={12} />
              {foloPreview
                ? importFolo.isPending
                  ? t("addFeed.foloImporting")
                  : t("addFeed.foloImport", { count: foloPreview.importable })
                : fetchPreview.isPending
                  ? t("addFeed.foloFetching")
                  : t("addFeed.foloFetch")}
            </button>
          ) : (
            <button
              className="s-btn primary"
              onClick={submit}
              disabled={!newsletterReady || addNewsletter.isPending}
            >
              <Icon name="plus" size={12} />
              {addNewsletter.isPending
                ? t("addFeed.connecting")
                : t("addFeed.connect")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** One discovery result row with a quick-subscribe button. */
function DiscoverRow({
  result,
  disabled,
  onSubscribe,
  addLabel,
}: {
  result: DiscoveryResult;
  disabled: boolean;
  onSubscribe: () => void;
  addLabel: string;
}) {
  return (
    <div className="discover-row" role="option" aria-selected={false}>
      <div className="discover-text">
        <span className="discover-title">{result.title}</span>
        {result.description && (
          <span className="discover-desc">{result.description}</span>
        )}
        {!result.description && (
          <span className="discover-desc discover-url">{result.feedUrl}</span>
        )}
      </div>
      <button
        className="s-btn discover-add"
        onClick={onSubscribe}
        disabled={disabled}
        aria-label={`${addLabel} — ${result.title}`}
      >
        <Icon name="plus" size={11} />
        {addLabel}
      </button>
    </div>
  );
}
