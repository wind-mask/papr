//! Offline multilingual embeddings for semantic search and related articles.
//!
//! Three engines are supported, all with zero API keys:
//!
//! * `builtin` — `intfloat/multilingual-e5-small` (INT8 ONNX, 384d). The
//!   weights are **not** shipped with the app: they are downloaded on demand
//!   into `app_data_dir/models/` and SHA-256 verified. Inference runs in-process
//!   through ONNX Runtime with a 2-thread cap.
//! * `ollama` — any local Ollama embedding model (`nomic-embed-text`,
//!   `bge-m3`, …) via `/api/embeddings`.
//! * `disabled` — no vectors; lexical search keeps working.
//!
//! Vector storage is plain SQLite BLOBs (see the v28 migration). Search does an
//! in-memory linear scan in [`crate::search`]; there is deliberately no native
//! SQLite extension to package.

use crate::db;
use crate::error::{AppError, AppResult};
use async_trait::async_trait;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, RwLock};
#[cfg(has_builtin_embeddings)]
use std::sync::Mutex;
use tokio::io::AsyncWriteExt;

/// Compiled with an ONNX Runtime for the current target.
pub const BUILTIN_SUPPORTED: bool = cfg!(has_builtin_embeddings);

/// Stable id stored in `article_embeddings.model_id` for the built-in engine.
pub const BUILTIN_E5_MODEL_ID: &str = "builtin:multilingual-e5-small-q8";
pub const BUILTIN_E5_DIM: usize = 384;

/// The two files the built-in engine needs, with their published SHA-256
/// digests and the URL each is fetched from (Hugging Face resolve endpoint).
pub const BUILTIN_TOKENIZER_FILE: &str = "tokenizer.json";
pub const BUILTIN_MODEL_FILE: &str = "model_qint8_avx512_vnni.onnx";
const TOKENIZER_URL: &str =
    "https://huggingface.co/intfloat/multilingual-e5-small/resolve/main/onnx/tokenizer.json";
const MODEL_URL: &str = "https://huggingface.co/intfloat/multilingual-e5-small/resolve/main/onnx/model_qint8_avx512_vnni.onnx";
const TOKENIZER_SHA256: &str = "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39";
const MODEL_SHA256: &str = "dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88";
const MODEL_BYTES: u64 = 118_346_824;
const TOKENIZER_BYTES: u64 = 17_082_730;

/// Settings keys (written by the frontend settings card).
pub const SETTING_ENGINE: &str = "embedding_engine";
pub const SETTING_OLLAMA_MODEL: &str = "embedding_ollama_model";
pub const SETTING_OLLAMA_URL: &str = "embedding_ollama_url";
pub const SETTING_SCOPE_DAYS: &str = "embedding_scope_days";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingIndexStatus {
    /// `"builtin"` | `"ollama"` | `"disabled"`.
    pub engine: String,
    pub model_id: String,
    /// Whether this build can run the built-in ONNX engine at all.
    pub builtin_supported: bool,
    pub model_ready: bool,
    pub downloading: bool,
    pub download_pct: f32,
    pub indexed_count: i64,
    pub total_eligible: i64,
    pub paused: bool,
    pub last_error: Option<String>,
}

/// The embedding configuration resolved from the settings table.
#[derive(Debug, Clone)]
pub struct EmbeddingSettings {
    pub engine: String,
    pub ollama_model: String,
    pub ollama_url: String,
    pub scope_days: i64,
}

impl Default for EmbeddingSettings {
    fn default() -> Self {
        Self {
            // Without the ONNX runtime the built-in engine can
            // never run, so default to off instead of a broken download CTA.
            engine: if BUILTIN_SUPPORTED {
                "builtin"
            } else {
                "disabled"
            }
            .into(),
            ollama_model: "nomic-embed-text".into(),
            ollama_url: "http://127.0.0.1:11434".into(),
            scope_days: 90,
        }
    }
}

impl EmbeddingSettings {
    pub fn from_conn(conn: &Connection) -> Self {
        let read = |key: &str| db::get_setting(conn, key).ok().flatten();
        let mut settings = Self::default();
        if let Some(engine) = read(SETTING_ENGINE) {
            // A database can outlive the build that selected E5. Keep the
            // stored choice intact for when a compatible build opens it again.
            if matches!(engine.as_str(), "ollama" | "disabled")
                || (engine == "builtin" && BUILTIN_SUPPORTED)
            {
                settings.engine = engine;
            }
        }
        if let Some(model) = read(SETTING_OLLAMA_MODEL) {
            if !model.trim().is_empty() {
                settings.ollama_model = model;
            }
        }
        if let Some(url) = read(SETTING_OLLAMA_URL) {
            if !url.trim().is_empty() {
                settings.ollama_url = url.trim_end_matches('/').to_string();
            }
        }
        if let Some(days) = read(SETTING_SCOPE_DAYS).and_then(|v| v.parse::<i64>().ok()) {
            settings.scope_days = days.max(0);
        }
        settings
    }

    /// The `model_id` that isolates this engine's vectors in the database.
    pub fn model_id(&self) -> String {
        match self.engine.as_str() {
            // The endpoint is part of the identity: two servers can serve the
            // same model name with different vectors, so their stored vectors
            // and cached clients must never be mixed.
            "ollama" => format!(
                "ollama:{}@{}",
                self.ollama_model,
                self.ollama_url.trim_end_matches('/')
            ),
            "disabled" => "disabled".to_string(),
            _ => BUILTIN_E5_MODEL_ID.to_string(),
        }
    }

    pub fn uses_e5_prefix(&self) -> bool {
        self.engine == "builtin"
    }
}

// ─────────────────────────── pure helpers ───────────────────────────

/// Hash of everything that feeds an article vector, matching
/// [`build_passage_input`]: title, feed title, and the body slice. If
/// full-text extraction later rewrites the body, or the feed is renamed, the
/// hash changes and the indexer re-embeds it. Only the first 1200 characters
/// are embedded, so only those are hashed — a style-only edit past the cut
/// must not trigger a pointless re-embed.
pub fn content_hash_for_embedding(title: &str, feed_title: &str, body_text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(title.as_bytes());
    hasher.update(b"\0");
    hasher.update(feed_title.as_bytes());
    hasher.update(b"\0");
    hasher.update(truncate_chars(body_text.trim(), 1200).as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// The text handed to the model for one article: title + source + the first
/// 1200 characters of body. One article = one vector (no chunking). The
/// `passage:` prefix is E5-specific; Ollama models must get the raw text.
pub fn build_passage_input(
    title: &str,
    feed_title: &str,
    body_text: &str,
    is_e5: bool,
) -> String {
    let body = truncate_chars(body_text.trim(), 1200);
    if is_e5 {
        format!("passage: {title} — {feed_title}\n{body}")
    } else {
        format!("{title} — {feed_title}\n{body}")
    }
}

pub fn build_query_input(query: &str, is_e5: bool) -> String {
    if is_e5 {
        format!("query: {}", query.trim())
    } else {
        query.trim().to_string()
    }
}

pub fn l2_normalize(vec: &mut [f32]) {
    let norm = vec.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > f32::EPSILON {
        for value in vec.iter_mut() {
            *value /= norm;
        }
    }
}

/// Cosine similarity for unit-length vectors; dimension mismatch yields 0 so a
/// model switch can never mix incompatible vectors into a bogus dot product.
pub fn dot_product(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

pub fn encode_f32_le(vec: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vec.len() * 4);
    for value in vec {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out
}

#[allow(clippy::chunks_exact_to_as_chunks)]
pub fn decode_f32_le(blob: &[u8]) -> Option<Vec<f32>> {
    if !blob.len().is_multiple_of(4) {
        return None;
    }
    Some(
        blob.chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect(),
    )
}

pub fn builtin_model_files_ready(dir: &Path) -> bool {
    dir.join(BUILTIN_TOKENIZER_FILE).is_file() && dir.join(BUILTIN_MODEL_FILE).is_file()
}

// ─────────────────────────── providers ───────────────────────────

/// A vector backend. Tests inject a deterministic mock; production code uses
/// the built-in ONNX engine, Ollama, or nothing at all.
#[allow(clippy::double_must_use)]
#[async_trait]
pub trait Embedder: Send + Sync {
    fn model_id(&self) -> &str;
    fn dim(&self) -> usize;
    fn uses_e5_prefix(&self) -> bool;
    async fn embed_batch(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>>;
}

#[cfg(has_builtin_embeddings)]
fn environment() -> AppResult<ort::environment::Environment> {
    // Serialise first-time init: ORT registers a process-global environment
    // inside `build()`, so a second racing build would fail. The mutex makes
    // concurrent callers wait for the first result; on a real failure the slot
    // stays empty, so the next call retries.
    static ENV: Mutex<Option<ort::environment::Environment>> = Mutex::new(None);
    let mut slot = ENV.lock().map_err(|_| {
        AppError::other("ONNX Runtime init lock poisoned")
    })?;
    if let Some(env) = slot.as_ref() {
        return Ok(env.clone());
    }
    let env = ort::init()
        .with_name("papr-embeddings")
        .build()
        .map_err(|e| AppError::other(format!("ONNX Runtime init failed: {e}")))?;
    *slot = Some(env.clone());
    Ok(env)
}

/// The in-process multilingual E5 engine.
#[cfg(has_builtin_embeddings)]
pub struct BuiltinE5Embedder {
    model_id: String,
    inner: Arc<BuiltinInner>,
}

#[cfg(has_builtin_embeddings)]
struct BuiltinInner {
    tokenizer: tokenizers::Tokenizer,
    session: std::sync::Mutex<ort::session::Session>,
}

#[cfg(has_builtin_embeddings)]
impl BuiltinE5Embedder {
    pub fn load(model_dir: &Path) -> AppResult<Self> {
        let tokenizer = tokenizers::Tokenizer::from_file(model_dir.join(BUILTIN_TOKENIZER_FILE))
            .map_err(|e| AppError::other(format!("embedding tokenizer load failed: {e}")))?;
        let env = environment()?;
        let session = ort::session::Session::builder(&env)
            .map_err(|e| AppError::other(format!("ONNX session builder failed: {e}")))?
            .with_intra_threads(2)
            .map_err(|e| AppError::other(format!("ONNX thread config failed: {e}")))?
            .commit_from_file(model_dir.join(BUILTIN_MODEL_FILE))
            .map_err(|e| AppError::other(format!("embedding model load failed: {e}")))?;
        Ok(Self {
            model_id: BUILTIN_E5_MODEL_ID.to_string(),
            inner: Arc::new(BuiltinInner {
                tokenizer,
                session: std::sync::Mutex::new(session),
            }),
        })
    }

    fn embed_sync(&self, text: &str) -> AppResult<Vec<f32>> {
        let encoding = self
            .inner
            .tokenizer
            .encode(text, true)
            .map_err(|e| AppError::other(format!("tokenize failed: {e}")))?;
        let mut ids: Vec<i64> = encoding.get_ids().iter().map(|&id| id as i64).collect();
        let mut mask: Vec<i64> = encoding
            .get_attention_mask()
            .iter()
            .map(|&m| m as i64)
            .collect();
        let mut types: Vec<i64> = encoding.get_type_ids().iter().map(|&t| t as i64).collect();
        if ids.len() > 512 {
            ids.truncate(512);
            mask.truncate(512);
            types.truncate(512);
        }
        let seq = ids.len();
        let ids_tensor = ort::value::Tensor::from_array(([1usize, seq], ids))
            .map_err(|e| AppError::other(format!("input tensor failed: {e}")))?;
        let mask_tensor = ort::value::Tensor::from_array(([1usize, seq], mask.clone()))
            .map_err(|e| AppError::other(format!("mask tensor failed: {e}")))?;
        let types_tensor = ort::value::Tensor::from_array(([1usize, seq], types))
            .map_err(|e| AppError::other(format!("type tensor failed: {e}")))?;

        let mut session = self
            .inner
            .session
            .lock()
            .map_err(|_| AppError::other("embedding session poisoned"))?;
        let outputs = session
            .run(ort::inputs![
                "input_ids" => ids_tensor,
                "attention_mask" => mask_tensor,
                "token_type_ids" => types_tensor
            ])
            .map_err(|e| AppError::other(format!("ONNX inference failed: {e}")))?;
        let (shape, data) = outputs["last_hidden_state"]
            .try_extract_tensor::<f32>()
            .map_err(|e| AppError::other(format!("ONNX output failed: {e}")))?;
        if shape.len() != 3 {
            return Err(AppError::other("unexpected embedding output shape"));
        }
        let hidden = shape[2] as usize;
        if hidden != BUILTIN_E5_DIM || data.len() < seq * hidden {
            return Err(AppError::other("embedding dimension mismatch"));
        }
        // Attention-masked mean pooling over the sequence axis.
        let mut pooled = vec![0f32; hidden];
        let mut count = 0f32;
        for (pos, &m) in mask.iter().enumerate() {
            if m == 0 {
                continue;
            }
            count += 1.0;
            let row = &data[pos * hidden..(pos + 1) * hidden];
            for (dst, src) in pooled.iter_mut().zip(row) {
                *dst += src;
            }
        }
        if count > 0.0 {
            for value in pooled.iter_mut() {
                *value /= count;
            }
        }
        l2_normalize(&mut pooled);
        Ok(pooled)
    }
}

#[cfg(has_builtin_embeddings)]
#[async_trait]
impl Embedder for BuiltinE5Embedder {
    fn model_id(&self) -> &str {
        &self.model_id
    }
    fn dim(&self) -> usize {
        BUILTIN_E5_DIM
    }
    fn uses_e5_prefix(&self) -> bool {
        true
    }
    async fn embed_batch(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>> {
        let inner = Arc::clone(&self.inner);
        let texts = texts.to_vec();
        tokio::task::spawn_blocking(move || {
            let embedder = BuiltinE5Embedder {
                model_id: BUILTIN_E5_MODEL_ID.to_string(),
                inner,
            };
            texts.iter().map(|text| embedder.embed_sync(text)).collect()
        })
        .await
        .map_err(|e| AppError::other(format!("embedding task failed: {e}")))?
    }
}

/// An Ollama-hosted embedding model. No model download is managed here — the
/// user pulls it with `ollama pull`.
pub struct OllamaEmbedder {
    model: String,
    url: String,
    http: reqwest::Client,
    model_id: String,
}

impl OllamaEmbedder {
    pub fn new(url: &str, model: &str, http: reqwest::Client) -> Self {
        Self {
            model: model.to_string(),
            url: url.trim_end_matches('/').to_string(),
            http,
            model_id: format!("ollama:{model}"),
        }
    }
}

#[async_trait]
impl Embedder for OllamaEmbedder {
    fn model_id(&self) -> &str {
        &self.model_id
    }
    fn dim(&self) -> usize {
        768
    }
    fn uses_e5_prefix(&self) -> bool {
        false
    }
    async fn embed_batch(&self, texts: &[String]) -> AppResult<Vec<Vec<f32>>> {
        let endpoint = format!("{}/api/embeddings", self.url);
        let mut out = Vec::with_capacity(texts.len());
        for text in texts {
            let response = self
                .http
                .post(&endpoint)
                .json(&serde_json::json!({ "model": self.model, "prompt": text }))
                .send()
                .await?;
            if !response.status().is_success() {
                return Err(AppError::other(format!(
                    "Ollama embedding request failed: HTTP {}",
                    response.status()
                )));
            }
            let body: serde_json::Value = response.json().await?;
            let mut vec: Vec<f32> = body["embedding"]
                .as_array()
                .ok_or_else(|| AppError::other("Ollama returned no embedding"))?
                .iter()
                .filter_map(|v| v.as_f64().map(|n| n as f32))
                .collect();
            if vec.is_empty() {
                return Err(AppError::other("Ollama returned an empty embedding"));
            }
            l2_normalize(&mut vec);
            out.push(vec);
        }
        Ok(out)
    }
}

// ─────────────────────────── manager ───────────────────────────

struct ManagerInner {
    key: String,
    embedder: Option<Arc<dyn Embedder>>,
    last_error: Option<String>,
    download_error: Option<String>,
}

/// Releases the `downloading` flag on drop, so a cancelled download future
/// cannot leave the manager stuck claiming a download that no longer runs.
struct DownloadFlagGuard<'a>(&'a AtomicBool);

impl Drop for DownloadFlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Removes an unfinished download's `.part` file unless disarmed. A drop guard
/// (rather than an `is_err()` check) also cleans up when the download future is
/// cancelled mid-flight, e.g. when the app quits.
struct PartCleanup {
    path: PathBuf,
    armed: bool,
}

impl Drop for PartCleanup {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Owns the active embedder, the on-demand model download, and the pause flag
/// the background indexer observes.
pub struct EmbeddingManager {
    model_dir: PathBuf,
    http: reqwest::Client,
    paused: AtomicBool,
    downloading: AtomicBool,
    /// f32 bits, stored as u32 for an atomic.
    download_pct: AtomicU32,
    inner: RwLock<ManagerInner>,
    /// Wakes the background indexer after a rebuild / pause toggle.
    pub wake: tokio::sync::Notify,
}

impl EmbeddingManager {
    pub fn new(model_dir: PathBuf, http: reqwest::Client) -> Self {
        Self {
            model_dir,
            http,
            paused: AtomicBool::new(false),
            downloading: AtomicBool::new(false),
            download_pct: AtomicU32::new(0),
            inner: RwLock::new(ManagerInner {
                key: String::new(),
                embedder: None,
                last_error: None,
                download_error: None,
            }),
            wake: tokio::sync::Notify::new(),
        }
    }

    pub fn model_dir(&self) -> &Path {
        &self.model_dir
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
        self.wake.notify_one();
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn download_pct(&self) -> f32 {
        f32::from_bits(self.download_pct.load(Ordering::SeqCst))
    }

    pub fn is_downloading(&self) -> bool {
        self.downloading.load(Ordering::SeqCst)
    }

    fn set_download_error(&self, error: Option<String>) {
        if let Ok(mut inner) = self.inner.write() {
            inner.download_error = error;
        }
    }

    /// Record an error only while `model_id` is still the resolved engine, so a
    /// late failure from a swapped-out endpoint/model cannot paint the current
    /// one red.
    fn set_error_for(&self, model_id: &str, error: Option<String>) {
        if let Ok(mut inner) = self.inner.write() {
            if inner.key == model_id {
                inner.last_error = error;
            }
        }
    }

    /// Resolve (and cache) the embedder for these settings. Loading the model
    /// is expensive; a switch of engine/model rebuilds exactly once.
    pub fn embedder(&self, settings: &EmbeddingSettings) -> Option<Arc<dyn Embedder>> {
        let key = settings.model_id();
        if let Ok(inner) = self.inner.read() {
            if inner.key == key {
                return inner.embedder.clone();
            }
        }
        let (built, load_error): (Option<Arc<dyn Embedder>>, _) = match settings.engine.as_str() {
            #[cfg(has_builtin_embeddings)]
            "builtin" => {
                // Don't cache a miss racing the completion of a download.
                if !builtin_model_files_ready(&self.model_dir) {
                    return None;
                }
                match BuiltinE5Embedder::load(&self.model_dir) {
                    Ok(embedder) => (Some(Arc::new(embedder)), None),
                    Err(e) => (None, Some(e.to_string())),
                }
            }
            "ollama" => (Some(Arc::new(OllamaEmbedder::new(
                &settings.ollama_url,
                &settings.ollama_model,
                self.http.clone(),
            ))), None),
            _ => (None, None),
        };
        if let Ok(mut inner) = self.inner.write() {
            inner.key = key;
            inner.embedder = built.clone();
            inner.last_error = load_error;
        }
        built
    }

    pub fn invalidate(&self) {
        if let Ok(mut inner) = self.inner.write() {
            inner.key.clear();
            inner.embedder = None;
        }
    }

    pub fn status(
        &self,
        settings: &EmbeddingSettings,
        indexed_count: i64,
        total_eligible: i64,
    ) -> EmbeddingIndexStatus {
        let model_id = settings.model_id();
        let last_error = self.inner.read().ok().and_then(|inner| {
            if settings.engine == "builtin" && inner.download_error.is_some() {
                inner.download_error.clone()
            } else if inner.key == model_id {
                inner.last_error.clone()
            } else {
                None
            }
        });
        EmbeddingIndexStatus {
            engine: settings.engine.clone(),
            model_id,
            builtin_supported: BUILTIN_SUPPORTED,
            model_ready: match settings.engine.as_str() {
                "builtin" => {
                    BUILTIN_SUPPORTED
                        && builtin_model_files_ready(&self.model_dir)
                        && last_error.is_none()
                }
                "ollama" => last_error.is_none(),
                _ => false,
            },
            downloading: self.is_downloading(),
            download_pct: self.download_pct(),
            indexed_count,
            total_eligible,
            paused: self.is_paused(),
            last_error,
        }
    }

    /// Stream both built-in model files into `model_dir`, verifying SHA-256.
    pub async fn download_builtin(&self) -> AppResult<()> {
        self.download_builtin_with_progress(|_| {}).await
    }

    /// Same as [`Self::download_builtin`], reporting total progress 0..=100 to
    /// the caller (the desktop app forwards it to the webview).
    pub async fn download_builtin_with_progress<F: Fn(f32)>(
        &self,
        on_progress: F,
    ) -> AppResult<()> {
        if !BUILTIN_SUPPORTED {
            return Err(AppError::code("embeddingModelNotReady"));
        }
        if self.downloading.swap(true, Ordering::SeqCst) {
            // A download is already running. This method returns the outcome of
            // a download, not "accepted", so a second caller must not be told
            // it succeeded when the first may still fail verification.
            return Err(AppError::other("model download already in progress"));
        }
        let _guard = DownloadFlagGuard(&self.downloading);
        self.download_pct.store(0f32.to_bits(), Ordering::SeqCst);
        self.set_download_error(None);
        on_progress(0.0);
        let result = self.download_builtin_inner(&on_progress).await;
        match &result {
            Ok(()) => {
                self.download_pct.store(100f32.to_bits(), Ordering::SeqCst);
                on_progress(100.0);
                self.invalidate();
                self.wake.notify_one();
            }
            Err(e) => self.set_download_error(Some(e.to_string())),
        }
        result
    }

    async fn download_builtin_inner<F: Fn(f32)>(&self, on_progress: &F) -> AppResult<()> {
        tokio::fs::create_dir_all(&self.model_dir)
            .await
            .map_err(|e| AppError::other(format!("failed to create model dir: {e}")))?;
        let total = MODEL_BYTES + TOKENIZER_BYTES;
        let done = self
            .download_file(
                TOKENIZER_URL,
                BUILTIN_TOKENIZER_FILE,
                TOKENIZER_SHA256,
                total,
                0,
                on_progress,
            )
            .await?;
        self.download_file(
            MODEL_URL,
            BUILTIN_MODEL_FILE,
            MODEL_SHA256,
            total,
            done,
            on_progress,
        )
        .await?;
        Ok(())
    }

    async fn download_file<F: Fn(f32)>(
        &self,
        url: &str,
        file_name: &str,
        expected_sha: &str,
        total: u64,
        already: u64,
        on_progress: &F,
    ) -> AppResult<u64> {
        let target = self.model_dir.join(file_name);
        let part = self.model_dir.join(format!("{file_name}.part"));
        // Any failure mid-download (network drop, short write, failed rename)
        // leaves a partial file behind; remove exactly this attempt's `.part`,
        // never an already-verified published file (rename moves it away). The
        // guard also fires when this future is dropped mid-download.
        let mut cleanup = PartCleanup {
            path: part.clone(),
            armed: true,
        };
        let result: AppResult<u64> = async {
            // The feed client's short timeout also covers the entire body.
            // Give the 118 MB weights their own budget while retaining the proxy.
            let mut response = self
                .http
                .get(url)
                .timeout(std::time::Duration::from_secs(30 * 60))
                .send()
                .await?;
            if !response.status().is_success() {
                return Err(AppError::other(format!(
                    "model download failed: HTTP {} for {file_name}",
                    response.status()
                )));
            }
            let mut file = tokio::fs::File::create(&part)
                .await
                .map_err(|e| AppError::other(format!("failed to create model file: {e}")))?;
            let mut hasher = Sha256::new();
            let mut written = 0u64;
            while let Some(chunk) = response.chunk().await? {
                hasher.update(&chunk);
                file.write_all(&chunk)
                    .await
                    .map_err(|e| AppError::other(format!("model write failed: {e}")))?;
                written += chunk.len() as u64;
                let pct = ((already + written) as f32 / total as f32 * 100.0).clamp(0.0, 100.0);
                self.download_pct.store(pct.to_bits(), Ordering::SeqCst);
                on_progress(pct);
            }
            file.flush()
                .await
                .map_err(|e| AppError::other(format!("model flush failed: {e}")))?;
            drop(file);
            let digest = hasher
                .finalize()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
            if digest != expected_sha {
                return Err(AppError::other(format!(
                    "checksum mismatch for {file_name}"
                )));
            }
            tokio::fs::rename(&part, &target)
                .await
                .map_err(|e| AppError::other(format!("failed to finalise model file: {e}")))?;
            Ok(written)
        }
        .await;
        if result.is_ok() {
            cleanup.armed = false;
        }
        result
    }

    pub fn delete_builtin(&self) -> AppResult<()> {
        for name in [BUILTIN_TOKENIZER_FILE, BUILTIN_MODEL_FILE] {
            let path = self.model_dir.join(name);
            if path.exists() {
                std::fs::remove_file(&path)
                    .map_err(|e| AppError::other(format!("failed to delete model: {e}")))?;
            }
        }
        self.invalidate();
        self.set_download_error(None);
        Ok(())
    }

    /// Embed one query with the E5 query prefix, if the engine needs one.
    pub async fn embed_query(&self, settings: &EmbeddingSettings, query: &str) -> Option<Vec<f32>> {
        let key = settings.model_id();
        let embedder = self.embedder(settings)?;
        let input = build_query_input(query, embedder.uses_e5_prefix());
        match embedder.embed_batch(&[input]).await {
            Ok(mut vectors) => {
                self.set_error_for(&key, None);
                vectors.pop()
            }
            Err(e) => {
                self.set_error_for(&key, Some(e.to_string()));
                None
            }
        }
    }

    /// Embed a batch of passages for indexing. The result is aligned with
    /// `passages`: an empty vector marks one passage that could not be embedded
    /// while the rest of the batch succeeded (Ollama rejects a whole request for
    /// one bad input, so a failed batch is retried item by item).
    pub async fn embed_passages(
        &self,
        settings: &EmbeddingSettings,
        passages: &[String],
    ) -> AppResult<Vec<Vec<f32>>> {
        let key = settings.model_id();
        let embedder = self
            .embedder(settings)
            .ok_or_else(|| AppError::code("embeddingModelNotReady"))?;
        match embedder.embed_batch(passages).await {
            Ok(vectors) => {
                self.set_error_for(&key, None);
                Ok(vectors)
            }
            Err(batch_err) => {
                // One poison passage must not stall the whole index: retry one
                // at a time and keep the survivors. Two consecutive failures
                // mean the engine itself is down, so stop instead of hammering
                // it once per article.
                let mut vectors = Vec::with_capacity(passages.len());
                let mut streak = 0usize;
                let mut succeeded = 0usize;
                for passage in passages {
                    match embedder.embed_batch(std::slice::from_ref(passage)).await {
                        Ok(mut one) if one.len() == 1 => {
                            vectors.push(one.pop().unwrap_or_default());
                            streak = 0;
                            succeeded += 1;
                        }
                        Ok(_) | Err(_) => {
                            vectors.push(Vec::new());
                            streak += 1;
                            if streak >= 2 {
                                self.set_error_for(&key, Some(batch_err.to_string()));
                                return Err(batch_err);
                            }
                        }
                    }
                }
                if succeeded == 0 {
                    // A one-item batch never reaches the two-failure cutoff, but
                    // a total miss is still an engine failure, not "nothing to do".
                    self.set_error_for(&key, Some(batch_err.to_string()));
                    return Err(batch_err);
                }
                self.set_error_for(&key, None);
                Ok(vectors)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_builtin_selection_respects_this_build_without_overwriting_settings() {
        let conn = db::open(Path::new(":memory:")).unwrap();
        db::set_setting(&conn, SETTING_ENGINE, "builtin").unwrap();
        let settings = EmbeddingSettings::from_conn(&conn);
        assert_eq!(settings.engine, if BUILTIN_SUPPORTED { "builtin" } else { "disabled" });
        assert_eq!(db::get_setting(&conn, SETTING_ENGINE).unwrap().as_deref(), Some("builtin"));

        db::set_setting(&conn, SETTING_ENGINE, "ollama").unwrap();
        assert_eq!(EmbeddingSettings::from_conn(&conn).engine, "ollama");
    }

    #[test]
    fn model_files_do_not_imply_a_working_engine() {
        let dir = tempfile::tempdir().unwrap();
        let manager = EmbeddingManager::new(dir.path().into(), reqwest::Client::new());
        let builtin = EmbeddingSettings { engine: "builtin".into(), ..Default::default() };
        assert!(!manager.status(&builtin, 0, 5876).model_ready);
        for file in [BUILTIN_TOKENIZER_FILE, BUILTIN_MODEL_FILE] {
            std::fs::write(dir.path().join(file), b"invalid").unwrap();
        }
        assert!(manager.embedder(&builtin).is_none());
        let status = manager.status(&builtin, 0, 5876);
        assert!(!status.model_ready);
        assert_eq!(status.last_error.is_some(), BUILTIN_SUPPORTED);
        let ollama = EmbeddingSettings { engine: "ollama".into(), ..Default::default() };
        assert!(manager.status(&ollama, 0, 5876).last_error.is_none());
    }

    #[tokio::test]
    async fn resume_wakes_the_indexer_even_between_ticks() {
        let manager = EmbeddingManager::new(PathBuf::new(), reqwest::Client::new());
        manager.set_paused(false);
        tokio::time::timeout(std::time::Duration::from_secs(1), manager.wake.notified())
            .await
            .unwrap();
    }

    #[test]
    fn embedding_blob_roundtrip_and_l2_normalize() {
        let mut vec = vec![3.0f32, 4.0];
        l2_normalize(&mut vec);
        assert!((dot_product(&vec, &vec) - 1.0).abs() < 1e-6);

        let encoded = encode_f32_le(&vec);
        let decoded = decode_f32_le(&encoded).expect("valid blob");
        assert_eq!(vec, decoded);
        assert!(decode_f32_le(&[1, 2, 3]).is_none());
        // Different dimensions never produce a bogus dot product.
        assert_eq!(dot_product(&[1.0, 0.0], &[1.0]), 0.0);
    }

    #[test]
    fn content_hash_changes_when_body_changes() {
        let first = content_hash_for_embedding("Title", "Feed", "old body");
        let second = content_hash_for_embedding("Title", "Feed", "new body");
        assert_ne!(first, second);
        assert_eq!(first, content_hash_for_embedding("Title", "Feed", "old body"));
        // A feed rename changes the passage input, so the hash must change too.
        assert_ne!(
            first,
            content_hash_for_embedding("Title", "Renamed Feed", "old body")
        );
        // Only the first 1200 chars are embedded, so later edits don't count.
        let prefix = "x".repeat(1200);
        assert_eq!(
            content_hash_for_embedding("Title", "Feed", &format!("{prefix}old")),
            content_hash_for_embedding("Title", "Feed", &format!("{prefix}new"))
        );
    }

    #[test]
    fn e5_prefixes_are_applied() {
        assert_eq!(build_query_input("  端侧推理 ", true), "query: 端侧推理");
        assert_eq!(build_query_input("redis", false), "redis");
        assert!(build_passage_input("T", "Feed", "body", true).starts_with("passage: "));
        assert_eq!(
            build_passage_input("T", "Feed", "body", false),
            "T — Feed\nbody"
        );
    }
}
