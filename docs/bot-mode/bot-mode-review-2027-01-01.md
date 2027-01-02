# Bot 模式设计方案复核与修订记录（2027-01-01）

> 对应分支：桥接仓 / 引擎仓 / App 仓的 `feat/bot-mode`（开发分支，未合入主分支）。
> 复核对象：[端到端详细设计](bot-mode-e2e-design.md)、[前端深度兼容总体设计](bot-layer-frontend-integration-design.md)、静态交互原型 `design/bot-layer/`、引擎 `docs/BOT-MODE.md`、App `docs/bot-mode.md`。

## 一、结论摘要

| 维度 | 结论 |
|---|---|
| 总体架构 | 成立。Bot 模式作为 chat 模式叠加层（单向依赖 + 有限联动）、默认关闭、关闭时呈现与现有页面一致，经复核无根本性缺环 |
| P0 级问题 | 2 条，均已修订落地（见 §三）：引擎 reminder 字段类型误读为 repeated；自动化只读缺少技术强制 |
| P1 级问题 | 服务端/契约/原型交互/文档交叉矛盾共 40 余项，已按主题合并修订（§四、§五） |
| 原型 | `design/bot-layer/` 已按复核结论修订并重建；四套 Playwright 验证全部通过、无 pageerror/console.error |
| 文档 | 4 份设计文档（桥接 ×2 + 引擎 ×1 + App ×1）与原型 README 同步修订，交叉矛盾已统一 |
| 未落地项 | 引擎 `break_messages.rs:76` 源码修复、真实调度/推送/ensure-home 等实现属 M0–M5 实施范围，已列入 backlog（§六） |

## 二、复核方法

- **多子代理并行只读复核**（4 路）：前端原型交互（`design/bot-layer/`）、三仓契约与字段一致性、产品/安全/全流程闭环、服务端实现可行性。共提出约 90 条发现与建议（含 P0 2 条，其余 P1/P2）。
- **主代理源码核实**：对关键结论逐条对照仓库源码确认后再修订，未采信未核实的断言（如表）：

| 事实点 | 源码核实结论 | 对设计的影响 |
|---|---|---|
| `subagent_system_reminder` 类型 | proto 为 `optional string`（字段号 11；`agent_v1.proto:8381`、`aiserver_v1.proto:42448`），单值**不是 repeated**；Rust 侧 `Option::iter()` 最多一个值 | 注入契约改为 `userMessage.subagentSystemReminder = botContext`（单字符串，多段 `\n\n` 拼接） |
| reminder 消费范围 | 仅 `compile/run.rs::action()` 的 `UserMessageAction` 分支（`prepend_user_messages + subagent_system_reminder`）；`StartPlanAction` 不消费；子代理不继承 | 删除「StartPlanAction 消费」「子代理继承」断言 |
| `break_messages.rs:76` | `&action_context.join("\\n\\n")` 是字面量反斜杠 n bug；该函数由 `conversation/output.rs::forward_user_message` 调用（运行中转发用户消息的第二路径） | 列为引擎仓 M0 前置修复（改真换行 `join("\n\n")` + 单测）；主路径 `run.rs` 不受影响 |
| 运行模式枚举 | `control/agent-host.js` `MODE_ENUM = {agent:1, ask:2, plan:3, debug:4, multitask:7}`；无 `MODE_NAMES` 常量 | 自动触发默认 `mode:'plan'` 只读；`MODE_NAMES` 是否新增记为待确认 |
| `/api/execution/message` 字段 | 读取 `body.conversation`（不是 `sessionId`） | 修正文档字段与示例 |
| Home Chat 创建 | 无自动懒创建能力 | 新增 `POST /api/execution/bots/:id/chats {home:true}` 幂等 ensure-home |
| `lib/ai-assist.js` | `createAiAssist` 返回具名方法，未导出通用 `complete` | 新增 5 个具名方法：`generateBot / rewriteSoul / suggestMemories / generateAutomation / polishPrompt` |
| overview 返回结构 | `{exists, selected, projects, active}`（无顶层 sessions） | Bot 注解挂 `projects[].sessions[]` 与 `active[]`，纳入 etag/memo；Bot 摘要独立 `/api/execution/bots` |
| `control/execution-git.js` | 仅封装 `gh` 子命令，无通用 `gh api` | GitHub 事件轮询补 `gh api` 封装 + repo 映射 + `withProcSlot` 并发闸 |
| App `notify_prefs.go` | `saveLocked()` 的 `Types` map 只含旧 4 键 | 必须补 4 个 Bot 键，否则重启后设置丢失 |
| App `notify.go` | `notifyPendingContent(deviceName, conversationTitle, kind, items)`；现有标题格式 `设备 · 等待工具授权 / 等待你的回答 / 任务完成 / 任务失败` | 不改签名，Bot 名从 `items` / `ev.BotName` 取；新增 4 个标题标签 |
| App `list.go` | 通知开关位于「通知」组（`settingsGroup(c, "通知", ...)`），`notifyQuestion` 闭合（623 行）与 `liveNotifySupported`（624 行）之间 | Bot 4 开关插在此处，不新建子分组（Web 端才叫「消息与提醒」组 / 「Bot 通知」小节） |

## 三、P0 级发现与处置

### P0-1 reminder 字段类型误读（已修订）

- 原设计把 `subagent_system_reminder` 当作 `repeated string` 数组注入，并断言「StartPlanAction 消费」「子代理继承」。
- 处置：E2E §1.1/§6.1/§8.2/§10/§11、总体设计 §7.3、引擎 `docs/BOT-MODE.md` 全部改为 `optional string` 单值契约 + 仅 `UserMessageAction` 消费；`break_messages.rs:76` 字面量 bug 列为引擎 M0 前置修复并给测试要点。

### P0-2 自动化只读缺少技术强制（已修订）

- 原设计只用 reminder 文案约束「只读」，未从运行模式层面强制。
- 处置：所有自动触发（定时 / 事件 / once / webhook）默认 `mode:'plan'` 只读；规则新增 `allowWrite`（默认 false，显式开启才 `agent`，写操作仍需 exec-approval）；`runNow` 同样遵守；`questions` / `codeWork` 标注为偏好提示。原型自动化向导同步新增「写权限」seg（默认只读、回填、保存、AI 生成重置为只读、第 5 步汇总显示）。

## 四、P1 级发现与处置（按主题）

### 4.1 会话与消息链路

- `/api/execution/message` 字段更正为 `body.conversation`。
- 取消「第一条消息懒创建 Home Chat」：新增幂等 ensure-home；前端点开 Bot 先调用；映射失效（会话被删）需清理重建；侧栏过滤条件 = Bot 模式开启 && `botId` 命中会话注册表；sessions 分页 / search / overview 注入 `botId/chatId/botName`。

### 4.2 调度器健壮性

- 启动将遗留 `running` run 标记 `interrupted`；`runs.jsonl` 明确为按 `runId` 折叠的追加事件流。
- 互斥判定含目标会话忙（QUEUED / 进行中 / `deliveredAs` 含 QUEUE）→ `skipped:busy`；存在 pending interaction 时暂停超时计时。
- once 类型 skipped 不消耗（忙延后、模式关闭暂停，恢复后补跑一次）；每日限额只计 executed 自动 run；`active` false→true 重算 nextRunAt 不补跑；关机期间错过的定时启动后补跑一次（仅 Bot 模式开启时）；Bot 模式关闭时事件轮询仍推进游标但不派发不补跑。

### 4.3 通知与 feed 闭环

- Bot 自动 run 用 `sendUserMessage` 返回的 `turnId` 关联 bridge.db run（`cursor_request_id == turnId`，M1 待验证）；对 timeout / cancelled / 发送失败由 runs 终态**合成** feed event（`id = botrun:<runId>` 去重）；抑制自动化 run 的通用 `done/failed`（避免双通知）。
- Web 页内提醒对 Bot 会话自动完成改走 `bot_done` 且受 `botNotify`；`showSystemNotice` 文案扩展到 Bot 四类；`active[]` 与 pending 在 Bot 模式关闭时过滤 Bot 项；`runs?since=` 初值 now。
- App 端与 E2E 统一：4 个标题标签 `Bot 等待工具授权 / Bot 等待你的回答 / Bot 自动任务完成 / Bot 自动任务失败`；`notifyPendingContent/notifyEventContent` 不改签名；`saveLocked()` 补 4 键；设置页插入位置与测试点写明。

### 4.4 删除、暂停与自动化语义

- **删除 Bot 统一级联**：删 automations、取消 pending needs、默认删 `bots/<id>/`（`keepFiles` 可选保留），保留 sessions / runs / events；in-flight 先 interrupt 再删；Bot 模式关 / 暂停时 in-flight 跑完不中断。
- **暂停语义**：只暂停自动唤醒；手动消息 / 语音 / 立即运行仍可用且注入 reminder；`runNow` 忽略 botMode / active / paused。
- **去掉 `resultTo`**：结果统一写入 Bot 会话，提醒由 Bot 通知开关控制；文档 / 原型 / 演示数据全部清理。

### 4.5 hooks 与安全

- 入站头改 `X-Bridge-Signature` + `X-Bridge-Timestamp`（HMAC-SHA256(timestamp + "." + rawBody)，±300s 窗口，`eventKey` 去重）；`hooks.json` 仅存 source secret/enabled；新增 hooks 管理 API（查看 / 开关 / 生成轮换 secret）；路由在 `/api/*` 鉴权闸前显式分叉并受 Host 白名单保护；Bot 模式关闭返回 202 skip 不重放。
- workspace 校验 `isAbsolute + realpathSync + isDirectory`；PATCH workspace 不影响既有会话绑定；SOUL ≤ 4000、MEMORY 提示 30 条 / 2000 字；events 返回 `eventId`；数据生命周期（runs/events 轮转、`bots.json` version、孤儿映射清理）。

### 4.6 AI 接口与限流

- 5 个具名方法；错误码补 400 / 499 / 504；接 `enforceWorkspaceRate(res,'ai')`；automation `name ≤ 60` / `prompt ≤ 2000`；memories 端点外发说明。

### 4.7 前端原型交互（`design/bot-layer/`）

| 主题 | 修订 |
|---|---|
| 模式门控 | 新增 `BX.botsOn()`；侧栏 Bot 分组、首页 Bot 区块、Bot 会话 summary / dock 均按 Bot 模式门控；Bot 模式关闭时专属场景（needs/automations/autoWizard/createBot/botSettings/connectors）拦截回首页；chat 场景关闭后转为普通会话视图；历史打开仍可访问 |
| 首页与入口 | 0 Bot 引导卡；侧栏 Bot 分组「待办 N」可点击进待办（`homeSections.showBots=false` 时仍可从侧栏进入）；设置页 Bot 模式关闭时三行开关置灰禁用；新增「Bot 设置」入口行；Bot 模式说明改为全局生效 / 数据保留 / 历史搜索找回 |
| 创建 Bot | 第 3→4 步提前落库（`createdBot`），第 4 步与 finish / Auto / Connect 复用不再二次创建；AI 结果快照回滚（改 brief / 示例恢复 AI 前状态）；`aiAdopted` 只采用一次；第 4 步改名同步到已创建 Bot |
| 自动化 | 去掉 `resultTo`；新增「写权限」seg（只读默认 / 允许写操作 = `allowWrite`）与汇总、AI 结果卡行；编辑回填 `runIn`/`allowWrite` 并重算 `next`；关闭再启用重算下次；立即运行忽略暂停/模式并写入 Bot 会话；wizard AI 生成快照/回滚；`runIn` 持久化 |
| 会话与待办 | 暂停后手动消息仍正常回复；方案 A/B、授权允许后 running 状态定时回收并追加结果消息；拒绝后不 running；待办已答/已决卡片补「查看会话」；C/D 文案区分 |
| 语音 | `voiceChat` / `voiceInput` 默认关闭（顶栏 wave、输入栏 mic 各自受控）；`send_task` 结果动态显示当前 Bot 名；收起回进入前场景 |
| 删除 | 确认弹层级联说明 +「保留 SOUL / MEMORY 文件（keepFiles）」勾选；级联清理 automations / needs / 草稿，保留 chats / messages；`runs` 保留 |
| AI SOUL | 选方向自动重新生成；「应用到 SOUL」校验 `genKey`；`custom` 修改后不匹配提示重新生成 |
| 其他 | `Escape` 关闭弹层；Enter 发送判 `isComposing`；会话切换清空草稿；恢复默认设置保留主题与 Bot 模式开关；预览工具条点「Bot 首页」不自动开启 Bot 模式、点其它场景自动开启；`?scene=` 直达自动开启 |

## 五、本次修订落地文件

| 仓库 | 文件 | 变更 |
|---|---|---|
| 桥接（`feat/bot-mode`） | `design/bot-layer/parts/{core,actions,scenes,data}.js`、`parts/app-scenes.css`、`index.html`（重建） | 原型交互与样式修订（§4.7） |
| 桥接 | `design/bot-layer/README.md` | 按最终口径重写场景 / 设置 / AI / 外壳说明（128 → 131 行） |
| 桥接 | `docs/bot-mode/bot-layer-frontend-integration-design.md` | 清理旧称与交叉矛盾、统一接口 / 设置键（304 → 393 行） |
| 桥接 | `docs/bot-mode/bot-mode-e2e-design.md` | 12 条修订全部落地，新增 §5.12、§7.5、§12.1（711 → 828 行） |
| 桥接 | `docs/bot-mode/bot-mode-review-2027-01-01.md`（本文）、`docs/README.md` | 复核与修订记录 |
| 引擎（`feat/bot-mode`） | `docs/BOT-MODE.md` | reminder 单值契约、消费范围、break_messages M0 前置修复、自动化模式口径（+43/−19） |
| App（`feat/bot-mode`） | `docs/bot-mode.md` | 4 类通知标签 / 不改签名 / `saveLocked` 补键 / 「通知」组插入位置 / 文案示例 / 测试（+95/−43） |

> 三仓均只改动 `feat/bot-mode` 分支工作区；`master` / `main` 未改动。原型重跑验证后已重建 `index.html`。

## 六、验证结果

| 脚本（/tmp，非仓库） | 覆盖 | 结果 |
|---|---|---|
| `bx_verify.py` | 9 场景桌面 / 暗黑 / 手机回归 + 交互 | ALL CHECKS PASSED，no page errors |
| `bx_verify_ai.py` | 创建 Bot / 自动化 AI 生成、AI 改写 SOUL（自动重生成 + genKey）、记忆建议 | AI FLOW CHECKS PASSED，no page errors |
| `bx_verify_shell.py` | 默认关闭兼容、设置全量项与开关、手机抽屉、模式门控、暂停语义、提前落库、Escape、settingsReset、删除级联、语音开关、`voiceMinimize` 等 | SHELL COMPAT CHECKS PASSED，no page errors |
| `bx_verify_extra.py` | 自动化写权限 allowWrite（默认只读 / 切换 / 汇总 / 保存 / 编辑回填）、删除弹层 keepFiles 勾选 | EXTRA PATCH CHECKS PASSED，no page errors |

## 七、未修与后续（backlog）

| 项 | 归属 | 说明 |
|---|---|---|
| 引擎 `break_messages.rs:76` 字面量 `\n` 修复 + 单测 | 引擎 M0 | 仅记录设计与任务，本轮未改源码 |
| `turnId ↔ runs.cursor_request_id` 关联验证 | 桥接 M1 | 不一致时按 `runs.jsonl` 终态合成 `botrun:<runId>` 兜底 |
| `MODE_NAMES` 名称表是否新增 | 桥接 M1（可选） | 当前只有 `MODE_ENUM` 与私有 `modeFromWire` |
| hooks 管理页、真实调度 / 推送、ensure-home、keepFiles 真实文件删除 | 桥接 / App M3–M5 | 静态原型不演示；E2E 定稿 |
| `notifyTestBody` 是否排除 Bot 类 | App M5（实现时定） | 按现状遍历 `notifyKinds` 会自动列出 8 类 |
| 原型演示边界 | 原型 | Bot 通知 4 开关仅保存配置、不做真实推送；`botsAvailable=false` 降级未做交互演示；创建第 4 步无「上一步」；`chatTail` 静态文案；删除后 `runs` 记录保留显示 |
| `keepFiles` 传参 | 桥接 M3 | 实现以 query `?keepFiles=1` 为准，body `{keepFiles:true}` 兼容 |

## 八、提交与推送状态

本轮修订已提交并推送至三仓开发分支 `feat/bot-mode`（`master` / `main` 未改动，远端 SHA 经 GitHub API 校验一致）：

| 仓库 | 提交 | 说明 |
|---|---|---|
| 桥接 | `docs(bot-mode): 多子代理复核后修订设计文档与交互原型并新增复核记录` + 本记录状态更新提交 | 原型 `design/bot-layer/`、总体设计、E2E、复核记录、`docs/README.md` |
| 引擎 | `84fe393` `docs(bot-mode): 修正 reminder 为单值 string 契约并记录 break_messages 修复项` | `docs/BOT-MODE.md` |
| App | `ba86394` `docs(bot-mode): 对齐通知签名与文案、saveLocked 补键及「通知」组开关位置` | `docs/bot-mode.md` |
