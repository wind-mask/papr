//! The desktop refresh scheduler: a Tauri-aware wrapper around the UI-free
//! [`papr_core::ingestion::refresh::refresh_core`].
//!
//! `refresh_all` adds what only the desktop app needs — single-flight locking,
//! a progress channel to the webview, new-article notifications, FreshRSS sync
//! and tray/badge updates — while the actual fetch/parse/ingest pipeline lives
//! in `papr-core` so the agent CLI can drive the same code headlessly.

use crate::error::AppResult;
use crate::embeddings::{self, EmbeddingSettings};
use crate::ingestion::refresh;
use crate::models::RefreshProgress;
use crate::state::AppState;
use crate::{db, notify, sync, tray};
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, Emitter, Manager};

// Re-exported so existing callers (`commands`, `tray`) keep referring to
// `scheduler::RefreshScope` / `scheduler::NEWSLETTER_POLL_TIMEOUT_SECS`.
pub use refresh::{RefreshScope, NEWSLETTER_POLL_TIMEOUT_SECS};

const FEED_EMIT_FLOOR: Duration = Duration::from_secs(3);

/// Coalesced sidebar updates: the first `FeedDone` in a window emits at
/// once; later ones accumulate and a trailing task flushes them when the
/// three-second floor elapses. Relying on the next `FeedDone` alone would
/// drop the last feed's count until the end-of-refresh emit, because the
/// newsletter/parser/RSSHub legs emit no `FeedDone`.
#[derive(Default)]
struct FeedEmitState {
    pending_new: usize,
    last_emit: Option<std::time::Instant>,
    timer_armed: bool,
    finished: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum FeedEmitDecision {
    None,
    EmitNow(usize),
    ArmTimer(Duration),
}

impl FeedEmitState {
    fn on_feed_done(&mut self, new_articles: usize, now: std::time::Instant) -> FeedEmitDecision {
        self.pending_new += new_articles;
        if self.pending_new == 0 {
            FeedEmitDecision::None
        } else if !self.timer_armed
            && self
                .last_emit
                .is_none_or(|t| now.saturating_duration_since(t) >= FEED_EMIT_FLOOR)
        {
            let count = self.pending_new;
            self.pending_new = 0;
            self.last_emit = Some(now);
            FeedEmitDecision::EmitNow(count)
        } else if !self.timer_armed {
            let remaining = FEED_EMIT_FLOOR.saturating_sub(
                self.last_emit
                    .map(|t| now.saturating_duration_since(t))
                    .unwrap_or_default(),
            );
            self.timer_armed = true;
            FeedEmitDecision::ArmTimer(remaining)
        } else {
            // A trailing flush task is already scheduled; accumulate into
            // `pending_new` so it emits once without racing the immediate path.
            FeedEmitDecision::None
        }
    }

    fn on_timer_fired(&mut self, now: std::time::Instant) -> Option<usize> {
        self.timer_armed = false;
        if self.finished || self.pending_new == 0 {
            return None;
        }
        let count = self.pending_new;
        self.pending_new = 0;
        self.last_emit = Some(now);
        Some(count)
    }

    fn mark_finished(&mut self) {
        self.finished = true;
        self.pending_new = 0;
    }
}

/// Refresh feeds selected by `scope`, streaming per-feed progress over
/// `progress` when provided, then running the desktop-only tail: emit
/// `feeds-updated`, notify, reconcile with FreshRSS, and refresh the tray.
/// Returns the new-article count.
pub async fn refresh_all(
    app: &AppHandle,
    progress: Option<Channel<RefreshProgress>>,
    wait_if_busy: bool,
    scope: RefreshScope,
) -> AppResult<usize> {
    let state = app.state::<AppState>();

    // Only one refresh at a time: the manual command and the periodic scheduler
    // would otherwise duplicate every fetch. `wait_if_busy` callers (OPML
    // import) queue behind an in-flight run so their freshly added feeds still
    // get fetched; everyone else bows out cleanly.
    let _refresh_guard = if wait_if_busy {
        state.refresh_lock.lock().await
    } else {
        match state.refresh_lock.try_lock() {
            Ok(guard) => guard,
            Err(_) => {
                log::debug!("refresh already in progress; skipping this run");
                if let Some(p) = &progress {
                    let _ = p.send(RefreshProgress::Started { total: 0 });
                    let _ = p.send(RefreshProgress::Finished { new_articles: 0 });
                }
                return Ok(0);
            }
        }
    };

    let client = state.http();
    let emit_state = std::sync::Arc::new(std::sync::Mutex::new(FeedEmitState::default()));
    let summary = refresh::refresh_core(
        &state.db,
        &client,
        Some(state.engine.as_ref()),
        scope,
        |event| {
            // Emit incremental sidebar updates as HTTP RSS feeds land so
            // unread counts refresh promptly instead of waiting for slower
            // newsletter/parser/rsshub legs to finish. Three seconds is the
            // floor: a faster tick made the webview invalidate its sidebar
            // queries (and re-arm the list-refresh flag) over and over for
            // the whole length of a slow refresh.
            if let RefreshProgress::FeedDone { new_articles, .. } = &event {
                let decision = {
                    let mut st = emit_state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    st.on_feed_done(*new_articles, std::time::Instant::now())
                };
                match decision {
                    FeedEmitDecision::None => {}
                    FeedEmitDecision::EmitNow(count) => {
                        let _ = app.emit("feeds-updated", count);
                    }
                    FeedEmitDecision::ArmTimer(remaining) => {
                        let app = app.clone();
                        let emit_state = emit_state.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(remaining).await;
                            let count = {
                                let mut st = emit_state
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                                st.on_timer_fired(std::time::Instant::now())
                            };
                            if let Some(count) = count {
                                let _ = app.emit("feeds-updated", count);
                            }
                        });
                    }
                }
            }
            if let Some(p) = &progress {
                let _ = p.send(event);
            }
        },
    )
    .await?;

    // The refresh finished: the total emit below supersedes anything still
    // pending, so a trailing timer that has not run yet must not fire.
    {
        let mut st = emit_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        st.mark_finished();
    }

    // Background scheduler with nothing due this cycle: bow out before the
    // heavier tail (sync, notifications, tray) so an idle tick is genuinely idle.
    if !summary.ran {
        return Ok(0);
    }

    let total_new = summary.new_articles;
    let _ = app.emit("feeds-updated", total_new);

    notify::notify_new_articles(app, total_new).await;

    // Reconcile read/starred state with the sync server, if one is connected.
    // A sync mutates article state and may add feeds, so emit `feeds-updated`
    // again afterwards — the first emit fired before the sync touched the DB.
    match sync::run_if_connected(&state.db, &client).await {
        Ok(true) => {
            let _ = app.emit("feeds-updated", 0);
        }
        Ok(false) => {}
        Err(e) => log::warn!("sync failed: {e}"),
    }

    notify::update_badge(app).await;
    tray::refresh(app).await;

    // Opt-in AI triage for freshly ingested articles. It runs detached so a
    // slow local model never delays the refresh result; the run is budget
    // gated and non-blocking exactly like a manual run.
    if total_new > 0 {
        let auto = {
            let conn = state.read().await;
            db::setting_flag(&conn, "triage_auto_on_refresh", false)
        };
        if auto {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let state = app.state::<AppState>();
                let run_id = format!(
                    "auto-{}",
                    chrono::Utc::now().timestamp_millis()
                );
                match crate::commands::run_triage_batch_inner(
                    &app,
                    state.inner(),
                    run_id,
                    crate::models::ArticleQuery::All,
                    true,
                    false,
                    crate::triage::REFRESH_TRIAGE_LIMIT,
                    false,
                    None,
                    None,
                )
                .await
                {
                    Ok(()) => {}
                    Err(e) => log::debug!("auto triage after refresh failed: {e}"),
                }
            });
        }
    }
    Ok(total_new)
}

/// How often the background loop wakes to look for *due* feeds. Each tick is a
/// cheap indexed query (and an early return when nothing is due), so a short,
/// fixed cadence keeps per-feed intervals honoured to within one tick.
const SCHEDULER_TICK: Duration = Duration::from_secs(60);

/// Spawn the background refresh loop. The app must stay resident (tray) for this
/// to run — macOS does not execute the process after the app is quit.
pub fn spawn_scheduler(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(8)).await;
        loop {
            if let Err(e) = refresh_all(&app, None, false, RefreshScope::Due).await {
                log::warn!("scheduled refresh failed: {e}");
            }
            tokio::time::sleep(SCHEDULER_TICK).await;
        }
    });
}

/// How often the embedding indexer looks for pending articles. Low priority:
/// one small batch per tick, never on the startup critical path.
///
/// ponytail: 20s, not the PRD's 150ms, because the pending query hashes every
/// in-scope body to detect edits; a sub-second tick would burn a core on a
/// large library. Drop the tick only after the hash check gets its own cheap
/// change marker.
const EMBEDDING_TICK: Duration = Duration::from_secs(20);
const EMBEDDING_BATCH: i64 = 16;

/// Eat one chunk of the pending vector backlog. Returns how many rows were
/// written. Callers check `paused` between batches so a user toggle is honoured
/// promptly even on a large backfill.
pub async fn run_embedding_batch(app: &AppHandle) -> usize {
    let state = app.state::<AppState>();
    if state.embeddings.is_paused() {
        return 0;
    }
    let settings: EmbeddingSettings = {
        let conn = state.read().await;
        EmbeddingSettings::from_conn(&conn)
    };
    if settings.engine == "disabled" {
        return 0;
    }
    let model_id = settings.model_id();
    if state.embeddings.embedder(&settings).is_none() {
        // Files can exist but fail to load. Surface the failure even though
        // we never reached the first inference batch.
        let status = state.embeddings.status(&settings, 0, 0);
        if status.last_error.is_some() {
            let _ = app.emit("embedding:index-progress", status);
        }
        return 0;
    }
    let batch = {
        let conn = state.read().await;
        db::list_articles_needing_embedding(&conn, &model_id, settings.scope_days, EMBEDDING_BATCH)
            .unwrap_or_default()
    };
    if batch.is_empty() {
        return 0;
    }
    let passages: Vec<String> = batch
        .iter()
        .map(|(_, title, feed_title, body)| {
            embeddings::build_passage_input(title, feed_title, body, settings.uses_e5_prefix())
        })
        .collect();
    let vectors = match state.embeddings.embed_passages(&settings, &passages).await {
        Ok(vectors) => vectors,
        Err(e) => {
            log::warn!("embedding batch failed: {e}");
            // Push the recorded `last_error` to the settings card so a failing
            // engine is visible without waiting for another refresh trigger.
            let (indexed, total) = {
                let conn = state.read().await;
                db::embedding_counts(&conn, &model_id, settings.scope_days).unwrap_or((0, 0))
            };
            let status = state.embeddings.status(&settings, indexed, total);
            let _ = app.emit("embedding:index-progress", status);
            return 0;
        }
    };
    let mut written = 0usize;
    {
        let conn = state.db.lock().await;
        for ((id, title, feed_title, body), vector) in batch.iter().zip(vectors) {
            if vector.is_empty() {
                continue;
            }
            let hash = embeddings::content_hash_for_embedding(title, feed_title, body);
            let blob = embeddings::encode_f32_le(&vector);
            // A skipped row (0 rows: article deleted or changed during
            // inference) is not an error; a real database error must be logged
            // rather than silently treated as "nothing to do".
            match db::upsert_article_embedding(&conn, *id, &model_id, vector.len(), &hash, &blob) {
                Ok(0) => {}
                Ok(_) => written += 1,
                Err(e) => log::warn!("embedding write failed for article {id}: {e}"),
            }
        }
    }
    if written > 0 {
        let (indexed, total) = {
            let conn = state.read().await;
            db::embedding_counts(&conn, &model_id, settings.scope_days).unwrap_or((0, 0))
        };
        let status = state.embeddings.status(&settings, indexed, total);
        let _ = app.emit("embedding:index-progress", status);
    }
    written
}

/// Spawn the low-priority incremental vector indexer. Wakes on a fixed tick or
/// immediately after a rebuild / pause toggle.
pub fn spawn_embedding_indexer(app: AppHandle) {
    // Heal topic centroids cached for a previous embedding model on startup.
    // Own task: loading a new model can be slow, and indexing must not wait.
    {
        let refresh_app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let state = refresh_app.state::<AppState>();
            // A paused indexer means "no embedding work", and this call can
            // load a model and embed queries when a centroid is missing or
            // stale. The inference-free cleanup for a disabled engine still
            // runs: nothing else would retire its stale centroids.
            let (disabled, paused) = {
                let conn = state.read().await;
                let settings = EmbeddingSettings::from_conn(&conn);
                (
                    settings.engine == "disabled",
                    state.embeddings.is_paused(),
                )
            };
            if paused && !disabled {
                return;
            }
            match crate::commands::refresh_stale_topic_centroids(state.inner()).await {
                // Emit whenever centroids were replaced, even if the rematch
                // found zero matches: the membership may have shrunk, and the
                // UI would otherwise keep stale lane counts.
                Ok((applied, rebuilt)) if applied > 0 || rebuilt > 0 => {
                    log::info!(
                        "startup topic centroid refresh: {applied} centroid(s), {rebuilt} matches"
                    );
                    crate::commands::emit_topics_changed(&refresh_app);
                }
                Ok(_) => {}
                Err(e) => log::warn!("startup topic centroid refresh failed: {e}"),
            }
        });
    }
    tauri::async_runtime::spawn(async move {
        let mut delay = Duration::from_secs(12);
        loop {
            let state = app.state::<AppState>();
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = state.embeddings.wake.notified() => {}
            }
            delay = EMBEDDING_TICK;
            // Drain up to a few batches per wake, then yield to the refresh
            // scheduler and UI. A paused indexer stops between batches.
            for _ in 0..4 {
                if state.embeddings.is_paused() {
                    break;
                }
                if run_embedding_batch(&app).await == 0 {
                    break;
                }
            }
            // Vector recall must recover on its own once the engine is usable
            // again (a finished download, a reachable server): topics whose
            // centroid was retired while it was unavailable get one rebuilt
            // and rematched here. The startup pass already rebuilt their
            // tag/title matches, so only retry while the engine is healthy —
            // retrying an unusable engine every tick would just log failures.
            // A paused indexer means "no embedding work", so that includes
            // rebuilding centroids.
            //
            // With embeddings turned off the same call is the inference-free
            // cleanup (retire stale centroids, rematch from tags/titles). Its
            // transaction can fail right after the setting is saved, and
            // nothing else would ever retry it while the engine stays off, so
            // it gets this tick too; it returns as soon as no centroid is left.
            let (disabled, ready) = {
                let conn = state.read().await;
                let settings = EmbeddingSettings::from_conn(&conn);
                if settings.engine == "disabled" {
                    (true, false)
                } else {
                    let status = state.embeddings.status(&settings, 0, 0);
                    (
                        false,
                        status.model_ready
                            && status.last_error.is_none()
                            && !state.embeddings.is_paused(),
                    )
                }
            };
            if ready || disabled {
                match crate::commands::refresh_stale_topic_centroids(state.inner()).await {
                    Ok((applied, rebuilt)) if applied > 0 || rebuilt > 0 => {
                        log::info!(
                            "periodic topic centroid refresh: {applied} centroid(s), {rebuilt} matches"
                        );
                        crate::commands::emit_topics_changed(&app);
                    }
                    Ok(_) => {}
                    Err(e) => log::warn!("topic centroid refresh failed: {e}"),
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_feed_done_emits_immediately_and_next_arms_trailing_timer() {
        let t0 = std::time::Instant::now();
        let mut st = FeedEmitState::default();

        assert_eq!(st.on_feed_done(0, t0), FeedEmitDecision::None);
        assert_eq!(st.on_feed_done(2, t0), FeedEmitDecision::EmitNow(2));
        assert_eq!(
            st.on_feed_done(3, t0 + Duration::from_secs(1)),
            FeedEmitDecision::ArmTimer(Duration::from_secs(2))
        );
        assert_eq!(
            st.on_feed_done(1, t0 + Duration::from_secs(2)),
            FeedEmitDecision::None
        );
        assert_eq!(st.on_timer_fired(t0 + Duration::from_secs(3)), Some(4));
        // Subsequent window after timer fired can emit immediately again.
        assert_eq!(
            st.on_feed_done(5, t0 + Duration::from_secs(6)),
            FeedEmitDecision::EmitNow(5)
        );
    }

    #[test]
    fn delayed_trailing_timer_blocks_immediate_emit_until_it_flushes() {
        let t0 = std::time::Instant::now();
        let mut st = FeedEmitState::default();

        assert_eq!(st.on_feed_done(1, t0), FeedEmitDecision::EmitNow(1));
        assert_eq!(
            st.on_feed_done(2, t0 + Duration::from_secs(1)),
            FeedEmitDecision::ArmTimer(Duration::from_secs(2))
        );
        // Even past the 3s mark, an already-armed trailing timer owns the
        // pending batch so a delayed wake cannot double-emit 200ms later.
        assert_eq!(
            st.on_feed_done(3, t0 + Duration::from_millis(3100)),
            FeedEmitDecision::None
        );
        assert_eq!(
            st.on_feed_done(4, t0 + Duration::from_millis(3200)),
            FeedEmitDecision::None
        );
        assert_eq!(st.on_timer_fired(t0 + Duration::from_millis(3300)), Some(9));
    }

    #[test]
    fn finished_refresh_suppresses_armed_trailing_timer() {
        let t0 = std::time::Instant::now();
        let mut st = FeedEmitState::default();

        assert_eq!(st.on_feed_done(1, t0), FeedEmitDecision::EmitNow(1));
        assert_eq!(
            st.on_feed_done(2, t0 + Duration::from_secs(1)),
            FeedEmitDecision::ArmTimer(Duration::from_secs(2))
        );
        st.mark_finished();
        assert_eq!(st.on_timer_fired(t0 + Duration::from_secs(3)), None);
    }
}
