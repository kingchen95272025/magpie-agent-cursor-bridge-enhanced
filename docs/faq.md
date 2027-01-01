# 常见问题与排障

> 本文对应 [README](../README.md#310-常见问题) 的 3.10 节，按现象类别整理全部排障条目。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 目录

1. [协议、对话与续聊](#协议对话与续聊)
2. [模型、目录与计费](#模型目录与计费)
3. [代理与网络](#代理与网络)
4. [账号与官方功能](#账号与官方功能)
5. [Auto-Review](#auto-review)
6. [控制台](#控制台)
7. [升级、安装与引擎](#升级安装与引擎)
8. [Windows](#windows)
9. [Linux](#linux)
10. [CLI 接管（cursor-agent / grok）](#cli-接管cursor-agent--grok)
11. [Remote-SSH 与 Agents Window](#remote-ssh-与-agents-window)

## 协议、对话与续聊

| 现象 | 原因 | 处理 |
|---|---|---|
| Composer 提示 “Connection stalled” | 协议不兼容（如 3.29+ 的 `data_binary`） | 确认运行版本 ≥ 0.2.3 |
| 新版 Grok Build（3.34.23 / 3.35.4）一直停在「正在重新连接…」，Magpie 只看到被取消的 499 请求 | 客户端在 HTTP/1.1 兼容模式下把 `AgentService/Run` 改走 Agent WebSocket（`wss://api2.cursor.sh/agent/v1/run`），旧引擎未拦截，升级被转发到 Cursor 官方 | 升级到 0.2.86（引擎 0.2.37）；临时可把「请求协议选择」改为「HTTP/2」并重启引擎，完全退出并重开 Grok Build |
| 后台任务完成前后发送新指令或「继续」，前台长时间停在「Taking longer than expected…」、缺工具卡，后台工具仍在执行 | 0.2.97 及以前引擎：无 parent headers 的客户端派发后台完成会作为独立 root Run 执行（`rejecting bidi append with incomplete parent headers` 是预期回退，不是根因）；HTTP/2 同 request_id 第二流 seqno 从 0 重置被静默丢弃、无模型首帧流在 peek 循环挂起，跨 transport 的排队续聊/InjectContextAction 只查本地 generation 或 expected_run_id 不匹配时直接拒绝，导致前台消息未成为 Run 且不落库 | 升级到 0.2.98（引擎 0.2.45）：HTTP/2 使用 transport 级单调 seqno 无模型首帧 500ms 有界回退本地；非 owning transport 的续聊转发到活跃 Run，同会话 InjectContext 重定向并按 id 去重，queued/delivered/rejected/appended 状态同时回发来源流；后台完成日志改为 info；若仍复现，请附 18:01–18:13 脱敏引擎日志（含 request_id 的 action/forward/retarget 行）到 issue #45 |
| 旧 Run 取消后新请求带旧 run_id 恢复 pending 工具轮、前台追问无回复，或点击 Stop 后后台仍继续生成模型请求与工具轮 | 0.2.98 及以前引擎：`compile::action` 只识别 4 种动作，RunRequest 携带 `InjectContextAction` / `StartPlanAction` 等追问动作会落入默认分支被当作 Resume，重放 `conversation_state.pending_tool_calls` 并丢弃追问；`CancelAction` 在不带会话绑定的流上被静默丢弃，且 RunRequest 携带取消也被误当 Resume；迟到工具结果缺少运行态校验；日志只显示 `action=other` 且不记录模型上下文是否包含追问 | 升级到 0.2.99（引擎 0.2.46）：InjectContext / StartPlan / SubscriptionNotification 按新 turn 编译并由模型上下文纳入日志确认；仅 Resume/无动作/GoalContinuation 重放 pending 工具轮，未支持动作显式报错；取消支持旧 request/run id 别名跨 transport 转发并补全取消原因与丢弃原因日志；停止后迟到工具结果忽略；诊断包 `associations` 汇总每请求的 actions / injectionIds / 取消路由与模型上下文次数；日志关键字见 issue #46/#47 回复 |
| 0.3.1 仍出现：Stop 后追问无回复 / 长时间停在 `Planning next moves` 且旧任务仍在执行；Stop 后旧 Shell 工具被重放；lite 模式出现 `no such table: runs / conversation_checkpoints` | 0.3.1（引擎 0.2.48）及以前：取消未结清 pending 工具轮、Resume 无条件重放已派发的副作用调用且无超时；用户消息/注入投递以 Running 阶段为前提、被拒绝的 `injection_id` 占去重名额、closing 入队的 pending 无人消费；lite 单连接内存库被 SQLx 重建后变成空库 | 升级到 0.3.2（引擎 0.2.49）：取消即结清为 interrupted；Resume 仅在纯只读时重放，副作用调用用 store/客户端结果结清并有 120 秒看门狗；投递与 pending 自动消费；lite 使用命名共享内存库 + 锚点连接；lite 模式取证可设 `CURSOR_BRIDGE_LOG_FILTER=cursor_server=info` 后重启桥接；日志关键字见 issue #45/#46/#47 回复 |
| 切回官方模型 / 混用模型继续对话时报 `System message content must be a string, got array` | 旧版引擎（0.2.39 及以前）把 checkpoint 的 system 消息写成数组 | 升级到 0.2.90（引擎 0.2.40）；旧的受影响会话先用任一 Magpie 模型发送一轮（如「继续」）刷新 checkpoint，再切回官方模型；新建会话无需额外操作 |
| 重启桥接/引擎或断线后，旧窗口的旧会话一直停在「Planning next moves」且只能点 Stop | 引擎的路由表只在进程内存里；旧会话续接的 `RunSSE/RunPoll` 带的是旧 `request_id`，0.2.40 及以前的引擎会无限等待路由，不返回任何响应（新窗口/新分支因发出新的 `BidiAppend` 仍正常） | 升级到 0.2.92（引擎 0.2.41）：20 秒内等不到 `BidiAppend` 时返回 Connect `not_found` 结束帧，客户端结束该轮并允许重新发送；控制台「日志与诊断」会显示「路由等待超时」提示，诊断包含 `timeline` / `associations` 可核对是哪次重启 |

## 模型、目录与计费

| 现象 | 原因 | 处理 |
|---|---|---|
| 模型菜单为空 | 目录未同步 / Magpie 网关不可达 | 查 `status.json`、`engine.log`，确认 Magpie 在运行 |
| Grok Build 订阅的 Claude 等官方模型不在菜单里 | 「显示 Grok Build 官方模型」默认关闭，桥接只发布 Magpie 目录 | 控制台 → 可编辑参数 → 接管与集成 → 显示 Grok Build 官方模型 → 开启；引擎重启后**完全退出并重启 Grok Build**（仅重载窗口不够） |
| 为什么 Grok Build 的请求是 HTTP/1.1？能改回 HTTP/2 吗 | 控制台「可编辑参数 → 运行与引擎 → 请求协议选择」默认「自动」：不改写 Cursor 两键、也不强制服务端配置，跟随 Grok Build 默认（3.34+ 实测为 HTTP/2）；需要兜底时可显式选择「HTTP/1.1（SSE）」。「HTTP/1.0（轮询）」走 `RunPoll`，旧版客户端不支持轮询时自动回退 HTTP/1.1 SSE。引擎 0.2.31 已支持 h2 双向流 `AgentService/Run`（含 gzip Connect 帧）、`RunPoll` 与上游 h2 透传 | 切换动态生效，无需手动重启：控制台写入设置键后扩展宿主热切换传输，桥接自动重载 `grok-agents` daemon（约 2–4 秒）；在 Grok Build 设置中切换 HTTP Compatibility Mode 也会被自动采纳并同步到控制台与后台，引擎始终跟随客户端、不因协议切换重启。控制台「请求协议」读取 3.34+ 结构化日志、`grok-agents` daemon 日志与旧版 Agent Host 网络日志，显示实际协议、原因与数据来源（两者不一致时以 daemon 启动参数为准） |
| 开启「显示 Grok Build 官方模型」后仍只有 Magpie 模型 | Grok Build 未登录、官方目录请求失败或离线，已回退本地目录 | 确认 Grok Build 已登录且能正常使用官方模型；查看 `engine.log` 中的 `Cursor catalog upstream unavailable` / `merge failed` |
| 官方模型与 Magpie 模型如何区分计费 | 官方模型无角标，按 Grok Build 订阅计费；Magpie 模型带 `MAGPIE` 角标，按 Magpie 计费 | 以菜单中是否带 `MAGPIE` 角标为准；不确定时先切到 Magpie 模型 |
| 关闭官方模型后 Auto 消失 | 桥接目录模式会隐藏 Grok Build 内置 Auto | 属预期；需要 Auto 时开启「显示 Grok Build 官方模型」 |
| 切换「显示 Grok Build 官方模型」后短暂断流 | 切换会就地重启引擎（约 3–4 秒），进行中的对话可能中断一次 | 属预期；等状态卡片「模型目录」不再显示「切换中」后继续对话 |
| 开启「显示 Grok Build 官方模型」后，启动桥接时选中的官方模型回到 Auto、手动关闭的官方模型又重新出现 | 官方目录上游暂时失败时，0.2.41 及以前的引擎会回退「仅本地目录」的 200 响应；Cursor/Grok Build 会删除目录中缺失模型的禁用偏好（`modelOverrideDisabled`），并把不在目录中的选中模型回退为 Auto。此外 Magpie 显示名与官方同名时，菜单与 Settings → Models 会出现两个同名项，容易关闭一个却仍看到另一个 | 升级到 0.2.93（引擎 0.2.42）：缓存最近一次成功的官方目录，上游失败/5xx/429 时合并缓存而非返回纯本地目录（401/403 不读缓存）；控制台「模型」卡片已提示自定义显示名避免与官方同名。已丢失的禁用偏好需在目录恢复后重新关闭一次 |

## 代理与网络

| 现象 | 原因 | 处理 |
|---|---|---|
| 选 Magpie 模型后必然失败：`llm_calls` 是 49–63 ms 的 502（空响应体），Magpie `usage.jsonl` 零记录 | 引擎发往本机 Magpie（`127.0.0.1:3425`）的请求被系统代理（Clash/mihomo 等）劫走；Rust 客户端没有浏览器的隐式 loopback 例外 | 升级到 0.2.66+ 并**重启桥接**（引擎子进程只在启动时读取环境变量），引擎会带上 `NO_PROXY=127.0.0.1,localhost,::1`。仍复现时用 `RUST_LOG=debug` 启动引擎，检查是否出现 `proxy(...) intercepts 'http://127.0.0.1:3425/'` |
| 修改代理后桥接暂停 | 检测到外部程序改动 `http.proxy` 或 `http.noProxy` | 在 Magpie 中断开后重新连接；连接期间不要手动修改这两个键，尤其不要清空 `http.noProxy` 的桥接过滤结果 |
| 点「停止」后官方模型仍反复重连，或登录环境仍带旧桥接代理 | 0.2.90 及以前强杀 supervisor 时 `agent-env` 未清理，`agents-window` 钩子继续注入旧 `HTTPS_PROXY` | 升级到 0.2.91；临时可删除 `~/.config/magpie-cursor-bridge/agent-env` 后完全退出并重新打开 Grok Build |
| 语音对话提示「语音对话连接失败：HTTP 502」/ 无法连接语音服务 | 执行服务进程不继承系统代理：DoH（cloudflare-dns.com）被阻断超时，或直连 api.x.ai 被网络拦截（系统 DNS 也可能被污染） | 升级到 0.3.89+：保持代理软件的系统代理开启（Clash / mihomo / Surge 等的系统代理模式），或给执行服务设置 `HTTPS_PROXY`；仍失败时查看 `execution-service.log` 的 `voice call start failed`（含代理提示与失败阶段） |

## 账号与官方功能

| 现象 | 原因 | 处理 |
|---|---|---|
| 桥接后官方 MCP / 插件市场（Grok Build Marketplace）/ 云端技能不可用，报 `[unauthenticated] Error`，部分官方工具不显示 | 官方插件市场、云端技能、Code Indexing 与云端 MCP / 官方云端工具需要真实账号令牌；虚拟账号（`cursor@ai.com`，本地注入的免登录账号）调用上游返回 `unauthenticated`，Statsig 回退到本地配置。虚拟账号下仍可使用 Magpie 模型与本地工具：浏览器控制、App Control 与 **Computer Use**（桥接在本机已安装 sidecar 时为虚拟账号开启 `local_computer_use` gate 并下发 `local_computer_use_sidecar_manifest`）。已登录真实账号时引擎不会覆盖令牌（`engine.log` 为 `serving Cursor Statsig bootstrap source="upstream"`） | 在控制台「账号」卡片一键切换：**使用虚拟账号（免登录）** 或 **切回真实账号**（切虚拟账号前会自动备份真实账号凭据到本机桥接数据目录，可随时切回；无备份时可退出虚拟账号后重新登录）。点击切换会弹出确认弹窗（提示需要重启 Grok Build（Cursor）），确认后自动退出并重新启动 Grok Build（Cursor）生效（未保存的编辑会先被关闭）。官方市场 / 云端 MCP / 云端技能需真实账号登录后使用；用控制台「日志与诊断」或 `engine.log` 确认 Statsig 为 `source="upstream"`（真实账号）或 `source="local"`（虚拟账号）。浏览器控制、Computer Use 等本地工具在虚拟账号下可用（issue #56） |
| 提示未登录 / `ERROR_NOT_LOGGED_IN` | 非 AI 请求被转发到 Grok Build 官方，属预期 | 忽略；不影响 Agent 对话 |

## Auto-Review

| 现象 | 原因 | 处理 |
|---|---|---|
| Run Mode 选择 Auto-Review 后所有动作都要求手动审批（未订阅 / 官方分类器不可用） | 默认使用 Cursor 官方分类器，未订阅 / 401 / 超时会按 fail-closed 转手动审批，不会自动放行 | 先看手动审批卡片上的原因（分类来源 / 超时 / 鉴权失败等）与耗时；在控制台「Auto-Review」卡片可调高分类超时（如 30 秒）、开启备用 Magpie 审核，或把分类器来源改为「Magpie 模型」并选择模型后保存，引擎自动重启生效 |
| Auto-Review 官方分类器偶尔超时后转手动审批，分不清是超时、鉴权失败还是被拒绝 | 0.2.95 及以前官方分类器固定 10 秒超时（发送与读响应各算一次）、失败不重试，任何失败都显示同一句通用英文文案 | 升级到 0.2.96（引擎 0.2.43）：控制台「Auto-Review」卡片可设官方 / Magpie 分类超时（默认 15 秒，5–120 秒）、瞬时失败重试一次（默认开启），并可显式启用备用 Magpie 模型复核（仅在官方超时 / 网络 / 5xx / 空响应等未给出结论时触发，明确放行或拒绝不覆盖）；失败的手动审批原因会写明分类来源、失败类型与耗时（issue #44） |
| Auto-Review 超时转手动审批后聊天面板停在「Taking longer than expected…」看不到批准/拒绝按钮；会话恢复后同一命令又被重新审核并再次超时 | 0.2.96 及以前：手动审批请求已送达客户端并登记为阻塞待决策（无障碍提示「Agent needs your approval to run…」），但按钮显示受客户端渲染与会话恢复状态影响；会话恢复（Resume）时引擎会重新执行整轮 pending 工具调用，再次调用分类器并可能再次超时、对同一 tool_call_id 重发审批请求 | 升级到 0.2.97（引擎 0.2.44）：恢复重放同一 pending 调用时复用原审批决定（不再重复分类 / 二次超时），并新增「恢复重放」「审批请求已下发」日志；控制台「Auto-Review」卡片的「普通手动审批兼容（实验）」开启后，分类失败转手动审批时不再附带分类原因（不写 smart_mode_approval），可用于与客户端对证按钮是否显示；若仍不显示，请附客户端日志到 issue #44 |

## 控制台

| 现象 | 原因 | 处理 |
|---|---|---|
| 控制台点「保存」没有任何反应（尤其是在 Magpie 内嵌页中） | Magpie 用 `sandbox="allow-scripts"`（不含 `allow-forms`）承载插件页面，浏览器会跳过表单提交、`submit` 事件不触发；0.2.40 及更早的保存按钮依赖表单提交 | 升级到 0.2.41+ 并刷新控制台页面（旧页面仍是旧按钮）；按钮已改为普通点击事件，回车也可保存 |
| 在 Magpie 内嵌控制台点「端口设置」后页面空白/连接失败；在独立浏览器里点它只返回上一页 | Magpie 插件页是 sandbox iframe，跳到 `127.0.0.1` 后在 Windows 变成跨源 OOPIF，`history.back()` 返回 `wails.localhost` 的插件页会走网络并报 `ERR_CONNECTION_REFUSED`；独立浏览器没有上一条插件页历史 | 升级到 0.2.87+：「端口设置」改为页内弹窗说明，在 Magpie 的插件选项/插件页的端口设置卡片中修改 `controlPort`；临时可直接用浏览器打开 `http://127.0.0.1:3580/` |
| Magpie 内打开桥接控制台空白，但浏览器打开 `http://127.0.0.1:3580/` 正常 | 控制服务正常，问题在 Magpie 插件页 iframe 的加载/渲染；可能是首次打开等待插件宿主、WebView2 profile/环境变量异常，或点过「端口设置」后返回失败 | 先等 10 秒看是否出现「页面停止工作」；完全退出重开 Magpie；确认没有异常的 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`；升级 0.2.87+ 后在 `app.log` 搜索 `[cursor-bridge-control] console page requested` 确认内嵌页是否请求到控制服务；临时直接用浏览器控制台 |
| Magpie 切到浅色后已打开的桥接控制台仍显示深色（或反向切换不跟随） | 0.2.93 及以前控制台只在首次跳转时从 URL 读取 `theme`/`tokens`，不监听宿主后续的主题变化，刷新也沿用旧参数 | 升级到 0.2.94：控制台实时接收 Magpie 宿主推送的主题与配色并主动查询当前主题，双向切换即时生效，无需刷新或重启桥接；仍可点「刷新页面」重新加载 |
| Agent 行菜单没有「桥接控制台」 | 插件宿主仍加载旧清单 | 在 Magpie 插件页关闭再开启本插件，或重启 Magpie |
| 从其他 Agent 行打开控制台被提示 | `magpie.actions` 对全部 Agent 行生效 | 从 Grok Build（Cursor）· Magpie Bridge 行打开，或直接用侧栏插件页 |
| 控制台打不开 / 端口被占用 | 控制服务未启动或端口冲突 | 在引导页修改控制端口后重试；确认插件处于开启状态 |
| 控制台没有样式、按钮无响应 | 沙箱页的 CSP 拦截了外链资源 | 升级到包含 CSP 修复的版本；旧页面强制刷新或重新打开 |
| 控制台提示「控制口令无效」或「控制服务不可达」 | 页面在控制服务重启（插件重载、端口切换、升级）前打开，内联令牌已过期 | 点「刷新页面」或重新打开控制台；新版页面会自动重载一次 |

## 升级、安装与引擎

| 现象 | 原因 | 处理 |
|---|---|---|
| 更新后仍是旧行为 | 后台未切换 | 重跑 `setup.command`，必要时重启 Grok Build |
| macOS 上 Magpie 升级到 0.1.7837+ 后，控制台重启/升级桥接失败，`install-job.log` 报「找不到 Magpie 的运行环境」 | Magpie 0.1.7837 将托管 Bun 运行时从 `~/.cache/magpie/bun` 迁到 `~/.config/magpie/runtimes/bun`；0.3.43 及以前 `setup.command` 只探测旧目录，控制台又先停旧桥再启动安装器，导致更新与启动同时失败 | 升级到 0.3.44：`setup.command` 依次探测 `~/.config/magpie/runtimes/bun`（含 XDG 目录）与旧 `~/.cache/magpie/bun`，控制台同时通过 `MAGPIE_BUN` 透传宿主运行时；旧版可临时执行 `ln -s "$HOME/.config/magpie/runtimes/bun" "$HOME/.cache/magpie/bun"` 后重跑 `bash setup.command` 或重试升级（issue #68） |
| 升级后后台仍停在旧版本、控制台提示初始化失败，或引擎下载到一半停下并残留临时文件 | 0.2.94 及以前的控制台把 setup 子进程限制在固定 180 秒（慢速下载会被截断并留下 `.download-*` 临时文件），下载器也没有断点续传；切换窗口被中断时旧服务不会自动恢复 | 升级到 0.2.95：初始化/启动/重启改为分离式后台任务（不受 180 秒与 Magpie 宿主重载影响），下载支持断点续传、最多 3 次重试与进度展示，失败时显示具体原因；控制台分别显示插件包/已安装后台/引擎版本与「升级未完成」恢复步骤，可点「手动导入引擎」选择 Release 的 `.gz` 资产或解压后的可执行文件；切换中断会在下次初始化时自动恢复旧后台（issue #43） |
| Intel Mac 提示缺少引擎 | 对应平台的 Release 资产下载失败，或 `integrity.json` 未配置该平台 | 检查网络/代理后重跑 `setup.command`；或把 `cursor-magpie-bridge-<engineVersion>-darwin-x64` 放到 `CURSOR_BRIDGE_ENGINE_ASSET_DIR` 指定目录；也可运行 `scripts/build-native-macos-x64.sh` 本地构建 |
| Windows 升级到 0.3.36 / 0.3.37 后后台初始化失败：日志在「原生引擎已下载并通过校验（win32-x64）」之后出现 `cursor-magpie-bridge-0.2.69-win32-x64.exe failed:` 或 `命令退出码 1`，手动导入也失败，卸载重装 / 改端口无效 | 0.3.36 与 0.3.37 指向的 win32-x64 引擎资产（0.2.69）由 GitHub Actions 的 ubuntu-22.04 mingw 交叉构建产出，PE 在 Windows 启动即崩溃（退出码 0xC0000005 / ACCESS_VIOLATION，`--version` 无任何输出）；其 SHA-256 与 `integrity.json` 一致，所以下载校验通过，随后 `verifyEngine()` 运行 `--version` 失败。0.3.36 及以前的报错在无输出时只剩 `…exe failed: `，控制台又把上一行「已下载并通过校验」当成失败原因显示。0.3.35 的 0.2.68 引擎正常 | 升级到 0.3.38（引擎仍为 0.2.69，win32-x64 资产已用 Docker builder 重新构建并更新 `integrity.json` 摘要）：在 Magpie 插件页更新到 `github:kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.3.38`，等待自动初始化或在控制台点「启动」；缓存中校验不符的崩溃引擎会被自动剔除并重新下载。手动导入请使用 v0.3.38 Release 中的 `cursor-magpie-bridge-0.2.69-win32-x64.exe.gz`（issue #67） |
| Cursor / Grok Build 自动升级并重启后界面提示「本地智能体不可用」，多次重启客户端都无效，手动结束 `grok-agents` 进程后才恢复 | 两层根因：(1) Cursor 3.37+ 换旧 daemon 的 `ShutdownDaemon(only_if_no_other_client=true)` 被常驻的远程控制 keepalive 通道挡成 `refusedOtherClient`（`otherOpenSurfaceChannels=1`），重启客户端又复用同一旧 daemon；(2) 桥接 `spawnAgentHostDaemon` 拉起的 daemon 没有客户端认可的 `AGENT_HOST_DAEMON_BUILD_IDENTITY`（`1.0.0+start:<pid>`），客户端 `Cursor Agent Host.log` 报 `ForeignDaemonError` 同样显示「智能体主机不可用」；0.3.82 之前两者都未处理 | 升级到 0.3.82+：keepalive 巡检发现 daemon 旧于当前应用且无运行中任务时自动优雅替换并拉起新版，且桥接拉起 daemon 时注入与客户端一致的身份（缓存客户端自启 daemon 的身份优先、模板兜底）；仍异常时手动结束 `grok-agents`（macOS `pkill -x grok-agents`）让客户端约 4 秒后自建 daemon，再重开客户端 |

## Windows

| 现象 | 原因 | 处理 |
|---|---|---|
| Windows：保存时提示「文件正被其他程序占用」 | 后台每 2 秒轮询设置文件，杀毒扫描或句柄滞留会让替换瞬间失败 | 0.2.41+ 已自动重试；仍失败时稍后重试，或把安装目录加入杀毒软件排除项 |
| Windows 启动失败：`Access is denied` 或证书未受信任 | 证书未加入本机 Root，或取消了 UAC 授权 | 0.3.8+ 先在控制台点「安装证书」单独重试（已管理员运行时会直接写入，不再走 PowerShell）；或重新点「启动」并在管理员确认窗口选择「是」；确认 `certmgr.msc` 的「受信任的根证书颁发机构」中存在 `Cursor BYOK Local CA` |
| Windows 证书安装失败：退出码 1 / 未出现 UAC 窗口 | 旧版提权脚本把含空格路径拆成多个参数，且丢弃 PowerShell / certutil 的错误输出 | 升级到 0.3.8+ 后在控制台点「安装证书」；仍失败时按输出中的具体原因处理，在管理员终端运行 `certutil -addstore -f Root "<证书路径>"`，或双击 `ca.crt` 选择「本地计算机 → 受信任的根证书颁发机构」手动导入 |
| Windows 安装证书报 `Executable not found in $PATH: "powershell"` | 插件宿主（`magpie-bun.exe`）的 PATH 未包含 `WindowsPowerShell\v1.0`（PowerShell 不在 `System32` 根下），旧版按 PATH 查找并退回裸名 `powershell` | 升级到 0.3.10+：PowerShell/certutil/reg 改按绝对路径解析，本机 Root 回读改读注册表无需 PowerShell；仍失败时按控制台给出的证书路径在管理员终端运行 `certutil -addstore -f Root "<证书路径>"` 或双击 `ca.crt` 手动导入 |
| Windows 开启「显示官方模型」共存后发消息约 90 秒 Magpie 才收到请求，或官方/Magpie 模型都不可用、反复重连 | 官方目录请求（`AvailableModels`/`GetUsableModels`）此前没有超时，上游不可达时要等系统 TCP 重试耗尽（Windows 约 90 秒）才回退缓存；HTTP/2 官方模型请求经 hudsucker 直连，不读系统代理/系统根证书 | 升级到 0.3.9（引擎 0.2.53）：目录上游 4 秒超时并回退缓存/本地目录，出站客户端 10 秒连接超时，HTTP/2 官方 Run 经 native-tls + 系统代理流式转发，hudsucker 优先使用系统根证书；同时确认系统代理/Clash 能访问 `api2.cursor.sh` |
| 在 Magpie 移除/停用插件或断开还原后，Cursor 内置模型仍不可用、仍显示 Magpie 模型列表（重启 Cursor 后仍在），甚至要重装 Cursor | 旧版只在卸载时清理部分注入，Windows 停止为硬终止可能残留 `agent-env.cmd` 或被接管的开始菜单快捷方式；Cursor 3.34+ 的模型目录缓存与代理都在常驻的 Agent Host 守护进程（`grok-agents`）里——刷新失败保留旧列表、代理回退到守护进程环境变量，且进程跨 Cursor 重启复用 | 升级 0.3.77：断开/停止/插件移除后自动还原设置、移除 `agent-env.cmd`、恢复开始菜单快捷方式，并持续结束仍带着桥接代理环境的 `grok-agents` 守护进程（直到旧 Cursor 退出）；诊断包提示残留项。仍异常时：完全退出 Cursor 并等待数秒（让守护进程空闲退出）后重开；在控制台点「停止」或「强制重置」，确认 Cursor `settings.json` 无残留 `http.proxy` |
| Windows 启动失败：引擎退出码 1 / `requires an already trusted CA` | 旧版安装器只写入了当前用户证书存储，随包引擎只认本机存储 | 升级到本版本后重新点「启动」；首次会弹出一次 UAC；也可点「安装证书」兜底 |
| Windows 切换 Clash / 系统代理后后台桥接停止 | 旧版 supervisor 由 Magpie 插件宿主派生，代理变化时 Magpie 更换插件宿主并结束旧进程树 | 0.2.50+ 已改为按需计划任务启动；升级后重新点一次「启动」让新启动链路生效 |
| Windows Agents Window 报 `Model Not Available / Unknown model ID: <hash>`（同一安装的 IDE 窗口正常） | Windows 不解析登录 shell 环境，daemon 拿不到代理/证书；或从任务栏固定项、桌面快捷方式启动，绕过了启动入口 | 升级到 0.2.51+，从「开始」菜单启动一次 Grok Build；控制台「Agents Window」应显示启动入口已安装。仍失败时点「安装/修复 Windows 启动入口」，结束所有 Grok Build / Cursor 进程后重开 |
| Windows 控制台「Agents Window」显示「连接未验证」 | Windows 无法读取其他进程的环境变量，只能按 Grok Build 进程（或独立 daemon）到桥接端口的 TCP 连接推断；刚启动或尚未发起模型请求时没有代理连接 | 先发一条消息再刷新；同时确认 daemon 未带 `--local-loop`，且 Statsig 状态不是「local-loop 缓存待重启」 |
| Windows 提示「未找到 Grok Build 安装位置」 | Grok Build 安装在非默认目录，且开始菜单中没有可枚举的官方快捷方式 | 用官方安装器重建开始菜单快捷方式（或正常启动一次 Grok Build），再点「安装/修复 Windows 启动入口」 |
| Windows 安装启动入口失败 | PowerShell / VBS 被安全软件或组策略拦截，无法改写开始菜单快捷方式 | 把 `%APPDATA%\magpie-cursor-bridge` 与 Grok Build 安装目录加入安全软件白名单后重试；卸载时会保留未恢复的入口并提示原因 |
| Windows 日志出现 `EADDRINUSE` 或 agent id 重复 | Magpie 插件列表登记了两份本插件 | 在 Magpie 插件页保留一份，移除 `%LOCALAPPDATA%\magpie-cursor-bridge` 或仓库路径的其余登记 |
| Windows 控制台「后台服务」显示未加载 | 登录自启文件被删除，或从未完成「启动」 | 检查 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\local.magpie.cursor-bridge.vbs`；若曾因安全软件拦截而回退，另查 `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v local.magpie.cursor-bridge`。重新点「启动」会重新注册 |
| Windows setup 提示「启动文件夹自启动不可用」 | 安全软件拦截 Startup 目录中的 `.vbs` | 属预期回退：安装器改用 `HKCU` Run 注册表项，后台照常启动；若同时提示「未能注册登录自启动」，把安装目录加入安全软件白名单后重跑 setup 或点「启动」 |
| Windows 开启远程控制快速隧道报「HTTP 429 Too Many Requests / quick tunnel provisioning failed with status 429」 | 非 Windows 适配问题：cloudflared 调用 Cloudflare 快速隧道创建接口（`api.trycloudflare.com`）被按网络出口 IP 限流（共享 NAT / 代理 / VPN 出口或短时间内创建过多） | 升级到 0.3.46：自动识别 429 并显示中文原因，按 30 秒→60 秒→…→5 分钟专用退避重试，手动重启不绕过冷却，界面显示下次重试时间；通常几分钟内恢复，持续 429 时切换代理/VPN 出口或改用固定域名隧道 |

## Linux

| 现象 | 原因 | 处理 |
|---|---|---|
| Linux 控制台显示「当前平台不支持后台服务」 | 运行在非 Linux/macOS/Windows 平台，或包内缺少对应架构引擎 | 确认 `uname -m` 为 x86_64/aarch64，且 `bin/linux-<arch>/cursor-magpie-bridge` 存在并通过 `integrity.json` 校验 |
| Linux 启动失败：`requires an already trusted CA` | 引擎未在 `argv.json`、用户 NSS 库或系统 anchor 中看到该 CA | 重跑 `bash setup.command`；确认 `~/.config/Cursor/argv.json` 的 `certificate-authority` 指向 `~/.config/magpie-cursor-bridge/data/ca/ca.crt`，然后重启 Grok Build |
| Linux 启动回退为分离进程 | 当前会话没有可用的 systemd 用户实例（容器/WSL/精简系统） | 属预期回退；若希望登录自启，启用 systemd user manager 或执行 `loginctl enable-linger "$USER"` 后重跑 setup |
| Linux 控制台「后台服务」显示 ready 但未运行 | 单元已写入但尚未由 systemd 启动 | 点「启动」，或执行 `systemctl --user enable --now local.magpie.cursor-bridge` |

## CLI 接管（cursor-agent / grok）

| 现象 | 原因 | 处理 |
|---|---|---|
| Cursor CLI 仍走官方后端 | 未通过包装器启动，或桥接断开 | 用 `cursor-agent-bridge` 启动；确认控制台「Cursor CLI 接管」中环境文件为「已写入」 |
| Grok CLI 菜单没有 Magpie 模型 | 未接管、桥接未连接，或 `config.toml` 中已有手动定义的 `magpie-*` 模型 | 在控制台「Grok CLI 接管」中点「接管 Grok CLI」；确认状态为「已接管」且配置文件路径正确 |
| Grok CLI 菜单只有 Magpie 模型，找不到 grok-4.7 | Grok 2.0.9 的目录行为：存在自定义模型时不再请求官方目录 | 属预期；官方模型可用 `grok -m grok-4.7` 或 `/model grok-4.7`；点「恢复官方配置」可完全回到官方菜单 |
| Cursor CLI 提示证书错误 | 系统未信任桥接 CA，且未注入 `NODE_EXTRA_CA_CERTS` | 重跑 `bash setup.command`；使用包装器启动（会自动注入证书路径） |
| 后台被强制终止后 Cursor CLI 连不上 | `agent-env` 残留并指向已停止的代理 | 重新启动后台，或删除 `~/.config/magpie-cursor-bridge/agent-env` |

## Remote-SSH 与 Agents Window

| 现象 | 原因 | 处理 |
|---|---|---|
| Remote-SSH 窗口能选 Magpie 模型，发送后一直等待或报 `ECONNREFUSED 127.0.0.1:<代理端口>` | 远端 Agent Host 访问了服务器自己的回环地址 | 检查 [Remote-SSH 本机路由](integrations.md#remote-ssh-本机路由)，在远程 IDE 窗口运行 `Developer: Reload Window` |
| 独立 Agents Window 连接 Remote-SSH 后选 Magpie 模型报 `Unknown model ID` / `AI Model Not Found` | 远端智能体主机在服务器上直连 Cursor API，不读取 IDE 的 `remoteInferenceRoute` | 展开控制台「Remote-SSH（独立 Agents Window）」卡片启用对应主机并完全退出重开 Agents Window；详见 [独立 Agents Window 的 Remote-SSH 本机路由](integrations.md#独立-agents-window-的-remote-ssh-本机路由)；密码/2FA 主机可按该节手动配置 |
