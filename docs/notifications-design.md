# 消息提醒（系统通知）重设计方案

> 状态：**已实施并发布**（桥接 0.3.83 + App 0.2.2，2026-12-31）—— 方案与实施记录见文末「六、实施记录（2026-12-31）」。涉及两个仓库：桥接执行服务（本仓库，通知事件接口）+ Android App（`cursor-bridge-app`，通知引擎、设置页与设备拖动排序）。
>
> 背景：App 端已上线（v0.2.1，含前台「等待输入」单类通知）。原网页端 Web Push POC 已回滚，本次借助 App 端重新设计系统通知，端到端打通「任务完成、任务失败、工具授权（审批）、等待回答（问答）」四类事项。

## 〇、已确认的决策

| 项 | 决策 |
|---|---|
| 后台范围 | 仅前台实时提醒 + 回前台补发；App 退后台 / 锁屏不轮询、不提醒 |
| 通知类型 | 任务完成、任务失败、工具授权（审批）、等待回答（问答），共四类，默认全开 |
| 设置作用域 | 全局一套（所有设备共用），存 App 本地设置页 |
| 正在查看的会话 | 照常发系统通知（不做抑制） |
| 运行环境 | 系统通知只在 App 原生运行环境生效；网页 / 浏览器环境不接入、不申请权限 |

---

## 一、产品方案

### 1.1 目标与非目标

**目标**

- 系统通知全链路：桥接事件 → App 判定与过滤 → 系统通知 → 点击直达会话 → 状态自动回收。
- 四类事项可独立开关，设置立即生效并跨启动保留。
- 多机可辨（通知带设备名），同事件只提醒一次，处理完自动消失。

**非目标（本期不做）**

- 后台 / 锁屏实时推送（前台服务保活、FCM、Web Push、邮件等外部通道）。
- 每台设备单独设置通知类型。
- 浏览器端系统通知（网页端保持现状，零权限请求）。
- 正在查看的会话通知抑制。

### 1.2 通知类型与触发条件

| 偏好键 | 名称 | 触发条件 | 回收方式 |
|---|---|---|---|
| `done` | 任务完成 | 主会话最新 run 正常结束（`completed`） | 一次性；点开或划掉即消失 |
| `failed` | 任务失败 | 主会话最新 run 失败 / 出错（`failed`/`error`） | 一次性 |
| `approval` | 工具授权（审批） | 会话存在待处理 `exec_approval`（含子代理冒泡到父会话） | 审批处理完（不再 pending）自动关闭 |
| `question` | 等待回答（问答） | 会话存在待处理 `ask_question` | 回答完自动关闭 |

补充规则：

- 用户主动取消 / 停止（`cancelled`/`canceled`/`interrupted`/`stopped`）不通知。
- 子代理会话自身的完成 / 失败不单独通知（随父任务体现）；子代理冒泡的审批 / 问答会通知，归属并跳转父会话，正文标注「（子代理）」。
- 会话有排队续跑（queue）时，等最后一条 run 停下来再判断完成 / 失败，避免中途误报「完成」。

### 1.3 通知文案与点击行为

设备名取 `Machine.DisplayName()`；会话标题、命令、问题、失败原因按长度截断（标题约 28 字，命令 / 问题约 60 字，失败原因约 80 字）。

| 类型 | 通知标题 | 通知正文（示例） | 点击 |
|---|---|---|---|
| 任务完成 | `书房电脑 · 任务完成` | `“修复登录页样式问题”已完成` | 直达该会话 |
| 任务失败 | `书房电脑 · 任务失败` | `“修复登录页样式问题”执行失败：HTTP 401 …` | 直达该会话 |
| 工具授权 | `书房电脑 · 等待工具授权` | `“修复登录页样式问题”请求执行命令：npm run build` | 直达该会话（审批卡片所在会话） |
| 等待回答 | `书房电脑 · 等待你的回答` | `“修复登录页样式问题”：要使用哪种方案？`（多问时追加「等 N 问」） | 直达该会话 |

- 审批操作的中文标签沿用页面：删除文件 / 写入文件 / 读取文件 / 执行命令 / 调用 MCP 工具；对象优先显示 `path`、`command`、`toolTitle`。
- 子代理审批正文：`（子代理）请求写入文件：/path/…`。

**点击直达会话的实现依据（已核对代码）**

- 远程控制页已支持 `?conversation=<id>` 直达：`execution-ui.js` 的 `initLocationState()` 读取该参数后设置 `state.conversation` 并进入详情面板；移动端会压入页面历史，返回手势回到列表。
- App 目前固定加载 `/?shell=1`（`bridgeclient.PageURL`）。改造为通知点击时加载 `/?shell=1&conversation=<会话ID>`（会话 ID 经 `CONVERSATION_ID` 同款规则校验并 URL 编码）。
- 冷启动点击：沿用 `pendingNotifyOpen` 待办机制，扩展为同时保存会话 ID，`Start()` 完成后打开。
- 同一设备页面已打开时复用现有 WebView 直接导航到目标会话 URL；不同设备则按现有流程切换设备页。

### 1.4 生命周期与去重规则

- **稳定 ID，就地更新**：同一会话同一类型的审批 / 问答聚合成一条通知（`…等 N 项`），数量或内容变化时同 ID 替换，不重复弹。
- **审批 / 问答**：按「设备 + 类型 + 会话」追踪。会话该类 pending 清空 → 关闭通知并清理状态；用户点开后未处理完 → 不再重复弹；处理完再出现的新交互会重新提醒。
- **完成 / 失败**：按事件 ID（run）去重；轮询重叠窗口和回前台补发都不重复。每个 run 最多一条。
- **关闭类型开关**：立即关闭该类型当前已显示的通知并停止产生；重新开启后以当前状态为准（仍 pending 的审批 / 问答会重新出现）。
- **删除设备 / 清除全部凭据**：关闭该设备全部通知并丢弃状态。
- **App 进程被杀重启**：通知游标丢失 → 不补发历史完成事件；当前 pending 仍会提醒。
- **退后台 / 回前台**：退后台停止轮询、不发通知；回前台立即拉取：pending 按当前状态提醒，期间结束的 run 补发（窗口 12 小时、每设备每次上限 50 条，超出截断）。

### 1.5 设置页「通知类型管理」

在 App 设置页「通知」分组内扩展如下（全局一套，点开关即保存并生效）：

```
设置 › 通知
┌────────────────────────────────────────────────┐
│ 🔔 任务完成                          [开关]    │
│    会话回复完成时提醒                          │
│ ─────────────────────────────────────────────  │
│ 🔔 任务失败                          [开关]    │
│    会话执行失败或出错时提醒                    │
│ ─────────────────────────────────────────────  │
│ 🔔 工具授权（审批）                  [开关]    │
│    等待你批准命令、写文件等操作时提醒          │
│ ─────────────────────────────────────────────  │
│ 🔔 等待回答（问答）                  [开关]    │
│    会话向你提问等待回答时提醒                  │
│ ─────────────────────────────────────────────  │
│ 🔔 发送测试通知                      ›         │
│    按已开启的类型发送示例通知；首次会请求系统通知权限 │
└────────────────────────────────────────────────┘
```

- 默认四类全开；偏好存 App 本地（`notifications.json`，原子写、0600，损坏或缺失回退默认）。
- 系统权限被拒（首次 Show 返回错误）时，分组内显示提示：「系统通知权限未开启，请在系统设置 › 应用 › Cursor Bridge › 通知中允许」。
- 平台不支持系统通知时，分组显示「当前环境不支持系统通知」，开关禁用。
- 四类全关时点击「发送测试通知」提示「请先开启至少一种通知类型」。
- 更新「关于」页关于通知的说明文案。

### 1.6 运行环境检测（网页 vs App）

- **唯一系统通知出口在 App 原生层**：`mygo.NewNotification(...).Show()` 只由 App 通知引擎调用；调用前检测 `mygo.NotificationsSupported()`（平台能力）、本地偏好、系统权限。
- **网页 / 浏览器 / PWA 环境**：不引入 `Notification` API、不注册 Service Worker 推送、不轮询通知接口、不请求通知权限；远程控制页不出现任何通知设置入口（设置只在 App 原生设置页）。
- **壳环境识别**：沿用页面现有 `?shell=1`（`SHELL_MODE`）作为「App 壳环境」的唯一标记（App 打开设备页恒带），浏览器环境不带。本次不要求网页侧新增通知代码；此后页面若有任何壳内能力，一律以该标记为准。
- App WebView 内不重复使用浏览器通知，避免两套通知与权限弹窗。

---

## 二、技术方案

### 2.1 总体分层

```
┌─ 桥接执行服务（每台设备）────────────────────────────────┐
│ 事件源：overviewSnapshot() 活跃会话                        │
│         interactionsWatchFor() 待处理审批/问答             │
│         runs 表窗口查询（已结束的 run）                     │
│ 接口：GET /api/execution/notifications?since=<cursor>     │
└───────────────────────────┬───────────────────────────────┘
                            │ HTTPS，复用现有鉴权（cookie/token/key）
┌─ App 原生（Android / Mygo）───────────────────────────────┐
│ 通知引擎：每机 cursor/状态机、偏好过滤、去重与生命周期        │
│ 偏好：notifications.json（全局一套）                       │
│ 出口：mygo.NewNotification → Android 通知栏                │
│ 点击：解析通知 ID → 打开设备页 ?shell=1&conversation=<id>  │
└────────────────────────────────────────────────────────────┘
网页 / 浏览器 / PWA：不接入系统通知（不调用 Notification API）
```

### 2.2 桥接执行服务：通知 feed 接口

**路由**：`GET /api/execution/notifications?since=<cursor>`（放入现有 `/api/execution/*` 鉴权块，复用现有 host/origin/会话 cookie/连接密钥校验，不新增鉴权模型）。

**响应示例**

```json
{
  "ok": true,
  "now": 1790000000000,
  "cursor": "1790000000000",
  "host": { "name": "MacBook", "system": "macbook", "custom": false },
  "settingsVersion": 12,
  "pending": [
    {
      "interactionId": "turn-1:subagent:child-1:call-2:q-1:scope-1:0",
      "kind": "exec_approval",
      "conversationId": "conv-parent",
      "conversationTitle": "修复登录页样式问题",
      "projectName": "tools/magpie-agent",
      "subagent": true,
      "operation": "shell",
      "command": "npm run build",
      "path": "",
      "toolName": "",
      "toolTitle": "",
      "reason": ""
    },
    {
      "interactionId": "turn-2:q-2",
      "kind": "ask_question",
      "conversationId": "conv-1",
      "conversationTitle": "重构配置加载",
      "projectName": "tools/magpie-agent",
      "subagent": false,
      "title": "方案确认",
      "question": "要使用哪种方案？",
      "questionCount": 2
    }
  ],
  "events": [
    {
      "id": "run-abc:completed",
      "type": "done",
      "runId": "run-abc",
      "conversationId": "conv-1",
      "title": "修复登录页样式问题",
      "projectName": "tools/magpie-agent",
      "at": 1789999990000,
      "failure": ""
    }
  ]
}
```

**`pending` 推导（当前状态，客户端按快照对账）**

- 数据源：`overviewSnapshot().active`（所有项目运行中的主会话）→ 对每个会话调用 `interactionsWatchFor(conversationId)`（与 `/api/execution/live` 同源，天然含子代理冒泡与合并逻辑）。
- 把 `exec_approval` / `ask_question` 映射为精简摘要字段（命令、路径、问题均截断），`subagent: true` 标记来自 `subagent` / `ownerConversationId`；目标 `conversationId` 统一归到父会话。
- 按 `interactionId` 去重（父会话优先）。不返回时间戳（App 只需「当前是否待处理」）。
- 仅当 App 请求时才触发 watcher 拉起；失去调用后的空闲 watcher 沿用现有 60s 清理规则。

**`events` 推导（无状态，纯窗口查询）**

- 查询 `runs`：`updated_at_ms > since - 1000 AND updated_at_ms <= scanAt AND status != 'running'`（1 秒重叠窗口防同毫秒竞态；App 按事件 `id` 去重）。
- 只保留「该会话最后一条 run 且会话当前已停下」的候选：排除会话仍有 running run 或存在未发送排队轮次（复用 `listQueuedTurns`）的情况，避免队列续跑中途误报。
- 状态映射：`completed` → `done`；`failed` / `error` → `failed`；`cancelled` / `canceled` / `interrupted` / `stopped` 及其他 → 不产生事件。
- 只保留主会话：用 `overviewSnapshot().data.allProjects` 的会话映射补齐标题、项目名，并过滤掉子代理会话（不在主会话映射中）。
- 事件 `id = <runId>:<状态>`；按 `at` 升序，单次最多 50 条；`failure` = `failure_category: failure_summary` 截断。
- **游标**：`scanAt = now()` 在查询前取值，响应 `cursor = scanAt`。首次请求（无 `since`）不返回历史事件，只给 `cursor` 与 `pending`；`since` 过旧按 12 小时截断；`since` 超前按重置处理。游标是服务端时间，服务重启后仍可回调窗口内事件（数据来自 DB，不依赖内存日志）。

**实现落点与收益**

- `control/execution.js`：新增并导出 `readFinishedRuns(dbPath, {since, until, limit})`（沿用 `query` / `quoteText` 参数化写法，兼容无 `failure_*` 列的旧库）。
- `control/execution-server.js`：新增路由与 feed 组装（复用 `overviewSnapshot`、`interactionsWatchFor`、`hostIdentity`、`listQueuedTurns`）；纯映射函数独立导出（状态 → 事件类型、interaction → 摘要）便于单测。
- 性能：`overviewSnapshot` 记忆化、`interactionsWatchFor` 为内存读 + watcher 维护、窗口 SQL 轻量；无客户端请求时零开销。App 侧每设备 8 秒轮询一次。
- 不改动现有 `/overview`、`/live`、`/stream` 行为，网页端零影响。

### 2.3 App `bridgeclient`

- 新增类型 `NotifyFeed` / `NotifyPending` / `NotifyEvent`（与上述 JSON 对应）。
- 新增 `func (c *Client) Notifications(ctx context.Context, since string) (NotifyFeed, error)`：`GET /api/execution/notifications?since=…`，复用现有 `do()`（token 自动续期、错误分类）。
- `normalize.go` 新增 `PageURLWithConversation(baseURL, conversationID string) string`：`baseURL/?shell=1&conversation=<QueryEscape>`；会话 ID 先按 `^[A-Za-z0-9_.:-]{1,160}$` 校验。

### 2.4 App 通知引擎

**轮询调度**

- 前台独立 ticker（8 秒，常量可调）；`Power.OnResume` 立即拉取一次，`Power.OnSuspend` 停止。
- 只轮询当前状态为 `online` 的设备，并发上限 4；遇到 429 按 `Retry-After` 退避（复用现有错误分类）；401 / 403 交由现有刷新流程更新设备状态；404（旧版桥接无此接口）标记该设备 `unsupported`，停止轮询且不报错。
- 若四类偏好全关，停止轮询并关闭已显示通知（重新开启后下次轮询恢复）。

**每台设备的内存状态**（挂在 `runtimeMachine` 或独立结构）

- `cursor`：上次 feed 返回的游标；
- `pending map[string]pendingNotice`：按「类型 + 会话」键记录 `{notificationID, contentKey, suppressed}`（`suppressed` = 用户已点开但尚未处理完，避免重复弹）；
- `seenEvents`：已提醒事件 ID 的有序集合（上限 200）；
- `retryAfter` / `unsupported`。

**决策管线（纯函数，便于单测）**：`feed + prefs + 设备名 + 旧状态 → 通知动作列表 + 新状态`

1. `pending` 按类型偏好过滤（`exec_approval → approval`，`ask_question → question`）；按「类型 + 会话」聚合：首条摘要 + 数量。
   - 新键 → Show；内容变化 → Show（同 ID 替换）；不变 → 不动；
   - 旧键不再存在 → Close 并删状态；
   - `suppressed` 且内容未变 → 不 Show；键消失后清理，下次新交互重新提醒；
   - 关闭某类型时 → 关闭该类型已有通知并清除对应 pending 状态。
2. `events` 按类型偏好过滤（`done → done`，`failed → failed`），跳过 `seenEvents` 中已有的 ID → Show（ID 含 runId）并记入 `seenEvents`。
3. 更新 `cursor`。

**通知 ID 与点击解析**

- 格式：`cbn|<machineID>|<kind>|<conversationID>|<key>`（`kind` ∈ `approval|question|done|failed`；`key` 为 `pending` 或 `runId`，不符合安全字符集时用短哈希替代）。各段仅含安全字符，`|` 分隔。
- `HandleNotificationClick(id)`：解析失败或未知类型忽略；`test-notification` 保持忽略。启动前到达 → 存 `pendingNotifyOpen`（扩展为 `{machineID, conversationID}`）；启动后 → 直接 `openMachineTarget`。
- `openMachineTarget(machineID, conversationID)`：
  - 会话 ID 为空 → 现有 `openMachine(id)`（加载 `?shell=1`）；
  - 否则 → 若同一设备页面已打开（`machineView.id == id`）复用其 WebView `Page().LoadURL(PageURLWithConversation(...))`；否则走 `openMachine` 流程直接加载目标 URL（页面已支持 `?conversation=` 直达）；
  - 设备不存在或已删除 → 忽略。

**设备列表「等待输入」口径统一**

- 现有 `refreshOne` 对前 2 个活跃会话调用 `/live` 计算 waiting 的逻辑移除；改为取通知 feed 的 `pending` 中「不同会话数」作为设备的 waiting 数量（全量活跃会话、只统计真正待用户处理的审批 / 问答，语义与「等待输入」一致）。
- 旧版桥接（无 feed 接口）该设备 waiting 显示 0、无系统通知，建议升级桥接；旧的 `waiting-<设备ID>` 单类通知与 `notifyWaiting` 一并删除，由新引擎取代。

**改动落点**

- `internal/app/notify.go`：通知引擎（轮询、状态机、文案格式化、点击解析）；
- `internal/app/notify_prefs.go`（新增）：偏好模型与文件存储、原子写；
- `internal/app/status.go` / `app.go`：移除 live-wait 相关字段与调用，接入轮询循环与 waiting 更新；
- `internal/app/webview.go`：支持带会话目标的打开 / 导航；
- `internal/app/list.go`：设置页通知分组改造（新增开关行、权限提示文案）。

### 2.5 设置页开关实现

- `settingsView` 的「通知」分组：读取偏好快照构造 4 个 `ui.Switch(c, &localBool)` 行（`settingsRow` 复用，trailing 放开关），`if sw.Changed()` → 调 `a.setNotifyPref(kind, value)`：更新内存偏好 → 原子写文件 → 关闭该类型已显示通知 → 清对应 pending 状态（若关闭）→ 重绘。
- 偏好文件 `notifications.json`：

  ```json
  { "version": 1, "types": { "done": true, "failed": true, "approval": true, "question": true } }
  ```

  缺失 / 损坏回退默认全开；写入用临时文件 + rename、0600。
- 「发送测试通知」：若四类全关提示；否则按已开启类型生成示例通知（ID `test-notification`）；`Show()` 失败记录并在分组内显示权限提示。

### 2.6 改动文件清单

| 仓库 | 文件 | 改动 |
|---|---|---|
| 桥接 | `control/execution.js` | 新增 `readFinishedRuns` 窗口查询 |
| 桥接 | `control/execution-server.js` | 新增 `/api/execution/notifications` 路由与 feed 组装、映射函数 |
| 桥接 | `test/execution-notify.test.js`（新增） | feed 推导与边界单测 |
| 桥接 | `docs/remote-control.md` 等 | 接口说明（实施时按文档结构补充） |
| App | `internal/bridgeclient/types.go`、`client.go`、`normalize.go`、测试 | feed 类型与方法、会话直达 URL |
| App | `internal/app/notify.go`、`notify_prefs.go`、`status.go`、`app.go`、`webview.go`、`list.go`、测试 | 通知引擎、偏好、点击深链、waiting 口径、设置页 |
| App | `docs/design.md`、`README.md` | 新章节与功能说明 |

---

## 三、测试与验收

### 3.1 服务端单测（`test/execution-notify.test.js`，临时 sqlite 夹具 + 桩 control）

- 窗口内 completed / failed 产 done / failed；cancelled / error 分类与过滤；非最新 run、有 running run、有排队轮次时跳过；子代理会话被过滤；标题 / 项目名 / 失败摘要截断；`since` 缺失 / 过旧 / 超前；1 秒重叠不重不漏（与 App 去重配合）；主会话映射缺失时跳过。
- pending：approval / question 字段映射、子代理冒泡去重归父会话、空结果、interaction 缩减字段截断。
- 鉴权：开启访问控制时未鉴权请求被拒（复用现有鉴权路径）。

### 3.2 App 单测

- 通知决策：pending 新增 / 更新 / 关闭 / 点击抑制 / 类型关闭与重开；events 过滤、去重、游标；多机独立；审批 / 问答聚合计数。
- 偏好存储：默认值、读写往返、损坏回退、原子写；开关变更触发关闭通知。
- 通知 ID 解析 / 构造往返、非法 ID 忽略、冷启动待办；`?shell=1&conversation=` URL 构造与会话 ID 校验。
- waiting 口径：pending 不同会话计数；清空归零。

### 3.3 模拟器 / 真机端到端（隔离执行服务 + 测试库副本 + 测试隧道）

1. 在隔离库注入完成、失败 run → 通知栏出现对应通知（`dumpsys notification` + 截图）；点击 → 设备页直接进入该会话详情（URL / 界面确认）。
2. 制造待审批、待问答（真实或测试桩）→ 通知出现且文案含会话标题与摘要；处理完成后通知自动消失；点击直达会话。
3. 设置页：关闭某类型 → 已显示通知消失、后续不提醒；重启 App 偏好保留；四类全关提示；权限拒绝提示。
4. 退后台 → 不轮询不提醒；回前台 → pending 提醒 + 期间完成事件补发。
5. 旧版桥接（404）→ 无崩溃、无通知。
6. 浏览器环境：打开同一远程控制页 → 无通知权限请求、无系统通知；App 内正常。
7. 多机并行：两台设备各自游标与通知互不影响。

---

## 四、实施顺序与风险

**顺序**

1. 服务端 feed 接口 + 单测（桥接仓库）。
2. App `bridgeclient` + 通知引擎 + 点击深链 + waiting 口径（含 Go 单测）。
3. 设置页通知类型管理 + 偏好持久化。
4. 模拟器端到端验收 + 真机确认 + 文档；按你的节奏发布桥接新版本与 App 新版本（桥接需先发，App 对旧桥接降级为无通知）。

**风险与对策**

| 风险 | 对策 |
|---|---|
| `runs.updated_at_ms` 在结束时写入的可靠性需实测 | 实施第 1 步用隔离服务真实会话验证；若不可靠，降级为「活跃会话集合差分 + trace 最后一条 run 状态」，接口契约不变 |
| 通知重复 / 反复弹 | 稳定 ID + 内容哈希 + 点击抑制 + 事件 ID 去重 + 1 秒重叠窗口 |
| 子代理 / 队列续跑误报 | 只取主会话最后一条 run + 无 running + 无排队轮次 |
| 隐私（通知含标题、命令摘要，锁屏可见） | 提供类型开关；摘要统一截断 |
| 多机请求负载 | 8 秒间隔、并发 4、仅在线设备、429 退避、全关时停轮询 |
| 旧版桥接兼容 | 404 → 标记不支持，不报错；建议升级桥接 |

---

## 五、默认取舍（已确认）

- 轮询间隔 8 秒；审批 / 问答按「设备 + 类型 + 会话」聚合；回前台补发窗口 12 小时、每次 50 条。
- 取消 / 停止不通知；子代理完成不单独通知。
- 设备列表「等待输入」数量改由通知 feed 的 pending 计算（旧版桥接显示 0）。
- 旧版桥接（无 feed 接口）降级为无系统通知，不报错。

---

## 六、实施记录（2026-12-31）

> 范围：桥接仓库（`control/execution.js`、`control/execution-server.js`、`test/execution-notify.test.js`）+ App 仓库（`internal/bridgeclient`、`internal/app/notify.go`、`notify_prefs.go`、`status.go`、`app.go`、`webview.go`、`list.go`、`icons.go`、`internal/profiles/profiles.go` 及测试）。已随桥接 0.3.83 与 App 0.2.2 发布；App 同批附带「设备列表拖动排序」与「设备图标」优化（见 App `docs/design.md` §20–§21）。

### 6.1 服务端（本仓库）

- **接口**：`GET /api/execution/notifications?since=<ms>`（`control/execution-server.js`，位于现有 `/api/execution/*` 鉴权与令牌校验之后）。响应：`{ok, now, cursor, host, settingsVersion, pending[], events[]}`，字段与上文一致。
- **已结束 run 查询**：`control/execution.js` 新增 `readFinishedRuns(dbPath, {since, until, limit, overlapMs, latestOnly})`——时间窗口 `updated_at_ms ∈ (since-overlap, until]`、仅 `completed/failed/error`、默认只保留「会话最新 run 且无 running run」；兼容无 `failure_*` 列的旧库；按 `updated_at` 倒序取 limit（默认 50，上限 200）以保留最新事件。
- **事件封装**：`notificationEventType(status)`（completed→done、failed/error→failed、其余空）、`notificationEventFromRun(run, session)`（`id=<runId>:<status>`、running 会话不产生、主会话映射来自 `overviewSnapshot().data.allProjects`）、`notificationPendingItem(item, {conversationId, conversationTitle, projectName})`（`exec_approval` / `ask_question` 精简字段与截断；`ownerConversationId`/`subagent` 标记归并父会话；空字段不出现在 JSON）。
- **实际常量**：`NOTIFY_SETTLE_MS = 1500`（刚结束的 run 先沉淀 1.5 秒再读取）；`NOTIFY_MAX_EVENTS = 50`；`NOTIFY_LOOKBACK_MS = 12h`；`NOTIFY_OVERLAP_MS = 1000`（窗口左扩 1 秒，App 按事件 id 去重）。
- **游标**：`cursor = scanAt - 1500`（`scanAt` 在查询前取值）；首次请求（无 `since`）只返回 `pending` 与游标；`since` 早于 12 小时前按 12 小时截断；超前按基线处理。
- **排队续跑防护**：候选 run 若其会话仍有 `listQueuedTurns` 排队轮次（`queueForLive`，2 秒缓存），事件暂缓并把游标回拨到该 run 之前，下一次轮询重新判定（已返回过的事件由 App 按 id 去重）；队列清空且会话真正停下后，若该 run 已非最新则自然不再产生事件，否则作为最新 run 产生一次事件。
- **pending 推导**：`overviewSnapshot().active` 的每个运行中主会话调用 `interactionsWatchFor(id)`（含子代理冒泡合并）；按 `interactionId` 去重，目标统一为父会话；标题/项目名取自 `allProjects` 主会话映射；只读调用，无客户端轮询时零开销。
- **测试**：`test/execution-notify.test.js`（4 个用例）覆盖：映射辅助函数与截断、`readFinishedRuns`（窗口边界 / 重叠 / latestOnly / 取消不发布 / 子代理排除 / 旧 schema 回退 / limit）、`/api/execution/notifications` 基线 + pending 映射（审批/问答/子代理/去重）、按游标返回 done/failed 事件与排队延后 + 游标回拨 + 后续补发；既有 `test/execution.test.js` 75 项回归通过。

### 6.2 App 端（`cursor-bridge-app`）

- `internal/bridgeclient`：新增 `NotifyFeed` / `NotifyPending` / `NotifyEvent` 类型与 `Client.Notifications(ctx, since)`；`PageURLWithConversation(baseURL, conversationID)` + `ValidConversationID`（`?shell=1&conversation=<id>`，非法 id 回退普通页）。
- `internal/app/notify.go`（重写）：8 秒前台轮询（`notifyLoop` / `startNotifyPoll`，`Power.OnResume` 立即拉取、`Power.OnSuspend` 跳过；并发 4；404 标记旧桥接 `unsupported`、429 退避）；每设备状态 `cursor / pending（按「类型+会话」聚合，含 clicked 抑制）/ shown / seen（事件 id 去重，上限 200）/ retryAfter / unsupported`；`reconcileMachineNotify` 纯决策（新 pending 显示、内容变化同 ID 重发、解析关闭、类型关闭关闭并遗忘、事件按偏好过滤与去重）；通知 ID `cbn|<machineID>|<kind>|<conversationID>|<key>`；点击解析后 `openMachineTarget` 直达会话；失败提示写入设置页 hint。
- `internal/app/notify_prefs.go`：全局一套类型开关，`userDataDir/notifications.json`（0600、原子写、缺失/损坏/部分文件回退默认全开）；关闭类型立即关闭已显示通知；四类全关后重新开启时重置游标避免补发旧事件。
- `internal/app/status.go`：移除 `/live` 前 2 个活跃会话等待探测与旧 `waiting-` 通知；设备行「等待输入」改由 feed `pending` 的不同会话数更新（`setMachineWaiting`）；`finishRefresh` 不再承担通知职责。
- `internal/app/webview.go`：`openMachineTarget(id, conversationID)`——同一设备已打开时复用 WebView `LoadURL` 导航，否则新建并加载 `?shell=1&conversation=<id>`；冷启动点击沿用 `pendingNotifyOpen`（扩展为 `{machineID, conversationID}`）。
- `internal/app/list.go`：设置页「通知」分组改为四类开关（`settingsToggleRow` + 4 个新图标）+ 发送测试通知（按已开启类型列出示例文案）+ 权限失败提示；移除设备/清凭据时关闭并丢弃对应通知状态；关于页文案更新。
- 测试：`internal/app/notify_test.go`（格式化、ID 往返、pending 生命周期、类型开关、事件去重与禁用不补发、偏好存储、点击/冷启动待办、等待计数、关闭类型/重置游标、删除设备清理、测试通知、finishRefresh）、`ui_test.go`（设置页通知开关与提示）、`bridgeclient/client_test.go`（feed 解析与 `since` 传参、会话直达 URL）。

### 6.3 模拟器端到端验收（2026-12-31，API 36 arm64 headless，debug 构建）

环境：隔离执行服务（`createExecutionServer` + 桩 Agent Host，待处理交互/排队来自状态文件；合成 bridge.db 含 4 个运行中主会话），经 `tunnel-test` 固定隧道暴露；App 新装并预授权通知权限（权限弹窗流程已在 0.2.1 验收覆盖）。

| 场景 | 结果 |
|---|---|
| 待审批 / 待问答 | 通知栏出现 `cbn|<id>|approval|conv-live|p`「… · 等待工具授权 / “等待审批的会话”请求执行命令：npm run build」与 `cbn|<id>|question|conv-q|p`「… · 等待你的回答 / “等待回答的会话”：要使用哪种方案？」；设备行显示「2 个等待输入」 |
| 任务完成 / 失败 | `finish conv-done done` / `conv-fail failed` 后出现「… · 任务完成 / “完成通知测试会话”已完成」与「… · 任务失败 / “失败通知测试会话”执行失败：gateway: HTTP 401 认证失败」 |
| 审批处理完自动关闭 | 清除 conv-live 待审批后该通知消失，其余保留；设备行「等待输入」变 1 |
| 点击通知直达会话 | 单条通知真实点击 → 页面 `?shell=1&conversation=conv-q`，CDP 确认加载「等待回答的会话」与提问卡片；审批通知点击后同一 WebView 导航到 `conv-live` |
| 冷启动点击 | `am kill` 杀进程后展开通知组点击「pc2 · 等待你的回答」→ 新进程启动，WebView 地址 `?shell=1&conversation=conv-q` |
| 退后台 / 回前台补发 | 后台期间将运行中会话标记完成：不产生通知；回前台后两台设备各自补发 `done|conv-bg` 通知 |
| 设置页开关 | 关闭「等待回答」→ `notifications.json` 写入 `"question":false`、已显示通知立即消失；重开 → 仍待处理的问答通知重新出现；四类开关与「发送测试通知」（文案「已开启：任务完成、任务失败、工具授权、等待回答。…」）正常；重启 App 偏好保留 |
| 多机 | 两台设备指向同一服务，各自独立游标/通知 ID（`pc2` 与首台设备互不影响） |
| 旧版桥接（404） | 由 `notify.go` 标记 `unsupported` 并静默（单测覆盖；未单独搭旧版服务实测） |
| 网页 / 浏览器环境 | 页面与背景代码未新增任何 Notification API / 权限请求（现状即无系统通知） |

遗留 / 注意：

- 通知在 App 处于前台时由 Android 标记为 SILENT（系统行为，不响铃），后台/非聚焦时正常提示；本方案仅前台轮询，退后台不产生新通知（回前台补发）。
- 模拟器上 `adb input` 点按通知组折叠摘要会走系统「启动应用」语义（无 `mygo.notification` extra）；需展开分组后点击单条通知（与真实用户交互一致）。
- 通知标题含设备名；设备名过长时 Android 通知栏自身截断（`…`），正文含会话标题 / 命令 / 失败摘要（已在服务端与 App 两端截断）。
- 版本发布时：桥接新版本需先发（提供 feed 接口），App 新版本随后发；旧桥接降级为无通知、等待数 0。
