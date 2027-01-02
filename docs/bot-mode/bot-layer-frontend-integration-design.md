# Bot 层与现有远程控制前端 · 深度兼容总体设计

> 状态：**总体设计（2027-01-01）**，配套静态交互原型 `design/bot-layer/`（已按本设计改造为「现有远程控制页外壳 + Bot 层融合」形态）。未改动 `control/` 生产代码。
> 修订：2027-01-01 记忆与上下文细化（完整 Orca 分层记忆、两层注入 + 会话指纹、记忆 / 历史页签、AI 整理外发确认、新建 Home Chat）。
> 实施级蓝图（数据/接口/调度器/时序/三仓库文件级改动/测试验收）见 **[Bot 模式端到端全流程打通详细设计](bot-mode-e2e-design.md)**；记忆与上下文完整契约见 **[记忆与上下文详细设计](bot-memory-context-design.md)**（§2 记忆模型、§3 注入、§4 上下文、§5 写入/历史、§6 tidy-up、§7 接口、§8 前端交互）。
> 相关：[Orca bot 与语音通话调研](orca-bot-vs-remote-voice.md) · [Orca 记忆与上下文调研](orca-bot-memory-context.md) · [远程控制实现技术方案](../remote-control-design.md) · [消息提醒重设计方案](../notifications-design.md) · [远程控制页语音能力方案](../remote-voice-design.md) · 原型说明 [`design/bot-layer/README.md`](../../design/bot-layer/README.md)

## 目录

1. [目标与原则](#1-目标与原则)
2. [现有前端基线（必须遵守的契约）](#2-现有前端基线必须遵守的契约)
3. [总体架构与信息架构](#3-总体架构与信息架构)
4. [融合设计逐项](#4-融合设计逐项)
5. [样式与组件契约](#5-样式与组件契约)
6. [设置、开关与降级](#6-设置开关与降级)
7. [数据与接口兼容](#7-数据与接口兼容)
8. [手机端适配](#8-手机端适配)
9. [分期实施与验收](#9-分期实施与验收)
10. [风险与约束](#10-风险与约束)
11. [原型场景对照](#11-原型场景对照)

## 1. 目标与原则

**目标**：Bot 层不是一个新的应用、新的壳或新的设计体系，而是**长在现有远程控制页里**的一组能力——用户看到的还是同一个「远程控制」页面：同一套侧栏、顶栏、首页、会话详情、设置弹窗、通知与手势；Bot 只在这些既有位置上做**增量扩展**。

**五条硬约束（深度兼容的判定标准）**：

| # | 约束 | 含义 |
|---|---|---|
| 1 | **不另起壳** | 不新增一级导航 / 独立侧栏 / 独立底部 Tab；Bot 的入口全部挂在现有壳的既有位置（功能菜单、首页区块、侧栏分组、会话 ⋯ 菜单、设置弹窗） |
| 2 | **不新造视觉体系** | 沿用 `--cx-*` token 与 `cx-*` 组件类（`cx-home-card`、`cx-ask-dock`、`cx-modal`、`cx-settings-group`、`cx-project-menu`…）；只新增极少量 Bot 专属小件（Bot 徽标 / AI 徽标 / 状态点变体），不新增配色与圆角体系 |
| 3 | **不重复待办机制** | 会话内「待回答 / 工具授权」继续走现有 `askDock` / `approvalDock`；通知继续走现有 `/api/execution/notifications` + App 系统通知，只**扩展字段**不改语义 |
| 4 | **不破坏旧契约** | 现有会话 / 列表 / 首页 / 设置 / 快捷菜单在「无 Bot 数据」时与今天完全一致；新增字段全部可选、新增端点全部独立；旧版桥接（无 Bot 字段）时所有 Bot 入口不渲染 |
| 5 | **渐进增强 + 可关** | 所有 Bot 入口由设置开关控制；提供「Bot 模式」总开关（默认关闭），关闭后入口隐藏、触发门关闭、页面回到现有 chat 模式形态，数据全部保留 |

**产品原则**：Bot 是「有身份、有记忆、能被定时与事件唤醒的常驻会话」——对普通用户，它只是**会话列表里多了一组 Bot 会话、首页多了一个区块、功能菜单多了一个入口**；所有新能力（自动化 / 待办 / 渠道）都在这些既有页面里以「整页浮层」或「设置子页」的现有模式承载，不新增第五个一级页面。

## 2. 现有前端基线（必须遵守的契约）

调研来源：`control/execution.html`、`control/execution-ui.js`、`control/execution.css`、`control/execution-ui-settings.js`（当前工作区版本）。

### 2.1 页面骨架

```text
main.cx-app[data-pane="home|list|detail"][data-sidebar="shown|hidden"]
├─ aside.cx-sidebar
│   ├─ .cx-side-head（品牌「远程控制 BETA」/ 设备返回 / 设置齿轮 / 全部收起 / 跟随活跃）
│   ├─ .cx-side-search（搜索会话或项目）
│   ├─ .cx-new-session-wrap（＋ 新建会话 / ＋ 项目组）
│   ├─ section.cx-active（活跃会话）
│   ├─ .cx-side-section-row「项目与会话」+ nav.cx-session-list（按项目分组）
│   └─ .cx-side-foot / .cx-side-resize
├─ .cx-sidebar-backdrop（手机抽屉）
├─ section.cx-main
│   ├─ header.cx-topbar（☰ sidebarToggle · ⌂ homeOpen · .cx-top-right[host/live/搜索/⋯ topMoreOpen] · 标题/crumb）
│   ├─ #notice / #ephemeralBar
│   ├─ #scroll
│   │   ├─ section.cx-home > .cx-home-inner（hero + #homeQuick：上次会话 / 活跃会话）
│   │   └─ .cx-stream（#summary / #subagentBar / #timelineHead / #timeline / #empty）
│   └─ .cx-composer（#approvalDock / #askDock / #todoDock / #composerQueue / 语音面板 / 工作区栏 / 输入框）
└─ 弹层：displaySettingsModal（7 分组）、全局搜索、历史会话整页、工作区面板 wsPanel、各类 modal、accessGate
```

### 2.2 现有可复用的交互契约

| 现有机制 | 位置/键 | Bot 层的用法 |
|---|---|---|
| 顶栏「⋯」功能菜单 | `topMenuItems()` / `topMenu` 设置（`TOP_MENU_ITEM_IDS`，固定项：设置 / 工作区 / 历史会话） | 追加 Bot / 自动化两项（可配置显示） |
| 首页区块 | `homeSections`（`showLast` / `showActive` / `activeCount`）+ `#homeQuick` | 追加「Bot」区块（`showBots`），样式复用 `cx-home-block` / `cx-home-card` |
| 会话详情 | `pane='detail'`：topbar crumb + summary + timeline + composer | Bot 会话就是普通会话（带 `botId`），复用同一套详情视图 |
| 会话内提问 | `#askDock`（`cx-ask-dock`，底部停靠 + 可最小化为胶囊） | Bot 的待回答直接渲染进 `askDock` |
| 工具授权 | `#approvalDock`（`cx-ask-dock cx-approval-dock`） | Bot 的授权请求直接渲染进 `approvalDock` |
| 通知 / 待处理 | `/api/execution/notifications`（`pending[]` / `events[]` / `active[]`）、App 四类系统通知、页内提醒 | 扩展 bot 字段（只加不删）；无需新通知体系 |
| 设置弹窗 | `#displaySettingsModal` 分组：外观 / 显示与字号 / 首页 / 功能菜单 / 输入与智能 / 消息与提醒 / 连接；多端同步键 `EXECUTION_UI_SETTING_KEYS` | 在「首页」「功能菜单」组各加一行开关（Bot 模式关闭时置灰禁用）；新增「Bot 模式」分组（总开关 / 默认模型 / 默认工作区 / 「Bot 设置」入口行 / Bot 通知 4 开关） |
| 历史会话整页 | `openSessionHistory()` 全屏浮层页 | 待办聚合 / 自动化 / Bot 设置等「整页」沿用同一模式 |
| 菜单浮层 | `cx-project-menu`（`openSidebarMenu`，`is-pinned` 固定右上角） | 功能菜单、Bot 会话 ⋯ 菜单直接复用该组件 |
| 模态与表单 | `cx-modal` / `cx-modal-card` / `cx-field` / `cx-seg` / `cx-switch` / `cx-select` / `cx-settings-row` | 创建 Bot、自动化向导、Bot 设置、渠道连接全部使用这些组件 |
| 图标 | `svgIcon(name)`（线性） | 新图标沿用同一风格与 `currentColor` |
| 顶栏菜单配置 | `topMenu` / `defaultTopMenu` / `displayMenu*` 复选框 | 新项加入 `TOP_MENU_ITEM_IDS` 与设置弹窗「功能菜单」组 |

### 2.3 深兼容的三个"不变"

1. **pane 模型不变**：仍然是 `home / list / detail`；Bot 会话走 `detail`，Bot 整页（待办/自动化/设置等）沿用现有「全屏浮层条目」机制（`trackOverlayOpen` 栈），不新增 pane 值。
2. **会话模型不变**：Bot 的 Home Chat / 多 Chat 是真实会话；`botId / chatKind` 只是会话的**附加元数据**（执行服务侧映射，不改 `bridge.db` 结构、不改 `overview` 既有字段含义）。**Bot 模式是 chat 模式的叠加层**（详见 §3.1）：开关只控制呈现与触发，不改会话数据归属。
3. **设置体系不变**：新开关写入现有 `execution-ui-settings.json`（`EXECUTION_UI_SETTING_KEYS` 增键），沿用 `PUT /api/execution/settings` + `settings-changed` 多端同步；沿用「无值回落默认」。新增顶层键仅 `botMode`、`botNotify` 两个，`homeSections.showBots` 与 `topMenu` 增 `bot` / `automation` 并入既有结构；既有 `voiceButtons`（语音输入 / 语音对话）保持默认关闭、不改键名。

## 3. 总体架构与信息架构

```text
┌──────────────────────────── 现有远程控制页（同一个壳）────────────────────────────┐
│ 侧栏                    顶栏「⋯」功能菜单                   首页 homeView           │
│  ├ 活跃会话             ├ 设置 / 工作区 / 历史会话（现有）    ├ hero（现有）         │
│  ├ ★ Bot 分组（新）     ├ ★ Bot（新，可配）                   ├ ★ Bot 区块（新）     │
│  │   issue 值班  ● 2    ├ ★ 自动化（新，可配）                │   待办摘要条 + 卡片  │
│  │   发布管家           └ 全局搜索（现有）                    ├ 上次会话（现有）     │
│  │   ＋ 新建 Bot                                              └ 活跃会话（现有）     │
│  └ 项目与会话（现有）                                                               │
├──────────────────────────────────────────────────────────────────────────────────┤
│ 会话详情 detail（Bot 会话 = 普通会话 + botId）    整页浮层（沿用历史会话整页模式）     │
│  ┌ summary：Bot 头像 · 名称 · 状态 · Chat 切换 ┐   ├ 待办（Needs you 聚合，入口：首页待办卡）│
│  ├ timeline：唤醒来源 · 回复 · 工具/运行卡       │   ├ 自动化（规则列表 + 最近运行）      │
│  ├ 底部 askDock / approvalDock（现有停靠面板）   │   ├ 新建自动化 / 创建 Bot / 渠道 / Bot 设置 │
│  └ composer（现有 + 参数胶囊 + 麦克风）          │   （全部为整页，不新增一级导航）        │
├──────────────────────────────────────────────────────────────────────────────────┤
│ 设置弹窗 displaySettingsModal：首页组（+显示 Bot 区块）· 功能菜单组（+Bot/自动化）· Bot 模式组（总开关 · 默认模型/工作区 · Bot 设置入口 · Bot 通知 4 开关）│
└──────────────────────────────────────────────────────────────────────────────────┘
```

**入口收敛为四处（全部是现有位置）**：

| 入口 | 位置 | 打开什么 |
|---|---|---|
| 首页 Bot 区块 | `homeView > homeQuick` 第一块（上次会话之前） | 待办摘要条 → 待办页；Bot 卡片 → 该 Bot 的 Home Chat；「＋ 新建 Bot」→ 创建向导 |
| 侧栏 Bot 分组 | `.cx-active` 之后、「项目与会话」之前 | Bot 行 → Bot 的 Home Chat；底部「＋ 新建 Bot」 |
| 功能菜单（⋯） | `topMenuItems()` 追加：**Bot**（→ 首页 Bot 区块 / Bot 列表）、**自动化**（→ 自动化整页） | Bot 首页 / 自动化页 |
| 会话 ⋯ / 设置 | Bot 会话 summary 上的 `⋯`：Bot 设置 / 渠道连接 / 切换 Chat / 暂停；设置弹窗「Bot」组 | Bot 设置、渠道、Chat 切换 |

### 3.1 模式关系：Bot 模式 × chat 模式（联动与依赖）

**结论：Bot 模式是 chat 模式的叠加层（超集），不是并列的第二种产品；存在明确的单向依赖与有限联动。**

**与 Orca 的参照**：Orca 中 bot 的 Chat 就是普通 agent chat——bot 记录的 `chatSessionId` 即 Home Chat（`bots/chats/bot-home-of.js`，`BOT_HOME_NAME = 'Home'`），`chatAgent`、`launch`（模型/选项，复用 `agent-session` 启动目录）、`permissionMode` 与普通 chat 同一套；bot 的多个 Chat 组成 chat tree（Home + side chats，closed 隐藏），自动化与运行都归属到某个 chat（`automationHomeOf`、`runActsFor`）。普通 workspace chat 与 bot chat 共用同一 chat 底座、归属不同；Orca 另有受限的跨归属联动（orchestration handoff/question、workspace chats / session links / handed workspaces），但普通 chat 不会自动变成 bot chat。

**依赖方向（单向）**

| 方向 | 说明 |
|---|---|
| **Bot 模式 → 依赖 chat 模式** | Bot 会话就是普通会话（`bridge.db` 会话 + Agent Host `createSession / sendUserMessage / watch` + 引擎 run）；复用现有：时间线/摘要/消息队列/停止、`askDock` / `approvalDock`（AskQuestion 与工具授权）、通知 feed 与页内提醒、全局搜索 / 历史会话 / @ 会话引用 / 导出 / 复盘 / 沉淀 Rule、工作区面板与源代码控制、语音（`send_task` 等）、`lib/ai-assist`、设置弹窗与多端同步。**没有 chat 基座，Bot 模式无法运行** |
| **chat 模式 → 不依赖 Bot 模式** | `botMode` 默认关闭；关闭或服务端无 Bot 能力时，现有页面与功能零改动（前端不请求 `/api/execution/bots/*`） |

**联动清单（明确有 / 无）**

| 联动 | 结论 |
|---|---|
| Bot 会话使用全部既有 chat 能力 | ✅ 有：Bot 会话 = 普通会话 + `bot-sessions` 映射 + reminder；打开即 `pane=detail` 现有详情 |
| 全局搜索 / 历史会话整页 / @ 会话引用检索到 Bot 会话 | ✅ 有：读取 `bridge.db` 全量会话，不区分归属；命中后按普通会话打开 |
| Bot 自动化 / 事件 / 语音写入哪个会话 | ✅ 仅写入 Bot 会话（Home Chat 或新建 Chat）；**不会**唤醒或写入普通会话 |
| 普通会话消息是否注入 Bot reminder | ✅ 仅当 `sessionId` 命中 `bot-sessions` 映射且 Bot 模式开启；普通会话不受影响 |
| 普通会话 ↔ Bot 会话的转换 / 交接（Orca handoff / workspace chats） | ❌ 本期不做（列入后续，见 [端到端详细设计](bot-mode-e2e-design.md) §1.3 Out） |
| 在普通会话中 @Bot / 把 Bot 拉进普通会话 | ❌ 本期不做 |
| Bot 读取普通会话内容 | ❌ 无直接工具通道：**Cursor agent 没有会话 / 记忆检索工具**（`search_conversations` / `recall_text_messages` 仅语音实时模型可用）；跨会话回忆靠 Bot 的 MEMORY / memory 主题注入 + 手动 @会话引用 / 全局搜索（人找）；「AI 记忆整理」只读 Bot 自己的 SOUL / MEMORY 与最近 Bot 会话摘录（[记忆与上下文详细设计](bot-memory-context-design.md) §4、§5）；二期再评估只读记忆工具通道（`bot_memory_search` / `bot_memory_read`，先做工具通道可行性 spike） |

**Bot 长期记忆 vs 全局记忆卡（边界，两套记忆互不替代）**

| 维度 | 全局 / 工作区记忆卡（现有「记忆卡」） | Bot 长期记忆（Bot 专属） |
|---|---|---|
| 归属与范围 | 设置弹窗「记忆卡」（`memories` ui 设置）：全局卡所有会话共享、工作区卡限于该工作区；**Bot 会话 = 普通会话，同样生效** | `bots/<id>/MEMORY.md` + `memory/<topic>.md`，只注入该 Bot 的会话，不影响普通会话 |
| 注入通道 | 现有 `extraContext`（`activeMemoriesFor` 结果）；**手动发送与 `bot-runner` 自动发送必须一致**——`bot-runner` 补齐与手动相同的记忆卡 `extraContext`（附件 / @ 引用不补） | `UserMessage.subagent_system_reminder`（Bot reminder，两层注入 + 会话指纹，见 §7.3） |
| 文案区分 | 设置弹窗「记忆卡」行描述：「全局记忆卡（所有会话 / Bot 共享；Bot 专属长期记忆在 Bot 设置里）」（见 §4.8） | Bot 设置 →「长期记忆」区（记忆 / 历史页签 + 记忆主题，见 §4.6） |

**开关边界（`botMode.enabled` 是「呈现 + 触发」门，不是数据开关）**

- **数据身份不变**：Bot 会话、`bot-sessions.json`、`bots/` 数据与 `bridge.db` 会话全部保留；重新开启即恢复全部行为。
- **开启**：首页 Bot 区块、侧栏 Bot 分组、功能菜单 Bot / 自动化、Bot 详情头（summary / Chat 切换）等渲染；调度器按计划 / 事件唤醒；Bot 通知 4 类型生效；Bot 会话消息注入 reminder。
- **关闭**：以上 Bot 入口不渲染；侧栏 Bot 分组隐藏；调度器到点 skip（`skipped` run）、事件不派发、hook 入站返回 202 skip 不重放；通知 feed 过滤 Bot 项；Bot 会话消息不注入 reminder（按普通会话处理）；in-flight 运行跑完不中断；`/api/execution/bots/*` 仍可访问供管理 / 重新开启；历史 / 搜索仍可按普通会话打开 Bot 会话。
- **暂停（Bot `paused`）**：只暂停自动唤醒（定时 / 一次性 / 事件跳过并记录 `skipped`）；手动消息、语音 `send_task`、自动化页「立即运行」仍可用（`runNow` 忽略 `botMode` / `active` / `paused`）；Bot 模式关闭或暂停时，in-flight 运行跑完不中断。
- **删除 Bot（级联）**：删除时级联清理该 Bot 的 automations、待办（pending needs）、默认删除 `bots/<id>/`（含 `memory/`、`memory-history.json` 与 `context-state.json`），`keepFiles` 可选保留 SOUL / MEMORY / memory；保留会话与运行历史（sessions / runs / events）；in-flight 先 `interrupt` 再删。
- **侧栏归属（定案）**：Bot 会话**始终不进「项目与会话」分组**，只在侧栏「Bot」独立分组展示（位于「活跃会话」之后、「项目与会话」之前，Bot 模式开启时）；Bot 模式关闭时侧栏即现有结构，Bot 会话仍可通过历史会话 / 全局搜索打开（按普通会话展示）。分组头部「待办 N」计数可点击进入待办页，且不受 `homeSections.showBots` 影响。详见 [端到端详细设计](bot-mode-e2e-design.md) §1.4。

## 4. 融合设计逐项

### 4.1 入口与导航

- **功能菜单**：`topMenuItems()` 在「历史会话」前追加两项（可配）：`{icon: 'sparkle', label: 'Bot'}` → 打开 Bot 列表（首页 Bot 区块锚点或 Bot 整页）、`{icon: 'clock', label: '自动化'}` → 自动化整页；`TOP_MENU_ITEM_IDS` 增 `'bot'`、`'automation'`，设置弹窗「功能菜单」组自动多两行（复用现有 `data-top-menu` 渲染），Bot 模式关闭时这两行置灰禁用。
- **首页 Bot 区块**：`homeSections` 增 `showBots`（默认 true）。样式完全复用现有块组件：`cx-home-block` + `cx-home-block-title`（Bot）+ `cx-home-card` 卡片（小圆点 = Bot 状态；标题 = Bot 名；meta = SOUL 摘要或最近活动；右侧 `cx-home-card-chevron`；待处理徽标用现有 `cx-home-card-flags` 位）。待处理摘要条使用 `cx-home-card[data-kind="last"]`（accent wash 高亮样式），点击进待办页。**0 个 Bot** 时区块显示一行引导卡「用一句话描述，AI 帮你创建一个 Bot →」（点击进创建向导）。`homeSections.showBots=false` 只隐藏首页区块，入口仍在侧栏 / 功能菜单。
- **侧栏 Bot 分组**：放在 `.cx-active` 与「项目与会话」之间，沿用 `.cx-active` 的区块头与卡片语言（`侧栏区块标题 + 计数 + 行`）。区块头「待办 N」为可点击计数（进入待办页）；行内容：头像（圆角方块字/emoji 形插画均可，沿用 Bot 头像）、名称、状态点（`cx-dot` `data-state`）、待办徽标、SOUL 一行。点击 → 打开该 Bot Home Chat（普通 `detail`）；底部「＋ 新建 Bot」。
- **侧栏头部按钮组（与现有左边栏一致）**：保留「返回设备列表」（`shellDeviceList`，设备/手机图标）+「设置齿轮」（`sidebarDisplaySettings`）+ 手机抽屉的「✘ 关闭」（`closeList`，仅手机显示）；手机抽屉**满屏 100% 宽**（不留右侧空），底部留安全区。
- **降级**：`botsAvailable === false`（旧桥接 / Bot 模式关闭）时，以上所有入口与区块**不渲染**；现有侧栏与首页结构零变化。

### 4.2 Bot 会话 = 现有会话详情（pane='detail'）

| 现有详情元素 | Bot 会话的扩展 |
|---|---|
| topbar crumb | 父级 `项目名`（不变）；当前标题 = Chat 标题（Home Chat / 指定 Chat）；Bot 名作为 summary 卡首行（不塞进 crumb，避免窄屏挤出） |
| summary 概览卡 | 首行：`Bot 头像 + Bot 名 + 状态点`；右侧：`Chat 切换 ▾`（打开浮层：Home Chat + 其他 Chat + 新建 Chat）与 `⋯`（chatMore 面板：切换 Chat / **新建 Home Chat…** / 刷新上下文（可选） / Bot 设置 / 渠道连接 / 暂停 Bot）；**手机端隐藏 Chat 切换按钮**，改由 `⋯` 面板提供「切换 Chat」；meta 行：`工作区 · 模型 · Chat 数`；统计/用量区按需沿用 |
| timeline 卡片 | 唤醒来源：居中小胶囊「定时 · Issue 巡检 · 今天 09:30」/「事件 · GitHub ci_failed」/「手动 · 你发起了…」；Bot 消息 = 普通助手消息；任务结果 = 普通工具卡（运行摘要 3 项统计复用现有工具卡头部的统计胶囊位） |
| 待回答 | **现有 `#askDock`**：标题「等待回答 · #75 修复方案」+ meta「待回答」+ 选项列表（复用现有 ask 选项样式）+ 底部提交；提交后 dock 消失、时间线追加 Bot 回复；支持现有最小化为胶囊 |
| 工具授权 | **现有 `#approvalDock`**：标题「需要授权 · 运行命令：npm test」+ 命令体 + 允许 / 拒绝；允许后 dock 消失、Bot 继续 |
| 同屏多个待办 | 与现有页面一致：一次只展示一个 dock（待回答优先；处理完自动切到下一个待授权），其余在待办页 / 通知里 |
| composer | 复用现有输入框与参数胶囊行（模式 / 模型 / 上下文 / 推理 / Fast、上下文圆环）；placeholder「给 <Bot 名> 发消息…」；输入栏麦克风（`voiceButtons.input`）与顶栏波形（`voiceButtons.chat`）沿用现有按钮与开关，**默认都关闭**；`Enter` 发送忽略输入法组合态（`isComposing`）；在 Bot 会话里发起的语音自动绑定该 Bot |
| 会话列表 | Bot 会话**始终不进「项目与会话」分组**（`renderSessions` 按 `bot-sessions` 映射过滤，不参与项目分组与排序）；只在侧栏「Bot」独立分组展示（Bot 模式开启时；位于「活跃会话」之后、「项目与会话」之前，沿用 `.cx-active` 样式）。Bot 模式关闭时 Bot 分组隐藏、侧栏即现有结构；Bot 会话仍可通过历史会话 / 全局搜索打开（按普通会话展示） |

**⋯（chatMore）面板新增项**

- **新建 Home Chat…**：副说明「忘掉当前对话，保留 SOUL 与记忆」（与 Orca `new-chat` 语义一致）→ 先弹确认弹层 → 确认后调用 `POST /api/execution/bots/:id/chats/reset-home {home:true}`：旧 Home 解除 home 映射并移入历史（旧会话保留、可读，`isOldHome:true`）、新建空 Home（标题 `Home Chat`）、SOUL / MEMORY / memory 主题全部保留、清理该 Bot 会话的 `context-state`（新 Home 首轮全量注入）；完成后切到新 Home 并 toast「已开始新的 Home Chat，旧会话保留在历史」。Bot 设置页亦可放入口（可选）。原型有演示（见 §11）。
- **刷新上下文（可选）**：`⋯` 菜单或 Bot 设置内的入口，调用 `POST /api/execution/bots/:id/chats/:chatId/context/refresh` 清该会话指纹，强制下次发送全量注入 SOUL / MEMORY / 主题（长会话或引擎自动压缩后兜底）；接口一期支持，原型不演示。
- **上下文来源浮层扩展（可选，Phase 3 / E2E M3）**：Bot 会话的上下文来源清单（`context-sources`）可追加「Bot 上下文」组（SOUL / MEMORY / 主题摘要 / 最近刷新时间），见 §7.1 / §7.4。

> 关键语义：**Bot 会话的「待回答 / 授权」与普通会话完全同构**（就是现有 `ask_question` / `exec_approval` pending），所以 App 系统通知、页内提醒、AskQuestion 交互、工具授权交互不需要任何新链路——只需要在 pending 上带 `botId`、`botName` 供展示。
>
> **注入不可见**：Bot 的 SOUL / MEMORY / memory 主题经 `UserMessage.subagent_system_reminder` 注入（引擎并入 `action_context`，模型可见并随会话历史保留），**对用户气泡不可见**——用户看到的仍是自己发送的那句话，时间线不展示 reminder 原文。
>
> **暂停语义**：暂停只停自动唤醒（定时 / 一次性 / 事件跳过）；手动消息、语音 `send_task` 与自动化页「立即运行」仍可用（原型内暂停后仍可发消息并获得回复）；状态点显示 `paused`。**删除 Bot**：确认弹层后级联清理（见 §3.1 / §4.6）；原型内同时移除该 Bot 的自动化与待办并回到首页，真实服务级联删除 automations、待办与 `bots/<id>/`（含 `memory/`、记忆历史与 `context-state`），保留会话 / 运行历史（按普通会话展示）。

### 4.3 待办（Needs you）聚合页 — 现有「历史会话整页」模式

- **不新增常驻入口**：入口为首页 Bot 区块的待办摘要条、侧栏 Bot 分组头部的「待办 N」计数（两者都可点击；`homeSections.showBots=false` 时仍可从侧栏计数进入待办），以及通知 feed 的既有 pending 列表。待办页本身是一个全屏浮层条目（与历史会话整页同构：`trackOverlayOpen('botNeeds')` + 返回栈）。
- 页内：分段筛选（全部 / 等待回答 / 待授权 / 已完成）+ 卡片列表；「等待回答」卡片 = 问题 + 选项 + 提交（与 askDock 同组件）；「待授权」= 命令 + 允许/拒绝；「已完成」= 已处理项 + 「查看会话」跳转。
- 与通知的关系：**同一数据源**（pending + Bot 运行完成事件），通知只负责提醒，待办页负责集中处理；处理完待办即从通知中消失（现有回收机制）。`Escape` 关闭弹层。

### 4.4 自动化（整页）

- 入口：功能菜单「自动化」（可配）。
- 列表页沿用「历史会话整页」样式：页面头（返回 + 标题 + 新建）→ 只读提示条（`cx-notice` 样式：「自动化默认只读；需要修改代码、发版或评论时，Bot 会先等你批准」）→ 规则卡（复用 `cx-card` / 列表卡语言）：触发图标 + 名称 + 启用胶囊 + 触发描述 + 所属 Bot + 下次运行 / 监听中 + 最近运行 + 开关 + `⋯`（立即运行 / 编辑 / 删除）；页底「最近运行」列表（复用首页卡片语言）。
- 新建 / 编辑：整页向导（5 步：AI 协助 + 触发方式 → 配置 → 提示词（AI 润色）→ 由哪个 Bot 执行 + 运行位置 + 写权限（只读（默认）/ 允许写操作 = `allowWrite`，默认 false）→ 确认），或桌面居中 `cx-modal` + 手机底部 sheet；步骤条、字段、选项全部复用 `cx-field` / `cx-seg` / `cx-pick` / `cx-btn`。**去掉 `resultTo`**：向导不再有「结果去向」步骤/枚举（`thread / notify / log` 全部移除）。
- **运行模式**：规则默认 `mode: 'plan'`（只读）；规则字段新增 `allowWrite`（默认 `false`），显式开启后才以 `agent` 模式运行，写操作仍需审批（`questions` / `codeWork` 只是偏好提示，不改变工具权限）。
- **结果与提醒**：自动化结果一律写入所选 Bot 会话（Home Chat 或新 Chat）；是否提醒由 Bot 通知开关（`botNotify`）控制，不再有 `resultTo` 枚举。
- **暂停与立即运行**：`active=false` 只停自动唤醒（定时 / 一次性 / 事件跳过）；手动消息 / 语音 / 「立即运行」不受影响。关闭再开启 `active` 会重算下次运行（不补跑过期计划）。手动「立即运行」忽略暂停 / 模式限制——`runNow` 忽略 `botMode` / `active` / `paused`（原型演示与真实接口一致）。
- **删除**：删除规则保留历史 runs；编辑回填向导（从第 2 步起）；删除 Bot 时级联删除其 automations（见 §3.1 / §4.6）。

### 4.5 创建 Bot（AI 向导，整页）

- 入口：首页 Bot 区块「＋ 新建 Bot」（0 Bot 时的引导卡同入口）、侧栏 Bot 分组「＋ 新建 Bot」、功能菜单「Bot」页内按钮。
- 4 步（描述需求 · AI 生成 → 基本资料 → 工作方式 → 完成 + AI 下一步）内容与现有原型一致；壳改为整页浮层；「不用 AI？手动选择模板」折叠保留；各步「AI 协助」标记沿用本设计的 AI 小件。
- **第 4 步前落库**：进入完成页（第 4 步）前 Bot 已创建并记入 `createdBot`，完成页展示与后续动作都基于已落库的 Bot，不再重复创建。
- 完成后的一键动作（创建建议自动化 / 「去渠道连接」 / 发第一条消息）落到既有目标页（自动化整页 / 渠道页 / Bot 会话 composer 预填）。「去渠道连接」：目标仓库已连接时直接进入渠道页并提示「GitHub 已连接，可继续连接其它渠道」，未连接才弹出连接弹窗。

### 4.6 Bot 设置（整页）+ 渠道连接（设置子页）

- Bot 设置：从 Bot 会话 summary 的 `⋯` / chatMore 面板，或「设置 → Bot 模式 → Bot 设置」入口行进入；整页浮层：身份（名称 / 头像 / 暂停）、SOUL（+ AI 优化）、**长期记忆（「记忆 | 历史」页签 + AI 整理 + 记忆主题）**、工作方式（代码工作 / 提问位置）、默认（模型 / 工作区）、危险区（删除确认）。
  - **SOUL**：文本域实时字符计数 `xxx / 4000`（超 4000 禁止保存，服务端同样校验 400）；保存成功反馈（toast「SOUL 已保存」）；**AI 优化**：选方向（更简洁 / 补充禁区 / 语气更沉稳）后自动重新生成预览，也可补充自定义要求再生成；「应用到 SOUL」校验 `genKey`（预览必须对应当前方向/输入，避免旧预览误应用）；点击 AI 优化前给**轻量外发提示**（会读取 SOUL 并发送给模型；轻量说明即可，不弹重确认）。
  - **长期记忆（「记忆 | 历史」页签）**：页签用 `cx-seg` 切换；数据来自 `GET /api/execution/bots/:id/memory` 与 `.../memory/history`，写入统一走接口（不直接改文件）；完整接口见 §7.2 与 [记忆与上下文详细设计](bot-memory-context-design.md) §7，交互细则见其 §8。
    - **记忆页 · 统计行**：`N 条 · M 字符 / 6000 注入预算`（`stats.lines / stats.chars` 来自接口；注入窗口 200 行且 6000 字符，文件硬上限 200 事实行且 16000 字符；B 档降级 100 行 / 3000 见 §7.3）。
    - **记忆页 · 条目卡**：每条显示日期 + 文本 + 来源小字 `from: …`（无来源不显示）；**新条目前插**（newest first，插到第一条列表行之前）；添加时前端按归一化文本（去日期、去来源、空白归一化）去重，重复则提示「已在记忆中」不新增（服务端 409 `memory_duplicate` 兜底）；编辑 / 删除走 `PATCH` / `DELETE .../memory/entries/:entryId`（编辑保留原日期与来源；删除写历史，可撤销）；**手动归档**（`POST .../memory/archive`，移到 `memory/archive.md` 并从 MEMORY 移除；接口一期支持，原型不演示）；超限（409 `memory_full`）提示「记忆已满：请删除、归档，或等待二期自动整理」；外部手改文件被读取检测到时记 `by:{kind:'file'}` 历史（不回填）。
    - **「AI 整理」**：点击先弹**外发确认弹层**——说明「会读取 SOUL、MEMORY 与最近 Bot 会话摘要（≤5 个 Chat 摘录，总 ≤6000 字符）并发送给模型」，按钮「继续 / 取消」；**取消不发起请求**；确认后调用 `POST /api/execution/bots/ai/memories` v2 `{botId, confirmed:true}` → 生成建议（≤5 条，服务端过滤与现有 MEMORY / SOUL 重复项；每条含来源小字，对应会话如 `会话 · #72 根因分析`，无来源记 `AI 整理`）→ 采纳（写入口 `POST .../memory/entries`，来源记 `AI 整理`，前端再按归一化文本去重）/ 忽略。
    - **记忆主题（memory/）**：列表只读展示 `memory/*.md`（含 `archive.md`，标注归档）→ 点击打开只读查看弹层；说明文案「主题文件不直接全文注入，按预算附摘要；新建 / 编辑属接口能力（`PUT .../memory/topics/:name`，≤50 文件、单文件 ≤16000 字符），原型从简」；`archive.md` 不注入。
    - **历史页**：按时间倒序列出变更（Added / Removed 行、来源与时间）；来源分类：**你**（手动）、**AI 整理**、**整理**（二期 tidy-up）、**文件变更**（外部手改）；可撤销条目带「撤销」按钮——撤销成功刷新记忆与历史并 toast「已撤销」（`POST .../memory/history/:entryId/undo`）；不可撤销的条目置灰并写明原因：**已被改动**（`undo_stale`：那些行此后已变化）/ **含密钥**（`undoable:false`，写入时已替换为 `[line left out: it looked like it held a secret]`）；历史保留 90 天 / 1000 条。
    - **二期（标注「二期·不在原型演示」）**：① **候选记忆**——`memoryAutoCapture` 默认关，会话 / run 结束由后台 AI 提炼候选（`memory-candidates.json`），用户在 Bot 设置或待办确认采纳 / 忽略，不自动写入；② **tidy-up「整理」**——`memoryTidy` 默认开（`{on:true, every:'night', at:'03:00'}`，以记忆与上下文详细设计 §6.1 为准；窗口 03:00–08:00 + 按 botId 抖动 ≤1h）与手动 `POST .../memory/tidy-up`，结果摘要（learned / replaced / filed / moved / merged / skipped / 耗时）、可整体撤销（只回滚 MEMORY.md）、失败 10 次自动关闭并经通知告知；③ **主题新建 / 编辑**。
  - **暂停**：只停自动唤醒，聊天记录保留；手动消息、语音与「立即运行」仍可用。
  - **删除（级联）**：确认弹层（含级联说明 +「保留 SOUL / MEMORY / memory 文件（keepFiles）」勾选）；级联清理该 Bot 的 automations、待办（pending needs）、默认删除 `bots/<id>/`（**含 `memory/`、记忆历史 `memory-history.json` 与 `context-state.json`**）；**保留会话与运行历史**（sessions / runs / events）；`keepFiles` 时保留 SOUL / MEMORY / memory（删除其余目录与状态）；in-flight 运行先 `interrupt` 再删；Bot 模式关闭或暂停时 in-flight 运行跑完不中断。原型内同时移除该 Bot 的自动化与待办并回到首页。
- 渠道连接：整页或设置子页（与「命令与技能」「记忆卡」等现有 modal 同模式）：服务卡（已连接 / 未连接 + 身份说明 + 连接 / 断开）+ Connect 弹层；GitHub 复用本机 `gh` 连接状态检测（`gh api` 封装），其余渠道暂为未连接 / 敬请期待，避免假连接。

### 4.7 语音入口（完全复用）

- 现有 `voiceButtons` 两个开关（`input` / `chat`，**默认都关闭**；原型对应 `ui.voiceInput` / `ui.voiceChat`）、顶栏功能菜单「语音对话」项、全屏语音面板（波形 / 转写 / 静音 / 设置 / 记录 / 挂断）全部不变。顶栏波形按钮（wave）由「语音对话」开关（`voiceChat`）控制，输入栏麦克风（mic）由「语音输入」开关（`voiceInput`）控制。
- 唯一扩展：在 Bot 会话里发起的通话，`send_task` 的目标默认绑定该 Bot 的 Home Chat；`search_conversations` / `recall_text_messages`（**仅语音实时模型可用**的工具，Cursor agent 无此工具，见 §3.1）天然覆盖 Bot 会话。语音面板标题显示「与 <Bot 名> 对话中」、副标「语音任务会发送到 <Bot 名> · Home Chat」；`send_task` 结果动态显示当前 Bot 名；收起回到进入前的场景（原型 `voiceFrom`）；挂断进入通话结束态（查看 Bot 会话 / 再次通话）。语音入口受 Bot 模式门控（`/api/execution/voice/call/start` 可带 `botId` 并 ensure Home Chat，见 §7）。

### 4.8 设置弹窗（#displaySettingsModal）

| 分组 | 新增项 | 说明 |
|---|---|---|
| 首页（`data-group="home"`） | **显示 Bot 区块**（`homeSections.showBots`，默认开） | 与「上次会话 / 活跃会话 / 活跃会话显示数量」同级开关；Bot 模式关闭时置灰禁用 |
| 功能菜单（`data-group="topMenu"`） | **Bot**（`bot`）、**自动化**（`automation`） | 复用 `displayMenu*` 复选框渲染与 `topMenu` 同步；Bot 模式关闭时两行置灰禁用，功能菜单里也不出现 |
| **Bot 模式（新组 `data-group="bot"`）** | **Bot 模式**（`botMode.enabled`，**默认关闭**）、默认模型、默认工作区、**「Bot 设置」入口行**（打开 Bot 设置页）、**Bot 通知** 4 开关（`botNotify`：Bot 自动任务完成 / Bot 自动任务失败 / Bot 等待回答 / Bot 等待授权，默认全开） | 总开关：**未开启时页面与现有 chat 模式版本完全一致**（无任何 Bot 入口）；开启后出现首页 Bot 区块、侧栏 Bot 分组、功能菜单 Bot / 自动化与 Bot 会话。开关对全局生效（多端同步）；关闭后隐藏 Bot 入口并回到首页（若正在 Bot 会话内则转为普通会话视图展示），自动化暂停、数据保留，历史 / 搜索可按普通会话找回 Bot 会话。Bot 通知 4 类型与 App 端通知偏好各自独立配置（App 存本地 `notifications.json`；Web 存 `botNotify` ui 设置，多端同步）；**原型仅做配置演示（4 开关只保存偏好，不做真实推送/调度）** |

**「记忆卡」行与 Bot 模式组（本轮定案）**：

- 设置弹层既有「记忆卡」行（`#displayMemories`，位于「输入与智能」组）描述更新为「**全局记忆卡（所有会话 / Bot 共享；Bot 专属长期记忆在 Bot 设置里）**」，与 Bot 设置页「长期记忆」区文案呼应；记忆卡弹层与 `normalizeExecutionUiMemories` 归一化不变。
- **Bot 模式组无新设置键**：本轮记忆与上下文细化**不新增** `EXECUTION_UI_SETTING_KEYS` 键（顶层仍只有 `botMode`、`botNotify`，见 §6）；`memoryTidy`（定时整理，二期）存 Bot 记录（`bots.json` 的 Bot 字段，已定默认 `{on:true, every:'night', at:'03:00'}`，以记忆与上下文详细设计 §6.1 为准），不进本轮 ui 设置。与「Bot 通知 4 开关」无交叉，上一轮定案不变。

**模式约定（chat 模式 / Bot 模式）**：现有版本即 **chat 模式**；**Bot 模式是新功能且默认关闭**。「Bot 模式」开关放在设置弹层的「Bot 模式」分组；关闭时不影响任何现有功能（首页、会话、输入卡、功能菜单、通知等行为不变）。设置弹层本身补齐现有全部配置项（外观 / 显示与字号 / 首页 / 功能菜单 / 输入与智能 / 消息与提醒 / 连接），新增配置与现有项同风格。

**弹层与重置约定**：`Escape` 关闭弹层；「恢复默认」（`settingsReset`）重置其他设置但**保留主题与 Bot 模式开关**（不误关 Bot 模式）；语音按钮开关（`voiceButtons` / 原型 `ui.voiceInput` / `ui.voiceChat`）默认关闭。

## 5. 样式与组件契约

**复用（不改）**：`cx-app / cx-sidebar / cx-active / cx-new-session-btn / cx-session-list / cx-topbar / cx-home* / cx-summary / cx-timeline / cx-ask-dock / cx-approval-dock / cx-composer* / cx-modal* / cx-field / cx-seg / cx-switch / cx-project-menu* / cx-notice / cx-settings-* / --cx-* tokens / svgIcon`。

**骨架视觉基线（以当前页面实测为准）**：悬浮 Bento 工作台——`.cx-app` 为 grid，画布四周 12px 留白、侧栏与主区 12px 间隙；**侧栏是一张满屏高度的白色悬浮卡**（294px、圆角 22、边框 + `--sh-card`、`overflow:hidden`），内部搜索为 `--card-2` 胶囊、「新建会话」为实心主按钮；主区顶栏为满宽浮卡（圆角 18）；首页为 hero + 区块卡片（`cx-home-card`）+ 底部工作区条与输入卡；输入卡是**一张白色卡片**，内含工具行（上下文圆环 + 模式/模型/上下文/推理/Fast 参数胶囊）与输入行（加号 · 输入 · 全屏 · 麦克风 · 发送）；手机端（≤860px）骨架无留白、顶栏扁平 sticky、侧栏为全屏抽屉、会话行卡片化、参数胶囊只显示值。

**最小新增（Bot 专属小件，不引入新色板）**：

| 小件 | 说明 |
|---|---|
| Bot 头像（`.bx-bot-avatar` 或复用方形头像样式） | 圆角方块 + 单字/图形，色调由 `--cx-accent/--sub/--cx-ok/--amber` wash 派生 |
| Bot 状态点 | 直接复用 `cx-dot[data-state]`（running=绿、idle、paused=琥珀） |
| AI 徽标 / AI 结果卡 | 「✦ AI 协助 / AI 已填 / AI 生成」小胶囊 + 浅 accent wash 结果卡（沿用现有 accent wash 与圆角） |
| 唤醒来源胶囊 | 居中小胶囊（`height 24px / radius 999 / card + line`） |
| 自动化触发图标底 | 复用 `cx-stat` / 现有图标底（accent/sub/warn wash 区分 schedule / event / once） |

**禁止**：新增配色 token、新增圆角体系、左侧彩色强调条、emoji 图标（沿用 `svgIcon` 线性图标）、独立 AppBar/侧栏/TabBar。

**记忆与上下文小件（复用既有组件，不新增体系）**：Bot 设置记忆页签（`cx-seg`）、统计行、条目卡、日期 / `from:` 来源小字、历史列表与撤销按钮、主题只读查看弹层、外发确认弹层（`cx-modal` / `cx-modal-card`）全部复用现有 `cx-*` / `.bx-*` 组件与 `--cx-*` token，**不新增配色 / 圆角体系**；序号 / 日期 / 来源层级用既有 muted 文本；**禁用左侧强调条**（来源、引用、不可撤销原因用内联小字或圆角卡片承载）。

## 6. 设置、开关与降级

新增 ui settings 键（`control/execution-ui-settings.js` → `EXECUTION_UI_SETTING_KEYS`；持久化在 `execution-ui-settings.json`，兼容既有 localStorage 首屏缓存）：

| 键 | 默认 | 说明 |
|---|---|---|
| `botMode` | `{ enabled: false }` | **Bot 模式**（开关文案固定为「Bot 模式」）；**默认关闭**——关闭时页面与现有 chat 模式完全一致；开启后才出现 Bot 入口与区块。原型内部用 `ui.botsEnabled` 表示同一开关 |
| `botNotify` | `{ autoDone: true, autoFailed: true, ask: true, approval: true }` | **Bot 通知 4 开关**（Bot 自动任务完成 / 自动任务失败 / 等待回答 / 等待授权）；控制 Web 页内提醒与浏览器通知中的 Bot 类型；App 端 `NotifyPrefs` 有对应的 4 项（本地 `notifications.json`，`saveLocked` 写回需补 4 键，避免旧字段覆盖丢失），两端各自独立配置（详见 [端到端详细设计](bot-mode-e2e-design.md) §5.11）。原型用 `ui.botNotifyAutoDone / AutoFailed / Ask / Approval` 表示，**仅保存配置做配置演示，不触发真实推送** |
| `homeSections.showBots` | `true` | 首页 Bot 区块（并入现有 `homeSections` 归一化；Bot 模式关闭时设置项置灰禁用） |
| `topMenu` 增 `'bot'` / `'automation'` | 显示 | 并入现有 `topMenu` 归一化与设置弹窗渲染（Bot 模式关闭时设置项置灰禁用，菜单不出现） |
| `voiceButtons`（既有） | `{ input: false, chat: false }` | 语音输入 / 语音对话按钮开关，**默认关闭、不改键名**；原型用 `ui.voiceInput` / `ui.voiceChat` 对应（顶栏 wave 由 `voiceChat` 控制、输入栏 mic 由 `voiceInput` 控制） |

> 本轮（2027-01-01 记忆与上下文细化）**不新增 ui 设置键**：记忆条目 / 主题 / 历史存服务端 `bots/<id>/`，不走 ui settings；`memoryTidy`（二期）存 Bot 记录（`bots.json`，默认开，以记忆与上下文详细设计 §6.1 为准）；`botNotify` 4 开关不变。

**Bot 通知语义（4 类）**：`bot_done`（Bot 自动任务完成）/ `bot_failed`（Bot 自动任务失败）/ `bot_ask`（Bot 等待回答）/ `bot_approval`（Bot 等待授权）。Web 端 4 开关走 `botNotify`，App 端走 `NotifyPrefs` 4 项；仅在 Bot 模式开启时生效。服务端 `bot-notify` 负责分类与过滤（不做类型开关过滤）：Bot 自动 run 用 `sendUserMessage` 返回的 `turnId` 关联 `bridge.db` run；`timeout` / `cancelled` 由 `runs.jsonl` 终态合成 `botrun:<runId>` 事件；**抑制自动化 run 的通用 `done` / `failed`**（避免与 `bot_done` / `bot_failed` 重复），手动 Bot 会话运行仍走通用 `done` / `failed` + `botName`。

**降级矩阵**：

| 条件 | 行为 |
|---|---|
| **Bot 模式关闭（默认）** | 不渲染首页 Bot 区块、侧栏 Bot 分组、功能菜单 Bot / 自动化与 Bot 会话入口；**Bot 会话不进项目分组、侧栏即现有结构**（历史会话 / 全局搜索仍可打开，按普通会话展示）；调度器到点 skip（`skipped` run）、事件不派发、hook 入站返回 202 skip 不重放；通知 feed 过滤 Bot 项；Bot 会话消息不注入 reminder（按普通会话处理）；in-flight 运行跑完不中断；`/api/execution/bots/*` 仍可访问（管理 / 重新开启）；数据全部保留，重新开启恢复；其它现有功能零变化 |
| 旧桥接（无 `/api/execution/bots` / 接口 404） | 同 Bot 模式关闭：不渲染任何 Bot 入口，设置组提示「当前版本不支持」 |
| 旧桥接（`/memory` 新字段或新接口 404） | Bot 设置按基础形态展示：长期记忆退回「全文编辑 + AI 建议」基础版，**隐藏记忆 / 历史页签、记忆主题列表、外发确认后的新能力、新建 Home Chat、刷新上下文**；`context-sources` 无 `bot` 块时不渲染「Bot 上下文」组；不报错、不阻塞其它设置项 |
| 无 Bot（0 个） | 首页 Bot 区块显示一行引导卡「用一句话描述，AI 帮你创建一个 Bot →」；侧栏 Bot 分组仅显示「＋ 新建 Bot」 |
| `homeSections.showBots=false` | 首页不显示 Bot 区块；入口仍在侧栏 / 功能菜单，且侧栏 Bot 分组头部「待办 N」计数仍可点击进入待办页 |
| Bot 暂停（`paused`） | 只停自动唤醒（到点 skip）；手动消息 / 语音 / 「立即运行」仍可用（`runNow` 忽略 `botMode` / `active` / `paused`）；in-flight 运行跑完不中断 |
| 删除 Bot | 级联删除 automations、待办（pending needs）、默认删除 `bots/<id>/`（含 `memory/`、`memory-history.json`、`context-state.json`）；`keepFiles` 保留 SOUL / MEMORY / memory；保留会话与运行历史（sessions / runs / events）；in-flight 先 `interrupt` 再删 |

## 7. 数据与接口兼容

完整实施级契约见 [Bot 模式端到端全流程打通详细设计](bot-mode-e2e-design.md) §4；记忆与上下文的完整契约见 [记忆与上下文详细设计](bot-memory-context-design.md) §7；本节给出前端接入所依赖的最终口径。

### 7.1 现有接口扩展（只加字段，不破坏旧端）

| 接口 | 扩展 |
|---|---|
| `GET /api/execution/overview` | 返回结构保持 `{exists, selected, projects, active}`；Bot 注解挂在 `projects[].sessions[]` 与 `active[]` 的会话项上——命中 `bot-sessions.json` 映射时增可选 `botId` / `chatId` / `botName`。**不在 overview 顶层新增 `bots` 字段**（Bot 摘要由独立接口提供） |
| sessions / 搜索接口 | `GET /api/execution/sessions`（分页）/ `GET /api/execution/search` 返回的会话对象命中 Bot 映射时同样注入 `botId` / `chatId` / `botName`（与 overview 同一注解器；历史会话整页、全局搜索、@ 会话引用可直接展示 Bot 归属） |
| `POST /api/execution/message` | 沿用现有字段 `body.conversation` 指定会话；Bot 会话在唯一入口按 `sessionId` 注入 reminder（Bot 模式开启且命中映射时；**两层注入 + 会话指纹**，`sendUserMessage` 成功后回写 `context-state`，见 §7.3）；**取消消息端点的 Home Chat 懒创建**——前端点开 Bot 前先调用 `POST /api/execution/bots/:id/chats {home:true}` 幂等 ensure-home |
| `GET /api/execution/notifications` | `pending[]` 增可选 `botId`、`botName`；`events[]` 增可选 `botId`、`botName`、`automationName`，`type` 新增 `bot_done` / `bot_failed`（自动化 run 终态；手动 Bot 会话运行仍为 `done` / `failed` + `botId` / `botName`）；`active[]` 增可选 `botId`、`botName`。**不新带头像字段**（头像由前端按 Bot 列表本地渲染）。botMode 关闭时服务端过滤全部 Bot 项；通知类型开关不在服务端过滤（由 Web `botNotify` 与 App `NotifyPrefs` 各自过滤） |
| 通知事件关联与合成 | Bot 自动 run 用 `sendUserMessage` 返回的 `turnId` 关联 `bridge.db` run（`turnId` 记入 `runs.jsonl`，供 `bot-notify` 分类）；`timeout` / `cancelled` 由 `runs.jsonl` 终态合成 `botrun:<runId>` 事件；**抑制自动化 run 的通用 `done` / `failed`**，避免与 `bot_done` / `bot_failed` 重复 |
| `GET / PUT /api/execution/settings` | 无新接口，仅新增键（见 §6）：`botMode`、`botNotify`、`homeSections.showBots`、`topMenu` 增 `bot` / `automation` |
| `POST /api/execution/git/init` | **工作区面板非 Git 兼容**：body `{conversation}`（与 `/api/execution/git/status` 同一 `resolveGitWorkspace`，Bot 会话与普通会话通用、不接受客户端路径）→ 幂等初始化会话工作区为 Git 仓库；响应 `{ok, already, initialCommit, nested?, gitInit, status}`（`status` 与 `GET /api/execution/git/status` 同形，可直接回写面板），详见 §7.2「Bot 默认工作目录与 Git 初始化」 |
| `GET /api/execution/context-sources` | **（可选，Phase 3 / E2E M3）** 会话属 Bot 时响应追加 `bot` 块：`{kind:'bot', soul:{chars,hash,injected}, memory:{lines,chars,truncated}, topics:[…], refreshedAt}`；前端 `loadContextSources` / `renderContextSources` 追加「Bot 上下文」组 |

### 7.2 新增接口（全部挂现有 `/api/execution/*` 鉴权）

统一约定：JSON 请求/响应、错误体 `{ok:false, error, code}` + 语义化状态码（400/401/404/409/429/502/503/504）；写操作 `POST/PATCH/DELETE`；`GET /api/execution/bots` 在旧版服务上 404 → 前端隐藏 Bot 入口。

**Bot 与 Chat**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/execution/bots` | **Bot 摘要独立列表**：`{ok, available:true, bots:[{id,name,glyph,tone,desc,soulSummary,workspace,workspaceSource,modelId,paused,channels,status,activity,pending:{question,approval},createdAt,updatedAt}], pending:{question,approval}}`；`workspaceSource`: `default\|custom`；`status`: `paused\|running\|idle` |
| POST | `/api/execution/bots` | 创建：`{name, soul, glyph?, tone?, workspace?, initGit?, modelId?, parameters?, codeWork?, questions?, channels?}` → `{ok, bot, gitInit?}`（同时写 `bots/<id>/SOUL.md` 与空 `MEMORY.md`（含固定头行），初始化 `memory/` 目录）。`workspace` 缺省/空 → 服务端在 `~/.cursor-bridge/bots/<名称 slug>` 建默认目录（`workspaceSource:'default'`）；显式传入仍按原校验（`workspaceSource:'custom'`）。`initGit` 缺省 `true`：创建后对 workspace 执行 Git 初始化，失败不阻断创建，结果附 `gitInit:{ok, already?, initialCommit?, nested?, code?, error?}`；`initGit:false` 不执行且不返回 `gitInit`（见下方「Bot 默认工作目录与 Git 初始化」） |
| GET | `/api/execution/bots/:id` | 详情：`{ok, bot, soul, memory, chats:[…], automationsCount}` |
| PATCH | `/api/execution/bots/:id` | 更新：`{name?, soul?, workspace?, modelId?, parameters?, codeWork?, questions?, channels?, paused?, glyph?, tone?}`；显式改 `workspace` → `workspaceSource:'custom'`（改名不搬默认目录） |
| DELETE | `/api/execution/bots/:id` | **级联删除**：删除该 Bot 的 automations、取消 / 移除待办（pending needs）、默认删除 `bots/<id>/`（**含 `memory/`、`memory-history.json`、`context-state.json`**）、清理 `bot-sessions.json` 映射；`?keepFiles=1` 或 body `{keepFiles:true}` 保留 SOUL / MEMORY / memory；**保留会话与运行历史**（sessions / runs / events）；in-flight 运行先 `interrupt` 再删；Bot 模式关闭 / 暂停时 in-flight 跑完不中断 |
| GET | `/api/execution/bots/:id/chats` | `{ok, chats:[…], home}` |
| POST | `/api/execution/bots/:id/chats` | `{title?}` 新建 Chat；**`{home:true}` 幂等 ensure-home**（已存在直接返回现有 Home Chat 的 `sessionId`，不存在则 `createSession` + `setSessionTitle` + 登记）；前端点开 Bot 前先调用，取消消息端点懒创建 |
| POST | `/api/execution/bots/:id/chats/reset-home` | **新建 Home Chat**：`{home:true}` → `{ok, chat:{chatId,sessionId,title:'Home Chat'}, oldChatId}`；旧 Home 解除 home 映射但保留历史（`isOldHome:true` 可读）、新建会话设为 home（`setSessionTitle('Home Chat')`）、清理该 Bot 会话 `context-state`；SOUL / MEMORY / memory 保留 |
| POST | `/api/execution/bots/:id/chats/:chatId/context/refresh` | **刷新上下文（可选）**：清该会话指纹 / 强制下次全量注入 → `{ok}`（见 §7.3） |
| PATCH | `/api/execution/bots/:id/chats/:chatId` | 重命名 Chat（同步 `setSessionTitle`） |

**Bot 默认工作目录与 Git 初始化（后端约定）**

- **默认工作目录**：`POST /api/execution/bots` 未显式指定 `workspace`（缺省 / `null` / 空串 / 纯空白）时，服务端在 `<home>/.cursor-bridge/bots/<子目录名>` 创建独立空目录并固定（改名不搬目录；删除 Bot 不删 workspace）。子目录名 = Bot 名称 slug：保留 Unicode 字母/数字（含中文），其余空白/符号折叠为 `-` 并去首尾 `-`，按字符截断 ≤40；空/全非法回退 `bot-<id前8>`；与已有目录或 `bots.json` 现有 workspace 冲突（大小写不敏感）依次追加 `-2`、`-3`…（总长 ≤40）。`workspaceSource`: `'default' | 'custom'`（旧记录缺省视为 `'custom'`；PATCH 显式改 workspace → `'custom'`；客户端不可直接指定）。
- **创建时 Git 初始化（`initGit`，缺省 `true`）**：仅接受 boolean / 省略（否则 400 `invalid_request`）；不写入 `bots.json` 或 Bot 记录。创建成功后对 `bot.workspace` 执行：已是仓库根 → 跳过（`already:true`）；否则 `git init -b main`（若位于外层仓库子目录，则在当前目录建独立嵌套仓库，`nested:true`）；空目录（忽略 `.git`）→ 初始提交（缺失时写 repo 级 `user.name`/`user.email` 兜底、`.gitignore` = `.DS_Store` + `Thumbs.db`、`git add -A`、`git commit --no-verify --allow-empty -m "Initial commit"`）；非空目录 → 仅 init 不自动提交（`initialCommit:false`）。git 不可用 / 失败 → `gitInit:{ok:false, code, error}`，不阻断 Bot 创建。
- **工作区面板非 Git 兼容**：`POST /api/execution/git/init`（body `{conversation}`，与 `/api/execution/git/status` 同一 `resolveGitWorkspace` 解析，Bot 会话与普通会话通用、不接受客户端路径；`write` 限流）→ 同上的 init 行为（空目录提交、非空仅 init、已仓库根幂等、外层子目录嵌套）；响应 `{ok, already, initialCommit, nested?, gitInit:{ok, already, initialCommit, nested?}, status}`，其中 `status` 与 `GET /api/execution/git/status` 同形（前端可直接回写面板）；错误沿用 `sendGitRouteError`（`workspace_not_found` 404、`git_unavailable` 424、`git_failed` 409 等，不再返回 `not_a_repo`）。

**长期记忆（Bot 专属；完整契约见 [记忆与上下文详细设计](bot-memory-context-design.md) §7）**

| 方法 | 路径 | 用途 / 关键字段 |
|---|---|---|
| GET | `/api/execution/bots/:id/memory` | 读取记忆（扩展字段）：`{ok, memory, memoryHash, entries:[{id,date,text,source,line}], stats:{lines,chars,lineLimit:200,charLimit:16000}, topics:[{name,bytes,updatedAt,isArchive?}], inject:{lines,chars,truncated}}`（保留 `memory` 全文兼容） |
| PUT | `/api/execution/bots/:id/memory` | 全文覆盖（兼容入口）：`{memory, expectedHash?}` → 规范化 + 校验；409 `memory_conflict` / `memory_full`；返回 `{ok, memory, entries, warnings, hash}` |
| POST | `/api/execution/bots/:id/memory/entries` | 添加条目：`{text, date?, source?, actor?}` → `{ok, entry, memory}`（`- <今天>：<text>` 前插；409 `memory_duplicate` / `memory_full`；写历史 `by:{kind:'manual'}`） |
| PATCH | `/api/execution/bots/:id/memory/entries/:entryId` | 编辑条目：`{text}` → `{ok, entry, memory}`（保留原日期 / 来源，写历史） |
| DELETE | `/api/execution/bots/:id/memory/entries/:entryId` | 删除条目 → `{ok, memory}`（写历史 removed，可撤销） |
| POST | `/api/execution/bots/:id/memory/archive` | 手动归档：`{entryIds:[…]}` 移到 `memory/archive.md` 并从 MEMORY 移除（写历史） |
| GET | `/api/execution/bots/:id/memory/topics` | 记忆主题列表（`memory/*.md`，含 `archive.md`） |
| GET / PUT | `/api/execution/bots/:id/memory/topics/:name` | 读取 / 写入主题文件：`{content}` ≤16000；文件名校验 `[a-z0-9][a-z0-9-]*\.md`；≤50 个文件 |
| GET | `/api/execution/bots/:id/memory/history?limit=&before=` | 记忆历史（保留 90 天 / 1000 条）→ `{ok, entries:[{id,at,by,change:{added,removed},undoable}], undoableCount}` |
| POST | `/api/execution/bots/:id/memory/history/:entryId/undo` | 撤销某条历史 → `{ok, memory, entryId}`；409 `undo_stale` / `undo_not_possible`（生成反向条目 `by:{kind:'undo', of:<id>}`） |
| POST | `/api/execution/bots/:id/memory/tidy-up` | **二期**：手动触发 tidy-up 整理（完整设计见 [记忆与上下文详细设计](bot-memory-context-design.md) §6） |

> 错误码：409 `memory_conflict`（`expectedHash` 不一致）/ `memory_full`（超 200 事实行或 16000 字符）/ `memory_duplicate`（归一化文本重复）/ `undo_stale` / `undo_not_possible`；二期另有 `changed` / `undo_superseded`。

**自动化 / 运行 / 事件**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/api/execution/bots/:id/automations` | 列表 / 新建规则。规则字段**去掉 `resultTo`**；新增 `allowWrite`（默认 `false`；默认 `mode:'plan'` 只读，显式开启后以 `agent` 模式运行，写操作仍需审批）；`name ≤ 60`、`prompt ≤ 2000` |
| PATCH/DELETE | `/api/execution/bots/:id/automations/:ruleId` | 更新（含 `active` 开关；关闭再开启重算 `nextRunAt`，不补跑）/ 删除（保留历史 runs） |
| POST | `/api/execution/bots/:id/automations/:ruleId/run` | 立即运行：`runNow` 忽略 `botMode` / `active` / `paused`；同 Bot 忙返回 409 |
| GET | `/api/execution/bots/runs?botId=&automationId=&limit=&before=&since=` | 运行历史（新 → 旧）；`since=<ms>` 返回该时间之后的终态 run（含 `timeout` / `cancelled`），供 Web 页内提醒轮询 |
| GET | `/api/execution/bots/events?conversationId=&since=` | 唤醒事件（时间线来源标注）；每项返回 **`eventId`** 供前端去重 |

**AI 协助（5 个具名方法）**

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/execution/bots/ai/generate` | 创建 Bot 草稿（名称 / glyph / tone / soul / 工作方式 / 建议渠道 / 建议自动化 / 示例第一条消息） |
| POST | `/api/execution/bots/ai/rewrite-soul` | 改写 SOUL（方向 / 自定义要求 → 新 SOUL 全文；读取 SOUL，前端先展示轻量外发提示） |
| POST | `/api/execution/bots/ai/memories` | **v2 记忆建议**：`{botId, confirmed:true, chatLimit?}` → `{ok, suggestions:[{text, date?, reason?, source:{chatId,title,at}\|null}]}`，≤5 条；输入 = SOUL（≤4000）+ MEMORY 注入窗口（≤6000）+ **现算**最近 ≤5 个 Bot Chat 转录摘录（单 chat ≤1500、总 ≤6000）；服务端过滤与现有 MEMORY / SOUL 重复项；未 `confirmed:true` 返回 409 `confirm_required` |
| POST | `/api/execution/bots/ai/automation` | 一句话解析自动化（触发 / 提示词 / 运行位置 / `notes` 依据；无 `resultTo`） |
| POST | `/api/execution/bots/ai/polish-prompt` | 润色自动化提示词（补边界与输出格式） |

- 实现：`lib/ai-assist.js` 的 `createAiAssist` 目前没有导出通用 `complete`，本次新增 5 个**具名方法**（`generateBot` / `rewriteSoul` / `suggestMemories` / `generateAutomation` / `polishPrompt`，内部复用私有 `complete`）；沿用 ai-assist 的 Magpie 网关与连接校验。
- 错误码：`400`（参数非法）/ `409`（`confirm_required`、`empty_input` 等，详见 [记忆与上下文详细设计](bot-memory-context-design.md) §7.4）/ `499`（客户端已断开，沿用 `abortError`）/ `504`（模型超时）；其余沿用 ai-assist 既有 `502` / `503` 错误码；失败时前端提示「AI 生成失败，可手动填写」并保留手动模板 / 表单路径。
- 接入现有 `enforceWorkspaceRate(res, 'ai')` 限流。
- 字段校验：automation `name ≤ 60`、`prompt ≤ 2000`；SOUL ≤ 4000 字；MEMORY 文件硬上限 **200 事实行且 16000 字符**（reminder 注入窗口 ≤200 行且 ≤6000 字符；B 档 ≤100 行 / 3000；总长 16000 / 降级 8000，见 §7.3）；Bot `workspace` 显式传入时校验 `isAbsolute + realpathSync + statSync().isDirectory()`（缺省/空自动生成默认目录，见 §7.2「Bot 默认工作目录与 Git 初始化」）；`questions` / `codeWork` 仅为偏好提示（写入 reminder，不改变工具权限）；记忆建议 v2 输入 = SOUL（≤4000）+ MEMORY 注入窗口（≤6000）+ **现算**最近 ≤5 个 Bot Chat 转录摘录（单 chat ≤1500、总 ≤6000，复用 `sessionTranscriptFor` / `clipSummaryTranscript`，不依赖持久化会话摘要），界面先弹**外发确认弹层**（会读取 SOUL、MEMORY 与最近 Bot 会话摘要并发送给模型；`confirmed:true` 才调用，未确认 409 `confirm_required`）；`rewrite-soul` 展示轻量外发提示；`ai/generate` 仅发送用户输入，无需确认。

**Hooks（事件入站 + 管理）与渠道**

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/execution/hooks/:source` | 通用 webhook 入站：头 **`X-Bridge-Signature` + `X-Bridge-Timestamp`**，签名 = HMAC-SHA256(timestamp + '.' + body)，时间窗 ±300s，常量时间比较，**`eventKey` 去重**；路由在 `/api/*` 鉴权闸前**显式分叉**（独立验签），仍受 Host 白名单约束；`botMode` 关闭时返回 `202 {ok:true, skipped:true}`（不重放、不补跑）；验签失败 401 / source 未配置或停用 404 |
| 管理 API | `GET /api/execution/bots/hooks`（列表 `{source, enabled, configured, lastEventAt, lastStatus}`，**不回显 secret**）、`PATCH /api/execution/bots/hooks/:source`（`{enabled}` 开 / 关）、`POST /api/execution/bots/hooks/:source/secret`（生成 / 轮换 secret，明文仅本次响应返回）。`hooks.json` **仅存 source 的 secret 与 enabled**（规则匹配仍来自 automations 的 event trigger）；密钥 0600、只写不回传前端 |
| GET / POST | `/api/execution/bots/connectors`、`/api/execution/bots/connectors/github/connect` | 渠道状态探测与 GitHub 连接（复用本机 `gh api` 封装；GitHub 轮询 `bot-events` 亦复用 `gh api` 封装 + `withProcSlot` 进程槽位） |
| POST | `/api/execution/voice/call/start` | 新增可选 `botId`：带 `botId` 时先幂等 ensure-home 得到 `sessionId` 再启动，并受 `botMode` 门控（Bot 模式关闭或 Bot 不存在 → 403/404）；不带 `botId` 行为不变 |

### 7.3 会话映射与 Reminder 契约

- **会话映射**：`bot-sessions.json` 登记 `sessionId ↔ botId / chatId / chatTitle / kind`，**不改 `bridge.db` schema**；删除 Bot 时清理 `bot-sessions.json` 中该 Bot 的映射条目（含 `home[botId]`），保留的会话按普通历史展示（`overview` 等不再附 `botId`）。
- **Reminder 与注入规范 v2（引擎层契约）**：`subagent_system_reminder` 实为 `optional string`（单值）；桥接写 `userMessage.subagentSystemReminder = botContext`（多段 `\n\n` 拼接）；仅 `UserMessageAction` 消费并并入 `action_context`（**模型可见、随会话历史保留；用户气泡不可见**）；**不写 repeated、不写子代理继承**；引擎协议不变（引擎侧仅更新 `docs/BOT-MODE.md`）。**两层注入 + 会话指纹**：首次 / SOUL·MEMORY·主题变化 / 兜底刷新（距上次全量 ≥24h、本会话已注入 ≥50 轮、用户手动刷新）注入全文；其余轮次只注入变化段（SOUL 更新全文；MEMORY 小变化给 `Added:` / `Removed:`，大变化给全文；主题摘要）；每会话指纹存 `bots/<id>/context-state.json`（`soulHash / memoryHash / topics / lastFullAt / turns`），`sendUserMessage` 成功后回写、失败不回写；`/api/execution/message`、队列发送、`bot-runner`、语音 `sendTask` 统一走同一注入包装。**预算 A 档（默认）**：总长 ≤16000 字符（SOUL ≤4000、MEMORY 注入窗口 ≤200 行且 ≤6000 字符、主题摘要 ≤3000（单文件 ≤1200）、prompt / event / Home 摘要各 ≤2000）；**B 档（降级）**（`contextWindowTokens` < 100000 或 A 档裁剪后仍超限）：总长 ≤8000、MEMORY ≤100 行且 ≤3000、主题仅索引 ≤500、Home 摘要 ≤1000；裁剪顺序 `untrusted_event → prompt → 主题降索引 → MEMORY 截行 → Home 摘要`（SOUL 不截，B 档仍超限再截到 2000）。注入点门控：Bot 模式关闭不注入、不读写 context-state（保留原指纹）。块顺序、措辞、动态围栏与 `runIn=new` Home 摘要等完整规范见 [记忆与上下文详细设计](bot-memory-context-design.md) §3。
- **context-state 清理**：`context-state.json` 只用于注入差异与兜底刷新，不纳入 overview etag；会话删除 / 清理、Bot 删除、新建 Home Chat 时清理对应会话指纹。

### 7.4 前端数据流（调用点）

| 交互 | 前端位置 | 调用 | 说明 |
|---|---|---|---|
| Bot 设置整页（记忆 / 历史页签） | `control/execution-ui.js`（Bot 设置整页浮层，沿用 `trackOverlayOpen` 返回栈）；节点可由 JS 渲染，静态壳在 `control/execution.html` | 打开时 `GET /bots/:id/memory` + `GET /bots/:id/memory/history`；添加 / 编辑 / 删除条目 → `POST / PATCH / DELETE .../memory/entries`（用返回的 `memory` 重渲染条目与统计）；全文兜底编辑 → `PUT .../memory`（可带 `expectedHash`） | 记忆条目存 `bots/<id>/MEMORY.md`，**不走** ui settings；`control/execution-ui-settings.js` 的 `normalizeExecutionUiMemories` 与 `memories` 键**不改**（那是全局记忆卡）；`EXECUTION_UI_SETTING_KEYS` 不新增键 |
| AI 整理 | 同上（记忆页签「AI 整理」按钮） | 先弹外发确认弹层（`cx-modal`）；确认后 `POST /api/execution/bots/ai/memories {botId, confirmed:true}`；采纳 → `POST .../memory/entries`（`source:'AI 整理'`） | 取消**不发起请求**；采纳前按归一化文本与服务端当前条目去重；忽略仅前端移除建议 |
| 记忆主题 | 同上（记忆页签底部「记忆主题（memory/）」） | `GET .../memory/topics`；点开 `GET .../memory/topics/:name` 只读查看弹层 | 新建 / 编辑一期仅接口（`PUT .../memory/topics/:name`），原型从简 |
| 历史 / 撤销 | 同上（历史页签） | `GET .../memory/history`；点「撤销」→ `POST .../memory/history/:entryId/undo`，成功后重拉 `GET .../memory` 与 history 并 toast「已撤销」 | 409 `undo_stale` / `undo_not_possible` → 置灰并展示原因文案（已被改动 / 含密钥） |
| 新建 Home Chat | `control/execution-ui.js` 会话 `⋯`（chatMore 面板） | 确认弹层 → `POST /api/execution/bots/:id/chats/reset-home {home:true}` → 重新拉 chats / overview 并切到新 Home | 旧 Home 保留在历史；SOUL / MEMORY / memory 不变；toast 提示 |
| 刷新上下文（可选） | `⋯` 菜单 / Bot 设置 | `POST /api/execution/bots/:id/chats/:chatId/context/refresh` | 成功 toast；原型不演示 |
| SOUL 字符计数 / 外发提示 | Bot 设置 SOUL 区 | 本地实时计数 `xxx / 4000`；调用 `ai/rewrite-soul` 前轻量外发提示 | 与 AI 整理的重确认弹层区分 |
| 上下文来源（可选） | `control/execution-ui.js` `loadContextSources` / `renderContextSources` | `GET /api/execution/context-sources` | 响应含 `bot` 块时追加「Bot 上下文」组；无则维持现状 |
| 设置弹层记忆卡行 | `control/execution.html`（`#displayMemories` 行描述） | — | 仅文案更新（见 §4.8）；记忆卡弹层 `#memoryCards*` 不变 |

**向后兼容**：所有新字段可缺省；前端一律「有则显示、无则退回现有形态」；Bot 会话的 `botId` 仅在 Bot 模式开启且映射命中时参与 Bot 头部渲染。

## 8. 手机端适配

- 沿用现有移动端形态：侧栏抽屉（☰ 打开，**满屏 100% 宽**，头部含设备列表 / 设置 / ✘ 关闭）、整页浮层带返回（复用 `trackOverlayOpen` 返回栈）、底部 sheet / 居中 dialog。
- 首页 Bot 区块：单列 `cx-home-card`（与上次/活跃会话同宽同卡）；待办摘要条置区块首。
- Bot 会话：summary 卡首行自适应——**手机端隐藏 Chat 切换按钮**，改由 `⋯`（chatMore 面板）提供「切换 Chat」/ 新建 Home Chat… / Bot 设置 / 渠道连接 / 暂停 Bot；dock 与 composer 沿用现有底部布局（不再出现自定义底部 Tab）。
- Bot 设置 · 长期记忆：全宽单列；「记忆 | 历史」页签（`cx-seg`）全宽可点、长条可横向滚动；条目卡全宽、正文自然换行，来源 `from:` 小字过长时单行截断（`…` + `title` 全量）；历史列表的 Added / Removed 长文本单行截断、点击展开或查看；**外发确认弹层 / 主题查看弹层 / 新建 Home Chat 确认弹层**在手机端用**底部 sheet**（全宽、上圆角、内容超高时内部滚动、按钮固定底部），桌面端居中 `cx-modal`；SOUL 字符计数 `xxx / 4000` 放在文本域下方右对齐的小字行，**不与标题同行、不挤压标题**。
- 所有新增触控目标 ≥ 现有移动端标准（36–42px）。

## 9. 分期实施与验收

| 期 | 范围 | 验收 |
|---|---|---|
| **Phase 0** | 首页 Bot 区块（含 0 Bot 引导卡）+ 侧栏 Bot 分组（待办计数可点击）+ 功能菜单 Bot 项 + Bot 会话（summary 卡 + Chat 切换 / chatMore + 复用 askDock/approvalDock）+ 设置弹窗「首页 / 功能菜单」新增开关 + 「Bot 模式」组（总开关 · 默认模型/工作区 · 「Bot 设置」入口行 · Bot 通知 4 开关） | 无 Bot 数据时与现页面像素级一致；有 Bot 时：首页区块 → Bot 会话 → 用现有 askDock 回答 → 通知与列表状态一致；关闭 Bot 模式入口隐藏并恢复现状（数据保留，历史 / 搜索可按普通会话找回） |
| **Phase 1** | 待办整页（入口：首页待办卡 + 侧栏 Bot 分组待办计数）+ 自动化整页（功能菜单）+ 自动化 5 步向导（无 `resultTo`；默认 `plan` + `allowWrite`）+ 通知 `botId / botName / automationName` 与 `bot_done / bot_failed` 类型 + `botrun:<runId>` 合成事件 + 抑制自动化 run 通用 `done/failed` + **桥接记忆与上下文 v2**：`control/bot-memory.js`（MEMORY 解析 / 规范化 / 去重 / 围栏 / 密钥扫描 / 历史 / 归档）、`control/bot-context.js`（`context-state` 指纹、两层注入、主题摘要、Home 摘要、刷新）、`bot-store` 改造、记忆接口（§7.2 长期记忆全表）、`chats/reset-home`、`context/refresh`、`ai/memories` v2、`bot-runner` 补齐记忆卡 `extraContext`、`context-sources` Bot 块（可选）、单测 | 自动化规则列表 / 开关 / 立即运行（忽略 `botMode` / `active` / `paused`）；运行完成后首页最近活动与通知联动；记忆注入符合首次全量 / 变化增量 / 24h·50 轮兜底刷新与预算裁剪，`sendUserMessage` 成功才回写指纹；历史 / 撤销 / 归档 / 新建 Home Chat 接口行为正确 |
| **Phase 2** | 创建 Bot AI 向导（整页，第 4 步前落库 `createdBot`；创建时初始化新版 `MEMORY.md` 固定头行与空 `memory/` 目录）+ 渠道连接页（「去渠道连接」分支）+ **App 端需要改动**：`notify_prefs.go` 4 键（`BotDone/BotFailed/BotAsk/BotApproval`，默认 true）+ `saveLocked` 写回补 4 键、`notify.go` 4 类 kind 映射 / 文案 / `botrun:<runId>` 合成事件过滤与自动化通用 done/failed 抑制、`list.go` 通知分组下 4 开关插入位置（与 E2E 里程碑 M5 一致）；其余页面 WebView 复用 | AI 生成 → 创建 → 一键建自动化 / 去渠道连接 / 预填第一条消息；App 收到 4 类 Bot 通知，4 开关按类型生效 |
| **Phase 3** | Bot 设置整页（SOUL AI 优化 + 字符计数 `xxx / 4000` + 轻量外发提示 / **长期记忆「记忆 \| 历史」页签**：统计行、条目卡日期 + `from:` 来源、前插与去重、删除写历史、AI 整理外发确认弹层、记忆主题只读查看、历史与撤销 / 工作方式 / 默认 / 删除级联含 `keepFiles` 文案）+ 会话 `⋯`「新建 Home Chat…」与「刷新上下文」（可选）+ 记忆卡行文案更新 + 语音绑定 Bot（`/api/execution/voice/call/start` 带 `botId` 并 ensure home、受 `botMode` 门控）+ hooks 管理 API + 多 Bot | 语音在 Bot 会话发起后 `send_task` 落到该 Bot Home Chat；暂停 / 删除 / 级联行为与降级矩阵一致；记忆 / 历史页签、外发确认、撤销、新建 Home Chat 与旧桥接 404 降级（隐藏新能力、保留基础列表 / 编辑）可用 |
| **二期（暂缓）** | 候选记忆（`memoryAutoCapture` 默认关、`memory-candidates.json`、Bot 设置 / 待办确认采纳或忽略）+ tidy-up 记忆整理（定时夜间窗口 + 手动 `POST .../memory/tidy-up`、ops 校验、归档 / 主题移入、结果摘要、整体撤销、失败 10 次自动关闭与通知）+ 记忆主题新建 / 编辑 + 只读记忆工具通道 spike（`bot_memory_search` / `bot_memory_read`） | 不阻塞一期；候选与整理均不自动写入 MEMORY（采纳才写）；`memoryTidy` 默认开（`{on:true, every:'night', at:'03:00'}`，以记忆与上下文详细设计 §6.1 为准）；工具通道 spike 结论回写设计文档 |

> 说明：本轮记忆与上下文细化在**引擎侧仅更新 `docs/BOT-MODE.md`**（reminder 由桥接裁剪，协议不变；M0 `break_messages.rs:76` 修复项不变），**App 无改动**；Phase 2 的 App 改动仅指 Bot 通知（`NotifyPrefs` 4 键），与本轮无关。

**兼容性验收清单**（每期必须通过）：
1. 旧桥接 / 无 Bot / 总开关关闭：首页、侧栏、功能菜单、设置弹窗与现版本对照无差异；
2. `homeSections`、`topMenu` 旧值（不含新字段）归一化后行为不变；
3. `/api/execution/notifications` 旧客户端解析不报错（新字段可缺省）；
4. 现有暗色主题下新增组件颜色只来自 `--cx-*`；
5. 移动端返回栈：整页浮层返回 → 上一级；Bot 会话返回 → 首页 / 列表。

## 10. 风险与约束

- **会话列表排序/分组**：Bot 会话始终不进项目分组（已定案，见 §3.1），在「活跃会话」与「项目与会话」之间独立成组；若实现遇阻退回仅显示徽标，不混入现有项目排序。
- **dock 同时存在多个 pending**：现有页面假设单会话单 pending；Bot 一次可能产生多个（提问 + 授权）→ 按顺序展示（待回答优先），其余保留在待办页，避免打破现有 dock 语义。
- **整页浮层栈**：Bot 整页需接入现有 overlay 栈与系统返回手势，防止与现有历史会话/工作区返回逻辑冲突。
- **设置键数量**：新增顶层键控制在 2 个（`botMode` + `botNotify`）；其余并入既有结构（`homeSections.showBots`、`topMenu` 增 `bot` / `automation`），避免设置同步体积与迁移成本膨胀。
- **原型与实现的边界**：静态原型仅做交互与配置演示——Bot 通知 4 开关只保存偏好、不做真实推送；自动化开关 / 立即运行 / 调度为本地模拟，不触发真实调度；真实接口、限流、hooks 验签与删除级联以 §7 与端到端详细设计为准。
- **hooks 密钥与删除级联**：`hooks.json` 只存 source secret / enabled 且不回传前端；删除 Bot 的级联（automations / pending needs / `bots/<id>/` 含 `memory/`、记忆历史、`context-state`）不可逆，前端删除确认弹层需明确提示保留会话与运行历史。
- **REMINDER 预算与主题降级**：A 档总长 ≤16000、B 档（小窗口模型或 A 档裁剪后仍超限）≤8000；`memory/` 主题一期只在预算内注入摘要（单文件 ≤1200、总 ≤3000），预算不足降为索引（B 档 ≤500）甚至不注入——模型读不到主题全文时可能缺失细节，界面说明需引导把关键事实放 MEMORY / SOUL；SOUL 不截，B 档仍超限时截到 2000 并注明。
- **外发确认不取消导致误发**：AI 整理与 SOUL 优化都会读取 Bot 内容发往模型；`ai/memories` 必须 `confirmed:true` 才调用（未确认 409 `confirm_required`），前端在确认弹层点「取消」时**不得发起请求**；`rewrite-soul` 轻量外发提示不可省略；`ai/generate` 只发用户输入无需确认。
- **并发 409 冲突**：多端 / 手动编辑与 AI 采纳并发时，`PUT .../memory` 带 `expectedHash`，不一致返回 409 `memory_conflict`（一期不做自动合并），前端提示刷新后重试；撤销时目标行已变化返回 409 `undo_stale`；条目增删改、归档、采纳统一由服务端顺序写入并记历史。
- **历史含密钥不可撤销**：疑似密钥行写入时替换为 `[line left out: it looked like it held a secret]` 且该条 `undoable:false`，历史页置灰并说明「含密钥，不可撤销」，密钥明文不落历史。
- **主题 / 状态文件一期无工具可读**：Bot 会话 cwd 为 workspace 且无工具通道，模型**无法**直接读 `bots/<id>/` 下的 `memory/<topic>.md`、`reference/`、`state/`；一期要点须放 SOUL / 自动化 prompt / MEMORY 或依赖主题摘要注入，真正按需读取等二期只读记忆工具通道 spike。
- **`runIn=new` 摘要成本**：新建 Chat 首轮带的 Home 最近摘要用转录截断生成（≤2000 字符，B 档 ≤1000），**不调用 AI 总结**；超限直接截断并标注，避免额外模型调用与费用。
- **旧版桥接降级**：新接口（`/memory/entries`、`/memory/history`、`/memory/topics`、`reset-home`、`context/refresh`）404 时，Bot 设置回退基础形态（长期记忆全文编辑 + AI 建议），隐藏记忆 / 历史页签、主题列表、外发确认后的新能力、新建 Home Chat 与刷新上下文；不报错、不阻塞其他功能。

## 11. 原型场景对照

静态原型 `design/bot-layer/index.html`（手机：`https://tunnel-test.230350.xyz/?bare=1`）已按本设计改造为「远程控制页外壳 + Bot 层」：

> **原型预览约定**：Bot 模式默认关闭（默认页 = 现有版本）；预览工具条切换到非首页场景或 URL 带 `?scene=` 时会**自动开启 Bot 模式**（仅原型预览行为，便于直达 Bot 场景）；在设置里关闭 Bot 模式会隐藏 Bot 入口并回到首页（若正在 Bot 会话内则转为普通会话视图展示）。`Escape` 关闭弹层；「恢复默认」保留主题与 Bot 模式开关；Bot 通知 4 开关仅保存配置、做配置演示，不做真实推送 / 调度。

| 预览工具条场景 | 原型中的形态 | 对应落地 |
|---|---|---|
| Bot 首页 | 现有 `homeView`（hero + 上次/活跃会话）+ **Bot 区块**（待办摘要条 + Bot 卡片；0 Bot 时显示引导卡）；侧栏含活跃会话、**Bot 分组**（头部「待办 N」可点击，`homeSections.showBots=false` 时仍可从侧栏计数进入待办）、项目与会话；顶栏含功能菜单 | 4.1 |
| Bot 会话 | 现有 `detail` 形态：summary 卡（Bot 名/状态/Chat 切换/⋯；手机端隐藏 Chat 切换按钮，`⋯` 面板提供「切换 Chat」与「新建 Home Chat…」）+ timeline + **底部 askDock / approvalDock** + composer（参数胶囊 + 麦克风；语音按钮默认关闭；`Enter` 发送忽略输入法组合态） | 4.2 |
| 待办 | 整页浮层（返回 + 分段筛选 + 卡片；已处理项可「查看会话」） | 4.3 |
| 自动化 | 整页浮层（只读提示条 + 规则卡 + 最近运行）；「立即运行」忽略暂停 / 模式限制（演示）；关闭再开启 `active` 重算下次运行 | 4.4 |
| 新建自动化 | 整页 5 步向导（AI 协助；无 `resultTo`）；列表 `⋯ 编辑` 回填向导 | 4.4 |
| 创建 Bot | 整页 4 步向导（AI 协助 + AI 下一步；第 4 步前已落库 `createdBot`；「去渠道连接」已连接直达渠道页并提示，未连接弹连接弹窗） | 4.5 |
| 渠道连接 | 整页（服务卡 + Connect 弹层；GitHub 已连接时直达并提示「GitHub 已连接，可继续连接其它渠道」） | 4.6 |
| Bot 设置 | 整页（身份 / SOUL（字符计数 `xxx / 4000`、AI 优化选方向自动重生成、apply 校验 `genKey`）/ 长期记忆（「记忆 \| 历史」页签：统计行、条目卡日期 + 文本 + 来源小字、新条目前插、重复添加提示「已在记忆中」、删除写历史、AI 整理**外发确认弹层**、采纳 / 忽略、记忆主题只读查看弹层；历史页来源与撤销）/ 工作方式 / 默认 / 危险区（删除 Bot 级联 + `keepFiles`）） | 4.6 |
| 语音入口 | 现有语音面板 + 「与 <Bot> 对话中 · 发送到 Home Chat」；顶栏 wave 由 `voiceChat`、输入栏 mic 由 `voiceInput` 控制（默认都关）；`send_task` 结果动态显示当前 Bot 名；收起回到进入前场景 | 4.7 |
| 功能菜单 ⋯ / 设置弹窗 | 原型内可点：功能菜单（Bot / 自动化 / 设置…）；设置弹窗（首页 · 功能菜单 · Bot 模式组开关——界面类开关实时生效，Bot 通知 4 开关仅保存配置做配置演示；Bot 模式关闭时「显示 Bot 区块 / 功能菜单 Bot / 自动化」置灰禁用；可关闭 Bot 模式验证降级；「记忆卡」行描述更新为全局记忆卡说明） | 4.1 / 4.8 / 6 |

**原型演示范围（记忆与上下文细化）**：演示 Bot 设置「记忆 | 历史」页签、条目日期与 `from:` 来源、新条目前插与重复添加提示、AI 整理**外发确认弹层**与建议采纳 / 忽略、记忆主题只读查看弹层、历史来源与撤销、SOUL 字符计数、chatMore「新建 Home Chat…」确认弹层；**不演示**：tidy-up 完整整理与结果摘要（二期）、候选记忆确认（二期）、记忆主题新建 / 编辑（仅只读查看）、手动归档按钮、上下文来源浮层 `bot` 块扩展、`runIn=new` 摘要、刷新上下文（接口可选）、旧桥接 404 降级（按 §6 降级矩阵实现）。
