//! Papr — a local-first RSS reader. Tauri application entry point: opens the
//! database, wires shared state, installs the macOS tray, and starts the
//! background refresh scheduler.

// The data layer, ingestion building blocks, sanitization and OPML now live in
// `papr-core` (shared with the agent CLI). Re-export them under their original
// crate paths so the rest of the app keeps referring to `crate::db`,
// `crate::ingestion`, etc. unchanged.
pub use papr_core::{ai, db, dedup, embeddings, error, extraction, folo, ingestion, models, opml, sanitize, search, sync, topics, triage};

mod backing;
mod commands;
// Article integrations — Cubox / Readwise / Instapaper / Outline / Readeck /
// Zotero / Obsidian plus custom webhook + URL-scheme senders.
mod integrations;
mod notify;
mod page_view;
// The tauri-coupled refresh scheduler (progress channels, AppHandle) — built on
// top of `papr_core::ingestion`. Was `ingestion::scheduler` before the split.
mod scheduler;
mod state;
mod translate;
mod tray;
mod triage_images;
mod web_server;

use ingestion::discovery::{self, DeepLink};
use state::AppState;
use std::fs;
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

/// Handle every URL delivered through the `papr://` deep-link scheme. A
/// `papr://subscribe?url=…` link focuses the main window and emits a
/// `deep-link-subscribe` event the frontend listens for to open the
/// Add-feed dialog prefilled with the feed URL. Unrecognised links are
/// ignored. Pure parsing lives in [`discovery::parse_deep_link`].
///
/// A cold-start link is delivered to this handler from inside `setup()` —
/// *before* the webview has loaded and registered its `deep-link-subscribe`
/// listener — so a bare `emit` would be dropped on the floor and the Add-feed
/// dialog would never open. The URL is therefore also buffered in `AppState`;
/// the frontend drains that buffer once on mount, which catches the cold-start
/// case. A live link, arriving after the listener exists, is delivered by the
/// `emit`; its buffered copy is simply never drained (the mount has long
/// passed) and is discarded with the process.
fn handle_deep_links(app: &tauri::AppHandle, urls: &[String]) {
    for raw in urls {
        if let Some(DeepLink::Subscribe { url }) = discovery::parse_deep_link(raw) {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            app.state::<AppState>().set_pending_deep_link(url.clone());
            let _ = app.emit("deep-link-subscribe", url);
        }
    }
}

/// Number of read-only connections in the UI query pool.
const READ_POOL_SIZE: usize = 4;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ));

    // Desktop-only in-app update: the updater plugin pulls signed bundles from
    // the GitHub release feed; the process plugin performs the relaunch.
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init());
    }

    builder
        .setup(|app| {
            // ── Database ──────────────────────────────────────────────
            let opened = (|| -> Result<_, Box<dyn std::error::Error>> {
                let data_dir = app.path().app_data_dir()?;
                fs::create_dir_all(&data_dir)?;
                let db_path = data_dir.join("papr.db");
                let conn = db::open(&db_path)?;
                let readers = (0..READ_POOL_SIZE)
                    .map(|_| db::open_reader(&db_path))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok((conn, readers, db_path))
            })();
            let (conn, readers, db_path) = match opened {
                Ok(connections) => connections,
                Err(error) => {
                    let handle = app.handle().clone();
                    let mut dialog = app.dialog()
                        .message(format!("Papr could not open its database. Your data has not been reset. If you used a newer build, install a compatible version.\n\n{error}"))
                        .title("Papr — Unable to start")
                        .kind(MessageDialogKind::Error);
                    #[cfg(desktop)]
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        dialog = dialog.parent(&window);
                    }
                    dialog.show(move |_| handle.exit(1));
                    return Ok(());
                }
            };
            // The HTTP client honours the persisted proxy / timeout settings.
            let http = ingestion::fetch::build_client_from_settings(&conn);
            // The local RSSHub engine root lives next to the database; the
            // route marketplace installs engine archives into it and the
            // refresh scheduler spawns the engine from here.
            let engine = std::sync::Arc::new(ingestion::rsshub::engine::EngineManager::new(
                app.path().app_data_dir()?.join("rsshub-engine"),
            ));
            // Snapshot the state the tray menu needs (read before the
            // connection moves behind the async mutex).
            let lang = db::get_setting(&conn, "language")
                .ok()
                .flatten()
                .unwrap_or_default();
            let unread = db::count_unread(&conn).unwrap_or(0);
            let latest_fetch = db::latest_fetch(&conn).ok().flatten();
            // The persisted appearance (palette + mode), mirrored from the
            // frontend store. Used just below to paint the native window in the
            // matching colour before the webview's first frame. `theme` is the
            // legacy pre-6-theme key, kept for installs that predate the split.
            let palette = db::get_setting(&conn, "palette").ok().flatten();
            let mode = db::get_setting(&conn, "mode").ok().flatten();
            let theme = db::get_setting(&conn, "theme").ok().flatten();
            let dark_shade = db::get_setting(&conn, "dark_shade").ok().flatten();

            // Offline embedding engine: model files live next to the database.
            let embeddings = std::sync::Arc::new(embeddings::EmbeddingManager::new(
                app.path().app_data_dir()?.join("models"),
                http.clone(),
            ));

            app.manage(AppState::new(conn, readers, http, engine, embeddings));

            // ── papr:// deep links (feature F6) ───────────────────────
            // Registered after `app.manage` so the handler can always reach
            // `AppState` to buffer a cold-start link. Links opened while the
            // app is already running arrive here directly; a cold-start link
            // is delivered the same way once the event loop starts.
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    let urls: Vec<String> =
                        event.urls().iter().map(|u| u.to_string()).collect();
                    handle_deep_links(&handle, &urls);
                });
                // On Linux/Windows dev builds, register the scheme at runtime
                // so `papr://` resolves without a full bundle install.
                #[cfg(any(windows, target_os = "linux"))]
                {
                    let _ = app.deep_link().register("papr");
                }
            }

            // ── Themed native backing (kills the macOS resize flash) ──
            // `tauri.conf.json` hardcodes a light window background and wry
            // leaves the WKWebView painting an opaque white backing (it only
            // disables that under its `transparent` feature, which we don't
            // build). So between window creation and the webview's first paint —
            // and in the strip a live resize exposes — a dark-theme user sees a
            // white flash. `backing::apply` repaints every native surface that
            // can show through (drawsBackground / underPageBackgroundColor /
            // NSWindow). Done here before the first frame; the frontend
            // re-asserts it on every theme change. See backing.rs / tauri#14288.
            {
                // Effective mode: explicit `mode`, else the legacy `theme` key
                // ("dark" → dark) for installs that predate the palette/mode
                // split, else — for a fresh install that hasn't mirrored any
                // preference yet — follow the OS scheme, so a dark-OS first
                // launch (default "system" mode) doesn't flash a light window.
                let is_dark = match mode.as_deref() {
                    Some("dark") => true,
                    Some("light") => false,
                    _ => match theme.as_deref() {
                        Some("dark") => true,
                        Some("light") => false,
                        _ => app
                            .get_webview_window("main")
                            .map(|w| matches!(w.theme(), Ok(tauri::Theme::Dark)))
                            .unwrap_or(false),
                    },
                };
                let pal = palette.as_deref().unwrap_or("paper");
                // Each colour matches that theme's `--reader` in styles.css and
                // the frontend's BACKING map (App.tsx). Keep them in sync so the
                // cold-start frame matches before the frontend re-asserts
                // `set_native_backing`.
                let (r, g, b) = match (pal, is_dark) {
                    ("frost", false) => (0xFF, 0xFF, 0xFF),
                    ("frost", true) => (0x1D, 0x1F, 0x23),
                    ("contrast", false) => (0xFF, 0xFF, 0xFF),
                    ("contrast", true) => (0x00, 0x00, 0x00),
                    // Paper — dark honours the legacy dark-shade key.
                    (_, true) => match dark_shade.as_deref() {
                        Some("dimmer") => (0x1C, 0x17, 0x15),
                        Some("black") => (0x15, 0x10, 0x0F),
                        _ => (0x1D, 0x1E, 0x1F),
                    },
                    (_, false) => (0xFB, 0xF9, 0xF3),
                };
                if let Some(win) = app.get_webview_window("main") {
                    backing::apply(&win, r, g, b);
                }
            }

            // ── Menu-bar tray (keeps the app resident for refreshes) ──
            tray::build(app.handle(), &lang, unread, latest_fetch.as_deref())?;

            // ── Background refresh scheduler ──────────────────────────
            scheduler::spawn_scheduler(app.handle().clone());
            scheduler::spawn_embedding_indexer(app.handle().clone());

            // Reflect the current unread count on the Dock badge at launch.
            let badge_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                notify::update_badge(&badge_handle).await;
            });

            // ── Mobile web server (if previously enabled in Settings) ──
            let web_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = web_handle.state::<AppState>();
                let _op = state.web_server_lock.lock().await;
                let (enabled, port) = {
                    let conn = state.read().await;
                    let enabled = db::get_setting(&conn, "web_server_enabled")
                        .ok()
                        .flatten()
                        .as_deref()
                        == Some("1");
                    let port = web_server::read_saved_port(&conn);
                    (enabled, port)
                };
                if enabled {
                    if let Err(e) = web_server::start_server_locked(&web_handle, port).await {
                        log::warn!("auto-start mobile web server failed: {e}");
                    }
                }
            });

            // ── One-time card-thumbnail backfill ──────────────────────
            // Articles ingested before the body-image fallback have no
            // thumbnail even when their HTML embeds one. Adopt that first
            // image once, for existing rows. The HTML parse is heavy, so it
            // runs on a blocking thread against a throwaway reader; only the
            // quick UPDATE batch takes the writer lock.
            let bf_handle = app.handle().clone();
            let bf_db_path = db_path.clone();
            tauri::async_runtime::spawn(async move {
                let updates = tauri::async_runtime::spawn_blocking(move || {
                    let conn = db::open_reader(&bf_db_path).ok()?;
                    if db::get_setting(&conn, "card_image_backfill_v2")
                        .ok()
                        .flatten()
                        .is_some()
                    {
                        return None;
                    }
                    Some(db::card_image_backfill_scan(&conn).unwrap_or_default())
                })
                .await
                .ok()
                .flatten();
                let Some(updates) = updates else { return };
                let state = bf_handle.state::<AppState>();
                let conn = state.db.lock().await;
                let _ = db::apply_card_images(&conn, &updates);
                let _ = db::set_setting(&conn, "card_image_backfill_v2", "1");
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_folders,
            commands::create_folder,
            commands::move_folder,
            commands::rename_folder,
            commands::delete_folder,
            commands::list_feeds,
            commands::add_feed,
            commands::search_feed_directory,
            commands::delete_feed,
            commands::move_feed,
            commands::set_feed_refresh_interval,
            commands::set_feed_auto_translate,
            commands::set_feed_open_mode,
            commands::rename_feed,
            commands::edit_feed_url,
            commands::refresh_feeds,
            commands::list_articles,
            commands::article_index,
            commands::get_article,
            commands::mark_read,
            commands::mark_starred,
            commands::mark_read_later,
            commands::mark_all_read,
            commands::smart_counts,
            commands::extract_fulltext,
            commands::fetch_image,
            commands::save_image,
            commands::import_opml,
            commands::export_opml,
            commands::preview_folo_list,
            commands::import_folo_list,
            commands::save_text_file,
            commands::get_setting,
            commands::set_setting,
            commands::configure_ai_provider,
            commands::ai_test,
            commands::ai_detect_ollama_models,
            commands::ai_get_routing_config,
            commands::ai_save_routing_config,
            commands::ai_get_usage_summary,
            commands::ai_clear_usage_logs,
            commands::ai_export_usage_csv,
            commands::ai_summarize,
            commands::default_summary_prompt,
            commands::ai_ask,
            commands::ai_article_chat,
            commands::ai_global_chat,
            commands::ai_chat_abort,
            commands::ai_chat_list_sessions,
            commands::ai_chat_create_session,
            commands::ai_chat_rename_session,
            commands::ai_chat_delete_session,
            commands::ai_chat_get_messages,
            commands::ai_digest,
            commands::ai_rate_articles,
            commands::triage_run_batch,
            commands::triage_run_one,
            commands::triage_cancel_run,
            commands::triage_get_counts,
            commands::triage_list_low_review,
            commands::triage_rescue_article,
            commands::triage_dismiss_low_batch,
            commands::triage_preferences,
            commands::triage_save_preferences,
            commands::triage_learn_history,
            commands::triage_list_interest_signals,
            commands::triage_upsert_interest_signal,
            commands::triage_delete_interest_signal,
            commands::triage_clear_interest_signals,
            commands::ai_list_briefings,
            commands::ai_delete_briefing,
            commands::ai_generate_briefing,
            commands::ai_dedup_articles,
            commands::dedup_undo_merge,
            commands::dedup_undo_run,
            commands::ai_translate,
            commands::translate_article_preview,
            commands::storage_stats,
            commands::search_articles_hybrid,
            commands::get_related_articles,
            commands::embedding_get_status,
            commands::embedding_download_model,
            commands::embedding_delete_model,
            commands::embedding_set_paused,
            commands::embedding_rebuild_index,
            commands::cleanup_articles,
            commands::vacuum_db,
            commands::reset_settings,
            commands::test_parser,
            commands::clear_all_data,
            commands::apply_network_settings,
            commands::freshrss_connect,
            commands::freshrss_disconnect,
            commands::freshrss_status,
            commands::freshrss_sync,
            commands::refresh_tray,
            commands::set_native_backing,
            commands::take_pending_deep_link,
            commands::list_topics,
            commands::list_topic_overviews,
            commands::create_topic,
            commands::update_topic,
            commands::delete_topic,
            commands::reorder_topics,
            commands::topic_rematch_all,
            commands::topic_preview_matches,
            commands::topic_suggest_tags,
            commands::topic_get_health,
            commands::topic_toggle_tag_rule,
            commands::topic_list_timeline,
            commands::topic_list_articles,
            commands::topic_list_for_article,
            commands::topic_pin_milestone,
            commands::topic_unpin_milestone,
            commands::topic_build_timeline_prompt,
            commands::list_tags,
            commands::create_tag,
            commands::rename_tag,
            commands::set_tag_color,
            commands::delete_tag,
            commands::set_article_tag,
            commands::reorder_tags,
            commands::list_rules,
            commands::create_rule,
            commands::update_rule,
            commands::delete_rule,
            commands::preview_rule,
            commands::apply_rule_to_existing,
            commands::rule_actions_for_article,
            commands::add_newsletter_source,
            commands::list_newsletter_sources,
            commands::remove_newsletter_source,
            commands::create_highlight,
            commands::list_highlights,
            commands::list_all_highlights,
            commands::update_highlight_note,
            commands::set_highlight_color,
            commands::delete_highlight,
            commands::rsshub_marketplace_catalog,
            commands::rsshub_routes_installed,
            commands::rsshub_route_install,
            commands::rsshub_route_uninstall,
            commands::rsshub_route_set_enabled,
            commands::rsshub_route_set_env,
            commands::rsshub_test_route,
            commands::engine_status,
            commands::engine_check_update,
            commands::engine_install_or_update,
            commands::engine_install_browser,
            commands::engine_uninstall_browser,
            commands::engine_uninstall,
            integrations::run_integration,
            page_view::open_page_view,
            page_view::set_page_view_bounds,
            page_view::set_page_view_visible,
            page_view::close_page_view,
            web_server::web_server_status,
            web_server::web_server_start,
            web_server::web_server_stop,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Papr")
        .run(|app_handle, event| {
            // The local RSSHub engine is a child process — on quit it must be
            // killed, or it would outlive the app holding its port and memory.
            if matches!(event, tauri::RunEvent::Exit) {
                web_server::stop_server_sync(app_handle);
                let engine = app_handle.state::<AppState>().engine.clone();
                tauri::async_runtime::block_on(engine.shutdown());
            }
        });
}
