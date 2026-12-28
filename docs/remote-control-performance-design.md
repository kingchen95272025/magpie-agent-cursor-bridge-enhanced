# 远程控制页性能与实时性整改技术方案

> **状态**：设计稿已按三轮复核修订（2026-12-28：服务端/前端双代理 + SSE 专项）。**P0、P1（轻量化/分窗/`/call`）与 P1.5（SSE）已按本方案实施，并通过自动化测试（672 项：643 通过 / 0 失败 / 29 Windows 跳过）与本机 + tunnel-1 真机验证（未发版，待统一发版）**。
>
> **依据**：2026-12-28 端到端代码梳理 + 本机只读实测。库在持续增长，实施前需复测：`bridge.db` 约 925MB、`conversations` 170、`messages` 38,929（约 198MB+）、`tool_rounds` 6,543、`tool_round_calls` 13,553、`llm_calls` 1,623；`readExecutionProjects` ≈103ms，完整 `readExecutionState`（主会话 188 步）≈278ms / payload 1,834KB；真实长会话完整 trace 2–3MB，去大字段后的全量 light 仍约 439–640KB（251 rounds / 431 calls 场景）。
>
> **涉及代码**：`control/execution.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/agent-host.js`、`control/execution.html`、`control/execution.css`（不改引擎、不改 `bridge.db` schema、不改鉴权模型）。
>
> **已确认决策**：① 主使用场景为**手机 + Cloudflare 隧道**；② 长会话采用**最近 N 轮 + 加载更早**（`minRounds=24`、`maxSteps=240`）；③ **接受**工具卡片详情懒加载；④ `follow` 默认跟随**保持现状**；⑤ `/api/execution/state` **保留兼容壳一个次版本**；⑥ **SSE 推送纳入本批**（作为本批第三子阶段，轮询保留为回退）。

## 目录

1. [背景与现状根因](#1-背景与现状根因)
2. [目标与验收指标](#2-目标与验收指标)
3. [范围与非目标](#3-范围与非目标)
4. [总体架构](#4-总体架构)
5. [服务端设计](#5-服务端设计)
6. [前端设计](#6-前端设计)
7. [实时性设计与 SSE（本批）](#7-实时性设计与-sse本批)
8. [兼容性与迁移](#8-兼容性与迁移)
9. [分阶段实施与文件清单](#9-分阶段实施与文件清单)
10. [测试计划与验收](#10-测试计划与验收)
11. [风险与缓解](#11-风险与缓解)
12. [决策记录与复核修订](#12-决策记录与复核修订)
13. [降级、兜底与回滚](#13-降级兜底与回滚)

---

## 1. 背景与现状根因

### 1.1 端到端链路（现状）

```
bridge.db（约 925MB）
  │  sqlite()：每条 SQL 启动一个 sqlite3 子进程（control/database.js:281）
  ▼
control/execution-server.js  GET /api/execution/state（:913）
  ├─ [缓存判断之前] interactionsFor(session) → watch 流
  │                 await listQueuedTurns(session) → 每次新建 h2 连接 RPC（:937-941）
  ├─ 文件签名 + 全局 etag + 4 秒 memo（:943-947）
  └─ readExecutionState()（control/execution.js:1247）
       ├─ loadMainProjects() 全量扫所有主会话 / runs / 标题（:386）
       └─ readExecutionTrace() 当前会话全量 step / call / llm（:804）
            主会话 → linkSubagents()（:681）
            子代理 → findParentTask()（:739）+ 标题 + linkSubagents(parent)
  → sendJson 整包（无压缩，:422）
  ▼
control/execution-ui.js
  poll() 1.2s（:26）→ fetchState 带 etag（:1319）
  非 unchanged → render(data)（:8880）
    ├─ renderTimeline(): timeline.textContent='' 全树重建（:8791-8803）
    │    buildFileChanges 全扫（:7016）；每轮 renderMarkdown 重算；展开区重跑高亮/diff
    └─ renderSessions（有签名守卫，通常跳过）
```

### 1.2 已确认的根因清单

| 层 | 根因 | 证据 |
|---|---|---|
| 传输 | 全量聚合快照（projects+active+trace+interactions+queue），单包 1.5–1.8MB，无压缩，全局 etag | `execution-server.js:422/965`；本机实测 1,834KB |
| 服务端 | 缓存判断前先做 Agent Host RPC；每次请求 ~10+ 个 sqlite 子进程；`loadMainProjects` 每次全量重扫；父子关联查询每次重算 | `execution-server.js:937-941`，`execution.js:386/804/681/739` |
| 服务端 | 失败 watch 每 2.5s 重试刷日志（实测日志 6,001 条 `interactions watch failed`） | `agent-host.js:33/944` |
| 前端 | 任一处变化触发整棵时间线 DOM 重建；切换先清空显示骨架；全局单飞导致切会话排在旧请求后 | `execution-ui.js:8791-8803/8810/1415/1420` |
| 实时性 | 无 SSE/WebSocket，仅 1.2s 轮询且间隔从响应结束起算；trace 只读已落库行，无逐字流；`follow` 默认跟随导致默认会话漂移 | `execution-ui.js:26/1415/879`；`execution.js:1040-1120` |
| 缓存 | 无会话级缓存（前后端均无）；全局单个 `memo` 多端互顶；etag 含列表与 trace 全部内容 | `execution-server.js:535/943`，`execution.js:1301` |

---

## 2. 目标与验收指标

| 指标 | 现状 | 目标（P0+P1+P1.5 完成后） |
|---|---|---|
| 已访问会话切换（含父子互切） | 整屏骨架 + 服务端全量重算 + 整包 + 全树重建 | **缓存首帧即时渲染**（无骨架），后台静默校验；服务端命中缓存 < 50ms |
| 未访问会话首次切换 | 全量 trace（1.5–3MB） | 轻量窗口 trace；基准长会话 fixture（≥200 步含大字段）：窗口 JSON ≤ 250KB、gzip 后 ≤ 80KB（实施时按真实 fixture 校准） |
| 运行中内容更新端到端延迟 | 数秒 + 全树重建 | 本地/局域网 ≤ 1.5s；隧道 ≤ 2–3s（P1.5 SSE 目标 ~1s）；只 patch 变化步骤 |
| 1s 级轮询单次载荷（live） | — | 未变化 < 300B；变化 < 2KB |
| 服务端仓库重算频率 | 每次状态请求（约 1.2s 一次） | overview 3–6s（`follow=true` 1.5–2s）；trace 仅指纹变化/切换/操作时重建；DB 文件签名未变时指纹零 SQL |
| 日志噪音 | watch 失败持续刷屏 | 负缓存/退避 + 按（会话+错误）去重冷却；每失效会话每 5 分钟 ≤ 1 条 |
| 长会话首屏 | 全量 188 步含 32K×N 大字段 | 最近 `minRounds=24` 个 round 步骤 + 工具大字段懒加载 + 文件变更统计服务端计算 |
| SSE 推送（本批） | 无 | `fetch` 流 + 25s 共享心跳重验鉴权（失效最长 25s 内断流；同页退出立即断流）；首帧 10–15s/稳态 60s 看门狗；连续 3 次失败回退 1s live 轮询；慢消费者断开 |

---

## 3. 范围与非目标

**范围内**

- `control/execution.js`：会话指纹、trace 轻量化/分窗/按需详情、派生摘要字段、文件变更统计与服务端快照重建。
- `control/execution-server.js`：接口拆分（overview / trace / call / live / stream）、会话级 LRU 缓存、指纹缓存与 single-flight、响应 gzip、静态资源 ETag/304、旧 `/state` 兼容壳。
- `control/execution-ui.js`：会话级缓存、统一响应信封、首帧渲染、请求取消、keyed 增量 DOM patch、分窗与“加载更早”、工具详情懒加载、三循环 + SSE 状态机、follow/pending/滚动修复。
- `control/agent-host.js`：watch 负缓存与退避、订阅回调（供 SSE）、RPC 连接复用。
- `control/execution.html` / `control/execution.css`：加载更早节点、详情占位/错误态、校验进度条、加载更多区样式（遵循现有主题/缩放/移动端体系）。
- 测试：`test/execution.test.js`、`test/agent-host.test.js`、`test/execution-access.test.js`、`test/execution-totp.test.js`、`test/handles.test.js`、`test/nightly/scenarios/performance-baseline.mjs` 等。

**非目标**

- 不改引擎、不改 `bridge.db` schema、不改 `database.js` 清理/统计路径。
- 不改鉴权模型（Host/Origin/Token/Cookie/TOTP），不改隧道托管逻辑，不改 PWA 清单与小米浏览器适配。
- 不做“模型逐字流式输出”：`llm_call_response_chunks` 为空且 trace 不读它，流式 delta 不在可读表中；若要做需引擎/桥接另立项。
- 不改 `follow` 语义（保持现状，但修正在拆分接口下的实现使之不退化）。
- 不做跨设备协同、历史归档等产品功能。

---

## 4. 总体架构

### 4.1 分层原则

1. **资源分离**：项目列表（overview）、会话轨迹（trace）、轻量实时（live）、单卡详情（call）、实时推送（stream）各自独立接口/etag/节拍。切换会话只走 trace。
2. **缓存先行**：服务端按 `conversationId` 做 LRU 缓存 + 会话级指纹（含父子/兄弟关联与 status 计数）；前端按 `conversationId` 做内存缓存（数据 + 滚动 + 折叠 + 草稿/已答状态）。
3. **载荷分层**：trace 只带骨架与摘要（含服务端派生摘要）；大字段走 `/call` 按需加载（`detailHash` 判断失效）。
4. **增量渲染**：前端按 step/call 稳定 key 做 keyed patch；保留折叠/滚动/焦点；密度切换等全局变化走“强制重建”路径。
5. **实时性分层**：本批实现 1s 轻量 `/live` 轮询（回退）+ SSE 推送（默认开启，失败回退轮询）；服务器通过 `stat` 门控、指纹共享缓存与订阅去重控制开销。
6. **克制改动**：保留 `readExecutionState` / `executionEtag` 导出与 `/state` 兼容壳一个次版本；新能力以新增函数/接口为主。

### 4.2 数据流（目标态）

```
                  ┌──────────────────────── 前端（execution-ui.js）────────────────────────┐
                  │ caches: overview | conversations(LRU: trace, live, details, ui)          │
                  └───┬──────────────────┬──────────────────┬───────────────────┬─────────────┘
       overview poll  │      1s live poll│   revision 变化   │  展开/全屏 /call    │  SSE(默认)
                      ▼                  ▼                  ▼                   ▼             ▼
              GET /overview      GET /live           GET /trace (window)   GET /call     GET /stream
                      │                  │                  │                   │             │
        ┌─────────────┴──────────────────┴──────────────────┴───────────────────┴─────────────┴────┐
        │ execution-server.js：overviewMemo / traceCache(LRU, full+light+fileChanges) / streamHub    │
        │   - overview：文件签名 + TTL 兜底；etag 匹配才回 unchanged                                 │
        │   - trace：stat 门控 → 指纹（relatedIds + status counts）→ 命中直接回切片/unchanged         │
        │   - live：复用 traceCache 条目的 live/revision + interactions + queue(2s 缓存)             │
        │   - call：从 full trace 派生详情（before/after + 字段 + detailHash）                       │
        │   - stream：共享 fs.watch + 订阅推送 revision/ live，心跳重验鉴权，关闭清理                 │
        └───────────────────────────────────────┬─────────────────────────────────────────────────┘
                                                ▼
                    execution.js：readExecutionTrace / lightenTrace / sliceTraceWindow / traceCallDetail
                                                ▼
                                           bridge.db（只读）
```

---

## 5. 服务端设计

### 5.1 接口契约

所有新接口沿用现有 `/api/*` 守卫（Host、Origin、Token、Cookie、TOTP 不变）。**统一信封**：所有新接口（含 `unchanged` 与 `/call`）都返回 `now / mode / settingsVersion / host`；`cache-control: no-store`；文本 > 1KB 且客户端接受 gzip 时压缩（SSE 除外，见 5.2）。`/stream` 的 `hello` 与 `ping` 事件携带同一信封，`live / trace-changed / settings-changed` 事件携带 `seq` 与各自字段（见 5.1.7）。

错误约定：
- 参数非法（`conversation` 非法/超长、`round` 缺或超长、含控制字符）→ `400 {ok:false,error,code:'invalid_request'}`。
- 鉴权 → 沿用 `401/403/429/503`。
- `/call` 步骤不存在 → `404 {ok:false,code:'step_not_found',error}`。
- `/trace` 对“尚未落库的新会话”不返回 404、**不回退到其他会话**（见 5.1.2）；旧 `/state` 保留回退行为。
- DB 不存在/缺 schema → 新接口按“空态”返回（`exists:false`），不抛 500。

#### 5.1.1 `GET /api/execution/overview`

用途：项目与会话列表、活跃列表、默认主会话（`follow` 用）、模式与主机信息。

参数：`etag`（可选）。

响应（变更时）：

```json
{
  "ok": true, "etag": "<sha1-24>", "now": 1760000000000,
  "mode": "default", "settingsVersion": 3,
  "host": {"name": "机器名", "system": "主机名"},
  "exists": true,
  "selected": "conv-id 或 null",
  "projects": [ /* 形状同 readExecutionProjects 输出 */ ],
  "active": [ /* 形状同现在 */ ]
}
```

未变化：`{ok:true, unchanged:true, etag, now, mode, settingsVersion, host}`。

缓存：`overviewMemo = {signature, mode, etag, at, data}`。
- 签名 = `executionFileSignature(files)`（db/wal/shm 的 size+mtimeMs）+ `mode`。
- 判定顺序：签名与 mode 未变且 `now - at < 60_000ms`（兜底，防时间戳精度问题）→ 直接使用 memo；请求带 `etag` 且等于 `memo.etag` 才返回 `unchanged`，否则返回 memo 完整数据（带 `memo.etag`）。签名变化 → 重跑 `loadMainProjects`，etag 相同仍可回 `unchanged`。
- `host`、`settingsVersion` 每次现读（不参与 etag）；`mode`（`status.json` 缺失为 `null`）参与 etag，`default↔lite` 变化必须让 etag 变化。
- `pickDefaultMain` 在此计算，结果放入 `selected`。
- `/api/execution/sessions`（加载更多）复用 `overviewMemo` 的完整会话列表（见 5.6）。

#### 5.1.2 `GET /api/execution/trace`

用途：单个会话的轨迹（P0 全量完整字段；P1 起轻量窗口）、导航（父子代理）、会话摘要与 live 状态。

参数：
- `conversation`（必填；合法 id：长度 ≤160、字符集沿用 `CONVERSATION_ID /^[A-Za-z0-9_.:-]{1,160}$/`）
- `before`（可选，不透明游标，见 5.5）
- `minRounds`（P1 起生效，默认 **24**，钳制 1–100；按 `kind==='round'` 步骤计数，含 imported assistant 步骤）
- `maxSteps`（P1 起生效，默认 **240**，钳制 10–1000；最新一个 round 步骤永不截断）
- `etag`（可选）

响应（变更时）：

```json
{
  "ok": true, "etag": "<sha1-24>", "now": 1760000000000,
  "mode": "default", "settingsVersion": 3, "host": {"name": "...", "system": "..."},
  "exists": true, "pending": false,
  "conversationId": "conv-id", "revision": "<traceRevision>",
  "detailMode": "lazy",
  "conversation": { /* 形状不变，统计基于完整 trace */ },
  "navigation": { /* 形状不变：mode/currentId/parent/subagents */ },
  "live": { /* 形状与 readExecutionTrace 的 live 完全一致，含 names/callIds/roundId */ },
  "steps": [ /* P0：当前完整步骤；P1：轻量步骤，仅窗口内 */ ],
  "window": {
    "hasMore": true, "oldestCursor": "base64url(...)",
    "loadedSteps": 46, "totalSteps": 188, "totalRounds": 120,
    "minRounds": 24, "maxSteps": 240, "cursorMissed": false
  }
}
```

分阶段口径：
- **P0**：`detailMode: "full"`；`steps` 为现有完整结构；`window = {hasMore:false, oldestCursor:null, loadedSteps, totalSteps, totalRounds, minRounds:0, maxSteps:0, cursorMissed:false}`（忽略 `before/minRounds/maxSteps`）。
- **P1**：`detailMode: "lazy"`；轻量步骤 + 默认窗口（5.4/5.5）。

特殊状态（均无 `unchanged`）：
- DB 不存在/空库：`{ok:true, exists:false, pending:false, conversationId, revision:"", detailMode, conversation:null, navigation:null, live:{state:"idle"}, steps:[], window:null}`。
- 会话尚未落库（新会话 pending，查询 ID 无 trace 行）：`{ok:true, exists:true, pending:true, conversationId, revision:"", detailMode, conversation:null, navigation:null, live:{state:"idle"}, steps:[], window:null}` —— **绝不回退到默认主会话**（旧 `/state` 保留回退）。前端以“请求的 conversationId 出现 `pending:false` 且 `conversation` 非空”结束 pending。

未变化：`{ok:true, unchanged:true, etag, now, mode, settingsVersion, host, revision, detailMode}`。

etag：基于本次响应窗口内容（`conversation/navigation/live/steps/window/mode` 等）计算；请求 etag 命中且指纹未变 → `unchanged`。因此“列表/其他会话变化”不会改变本会话 trace 的 etag。

#### 5.1.3 `GET /api/execution/call`

用途：按需拉取单个 round 或 call 的大字段详情（P1 懒加载用；P0 可不部署）。

参数：`conversation`（必填）、`round`（必填，**不透明步骤 id**）、`index`（call 序号，call 级详情必填；round 级可省略）、`call`（可选，call id，仅作校验）、`etag`（可选）。

> **ID 校验规则**：步骤 ID / call ID 可能是用户消息 ID（含 `+ / = :`，最长实测 123 字符）、round ID（`uuid:hash:round:N`，最长 55）、assistant 消息 ID（以 `:assistant` 结尾，并非 `runId:assistant:N` 形态，后者不匹配时进入 imported 步骤列表）。因此 `round`/`call`/游标中的 id **只做长度（≤200）与无控制字符校验**，通过 `URLSearchParams` 传参，**禁止沿用 `CONVERSATION_ID` 正则**。
>
> `detailKey`（前端缓存与 `/call` 对应）：round 级 `round:<encodeURIComponent(roundId)>`；call 级 `call:<encodeURIComponent(roundId)>:<index>`（按 `index` 定位，不依赖可能为空的 `call.id`；`call` 仅作一致性校验，不匹配返回 `409/404`）。

响应（变更时）：

```json
{
  "ok": true, "etag": "<sha1-24>", "now": 1760000000000,
  "mode": "default", "settingsVersion": 3, "host": {"name": "...", "system": "..."},
  "conversationId": "...", "round": "...", "index": 2, "call": "...",
  "detailHash": "<与 light trace 中一致的 hash>",
  "thinking": {"text": "...", "truncated": false, "length": 12345},
  "args": {"text": "...", "truncated": false, "length": 1234},
  "fields": { /* 与 normalizeFields 同构，文本补齐；不额外截短 */ },
  "result": {"text": "...", "truncated": false, "length": 567, "isError": false},
  "change": {
    "kind": "StrReplace", "path": "...",
    "knownBefore": true, "fullKnown": true,
    "beforeTruncated": false, "afterTruncated": false,
    "before": "...", "after": "..."
  }
}
```

未变化：`{ok:true, unchanged:true, etag, now, mode, settingsVersion, host, detailHash}`。
步骤不存在：`404 {ok:false, code:'step_not_found', error}`。

说明：
- 详情由 `traceCache` 的 `full` 现算派生（`traceCallDetail(fullTrace, {roundId, index})`），不额外查库；完整 trace 未缓存则先用 `ensureTraceEntry` 构建。
- `fields/args/result/thinking` 返回与 light trace 同构的**完整**对象；前端合并时整体替换该 round/call 对应字段（规则见 6.5）。
- `change` 的 `before/after` 由服务端按完整历史重建文件快照得到，口径必须与现前端 `buildFileChanges` 完全一致（见 5.4）。

#### 5.1.4 `GET /api/execution/live`

用途：轻量轮询（回退）与 SSE 断线后的全量对齐；返回交互（AskQuestion）、排队消息、live 状态、trace revision。

参数：`conversation`（可选；缺省时用 `overviewMemo.selected` 默认主会话；若无则返回 `conversationId:null` 空态）、`etag`（可选）。

响应（变更时）：

```json
{
  "ok": true, "etag": "<sha1-24>", "now": 1760000000000,
  "mode": "default", "settingsVersion": 3, "host": {"name": "...", "system": "..."},
  "conversationId": "conv-id", "pending": false,
  "traceRevision": "<traceRevision>",
  "live": { /* 与 trace.live 完全同构：state/label/model/names/callIds/runId/roundId/startedAt… */ },
  "interactions": [ /* normalizeInteractions 输出 */ ],
  "queue": {"turns": [], "queueRevision": 0}
}
```

- `pending:true`（会话尚未落库）或 `exists:false` 时：`conversationId` 为请求/默认 id、`traceRevision:""`、`live:{state:"idle"}`、`interactions:[]`、`queue:{turns:[],queueRevision:0}`。
- 未变化：`{ok:true, unchanged:true, etag, now, mode, settingsVersion, host, traceRevision}`。
- **revision 同源**：`traceRevision` 必须与 `/trace` 的 `revision` 由**同一函数 `ensureRevision`**（排序去重的 `relatedIds` + `modelConfigsSignature` 指纹；条目命中零 SQL，未命中 1 次 sqlite 单飞）计算；**不因 live/stream 事件构建完整 trace**。`live` 字段由 `readLiveState`（轻量查询：运行中 `llm_calls` / pending `tool_rounds` + calls / running `runs`；缓存条目存在时可直接复用 `entry.live`）产出，形状与 `trace.live` 完全一致（含 `names/callIds/roundId`，测试断言两者一致）。完整 trace 仅在 `/trace`（带 etag）或 `/call` 需要时由 `ensureTraceEntry` 构建。
- `interactions` 来自 `agent-host` watcher 内存（事件驱动）；`queue` 来自 `queueCache`（TTL 2000ms，队列写操作立即失效；失败返回最近缓存并在可选 `error` 字段说明，成功时不带 `error` 字段以匹配旧形状）。**兼容壳 `/state` 不走该缓存**（见 5.1.5）。

#### 5.1.5 `GET /api/execution/state`（兼容壳，废弃）

保留现有响应形状、etag 与全部语义，供已打开的旧页面继续工作，**保留一个次版本**后移除。必须对照现有实现逐项保真：

- 形状：`{ok, exists, selected, projects, active, trace(完整), mode, interactions, queue, settingsVersion, host, now, etag}`；unchanged 时省略 `trace/projects/...` 但保留 `etag/now/mode/settingsVersion/host`。
- `queue` 成功形状严格为 `{turns, queueRevision}`（不得多 `error` 字段）；`interactions` 含 `version/error` 参与 memo 判定。
- **实时性**：`listQueuedTurns` 与 `interactionsFor` 每次现取（测试 `test/execution.test.js:1269` 直接改内存 queue/watch 并断言下一次请求立即可见），不经 `queueCache`；memo 判定沿用现状：`etagParam===memo.etag && signature && mode && watchKey && queueKey && now-memo.at < 4000`。
- 会话缺失/无 trace 时保留 `readExecutionState` 的默认主会话回退（`execution.js:1279-1294`）。
- 性能：兼容壳可复用 `traceCache` 的 `full` 对象与 `overviewMemo` 数据；`executionEtag` 仍对完整状态计算（可缓存“各组件序列化哈希 + 组合”避免每次串行化 3MB trace，但必须保证同一 payload 产生同一 etag）。
- 导出 `readExecutionState` / `executionEtag` 保留不变（测试继续使用）。
- 删除会话时同步清 `overviewMemo`、旧 `memo`、`traceCache`（含关联父子/兄弟条目）与队列缓存。

#### 5.1.6 静态资源缓存头

- `/execution-ui.js`、`/execution.css`、`/sw.js`、PWA 图标：`ETag: W/"<size>-<mtimeMs>"`（或强 ETag）+ `Cache-Control: no-cache`；支持 `If-None-Match`（含多值/弱比较）→ `304`（保留 `ETag`、`Cache-Control`、`Content-Type` 等头，无 body）。
- 页面 HTML 引用 `execution.css` / `execution-ui.js` 时附带 `?v=<version>-<size>-<mtime>` 指纹查询串（2026-12-28 真机实测补充）：Cloudflare 隧道会对 `.js/.css` 下发 `cache-control: max-age=14400`，不带查询串时浏览器 4 小时内不会回源，发版后旧 JS 会继续请求旧接口；带指纹后每次构建 URL 变化即可绕过。`execution.html` 与 manifest 保持 `no-store`。
- 仅对静态资源启用 304，不用于 API/JSON/SSE。

#### 5.1.7 `GET /api/execution/stream`（SSE，本批 P1.5）

- 参数：`conversation`（**必填**，允许尚未落库的 pending 合法 ID；缺失/非法 → 400 JSON，**不回退默认会话**）。
- 鉴权：复用现有 `/api/*` 守卫（含失败限速）；必须 `fetch + ReadableStream + TOKEN header`（同源自动带 Cookie），**不支持 `EventSource`、token 不进 URL**。建连前限额检查（超限在发 SSE 头之前返回 `429 {ok:false, code:'too_many_streams', error}` + `Retry-After`，**不调用 `noteAuthFailure`**）。
- 响应头：`content-type: text/event-stream; charset=utf-8`、`cache-control: no-cache, no-transform`、`connection: keep-alive`、`x-accel-buffering: no`、`x-content-type-options: nosniff`、`referrer-policy: no-referrer`；**不压缩、无 `content-length`**；`res.flushHeaders()` 后**立即**发送 `hello`（不等待 RPC/完整 trace）。
- 事件（每个连接单调递增 `seq`，`hello` 为 0；所有事件 `data:` 为单行 JSON）：

| event | 字段 |
|---|---|
| `hello` | `seq, ok:true, conversationId, exists, pending, traceRevision, live, interactions, queue, mode, settingsVersion, host, now` |
| `live` | `seq, conversationId, traceRevision, live, interactions, queue, pending, exists`（< 2KB） |
| `trace-changed` | `seq, conversationId, traceRevision` |
| `settings-changed` | `seq, settingsVersion` |
| `ping` | `seq, now, mode, settingsVersion, host`（25s 共享心跳） |
| `error` | `seq, code:'auth'|'too_many_streams'|'internal', message`（`auth`/`internal` 后服务端 `res.end()`；`too_many_streams` 仅出现于建连前 429 JSON，不出现在流内） |

- pending 会话：`hello` 发 `exists:true/false, pending:true, traceRevision:'', live:{state:'idle'}, interactions:[], queue:{turns:[],queueRevision:0}`；**不启动** watcher/queue 轮询（或启动但不记录错误），DB watch 检测到会话行后发 `pending:false` + `live`/`trace-changed` 再挂载 watcher/queue。
- 生命周期、鉴权重验、背压、限额、事件源、清理与降级见 7.2。

### 5.2 响应压缩

- `sendJson` 增加自动压缩：解析 `Accept-Encoding` 的 token（忽略 `gzip;q=0`）；`bodyText.length > 1024` 且接受压缩时，用 Node 内置 `zlib.gzipSync`（level 4–5 或默认）压缩，设 `content-encoding: gzip`、`content-length`、`vary: Accept-Encoding`。小响应（所有 `unchanged`、未变 live）不压缩。
- 只用 `gzip`（Node 与 Bun 均兼容，仓库已有 `node:zlib` 使用先例 `lib/engine-assets.js:5`、`lib/execution-tunnel.js:5`）；brotli 非必需、不默认启用（Bun 兼容性未验证）。大包（兼容壳/首包 trace）如 sync 压缩耗时明显，可改异步 `gzip`（回调/promise）避免阻塞事件循环；实施时按基准选择。
- SSE 通道不压缩。
- **Cloudflare 隧道待实测**：Cloudflare 可能已对 JSON 自动压缩；实施前经快速与固定隧道分别用 `curl -D- -o /dev/null -H 'Accept-Encoding: gzip'` 核对 `content-encoding`。源站 gzip 对局域网/直连确定有效，并可减少经隧道回源体积。

### 5.3 缓存与失效

#### 5.3.1 会话级指纹（修订版）

新增 `conversationFingerprint(dbPath, conversationIds)`（`execution.js`），一次 SQL 批量取多个会话的结构化指标。**设计要求**：

1. 不依赖 `MAX(status)`（字典序会被 `settled/running` 掩盖）与单一 `MAX(时间戳)`（无法感知旧行更新、同毫秒完成）：每表用 `COUNT(*)` + **时间戳求和**（`SUM(ts - 基准)`，`CAST(... AS TEXT)` 输出避免 >2^53 精度丢失）+ **状态计数** + `MAX(rowid)`。
2. `tool_round_calls` 必须纳入状态计数（`pending`/`completed`/`error` 等）与 `completed_at_ms` 求和（`live` 与 pending 工具显示依赖）。
3. `messages` 纳入 `COUNT(*)`、`SUM(created_at_ms - 基准)`、`MAX(rowid)`；另加 `SUM(length(CAST(payload_json AS BLOB)))` 作为内容长度签名（覆盖“原地编辑重发但无新行/无时间戳变化”的极端情况；若实测该聚合对大会话开销过高，则降级为“单测锁定编辑重发为追加语义 + 30s 安全网”，并在风险表登记）。

```sql
WITH ids(id) AS (VALUES ('a'), ('b'))
SELECT ids.id,
  c.updated_at_ms, c.active_run_id,
  (SELECT COUNT(*) FROM runs r WHERE r.conversation_id = ids.id) AS runs_n,
  (SELECT CAST(COALESCE(SUM(r.updated_at_ms - 1700000000000), 0) AS TEXT) FROM runs r WHERE r.conversation_id = ids.id) AS runs_sum,
  (SELECT COUNT(*) FROM runs r WHERE r.conversation_id = ids.id AND r.status = 'running') AS runs_running,
  (SELECT COUNT(*) FROM tool_rounds tr JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id) AS rounds_n,
  (SELECT CAST(COALESCE(SUM(tr.updated_at_ms - 1700000000000), 0) AS TEXT) FROM tool_rounds tr JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id) AS rounds_sum,
  (SELECT COUNT(*) FROM tool_rounds tr JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id AND tr.status = 'pending') AS rounds_pending,
  (SELECT COUNT(*) FROM tool_round_calls rc JOIN tool_rounds tr ON tr.round_id = rc.round_id JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id) AS calls_n,
  (SELECT CAST(COALESCE(SUM(rc.completed_at_ms - 1700000000000), 0) AS TEXT) FROM tool_round_calls rc JOIN tool_rounds tr ON tr.round_id = rc.round_id JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id) AS calls_sum,
  (SELECT COUNT(*) FROM tool_round_calls rc JOIN tool_rounds tr ON tr.round_id = rc.round_id JOIN runs r ON r.run_id = tr.run_id WHERE r.conversation_id = ids.id AND rc.status = 'pending') AS calls_pending,
  (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = ids.id) AS msg_n,
  (SELECT CAST(COALESCE(SUM(m.created_at_ms - 1700000000000), 0) AS TEXT) FROM messages m WHERE m.conversation_id = ids.id) AS msg_sum,
  (SELECT COALESCE(MAX(m.rowid), 0) FROM messages m WHERE m.conversation_id = ids.id) AS msg_rowid,
  (SELECT CAST(COALESCE(SUM(length(CAST(m.payload_json AS BLOB))), 0) AS TEXT) FROM messages m WHERE m.conversation_id = ids.id) AS msg_chars,
  (SELECT COUNT(*) FROM llm_calls l WHERE l.conversation_id = ids.id) AS llm_n,
  (SELECT CAST(COALESCE(SUM(COALESCE(l.finished_at_ms, l.created_at_ms) - 1700000000000), 0) AS TEXT) FROM llm_calls l WHERE l.conversation_id = ids.id) AS llm_sum,
  (SELECT COUNT(*) FROM llm_calls l WHERE l.conversation_id = ids.id AND l.status = 'running') AS llm_running
FROM ids LEFT JOIN conversations c ON c.conversation_id = ids.id
ORDER BY ids.id;
```

- 性能基线：上述查询（不含 `msg_chars`）在本机 925MB 库实测 3 个会话约 18–20ms、6 个会话约 10–20ms，`EXPLAIN QUERY PLAN` 均走索引；冷启动首次约 90ms。`msg_chars` 需实测；若超 30ms 则改按需策略（见上）。
- **`stat` 门控**：每条目记录上次检查时的 db/wal/shm 文件签名；若 stat 未变且未到 30s 安全网 → 跳过指纹 SQL 直接复用缓存（空闲期零 SQL）。DB 有任意写入会改变 wal/shm 的 size/mtime，触发指纹计算。
- **`relatedIds` 动态派生**：每次指纹检查从当前 `light.navigation` 动态生成（自身 + parent + navigation.subagents），排序去重后查询，不冻结。
- **未解析子代理标记 `unstable`**：主会话存在未解析 Task（round 内 Task call 无 `subagent`）或子代理 `navigation.parent === null` 时，条目置 `unstable:true`：除自身/已知关联指纹外，叠加一个**廉价全局会话签名**（`SELECT COUNT(*), SUM(updated_at_ms - 基准), MAX(updated_at_ms), MAX(rowid) FROM conversations`，实测 ~0.01s；禁止每轮跑 0.84s 的 `instr(payload_json,'Task subagent')` 候选扫描），签名变化即重建条目；同时把该条目安全网 TTL 缩短为 2–3s。这样新子会话出现/parent 结果写入能在秒级被发现，而不是等 30s。
- **revision 统一算法**：`revision = sha1(JSON.stringify([sortedFingerprintRows, modelConfigsSignature])).slice(0,24)`，所有路由共用同一函数；`modelConfigsSignature` = `readModelConfigs` 结果（缓存 30s，legacy 无 `preset_*` 列时回退）的规范化哈希；配置变化最迟 30s 反映到 revision。
- **short cache + single-flight**：指纹结果按会话共享缓存 500–800ms；同一会话的条目构建用 `entry.building` Promise 单飞，并发请求复用同一个构建。
- **`ensureRevision` / `ensureLive` / `ensureTraceEntry` 分层**：`ensureRevision(conversationId, {force})` 只算指纹并产出 `revision`（`exists/pending` 判断用轻量查询）；`ensureLive(conversationId)` 只算 live 状态；`ensureTraceEntry` 才构建 `full + light + fileChanges`。`/live` 与 `/stream` 只调用前两者；dirty 事件只触发 `ensureRevision`，**绝不因推送事件重建完整 trace**。
- **dirty 事件绕短缓存**：`fs.watch` 标记 dirty 的会话强制跳过 500–800ms 指纹短缓存；按 `relatedIds` 并集批算指纹、按会话 single-flight、并发限制 1–2。
- **订阅 pin**：被 SSE 订阅的会话在 `traceCache` 做 pin/引用计数（或把 revision/live 元数据放在 LRU 之外），避免切会话时被 LRU 淘汰造成抖动；最后一个订阅断开后解除 pin。
- **失败降级**：db 不存在/缺表/查询报错时返回稳定占位（`{exists:false}` 路径或标记 `stable:false` 跳过缓存），不阻塞页面；`model_configs` 缺失沿用现有回退。

#### 5.3.2 服务端缓存结构（`execution-server.js` 闭包内）

```
overviewMemo: {signature, mode, etag, at, data}                        // 单条，TTL 兜底 60s
traceCache: LRU Map<conversationId, {
  relatedIds: string[],            // 动态派生记录
  unstable: boolean,
  fingerprint: string,
  revision: string,                // 与 /live、/trace 的 revision 同源
  at: number,                      // 安全网 30s（unstable 条目 2–3s）
  fileSigAtCheck: string,          // stat 门控
  mode: string|null,               // default/lite 变化需重建
  full: object,                    // 完整 trace（P1 详情派生）
  light: object,                   // 轻量 trace（P0 可与 full 同）
  fileChanges: Map<callKey, change>, // P1：{kind,path,knownBefore,fullKnown,beforeTruncated,afterTruncated,added,removed}
  bytes: number,                   // 用 Buffer.byteLength 估算（full+light+details）
  building: Promise|null,          // single-flight
}>
// 上限：最多 6 个会话 或 累计 24MB（按字节估算；full+light 都计入）。淘汰时 abort/清理派生 Promise。
queueCache: Map<conversationId, {value, at}>                            // 仅 /live（与 SSE）使用，TTL 2s；兼容壳 /state 不走
```

- 指纹命中流程：先 `stat` 文件签名（无变化且未超安全网 → 直接用条目）→ 否则算指纹（`stat` 变化时）→ 相同则更新 `at` 复用；不同或未命中 → `ensureTraceEntry`（single-flight）重建 `full` + `light` + `fileChanges`，更新条目与 LRU。
- 首次构建子代理条目时用 `readExecutionTrace` 得到 `navigation` 后再计算 `relatedIds/unstable`；后续每次检查动态派生。
- **删除会话**：`/sessions/delete` 清理目标及所有关联条目（父会话、兄弟子代理）在 `traceCache`/`queueCache` 的缓存，关闭对应 watcher，重置 `overviewMemo` 与旧 `memo`（沿用现逻辑并迁移为统一 `invalidateConversation(id, relatedIds)`）。
- 所有 TTL/安全网统一使用 `createExecutionServer` 已注入的 `now()`（`execution-server.js:525`），便于确定性测试。

#### 5.3.3 失效矩阵

| 资源 | 失效条件 | 检查成本 |
|---|---|---|
| overview | 文件签名变化或 mode 变化（TTL 60s 兜底） | `stat` +（变化时）`loadMainProjects` |
| trace / call | 关联会话指纹（含 status 计数/求和）变化、`modelConfigsSignature` 变化、`unstable` 全局签名变化、安全网（30s / 2–3s）、mode 变化、会话删除 | `stat` 无变化 0；变化时 1 次 sqlite（约 20ms） |
| live | `ensureRevision`（条目缓存/stat 门控）+ `ensureLive`（条目存在复用 `entry.live`，否则轻量查询；不构建 full trace）；interactions 事件驱动；queue TTL 2s + 写操作失效 | 缓存命中 0；queue 未命中 1 次 RPC |
| stream | 同 `ensureRevision`/`ensureLive`（不触发 full trace）；DB dirty（文件名过滤、绕短缓存）+ 2–3s stat 兜底 + settings 广播 | 事件驱动 |
| 静态资源 | 文件 mtime+size ETag | `stat` |

### 5.4 Trace 轻量化与懒加载边界（P1）

`lightenTrace(fullTrace)` 产出轻量投影 `light`，同时保持 `full` 供详情派生；并一次性算好派生摘要与文件变更统计（存入缓存条目，请求时不再重复算）。

**通用文本延迟规则**

- 新增 `LIGHT_TEXT_KEEP = 2048`（字符）：工具 `fields` 中的文本字段（`normalizeFields` 的各 text 对象与 `query/questionsRaw/todosRaw` 等 plain 字段）文本长度 ≤ 该值**原样保留**（保持现有形状，减少摘要回归）；超过该值的文本置空并标记 `deferred:true`，同时保留 `truncated/length`。
- `args.text`、`result.text`、`thinking.text` 一律延迟（通常很大）；`LIGHT_TEXT_KEEP` 同规则用于 `fields` 文本。
- 保持 `fields` 现有形状不变（`query/questionsRaw/todosRaw` 仍为字符串；超限时置空并新增 `fieldMeta` 标注），避免大范围改前端读取点；在 `call` 上新增 `fieldMeta: {字段名: {length, truncated, deferred}}` 供 UI 判断（如“较长”提示、是否走详情）。
- 助手正文 `round.text`（用户要读）默认保留（受 `FIELD_CAP` 32K 限制）；若实施时按真实长会话 fixture 实测 24 轮正文导致窗口超出验收阈值，再启用同一延迟规则（`round.text.deferred`，接口与前端按 meta 兼容预留）。

**服务端派生摘要（`lightenTrace` 时基于完整数据算一次，放入 `call`）**

```json
"preview": {
  "commandHead": "首行 ≤200 字（Shell 标题）",
  "queryHead": "搜索词/查询摘要",
  "sqlHead": "MCP SQL 预览",
  "firstQuestion": "AskQuestion 首问",
  "resultLines": 123,
  "resultHead": "结果首行 ≤200 字",
  "resultCancelled": false,
  "todos": {"total": 5, "completed": 2, "active": 1, "waiting": 2},
  "targetScope": "computer 目标 scope",
  "datetimeStamp": "从结果提取的时间戳（Datetime）"
}
```

- `call` 保留/新增：`index,id,name,summary,status,completedAt,durationMs,args:{length,truncated,deferred},result:{isError,length,truncated,deferred},fields,fieldMeta,preview,change,subagent,detailKey,detailHash`。
- `change` 统一定义：`{kind, path, knownBefore, fullKnown, beforeTruncated, afterTruncated, added, removed}`（P1 起下发；`before/after` 正文仅 `/call` 返回）。
- round 保留：`kind,id,runId,index,at,updatedAt,status,modelCallId,text,llm,calls`；`thinking` 在 `length>0` 时下发 `{text:'', truncated, length, deferred:true}`（无思考则不下发或 `length:0`；前端按 `length/deferred` 判断是否渲染折叠行）；round 级 `detailKey`/`detailHash` 随步骤下发。
- `detailHash`：轻量投影时由“round.updatedAt + call.status + completedAt + args.length/truncated + result.length/truncated/isError + 各 fields 的 length/truncated + 名称/序号”等稳定字段哈希得到；`/call` 响应返回同一 hash。前端将其纳入 step 签名与 details 缓存键：hash 变才重拉详情（避免“pending→完成”后沿用旧缓存）。

**前端消费清单核对（轻量化后摘要仍依赖 → 方案覆盖）**

| 卡片/函数 | 仍需要的数据 | 方案覆盖方式 |
|---|---|---|
| 思考 `renderRoundStep`/`renderThought` | 存在思考且 `thinking.length/truncated/deferred`；正文走详情 | 按 `length/deferred` 渲染折叠行（**不能只看 `.text`**） |
| Write `renderWriteCall` | `fields.path/contentsLines/contents.{length,truncated}`；`change.{knownBefore,added,removed}`；全屏/预览/错误体走详情 | 摘要改用 `call.change`；全屏/预览异步 `ensureDetail` |
| StrReplace `renderReplaceCall` | `fields.path/replaceAll/oldString,newString.{length,truncated}`；`change.{knownBefore,fullKnown,added,removed}` | 增加 `fullKnown`（`before/after` 是否都已知，现 `:7674` 使用） |
| Delete `renderDeleteCall` | `fields.path,status,durationMs,result.isError` | 已覆盖 |
| Read `renderReadCall` | `fields.path/offset/limit`；`result.{length,truncated,isError}`；行数 | 用 `preview.resultLines`；Markdown 预览按钮用 `resultLines>0` |
| Shell `renderShellCall` | `fields.description`；标题；结果长度 | 标题用 `call.summary`/`preview.commandHead`；全屏条件用 `length>0` |
| Grep/Glob/WebSearch/WebFetch `renderSearchCall` | `fields.*`；`resultLines`；WebSearch 查询词 | `preview.resultLines/queryHead`；注意 `query` plain 形状 |
| Task `renderTaskCall` | `fields.description/prompt.{length,truncated}`；`subagent`（保留）；取消判定 | `preview.resultCancelled`；`subagent` 保留在 call |
| AskQuestion `renderAskCall` | `fields.title`；首问标题 | `preview.firstQuestion`/`call.summary`；表单由 `live.interactions` 驱动 |
| TodoWrite `renderTodoCall` | 总数/完成/进行中/等待 | `preview.todos` |
| UpdateCurrentStep `renderStepCall` | `fields.currentStep/completedSubtitle`；`finalSummary.{length,truncated}` | 存在判断用 `length>0`（不再用 `summary.text`） |
| Datetime `renderDatetimeCall` | `fields.timezone`；时间戳 | `preview.datetimeStamp` |
| Computer `renderComputerCall` | `target.scope` | `preview.targetScope` |
| MySQL/MCP `renderMcpCall` | `fields.database/table`；SQL/query 摘要 | `preview.sqlHead`/`queryHead` |
| Generic/MCP `appendArgsResult` | 参数/结果正文与“显示前 X / 共 N 字符” | 详情到达后渲染；提示用 `args.length/result.length` |
| 文件全屏/引用 | `fields.path`；`change.before/after` | 详情提供；`openFileRef` 捕获当前 entry |

**文件变更统计（服务端实现，必须与现有前端逐条对齐）**

现有规则（`execution-ui.js:7016-7090`）：
- Read：`success && !offset && !limit && !result.truncated` 才记录快照。
- Write：`knownBefore = Boolean(snapshot && !snapshot.truncated)`；`afterTruncated = contents.truncated`；仅 `success && !afterTruncated` 更新快照。
- StrReplace：`before/after` 未知时为 `null`（不是 `''`）；`beforeTruncated = oldString.truncated || newString.truncated`；`after` 由快照替换得到**不额外截断**（可能超过 `FIELD_CAP`）；仅成功且 old/new 未截断时更新快照；`fullKnown = before !== null && after !== null`。
- Delete：`knownBefore = Boolean(snapshot)`（不看 truncated）；成功才删除快照。
- 待定/失败调用不更新快照。
- 行级 diff：`computeLineDiffRows` 先剪公共前后缀；剩余中间段 `oldMid.length * newMid.length > 2,000,000` 退化为全删全增；`lcsDiffRows` 平局时 `table[i+1][j] >= table[i][j+1]` 先输出 del；`splitLines` 规范化 CRLF 并去尾部空行。
- 服务端在 `lightenTrace` 时一次性按上述规则遍历全量步骤，产出 `fileChanges` Map（`added/removed` 等统计 + 重建快照），存缓存条目；`/call` 的 `before/after` 直接取自该结果，不在请求时重复算 LCS。LCS 同构实现加“同一输入前后端结果一致”的对照测试（平局、2M 回退、CRLF/尾换行、offset/limit、replaceAll、错误/待定、knownBefore=false）。

### 5.5 分窗与“加载更早”（P1）

- 默认窗口：`minRounds=24` 个 `kind==='round'` 步骤（含 imported assistant 步骤），`maxSteps=240` 兜底；最新一个 round 步骤永不截断；窗口最早步骤若为用户步骤之外，向前补紧邻的一个用户步骤（可能使步数达到 `maxSteps+1`）。
- 排序与比较器：沿用后端现有排序（`at` 升序 → `user` 在 `round` 前 → `String(id).localeCompare` 保持与现实现一致；实现时把排序与游标定位抽成同一个 `compareSteps`，避免两处口径漂移）。同 `created_at_ms` 重复组已有实例，必须有测试。
- 游标：`oldestCursor = base64url(JSON.stringify({v:1, conversationId, at, kind, id}))`（不透明字符串；`id` 不限制字符集，但编码后安全）。请求 `before` 在当前完整步骤列表中按 `(kind,id)` 查找锚点：
  - 找不到 / 解码失败 / `conversationId` 不匹配 → 忽略 `before`，返回最新窗口并置 `cursorMissed:true`；
  - 找到 → 取锚点之前最多 `minRounds` 个 round（及前补用户步骤、`maxSteps` 约束）。
- `hasMore === false` 时 `oldestCursor:null`。`window.totalSteps/totalRounds` 用于提示。
- 前端 prepend 时按 `(kind,id)` 去重；若锚点仍存在但会话被编辑重发导致锚点之前内容变化，依赖锚点缺失→`cursorMissed` 或后续 `revision` 变化触发重新校验；文档接受该边界并在测试中覆盖“编辑重发后加载更早”。
- 聚焦定位（`focusReturn` 指向的 Task 卡不在窗口内）：前端自动连续请求上一页（最多 5 页）直到命中该 `taskCallId`/子代理，仍未找到则回退最新并保留原“返回主代理”按钮；不新增服务端 `around` 参数。

### 5.6 服务端附带开销收敛

1. **watch 负缓存/退避（保留及时性）**
   - 失败退避：2.5s → 5s → 10s → 30s → 60s（上限 60s）；同一会话同一错误文本的日志 5 分钟内只打 1 条（满足“每失效会话每 5 分钟 ≤1 条”）。
   - **重置条件**（任一满足则清失败计数立即重试）：① 该会话条目重建（指纹/revision 变化，由 server 调用 `control.noteSessionChanged(sessionId)`）；② 用户操作该会话（发送/停止/回答/入队/队列编辑等控制端点）；③ 客户端切到该会话首次请求（`force` 一次）；④ daemon socket 路径出现或变化（无→有、重启）；⑤ `onEvent` 收到新数据；⑥ `onEnd` 正常结束（与 `onError` 区分，正常结束按原逻辑重连且不记失败）。
   - 影响评估：正常会话 watcher 长连接保持，AskQuestion 实时到达；仅“daemon 短时不可用/会话不存在”才走退避；DB 有写入触发 reset，避免真实交互被 60s 退避挡住。
2. **`agent-host.subscribe` 生命周期（供 SSE）**
   - watcher 条目新增字段：`subscribers: Set<listener>`、`retryTimer`、`notifyTimer`、`idleTimer`、`lastNotifyKey`、`retryFailures`。
   - `subscribe(sessionId, listener)`：校验 id/listener；取得或创建条目；加入 `subscribers` 并立即 `touch` + ensure watcher；首次以当前快照回调 `{interactions, version, error, closed}`；返回幂等 `unsubscribe`。**无 socket 时不抛错**：保留条目与订阅者，置可读 error 并走退避重试。
   - `interactionsFor(sessionId)` 保持旧返回形状与 `/state` 测试语义；空闲回收只清理 `subscribers.size === 0 && now - at > WATCH_IDLE_MS` 的**其他**会话；**有订阅者的条目永不被空闲回收**；当前会话 `watch(id)` 继续 touch。
   - `ensureWatcher(entry)`：仅当 socket 变化或 `closed && now >= retryAt` 时重建；重建时保留上一次 `interactions` 快照；`onEvent` 更新快照、`version++`、清 `error`、清重试计数、`at=now`，订阅者通知去抖 50–100ms（只发最新快照）；`onError/onEnd` 保留快照、置 `closed`、设 `retryAt`、通知订阅者 error/end 变化，**仅当 `subscribers.size > 0` 时安排重试定时器**（`.unref()`）；退避 2.5s→5s→10s→30s→60s。
   - 取消最后一个订阅者：清除 `retryTimer/notifyTimer`，保留/启动 60s `idleTimer`（`.unref()`），到期仍无订阅再关闭 watcher 并删 map；若仍有 `/state` 轮询，下次 `interactionsFor` 会重建。
   - `deleteSessions({sessionIds})` 成功后关闭对应 watcher 并通知订阅者 `closed`；`closeWatcher` 清除 `retryTimer/notifyTimer/idleTimer`、close stream、标记 closed（幂等）；订阅回调异常必须捕获，不影响其他订阅者。
   - `control.close()`：关闭所有 watcher、清全部定时器、把订阅者标记 closed/清空集合、关闭共享 http2 session；重复调用安全。
3. **`rpcCall` 连接复用**
   - 导出签名不变；内部按 socketPath 管理共享 http2 session（引用计数 + 空闲关闭定时器 `.unref()`）；单请求只 `request.close()`，**不 `client.close()`**；session 的 `error/close/goaway` 只清理该 session 并让所有 pending 请求快速失败；超时不销毁共享 session；**非幂等操作（SendAction 等）断线不自动重试**；`control.close()` 关闭全部共享 session。测试覆盖共享/并发/GOAWAY/服务端关闭/无泄漏。
4. **队列调度（/live 与 SSE 共用）**
   - `streamHub` 级**单个** 2s 调度器（仅在至少一个流存在时运行，`.unref()`），维护活跃会话集合与 `queueJobs: Map<id, Promise>` single-flight；每个 tick 收集唯一 `conversationId`，并发 1–2 调用 `listQueuedTurns` 写回 `queueCache`；比较 `queueRevision + 规范化 turns JSON 哈希`，变化才向订阅者推 `live`。
   - `/live` 与 SSE 共用 `queueCache`/single-flight；TTL（2000ms）≤ 轮询间隔，tick 直接刷新过期缓存不再二次命中；兼容壳 `/state` 不走该缓存。
   - 队列写端点（edit/cancel/send-now/reorder）成功后立即失效 `queueCache` 并触发一次即时刷新/推送；失败（如 409）也失效避免旧状态残留；pending/无会话不轮询。
   - daemon 不可用或 `session not found`：保留最近成功缓存，在 `live.queue` 上附带可选 `error`（仅错误状态变化时推送，不每 2s 刷屏），退避 2s→5s→15s→30s（socket 出现/写操作/用户切换重置）；**不得发送关闭流的 `event: error`**；前端保留 `queueDrafts/queueEditing` 不被空 `turns` 清空。interactions watcher 无 daemon 同理：保留最后交互快照 + 可选 `interactionError`，不静默清空已有问题表单。
5. **设置/主机广播**
   - `PUT /api/execution/settings` 与 `POST /settings/migrate` 在 `changed:true` 后调用 `streamHub.broadcastSettings(version)`（`settings-changed` 事件），实现跨设备即时同步，不等 overview 轮询。
   - 心跳 `ping` 携带 `now/mode/settingsVersion/host`；每次 tick 只读一次 `readForEnforcement`（及失败降级所需信息）、「按需」读一次 TOTP store，再逐流校验。
   - **不实现 `overview-changed`**：overview 继续由 1.5–6s 轮询驱动（`follow` 依赖 overview 轮询）；避免每个 WAL 写入触发 `loadMainProjects` 风暴。
6. **写路径与 `/sessions`**
   - `/sessions` 分页复用 `overviewMemo` 的完整会话列表（`loadMainProjects` 结果）而非每次重扫。
   - `/message`、`/sessions/new` 等写路径中仅为取 workspace/模型而调用的 `readExecutionTrace`，改为复用 `ensureTraceEntry` 缓存或轻量 SQL。
   - `readModelConfigs` 全局缓存 30s 并纳入 revision（legacy 列回退保留；配置变化最长 30s 生效，文档明示）。
7. **SQL 子进程**：P0 依靠缓存把查询次数降下来（overview 3–6s 一次、trace 仅变化时、`ensureRevision` 有 stat 门控）；P1.5/P2 评估多条 SQL 合并为单次 sqlite3 调用或常驻只读 worker（不达标不做，遵循克制原则）。

---

## 6. 前端设计

### 6.1 状态模型与会话级缓存

现状：`state.data` 单对象；`state.folds/foldOverrides/mdPreview/moreOpen/seen/fileChanges` 等全局，切换会话时整体清空（`execution-ui.js:8891-8902`）；`render(state.data)` 有 4 处直接调用（密度 `:232`、`resetDisplaySettings:375`、`applyRemoteSetting:2122` 等）。

目标：

```js
state.caches = {
  overview: {data, etag, at},
  conversations: LRU Map<conversationId, {
    trace: object, etag, revision, detailMode,
    window: {hasMore, oldestCursor, cursorMissed, loadedSteps, totalSteps},
    live: {interactions, queue, live, traceRevision, etag, loaded: true},
    details: Map<detailKey, {data, etag, detailHash}>,
    ui: {
      scrollTop, scrollMode,          // 恢复滚动用（见 6.3）
      foldsOpen, foldOverrides, mdPreview, moreOpen, seen,
      answeredInteractions, answeredCalls, askDrafts,
      queueEditing, queueDrafts, queueBusy, queueError,
      focusReturn
    },
    pending: {trace: AbortController|null, details: Map<detailKey, Promise>},
    evicted: false
  }>
}
```

- **统一入口 `applyEnvelope(data)`**：所有响应（overview/live/trace/call/stream 握手，含 `unchanged`）都调用它处理 `now → clockOffset`、`mode`、`settingsVersion`（变化即 `checkSettingsRevision()`）、`host`、`error/tokenStale`；避免旧 poll 里散落的逻辑漏接。
- **`state.data` 唯一来源**：`buildViewData()` 从 `overview + 当前条目(trace/live) + pending` 组装现状形状对象（`exists/selected/projects/active/trace/interactions/queue/mode/host/settingsVersion`），任一缓存变更后调用 `refreshView()` 更新 `state.data` 并触发对应渲染；直接 `render(state.data)` 的调用点改为 `refreshView(); render(state.data)`。`data.selected` 定义：pending 期间 = `pendingConversation`；`follow=true` = overview 默认主会话；否则 `state.conversation`。
- **live 合并规则**：当前会话的 `trace.live` 以 `/live.live`（或 SSE 推送的 live）为准；`/live` 与 `/trace` 的 `live` 形状完全一致（含 `names/callIds/roundId/startedAt/label`）。live 变化时必须同步刷新 `updateLiveHeader`、`updateTimers`、主操作按钮（停止）与摘要状态（若 `statusInfo` 变化）。`interactions/queue` 只来自 live。
- **每会话 UI 状态**：上表 `ui` 字段全部随条目保存；`renderComposerQueue` 在 `entry.live.loaded === false` 时不得因 `turns=[]` 清空草稿/编辑态；`answeredInteractions/answeredCalls/askDrafts` 按条目自己的 `interactions` 修剪；条目淘汰/删除会话时同步清理。
- LRU 上限 6–8 个会话（按窗口步骤 + 详情估算，上限 ~32MB）；淘汰时 `abort()` 该条目在途 trace/detail 请求并标记 `evicted`，迟到响应校验 `cache.conversations.get(id) === entry` 后丢弃。
- 删除会话：从 `caches` 移除该条目（及任何引用其 navigation 的关联条目的 navigation 缓存可按 revision 刷新），关闭文件查看器，恢复列表/空态。
- `details` 缓存键为 `detailKey`，并携带 `detailHash`：step 签名/详情 hash 变化时失效重拉。

### 6.2 导航、follow、pending 与请求生命周期

- 新增 `selectConversation(id, {source, focus})`，`source ∈ 'user' | 'follow' | 'history'`：
  - `source==='user'` 才关闭 `follow`（并同步 toggle 勾选）；`follow`/`history` 不改 follow 状态。
  - `source==='follow'` 不重置滚动/焦点（按条目 `ui.scrollTop` 与 `focusReturn`）；不触发 `cx-trace-enter` 动画（缓存首帧跳过）。
  - 切换动作：取消旧会话在途 trace/detail（`AbortController`）→ 若目标条目有缓存立即渲染首帧（**不显示骨架、不清 timeline**）→ 发起/复用 trace 校验与 live 轮询（SSE 模式重建订阅）；无缓存才显示骨架 -> `renderDetailLoading`。
  - 历史栈（移动端）：`applyDetailFromHistory`/`resumeDetail`/`navigateTo` 统一以 `caches` 判断是否有缓存；缓存存在时不调用 `renderDetailLoading`、不重置滚动、不重复 `pushPaneHistory`；`openFileRef` 捕获调用时的 `entry/conversationId`。
- **follow 保持现状的实现**：
  - 初始 `follow=true`：先拉 overview 取得默认主会话 `selected`，再拉该会话 trace/live 并开启 SSE（`/trace` 与 `/stream` 的 `conversation` 必填，不再依赖服务端 `pickDefaultMain` 隐藏逻辑）。
  - `follow=true` 时 overview 轮询间隔 **1.5–2s**（维持原来约 1.2–2.4s 的跟随体感），`follow=false` 时 3–6s；`/live` 或流事件的 `traceRevision` 变化仍即时触发 trace 刷新。
  - overview 返回的默认主会话变化时：先 abort 旧流并 `generation++`，再调用 `selectConversation(newId, {source:'follow'})`（不关 follow、不重置滚动），最后开新流；所有流事件按 `conversationId + generation` 过滤。
  - `refreshNow` 在 follow 切换后正常触发。
- **`pendingConversation` 新会话流程**：
  - 确认选择：`state.conversation = pendingId`（`follow` 维持原值或保持当前）；`/trace?conversation=<pendingId>` 返回 `pending:true, conversation:null, steps:[]`（绝不回退其他会话）；`renderPendingState` 以“响应 `conversationId === pendingConversation` 且 `pending === false && conversation` 非空”结束 pending 并渲染；期间 trace/detail 循环跳过或只接受 pending 占位，live 返回 `pending:true` 空态。
  - pending 期间若建立 SSE：`/stream?conversation=<pendingId>` 返回 `hello {pending:true, traceRevision:'', live:{state:'idle'}, interactions:[], queue:{turns:[],queueRevision:0}}`，服务端不挂 watcher/queue；DB 检测到会话行后发 `pending:false` + `live/trace-changed`，此时前端结束 pending 并拉 trace。
  - 25s 超时：清空 pending、**abort 流**、停止骨架、提示“新会话尚未出现（可稍后在列表查看）”，回到空态/列表，而不是显示别的会话。
  - `buildViewData` 当前会话 id 在 pending 期间固定为 pending id。
- **请求归属**：每个响应带请求时的 `conversationId + seq`，落库前校验仍是当前请求与当前会话；过期响应丢弃。所有流事件同时校验 `conversationId` 与 `generation`。
- **可见性/网络/退出生命周期**：`visibilitychange:hidden` → abort 流 + 暂停 live/SSE 循环 + 降低 overview；`visible` → 恢复循环 + 立即校准一次（`hello` 或 `/live`+`/overview`）；`pagehide` → abort/暂停；`pageshow` → 若可见重连并校准；`online` → 若可见且非 `awaitingAccess` 重连；`offline` → abort 并停止重试直到 online；`awaitingAccess` 时所有自动重连短路。`logoutConnection` 必须先 `pauseAllLoops()`、abort 流、清 retry/watchdog 定时器，再 POST `/auth/logout`、清 TOKEN、reload。
- **共享认证闸门 `authGate`**：新增单飞 `ensureToken({force=false})`（共享 `inFlight` Promise + `epoch`）；所有 `fetch`（`fetchState`、`apiJson`、`/call`、文件预览、设置、流）统一走 `apiFetch` 包装：401/403 首次调用 `ensureToken({force:true})` 并向新 token 重试一次；失败才 `pauseAllLoops()` + abort 流 + 显示 access gate；登录成功 `resumeAllLoops()` + 重建/重连流。`startSession/submitAccessGate/logoutConnection/noteAccessRequired/visibilitychange` 全部接入同一状态机；用 `epoch` 防止登录前后的旧请求回写 TOKEN/state。`429 too_many_streams` 与 `503` 不进入登录门（分别走 SSE 回退/错误退避）。流请求使用专用 `streamHeaders()`（`TOKEN_HEADER` + `accept: text/event-stream`，不带 JSON `content-type`）。
- **`refreshNow(kinds)`（替代 `pollSoon` 的单次刷新，与 SSE 状态无关）**：每个 kind 独立 single-flight + dirty 合并；无论 SSE 是否开启，用户动作后都发一次性请求（不启动 1s live 循环），SSE 只替代周期轮询：

| 触发 | 立即刷新（一次性） |
|---|---|
| 切换会话 / follow 切换 / 历史返回 | trace（当前）+ live（立即）；overview 可选 |
| 发送消息 / 停止 / 回答 Ask / 新建会话 | live + trace（当前）；overview（列表状态可能变） |
| 队列编辑/取消/立即发送/排序 | live（服务端同时失效缓存并主动推送，按 revision/seq 去重） |
| 删除会话 | overview + 清理缓存；若删的是当前会话则选默认/空态 |
| 设置版本变化 / 主题等 | `checkSettingsRevision()`（仍走设置链路） |
| 页面可见性恢复 | 恢复全部循环 + 当前 live/overview 立即一次；隐藏 → 停 live/SSE，降 overview |

> 表中“live/trace 立即”均为**一次性请求**；只有 SSE 处于 `fallback` 状态时才恢复 1s live 循环。事件与一次性请求通过 `seq/etag/revision` 去重，不互相清空缓存或重复开骨架。

### 6.3 增量渲染（keyed patch）

现状 `renderTimeline`（`:8791-8803`）每次清空重建；`state.folds.clear()`；从 DOM 读 `details[data-fold][open]`；密度变化（`setConversationDensity`/`resetDisplaySettings`/`applyRemoteSetting('conversationDensity')`）靠整树重建生效。目标：

1. **节点 key 与签名**
   - 步骤 key：用户 `u:<message_id>`；round `r:<step.id>`（若 tool round 与 assistant message id 存在相同风险则分别加前缀并用 `kind` 区分，实施前用数据验证唯一性）；所有步骤节点写 `dataset.stepKey`，节点用 `Map<stepKey, {node, sig}>` 管理顺序与复用。
   - `stepSig` = 该步轻量数据的稳定哈希（含 round 内 calls 的 `detailHash`）；未变化节点 DOM 原样保留（展开态、已加载详情、高亮、选中文本）。
   - `renderLive` 作为末尾独立节点（`key='l:live'`）单独 patch/移除；`div.cx-task` 子代理卡按 `stepKey` 管理（其外层不是 `details`，在节点表内正常处理）。
2. **fold builder 与展开态**
   - `state.folds` 改为按节点 key 存 `Map<stepKey, Map<foldKey, builder>>`（或直接挂节点）**不再在 patch 入口无条件 `state.folds.clear()`**；节点复用保留 builder，节点删除/重建时清旧 key。
   - 节点重建前先快照旧节点的 `details[data-fold][open]` 集合（包含自动展开/密度展开），重建后按 `foldOpen(key, openKeys, autoOpen)` 恢复 `open` 并重新 hydrate；`seen`/`firstTime && error` 只在条目首次见到该 step 时为 true。
   - `makeFold` 的 `foldOverrides` 写入改为同步记录并捕获当前 `entry`（不依赖 `queueMicrotask` 读全局）；取消/切换时不会写错条目。
   - **密度变化/全局展开规则变化**：`foldReset` 路径改为“清空该条目 `foldOverrides/foldsOpen` + 使所有节点 sig 失效/清空节点表重建”（保持现行为：详细全部展开、精简锁定、平衡默认折叠）；远程设置同步的密度变更同样走该路径。
   - 缓存切回会话：用条目 `ui.foldsOpen`（或离开时从 DOM 快照）+ `foldOverrides` 恢复；`cx-trace-enter` 仅首次进入播放。
3. **patch 粒度**：默认按 step 粒度（round 内任一 call 变化重建该 round 节点）；实施时评估“运行中单轮多次工具完成重建整轮多卡”的成本，若明显则下沉到 call 子节点 patch（预留 `c:<stepKey>:<callKey>`）。
4. **渲染函数签名守卫（避免无关重绘）**
   - timeline：由 `patchTimeline(trace)` 按 stepSig 增量更新。
   - summary：签名含 `conversation` 摘要字段 + `live`（status/model/names/runs）；`renderCrumb`：`conversation.title/workspace/subagent + navigation`；`renderSubagentBar`：`nav.mode/currentId/parent/subagents(id,title,running,status)`。
   - `renderSessions`：仍由 `overview` 变化驱动；`selectedMain/subagentInfo` 依赖当前 `trace.navigation`，当 overview 或当前会话 trace 的 `navigation/conversation.subagent/id` 变化时重算（现有 `sessionsKey` 签名保留并补齐）。
   - `renderAskDock`：签名含 `interactions + context + answering/answeredInteractions/askDockMinimized`；`renderComposerQueue`：签名含 `queue + context + composerCollapsed + queueEditing/queueDrafts/queueBusy/queueError`；本地状态变化（回答中/编辑输入）强制局部重绘并保留焦点选择。
   - `renderMarkdown`/`computeLineDiffRows` 只在新建/重建节点时执行（keyed patch 已避免重算）；文件变更统计 P1 后读 `call.change`。
5. **滚动与首帧（修订）**
   - 显式确定滚动容器：桌面用 `#scroll`（桌面模式固定），移动端用 window（按 `isMobileView()`/布局模式判定，**不再用 `scrollHeight > clientHeight + 8` 动态启发式**）；`scrollView()` 同步调整。
   - 每会话 `ui.scrollTop` 从当前 `scrollView().top()` 读写；切换会话：
     - 有条目滚动 → **先恢复位置再渲染首帧**，不走 `scrollToLatest`、不放 `cx-trace-enter`；
     - 首次进入（无缓存）→ 维持“滚到底部”；
     - 运行中在底部附近（`isNearBottom(160)`）→ 追加后自动滚底；否则保持阅读位置。
   - 加载更早 prepend 锚点：记录 prepend 前首个可见步骤节点与 `scrollView().top()`，prepend 后按当前滚动模式（`#scroll.scrollTop` 或 `window.scrollTo`）补偿 `newScrollHeight - oldScrollHeight` 或锚点元素偏移；移动端阈值/偏移用 `toLayoutPx` 且避开 sticky topbar 与负 `scrollY` 弹性区；同一 `oldestCursor` 自动请求只发一次，失败不自动重试（手动按钮可重试）。
   - `focusReturn`：目标 Task 卡不在窗口时自动加载更早（最多 5 页）直到命中；`scrollToTaskCard` 的 window 分支用 `toLayoutPx` 对齐 topbar；`state.focusReturn` 随条目 `ui` 保存/清理。
   - 缩放/捏合（`--cx-zoom`）下滚动恢复按布局像素换算；缩放变化后回退为“锚定首个可见步骤 key 的偏移”重算（若实现成本可控）。
6. **摘要/上下文兜底**：`lastContextTokens`/`modelForSession` 改用 `trace.conversation.contextTokens/models`（基于完整 trace）兜底；`knownFileRefPath` 仅搜索已加载窗口步骤（文档注明）；`openFileRef` 使用捕获的会话条目。

### 6.4 轮询节奏

| 循环/通道 | 可见页间隔 | 隐藏页 | 立即触发 | 载荷 |
|---|---|---|---|---|
| overview | `follow=true` 1.5–2s；否则活跃 3s / 空闲 6s | 20s 或暂停（可见恢复立即） | 加载、可见恢复、会话增删/新建/发送后 | 变化时几十 KB；未变 ~150B |
| live（回退路径，或 SSE 未连上时） | 1s | 暂停（可见恢复立即） | 切换、操作后立即 | 未变 ~150B；变化 < 2KB |
| SSE `/stream`（本批，默认开启） | 事件驱动 | 断开（可见重连+对齐） | 切换会话重建订阅；失败 3 次回退 live 轮询 | 事件小包；心跳 25s |
| trace | 事件驱动 | — | 切换、`traceRevision` 变化、加载更早、操作后 | 轻量窗口（gzip） |
| call detail | 按需 | — | 展开卡片、全屏 | 单条详情 |

- 每条循环/通道独立单飞；下一次定时从响应结束后起算；失败退避 2s → 5s → 15s，成功恢复；错误按循环聚合，不互相清空；401/403 统一走 `authGate` 暂停全部。
- SSE 处于 `open` 时只运行 overview + trace 事件驱动 + 一次性 `refreshNow`；SSE `fallback` 时才运行 1s `/live` 循环；两条路径都保留，切换由流状态机统一管理。
- `updateTimers` 定时器在页面隐藏时暂停（或降频到 1s），可见恢复。

### 6.5 懒加载详情交互（P1）

- **builder 协议**：所有卡片/思考块 builder 统一为 `builder(container, view)`，`view = mergeDetail(lightStepOrCall, entry.details.get(detailKey))`：
  - builder 内只从 `view` 读取完整字段；**不在 render 阶段预先计算** `rows/lines/prompt/todos` 等并闭包捕获（现 `renderWriteCall:7580`、`renderReplaceCall:7673`、`renderReadCall:7797`、`renderShellCall:7895`、`renderTaskCall:8010`、`renderAskCall:8098`、`renderTodoCall:8281`、`renderMcpCall:8476` 均需改写）。
  - `mergeDetail`：把 `/call` 返回的 `fields/args/result/thinking/change` 按同构完整对象整体替换到 light 数据上（不做逐字段零散 merge），并以 `detailHash` 作为有效性依据。
- **hydrate 异步化**：
  - `hydrate(details)` 首次展开时调用 `ensureDetail(entry, detailKey)`（同 key 合并去重）；`data-detail-state` 标注 `loading | ready | error`（不再只依赖 `hydrated='1'`）；加载中显示“加载详情…”占位；返回后若节点仍在 DOM 且展开 → 清空 body 并用新 view 重绘；否则写入缓存，下次展开直接构建。
  - 失败显示错误行 + “重试”按钮；`404 step_not_found` → 触发一次 trace 重拉并在本次 revision 标记该 detailKey 不可请求；`401/403` 走共享认证门；`unchanged` 回填缓存。
  - 节点重建后按当前 `foldOpen` 恢复展开状态并重新 hydrate（详情已缓存时同步构建）。
- **actions 异步化**：全屏/预览/复制等按钮回调改为点击时 `await ensureDetail` 再用完整内容（全屏先显示加载态再打开）；`mdPreview` 切换同样先确保详情。
- **加载触发策略**：
  - `平衡`：默认折叠，用户点开才请求；`精简`：锁定卡不请求；`详细`：所有卡片默认展开，但 `hydrate` 只在节点进入视口附近（IntersectionObserver）时才发请求，未进入视口标记 `queued` 不请求。
  - IntersectionObserver 的 root：与 `scrollView()` 对应——桌面 `#scroll` 实际滚动时传 `#scroll`，移动端/窗口滚动传 `null`；切换布局模式/缩放时重建 observer；`rootMargin` 用布局像素并按 `toLayoutPx` 换算（缩放下 WebKit 行为需确认，必要时改用元素位置判断）。
  - 错误/等待中自动展开（`firstTime && error`）的卡片：若需立即展示正文，允许首次请求；否则同样走观察队列。单会话内并发上限 4 + 队列；同 `detailKey` 合并；切换会话时 abort 未完成请求（已完成结果保留缓存）。
  - 子代理 Task 链接、标题来自 `call.subagent`（light 保留），点击进入不受懒加载影响；AskQuestion 表单由 `live.interactions` 驱动，不依赖详情；卡片内问题原文展开时取详情。
- **详情缓存**：`entry.details` 按 `detailKey` 存 `{data, etag, detailHash}`，并计入 LRU 内存估算；条目淘汰/删除会话时清理。
- **SSE/刷新与窗口、详情缓存合并**：`trace-changed` 或 `/trace` 刷新最新窗口时，按 `(kind,id)` 合并已加载的更早步骤，保留 `window.oldestCursor/hasMore`、滚动位置与已展开详情；详情缓存按 `detailHash` 失效并在当前展开节点重算；`detailMode` 不在流事件中变化（由 `/trace` 下发）。

### 6.6 加载更早（P1）

- 时间线顶部独立节点（建议 `execution.html` 在 `#timeline` 前加 `#timelineHead`，或 timeline 内固定 key 节点，避免被步骤 patch 清理），由 `window.hasMore` 驱动：可点击按钮 / 加载中 spinner / 失败可重试 / 已到最早提示。
- 触发：按钮点击；滚动接近顶部（`toLayoutPx` 阈值）自动触发一次（同一 `oldestCursor` 只自动请求一次，失败不自动重试；避免弹性滚动/下拉刷新误触发）。
- 请求 `GET /trace?conversation=&before=<oldestCursor>&minRounds=24&maxSteps=240&etag=`（无需带 etag 可直接全量窗口；带 etag 时可命中 unchanged）；成功后按 `(kind,id)` 去重 prepend，更新条目 `window` 与 `trace.steps`，调用 `patchTimeline`（复用已有节点，仅新建头部节点），恢复滚动锚点。
- `cursorMissed:true`：清空该会话窗口重新拉最新并提示“会话内容已变化，已回到最新”；`pending:true`/会话删除按 6.2 处理。
- 运行中收到 SSE `trace-changed` 刷新最新窗口时，保留已加载更早步骤与 `oldestCursor`（按 `(kind,id)` 合并），不重置窗口/滚动；新 `detailHash` 只使对应 step/call 节点失效重建。

---

## 7. 实时性设计与 SSE（本批）

### 7.1 P0/P1 的实时效果（纯轮询，轻包）

- 1s live 轮询（< 2KB，未变约 150B）替代 1.2s 全量状态轮询；`traceRevision` 变化才拉 trace（P0 完整 trace + gzip；P1 起轻量窗口 + gzip）→ keyed patch。
- 端到端延迟：DB 写入 → live 轮询（平均 0.5s，最坏 1s）→ trace 请求（本机 ~100–300ms）→ patch（毫秒级）。本机/局域网约 0.8–1.5s，隧道约 1.5–3s。

### 7.2 P1.5 SSE 推送（本批交付，默认开启 + 轮询回退）

**已实测的运行前提（Node 24.18 / Bun 1.5.0，探针实测；Cloudflare 行为仍待真机验证）**

- `res.flushHeaders()` + `res.write` 在 Node/Bun 均即时刷出；chunked、无 `content-encoding`。
- 超时：默认 `requestTimeout=300000`、`headersTimeout=60000`、`timeout=0`、`keepAliveTimeout=5000`；`requestTimeout/headersTimeout` 不会切断已建立的 SSE 响应；真正会切流的是 `server.timeout`、`req.setTimeout(nonzero)`、`req.socket.setTimeout(nonzero)`；`req.setTimeout(0)` 可长期保持。**保持 `server.requestTimeout`/`headersTimeout` 默认值（不全局设 0），SSE handler 开头 `req.setTimeout(0)`，`server.timeout` 保持 0。**
- 清理信号：`res.on('close')` 才是可靠清理信号；`req.resume()` 后 `req` 的 close 会在响应仍在写时提前触发（实测 ~300ms 而响应 1.1s 才结束）；**禁止把 `req.on('close')` 当客户端断开信号、禁止在 SSE handler 消费请求体**。
- `server.close()` 在存在活动 SSE 时不会触发 close 事件/回调（会挂起）；必须包装 `server.close` 先主动结束全部流；`closeAllConnections()` 仅作最后兜底。
- 背压：慢客户端首个 64KB `res.write` 即返回 false（`writableLength≈65565`）；需背压态与阈值。
- `fs.watch`：macOS 目录 watch 能捕获 SQLite WAL/rename/unlink/重建；Bun 事件类型恒为 `rename`（不能依赖 `change`）；必须按文件名过滤；`executionFileSignature` 存在同 size/mtime 原子替换盲区，需加 `ino/ctimeMs`。
- 运行时注意：Bun 的 `getActiveResourcesInfo()` 恒为 `[]`；Bun 泄漏冒烟不能只靠 `handles.test.js` 的资源计数，改用 close 回调/端口释放/进程退出验证。

**服务端契约**：见 5.1.7。

**共享鉴权函数 `authorizeRequest`（握手与心跳同一函数，禁止复制）**

- 读取 `enforcement = readForEnforcement(root)`；`ok:false` → 认证失败。
- 用当前 settings 重新计算 `armed/access`（`executionAllowedHosts(ownPort, {bindHost: host, remoteUrl: settings.executionRemoteUrl, armed})`）并重验原始 `Host`/`Origin`（remote URL 变更、关闭远程访问后旧流失效）。
- `tokenMatches(tokenHeader)`（token 为进程内常量）。
- `required` 为真时按当前 settings 与**每次重新读取**的 `readExecutionTotpStore(root)` 校验 Cookie 或 plain-key header（规则与 `/api/*` 完全一致，含 authMode）；复用闭包内 `findEnabledKey/findSessionKey/parseCookies/authClientId`。
- **`lastGood` 语义**：现实现 `readForEnforcement` 在存在 required 的 lastGood 时，配置文件损坏/缺失沿用旧策略（fail-closed 但**不是** `ok:false`）；只有无 lastGood 的损坏才 `ok:false`。文档/验收**不宣称“损坏即断流”**；若产品要求损坏立即断流需改为直接解析校验（另决策）。
- **logout**：Cookie 为无状态 HMAC，`/auth/logout` 只清浏览器 Cookie。前端 `logoutConnection` 必须**先 abort 流**再 POST logout（同页立即断）；跨标签页的旧 Cookie 仍可能在 30 天有效期内的其他页通过校验（现有鉴权模型限制，登记为已知限制）。可选增强：进程内“已撤销 Cookie 摘要集合（仅流校验用）”，不改现有 `/api` 无状态鉴权（需另行确认）。
- key 禁用/轮换/删除、TOTP 重绑/解绑/损坏、`executionAccessRequired` 翻转、remote URL 变更：心跳重验后**最长 25s 内断流**；若需更快可加配置目录 watch 触发即时重验（可选，与 DB watch 分开）。同页 logout 立即断流。

**连接生命周期与清理**

- 建连顺序：现有 `/api/*` 守卫 → 参数/限额校验（超限在 SSE 头之前返回 `429 {code:'too_many_streams'}` JSON，不调用 `noteAuthFailure`）→ `req.setTimeout(0)` → `writeHead` + `res.flushHeaders()` → 注册 client → **立即写 `hello`**（不等待 RPC/完整 trace）→ 异步挂 watcher/queue 并推 `live`。
- **唯一清理信号 `res.on('close', cleanup)`**（辅以 `res.on('error')`、`req.on('error')`、`req.on('aborted')`，统一幂等 `cleanup(reason)`）；不得用 `req.on('close')` 作为断开信号、不得 `req.resume()/for await` 消费请求体（未来若有请求体中间件，必须在 SSE 分支前跳过）。
- `cleanup`：标记 closed、从 `clients/byConversation` 移除、取消 agent-host 订阅、清 pending/背压状态、释放配额、按需停止共享定时器/watcher；重复调用无副作用。
- **包装 `server.close`**：保存 `originalClose`，包装后的 `server.close(cb)` 先 `streamHub.closeAll('shutdown')`（逐个发终止帧或 `res.end()`、清全部 timer、关闭 watcher、取消订阅）再调用 `originalClose(cb)`；`server.on('close')` 仅保留幂等兜底 `control.close()`。进程 SIGTERM 默认退出即断开；如需优雅停服，在 `main()` 显式注册信号处理器走同样清理流程。
- 并发限额三层：按 `keyId`（Cookie/plain key 解析出的 principal）+ `authClientId` 的每客户端桶（建议 4–8）+ 全局硬上限（建议 64），常量可调；remote Host 缺有效 `CF-Connecting-IP` 时使用独立 `remote-unidentified` 桶，避免所有远程客户端落同一桶被独占；429 不调用 `noteAuthFailure`，客户端按 `Retry-After` 进 fallback、不进 authGate。
- 绝对寿命：单流最长 12–24h（到点发 `error auth` 结束），避免无状态 Cookie 过期后流仍存活；测试可注入短寿命。
- 写路径/背压：每连接唯一 `send(client, type, payload)`（`seq += 1`）；`closed/writableEnded/destroyed` 不再写；`res.write` 返回 false 进入背压态，只保留每种事件的**最新待发快照**（`live`/`trace-changed` 合并，**revision 变化不可丢**），`res.on('drain')` 再写；积压 > 256KB 或 >10s 无 drain 直接 `res.destroy()` 触发客户端重连。
- 心跳：streamHub 单个 `setInterval(25s).unref()`（首个流创建、最后一个流清除）；每 tick 只读一次 `readForEnforcement` + 按需读一次 TOTP store，再逐流 `authorizeRequest`；失败发 `error {code:'auth'}` 并 `res.end()`；成功发 `ping`（带 `now/mode/settingsVersion/host`，可选 `traceRevision`）。
- 事件：`data:` 为单行 JSON；类型 `hello / live / trace-changed / settings-changed / ping / error`；每连接 `seq` 单调递增（`hello:0`）；事件字段见 5.1.7。

**事件源**

- **单会话订阅**：`agentHost.subscribe(conversationId, listener)`（5.6，去抖 50–100ms 合并推送），`interactionsFor` 保持旧行为供兼容壳使用。
- **DB 变化检测**：共享 watcher 仅在有流时创建，监听 db **父目录**并按文件名过滤 `bridge.db`、`-wal`、`-shm`、`-journal`（`filename` 为空也视 dirty；不使用 `eventType`，Bun 恒为 `rename`）；去抖 200–300ms；dirty 会话**跳过指纹短缓存**调用 `ensureRevision`（single-flight，并发 1–2），revision 变化才推 `trace-changed`；2–3s `stat` 兜底始终在流存在期间运行（防事件丢失/网络盘）；watcher 不可用时降级 stat 并冷却日志一次；最后流关闭时 `watcher.close()` 并清 debounce/timers。
- **不因事件构建完整 trace**：`ensureRevision` 只算指纹；`ensureLive` 只算 live；客户端收到 `trace-changed` 后再请求 `/trace?etag=`。
- **queue**：streamHub 单个 2s scheduler（5.6），`queueRevision + turns 哈希` 变化才推 `live`；daemon 不可用保留缓存 + 可选 `error` 并退避，**不关闭流**。
- **设置同步**：`PUT /settings`、`POST /settings/migrate` 成功且 `changed:true` → `streamHub.broadcastSettings(version)` 发 `settings-changed`；`ping` 也带 `settingsVersion`。
- **不实现 `overview-changed`**：overview 继续由 1.5–6s 轮询驱动（含 follow）。

**前端流状态机**

- 状态：`state.stream = {status:'idle'|'connecting'|'open'|'retrying'|'fallback', generation, conversationId, controller, reader, decoder, buffer, lastSeq:-1, failures, retryDelayMs, retryTimer, watchdogTimer, fallbackTimer, traceInflight, pendingTraceRevision, firstFrameTimer, localDisabled}`。
- 特性检测：`fetch/ReadableStream/TextDecoder/AbortController` 或 `response.body?.getReader` 不可用 → 直接 `fallback`。
- 请求：专用 `streamHeaders()`（`TOKEN_HEADER` + `accept: text/event-stream`，不带 JSON `content-type`），`credentials:'same-origin'`、`cache:'no-store'`、`signal`；校验 `response.ok` 与 `content-type` 含 `text/event-stream`（Cloudflare 200 HTML 错误页按失败处理）。
- 响应分类：401/403 → 单飞 `ensureToken({force:true})` 一次，成功同 generation 重连，失败暂停所有循环/流并显示 gate；`429 code:'too_many_streams'` → fallback 并按 `Retry-After` 重试，不进 authGate；503/其他 HTTP/网络错误/body 不可读 → 失败退避；`AbortError` 不计失败。
- 帧解析：完整 SSE 行协议——`\r\n`/`\r`/`\n`、注释行 `:`、多行 `data:`、跨 chunk UTF-8（`TextDecoder(stream:true)`）；buffer 上限 256KB 超限重连；任何完整帧（含 ping）重置稳态 watchdog。
- 握手：`hello` 须在 **10–15s** 内到达（`firstFrameTimer`），否则 abort 计失败；收到 `hello` → `status='open'`、`failures=0`、`lastSeq=hello.seq`；重连以新 `hello` 重置基线；`seq <= lastSeq` 丢弃。
- 事件处理：
  - `hello`：更新 live/interactions/queue/mode/settingsVersion/host/now/pending/exists；若 `traceRevision` 与缓存不同 → 请求 `/trace`（single-flight）。
  - `live`：更新 live/interactions/queue/pending/exists（**不直接覆盖 trace steps**）；`traceRevision` 变化触发 `/trace`。
  - `trace-changed`：仅当 `conversationId === 当前`、`generation` 匹配且 revision 与当前不同才拉 `/trace?etag=`；合并时保留已加载更早窗口/滚动/详情（按 6.5/6.6）。
  - `settings-changed`：走 `applyEnvelope`（`checkSettingsRevision()`）；`ping`：更新 envelope/now 并重置 watchdog；`error auth` 走 authGate（不自动重试，失败进 gate）；`error internal`/断流走 fallback/退避。
  - `/trace` 请求排序：`traceInflight` single-flight；在飞时收到新 revision 只记 `pendingTraceRevision`，回来后再比较；**禁止旧响应用旧 revision 覆盖新条目**；`unchanged` 仅更新 revision。
- 降级/重连：退避 1s→2s→5s→10s→20s→30s（±抖动，上限 30s）；连续 3 次失败进入 `fallback`，启动 single-flight 的 1s `/live` 一次性轮询循环；后台继续按退避重试 SSE，成功 `hello` 后停 fallback 并做一次 `/live`+`/trace`+`/overview` 对齐；`online/pageshow`/可见恢复立即校准；`pagehide/hidden/offline` 主动 abort 并停重试（不计失败）；`awaitingAccess` 时所有自动重连短路。
- 开关与回滚：前端本地开关（`?stream=0` 或 localStorage）强制轮询；不新增控制台 UI、端口或服务端设置（见 8）。
- 多标签：各自独立连接；经 Cloudflare（HTTP/2）多路复用；LAN HTTP/1.1 下每标签一条长连接会占用同源连接数（已知限制，不引入 BroadcastChannel）。
- 风险与验证：Cloudflare 快速/固定隧道对 SSE 的缓冲/压缩/100s 空闲/`no-transform` 实际效果均需真机实测（`x-accel-buffering` 是 nginx 头，仅 best-effort，不宣称 Cloudflare 必然遵守）；`hello` 必须在 `flushHeaders()` 后立即写出且不等待任何 RPC/trace；真机验收作为发布门槛，失败则保持轮询并关闭 SSE 默认开关。

### 7.3 仍不做：逐字流式输出

引擎不把流式 delta 落进可读表（`llm_call_response_chunks` 为空、trace 不读），页面始终展示“落库后的轮次/工具调用”粒度；`live` 胶囊与计时器即时更新。逐字输出需引擎/桥接另立项。

---

## 8. 兼容性与迁移

- **旧页面兼容**：`/api/execution/state` 保留兼容壳一个次版本（5.1.5 逐项保真）；旧页面刷新前可继续工作。发布一个次版本后移除兼容壳并在 CHANGELOG 说明。
- **SSE 仅新前端使用**：`/api/execution/stream` 为新增接口；旧 `/state` 兼容壳继续轮询一整个次版本；SSE 事件信封例外见 5.1.7（`hello`/`ping` 携带信封，`live`/`trace-changed`/`settings-changed` 携带 `seq` 与各自字段）。
- **回滚开关不新增服务端配置**：前端本地开关（URL `?stream=0` 或 localStorage）强制轮询；不新增控制台 UI、端口、服务端设置，不改 CSP 与隧道配置。
- **导出兼容**：`readExecutionState`、`executionEtag`、`readExecutionProjectSessions` 等现有导出保留；新增函数独立导出。
- **设置/模式/host/settingsVersion**：所有新接口统一信封返回，设置同步、主机标签、lite 提示逻辑不变；设置变更通过 `settings-changed` 广播 + `ping` 信封即时下发，`applyEnvelope` 统一触发 `checkSettingsRevision()`。
- **鉴权与已知语义**：新接口与 SSE 统一走现有 `/api/*` 守卫；`execution-access.test.js` / `execution-totp.test.js` 需补新路径与 SSE 的覆盖（当前它们只覆盖 `/auth` 与 settings）。登记两条现有语义限制：① `readForEnforcement` 在已有 required 的 lastGood 时配置文件损坏沿用旧策略（fail-closed 但非断流），不宣称“损坏即断流”；② Cookie 为无状态 HMAC，logout 仅同页先 abort 流 + 清浏览器 Cookie，跨标签旧 Cookie 仍可能有效（最长 key 轮换/TOTP 变更/进程重启或 30 天过期），如需服务端强制撤销另行决策。
- **PWA/静态资源**：service worker 只拦截导航，不缓存/接管 SSE 流；JS/CSS 走版本化或 ETag/304 更新；`execution.html` 的 manifest 版本参数与小米浏览器适配逻辑不动。
- **无 DB schema 变更、无引擎变更**：不迁移数据、不升级引擎。
- **发布与回滚**：前后端同包发布；接口为新增，旧 `/state` 保留；前端可关闭 SSE 走轮询；若 P1 懒加载/窗口出现问题，可先回退前端资源到 P0 版本（P0 接口 `detailMode:'full'` 与 P1 保持同一 `/trace` 形状）。详见第 13 节。
- **回归重点**：手机返回手势/浮层历史栈、滚动/跳转按钮、密度三档、缩放/捏合提示、设置同步、排队消息编辑、AskQuestion、删除会话、新建会话（pending）、文件引用预览、专注定位 Task 卡。

---

## 9. 分阶段实施与文件清单

### 阶段 P0：接口拆分 + 缓存 + 压缩 + 前端首帧/patch + 附带开销止血

**服务端**

- `control/execution.js`：新增 `conversationFingerprint(dbPath, ids)`（5.3.1：SUM 文本、状态计数、tool_round_calls、messages 行数/求和/rowid/长度、modelConfigs 签名）；导出供缓存层使用。
- `control/execution-server.js`：
  - 新增 `/overview`、`/trace`（`detailMode:'full'`，完整步骤）、`/live` 路由；`/state` 改兼容壳（5.1.5 全保真）；
  - `overviewMemo`、`traceCache`（LRU，full=light，字节上限 24MB/6 会话）、`queueCache`（仅 live/SSE）、`revision` 统一函数、指纹短缓存、single-flight、stat 门控、unstable 全局签名、删除会话清理；
  - `sendJson` gzip 路径；静态资源 ETag/304；`/sessions` 复用 overviewMemo；
  - 移除旧状态路由里缓存判断前的 RPC 阻塞（兼容壳改为缓存后/按需，且保持 queue/interactions 实时语义）。
- `control/agent-host.js`：watch 负缓存/退避/日志去重/重置条件；`rpcCall` 连接复用；`subscribe` 预留（P1.5 用）。

**前端**

- `control/execution-ui.js`：
  - `state.caches` 会话级条目 + `ui` 状态迁入 + `applyEnvelope` + `buildViewData/refreshView`（`state.data` 唯一来源）；
  - `selectConversation(source)` 实现 follow 保持/不关 toggle、pending 新会话契约、缓存首帧无骨架、AbortController 取消旧请求、旧响应丢弃；
  - `renderTimeline` 改 keyed patch（节点表、builder 表、密度强制重建、openKeys 快照、live 节点独立）；`renderSessions`/摘要/头部/子栏/askDock/composerQueue 签名守卫；
  - 显式滚动容器、每会话 scrollTop 恢复、`firstRender` 语义修正；`buildFileChanges` 改为“只在 trace 变化时计算一次并缓存到条目”（P0 过渡，5.1.2 全量 trace 下语义不变）；
  - 三循环（overview/live/trace）+ 共享 `authGate`（`ensureToken` + `apiFetch` 覆盖全部请求）+ `refreshNow(kinds)` 一次性刷新映射；`updateTimers` 隐藏暂停。

**测试更新**

- 兼容壳相关旧测试继续通过；按 9/10 节所列更新静态断言（如 `state.foldOverrides.clear()` 变为条目级清理时同步改断言）；新增接口/缓存/gzip/304/frontend 行为用例。

**验收**：已访问会话切换无骨架、无闪烁、无请求风暴；运行中仅变化步骤重绘；watch 日志不再刷屏；旧页面在兼容壳下行为一致；现有测试全绿。

### 阶段 P1：轻量化 + 懒加载 + 分窗（已确认 minRounds=24/maxSteps=240）

**服务端**

- `control/execution.js`：
  - `lightenTrace(full)`（通用文本延迟规则 `LIGHT_TEXT_KEEP=2048`、`fieldMeta`、`preview` 派生摘要、`detailHash`、`thinking` 轻量结构、`change` 全字段、`fileChanges` Map 一次计算）；
  - `sliceTraceWindow(light, {before, minRounds, maxSteps})`（排序/游标共用 comparator；游标含版本+conversationId；`cursorMissed`；`hasMore/oldestCursor`）；
  - `traceCallDetail(full, {roundId, index})`（完整 `fields/args/result/thinking/change(before/after)`；与 light 同 `detailHash`）；
  - 文件快照/行级 diff 同构实现与前端对照测试。
- `control/execution-server.js`：`/trace` 启用 `detailMode:'lazy'` 与窗口参数/响应 `window`；新增 `/call`（含 etag/`unchanged`/404 `step_not_found`）；`traceCache` 保存 `full+light+fileChanges` 与 `detailHash`；live/trace revision 同源。

**前端**

- `control/execution-ui.js`：
  - 卡片/思考 builder 改 `(container, view)` + `ensureDetail`（合并、去重、`data-detail-state`、404 防循环、失败重试、`detailHash` 失效）；actions 异步取详情；
  - 摘要改用 `call.preview`/`call.change`；删除 `buildFileChanges` 与 `state.fileChanges` 全量遍历；`renderStepCall` 等长度判断修正；
  - 详情缓存入 LRU；`load older` 顶部节点 + 滚动锚点 + 自动加载 + `cursorMissed` 重置；`focusReturn` 自动加载更早定位；
  - `detailed` 密度 IntersectionObserver（正确 root/rootMargin/缩放）+ 并发上限 4；切换会话 abort 未完成详情请求。
- `control/execution.html` / `control/execution.css`：
  - `#timelineHead` 或固定 key 的“加载更早”节点；`.cx-earlier`（按钮/加载/已到最早/失败重试）、`.cx-detail-placeholder`/`.cx-detail-error`、缓存校验细进度条（可选）、`data-detail-state` 状态样式；遵守主题变量、`--cx-zoom` 单位换算、移动端 44px 触控、safe-area 与 sticky topbar、`prefers-reduced-motion`；`aria-live` 频繁插入的播报策略（P2 可调）。

**测试**：窗口/游标/同 at/opaque ID（含 `+ / = :` 与 `:assistant` 后缀）/轻量字段完整性（逐卡片摘要）/详情 etag/`change` 对照/懒加载 DOM 行为/加载更早锚点/评分阈值；更新旧静态断言（如 `function buildFileChanges`、`/api\/execution\/state` 等）。

**验收**：长会话首屏窗口符合 2 节阈值；顶部加载更早正常、滚动不跳；跨窗口文件变更统计正确；详细密度不产生请求风暴。

### 阶段 P1.5（本批）：SSE 推送 + 心跳 + 回退

**服务端**

- `control/execution-server.js`：
  - 抽取共享 `authorizeRequest`（握手与心跳共用：enforcement、Host/Origin/armed/remoteUrl 重验、每次重读 TOTP store、token、Cookie/plain-key；`lastGood` 语义按 7.2）。
  - `streamHub`：`clients/byConversation`、共享 25s 心跳（`.unref()`）、共享 2s queue 调度器、共享 DB 目录 watch（文件名过滤含 null、忽略 eventType、去抖 200–300ms、2–3s stat 兜底、仅流存在时创建/最后流关闭清理）、限额（principal+clientId+全局，remote 未识别桶）、绝对寿命、背压（最新快照保留、256KB/10s 断开）、`cleanup` 幂等、`closeAll`、`broadcastSettings`。
  - `/api/execution/stream`：`conversation` 必填（允许 pending）、限额在 SSE 头之前 429 JSON（不记认证失败）、`req.setTimeout(0)` 且保持 `server.requestTimeout/headersTimeout` 默认值、响应头与不压缩、`res.flushHeaders()` 后立即 `hello`、`res.on('close')` 唯一清理信号、**禁止 `req.resume()` 消费请求体**、事件 `hello/live/trace-changed/settings-changed/ping/error` + 每连接 `seq`、dirty 绕指纹短缓存调 `ensureRevision`（不构建 full trace）、订阅触发 `live`、queue 变化推 `live`。
  - 包装 `server.close`：先 `streamHub.closeAll('shutdown')` 再 `originalClose(cb)`；`server.on('close')` 仅幂等兜底 `control.close()`；测试注入参数 `streamHeartbeatMs/streamQueuePollMs/streamWatchDebounceMs/streamStatFallbackMs`（及可选 scheduler）。
  - `PUT /settings`、`POST /settings/migrate` changed → 广播 `settings-changed`。
- `control/agent-host.js`：`subscribe(sessionId, listener)` 完整生命周期（5.6：引用计数、有订阅者不空闲回收、重试定时器仅在有订阅者时启动、保留快照、去抖通知、无 socket 不抛错、`deleteSessions` 关闭并通知、`closeWatcher` 清定时器、`control.close` 全清）；`interactionsFor` 旧行为不变；`rpcCall` 共享 session 清理。

**前端**

- `control/execution-ui.js`：`state.stream` 状态机（`generation/seq`、`connecting/open/retrying/fallback`）、`fetch + ReadableStream` 完整帧解析（`\r\n`/`\r`/`\n`、注释、多行 data、UTF-8 跨块、256KB buffer 上限、`content-type` 校验、首帧 10–15s/稳态 60s 看门狗）、事件处理与 `/trace` single-flight 排序（`pendingTraceRevision`、禁止旧 revision 回退）、退避（1s→30s）/连续 3 次失败回退 1s live 轮询、401/403 走单飞 `authGate`、`429 too_many_streams` 不进 authGate、`pagehide/pageshow/online/offline/visibilitychange`、切换会话与 pending/follow 的 `generation` 重建、本地开关 `?stream=0`；`apiFetch` 统一 401/403 换 token 重试；`logoutConnection` 先 abort 流；`refreshNow(kinds)` 一次性刷新与事件去重。

**测试与验证**

- 接口：`/stream` 握手/`seq`/事件帧（中文 emoji 跨块、`\r\n`、多行 data、注释）/`hello` pending/400 conversation/401/403/429（`too_many_streams` 不计认证失败）/心跳重验（key 禁用/轮换/删除、TOTP 重绑/解绑/损坏、配置损坏有/无 lastGood、accessRequired 翻转、remote URL 变更、logout 同页断流）/绝对寿命/背压超限断开/`server.close()` 活动流 1s 内回调/客户端 abort cleanup/独占桶；慢消费者与并发限额；`agent-host` 订阅与空闲/删除/关闭；`handles.test.js` 新增 SSE 场景 + Bun 关闭/端口/退出冒烟；cloudflared 快速/固定隧道 + 小米浏览器 PWA 真机矩阵（>100s 心跳保活、切换网络、后台挂起、回退）。

### 阶段 P2（可选，按实测决定）

- sqlite 常驻只读 worker / 多条 SQL 合并（若 P0+P1 仍不达标）。
- trace 增量步骤协议（`POST /trace` 带窗口 step 哈希，只回变化步骤——仅当 P1 实测窗口在隧道上仍偏重）。
- 长会话虚拟滚动、`updateTimers` 进一步优化、`aria-live` 播报优化、`readModelConfigs` 细化等。

### 明确不做（本批）

- 引擎侧流式 delta 落库 / 逐字输出。
- 改 DB schema / 清理与统计逻辑。
- 改鉴权模型、隧道托管、PWA 设计。

---

## 10. 测试计划与验收

### 10.1 自动化

- 现有测试全量跑：`test/execution.test.js`、`test/execution-access.test.js`、`test/execution-totp.test.js`、`test/agent-host.test.js`、`test/ui-css.test.js`、`test/handles.test.js` 等。
- **现有测试受影响清单（需同步更新，不可遗漏）**：
  - `test/execution.test.js:971-988`：断言 `state.foldOverrides.clear()`、`foldOpen/toolCardLocked/...`（状态迁入条目后更新断言）；`:1865-2500` 的页面静态断言：`:2010` 含 `/api\/execution\/state`（切新接口后更新）、`:2079` `function buildFileChanges`（P1 删除后更新）、`:2191` `state.serverSettingsVersion = Number(data.settingsVersion)`（抽 `applyEnvelope` 时保留或更新）、`:2008-2009` 禁止 `innerHTML/outerHTML/insertAdjacentHTML/document.write/postMessage`（新代码不得引入）。
  - `test/execution.test.js:565-782`、`:1041-1056`、`:1347-1366`、`:1506`、`:2510-2521`：兼容壳旧形状/etag/lite/queue/settingsVersion/host 行为必须保持不变并通过；`test/execution.test.js:1269`（内存 queue/watch 即时生效）要求 `/state` 不走 2s queueCache 且 queue 形状精确为 `{turns, queueRevision}`。
  - `test/agent-host.test.js:195/326/438`：RPC 控制、watcher、Windows pipe 需适配连接复用/退避（保持对外行为）；新增订阅/空闲不误回收/错误退避/删除会话关闭/`control.close` 无泄漏用例。
  - `test/handles.test.js:36-81`：启停 8 轮后活动 handle 数为 0——SSE 定时器/连接、`fs.watch`、共享 http2 session 必须随 `server.close`/`control.close()` 释放。注意：Bun 下 `getActiveResourcesInfo()` 实测恒为 `[]`，不能只靠该计数做 Bun 泄漏判据；Bun 侧改用“包装后 `server.close` 1s 内回调 + 端口不可连接 + 进程自然退出”冒烟，不调用 `closeAllConnections()` 绕过。
  - `test/execution.test.js:1269+` 的 fake `control` 只有 `interactionsFor/close`，没有 `subscribe`：服务端对 `control.subscribe` 做特性检测（存在则订阅，缺失时降级为随 queue/定时刷新 `interactionsFor` 或仅初始快照，不影响旧测试）；新增 SSE 测试的 fake control 需补齐 `subscribe`（返回取消函数、可模拟 onEvent/onError/onEnd）。`t.after` 清理需先 abort 客户端再 `server.close()`，并新增“保持 SSE 打开直接 `server.close()` 1s 内回调”用例。
  - 测试注入：`createExecutionServer` 增加 `streamHeartbeatMs / streamQueuePollMs / streamWatchDebounceMs / streamStatFallbackMs`（及可选 scheduler，`createAgentHostControl` 增加 `now`/retry 延迟/timer 注入），测试禁止真实等待 25s/2.5s；新增 `openSse(port, {path, headers})` 流式测试 helper（保留 `res`、增量解析帧、返回 `headers/status/events/abort()`，`finally` abort 并等 `res close`）。
  - `test/nightly/scenarios/performance-baseline.mjs:131`（读取页面已不存在的 `window.__BRIDGE_TOKEN__`，当前会抛错）改为 `POST /api/execution/auth` 取 token；`:136-191` 增加 overview/trace/live/gzip 指标与切换序列；`accumulation.mjs:349`、`control-concurrency.mjs:131` 的 `/state` 继续通过并补新接口用例。
  - `test/ui-css.test.js` 只覆盖 `control/ui.css`，需补 `control/execution.css` 静态断言；`test/execution.test.js:565+` 补静态资源 304。
- **新增关键用例**：
  - 指纹：旧行更新、同毫秒两条 call 完成、状态迁移不更新时间戳、删除中间行、编辑重发、`msg_chars`、SUMS 大整数精度（TEXT）、`unstable` 新子代理发现/新增删除兄弟/无父会话回填；overview/unstable 全局签名；`executionFileSignature` 加 `ino/ctimeMs` 后构造同 size+mtime 替换必须触发变化。
  - `/live` 与 `/trace` 同一会话 `revision` 一致；`live` 工具态 `names/callIds/roundId` 与 `trace.live` 一致；`/trace` `pending`/`exists:false` 不回退；`/live` 缺省会话来源；`ensureRevision` 不触发 `readExecutionTrace`（用 spy/计时断言）。
  - 轻量字段完整性（逐卡片对照表）；`/call` etag/unchanged/404、`change.before/after` 与前端 `computeLineDiffRows` 黄金样例对照（平局/2M 回退/CRLF/尾换行/offset/replaceAll/错误/待定/knownBefore=false）；`detailHash` 失效。
  - 分窗：默认 24/240、最新轮永不截断、前补用户步骤、hasMore/oldestCursor 空值、同 at 排序、opaque ID（含 `+ / = :`、`:assistant` 后缀）、非法/跨会话游标 `cursorMissed`、编辑重发后加载更早、prepend 去重；运行中 `trace-changed` 刷新时保留已加载更早步骤/滚动/详情。
  - 兼容壳 vs 旧行为逐项对照；新接口鉴权（`execution-access.test.js`、`execution-totp.test.js` 补 `/overview /trace /live /call /stream` 未登录/错误 token/正确 cookie 三条）。
  - 静态 304/强 ETag/`If-None-Match` 多值；gzip（`q=0` 忽略、小响应不压、`Vary`、压缩可解压）；Bun 运行时 zlib 冒烟。
  - SSE 服务端：`hello` 首帧/`seq` 递增/pending 握手/400 conversation/401/403/429（`too_many_streams` 不计认证失败）/事件帧（中文 emoji 跨 chunk、`\r\n`、`\r`、多行 data、注释）/心跳重验（key 禁用/轮换/删除、TOTP 重绑/解绑/损坏、配置损坏有/无 lastGood、accessRequired 翻转、remote URL 变更、logout 同页断流）/绝对寿命/背压超限断开/限额（principal+clientId+remote 未识别桶）/`server.close()` 活动流 1s 内回调/客户端 abort cleanup；真实 sqlite WAL 写入、原子 rename、同 size+mtime 替换、unrelated 文件、watch 失败降级 stat；多流共享一次指纹/一次 watcher/一次 queue 调度；写端点失效缓存并立即推送；无 daemon 保留缓存不关流不刷屏；agent-host 订阅去抖/关闭/删除/无 socket 不抛错。
  - SSE 前端：帧解析纯函数单测（`\r\n`/`\r`/注释/多行 data/跨 chunk UTF-8/256KB buffer 上限）；状态机（特性检测失败直接 fallback、401/403 单飞重试、429 不进 authGate、首帧 10–15s/稳态 60s 看门狗、3 次失败回退 1s `/live`、退避上限、`seq`/generation 过滤、`pendingTraceRevision` 防旧 revision 回退、隐藏/可见/pageshow/online/offline 暂停与校准、切换 abort、pending 25s 超时 abort 流）。
  - 前端：会话缓存首帧（无骨架、滚动恢复、无旧帧闪烁）、keyed patch（节点复用、展开态保留、密度切换强制重建、live 节点独立）、三循环 `authGate` 单飞与 401/403 统一暂停、`refreshNow(kinds)` 一次性刷新与事件去重、`pending` 新会话流程、`follow` 不关闭、懒加载并发/IO/重试/404、加载更早锚点、`focusReturn` 自动翻页定位、`renderSessions` 随 navigation 重算。

### 10.2 手工/真机验收（手机 + Cloudflare 隧道为主）

1. **切换体验**：主会话 ↔ 子代理来回切换、已访问 ↔ 未访问会话：已访问无骨架即时显示、滚动/折叠/草稿保留；未访问加载与流量明显下降（抓包或 DevTools 核对响应大小/耗时）。
2. **隧道压缩实测**：快速与固定隧道分别带/不带 `Accept-Encoding: gzip` 请求 `/trace`，确认边缘是否压缩、源站 gzip 生效与体积；区分隧道/局域网直连。
3. **运行中**：长任务多轮工具调用；滚动阅读不被整页重建打断；新轮次/工具完成 1–3s 内出现；展开工具卡按需加载、文件 diff/全屏正常；详细密度不触发请求风暴。
4. **长会话**：首屏最近 ~24 轮；顶部加载更早正常、不跳动；跨窗口文件变更统计正确（含跨窗口 StrReplace/Read）；`cursorMissed` 行为。
5. **follow/新会话/历史**：follow 默认跟随仍能自动切到新活跃主会话且不关开关；新建会话 pending 出现前后不闪错会话；移动端返回手势/列表↔详情恢复位置。
6. **SSE**：经 Cloudflare 快速与固定隧道分别验证：`hello` 首帧延迟、无 `content-encoding`、静置 >100s（仅 25s 心跳）不断流、移动网络切换重连、页面隐藏断流/恢复校准、401/403 登录门、同页退出立即断流、key 轮换/禁用/TOTP 变更/remote URL 变更最长 25s 内断流、连续失败回退轮询、慢消费者/多标签不挤占（LAN HTTP/1.1 已知限制）；`handles` 无泄漏（Bun 以 close 回调/端口/进程退出验证）。Cloudflare 缓冲/压缩行为为检查项，不预设必然成功。
7. **稳定性与日志**：多设备（手机+电脑）同时看不同会话互不干扰；`execution-service.log` 无 watch 失败刷屏；缓存重建/命中可观测（临时计数日志验收后移除或降 debug）。

### 10.3 验收门槛

- 已访问会话切换：无骨架、内容首帧呈现、滚动/折叠/草稿恢复；服务端缓存命中 < 50ms（本机）。
- 基准长会话 fixture（≥200 步含大字段）：默认窗口 JSON ≤ 250KB、gzip 后 ≤ 80KB（按真实 fixture 校准；超限时启用正文延迟/字节预算自适应）；`/live` 未变 < 300B、变化 < 2KB。
- 运行中：整棵时间线不再重建（仅变化步骤替换/追加）；端到端新内容 ≤ 1.5s（本机/局域网）/ ≤ 2–3s（隧道，SSE 目标 ~1s）。
- 兼容壳行为与现有测试一致；全部现有测试通过；新增测试通过；`handles.test.js` 无泄漏。

---

## 11. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 指纹漏列/状态掩蔽（MAX 字典序、旧行更新、同毫秒） | 页面不更新 | 求和+状态计数+rowid+`msg_chars`；逐表写入单测；30s 安全网；`stat` 门控只在文件变动时计算 |
| 子代理发现漏判（pending Task、新子会话、无父会话） | 导航滞后、Task 卡不可点 | 动态 `relatedIds`；`unstable` + 廉价全局会话签名（~0.01s）+ 2–3s 安全网；禁止每轮跑 0.84s 候选扫描 |
| 轻量字段遗漏导致摘要失真 | 思考块消失、行数 0、取消误判、Todo 0 项等 | `LIGHT_TEXT_KEEP` 保留小文本 + `preview` 派生字段 + 逐卡片对照表 + 黄金测试；详情合并整体替换 |
| ID 字符集与游标歧义（`+ / = :`、`:assistant`、同毫秒） | `/call` 400、加载更早错乱 | 不透明 ID 只校验长度/控制字符；`detailKey` 用 `round+index`；游标含版本+conversationId；统一 comparator + 去重 |
| 文件变更统计与前端口径偏差（2M 回退、平局、null 语义） | 增删行数/全屏 diff 错误 | 按 5.4 逐条复刻；黄金样例对照测试；`fullKnown`/truncated 字段齐全 |
| 懒加载交互退化（详细密度请求风暴、builder 闭包旧值） | 卡顿/空内容 | builder `(container, view)` 协议；IO root/根边距按滚动模式与缩放；并发 4 + 去重 + 切换 abort；缓存命中同步构建 |
| keyed patch 破坏密度/折叠/滚动 | 功能回归 | 密度变化强制重建；openKeys 快照恢复；builder 随节点管理；显式滚动容器与锚点；移动端返回手势回归清单 |
| follow/pending/历史与缓存冲突 | follow 被关闭、闪旧会话、恢复错位 | `selectConversation(source)`；pending 契约不回退；缓存感知历史；follow 较短 overview 节拍 |
| SSE 鉴权撤销/连接泄漏/隧道断连 | 安全问题、测试挂起、实时失效 | `res.on('close')` 唯一清理信号；包装 `server.close` 先关流；`req.setTimeout(0)` 且保留 `requestTimeout` 默认；共享心跳重验 Host/Origin/TOTP/Cookie（最长 25s 断流，同页 logout 立即断流）；3 次失败回退轮询；真机矩阵 |
| logout 无状态 Cookie / `lastGood` 语义 | 跨标签旧 Cookie 仍可能有效；配置损坏沿用旧策略 | 文档/验收明确已知限制；同页 logout 先 abort 流；可选进程内撤销摘要集合另行决策；不宣称“损坏即断流” |
| `req.on('close')` 误用 / SSE 测试挂起 | 流建连即被清理成哑巴流；`server.close` 挂起 | 生命周期只用 `res.on('close')`；禁止 `req.resume()`；包装 `server.close` + `handles` SSE 回归；Bun 单独冒烟 |
| 慢消费者背压 / 连接限额误伤 | 内存增长、token 旋转绕过配额、429 误入登录门 | 每事件最新快照合并 + 256KB/10s 断开；principal+clientId+global 三层限额与 `remote-unidentified` 桶；429 `too_many_streams` 不进 authGate |
| 配置/设置同步与 `overview-changed` 风暴 | 跨设备设置滞后或 `loadMainProjects` 高频重跑 | `settings-changed` 广播 + `ping` 信封；不实现 `overview-changed`，overview 保持轮询 |
| Bun 运行时 handles 盲区 | 泄漏在 Bun 下检测不到 | Bun 冒烟改用 close 回调/端口释放/进程退出，不依赖 `getActiveResourcesInfo()`（Bun 恒为 `[]`）；核心清理逻辑幂等并有 Node 资源计数测试 |
| 缓存内存占用（full 2–3MB/会话、对象开销 2–4 倍） | 服务进程内存上涨 | LRU 6 会话 / 24MB（`Buffer.byteLength`，full+light+details 计入）；single-flight；淘汰 abort |
| 协议不兼容（旧页面/旧缓存 JS） | 旧页面报错 | 兼容壳全保真保留一个次版本；`execution.html` no-store；静态资源 ETag/304；接口新增不破坏旧形状 |
| 字段形状变化（`query/questionsRaw/todosRaw`） | 前端读取点遗漏 | 保持 plain 形状 + `fieldMeta`/`preview` 提供元数据，不强行改形状；逐卡片单测 |
| gzip/Cloudflare 行为差异 | 收益不及预期 | 只用内置 gzip；实施前隧道实测；源站压缩对直连确定有效 |
| 测试回归与夜间脚本失效 | CI 红/覆盖缺失 | 10.1 受影响清单逐条更新；`performance-baseline` 修复 token 获取；补 `execution.css` 断言与 handles 回归 |

---

## 12. 决策记录与复核修订

### 12.1 决策记录

| 日期 | 决策 | 说明 |
|---|---|---|
| 2026-12-28 | 主使用场景 = 手机 + Cloudflare 隧道 | 优先降载荷、降请求次数 |
| 2026-12-28 | 长会话首屏：最近 24 个 round 步骤（`minRounds=24`, `maxSteps=240`）+ 加载更早 | 参数可调 |
| 2026-12-28 | 接受工具卡片详情懒加载 | 展开/全屏时按需请求并缓存；详细密度按视口加载 |
| 2026-12-28 | `follow` 默认跟随保持现状 | 配合会话缓存降低切换成本；修复拆分接口后不关闭 follow、不退化跟随时效 |
| 2026-12-28 | 选“接口拆分”方案，不做仅传输缓存的保守方案 | 根治全局 etag/全量聚合/整树重建 |
| 2026-12-28 | `/api/execution/state` 保留兼容壳一个次版本 | 逐项保真旧语义；移除前在 CHANGELOG 说明 |
| 2026-12-28 | SSE 推送纳入本批（P1.5） | 1s live 轮询保留为回退；真机隧道矩阵验收 |
| 2026-12-28 | SSE 清理/关闭语义 | `res.on('close')` 唯一清理信号；禁止用 `req.on('close')`/消费请求体；包装 `server.close` 先关全部流 |
| 2026-12-28 | SSE 超时设置 | 保留 `requestTimeout/headersTimeout` 默认值，SSE handler `req.setTimeout(0)`，`server.timeout` 保持 0 |
| 2026-12-28 | SSE 事件与设置同步 | 不实现 `overview-changed`；`settings-changed` 广播 + `ping` 信封；每连接 `seq` 单调递增 |
| 2026-12-28 | SSE 鉴权已知限制 | 心跳最长 25s 断流（同页 logout 立即断流）；跨标签无状态 Cookie 与 `lastGood` 语义不改现有鉴权模型，文档如实登记 |
| 2026-12-28 | SSE 回滚方式 | 前端本地开关（`?stream=0`/localStorage）强制轮询；不新增控制台 UI、端口或服务端设置 |
| 2026-12-28 | 逐字流式输出不做 | 引擎不落流式 delta，另立项 |

### 12.2 复核修订摘要（2026-12-28，双代理复核后）

- 指纹 SQL 改为 COUNT + SUM（TEXT）+ 状态计数 + rowid + `msg_chars`；增加 `stat` 门控、共享短缓存、single-flight、`unstable` 全局签名、`relatedIds` 动态派生。
- 统一 `revision` 算法（`ensureRevision`；`/live` 与 `/stream` 不构建 full trace）；`/live` 与 `/trace` 字段契约补齐（envelope、`exists/pending`、`queue` 形状）；语法/结构复核见 12.3。
- 明确 `/state` 兼容壳保真清单（queue 实时、memo 语义、默认主会话回退、etag/unchanged 字段、3MB 序列化开销优化）。
- 新增不透明 ID/游标规则（含 `+ / = :` 与 `:assistant` 后缀实测）、`detailKey` 按 `round+index`、`detailHash` 失效机制。
- 轻量裁剪改为阈值规则（`LIGHT_TEXT_KEEP`）+ `fieldMeta` + `preview` 派生摘要 + 逐卡片消费清单；补 `change.fullKnown` 与文件快照/行级 diff 逐条对齐（含 2M 回退、平局、null 语义、after 不额外截断）。
- keyed patch 补齐节点/builder 管理、密度强制重建、openKeys 快照、live 节点、渲染签名清单、显式滚动容器/锚点/`focusReturn` 自动翻页、每会话全部 UI 状态（含 answered/drafts/queue 编辑）。
- 修正 follow（`selectConversation(source)`、不关 toggle、1.5–2s overview 跟随节拍）与 pending 新会话契约（`pending:true` 不回退）、统一 `authGate` 与 `pollSoon(kind)` 映射、`applyEnvelope` 统一处理 settingsVersion/host/now。
- 兼容壳与 P0/P1 边界：P0 `detailMode:'full'` 不做窗口/懒加载（避免分窗+前端 buildFileChanges 失真）；P1 一起切换 light+window+server change。
- SSE 纳入本批（P1.5）：初版设计经 SSE 专项复核后已在 7.2/5.6/6.x/9/10/11 全面修订，详见 12.3。
- 测试修订：列出受影响现有断言与 nightly token 问题、新增用例清单、验收数值改为按真实 fixture 校准（窗口 ≤250KB / gzip ≤80KB）。

### 12.3 SSE 专项复核修订摘要（2026-12-28，探针实测：Node 24.18 / Bun 1.5.0）

- **清理与关闭**：唯一清理信号改为 `res.on('close')`（禁止 `req.on('close')` 作断开信号、禁止消费请求体）；包装 `server.close` 先 `streamHub.closeAll` 再原 close；`req.setTimeout(0)` 且保留 `requestTimeout/headersTimeout` 默认（不全局设 0）；Bun `getActiveResourcesInfo()` 恒空 → Bun 侧改用 close 回调/端口释放/进程退出冒烟；`handles.test.js` 增 SSE 场景。
- **鉴权撤销语义**：抽取共享 `authorizeRequest`（重验 Host/Origin/armed/remoteUrl、每次重读 TOTP store、Cookie/plain-key、token）；如实登记 `lastGood` 语义与跨标签 logout 无状态 Cookie 限制；key/TOTP/remote 变化最长 25s 断流，同页 logout 先 abort 流立即断；可选配置 watch 加速。
- **agent-host 订阅生命周期**：`subscribe` 需引用计数、有订阅者不空闲回收、仅在有订阅者时启动重试定时器、保留快照、无 socket 不抛错、`deleteSessions` 关闭并通知、`closeWatcher/control.close` 清全部定时器并可重复调用。
- **事件契约与数据流**：`/stream` 纳入 5.1.7，新增 `seq`、`exists/pending`、`settings-changed`；取消 `overview-changed`；明确 `hello` 与 `/trace` 竞态的 `seq/generation/pendingTraceRevision` 规则；拆分 `ensureRevision / ensureLive / ensureTraceEntry`，推送事件绝不触发完整 trace；dirty 事件绕指纹短缓存；订阅会话 pin 住缓存；`fs.watch` 监听父目录 + 文件名过滤（含 null）+ 忽略 `eventType` + 仅流存在时创建 + stat 兜底；`executionFileSignature` 增 `ino/ctimeMs`。
- **限额/背压/同步**：principal+clientId+global 三层限额、`remote-unidentified` 桶、429 `too_many_streams` 不进 authGate；每事件最新快照合并 + 256KB/10s 背压断开；绝对寿命 12–24h；共享心跳与 queue 调度器；daemon 不可用保留缓存不关流；设置变更广播 `settings-changed`。
- **前端**：`authGate.ensureToken` + `apiFetch` 覆盖全部请求（含 `apiJson`/文件/设置/流）；`refreshNow(kinds)` 一次性刷新与 SSE 去重；流状态机完整帧解析/首帧与稳态看门狗/`seq` 与 `generation` 过滤/`trace-changed` 合并保留已加载更早窗口/退避回退；`logoutConnection` 先 abort；`visibilitychange/pagehide/pageshow/online/offline`；pending/follow 流重建；`?stream=0` 回滚。
- **测试**：fake control `subscribe` 优雅降级、`openSse` 测试 helper、心跳/轮询/去抖/兜底间隔注入、SSE 用例扩充（鉴权撤销/背压/关闭清理/无残留句柄/Bun 冒烟）、nightly token 修复；新增第 13 节“降级、兜底与回滚”。

---

## 13. 降级、兜底与回滚

### 13.1 全局原则

1. **增强层可失效，基本链路不可断**：SSE、缓存、分窗/懒加载、keyed patch 任一失效，必须自动回到已验证的简单路径（轮询、全量 trace、直读 DB、整树重建），不白屏、不 500、不阻断发送/停止/回答/队列/删除/新建等操作。
2. **安全 fail-closed，功能 fail-safe**：鉴权/授权失败一律关闭连接或拒绝请求；功能增强失败默认降级到旧路径继续可用。
3. **回滚不改数据**：无 DB schema/引擎变更；回滚通过前端本地开关、静态资源回退、旧接口兼容壳完成，不需要回滚数据库或引擎。

### 13.2 自动降级与兜底清单

| 组件 | 触发条件 | 降级/兜底行为 | 恢复条件 |
|---|---|---|---|
| **SSE 连接** | 特性检测失败、建连失败、非 200、`content-type` 非 `text/event-stream`、`body` 不可读、首帧 10–15s 超时、稳态 60s 看门狗、连续 3 次失败 | 进入 `fallback`：启动 single-flight 1s `/live` 轮询（+ trace revision 驱动）；后台按 1s→30s 退避继续重试 SSE | 重试收到 `hello` 后停 fallback，做一次 `/live`+`/trace`+`/overview` 校准 |
| **SSE 401/403** | token 过期/重启、Cookie 失效 | 单飞 `ensureToken({force:true})` 重试一次；失败 `pauseAllLoops()` + abort 流 + 登录门；登录成功 `resumeAllLoops()` + 重建流 | 重新登录/换到新 token |
| **SSE 429 `too_many_streams`** | 并发流限额 | 不进 authGate；按 `Retry-After` 进入 fallback 轮询并退避重试 | 配额释放/`Retry-After` 到期 |
| **SSE 心跳鉴权失效** | key 禁用/轮换、TOTP 重绑、remote URL 变更、`enforcement` 失败 | 服务端发 `error {code:'auth'}` 并 `res.end()`；客户端按 401 路径处理（同页 logout 立即 abort 断流） | 重新认证后重连；最长 25s 察觉 |
| **SSE 连接异常/慢消费者** | 写入背压 >256KB 或 10s 无 drain、连接绝对寿命到点 | 服务端 `res.destroy()` 断开；客户端重连/回退；不影响其他流与 `/live` | 客户端重连成功 |
| **服务端 `traceCache`/指纹异常** | sqlite 查询报错、缺表、db 不存在、LRU 淘汰 | 缓存层失败跳过缓存：`/trace` 直读 `readExecutionTrace`、`/live` 用轻查询、`/state` 走原直读路径；db 缺失返回 `exists:false` 空态；不 500（除真正读库失败给可重试错误） | 下次请求重试或文件恢复 |
| **指纹漏判/陈旧** | 极端未覆盖变更 | 30s 安全网强制重建（`unstable` 2–3s）；etag 相同仍 `unchanged`；用户操作触发 `refreshNow` 强制刷新；`stat` 门控覆盖所有 DB 写入 | 安全网/操作触发后自愈 |
| **`ensureRevision`/dirty 事件失败** | 指纹/事件处理异常 | 记录冷却日志，不推送错误 revision；客户端轮询 `/live` 仍按缓存/直读工作；安全网兜底 | 下次 `stat`/事件成功 |
| **`/trace` 异常/游标错** | `cursorMissed`、非法游标、会话被编辑重发、pending | 返回最新窗口并重置前端窗口与滚动；`pending:true` 不显示旧会话，25s 超时回空态/列表 | 用户重新进入或自动重拉 |
| **`/call` 详情失败** | 404 `step_not_found`、网络/超时、解析失败 | 卡片显示错误行 + “重试”；404 触发一次 trace 重拉并标记本 revision 不再请求；摘要与其它卡片/正文/操作不受影响；缓存命中时不请求 | 重试成功或 trace 刷新后 hash 变化 |
| **轻量化/懒加载整体问题** | P1 线上回归（摘要缺失、详情不可用等） | 前端资源回退到 P0 版本：同一 `/trace` 支持 `detailMode:'full'`（完整字段、无窗口/懒加载）；旧 `/state` 兼容壳仍可用 | 修复后重新发布 |
| **分窗/加载更早** | 游标失效、请求失败、focusReturn 未命中 | `cursorMissed` 回最新；自动加载失败不自动重试（显示手动重试）；`focusReturn` 最多自动翻 5 页后回退滚底并保留“返回主代理”按钮 | 手动重试或重新进入 |
| **文件变更统计未知** | 基线被截断/窗口前内容未知/详情未取到 | 沿用现有降级：`knownBefore=false` 只显示新增行数；不展示虚假 diff；详情到达后再展示完整 diff | 详情加载成功 |
| **前端 keyed patch 异常** | 节点/builder 状态不一致、渲染抛错、缓存条目损坏 | 捕获异常 → 清空节点表全量重建该会话；缓存条目损坏丢弃重拉；连续异常触发安全阀禁用 patch 走旧全量渲染（`refreshView + render`） | 下次渲染成功 |
| **前端缓存/懒加载写入过期** | 切换会话/条目淘汰后迟到响应 | 响应按 `conversationId + generation + seq` 校验后丢弃；缓存条目淘汰时 abort 在途请求；不覆盖新条目 | 下一次正确响应 |
| **`/live`、`/overview` 请求失败** | 网络错误、超时、5xx | 保留上一份缓存展示 + 现有错误提示；循环按 2s→5s→15s 退避重试；401/403 走 `authGate`；不中断其它循环/SSE（各自独立） | 请求恢复 |
| **`agent-host` 不可用/重启** | socket 不存在、daemon 崩溃、session not found | watcher 负缓存 + 指数退避并保留最后 interactions 快照；queue 保留最近缓存 + 可选 `error`；控制操作按现有错误提示返回；**不关 SSE 流**、不清空已填写的回答/队列草稿 | socket 出现/恢复、DB 指纹变化、用户操作时重置重试 |
| **服务端停服/关闭** | 进程退出、SIGTERM、测试关闭 | 包装 `server.close` 先 `streamHub.closeAll('shutdown')` 结束全部流并清定时器/watcher，再原 close；`server.on('close')` 幂等兜底 `control.close()`（关闭 watcher/共享 http2 session） | — |
| **旧页面/旧缓存 JS** | 页面未刷新、协议新增 | `/api/execution/state` 兼容壳保真保留一个次版本；新接口为新增；`execution.html` no-store、静态资源 ETag/304 | 页面刷新后走新接口；一个次版本后移除兼容壳 |

### 13.3 回滚开关与发布保障

- **SSE 回滚**：前端本地开关 `?stream=0` 或 localStorage 强制轮询；真机/隧道矩阵失败时默认关闭 SSE 订阅（服务端接口保留但无流）；`/live` 1s 轮询始终保留。不新增控制台 UI/端口/服务端设置。
- **分阶段发布**：P0 → P1 → P1.5 同批交付但可独立验收；每个阶段可停在上一阶段稳定版；P0 的 `/trace`（`detailMode:'full'`）与 P1 同形，前端资源回退即可回到全量路径。
- **兼容壳**：`/api/execution/state` 保留一个次版本；旧打开的页面无需刷新即可继续工作；移除前在 CHANGELOG 说明并在发布说明中提示刷新。
- **回装旧版本**：无 DB schema/引擎变更，按现有发布流程可回装上一版本；验证顺序沿用既有规则：先本机 darwin-arm64 实测（含手机隧道、SSE 开关开/关、回退演练），再构建其余平台。
- **回滚触发条件（验收数据决定）**：SSE 真机首帧失败率高/频繁回退、端到端延迟未改善、隧道流量恶化、切换/滚动/折叠回归、`handles` 泄漏、旧页面兼容壳失败——任一触发即关闭 SSE（前端开关/发布回退）或回退对应阶段，不带着已知回归继续放量。

### 13.4 降级时也不可破坏的红线

1. 发送、停止、回答 AskQuestion、队列编辑/取消/排序、删除会话、新建会话在 SSE 失败、缓存失效、懒加载失败时仍可用（原 HTTP 接口 + 一次性刷新 + 错误提示）。
2. 任何降级路径都不得放宽鉴权（SSE 回退到 `/live` 仍走完整 Host/Origin/Token/Cookie/TOTP 守卫；enforcement 失败继续 fail-closed）。
3. 旧页面在兼容壳下行为不变；`follow`、密度、滚动恢复、移动端返回手势不受降级路径影响。
