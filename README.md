[简体中文](README.md) | [English](README.en.md)

<div align="center">

<img src="docs/logo.svg" alt="Papr" width="96" height="96" />

# Papr

**本地优先的 RSS 阅读器,为 AI 时代的阅读而生。**

上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr) 在 v0.16.1 后停止更新;**本 fork 在同一基线上持续活跃增强**——AI 智能去重合并、关注话题自动归类、无损 AI 分诊、混合语义搜索、每日简报、全局 AI 助手、免 Key Ollama 与预算护栏、规则引擎、社媒解析器、本地 RSSHub、免 Key 翻译、移动端 PWA、一键导出。

<p>
  <img src="https://img.shields.io/badge/数据存储-100%25%20本地优先-success?style=flat&logo=database&logoColor=white" alt="100% 本地优先" />
  <img src="https://img.shields.io/badge/AI-支持多模型-blue?style=flat&logo=openai&logoColor=white" alt="AI 多模型支持" />
  <img src="https://img.shields.io/badge/平台-macOS%20%7C%20Windows%20%7C%20Linux-purple?style=flat&logo=rust&logoColor=white" alt="全平台支持" />
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg%2bxml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" alt="LINUX DO" /></a>
</p>

<img src="assets/screenshot/aiMerge.png" alt="AI Dedup:相似文章智能去重合并" width="880" />

</div>

> [!NOTE]
> **Fork 声明**:本仓库是 [Papr](https://github.com/l0ng-ai/papr) 的个人 fork,基于上游 v0.16.1 构建,定位为 Folo 等付费阅读器高级功能的自托管、独立替代方案。欢迎自由使用、fork 与二次修改。**本 fork 仅供个人维护,不接收外部 Issue 与 PR**——通用 Bug 与功能建议请前往上游仓库 [l0ng-ai/papr](https://github.com/l0ng-ai/papr) 反馈。

## Papr 是什么

一套共享**同一份本地 SQLite 数据库**的双前端架构,数据不出本机,无账号、无云端依赖:

- **桌面阅读器** —— 极速、原生、离线优先(Tauri + Rust + React)。
- **`papr` 命令行** —— 让 Claude Code、Codex 等 AI Agent 直接在终端里驱动你的订阅源。[跳转查看 ↓](#papr--把你的订阅源交给-ai-agent)

继承自上游、开箱即用的能力:订阅源与文件夹(OPML)、Smart Views 智能视图、自动打标、全文提取、内联 AI 摘要 / 问文章 / digest、音频播放器、FreshRSS / Miniflux / Google Reader 同步、按链接去重、浏览器扩展,以及面向 Agent 的 `papr-cli`。

**在此基线之上,本 fork 新增了以下能力。**

## Fork 增强

按「订阅 → 阅读 → AI → 多端与导出」的主线,介绍本 fork 相对上游的核心增强(每项均附对应 PR 佐证):

### 🧩 1. AI Dedup:相似文章智能去重合并([#30](https://github.com/AmintaCCCP/papr/pull/30)、[#31](https://github.com/AmintaCCCP/papr/pull/31)、[#32](https://github.com/AmintaCCCP/papr/pull/32))

- 运行两阶段 LLM 管线(先聚类、后合并),把多篇相似的未读文章合并成一篇无损长文,信息一点不丢。
- 合并完成后原文自动标记已读,未读列表立刻清爽;支持单篇或整批撤销合并,并可配置去重候选上限(`dedup_max_candidates`,10–1000)([#31](https://github.com/AmintaCCCP/papr/pull/31))。
- 长文中的 `papr://` 引用可点击跳回原文,保留返回栈与滚动位置;去重完成条支持「上一篇 / 下一篇」快速切换([#32](https://github.com/AmintaCCCP/papr/pull/32))。
- 侧边栏新增「AI 去重」(`ai_merged`)智能视图,四端统一禁用二次去重并限定该视图下 AI 助手上下文范围([#32](https://github.com/AmintaCCCP/papr/pull/32))。
- 在上游按链接去重(Smart Dedup)之上,补齐「同一事件、不同来源」的语义级去重。

*顶部头图即为本功能的真实界面。*

### 🗂️ 2. 关注话题:自动按话题归类([#38](https://github.com/AmintaCCCP/papr/pull/38))

- 零 LLM 本地混合匹配(屏蔽标签排除 → 种子标签交集,宽泛词不可单独入池 → 无 AI 标签时标题字面回退 → 本地向量相对 Z 值三档截断),自动将命中文章归入对应话题,无需手动挑选;置顶话题在分诊与简报中享 `+1.0` 加权。
- 话题体检:展示近 30 天 Top 15 贡献标签(种子 / 有机 / 疑似噪声)与宽泛种子提示,支持一键屏蔽噪音标签或升为种子并立即本地重算。
- 14 / 30 天脉络时间线:按日分组回顾话题演进(`T` 键切换列表/时间线),支持 `M` 键钉选关键线索里程碑并一键「总结 14 天脉络」直通 AI 对话。
- 侧边栏「关注话题」支持近 30 天实时命中预览、拖拽排序与 6 秒撤销;CLI 同步提供 `papr topics` 与 `papr list --topic`。

### 🎯 3. 无损 AI 信息分诊与兴趣画像([#36](https://github.com/AmintaCCCP/papr/pull/36))

- 防 FOMO 无损分诊:LLM 输出 0–10 基础分、标签与简短理由,Rust 端结合你的阅读兴趣画像确定性地计算最终推荐分。
- 低分文章自动折叠进「低相关待审」抽屉,绝不自动删除或标记已读;支持一键救回(Rescue)与批量标已读(含 6 秒撤销)。
- 文章列表顶部新增 `All | Pick | Untriaged | Low` 过滤胶囊;CLI 支持 `papr triage` 与 `papr list --triage`。
- 在「设置 → AI 与模型 → AI 信息分诊」里设置一次分诊最多篇数（默认 48，范围 1–10,000）。连续点击分诊按钮会依次排队，每轮跳过已分诊文章。刷新后的自动分诊最多处理 36 篇，同时遵守设置的篇数上限。
- 文章列表的排序菜单可选「最新优先」「最旧优先」「分诊高分优先」或「分诊低分优先」。分诊排序使用最终评分，同分时新文章优先，未分诊和失败文章始终排在最后。低分文章仍在「低分待审」中。话题列表还可按话题匹配度排序。
- 列表和阅读页显示所有已评分文章的分数，普通评分为灰色。阅读页的「重新分诊此文」只会按最新设置请求当前文章，已读文章也可使用。调用失败会保留原评分和标签。
- 分诊菜单按未读、已读和合计显示当前范围的总数、已分诊、未分诊和失败篇数。已分诊包含低分待审，失败单独计数。
- 点击分诊旁的下拉箭头可选择「分诊全部未读」「分诊全部文章」或「重试失败」。前两项跨订阅连续处理，确认后不受单次篇数限制。可暂停和继续，已完成的结果会保留。每次模型请求最多 12 篇，按所选模型的输出上限生成，截断时自动拆小重试。每次请求前均检查月度预算。
- 「分诊时发送图片」默认关闭。请仅对支持视觉输入的模型开启。桌面端按实际使用的主模型或快速模型决定是否发图。每篇取一张正文首图或封面，在本机缩为最长边 512 像素的 JPEG 后发给模型。取图会访问图片来源，云端模型可能收取额外费用。图片不可用时继续文字分诊，命令行分诊只发送文字。

#### 设置分诊规则和兴趣

在「设置 → AI 与模型 → AI 信息分诊」中选择全局或文件夹，编写评价标准后点击「保存分诊配置」。程序会自动附加返回格式。每个文件夹可单独填写提示词或手动选用预设，改名后仍然保留。留空时继承最近一级上级文件夹的自定义提示词，若无则使用全局设置。跨文件夹分诊时，不同提示词会分开请求。新提示词只用于后续分诊。

- **兴趣权重**可设为 −3 至 +3。点击已有兴趣可以编辑，保存后会固定为手动兴趣。调整加权强度和衰减速度后，程序在本机重算已分诊的未读文章，每篇兴趣加减分最多 2.5 分。
- **语义匹配**优先使用名称和同义词，再用内置 E5 比较其余 AI 标签和手动兴趣，默认相似度下限为 0.92。同义词每行一组，例如 `二次元 = anime, アニメ`。内置模型不可用时仍可通过名称和同义词命中。兴趣列表留在本机，提示词中主动填写的内容会发送给所选分诊模型。
- **学习来源**可单独开关，包括收藏、手动标签、划线、救回和忽略。收藏和打标签时可以从文章的 AI 标签学习，打标签时还会学习所加的标签本身。「从已有收藏和标签学习」可补充历史记录，重复导入不会重复加分。关闭来源保留旧权重，关闭「评分时使用学习结果」可暂停使用它们。「清除学习结果」保留手动兴趣。

### 📰 4. AI Briefing:每日简报([#17](https://github.com/AmintaCCCP/papr/pull/17)、[#3](https://github.com/AmintaCCCP/papr/pull/3))

- 按 **24 小时 / 3 天 / 7 天** 一键生成结构化简报,自动按专题分组,引用可点击直达原文。
- 自由圈定范围:全局、按订阅源或整个文件夹;历史简报随时回看。
- 一键 **Follow up**,把整份简报连同上下文交给全局 AI 助手继续追问。
- 内联 AI 摘要卡片全面重构,并内置可视化 prompt 编辑器([#3](https://github.com/AmintaCCCP/papr/pull/3));阅读器内划词即可 **Ask AI**([#15](https://github.com/AmintaCCCP/papr/pull/15))。

<p align="center">
  <img src="assets/screenshot/aiBriefing.png" alt="AI Briefing 每日简报" width="840" />
</p>

### 🤖 5. AI Assistant:全局助手侧栏([#17](https://github.com/AmintaCCCP/papr/pull/17))

- 常驻阅读器右侧的 AI 侧栏,不止聊当前文章——内置只读检索工具,可跨全库搜索订阅源、文件夹、标签、高亮与笔记。
- `+ Context` 手动附加上下文:按订阅源 / 文件夹 / 标签精确圈定模型可见范围。
- 时间线批量总结:把整段时间线的未读一次性消化成要点。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshot/copilot.png" alt="AI Assistant 全局助手侧栏" /></td>
    <td width="50%"><img src="assets/screenshot/summaryTimeline.png" alt="时间线批量总结" /></td>
  </tr>
</table>

### 🔍 6. 混合语义搜索与 CJK 全文检索([#35](https://github.com/AmintaCCCP/papr/pull/35))

- 新增 CJK trigram FTS5 全文检索,解决中日韩分词漏检问题。
- 支持内置多语言模型 `multilingual-e5-small` 和 Ollama。内置模型首次下载约 135 MB，之后离线运行。Intel Mac 和面向 Ubuntu 22.04 的 Linux 发布包可使用 Ollama。
- 关键词 + 向量混合 RRF 排序检索,配合后台增量索引器,并在阅读器内展示「相关文章」推荐条。

### 🧠 7. 免 Key Ollama、分级路由与月度预算([#33](https://github.com/AmintaCCCP/papr/pull/33))

- 原生支持本地免 Key Ollama(`/api/tags` 自动探测可用模型),零 API 费用即可使用全套 AI 能力。
- 按任务类型配置 **Fast / Strong** 分级模型路由,兼顾响应速度与推理深度。
- 在「设置 → AI 与模型」中为主模型和快速模型分别设置上下文窗口（默认 65,536 Token）和最大输出（默认 8,192 Token）。请按模型支持的范围填写。Papr 会根据估算的输入长度缩减可用输出额度。简报被截断时，当前页面会保留已生成的内容，不写入历史。
- 月度预算护栏:支持软提醒与硬拦截(提供单次「Allow Once」放行),内置 Token 用量台账与 CSV 导出,CLI 提供 `papr ai status` / `papr ai usage`。

### ⚙️ 8. 规则引擎:When / Then 自动化([#12](https://github.com/AmintaCCCP/papr/pull/12)、[#13](https://github.com/AmintaCCCP/papr/pull/13))

- 用 AND / OR 条件组自由组合规则,覆盖标题、作者、正文、URL 或任意字段,支持完整正则表达式。
- 文本改写:对命中文章的标题 / 摘要 / 正文执行精确替换,保存时可对历史文章回溯生效。
- 打开时动作:自动翻译、自动摘要、自动获取全文、打开原文——命中规则的文章,打开即自动执行。

<p align="center">
  <img src="assets/screenshot/rule.png" alt="When/Then 规则引擎与打开时动作" width="760" />
</p>

### 📡 9. 内置解析器与抓取加固([#5](https://github.com/AmintaCCCP/papr/pull/5)、[#10](https://github.com/AmintaCCCP/papr/pull/10)、[#14](https://github.com/AmintaCCCP/papr/pull/14)、[#15](https://github.com/AmintaCCCP/papr/pull/15)、[#9](https://github.com/AmintaCCCP/papr/pull/9)、[#16](https://github.com/AmintaCCCP/papr/pull/16))

- 原生 X(Twitter)解析器:直连官方 GraphQL,推文卡片、视频、转推 / 引用、置顶一应俱全,并支持 X 长文(Article)全文抓取。
- 原生小红书解析器:免 Cookie 即可匿名抓取主页笔记;可选登录 Cookie 解锁全文、图集与视频。
- 原生快手解析器:迁移至 live GraphQL 接口,支持 Cookie,风控 / 验证码提供清晰的本地化提示。
- 抓取加固:站点级串行 + 随机抖动防风控;rustls + 浏览器 UA + WAF Cookie 质询兜底,难啃的源也能稳定抓取。

<p align="center">
  <img src="assets/screenshot/scraper.png" alt="内置解析器与抓取加固" width="760" />
</p>

### 🌐 10. 本地 RSSHub 引擎与路由市场([#6](https://github.com/AmintaCCCP/papr/pull/6)、[#7](https://github.com/AmintaCCCP/papr/pull/7)、[#8](https://github.com/AmintaCCCP/papr/pull/8)、[#19](https://github.com/AmintaCCCP/papr/pull/19))

- 本地引擎优先复用满足 RSSHub 版本要求的 Node.js 或系统 Bun，缺少兼容运行时时才安装独立 Bun。通过 pnpm、npm 或 Bun 将 RSSHub 依赖隔离在应用目录中。
- 需要浏览器的路由优先使用 `CHROMIUM_EXECUTABLE_PATH` 指定的可执行文件、系统 Chromium / Chrome 或兼容的 Patchright 缓存。未通过启动验证时，可在设置中安装独立 Chromium。卸载只删除 Papr 管理的文件。
- 离线路由市场收录 **4000+ 路由**:搜索、分类筛选、参数表单预填、一键测试 / 安装 / 订阅。
- 内置 npm 中国镜像,国内环境安装不再卡壳。

<p align="center">
  <img src="assets/screenshot/rsshub.png" alt="本地 RSSHub 引擎与路由市场" width="760" />
</p>

### 🌍 11. 免 Key 全文翻译([#4](https://github.com/AmintaCCCP/papr/pull/4)、[#2](https://github.com/AmintaCCCP/papr/pull/2)、[#9](https://github.com/AmintaCCCP/papr/pull/9))

- Google 批量端点、Bing / Edge 免 Key 接口、DeepSeek 三条通道,无需申请任何 API Key。
- 标题与正文均可翻译;支持按订阅源配置自动翻译,命中即译。

<p align="center">
  <img src="assets/screenshot/translate.png" alt="免 Key 全文翻译" width="760" />
</p>

### 📱 12. 移动端 Web + PWA([#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20)、[#31](https://github.com/AmintaCCCP/papr/pull/31))

- 桌面端一键开启局域网 Web 服务,支持固定 Token 与链接配对,手机扫码后免重复配对,直接读写桌面同一份本地数据库,无云端中转。
- iPhone 添加到主屏幕(PWA)后自带底部工具栏:翻译、总结、收藏、复制链接、浏览器打开、导出集成,并修复外链返回失效与底栏安全区留白。
- 手机端支持直接启动或取消 AI 去重任务([#31](https://github.com/AmintaCCCP/papr/pull/31))。

<p align="center">
  <img src="assets/screenshot/mobile.png" alt="移动端 Web 阅读器与 PWA" width="760" />
</p>

### 📤 13. 一键导出与集成([#1](https://github.com/AmintaCCCP/papr/pull/1)、[#31](https://github.com/AmintaCCCP/papr/pull/31))

- 工具栏一键发送至 **Cubox、Readwise Reader、Instapaper、Outline、Readeck、Zotero、Obsidian** 七个目标,支持 24 个内置图标与自定义图片上传(≤150 KB)。
- 自定义 Webhook 与 URL Scheme:完整 HTTP 方法、自定义请求头、8 个模板变量;可选「AI 总结作为描述」按需生成。

<p align="center">
  <img src="assets/screenshot/integration.png" alt="一键导出与集成" width="760" />
</p>

### 📥 14. Folo 分享列表导入([#11](https://github.com/AmintaCCCP/papr/pull/11))

- CLI 一条命令 `papr folo import <分享链接>`,预览后把 Folo 分享列表批量导入为文件夹。
- 自动把 `rsshub://twitter/user/*` 路由重写为内置 X 解析器,导入即用。

### ✨ 15. 体验与工程([#25](https://github.com/AmintaCCCP/papr/pull/25)、[#21](https://github.com/AmintaCCCP/papr/pull/21)、[#37](https://github.com/AmintaCCCP/papr/pull/37)、[#39](https://github.com/AmintaCCCP/papr/pull/39) 及依赖安全系列 #22–#24、#26–#29、#34)

- 五项 UX 打磨([#25](https://github.com/AmintaCCCP/papr/pull/25)):列表滚动位置驻留、AI 简报阅读排版、Folo 风格空态与快捷入口、手机端快速切换、自动更新源指向本仓库。
- CI 提速与稳定性修复([#21](https://github.com/AmintaCCCP/papr/pull/21)、[#37](https://github.com/AmintaCCCP/papr/pull/37)、[#39](https://github.com/AmintaCCCP/papr/pull/39)):并行化 macOS 构建、失联 runner 自动重试、修复 Vitest 虚拟列表定时器竞态;依赖安全升级(#22–#24、#26–#29、#34,含 rustls 0.23.46、ammonia 4.1.4、cookie 0.18.3 等)。

## Fork vs 上游

本 fork 完整继承上游全部能力,下表汇总关键差异:

| 能力 | 上游 l0ng-ai/papr | 本 fork |
| --- | --- | --- |
| 桌面阅读器、Smart Views、自动打标、全文提取、音频播放、同步、CLI、浏览器扩展 | ✅ | ✅ 完整继承 |
| 内联 AI 摘要 / 问文章 / digest | ✅ | ✅ 并重构摘要卡片([#3](https://github.com/AmintaCCCP/papr/pull/3)) |
| AI 去重合并(语义级,LLM + 专用视图) | ❌(仅按链接去重) | ✅ [#30](https://github.com/AmintaCCCP/papr/pull/30)、[#31](https://github.com/AmintaCCCP/papr/pull/31)、[#32](https://github.com/AmintaCCCP/papr/pull/32) |
| 关注话题(Topics 自动归类 / 14 天脉络 / 话题体检) | ❌ | ✅ [#38](https://github.com/AmintaCCCP/papr/pull/38) |
| 无损 AI 信息分诊与兴趣画像 | ❌ | ✅ [#36](https://github.com/AmintaCCCP/papr/pull/36) |
| 混合语义搜索(ONNX / Ollama 向量)与 CJK 全文检索 | ⚠️ 部分(仅基础 FTS) | ✅ [#35](https://github.com/AmintaCCCP/papr/pull/35) |
| 免 Key Ollama、Fast/Strong 分级路由与月度预算护栏 | ❌ | ✅ [#33](https://github.com/AmintaCCCP/papr/pull/33) |
| AI 简报页(时段 / 范围 / 专题 / 历史 / 追问) | ⚠️ 部分(仅基础 digest) | ✅ [#17](https://github.com/AmintaCCCP/papr/pull/17)、[#3](https://github.com/AmintaCCCP/papr/pull/3) |
| 全局 AI 助手侧栏(跨库只读检索) | ⚠️ 部分(仅当前文章问答) | ✅ [#17](https://github.com/AmintaCCCP/papr/pull/17) |
| When / Then 规则引擎 + 打开时动作 | ❌ | ✅ [#12](https://github.com/AmintaCCCP/papr/pull/12)、[#13](https://github.com/AmintaCCCP/papr/pull/13) |
| X / 小红书 / 快手内置解析器 | ❌ | ✅ [#5](https://github.com/AmintaCCCP/papr/pull/5)、[#10](https://github.com/AmintaCCCP/papr/pull/10)、[#14](https://github.com/AmintaCCCP/papr/pull/14)、[#15](https://github.com/AmintaCCCP/papr/pull/15) |
| 本地 RSSHub 引擎 + 路由市场 | ❌ | ✅ [#6](https://github.com/AmintaCCCP/papr/pull/6)、[#7](https://github.com/AmintaCCCP/papr/pull/7)、[#8](https://github.com/AmintaCCCP/papr/pull/8)、[#19](https://github.com/AmintaCCCP/papr/pull/19) |
| 免 Key 翻译 + per-feed 自动翻译 | ⚠️ 部分(有翻译,免 Key 通道不稳) | ✅ [#2](https://github.com/AmintaCCCP/papr/pull/2)、[#4](https://github.com/AmintaCCCP/papr/pull/4)、[#9](https://github.com/AmintaCCCP/papr/pull/9) |
| LAN 移动端 Web + PWA | ❌ | ✅ [#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20)、[#31](https://github.com/AmintaCCCP/papr/pull/31) |
| 导出集成(Cubox / Readwise / … / Webhook / 自定义图标) | ❌ | ✅ [#1](https://github.com/AmintaCCCP/papr/pull/1)、[#31](https://github.com/AmintaCCCP/papr/pull/31) |
| Folo 分享列表导入 | ❌ | ✅ [#11](https://github.com/AmintaCCCP/papr/pull/11) |

## 安装

正式安装包发布在本仓库 **[Releases](https://github.com/AmintaCCCP/papr/releases)** 页面:

| 平台 | 产物 |
| --- | --- |
| **macOS** | `.dmg` |
| **Windows** | `.msi` |
| **Linux** | `.AppImage` / `.deb` |

> 桌面应用内置自动更新,更新源已指向本仓库——安装一次,后续新版本自动推送。

### 从源码构建

前置依赖:Node.js + pnpm 与 Rust 工具链(Tauri 标准要求)。

```sh
pnpm install            # 安装前端依赖

pnpm tauri dev          # 本地开发调试桌面应用
pnpm tauri build        # 打包桌面应用
```

Linux x86_64 源码构建默认启用内置模型，需要 glibc 2.38 或更高版本。旧系统请使用 `pnpm tauri build -- --no-default-features` 和 `cargo build --release -p papr-cli --no-default-features`。这些构建保留关键词检索和 Ollama 向量索引。

CLI 编译与测试:

```sh
cargo build --release -p papr-cli   # 编译 CLI

pnpm test               # 前端测试
cargo test --workspace  # Rust 测试
```

## `papr` — 把你的订阅源交给 AI Agent

这是 Papr 最与众不同的地方:`papr` 是专为**自主 AI Agent** 设计的命令行伴侣。无需打开 GUI,Agent 即可通过 Shell 完成订阅工作流:

- **阅读** — `feeds`、`list`(支持 `--topic` / `--triage`)、`read`、混合与全文检索 `search`
- **整理** — `mark` 已读 / 星标 / 稍后读、`triage` 分诊、`topics` 关注话题、`extract` 提取全文、`refresh` 刷新
- **管理** — 订阅源、文件夹、标签、规则、高亮、OPML、`folo import`、`ai status` / `ai usage` 预算与路由
- **同步** — FreshRSS / Miniflux

直接运行 `papr` 即可输出未读仪表盘以及*下一步建议命令*,Agent 零学习成本即可上手。输出采用 [TOON](https://toonformat.dev) 格式——比 JSON 节省约 40% Token,并附带明确计数与结构化退出码。

```console
$ papr
unread: 206   starred: 17   later: 0   feeds: 15
articles[10]{id,feed,title,flags,date}:
  3664,V2EX,[Java] 使用 kkRepo 搭建 Maven 私服,unread.star,"2026-06-25"
  ...
help[4]: Run `papr read <id>` to read an article's full text, ...
```

### 一行命令接入你的 Agent

内置的 **[`papr-rss` skill](skills/papr-rss/SKILL.md)** 会在 Agent 识别到订阅相关任务时*按需加载*,平时零上下文开销。使用 [`skills`](https://github.com/vercel-labs/skills) 一键安装:

```sh
npx skills add https://github.com/AmintaCCCP/papr/tree/main/skills/papr-rss
```

希望 Agent 在每次对话启动时主动感知你的订阅动态?运行 `papr setup` 即可自动配置 SessionStart Hook(支持 Claude Code、Codex、OpenCode)。

### 安装 CLI

CLI 产物同样发布在本仓库 **[Releases](https://github.com/AmintaCCCP/papr/releases)** 页面:

| 平台 | 安装方式 |
| --- | --- |
| **macOS / Linux** | 下载 `papr-<target>.tar.gz`,解压后将 `papr` 加入 `PATH` |
| **Windows** | 下载 `papr-<target>.zip`,解压后将 `papr.exe` 加入 `PATH` |
| **全平台** | `cargo build --release -p papr-cli` 自行编译 |

> 完整命令参考、Agent 配置与安装选项 → [docs/cli.md](docs/cli.md)

## 增强 PR 一览

<details>
<summary>展开查看本 fork 相对上游(基线 v0.16.1)的全部增强 PR</summary>

| 类别 | PR |
| --- | --- |
| AI 阅读体验与去重合并 | [#3](https://github.com/AmintaCCCP/papr/pull/3)、[#15](https://github.com/AmintaCCCP/papr/pull/15)、[#30](https://github.com/AmintaCCCP/papr/pull/30)、[#31](https://github.com/AmintaCCCP/papr/pull/31)、[#32](https://github.com/AmintaCCCP/papr/pull/32) |
| 关注话题与无损 AI 分诊 | [#36](https://github.com/AmintaCCCP/papr/pull/36)、[#38](https://github.com/AmintaCCCP/papr/pull/38) |
| 混合语义搜索与 CJK 检索 | [#35](https://github.com/AmintaCCCP/papr/pull/35) |
| 免 Key Ollama、路由与月度预算 | [#33](https://github.com/AmintaCCCP/papr/pull/33) |
| 全局 AI 助手与简报 | [#17](https://github.com/AmintaCCCP/papr/pull/17) |
| 规则引擎 | [#12](https://github.com/AmintaCCCP/papr/pull/12)、[#13](https://github.com/AmintaCCCP/papr/pull/13) |
| 内置解析器 | [#5](https://github.com/AmintaCCCP/papr/pull/5)、[#10](https://github.com/AmintaCCCP/papr/pull/10)、[#14](https://github.com/AmintaCCCP/papr/pull/14)、[#15](https://github.com/AmintaCCCP/papr/pull/15) |
| 本地 RSSHub | [#6](https://github.com/AmintaCCCP/papr/pull/6)、[#7](https://github.com/AmintaCCCP/papr/pull/7)、[#8](https://github.com/AmintaCCCP/papr/pull/8)、[#19](https://github.com/AmintaCCCP/papr/pull/19) |
| 抓取与订阅加固 | [#9](https://github.com/AmintaCCCP/papr/pull/9)、[#16](https://github.com/AmintaCCCP/papr/pull/16) |
| 翻译 | [#2](https://github.com/AmintaCCCP/papr/pull/2)、[#4](https://github.com/AmintaCCCP/papr/pull/4)、[#9](https://github.com/AmintaCCCP/papr/pull/9) |
| 移动端 | [#18](https://github.com/AmintaCCCP/papr/pull/18)、[#20](https://github.com/AmintaCCCP/papr/pull/20)、[#31](https://github.com/AmintaCCCP/papr/pull/31) |
| 导出集成 | [#1](https://github.com/AmintaCCCP/papr/pull/1)、[#31](https://github.com/AmintaCCCP/papr/pull/31) |
| Folo 导入 | [#11](https://github.com/AmintaCCCP/papr/pull/11) |
| 体验打磨 | [#25](https://github.com/AmintaCCCP/papr/pull/25) |
| CI 与依赖安全 | [#21](https://github.com/AmintaCCCP/papr/pull/21)、[#37](https://github.com/AmintaCCCP/papr/pull/37)、[#39](https://github.com/AmintaCCCP/papr/pull/39)、#22–#24、#26–#29、#34(rustls 0.23.46、ammonia 4.1.4、cookie 0.18.3 等) |

</details>

## 致谢

本 fork 基于上游 [l0ng-ai/papr](https://github.com/l0ng-ai/papr)(MIT)v0.16.1 构建,感谢上游作者打造的出色底座。

## 许可证

[MIT](LICENSE)
