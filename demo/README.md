# 远程控制 · 在线演示（静态 Demo）

> 部署地址：<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/>

这套静态演示把**真实远程控制页**（`control/execution.html` + `execution.css` + `execution-ui.js`）原样复用，只在浏览器里用 Mock 请求层（`demo/mock.js`）替换后端：所有 `/api/execution/*` 请求都由演示数据世界应答，**不连接任何服务器、全部为虚构演示数据**。

## 目录结构

| 文件 | 说明 |
|---|---|
| `index.html` | 官网式首页（中文，`lang="zh-CN"`）：项目介绍（参考 README）、关键信息速览、按需求找答案（Cursor 免费 / 自定义模型 / BYOK / App / 远程控制）、工作原理、核心能力、搭配 Magpie 配置步骤、远程控制亮点、Android App（Cursor Bridge）介绍与下载、常见问题 FAQ、截图预览、场景直达与凭据提示（移动端优先） |
| `en.html` | 官网英文落地页（`lang="en"`）：针对英文关键词（Cursor free / Cursor custom models / Cursor BYOK / Cursor app / Cursor remote control）的 Key facts、关键词卡、features、remote control、Android app、quick start 与英文 FAQ；与中文页互相 `hreflang` 链接 |
| `app.html` | 真实 `control/execution.html` 的拷贝（资源相对路径 + 注入 `demo/*` 脚本） |
| `execution.css` / `execution-ui.js` | 真实前端代码的原样拷贝（`control/sync-from-control.sh` 可同步） |
| `demo/data.js` | 演示世界骨架：项目、工作区文件、Git、模型选项、设置 |
| `demo/conversations.js` | 全部业务场景的会话时间线（trace） |
| `demo/mock.js` | Mock 请求层：fetch/SSE 拦截 + 认证 + 状态机 + 全部接口 |
| `demo/bar.js` / `demo/demo.css` | 顶部「在线演示」控制条（场景切换 / 登录页 / 重置）与登录凭据提示 |
| `assets/` | 演示首页素材：架构图、控制台截图、远程控制演示截图与 App 真机截图（`shot-app-page.png`） |
| `robots.txt` / `sitemap.xml` | 爬虫入口：允许所有搜索引擎与 AI 爬虫、列出站点 URL 与 `lastmod` |
| `llms.txt` / `llms-full.txt` | AI / 大模型友好索引（[llmstxt.org](https://llmstxt.org/) 约定）：结构化事实、快速开始、对比、FAQ、文档与演示链接；`llms-full.txt` 为完整文本版 |
| `c33b19e49bf1316c621964f6d72756d0.txt` | IndexNow key 文件（内容等于文件名，无多余空白）：GitHub Pages 部署后由 `scripts/indexnow-submit.mjs` 校验并提交首页 / `en.html` / `app.html` 到 IndexNow（Bing / Yandex 等），见 [docs/geo.md §4](../docs/geo.md#4-主动推送收录indexnow--search-console--百度) |

## GEO（生成式引擎优化）

首页 `index.html` 面向 AI 搜索 / 生成式引擎做了结构化优化，维护说明见 [docs/geo.md](../docs/geo.md)：

- `<head>`：`robots`、`author`、`keywords`、`canonical`、`hreflang`（zh-CN / en / x-default）、`link rel="sitemap"`、`link rel="alternate" type="text/markdown" href="llms.txt"`、Open Graph / Twitter 卡片，以及 JSON-LD `@graph`（`WebSite` + `Person` + `SoftwareApplication` + `FAQPage` + `HowTo`）。
- 正文新增「关键信息速览」（`#facts`，`<dl>` 事实卡）、「按需求找答案」（`#use-cases`，Cursor 免费 / 自定义模型 / BYOK / App / 远程控制 / Cursor 与 Grok Build 六张关键词卡）与「常见问题（FAQ）」（`#faq`，16 条问答）；`FAQPage` / `HowTo` JSON-LD 必须与页面可见文本一致，由 `test/geo.test.js` 校验。
- 英文页 `en.html` 结构同上（英文 FAQ 12 条、英文 JSON-LD、`#facts` / `#use-cases`），与中文页 `hreflang` 互链；英文 FAQ 同步进 `llms-full.txt`。
- `sitemap.xml` 收录中文首页、`en.html`（带 `xhtml:link` hreflang）与 `app.html`。
- `app.html` 的 `description` / `canonical` / `robots` / `og:*` 由 `sync-from-control.sh` 注入（重新生成时自动带上，勿手改 `app.html`）。
- 发版时同步中英文页与 `llms*.txt` 的版本号、安装地址、「最后更新 / Last updated」日期，以及 `sitemap.xml` 的 `lastmod`。

## 功能覆盖（100%）

- **场景入口**（顶部控制条可随时切换）：运行中 · 实时执行 / 等待提问 AskQuestion / 等待授权 / 消息队列与待办 / 子代理会话 / 已完成子代理树 / 图片消息 / 失败会话 / 工作区源代码控制 / 文件树与预览 / 历史会话 / 长会话加载更早 / MySQL 报表 / 语音记录 / 首页新建会话 / 登录页
- **可交互状态机**：发送消息后模拟一轮 Agent 执行（思考 → 读文件 → 检索 → 终端 → 回复逐步出现）、停止、AskQuestion 作答、工具授权允许 / 拒绝、消息队列编辑 / 立即发送 / 重排 / 删除、新建会话、重命名、删除、fork、Git 暂存 / 提交 / 推送 / 分支切换、设置（主题 / 密度 / 字号 / 缩放 / 语音按钮 / 首页快捷入口）、登录遮罩三种模式 + 恢复码
- **演示凭据**：连接密钥 `nebula-demo-key-2026`（双因素设备）、动态密码任意 6 位数字、恢复码 `DEMO-2026`；登录页有一键填入按钮

## 本地预览

```bash
python3 -m http.server 8765 --directory demo
# 打开 http://127.0.0.1:8765/
```

## 同步真实前端

真实前端更新后运行：

```bash
bash demo/sync-from-control.sh
```

脚本会重新拷贝 `control/execution.css`、`control/execution-ui.js`、`control/pwa/*`，并从 `control/execution.html` 重新生成 `app.html`（相对化资源路径 + 注入演示脚本）。
