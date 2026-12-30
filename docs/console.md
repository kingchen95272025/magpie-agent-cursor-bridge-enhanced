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
14. [远程控制（独立页入口与配置）](#远程控制独立页入口与配置)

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
- **AI 辅助提示词**：新增「AI 辅助提示词」折叠卡片，分别编辑远程控制页「优化提示词」与「生成提交信息」的系统提示词。内置默认提示词取自 Alma（MIT，见 `THIRD_PARTY_NOTICES.md`；优化提示词含编码场景语境，优化器会基于服务端提供的工作区现状、Cursor Rules 与全局 User Rules 上下文重写草稿，实现类需求按「对标与参考 / 功能点 / 需求范围」分点输出；提交信息为 Conventional Commits 简体中文，第一行标题、空行后 `- ` 要点正文），卡片默认展示内置文本；整段修改并点击「保存 AI 辅助提示词」后整套覆盖默认，留空或「恢复默认提示词」后保存即回到内置默认。保存写入 `bridge-settings.json` 的 `aiAssist.promptOptimize` / `aiAssist.commitMessage`（各 ≤16,000 字符，空串 = 使用默认），无需重启引擎，下一次点击即生效；默认提示词文本由控制台服务下发（`GET /api/settings` 与 `/api/status` 的 `promptDefaults`），前端不重复维护。卡片标题右侧显示「默认提示词 / 已自定义提示词」。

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

顶部「刷新状态」重新读取运行信息；「检查更新」读取 GitHub 最新版本；「刷新页面」获取新的控制口令；「GitHub」通过本机默认浏览器打开项目仓库（地址取自 `package.json` 的 `homepage` / `repository`，未配置时自动隐藏）。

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

## 远程控制（独立页入口与配置）

> **Beta**：远程控制已支持**连接密钥**与**公网访问**（Cloudflare 快速隧道 / 固定域名 Token / 固定域名本地配置），控制台页头「远程控制」按钮与卡片标题保留 Beta 徽标。使用步骤与排障见 [远程控制使用说明](remote-control.md)，实现与安全设计见 [远程控制实现技术方案](remote-control-design.md)；当前行为见下方「0.3.37 远程控制升级」。
>
> **0.3.28 远程控制页 UI 与交互更新（方案 C「通透浮岛」）**：双主题 Bento 卡片化视觉（浅色 `#F1F4F9`+钴蓝 / 暗黑 `#101217`+冰蓝）、桌面两行面包屑、侧栏品牌区与实心蓝「新建会话」、搜索框与状态筛选胶囊（不污染持久化布局）、手机会话卡左滑钉住/删除、输入行 44px 上下文圆环与内嵌透明全屏钮、运行中红底白方块停止圆钮、Ask 面板可最小化为胶囊、底部留白由 `--cx-composer-h` 动态计算、新建会话运行模式大网格卡。详见 CHANGELOG 0.3.28。
>
> 远程控制页本身由独立服务（`control/execution-server.js`，默认监听 `0.0.0.0:3590`，局域网可访问）提供，**不在控制台内渲染**；控制台只保留入口按钮与配置。

### 0.3.37 远程控制升级：连接密钥、公网隧道与文档入口

- **连接密钥与访问控制**：`bridge-settings.json` 新增 `executionAccessRequired`（总开关，首次新增密钥自动开启）、`executionAccessKeys`（多密钥列表，上限 20，条目 `{id,name,key,enabled,createdAt}`）、`executionDefaultKeyId`（默认密钥，缺省回退首个启用项）。执行服务所有 `/api/*` 统一校验：开启后先验证连接密钥/会话 Cookie（`POST /api/execution/auth`，`X-MagpieBridge-Key` 头或 `bridge_exec_session` HttpOnly Cookie），再验证 per-process 页面令牌；`executionAccessRequired=true` 且无启用密钥时所有 API 401（fail-closed），配置损坏/不可读返回 503。禁用、删除、重新生成密钥下一请求即失效；按来源限流（远程 `CF-Connecting-IP`、其它 socket 地址）；HTML 不再内联 token（鉴权后下发，CSP 改为 `script-src 'self'`，加 `Referrer-Policy: no-referrer`）。
- **链接与二维码**：`#k=<默认密钥>` 以 URL fragment 拼接（不进服务器/Cloudflare 日志）；控制台本机/局域网/公网地址行、复制按钮、二维码（优先公网地址、否则首个局域网地址）、页头「远程控制」按钮（`executionOpenUrl`）统一携带；拼装后超过 213 字节隐藏二维码并提示改用复制链接。
- **公网隧道**：`executionTunnel`（off/on 意图）+ `executionTunnelProvider`（`quick` / `named-token` / `named-config`）+ `executionTunnelHostname` + `executionTunnelConfigPath` + `executionTunnelBinary`；新模块 `lib/execution-tunnel.js` 由桥接监管器托管（`reconcileExecutionTunnel`），状态写 `execution-tunnel.json`、日志 `execution-tunnel.log`。开启前置：访问控制已启用且有启用密钥（否则不启动）、执行服务健康、cloudflared 可用；禁用/删除全部密钥、关闭访问控制会自动停止隧道。快速隧道抓取随机 `trycloudflare.com` 地址并回填 `executionRemoteUrl`；固定域名写 `https://<hostname>`；崩溃退避重启并换址；固定域名端口变化给出告警；停止时清空自动回填值。命名隧道 Token 存 `<config>/execution-tunnel.token`（0600），经 `TUNNEL_TOKEN_FILE` 传给 cloudflared（不进 argv），接口只回 `tokenSet`。
- **快速隧道地址变化邮件通知（0.3.39）**：`bridge-settings.json` 新增 `executionNotifyEmail`（off/on）、`executionNotifyEmailTo`（收件邮箱，留空发给发件邮箱）、`executionNotifySmtpHost`、`executionNotifySmtpPort`（默认 465，1–65535）、`executionNotifySmtpUser`（SMTP 账号/发件人）；SMTP 授权码存 `<config>/execution-tunnel-mail.json`（0600），不进设置 JSON、不进日志、接口只回 `passwordSet`。新模块 `lib/mail-notify.js` 用本机 `curl` 发信（`--config -` 经 stdin 传配置，授权码不进 argv；465 走 `smtps://`，其它端口 `smtp://` + `ssl-reqd`），邮件正文只含裸地址与新/旧地址、时间、重启次数，不含 `#k=` 连接密钥。隧道管理器（`lib/execution-tunnel.js`）在快速隧道首次拿到地址与每次换址时发送：`execution-tunnel.json` 持久化 `lastNotifiedUrl`/`lastNotifyAt`/`lastNotifyError`/`pendingNotifyUrl`；10 分钟冷却窗口内只保留最新待发地址（`pendingNotifyUrl`），冷却结束后由下一轮 reconcile 补发；失败约 60 秒后重试、最多 3 次（新地址到达会重置），全程 fire-and-forget 不阻塞状态机。固定域名隧道不发送。`GET /api/execution-tunnel` 增加 `notify` 对象；新增 `POST/DELETE /api/execution-tunnel/mail-password`、`POST /api/execution-tunnel/test-mail`（控制台立即发送测试邮件并回执）。
- **主机名称与多机区分（0.3.40）**：`bridge-settings.json` 新增 `hostLabel`（≤60 字符，去首尾空白、拒绝控制字符；留空回退 `os.hostname()`）；`bridge-settings.js` 的 `hostIdentity()` 统一返回 `{name, system, custom}`。`/api/status` 的 `overview.host` 与 `GET /api/execution/state` 的 `host`（完整与 `unchanged` 响应均携带，不破坏 etag 缓存）返回主机身份。控制台页头标题旁徽标（`#hostBadge`，悬停显示系统主机名）与浏览器标签页标题带主机名；「远程控制」卡片顶部新增「本机主机名」设置（显示系统主机名、留空即用系统主机名，保存后即时刷新徽标，状态轮询不覆盖未保存输入）。手机执行页侧栏品牌行与详情顶栏新增主机名徽标（`#sideHostTag`/`#topHostTag`）并同步标签页标题。地址变化邮件与测试邮件主题带主机名（`【Grok Build 桥接】<主机名> · 快速隧道地址已更新` / `邮件通知测试`），正文含 `主机：<名称>（系统主机名）`（相同则只写一次）。
- **快速隧道启动超时兜底（0.3.40）**：快速隧道启动后 45 秒（`QUICK_START_TIMEOUT_MS`）仍未抓到 URL 时，`reconcileOnce` 终止卡住的 cloudflared 进程（`restarts+1`、`lastError` 记「快速隧道启动超时（45 秒内未分配到地址），正在自动重启」）并按崩溃退避（1s→30s）自动重启；恢复正常后照常触发地址变化通知。
- **快速隧道 HTTP 429 限流（0.3.46）**：cloudflared 输出 `quick tunnel provisioning failed with status 429`（或 `failed to request quick Tunnel ... 429`）时判定为 Cloudflare 对当前网络出口 IP 的创建限流：`restarts+1`、`lastError` 记中文说明（含「HTTP 429 Too Many Requests」「固定域名隧道」指引）；使用独立退避 30s→60s→120s→240s→5min 封顶（`QUICK_RATE_LIMIT_BACKOFF_MS` / `QUICK_RATE_LIMIT_MAX_BACKOFF_MS`），不再走 1s→30s 崩溃退避；`rateLimitedUntil` 冷却在控制台 off→on / 重启隧道 / 配置变化与桥接重启间保持（`execution-tunnel.json` 持久化），拿到地址 / 非 429 退出 / 启动超时 / spawn 失败 / 切换固定域名时清零。状态文件与 `GET /api/execution-tunnel` 新增 `retryAt`（下次自动重试时间 ISO），控制台错误提示按它追加「约 N 秒后自动重试」。
- **动态密码（TOTP，0.3.41）**：每个连接密钥可独立绑定动态密码（Microsoft Authenticator 等标准 TOTP，免域名、离线校验）。密钥行新增「认证方式」分段切换（仅连接密钥 / 仅动态密码 / 连接密钥 + 动态密码；未绑定时后两档呈灰态，点击直接打开绑定对话框）与绑定状态（状态点：未绑定灰 / 已绑定绿；剩余恢复码）、「绑定动态密码 / 重新绑定 / 解绑」；绑定对话框展示本地渲染的 `otpauth://` 二维码、手动密钥、6 位确认输入框，成功后一次性展示 8 个恢复码（`#executionTotpDialog`）。`executionAccessKeys[]` 新增 `authMode`（默认 `key`）；密钥 secret / 恢复码哈希 / `lastStep` 存 `<config>/execution-totp.json`（0600），不进设置 JSON、日志与接口回显；`GET/POST /api/execution-totp`（`begin` / `confirm` / `cancel` / `remove`），`overview.executionTotp` 返回脱敏绑定状态；执行页登录遮罩先选三种模式（连接密钥 / 动态密码 / 连接密钥 + 动态密码，记住上次选择）再显示对应输入框：动态密码模式只填 6 位码（或恢复码）即可登录「仅动态密码」设备（服务端在已启用的仅动态密码设备中匹配）；连接密钥模式下输入需要动态码的设备密钥会按 `totp_required` 自动切到对应模式并预填密钥；链接与二维码不再携带 `#k=`，旧的 `#k=` 链接仍兼容；登录门显示期间暂停轮询且不被 401 / `visibilitychange` 重置步骤；`POST /api/execution/auth` 接受 body `{totp}`。执行页新增「退出」按钮（手机列表页侧栏顶部、桌面与手机详情页右上角），调用 `POST /api/execution/auth/logout` 让本机会话 Cookie 过期并回到登录遮罩；地址变化邮件通知保留 10 分钟冷却（崩溃/超时自动重启），但手动重启桥接控制台、重启隧道、启停或重启执行服务、端口或隧道方式变更等操作绕过冷却立即发送新地址。详见 [远程控制使用说明](remote-control.md) 3.1 与 [实现技术方案](remote-control-design.md) §6.9。
- **cloudflared 获取**：优先级 `CURSOR_BRIDGE_CLOUDFLARED` 环境变量 → `executionTunnelBinary` 设置 → `<config>/tools/cloudflared`（下载位置）→ PATH；控制台「安装 cloudflared」按平台从 GitHub Release API 取资产，**必须**取得 `digest: sha256:…` 才下载，`defaultDownload`（curl/代理/续传）后校验 sha256、安全解包/复制、`--version` 探测并原子落盘（0700）。
- **放行与安全**：`executionRemoteUrl` 仅接受 https（拒绝凭据与 `#`）；`armed` 时才把该 origin 加入 Host/Origin 白名单（Host 支持无端口 443）；拒绝 `Origin: null`；非回环 `/healthz` 只返回 `{ok:true}`；保存设置日志脱敏（`key` → `***`）；设置写入统一跨进程锁（`patch`）；执行页无有效会话时显示「需要连接密钥」遮罩，输入密钥后解锁。
- **控制台交互与文档入口**：「远程控制」卡片按步骤渐进式排列（执行服务 → ① 连接密钥 → ② 公网访问 → 手机扫码）；字段与提示按条件出现；「管理」面板支持新增/手动输入/启用开关/显示/复制密钥/复制链接/设为默认/重新生成/删除（二次确认）；新增可复用确认弹窗（`#executionConfirmDialog`）；卡片右上角「使用说明」打开内置 `#remoteDocsDialog`（快速上手 6 步 + 安全提示），「完整说明」经 `POST /api/open` 的 `docs-remote` 目标打开本仓库 `docs/remote-control.md`；密钥管理 API `POST /api/execution-keys`（`add/update/regenerate/remove/set-default/set-required`，关闭访问控制同时 `executionTunnel=off`）；隧道 API `GET /api/execution-tunnel`、`POST /api/execution-tunnel/start|stop|restart|install`、`POST/DELETE /api/execution-tunnel/token`。详见 [远程控制使用说明](remote-control.md) 与 [实现技术方案](remote-control-design.md)。

- **页头「远程控制」按钮（带 Beta 徽标）**：未配置公网远程控制链接且本机服务未运行时，先调用 `POST /api/execution-service/start` 交给桥接后台托管启动，再调用 `POST /api/open`（`target: execution`）用系统默认浏览器打开执行页；配置了公网远程控制链接（托管隧道或外部入口）时直接打开该链接；链接自动带上默认连接密钥的 `#k=` 片段。启动或打开失败（桥接后台未运行、端口被占用、无可用打开命令等）会在顶部提示。
- **折叠卡片「远程控制」（Beta）**：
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
  - **服务端口**：默认 `3590`，范围 1024–65535；写入 `bridge-settings.json` 的 `executionPort`。端口设置在卡片标题右上角内联输入（`#executionPort`，点击/聚焦自动展开卡片，Enter 直接保存），提示气泡说明端口范围与生效方式；保存按钮位于卡片底部右侧（提示文本在左、按钮靠右）。控制台启动服务时按该端口传入 `--port`；命令行手动运行 `node control/execution-server.js` 且未显式指定 `--port`（或环境变量 `CURSOR_BRIDGE_EXECUTION_PORT`）时也读取此端口。
  - **局域网访问**：执行服务默认绑定 `0.0.0.0`，同一 Wi-Fi 下的手机/电脑打开状态卡显示的局域网地址或扫码即可访问（页面通过相对路径访问 API，不依赖 localhost）。状态卡将「本机」与「局域网」地址分两行展示（URL 可整段选中复制）；服务运行且存在局域网 IPv4 地址时，中间自动生成对应的二维码（`control/qr.js` 纯前端字节模式 M 级编码，版本 1–10，无外部依赖、离线可用，SVG 内联渲染），手机扫码即可打开执行页；无可用地址或服务未运行时显示提示/隐藏二维码。`readExecutionServiceStatus` 额外返回 `lanUrls`（物理网卡优先的可用 IPv4 地址，排除 `169.254.*` 链路本地地址与常见虚拟网桥/隧道）；`--host 127.0.0.1` 或环境变量 `CURSOR_BRIDGE_EXECUTION_HOST=127.0.0.1` 可收紧为仅本机回环。Host/Origin 校验保留：只接受 `localhost` / `127.0.0.1` / `[::1]`、本机网卡地址、`os.hostname()`（含 `.local`）及显式绑定地址，`evil.example` 等公共域名仍返回 421/403 以防 DNS rebinding；每进程令牌不再内联到页面（改为鉴权通过后经 `/api/execution/auth` 下发）；配置连接密钥后本机/局域网/公网访问统一校验（详见 0.3.37 小节与 [远程控制使用说明](remote-control.md)）。
  - **公网远程控制**：`executionRemoteUrl` 仅接受 `https://` 地址（≤500 字符，拒绝用户名密码与 `#`）；托管隧道开启期间由监管器自动回填并锁定输入（快速隧道为随机 `trycloudflare.com` 地址，固定域名为 `https://<hostname>`），外部入口可在停止隧道后手动填写；停止隧道时清空自动回填值。详细步骤见 [远程控制使用说明](remote-control.md)。
  - **保存**：`POST /api/settings` 即时写入（不需要重启桥接）；端口设置位于卡片标题右侧；卡片内显示本机/局域网/公网地址（带默认连接密钥）与二维码。

### 实时执行页：输入、停止与提问回答（第二阶段）

执行页除读取 `bridge.db` 外，还可通过本机 Cursor Agent Host（macOS/Linux 为 `~/.grok/agent-host-daemon/daemon.sock`，Windows 为命名管道 `\\.\pipe\grok-build-desktop-<用户名>-<sha256(小写 daemon 根目录)前 12 位>`，如 `\\.\pipe\grok-build-desktop-admin-<hash>`；按 daemon 根目录推导并以系统管道枚举兜底）的 `agent.v1.AgentHostService` Connect 接口下发控制动作；不修改 Cursor 数据库，也不依赖 Magpie 宿主：

- **侧栏项目管理**：当前查看的主会话（或子代理所属主会话）存在子代理时，在对应会话行下方显示可折叠的缩进「子代理」树（头部显示数量与运行中数量；默认收起，点击标题展开/收起，展开状态持久化于 `expandedSessionSubagents`；运行中的子代理优先，其余保持原顺序，点击已完成的子代理只高亮并标注「当前」，不会改变列表顺序或跳位），点击任一条目直接跳转到该子代理会话。移动端列表头右侧关闭按钮在跟随模式或未显式记录会话时，回退使用当前选中会话（`closeListTarget`）作为返回目标，避免按钮消失；桌面端左侧栏右缘可拖动调整宽度（范围 260–560px、主区至少保留 420px，持久化 `bridge-execution-sidebar-width`，双击/回车恢复 294px，左右方向键微调，移动端隐藏拖柄）。顶栏右侧提供暗黑/浅色主题切换按钮（`#themeToggle`，移动端列表页则由侧栏头部的 `#sidebarThemeToggle` 提供，两者共用 `.cx-theme-toggle`；`?theme=dark|light` 显式指定优先，其次 localStorage `bridge-execution-theme`，未选择时跟随系统；点击后即时切换并持久化当前选择，显式 URL 参数同步更新）。每个项目行支持钉住到当前分组顶部（钉住项始终排在未钉住项之前，不受活跃排序影响）、拖动把手调整顺序/拖入项目组、右侧「＋」直接用该项目路径发起新会话、操作菜单（钉住/取消钉住、上移/下移、移动到项目组、移出项目组、新建项目组）；支持新建项目组（弹窗填写名称并勾选包含项目）、重命名/删除项目组（删除后项目回到未分组），未分组项目直接列在侧栏；项目布局与折叠状态经服务端设置接口持久化（浏览器另存 localStorage `bridge-execution-project-layout` 作为首屏缓存）；桌面端左侧栏右缘支持拖动调整宽度（260–560px，且保证右侧主区至少 420px；持久化 `bridge-execution-sidebar-width`，双击或回车恢复默认 294px，方向键微调，移动端不显示拖柄）；标题栏「全部收起/全部展开」一键切换所有项目及项目组的会话列表（全部收起时同时收起已展开的钉住会话树）；会话行支持钉住/取消钉住收藏，项目内存在钉住会话时在普通会话树之前显示可折叠的「钉住的会话」独立树（默认收起，手动点击标题展开，展开状态持久化于布局的 `expandedPinnedSessions`；普通列表不再重复显示）；会话行提供删除按钮，点击弹出二次确认弹窗（默认取消焦点，确认后调用 `POST /api/execution/sessions/delete`，同时清理 bridge.db 会话/消息/运行/工具轮次等与 Agent Host 会话，运行中会话拒绝删除并提示先停止）；「新建会话」按钮采用低饱和鼠尾草绿强调样式（`--cx-accent-wash` 底色 + `--cx-accent-line` 描边，悬停加深，扁平无阴影），与侧栏选中态/运行模式选择保持同一视觉语言。
- **新建会话**：侧栏「＋ 新建会话」弹层（桌面端宽度 760px、最高 860px 且提示词输入区更高，移动端保持全宽底部弹层）可选或直接输入工作区路径（候选项来自项目列表的自定义下拉：名称 + 完整路径，无重复；冷启动无会话时也可输入绝对路径）、5 种运行模式（Agent / Plan / Debug / Multitask / Ask）、模型以及模型参数（上下文大小 200K–1M、推理深度 Low–Max、Fast 开关，选项来自 Agent Host `ListModels` 的参数定义/默认变体）与提示词；提示词支持「全屏输入」按钮打开全屏编辑层（与弹层草稿双向同步、`/` 菜单与 Ctrl/⌘+Enter 开始会话、底部实时显示工作区/模式/模型/参数摘要、Esc/关闭退出）；在提示词里输入 `/` 弹出斜杠菜单，可切换运行模式、选择自定义命令（`<workspace>/.cursor/commands`、`~/.cursor/commands`）或技能（`ListSkills`，技能与命令内容随消息附加到 `selectedContext`）；输入 `@` 弹出文件与文件夹引用菜单（按当前工作区列出顶层目录/文件，继续输入按名称或路径片段搜索；选择文件插入 `@路径 `，选择文件夹插入 `@路径/ `；跳过 `node_modules` / `.git` / `dist` / `build` 等目录，扫描有条目与时间上限并缓存 30 秒）；下拉菜单为 fixed 浮层（按输入框上下可用空间自动选择方向，最多 380px 高、内部滚动），不再被弹窗滚动容器裁剪；模式/模型/参数/工作区会记忆上次选择。
- **延续会话**：会话详情底部输入框（桌面内嵌、移动端 fixed 底部）上方胶囊工具条可快速切换运行模式、模型、上下文大小、推理深度与 Fast（初始化自会话当前模式——经 `AttachSession` 读取 conversationState.mode——及 `requestedModel`，发送时随 `mode` / `requestedModel` 一起下发并写回偏好）；上下文占用以圆环显示占用百分比（≥70% 琥珀、≥90% 红色，<1% 显示 `<1%`），点击圆环弹出详情（最近一次请求输入 token、所选上下文窗口、占用比例）；输入框旁「全屏输入」按钮打开全屏编辑页（与输入框双向同步草稿、支持 `/` 与 `@` 菜单、Ctrl/⌘+Enter 发送、Esc/关闭退出）；运行中可点「■ 停止」经 `InterruptTurn` 中断当前回合；输入 `/` 同样支持模式、命令与技能，输入 `@` 按当前会话工作区引用文件或文件夹（子代理会话与排队消息编辑时不可用）。输入框与弹层内滚动条隐藏；输入框可点「收起」按钮折叠为底部“输入消息…”胶囊条（状态存 localStorage，移动端同步缩小底部留白与跳转按钮偏移），点胶囊条即展开恢复草稿与工具条；详情页右下角为仅显示 ↑/↓ 的圆形「回到顶部」「回到最新」按钮（无文字，aria-label/title 保留说明，运行中最新按钮用强调色提示；支持按住拖动到任意位置，位置存 localStorage `bridge-execution-jump-position`，视口变化自动收敛到屏幕内，拖动不会误触点击）；全页所有下拉（新建会话、会话设置、桌面输入栏工具栏）统一由自定义选择器渲染（保留原生 `<select>` 作为状态与无障碍后端，触发按钮 + 浮层选项；桌面为锚定浮层，移动端为底部弹层大触控项，支持键盘 ↑/↓/Home/End/Enter/Esc 与选中标记，避免移动端原生 select 弹层错位）；移动端输入栏改为一行当前设置摘要（模式/模型/上下文/推理/Fast 胶囊）加占用圆环，点按摘要打开与「新建会话」同风格的「会话设置」底部弹窗调整模式、模型与参数。命令类卡片（Shell）在卡片内与全屏查看器中均提供终端语法高亮（壳命令的引号/变量/参数/管道，输出的路径/引号/数字与 error/ok/warn 关键词），头部「全屏」打开全屏终端（命令提示符 + 自动换行输出 + 截断提示）；文件卡片（Read/Write/StrReplace）支持 Markdown 卡片内预览/源码切换与全屏查看（预览/源码/变更标签）、代码文件全屏语法高亮；Write/StrReplace 基于会话内完整 Read/Write 历史计算前后行级 diff（新增/删除/上下文行），未找到变更前内容时按新增或替换片段展示并注明。
- **设置多端同步**：远程控制页的全部偏好——项目布局与钉住的项目/会话（分组、排序、钉住、折叠/展开状态）、主题、侧栏显隐与宽度、跳转按钮位置、输入框折叠、新建会话偏好（模式/模型/工作区/参数）、各会话运行模式以及显示设置（字体大小 80%–160%、缩放比例 50%–200%，均 5% 步进）——保存在服务端 `<config>/execution-ui-settings.json` 并跨设备同步；`GET /api/execution/settings` 读取、`PUT /api/execution/settings` 按 key 写入（规范化校验、相同值不递增版本）、`POST /api/execution/settings/migrate` 首次迁移本地旧值（只补服务端缺失的 key，不覆盖已有值）。在线页面通过 `/api/execution/state` 响应携带的 `settingsVersion` 感知变更，自动拉取并应用其他设备的修改（拖动侧栏/项目/跳转按钮期间延后应用）；浏览器 localStorage 仅作首屏缓存，刷新或新设备打开后自动从服务端恢复。
- **显示设置与手势缩放**：顶栏与侧栏头部的「显示设置」按钮打开面板（桌面弹窗 / 移动端底部弹窗），两个滑块分别调整字体大小（80%–160%）与缩放比例（50%–200%），均为整体界面缩放、二者相乘生效并显示当前总缩放；拖动即时生效，松手后写入服务端同步；「恢复默认」回到 100% / 100%。手机端可在页面上双指捏合调整缩放比例（松手吸附 5% 步进后保存同步），页面内接管并阻止浏览器原生缩放，与左滑手势互斥（第二指落下即取消左滑）。缩放通过 `html { zoom: var(--cx-zoom) }` 实现，`dvh/vh/vw` 视口单位、安全区与 JS 侧 fixed 定位/拖动坐标均按同一倍率换算；桌面端放大后按「有效宽度 = 视口宽 / 总缩放 ≤ 860px」进入紧凑模式（隐藏侧栏、菜单按钮呼出浮层侧栏、隐藏页脚）；并按有效宽度继续分层适配——≤340px（tight）时摘要统计与表单栅格改单列、时间等数值可换行显示、手机侧栏头部按行整理、项目行隐藏拖动与新建按钮、会话行隐藏行内操作按钮（保留左滑）、筛选胶囊换行、输入行隐藏上下文圆环并只保留模式与模型胶囊；≤210px（ultra）时隐藏「+」引用按钮与次要顶栏/侧栏入口、会话摘要只保留模式胶囊、新建会话按钮纵向占满、弹窗底部按钮纵向占满且标题/按钮不换行；100% 基准样式保持不变。
- **消息队列**：当前回合运行中发送跟进消息会进入 Agent Host 的排队回合；输入框上方显示「消息队列」面板（条数、顺序、文本预览），支持编辑（行内保存/取消，Ctrl/⌘+Enter 保存、Esc 取消；「全屏编辑」或双击输入框进入全屏编辑层，标题/占位与保存按钮适配，Ctrl/⌘+Enter 保存、Esc 退出并保留草稿）、删除、立即发送（`SendAction` 使用 `AGENT_HOST_SEND_DELIVERY_NOW` + `replaceQueuedTurnId`，会中断当前回合并把该条提升为下一回合）、上下移动排序；状态接口合并 `queue` 并参与 etag，队列变化无需等待 bridge.db 变化；队列面板可见时移动端隐藏跳转箭头并加大底部留白。
- **回答提问**：`AskQuestion` 等待回答时，服务通过 `WatchSessionInteractions` 获取待处理交互；回答面板停靠在输入框上方（`#askDock`，高度 60% 视口、内容区滚动、底部固定「提交回答」），支持单选/多选/自由输入；时间线中的提问卡片保留为只读摘要并提示在输入面板作答；提交经 `RespondToInteraction` 下发后会话继续，`GET /api/execution/state` 合并 `interactions` 并参与 etag 计算。
- **最终回答展示**：无工具调用的最终模型回复存放在 `messages` 表（`origin=assistant`），执行轨迹会将其作为最后一个轮次展示。
- **文件名引用与预览**：助手正文、用户消息、思考内容中的文件路径/文件名（支持行号如 `foo.py:12-20`、`#L12` 与常见 dotfile/特殊文件名）自动高亮为可点击的 `.cx-file-ref` 链接，点击后在全屏查看器打开实际文件内容：Markdown 默认预览（可切换源码），代码文件带语法高亮，行号锚点高亮并滚动到对应行；查看器支持加载/错误态、大文件截断提示与 Esc 关闭。预览请求走 `GET /api/execution/file?conversation=<id>&path=<path>`（需页面控制口令）：服务按会话工作区解析相对/绝对/`~` 路径，经 `realpath` 校验目标必须位于当前工作区内（拒绝 `..` 与符号链接逃逸）、仅支持普通文本文件（二进制返回 415，单文件上限 1.5MB 并截断）；裸文件名在工作区根目录不存在时尝试在工作区内按唯一同名文件解析，存在多个同名文件时返回 409 并提示使用完整路径；前端会结合当前轨迹已知路径兜底解析。
- 相关接口（均需页面控制口令）：`GET /api/execution/options`、`POST /api/execution/sessions/new`、`POST /api/execution/message`、`POST /api/execution/interrupt`、`POST /api/execution/interactions/respond`、`POST /api/execution/queue/edit`、`POST /api/execution/queue/cancel`、`POST /api/execution/queue/send-now`、`POST /api/execution/queue/reorder`、`GET /api/execution/file`。
