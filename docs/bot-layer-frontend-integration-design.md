# Bot 层与现有远程控制前端 · 深度兼容总体设计

> 状态：**总体设计（2027-01-01）**，配套静态交互原型 `design/bot-layer/`（已按本设计改造为「现有远程控制页外壳 + Bot 层融合」形态）。未改动 `control/` 生产代码。
> 实施级蓝图（数据/接口/调度器/时序/三仓库文件级改动/测试验收）见 **[Bot 模式端到端全流程打通详细设计](bot-mode-e2e-design.md)**。
> 相关：[Orca bot 与语音通话调研](orca-bot-vs-remote-voice.md) · [远程控制实现技术方案](remote-control-design.md) · [消息提醒重设计方案](notifications-design.md) · [远程控制页语音能力方案](remote-voice-design.md) · 原型说明 [`design/bot-layer/README.md`](../design/bot-layer/README.md)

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
| 5 | **渐进增强 + 可关** | 所有 Bot 入口由设置开关控制；提供「启用 Bot 层」总开关，关闭后页面回到现有形态 |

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
| 设置弹窗 | `#displaySettingsModal` 分组：外观 / 显示与字号 / 首页 / 功能菜单 / 输入与智能 / 消息与提醒 / 连接；多端同步键 `EXECUTION_UI_SETTING_KEYS` | 在「首页」「功能菜单」组各加一行开关；新增「Bot」分组 |
| 历史会话整页 | `openSessionHistory()` 全屏浮层页 | 待办聚合 / 自动化 / Bot 设置等「整页」沿用同一模式 |
| 菜单浮层 | `cx-project-menu`（`openSidebarMenu`，`is-pinned` 固定右上角） | 功能菜单、Bot 会话 ⋯ 菜单直接复用该组件 |
| 模态与表单 | `cx-modal` / `cx-modal-card` / `cx-field` / `cx-seg` / `cx-switch` / `cx-select` / `cx-settings-row` | 创建 Bot、自动化向导、Bot 设置、渠道连接全部使用这些组件 |
| 图标 | `svgIcon(name)`（线性） | 新图标沿用同一风格与 `currentColor` |
| 顶栏菜单配置 | `topMenu` / `defaultTopMenu` / `displayMenu*` 复选框 | 新项加入 `TOP_MENU_ITEM_IDS` 与设置弹窗「功能菜单」组 |

### 2.3 深兼容的三个"不变"

1. **pane 模型不变**：仍然是 `home / list / detail`；Bot 会话走 `detail`，Bot 整页（待办/自动化/设置等）沿用现有「全屏浮层条目」机制（`trackOverlayOpen` 栈），不新增 pane 值。
2. **会话模型不变**：Bot 的 Home Chat / 多 Chat 是真实会话；`botId / chatKind` 只是会话的**附加元数据**（执行服务侧映射，不改 `bridge.db` 结构、不改 `overview` 既有字段含义）。**Bot 模式是 chat 模式的叠加层**（详见 §3.1）：开关只控制呈现与触发，不改会话数据归属。
3. **设置体系不变**：新开关写入现有 `execution-ui-settings.json`（`EXECUTION_UI_SETTING_KEYS` 增键），沿用 `PUT /api/execution/settings` + `settings-changed` 多端同步；沿用「无值回落默认」。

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
│ 设置弹窗 displaySettingsModal：首页组（+显示 Bot 区块）· 功能菜单组（+Bot/自动化）· Bot 组（总开关…）│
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
| Bot 读取普通会话内容 | ⚠️ 仅模型主动调用现有只读工具（`search_conversations` 全局搜索等）；「AI 记忆整理」只读 Bot 自己的会话历史 |

**开关边界（`botMode.enabled` 是「呈现 + 触发」门，不是数据开关）**

- **数据身份不变**：Bot 会话、`bot-sessions.json`、`bots/` 数据与 `bridge.db` 会话全部保留；重新开启即恢复全部行为。
- **开启**：首页 Bot 区块、侧栏 Bot 分组、功能菜单 Bot / 自动化、Bot 详情头（summary / Chat 切换）等渲染；调度器按计划 / 事件唤醒；Bot 通知类型生效；Bot 会话消息注入 reminder。
- **关闭**：以上 Bot 入口不渲染；侧栏 Bot 分组隐藏；调度器到点 skip（`skipped` run）、事件不唤醒；通知 feed 过滤 Bot 项；Bot 会话消息不注入 reminder（按普通会话处理）；`/api/execution/bots/*` 仍可访问供管理 / 重新开启。
- **侧栏归属（定案）**：Bot 会话**始终不进「项目与会话」分组**，只在侧栏「Bot」独立分组展示（位于「活跃会话」之后、「项目与会话」之前，Bot 模式开启时）；Bot 模式关闭时侧栏即现有结构，Bot 会话仍可通过历史会话 / 全局搜索打开（按普通会话展示）。详见 [端到端详细设计](bot-mode-e2e-design.md) §1.4。

## 4. 融合设计逐项

### 4.1 入口与导航

- **功能菜单**：`topMenuItems()` 在「历史会话」前追加两项（可配）：`{icon: 'sparkle', label: 'Bot'}` → 打开 Bot 列表（首页 Bot 区块锚点或 Bot 整页）、`{icon: 'clock', label: '自动化'}` → 自动化整页；`TOP_MENU_ITEM_IDS` 增 `'bot'`、`'automation'`，设置弹窗「功能菜单」组自动多两行（复用现有 `data-top-menu` 渲染）。
- **首页 Bot 区块**：`homeSections` 增 `showBots`（默认 true）。样式完全复用现有块组件：`cx-home-block` + `cx-home-block-title`（Bot）+ `cx-home-card` 卡片（小圆点 = Bot 状态；标题 = Bot 名；meta = SOUL 摘要或最近活动；右侧 `cx-home-card-chevron`；待处理徽标用现有 `cx-home-card-flags` 位）。待处理摘要条使用 `cx-home-card[data-kind="last"]`（accent wash 高亮样式），点击进待办页。
- **侧栏 Bot 分组**：放在 `.cx-active` 与「项目与会话」之间，沿用 `.cx-active` 的区块头与卡片语言（`侧栏区块标题 + 计数 + 行`）。行内容：头像（圆角方块字/emoji 形插画均可，沿用 Bot 头像）、名称、状态点（`cx-dot` `data-state`）、待办徽标、SOUL 一行。点击 → 打开该 Bot Home Chat（普通 `detail`）。
- **侧栏头部按钮组（与现有左边栏一致）**：保留「返回设备列表」（`shellDeviceList`，设备/手机图标）+「设置齿轮」（`sidebarDisplaySettings`）+ 手机抽屉的「✘ 关闭」（`closeList`，仅手机显示）；手机抽屉**满屏 100% 宽**（不留右侧空），底部留安全区。
- **降级**：`botsAvailable === false`（旧桥接 / 总开关关闭）时，以上所有入口与区块**不渲染**；现有侧栏与首页结构零变化。

### 4.2 Bot 会话 = 现有会话详情（pane='detail'）

| 现有详情元素 | Bot 会话的扩展 |
|---|---|
| topbar crumb | 父级 `项目名`（不变）；当前标题 = Chat 标题（Home Chat / 指定 Chat）；Bot 名作为 summary 卡首行（不塞进 crumb，避免窄屏挤出） |
| summary 概览卡 | 首行：`Bot 头像 + Bot 名 + 状态点`；右侧：`Chat 切换 ▾`（打开浮层：Home Chat + 其他 Chat + 新建 Chat）与 `⋯`（Bot 设置 / 渠道连接 / 暂停 Bot）；meta 行：`工作区 · 模型 · Chat 数`；统计/用量区按需沿用 |
| timeline 卡片 | 唤醒来源：居中小胶囊「定时 · Issue 巡检 · 今天 09:30」/「事件 · GitHub ci_failed」/「手动 · 你发起了…」；Bot 消息 = 普通助手消息；任务结果 = 普通工具卡（运行摘要 3 项统计复用现有工具卡头部的统计胶囊位） |
| 待回答 | **现有 `#askDock`**：标题「等待回答 · #75 修复方案」+ meta「待回答」+ 选项列表（复用现有 ask 选项样式）+ 底部提交；提交后 dock 消失、时间线追加 Bot 回复；支持现有最小化为胶囊 |
| 工具授权 | **现有 `#approvalDock`**：标题「需要授权 · 运行命令：npm test」+ 命令体 + 允许 / 拒绝；允许后 dock 消失、Bot 继续 |
| 同屏多个待办 | 与现有页面一致：一次只展示一个 dock（待回答优先；处理完自动切到下一个待授权），其余在待办页 / 通知里 |
| composer | 复用现有输入框与参数胶囊行（模式 / 模型 / 上下文 / 推理 / Fast、上下文圆环）；placeholder「给 <Bot 名> 发消息…」；麦克风（语音输入）与波形（语音对话）沿用现有按钮与开关；在 Bot 会话里发起的语音自动绑定该 Bot |
| 会话列表 | Bot 会话**始终不进「项目与会话」分组**（`renderSessions` 按 `bot-sessions` 映射过滤，不参与项目分组与排序）；只在侧栏「Bot」独立分组展示（Bot 模式开启时；位于「活跃会话」之后、「项目与会话」之前，沿用 `.cx-active` 样式）。Bot 模式关闭时 Bot 分组隐藏、侧栏即现有结构；Bot 会话仍可通过历史会话 / 全局搜索打开（按普通会话展示） |

> 关键语义：**Bot 会话的「待回答 / 授权」与普通会话完全同构**（就是现有 `ask_question` / `exec_approval` pending），所以 App 系统通知、页内提醒、AskQuestion 交互、工具授权交互不需要任何新链路——只需要在 pending 上带 `botId`、`botName` 供展示。

### 4.3 待办（Needs you）聚合页 — 现有「历史会话整页」模式

- **不新增常驻入口**：入口为首页 Bot 区块的待办摘要条（以及通知 feed 的既有 pending 列表）。待办页本身是一个全屏浮层条目（与历史会话整页同构：`trackOverlayOpen('botNeeds')` + 返回栈）。
- 页内：分段筛选（全部 / 等待回答 / 待授权 / 已完成）+ 卡片列表；「等待回答」卡片 = 问题 + 选项 + 提交（与 askDock 同组件）；「待授权」= 命令 + 允许/拒绝；「已完成」= 已处理项 + 「查看会话」跳转。
- 与通知的关系：**同一数据源**（pending + Bot 运行完成事件），通知只负责提醒，待办页负责集中处理；处理完待办即从通知中消失（现有回收机制）。

### 4.4 自动化（整页）

- 入口：功能菜单「自动化」（可配）。
- 列表页沿用「历史会话整页」样式：页面头（返回 + 标题 + 新建）→ 只读提示条（`cx-notice` 样式）→ 规则卡（复用 `cx-card` / 列表卡语言）：触发图标 + 名称 + 启用胶囊 + 触发描述 + 所属 Bot + 下次运行 / 监听中 + 最近运行 + 开关 + `⋯`（立即运行 / 编辑 / 删除）；页底「最近运行」列表（复用首页卡片语言）。
- 新建 / 编辑：整页向导（5 步，AI 协助不变），或桌面居中 `cx-modal` + 手机底部 sheet；步骤条、字段、选项全部复用 `cx-field` / `cx-seg` / `cx-pick` / `cx-btn`。

### 4.5 创建 Bot（AI 向导，整页）

- 入口：首页 Bot 区块「＋ 新建 Bot」、侧栏 Bot 分组「＋ 新建 Bot」、功能菜单「Bot」页内按钮。
- 4 步（描述需求 · AI 生成 → 基本资料 → 工作方式 → 完成 + AI 下一步）内容与现有原型一致；壳改为整页浮层；「不用 AI？手动选择模板」折叠保留；各步「AI 协助」标记沿用本设计的 AI 小件。
- 完成后的一键动作（创建建议自动化 / 去连接渠道 / 发第一条消息）落到既有目标页（自动化整页 / 渠道页 / Bot 会话 composer 预填）。

### 4.6 Bot 设置（整页）+ 渠道连接（设置子页）

- Bot 设置：从 Bot 会话 summary 的 `⋯` 或「设置 → Bot」进入；整页浮层：身份（名称 / 头像 / 暂停）、SOUL（+ AI 优化）、长期记忆（+ AI 整理）、工作方式（代码工作 / 提问位置）、默认（模型 / 工作区）、危险区（删除确认）。
- 渠道连接：整页或设置子页（与「命令与技能」「记忆卡」等现有 modal 同模式）：服务卡（已连接 / 未连接 + 身份说明 + 连接 / 断开）+ Connect 弹层。

### 4.7 语音入口（完全复用）

- 现有 `voiceButtons` 两个开关、顶栏功能菜单「语音对话」项、全屏语音面板（波形 / 转写 / 静音 / 设置 / 记录 / 挂断）全部不变。
- 唯一扩展：在 Bot 会话里发起的通话，`send_task` 的目标默认绑定该 Bot 的 Home Chat；`search_conversations` / `recall_text_messages` 天然覆盖 Bot 会话。语音面板标题显示「与 <Bot 名> 对话中」、副标「语音任务会发送到 <Bot 名> · Home Chat」。

### 4.8 设置弹窗（#displaySettingsModal）

| 分组 | 新增项 | 说明 |
|---|---|---|
| 首页（`data-group="home"`） | **显示 Bot 区块**（`showBots`，默认开） | 与「上次会话 / 活跃会话 / 活跃会话显示数量」同级开关；仅在 Bot 模式开启时生效 |
| 功能菜单（`data-group="topMenu"`） | **Bot**（`bot`）、**自动化**（`automation`） | 复用 `displayMenu*` 复选框渲染与 `topMenu` 同步；仅在 Bot 模式开启时出现 |
| **Bot 模式（新组 `data-group="bot"`）** | **Bot 模式**（`botMode.enabled`，**默认关闭**）、默认模型、默认工作区、**Bot 通知** 4 开关（`botNotify`：Bot 自动任务完成 / Bot 自动任务失败 / Bot 等待回答 / Bot 等待授权） | 总开关：**未开启时页面与现有 chat 模式版本完全一致**（无任何 Bot 入口）；开启后出现首页 Bot 区块、侧栏 Bot 分组、功能菜单 Bot / 自动化与 Bot 会话。Bot 通知 4 类型与 App 端通知偏好各自独立配置（App 存本地 `notifications.json`；Web 存 `botNotify` ui 设置，多端同步） |

**模式约定（chat 模式 / Bot 模式）**：现有版本即 **chat 模式**；**Bot 模式是新功能且默认关闭**。「Bot 模式」开关放在设置弹层的「Bot 模式」分组；关闭时不影响任何现有功能（首页、会话、输入卡、功能菜单、通知等行为不变）。设置弹层本身补齐现有全部配置项（外观 / 显示与字号 / 首页 / 功能菜单 / 输入与智能 / 消息与提醒 / 连接），新增配置与现有项同风格。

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

## 6. 设置、开关与降级

新增 ui settings 键（`control/execution-ui-settings.js` → `EXECUTION_UI_SETTING_KEYS`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `botMode` | `{ enabled: false }` | **Bot 模式**（名称已按产品口径从「启用 Bot 层」改为「Bot 模式」）；**默认关闭**——关闭时页面与现有 chat 模式完全一致；开启后才出现 Bot 入口与区块 |
| `botNotify` | `{ autoDone: true, autoFailed: true, ask: true, approval: true }` | **Bot 通知类型**（4 类：Bot 自动任务完成 / 自动任务失败 / 等待回答 / 等待授权）；控制 Web 页内提醒与浏览器通知中的 Bot 类型；App 端在本地 `notifications.json` 有对应的 4 个偏置项，两端各自独立配置（详见 [端到端详细设计](bot-mode-e2e-design.md) §5.11） |
| `homeSections.showBots` | `true` | 首页 Bot 区块（并入现有 `homeSections` 归一化；仅 Bot 模式开启时生效） |
| `topMenu` 增 `'bot'` / `'automation'` | 显示 | 并入现有 `topMenu` 归一化与设置弹窗渲染（仅 Bot 模式开启时出现） |

**降级矩阵**：

| 条件 | 行为 |
|---|---|
| **Bot 模式关闭（默认）** | 不渲染首页 Bot 区块、侧栏 Bot 分组、功能菜单 Bot / 自动化与 Bot 会话入口；**Bot 会话不进项目分组、侧栏即现有结构**（历史会话 / 全局搜索仍可打开，按普通会话展示）；调度器到点 skip（`skipped` run）、事件不唤醒；通知 feed 过滤 Bot 项；Bot 会话消息不注入 reminder（按普通会话处理）；`/api/execution/bots/*` 仍可访问（管理 / 重新开启）；数据全部保留，重新开启恢复；其它现有功能零变化 |
| 旧桥接（无 `bots` 数据字段 / 接口 404） | 同 Bot 模式关闭：不渲染任何 Bot 入口 |
| 无 Bot（0 个） | 首页 Bot 区块显示一行引导卡「用一句话描述，AI 帮你创建一个 Bot →」；侧栏 Bot 分组仅显示「＋ 新建 Bot」 |
| `homeSections.showBots=false` | 首页不显示 Bot 区块（入口仍在侧栏 / 功能菜单） |

## 7. 数据与接口兼容

- **现有接口只加字段**：
  - `GET /api/execution/overview`：顶层增 `bots`（摘要数组，可选）。旧字段原样不动，旧客户端忽略新字段。
  - `GET /api/execution/notifications`：`pending[]` / `events[]` 项增可选字段 `botId`、`botName`、`botAvatar`（仅 Bot 来源的项出现）；其余不变。
- **新增接口（全部挂现有 `/api/execution/*` 鉴权）**：`/api/execution/bots`（列表 / 创建 / 更新 / 删除）、`/bots/:id/chats`、`/bots/:id/automations`、`/bots/:id/runs`、`/bots/:id/asks`、`/hooks/:source`（事件入口）。详见 [Orca bot 与语音通话调研](orca-bot-vs-remote-voice.md) §7.8。
- **会话映射**：执行服务侧 `bot-sessions.json`（`sessionId ↔ botId / chatKind / chatTitle`），**不改 `bridge.db` schema**；`/api/execution/overview` 的会话项在映射命中时增 `botId`（可选字段）。
- **向后兼容**：所有新字段可缺省；前端一律「有则显示、无则退回现有形态」。

## 8. 手机端适配

- 沿用现有移动端形态：侧栏抽屉（☰ 打开，**满屏 100% 宽**，头部含设备列表 / 设置 / ✘ 关闭）、整页浮层带返回（复用 `trackOverlayOpen` 返回栈）、底部 sheet / 居中 dialog。
- 首页 Bot 区块：单列 `cx-home-card`（与上次/活跃会话同宽同卡）；待办摘要条置区块首。
- Bot 会话：summary 卡首行自适应（窄屏时 Chat 切换按钮收进 `⋯`）；dock 与 composer 沿用现有底部布局（不再出现自定义底部 Tab）。
- 所有新增触控目标 ≥ 现有移动端标准（36–42px）。

## 9. 分期实施与验收

| 期 | 范围 | 验收 |
|---|---|---|
| **Phase 0** | 首页 Bot 区块 + 侧栏 Bot 分组 + 功能菜单 Bot 项 + Bot 会话（summary 卡 + Chat 切换 + 复用 askDock/approvalDock）+ 设置弹窗「首页 / 功能菜单」新增开关 | 无 Bot 数据时与现页面像素级一致；有 Bot 时：首页区块 → Bot 会话 → 用现有 askDock 回答 → 通知与列表状态一致；关闭总开关恢复现状 |
| **Phase 1** | 待办整页（入口：首页待办卡）+ 自动化整页（功能菜单）+ 自动化 5 步向导 + 通知 `botId` 字段 | 自动化规则列表/开关/立即运行；运行完成后首页最近活动与通知联动 |
| **Phase 2** | 创建 Bot AI 向导（整页）+ 渠道连接页 + 分发到 App 端（无需 App 改动，WebView 复用） | AI 生成 → 创建 → 一键建自动化 / 去连接 / 预填第一条消息 |
| **Phase 3** | Bot 设置整页（SOUL AI 优化 / 记忆 AI 整理 / 工作方式）+ 语音绑定 Bot + 多 Bot | 语音在 Bot 会话发起后 `send_task` 落到该 Bot Home Chat |

**兼容性验收清单**（每期必须通过）：
1. 旧桥接 / 无 Bot / 总开关关闭：首页、侧栏、功能菜单、设置弹窗与现版本对照无差异；
2. `homeSections`、`topMenu` 旧值（不含新字段）归一化后行为不变；
3. `/api/execution/notifications` 旧客户端解析不报错（新字段可缺省）；
4. 现有暗色主题下新增组件颜色只来自 `--cx-*`；
5. 移动端返回栈：整页浮层返回 → 上一级；Bot 会话返回 → 首页 / 列表。

## 10. 风险与约束

- **会话列表排序/分组**：Bot 会话混入项目分组会打乱现有排序 → 实施时仅做「Bot 分组优先 + 其余保持原排序」的增量排序，失败则退回纯排序并仅显示徽标。
- **dock 同时存在多个 pending**：现有页面假设单会话单 pending；Bot 一次可能产生多个（提问 + 授权）→ 按顺序展示（待回答优先），其余保留在待办页，避免打破现有 dock 语义。
- **整页浮层栈**：Bot 整页需接入现有 overlay 栈与系统返回手势，防止与现有历史会话/工作区返回逻辑冲突。
- **设置键数量**：新增键控制在 3 个以内（`botLayer` + 既有结构内字段），避免设置同步体积与迁移成本膨胀。

## 11. 原型场景对照

静态原型 `design/bot-layer/index.html`（手机：`https://tunnel-test.230350.xyz/?bare=1`）已按本设计改造为「远程控制页外壳 + Bot 层」：

| 预览工具条场景 | 原型中的形态 | 对应落地 |
|---|---|---|
| Bot 首页 | 现有 `homeView`（hero + 上次/活跃会话）+ **Bot 区块**；侧栏含活跃会话、**Bot 分组**、项目与会话；顶栏含功能菜单 | 4.1 |
| Bot 会话 | 现有 `detail` 形态：summary 卡（Bot 名/状态/Chat 切换/⋯）+ timeline + **底部 askDock / approvalDock** + composer（参数胶囊 + 麦克风） | 4.2 |
| 待办 | 整页浮层（返回 + 分段筛选 + 卡片） | 4.3 |
| 自动化 | 整页浮层（规则卡 + 最近运行） | 4.4 |
| 新建自动化 | 整页 5 步向导（AI 协助） | 4.4 |
| 创建 Bot | 整页 4 步向导（AI 协助 + AI 下一步） | 4.5 |
| 渠道连接 | 整页（服务卡 + Connect 弹层） | 4.6 |
| Bot 设置 | 整页（身份 / SOUL / 记忆 / 工作方式 / 默认 / 危险区） | 4.6 |
| 语音入口 | 现有语音面板 + 「与 <Bot> 对话中 · 发送到 Home Chat」 | 4.7 |
| 功能菜单 ⋯ / 设置弹窗 | 原型内可点：功能菜单（Bot / 自动化 / 设置…）；设置弹窗（首页 · 功能菜单 · Bot 分组开关，实时生效，可关闭总开关验证降级） | 4.1 / 4.8 / 6 |
