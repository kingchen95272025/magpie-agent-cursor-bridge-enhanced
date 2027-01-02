# Bot 模式 M4 事件与渠道 + M3 剩余界面 实施与双环境真机验收报告

> 日期：2027-01-02
> 范围：M4（事件自动化：通用 webhook + GitHub 轮询 + hooks/connectors 管理 + 渠道连接）+ M3 剩余前端（待办聚合页、显示设置、会话 Bot UI、4 步创建向导、上下文来源 Bot 组、渠道连接页、hooks 管理页、语音绑定）+ 相关后端（语音 `botId`、`homeSections.showBots`、`topMenu` 白名单）。
> 已在隔离环境（13591）完成 API + Web 真机验收，部署到真实 release 并在真实公网（`https://tunnel-1.230350.xyz`，真实 key + 动态码）完成 Web 与 Android 模拟器 App 真机验收。
> 分支：桥接仓 `feat/bot-mode`（`master` 未动，未构建发版）。

## 1. 结论

- **功能完成**：M4 后端（webhook 验签入站、事件规则派发、GitHub 轮询、hooks/connectors 管理、渠道连接探测）、M3 剩余前端（全部界面）与语音 `botId` / 显示白名单均已实现。
- **隔离验收**：API **48/48 PASS**；Web **60/60 PASS**（修复 W16 后 round 2）。
- **真实环境生效**：release 覆盖 9 文件（备份可回滚），重启后 supervisor 拉起 **新 pid 29792**；真实公网 Web 全部通过（含公网签名 webhook → 真实模型 event run `[REAL-BOT] REAL-HOOK-OK` → `bot_done` 通知）；真实 App（模拟器 `RealBridge`）新界面全部正常，通知回归单条 `bot_done`。
- **真机发现并修复 1 个缺陷（W16）**：切到 overview 窗口外的 Bot 旧 chat 后会话头部与切回菜单丢失（`botSessionInfoFor` 仅读 overview 前 5 会话；`openBotSession` 以 overview 判存重试后落入 pendingHome 兜底）→ chats 缓存兜底识别 + 已知 chat 直接 `selectConversation`。
- **测试**：桥接 `npm test` **1223 项 / 1193 通过 / 0 失败 / 30 skipped**；App 无改动（M5 已在 M2 批次完成并推送）。

## 2. 实施内容

### 2.1 M4 后端与相关后端（`control/`）

| 文件 | 行数 | 说明 |
|---|---|---|
| `bot-events.js`（新） | 999 | hooks.json / event-state.json 存储（0600 原子写）；webhook 验签（HMAC-SHA256(timestamp + "." + rawBody)、±300s、`timingSafeEqual`、body≤64KB）、限流（60/min/IP + 全局 300/min）、eventKey 去重（`X-Bridge-Event-Id` > `body.id` > `source:<source>:<sha256(rawBody)>`）、事件匹配（`trigger.source/event`、`filter.contains` 忽略大小写）与异步派发；GitHub 轮询（60s、事件集 5 类、游标/去重、2× 退避至 10min、botMode 关推进游标不派发）；hooks 管理；connectors 探测 |
| `execution-git.js`（改） | — | 通用 `gh api` 封装 `ghApi(args)`（经 `ghProcess` + `withProcSlot` + 既有 gh 探测）、`ghAuthStatus()`、`githubRepoFor(workspace)`、`parseGitHubRepoFromUrl`/`parseGhAuthAccount` |
| `bot-store.js`（改） | — | 导出 `ensureDirPrivate` / `atomicWriteFile` / `atomicWriteJson` 供 bot-events 复用 |
| `execution-server.js`（改） | — | `createBotEvents` 初始化与生命周期（listen 启动、close 停止）；`POST /api/execution/hooks/:source` 在鉴权闸**之前**显式分叉但保留 Host 白名单；hooks/connectors 路由；事件规则来源校验改用 `botEvents.hasSource`；语音 `call/start` 支持 `botId`；返回对象暴露 `botEvents` |
| `execution-voice.js`（改） | — | `buildVoiceInstructions` 追加「当前会话属于 Bot「<name>」；send_task 的任务会发到该 Bot 的 Chat。」；`callStart` 接收 `botName/botId` |
| `execution-ui-settings.js`（改） | — | `homeSections` 增 `showBots`（默认 true，旧配置兼容）；`EXECUTION_UI_TOP_MENU_ITEMS` 追加 `'bot','automation'` |

**新增/扩展 API**（`/api/execution`）：

- `POST /hooks/:source`：验签入站（鉴权前分叉）。成功 `202 {ok:true, accepted:true}`（重复 `duplicate:true`；Bot 模式关 `skipped:true` 不派发不补跑）；`401` 验签失败/超窗（`invalid_signature` / `signature_expired`）；`404` 源未配置/停用；`413 too_large`；`400 invalid_request`；`429 rate_limited` + `retry-after`。
- `GET /bots/hooks` → `{ok, hooks:[{source, enabled, configured, lastEventAt, lastStatus}]}`（永不返回 secret）；`PATCH /bots/hooks/:source {enabled}`；`POST /bots/hooks/:source/secret` → `{ok, source, secret}`（32 字节 hex 仅本次返回；不存在则创建并启用；`github` 内置源 400）。
- `GET /bots/connectors` → `{ok, github:{connected, account, reason?, message?}}`；`POST /bots/connectors/github/connect` → 已登录 `200 connected`，未登录 `409 gh_unauthenticated`（指引 `gh auth login`），无 gh `424 gh_missing`，其它 `502 github_unavailable`（无浏览器 OAuth）。
- `POST /voice/call/start` 可选 `botId`：botMode 关 → `403 bot_mode_disabled`；Bot 不存在 → `404 bot_not_found`；成功先 `ensureHome` 定位 Home Chat 再起语音。

**数据文件**（`~/.config/magpie-cursor-bridge/`，0600）：`hooks.json` `{version, sources:{<source>:{secret, enabled, updatedAt}}}`、`event-state.json` `{repos:{repo:{since, seenEventKeys[]}}, sources, hooks}`（每 seen ≤500 FIFO）。

**GitHub 轮询**：存在启用 `github` 事件规则时 60s 轮询（无规则不调用 gh）；事件集 `issue_opened / issue_comment / pr_opened / pr_merged / ci_failed`；首次启用 `since=now` 不回放；去重 `github:<repo>:<event>:<number>:<updatedAt>`；单 repo 失败退避；botMode 关仍推进游标不派发不补跑。`<untrusted_event>` 动态围栏由既有 `bot-context.js` 提供（本次单测/集成测试覆盖）。

### 2.2 M3 剩余前端（`control/execution.html|css|ui.js` + `demo/` 同步）

- **待办聚合页** `#botNeedsPage`：分段「全部 / 等待回答 / 待授权 / 已完成」（带计数）；数据 = `notifications` pending+events + `bots/runs?limit=20`（不新增后端接口）；等待回答卡（问题摘要 + 去回答跳会话）、待授权卡（允许/拒绝走 `interactions/respond`）、已完成卡（runs + 事件合并去重，查看会话）；入口 = 首页 Bot 区块待办摘要卡（有 pending 时）+ 侧栏 Bot 分组「待办 N」计数（`#sidebarBotNeeds`）；10s 轮询刷新 + 操作后回收。
- **显示设置**：`#displayHomeBots`（`homeSections.showBots`）；`#displayMenuBot` / `#displayMenuAutomation`（功能菜单 `topMenu` 显示配置）；Bot 模式关闭时置灰禁用；旧桥接 404 隐藏入口。
- **会话 UI（Bot 会话）**：summary 首行 `.cx-bot-summary-head`（头像/名称/状态点 + meta）；`#botChatSwitch` Chat 切换 ▾（桌面显示、手机隐藏）；`#botChatMore` 菜单（切换 Chat / 新建 Home Chat / 刷新上下文 / Bot 设置 / 渠道连接 / 暂停·恢复 Bot）；**唤醒来源胶囊**（`bots/events?conversationId=&since=`，eventId 去重，时间线按事件合并 `.cx-bot-wake-chip`）。
- **4 步创建向导**（升级 `#createBotModal` 为整页 `.cx-ws.cx-bot-create-page`）：① 一句话描述/AI 生成/手动模板 → ② 名称/头像色/SOUL + AI 重写 → ③ 工作区/模型/工作方式/提问位置 + AI 建议 → 第 4 步前落库 `createdBot` → ④ 完成页（摘要 / AI 下一步 / 一键建自动化 / 去渠道连接 / 首条消息预填）。
- **上下文来源浮层「Bot 上下文」组**：SOUL / MEMORY / 主题 / 最近刷新 + 刷新上下文（后端 `context-sources` bot 块已有；旧桥接无块不显示）。
- **渠道连接页** `#connectorsPage`：GitHub 卡（状态 + Connect 弹层/`gh auth login` 指引）、Webhook 管理入口、其余渠道「未连接 · 敬请期待」；**hooks 管理页** `#hooksPage`：source 列表（启停、lastEventAt/lastStatus）、新增 source、生成/轮换 secret（明文仅弹层展示一次并清空 DOM）。
- **语音绑定 UI**：Bot 会话发起语音自动附带 `botId`，面板标题显示「与 <Bot> 对话中」。
- 样式仅复用 `cx-*` / `--cx-*`；暗黑与 390×844 移动端适配；`demo/` 同步。

### 2.3 首轮验收发现与修复（W16）

| 现象 | 根因 | 修复 |
|---|---|---|
| 切到 overview 项目窗口外的 Bot 旧 chat（如 658e8867）后，`.cx-bot-summary-head` / `#botChatSwitch` / `#botChatMore` / wake 胶囊全部消失，无法从会话内切回 Home（3.1s 重试后落入 pendingHome 兜底） | overview 每项目仅返回最近 5 个会话，`botSessionInfoFor` 只读 overview 注解；`openBotSession` 依赖 `overviewHasSession` 判存 | `botSessionInfoFor` 增加 `botSessionChatsUi`（`/bots/:id/chats`）缓存兜底识别；`openBotSession` 对已知 chat（缓存/`known`）直接 `selectConversation`；`openBotChatSession` 传 `known:true`、`createBotNewChat` 传 `created:true`、`openBotChat` 预加载 chats。修复后切旧 chat 0.3s、切回 0.73s，overview 轮询后头部保持 |

已知观察（非缺陷）：刷新上下文后 `refreshedAt`（`lastFullAt`）按设计归零；真实 AI 网关偶发 502（有模板回退/重试）；切旧 chat 时服务日志 `agent host interactions watch failed: session not found`（UI 正常）；快速「点 Bot→立刻切 Chat」存在在途 open-home 覆盖竞态（等待落定正常）。

## 3. 隔离环境验收（13591）

- **后端 API**（`/tmp/m4-iso-api-result.json`）：**48/48 PASS**。hooks 管理（secret 仅本次返回、GET 不含 secret、启停、未知源 404、github 内置 400、非法源名 400）；事件规则 + webhook 派发（真实模型 event run completed `ISO-EVENT-OK`、wake `事件 · iso-hook · demo`、`botrun:<runId>` bot_done、automation lastRun、Home Chat 回复）；重复 eventKey 202 duplicate；负例（无签名/错签名/超窗 401、未知/停用源 404、非法 JSON 400、>64KB 413）；filter 不匹配 202 且 `lastStatus=ignored`；botMode 关 202 skipped 不补跑（恢复后同 key duplicate）；connectors（隔离 gh 未登录 → `connected:false`、connect 409 `gh_unauthenticated` 含 `gh auth login`）；语音 botId 门控（403/404/503 engine_offline）；文件 0600 与 JSONL 合法；清理。
- **Web**（`/tmp/m4-iso-web-result.json`，round 2）：**60/60 PASS**。待办聚合页 10/10（真实 pending 触发 → 等待回答卡 → 去回答 → 应答回收；已完成来自 runs）；显示设置 4/4（持久化+恢复）；会话头/切换/chatMore/wake 胶囊（含旧 chat 切换往返、overview 刷新保持）；4 步创建向导（真实 AI 生成 10.8s、AI 重写 Soul 4.8s、一键建自动化、首条消息预填、删除）；渠道连接 7 卡 + gh 指引；hooks 页（iso-hook 一致、iso-hook2 密钥弹层 hex64 不落盘、启停）；移动 390×844 无溢出；console 0 / pageerror 0；清理。待授权段 0 项属环境限制（共享 daemon 权限模型无法触发 exec_approval）。
- 证据/截图：`/tmp/m4-iso-report.md`、`/tmp/m4-iso-web-*.png`（24 张）、`/tmp/m4-iso-api-result.json`、`/tmp/m4-iso-web-result.json`。

## 4. 真实环境部署

- **备份**：`~/.local/share/magpie-cursor-bridge/backups/b2-deploy-0102-060612/control/`（覆盖的 8 个文件）。
- **覆盖**：从仓库 `control/` 拷贝 9 个文件到 `~/.local/share/magpie-cursor-bridge/releases/0.3.95-f728rL/control/`：新增 `bot-events.js`；覆盖 `bot-store.js`、`execution-git.js`、`execution-server.js`、`execution-ui-settings.js`、`execution-voice.js`、`execution.html`、`execution.css`、`execution-ui.js`；逐文件 `cmp` 一致、`node --check` 通过。
- **重启**：`kill 28035` → supervisor（pid 53531）3s 拉起**新 pid 29792**（restarts 2→3）；13590 `/healthz` 200、tunnel-1 200；日志无 `[bot]`/scheduler/hook 报错、无意外 run；数据文件 md5 与基线一致（无意外 automations/runs/events/hooks）。
- **API 冒烟（真实 key + 动态码，8/8）**：`/bots/hooks` 200 `hooks:[]`；`/connectors` github `connected:false`；`connect` 409 `gh_unauthenticated`（含 `gh auth login` 指引——本机 gh GITHUB_TOKEN 无效）；`/bots` 1 个；`/bots/runs` 4 条 completed；pending 0；Home wake 事件 4 条。
- **回滚**：备份 8 文件拷回、删除 `control/bot-events.js`、`kill 29792` 等 supervisor 拉起（≤60s）；数据侧按需删除 `hooks.json`/`event-state.json`（本次保留 `real-hook-verify` 停用状态）。

## 5. 真实公网 Web 验收（`https://tunnel-1.230350.xyz`）

- **Part A 35/35 PASS**：待办聚合（真实 runs 4 条 + 历史 done → 已完成卡；真实 API 发消息 5.0s 触发 ask_question → 等待回答卡 → 去回答 12ms 跳会话 → API 应答 → 2.5s 收尾 → 刷新回收；待授权 0 环境限制）；显示设置（showBots / menuBot / menuAutomation 开关 + 持久化 + 恢复）；会话 UI（summary 首行、Chat 切换列 4 chats、切旧 chat 864fa978 628ms 无重试、切换往返、chatMore 6 项、暂停/恢复、4 条唤醒胶囊、390×844 无溢出且 switch 隐藏）；console/pageerror 0。
- **Part B/B2/B3 全 PASS**（1 OBSERVE：AI 未建议 channels 时「去渠道连接」行按设计隐藏）：Bot 上下文组（SOUL/MEMORY/主题 + 刷新）；4 步向导（真实 AI 生成 9.1s——首次遇网关偶发 502 已模板回退并重试成功；AI 重写 Soul 5.1s 应用；第 4 步前落库；完成页/一键建自动化；首条消息预填逐字一致；临时 Bot 删除与空 Home 清理；UI 删除弹窗）。
- **Part C 22/22 PASS**：连接页 7 卡（GitHub 未连接·连接；Webhook 管理 Hooks；其余 5 渠道「未连接 · 敬请期待」）；Connect 弹层 `gh auth login` 指引 + 重新检测 409；hooks 页生成 `real-hook-verify` 密钥弹层（64 位 hex 仅内存，未打印/未截图）→ UI 启用；UI 5 步向导建事件规则「真实事件验证」。
- **公网 webhook 真实验证**：签名 `POST https://tunnel-1.230350.xyz/api/execution/hooks/real-hook-verify` → **202 accepted**；约 9s 后真实 event run `r-1798843622724-5503` completed，summary `[REAL-BOT] REAL-HOOK-OK`（trigger=event）；`runs.jsonl` +2、`events.jsonl` +1（wake `事件 · real-hook-verify · demo`）；notifications 新增 `bot_done id=botrun:r-1798843622724-5503`（带 botId/botName）；错签名 → **401 `invalid_signature`**；临时规则删除；`real-hook-verify` UI 停用保留。
- 证据：`/tmp/b2-real-web-*.png`（34 张）、`/tmp/b2-real-deploy-web-report.md`。

## 6. 真实环境 App 验收（模拟器 `RealBridge`，412×839）

- **新前端加载 PASS**：CDP 确认 `execution-ui.js?v=0.3.95-17241d-…` 与部署一致，登录态有效，新 DOM（`#botNeedsPage`/`#connectorsPage`/`#hooksPage`/`#sidebarBotNeeds`）齐全，botMode 开启。
- **Bot 入口与新 UI PASS**：首页 Bot 区块；真实 ask_question 后首页待办摘要卡「1 项待你处理 · 1 个等待回答」+ 侧栏「待办 1」（回答后消失）；待办页分段「全部 9 / 等待回答 1 / 待授权 / 已完成 8」（含 5 条真实 runs + 3 条历史 done）；Bot Home summary 首行（头像/名称/「Bot · 空闲」）、手机 `#botChatSwitch` 隐藏、`#botChatMore` 6 项、`.cx-bot-wake` 5 条、上下文来源「Bot 上下文」组（SOUL 135 字符·已注入 / MEMORY 7 条 / 主题 0 / 最近刷新 + 刷新）；渠道连接 7 卡 + `gh auth login` 指引；hooks 页含 `real-hook-verify`（停用/已配置/dispatched）；创建向导整页第 1→2 步（后取消未创建）。
- **真实通知回归 PASS**：临时规则 run `r-1798844380285-4909` completed（`[REAL-BOT] B2-APP-OK`，5.6s）→ App 通知栏仅 1 条「RealBridge · Bot 自动任务完成」；15s 复核仍 1 条；规则已删。
- **稳定性 PASS**：CDP 监听 console error / exception / dialog 均为 0；无崩溃/ANR。
- **收尾 PASS**：`bots.json` 仅原 Bot；`automations.json` 空；`hooks.json` 仅 `real-hook-verify`（停用）；botMode/botNotify/showBots 状态正常；runs 6 / events 6；App 保持 `RealBridge`；模拟器已关闭（App 数据保留）。
- 观察：模拟器快照恢复会先显示 B2 部署前的旧 WebView（`am force-stop` 后冷启动即加载最新前端，既有现象）；App 冷启动默认进入 `MyMac2`（隔离设备）需在设备列表选回 `RealBridge`（`machines.json` 无「当前设备」字段，App 侧可后续改进）。
- 证据：`/tmp/b2-app-*.png|xml|json`、`/tmp/b2-real-app-report.md`。

## 7. 自动化测试

- 桥接仓 `npm test`：**1223 项 / 1193 通过 / 0 失败 / 30 skipped**。新增 `test/bot-events.test.js`（13 用例：webhook 验签/限流/去重/派发、GitHub 轮询游标/去重/退避/botMode 推进不派发、`<untrusted_event>` 断言等）+ `bot-integration.test.js` +4 + `execution-git.test.js` +4 + `execution-ui-settings.test.js` +2 + `execution-voice.test.js` +1 + `execution.test.js` M3 remaining 静态断言（含 W16 修复断言）。
- `demo/` 已 `sh demo/sync-from-control.sh` 同步。

## 8. 当前环境状态与遗留

- **真实环境**：执行服务 pid 29792（13590；supervisor 53531 restarts=3）；`botMode=true`、`botNotify` 全 true、`homeSections.showBots=true`、`topMenu.hidden` 原 7 项；`automations.json` 空；`runs.jsonl` 6 条（M2 4 + 真实 webhook 1 + App 通知回归 1）、`events.jsonl` 6 条；`hooks.json` 含 `real-hook-verify`（停用保留）；真实 Bot「M1 真机测试员」与 Home Chat `b2f9a6cb-…` 保留；模拟器已关闭；备份与回滚见 §4。
- **隔离环境**：13591 pid 63999 保留运行；botMode=true、botNotify 全 true、`homeSections.showBots=true`、`topMenu.hidden=[]`；automations 空；hooks `iso-hook`（启用）/`iso-hook2`（停用）；Bot idle、pending 0。
- **遗留与观察**：
  - **GitHub 渠道真实链路未触发**：本机 `gh` 当前 GITHUB_TOKEN 无效（`connected:false`、connect 409 指引已验证）→ GitHub 轮询真实事件未实测（`gh api` 封装、游标/去重/退避/派发由 `bot-events.test.js` 假 gh 与集成测试覆盖）；用户执行 `gh auth login` 后可在真实环境验证连接与轮询。
  - **待授权（bot_approval / exec_approval）真机未实测**：共享 daemon 会话权限 `workspace_readonly` + deny `Shell/Mcp`，无法触发 exec_approval（隔离与真实一致）；待授权段空态与单测覆盖。
  - **旧桥接 404 降级**：仅静态断言与代码路径，未构造旧版 404 真机验证。
  - 观察项：刷新上下文后 `refreshedAt` 归零（设计语义）；AI 网关偶发 502（有模板回退）；切旧 chat 时服务日志 `agent host interactions watch failed`（UI 正常）；快速「点 Bot→立刻切 Chat」竞态；App 冷启动默认设备为 `MyMac2`（需选回 RealBridge）；模拟器快照旧 WebView；待办页入口仅在 pending>0 显示（设计）。
  - **未做（下一批）**：M6 二期（候选记忆、每晚 tidy-up、只读记忆工具通道 spike）。
  - **发版**：按此前约定「功能完整后再发版」；当前真实环境为本地开发态部署，正式版升级会覆盖 release。

## 9. 提交

- 桥接仓 `feat/bot-mode`：`a5a0473` `feat(bot-mode): 实施 M4 事件与渠道及 M3 剩余界面并完成双环境真机验收`。
- App 仓无改动；`master` 未动；未构建发布。
