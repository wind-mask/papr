//! AI features: cloud LLM streaming for article summaries and RAG Q&A.
//! Provider-agnostic (Anthropic / OpenAI); a local backend can later implement
//! the same `stream_chat` contract.
//!
//! UI-free: token deltas are delivered through a `FnMut(&str) -> bool` sink
//! rather than a Tauri channel, so the desktop app (which wraps the sink to push
//! to its webview) and the agent CLI (which accumulates the full text) share one
//! implementation. The sink returns `false` to ask the stream to stop early —
//! the desktop app maps that to "the user closed the AI panel".

use crate::error::{AppError, AppResult};
use crate::models::{AiTier, AiTokenLimits, OllamaModelInfo};
use reqwest::{Client, Response};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

/// A token-delta sink. Returns `true` to keep streaming, `false` to stop early
/// (e.g. the consumer went away). Used in place of a UI channel.
///
/// `Send` is required so the streaming future stays `Send` — Tauri's async
/// command runtime (and any multi-threaded executor) demands it.
pub type DeltaSink<'a> = dyn FnMut(&str) -> bool + Send + 'a;

/// Map a non-success HTTP response to an `AppError` naming the service and
/// carrying the response body; returns the response unchanged on success.
/// When `cancel` is given, a user cancellation interrupts a slow error-body
/// read instead of waiting it out (the plain error is returned either way).
async fn ensure_success(
    resp: Response,
    service: &str,
    cancel: Option<&CancelSignal>,
) -> AppResult<Response> {
    if resp.status().is_success() {
        return Ok(resp);
    }
    let status = resp.status();
    let detail = if let Some(sig) = cancel {
        tokio::select! {
            biased;
            _ = sig.cancelled() => String::new(),
            text = resp.text() => text.unwrap_or_default(),
        }
    } else {
        resp.text().await.unwrap_or_default()
    };
    Err(AppError::other(format!(
        "{service} error {status}: {detail}"
    )))
}

/// Per-request cap for AI streaming. The shared HTTP client carries the
/// feed-fetch timeout (~30s), which would truncate a long generation — so AI
/// requests override it with a generous bound.
const AI_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

/// Short article summaries have a smaller budget than briefings and chats.
pub const MAX_TOKENS: u32 = 1024;

/// Output token cap for one translation batch. A batch's translated HTML tracks
/// its input length (tags are echoed too), so it needs far more room than a
/// summary. Paired with [`TRANSLATE_CHUNK_BUDGET`] so a batch fits under it.
pub const TRANSLATE_MAX_TOKENS: u32 = 4096;

/// Compact article importance scores (separate from AI triage).
pub const RATING_MAX_TOKENS: u32 = 2048;

/// Output token cap for Stage 1 AI dedup clustering (compact JSON).
pub const DEDUP_CLUSTER_MAX_TOKENS: u32 = 2048;

/// Output token cap for Stage 2 AI dedup long-form synthesis.
pub const DEDUP_MERGE_MAX_TOKENS: u32 = 4096;

/// Input character budget for one translation batch, used by
/// `translate::chunk_blocks`. Chosen alongside [`TRANSLATE_MAX_TOKENS`] so the
/// translated output of a full batch stays under the output cap.
pub const TRANSLATE_CHUNK_BUDGET: usize = 3000;

/// Hard cap on the SSE line buffer. A well-behaved provider delimits every
/// event with a newline, so the buffer never holds more than a single frame.
/// A misbehaving or non-SSE endpoint (the base URL can point at any
/// OpenAI-compatible server, including a local one) could instead stream bytes
/// with no newline at all — without this cap that response would accumulate in
/// memory unbounded. 8 MiB is far larger than any genuine SSE frame while
/// still stopping a runaway stream, mirroring `fetch::MAX_BODY_BYTES`.
const MAX_SSE_BUFFER: usize = 8 * 1024 * 1024;

/// Token-level events streamed to the frontend over an `ipc::Channel`.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "type", content = "data")]
pub enum AiEvent {
    Delta(String),
    ToolCall {
        id: String,
        name: String,
        args: String,
    },
    ToolResult {
        id: String,
        name: String,
        summary: String,
    },
    Done,
    Error(String),
}

/// JSON-schema definition of a read-only tool offered to the LLM.
#[derive(Debug, Clone)]
pub struct ToolDef {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
}

/// Wakeable cancellation signal for in-flight AI network requests and SSE reads.
pub struct CancelSignal {
    cancelled: std::sync::atomic::AtomicBool,
    notify: tokio::sync::Notify,
}

impl Default for CancelSignal {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelSignal {
    pub fn new() -> Self {
        Self {
            cancelled: std::sync::atomic::AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    pub fn cancel(&self) {
        self.cancelled
            .store(true, std::sync::atomic::Ordering::Release);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::Acquire)
    }

    pub async fn cancelled(&self) {
        let notified = self.notify.notified();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

/// Returns true when an HTTP error from a provider specifically indicates that
/// the endpoint rejected `tools` / function calling (HTTP 400 or 422 mentioning
/// tools/functions, never auth errors like 401/403).
pub fn is_tool_unsupported_error(err: &AppError) -> bool {
    let msg = err.to_string().to_lowercase();
    let is_bad_request = msg.starts_with("ai api error 400") || msg.starts_with("ai api error 422");
    is_bad_request
        && (msg.contains("tool") || msg.contains("function") || msg.contains("unsupported"))
}

/// One tool invocation emitted by the LLM during a streamed turn.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRequest {
    pub id: String,
    pub name: String,
    pub arguments: Value,
    /// Set when the model emitted malformed or non-object JSON arguments,
    /// so the caller returns a tool error instead of running with `{}`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args_error: Option<String>,
}

/// Multi-turn conversation message supporting tool calls and tool results.
#[derive(Debug, Clone)]
pub enum ConversationMessage {
    User(String),
    Assistant {
        text: String,
        tool_calls: Vec<ToolCallRequest>,
    },
    ToolResult {
        tool_call_id: String,
        name: String,
        content: String,
    },
}

/// Token accounting for one AI call. When the provider reports usage over SSE
/// this carries the exact numbers; otherwise [`estimate_tokens`] fills them in
/// and `is_estimated` is set.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub is_estimated: bool,
}

/// Result of one streamed model turn (text + any requested tool calls).
pub struct TurnOutcome {
    pub text: String,
    pub tool_calls: Vec<ToolCallRequest>,
    pub completed: bool,
    pub truncated: bool,
    pub usage: TokenUsage,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Anthropic,
    OpenAi,
    /// DeepSeek exposes an OpenAI-compatible API (same `/chat/completions`
    /// endpoint, request body and SSE shape), so it reuses the OpenAI request
    /// and parsing paths; only the default base URL and model differ.
    DeepSeek,
    /// A local Ollama (or any OpenAI-compatible local server). No API key is
    /// required; the default base URL is the loopback endpoint. Requests reuse
    /// the OpenAI path; only the defaults and zero-cost classification differ.
    Ollama,
}

/// A resolved `Provider` for callers that only hold the settings string (the
/// CLI, the test command). Unknown values fall back to Anthropic, matching
/// [`AiConfig::new`]'s long-standing behaviour.
pub fn provider_from_str(s: &str) -> Provider {
    match s {
        "openai" => Provider::OpenAi,
        "deepseek" => Provider::DeepSeek,
        "ollama" => Provider::Ollama,
        _ => Provider::Anthropic,
    }
}

impl AiTokenLimits {
    pub fn validate(self) -> AppResult<()> {
        if self.max_output_tokens == 0 || self.max_output_tokens >= self.context_tokens {
            return Err(AppError::code("aiInvalidTokenLimits"));
        }
        Ok(())
    }

    pub fn from_settings(conn: &rusqlite::Connection, prefix: &str) -> Self {
        let defaults = Self::default();
        let limits = Self {
            context_tokens: crate::db::setting_parsed(
                conn,
                &format!("{prefix}ai_context_tokens"),
                defaults.context_tokens,
            ),
            max_output_tokens: crate::db::setting_parsed(
                conn,
                &format!("{prefix}ai_max_output_tokens"),
                defaults.max_output_tokens,
            ),
        };
        if limits.validate().is_ok() {
            limits
        } else {
            defaults
        }
    }

    /// Estimate the complete wire input, including tool definitions, history
    /// and tool results. Leave room for provider-specific message framing.
    /// Never slice a JSON payload or drop the user's question to make it fit.
    fn apply(self, body: &mut Value, task_max: u32) -> AppResult<()> {
        self.apply_with_images(body, task_max, 0)
    }

    fn apply_with_images(self, body: &mut Value, task_max: u32, count: usize) -> AppResult<()> {
        self.validate()?;
        let input = estimate_tokens(&body.to_string()) + 64 + IMAGE_TOKENS * count as u64;
        let remaining = u64::from(self.context_tokens).saturating_sub(input);
        let output = task_max.min(self.max_output_tokens).min(remaining as u32);
        if output == 0 {
            return Err(AppError::code("aiContextExceeded"));
        }
        body["max_tokens"] = json!(output);
        Ok(())
    }
}

/// Resolved AI configuration read from the settings table.
///
/// `Clone` (deliberately NOT `Debug` — it carries the API key, which must
/// never leak into a log line): the AI-dedup Stage 2 clones it into each
/// concurrent `JoinSet` task (`Arc<AiConfig>` shares it without cloning the
/// key itself, but a cheap `Clone` keeps callers flexible).
#[derive(Clone)]
pub struct AiConfig {
    provider: Provider,
    api_key: String,
    model: String,
    /// API root, without a trailing slash — the per-provider request path
    /// (`/messages`, `/chat/completions`) is appended to it. Defaults to the
    /// official endpoint; an override points at any compatible provider
    /// (OpenRouter, Groq, DeepSeek, a local server, …).
    base_url: String,
    /// True when the call targets a local model (Ollama, or any loopback
    /// OpenAI-compatible server): always free, never subject to the cloud
    /// budget cap, and sent without an auth header when the key is empty.
    is_local: bool,
    /// Which configured slot this config came from. The ledger records it so
    /// the panel can show Fast/Strong spend separately.
    tier: AiTier,
    pub limits: AiTokenLimits,
}

impl AiConfig {
    /// Build a config from raw settings, applying per-provider defaults.
    pub fn new(
        provider: Option<String>,
        api_key: Option<String>,
        model: Option<String>,
        base_url: Option<String>,
    ) -> AppResult<Self> {
        Self::new_for_tier(provider, api_key, model, base_url, AiTier::Strong)
    }

    /// Build a config tagged with its routing slot. Same normalisation as
    /// [`AiConfig::new`], plus the tier the usage ledger records.
    pub fn new_for_tier(
        provider: Option<String>,
        api_key: Option<String>,
        model: Option<String>,
        base_url: Option<String>,
        tier: AiTier,
    ) -> AppResult<Self> {
        let provider = provider_from_str(provider.as_deref().unwrap_or(""));
        // Trim the base URL first: whether the endpoint counts as local depends
        // on the final (post-default) URL, so normalise before classifying.
        let base_url = base_url
            .map(|u| u.trim().trim_end_matches('/').to_string())
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| provider.default_base_url().to_string());
        // Locality is a property of the endpoint, not the provider: an Ollama
        // pointed at a remote gateway is a network call like any other and must
        // keep its key and count against the cloud budget. The default Ollama
        // URL is loopback, so a plain `provider = ollama` stays zero-key.
        let is_local = Self::is_loopback_url(&base_url);

        // Trim the key: it lands verbatim in an auth header (`x-api-key` /
        // `Authorization`). A pasted key routinely carries a trailing newline
        // or space from the clipboard — left in, that either trips reqwest's
        // header-value validation or earns a 401 from the provider. Trim like
        // `base_url` already does so the stored value is normalised at the one
        // chokepoint, independent of any frontend trimming.
        //
        // A local endpoint (Ollama, or a loopback OpenAI-compatible server)
        // legitimately has no key — accept an empty string there and send no
        // auth header. Any remote endpoint still requires one.
        let api_key = api_key.map(|k| k.trim().to_string()).unwrap_or_default();
        if api_key.is_empty() && !is_local {
            return Err(AppError::code("noAiKey"));
        }
        // Likewise trim the model name — it is JSON-serialised into the
        // request body, and a stray space/newline yields a "model not found".
        let model = model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| match provider {
                Provider::Anthropic => "claude-sonnet-4-6".to_string(),
                Provider::OpenAi => "gpt-4.1-mini".to_string(),
                Provider::DeepSeek => "deepseek-chat".to_string(),
                Provider::Ollama => "qwen2.5:7b".to_string(),
            });
        Ok(AiConfig {
            provider,
            api_key,
            model,
            base_url,
            is_local,
            tier,
            limits: AiTokenLimits::default(),
        })
    }

    /// The resolved model name (after defaults/trimming). The API key is never
    /// exposed.
    pub fn model(&self) -> &str {
        &self.model
    }

    /// The stored provider identifier (`anthropic` / `openai` / `deepseek` /
    /// `ollama`), safe to log and persist.
    pub fn provider_str(&self) -> &'static str {
        match self.provider {
            Provider::Anthropic => "anthropic",
            Provider::OpenAi => "openai",
            Provider::DeepSeek => "deepseek",
            Provider::Ollama => "ollama",
        }
    }

    /// Whether this config targets a free local model.
    pub fn is_local(&self) -> bool {
        self.is_local
    }

    /// The routing slot this config was resolved for.
    pub fn tier(&self) -> AiTier {
        self.tier
    }

    /// True when `url` points at the loopback interface (`localhost`,
    /// `127.0.0.1`, `::1`) — the only place an empty API key is tolerated for a
    /// non-Ollama provider. A malformed URL is not loopback.
    ///
    /// `Url::host_str()` returns the serialized host, and an IPv6 literal keeps
    /// its brackets (`"[::1]"`), so both spellings are matched.
    pub fn is_loopback_url(url: &str) -> bool {
        let Ok(parsed) = url::Url::parse(url.trim()) else {
            return false;
        };
        matches!(
            parsed.host_str(),
            Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
        )
    }
}

impl Provider {
    /// The official API root for this provider, used when the user has not
    /// set a custom base URL.
    fn default_base_url(self) -> &'static str {
        match self {
            Provider::Anthropic => "https://api.anthropic.com/v1",
            Provider::OpenAi => "https://api.openai.com/v1",
            // DeepSeek serves the OpenAI-compatible API at this root; our code
            // appends `/chat/completions`.
            Provider::DeepSeek => "https://api.deepseek.com",
            // Ollama's OpenAI-compatible surface lives under `/v1`.
            Provider::Ollama => "http://127.0.0.1:11434/v1",
        }
    }

    /// Whether this provider speaks the Anthropic or the OpenAI wire format
    /// (request body, endpoint path, and SSE shape). DeepSeek and Ollama are
    /// OpenAI-compatible, so they share OpenAI's request and parsing paths.
    fn is_openai_compatible(self) -> bool {
        matches!(
            self,
            Provider::OpenAi | Provider::DeepSeek | Provider::Ollama
        )
    }
}

/// Ensure a base URL ends in `/v1` for a `chat/completions` request. Ollama's
/// OpenAI surface lives under `/v1`, and users routinely paste the bare root
/// (`http://127.0.0.1:11434`). Non-Ollama URLs are returned untouched.
fn openai_chat_base(cfg: &AiConfig) -> String {
    let base = cfg.base_url.as_str();
    if cfg.provider == Provider::Ollama && !base.ends_with("/v1") {
        format!("{base}/v1")
    } else {
        base.to_string()
    }
}

/// The result of a streamed chat completion.
pub struct ChatOutcome {
    /// The accumulated response text.
    pub text: String,
    /// Whether the stream ran to completion. `false` when the frontend dropped
    /// the channel mid-stream (the user closed the AI panel) — the text is then
    /// a truncated fragment that callers must not persist as a finished result.
    pub completed: bool,
    /// Input/output token counts, reported by the provider or estimated.
    pub usage: TokenUsage,
}

/// Stream a single-turn chat completion, forwarding each token to `sink`.
/// Returns the accumulated response text and whether the stream completed.
///
/// Unlike the old Tauri-channel version, this does NOT emit terminal
/// done/error signals — the caller decides how to surface completion (the
/// desktop app sends `AiEvent::Done` / `AiEvent::Error` to its channel after
/// this returns).
pub async fn stream_chat(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
) -> AppResult<ChatOutcome> {
    if cfg.provider.is_openai_compatible() {
        stream_openai(client, cfg, system, user, sink, max_tokens).await
    } else {
        stream_anthropic(client, cfg, system, user, sink, max_tokens).await
    }
}

/// Stream a single-turn chat completion with wakeable cancellation support
/// across both HTTP `.send()` and SSE chunk reads.
pub async fn stream_chat_cancellable(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
    cancel: Option<&CancelSignal>,
) -> AppResult<ChatOutcome> {
    let msgs = [ConversationMessage::User(user.to_string())];
    let outcome = stream_conversation(client, cfg, system, &msgs, &[], false, sink, max_tokens, cancel).await?;
    Ok(ChatOutcome {
        text: outcome.text,
        completed: outcome.completed,
        usage: outcome.usage,
    })
}

/// A downscaled JPEG, paired with the ID of the article it belongs to.
pub struct ArticleImage {
    pub id: i64,
    pub jpeg_base64: String,
}

// Local estimate for a <=512px thumbnail. Provider usage overrides it.
const IMAGE_TOKENS: u64 = 512;

fn prepare_conversation(
    cfg: &AiConfig, body: &mut Value, max_tokens: u32, images: &[ArticleImage],
) -> AppResult<()> {
    // Budget before inserting base64: encoded bytes are not text tokens.
    cfg.limits.apply_with_images(body, max_tokens, images.len())?;
    if images.is_empty() {
        return Ok(());
    }
    let last = body["messages"].as_array_mut().and_then(|msgs| msgs.last_mut())
        .ok_or_else(|| AppError::code("badRequest"))?;
    let mut blocks = vec![json!({"type": "text", "text": last["content"].take()})];
    for image in images {
        blocks.push(json!({"type":"text", "text": format!("Article id {}", image.id)}));
        blocks.push(if cfg.provider.is_openai_compatible() {
            json!({"type":"image_url","image_url":{
                "url": format!("data:image/jpeg;base64,{}", image.jpeg_base64)
            }})
        } else {
            json!({"type":"image","source":{
                "type":"base64","media_type":"image/jpeg","data":image.jpeg_base64
            }})
        });
    }
    last["content"] = Value::Array(blocks);
    Ok(())
}

/// Stream one multi-turn conversation turn, optionally offering read-only tools.
/// When `tools` is non-empty and `allow_tool_calls` is `false`, the `tools`
/// definitions stay in the request (required by Anthropic whenever prior
/// `tool_use`/`tool_result` blocks exist) while `tool_choice` is set to `none`.
#[allow(clippy::too_many_arguments)]
pub async fn stream_conversation(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    messages: &[ConversationMessage],
    tools: &[ToolDef],
    allow_tool_calls: bool,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
    cancel: Option<&CancelSignal>,
) -> AppResult<TurnOutcome> {
    stream_with_images(client, cfg, system, messages, tools, allow_tool_calls,
        sink, max_tokens, cancel, &[]).await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn stream_with_images(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    messages: &[ConversationMessage],
    tools: &[ToolDef],
    allow_tool_calls: bool,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
    cancel: Option<&CancelSignal>,
    images: &[ArticleImage],
) -> AppResult<TurnOutcome> {
    if cfg.provider.is_openai_compatible() {
        stream_openai_conversation(
            client,
            cfg,
            system,
            messages,
            tools,
            allow_tool_calls,
            sink,
            max_tokens,
            cancel,
            images,
        )
        .await
    } else {
        stream_anthropic_conversation(
            client,
            cfg,
            system,
            messages,
            tools,
            allow_tool_calls,
            sink,
            max_tokens,
            cancel,
            images,
        )
        .await
    }
}

async fn send_cancellable(
    req: reqwest::RequestBuilder,
    cancel: Option<&CancelSignal>,
) -> AppResult<Option<Response>> {
    if let Some(sig) = cancel {
        if sig.is_cancelled() {
            return Ok(None);
        }
        tokio::select! {
            biased;
            _ = sig.cancelled() => Ok(None),
            res = req.send() => Ok(Some(res?)),
        }
    } else {
        Ok(Some(req.send().await?))
    }
}

/// POST an OpenAI-compatible streaming request, retrying once without
/// `stream_options` if the server rejects it with HTTP 400 (some third-party
/// gateways and older proxies do not know the field).
async fn post_openai_chat(
    client: &Client,
    url: &str,
    mut body: Value,
    cfg: &AiConfig,
    cancel: Option<&CancelSignal>,
) -> AppResult<Option<Response>> {
    let send = |body: &Value| {
        let mut req = client
            .post(url.to_string())
            .timeout(AI_REQUEST_TIMEOUT)
            .json(body);
        if !cfg.api_key.is_empty() {
            req = req.bearer_auth(&cfg.api_key);
        }
        send_cancellable(req, cancel)
    };
    let Some(resp) = send(&body).await? else {
        return Ok(None);
    };
    if resp.status() == reqwest::StatusCode::BAD_REQUEST && body.get("stream_options").is_some() {
        // Only a rejection that names `stream_options` means the gateway does
        // not know the field. Any other 400 (bad model, context length, auth)
        // must keep its original error instead of being retried and masked.
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if text.to_ascii_lowercase().contains("stream_options") {
            if let Some(obj) = body.as_object_mut() {
                obj.remove("stream_options");
            }
            return send(&body).await;
        }
        // Keep the `ensure_success` prefix: `is_tool_unsupported_error` matches
        // on "AI API error 400/422" to trigger the no-tools retry.
        return Err(AppError::other(format!("AI API error {status}: {text}")));
    }
    Ok(Some(resp))
}

#[allow(clippy::too_many_arguments)]
async fn stream_anthropic_conversation(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    messages: &[ConversationMessage],
    tools: &[ToolDef],
    allow_tool_calls: bool,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
    cancel: Option<&CancelSignal>,
    images: &[ArticleImage],
) -> AppResult<TurnOutcome> {
    let mut wire_msgs: Vec<Value> = Vec::new();
    let mut pending_tool_results: Vec<Value> = Vec::new();

    let flush_tool_results = |wire: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if !pending.is_empty() {
            wire.push(json!({
                "role": "user",
                "content": std::mem::take(pending),
            }));
        }
    };

    for m in messages {
        match m {
            ConversationMessage::User(text) => {
                flush_tool_results(&mut wire_msgs, &mut pending_tool_results);
                if text.trim().is_empty() {
                    continue;
                }
                if let Some(last) = wire_msgs.last_mut() {
                    if last["role"] == "user" && last["content"].is_string() {
                        let prev = last["content"].as_str().unwrap_or("");
                        last["content"] = Value::String(format!("{prev}\n\n{text}"));
                        continue;
                    }
                }
                wire_msgs.push(json!({ "role": "user", "content": text }));
            }
            ConversationMessage::Assistant { text, tool_calls } => {
                flush_tool_results(&mut wire_msgs, &mut pending_tool_results);
                if tool_calls.is_empty() && text.trim().is_empty() {
                    continue;
                }
                if wire_msgs.is_empty() {
                    continue;
                }
                if tool_calls.is_empty() {
                    if let Some(last) = wire_msgs.last_mut() {
                        if last["role"] == "assistant" && last["content"].is_string() {
                            let prev = last["content"].as_str().unwrap_or("");
                            last["content"] = Value::String(format!("{prev}\n\n{text}"));
                            continue;
                        }
                    }
                    wire_msgs.push(json!({ "role": "assistant", "content": text }));
                } else {
                    let mut blocks: Vec<Value> = Vec::new();
                    if !text.is_empty() {
                        blocks.push(json!({ "type": "text", "text": text }));
                    }
                    for tc in tool_calls {
                        let input = if tc.arguments.is_object() {
                            tc.arguments.clone()
                        } else {
                            json!({})
                        };
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": tc.id,
                            "name": tc.name,
                            "input": input,
                        }));
                    }
                    wire_msgs.push(json!({ "role": "assistant", "content": blocks }));
                }
            }
            ConversationMessage::ToolResult {
                tool_call_id,
                content,
                ..
            } => {
                pending_tool_results.push(json!({
                    "type": "tool_result",
                    "tool_use_id": tool_call_id,
                    "content": content,
                }));
            }
        }
    }
    flush_tool_results(&mut wire_msgs, &mut pending_tool_results);

    let mut body = json!({
        "model": cfg.model,
        "system": system,
        "stream": true,
        "messages": wire_msgs,
    });
    if !tools.is_empty() {
        let tool_defs: Vec<Value> = tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": t.input_schema,
                })
            })
            .collect();
        body["tools"] = Value::Array(tool_defs);
        if !allow_tool_calls {
            body["tool_choice"] = json!({ "type": "none" });
        }
    }

    prepare_conversation(cfg, &mut body, max_tokens, images)?;
    let mut req = client
        .post(format!("{}/messages", cfg.base_url))
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .timeout(AI_REQUEST_TIMEOUT)
        .json(&body);
    if !cfg.api_key.is_empty() {
        req = req.header("x-api-key", &cfg.api_key);
    }
    let Some(resp) = send_cancellable(req, cancel).await? else {
        return Ok(TurnOutcome {
            text: String::new(),
            tool_calls: Vec::new(),
            completed: false,
            truncated: false,
            usage: TokenUsage::default(),
        });
    };
    let input_text = conversation_input_text(system, messages, tools);
    consume_sse_turn(resp, sink, Provider::Anthropic, &input_text, images.len(), cancel).await
}

#[allow(clippy::too_many_arguments)]
async fn stream_openai_conversation(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    messages: &[ConversationMessage],
    tools: &[ToolDef],
    allow_tool_calls: bool,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
    cancel: Option<&CancelSignal>,
    images: &[ArticleImage],
) -> AppResult<TurnOutcome> {
    let mut wire_msgs: Vec<Value> = vec![json!({ "role": "system", "content": system })];
    for m in messages {
        match m {
            ConversationMessage::User(text) => {
                wire_msgs.push(json!({ "role": "user", "content": text }));
            }
            ConversationMessage::Assistant { text, tool_calls } => {
                if tool_calls.is_empty() {
                    if text.trim().is_empty() {
                        continue;
                    }
                    wire_msgs.push(json!({ "role": "assistant", "content": text }));
                } else {
                    let tcs: Vec<Value> = tool_calls
                        .iter()
                        .map(|tc| {
                            json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.name,
                                    "arguments": serde_json::to_string(&tc.arguments).unwrap_or_else(|_| "{}".to_string()),
                                }
                            })
                        })
                        .collect();
                    let content_val = if text.is_empty() {
                        Value::Null
                    } else {
                        Value::String(text.clone())
                    };
                    wire_msgs.push(json!({
                        "role": "assistant",
                        "content": content_val,
                        "tool_calls": tcs,
                    }));
                }
            }
            ConversationMessage::ToolResult {
                tool_call_id,
                content,
                ..
            } => {
                wire_msgs.push(json!({
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": content,
                }));
            }
        }
    }

    let mut body = json!({
        "model": cfg.model,
        "stream": true,
        "stream_options": { "include_usage": true },
        "messages": wire_msgs,
    });
    if !tools.is_empty() {
        let tool_defs: Vec<Value> = tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema,
                    }
                })
            })
            .collect();
        body["tools"] = Value::Array(tool_defs);
        if !allow_tool_calls {
            body["tool_choice"] = Value::String("none".to_string());
        }
    }

    prepare_conversation(cfg, &mut body, max_tokens, images)?;
    let url = format!("{}/chat/completions", openai_chat_base(cfg));
    // A local model may legitimately carry no key; sending `Bearer ` (empty)
    // makes some reverse proxies and Ollama reject the request outright.
    let Some(resp) = post_openai_chat(client, &url, body, cfg, cancel).await? else {
        return Ok(TurnOutcome {
            text: String::new(),
            tool_calls: Vec::new(),
            completed: false,
            truncated: false,
            usage: TokenUsage::default(),
        });
    };
    let input_text = conversation_input_text(system, messages, tools);
    consume_sse_turn(resp, sink, Provider::OpenAi, &input_text, images.len(), cancel).await
}

#[derive(Default)]
struct PartialToolCall {
    id: String,
    name: String,
    args_json: String,
}

#[allow(clippy::too_many_arguments)]
fn handle_sse_turn_line(
    line: &str,
    provider: Provider,
    full: &mut String,
    partials: &mut std::collections::BTreeMap<usize, PartialToolCall>,
    saw_end: &mut bool,
    truncated: &mut bool,
    usage: &mut TokenUsage,
    sink: &mut DeltaSink<'_>,
) -> AppResult<LineOutcome> {
    let Some(data) = line.trim().strip_prefix("data:") else {
        return Ok(LineOutcome::Continue);
    };
    let data = data.trim();
    if data.is_empty() {
        return Ok(LineOutcome::Continue);
    }
    if data == "[DONE]" {
        if provider.is_openai_compatible() {
            *saw_end = true;
        }
        return Ok(LineOutcome::Continue);
    }
    let Ok(value) = serde_json::from_str::<Value>(data) else {
        return Ok(LineOutcome::Continue);
    };
    if let Some(msg) = extract_error(&value, provider) {
        return Err(AppError::other(format!("AI stream error: {msg}")));
    }
    // Usage can arrive on any frame; capture it whenever present so the last
    // frame carrying it wins.
    absorb_usage(&value, provider, usage);
    match provider {
        Provider::Anthropic => {
            let ev_type = value["type"].as_str().unwrap_or("");
            if ev_type == "message_stop" {
                *saw_end = true;
            } else if ev_type == "message_delta" {
                // `stop_reason: "max_tokens"` means the reply was cut off by
                // the output cap — the text is a fragment even though the
                // `message_stop` frame follows. Track it so callers can tell
                // a real end from a length-truncated one.
                if value["delta"]["stop_reason"].as_str() == Some("max_tokens") {
                    *truncated = true;
                }
            } else if ev_type == "content_block_start" {
                if value["content_block"]["type"] == "tool_use" {
                    let idx = value["index"].as_u64().unwrap_or(0) as usize;
                    let entry = partials.entry(idx).or_default();
                    if let Some(id) = value["content_block"]["id"].as_str() {
                        entry.id = id.to_string();
                    }
                    if let Some(name) = value["content_block"]["name"].as_str() {
                        entry.name = name.to_string();
                    }
                }
            } else if ev_type == "content_block_delta" {
                let delta_type = value["delta"]["type"].as_str().unwrap_or("");
                if delta_type == "text_delta" {
                    if let Some(text) = value["delta"]["text"].as_str() {
                        full.push_str(text);
                        if !sink(text) {
                            return Ok(LineOutcome::ChannelClosed);
                        }
                    }
                } else if delta_type == "input_json_delta" {
                    if let Some(partial) = value["delta"]["partial_json"].as_str() {
                        let idx = value["index"].as_u64().unwrap_or(0) as usize;
                        partials.entry(idx).or_default().args_json.push_str(partial);
                    }
                }
            }
        }
        Provider::OpenAi | Provider::DeepSeek | Provider::Ollama => {
            if let Some(reason) = value["choices"][0]["finish_reason"].as_str() {
                *saw_end = true;
                // `finish_reason: "length"` = cut off by the output cap; the
                // stream "ends" but the reply is a fragment.
                if reason == "length" {
                    *truncated = true;
                }
            }
            if let Some(text) = value["choices"][0]["delta"]["content"].as_str() {
                if !text.is_empty() {
                    full.push_str(text);
                    if !sink(text) {
                        return Ok(LineOutcome::ChannelClosed);
                    }
                }
            }
            if let Some(tcs) = value["choices"][0]["delta"]["tool_calls"].as_array() {
                for tc in tcs {
                    let idx = tc["index"].as_u64().unwrap_or(0) as usize;
                    let entry = partials.entry(idx).or_default();
                    if let Some(id) = tc["id"].as_str().filter(|s| !s.is_empty()) {
                        entry.id = id.to_string();
                    }
                    if let Some(name) = tc["function"]["name"].as_str().filter(|s| !s.is_empty()) {
                        entry.name.push_str(name);
                    }
                    if let Some(args) = tc["function"]["arguments"].as_str() {
                        entry.args_json.push_str(args);
                    }
                }
            }
        }
    }
    Ok(LineOutcome::Continue)
}

/// Flatten a conversation into one string for the token-estimate fallback.
/// Tool definitions and tool-call arguments are part of the wire payload the
/// provider bills for, so they are counted too, not just prose.
fn conversation_input_text(
    system: &str,
    messages: &[ConversationMessage],
    tools: &[ToolDef],
) -> String {
    let mut out = String::from(system);
    for t in tools {
        out.push('\n');
        out.push_str(t.name);
        out.push_str(t.description);
        out.push_str(&t.input_schema.to_string());
    }
    for m in messages {
        out.push('\n');
        match m {
            ConversationMessage::User(t) => out.push_str(t),
            ConversationMessage::Assistant { text, tool_calls } => {
                out.push_str(text);
                for c in tool_calls {
                    out.push_str(&c.name);
                    out.push_str(&c.arguments.to_string());
                }
            }
            ConversationMessage::ToolResult { content, .. } => out.push_str(content),
        }
    }
    out
}

async fn consume_sse_turn(
    resp: reqwest::Response,
    sink: &mut DeltaSink<'_>,
    provider: Provider,
    input_text: &str,
    image_count: usize,
    cancel: Option<&CancelSignal>,
) -> AppResult<TurnOutcome> {
    let mut resp = ensure_success(resp, "AI API", cancel).await?;
    let mut buf: Vec<u8> = Vec::new();
    let mut full = String::new();
    let mut partials: std::collections::BTreeMap<usize, PartialToolCall> =
        std::collections::BTreeMap::new();
    let mut saw_end = false;
    let mut truncated = false;
    // Unseen until a usage frame reports each counter (see USAGE_UNSEEN).
    let mut usage = TokenUsage {
        input_tokens: USAGE_UNSEEN,
        output_tokens: USAGE_UNSEEN,
        is_estimated: false,
    };

    let settle = |usage: &mut TokenUsage, full: &str| {
        let missing_input = usage.input_tokens == USAGE_UNSEEN;
        finalize_usage(usage, input_text, full);
        if missing_input {
            usage.input_tokens += IMAGE_TOKENS * image_count as u64;
        }
    };
    loop {
        let maybe_chunk = if let Some(sig) = cancel {
            if sig.is_cancelled() {
                settle(&mut usage, &full);
                return Ok(TurnOutcome {
                    text: full,
                    tool_calls: Vec::new(),
                    completed: false,
                    truncated: false,
                    usage,
                });
            }
            tokio::select! {
                biased;
                _ = sig.cancelled() => {
                    // Cancelled before a final usage frame: settle any counters
                    // still unseen so a sentinel never reaches the ledger.
                    settle(&mut usage, &full);
                    return Ok(TurnOutcome {
                        text: full,
                        tool_calls: Vec::new(),
                        completed: false,
                        truncated: false,
                        usage,
                    });
                }
                res = resp.chunk() => res?,
            }
        } else {
            resp.chunk().await?
        };
        let Some(chunk) = maybe_chunk else {
            break;
        };
        buf.extend_from_slice(&chunk);
        if buf.len() > MAX_SSE_BUFFER {
            return Err(AppError::other(
                "AI stream error: response is not server-sent events",
            ));
        }
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let raw: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&raw);
            match handle_sse_turn_line(
                &line,
                provider,
                &mut full,
                &mut partials,
                &mut saw_end,
                &mut truncated,
                &mut usage,
                &mut *sink,
            )? {
                LineOutcome::Continue => {}
                LineOutcome::ChannelClosed => {
                    settle(&mut usage, &full);
                    return Ok(TurnOutcome {
                        text: full,
                        tool_calls: Vec::new(),
                        completed: false,
                        truncated: false,
                        usage,
                    });
                }
            }
        }
    }
    if !buf.is_empty() {
        let line = String::from_utf8_lossy(&buf);
        match handle_sse_turn_line(
            &line,
            provider,
            &mut full,
            &mut partials,
            &mut saw_end,
            &mut truncated,
            &mut usage,
            &mut *sink,
        )? {
            LineOutcome::Continue => {}
            LineOutcome::ChannelClosed => {
                settle(&mut usage, &full);
                return Ok(TurnOutcome {
                    text: full,
                    tool_calls: Vec::new(),
                    completed: false,
                    truncated: false,
                    usage,
                });
            }
        }
    }

    // Protocol-verified completion: Anthropic requires `message_stop`;
    // OpenAI/DeepSeek require `finish_reason` or `[DONE]`. A stop reason of
    // length/max_tokens is NOT a completion — the reply was cut off by the
    // output cap and callers must not persist it as a finished result.
    let completed = saw_end && !truncated && !cancel.is_some_and(CancelSignal::is_cancelled);

    let tool_calls: Vec<ToolCallRequest> = if completed {
        partials
            .into_iter()
            .filter(|(_, p)| !p.name.is_empty())
            .map(|(idx, p)| {
                let trimmed = p.args_json.trim();
                let (arguments, args_error) = if trimmed.is_empty() {
                    (json!({}), None)
                } else {
                    match serde_json::from_str::<Value>(trimmed) {
                        Ok(v) if v.is_object() => (v, None),
                        Ok(_) => (
                            json!({}),
                            Some("Tool arguments must be a JSON object".to_string()),
                        ),
                        Err(e) => (
                            json!({}),
                            Some(format!("Malformed tool arguments JSON: {e}")),
                        ),
                    }
                };
                ToolCallRequest {
                    id: if p.id.is_empty() {
                        format!("call_{idx}")
                    } else {
                        p.id
                    },
                    name: p.name,
                    arguments,
                    args_error,
                }
            })
            .collect()
    } else {
        Vec::new()
    };

    settle(&mut usage, &full);
    Ok(TurnOutcome {
        text: full,
        tool_calls,
        completed,
        truncated,
        usage,
    })
}

/// Run a completion to the end and return its full text WITHOUT forwarding
/// per-token deltas anywhere. Translation and the agent CLI use this when they
/// only want the final string.
pub async fn complete_chat(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    max_tokens: u32,
) -> AppResult<String> {
    Ok(complete_chat_usage(client, cfg, system, user, max_tokens)
        .await?
        .0)
}

/// Like [`complete_chat`], but also returns the token accounting so a caller
/// that keeps the usage ledger (translation) does not have to re-estimate it.
pub async fn complete_chat_usage(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    max_tokens: u32,
) -> AppResult<(String, TokenUsage)> {
    // A sink that discards deltas; `consume_sse` still accumulates the full text.
    let mut discard = |_: &str| true;
    let outcome = if cfg.provider.is_openai_compatible() {
        stream_openai(client, cfg, system, user, &mut discard, max_tokens).await
    } else {
        stream_anthropic(client, cfg, system, user, &mut discard, max_tokens).await
    }?;
    Ok((outcome.text, outcome.usage))
}

/// Run a completion to the end with wakeable cancellation support.
/// Returns `ChatOutcome` so callers can verify `outcome.completed`.
pub async fn complete_chat_cancellable(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    max_tokens: u32,
    cancel: Option<&CancelSignal>,
) -> AppResult<ChatOutcome> {
    let mut sink = |_: &str| !cancel.is_some_and(CancelSignal::is_cancelled);
    stream_chat_cancellable(client, cfg, system, user, &mut sink, max_tokens, cancel).await
}

/// How long a connection test waits before giving up: long enough for a cold
/// provider, short enough that the settings button does not look hung.
const TEST_TIMEOUT: Duration = Duration::from_secs(20);

/// Output cap for the connection test. Only the fact that something came back
/// matters, so this just has to cover a model that ignores the "reply OK"
/// instruction and starts explaining itself.
const TEST_MAX_TOKENS: u32 = 64;

/// The system prompt for the connection test — instruction-shaped so it works
/// with a summarizer-style model and returns in a couple of tokens.
const TEST_SYSTEM: &str = "You are a connectivity check for an RSS reader. Reply with exactly: OK";

/// The user turn of the connection test.
const TEST_PROMPT: &str = "ping";

/// What a successful connection test saw, shaped for the settings UI.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestOutcome {
    /// The requested model, after defaults/trimming. A gateway may route it to
    /// another model; this is not a verified server-reported model identity.
    pub model: String,
    /// The endpoint that answered. Surfacing it makes a wrong Base URL obvious
    /// instead of leaving the user to guess which one was used.
    pub base_url: String,
    /// Wall-clock time for the whole round trip.
    pub latency_ms: u64,
    /// The reply, trimmed and truncated for inline display.
    pub reply: String,
}

/// Verify that the configured provider really answers: one minimal completion
/// through the same path [`stream_chat`] uses — auth header, endpoint, model
/// name, and SSE parsing — so a green result verifies a nonempty response on that path, and a red one carries the provider's own words (rejected key,
/// unknown model, unreachable gateway).
///
/// Costs a handful of tokens.
pub async fn test_connection(client: &Client, cfg: &AiConfig) -> AppResult<TestOutcome> {
    let started = std::time::Instant::now();
    let reply = match tokio::time::timeout(
        TEST_TIMEOUT,
        complete_chat(client, cfg, TEST_SYSTEM, TEST_PROMPT, TEST_MAX_TOKENS),
    )
    .await
    {
        Ok(result) => result?,
        // Without this a silently dropped endpoint (bad Base URL, blackholed
        // gateway, captive portal) would keep the button spinning for the full
        // AI request timeout.
        Err(_) => return Err(AppError::code("aiTestTimeout")),
    };
    if reply.trim().is_empty() {
        return Err(AppError::code("aiTestEmpty"));
    }
    Ok(TestOutcome {
        model: cfg.model.clone(),
        base_url: cfg.base_url.clone(),
        latency_ms: started.elapsed().as_millis() as u64,
        reply: reply.trim().chars().take(160).collect(),
    })
}

async fn stream_anthropic(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
) -> AppResult<ChatOutcome> {
    let mut body = json!({
        "model": cfg.model,
        "system": system,
        "stream": true,
        "messages": [{ "role": "user", "content": user }],
    });
    cfg.limits.apply(&mut body, max_tokens)?;
    let mut req = client
        .post(format!("{}/messages", cfg.base_url))
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .timeout(AI_REQUEST_TIMEOUT)
        .json(&body);
    if !cfg.api_key.is_empty() {
        req = req.header("x-api-key", &cfg.api_key);
    }
    let resp = req.send().await?;
    let input_text = format!("{system}\n{user}");
    consume_sse(resp, sink, Provider::Anthropic, &input_text).await
}

async fn stream_openai(
    client: &Client,
    cfg: &AiConfig,
    system: &str,
    user: &str,
    sink: &mut DeltaSink<'_>,
    max_tokens: u32,
) -> AppResult<ChatOutcome> {
    let mut body = json!({
        "model": cfg.model,
        "stream": true,
        "stream_options": { "include_usage": true },
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user },
        ],
    });
    cfg.limits.apply(&mut body, max_tokens)?;
    let url = format!("{}/chat/completions", openai_chat_base(cfg));
    let Some(resp) = post_openai_chat(client, &url, body, cfg, None).await? else {
        return Ok(ChatOutcome {
            text: String::new(),
            completed: false,
            usage: TokenUsage::default(),
        });
    };
    let input_text = format!("{system}\n{user}");
    consume_sse(resp, sink, Provider::OpenAi, &input_text).await
}

/// Fold a provider usage frame into the running totals. Anthropic splits the
/// numbers across two events (`message_start` carries input tokens,
/// `message_delta` carries output); OpenAI-compatible servers emit a single
/// final chunk with `usage` when `stream_options.include_usage` is honoured.
/// Sentinel for a usage counter the server never reported. Distinct from a
/// reported `0` (a real empty completion), so [`finalize_usage`] estimates
/// only the fields actually missing.
const USAGE_UNSEEN: u64 = u64::MAX;

fn absorb_usage(value: &Value, provider: Provider, usage: &mut TokenUsage) {
    match provider {
        Provider::Anthropic => {
            if let Some(n) = value["message"]["usage"]["input_tokens"].as_u64() {
                usage.input_tokens = n;
            }
            if let Some(n) = value["usage"]["input_tokens"].as_u64() {
                usage.input_tokens = n;
            }
            if let Some(n) = value["usage"]["output_tokens"].as_u64() {
                usage.output_tokens = n;
            }
        }
        Provider::OpenAi | Provider::DeepSeek | Provider::Ollama => {
            if let Some(n) = value["usage"]["prompt_tokens"].as_u64() {
                usage.input_tokens = n;
            }
            if let Some(n) = value["usage"]["completion_tokens"].as_u64() {
                usage.output_tokens = n;
            }
        }
    }
}

/// Deterministic local token estimate used when the provider reports none.
/// ASCII runs at ~4 chars/token, CJK (everything non-ASCII) at ~1.5.
pub fn estimate_tokens(text: &str) -> u64 {
    let mut ascii: u64 = 0;
    let mut non_ascii: u64 = 0;
    for c in text.chars() {
        if c.is_ascii() {
            ascii += 1;
        } else {
            non_ascii += 1;
        }
    }
    let a = (ascii as f64 / 4.0).ceil() as u64;
    let n = (non_ascii as f64 / 1.5).ceil() as u64;
    a + n
}

/// Fill any missing half of `usage` from the texts, flagging it as estimated.
/// Replace any still-unreported counter sentinel with `0`. Guard for callers
/// that record a usage value without running it through [`finalize_usage`]
/// (e.g. a stream cancelled before its first usage frame).
pub fn settle_usage(mut usage: TokenUsage) -> TokenUsage {
    if usage.input_tokens == USAGE_UNSEEN {
        usage.input_tokens = 0;
    }
    if usage.output_tokens == USAGE_UNSEEN {
        usage.output_tokens = 0;
    }
    usage
}

fn finalize_usage(usage: &mut TokenUsage, input_text: &str, output_text: &str) {
    if usage.input_tokens == USAGE_UNSEEN {
        usage.input_tokens = estimate_tokens(input_text);
        usage.is_estimated = true;
    }
    if usage.output_tokens == USAGE_UNSEEN {
        usage.output_tokens = estimate_tokens(output_text);
        usage.is_estimated = true;
    }
}

/// USD price per 1M tokens for a model, as `(input, output)`. Local models are
/// free; unknown cloud models fall back to a mid-range rate.
fn model_rates(model: &str, is_local: bool) -> (f64, f64) {
    if is_local {
        return (0.0, 0.0);
    }
    let m = model.to_ascii_lowercase();
    if m.contains("claude-sonnet-4")
        || m.contains("claude-3-7-sonnet")
        || m.contains("claude-3-5-sonnet")
    {
        (3.0, 15.0)
    } else if m.contains("claude-haiku") {
        (0.8, 4.0)
    } else if m.contains("claude-opus") {
        (15.0, 75.0)
    } else if m.contains("gpt-4o-mini") {
        (0.15, 0.60)
    } else if m.contains("gpt-4.1-mini") {
        (0.40, 1.60)
    } else if m.contains("gpt-4o") {
        (2.50, 10.0)
    } else if m.contains("gpt-4.1") {
        (2.0, 8.0)
    } else if m.contains("deepseek-reasoner") {
        (0.55, 2.19)
    } else if m.contains("deepseek-chat") {
        (0.27, 1.10)
    } else {
        (1.0, 3.0)
    }
}

/// Estimated cost in USD for one call, rounded to 6 decimals.
pub fn estimate_cost_usd(
    model: &str,
    is_local: bool,
    input_tokens: u64,
    output_tokens: u64,
) -> f64 {
    let (in_rate, out_rate) = model_rates(model, is_local);
    let usd = (input_tokens as f64 * in_rate + output_tokens as f64 * out_rate) / 1_000_000.0;
    (usd * 1_000_000.0).round() / 1_000_000.0
}

/// Query a local Ollama server for its installed models. Uses a 3-second
/// timeout and the root of `base_url` (the `/v1` suffix is stripped), so the
/// same setting that drives chat also drives discovery.
pub async fn detect_ollama_models(
    client: &Client,
    base_url: Option<&str>,
    include_embeddings: bool,
) -> AppResult<Vec<OllamaModelInfo>> {
    let raw = base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("http://127.0.0.1:11434");
    let root = raw.trim_end_matches('/').trim_end_matches("/v1");
    let url = format!("{root}/api/tags");
    let resp = tokio::time::timeout(
        Duration::from_secs(3),
        client.get(&url).timeout(Duration::from_secs(3)).send(),
    )
    .await
    .map_err(|_| AppError::other("Ollama did not respond within 3s"))??;
    let status = resp.status();
    if !status.is_success() {
        return Err(AppError::other(format!(
            "Ollama returned HTTP {} for {url}",
            status.as_u16()
        )));
    }
    // Bound the body: a misconfigured URL can return an arbitrarily large page
    // (or stream forever), and the model list is small.
    const MAX_PROBE_BYTES: usize = 8 * 1024 * 1024;
    let mut resp = resp;
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len() + chunk.len() > MAX_PROBE_BYTES {
            return Err(AppError::other(format!(
                "Ollama response from {url} exceeds {MAX_PROBE_BYTES} bytes"
            )));
        }
        buf.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&buf).map_err(|e| {
        AppError::other(format!("Ollama returned invalid JSON from {url}: {e}"))
    })?;
    // HTTP 200 with `{}` is a misconfigured endpoint, not "no models
    // installed": require the `models` array so the UI can tell them apart.
    let Some(models) = value.get("models").and_then(Value::as_array) else {
        return Err(AppError::other(format!(
            "Ollama response from {url} has no models array"
        )));
    };
    let mut out = Vec::new();
    for m in models {
        let name = m["name"].as_str().unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        if !include_embeddings {
            let lower = name.to_ascii_lowercase();
            if lower.starts_with("nomic-embed")
                || lower.starts_with("bge-")
                || lower.starts_with("mxbai-embed")
            {
                continue;
            }
        }
        out.push(OllamaModelInfo {
            name: name.to_string(),
            size_bytes: m["size"].as_u64().unwrap_or(0),
            parameter_size: m["details"]["parameter_size"]
                .as_str()
                .map(str::to_string),
            family: m["details"]["family"].as_str().map(str::to_string),
        });
    }
    Ok(out)
}

/// What to do after handling one SSE line.
#[derive(Debug)]
enum LineOutcome {
    /// Line handled; keep consuming the stream.
    Continue,
    /// The frontend dropped the channel — stop and report the result as
    /// interrupted so the caller does not persist a truncated fragment.
    ChannelClosed,
}

/// Process a single SSE line: pull the `data:` payload, surface any provider
/// error, and forward a text delta to `channel` (appending it to `full`).
fn handle_sse_line(
    line: &str,
    provider: Provider,
    full: &mut String,
    usage: &mut TokenUsage,
    sink: &mut DeltaSink<'_>,
) -> AppResult<LineOutcome> {
    let Some(data) = line.trim().strip_prefix("data:") else {
        return Ok(LineOutcome::Continue);
    };
    let data = data.trim();
    if data.is_empty() || data == "[DONE]" {
        return Ok(LineOutcome::Continue);
    }
    let Ok(value) = serde_json::from_str::<Value>(data) else {
        return Ok(LineOutcome::Continue);
    };
    // Both providers can deliver an error mid-stream after a 200 OK
    // (rate limit, overload, content filter). Surface it instead of
    // ending the generation silently with a truncated summary.
    if let Some(msg) = extract_error(&value, provider) {
        return Err(AppError::other(format!("AI stream error: {msg}")));
    }
    absorb_usage(&value, provider, usage);
    if let Some(text) = extract_delta(&value, provider) {
        full.push_str(&text);
        // The sink returning `false` means the consumer went away (the desktop
        // app's webview channel was dropped when the user closed the AI panel).
        // Stop streaming instead of downloading the rest into a void. The silent
        // path (translation / CLI) uses a sink that always returns `true`.
        if !sink(&text) {
            log::debug!("AI stream sink closed; aborting early");
            return Ok(LineOutcome::ChannelClosed);
        }
    }
    Ok(LineOutcome::Continue)
}

/// Drive the Server-Sent-Events response, extracting text deltas per provider.
async fn consume_sse(
    resp: reqwest::Response,
    sink: &mut DeltaSink<'_>,
    provider: Provider,
    input_text: &str,
) -> AppResult<ChatOutcome> {
    let mut resp = ensure_success(resp, "AI API", None).await?;

    let mut buf: Vec<u8> = Vec::new();
    let mut full = String::new();
    // Unseen until a usage frame reports each counter (see USAGE_UNSEEN).
    let mut usage = TokenUsage {
        input_tokens: USAGE_UNSEEN,
        output_tokens: USAGE_UNSEEN,
        is_estimated: false,
    };

    while let Some(chunk) = resp.chunk().await? {
        buf.extend_from_slice(&chunk);
        // Guard against a provider that never delimits its frames: a buffer
        // this large is not a genuine SSE event, so fail instead of growing
        // memory without bound.
        if buf.len() > MAX_SSE_BUFFER {
            return Err(AppError::other(
                "AI stream error: response is not server-sent events",
            ));
        }
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let raw: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&raw);
            match handle_sse_line(&line, provider, &mut full, &mut usage, &mut *sink)? {
                LineOutcome::Continue => {}
                LineOutcome::ChannelClosed => {
                    finalize_usage(&mut usage, input_text, &full);
                    return Ok(ChatOutcome {
                        text: full,
                        completed: false,
                        usage,
                    });
                }
            }
        }
    }
    // The stream ended. A standards-compliant provider newline-terminates
    // every frame, but a custom OpenAI-compatible endpoint (a local LLM
    // server, which the base-URL override explicitly allows) may close the
    // connection right after the final `data:` line with no trailing newline.
    // Without this, that last frame — carrying the closing token(s) of the
    // response — would be left unprocessed in `buf` and silently dropped.
    if !buf.is_empty() {
        let line = String::from_utf8_lossy(&buf);
        match handle_sse_line(&line, provider, &mut full, &mut usage, &mut *sink)? {
            LineOutcome::Continue => {}
            LineOutcome::ChannelClosed => {
                finalize_usage(&mut usage, input_text, &full);
                return Ok(ChatOutcome {
                    text: full,
                    completed: false,
                    usage,
                });
            }
        }
    }
    finalize_usage(&mut usage, input_text, &full);
    Ok(ChatOutcome {
        text: full,
        completed: true,
        usage,
    })
}

/// Detect a provider error object carried inside an SSE data frame.
///
/// For the OpenAI-compatible path the error must be a non-null object: many
/// compatible servers (OpenRouter and others) include a literal `"error": null`
/// alongside `choices` in their *successful* chunks. Treating that as a fault
/// would abort an otherwise-fine generation with a bogus "stream error".
fn extract_error(v: &Value, provider: Provider) -> Option<String> {
    let err = match provider {
        Provider::Anthropic => (v["type"] == "error").then(|| &v["error"]),
        // DeepSeek / Ollama are OpenAI-compatible; in practice they reach
        // this function tagged as `OpenAi` (see `stream_openai`), but handle
        // them identically so the match stays exhaustive.
        Provider::OpenAi | Provider::DeepSeek | Provider::Ollama => {
            v.get("error").filter(|e| e.is_object())
        }
    }?;
    Some(
        err["message"]
            .as_str()
            .filter(|m| !m.is_empty())
            .unwrap_or("stream error")
            .to_string(),
    )
}

fn extract_delta(v: &Value, provider: Provider) -> Option<String> {
    match provider {
        Provider::Anthropic => {
            if v["type"] == "content_block_delta" {
                v["delta"]["text"].as_str().map(String::from)
            } else {
                None
            }
        }
        // DeepSeek / Ollama share the OpenAI SSE shape; see `extract_error`.
        Provider::OpenAi | Provider::DeepSeek | Provider::Ollama => v["choices"][0]["delta"]
            ["content"]
            .as_str()
            .map(String::from),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        estimate_cost_usd, estimate_tokens, extract_delta, extract_error, finalize_usage,
        handle_sse_turn_line, settle_usage, Provider, TokenUsage, USAGE_UNSEEN,
    };
    use serde_json::json;

    #[test]
    fn sse_turn_stop_reasons_distinguish_completion_from_truncation() {
        let run = |line: &str, provider: Provider| {
            let mut full = String::new();
            let mut partials = Default::default();
            let mut saw_end = false;
            let mut truncated = false;
            let mut usage = TokenUsage::default();
            let mut sink = |_: &str| true;
            handle_sse_turn_line(
                line,
                provider,
                &mut full,
                &mut partials,
                &mut saw_end,
                &mut truncated,
                &mut usage,
                &mut sink,
            )
            .unwrap();
            (saw_end, truncated)
        };

        // OpenAI: a normal stop is a completion; "length" is a cut-off.
        let (saw, trunc) = run(
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n",
            Provider::OpenAi,
        );
        assert!(saw && !trunc);
        let (saw, trunc) = run(
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n",
            Provider::OpenAi,
        );
        assert!(saw && trunc, "finish_reason=length must mark truncation");

        // Anthropic: message_stop ends the message, but a max_tokens stop
        // reason in message_delta means the body was cut short.
        let (saw, trunc) = run(
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n",
            Provider::Anthropic,
        );
        assert!(!saw && !trunc);
        let (saw_stop, _) = run(
            "data: {\"type\":\"message_stop\"}\n",
            Provider::Anthropic,
        );
        assert!(saw_stop);
        let (_, trunc) = run(
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"}}\n",
            Provider::Anthropic,
        );
        assert!(trunc, "stop_reason=max_tokens must mark truncation");
    }

    #[test]
    fn openai_null_error_field_is_not_an_error() {
        // OpenRouter and other OpenAI-compatible servers ship `"error": null`
        // inside ordinary successful chunks — it must not abort the stream.
        let chunk = json!({
            "choices": [{ "delta": { "content": "hello" } }],
            "error": null,
        });
        assert_eq!(extract_error(&chunk, Provider::OpenAi), None);
        assert_eq!(
            extract_delta(&chunk, Provider::OpenAi).as_deref(),
            Some("hello")
        );
    }

    #[test]
    fn openai_real_error_object_is_surfaced() {
        let chunk = json!({ "error": { "message": "rate limit exceeded" } });
        assert_eq!(
            extract_error(&chunk, Provider::OpenAi).as_deref(),
            Some("rate limit exceeded")
        );
    }

    #[test]
    fn openai_error_object_without_message_falls_back() {
        let chunk = json!({ "error": { "code": 500 } });
        assert_eq!(
            extract_error(&chunk, Provider::OpenAi).as_deref(),
            Some("stream error")
        );
    }

    #[test]
    fn openai_plain_delta_chunk_has_no_error() {
        let chunk = json!({ "choices": [{ "delta": { "content": "x" } }] });
        assert_eq!(extract_error(&chunk, Provider::OpenAi), None);
    }

    #[test]
    fn anthropic_error_event_is_surfaced() {
        let chunk = json!({ "type": "error", "error": { "message": "overloaded" } });
        assert_eq!(
            extract_error(&chunk, Provider::Anthropic).as_deref(),
            Some("overloaded")
        );
    }

    #[test]
    fn anthropic_content_delta_is_not_an_error() {
        let chunk = json!({
            "type": "content_block_delta",
            "delta": { "type": "text_delta", "text": "world" },
        });
        assert_eq!(extract_error(&chunk, Provider::Anthropic), None);
        assert_eq!(
            extract_delta(&chunk, Provider::Anthropic).as_deref(),
            Some("world")
        );
    }

    // --- handle_sse_line: per-line parsing, including the final unterminated
    //     frame a non-compliant endpoint may close the stream on. ---

    use super::{handle_sse_line, LineOutcome};

    /// A recording delta sink standing in for the desktop app's webview channel
    /// — lets the line parser be exercised without any UI.
    fn recording_sink(buf: &mut Vec<String>) -> impl FnMut(&str) -> bool + '_ {
        move |s: &str| {
            buf.push(s.to_string());
            true
        }
    }

    #[test]
    fn sse_line_forwards_a_delta() {
        let mut got = Vec::new();
        let mut full = String::new();
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n";
        let mut usage = TokenUsage::default();
        let out = handle_sse_line(
            line,
            Provider::OpenAi,
            &mut full,
            &mut usage,
            &mut recording_sink(&mut got),
        )
        .unwrap();
        assert!(matches!(out, LineOutcome::Continue));
        assert_eq!(full, "hi");
        assert_eq!(got, vec!["hi"]);
    }

    #[test]
    fn sse_line_ignores_non_data_and_done_lines() {
        let mut got = Vec::new();
        let mut full = String::new();
        for line in [": keep-alive comment\n", "data: [DONE]\n", "\n"] {
            let mut usage = TokenUsage::default();
            handle_sse_line(
                line,
                Provider::OpenAi,
                &mut full,
                &mut usage,
                &mut recording_sink(&mut got),
            )
            .unwrap();
        }
        assert!(full.is_empty());
        assert!(got.is_empty());
    }

    #[test]
    fn sse_line_surfaces_a_mid_stream_error() {
        let mut full = String::new();
        let mut usage = TokenUsage::default();
        let line = "data: {\"error\":{\"message\":\"rate limited\"}}\n";
        let err = handle_sse_line(
            line,
            Provider::OpenAi,
            &mut full,
            &mut usage,
            &mut |_: &str| true,
        )
        .unwrap_err();
        assert!(err.to_string().contains("rate limited"));
    }

    #[test]
    fn sse_sink_closing_aborts_the_stream() {
        // A sink returning `false` (the consumer went away) must stop the stream.
        let mut full = String::new();
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n";
        let mut usage = TokenUsage::default();
        let out =
            handle_sse_line(line, Provider::OpenAi, &mut full, &mut usage, &mut |_: &str| false)
                .unwrap();
        assert!(matches!(out, LineOutcome::ChannelClosed));
    }

    #[test]
    fn sse_final_frame_without_trailing_newline_is_not_dropped() {
        // A custom OpenAI-compatible endpoint may close the connection right
        // after the last `data:` line with no trailing `\n`. The closing
        // token must still be parsed — `handle_sse_line` is fed the leftover
        // buffer verbatim, exactly as `consume_sse` does after the read loop.
        let mut got = Vec::new();
        let mut full = String::new();
        let last = "data: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}";
        let mut usage = TokenUsage::default();
        handle_sse_line(
            last,
            Provider::OpenAi,
            &mut full,
            &mut usage,
            &mut recording_sink(&mut got),
        )
        .unwrap();
        assert_eq!(full, "!");
        assert_eq!(got, vec!["!"]);
    }

    // --- AiConfig::new: normalising pasted credentials. ---

    use super::AiConfig;

    #[test]
    fn config_trims_whitespace_off_a_pasted_api_key() {
        // A key copied from a webpage commonly carries a trailing newline /
        // spaces; left in, it breaks the auth header.
        let cfg = AiConfig::new(
            Some("openai".into()),
            Some("  sk-abc123\n".into()),
            None,
            None,
        )
        .expect("a key with surrounding whitespace is still a usable key");
        assert_eq!(cfg.api_key, "sk-abc123");
    }

    #[test]
    fn config_trims_whitespace_off_a_pasted_model_name() {
        let cfg = AiConfig::new(
            Some("anthropic".into()),
            Some("sk-key".into()),
            Some(" claude-sonnet-4-6 ".into()),
            None,
        )
        .unwrap();
        assert_eq!(cfg.model, "claude-sonnet-4-6");
    }

    #[test]
    fn config_rejects_a_whitespace_only_api_key() {
        // Trimmed to empty — treated as "no key set", not a usable credential.
        // `AiConfig` deliberately holds no `Debug` impl (it carries a secret),
        // so match the result rather than `unwrap_err`.
        match AiConfig::new(Some("openai".into()), Some("   \n".into()), None, None) {
            Ok(_) => panic!("a whitespace-only key must not be accepted"),
            Err(e) => assert!(e.to_string().contains("noAiKey")),
        }
    }

    #[test]
    fn ollama_accepts_an_empty_key_and_defaults_to_loopback() {
        let cfg = AiConfig::new(Some("ollama".into()), Some("".into()), None, None)
            .expect("a local Ollama server needs no API key");
        assert!(cfg.is_local());
        assert_eq!(cfg.model, "qwen2.5:7b");
        assert_eq!(cfg.base_url, "http://127.0.0.1:11434/v1");
        assert!(cfg.provider.is_openai_compatible());
    }

    #[test]
    fn a_loopback_openai_base_url_allows_an_empty_key() {
        // LM Studio / vLLM and similar local servers are OpenAI-compatible;
        // their loopback base URL is what makes the empty key acceptable.
        let cfg = AiConfig::new(
            Some("openai".into()),
            Some("".into()),
            Some("local-model".into()),
            Some("http://localhost:1234/v1".into()),
        )
        .expect("a loopback OpenAI-compatible endpoint needs no key");
        assert!(cfg.is_local());
        assert_eq!(cfg.base_url, "http://localhost:1234/v1");
    }

    #[test]
    fn an_ipv6_loopback_base_url_allows_an_empty_key() {
        // `Url::host_str()` keeps IPv6 brackets, so `http://[::1]:1234/v1` must
        // still count as loopback (doc §6.2 names `"[::1]"` explicitly).
        for url in [
            "http://[::1]:1234/v1",
            "http://127.0.0.1:1234/v1",
            "http://localhost:1234/v1",
        ] {
            assert!(
                AiConfig::is_loopback_url(url),
                "{url} must be recognised as loopback"
            );
            let cfg = AiConfig::new(
                Some("openai".into()),
                Some("".into()),
                Some("local-model".into()),
                Some(url.into()),
            )
            .unwrap_or_else(|_| panic!("{url} is loopback and needs no key"));
            assert!(cfg.is_local());
        }
        // A non-loopback host is not, and still requires a key.
        assert!(!AiConfig::is_loopback_url("http://192.168.1.9:1234/v1"));
        assert!(!AiConfig::is_loopback_url("not a url"));
    }

    #[test]
    fn a_remote_endpoint_still_rejects_an_empty_key() {
        match AiConfig::new(
            Some("openai".into()),
            Some("".into()),
            None,
            Some("https://api.example.com/v1".into()),
        ) {
            Ok(_) => panic!("a remote endpoint must require a key"),
            Err(e) => assert!(e.to_string().contains("noAiKey")),
        }
    }

    #[test]
    fn a_remote_ollama_endpoint_is_not_local_and_needs_a_key() {
        // Locality follows the endpoint, not the provider name: an Ollama
        // proxied through a remote host is a network call that must be billed
        // and must not accept an empty key.
        match AiConfig::new(
            Some("ollama".into()),
            Some("".into()),
            None,
            Some("https://ollama.example.com/v1".into()),
        ) {
            Ok(_) => panic!("a remote Ollama endpoint must require a key"),
            Err(e) => assert!(e.to_string().contains("noAiKey")),
        }
        let cfg = AiConfig::new(
            Some("ollama".into()),
            Some("sk-remote".into()),
            None,
            Some("https://ollama.example.com/v1".into()),
        )
        .unwrap();
        assert!(!cfg.is_local());
    }

    #[test]
    fn deepseek_provider_uses_its_own_defaults_and_openai_wire_format() {
        // DeepSeek has no model or base URL set, so it must fall back to its
        // own defaults — not OpenAI's — while still speaking the OpenAI wire
        // format (it is OpenAI-compatible).
        let cfg =
            AiConfig::new(Some("deepseek".into()), Some("sk-key".into()), None, None).unwrap();
        assert_eq!(cfg.model, "deepseek-chat");
        assert_eq!(cfg.base_url, "https://api.deepseek.com");
        assert!(cfg.provider.is_openai_compatible());
    }

    #[test]
    fn deepseek_honours_a_custom_base_url() {
        let cfg = AiConfig::new(
            Some("deepseek".into()),
            Some("sk-key".into()),
            Some("deepseek-reasoner".into()),
            Some("https://proxy.example.com/v1/".into()),
        )
        .unwrap();
        assert_eq!(cfg.model, "deepseek-reasoner");
        // Trailing slash trimmed, as for every provider.
        assert_eq!(cfg.base_url, "https://proxy.example.com/v1");
    }

    #[test]
    fn config_falls_back_to_the_default_model_for_a_blank_one() {
        // A whitespace-only model name trims to empty and must yield the
        // provider default, not an empty string in the request body.
        let cfg = AiConfig::new(
            Some("openai".into()),
            Some("sk-key".into()),
            Some("  ".into()),
            None,
        )
        .unwrap();
        assert_eq!(cfg.model, "gpt-4.1-mini");
    }

    async fn connection_fixture(
        body: &'static str,
        status: &'static str,
    ) -> super::AppResult<super::TestOutcome> {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            // Serve every connection until the client stops opening them, and
            // read each request *completely* (headers then body) before
            // answering. The previous version answered after one partial
            // `read` on the first connection only: under parallel test load the
            // response could race the client's still-in-flight request write
            // (hyper reports `Parse(Status)`), and any second connection hit a
            // closed listener. That made this fixture flaky as soon as the suite
            // grew; full-read + serve-until-idle removes both hazards.
            // Non-blocking accept with an idle exit: the request count is not
            // ours to predict, but once the client has stopped connecting for a
            // moment — or never started within the deadline — the fixture ends
            // and `join()` returns.
            listener.set_nonblocking(true).unwrap();
            const IDLE_EXIT: std::time::Duration = std::time::Duration::from_millis(300);
            const START_DEADLINE: std::time::Duration = std::time::Duration::from_secs(10);
            let started = std::time::Instant::now();
            let mut served = 0usize;
            let mut last_accept: Option<std::time::Instant> = None;
            loop {
                let stream = match listener.accept() {
                    Ok(s) => s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        let done = if served == 0 {
                            started.elapsed() > START_DEADLINE
                        } else {
                            last_accept.is_some_and(|t| t.elapsed() > IDLE_EXIT)
                        };
                        if done {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(5));
                        continue;
                    }
                    Err(_) => break,
                };
                served += 1;
                last_accept = Some(std::time::Instant::now());
                let (mut socket, _) = stream;
                socket
                    .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut chunk = [0u8; 4096];
                // Headers first, then exactly `content-length` body bytes.
                let header_end = loop {
                    match socket.read(&mut chunk) {
                        Ok(0) => break None,
                        Ok(n) => {
                            request.extend_from_slice(&chunk[..n]);
                            if let Some(pos) = find_header_end(&request) {
                                break Some(pos);
                            }
                        }
                        Err(_) => break None,
                    }
                };
                let Some(header_end) = header_end else {
                    continue;
                };
                let content_length = parse_content_length(&request[..header_end]);
                while request.len() < header_end + content_length {
                    match socket.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => request.extend_from_slice(&chunk[..n]),
                    }
                }

                let request = String::from_utf8_lossy(&request);
                assert!(
                    request.starts_with("POST /v1/chat/completions "),
                    "{request}"
                );
                assert!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: bearer test-key"),
                    "{request}"
                );
                write!(socket, "HTTP/1.1 {status}\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                socket.flush().ok();
            }
        });
        let cfg = super::AiConfig::new(
            Some("openai".into()),
            Some("test-key".into()),
            Some("test-model".into()),
            Some(format!("http://{address}/v1")),
        )
        .unwrap();
        // A no-proxy client: the default client picks up the OS system proxy
        // (Surge, ClashX, …) and a system proxy will not — or worse,
        // intercepts — the loopback request this fixture serves itself.
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let result = super::test_connection(&client, &cfg).await;
        server.join().unwrap();
        result
    }

    /// Byte offset just past the request's CRLFCRLF header terminator.
    fn find_header_end(buf: &[u8]) -> Option<usize> {
        buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
    }

    /// `Content-Length` of a raw request head (0 when absent/unparsable).
    fn parse_content_length(head: &[u8]) -> usize {
        String::from_utf8_lossy(head)
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())?
            })
            .unwrap_or(0)
    }

    #[tokio::test]
    async fn connection_test_accepts_streamed_text() {
        let result = connection_fixture(
            "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n\n",
            "200 OK",
        )
        .await
        .unwrap();
        assert_eq!(result.reply, "OK");
        assert_eq!(result.model, "test-model");
    }

    #[tokio::test]
    async fn connection_test_rejects_empty_stream() {
        assert!(connection_fixture("data: [DONE]\n\n", "200 OK")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn connection_test_rejects_auth_failure() {
        assert!(connection_fixture(
            "{\"error\":{\"message\":\"invalid key\"}}",
            "401 Unauthorized"
        )
        .await
        .is_err());
    }

    /// Live check against a real provider — the only way to cover the request
    /// path end to end (auth header, endpoint, model, SSE parsing). Ignored by
    /// default because CI has no credentials; run it against a configured
    /// provider with:
    ///
    /// ```text
    /// PAPR_TEST_AI_KEY=sk-… PAPR_TEST_AI_MODEL=deepseek-flash \
    ///   PAPR_TEST_AI_BASE_URL=https://example.invalid/v1 \
    ///   PAPR_TEST_AI_PROVIDER=deepseek \
    ///   cargo test -p papr-core --lib -- --ignored test_connection_live
    /// ```
    #[tokio::test]
    #[ignore = "needs a real provider: set PAPR_TEST_AI_KEY (MODEL / BASE_URL / PROVIDER optional)"]
    async fn test_connection_live_reports_what_it_saw() {
        let key = std::env::var("PAPR_TEST_AI_KEY").expect("PAPR_TEST_AI_KEY");
        let cfg = super::AiConfig::new(
            std::env::var("PAPR_TEST_AI_PROVIDER").ok(),
            Some(key),
            std::env::var("PAPR_TEST_AI_MODEL").ok(),
            std::env::var("PAPR_TEST_AI_BASE_URL").ok(),
        )
        .expect("config from env");
        let client = reqwest::Client::builder().build().expect("http client");
        let outcome = super::test_connection(&client, &cfg)
            .await
            .expect("provider answers");
        assert!(
            !outcome.reply.is_empty(),
            "a provider that answers with nothing is not usable for summaries"
        );
        println!(
            "model={} base_url={} latency={}ms reply={:?}",
            outcome.model, outcome.base_url, outcome.latency_ms, outcome.reply
        );
    }
    #[test]
    fn token_estimator_counts_ascii_and_cjk_deterministically() {
        // 8 ASCII chars → ceil(8/4) = 2 tokens.
        assert_eq!(estimate_tokens("abcdefgh"), 2);
        // Empty input costs nothing.
        assert_eq!(estimate_tokens(""), 0);
        // 3 CJK chars → ceil(3/1.5) = 2 tokens.
        assert_eq!(estimate_tokens("你好吗"), 2);
        // Mixed: 4 ASCII (=1) + 3 CJK (=2) = 3.
        assert_eq!(estimate_tokens("abcd你好吗"), 3);
    }

    #[test]
    fn cost_estimate_uses_model_rates_and_is_zero_for_local() {
        // Local models are free regardless of the model name.
        assert_eq!(estimate_cost_usd("qwen2.5:7b", true, 1_000_000, 1_000_000), 0.0);
        // claude-sonnet-4: $3 in / $15 out per 1M.
        assert_eq!(
            estimate_cost_usd("claude-sonnet-4-20250514", false, 1_000_000, 1_000_000),
            18.0
        );
        // deepseek-chat: $0.27 in / $1.10 out per 1M.
        assert_eq!(
            estimate_cost_usd("deepseek-chat", false, 1_000_000, 1_000_000),
            1.37
        );
        // OpenAI rates are per model family: mini is far cheaper than the
        // flagship, and gpt-4o is not the same price as gpt-4.1.
        assert_eq!(estimate_cost_usd("gpt-4o-mini", false, 1_000_000, 1_000_000), 0.75);
        assert_eq!(estimate_cost_usd("gpt-4o", false, 1_000_000, 1_000_000), 12.5);
        assert_eq!(estimate_cost_usd("gpt-4.1-mini", false, 1_000_000, 1_000_000), 2.0);
        assert_eq!(estimate_cost_usd("gpt-4.1", false, 1_000_000, 1_000_000), 10.0);
        // Unknown cloud model falls back to $1 / $3.
        assert_eq!(estimate_cost_usd("mystery-model", false, 1_000_000, 0), 1.0);
    }

    #[test]
    fn unreported_usage_settles_to_zero_not_a_sentinel() {
        // A stream cancelled before its first usage frame still carries the
        // unseen sentinel; recording it must not store u64::MAX tokens.
        let usage = settle_usage(TokenUsage {
            input_tokens: USAGE_UNSEEN,
            output_tokens: USAGE_UNSEEN,
            is_estimated: false,
        });
        assert_eq!(usage.input_tokens, 0);
        assert_eq!(usage.output_tokens, 0);
    }

    #[test]
    fn finalize_estimates_only_the_unreported_counter() {
        // The server reported input 11 and output 0: both are real values, so
        // neither is overwritten by an estimate.
        let mut usage = TokenUsage {
            input_tokens: 11,
            output_tokens: 0,
            is_estimated: false,
        };
        finalize_usage(&mut usage, "a prompt", "");
        assert_eq!(usage.input_tokens, 11);
        assert_eq!(usage.output_tokens, 0);
        assert!(!usage.is_estimated);

        // Output missing: estimate it, keep the reported input.
        let mut usage = TokenUsage {
            input_tokens: 11,
            output_tokens: USAGE_UNSEEN,
            is_estimated: false,
        };
        finalize_usage(&mut usage, "", "hello world");
        assert_eq!(usage.input_tokens, 11);
        assert!(usage.output_tokens > 0);
        assert!(usage.is_estimated);
    }

    #[test]
    fn sse_usage_frames_are_captured_per_provider() {
        let run = |line: &str, provider: Provider| {
            let mut full = String::new();
            let mut partials = Default::default();
            let mut saw_end = false;
            let mut truncated = false;
            let mut usage = TokenUsage::default();
            let mut sink = |_: &str| true;
            handle_sse_turn_line(
                line,
                provider,
                &mut full,
                &mut partials,
                &mut saw_end,
                &mut truncated,
                &mut usage,
                &mut sink,
            )
            .unwrap();
            usage
        };
        // OpenAI final usage chunk.
        let u = run(
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":7}}\n",
            Provider::OpenAi,
        );
        assert_eq!((u.input_tokens, u.output_tokens), (11, 7));
        // Anthropic splits across message_start and message_delta; run both.
        let mut full = String::new();
        let mut partials = Default::default();
        let mut saw_end = false;
        let mut truncated = false;
        let mut usage = TokenUsage::default();
        let mut sink = |_: &str| true;
        for line in [
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":20}}}\n",
            "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":9}}\n",
        ] {
            handle_sse_turn_line(
                line,
                Provider::Anthropic,
                &mut full,
                &mut partials,
                &mut saw_end,
                &mut truncated,
                &mut usage,
                &mut sink,
            )
            .unwrap();
        }
        assert_eq!((usage.input_tokens, usage.output_tokens), (20, 9));
    }

    /// Serve `responses` in order on a loopback listener and record each
    /// request. Stops once the client has been idle for a moment after the
    /// first request, so a client that (wrongly) does not retry cannot hang
    /// the test.
    fn serve_sequence(
        responses: Vec<(&'static str, &'static str)>,
    ) -> (
        String,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let requests = std::sync::Arc::clone(&log);
        let server = std::thread::spawn(move || {
            const IDLE_EXIT: std::time::Duration = std::time::Duration::from_millis(500);
            const START_DEADLINE: std::time::Duration = std::time::Duration::from_secs(10);
            let started = std::time::Instant::now();
            let mut served = 0usize;
            let mut last_accept: Option<std::time::Instant> = None;
            loop {
                let socket = match listener.accept() {
                    Ok((s, _)) => s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        let done = match last_accept {
                            Some(t) => t.elapsed() > IDLE_EXIT,
                            None => started.elapsed() > START_DEADLINE,
                        };
                        if done {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(5));
                        continue;
                    }
                    Err(_) => break,
                };
                last_accept = Some(std::time::Instant::now());
                let mut socket = socket;
                socket
                    .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                    .ok();
                let mut request = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    match socket.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            request.extend_from_slice(&chunk[..n]);
                            if let Some(end) = find_header_end(&request) {
                                let len = parse_content_length(&request[..end]);
                                if request.len() >= end + len {
                                    break;
                                }
                            }
                        }
                    }
                }
                requests
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&request).to_string());
                let (status, body) = responses[served.min(responses.len() - 1)];
                write!(
                    socket,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
                socket.flush().ok();
                served += 1;
            }
        });
        (format!("http://{address}"), log, server)
    }

    #[test]
    fn token_limits_preserve_old_slots_and_budget_for_input_and_tools() {
        let slot: crate::models::AiSlotConfig = serde_json::from_value(json!({
            "provider": "deepseek", "apiKey": "", "model": "", "baseUrl": ""
        })).unwrap();
        assert_eq!(slot.limits, super::AiTokenLimits::default());
        let serialized = serde_json::to_value(slot).unwrap();
        assert_eq!(serialized["maxOutputTokens"], 8192);
        assert_eq!(serialized["contextTokens"], 65536);

        let limits = super::AiTokenLimits { context_tokens: 2048, max_output_tokens: 1024 };
        let mut short = json!({"messages": ["hello"]});
        limits.apply(&mut short, 4096).unwrap();
        assert_eq!(short["max_tokens"], 1024);
        let mut small_task = json!({"messages": ["hello"]});
        limits.apply(&mut small_task, 64).unwrap();
        assert_eq!(small_task["max_tokens"], 64);
        let mut long = json!({"messages": ["hello"], "tools": ["中".repeat(2000)]});
        limits.apply(&mut long, 4096).unwrap();
        assert!((1..1024).contains(&long["max_tokens"].as_u64().unwrap()));
        let mut oversized = json!({"messages": ["中".repeat(4000)]});
        assert_eq!(limits.apply(&mut oversized, 4096).unwrap_err().code_str(), "aiContextExceeded");
        assert!(super::AiTokenLimits { max_output_tokens: 0, ..limits }.validate().is_err());
    }

    #[tokio::test]
    async fn triage_sends_labeled_images_only_when_provided_and_uses_slot_limits() {
        let (base, log, server) = serve_sequence(vec![
            ("200 OK", "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n"),
            ("200 OK", "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"),
            ("200 OK", "data: {\"type\":\"message_stop\"}\n\n"),
        ]);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let batch = [crate::models::TriageArticleInput {
            folder_id: None,
            id: 23, feed_title: "Sample".into(), title: "Test".into(), snippet: "Body".into(),
        }];
        let images = [super::ArticleImage { id: 23, jpeg_base64: "aaaa".repeat(8192) }];
        for (index, provider) in ["deepseek", "openai", "anthropic"].iter().enumerate() {
            let mut cfg = super::AiConfig::new(Some(provider.to_string()), None, None, Some(base.clone())).unwrap();
            cfg.limits.context_tokens = 6000;
            cfg.limits.max_output_tokens = 4096;
            let turn = crate::triage::request_triage(
                &client, &cfg, &batch, crate::triage::preferences::DEFAULT_PROMPT, if index == 0 { &[] } else { &images }, None,
            ).await.unwrap();
            assert_eq!(turn.truncated, index == 0);
            assert_eq!(turn.completed, index != 0);
            if index != 0 {
                assert!(turn.usage.input_tokens >= super::IMAGE_TOKENS);
            }
        }
        server.join().unwrap();
        let requests = log.lock().unwrap();
        assert_eq!(requests.len(), 3);
        for (index, request) in requests.iter().enumerate() {
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            let body: serde_json::Value = serde_json::from_str(body).unwrap();
            assert_eq!(body["max_tokens"], 4096);
            let content = &body["messages"].as_array().unwrap().last().unwrap()["content"];
            if index == 0 {
                assert!(content.is_string());
            } else {
                assert_eq!(content[1]["text"], "Article id 23");
                if index == 1 {
                    assert!(content[2]["image_url"]["url"].as_str().unwrap().starts_with("data:image/jpeg;base64,"));
                } else {
                    assert_eq!(content[2]["source"]["type"], "base64");
                    assert_eq!(content[2]["source"]["data"], images[0].jpeg_base64);
                }
            }
        }
    }

    #[tokio::test]
    async fn output_limits_reach_both_apis_and_truncation_survives_the_stream() {
        let (base, log, server) = serve_sequence(vec![
            ("200 OK", "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"},\"finish_reason\":\"length\"}]}\n\ndata: [DONE]\n\n"),
            ("200 OK", "data: {\"type\":\"message_stop\"}\n\n"),
        ]);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let cfg = super::AiConfig::new(Some("deepseek".into()), None, None, Some(base.clone())).unwrap();
        let turn = super::stream_conversation(
            &client, &cfg, "system", &[super::ConversationMessage::User("briefing".into())],
            &[], false, &mut |_| true, cfg.limits.max_output_tokens, None,
        ).await.unwrap();
        assert!(turn.truncated && !turn.completed);
        assert_eq!(turn.text, "partial");

        let mut cfg = super::AiConfig::new(Some("anthropic".into()), None, None, Some(base)).unwrap();
        cfg.limits.max_output_tokens = 512;
        super::complete_chat(&client, &cfg, "system", "hello", 2048).await.unwrap();
        server.join().unwrap();
        let requests = log.lock().unwrap();
        for (request, expected) in requests.iter().zip([8192, 512]) {
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            let body: serde_json::Value = serde_json::from_str(body).unwrap();
            assert_eq!(body["max_tokens"], expected);
        }
    }

    #[tokio::test]
    async fn a_400_naming_stream_options_is_retried_without_the_field() {
        let (base, log, server) = serve_sequence(vec![
            (
                "400 Bad Request",
                "{\"error\":\"unknown field stream_options\"}",
            ),
            ("200 OK", "data: [DONE]\n\n"),
        ]);
        let cfg = super::AiConfig::new(
            Some("openai".into()),
            Some("k".into()),
            Some("m".into()),
            Some(format!("{base}/v1")),
        )
        .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let body = json!({
            "model": "m",
            "messages": [],
            "stream": true,
            "stream_options": {"include_usage": true},
        });
        let resp = super::post_openai_chat(
            &client,
            &format!("{base}/v1/chat/completions"),
            body,
            &cfg,
            None,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        server.join().unwrap();

        let reqs = log.lock().unwrap();
        assert_eq!(reqs.len(), 2, "the rejected request must be retried once");
        assert!(reqs[0].contains("\"stream_options\""));
        assert!(
            !reqs[1].contains("stream_options"),
            "the retry must drop stream_options"
        );
    }

    #[tokio::test]
    async fn a_400_for_another_reason_is_not_masked_by_a_retry() {
        let (base, log, server) = serve_sequence(vec![
            ("400 Bad Request", "{\"error\":\"model not found\"}"),
            ("200 OK", "data: [DONE]\n\n"),
        ]);
        let cfg = super::AiConfig::new(
            Some("openai".into()),
            Some("k".into()),
            Some("m".into()),
            Some(format!("{base}/v1")),
        )
        .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let body = json!({"stream": true, "stream_options": {"include_usage": true}});
        let got = super::post_openai_chat(
            &client,
            &format!("{base}/v1/chat/completions"),
            body,
            &cfg,
            None,
        )
        .await;
        assert!(got.is_err(), "a non-stream_options 400 must surface as an error");
        server.join().unwrap();
        assert_eq!(
            log.lock().unwrap().len(),
            1,
            "a different 400 must not be retried"
        );
    }

    #[tokio::test]
    async fn a_cancelled_turn_finalizes_partial_usage_instead_of_zero() {
        let (base, _log, server) = serve_sequence(vec![("200 OK", "data: [DONE]\n\n")]);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let resp = client.get(format!("{base}/x")).send().await.unwrap();
        let sig = super::CancelSignal::new();
        sig.cancel();
        let prompt = "a prompt long enough to estimate a non-zero input";
        let mut sink = |_: &str| true;
        let out = super::consume_sse_turn(
            resp,
            &mut sink,
            Provider::OpenAi,
            prompt,
            0,
            Some(&sig),
        )
        .await
        .unwrap();
        server.join().unwrap();
        assert!(!out.completed);
        assert!(out.usage.is_estimated);
        assert_eq!(out.usage.input_tokens, super::estimate_tokens(prompt));
        assert!(out.usage.input_tokens > 0);
        assert_eq!(out.usage.output_tokens, 0);
    }
}
