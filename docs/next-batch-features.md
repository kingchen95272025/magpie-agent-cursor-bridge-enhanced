# 下一批功能需求记录（2026-12-30）

> 状态：**已收尾（2027-01-01）**。已选需求已全部实现并发布（0.3.86 第一批、0.3.89 批次 A、0.3.90 批次 B、0.3.91 批次 C、0.3.92 批次 D）；其余未选 / 搁置候选已由用户确认**放弃，不再做**（见文末「放弃清单」）。本文件仅作历史记录保留。
> 相关：`docs/task-notification-design.md`（任务事件通知，验证后回滚，已放弃）
>
> 实施进度（2026-12-31，第一批 7 项已实现，随 0.3.86 发布）：补充记录「会话列表待授权/待提问提示」、② AI 自动会话标题、③ 快捷短语/提示词模板、⑥-6 常用命令快捷按钮、第五批 消息引用回复、⑥-3 会话总结/交接、⑦-1 收藏消息；另加 桌面端顶栏标题栏（手机端不变）。其余需求仍未开工。
>
> 实施进度（2027-01-01，批次 A · 展示与交互已实现，随 0.3.89 发布）：⑦-2 会话标签/颜色、⑧-1 对话大纲、⑩-2 回复重新生成、㉕-7 关键词命中提醒、㉖-7 代码块语言自动识别+高亮、㉗-5 图片预览旋转/翻转、㉘-4 正文与代码分开缩放、⑦-3 耗时小补（0ms 隐藏 / 轮次兜底）；另加用户追加的 项目自定义名称/重命名、顶栏右上角收敛为三点功能菜单、语音对话 502 系统代理修复。剩余批次 B/C/D 仍待实施。
>
> 实施进度（2027-01-01，批次 B · 效率与工作区已实现，随 0.3.90 发布）：⑮-4 文件下载到手机、⑧-5 GitHub Issue → 会话、⑧-6 斜杠命令 / 技能管理 UI、⑩-1 对话沉淀为 Cursor Rule / 命令、⑩-4 提示词微调快捷动作、㉒-6 会话复盘、㉒-8 项目使用指南、⑨-补 下轮输入预测候选、⑨-3 发图前标注、⑧-2 会话导出长图。实现要点：服务端新增 `GET /api/execution/file/raw`、`GET /api/execution/git/issues|issue`、`GET /api/execution/commands`、`POST /api/execution/cursor/save|delete`、`POST /api/execution/sessions/retro|distill`、`POST /api/execution/project/guide`、`POST /api/execution/suggestions`，`prompt/optimize` 支持 `mode`（shorter/detailed/translate_en/translate_zh，服务端固定映射）；ui settings 新键 `followUps`；`lib/ai-assist.js` 新增复盘/指南/建议/沉淀方法与 `followUpOutput`/`distillOutput`。测试：`npm test` 917 项 887 通过 0 失败；Web（ego-browser 移动视口）与 Android 模拟器 App（AVD cursor-bridge-api36 + tunnel-test + WebView CDP）双端 E2E 通过；App WebView 无下载监听（既有平台限制），长图/文件下载仅验证流程与 toast。重新评估结论：⑲-7「继续上次会话」已由 0.3.81 首页「上次会话 / 活跃会话」快捷区块等价实现（剔除）；㉒-2 记忆卡与 0.3.88「项目说明注入」重合，重新定位为批次 D 候选；页内提醒设计文档可从 Orca checkpoint `53722e4` 找回（批次 C 实施时恢复）。
>
> 实施进度（2027-01-01，批次 C · 10 项 + 2 追加已实现，随 0.3.91 发布）：⑪-3 文件历史版本、⑬-1 URL 链接预览、⑧-8 回合回放、⑩-5 Mermaid + 公式渲染、⑮-6 会话 @ 引用、㉖-3 引导式新建会话、㉒-2 记忆卡、㉓-7 无痕会话、页内提醒 + ⑦-8 系统通知、㉔-1 上下文来源清单；另加用户追加的 导出会话长图 / Markdown 保存到电脑（选择保存路径）与 沉淀 Rule / 命令作用域（当前项目 / 用户全局）。设计文档 docs/page-notice-design.md 已从 Orca checkpoint 53722e4 恢复并随批实施。测试：`npm test` 924 项 894 通过 0 失败；Web（ego-browser 移动视口）与 Android 模拟器 App（AVD cursor-bridge-api36 + tunnel-test + WebView CDP）双端 E2E 通过。
>
> 实施进度（2027-01-01，批次 D · 首批 2 项 + 2 追加已实现，0.3.92）：重新评估记录需求（此前 35 项 + 6 追加已全部在 0.3.86–0.3.91 实现；剔除已被覆盖的 项目别名 / 分支对比 / 模型预设 / 继续上次会话 / 耗时分解）。用户多选 **1 全局搜索**（`GET /api/execution/search`，跨项目会话标题 + 消息正文，命中跳转定位）、**3 选中文字引用发问**（浮动「引用」按钮复用引用条）；另追加 2 项：**顶栏功能菜单显示配置**（除 设置 / 工作区 / 历史会话 外 11 项可逐项开关，ui settings `topMenu`）与 **设置弹窗分组归类重设计**（7 个分组卡片 + 统一行样式）。另追加修复 2 项：**文件查看器图片预览**（png/jpg/jpeg/jfif/webp/gif/bmp/ico/avif；raw→blob URL；图片文件名可点击；CSP `connect-src blob:`）与 **保存到手机修复**（App 0.2.7：Mygo Android WebWindow 本地补丁下载通道 + 页面 `window.__bridgeDownloadName`，导出长图/Markdown/查看器下载落盘 `/sdcard/Download`）。测试：`npm test` 929 项 899 通过 0 失败；Web（ego-browser）与 Android 模拟器 App（AVD cursor-bridge-api36 + tunnel-test + WebView CDP）双端 E2E 通过。其余批次 D 候选项未选；用户已确认剩余需求全部放弃、不再做（见文末「放弃清单」）。

## 背景

上一轮「任务事件通知」验证后已回滚搁置。随后从两批候选中选定三项（用户回复「前三个」）：

1. 自动续跑（队列接力）
2. AI 自动会话标题
3. 快捷短语 / 提示词模板

## 第三批（2026-12-31 选定）

- **页内提醒（声音 + 震动 + 标题计数）** → 规划设计见 `docs/page-notice-design.md`（规划完成、未开工）。
  从第三批候选中选定；第三批其余候选（回合变更审阅+回滚、AI 代码评审、本机 IDE 打开）未选。

## ① 自动续跑（队列接力）—— 查证为已有行为，无需开发

- 消息队列本身就是 Agent Host daemon 的自动推进机制：排队消息在**当前回合结束后依次自动发送**。
- 依据：执行页队列面板文案 `排队消息 N / M · 当前回合结束后依次发送`（`control/execution-ui.js:5704`）。
- 「立即发送」`sendQueuedTurnNow`（`control/agent-host.js`，`SendAction` + `AGENT_HOST_SEND_DELIVERY_NOW` + `replaceQueuedTurnId`）是**打断当前回合**的例外操作，不是队列推进的常态。
- 结论：本项不做。若实际使用中发现「回合结束后队列未自动发送」，按 bug 另查（Agent Host `ListQueuedTurns` / `SendAction` 侧）。

## ② AI 自动会话标题

### 需求

新建会话的标题现在是「首条消息截断 96 字符」（`sessionTitleFromText`），列表里又长又乱。
改为：会话创建后用 AI 辅助（Magpie 网关，与「优化提示词」「生成提交信息」同一套 `lib/ai-assist.js`）
生成 **4–8 字摘要标题**，写回 Cursor（`SetSessionTitle`），各端列表显示；用户随时可长按手改（现有改名流程）。

### 已调研的代码事实（实施时直接用）

| 事项 | 位置/结论 |
|---|---|
| 截断标题写入 | `control/execution-server.js` `sessionTitleFromText()` / `setNewSessionTitle()`；`POST /api/execution/sessions/new` 与语音 `voiceSendTask`（createdNew）均会调用 |
| 列表显示优先级 | 前端 `sessionDisplayName(id, fallback)` = `state.projectLayout.sessionNames[id]`（别名）**优先** → 否则 `overview.title` |
| overview 标题来源 | `control/execution.js` `readExecutionOverview()`：DB 首条 user query 截断（`extractUserQuery` + `snippet`）——**不读 Cursor 侧标题** |
| 手动改名/回写 | 前端 `saveSessionRename()`：写 `layout.sessionNames[id]` 别名 + `POST /api/execution/sessions/title`（`capture` 首次记录 `sessionOriginalTitles` 快照，清除别名时回写 Cursor 原题） |
| Cursor 回写 RPC | `control/agent-host.js` `setSessionTitle({sessionId, title})` → `SetSessionTitle` |
| 设置存储（服务端可写） | `control/execution-ui-settings.js` `createExecutionUiSettingsStore`：`snapshot()` / `set('layout', value)`；服务端实例 `settingsStore`（`execution-server.js:747`） |
| 设置变更广播 | 服务端 `broadcastStreamSettings()`（SSE `settings-changed`）→ 前端 `checkSettingsRevision()` → `fetchAndApplySettings()` → `applyServerSettings()` 若含 `layout` 则 `renderSessions(state.data)` 重渲染 |
| AI 辅助层 | `lib/ai-assist.js` `createAiAssist({home})`：内部 `complete({system,user,signal,maxTokens,callTimeoutMs})` 调 Magpie 网关 `/chat/completions`（模型跟随 Magpie → Agents 当前连接）；服务端实例 `aiAssist`（`execution-server.js:1633`）；自定义提示词 `aiAssistPrompts()`（bridge-settings `aiAssist`） |
| 相关路由写法参考 | `/api/execution/prompt/optimize`、`/api/execution/git/commit-message`（`enforceWorkspaceRate('ai', …)`、`aiRouteAbort(res)`、`sendAiRouteError`） |

### 拟定方案（未开工）

1. **`lib/ai-assist.js`**
   - 新增 `DEFAULT_SESSION_TITLE_INSTRUCTIONS`（同语言、4–8 字中文/2–5 词英文、只输出标题、不带引号/标点/前缀）、`sessionTitleInstructions(custom)`、`sessionTitleOutput(answer)`（清洗：取首行、去代码围栏/引号/「标题：」前缀/末尾标点，上限 ~24 字符）
   - 新增 `generateSessionTitle({prompt, answer?, instructions?, signal})`；超时 ~20s、`maxTokens` 64；空输出抛 `empty_response`
   - `createAiAssist` 返回值加入该方法
2. **`control/execution-server.js`**
   - `setNewSessionTitle()` 末尾 fire-and-forget 调 `scheduleAiSessionTitle(sessionId, text)`
   - 流程：`generateSessionTitle({prompt:text})` → 检查 `layout.sessionNames[id]` 已存在（用户已手改）则放弃 → `control.setSessionTitle({sessionId, title})` 回写 Cursor → `settingsStore.set('layout', {...layout, sessionNames:{…, [id]: title}, sessionOriginalTitles:{…, [id]: 截断标题}})` → `broadcastStreamSettings()`
   - 失败 / Magpie 未连接（`not_connected`）静默记日志，保留截断标题
3. **前端**：无需改动（别名写入 settings → 前端自动拉取并重渲染）
4. **可选手动入口（待定）**：重命名弹层加 ✨「生成标题」按钮；对已有旧会话补生成

### 待定 / 风险

- 用户抢改（竞态）：生成完成前用户已手改 → `sessionNames[id]` 已存在即放弃；await 后再复查一次
- 会话被删 / Agent Host 暂不可用 → `setSessionTitle` 失败只记日志，不阻塞别名写入
- 是否用「首条回答」内容 refine（延迟 vs 质量）：MVP 先用首条提问生成，可后续迭代
- 提示词是否进控制台「AI 辅助提示词」自定义：需要 `bridge-settings` schema 扩展（如 `aiAssist.sessionTitle`）

## ③ 快捷短语 / 提示词模板

### 需求

常用话术存为「快捷短语 / 提示词模板」：输入框打 `/` 或点「+」可一键插入；有管理面板（增删改、排序）。降低手机打字成本。

### 现状（事实）

- 输入框 `/` 菜单现支持：运行模式切换、自定义命令（`<workspace>/.cursor/commands`、`~/.cursor/commands`）、技能（`ListSkills`）——**没有自定义短语**
- 输入框 `@` 菜单是文件/文件夹引用
- UI 设置已有跨端同步存储（`control/execution-ui-settings.js`，`EXECUTION_UI_SETTING_KEYS` 注册 + normalize）；新增键需注册键名与校验
- 输入框已有「全屏输入」弹层

### 拟定方案（未开工）

- **存储**：ui settings 新键（如 `promptTemplates`: `[{id, name, text}]`，上限 ~50 条，单条长度上限），多端同步
- **插入**：`/` 菜单增加「快捷短语」分组（可按 name/text 过滤）；「+」添加到消息菜单加「快捷短语」入口；选中后插入输入框（与 `/` 命令现有行为一致）
- **管理**：设置面板（或独立弹层）列表式增删改、排序；删除有确认
- **细节待定**：模板是否支持占位符/变量；是否支持从已发送消息「存为短语」

## 第五批（2026-12-31 选定）：消息引用回复

### 需求

长按任意消息 → 操作面板里多一个「引用回复」→ 输入框上方出现引用条（被引用文本摘录 + × 取消）→
发送的新消息里带上被引用内容，明确在回复哪一条。用于长对话中指向具体某条消息（引用助手结论 / 报错 / 代码片段）。

### 现状（代码事实）

- 消息长按操作面板：`messageSheetActions(step)`（`control/execution-ui.js` ~14740）：现有 复制消息 / 编辑并重新发送 / 从此消息创建分支；弹层 `#messageSheet`，`openMessageSheet(step, conversationId)` 打开；`messageStepText(step)` 取文本；`step.kind === 'user' | 'assistant'`。
- 发送入口：`apiJson('api/execution/message', {method:'POST', body})`（~8715）与新建会话草稿 `api/execution/sessions/new`（~8653）。`body.text` 为输入框原文；`...slashNamesFromText(text, options)` 从 text 解析 `/` 命令与 skills；发送成功后 `input.value = ''`、`clearAttachments(conversationId)`。
- 发送前 UI：`#composerAttachments`（附件条）、`#composerInput`、全屏输入层 `#composerFullscreenInput`、`#composerClear`（清空按钮）。
- 「优化提示词」（`composerOptimize`）会重写输入框文本——若引用混入 `text`，优化器可能改写引用块。

### 拟定方案（未开工，MVP 纯前端文本引用、无服务端改动）

1. 状态：`state.composerQuote = {stepId, kind, text}`（text 截断 ~300 字），发送成功 / 手动取消 / 切换会话时清空；
2. 入口：`messageSheetActions()` 加「引用回复」action → 写 `state.composerQuote`、关闭 sheet、聚焦输入框；
3. 引用条：输入框上方显示「引用：<摘录> ×」（样式复用附件条 / chip），可一键取消；
4. 发送拼接：先按现状解析 `slashNamesFromText(text, …)`，发送时再把 quote 拼上去（避免影响 `/` 命令与 @ 解析）：

   ```
   > <被引用文本，逐行加 "> "，截断>

   <用户输入原文>
   ```

   新建会话（草稿）与 `api/execution/message` 两条路径都要拼；
5. 清理：发送成功后与输入框一起清空 quote；全屏输入共享 quote 状态。

### 待定 / 风险

- timeline 的文本渲染是否把 `> ` 渲染为 blockquote（若不支持需补渲染或保留纯文本）
- 与「优化提示词」冲突：优化会重写 text → 优化时应排除引用块（或优化后重新拼接）
- 是否支持「只引用选中片段」（浏览器选区）；默认用户消息 / 助手回复都可引用

## 第六批（2026-12-31 选定）：会话总结 / 交接、常用命令快捷按钮

### ⑥-3 会话总结 / 交接

#### 需求

一键让 AI 把当前会话总结成「摘要 / 交接文档」：做过什么、现状、还差什么 / 下一步建议。
输出可复制；可「带到新会话」（新建一个会话并把摘要作为首条消息 / 上下文带过去）。
用途：长会话换新会话续跑、把上下文交接给另一个会话或人。

#### 现状（代码事实）

- 目前没有任何「会话总结」功能。
- AI 辅助：`lib/ai-assist.js` `createAiAssist` → `complete({system,user,signal,maxTokens,callTimeoutMs})`（Magpie 网关 `/chat/completions`，模型跟随 Magpie → Agents）；写法可参照 `optimizePrompt` / `generateCommitMessage` 及路由（`enforceWorkspaceRate('ai')`、`aiRouteAbort(res)`、`sendAiRouteError`）。
- 会话内容数据：`control/execution.js` `readExecutionTrace(dbPath, {conversationId})` 返回 `trace.steps`（user / assistant / tool …）；也有直接读 `messages` 表的 SQL 先例。
- 新建会话（带首条消息）：`POST /api/execution/sessions/new`，body `{workspace, text, mode, modelId, parameters}`（`text` 为空校验——用手上的 workspace 取最多）。
- 顶栏 icon 区现有：`displaySettingsOpen`（设置）/ `workspaceOpen` / `sessionHistoryOpen`（历史）/ 语音等，可参考放「总结」入口。

#### 拟定方案（未开工）

1. `lib/ai-assist.js`：新增 `DEFAULT_SESSION_SUMMARY_INSTRUCTIONS` 与 `generateConversationSummary({transcript, instructions?, signal})`
   —— 中文输出、结构化小节：「目标 / 已完成 / 当前状态 / 下一步 / 关键文件」，超时 ~60s，`maxTokens` ~1024；
2. `control/execution-server.js`：`POST /api/execution/sessions/summary`（body `{conversation}`）：读 trace → 抽 user/assistant 文本 transcript（截断 ~16–24K 字符）→ AI → 返回 `{ok, summary}`；走 `ai` 限流桶；
3. 前端：入口按钮（顶栏 icon 或会话操作菜单）→ 弹层显示摘要卡片 + 「复制」+「在新会话中继续」（用会话所在 workspace 调 `sessions/new`，`text`=摘要 + 衔接语）；
4. 与「优化提示词」「生成提交信息」同一套 AI 辅助风格（可取消、错误 toast）。

#### 待定 / 风险

- transcript 选取：只取 user / assistant 文本？跳过工具输出；超长会话取「首尾 + 抽样」窗口
- 摘要提示词是否需要控制台自定义（沿用 `aiAssistPrompts` 的扩展方式）
- 入口位置（顶栏 icon / 会话操作菜单 / 历史会话页）
- 「带到新会话」的 `text` 是否要对摘要做引导语包装（如「接手之前会话，以下是摘要：…」）

### ⑥-6 常用命令快捷按钮

#### 需求

输入框旁放几个「常用命令」快捷按钮（如「跑测试」「看状态」），点一下直接发出（或填入输入框）。
**与第二批③「快捷短语 / 提示词模板」同源**：本质是同一份模板数据的「置顶」入口——建议合并设计。

#### 现状（代码事实）

- 目前没有任何快捷短语 / 模板机制（`/` 菜单只有命令 / 技能 / 模式）。
- 输入框工具条 `cx-composer-tools`（`control/execution.html:197`）：上下文环、设置、模型 chips、优化提示词、清空、收起。
- 发送入口与引用回复相同：`apiJson('api/execution/message', …)` / `api/execution/sessions/new`。
- 设置存储：`execution-ui-settings.js` 的 ui settings（跨端）或 `localStorage`（设备级）。

#### 拟定方案（未开工）

- **与「快捷短语 / 提示词模板」合并**：一份模板数据 `{id, name, text, pinned}`；
  - 管理面板：模板增删改 + 「置顶」开关（置顶的最多 N 个，如 3–5 个）；
  - 置顶模板显示为输入框快捷 chip（`cx-composer-tools` 或输入框上方一行，横向滚动）；
  - 点击 = 填入输入框（可继续编辑）；长按 / 配置 = 直接发送；
  - `/` 菜单里也能选全部模板（第二批③的设计）。
- 手机端避免挤占输入区：快捷按钮可折叠或放「+」菜单。

#### 待定 / 风险

- 点击默认「填入」还是「直接发送」（建议默认填入，长按直发）
- 置顶数量上限与手机上是否隐藏
- 与第二批③的正式命名（统一叫「快捷短语」）

## 第七批（2026-12-31 选定）：收藏消息、会话标签/颜色、步骤耗时、浏览器系统通知

### ⑦-1 收藏消息（跨会话收藏夹）

#### 需求

星标重要回复（用户消息 / 助手回复）→ 跨会话「收藏夹」统一查看，点开跳到原会话。
用于记住关键结论 / 代码片段 / 报错。

#### 现状（代码事实）

- 消息操作面板：`messageSheetActions(step)`（`execution-ui.js` ~14740）现有 复制消息 / 编辑重发 / 创建分支；无收藏机制。
- 步骤 key：`stepNodeKey(step)` = `u:<id>` / `r:<id>`；文本 `messageStepText(step)`；`step.kind`、`step.id`。
- 会话跳转：`?conversation=<id>`（`initLocationState` deep link）。
- 跨端设置：ui settings（`settingStore` / 前端 `projectLayout` 或 `localStorage`）。

#### 拟定方案（未开工）

1. 数据：ui settings 新键（如 `favorites: [{conversationId, stepId, kind, snippet, createdAt}]`，snippet 截断 ~160 字，上限 ~200 条）；
2. 入口：`messageSheetActions()` 加「收藏 / 取消收藏」（icon star，已收藏显示实心 / 「取消收藏」）；
3. 收藏夹页：候选入口（历史会话页旁边 / 设置面板 / 顶栏 icon），列出跨会话收藏（会话标题 + 摘录 + 时间），点击跳 `?conversation=<id>`（可选 scrollIntoView 定位到该步）；
4. 可选：被收藏的消息在 timeline 上有小星标。

#### 待定 / 风险

- 跳转后定位/高亮原消息（需要步锚点稳定：`stepNodeKey` 在重载/分页窗口下是否可得）
- 是否允许收藏工具输出（先只收藏 user/round 消息）
- 存储选跨端 ui settings 还是 localStorage（倾向 ui settings 跨端）

### ⑦-2 会话标签 / 颜色

#### 需求

给会话打标签 / 加颜色，在列表里一眼可辨（如「重要」「测试」「灵感」）。

#### 现状（代码事实）

- 项目布局数据都在 `state.projectLayout`（ui settings `layout` 键）：`sessionNames`（别名）、`pinnedSessions`、`groups`、`collapsedProjects` 等；`normalizeProjectLayout` 在 `execution-ui-settings.js` 负责 sanitize。
- 会话列表 `renderSessions(state.data)`；行内已有钉住/复制/删除按钮与长按重命名。
- 注意：0.3.62 曾**移除**侧栏「状态筛选按钮」（用户不喜欢筛选按钮占位），本功能 MVP 只做视觉标记，不做筛选 UI。

#### 拟定方案（未开工）

1. 数据：`layout.sessionTags: {[conversationId]: {label, color}}`（label ≤ 12 字，color 预设色板 key）；`normalizeProjectLayout` 同步校验；
2. UI：长按/会话菜单加「标签 / 颜色」→ 选预设色板 + 输入标签；会话行显示色点 / 小标签；
3. 可选筛选：顶部过滤（谨慎，先不做）。

#### 待定 / 风险

- 色板选色（8 色左右）；深浅主题下的可读性
- 标签与配方：是否允许仅颜色无标签

### ⑦-3 Timeline 步骤耗时

#### 需求

每个工具 / 模型步骤旁显示耗时（如工具卡右上 `1.2s`、助手回复头 `8.3s` / `TTFT 1.1s`）。

#### 现状（代码事实）

- trace step（`control/execution.js` 的 `readExecutionTrace`）：
  - round 步骤有 `at` / `updatedAt`（`llm: {durationMs, ttftMs}` 来自 `llm_calls.duration_ms / ttft_ms`，见 ~1532、1549）；
  - agent-host 路径构造的 round：`at` / `updatedAt`，`calls[].durationMs: 0`、`completedAt: at`（~1352-1396）—— 该路径**没有真实 call 耗时**，需后端从消息元数据补或用相邻 step 时间差估算；
  - 前端目前只在会话级用 `durationMs`（`execution-ui.js` ~5421、8018-8074 是会话/计时器），步骤级没展示。
- 工具卡 / 回复头渲染在 `execution-ui.js` 的 timeline 渲染区（`renderLive` / 步骤卡片）。

#### 拟定方案（未开工）

1. 后端：`readExecutionTrace` 给 round 补 `durationMs`（优先 `llm.durationMs`，否则 `updatedAt - at`）；calls 尽量填 `durationMs`（`llm_calls` 关联 / 时间差估算）；
2. 前端：工具卡头部 / 回复头显示耗时（`<1s` / `1.2s` / `1m 3s`）；live 时已有 `liveElapsed` 计时保留；
3. 仅展示，不改动任何调度。

#### 待定 / 风险

- 口径：总耗时 vs TTFT；agent-host 路径无真实数据时的兜底（显示估算或省略）
- 与「精简 / 平衡 / 详细」密度的联动（精简档是否显示）

### ⑦-8 浏览器系统通知（Notification API / SW showNotification）

#### 需求

**页面开着时**用浏览器通知弹真正的系统通知（最小化 / 后台标签也能看到），补「页内提醒」（声音+震动+标题）之不足。
与第三批「页内提醒」共享同一个事件状态机（done / approval / ask）。

#### 现状（代码事实）

- 无 Notification 权限申请入口（Web Push 试验期间用过 `Notification.requestPermission`，已随回滚移除）。
- PWA Service Worker 已注册（`registerPwaServiceWorker` → `/sw.js`，现为透传型；**通知点击处理 `notificationclick` 已在回滚中移除**）。
- 平台差异（重要）：**Android Chrome 上 `new Notification()` 构造器不可用**（Illegal constructor），必须用
  `navigator.serviceWorker.ready → registration.showNotification(title, options)`；桌面浏览器两种都行。
- 通知点击聚焦 / 打开会话依赖 SW 的 `notificationclick`（需在 `control/pwa/sw.js` 重新加回：focus 现有窗口 + `client.navigate('?conversation=…')` 或 `openWindow`）。

#### 拟定方案（未开工，与「页内提醒」一起做）

1. 在页内提醒设置里加第三个开关「系统通知」（`Notification.requestPermission()` 须在用户手势中调用，如点击开关时）；
2. 事件（与页内提醒同一状态机）：推送文案
   - done：`Grok Build 桥接 · 任务完成` / body「会话「…」已运行完成」
   - approval：`等待授权` / ask：`等待回答`（body 含会话名）
   - `data: {url: '/?conversation=<id>'}`，tag 按 (conversationId,type) 去重；
3. 发送：`const reg = await navigator.serviceWorker.ready; reg.showNotification(title, {body, icon:'/pwa/icon-192.png', tag, data:{url}})`（桌面也可 `new Notification`）；
4. `control/pwa/sw.js` 补回 `notificationclick`（focus + navigate / openWindow）；
5. 降级：permission 被拒 / 不支持 → 只保留页内提醒（声音/震动/标题）。

#### 待定 / 风险

- 页面可见时是否也发系统通知（或仅 hidden 时）
- 与声音/震动同时触发是否太吵（可配置）
- 依赖页面 JS 在跑（不替代已搁置的服务端 Web Push；锁屏/杀后台不保证）
- 之前「Web Push 到达 SW 但 Edge 没弹系统通知」的坑：本次走的是页面内 `registration.showNotification`，是否同样被 Edge 拦需实测（在桌面 Chrome/Edge 先验）

## 第八批（2026-12-31 选定）：对话大纲、导出长图、Issue→会话、命令/技能管理、回合回放

### ⑧-1 对话大纲（每轮用户消息跳转）

#### 需求

侧边 / 浮层列出每轮用户消息摘要，点击跳转到该轮（长对话快速定位）。

#### 现状（代码事实）

- 每轮用户消息 = trace step（`kind === 'user'`），key 为 `stepNodeKey(step)` = `u:<id>`，文本 `messageStepText(step)`；
  渲染时 `timelineNodes` Map 保存 key → DOM 节点（`execution-ui.js`）。
- 现有跳转：`jumpTop` / `jumpLatest` 按钮、`scrollToLatest()`。

#### 拟定方案（未开工）

- 顶栏新增「大纲」icon → 浮层/抽屉列 `steps.filter(s => s.kind === 'user')`（摘要截断 60–80 字，标序号）；
- 点击 → `timelineNodes.get(stepNodeKey(step))?.scrollIntoView()` + 短暂高亮；
- 数据全部现成，纯前端。

#### 待定 / 风险

- 分页窗口（最近 24 轮/240 步）之外的旧 step 不在 `timelineNodes`：回退到「加载更早」或提示。

### ⑧-2 会话导出长图

#### 需求

把一条回复 / 整个会话渲染成**分享长图**（PNG）。

#### 现状（代码事实）

- 无任何导出功能；项目零 npm 依赖原则（不引 html2canvas）。
- CSP：`img-src data: blob:`（页面已有 data/blob 图像允许）。

#### 拟定方案（未开工）

- 方案 A（零依赖）：构造干净 HTML → SVG `foreignObject` 序列化 → canvas → `toBlob('image/png')` 下载（移动端可 `navigator.share({files})`）；
- 方案 B（轻量铺路）：先做「复制 Markdown / 导出 .md」。
- 内容：选一条回复或整个会话（用户消息 + 最终回复，跳过工具细节）。

#### 待定 / 风险

- 长图长度上限与分段；字体渲染差异（foreignObject 依赖系统字体）；CSP/跨域图片；
- 隐私：导出前确认（内容可能包含路径/密钥样式字符串）。

### ⑧-5 GitHub Issue → 会话

#### 需求

工作区「检查项」页增加 Issue 列表（`gh issue list`），选一个直接建修复会话（prompt 预填 issue 标题/正文）。

#### 现状（代码事实）

- `control/execution-git.js` 已有 gh 集成（`ghProcess`、`pr()` 读 PR 摘要与 CI 检查，需要 `gh` 已登录，未登录/未安装有引导文案）；
- **没有 issue 相关函数**；「检查项」页无 Issue 分区。

#### 拟定方案（未开工）

- `execution-git.js` 新增 `issues(workspace)` → `gh issue list --json number,title,labels,state,updatedAt --limit 30`；错误引导沿用现有；
- 「检查项」页加 Issue 分区：列表（#号 · 标题 · 标签）→ 点击「以此新建会话」打开新建会话弹层，workspace=当前会话工作区，text 预填：
  `请处理 issue #<N>：<标题>\n\n<正文（gh issue view 获取，可截断）>`；
- 复用现有新建会话链路（`sessions/new`）。

#### 待定 / 风险

- 是否拉 issue 正文（`gh issue view --json body`）；筛选（open / assigned）；gh 未登录引导复用。

### ⑧-6 斜杠命令 / 技能管理 UI

#### 需求

页面上管理自定义斜杠命令（增删改），不用手工去 `.cursor/commands` 写文件；技能列表可视化。

#### 现状（代码事实）

- 命令加载：`control/agent-host.js` `readCommands({home, workspacePaths})`：
  `<workspace>/.cursor/commands` + `~/.cursor/commands`，`md/txt` 文件、文件名（`^[A-Za-z0-9_.-]+$`）= 命令名、正文 = 注入内容；
- `/` 菜单已列命令 + 技能（`ListSkills` RPC，只读）；**无写接口、无管理 UI**。

#### 拟定方案（未开工）

- 服务端：读（复用 `readCommands`）+ 保存/删除 API（只允许 `.cursor/commands` 目录 + 合法命令名 + 路径边界校验，写文件 `atomic`）；作用域（工作区/用户）参数；
- UI：设置弹窗或新浮层「命令与技能」：命令列表 + 新建/编辑（名称、正文 textarea）+ 删除确认；技能分区只读展示（来源）。

#### 待定 / 风险

- 写 `~/.cursor/commands`（用户级）从远程页修改是否允许（安全边界：默认只工作区级）；
- 技能能否管理取决于 Agent Host（`ListSkills` 只读）。

### ⑧-8 回合回放

#### 需求

把某次执行过程按时间线**回放**（像视频一样逐步骤出现，可暂停/调速）。

#### 现状（代码事实）

- trace steps 有 `at` / `updatedAt`（`llm.durationMs` / `ttftMs` 等），回放所需时间轴数据齐备；无回放功能。

#### 拟定方案（未开工）

- 纯前端「回放模式」：控制器（播放/暂停/进度条/速度 1x/2x/4x）；以 steps 的 `at` 时间戳排时间轴，按时间差逐步显示；
- 复用 timeline 渲染，只控制「显示到第 N 步」；入口放会话菜单/顶栏；
- 可只回放最近一轮（默认）或整会话。

#### 待定 / 风险

- 与实时更新互斥（回放时暂停轮询/SSE 渲染或渲染只读副本）；
- 时长压缩策略（久等的时间段快进）；「精简/平衡/详细」密度联动。

## 第九批（2026-12-31 选定）：发图前标注

### ⑨-3 发图前标注

#### 需求

选图 / 拍照之后、发送之前，可以点开图片进入**标注**：画笔、箭头（可加矩形框/裁剪）随手圈出问题点，保存后按标注图发送。
用途：给截图圈出要修的地方 / 指给 agent 看哪里。

#### 现状（代码事实）

- 附件数据结构：`addAttachmentFiles()`（`execution-ui.js` ~13831）创建 item：
  `{key, kind:'image', originalFile, blob, mime, mode:'compressed'|'original', compressedBlob, compressedMime, compressedSize, previewUrl, origWidth/origHeight, status, id, serverMeta, ...}`；
  pending 列表按会话存 `attachmentList(conversationId)`；`renderAttachments()`（~13811）+ `renderAttachmentChip()` 渲染附件条（输入框与全屏输入各一份）。
- 图片处理管线：`decodeImageSource(file)`（`createImageBitmap` / `<img>` fallback）、`canvasToBlob(canvas, type, quality)`、`compressImageFile(file)`（长边 1600 / 120 万像素、WebP q0.90 / JPEG q0.92、剥 EXIF）；已有原图/压缩切换（`mode`、`canOriginal`、`canToggle`）。
- 上传：`POST /api/execution/attachments?kind=image`（原始二进制）；`prepareAttachmentImage` → `uploadAttachmentItem` → `id`。
- 全屏图片查看器已存在（放大/拖动/换图/下载）。

#### 拟定方案（未开工）

1. 入口：附件 chip 上加「标注」小按钮（或全屏查看图上加「标注」）→ 全屏标注编辑层 `#imageAnnotateModal`（canvas 叠加层）；
2. 工具（MVP）：画笔（3 档粗细 × 红/黄/蓝/白）、箭头、矩形框；撤销/重做/清空；裁剪可后置；
3. 保存：canvas 合成导出 Blob（复用 `canvasToBlob`）→ 写回该 item 的 `originalFile`/`blob`（标注图成为新原图）并重置 `compressedBlob` → 重新 `compressImageFile` -> 重新 `uploadAttachmentItem`（已上传的 item 需替换 `id`）；
4. 状态：`status === 'preparing' | 'uploading'` 时禁用标注；取消/关闭不落盘；
5. 复用：`decodeImageSource`、`canvasToBlob`、`compressImageFile` 现成，无新依赖。

#### 待定 / 风险

- 移动端触摸绘制（Pointer Events，`touch-action: none`）；
- 裁剪 UI 复杂度（可先只做画笔 + 箭头 + 矩形）；
- 标注后「原图 / 压缩」切换语义（标注图 = 新 original，`canOriginal` 需重算）；
- 标注层与全屏查看器/返回手势栈、缩放（页面 zoom 变量）的兼容。

### ⑨-补 下轮输入预测候选（AI 建议回复）

#### 需求

回合结束后，在输入框上方给出 2–4 条「你下一句可能想说」的候选（AI 基于当前对话预测），点一下填入输入框（或长按直接发送）。
用途：手机端少打字，长任务流里快速给下一步指令（「继续」「跑一下测试」「提交改动」等）。

#### 现状（代码事实）

- 无任何建议回复 / follow-up 机制（grep 无）。
- AI 辅助：`lib/ai-assist.js` `createAiAssist` → `complete({system,user,signal,maxTokens,callTimeoutMs})`（Magpie 网关，模型跟随 Magpie → Agents）；参照 `generateCommitMessage` 写 `generateFollowUps`。
- 会话上下文：服务端 `readExecutionTrace` 的 steps（user / round 文本）；或前端 `state.data.trace.steps`（最后一条 user + 最后 assistant 文本）。
- 输入框上方可放 chips 的位置：`cx-composer-tools` 行（`execution.html:197`）或 `#composerNote`（239）上方新行。

#### 拟定方案（未开工）

1. `lib/ai-assist.js`：`DEFAULT_FOLLOW_UP_INSTRUCTIONS` + `generateFollowUps({transcript, instructions?, signal})`：
   输出每行一条、最多 4 条、每条 ≤ 24 字、同语言；解析时去编号/引号/空行，去重截断；超时 ~15s、maxTokens ~128；
2. 服务端 `POST /api/execution/suggestions`（body `{conversation}`）：取最近 1–2 轮 user/assistant 文本做 transcript（截断 ~4K）→ AI → `{ok, suggestions: [..]}`；走 `ai` 限流桶；
3. 前端：回合结束（live idle 且无待处理 interactions）或进入空闲会话时调一次 → 输入框上方 chips（横向滚动）；点 → 填入输入框（默认，可改）可配长按直发；用户开始输入/发送/切会话即隐藏；
4. 开关：ui settings 或 localStorage（设备级），默认开；AI 未连接/超时静默不显示。

#### 待定 / 风险

- 每回合一次 AI 调用成本 — 可只在「回合结束」调、按会话缓存最近一次，或「按需按钮」
- 与快捷短语模板的共存（静态模板 vs 动态建议）
- 上下文敏感（如等待授权中不建议下一步）
- 建议质量与长度（中文 24 字以内）

## 第十批（2026-12-31 选定）：沉淀 Rule/命令、回复重新生成、提示词微调、Mermaid/公式

### ⑩-1 对话沉淀为 Cursor Rule / 命令

#### 需求

把当前会话沉淀出来的结论 / 约定，用 AI 一键生成一条 **Cursor Rule**（`.cursor/rules/<name>.mdc`）或**斜杠命令**（`.cursor/commands/<name>.md`），预览确认后保存。
用于把一次会话的成果固化下来，下次直接生效。

#### 现状（代码事实）

- 规则读取：`lib/ai-context.js` `buildWorkspaceContext`（读 `.cursor/rules` 索引 + 内容、AGENTS.md 等）；
- 命令读取：`control/agent-host.js` `readCommands({home, workspacePaths})` 读 `<workspace>/.cursor/commands` 与 `~/.cursor/commands`（`md/txt` 文件名=命令名）；
- **都没有写接口**（与 ⑧-6 命令/技能管理 UI 共享缺口）。

#### 拟定方案（未开工）

1. `lib/ai-assist.js`：`DEFAULT_DISTILL_INSTRUCTIONS` + `generateDistilledMarkdown({transcript, kind, instructions?, signal})`
   —— kind=`rule` 生成带 frontmatter（`description` / `globs` / `alwaysApply`）的 `.mdc`；kind=`command` 生成命令正文；
2. 服务端：
   - 生成草稿：`POST /api/execution/sessions/distill`（body `{conversation, kind}`）→ `{ok, name, content}`；
   - 保存：与 ⑧-6 共用的「`.cursor` 写接口」（白名单目录 `.cursor/rules` / `.cursor/commands`、文件名 `^[A-Za-z0-9_.-]+$`、`atomic` 写、`overwrite` 需确认）；
3. 前端：入口在会话操作区；弹层选择目标（rule/command）+ 文件名 + 预览可编辑 + 保存；
4. 走 `ai` 限流桶；AI 未连接静默/toast 提示。

#### 待定 / 风险

- rule 的 frontmatter 模板与默认 globs；同名文件覆盖确认；
- 只允许写工作区级 `.cursor/`（不碰 `~/.cursor`，除非明确允许）。

### ⑩-2 回复重新生成（re-roll）

#### 需求

对某条助手回复不满意 → 「重新生成」：用同一输入重跑这一回合（不改 user 消息文本），可选同时还原工作区文件。

#### 现状（代码事实）

- 编辑重发：`POST /api/execution/message/edit`（`execution-server.js:4751`）：
  body `{conversation, text, messageId|turnId, restoreFiles}` → `resolveUserTurnTarget` → 会话须空闲（否则 409）→ `control.conversationStateBeforeTurn` → `control.editUserMessage({text, baseHistory, restoreFileCheckpoints})`；
- 前端 `submitMessageEdit()`（~14916）；`messageSheetActions(step)` 目前只对 user 消息提供「编辑并重新发送」。
- 「重新生成」= 用**同一 user 文本**调同一个 edit 链路（截断该回合之后的历史后重跑），无需引擎新能力。

#### 拟定方案（未开工）

1. `messageSheetActions(step)`：给助手（round）消息加「重新生成」action（会话空闲可用）；
2. 找到该回复前一个 `kind==='user'` 的 step → 取 `messageStepText(userStep)`；
3. 复用现有 edit 流程（`/api/execution/message/edit`，text 不变、`messageId/turnId` 取该 user 步、`restoreFiles` 沿用弹层选项）；
4. 弹层确认提示「将截断该回复之后的历史并重新执行」（与编辑重发一致）。

#### 待定 / 风险

- 「换模型重新生成」：edit 链路当前不接受 modelId（可后续扩展）；
- 建议同时保留原回复？——「分支」（已有）可另选；
- 运行中 409（现有行为）。

### ⑩-4 提示词微调快捷动作

#### 需求

在「优化提示词」（✨）旁增加快捷微调：「更简洁」「更详细」「翻成英文」等一键重写草稿。

#### 现状（代码事实）

- `POST /api/execution/prompt/optimize`：body `{prompt, conversation}` → `aiAssist.optimizePrompt({prompt, instructions: aiAssistPrompts().promptOptimize, context})`；
- 前端 `#composerOptimize`（+ 全屏版）→ `promptOptimizeRun('composer')`，含取消/撤销/未改文本才写回等逻辑。

#### 拟定方案（未开工）

1. 服务端：`/api/execution/prompt/optimize` 增加可选 `mode`（`optimize` 默认 | `shorter` | `detailed` | `translate_en` | `translate_zh`）→ 映射到不同 instructions（`lib/ai-assist.js` 增加 mode 指令表，mode 由服务端映射，不信客户端文本）；
2. 前端：✨ 按钮旁加一个小下拉（或长按菜单）选动作 → 复用现有优化流程（取消/撤销/竞态守卫共用）；
3. 仍走 `ai` 限流桶。

#### 待定 / 风险

- 支持哪些 mode；是否允许自定义指令（复用控制台「AI 辅助提示词」？）；
- 与「优化提示词」共享撤销栈（一次撤销）。

### ⑩-5 Mermaid 图表 + 数学公式渲染

#### 需求

Markdown 里的 ` ```mermaid ` 图（flowchart/sequence 等）渲染成图；`$...$` / `$$...$$` 数学公式渲染。

#### 现状（代码事实）

- 渲染是自研 `renderMarkdown(text)`（`execution-ui.js:1032`）：支持 frontmatter、代码块（纯文本）、表格、标题、列表等；**代码块不做任何图形渲染**；
- 无 mermaid / KaTeX；`vendor/` 只有 jsonc-parser；
- **CSP**（`execution-server.js:249`）：`script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;` → **禁止 CDN**，只能自托管静态文件（`'self'`）。

#### 拟定方案（未开工）

1. 自托管 vendor：`mermaid`（ESM 构建）与 `katex`（js + css + 字体）放 `control/vendor/`（或 `vendor/`），只在内容出现 ` ```mermaid ` / `$` 时 **lazy load**；
2. `renderMarkdown` 的代码块分支：`mermaid` 语言 → 输出占位 div → 渲染后异步 `mermaid.render(...)` 替换为 SVG；失败回退为代码块文本；
3. 公式：预处理 `$...$` / `$$...$$` → `katex.renderToString`（`throwOnError: false`）；
4. CSP 保持 `'self'`（本地文件即可）。

#### 待定 / 风险

- 体积：mermaid ~1–3MB（min）、KaTeX ~270KB + 字体；只能懒加载、按需一次；
- **安全**：mermaid 渲染模型输出存在 XSS 风险 → `securityLevel: 'strict'/sandbox`、不执行外链；
- 渲染时机：timeline 增量渲染下的占位→替换（避免重复渲染）；
- 打印/长图导出（⑧-2）时需等 SVG 完成。

## 第十一批（2026-12-31 选定）：文件历史版本

### ⑪-3 文件历史版本

#### 需求

上看某个文件在 git 里的修改记录：文件预览页加「历史」入口 → 列出该文件的提交（sha / 作者 / 时间 / subject / 加删行数）→ 点一条看该提交对**这个文件**的 diff。

#### 现状（代码事实）

- 文件预览：`GET /api/execution/file`（`execution-server.js:4374`）+ 全屏文件查看器（工作区「文件」页 / 时间线里点文件）。
- git 服务（`control/execution-git.js`）已有：
  - `log(workspace, {limit, skip})`（~1080）：全库提交列表（sha/short/author/date/subject/isHead/hasMore）；
  - `commitDetail(workspace, {sha})`（~1114）：提交详情 + 改动的 `files: [{path, status, additions, …}]`；
  - 工作区 git 路由 action：stage/unstage/discard/commit/push/pull/checkout/…（`execution-server.js:4520` 起）。
- **没有按文件过滤的 log 接口**（`git log -- <path>` 未实现）。

#### 拟定方案（未开工）

1. `execution-git.js` 新增：
   - `fileLog(workspace, {path, limit = 30, skip = 0})` → `git log --follow --format=… -- <path>`（可带 `--numstat` 或从 commitDetail 复用拿加删行数）；
   - `fileCommitDiff(workspace, {path, sha})` → `git show <sha> -- <path>`（复用现有 diff 解析 / `computeDiffRows` 渲染）；
2. 路由：挂现有工作区 git 路由（`action: 'file-log'` / `action: 'file-diff'`），沿用路径安全边界（工作区前缀校验）；
3. 前端：全屏文件查看器头部加「历史」按钮 → 列表（sha、作者、时间、subject）→ 点击展示该提交下该文件的 diff（复用提交详情 / diff 渲染组件）；
4. 空态：非 git 仓库 / 未跟踪文件 → 显示「无历史记录」。

#### 待定 / 风险

- `--follow`（重命名跟踪）较慢：限制条数（30）与超时；
- 仅当前分支历史；大 diff 截断规则沿用现有；
- 与「工作区 · 源代码控制」提交详情页的入口联动（从提交详情点文件 → 文件历史）。

## 第十三批（2026-12-31 选定）：消息内 URL 链接预览

### ⑬-1 消息内 URL 链接预览

#### 需求

消息里的链接（Markdown `[文字](url)` 或纯 URL）显示**预览卡片**：站点名 / 标题 / 摘要 / favicon，点击仍打开原链接。
用于快速判断这条链接是什么（issue、文档、文章），手机上尤其不用逐个点开。

#### 现状（代码事实）

- Markdown 链接渲染：`appendInline()`（`execution-ui.js:986`）：
  `[text](https://…)` → `<a class="cx-md-link" target="_blank" rel="noreferrer">`；纯 URL 走 `appendPlainWithFileRefs`（不做链接化）。
- **CSP**（`execution-server.js:249`）：`connect-src 'self'` → **前端不能直接 fetch 外部页面**，预览必须由服务端抓取（新接口）。
- 目前没有任何抓取 / 预览接口或缓存。

#### 拟定方案（未开工）

1. 服务端 `GET /api/execution/link-preview?url=<encoded>`（走 `/api/*` 鉴权）：
   - 仅 http/https；**SSRF 防护**：DNS 解析后校验非环回 / 私网 / 链路本地（127.0.0.1、10/8、172.16/12、192.168/16、169.254/16、::1、fc00::/7 等），重定向逐跳校验（≤3 跳）；
   - 超时 ~4s、只接 `text/html`、响应体上限 ~512KB；UA 标识；
   - 解析 `og:title` / `<title>` / `og:description` / `og:site_name` / favicon；
   - LRU 缓存（如 200 条 / 1h）；走 `read` 限流桶；失败返回 200 `{ok:false}` 静默（前端不显示卡片）。
2. 前端：消息渲染后收集该消息内 URL（上限 ~3 个）→ 请求预览 → 消息尾部渲染紧凑卡片（favicon + 标题 + 域名，点击原链接）；
   - 触发：懒加载（滚动到可见 / 或消息加载后 fire-and-forget），失败不显示；
   - 需要在 markdown 渲染中识别纯 URL（或先只支持 `[text](url)` 链接）。
3. 可配置总开关（关闭后不发任何外网抓取请求）。

#### 待定 / 风险

- SSRF 防护实现要严（DNS rebinding：解析 IP 后再连接同一 IP 或二次校验）；
- 隐私：抓取由本机发出（会在对方站点留下记录），默认开/可关；
- 纯 URL 文本是否也自动识别为链接+卡片；
- 卡片与「精简/平衡/详细」密度、长图导出（⑧-2）的兼容。

## 第十五批（2026-12-31 选定）：文件下载到手机、会话 @ 引用

### ⑮-4 文件下载到手机

#### 需求

文件预览（全屏文件查看器）里加「下载」按钮，把当前文件原样保存到手机（浏览器下载 / 分享）。

#### 现状（代码事实）

- `GET /api/execution/file?conversation=&path=`（`execution-server.js:4374`）返回的是 **JSON 预览**（`readWorkspacePreview`，文本内容/截断），**不是原样二进制流**；
- 图片查看器已有下载：`downloadViewerImage()`（`execution-ui.js:14456`：fetch → blob → `<a download>` 点击），SVG 图片也走它；
- 全屏文件查看器（`#fileViewer…`，`fileViewerClose` 等）没有下载按钮。

#### 拟定方案（未开工）

1. 服务端：新路由 `GET /api/execution/file/raw?conversation=&path=` → 走现有工作区路径边界校验 → 流式返回原文件：正确 `Content-Type`、`Content-Disposition: attachment; filename*=UTF-8''…`，大小上限（如 50MB，超限 413）；
2. 前端：文件查看器头部加下载 icon（复用 `svgIcon('download')`）→ `fetch` blob → `<a download>`（复用 `downloadViewerImage` 模式）；下载中/失败 toast；
3. 手机 PWA 上 `download` 属性行为随浏览器而异（可回退 `navigator.share({files})`）。

#### 待定 / 风险

- 大文件上限与超时；中文/特殊字符文件名编码（filename*）；
- 二进制文件（图片/压缩包）同样适用；范围请求（Range）不做。

### ⑮-6 会话 @ 提及其他会话

#### 需求

输入框 `@` 菜单除工作区文件外，可 `@` 一个会话（按标题搜索）：把那个会话的内容作为**上下文引用**带进本轮消息。
用于「参照上周那个调试会话说的问题」「把 A 会话的结论带给 B 会话」。

#### 现状（代码事实）

- `@` 菜单：`setupMentionMenu()`（`execution-ui.js:4979`，数据经 `GET api/execution/workspace-files`，`load` 返回 `groups: [{title, items}]`），选中插入 `@path ` 文本；
- 文件引用由服务端在发送时解析（现有 selectedContext / 附件机制）；
- 会话列表数据：overview 的 `projects[].sessions[]`（id / title / updatedAt）；
- 目前没有「会话级引用」。

#### 拟定方案（未开工）

1. `@` 菜单 `load` 增加第二组「会话」：按 query 匹配会话标题（来自 overview 缓存，最多 ~8 条）；条目 `{kind:'conversation', id, title}`；选中插入可见 token（如 `@会话「标题」 `）；
2. 发送时：前端把本次引用的会话 id 集合随 body 传给服务端（`conversationRefs: [id]`，新建会话与 `/api/execution/message` 都带）；
3. 服务端：对每个 ref 用 `readExecutionTrace` 取最近 1–2 轮 user/assistant 文本（截断 ~2–4K）→ 拼进 `selectedContext.extraContext`（或文本前缀）→ 注入本轮消息；防自引用、去重、数量上限（如 3 个）；
4. 引用内容对模型可见（带上被引用会话的标题与其「最新摘要」）。

#### 待定 / 风险

- 引用方式：`@` 插入文本 token 后的解析（token 编码会话 id，或前端记账通过 body 传 —— 推荐 body 传结构化字段）；
- 与「子代理/子会话」引用关系？只允许主会话；
- 隐私/长度：截断与上限，避免上下文爆掉；
- 未来可与「会话总结（⑥-3）」联动：引用摘要而非原文。

## 第十九批（2026-12-31 选定）：继续上次会话入口

### ⑲-7 「继续上次会话」入口

#### 需求

打开远程控制页（无 `conversation` 参数、落在首页）时，若存在上次看过的会话，首页显示一张「继续上次会话」卡片
（会话标题 + 项目 + 时间）→ 点击回到该会话。**不自动跳转**（首页也可能想新建会话，给用户选）。

#### 现状（代码事实）

- 初始 pane：`initLocationState()`（`execution-ui.js:3823`）：URL 有 `?conversation=` → `detail`；否则 `pane = 'home'`；
- 首页 `#homeView`（`execution.html`）目前只有 `.cx-home-hero`（logo + 标题）；
- 没有任何「上次会话」记忆（grep 无 `lastConversation` 等）。

#### 拟定方案（未开工）

1. 记忆：进入会话时（`state.conversation` 变化 / `navigateTo` 后）写设备本地 `localStorage`（如 `bridge-exec-last-conversation` → `{id, at}`）；设备级即可（不跨端同步）；
2. 首页：`renderHomeContinue()` —— 读 localStorage 的 id → 从 overview 的 `projects[].sessions[]` 找 `{title, projectName, updatedAt}`；找不到（被删）→ 清理并隐藏；
3. UI：hero 下方一张卡片（复用 chip 类风格）：图标 + 「继续上次会话」+ 会话标题 + 时间；点击 `navigateTo(id)`；
4. 与「新建会话」并存（draft 照常）；可选桌面回车/空格快捷继续。

#### 待定 / 风险

- 多标签/多设备：localStorage 按设备存（够用）；
- 会话被删 / 无会话 → 不显示；
- 是否展示「最近 2–3 条」而不是只 1 条（MVP 只 1 条）。

## 第二十二批（2026-12-31 选定）：记忆卡、会话复盘、项目使用指南

### ㉒-2 跨会话知识库 / 记忆卡

#### 需求

在设置里管理「记忆卡」（文本条目，全局或按工作区），**新会话/每轮消息自动注入给模型**作为长期规则与偏好
（例：「回答用中文」「提交走 Conventional Commits」「这个项目用 pnpm」）。

#### 现状（代码事实）

- 现有「用户规则」只来自文件：`lib/ai-context.js` `buildWorkspaceContext()` 读
  `~/.grok/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/.cursor/rules` 等全局 User Rules 与项目规则（手工改文件，无 UI）；
- **发送链路已有「额外文本注入」通道**：服务端 `sendUserMessage(sendArgs)` 的 `sendArgs.extraContext`（字符串数组，见 `execution-server.js:4642/4733`）；
  `selectedContextFromAttachments` 中 `context.extraContext` 也是同样形态（`~1729`）；
- 无任何记忆/知识库管理功能。

#### 拟定方案（未开工）

1. 数据：记忆条目 `{id, scope: 'global' | 'workspace', workspace?, text, enabled, updatedAt}`，存 `bridge-settings`（如 `aiMemory`）或 ui settings（跨端）；
2. 管理：GET / PUT 设置接口 + 设置弹层里的「记忆卡」列表（增删改 + 开关 + 作用域选择）；
3. 注入：**服务端**在 `sessions/new` 与 `/api/execution/message` 发送时，把 enabled 且命中（global 或本 workspace）的记忆拼成 `extraContext`（如 `[记忆] …`）并入 `sendArgs.extraContext`（与现有 extraContext 合并）；
4. 前端仅显示/管理，不参与注入（不依赖哪个客户端）。

#### 待定 / 风险

- 作用域与上限（每条 ≤ 500 字、总量 ≤ 2–4K 字符）；每轮都注入 vs 仅新会话首条（上下文开销）；
- 与项目规则重复时如何去重；开关默认开/关。

### ㉒-6 会话复盘

#### 需求

AI 对整场会话做「复盘」：哪里卡了（失败工具、重试、慢步）、时间花在哪、下次怎么更快；产出可复制。

#### 现状（代码事实）

- 复用「会话总结」（⑥-3）的同一套地基：`ai-assist` 通用 `complete` + `readExecutionTrace`；
  trace steps 有 `at/updatedAt`、`llm.durationMs/ttftMs`；**无复盘功能**。

#### 拟定方案（未开工）

1. `lib/ai-assist.js`：`DEFAULT_RETRO_INSTRUCTIONS` + `generateSessionRetrospective({facts, transcript?, instructions?, signal})`；
   输入 = 会话统计（轮数、总时长、每步耗时 Top、失败/重试工具、错误信息）+ 摘要文本；
2. `POST /api/execution/sessions/retro`（body `{conversation}`）→ `{ok, report}`；走 `ai` 限流桶；
3. 前端：会话菜单「复盘」→ 弹层展示 + 复制（与「会话总结」共用弹层风格）。

#### 待定 / 风险

- 统计口径（耗时含工具/模型；重试=同工具连续失败）；输入只发统计还是含 transcript（token 预算）。

### ㉒-8 项目使用指南

#### 需求

AI 读工作区，生成一份「这个项目怎么 build / test / run」的速查指南（一屏），可复制/保存。

#### 现状（代码事实）

- `lib/ai-context.js` `buildWorkspaceContext({workspace, root, home, draft, status, commits, limits})` 已能收集
  目录结构 / 规则 / git 状态 / 近期提交 等上下文（当前供「优化提示词」用）；
- **无项目指南功能**。

#### 拟定方案（未开工）

1. `ai-assist`：`DEFAULT_PROJECT_GUIDE_INSTRUCTIONS` + `generateProjectGuide({context})`；
   输出小节：安装 / 构建 / 测试 / 运行 / 常用命令 / 目录要点；
2. `POST /api/execution/project/guide`（body `{conversation}` 或 `{workspace}`）→ `buildWorkspaceContext(workspace)` 作为输入 → `{ok, guide}`；走 `ai` 限流桶；按 workspace 内存缓存（可手动刷新）；
3. 前端：工作区页或首页入口「项目指南」→ 生成 / 查看 / 复制（默认不写文件；可选保存）。

#### 待定 / 风险

- 输出长度（一屏 2–4K 字）；缓存失效（按时间或手动刷新）；是否允许写回文件（如 `PROJECT_GUIDE.md`，需复用 ⑧-6 写接口）。

## 第二十三批（2026-12-31 选定）：无痕会话

### ㉓-7 无痕会话

#### 需求

「用完不留痕」的会话：**不出现在会话列表/历史里**，结束后**自动彻底删除**（DB 行、Agent Host 会话、附件、IDE 镜像）。
用于临时问一句、试一下，不想给历史添垃圾。

#### 现状（代码事实）

- 会话列表：`readExecutionOverview`（`control/execution.js`）由 bridge.db 的 conversations/runs 生成；没有隐藏/过滤标记机制；
- 删除链路：`POST /api/execution/sessions/delete`（`execution-server.js:5105`，`{conversation, confirm:true}`）：
  （fork/运行检查）→ `deleteExecutionConversations(database, ids)`（含子代理）→ `control.deleteSessions`（Agent Host `DeleteSessions`）→ `ideSync.forgetSession` → 缓存失效 / 上传清理；
- 新建会话：`POST /api/execution/sessions/new`，无「无痕」选项。

#### 拟定方案（未开工）

1. 入口：新建会话弹层/首页加「无痕」选项；创建后把会话 id 记入无痕列表（localStorage 或 ui settings，前端过滤用）；
2. 列表隐藏：前端 `renderSessions` 过滤掉无痕 id；`/overview` 输出也可过滤（避免其他设备看到）；
3. 自动清理：用户离开会话（或 30 分钟无活动 / 点「结束无痕会话」）→ 调现有 `POST /api/execution/sessions/delete`（`confirm:true`）删除；失败待下次；
4. 无痕会话**跳过 `ideSync`**（不写 Cursor IDE 历史）；可在弹层/顶栏给「转为正式会话」（移除标记）出口。

#### 待定 / 风险

- 清理时机：结束即删会让用户看不到结果 → 定为「用户离开后删」（或手动销毁）；
- 跨端一致性：无痕标记仅设备级（localStorage）还是服务端（ui settings）；
- 误删：只对标记过的会话生效；删除调用沿用现有 409/force 守卫。

## 第二十四批（2026-12-31 选定）：上下文来源清单

### ㉔-1 上下文来源清单

#### 需求

一个浮层/面板，列出「**这次对话 / 发送实际带了哪些上下文**」：
规则文件（User Rules / 项目规则）、记忆卡（㉒-2）、引用的文件（@）、附件、上下文占用数字。
用来回答「模型为什么知道这个 / 上下文里到底有什么」。

#### 现状（代码事实）

- 「上下文占用」浮层已有：`composerUsagePop`（`composerUsageInfo()`，`execution-ui.js:5393`）只显示三项数字：
  最近请求输入 / 上下文窗口 / 占用比例（`lastContextTokens(trace)` + `state.composerParameters.context`）；
- 规则收集：`lib/ai-context.js` `buildWorkspaceContext(...)` 返回**整段文本**（Global User Rules + 项目规则 index/摘录 + workspace 现状），
  **没有结构化的「规则清单」导出**（给「优化提示词」拼上下文用）；
- 附件元数据：`uploads.attachmentsForTurn(...)` 等（`execution-server.js` 上传 store）；文件引用在发送体 `selectedContext` / 文本 `@` 中；
- 记忆卡尚无（㉒-2 未做）。

#### 拟定方案（未开工）

1. 服务端：`GET /api/execution/context-sources?conversation=`（走 `read` 限流）返回结构化清单：
   - `rules`: 从 `ai-context` 抽出规则索引（文件名 / 作用域 / alwaysApply / globs / 大小）——可加 `listWorkspaceRules(workspace)` 帮助函数复用现有发现逻辑；
   - `memories`: 当前生效的记忆卡（㉒-2 实现后）；
   - `attachments`: 本会话附件（name/kind/size）；
   - `references`: 最近一条消息/草稿里的文件引用（`@` / 文件上传）；
   - `usage`: `{used, limit, pct}`（与 composerUsageInfo 同源）；
2. 前端：在现有「上下文占用」浮层（`composerUsagePop`）里扩展分区（或新开 `上下文来源` 弹层）：
   分组列出规则 / 记忆 / 附件 / 引用；每项只读、可点开对应文件（文件预览已有）；数字用 `tokenText`；
3. 纯展示，无状态写操作；数据缺失时显示「暂无」。

#### 待定 / 风险

- 「规则文件」要列到多细（只列名字 vs 摘录原文）：MVP 列名字+大小，点开打开文件预览；
- 每次打开浮层都请求 vs 缓存；`conversation` 必填时的 workspace 解析沿用 `resolveConversationWorkspace`；
- 现状 `buildWorkspaceContext` 是「优化提示词」用的完整拼装，规则发现的中间结构需要重构抽取（不改其输出行为）。

## 第二十五批（2026-12-31 选定）：关键词命中提醒

### ㉕-7 关键词命中提醒（自动高亮）

#### 需求

消息里出现「提醒词」（error / 失败 / 报错 / 异常 / exception / warning …）时**自动高亮**，提示这条要细看；
关键词可自定义、可开关。

#### 现状（代码事实）

- 文本渲染管线：`renderMarkdown(text)`（`execution-ui.js:1032`）→ `appendInline()`（986）→
  `appendPlainWithFileRefs(parent, text, {code})`（954）：把文件引用转节点，其余输出为 text node；
- 已有 `.cx-md-code` / `.cx-md-link` 样式，**没有关键词高亮机制**；
- 设置：ui settings（`EXECUTION_UI_SETTING_KEYS`）或 localStorage 可存关键词表。

#### 拟定方案（未开工）

1. 关键词表：默认 `['error','失败','报错','异常','exception','failed','warning','警告']`，可在设置里编辑（逗号/换行分隔）、开关（默认开）；存 ui settings 或 localStorage；
2. 渲染：在 `appendPlainWithFileRefs` 的纯文本段上再切一次（ASCII 大小写不敏感、中文原样匹配），命中段包
   `<mark class="cx-kw">`；**不改原文**（复制仍用原文本）；
   - 颜色分级：error/failed/失败/异常 → 红（`cx-kw-error`），warning/警告 → 黄（`cx-kw-warn`）；或先统一一色；
3. 设置 UI：显示设置弹层里加「提醒词」编辑 + 开关；
4. 性能：词表编译成一个正则（escape），词数 ≤ 20；渲染时一趟切分。

#### 待定 / 风险

- 代码块内是否也高亮（建议代码块内跳过或淡色）；
- 只高亮助手消息还是全部消息；
- 与文件引用链接（`createFileRefNode`）的互相切割顺序；与未来搜索高亮共用 `<mark>` 的样式冲突。

## 第二十六批（2026-12-31 选定）：引导式新建会话、代码块语言自动识别

### ㉖-3 引导式新建会话

#### 需求

新建会话时提供「问答式向导」：3–4 个问题（要做什么 / 在哪个模块 / 约束 / 期望输出）→ 生成一份结构化的 prompt（工程简报）
填进输入框，用户可改后再发送。给不熟 prompt 写法的场景一个起点。

#### 现状（代码事实）

- 新建会话弹层 `#newSessionModal`（`execution.html:247`）：工作区 / 模式 / 模型 / 参数 / 提示词 + 全屏输入；
- 「优化提示词」已有「工程简报」风格的 system prompt（`lib/ai-assist.js`：目标 / 对标与参考 / 功能点 / 需求范围）；
- `ai-assist` 通用 `complete` 可用；`buildWorkspaceContext` 可提供工作区上下文。

#### 拟定方案（未开工）

1. 入口：新建会话弹层里「引导我写」按钮（首页 composer 也放个入口）；
2. 向导层（弹层/分步表单）：静态 4 问 —— 目标、涉及模块/文件、约束、期望结果（可选填）；
3. 生成：把回答 + `buildWorkspaceContext` 交给 `ai-assist` 新增 `generateGuidedPrompt`（复用工程简报指令风格）→ 输出 prompt 填进输入框；
   - 也可 MVP 先用纯模板拼装（无 AI）；AI 版更好；
4. 可编辑后发送；取消不落盘。

#### 待定 / 风险

- 静态问题 vs AI 动态追问；要不要自适应问题（根据答案生成下一问）；
- 与「优化提示词」「下轮输入预测（⑨-补）」的 UI 排队（都围绕 composer）。

### ㉖-7 代码块语言自动识别（+ 高亮）

#### 需求

Markdown 代码块（```` ``` ````）：
1. 有语言标注（```` ```ts ````）→ 用该语言高亮；
2. **无语言标注 → 按内容启发式推断语言**并高亮；
3. 代码块当前是纯文本渲染（无语言、无高亮）。

#### 现状（代码事实）

- `renderMarkdown` 的代码块分支（`execution-ui.js:1032` 附近）：只输出 `<pre class="cx-md-pre"><code>text</code></pre>`，
  **不解析 fence 的 language，也不调用高亮**；
- 已有自研 tokenizer 可用：`tokenizeCode(text, ext)`（15606）、`appendHighlightedCode(container, text, ext)`（15640）、
  `codePattern(ext)`（15475 起支持 php/json/sql/py/terminal 等）、`FILE_REF_EXTENSIONS` 扩展名表（893）；
  这些目前用于文件预览 / diff 高亮。

#### 拟定方案（未开工）

1. `renderMarkdown` 代码块分支：解析 fence 的语言标注（```` ```ts ```` / ```` ``` ts ````）→ 归一化别名 → 调 `appendHighlightedCode` 高亮（复用 tokenizer）；无标注 → 推断；
2. 推断启发式（轻量打分）：`JSON.parse` 通过 → json；`<html` / `<!DOCTYPE` → html；`<?php` → php；
   `def / import / print(` → py；`const / let / function / =>` → js/ts；`SELECT … FROM` → sql；
   `diff` 行（`@@` / `+/-` 定格）→ diff；缩进/关键字兜底；
3. 不确定或无匹配 → 保持纯文本降级；超长代码块（如 > 20KB）跳过高亮；
4. 复制仍用原文；不改代码块原文本。

#### 待定 / 风险

- 推断误判（如 JS 与 TS 难区分）——显示一个小的语言角标（可点切换？MVP 不）；
- 高亮对长文本的性能（`tokenizeCode` 按行）；
- 与「Mermaid/公式渲染（⑩-5）」的代码块分支衔接（mermaid 优先）。

## 第二十七批（2026-12-31 选定）：图片预览旋转 / 翻转

### ㉗-5 图片预览旋转 / 翻转

#### 需求

全屏图片查看器加「旋转 90°」（多次旋转 0/90/180/270）与「水平翻转」按钮 —— 手机拍的截图横着、想倒着看时用。

#### 现状（代码事实）

- 全屏图片查看器：`execution-ui.js` 14258 起（`resetViewerTransform` / `clampViewerPan` / `applyViewerTransform` / `setViewerZoom` / `openImageViewer` 14488 / `downloadViewerImage` 14456）；
- `state.imageViewer = {scale, tx, ty, ...}`；`applyViewerTransform()` 输出 `translate3d(tx, ty, 0) scale(scale)`；
- `clampViewerPan()` 用 `img.offsetWidth/offsetHeight` 算拖动边界；`resetViewerTransform()` 重置缩放/平移。

#### 拟定方案（未开工）

1. 状态：`viewer.rotation`（0/90/180/270，步进 90°）与 `viewer.flipX`（boolean）；
2. `applyViewerTransform()`：`translate3d(...) rotate(${rotation}deg) scale(${flipX ? -scale : scale}, ${scale})`；
3. `clampViewerPan()`：rotation 为 90°或 270° 时交换 w/h（旋转后视觉宽高对调）；
4. `resetViewerTransform()` / 切换图片 / 打开查看器时重置 rotation 与 flip；双击缩放行为不变；
5. 按钮：查看器按钮区（现有 `imageViewerDownload` 旁）加「旋转」「翻转」icon 按钮；`svgIcon` 没有对应图形需补；
6. pinch 缩放不受影响；**拖动方向在 90°/270° 需要映射**（dx/dy 按旋转角换算），swipe 换图手势保持。

#### 待定 / 风险

- 下载的是原图还是变换后的（画进 canvas 再导出）—— 倾向先下原图；
- 旋转是否记忆（每次打开重置即可）；
- 与「发图前标注 ⑨-3」的兼容（标注层也需旋转能力）。

## 第二十八批（2026-12-31 选定）：正文与代码分开缩放

### ㉘-4 正文与代码分开缩放

#### 需求

在现有「字号（fontSize）+ 缩放（zoom）」之外，加一个独立的「代码字号」滑块：只影响代码块（回复里的 ``` 代码块、文件预览代码、diff、终端输出等）——正文够大但代码太小/太大的场景。

#### 现状（代码事实）

- `state.fontSize`（80–160%）与 `state.zoom`（50–200%）→ 总倍率写 `--cx-zoom`（`html { zoom: var(--cx-zoom) }`）与 `root.dataset.fontSize`（`execution-ui.js:232–349`）；
- 显示设置弹窗 `displaySettingsModal` 里两个滑块（`fontRange` 等，`execution-ui.js:21036`）；
- 代码块字号在 CSS 里写死 px：`.cx-md-pre` 12.5px（`execution.css:424`）、`.cx-code-body` 12px（523）、
  移动端 media 里 `.cx-diff, .cx-code-body, .cx-pre { font-size: 11.5px }`（1174/1190）；
- 设置键两处：`EXECUTION_UI_SETTING_KEYS`（`execution-ui-settings.js:17`）与前端 `SERVER_SETTING_KEYS`（`execution-ui.js:57`）。

#### 拟定方案（未开工）

1. 新设置键 `codeFontSize`（80–160%，步进 5，默认 100）：注册两处 keys 列表 + clamp/normalize + localStorage + 跨端同步（照 `fontSize` 的现有套路）；
2. 应用：`root.style.setProperty('--cx-code-scale', String(state.codeFontSize / 100))`；
3. CSS：代码字号写成 `calc(<原字号> * var(--cx-code-scale, 1))`（`.cx-md-pre`、`.cx-code-body`、`.cx-diff`、`.cx-pre`、`.cx-json-table` 以及移动端 `11.5px` 覆盖等）；
4. UI：显示设置弹窗加第三个滑块「代码字号」（与字体/缩放同排），显示百分比；「恢复默认」一并重置。

#### 待定 / 风险

- 作用范围：diff / 终端输出 / JSON 表格是否一起调（建议一起，统一用 `--cx-code-scale`）；
- 与 `zoom` 的关系：zoom 是整体缩放，代码字号在 zoom 之上再乘一层；
- 移动端 media 覆盖字号（11.5px）需改成 `calc(11.5px * var(--cx-code-scale, 1))`，避免被覆盖失效。

## 补充记录（2026-12-31）：会话列表提示待授权 / 待提问

> 来源：用户追加需求，**只记录、暂不开发**。

### 需求

会话列表（远程控制页左侧 / 移动端会话列表，必要时含首页「活跃会话」卡片）中，某个会话存在待用户处理的交互时要有明显提示：

- 工具授权（`exec_approval`，含子代理冒泡到父会话）——如盾牌 / 橙色标记「待授权」；
- 提问（`ask_question`）——如问号 / 蓝色标记「待提问」；
- 多类并存时显示主提示 + 数量（如「待授权 1 · 待提问 1」或数字徽标）；处理完 / 撤回应自动消失；
- 与设备级提示区分：App 设备列表已有「N 个等待输入」（通知 feed `pending` 的不同会话数），本需求是**会话列表逐会话**显示提示。

### 现状（代码事实）

- 会话行渲染：`control/execution-ui.js` `renderSessionRow(session, selectedMain, nowMs, entry)`（约 12290 行）：`.cx-session` 内有状态圆点 `sessionDotState(session)`（只区分 `running/completed/failed/cancelled`）、标题、`meta`（`statusLabel · relativeText`）与操作按钮（钉住 / 复制 / 删除）；**没有待授权 / 待提问提示**。
- 行数据来源：`overviewSnapshot().data.projects[*].sessions`（字段 `id/title/running/status/activeRunId/runId/updatedAt`，`control/execution.js` `loadMainProjects`），不含交互态；`renderSessions(data)`（约 12914 行）的 `signature` 只包含 `id/title/displayName/running/status/updatedAt`，新增提示需把待处理标记纳入 signature，否则状态变化不会重绘。
- 前端已有实时交互数据仅限当前会话：`state.caches.conversations` 的 `live.interactions` 由 `/api/execution/live` 只针对**当前选中会话**轮询（`loadLive`，`buildViewData` 取 `entry.live`）；非当前会话没有现成 live 数据，不能直接依赖 `entry.live` 画所有行。
- 服务端现成数据源：桥接 **0.3.83+** 的 `GET /api/execution/notifications` 已返回 `pending[]`（`interactionId/kind=exec_approval|ask_question/conversationId/conversationTitle/...`，来自 `overviewSnapshot().active` + `interactionsWatchFor`，含子代理冒泡并归并父会话）；App 通知引擎与设备「等待输入」计数已用该 feed。Web 页面可复用（鉴权同 `/api/execution/*`），或由服务端在 overview/state 的 session 上增加字段（实施时定）。
- 其它会话列表入口：`renderActiveSessions(data, selectedMain)`（约 11386 行，顶部活跃会话）与首页 `renderHomeSections(data)`（约 9444 行）使用同一套 session 数据，可按需复用提示。

### 拟定方案（未开工）

1. **数据**
   - 方案 A（推荐，服务端改动最小）：服务端暴露只读轻量接口或复用通知 feed 的数据——前端轮询 `GET /api/execution/notifications?since=…` 的 `pending[]`（或另加 `GET /api/execution/interactions/pending` 只返回 `{conversationId, kind, count}`，避免 feed 的游标 / 窗口参数与 12 小时回看开销），构建 `pendingByConversation = Map<conversationId, {approval, question}>`；行渲染按会话 ID 查询。
   - 方案 B：`overviewSnapshot()` / state 的 session 附带 `pendingApproval` / `pendingQuestion`（来自 `interactionsWatchFor`）——前端零额外请求，但 `overviewSnapshot` 有 memo / etag 缓存，需要把交互态纳入签名与失效逻辑，改动面更大。
   - 注意：`pending[]` 仅覆盖运行中的主会话（与通知 feed 同源）；若存在「已停下但仍有待处理交互」的会话，需确认是否扩大统计范围。
2. **UI**：`renderSessionRow` 在标题旁 / 状态点旁加徽标（图标 + 短文字或数字，如 `待授权` 橙色 / `待提问` 蓝色），同步更新 `meta` 与 `aria-label`；`renderSessions`、`renderActiveSessions`、`renderHomeSections` 的渲染签名纳入待处理标记；交互处理后下一次轮询自动消失（现有 `renderAskDock` / `renderApprovalDock` 只负责当前会话，不重复实现）。
3. **更新频率**：复用现有轮询节奏（5–8 秒），与通知 feed 一致，避免对每个会话单独请求 `/live`。

### 待定 / 风险

- 提示是否同时覆盖首页「活跃会话」卡片与项目组折叠摘要计数；
- 是否把「待处理」会话置顶（建议暂不改变用户排序）；
- App 端设备列表已有「N 个等待输入」；App 目前无原生会话列表（由 WebView 页面承载），跟随 Web 方案即可；
- 方案 A / B 取舍（额外轻量请求 vs 扩 overview 字段与 etag）。

## 放弃清单（2027-01-01 用户确认：放弃，不再做）

> 以下为历次未选 / 搁置的需求候选；2027-01-01 用户明确决定「剩余需求标记放弃，不再做」，此清单仅作历史存档，后续不再排期。

- 任务事件通知（Web Push / 邮件等通道）：验证后已回滚（`docs/task-notification-design.md`）
- 上一批四个候选：用量与成本看板、工作区一键创建 PR、定时/计划任务（全局搜索已在 0.3.92 批次 D 实现）
- 下一批其余候选：会话归档 + 导出（导出已实现）、双模型对比、桌面 ⌘K 命令面板、PWA 长按快捷方式
- 批次 D 其余候选：会话回收站、审批白名单、发送键设置、朗读回复（TTS）、设置导出 / 导入、模型收藏、会话草稿保留、日期分组、diff 并排、全停、未读分割线、多会话群发、回合变更审阅 + 回滚、AI 代码评审、本机 IDE 打开、TodoWrite 勾选、批量操作、排序切换、电脑剪贴板、git stash、分支管理增强、错误面板、本地服务预览 iframe、改动聚合、AI 续写、性能模式、会话标签栏、快捷键帮助、跨设备查看同步、工作区内容搜索、站内事件中心、URL 深链带 prompt、只读模式、表情回应、分享目标、角标、worktree 会话、耗时分解
- 已实现功能的延伸可选小项：重命名弹层 ✨ 生成标题、发图标注裁剪、重新生成换模型、timeline 收藏星标、标签筛选
