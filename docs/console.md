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
14. [实时执行（独立页入口与配置）](#实时执行独立页入口与配置)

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

## 实时执行（独立页入口与配置）

实时执行页本身由独立服务（`control/execution-server.js`，默认监听 `0.0.0.0:3590`，局域网可访问）提供，**不在控制台内渲染**；控制台只保留入口按钮与配置。

- **页头「实时执行」按钮**：未配置远程链接且本机服务未运行时，先调用 `POST /api/execution-service/start` 交给桥接后台托管启动，再调用 `POST /api/open`（`target: execution`）用系统默认浏览器打开执行页；配置了「远程控制链接」时直接打开该链接。启动或打开失败（桥接后台未运行、端口被占用、无可用打开命令等）会在顶部提示。
- **折叠卡片「实时执行」**：
  - **服务状态与启停（由桥接后台托管）**：卡片内状态卡展示当前状态（运行中 / 启动中… / 未启动 / 桥接后台未运行）、监听地址、PID、托管方式（由桥接后台托管 / 外部启动）、自动重启次数与最近错误；操作按钮提供「启动服务」「停止服务」「重启服务」「刷新状态」：
    - 启动：写入持久意图 `executionService: on`，由桥接后台监管进程在配置端口拉起（`/healthz` 现在同时返回 `pid`，供状态显示与外部进程定位）；桥接后台未运行时禁用并提示先恢复桥接后台；
    - 停止：写入 `off`；由监管进程停止托管子进程；对外部启动的执行服务会按 `/healthz` 的 pid 或端口监听进程（校验命令行包含 `execution-server`）停止；桥接后台未运行时也可直接停止在运行的监听进程；
    - 重启：写入 `off` 等待旧进程（托管的或被停止的、PID 会变化）退出后写入 `on`，由桥接后台拉起新的托管进程；需要桥接后台正在运行，否则返回 `409 supervisor-not-running`；
    - 监管器发现外部启动的 `execution-server` 监听在配置端口时也会自动接管（按 `/healthz` pid 或端口定位），避免启动时端口冲突。
  - **服务状态与启停（由桥接后台托管）**：点「启动服务」/「停止服务」只在 `bridge-settings.json` 写入持久意图 `executionService: on/off`，真正的进程由**桥接后台监管进程**（`bridge.js supervise` 的 `reconcileExecutionService` 钩子）托管：
    - 意图 `on` 时在配置端口拉起 `control/execution-server.js`（子进程输出追加 `execution-service.log`）；
    - 进程异常退出时按指数退避自动重启（1s→2s…上限 30s）；连续 3 次 `/healthz` 健康检查失败会杀掉并重启；端口设置变化时自动在旧端口停止、新端口拉起；
    - 意图 `off` 或桥接后台停止（SIGTERM/重启）时停止执行服务，并保留意图状态以便桥接下次启动时恢复；
    - 状态由监管器发布到 `execution-service.json`（`managedBy: bridge-supervisor`、`desired`、`running`、`pid`、`port`、`restarts`、`lastError`、`updatedAt`），重启后可接管仍在运行的既有子进程。
  - 展开卡片自动探测状态并显示 `运行中 · 0.0.0.0:<端口> · PID` / `启动中…` / `未启动` / `桥接后台未运行`，并在状态卡提示本机与局域网访问地址（`本机：http://127.0.0.1:<端口>/ · 局域网：http://<本机局域网IP>:<端口>/`）；提供「启动服务」「停止服务」「重启服务」「刷新状态」按钮。**桥接后台未运行时**（`supervisorRunning: false`）启动按钮禁用并提示先在顶部点「启动」，启动/停止接口返回 `supervisor-not-running`，不会拉出无人看管的进程；外部手动启动的服务标记为「外部启动」且不提供停止。修改端口并保存后，桥接后台会在下一轮 reconcile 自动把托管服务切到新端口。
  - **服务端口**：默认 `3590`，范围 1024–65535；写入 `bridge-settings.json` 的 `executionPort`。控制台启动服务时按该端口传入 `--port`；命令行手动运行 `node control/execution-server.js` 且未显式指定 `--port`（或环境变量 `CURSOR_BRIDGE_EXECUTION_PORT`）时也读取此端口。
  - **局域网访问**：执行服务默认绑定 `0.0.0.0`，同一 Wi-Fi 下的手机/电脑打开状态卡显示的局域网地址或扫码即可访问（页面通过相对路径访问 API，不依赖 localhost）。状态卡将「本机」与「局域网」地址分两行展示（URL 可整段选中复制）；服务运行且存在局域网 IPv4 地址时，右侧自动生成对应的二维码（`control/qr.js` 纯前端字节模式 M 级编码，版本 1–10，无外部依赖、离线可用，SVG 内联渲染），手机扫码即可打开执行页；无可用地址或服务未运行时显示提示/隐藏二维码。`readExecutionServiceStatus` 额外返回 `lanUrls`（物理网卡优先的可用 IPv4 地址，排除 `169.254.*` 链路本地地址与常见虚拟网桥/隧道）；`--host 127.0.0.1` 或环境变量 `CURSOR_BRIDGE_EXECUTION_HOST=127.0.0.1` 可收紧为仅本机回环。Host/Origin 校验保留：只接受 `localhost` / `127.0.0.1` / `[::1]`、本机网卡地址、`os.hostname()`（含 `.local`）及显式绑定地址，`evil.example` 等公共域名仍返回 421/403 以防 DNS rebinding；每进程令牌与 CSP 也保持不变。**安全提示**：页面内联控制口令，同一局域网内能访问该端口的人即可查看并控制会话（输入、停止、回答提问），请仅在可信局域网开启；后续远程访问会再引入独立鉴权。
  - **远程控制链接（预留）**：`executionRemoteUrl`，可为空；非空时必须是 `http://` 或 `https://` 地址（≤500 字符）。填写后页头按钮优先打开该链接，留空打开本机地址；远程访问与控制能力将在后续版本接入。
  - 保存通过 `POST /api/settings` 即时写入，不需要重启桥接；卡片标题右侧显示当前保存的 `端口 N` 与是否已配置远程链接，卡片内显示本机/局域网地址与启动命令提示。

### 实时执行页：输入、停止与提问回答（第二阶段）

执行页除读取 `bridge.db` 外，还可通过本机 Cursor Agent Host（`~/.grok/agent-host-daemon/daemon.sock` 的 `agent.v1.AgentHostService` Connect 接口）下发控制动作；不修改 Cursor 数据库，也不依赖 Magpie 宿主：

- **新建会话**：侧栏「＋ 新建会话」弹层可选或直接输入工作区路径（候选项来自项目列表的自定义下拉：名称 + 完整路径，无重复；冷启动无会话时也可输入绝对路径）、5 种运行模式（Agent / Plan / Debug / Multitask / Ask）、模型以及模型参数（上下文大小 200K–1M、推理深度 Low–Max、Fast 开关，选项来自 Agent Host `ListModels` 的参数定义/默认变体）与提示词；提示词支持「全屏输入」按钮打开全屏编辑层（与弹层草稿双向同步、`/` 菜单与 Ctrl/⌘+Enter 开始会话、底部实时显示工作区/模式/模型/参数摘要、Esc/关闭退出）；在提示词里输入 `/` 弹出斜杠菜单，可切换运行模式、选择自定义命令（`<workspace>/.cursor/commands`、`~/.cursor/commands`）或技能（`ListSkills`，技能与命令内容随消息附加到 `selectedContext`）；模式/模型/参数/工作区会记忆上次选择。
- **延续会话**：会话详情底部输入框（桌面内嵌、移动端 fixed 底部）上方胶囊工具条可快速切换运行模式、模型、上下文大小、推理深度与 Fast（初始化自会话当前模式——经 `AttachSession` 读取 conversationState.mode——及 `requestedModel`，发送时随 `mode` / `requestedModel` 一起下发并写回偏好）；上下文占用以圆环显示占用百分比（≥70% 琥珀、≥90% 红色，<1% 显示 `<1%`），点击圆环弹出详情（最近一次请求输入 token、所选上下文窗口、占用比例）；输入框旁「全屏输入」按钮打开全屏编辑页（与输入框双向同步草稿、支持 `/` 菜单与 Ctrl/⌘+Enter 发送、Esc/关闭退出）；运行中可点「■ 停止」经 `InterruptTurn` 中断当前回合；输入 `/` 同样支持模式、命令与技能。输入框与弹层内滚动条隐藏；全页所有下拉（新建会话、会话设置、桌面输入栏工具栏）统一由自定义选择器渲染（保留原生 `<select>` 作为状态与无障碍后端，触发按钮 + 浮层选项；桌面为锚定浮层，移动端为底部弹层大触控项，支持键盘 ↑/↓/Home/End/Enter/Esc 与选中标记，避免移动端原生 select 弹层错位）；移动端输入栏改为一行当前设置摘要（模式/模型/上下文/推理/Fast 胶囊）加占用圆环，点按摘要打开与「新建会话」同风格的「会话设置」底部弹窗调整模式、模型与参数。
- **回答提问**：`AskQuestion` 等待回答时，服务通过 `WatchSessionInteractions` 获取待处理交互；回答面板停靠在输入框上方（`#askDock`，高度 60% 视口、内容区滚动、底部固定「提交回答」），支持单选/多选/自由输入；时间线中的提问卡片保留为只读摘要并提示在输入面板作答；提交经 `RespondToInteraction` 下发后会话继续，`GET /api/execution/state` 合并 `interactions` 并参与 etag 计算。
- **最终回答展示**：无工具调用的最终模型回复存放在 `messages` 表（`origin=assistant`），执行轨迹会将其作为最后一个轮次展示。
- 相关接口（均需页面控制口令）：`GET /api/execution/options`、`POST /api/execution/sessions/new`、`POST /api/execution/message`、`POST /api/execution/interrupt`、`POST /api/execution/interactions/respond`。
