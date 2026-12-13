[简体中文](README.md) | [English](README.en.md)

<div align="center">

<img src="docs/logo.svg" alt="Papr" width="96" height="96" />

# Papr

**A local-first RSS reader, built for reading in the AI era.**

Upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) went dormant after v0.16.1; **this fork keeps actively building on the same baseline** — AI dedup & merge, non-destructive AI triage, automatic topic categorization, hybrid semantic search, daily briefings, a global AI assistant, zero-key Ollama & budget guardrails, a rule engine, native social parsers, a local RSSHub engine, keyless translation, mobile PWA, and one-click export.

<p>
  <img src="https://img.shields.io/badge/Data_Storage-100%25_Local-2ea44f?style=flat&logo=sqlite&logoColor=white" alt="100% Local Data" />
  <img src="https://img.shields.io/badge/AI-Multi--Model-0969da?style=flat&logo=openai&logoColor=white" alt="Multi-Model AI" />
  <img src="https://img.shields.io/badge/Platform-macOS_%7C_Windows_%7C_Linux-6e40c9?style=flat&logo=rust&logoColor=white" alt="All Platforms" />
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg%2bxml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" alt="LINUX DO" /></a>
</p>

<img src="assets/screenshot/aiMerge.png" alt="AI Dedup: smart merge of similar articles" width="880" />

</div>

> [!NOTE]
> **Fork Notice**: This repository is a personal fork of [Papr](https://github.com/l0ng-ai/papr), built on upstream v0.16.1 as a self-hosted, independent alternative to premium features of paid readers such as Folo. You are welcome to use, fork, and adapt it for your own workflow. **This fork is maintained for personal use only — external issues and pull requests are not accepted.** For general bugs or feature suggestions, please head to the upstream repository [l0ng-ai/papr](https://github.com/l0ng-ai/papr).

## What is Papr

Two front-ends sharing **one local SQLite database** — your data never leaves your machine, no account, no cloud:

- **A desktop reader** — fast, native, offline-first (Tauri + Rust + React).
- **The `papr` CLI** — lets AI agents (Claude Code, Codex, …) drive your feeds straight from the shell. [Jump to it ↓](#papr--your-feeds-handed-to-your-agent)

Inherited from upstream, out of the box: feeds & folders (OPML), Smart Views, auto-tagging, full-text extraction, inline AI summary / ask-the-article / digest, an audio player, FreshRSS / Miniflux / Google Reader sync, link-based dedup, a browser extension, and the agent-facing `papr-cli`.

**On top of that baseline, this fork adds the following.**

## Fork Enhancements

The core enhancements over upstream, following the storyline "subscribe → read → AI → multi-device & export" (each item cites its PR as evidence):

### 🧩 1. AI Dedup — Smart Merge of Similar Articles ([#30](https://github.com/AmintaCCCP/papr/pull/30), [#31](https://github.com/AmintaCCCP/papr/pull/31), [#32](https://github.com/AmintaCCCP/papr/pull/32))

- Run a two-stage LLM pipeline (cluster first, merge second) with a configurable candidate limit (`dedup_max_candidates`, 10–1000) that collapses similar unread articles into one lossless long-form piece — no information dropped.
- Browse results in a dedicated **AI Dedup** smart view in the sidebar (with secondary dedup disabled inside it across desktop, web, CLI, and PWA, plus scoped AI assistant context) and step through them with **Prev / Next** navigation on the post-dedup bar.
- Mark the original articles as read automatically once merged, and undo merges per article or revert an entire batch.
- Follow embedded `papr://` citations back to any source article, with the back-stack and scroll position preserved.
- Complement upstream's link-based Smart Dedup with semantic deduplication for "same story, different outlets".

*The hero image above shows this feature.*

### 📰 2. AI Briefing ([#17](https://github.com/AmintaCCCP/papr/pull/17), [#3](https://github.com/AmintaCCCP/papr/pull/3))

- Generate structured briefings for the last **24 hours / 3 days / 7 days**, auto-grouped by topic, with clickable citations back to the source articles.
- Scope each briefing freely: everything, a single feed, or a whole folder; revisit past briefings anytime.
- Hand the entire briefing to the global AI assistant with one click (**Follow up**).
- Get a fully reworked inline AI summary card and a visual prompt editor ([#3](https://github.com/AmintaCCCP/papr/pull/3)), plus **Ask AI** on any text selection in the reader ([#15](https://github.com/AmintaCCCP/papr/pull/15)).

<p align="center">
  <img src="assets/screenshot/aiBriefing.png" alt="AI Briefing" width="840" />
</p>

### 🤖 3. AI Assistant — Global Sidebar ([#17](https://github.com/AmintaCCCP/papr/pull/17))

- Keep a persistent AI sidebar on the right that goes beyond the current article: read-only retrieval tools search across your subscriptions, folders, tags, highlights, and notes.
- Attach context explicitly with `+ Context`: scope exactly what the model can see, by feed / folder / tag.
- Summarize whole timeline batches in one pass.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/copilot.png" alt="Global AI Assistant sidebar" /></td>
    <td width="50%"><img src="assets/screenshot/summaryTimeline.png" alt="Timeline batch summary" /></td>
  </tr>
</table>

### 🎯 4. Non-Destructive AI Triage & Interest Profile ([#36](https://github.com/AmintaCCCP/papr/pull/36))

- Score incoming articles without FOMO: the LLM outputs a 0–10 base score, tags, and a short reason, which Rust combines with your deterministic local interest profile.
- Never auto-delete or auto-mark read: low-score items collapse into a review drawer with one-click **Rescue** and batch mark-read (with 6-second undo).
- Filter the list with `All | Pick | Untriaged | Low` pills, or drive triage from the CLI with `papr triage` and `papr list --triage`.
- Set the number of articles per click in **Settings → AI & Models → AI triage**. The default is 48 and the range is 1–10,000. Repeated clicks queue runs in order. Each run skips articles that already have scores. Automatic runs after refresh respect this limit and process at most 36 unread articles.
- Choose newest, oldest, highest triage score or lowest triage score in the article list. Score sorting uses the final score across all pages. Newer articles win ties, and pending or failed articles come last in either direction. Low scores stay in the review view. Topic lists also support sorting by match strength.
- The list and reader show every score. Normal scores appear in gray. Select **Re-triage article** in the reader to apply the latest settings to one article, even if already read. A failed request preserves the previous score and tags.
- The triage menu breaks down the current scope by unread, read and total. Scored includes low scores. Pending excludes failed attempts, which have a separate count.
- The arrow beside AI triage lets you retry failures or process all unread articles or the entire library. Both library actions ask for confirmation and bypass the per-click limit. Pause and resume as needed. The app saves completed batches, checks the monthly budget before each request and sends up to 12 articles at a time. It uses the routed model’s output limit and retries truncated batches in smaller groups.
- **Include images in triage** is off by default. Enable it only for slots with vision models. The desktop app downloads the first inline image or cover from the image host and sends up to one JPEG thumbnail per article to the selected model, with the longest edge limited to 512 pixels. Cloud charges may increase. If an image is unavailable, the article is scored from text. CLI triage uses text only.

#### Configure triage and interests

Choose a global or folder prompt under **Settings → AI & Models → AI triage** and select **Save triage settings**. Papr supplies the response format. Each folder can use a custom prompt or a preset you select. Renaming a folder preserves its settings. Leave the prompt blank to inherit the nearest parent prompt or the global default. Different prompts run in separate requests. New criteria apply to future requests.

- **Interest weights** range from −3 to +3. Clicking and saving an existing interest pins its weight. Adjusting strength and decay updates previously scored unread articles locally, with a maximum combined adjustment of ±2.5 per article.
- **Semantic matching** checks names and synonyms first. Built-in E5 compares the remaining AI tags with manual interests at a default similarity threshold of 0.92. Write one synonym group per line, such as `二次元 = anime, アニメ`. Names and synonyms work without E5. The profile stays local. The selected model receives any details you write into prompts.
- **Learning sources** have separate switches for stars, tags you add, highlights, rescues and dismissals. Stars and user-applied tags teach Papr about the article’s AI tags. Adding a label also teaches its name. Import existing stars and tags on demand. Repeating the import does not add the same weight twice. Disabling a source preserves past learning. You can pause using learned weights or clear them while keeping manual interests.

### 🗂️ 5. Topics — Automatic Topic Categorization ([#38](https://github.com/AmintaCCCP/papr/pull/38))

- Automatically collect matching articles into sidebar **Topics** with **zero LLM calls** using a local hybrid matcher: muted-tag exclusion, seed-tag intersection (broad tags with ≥10% library DF and ≥5 articles cannot admit alone), literal title fallback when untagged, and relative z-score local vector matching (Loose / Balanced / Strict sensitivity), with live 30-day match preview and pin-to-briefing boost.
- Browse matched articles with evidence/briefing filters and match-reason badges, run **Topic Health Check** (30-day Top 15 contributing tags with broad-seed warnings and one-click mute or promote-to-seed), explore a **14/30-day timeline view** (`T` key) with pinned milestones (`M` key) and AI synthesis, and drag-reorder sidebar topics (with 6-second undo).
- Inspect topics from the CLI via `papr topics` and `papr list --topic`.

### 🔍 6. Hybrid Semantic Search & CJK Trigram FTS5 ([#35](https://github.com/AmintaCCCP/papr/pull/35))

- Search Chinese, Japanese, and Korean content accurately with CJK trigram FTS5 full-text indexing.
- Combine lexical FTS5 with vector similarity via **Hybrid RRF (Reciprocal Rank Fusion)**, powered by the built-in multilingual model (`multilingual-e5-small`, ~135 MB initial download) or Ollama. On Intel Macs and Linux releases built for Ubuntu 22.04, use Ollama for embeddings.
- Index articles automatically in the background and surface a **Related Articles** strip while reading.

### 🎛️ 7. Zero-Key Ollama, Fast/Strong Routing & Budget Guardrails ([#33](https://github.com/AmintaCCCP/papr/pull/33))

- Connect to local loopback Ollama instances with zero API keys (`/api/tags` probe).
- Route AI tasks across **Fast** and **Strong** models by task type so lightweight operations stay snappy and deep synthesis uses your best model.
- Under **Settings → AI & Models**, set the context window (default 65,536 tokens) and maximum output (default 8,192 tokens) separately for each model slot. Match these values to the model’s limits. Papr reduces the output allowance based on estimated input size. A truncated briefing stays visible on the current page and is excluded from history.
- Guard monthly spend with soft warnings, hard blocks (with a one-time **Allow Once** bypass), a token usage ledger with CSV export, and `papr ai status` / `papr ai usage` CLI commands.

### ⚙️ 8. Rule Engine — When / Then Automation ([#12](https://github.com/AmintaCCCP/papr/pull/12), [#13](https://github.com/AmintaCCCP/papr/pull/13))

- Compose rules from AND / OR condition groups across title, author, content, URL, or any field, with full regex support.
- Rewrite text: apply exact replacements to matched titles / summaries / bodies, with backfill over existing articles.
- Trigger open-time actions — auto-translate, auto-summarize, auto full-text, or open the original — the moment a matched article opens.

<p align="center">
  <img src="assets/screenshot/rule.png" alt="When/Then rule engine with open-time actions" width="760" />
</p>

### 📡 9. Built-in Parsers & Fetch Hardening ([#5](https://github.com/AmintaCCCP/papr/pull/5), [#10](https://github.com/AmintaCCCP/papr/pull/10), [#14](https://github.com/AmintaCCCP/papr/pull/14), [#15](https://github.com/AmintaCCCP/papr/pull/15), [#9](https://github.com/AmintaCCCP/papr/pull/9), [#16](https://github.com/AmintaCCCP/papr/pull/16))

- Parse X (Twitter) natively via the official GraphQL API — tweet cards, videos, retweets / quotes, pinned tweets, and full-text X long-form Articles.
- Parse Xiaohongshu (RED) natively — anonymous mode works without cookies; an optional login cookie unlocks full text, image sets, and videos.
- Parse Kuaishou natively over its live GraphQL endpoint, with cookie support and clear risk-control diagnostics.
- Harden fetching: per-site serial requests with jittered pacing, rustls + browser User-Agent + WAF cookie-challenge fallback for the stubborn feeds.

<p align="center">
  <img src="assets/screenshot/scraper.png" alt="Built-in parsers and fetch hardening" width="760" />
</p>

### 🌐 10. Local RSSHub Engine & Route Marketplace ([#6](https://github.com/AmintaCCCP/papr/pull/6), [#7](https://github.com/AmintaCCCP/papr/pull/7), [#8](https://github.com/AmintaCCCP/papr/pull/8), [#19](https://github.com/AmintaCCCP/papr/pull/19))

- The local engine prefers a compatible system Node.js or Bun and installs a private Bun fallback when needed. pnpm, npm or Bun installs RSSHub dependencies in an isolated app directory.
- Browser routes use a verified `CHROMIUM_EXECUTABLE_PATH`, system Chromium / Chrome or compatible Patchright cache. If none works, install Chromium in Settings. Uninstall removes only Papr-managed files.
- Browse an offline marketplace of **4,000+ routes** with search, category filters, pre-filled parameter forms, and one-click test / install / subscribe.
- Configure the npm China mirror out of the box for smooth installs in mainland China.

<p align="center">
  <img src="assets/screenshot/rsshub.png" alt="Local RSSHub engine and route marketplace" width="760" />
</p>

### 🌍 11. Keyless Full-Text Translation ([#4](https://github.com/AmintaCCCP/papr/pull/4), [#2](https://github.com/AmintaCCCP/papr/pull/2), [#9](https://github.com/AmintaCCCP/papr/pull/9))

- Translate through Google's batch endpoint, the Bing / Edge keyless API, or DeepSeek — no API keys required.
- Translate both titles and bodies; enable per-feed auto-translation for hands-free reading.

<p align="center">
  <img src="assets/screenshot/translate.png" alt="Keyless full-text translation" width="760" />
</p>

### 📱 12. Mobile Web + PWA ([#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20), [#31](https://github.com/AmintaCCCP/papr/pull/31))

- Start the LAN web server on your desktop and pair your phone via QR code + token (with persistent token/URL pairing so you don't have to re-pair) — reading and writing straight against the same local database, with no cloud relay.
- Add to the iPhone home screen (PWA) and get a mobile bottom toolbar with safe-area layout: translate, summarize, save, copy link, open in browser (with back-button support), trigger/cancel AI dedup, and export integrations.

<p align="center">
  <img src="assets/screenshot/mobile.png" alt="Mobile web reader and PWA" width="760" />
</p>

### 📤 13. One-Click Export & Integrations ([#1](https://github.com/AmintaCCCP/papr/pull/1), [#31](https://github.com/AmintaCCCP/papr/pull/31))

- Send articles to **Cubox, Readwise Reader, Instapaper, Outline, Readeck, Zotero, and Obsidian** straight from the toolbar, with 24 built-in preset icons or custom image uploads (up to 150 KB).
- Build custom webhooks and URL schemes with full HTTP method support, custom headers, and 8 template variables — optionally attaching the AI summary as the description, generated on demand.

<p align="center">
  <img src="assets/screenshot/integration.png" alt="One-click export and integrations" width="760" />
</p>

### 📥 14. Folo Shared-List Import ([#11](https://github.com/AmintaCCCP/papr/pull/11))

- Import shared Folo lists with one CLI command, `papr folo import <share-link>`, previewing and batch-importing them into a folder.
- Auto-rewrite `rsshub://twitter/user/*` routes to the native X parser so imported feeds just work.

### ✨ 15. UX & Engineering ([#25](https://github.com/AmintaCCCP/papr/pull/25), [#21](https://github.com/AmintaCCCP/papr/pull/21), [#37](https://github.com/AmintaCCCP/papr/pull/37), [#39](https://github.com/AmintaCCCP/papr/pull/39), and the dependency series #22–#24, #26–#29, [#34](https://github.com/AmintaCCCP/papr/pull/34))

- Polish five UX details ([#25](https://github.com/AmintaCCCP/papr/pull/25)): list scroll retention, briefing typography, Folo-style empty states, mobile quick switching, and updates pointed at this repository.
- Speed up and harden CI ([#21](https://github.com/AmintaCCCP/papr/pull/21), [#37](https://github.com/AmintaCCCP/papr/pull/37) parallel macOS builds & runner retries, [#39](https://github.com/AmintaCCCP/papr/pull/39) Vitest virtualizer teardown fix); clear dependency-security debt (#22–#24, #26–#29, [#34](https://github.com/AmintaCCCP/papr/pull/34), incl. rustls 0.23.46, ammonia 4.1.4, cookie 0.18.3).

## Fork vs Upstream

This fork fully inherits every upstream capability; the table below summarizes the key differences:

| Capability | Upstream l0ng-ai/papr | This fork |
| --- | --- | --- |
| Desktop reader, Smart Views, auto-tagging, full-text extraction, audio player, sync, CLI, browser extension | ✅ | ✅ fully inherited |
| Inline AI summary / ask-the-article / digest | ✅ | ✅ plus a reworked summary card ([#3](https://github.com/AmintaCCCP/papr/pull/3)) |
| AI dedup & merge (semantic, LLM) | ❌ (link-based dedup only) | ✅ [#30](https://github.com/AmintaCCCP/papr/pull/30), [#31](https://github.com/AmintaCCCP/papr/pull/31), [#32](https://github.com/AmintaCCCP/papr/pull/32) |
| Non-destructive AI triage & interest profile | ❌ | ✅ [#36](https://github.com/AmintaCCCP/papr/pull/36) |
| Topics — automatic topic categorization (zero-LLM, 14/30-day timeline) | ❌ | ✅ [#38](https://github.com/AmintaCCCP/papr/pull/38) |
| Hybrid semantic search (CJK trigram FTS5 + ONNX/Ollama RRF) | ❌ (basic FTS only) | ✅ [#35](https://github.com/AmintaCCCP/papr/pull/35) |
| Zero-key Ollama, Fast/Strong routing & budget guardrails | ❌ | ✅ [#33](https://github.com/AmintaCCCP/papr/pull/33) |
| AI Briefing page (time windows / scope / topics / history / follow-up) | ⚠️ partial (basic digest) | ✅ [#17](https://github.com/AmintaCCCP/papr/pull/17), [#3](https://github.com/AmintaCCCP/papr/pull/3) |
| Global AI assistant sidebar (cross-library retrieval) | ⚠️ partial (current article only) | ✅ [#17](https://github.com/AmintaCCCP/papr/pull/17) |
| When / Then rule engine + open-time actions | ❌ | ✅ [#12](https://github.com/AmintaCCCP/papr/pull/12), [#13](https://github.com/AmintaCCCP/papr/pull/13) |
| Built-in X / Xiaohongshu / Kuaishou parsers | ❌ | ✅ [#5](https://github.com/AmintaCCCP/papr/pull/5), [#10](https://github.com/AmintaCCCP/papr/pull/10), [#14](https://github.com/AmintaCCCP/papr/pull/14), [#15](https://github.com/AmintaCCCP/papr/pull/15) |
| Local RSSHub engine + route marketplace | ❌ | ✅ [#6](https://github.com/AmintaCCCP/papr/pull/6), [#7](https://github.com/AmintaCCCP/papr/pull/7), [#8](https://github.com/AmintaCCCP/papr/pull/8), [#19](https://github.com/AmintaCCCP/papr/pull/19) |
| Keyless translation + per-feed auto-translate | ⚠️ partial (basic translation, flaky keyless channels) | ✅ [#2](https://github.com/AmintaCCCP/papr/pull/2), [#4](https://github.com/AmintaCCCP/papr/pull/4), [#9](https://github.com/AmintaCCCP/papr/pull/9) |
| LAN mobile web + PWA | ❌ | ✅ [#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20), [#31](https://github.com/AmintaCCCP/papr/pull/31) |
| Export integrations (Cubox / Readwise / … / webhooks) | ❌ | ✅ [#1](https://github.com/AmintaCCCP/papr/pull/1), [#31](https://github.com/AmintaCCCP/papr/pull/31) |
| Folo shared-list import | ❌ | ✅ [#11](https://github.com/AmintaCCCP/papr/pull/11) |

## Install

Official builds are published on this repository's **[Releases](https://github.com/AmintaCCCP/papr/releases)** page:

| Platform | Artifact |
| --- | --- |
| **macOS** | `.dmg` |
| **Windows** | `.msi` |
| **Linux** | `.AppImage` / `.deb` |

> The desktop app ships with built-in auto-update pointed at this repository — install once and future versions arrive automatically.

### Build from source

Prerequisites: Node.js + pnpm and the Rust toolchain (standard Tauri requirements).

```sh
pnpm install            # install frontend dependencies

pnpm tauri dev          # run the desktop app in dev mode
pnpm tauri build        # package the desktop app
```

Linux x86_64 source builds enable the built-in engine by default and require glibc 2.38 or later. On older systems use `pnpm tauri build -- --no-default-features` and `cargo build --release -p papr-cli --no-default-features`. These builds retain keyword search and Ollama indexing.

CLI build and tests:

```sh
cargo build --release -p papr-cli   # build the CLI

pnpm test               # frontend tests
cargo test --workspace  # Rust tests
```

## `papr` — Your Feeds, Handed to Your Agent

This is what makes Papr different. `papr` is a command-line companion built **for autonomous agents** to drive over the shell. Point your agent at it and it can work your feeds with no GUI:

- **Read** — `feeds`, `list` (`--topic`, `--triage`), `topics`, `read`, full-text & hybrid `search`
- **Triage** — `mark` read/star/later, `triage`, `extract` full text, `refresh`
- **Manage** — subscriptions, folders, tags, rules, highlights, OPML, `folo import`, `ai status|usage`
- **Sync** — FreshRSS / Miniflux

Run bare `papr` and it prints your unread dashboard *plus the next useful commands*, so the agent orients with zero manual. Output is [TOON](https://toonformat.dev) — ~40% fewer tokens than JSON — with definitive counts and structured exit codes.

```console
$ papr
unread: 206   starred: 17   later: 0   feeds: 15
articles[10]{id,feed,title,flags,date}:
  3664,V2EX,[Java] 使用 kkRepo 搭建 Maven 私服,unread.star,"2026-06-25"
  ...
help[4]: Run `papr read <id>` to read an article's full text, ...
```

### Hand it to your agent — one line

The bundled **[`papr-rss` skill](skills/papr-rss/SKILL.md)** loads *on demand* when an agent recognizes a feed-related task, so it costs nothing until you use it. Install it with [`skills`](https://github.com/vercel-labs/skills):

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

Want the agent *proactively* aware of your feeds every conversation? `papr setup` wires up an ambient SessionStart hook (Claude Code, Codex, OpenCode).

### Install the CLI

CLI builds are attached to this repository's **[Releases](https://github.com/AmintaCCCP/papr/releases)** page:

| Platform | How |
| --- | --- |
| **macOS / Linux** | Download `papr-<target>.tar.gz`, unzip, drop `papr` on your `PATH` |
| **Windows** | Download `papr-<target>.zip`, unzip, drop `papr.exe` on your `PATH` |
| **Any** | `cargo build --release -p papr-cli` |

> Full command reference, agent setup, and install options → [docs/cli.md](docs/cli.md)

## Enhancement PR Index

<details>
<summary>Expand for the full list of enhancement PRs relative to upstream (v0.16.1 baseline)</summary>

| Area | PRs |
| --- | --- |
| AI reading experience & dedup merge | [#3](https://github.com/AmintaCCCP/papr/pull/3), [#15](https://github.com/AmintaCCCP/papr/pull/15), [#30](https://github.com/AmintaCCCP/papr/pull/30), [#31](https://github.com/AmintaCCCP/papr/pull/31), [#32](https://github.com/AmintaCCCP/papr/pull/32) |
| AI triage, Topics & hybrid search | [#35](https://github.com/AmintaCCCP/papr/pull/35), [#36](https://github.com/AmintaCCCP/papr/pull/36), [#38](https://github.com/AmintaCCCP/papr/pull/38) |
| AI routing, Ollama & budget guardrails | [#33](https://github.com/AmintaCCCP/papr/pull/33) |
| Global AI assistant & briefing | [#17](https://github.com/AmintaCCCP/papr/pull/17) |
| Rule engine | [#12](https://github.com/AmintaCCCP/papr/pull/12), [#13](https://github.com/AmintaCCCP/papr/pull/13) |
| Built-in parsers | [#5](https://github.com/AmintaCCCP/papr/pull/5), [#10](https://github.com/AmintaCCCP/papr/pull/10), [#14](https://github.com/AmintaCCCP/papr/pull/14), [#15](https://github.com/AmintaCCCP/papr/pull/15) |
| Local RSSHub | [#6](https://github.com/AmintaCCCP/papr/pull/6), [#7](https://github.com/AmintaCCCP/papr/pull/7), [#8](https://github.com/AmintaCCCP/papr/pull/8), [#19](https://github.com/AmintaCCCP/papr/pull/19) |
| Fetch & subscription hardening | [#9](https://github.com/AmintaCCCP/papr/pull/9), [#16](https://github.com/AmintaCCCP/papr/pull/16) |
| Translation | [#2](https://github.com/AmintaCCCP/papr/pull/2), [#4](https://github.com/AmintaCCCP/papr/pull/4), [#9](https://github.com/AmintaCCCP/papr/pull/9) |
| Mobile | [#18](https://github.com/AmintaCCCP/papr/pull/18), [#20](https://github.com/AmintaCCCP/papr/pull/20), [#31](https://github.com/AmintaCCCP/papr/pull/31) |
| Export integrations | [#1](https://github.com/AmintaCCCP/papr/pull/1), [#31](https://github.com/AmintaCCCP/papr/pull/31) |
| Folo import | [#11](https://github.com/AmintaCCCP/papr/pull/11) |
| UX polish | [#25](https://github.com/AmintaCCCP/papr/pull/25) |
| CI & dependency security | [#21](https://github.com/AmintaCCCP/papr/pull/21), #22–#24, #26–#29, [#34](https://github.com/AmintaCCCP/papr/pull/34), [#37](https://github.com/AmintaCCCP/papr/pull/37), [#39](https://github.com/AmintaCCCP/papr/pull/39) (rustls 0.23.46, ammonia 4.1.4, cookie 0.18.3, …) |

</details>

## Acknowledgments

This fork is built on upstream [l0ng-ai/papr](https://github.com/l0ng-ai/papr) (MIT), baselined at v0.16.1 — thanks to the upstream author for the excellent foundation.

## License

[MIT](LICENSE)
