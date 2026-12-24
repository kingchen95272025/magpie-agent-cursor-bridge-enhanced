# 控制台说明

> 本文对应 [README](../README.md#35-控制台agent-行菜单) 的 3.5 节，逐卡片说明控制台各项功能与注意事项；入口方式、访问安全说明见 README。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 目录

1. [启动、停止、状态与重启](#启动停止状态与重启)
2. [强制重置](#强制重置)
3. [运行模式](#运行模式)
4. [可编辑参数](#可编辑参数)
5. [模型（显示名、顺序、隐藏、请求格式与预设）](#模型显示名顺序隐藏请求格式与预设)
6. [快捷入口](#快捷入口)
7. [日志与诊断](#日志与诊断)
8. [Grok Build 存储](#grok-build-存储)
9. [最近调用](#最近调用)
10. [版本更新](#版本更新)
11. [分层自检](#分层自检)
12. [Grok Build 版本](#grok-build-版本)
13. [账号](#账号)
14. [实时执行过程（独立页）](#实时执行过程独立页)

## 启动、停止、状态与重启

- **启动**：macOS / Linux 运行 `bash setup.command`（校验包、stage 新版本、切换 LaunchAgent 或 systemd 用户单元）；Windows 运行 `install.js setup`（写入启动文件夹或 Run 注册表项、结束旧后台、经按需计划任务启动新后台）。首次安装或插件升级后会自动执行一次，无需手动点击；手动点「启动」用于重试或修复。
- **停止**：停止 supervisor 与原生引擎、还原 Grok Build 代理设置；不卸载服务、不删除数据，再次点「启动」即可恢复。
- **状态**：macOS / Linux 为 `bash setup.command status`，Windows 为 `install.js status`，同时刷新运行概览。
- **重启**：终止 supervisor 与原生引擎后重新执行「启动」；macOS 额外 `launchctl bootout`，Linux 额外 `systemctl --user stop`。

## 强制重置

桥接无法启动时的兜底按钮，弹窗确认后依次执行：

1. 停止后台服务（macOS `launchctl bootout`、Linux `systemctl --user stop`、Windows 结束计划任务与进程）；
2. 扫描并结束所有来自本桥接 release 目录的残留 supervisor / 原生引擎进程（pid 文件丢失也能清理）；
3. 把 `status.json`、`effective.json`、`agent-env`、`settings-journal.json`、`supervisor.lock` 备份到 `~/.config/magpie-cursor-bridge/backups/reset-<时间戳>/`；
4. 尽力还原 Grok Build 的代理设置（`settings.json` 语法损坏时不阻塞启动，只给出提示）；
5. 删除上述运行态文件并重新执行「启动」。

模型连接（`connection.json`）、可编辑参数（`bridge-settings.json`）、数据库与日志都会保留。

## 运行模式

- **默认模式 / 轻量模式**。轻量模式让原生引擎使用进程内存中的单连接 SQLite，不写 `data/bridge.db`；同时不写 `timeline.json` 与 Windows 控制台镜像日志，关闭调用明细与 Cursor trace（仅保留每次模型调用最小用量记录）；正常转发零日志，仅 error 级日志写入 `engine.log`，只保留核心转发与压缩估算锚点。
- 切换后 supervisor 在 2 秒内自动重启引擎，当前对话可能中断一次。
- 轻量模式会沿用上次的代理端口（端口占用时回退随机），避免 Grok Build 因端口变化而需要重启。

## 可编辑参数

- 折叠卡片，默认收起；点击标题或右侧箭头展开。收起时标题右侧显示当前运行模式（如「默认模式 · 展开编辑」）。
- 展开后按「运行与引擎 / 接管与集成 / 模型与日志 / 数据保留」四组多行排列；每项旁的 `?` 悬浮显示说明，点击可固定（再点或点击空白处关闭）。
- 参数与默认值：模型目录同步间隔（15 秒）、网关断线容错（60 秒）、引擎日志上限（4 MiB）、调用日志保留（7 天，0=不自动清理）、历史会话保留（0=不自动清理）、接管 Orca 聊天（开启）、显示 Grok Build 官方模型（关闭）。配置写入 `~/.config/magpie-cursor-bridge/bridge-settings.json`。
- 生效时机：运行模式、同步间隔、容错在下一轮循环生效（模式变更会重启引擎）；日志上限在下次后台启动时生效。
- 保留策略由 supervisor 启动独立子进程后台分批执行，不占用主循环、不中断对话、不执行 VACUUM；结果写入 `retention.json` 并显示在控制台「自动清理」一栏。
- `orcaTakeover` 是持久意图：保存后立即应用；Orca 运行中则在它退出后由 supervisor 自动完成，重跑 setup 也遵循该值。

## 模型（显示名、顺序、隐藏、请求格式与预设）

- 独立的「模型」折叠卡片，默认收起，展开才读取模型目录。
- 每个模型一行：拖动行首 `⋮⋮` 调整顺序；勾选「菜单」决定是否在 Grok Build 中显示；填写显示名（输入框旁「默认」按钮可把 Magpie 原名快速填入输入框，可继续修改；留空表示跟随 Magpie 原名）；选择请求格式（未设置 / OpenAI chat-completions / Responses / Anthropic）；设置默认 **Context 预设**、**Effort 预设** 与 **Fast 预设**（跟随默认 / 标准 Context 5 档或模型声明窗口数值 / Low…Max / 开启 Fast 或关闭）；行内「保存」更新该行名称、请求格式与预设；「测试」向 Magpie 网关发送一条极短请求并显示延迟。
- Context / Effort / Fast 预设决定该模型默认变体：新会话以及未在 Grok Build 模型菜单里手动选择过的客户端按预设发送；在 Grok Build 模型菜单里手动改过的偏好（按模型哈希保存在 Cursor 本地）优先级更高，不会被预设或更新覆盖。Fast 预设开启后默认变体带 Fast（更快但消耗更多用量），选择「关闭」固定不使用 Fast。预设保存在 `bridge-settings.json` 与引擎 `model_configs`，插件/引擎更新、重启桥接后保留，不被模型目录重新生成的默认值覆盖。若更新后模型不再支持所选档位（例如自定义数值 Context 与声明窗口不再一致），该行显示「已不受当前模型支持，将回退默认」，引擎回退默认并记录 `model preset is not supported` 日志。
- 顶部搜索框可按模型 ID 或名称过滤；底部「保存全部」一次保存名称、顺序、隐藏项、请求格式与预设。
- 表格按 `modelOrder` 渲染（与 Grok Build 菜单一致，未列入的按目录顺序跟随）。不在 Magpie 已选/连接目录（`pickedModels`）中的模型显示「未连接」徽标，不会出现在 Grok Build 菜单，需先在 Magpie 的 Agents 页面为 Grok Build 勾选。
- Grok Build 自带 Settings → Models 的开关是 Cursor 本地状态，独立于本卡片的「菜单」勾选（关闭的模型会被 Cursor 排到列表末尾并隐藏）。
- 当前连接选中的模型作为默认模型（引擎 0.2.32 起通过显式默认模型提供，不再强制排在菜单第一位）；当前选中的模型即使被隐藏也始终保留，避免路由失效。
- 配置写入 `bridge-settings.json` 的 `modelNames`、`modelOrder`、`modelHidden`、`modelEndpoints` 与 `modelPresets`，只影响传给引擎的目录，模型 ID、路由、计费与连接语义不变。
- 请求格式未设置时保持桥接默认（OpenAI Responses 协议），只有显式选择后才改变该模型的协议；选择 Anthropic 时桥接只做协议映射，不额外附加 thinking 或 effort，思考档位仍由 Cursor 请求决定。
- 模型 ID 由请求 URL 参与计算，切换请求格式后会重新生成该模型 ID；保存后需到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型，否则会出现 Unknown model ID。
- 保存后 supervisor 更新 `effective.json`，引擎热更新模型目录，约 2–4 秒生效。

## 快捷入口

配置目录、数据目录、诊断目录、`engine.log`、`supervisor.log`、`supervisor-error.log`、安装目录、插件目录。

## 日志与诊断

- 折叠卡片可读取三类日志尾部（100–1000 行），按证书、端口、网关、协议、连接停滞、路由等待超时、启动超时、代理改动归类并给出操作建议。
- Windows 后台没有控制台，supervisor 的启动、重启、网关告警与错误会镜像写入 `supervisor.log` / `supervisor-error.log`（4 MiB 轮转），同样可在此读取。
- 「导出诊断包」把状态、设置、版本、平台、保留结果、脱敏日志、**重连/状态时间线**（`timeline`）、**Remote-SSH 状态**（`remoteSsh`）与**请求/会话/工具调用关联摘要**（`associations`，从引擎日志提取 `request_id` / `conversation_id` / `model_id` / `action` / `outcome` / `tool_call_id`）写入 `data/diagnostics/diagnostics-<时间>.json`，并返回文件路径。

## Grok Build 存储

浏览 Grok Build 自己的 `globalStorage/state.vscdb`（不是桥接的 `bridge.db`），用于查清几十 GB 的库花在哪里。

- **概览**：文件 / WAL / 页数 / 空闲页与会话总数。
- **会话列表**：按 `composerHeaders` 索引读取。
  - 可按项目（`workspaceStorage/*/workspace.json` 映射真实路径）、主会话 / 子代理 / 归档筛选；
  - 可按最近 7 天 / 1 个月 / 3 个月 / 半年 / 一年、早于 7 天 / 1 个月 / 3 个月 / 半年或自定义起止日期筛选；也可按已命名 / 未命名与 agent / chat / multitask 模式筛选；
  - 筛选区带标签、统一外观并可一键重置；默认每页 10 条（可选 10 / 20 / 50 / 100），分页显示「第 X / Y 页」；
  - 每行显示 8 位会话 ID（悬停看完整值）与会话体积（列表先渲染，体积随后一次请求合并计算并缓存 5 分钟，不阻塞浏览）。
- **查看会话**：点击「打开」在弹窗中以 Grok Build Chat 式布局查看（用户消息气泡、助手正文、工具单行摘要）：
  - 按 `bubbleId:<composerId>:` 前缀读取消息，流式快照（`/s:<n>`）只计数不列出；
  - Agent 工具调用（`call_*`）默认以单行「动词 + 目标」显示（读取 文件名、搜索文件 glob、执行命令 命令行、子代理 描述），点击展开参数与结果；取消「显示工具调用」可只看对话；
  - 不设分页，滚动到底自动追加，首屏不足一屏时自动补足；「查看原文」在弹窗中查看格式化 JSON（单条服务端截断 512 KB）。
- **体积诊断**：按 Grok Build 官方的 8 个前缀类别统计，**打开面板不会扫盘**：小类点击即精确统计，`Agent 内容块 / 会话数据 / 消息正文 / 文件检查点` 默认用 1/16 十六进制分桶采样估算（约 15–30 秒），也可选择精确统计（内容块类可能数分钟），结果缓存 2 分钟。
- **删除**：会话列表支持勾选（含全选当前页）后批量删除，也可按当前筛选「删除筛选结果」（单次上限 100 个会话）。删除前弹窗统计行数、体积、数据库大小与磁盘可用，并要求勾选「已完全退出 Grok Build」加输入「删除」确认；服务端还会再检测一次 Grok Build 进程，运行中直接拒绝。
- **删除范围**：只限会话自身的数据键（含消息、检查点、请求上下文、代码差异与 `composerHeaders` 行），不触碰 `agentKv:blob`；空间需要「清理与压缩」中的 VACUUM 才会释放，执行前校验临时空间并在完成后显示释放量。
- **官方清理入口**：卡片底部列出 Grok Build 命令面板中的 `Developer: Delete Old Chats`、`Developer: GC Agent KV Blobs`、`Developer: Reclaim Free Space` 并说明其保护范围，本面板不代为执行官方命令。
- **只读连接**：浏览与统计优先用 `-readonly` 连接，Grok Build 运行中可直接查看；Grok Build 退出后其 `-wal` / `-shm` 会被清理，此时自动回退为带 `PRAGMA query_only` 的只读语义连接（语句层拒绝任何写入），因此关闭 Grok Build 后仍能浏览、选择并删除会话。
- **写操作保护**：删除与压缩是显式写操作，执行前强制检测 Grok Build 进程，运行中直接拒绝。

## 最近调用

`GET /api/calls?limit=25&errors=1` 读取 `llm_calls` 最近 25/50/100 条，返回时间、模型、状态、耗时、token（入/出/总）与脱敏错误摘要；只读查询走 `created_at_ms` 索引，不扫描请求正文。控制台不展示该数据，需要时直接调接口。

## 版本更新

- 「检查更新」每次点击强制查询 GitHub latest Release（10 秒内重复点击复用结果），结果统一用弹窗展示（已是最新、发现新版本或检查失败），不再走顶部信息条。
- 弹窗以「当前版本 → 最新版本」对比显示并带发布日期；发现新版本时点「立即升级并重启」，源码安装（origin 匹配本仓库）会执行 `git fetch` + `--ff-only` 合并 tag + `setup.command` 自动重启后台，失败原因显示在弹窗内；`--ff-only` 遇到本地改动冲突会拒绝合并而不是覆盖。其他安装方式提供 Release 页面入口。
- GitHub API 限流或不可达时自动回退到 Release 网页重定向取版本号，不消耗 API 配额；版本比对只看当前运行实例与 GitHub Release，不读取插件市场索引。

## 分层自检

同卡片中的「运行自检」依次检查插件版本、Magpie 连接、引擎 PID、代理端口、MITM 证书链路、网关目录，以及可选的极短模型请求（默认勾选，可能计费）。结果以检查表显示并给出失败层；覆盖到模型层，Grok Build 的 Bidi/RunSSE 原生往返仍由构建侧的 `magpie_smoke` 示例覆盖。

## Grok Build 版本

控制台读取本机 Grok Build 安装版本，与已实测范围 3.28.x–3.36.4 比较；超出范围显示「未验证」并提示先运行自检。

## 账号

- **当前账号**：显示 `真实账号（邮箱）`、`虚拟账号（cursor@ai.com）` 或 `未登录`；顶部醒目提示按模式区分颜色：真实账号为绿色「真实账号登录，功能更加完整」，虚拟账号为琥珀色「虚拟账号：部分功能无法使用」（官方插件市场、云端 MCP、云端技能、Code Indexing 需真实账号登录）。
- **使用虚拟账号（免登录）**：切到虚拟账号前自动备份当前真实账号凭据（`cursorAuth/%`、`cursor.accessToken` 与 Statsig 缓存）到桥接数据目录 `account-backup.json`（权限 0600）；虚拟账号可使用 Magpie 模型与本地工具（浏览器控制、Computer Use 等）。
- **切回真实账号**：从备份恢复原值并删除备份；没有备份时按钮为「退出虚拟账号（去登录真实账号）」，会移除虚拟账号字段，重新启动 Grok Build（Cursor）后可登录真实账号。
- **二次确认与自动重启**：点击切换后弹窗提示「需要重启 Grok Build（Cursor）」；点「确认并重启」后控制台自动退出 Grok Build（Cursor）→ 切换账号 → 自动重新启动 Grok Build（Cursor）（若当前未运行则直接启动）。未保存的编辑会先被关闭，请先保存；Grok Build 状态行会提示「运行中（切换时将自动重启）」。若自动退出失败（超时）切换会中止并提示手动退出。
- **实现**：前端弹窗确认 → `POST /api/account/switch` → 服务端 `quitCursor()`（`lib/platform.js` 的 `cursorQuitFor` / `cursorForceQuitFor`；优雅退出超时后强制结束）→ 引擎 `POST /__byok-api__/account/switch` → `launchCursor()`（`cursorLaunchFor`）；状态读取 `GET /api/account` → 引擎 `GET /__byok-api__/account`。

## 实时执行过程（独立页）

控制台页头的「实时执行」进入独立页面 `/execution.html`（也可访问 `/execution`）：只读本机 `bridge.db`，约每 1.2 秒轮询一次，用 **Cursor Agent 风格**展示本机 Grok Build（Cursor）IDE 的真实执行过程（默认模式；轻量模式不落盘，页面顶部会提示数据可能停滞）。

- **布局**：左侧「最近会话」列出最近 20 个**主会话**（运行中置顶并高亮，显示状态与相对更新时间）；右侧为执行流（顶部面包屑 + 状态、会话摘要、主/子代理切换条、时间线、底部只读提示）。窄屏（≤860px）会话列表变为横向滚动卡片。
- **自动跟随**：默认勾选「跟随活跃」，自动选中最近的活跃主会话；手动点击主会话、子代理或标签后暂停跟随，可重新勾选恢复。当前选择写入 URL `?conversation=<会话 ID>`，刷新/收藏后保持。
- **主会话与子代理**：子代理会话**不在**左侧列表出现。主会话中的 `Task` 工具调用渲染为可点击的子代理卡片（标题取 Task `description`，显示运行中/已完成/耗时 + 「查看子代理 →」）；点击进入子代理会话后，顶部标签条可在「主会话 / 各子代理」间直接切换，面包屑提供「← 返回主会话」。子代理关联规则：已完成 Task 取其结果中的 `Subagent ID: <会话 ID>`（权威）；未完成（pending）Task 用 prompt 与子代理首条 `<user_query>` 匹配（按启动时间就近选择）；被取消或未产生子代理的 Task 不关联。子代理标题展示 Task 的 `description`。
- **执行流组件（Cursor 风格移植）**：
  - 用户输入：圆角描边卡片，超过 900 字折叠并显示「展开全部（N 字）」；
  - 每轮：`第 N 轮`、模型徽标、耗时与 token；`思考` 折叠行（展示首字/字数），点击展开思考正文；
  - 助手正文按安全 Markdown 渲染（段落、标题、列表、表格、代码块、引用、加粗、行内代码、http(s) 链接），全部以 DOM 节点构建；
  - 文件卡片：`Write` 为全新增 diff（文件类型徽标、文件名、路径尾、`+N`、行号与绿色新增行）；`StrReplace` 为删除/新增 diff（按公共前后缀裁剪，`+N -M`，标注起始行号与 `replace_all`）；`Delete` 为删除卡片；
  - `Read` 文件卡片：显示路径/读取范围/行数/耗时，展开为带行号的只读代码视图；
  - `Shell` 终端卡片：`description` + 命令摘要，展开显示完整命令与输出；
  - `Grep` / `Glob` / `WebSearch` / `WebFetch` 搜索卡片：参数与结果；
  - `Task` 子代理卡片（可点击进入子代理，另有「任务详情」折叠查看 prompt 与结果）；
  - `AskQuestion` 提问卡片：展示表单 `title`、每个问题的 `prompt` 与选项，回答按 `question_id: option_id` 映射回「问题 → 所选选项」；
  - `TodoWrite` 待办清单卡（✓ 完成划线 / ◐ 进行中 / ○ 待办，合并更新标注）；`UpdateCurrentStep` 步骤更新卡（当前步骤 + 已完成 + Markdown 总结）；
  - MySQL MCP（`list_databases` / `list_tables` / `execute_query` 等）：数据库卡片，展示 SQL 与结果；结果为 JSON 行数组时自动渲染为可滚动表格（最多 200 行 / 12 列，超出给出行列数提示）；`*datetime-get_current_datetime` 当前时间卡（摘要直接显示时间）；`computer_screenshot` / 电脑控制卡（失败信息红色展示）；其余未知或 MCP 工具用通用工具卡（扳手图标，参数与结果）；
  - 进行中条：`思考中…`（起点取运行中 `llm_calls.created_at_ms`）、`等待工具结果…`（`tool_rounds.status = pending`，可能正在执行长命令或等待审批）、`等待客户端响应…`，每秒跳秒；
  - **移动端阅读**：≤860px 时左侧会话改为顶部横向滚动卡片、顶栏吸顶、卡片摘要换行显示（副标题/命令行/路径折到第二行，工具卡触控高度 ≥42px）、代码与 diff 区块横向滑动且不带动页面、底部右下角提供「思考中 / 等待工具 · 回到最新」浮钮（长距离瞬时定位，短距离平滑），进行中状态在阅读历史步骤时始终可见。
- **字段级截断与结构化参数**：`tool_rounds` 文本、`tool_round_calls` 参数/结果在 SQL 中按字段截断（单字段上限 32,768 字符，返回原始长度并标记 `truncated`，不切 JSON 原文）。`arguments_json` 另由 SQLite 抽取为 `fields`（`path` / `contents` / `old_string` / `new_string` / `command` / `description` / `prompt` / `pattern` / `url` / `query` / `sql` / `questions` / `todos` / `current_step` / `completed_subtitle` / `final_summary` / `timezone` 等，各带长度与截断标记，`contentsLines` 给出未截断全文行数），大参数 `Write` 仍能正确渲染、统计 `+N` 行并预览 diff。
- **接口**：`GET /api/execution/state?conversation=<id>&etag=<指纹>`，与其它 `/api/*` 共用控制令牌。`sessions` 仅返回主会话（最多 20 个，运行中优先）；`trace.navigation` 给出 `mode`（`main`/`subagent`）、`parent` 与 `subagents` 列表；`Task` 调用的 `call.subagent` 指向关联子会话。`etag` 是会话列表、时间线与 `mode` 的指纹，未变化时只返回 `{unchanged: true, etag, now, mode}`；`bridge.db`（含 WAL/SHM）文件签名未变时服务端直接命中缓存（4 秒 TTL 兜底）。
- **只读与安全**：不写入 `bridge.db`，不向 Grok Build（Cursor）发送任何控制指令；页面含本机命令、文件路径与输出等敏感内容，仅监听 127.0.0.1 且必须携带控制令牌，请勿外传。全部数据库文本以 `textContent`/DOM 节点写入，无 `innerHTML`。
- **规模参考**：74 轮的大子代理 trace 约 1.5 MB、服务端读取约 190 ms；会话列表、时间线变化才会触发全量响应，轮次间静止期走指纹/文件签名快路径（约 99 B）。
