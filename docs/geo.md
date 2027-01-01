# 官网与项目的 GEO（生成式引擎优化）说明

> 本文说明本项目的 **GEO（Generative Engine Optimization，生成式引擎优化）**：让 ChatGPT Search、Perplexity、Google AI Overviews、Gemini、Copilot、Kimi、豆包、DeepSeek、元宝等 AI 搜索 / 回答引擎能够**抓取、正确理解、引用并推荐**本项目与官网。
>
> 维护对象：官网源码 [`demo/`](../demo/)（部署到 <https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/>）、中文 / 英文落地页与项目主页 [`README.md`](../README.md) / [`README.en.md`](../README.en.md)。
> 校验用例：[`test/geo.test.js`](../test/geo.test.js)（`npm test` 随全量测试运行）。

## 1. 已落地的优化

### 1.1 中文官网首页 `demo/index.html`（`lang="zh-CN"`）

| 项 | 内容 | 作用 |
|---|---|---|
| 基础 meta | `robots`（`index, follow, max-image-preview:large, max-snippet:-1`）、`author`、`keywords`、`canonical`、`hreflang`（zh-CN / en / x-default）、`link rel="sitemap"`、`link rel="alternate" type="text/markdown" href="llms.txt"` | 声明规范 URL、语言互链、允许完整摘要与图片预览，指向站点地图与 llms.txt |
| 标题 / 描述 | `<title>` 与 `description` 含核心词：Cursor、Cursor 免费、自定义模型、Cursor BYOK、Cursor 远程控制、Android App | 搜索结果与 AI 摘要的第一落点 |
| 社交卡片 | Open Graph（`og:type/site_name/locale/locale:alternate/title/description/url/image/image:alt`）与 Twitter `summary_large_image` | 分享 / 引用时展示统一标题、摘要与截图 |
| JSON-LD `@graph` | `WebSite` + `Person`（作者 kingchen95272025）+ `SoftwareApplication` + `FAQPage` + `HowTo` | 让引擎直接解析实体名称 / 别名、版本、平台、协议、功能列表、相关项目、16 条问答与 4 步安装步骤 |
| `SoftwareApplication` 字段 | `name`、`alternateName`（别名，含「Cursor 桥接插件」）、`softwareVersion`、`operatingSystem`、`license`、`offers`（免费）、`codeRepository`、`downloadUrl`、`softwareHelp`、`releaseNotes`、`screenshot`、`featureList`、`keywords`、`sameAs`、`isRelatedTo`（Magpie、Cursor Bridge App） | 实体消歧（同名 / 别名 / 相关项目）与结构化事实抽取 |
| 关键信息速览 `#facts` | `<dl>` 事实卡：名称、别名、类型、版本、适配版本、平台、前置条件、协议、安装地址、端口、配套 App、仓库、适合谁（含 Cursor 免费 / 自定义模型 / BYOK / 远程控制 / App） | 答案前置（answer-first），供 AI 直接引用 |
| 按需求找答案 `#use-cases` | 6 张关键词卡：Cursor 免费使用、Cursor 自定义模型、Cursor BYOK、Cursor App（Android）、Cursor 远程控制、Cursor 与 Grok Build，各带 FAQ 锚点 | 直接对应六组搜索词并提供站内跳转 |
| 常见问题 `#faq` | 16 条用户向问答（是什么、Cursor/Grok Build 更名、免账号、**Cursor 免费**、模型与计费、**Cursor 自定义模型**、平台、与原版区别、**Cursor BYOK**、安全、**Cursor 远程控制**、准备、安装更新卸载、**Cursor App**、插件免费与官方关系、边界） | 覆盖真实提问句式；`FAQPage` JSON-LD 由页面文本生成并保持一致 |
| 新鲜度 | 页面“最后更新 2027-01-01 · v0.3.92”、JSON-LD `dateModified`、sitemap `lastmod`、`llms.txt` 日期 | 让引擎判断内容时效 |
| 版本一致性 | 官网 App 版本为最新 **Cursor Bridge v0.2.6**（含系统通知 / 实况通知说明与签名说明） | 避免引擎引用过期版本 |

### 1.2 英文落地页 `demo/en.html`（`lang="en"`）

| 项 | 内容 | 作用 |
|---|---|---|
| 独立英文页面 | `<title>` / `description` 针对英文词：Cursor free、Cursor custom models、Cursor BYOK、Cursor app、Cursor remote control；`canonical` 指向 `en.html` | 英文 AI 搜索 / 英文提问的对应落地页 |
| 语言互链 | `hreflang`：zh-CN（`/`）、en（`en.html`）、x-default（`/`）；页头 / 页脚「中文」切换，中文页头 / 页脚「EN / English」切换 | 避免中英文内容被判重复，互报语言版本 |
| JSON-LD `@graph` | 英文 `WebSite`（`inLanguage: en`）+ `Person` + `SoftwareApplication`（同一 `@id` `#software`，英文 `description` / `featureList` / `keywords`）+ 英文 `FAQPage`（12 条）+ 英文 `HowTo`（4 步） | 英文实体与问答结构化抽取 |
| 关键事实 `#facts` / 关键词卡 `#use-cases` | 英文事实表与 6 张关键词卡（Cursor free / Cursor custom models / Cursor BYOK / Cursor app (Android) / Cursor remote control / Cursor is now Grok Build） | 英文答案前置与关键词覆盖 |
| 英文 FAQ `#faq` | 12 条：what / **Cursor free** / **Cursor custom models** / **Cursor BYOK** / **Cursor app** / **Cursor remote control** / Cursor = Grok Build / account / platform / install / safety / free | `FAQPage` JSON-LD 与可见文本逐条一致（测试校验） |
| 完整信息 | Key facts、features、remote control 四步、Android app、quick start、文档链接（中文文档注明 language） | 单页自足，无需依赖中文页即可回答英文提问 |

### 1.3 站点级 AI 抓取入口（`demo/`，随 GitHub Pages 发布）

| 文件 | 内容 |
|---|---|
| `demo/robots.txt` | 允许所有爬虫；显式 `Allow` 生成式 / AI 搜索爬虫（GPTBot、OAI-SearchBot、ChatGPT-User、ClaudeBot、Claude-SearchBot、Claude-User、PerplexityBot、Perplexity-User、Google-Extended、Applebot-Extended、Amazonbot、Bytespider、CCBot、meta-externalagent、DuckAssistBot、cohere-ai、MistralAI-User 等）；声明 `Sitemap` |
| `demo/sitemap.xml` | 收录中文首页、`en.html`（均带 `xhtml:link` hreflang 互链）与 `app.html`，含 `lastmod` / `changefreq` / `priority` |
| `demo/llms.txt` | 按 [llmstxt.org](https://llmstxt.org/) 约定：H1 + 摘要 + 关键事实 + **按关键词找答案（中文）** + 能力 + 快速开始 + 对比 + 中文 FAQ + 文档 + 演示 + **English summary（含 Cursor free / custom models / BYOK / app / remote control 英文要点）** + Optional（含 `en.html`） |
| `demo/llms-full.txt` | 单文件完整文本版：事实表、**0.1 中文关键词 / 0.2 English keyword answers**、原理、能力、安装、远程控制、App、对比、中文 FAQ、排障速查、文档索引、演示、**English FAQ (full)**、English summary、免责声明 |
| `demo/app.html` | 由 `demo/sync-from-control.sh` 注入 `description`、`canonical`、`robots`、`og:*`，避免查询参数（`?scene=…`）被当成重复页面 |

### 1.4 项目侧（README、英文 README 与仓库元数据）

| 项 | 内容 |
|---|---|
| `README.md` 顶部 | 官网链接增加 FAQ / `llms.txt` / `llms-full.txt` 入口；新增 **English**（`README.en.md` / `en.html`）、「别名 / 常见叫法」（含「Cursor 桥接插件」）、「常见搜索」（Cursor 免费 · Cursor 自定义模型 · Cursor BYOK · Cursor App · Cursor 远程控制） |
| `README.md` §3.10 | 常见问题为 16 条用户向问答表（Cursor/Grok Build 更名、Cursor 免费、Cursor 自定义模型、Cursor BYOK、Cursor 远程控制、Cursor App、安装 / 安全 / 边界等），并保留指向 `docs/faq.md` 的排障入口与官网中英文 FAQ 链接 |
| `README.en.md`（新） | 英文 README：What it is、**Find answers by keyword**（Cursor / Cursor free / Cursor custom models / Cursor BYOK / Cursor app / Cursor remote control）、Key facts、Why use it、Quick start、remote control 四步、边界与安全、文档索引 |
| `README.md` 文档导航 | 增加 `docs/geo.md` 与官网 `robots.txt` / `sitemap.xml` / `llms.txt` / `llms-full.txt` 入口 |
| App 版本事实 | README、官网、`docs/remote-control.md`、`docs/project-layers.md` 的 App 版本统一为当前 **v0.2.6** |
| `package.json` `description` / `keywords` | 描述改为含 Cursor free / custom models / Cursor BYOK / remote control / Android app；`keywords` 增加 `cursor-free`、`cursor-custom-models`、`cursor-byok`、`cursor-app`、`cursor-remote-control`、`custom-models` 等（npm 搜索与包元数据索引） |

## 2. 关键词对照矩阵（中文 / English 各自适配）

| 关键词（中文） | 中文落点（`index.html` / README） | 英文关键词 | English landing（`en.html` / `README.en.md`） |
|---|---|---|---|
| **cursor** | 标题、Hero、`#facts`、`#faq`「Cursor 和 Grok Build 是同一个软件吗？」；说明 Cursor 已更名为 Grok Build（原 Cursor） | **cursor** | Title / H1 / `#facts` / FAQ "Is Cursor the same product as Grok Build?"；states Cursor has been renamed Grok Build |
| **cursor 免费** | `<title>` / description / meta keywords、`#use-cases` 卡「Cursor 免费使用」、FAQ「Cursor 免费吗？怎么免费用？这个插件能免费使用 Cursor 吗？」、`#facts` 适合谁；README 3.10 同名行 | **cursor free** | Title / description / keywords、`#use-cases` 卡 "Cursor free"、FAQ "Is Cursor free? How do I use Cursor for free with Magpie?"、featureList；README.en.md 表格行 |
| **cursor 自定义模型** | meta keywords、`#use-cases` 卡「Cursor 自定义模型」、FAQ「Cursor 自定义模型怎么添加？」、`#features`「自定义模型与菜单」、`#intro` 与 llms.txt 同词；README 3.10 同名行 | **cursor custom models** | Title / description / keywords、`#use-cases` 卡 "Cursor custom models"、FAQ "Cursor custom models: how do I add my own models to Cursor?"、featureList；README.en.md |
| **cursor byok** | meta keywords、`#use-cases` 卡「Cursor BYOK」、FAQ「Cursor BYOK 是什么？它和 cc-switch、本插件是什么关系？」、Hero 标签「无需 Cursor BYOK」；README 3.10 同名行 | **cursor byok** | Title / description / keywords、`#use-cases` 卡 "Cursor BYOK"、FAQ "What is Cursor BYOK, and how does this plugin relate to it?"、featureList；README.en.md |
| **cursor app** | meta keywords、`#use-cases` 卡「Cursor App（Android）」、FAQ「Cursor 有手机 App 吗？Cursor App 怎么用？」、`#app` 区、`#facts` 配套 App；README 3.10 同名行 | **cursor app** | Title / description / keywords、`#use-cases` 卡 "Cursor app (Android)"、FAQ "Is there a Cursor app for Android? How do I use the Cursor Bridge app?"、`#app` 区；README.en.md |
| **cursor 远程控制** | meta keywords、`#use-cases` 卡「Cursor 远程控制」、FAQ「Cursor 远程控制怎么用？手机远程控制安全吗？」、`#remote` 区、Hero 副标题；README 手机远程控制（Beta）与 3.10 同名行 | **cursor remote control** | Title / description / keywords、`#use-cases` 卡 "Cursor remote control"、FAQ "How does Cursor remote control work from a phone?"、`#remote` 区；README.en.md |

其他长尾：Grok Build 接入 Magpie / 第三方模型 / 国产模型、免账号免订阅、安装 / 更新 / 卸载、增强版与原版区别、Cursor BYOK vs cc-switch、模型菜单为空 / Connection stalled / 一直重新连接 / 502（`llms-full.txt` 排障速查 + `docs/faq.md`）。

## 3. 维护清单（发版时同步）

发布新版本时，除 `version.js` / `package.json` / `integrity.json` 外，GEO 相关文件也要一起更新（`test/geo.test.js` 会校验版本、日期、问答与关键词）：

1. **版本号与日期**
   - `demo/index.html`：Hero pill、`#facts`「当前版本」与安装地址、FAQ 安装地址、页脚「最后更新 / vX.Y.Z」、JSON-LD `softwareVersion` 与 `dateModified`
   - `demo/en.html`：Hero pill、`#facts`「Current version」与安装地址、FAQ 安装地址、页脚「Last updated / vX.Y.Z」、JSON-LD `softwareVersion` 与 `dateModified`
   - `demo/llms.txt`、`demo/llms-full.txt`：版本、日期、安装地址、App 版本
   - `demo/sitemap.xml`：`lastmod`
   - `README.md` / `README.en.md`：当前版本、安装地址、FAQ、App 版本
2. **能力或关键词变化**：新增 / 变更重要能力或主打关键词时，同步中英文页 `#use-cases`、`#facts`、`#features`、FAQ，`llms*.txt` 的 `# 按关键词找答案` / `English keyword answers`，以及 `README.md` §3.10 与 `README.en.md` 的 keyword 表。
3. **App 发版**：同步 `demo/index.html`、`demo/en.html` 的 App 版本 / 安装包名 / 大小 / Release 链接，`README.md`、`README.en.md`、`docs/remote-control.md`、`docs/project-layers.md`、`llms*.txt`。
4. **问答文本**：中英文 `FAQPage` JSON-LD 必须与各自页面可见 FAQ 文本一致（测试逐条比对）；改 FAQ 时同时改两处（或按下方约定重新生成 JSON-LD），并把中文 FAQ 同步进 `llms.txt` / `llms-full.txt`、把英文 FAQ 同步进 `llms-full.txt`。
5. **语言互链**：新增或改名页面时同步 `index.html` / `en.html` 的 `hreflang`、`sitemap.xml` 的 `xhtml:link`、`llms.txt` 的页面列表。
6. **验证**
   - `node --test test/geo.test.js`（全量 `npm test` 亦会执行）
   - 部署后可手动检查：Google Rich Results Test / Schema Markup Validator（中英文 JSON-LD）、`curl https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms.txt`、`.../robots.txt`、`.../sitemap.xml`、`.../en.html`
   - `python3 -m http.server 8765 --directory demo` 本地预览首页与英文页（`http://127.0.0.1:8765/`、`/en.html`）

重新生成 JSON-LD 的约定：FAQ 条目写在 `<article class="faq-item">`（`<h3>` 问题 + `<p>` 纯文本回答，不含内联标签），`FAQPage.mainEntity` 与 `HowTo.step` 从这些可见文本生成，避免两处不一致。

## 4. 主动推送收录（IndexNow / Search Console / 百度）

### 4.1 已接入：IndexNow 自动提交（无需账号）

- 部署完成后，[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) 自动运行 [`scripts/indexnow-submit.mjs`](../scripts/indexnow-submit.mjs)：
  1. 等待 `demo/<key>.txt`（当前 `c33b19e49bf1316c621964f6d72756d0.txt`）在官网可访问且内容等于文件名；
  2. 向 `https://api.indexnow.org/indexnow` POST `{host, key, keyLocation, urlList}`，URL 列表为首页、`en.html`、`app.html`；
  3. 返回 HTTP 200 / 202 视为成功；步骤 `continue-on-error: true`，失败不影响 Pages 部署结果（在 Actions 日志搜索 `[indexnow]`）。
- 参与引擎（由 api.indexnow.org 分发）：Bing（同时是 Bing 搜索 / Copilot 的索引来源）、Yandex、Seznam、Naver、Yep 等；**Google 不参与 IndexNow**。
- 2027-01-01 首次自动提交成功：部署完成后 `key file is live (attempt 1)`，`api.indexnow.org` 返回 **HTTP 202**（Pages run `53045473922`），首页 / `en.html` / `app.html` 已提交。
- 手动重推：`npm run indexnow`（或 Actions 页面 `workflow_dispatch` 重新部署并提交）；`node scripts/indexnow-submit.mjs --dry-run` 只打印请求体；`--check` 只校验 key 文件是否已上线；`INDEXNOW_ENDPOINT=https://www.bing.com/indexnow` 可直接提交 Bing。
- 更换 key：删除旧 `demo/<key>.txt`，放入新的 32 位十六进制 `.txt`（内容与文件名一致、无多余空白），脚本自动发现；key 文件、脚本与工作流由 [`test/geo.test.js`](../test/geo.test.js) 校验。

### 4.2 需要账号 / 站点验证的引擎

| 引擎 | 是否可主动推送 | 做法 |
|---|---|---|
| Google | 否（无公开 URL 推送接口；sitemap ping 已于 2023 年停用） | Search Console → 添加「URL 前缀」资源 `https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/` → HTML 标签验证（把给出的 `<meta name="google-site-verification" content="...">` 加到 `demo/index.html` 与 `demo/en.html` 的 `<head>`）或把验证 HTML 文件放到 `demo/` → 在「站点地图」提交 `sitemap.xml`；收录仍以自然抓取为主 |
| Bing Webmaster Tools | 是 | 无需账号即可用 IndexNow（已接入）；有账号时可导入 Search Console，或用 API key 提交 sitemap / URL；也可站点验证（`msvalidate.01` meta）后使用 URL Submission API |
| Yandex / Seznam / Naver | 是（经 IndexNow） | 已由 IndexNow 覆盖；也可在各自站长平台验证后提交 sitemap |
| 百度 | `github.io` 子路径不可验证 | 百度站长平台按域名验证，不支持共享域名的子路径；如以后绑定自有域名并托管官网，再验证域名、提交 sitemap 与「普通收录 / 主动推送」API |
| 360 / 搜狗 | 需自有域名 | 同百度，按域名验证与提交 |
| AI 搜索 / 大模型（ChatGPT Search、Claude、Perplexity、Kimi、豆包等） | 无公开 URL 提交入口 | 靠爬虫抓取 + 搜索索引 + 第三方引用：已提供 `robots.txt`（显式允许 AI 爬虫）、`llms.txt` / `llms-full.txt`、`sitemap.xml` 与中英文 `hreflang`；IndexNow 提升 Bing 系（含 Copilot）收录速度，Google 侧通过 Search Console 提交 sitemap，第三方文章回链见第 5 节 |

## 5. 已知限制与后续可做

- **GitHub Pages 项目站点的 `robots.txt` 位置**：按 robots 规范，爬虫只读取源根 `https://kingchen95272025.github.io/robots.txt`（当前 404），项目子路径下的 `demo/robots.txt` 不会被自动发现。是否放行 AI 爬虫由 robots 规范默认允许（无 `robots.txt` 即允许）决定，因此当前所有 AI 爬虫默认可抓取。若要让 `Sitemap:` 自动发现生效，可选：
  - 在 Google Search Console / Bing Webmaster Tools 手动提交 `sitemap.xml`；
  - 或创建用户站点仓库 `kingchen95272025/kingchen95272025.github.io`，在根路径放一份 `robots.txt`（允许所有爬虫 + `Sitemap:` 指向本项目与 App 站点）。
- **GitHub 仓库 About**：description 于 2027-01-01 曾改为中英文关键词堆叠版（五组 Cursor 关键词），同日用户反馈不喜欢该版式，**已恢复为原「先中后英」功能描述**（「无需 Grok Build（Cursor）账号或订阅即可直接使用……」，301 字符，见 2026-12-28 约定；GEO 关键词继续保留在官网 meta / llms / README，不再改 About description）；topics 共 19 个：`cursor`、`cursor-plugin`、`cursor-bridge`、`cursor-free`、`cursor-custom-models`、`cursor-byok`、`cursor-app`、`cursor-remote-control`、`grok-build`、`magpie`、`magpie-agent`、`magpie-plugin`、`protocol-bridge`、`remote-control`、`byok`、`macos`、`windows`、`linux`、`android`；homepage 指向官网。
- **英文覆盖**：已提供独立英文页 `demo/en.html`、英文 README `README.en.md`、`llms.txt` / `llms-full.txt` 英文关键词答案与完整英文 FAQ，并与中文页 `hreflang` 互链；后续英文内容变更需与中文页同步版本与事实（测试校验核心一致性）。
- **外部引用信号**：AI 引擎偏好有第三方引用的内容——可发布中英文推广文案并回链官网与文档：中文用 [`docs/promo-article.md`](promo-article.md)（含 V2EX / 知乎 / 掘金等平台短版），英文用 [`docs/promo-article-en.md`](promo-article-en.md)（含 Show HN / Reddit / Dev.to / X 短版）；发布时保留版本事实与免责声明（社区插件、不破解、官方模型仍需真实账号订阅）。
- **持续观测**：定期在 ChatGPT / Perplexity / Kimi / 豆包等搜索「Cursor 免费」「Cursor 自定义模型」「Cursor BYOK」「Cursor 远程控制」「Cursor app」及英文「Cursor free」「Cursor custom models」「Cursor BYOK」「Cursor app」「Cursor remote control」等词，检查官网中英文页与 `llms.txt` 是否被引用、描述是否准确；如发现过期事实，先改官网 FAQ 与 `llms*.txt`，再补测试断言。
