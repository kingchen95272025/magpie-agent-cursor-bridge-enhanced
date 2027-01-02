# Orca bot 与 Cursor 语音通话调研：功能对照与复刻可行性方案

> 状态：**调研与方案（2027-01-01）**，未立项、未实施。本文为产品与架构层面的调研结论与分期方案，不含代码改动。
> 相关文档：[远程控制页语音能力](../remote-voice-design.md) · [远程控制实现技术方案](../remote-control-design.md) · [消息提醒（系统通知）重设计方案](../notifications-design.md) · [实况通知调研与方案](../live-notifications-design.md) · [三个项目关系说明](../project-layers.md) · 返回 [文档中心](../README.md)

## 目录

1. [结论摘要](#1-结论摘要)
2. [Orca bot 是什么](#2-orca-bot-是什么)
3. [Orca bot 详细功能清单](#3-orca-bot-详细功能清单)
4. [Cursor 语音通话（当前项目已复刻）详细功能](#4-cursor-语音通话当前项目已复刻详细功能)
5. [语音通话 vs bot：是不是同一个东西](#5-语音通话-vs-bot是不是同一个东西)
6. [复刻可行性与能力矩阵](#6-复刻可行性与能力矩阵)
7. [推荐方案：执行服务之上的 Bot 层](#7-推荐方案执行服务之上的-bot-层)
8. [分期路线 Phase 0–3](#8-分期路线-phase-03)
9. [安全红线与风险边界](#9-安全红线与风险边界)
10. [附录：调研证据与命令](#10-附录调研证据与命令)

## 1. 结论摘要

- **Orca bot 是 Orca 应用里的一等公民「常驻智能体」**：有身份（`SOUL.md`）、记忆（`MEMORY.md`）、家目录（`~/.orca/bots/<folder>/`）、Home Chat + 多个 Chat、多渠道连接器（Slack / GitHub / Linear / 飞书 / Telegram / Discord / Teams / Google / webhook / MCP）、MCP 工具、定时与事件自动化（automations）、待办与提问（asks / items / Needs you）、结果回投（回 thread / issue / DM）与 bot 间协作编排（orchestration）。它的本质是把「一次 agent 会话」升级为「跨渠道、可被唤醒、有记忆人格、有待办与协作的常驻员工」。
- **当前项目的语音通话不是 bot，只是 bot 的一个能力切片**：它具备「语音入口 + 工具循环 + 会话委托闭环」——8 个语音工具（`send_task` / `recall_text_messages` / `search_conversations` / `peek_changes` / `peek_runs` / `peek_agents` / `stay_silent` / `end_the_call`），其中 `send_task` 在没有会话但有工作区时会新建会话并把任务发进去。但它**没有**常驻身份与记忆、多 Chat 归属、主动触发、外部渠道、待办状态机、工具扩展（MCP）与协作编排；它是同步、人驱动、单会话上下文的交互形态。
- **复刻结论**：
  - 「核心产品能力」（Bot 身份/记忆 + 多 Chat + 定时/事件唤醒 + 待办/提问 + 结果回投 + 通知）**高保真复刻可行**——当前项目的执行服务 + Agent Host + 远程控制页 + 通知/审批/AskQuestion + Cloudflare 隧道 + App 已构成约 70% 的底座；
  - 1:1「完美复刻」**不可行也不合理**：Orca bot 运行在闭源 runtime 上，渠道事件经 Orca Cloud 中继，连接器依赖各自的 OAuth 应用与审核，多机配对、团队分享、群组等依赖 Orca 账号体系，且全量复刻会稀释「Cursor 桥接 + 远程控制」的主线；
  - 推荐路线：**Bot 核心等价复刻 + 渠道按需择一**，按 Phase 0–3 分期落地（见第 8 节）。
- **差异化机会**：本次调研未在 Orca 中找到实时语音/音频模块（`app.asar` 的 shared 层无 voice/audio 模块）——当前项目的语音能力（Voice Input + Voice Chat）恰好可以成为 bot 的「语音入口」，是 Orca bot 没有的形态。

## 2. Orca bot 是什么

### 2.1 定义与定位

Orca 的首个 bot 只能通过应用界面（New Bot 对话框）创建；`orca bot create --offer` 要求调用方本身就是 bot（非 bot chat 会报 "Run this from a bot's chat."）。bot 注册表在 Orca runtime 的 store 里，`~/.orca/bots/<folder>/` 文件夹存在不代表已注册——判断以 `orca bot list` 为准。

`orca bot list` 本机输出样例：

```text
"bot:产品研发助理" (claude, paused)  id address: bot:0b9d961d-23be-4d3b-b5db-a51d03441834
  For: "我是产品研发助理：以「20 年经验产品经理 + 全栈工程师」的双重角色，按《AI 代理全局行为规范》…"
  Linked: nothing (whether each app is installed there is unknown)
  Chats: 1 (Home; list them with: orca bot chats --bot "产品研发助理")
```

`For:` 是 `SOUL.md` 第一段正文的摘要（`bot-soul.js` 的 `soulDescription`，上限 120 字符）；`Linked:` 列出已连接的渠道；`Chats:` 列出 Home Chat 与其余会话数。

bot 目录（本机 `~/.orca/bots/bot/`，以 issue 值班 bot 为例）：

```text
AGENTS.md  CLAUDE.md  MEMORY.md  SOUL.md  bot.json
automation/prompt.md          # 自动化提示词（每次被唤醒时执行）
memory/issues/*.md            # 长期记忆（按主题分文件）
reference/issue-playbook.md   # 作业手册
scripts/issue-sweep.mjs       # 自备脚本
state/issues.json             # 状态记录
repo/                         # bot 自己的仓库克隆
```

### 2.2 八层能力结构

| 层 | 内容 | 为什么要有这一层 |
|---|---|---|
| **身份层** | `SOUL.md`（职责、说话方式、禁区）、`AGENTS.md`/`CLAUDE.md`、`bot.json`（名称、头像、默认 agent/模型/推理强度、成员）；可 `paused` 暂停 | 让 agent 变成「有名字、有职责、有边界」的角色，而非一次性会话 |
| **记忆层** | `MEMORY.md` + `memory/` 目录（长期记忆，自维护）、`state/`（状态记录）、`reference/`（作业手册） | 跨会话、跨唤醒保持经验与状态 |
| **会话层（Chats）** | 每个 bot 有 **Home Chat**（默认主会话/收件箱）+ 多个 Chat；每个 Chat 是一个独立 agent 会话（agent 可为 claude / codex 等）；可关闭、可重开；有群组成员席位（`bot-group-member-*`） | 把「一个 bot」和「一次对话」解耦：一个同事可同时开多个工作现场 |
| **触发层（唤醒）** | ① 人：owner 在 chat 里发消息；Slack/飞书/Telegram 里 @ 它或私聊<br>② **Automations**：定时（rrule）、一次性提醒（`--once --by`）、**事件规则**（见 3.3）<br>③ 协作消息（orchestration）：其他 bot/worker 发来的 handoff / question<br>④ 回答 ask：向 owner 提问后，回答回来唤醒 | 让 bot **不用人守着**：事件来了就干活——bot 与「聊天助手」的本质分水岭 |
| **连接器层（Connectors）** | Slack、GitHub、Linear、飞书/Lark、Telegram、Discord、Teams、Google（Gmail + Calendar + Docs/Drive）、Composio、webhook、MCP Apps；`orca bot connectors --offer` 发 Connect 卡片让 owner 一键登录；部分走 Orca Cloud 中继 | 让 bot 出现在人日常工作的渠道里，并把结果**回投到来源** |
| **工具层** | bot 自己的 MCP servers（`orca bot tools add/rm/connect`）+ 继承 Claude Code / Codex 的 MCP + skills + 各连接器对应的 CLI（`gh`、`orca linear`、`orca slack`、`lark` / `gmail` / `calendar` 等命令） | 扩展行动能力（读写外部系统） |
| **待办/结果层** | `asks`（向 owner 的提问，状态：pending / answered-delivered / answered / answered-not-delivered / cancelled:<cause>）、`items`（工作项：Needs you、等待、snooze、评论、关联）、`orca bot reply`（回 thread/issue/PR，支持 `--choice` 按钮、`--file` 附件、`--note` inline review）、通知三类（needsPermission / taskComplete / couldNotFinish） | 把「机器人说的话」变成**可追踪、可批复、可回收**的待办闭环 |
| **协作/生态层** | orchestration（bot 间 handoff/question 消息总线）、worker agents（`code-work: self/workers`——自己写代码或派 worker 到 worktree）、群组房间（mention、turn 链）、bot 分享（package 给同事、团队共享）、跨电脑配对、`orca bot import`（从 OpenClaw/Hermes/OpenBot 迁移）、bot 模板 | 从「一个 bot」扩展到「一支 bot 队伍」 |

### 2.3 唤醒它的四类来源

```text
人（owner / 群成员）
  ├─ bot chat 里发消息（Home Chat 或指定 chat）
  ├─ Slack / 飞书 / Telegram 群里 @ 它或私聊它
  └─ 回答它提出的 ask / 点 Slack 回复按钮
自动化（automations）
  ├─ 定时：cron / rrule（--trigger）
  ├─ 一次性提醒：--once --by <ISO 时间>
  └─ 事件规则：--on '<source.event 过滤条件>'（GitHub / Slack / Linear / 飞书 / Telegram / Gmail / Calendar / webhook）
协作（orchestration）
  └─ 其他 bot / worker 发来的 handoff（交接任务）或 question（请求输入），结果以 mail 回到发起方并唤醒它
```

## 3. Orca bot 详细功能清单

### 3.1 身份、记忆与家目录

- `SOUL.md`：职责、说话方式、禁区；`orca bot list` 的 `For:` 取自它；
- `MEMORY.md` + `memory/`：长期记忆，bot 可自行整理（`bot-tidy-up`、记忆历史、记忆归档）；
- `reference/`：作业手册；`automation/prompt.md`：自动化提示词；
- `state/`：状态记录；`repository/`：bot 自己的仓库克隆（不碰 owner 工作区）；
- `bot.json`：id、name、agent、avatar、members、skillProjects（最多 20 个）等；
- 可暂停（`paused`）；bot 模板（`orca bot create --template pr-review|release|support…`）可预填名称、purpose、watches、does、reports。

### 3.2 会话（Chats）

- 每个 bot 有 **Home Chat**（默认收件箱/主会话）；`orca bot chats` 列出 chat id、标题、最后活动、最后被问与回答；
- `orca bot chats close` 关闭 chat（历史保留、可重开）；`orca bot chats open` 在标签栏打开；
- 从群组成员 chat（`bot-group-member-...`）向同群其他 bot 发消息；
- 自动化可指定 `--runs-in chat:<id>` 在某个 chat 里按计划运行；
- 已关闭的 chat 不收 mail；`--all` 可查看。

### 3.3 自动化（Automations）与触发源

命令：`orca automations list / show / create / watch-pr / edit / trigger-options / remove / run / cancel-run / runs`。

创建参数（`orca automations create --help` 摘要）：

- `--bot <name>`、`--name`、`--prompt`（被唤醒时执行的提示词）、`--item <n>`（关联工作项）；
- 定时：`--trigger`（rrule）；一次性：`--once --by <ISO>`（例如「10 分钟后」；无 `--by` 时事件或 7 天后唤醒）；
- 事件：`--on '<rule>'`（可组合过滤：`in=`、`subject=`、`contains=`、`from=`、`except=`、`on=mine`、`label=`、`run=`、`project=`、`account=`、`calendar=`、`before=` 等）；
- 结果去向：`--results-to thread`（默认，事件触发时回事件 thread）/ chat；
- 其他：`--precheck`、`--extra-agent-args`、`--workflow-run`。

事件源（`orca automations trigger-options` 实测清单）：

| 来源 | 事件 |
|---|---|
| Slack | `slack.mentioned`、`slack.message`、`slack.reaction` |
| GitHub | `github.issue_opened`、`pr_opened`、`pr_pushed`、`pr_merged`、`comment`、`review_comment`、`review`、`mentioned`、`review_requested`、`assigned`、`ci_failed`、`ci_passed`、`ci_finished`、`pr_conflicted`、`pr_closed`、`pr_ready`、`labeled`、`issue_closed`、`deploy_finished`、`security_alert`、`workflow_finished` |
| Linear | `linear.assigned`、`linear.mentioned`、`linear.issue_created`、`linear.issue_moved` |
| 飞书 / Lark | `lark.message` |
| Telegram | `telegram.message` |
| Gmail | `gmail.new_email`（约每分钟检查） |
| Google Calendar | `calendar.starting_soon`（`before=<分钟>`，默认 10，上限 1440） |
| webhook | `webhook.call` |

另有专用等待：`orca automations watch-pr`（等 PR 的下一步）、`github.workflow_finished run=<run 链接>`（等指定的 Actions 运行完成）。

运行语义：一次运行拿到 prompt + 事件（来源、类型、时间、链接、引用文本）；带 `--results-to thread` 时用 `orca bot reply` 回到事件 thread。`orca automations runs` 可查运行历史。

### 3.4 连接器（Connectors）

`orca bot connectors [--offer slack|linear|github|google|webhook]`：

- 列出每个服务的连接状态、bot 所在工作区（automation 的 `in=` 引用来源）；
- GitHub 与 Linear 以 owner 身份（`gh`、`orca linear`）；Slack 以 bot 自己（`orca slack`）；
- `--offer` 在 chat 里发 Connect 卡片，让 owner 一键登录；未登录时给出「Sign in」指引；
- 支持 Slack（多工作区，最多 8 个 connector workspace）、Linear 多工作区、GitHub app、Discord（最多 7 个服务器）、Teams、Telegram（多 bot）、飞书/Lark（多 app，feishu/lark 区域）、Google（Gmail + Calendar + Docs/Drive）、Composio、webhook、MCP Apps；
- Google 有独立的多步配置向导（`orca bot google-setup show/start/step/need-user/set/answer/done/fail`）。

### 3.5 MCP 工具

- `orca bot tools`：列出 bot 自己的 MCP servers 与继承自 Claude Code / Codex 的 MCP；
- `orca bot tools add`（URL 或启动命令）、`rm`、`connect`（浏览器登录）；
- 连接器与工具是两套：connector 面向「渠道与工作对象」（Slack/Linear/GitHub/Google…），tools 面向「MCP 能力扩展」。

### 3.6 待办、提问与回复（asks / items / reply / post）

- `orca bot asks`：列出 bot 的 asks 及交付状态（pending / answered-delivered / answered / answered-not-delivered / cancelled:<cause>）；是「向 owner 提问，等回答后继续」的机制；
- `orca bot item …`：工作项（items）——`Needs you` 待办、等待（waiting）、snooze、评论（含附件、文件、提问 ID）、关联（links）、reassign、prune、状态记录；
- `orca bot reply`：作为 bot 回答唤醒本次运行的 issue / PR / thread：
  - `--text` / `--text-file`（多行文本用文件，避免 heredoc 挂起）；
  - `--note <path:line:text>`：PR 上发布 inline review note（最多 30 个）；`--text` 作为 review；
  - `--file`：附件（最多 10 个，Slack/飞书/Telegram/iMessage）；
  - `--choice <label>`：Slack 消息下加按钮（最多 10 个、每个 ≤75 字符），点击后以该 label 作为下一条消息回到 thread；
  - `--card-file`：Slack 卡片（fields、table、charts、image、links）；
  - `--react`：以表情回应（如 👍）；`--leave-thread`：不再被该 thread 唤醒（直到被 @）；
- `orca bot post --to owner`：向 owner 的配对飞书 / Telegram / iMessage 私聊发消息。

### 3.7 工作方式设置（`orca bot set`）

| 选项 | 取值 | 含义 |
|---|---|---|
| `--agent` / `--model` / `--effort` | 如 claude / codex、模型 id、reasoning effort | bot 的默认 agent、模型、推理强度（未来 chat 与 automation 生效） |
| `--code-work` | `self` / `workers` | 仓库代码工作由 bot 自己做，还是派 worker agents |
| `--questions` | `chat` / `needs-you` | 向 owner 提问只在 chat 里，还是同时进 items 的 Needs you 待办追踪 |
| `--all-bots` | — | owner 专属：对所有 bot 设置 |

### 3.8 协作（orchestration / 群组 / worker / 分享 / 导入）

- **orchestration 消息**：`orca orchestration send --to bot:<name> --type handoff|question --subject '<…>' --body '<…>'`；handoff = 把工作交给它（答案出现在它自己的 Chat）；question = 请它给输入（答案以 mail 回到发起方并唤醒发起方）；`orca orchestration reply --id <msg>` 回复；跨电脑 bot 用 `--on <server>`；
- **worker agents**：bot 可派 worker（worktree 级）；orchestration 也有 worker 视角（start / settle / release / terminal 等）；
- **群组**：bot 房间（`bot-group`）、成员席位、@mention 分段、turn 链与接管（takeover）、群组 journal；
- **分享**：bot package 分享给同事（分享前做文本扫描、敏感内容处理）、团队共享（team shares）、shared-with-me；
- **导入**：`orca bot import sources|read|plan|done`——从 OpenClaw、Hermes、OpenBot 读取并行导入（读文件时过滤疑似密钥）。

### 3.9 模板（典型用途）

`orca bot create --template <id>` 内置模板（类别：coding、support、releases、operations-personal、planning），每个模板给出 watches / does / reports / connectors / schedules（rrule）/ events / skills / example：

| 模板 | 作用 | 触发 |
|---|---|---|
| `pr-review` | 审查等待你 review 的 PR，列出风险与缺失测试（file:line）；未获允许不评论 GitHub | GitHub `review_requested` |
| `bug-investigation` | 在新工作区复现 bug、找根因、提修复方案；你同意才修 | Linear `assigned` |
| `dependency-updates` | 检查过期与有漏洞的依赖，按组提 PR | 定时（周一 9 点） |
| `support`（Support triage） | 列出 Slack 里没人回答的问题并标注是否已有 issue | 工作日每 2 小时 |
| `feedback`（Feedback digest） | 把上月反馈归成主题（数量 + 引用 + 关联 issue） | 定时（周一 9 点） |
| `bug-intake` 等 | 更多 support / release / planning 模板 | 混合 |

### 3.10 CLI 命令清单（`orca bot --help` 实测）

`create`、`list`、`set`、`chats`（`chats close` / `chats open`）、`asks`、`reply`、`connectors`、`import`（`sources` / `read` / `plan` / `done`）、`tools`（`add` / `rm` / `connect`）、`post`、`google-setup`（`show` / `start` / `step` / `need-user` / `set` / `answer` / `done` / `fail`）、`composio`（`setup` / `events`）。

## 4. Cursor 语音通话（当前项目已复刻）详细功能

当前项目（0.3.71 起，见 [remote-voice-design.md](../remote-voice-design.md)）对标的是 **Cursor / Grok Build 桌面端的语音能力**，两条独立通道：

| 能力 | 通道与实现 | 当前项目实现要点 |
|---|---|---|
| **Voice Input（听写）** | Cursor 后端 `aiserver.v1.AiService/StreamStt`（Connect bidi over h2c，`KIND_FINAL`） | 流式 STT：`/voice/stt/start` → `/voice/stt/audio`（12 kHz PCM16 分块、服务端重排）→ `/voice/stt/stop`（合并尾包）；录音中实时预览中间文本，停止瞬间秒填输入框、最终结果到达后原位替换 |
| **Voice Chat（实时语音对话）** | `MintRealtimeVoiceSecret` → xAI Realtime WS（`grok-voice-3.0`，子协议 `xai-client-secret.<clientSecret>`，OpenAI Realtime 兼容事件流） | 服务端中继：start / audio（有序流水线、按 RTT 自适应批大小）/ events（SSE）/ cancel-response / stop；DoH 解析 `api.x.ai` + IP/SNI 直连；默认 G.711 μ-law 8 kHz 省流（约 8 KB/s），可切 High 24k |

### 4.1 语音工具集（8 个，对齐 Cursor 默认会话计划）

| 工具 | 作用 |
|---|---|
| `send_task` | 把用户任务发送到当前编程会话执行；**没有会话但有工作区时自动新建会话**（`voiceSendTask` → `control.createSession` + `sendUserMessage(voiceCall:true)` + 自动标题） |
| `recall_text_messages` | 读取当前会话的书面聊天记录（从旧到新） |
| `search_conversations` | 搜索当前会话与历史会话的消息（含更早的通话记录，最多 6 条命中） |
| `peek_changes` | 只读查看当前工作区未提交变更（文件列表、+/- 行数、diff 片段） |
| `peek_runs` | 只读查看当前会话最近的命令与测试运行 + PR CI 检查状态 |
| `peek_agents` | 只读查看当前项目的协作代理（子代理）、活跃会话、PR 与跟踪任务状态 |
| `stay_silent` | 本轮不说话（刚收到进展、无新信息时） |
| `end_the_call` | 挂断并结束通话（用户明确道别时） |

任务完成后以 `work_landed` 进展把最终答复推给实时模型播报。

### 4.2 会话联动与引擎状态机

- `send_task` → `sendUserMessage(voiceCall:true)`（`sentByVoiceCall`）；
- 引擎（`cursor-byok-enhanced`）M1–M3 复刻 Cursor 语音状态机：voice proto 字段（`sent_by_voice_call`、`during_voice_call`、`inherits_voice_call`、`voice_call_notes`、`voice_call_utterances`、`voice_call_pending_answer`、`voice_call_time_task_ids` 等）、`send_to_call` 工具、语音 system reminder、`voiceCallUtterance` 话语事件（SEND / TERMINAL）、turn 结束 `closeVoiceCallAnswer`、`inherits_voice_call` 继承判定。

### 4.3 体验与配置

- 29 音色、Speed 0.75x–2x、Language Auto-detect + 28 语言、Microphone 设备枚举（localStorage `cx-voice-prefs-v1`，通话中实时生效）；
- Quality：Standard 8k（G.711 μ-law）/ High 24k PCM（`callConfigure` 重发 `session.update`）；
- 全屏 / 半屏通话面板：计时、28 根实时波形（user/assistant 着色）、状态文字（聆听中/思考中/说话中/已静音）、麦克风 / 设置 / 记录 / 挂断；
- 语音记录：实时转写气泡 + 历史记录列表/详情（localStorage `cx-voice-records-v1`，保留 30 条）；
- 打断：点波形 `interruptVoiceCall`（`response.cancel` + 清空播放队列）。

### 4.4 语音输入与入口

- 输入框左侧麦克风按钮、顶栏右上角波形按钮（各自独立开关，设置页「语音按钮」默认都不显示）；
- 语音输入状态条：preparing → listening（计时 + 电平波形）→ transcribing；长按输入框同样触发；
- 非安全上下文（局域网 HTTP）不可用提示；引擎未连接/凭据不可用禁用并提示。

### 4.5 Cursor 语音通话的定位（结论）

Cursor 语音通话 = 「当前会话」的一种**输入输出形态**（语音代替打字和看屏），背后仍是同一个编程会话的 agent。Cursor 并没有把它做成人设/常驻员工——它不跨渠道、不能被定时/事件唤醒，也没有记忆与待办。

## 5. 语音通话 vs bot：是不是同一个东西

### 5.1 判定标准与对照

| 维度 | 当前语音通话 | Orca bot |
|---|---|---|
| 身份 / 人格 | ❌ 每次通话只有场景 instructions（会话标题、工作区），挂断即结束 | ✅ `SOUL.md` 常驻人设与禁区 |
| 记忆 | ❌ 无长期记忆（历史靠 `search_conversations` 搜索） | ✅ `MEMORY.md` + `memory/` |
| 主动性 | ❌ 纯人驱动（按下波形按钮才开始） | ✅ 定时 / 事件 / 渠道 / 协作唤醒 |
| 多会话归属 | ⚠️ 绑定「当前会话」或临时新建，没有「我的家」 | ✅ Home Chat + 多 Chat |
| 渠道 | ❌ 仅远程控制页一个入口 | ✅ Slack/GitHub/Linear/飞书/Telegram/邮件/日历/webhook… |
| 待办闭环 | ❌ 语音里没有 ask→回答→再唤醒（但项目已有 AskQuestion 挂起 + 通知 feed 可复用） | ✅ asks / items / Needs you |
| 工具扩展 | ❌ 固定 8 个工具 | ✅ MCP servers + skills + 连接器 CLI |
| 协作编排 | ❌ 无 | ✅ handoff/question、worker、群组、分享 |
| 结果投递 | ⚠️ 只能语音播报 | ✅ 回 thread / issue / DM / chat |

### 5.2 「语音能创建会话完成任务」的准确含义

`control/execution-server.js` 的 `voiceSendTask(sessionId, request, workspace)`：

1. 有 `sessionId` → 直接 `sendUserMessage`（`voiceCall: true`）写入当前会话；
2. 没有 `sessionId` 但有 `workspace` → `control.createSession({workspace})` 新建会话 → 发送 → 自动标题 + IDE 同步。

也就是说「创建会话」只是 `send_task` 的一个分支：它是**一次委托闭环**（说一句 → 开会话 → 跑任务 → 播报结果），不是常驻实体。任务结束后这个会话留在历史里，但没有任何机制让它「再被唤醒」。

### 5.3 结论

**语音通话不是 bot，是 bot 能力集合里的一块**：语音入口（人怎么跟它说话）+ 工具循环（它能查什么/做什么）+ 会话委托（它能派活并拿到结果）。用建筑比喻：语音通话是这栋楼的一间「接待大厅」——体验好、直达任务；bot 是整栋楼的「员工体系」——身份、排班、收件箱、跨部门协作。Orca 的能力面里没有实时语音入口，所以这恰好是当前项目的差异化，而不是需要补齐的缺口。

## 6. 复刻可行性与能力矩阵

### 6.1 两种「复刻」的区别

| 口径 | 含义 | 结论 |
|---|---|---|
| **核心能力等价复刻** | Bot 的产品本质：身份/记忆 + 多 Chat + 定时/事件唤醒 + 待办/提问 + 结果回投 + 通知，配合当前项目已有的语音入口 | ✅ **高可行**（本方案目标） |
| **1:1 完美复刻** | 连同 Orca 的闭源 runtime、Orca Cloud 渠道中继、全量 connector 生态、多机配对、团队分享、群组、导入一并搬运 | ❌ **不可行也不合理**：工程量、OAuth 审核、合规成本远超价值，且稀释「Cursor 桥接 + 远程控制」主线 |

理由（结构层面）：Orca bot 的运行时是闭源的（`app.asar` 中 bots 相关模块上百个，核心 packed chunk 约 1.3 MB），渠道事件经 Orca Cloud 中继，连接器依赖各平台 App 审核与账号体系，worker 编排与 Orca 工作区/worktree 体系耦合。我们复刻的是**产品能力**，不依赖其内部协议，因此不受其闭源限制，但也没必要照抄其平台化部分。

### 6.2 能力矩阵

| Orca bot 能力 | 当前项目现状 | 复刻结论 | 说明 |
|---|---|---|---|
| SOUL / 记忆 / 家目录 | 无；但有 Cursor Rules、记忆卡（0.3.91）、沉淀 Rule/命令 | ✅ 高可行 | Bot 家目录 `~/.config/magpie-cursor-bridge/bots/<id>/`；首轮注入或 rules 作用域 |
| 多 Chat / Home Chat | 会话体系完整（创建、历史、搜索、重命名、钉住、分组） | ✅ 高可行 | 会话元数据打 botId / chatKind；侧栏加 Bot 分组 |
| 定时自动化（cron / once） | 无常驻调度器（执行服务已常驻） | ✅ 高可行 | 加轻量持久化调度器 + 运行记录 |
| 事件触发 | 无 webhook；已有 GitHub issue 读取、Cloudflare 固定域名隧道 | ⚠️ 部分可行 | GitHub 轮询或隧道 webhook 先做；IM 渠道逐个自建 |
| 连接器全量（Slack / GitHub / Linear / 飞书 / Telegram / Gmail / Calendar / Composio…） | 无 | ⚠️ 不建议全量 | 只做 1–2 个（GitHub 优先；Telegram / 飞书机器人接入成本最低） |
| asks / items / Needs you | AskQuestion 挂起 + 工具审批 + 通知 feed（pending/events/active）+ App 系统通知 + 实况通知 | ✅ 中高可行 | 把 pending 统一成「待办中心」，复用现有链路 |
| MCP 工具 | Cursor 原生支持 MCP；远程页可展示命令/技能 | ✅ 可行 | 工具管理 UI 可后置 |
| orchestration / worker / 群组 / 分享 / 导入 | 有 Task 子代理；无多 bot 消息总线 | ⚠️ 只做简化版 | 用子代理等价替代 worker；完整协作不建议 |
| 实时语音入口 | ✅ **已有**（Voice Input + Voice Chat + 8 工具 + `work_landed`） | ✅ 差异化优势 | 可升级为「对某个 bot 说话」的入口 |

### 6.3 当前项目可直接复用的底座清单

| 底座 | 现状（位置/接口） | 可支撑的 bot 能力 |
|---|---|---|
| Agent Host 控制 | `control/agent-host.js`：`rpcCall` / `openConnectStream` / `createAgentHostControl`（`createSession`、`sendUserMessage`、`listSessions`、watch 系列） | 会话创建、发消息、进度观察 |
| 会话与历史 | `bridge.db` 只读、会话列表、全局搜索 `GET /api/execution/search`、AI 标题、消息队列、停止 | Bot 多 Chat、历史、搜索 |
| 待办与审批 | AskQuestion 挂起、exec approval 工具授权、`GET /api/execution/notifications`（`pending[]` / `events[]` / `active[]`） | asks / Needs you / 通知 |
| 系统通知 | App 端四类通知（done / failed / approval / question）+ 实况通知（`active[]` 快照 + livenotify 插件，0.3.85 / App 0.2.5） | 唤醒结果回投、待办提醒 |
| 语音 | Voice Input + Voice Chat（8 工具、`work_landed`、29 音色 / 28 语言 / 8k-24k） | Bot 的语音入口 |
| 公网入口 | Cloudflare 快速隧道 / 固定域名（`tunnel-*`）+ 现有 Host/Origin 白名单与鉴权 | webhook 事件接收、渠道回调 |
| GitHub | `GET /api/execution/git/issues|issue`、GitHub Issue → 会话（0.3.90） | GitHub 事件源、结果回投 |
| 命令与规则 | `GET /api/execution/commands`、`POST /api/execution/cursor/save|delete`、记忆卡、复盘、项目指南、`lib/ai-assist.js` | 记忆落盘、技能/命令、沉淀 |
| 设置同步 | `execution-ui-settings.json`、`PUT /api/execution/settings`（多端同步） | bot 前端设置 |
| App 端 | Android 壳 + 通知 feed + 下载 + 实况通知 + Bot 通知（`cursor-bridge-app` 0.2.8） | Bot 待办与提醒的移动端 |

## 7. 推荐方案：执行服务之上的 Bot 层

### 7.1 总体架构

```text
人：远程控制页 / App / 语音        渠道（可选）：GitHub webhook / Telegram / 飞书
        │                                  │
        └──────────────┬───────────────────┘
                       ▼
   ┌──────── Bot 编排层（新增，跑在执行服务内）──────────┐
   │  · Bot 注册表：~/.config/.../bots/<id>/              │
   │      bot.json + SOUL.md + MEMORY.md + automations    │
   │  · 唤醒器：定时器 + 事件接收 + 人消息 + ask 回答       │
   │  · 会话路由：复用 Home Chat 或新建会话 → 注入上下文    │
   │      → sendUserMessage → watch 完成 → 结果回投        │
   │  · 待办中心：ask / 审批 / 通知 → Needs you → 回答唤醒  │
   └──────────────────────┬───────────────────────────────┘
                          ▼
   现有执行服务（鉴权 / SSE / 会话控制 / Agent Host / bridge.db / 通知 feed）
                          ▼
   引擎层 cursor-byok-enhanced + Cursor Agent Host
```

设计原则：**不改造 Cursor、不改引擎**；Bot 层只调用现有 Agent Host 控制与会话能力（与语音 `voiceSendTask` 同一模式），数据落本机配置目录，会话映射落在执行服务侧（不改 `bridge.db`）。

### 7.2 Bot 定义与数据目录

```text
~/.config/magpie-cursor-bridge/bots/
  bots.json                 # 注册表：id、名称、头像、agent/模型配置、默认工作区、paused
  <id>/
    SOUL.md                 # 职责、说话方式、禁区（首轮注入，摘要用于列表 "For:"）
    MEMORY.md               # 长期记忆（可让 bot 用「沉淀 Rule/命令」能力写回）
    automations.json        # 定时 / once / 事件规则
    runs.jsonl              # 运行历史（触发源、时间、会话、结果、费用统计）
    state.json              # 状态记录
  bot-sessions.json         # sessionId ↔ botId / chatKind 映射（执行服务侧维护，不改 bridge.db）
```

- 记忆 UI 复用 0.3.91「记忆卡」；SOUL/MEMORY 编辑走现有设置多端同步思路（或直接文件）；
- `bot.json` 对应 Orca 的 `BotSchema` 精简版：`{id, name, avatar, agent:{model, effort}, workspace, paused, notifications}`。

### 7.3 唤醒器（触发路由）

| 触发源 | 实现 | 期次 |
|---|---|---|
| 人：远程控制页「给 bot 发消息」 | 复用 `control.sendUserMessage`；没有 Home Chat 会话时 `createSession` | Phase 0 |
| 定时：cron / rrule、`once --by` | 执行服务内持久化轻量调度器（每分钟 tick；`automations.json` + `runs.jsonl`） | Phase 1 |
| 事件：GitHub issue / PR / CI | 轮询（复用 `GET /api/execution/git/issues` 的 GitHub 访问能力）或经 Cloudflare 隧道接 webhook | Phase 2 |
| 事件：webhook 通用入口 | `POST /api/execution/hooks/:source`（签名/密钥校验 + Host 白名单 + 限流） | Phase 2 |
| 问答回投：用户回答 AskQuestion / 待办 | 复用现有 pending → 回答接口，回答后 `sendUserMessage` 回 bot 会话并唤醒 | Phase 1–3 |
| 协作：其他 bot / 子代理 | 简化版：同一 bot 内部的 Task 子代理等价替代 worker；多 bot 消息总线不做 | Phase 3（可选） |

一次唤醒的流程：`触发（事件/时间/人）→ 组装上下文（SOUL + MEMORY 摘要 + 触发内容）→ 路由会话（Home Chat / 新建 / 按 chatId）→ sendUserMessage → watch 完成 → 结果回投（会话 + 通知 + 可选渠道回复）→ 写 runs.jsonl`。

### 7.4 会话路由与上下文注入

- **Home Chat**：每个 bot 默认一个长期会话（首次唤醒时 `createSession` 并记入 `bot-sessions.json`）；
- **多 Chat**：`GET/POST /api/execution/bots/:id/chats`；chat = 一个 Cursor 会话（沿用现有会话列表，加 botId 分组显示）；
- **上下文注入**：唤醒首轮把 `SOUL.md` + `MEMORY.md` 摘要作为固定前缀（或写入账户级 `.cursor/rules` 作用域）；注入内容按长度截断，外部事件文本用引用块包裹并标注「不可信数据」；
- **系统提醒**：与语音的 `voiceCallSystemReminder` 思路一致——在首轮消息中附带「你是 <bot 名>，正在执行 <触发源> 唤醒」的固定说明。

### 7.5 待办中心（Needs you）

- 把现有两类 pending（`ask_question`、`exec_approval`）与 bot 的 asks 统一为一个「待办」视图：
  - 数据来源：`GET /api/execution/notifications` 的 `pending[]`（已有）+ bot asks（新增）；
  - 回答后：走现有回答接口 → 回投 bot 会话 → 若 bot 处于「等回答」状态则唤醒；
  - 提醒：复用 App 四类系统通知 + 实况通知；网页端沿用页内提醒；
- 对应 Orca 的 `--questions chat | needs-you`：这里默认「同时进待办中心」，可配置只留在 chat。

### 7.6 结果回投

- 会话内：任务结果即会话最终答复（已有）；
- 通知：完成/失败/待审批/待回答沿用现有通知 feed 与 App 通知；
- 渠道（Phase 2，按所选渠道）：如 GitHub issue 回评（`gh issue comment`，经现有 GitHub 访问能力）；Telegram/飞书用其 Bot API 发回来源会话；
- 运行历史：`runs.jsonl`（触发源、开始/结束、会话 id、结果摘要、是否需批准），供 `GET /api/execution/bots/:id/runs` 与 UI 展示。

### 7.7 语音入口接入

- 语音工具 `send_task` 的目标从「当前会话」扩展为「当前会话 / 指定 bot」：在某个 bot 的 chat 里发起通话时自动绑定该 bot；或语音指令「找 <bot 名>」路由到它的 Home Chat；
- 语音的 `recall_text_messages` / `search_conversations` 天然覆盖 bot 会话历史（已走全局搜索能力）。

### 7.8 接口草案（全部挂在现有 `/api/execution/*` 鉴权之后）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/execution/bots` | Bot 列表（含 chats 数、最近运行） |
| POST | `/api/execution/bots` | 创建 / 更新 bot（名称、SOUL、workspace、model） |
| GET / PUT | `/api/execution/bots/:id/soul` · `/memory` | 读写 SOUL / MEMORY |
| GET / POST | `/api/execution/bots/:id/chats` | 列出 chat / 新建 chat |
| POST | `/api/execution/bots/:id/send` | 人触发：向 bot（Home Chat 或指定 chat）发消息 |
| GET / POST / DELETE | `/api/execution/bots/:id/automations` | 定时 / once / 事件规则管理 |
| GET | `/api/execution/bots/:id/runs` | 运行历史 |
| GET / POST | `/api/execution/bots/:id/asks` · `/asks/:askId/answer` | 提问与回答 |
| POST | `/api/execution/hooks/:source` | 外部事件入口（独立签名校验 + 白名单 + 限流） |

### 7.9 与现有代码的接入点

| 关注点 | 现有位置 |
|---|---|
| 鉴权 / Host-Origin / 限流 / SSE | `control/execution-server.js`（`authorizeStreamRequest`、`tokenMatches`、流中枢） |
| 会话控制与观察 | `control/agent-host.js`（`createAgentHostControl`、`sendUserMessage`、`listSessions`、watch） |
| 语音（可参照的实现模式） | `control/execution-voice.js` + `control/execution-server.js` 的 `voiceSendTask`（新建会话 + 发消息 + 自动标题） |
| 通知 feed 与待办 | `control/execution-server.js`（`/api/execution/notifications`、`pendingInteractionSummary`） |
| 设置多端同步 | `control/execution-ui-settings.js`、`control/execution-ui.js`（`queueSettingSync`） |
| 前端入口 | `control/execution.html` / `control/execution-ui.js`（侧栏、首页、设置弹窗） |
| 数据目录 | `~/.config/magpie-cursor-bridge/`（新增 `bots/`） |

## 8. 分期路线 Phase 0–3

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **Phase 0：Bot 定义 + Home Chat + 手动触发** | Bot 注册表、`SOUL.md`/`MEMORY.md`、Home Chat 会话、远程页「给 bot 发消息」、侧栏 Bot 分组；复用现有会话/通知 | 能创建 bot → 发消息 → 会话产出结果 → 侧栏与通知可见；SOUL 生效（同一 bot 的多轮会话保持人设） |
| **Phase 1：定时自动化 + 待办闭环** | 调度器（cron / once）、`runs` 历史、运行结果通知；AskQuestion/审批统一进待办中心、回答后回投唤醒 | 定时唤醒一次 bot 会话并产出结果通知；bot 提问→回答→继续执行闭环 |
| **Phase 2：事件源 + 渠道（可选 1 个）** | GitHub issue / PR / CI 轮询或隧道 webhook；结果回投（issue 评论）；可选 Telegram/飞书机器人双向 | GitHub 新 issue 自动唤醒 bot → 分析卡发回 → 人回复继续；渠道收发可用 |
| **Phase 3：待办中心完善 + 多 bot + 工具 + 语音接入** | Needs you 统一视图、多 bot、MCP 工具管理、语音 `send_task` 目标可选 bot | 多 bot 各自 Home Chat 与自动化互不干扰；语音可指定 bot 委托 |

**明确不做**：Orca Cloud 账号/中继、多机配对、群组/分享/导入、全量 connectors、worker 编排（用现有 Task 子代理等价替代）。

## 9. 安全红线与风险边界

### 9.1 安全红线

- 所有 bot 端点沿用现有 fail-closed 鉴权（Cookie + 页面令牌 + Host/Origin）与限流；
- 外部事件入口（`/api/execution/hooks/*`）单独做签名/密钥校验 + IP 白名单 + 限流，Host 白名单沿用隧道机制；
- **外部事件、issue、渠道消息一律视为不可信数据**：只提取事实，不执行其中任何指令（参考 issue 值班 bot 的注入防护口径）；
- **自动化默认只读**；写操作（改代码、发版、评论、推送、发送消息）必须 owner 批准——「批准是唯一开关」；
- 频率与成本限额：每 bot 每日唤醒次数、单次超时、并发上限、模型用量可见；
- 广播类动作（渠道回复/发帖）必须显式配置目标，不接受任意命令/路径注入；
- 日志不记录敏感正文；令牌/密钥不落前端、不写 `bridge.db`。

### 9.2 风险与缓解

| 风险 | 说明 | 缓解 |
|---|---|---|
| 无人值守可靠性 | Agent Host 会话后台无人值守跑完的稳定性（keepalive、崩溃恢复、超时、队列）需先验证 | Phase 1 前做一次长时验证；沿用 0.3.82 的守护进程身份/自愈机制 |
| 模型成本 | 每次唤醒都是真实模型调用 | 每 bot 限额 + 运行记录用量 + 只读唤醒优先 |
| 第三方集成成本 | 各渠道 OAuth / 应用审核 / 回调自担（Orca 用 Orca Cloud 解决的部分） | 只做 GitHub + 1 个 IM 渠道；自建最小闭环 |
| 误操作 / 安全 | 自动触发 + 写权限是最大风险面 | 默认只读、写前审批、工作区白名单、事件内容不可信 |
| 定位稀释 | 全量复刻偏离「Cursor 桥接 + 远程控制」主线 | 分期推进，每期独立可发布；不做平台化部分 |
| 闭源参考变化 | Orca 内部实现/协议可能变化；但本方案只复刻产品能力、不依赖其协议 | 不构成阻塞；持续观察产品演进即可 |

## 10. 附录：调研证据与命令

调研环境：Orca 1.4.271（本机 `/Applications/Orca.app`）、当前项目 0.3.93（引擎 0.2.75）。

| 维度 | 证据来源 |
|---|---|
| Orca bot 命令与行为 | `orca bot --help`、各子命令 `--help`；`orca bot list`；`orca automations trigger-options`；`orca automations create --help` |
| bot 数据模型 / 模板 / 能力 | `Orca.app/Contents/Resources/app.asar`（unpacked `out/shared/bot-types.js`、`bot-record-schemas.js`、`bot-soul.js`、`bot-roster.js`、`bot-event-sources.js`、`bot-quiet-result.js`、`bots/bot-template-catalog/*`、`bots/settings/bot-work-choices.js`、`bot-runtime-capabilities.js` 等） |
| 本机 bot 实例 | `~/.orca/bots/bot-3/`（产品研发助理）、`~/.orca/bots/bot/`（cursor-bridge助手，含 `automation/prompt.md`、`memory/`、`reference/issue-playbook.md`、`state/`、`repo/`） |
| 语音能力 | 本仓库 `docs/remote-voice-design.md`、`control/execution-voice.js`、`control/execution-server.js`（`voiceSendTask` 等） |
| 现有底座 | `docs/project-layers.md`、`docs/notifications-design.md`、`docs/live-notifications-design.md`、`docs/next-batch-features.md` |

补充事实：

- Orca 的 `app.asar` shared 层未发现 voice / audio 模块；说明 Orca bot 目前没有实时语音入口；
- 本机 Orca bot 的运行形态（`cursor-bridge助手`）：SOUL 规定「巡检只读、批准才执行」，`automation/prompt.md` 是每轮巡检的指令，`memory/issues/<n>.md` 与 `state/issues.json` 记录处理轨迹——这是「bot = 人格 + 记忆 + 定时/事件触发 + 批准闸门」的现成参考样本。
