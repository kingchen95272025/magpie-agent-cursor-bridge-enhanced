# 当前能力清单

> 本文对应 [README](../README.md#13-核心能力) 的 1.3 节，按模块列出全部能力及其引入版本；条目与版本号保持原样。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 目录

1. [核心对话与 Agent 循环](#核心对话与-agent-循环)
2. [模型目录、显示名与请求协议](#模型目录显示名与请求协议)
3. [协议兼容与稳定性](#协议兼容与稳定性)
4. [控制台、诊断与数据管理](#控制台诊断与数据管理)
5. [平台、客户端接入与官方功能](#平台客户端接入与官方功能)
6. [运行模式、安装与升级](#运行模式安装与升级)

## 核心对话与 Agent 循环

| 能力 | 状态 |
|---|---|
| Agent / Composer 对话（含流式文本、思考过程） | ✅ |
| 工具调用循环（读写文件、执行命令、MCP） | ✅ |
| Multitask 后台子代理完成后父代理接管 | ✅ 0.2.7 |
| 子代理模式：异步后台 / 同步阻塞 | ✅ 0.2.8 |
| Task / Multitask 子代理继承推理强度、Fast 与上下文档位（同模型继承父代理，跨模型按 Task Models 设置） | ✅ 0.2.82（引擎 0.2.34） |
| Auto-Review Run Mode（官方分类器直通 / 控制台选择 Magpie 模型本地分类；失败按 fail-closed 转手动审批） | ✅ 0.2.88（引擎 0.2.38） |
| Auto-Review 分类器容错：官方 / Magpie 超时可配置（默认 15 秒，可设 30 秒）；瞬时失败重试一次；显式启用的备用 Magpie 审核（仅无结论失败时复核，明确结论不覆盖）；失败转手动审批时写明分类来源、原因类型与耗时（issue #44） | ✅ 0.2.96（引擎 0.2.43） |
| Auto-Review 恢复重放复用审批决定（会话恢复时同一 pending 调用不再重复分类/二次超时）；审批下发与恢复重放日志；控制台新增「普通手动审批兼容（实验）」开关（分类失败时按普通手动审批下发，不带分类原因，用于排查客户端审批按钮不显示；issue #44 补充反馈） | ✅ 0.2.97（引擎 0.2.44） |
| 后台完成通知与前台续聊并发加固：HTTP/2 同 request_id 新流按 transport 级单调 seqno 处理、无模型首帧有界等待；跨 transport 的排队消息转发到活跃 Run，同会话 InjectContext 重定向与去重、状态回发来源流；后台完成日志澄清（issue #45） | ✅ 0.2.98（引擎 0.2.45） |
| RunRequest 动作显式分类：InjectContext / StartPlan / SubscriptionNotification 成为新 turn，不再把追问误当 Resume 重放旧 pending 工具轮；Cancel 走 runtime 取消并支持旧 request/run id 别名跨 transport 定位；迟到工具结果忽略；新增不含正文的接收、排队、模型上下文与工具派发诊断日志（issue #46/#47） | ✅ 0.2.99（引擎 0.2.46） |
| 取消结清 pending 工具轮（含客户端 `interrupted_pending_tool_call_resolutions`）、Resume 只读可重放/有副作用不重放（优先 store 结清结果与 checkpoint head）、重放看门狗（120 秒超时结清 + abort + 迟到结果丢弃）、用户消息/注入/后台完成在 prepare/finalizing 不丢（请求模板回退、ForwardAction Start、pending auto-start、拒绝不占去重名额、execution run id 别名）、轻量内存库命名共享库 + 锚点连接防重建丢 schema、诊断字段与 `CURSOR_BRIDGE_LOG_FILTER`（issue #45/#46/#47） | ✅ 0.3.2（引擎 0.2.49） |
| 取消/被取代后旧代后台任务完成通知不再启动新模型循环（只消费不执行、空回合正常关流）；新增流级/归属诊断日志（issue #45） | ✅ 0.3.6（引擎 0.2.51） |
| 网络/上游失败重试上下文保持：同 message_id 用户输入重发且客户端 `conversation_state` 已含该 runtime 事件时按 Resume 续跑（保留已提交工具轮，不再触发 `Cursor stable history shrank`）；失败时补发携带失败尝试 partial 思考/文本与未完成工具调用的 checkpoint（issue #69） | ✅ 0.3.47（引擎 0.2.72） |
| 根会话与子代理的大 MCP 目录统一按 8,000 tokens 阈值精简渲染（缺 `GetMcpTools` 的 Ask/Plan/Debug/Multitask 模式自动补工具定义），规则内容去重，避免 `request-context` 不可压缩导致 `context overflow after compaction`；默认 Context 档位跟随模型声明的上下文窗口（1M → 默认 1M，不再固定 200K）（issue #55） | ✅ 0.3.12（引擎 0.2.55） |
| Tab 补全 / 行内补全 | 沿用 Grok Build 原路径 |

## 模型目录、显示名与请求协议

| 能力 | 状态 |
|---|---|
| Magpie 模型目录同步（每 15 秒） | ✅ |
| 模型选择器隐藏 Grok Build Auto（仅桥接目录模式） | ✅ |
| Grok Build 官方模型与 Magpie 模型共存（控制台开关，默认关闭） | ✅ 0.2.40 |
| 控制台「请求协议」诊断（新旧日志来源；显示实际协议与原因） | ✅ 0.2.77 |
| 请求协议选择：自动 / HTTP/1.1 / HTTP/1.0 / HTTP/2（兼容新旧客户端） | ✅ 0.2.77（引擎 0.2.31） |
| 协议切换双向动态自适应：控制台与 Grok Build 内切换均无需重启 | ✅ 0.2.78 |
| 控制台请求协议日志读取防老化（尾部反向扫描，不再回退头部旧记录） | ✅ 0.2.81 |
| 模型显示名短名化（`Opus` 而非三段长名） | ✅ 0.2.4 |
| 控制台模型顺序同步 Grok Build 菜单（选中模型改为显式默认，不再强制置顶） | ✅ 0.2.79（引擎 0.2.32） |
| 控制台模型表按 `modelOrder` 渲染并标注未连接模型 | ✅ 0.2.79 |
| 官方模型共存时启动桥接不再丢失官方模型禁用偏好或把选中项回到 Auto（官方目录失败时用缓存兜底，不返回纯本地目录；issue #40）；控制台提示自定义显示名避免与官方同名 | ✅ 0.2.93（引擎 0.2.42） |
| 模型哈希与显示名解耦：控制台改显示名不再改变 Cursor 选模标识，旧会话不丢原选模型；旧版本哈希保留为兼容别名（`model_aliases` / `id_aliases`）（issue #11） | ✅ 0.3.7（引擎 0.2.52） |
| 官方模型目录上游 4 秒超时并回退缓存/本地目录；出站客户端 10 秒连接超时；HTTP/2 官方模型 Run 经 native-tls + 系统代理流式转发，hudsucker 优先使用系统根证书（issue #52） | ✅ 0.3.9（引擎 0.2.53） |
| 模型显示名默认保留「模型名 · 供应商」：多个供应商共用同名模型时可区分（如 `DeepSeek V4 Pro · 供应商A` 与 `DeepSeek V4 Pro · 供应商B`），仅去掉末尾模型 ID 段；控制台自定义显示名（别名）原样显示、不自动追加供应商（issue #54） | ✅ 0.3.12（引擎 0.2.55） |
| 官方模型 HTTP/2 转发启用 native-tls ALPN，修复官方模型 / 元数据请求访问 HTTP/2-only 的 `agentn.global.api5.cursor.sh` 失败（`error sending request`）（issue #57） | ✅ 0.3.14（引擎 0.2.56） |

## 协议兼容与稳定性

| 能力 | 状态 |
|---|---|
| Grok Build 3.34.23 / 3.35.4 HTTP/1.1 模式 Agent WebSocket 兼容（「正在重新连接…」修复） | ✅ 0.2.86（引擎 0.2.37） |
| 修复 checkpoint system 消息编码为数组导致切回官方模型继续会话报 `System message content must be a string, got array`（旧会话先用 Magpie 发一轮刷新） | ✅ 0.2.90（引擎 0.2.40） |
| 旧窗口/旧会话在引擎重启后续接旧请求不再无限等待（RunSSE/RunPoll 20 秒超时返回 `not_found` 结束帧）；诊断包新增重连时间线与请求/会话/工具调用关联摘要（issue #38） | ✅ 0.2.92（引擎 0.2.41） |
| 提交信息直连不再误走公共 Tab 服务（修复经桥接生成提交信息 HTTP 525，issue #50）；历史会话图片与工具结果图片解码兼容 Cursor 客户端 `Uint8Array` 等形态，Fork 后纯文本追问不再报 `Cursor message is missing image`，prepare 阶段脱敏诊断、缺失 Blob 重试一次、历史附件不可恢复返回 `failed_precondition`（issue #48） | ✅ 0.3.5（引擎 0.2.50） |
| Grok Build 3.29+ 二进制协议编码 | ✅ 0.2.3 |
| Grok Build 3.27 本地循环开关回退 | ✅ 上游 0.2.2 |
| 根消息 JSON 固定 `role` 首位编码（匹配客户端 `{"role":"user"`/`{"role":"tool"` 前缀与 `<user_query>` 搜索）并按摘要迁移旧根 Blob：修复编辑已发送消息（含 Stop 后）重发报 `turn N is not in the model prompt`（issue #59） | ✅ 0.3.17（引擎 0.2.57） |
| 编辑重发状态锚点：每轮新 turn 的 `UserMessage` 写入 `conversation_state_blob_id`（本轮开始前 state Blob，`SetBlobArgs` 下发），让 Cursor 3.35.19 的编辑重发走快路径，修复编辑已发送消息仍报 `turn N is not in the model prompt`（issue #59 复测） | ✅ 0.3.19（引擎 0.2.59） |
| 模型默认 Context / Effort 预设：控制台「模型显示名」卡片按模型设置默认档位并持久化（`bridge-settings.json modelPresets` → `effective.json preset` → `model_configs.preset_*`），预设成为默认变体，更新/重启后保留且目录重建不覆盖，失效档位回退默认并在控制台与引擎日志提示（issue #58） | ✅ 0.3.18（引擎 0.2.58） |

## 控制台、诊断与数据管理

| 能力 | 状态 |
|---|---|
| 数据库管理：分类统计 / 分级清理 / VACUUM | ✅ 0.2.10 |
| 数据库清理前备份 / `quick_check` | ✅ 0.2.24 |
| 自动保留策略（调用日志 / 历史会话，在线分批） | ✅ 0.2.26 |
| 日志尾部 / 错误归类 / 脱敏诊断包（`data/diagnostics`） | ✅ 0.2.26 |
| Grok Build 版本探测与兼容提示 | ✅ 0.2.27 |
| Windows 非默认安装目录（如 D 盘）Grok Build 版本检测（注册表 / 开始菜单 / 启动入口清单） | ✅ 0.2.83 |
| 内嵌控制台「端口设置」改为页内说明（修复 Magpie Windows 点击后空白/返回失败）；`magpie web` 代理访问与访问日志 | ✅ 0.2.87 |
| Magpie 切换浅色/深色或跟随系统外观时，已打开的内嵌控制台即时同步主题与配色，保留展开面板与未保存编辑（无需刷新/重启；issue #42） | ✅ 0.2.94 |
| 分层自检（代理 / 证书 / 网关 / 模型） | ✅ 0.2.27 |
| 模型隐藏 / 搜索 / 单模型测试 | ✅ 0.2.27 |
| 最近调用接口与错误视图 | ✅ 0.2.28 |
| 控制台 GitHub 仓库入口 | ✅ 0.2.29 |
| 一键停止并还原 Grok Build 代理 | ✅ 0.2.31 |
| 参数区分组多行与 `?` 悬浮说明 | ✅ 0.2.35 |
| 参数卡片默认收起、标题显示运行模式 | ✅ 0.2.36 |
| 自动清理移出 supervisor 主进程，对话不再被保留任务卡断 | ✅ 0.2.37 |
| Grok Build 本地存储浏览 / 按类体积诊断 / 会话删除 / 压缩 | ✅ 0.2.38 |
| Grok Build 关闭后仍可浏览与删除本地存储 | ✅ 0.2.39 |
| 实时执行过程与远程控制（**Beta：连接密钥 / 公网隧道**）：独立执行服务（控制台启停/端口/二维码/Beta 标识与说明、桥接监管器托管）、Cursor 风格执行流、主/子代理导航、侧栏子代理树（默认收起/运行中优先/点击不重排）、会话摘要总统计（开始执行/执行时间/上下文/推理深度/Fast）、文件/Markdown/终端预览高亮与行级 diff、文件名引用高亮与点击预览（工作区安全边界）、`@` 引用文件/文件夹、输入框 `/` 与 `@` fixed 浮层菜单、桌面新建会话弹窗放大、消息队列、项目管理（钉住/拖拽/项目组）、会话钉住（默认收起）与删除确认、侧栏拖动调宽、浅/暗主题切换、设置服务端持久化与多端同步、素雅视觉与移动端两级页面 | ✅ 0.3.27（引擎 0.2.63 不变） |
| 远程控制连接密钥与访问控制：多密钥列表（名称/启用/默认密钥/重新生成/删除）、`executionAccessRequired` 总开关与 fail-closed（空列表或全禁用也一律 401）、`#k=` fragment 链接与二维码自动携带密钥（0.3.41 起改为纯地址 + 输入框登录）、`POST /api/execution/auth` 换取 HttpOnly 会话 Cookie + 鉴权后下发页面令牌、吊销下一请求即生效、失败限流、`executionRemoteUrl` 仅 https 并精确放行 origin、拒绝 `Origin: null`、非回环 `/healthz` 只回 `{ok:true}`、CSP 去 `unsafe-inline` 与 `Referrer-Policy: no-referrer`、日志脱敏与设置写锁 | ✅ 0.3.37 |
| 远程控制公网隧道（桥接监管器托管，`lib/execution-tunnel.js`）：Cloudflare 快速隧道（随机地址）/ 固定域名 · Token（`TUNNEL_TOKEN_FILE`，不进 argv）/ 固定域名 · 本地 `config.yml`（`--config`，不改写用户配置）/ 外部入口手填 `executionRemoteUrl`；强前置（已启用连接密钥 + 执行服务健康 + cloudflared 可用，三层防线）；随机地址/固定域名回填 `executionRemoteUrl`，崩溃退避重启换址、端口变化告警；cloudflared 系统已装优先 + 控制台一键下载（GitHub Release 资产 + 强制 sha256 校验 + 安全解包 + `--version` 校验）；密钥变更/全部禁用自动停隧道 | ✅ 0.3.37 |
| 快速隧道地址变化邮件通知（`lib/mail-notify.js` + `lib/execution-tunnel.js`）：首次分配与每次换址邮件通知（10 分钟冷却合并最新地址、失败重试最多 3 次、固定域名不发）；curl + SMTP（465 隐式 TLS / 其它端口 STARTTLS），授权码存 0600 独立文件、经 stdin 传 curl 不进 argv、不回显；邮件只含裸地址与新/旧地址、时间、重启次数（不含 `#k=` 连接密钥）；控制台通知设置面板、保存授权码、发送测试邮件与最近通知/冷却状态；`POST/DELETE /api/execution-tunnel/mail-password`、`POST /api/execution-tunnel/test-mail`；0.3.41 起手动操作（重启桥接控制台 / 隧道 / 执行服务、端口或配置变更）绕过冷却立即通知，冷却仅合并自动重启换址 | ✅ 0.3.39 |
| 多主机识别与主机名称：`hostLabel` 自定义名称（留空回退 `os.hostname()`，`hostIdentity()` 统一 `{name, system, custom}`）；控制台页头徽标与标签页标题、「远程控制」卡片顶部「本机主机名」编辑；手机执行页侧栏品牌行与顶栏徽标；地址变化/测试邮件主题与正文带主机名（`主机：名称（系统主机名）`）；`/api/status` `overview.host` 与 `/api/execution/state` `host`；快速隧道启动 45 秒无地址自动终止并按崩溃退避重启 | ✅ 0.3.40 |
| 快速隧道 HTTP 429 限流处理：识别 cloudflared 输出 `quick tunnel provisioning failed with status 429` / `failed to request quick Tunnel ... 429`，`lastError` 改为中文说明（Cloudflare 针对当前出口 IP 限流，非 Windows/平台适配问题）；专用退避 30s→60s→120s→240s→5min 封顶（`QUICK_RATE_LIMIT_BACKOFF_MS` / `QUICK_RATE_LIMIT_MAX_BACKOFF_MS`）；`rateLimitedUntil` 冷却在控制台 off→on / 重启 / 配置变更与桥接重启间保持（`execution-tunnel.json` 持久化），拿到地址 / 非 429 退出 / 启动超时 / spawn 失败 / 切换固定域名时清零；状态文件与 `GET /api/execution-tunnel` 返回 `retryAt`，控制台提示追加「约 N 秒后自动重试」 | ✅ 0.3.46（引擎 0.2.71 不变） |
| 远程控制动态密码（TOTP，每密钥独立绑定）：`lib/totp.js` 零依赖 RFC 6238/4226（Base32、6 位 / 30 秒 / HMAC-SHA1、±1 步窗口、时间步防重放、RFC 6238 向量单测）；`lib/execution-totp.js` 把 secret / lastStep / 恢复码哈希存 `<config>/execution-totp.json`（0600，不进入设置/日志/诊断/任何接口回显）；控制台密钥行绑定（本地离线二维码 + 手动密钥 + 6 位码确认 + 一次性 8 个恢复码）与认证方式三档（仅连接密钥 / 仅动态密码 / 连接密钥 + 动态密码）；手机登录遮罩先选三种模式（连接密钥 / 动态密码 / 连接密钥 + 动态密码，记住上次选择）：动态密码模式无密钥直接输 6 位码或恢复码（服务端在已启用的仅动态密码设备中匹配，`totp_not_configured` / `totp_invalid` / `totp_unavailable`），连接密钥遇 TOTP 设备按 `totp_required` 自动切模式并预填密钥，双因素同屏两输入框；链接/二维码为纯地址（不再拼 `#k=`，旧 `#k=` 链接兼容）；登录门期间暂停轮询防 401/`visibilitychange` 重置步骤；Cookie v2 带 TOTP fingerprint（重绑/解绑即撤销旧会话）；错误码共用限流；`GET/POST /api/execution-totp`、`POST /api/execution-keys` 的 `authMode`；执行页「退出」按钮与 `POST /api/execution/auth/logout`（本机会话 Cookie 过期回登录遮罩，不影响其他设备） | ✅ 0.3.41 |
| 远程控制显示设置与缩放适配：顶栏/侧栏「显示设置」（字体大小 80%–160%、缩放比例 50%–200%，5% 步进，整体缩放相乘，服务端设置跨设备同步，恢复默认）；手机双指捏合调整缩放比例（rAF 实时预览、松手 5% 吸附保存、阻止浏览器原生缩放、第二指取消左滑、粗指针设备启用）；`html zoom` 与 `dvh/vh/vw`/安全区/JS fixed 坐标换算；桌面紧凑模式（有效宽度 ≤860px 隐藏侧栏、菜单呼出浮层侧栏、隐藏页脚，叠加极窄时浮层整体滚动）、tight ≤340px 与 ultra ≤210px 分层样式适配（摘要/表单单列、侧栏头部与项目行收紧、输入行让位、弹窗按钮纵向占满）；跳转按钮浮于输入岛上方 | ✅ 0.3.42（引擎 0.2.69 不变） |
| 远程控制卡片三步渐进式交互：① 连接密钥（无密钥内联引导、管理面板、按需提示）→ ② 公网访问（方式切换按需展开主机名/Token/配置路径/回源地址/步骤）→ ③ 手机访问（链接复制、公网/局域网二维码、213 字节超限提示与告警）；「使用说明」弹窗（内置快速上手 + 完整说明经 `/api/open docs-remote` 打开仓库文档）、[使用说明](remote-control.md) 与脱敏截图 | ✅ 0.3.37 |
| 远程控制页 PWA 安装适配：Web App Manifest（`/manifest.webmanifest`，`display: standalone`、`start_url`/`scope` 为 `/`）+ 192/512 与 maskable 512 图标（由 `ui/cursor.svg` 生成）+ 透传型 Service Worker（`/sw.js`，仅导航请求网络优先并缓存页面壳离线兜底，不拦截 API、不缓存凭据）；页面 `<head>` 声明 manifest / theme-color / icon / apple-touch-icon；CSP 增加 `manifest-src 'self'` 与 `worker-src 'self'`；`execution-ui.js` 仅在安全上下文注册 Worker；HTTPS（公网隧道 / localhost）下小米浏览器、Chrome、Edge 等 Chromium 内核浏览器可「添加到桌面 → 安装网页应用」（局域网 http 仅能创建快捷方式） | ✅ 0.3.48（引擎 0.2.72 不变） |
| 远程控制页 PWA 状态栏与手机端头部布局：`theme-color` 默认改贴近浅色玻璃顶栏的 `#FFFFFF`（manifest `theme_color` 与 `<meta name="theme-color">` 同步），`paintTheme` 随浅/暗主题动态更新 meta（`#FFFFFF` ↔ `#191C24`），不再使用高饱和 accent 蓝；手机端一级页首行「品牌 + 退出连接/关闭列表/主题」同列（预留 `calc(100% - 114px)`、32px 图标按钮、6px 间距、品牌行间距 6px），次行为「全部收起 + 跟随活跃 + 显示设置」，主机名胶囊完整显示不截断，退出连接不再独占一行 | ✅ 0.3.49（引擎 0.2.72 不变） |
| 远程控制页全面屏返回手势、浮层返回栈与加载动效：manifest 链接按版本号缓存破坏（`/manifest.webmanifest?v=<version>`，每次发版换 URL，SW 壳缓存 `remote-shell-v2`）；手机端头部「退出连接/主题」紧跟主机名胶囊、关闭按钮单独靠右留白防误触；History API 接入系统返回——详情→列表与详情间逐级回退、深链详情先回列表、一级页再返回才退出，隐藏/全屏/弹窗/菜单等 11 类浮层统一返回栈（返回先关最上层、支持两级嵌套、界面关闭自动回收历史、提交中拒绝关闭回滚）；列表首屏与会话切换骨架 loading、新建会话等待 spinner、轨迹淡入与列表↔详情滑动过渡（`prefers-reduced-motion` 禁用） | ✅ 0.3.50（引擎 0.2.72 不变） |
| 远程控制页系统状态栏/底部导航条跟随黑白主题：服务端按 `?theme=` → 已保存主题设置 → `Sec-CH-Prefers-Color-Scheme` 请求头下发对应 `theme-color` / `android-navigation-bar-color` 与 manifest 链接（`?v=<version>&theme=<theme>`），`/manifest.webmanifest` 动态输出对应 `theme_color`/`background_color`（浅 `#FFFFFF`/`#F1F4F9`，暗 `#191C24`/`#101217`）；`paintTheme` 运行时同步更新 meta、导航条 meta 与 manifest 链接 theme 参数；viewport 增加 `viewport-fit=cover`、`color-scheme: light dark`，支持 edge-to-edge 的浏览器由页面背景铺满系统栏并实时跟随主题 | ✅ 0.3.51（引擎 0.2.72 不变） |
| 小米浏览器专用沉浸全屏：小米浏览器 UA（`XiaoMi/MiuiBrowser` 等）请求 manifest 时下发 `display: fullscreen` + `display_override: ["fullscreen"]`（其他浏览器保持 `standalone`），隐藏被外壳压暗的状态栏与恒白底部导航条，页面以自身黑白主题铺满全面屏；`@media (display-mode: fullscreen)` 为顶部预留挖孔呼吸位；切换主题页面即时一致 | ✅ 0.3.52（引擎 0.2.72 不变） |
| 小米浏览器浅色默认白色兜底：`isXiaomiBrowser(req, url)` 同时识别小米 UA 与 `shell=xiaomi` 标记（页面 HTML 与前端自动补链）；浅色主题不再输出 `theme-color` / `android-navigation-bar-color` meta 与 manifest `theme_color`（交给外壳默认白色状态栏，避免被压暗成灰色），暗黑主题继续下发 `#191C24`/`#101217`；`paintTheme` 用 `applyThemeMeta`（null 删除、缺失创建）并同步 manifest 链接 `theme` 与 `shell` 参数；manifest 请求输出排查日志 | ✅ 0.3.53（引擎 0.2.72 不变） |
| 远程控制页跳转按钮（↑/↓）位置：默认固定在会话右下角（桌面 right 20px / 移动端 right 12px + 输入岛上方 `--cx-jump-bottom`），仍支持手动拖动；位置仅保存本机 `localStorage`（键 `bridge-execution-jump-position-v2`，启动清理旧跨设备键），不进服务端同步（`SERVER_SETTING_KEYS` 无 `jumpPosition`），不应用远端值 | ✅ 0.3.54（引擎 0.2.72 不变） |
| 远程控制页侧栏活跃会话栏：有活跃会话时动态显示（含计数与卡片），无活跃会话或筛选「已完成」时整栏隐藏（初始 HTML `hidden` 防闪烁）；移除「暂无正在工作的会话」空态文案与对应样式；会话搜索栏上外边距与下外边距对齐（桌面 2px+头部 10px=12px，移动端上下各 10px） | ✅ 0.3.55（引擎 0.2.72 不变） |
| 远程控制页对话密度设置（参考 Cursor Conversation Density）：设置弹层三档「精简 / 平衡 / 详细」（`conversationDensity`，默认 `balanced`，服务端同步 + localStorage 首屏）；精简档工具调用卡片锁定单行摘要（出错/等待中仍自动展开、AskQuestion 可交互）、平衡档同原行为、详细档所有思考与全部工具卡片默认全展开；手动展开/收起跨轮询重渲染保持，切档/切会话重置；「显示设置」改名「设置」；手机端双指捏合时实时显示「缩放 N%」提示、松手约 0.7 秒后淡出 | ✅ 0.3.56（引擎 0.2.72 不变） |
| 远程控制页性能与实时性整改（P0/P1）：接口拆分（`/overview`、`/trace`、`/live`，旧 `/state` 兼容壳保留一个次版本）、会话级 LRU 缓存与会话指纹（COUNT/SUM(TEXT)/状态计数/rowid/`msg_chars`/关联父子代理/全局签名/stat 门控/single-flight）、gzip 与静态 ETag/304、`/sessions` 复用 overview memo、队列缓存与写失效；前端会话级缓存/滚动恢复/无骨架切换、`apiFetch` 单飞换 token、keyed timeline patch、渲染签名守卫；trace 轻量化（`LIGHT_TEXT_KEEP=2048`、`fieldMeta/preview/change/detailHash`）、最近 24 轮/240 步分窗与“加载更早”、`/call` 详情懒加载（占位/错误重试/缓存） | ✅ 0.3.57（引擎 0.2.72 不变） |
| 远程控制页 SSE 实时推送与回退（P1.5）：`GET /api/execution/stream`（`fetch + ReadableStream + TOKEN 头`，无 EventSource）、握手立即 `hello`、事件 `hello/live/trace-changed/settings-changed/ping/error`（每连接 `seq`）、共享 25s 心跳重验鉴权、2s 队列调度、DB 目录 `fs.watch` + stat 兜底、agent-host `subscribe` 交互去抖、背压 256KB/10s、限额（每客户端桶 6/全局 64，429 不记认证失败）、12h 绝对寿命、`res.on('close')` 清理、包装 `server.close` 先关流；前端 SSE 状态机（帧解析/首帧 12s 与稳态 60s 看门狗/seq 去重/`trace-changed` single-flight/退避 1s→30s/连续 3 次失败回退 1s `/live`/401·403 单飞换 token/429 不进登录门/离在线与可见性恢复/`?stream=0` 回滚开关）；静态资源引用加版本+文件指纹查询串绕过 Cloudflare 4h 缓存 | ✅ 0.3.57（引擎 0.2.72 不变） |
| 远程控制会话图片/文件上传、拍照与全屏查看：`POST/GET/DELETE /api/execution/attachments` 原始二进制上传（图片 8MB / 文件 50MB、魔数嗅探、定时清理）、暂存 `data/execution-uploads/`；客户端高保真压缩默认开启（长边 ≤1600px / ≤1.2MP、WebP q90 / JPEG q92、剥离 EXIF）且每张可切换原图/压缩；Orca 风格「添加到消息」弹层（拍照/照片/文件/工作区文件/技能/命令/先做计划），原生透明 input 覆盖兼容 iOS/Android/桌面，小米 PWA 缺 `onShowFileChooser` 时被动探测并弹引导（复制链接/浏览器打开/原生控件兜底）；≤64KB 文本内联、任意文件落盘到 `<工作区>/.magpie-uploads/` 供模型工具读取，路径放 `selectedContext.extraContext`；支持纯图片空文本、队列附件保真编辑/立即发送；用户图片气泡网格 + 全屏查看器（双击/双指缩放/拖动/左右切换/下滑关闭/下载）；`GET /api/execution/message-image` 从 `bridge.db` 回显桌面与手机历史图片（ETag + LRU，CSP `img-src data: blob:`） | ✅ 0.3.58（引擎 0.2.72 不变） |
| 远程控制新建会话弹窗与输入栏草稿态：弹窗只负责工作区/模型参数/运行模式设置，确认后进入底部输入栏草稿（`NEW_SESSION_DRAFT_ID`），首条消息发送时才创建会话并支持附件/技能/命令/`@` 引用，切换会话自动清草稿；Agent Host 恢复期间 options 失败不缓存并自动退避重试 | ✅ 0.3.58（引擎 0.2.72 不变） |
| 远程控制左侧栏长按重命名会话：侧栏与活跃列表 pointer 长按（550ms）打开重命名弹窗，别名存 `layout.sessionNames` 跨设备同步并覆盖侧栏/置顶/活跃/面包屑/标题/摘要/搜索，留空或改回原标题恢复默认；保存时经 Agent Host `SetSessionTitle` 回写 Grok Build（Cursor）会话标题（首次改名用 `ListSessions` 记录原标题快照 `layout.sessionOriginalTitles`，清除时回写恢复；Agent Host 不可用/会话不存在时保留本地别名并提示仅本页生效） | ✅ 0.3.70（回写增强） |
| Agent Host 保活与自动唤醒兜底：远程控制服务运行期间持有 `OpenAgentHostSurfaceChannel` 长连接（独立 client id、拒绝 surface 回调、15s 心跳/45s 超时重连），避免 `grok-agents` daemon 因 60 秒无客户端而 idle 退出；socket 缺失时用 Cursor 自带 node + `daemon.cjs` 以 `--detached` 自动拉起并按桥接代理/CA 环境启动（Windows/自定义目录跳过），带冷却与退避；服务关闭释放通道让 daemon 可正常空闲退出 | ✅ 0.3.58（引擎 0.2.72 不变） |
| 远程控制页「工作区」面板（对标 Orca 移动端会话右侧栏）：会话顶栏分支图标进入全屏工作区——**源代码管理**（分支与同步状态 已是最新/落后/未推送/未发布/已分叉；未提交/已暂存/冲突分区与 +N -N；行内暂存/取消暂存/全部暂存/全部取消暂存/放弃（二次确认）；点击查看 diff（≥128KiB 或 >4000 行截断）；拉取/推送/发布分支；提交 / 提交并推送；提交记录、提交详情与提交内 diff；分支切换确认）、**文件**（目录树懒加载、git 状态与忽略标记、搜索文件、复用全屏预览）、**检查项**（PR 摘要与 CI 检查四分组，经本机 `gh` CLI，未安装/未登录/非 GitHub 远端优雅引导）；服务端新增 `control/execution-git.js` 与 `/api/execution/git/*`、`/api/execution/workspace/tree`（`-C repoRoot` + `--literal-pathspecs`、环境变量白名单、`core.fsmonitor=false`、`--no-verify`、状态白名单与 gitdir 隔离、冲突守卫、每仓库串行锁与远程操作互斥、读写限速 180/60 次每分与子进程并发上限 4）；系统返回手势逐级回退；手机端会话页顶栏隐藏重复的退出连接/主题切换按钮（左侧栏保留） | ✅ 0.3.59（引擎 0.2.72 不变） |
| 远程控制会话文件附件落盘位置改为 Cursor 项目目录：非内联文件不再复制到 `<工作区>/.magpie-uploads/`（避免污染仓库），改落盘到 `~/.cursor/projects/<slug(工作区绝对路径)>/magpie-uploads/<附件id>__<文件名>`；slug 规则与 Cursor 项目目录一致（非字母数字替换为 `-`、合并连续 `-`、去首尾 `-`，对应 Cursor Read 允许根目录），消息本地路径与 `selectedContext.files` 同步指向新位置；旧 `.magpie-uploads` 未发送附件发送时自动迁移并删除旧文件，过期清理兼容新旧目录 | ✅ 0.3.60（引擎 0.2.72 不变） |
| 执行页控制（经本机 Cursor Agent Host daemon，Windows 经命名管道）：新建会话（工作区/5 种运行模式/模型与参数/斜杠命令与技能）、发送消息、停止当前回合、`AskQuestion` 回答、运行中消息队列编辑/删除/立即发送/重排及全屏编辑 | ✅ 0.3.25（Windows 管道检测修复，引擎 0.2.63 不变） |
| 远程控制页语音能力（Voice Input / Voice Chat，设置 → 语音按钮各自开关，默认隐藏）：Voice Input 经 StreamStt 流式转写（`/voice/stt` 回退 + `/stt/start` + 有序分块 `/stt/audio?seq` + `/stt/stop` 合并尾部音频与 `finalSeq` 等待在途补齐；12 kHz PCM，录音期间中间文本实时预览、停止瞬间先填中间文本、最终原位替换；状态条 preparing/listening/transcribing + 计时/电平/取消，长按输入框同流程）；Voice Chat 中继 xAI Realtime WS（`MintRealtimeVoiceSecret` → DoH → WSS，SSE 下行 + `/call/audio` 有序分块并发上传、`/call/config` 实时配置、SSE 断开自动 `callStop`）；默认 G.711 μ-law 8kHz 省流（Quality 可切 High 24k）；默认全屏（系统返回只收半屏）+ 半屏语音条、计时/28 根波形/状态、点波形打断、半双工防回声、180ms 播放抖动缓冲；Voice 29/Speed/Language/Microphone 配置菜单（fixed 锚定设置按钮）、localStorage 偏好与 30 条语音记录（设置弹窗可回看）；语音工具集 8 个（send_task / recall_text_messages / search_conversations / peek_changes / peek_runs / peek_agents / stay_silent / end_the_call）+ `work_landed` 进展播报；凭据层支持 macOS 钥匙串与 Windows（0.3.72：DPAPI 解 `Local State` 的 `os_crypt` 密钥 + AES-256-GCM 解 `v10` 载荷，插件宿主 PATH 缺 WindowsPowerShell 时按绝对路径调用），Linux 未适配 | ✅ 0.3.71（引擎 0.2.74）；Windows 凭据适配 0.3.72 |
| 远程控制页历史会话整页与返回恢复：顶栏最右时钟入口 → `#sessionHistoryPage`（对齐工作区布局，搜索/刷新/按置顶→运行中→最近更新排序，行内标题/项目/时间/状态标签）；每页 20 条、搜索 100 条/页边搜边补全（≤600）、滑到底加载下一页；服务端 `/api/execution/sessions` 按项目 30s 缓存（`fresh=1` 强制、新建/改名/删除清缓存）+ 前端按项目缓存（再开秒开、>15s 静默刷新、刷新保留旧列表）；移动端从历史页进会话后返回/系统返回回到历史页并保留搜索词/高亮/滚动，历史页再返回回到进入前（首页或原会话），从详情打开历史页返回可回原会话 | ✅ 0.3.71（引擎 0.2.74） |
| 远程控制页视觉与交互统一：首页启动页（logo + 欢迎语）与首页工作目录快速切换 chip/搜索浮层；设置弹窗重设计（统一中性色/细分隔线、抽屉开关动画、居中轻提示、语音按钮开关与语音记录入口）；工作区/git 管理/文件查看器/全屏输入/顶栏统一底色 `var(--cx-bg)` 去分割线（全屏沉浸）、文件查看器灰底白卡、manifest 主题/背景 `#F5F5F5`；移动端侧栏 `#sessionList` 恢复纵向滚动；输入框占位符放大时单行省略、移动端「输入消息…」；语音按钮间距与顶栏图标尺寸统一 | ✅ 0.3.71（引擎 0.2.74） |
| 远程控制页消息操作：每条用户消息一键复制、检查点 #N 徽标，长按/右键消息打开操作面板（复制消息 / 编辑并重新发送 / 从此消息或回复创建分支）；编辑重发经 Agent Host `SendAction` 携带原始 `messageId` 与该回合前 `conversationState`（`AttachSession` 回放取 `baseHistory`），可选 `restoreFileCheckpoints` 同时还原工作区文件，运行中禁用；`bridge.db` 仅展示检查点链活动分支（旧分支行保留不显示）；`ForkSession` 创建分支会话并立即预览继承至该回合的历史（`/trace`、`/live`、`/call`、`/stream` 支持分支预览），首条消息后落库 | ✅ 0.3.73（引擎 0.2.74 不变） |
| 远程控制页停止可靠性与首页手势：停止请求 10s 超时 + 自动重试一次（`STOP_REQUEST_TIMEOUT_MS` / `STOP_AUTO_RETRIES`）、瞬断重试、服务端回退数据库 `runs.cursor_request_id` 定位当前回合，避免一次挂起请求锁死停止按钮或刷新后仍显示运行中；手机端首页全面屏返回/左→右滑手势：轻滑打开左侧栏并提示再返回退出，两次或长滑（≥50% 屏宽）由浏览器/PWA 原生退出，独立 PWA 优先 `window.close()` | ✅ 0.3.73（引擎 0.2.74 不变） |
| 远程控制页 Agent Host 认证自愈：`Model List` 遇 `listing models needs an access token` 时读取本机 Cursor 登录凭据（`cursorAuth/accessToken` 密文经 macOS 钥匙串 / Windows DPAPI 解密，回退明文并跳过过期 JWT）经 `UpdateDaemonAuth` 推送 daemon（固定 clientInstanceId、带 issuedAtMs/expiresAtMs）并重试；成功冷却 30s / 失败 60s、并发合并；凭据工具抽到 `lib/cursor-credentials.js` 与语音共享 | ✅ 0.3.74（引擎 0.2.74 不变） |
| 僵尸运行会话清理与强制终止/删除：`settleStaleRuns` 按引擎取消形态收尾残留 running 行（runs / llm_calls / active_run_id / invalidated_generations）；`/api/execution/interrupt` 在 daemon 报 `not_running` 或 `force:true` 时自动收尾并返回 `settled`；`/api/execution/sessions/delete` 残留状态直接放行、真运行 409，`force:true` 先尽力中断再删；前端「强制终止会话」确认与「强制删除」二次确认；`live` 只认仍在运行的 run 的待处理回合与 running 调用 | ✅ 0.3.74（引擎 0.2.74 不变） |
| 远程控制页首页新建会话默认选项跟随最近一次会话：`rememberComposerChoice` 把模式/模型/参数写回 newSession 偏好（选项变更、会话选项加载、发送消息），首页草稿与刷新后按偏好初始化（不再固定回默认模型）；桌面端顶栏新增回到首页按钮 `#homeOpen`（仅桌面端会话详情页显示） | ✅ 0.3.74（引擎 0.2.74 不变） |
| 分支会话命名与列表：fork 默认名 `源(copy)`，重名依次 `源(copy 2)`、`源(copy 3)`…，旧 `源 · 分支` 记录自动迁移去重；未落库 fork 以 `forked` 状态实时并入父会话项目列表（overview/sessions，含 etag 签名），落库后不重复且保持 fork 标题（列表/活跃栏/trace），改名同步、删除清理；会话列表项「复制会话」按钮整份克隆（不带 turnId 调 ForkSession 克隆当前状态，不依赖事件历史）；列表状态标签「分支」与 accent 圆点 | ✅ 0.3.74（引擎 0.2.74 不变） |
| 远程控制页下拉刷新重构：左侧栏抽屉内下拉（列表顶部，≥80px 松开）刷新会话列表（不整页重载）；首页全局下拉刷新整页；会话详情页保持轻拉加载更早 / 远拉刷新整页；修复抽屉 overlay 阻塞手势（仅非抽屉浮层阻塞）、pull 提示 z-index 62、抽屉 overscroll 拦截 | ✅ 0.3.74（引擎 0.2.74 不变） |
| 远程会话同步进 Cursor IDE 历史：远程控制页新建 / fork 的会话自动镜像到 Cursor `state.vscdb`（`composerHeaders` + inline `composerData` + `bubbleId` 行，`conversationState` 经 connect+proto `AttachSession` 原样取得）；`sessions/new` / 语音新建 / `sessions/fork` 后 `schedule` 重试、每 25s `sweep` 回填与更新、改名同步、删除清理；原生会话不触碰、被 IDE 删除则 suppressed；`cursor-ide-sync.json` 注册表；IDE 需 Reload Window / 重启 Cursor 才显示 | ✅ 0.3.75（引擎 0.2.74 不变） |
| 返回来源（从哪进就从哪返）：左侧栏抽屉进入的会话，顶部返回与系统返回均重新打开抽屉；手机详情页返回按钮 title「返回上一页」 | ✅ 0.3.75（引擎 0.2.74 不变） |
| 首屏 / 加载 / 抽屉动效：`data-booting` 滑光加载条 + Logo 弹入呼吸 + shimmer 占位；首页 hero / 输入栏入场与 `cx-pane-in-left`；骨架屏 shimmer 错峰重做、列表首次入场 `.cx-list-enter`；抽屉关闭 `.cx-drawer-out` 滑出动画 | ✅ 0.3.75（引擎 0.2.74 不变） |
| 远程控制页源代码控制（对齐 Orca 移动端）：标题「源代码控制」+「···」操作菜单（推送/获取/拉取/快进/同步/变基/切换分支/提交记录/刷新/强制推送；未发布分支含发布分支）、更改/PR 分段、分支状态行与分支对比（`此分支上 N` 对比 base）、分区与全部暂存/取消暂存、文件行状态字母/统计/暂存按钮/左滑放弃、底部下一步操作条（暂存/提交/推送/拉取/同步/发布）；后端新增 fast-forward、rebase、force-push、branch-compare 与 diff scope=branch | ✅ 0.3.76（引擎 0.2.75） |
| 远程控制页操作反馈：移除页内提示条，改为全局遮罩 loading（`#globalBusy`，「正在获取…」等）+ 居中 toast 结果（错误红色），慢 git 操作统一遮罩+toast，暂存等毫秒级操作不弹遮罩 | ✅ 0.3.76（引擎 0.2.75） |
| fork 内容与删除保护：Agent Host fork 为独立拷贝，父会话已删/不在 bridge.db 时用 fork 自己的 Agent Host 历史（`sessionMessages` + `traceFromAgentHostMessages`）兜底预览，旧 fork 工作区自动回填；删除父会话先检查子 fork，无 `acknowledgeForks` 返回 409 二次确认，不连带删除分支、分支保留历史内容 | ✅ 0.3.76（引擎 0.2.75） |
| 停用/移除插件后模型列表残留与官方模型不可用（issue #52）：断开持续 20 秒后清理仍带着桥接代理环境的 Cursor Agent Host 守护进程（`grok-agents`，POSIX 读环境/启动时间兜底，Windows 按 Cursor 创建时间规则），控制台停止与卸载立即清理；`bridgeProxyFromRoot` 不再使用 `lastProxy`；执行服务与 Cloudflare 隧道随连接启停（断开即停、重连恢复）；诊断包新增 `agentHostDaemon` 与 `stale-agent-daemon` 提示 | ✅ 0.3.77（引擎 0.2.75 不变） |
| 远程控制在线演示（GitHub Pages）+ 控制台「在线体验」入口：`demo/` 复用真实前端 + Mock 请求层（含 SSE）与演示数据世界，16 个业务场景 + 完整交互状态机；控制台远程控制卡片「在线体验」经 `/api/open` 白名单 `demo` 目标打开在线演示；文档与截图（执行页 19 张 + 控制台 9 张）以演示数据重截 | ✅ 0.3.78（引擎 0.2.75 不变） |
| 远程控制 AI 辅助：「优化提示词」（输入框上方工具栏模型信息之后 / 全屏输入底部 ✨ 按钮，重写草稿，保留 `@`/`/` 标记与语言，进行中可取消、一次撤销、连续编辑不覆盖）与「生成提交信息」（源代码控制提交信息框 / 全屏提交信息 ✨ 按钮，未暂存时也可编辑/全屏/生成，优先读取 staged diff，无暂存回退全部未提交更改含未跟踪文件清单，按 Conventional Commits 生成符合输入框规范（第一行标题、空行后 `- ` 要点正文）的简体中文提交信息，同样可取消与撤销）；默认提示词取自 Alma（MIT，最小适配；优化器重写前读取服务端按会话构建的 `<workspace_context>`：工作区分支/未提交文件/近期提交/目录布局 + 全局 User Rules + 项目 Cursor Rules 索引与相关规则片段，并要求实现类草稿按「对标与参考 / 功能点 / 需求范围」分点重写），控制台新增「AI 辅助提示词」卡片自定义（`bridge-settings.json` 的 `aiAssist`，空 = 默认）；模型跟随 Magpie 当前连接模型（`connection.json` → `/chat/completions`）；新增 `POST /api/execution/prompt/optimize`、`POST /api/execution/git/commit-message`（独立 `ai` 限流桶 20 次/分钟；`git stagedDiff` 前缀限定 + 8,000 字符截断）；会话输入框与提交信息框（含全屏）支持有内容时 × 一键清空（取消进行中请求、清除撤销态、不删附件） | ✅ 0.3.79（引擎 0.2.75 不变） |

## 平台、客户端接入与官方功能

| 能力 | 状态 |
|---|---|
| 独立 Agents Window 的 Remote-SSH 经本机 Magpie 推理（反向隧道 + 远端环境同步） | ✅ 0.2.89 |
| 修复停止桥接后残留 `agent-env` 导致官方模型仍走旧代理端口、反复重连（issue #37） | ✅ 0.2.91 |
| Remote-SSH 远端 profile 同时导出小写代理变量（`https_proxy` / `http_proxy` / `no_proxy`），避免远端主机局域网代理覆盖本机桥接（PR #51） | ✅ 0.3.3 |
| 本机 cursor-agent 注入面（agent-env / Agents Window 环境钩子 / 一次性命令）同步导出小写 `https_proxy` 与 `no_proxy`，避免主机 shell 小写代理覆盖本机桥接 | ✅ 0.3.4 |
| Windows 证书安装兜底：控制台「安装证书」按钮单独重试本机 Root 信任（已提权时直连 `certutil`、否则一次 UAC），修复含空格证书路径被 `Start-Process` 拆分与失败原因被吞（issue #53） | ✅ 0.3.8（引擎 0.2.52） |
| Windows 断开/停止/插件移除自动清理 `agent-env.cmd` 并恢复被接管的开始菜单快捷方式；多候选 `connection.json` 取最新有效文件；自检新增 Windows 系统根证书校验，诊断包识别残留代理/环境/启动入口/未还原 journal（issue #52） | ✅ 0.3.9 |
| Windows 证书安装 PATH 兼容：PowerShell / certutil / reg 按绝对路径解析，本机 Root 信任改读注册表（不依赖 PowerShell），修复插件宿主 PATH 缺 `WindowsPowerShell\v1.0` 时「安装证书」报 `Executable not found`（issue #53） | ✅ 0.3.10（引擎 0.2.53） |
| 补充常见问题：官方 MCP / 插件市场 / 云端技能依赖真实 Cursor 账号登录，说明本地体验账号（`cursor@ai.com`）与真实账号的区别及排查方法（issue #56） | ✅ 0.3.15（引擎 0.2.56） |
| 控制台「账号」卡片：虚拟账号（`cursor@ai.com`）免登录一键切换、真实账号自动备份与一键切回；确认弹窗后自动退出并重启 Grok Build（Cursor）；虚拟账号下支持本地 Computer Use（`local_computer_use` gate + sidecar manifest 下发）（issue #56） | ✅ 0.3.20（引擎 0.2.60） |
| 历史会话续聊容错：本地缺失历史 Blob 时跳过对应引用边并告警，恢复长会话发送新消息不再报 SQLite 787 外键失败（issue #61） | ✅ 0.3.21（引擎 0.2.61） |
| 后台完成通知的 stale / duplicate 收流统一补发空 `turnEnded`（issue #45：重复投递的完成通知不再被客户端误判为连接掉线而持续重投，避免占用宿主 turn 队列阻塞前台追问） | ✅ 0.3.23（引擎 0.2.63） |
| 控制台「模型」卡片：标题由「模型显示名」改为「模型」，新增 Fast 预设列（跟随默认 / 开启 / 关闭），显示名列「默认」按钮快速填入 Magpie 原名（引擎 0.2.62 将 Fast 预设作为默认变体，显式请求参数优先） | ✅ 0.3.22（引擎 0.2.62） |
| 代理切换后自愈（残留安装锁 / launchd 半加载 / 启动结果可见） | ✅ 0.2.49 |
| Windows 系统代理切换后桥接不再退出（按需计划任务启动） | ✅ 0.2.50 |
| Windows Agents Window 代理注入（启动入口接管 + 专用兜底） | ✅ 0.2.51 |
| Windows Agents Window 运行态诊断与 local-loop 修复 | ✅ 0.2.51 |
| Cursor CLI（`cursor-agent`）共用同一套桥接与模型 | ✅ 0.2.33 |
| Grok CLI（`grok`）模型端点注入（与 Cursor CLI 独立接管） | ✅ 0.2.52 |
| Orca 聊天接管（官方入口 + 配置兜底） | ✅ 0.2.34 |
| Orca 接管持久化与后台自动维持 | ✅ 0.2.35 |
| Windows 自启动被拦截时回退注册表，setup 不再中止 | ✅ 0.2.37 |
| Agents Window（Molten）走桥接代理 | ✅ 0.2.46 |
| Statsig gate 键与客户端哈希一致（`h*31+c` 十进制） | ✅ 0.2.46 |
| Agent Review（bugbot；官方模型或指定 Magpie 模型） | ✅ 0.2.77（引擎 0.2.31；本地 review、预算档位、自定义提示词与三协议入口） |
| Remote-SSH 窗口的 Agent 经本机 Magpie 推理 | ✅ 0.2.73（命名档案写入本机路由；Private Inference 除外） |
| Agents Window daemon 未走代理自动检测与空闲修复：macOS 环境段读取兜底（`pgrep -fl`）、`GET /__byok-api__/runs` 活跃检查、空闲时优雅退出并带桥接环境重开 Grok Build、宽限期与冷却 | ✅ 0.3.29（引擎 0.2.64） |
| BootstrapStatsig 回退保留 Molten 门控与上游响应解压/重试/诊断；后台 Shell 完成提示语条件化（issue #64 / #63） | ✅ 0.3.29（引擎 0.2.64） |
| 按 Run ID 导出脱敏时间线：`GET /__byok-api__/runs/{run_id}`、`GET/POST /api/diagnostics` 带 `run`、`bridge.js run-report <run_id>`（引擎 0.2.65；正文与工具参数/结果不外带） | ✅ 0.3.30（引擎 0.2.65） |
| 磁盘占用明细与清理预览：`readOccupancy`（数据库/日志/诊断/备份/缓存/旧引擎/临时文件）+ 只读 `GET /api/database/cleanup/preview`（删除行数、VACUUM 估算、targetBytes 建议） | ✅ 0.3.30（引擎 0.2.65） |
| 测试夹具与随机操作骨架：`test/harness/`（隔离环境、模拟网关、假引擎、唯一编号写入计数、种子回放与失败最小化）；issue #62 测试蓝图 `docs/test-blueprint.md` | ✅ 0.3.30（引擎 0.2.65） |
| 失效模型隔离：选中模型从目录消失时降级为空选择（保留目录/官方模型），引擎与代理继续运行，`status.warning` + `model-selection` 诊断 hint 提示到 Magpie → Agents 重选，恢复后清除（issue #62 批次 2） | ✅ 0.3.31（引擎 0.2.66） |
| 取消后不再派发审批等待超时结果：Auto-Review 分类器等待期间 Stop 后，分类器超时/返回的 fail-closed 审批不再派发工具（引擎 `RunHandle::cancellation_token` + `start_batch` 取消检查） | ✅ 0.3.31（引擎 0.2.66） |
| 清理预览口径对齐：手动 `traces` 清理为全量（`cutoff: null`，与 `cleanDatabase` 一致），`targetBytes` 非 sessions 返回 0；P0 回归用例（A1/A3/A4/B1/B2/B3/B5/B6/C3/C4）与 `assert_database_integrity` 完整性夹具 | ✅ 0.3.31（引擎 0.2.66） |
| 夜间跨层场景与报告（`test/nightly`）：真实引擎注入矩阵（C3/C4）、三对照（C1/C5）、重启恢复（B5/B6）、SSH 模拟断连（C6）、两执行页并发（A5）、清理长稳（B8）、随机操作种子（F2）；JSON/MD 报告脱敏并附未测项与最小复现 | ✅ 0.3.32（引擎 0.2.67） |
| 测试用回环官方上游 `CURSOR_BRIDGE_OFFICIAL_UPSTREAM`（仅 loopback `http://`，非回环启动前拒绝），供跨层三对照与诊断 | ✅ 0.3.32（引擎 0.2.67） |
| 引擎层夜间注入/并发/长稳用例：`fault_matrix`（重试/超时/心跳/断流/TTFR）、`three_way`、`multi_window`、`long_session`、迁移中断长版；`cargo test -- --ignored` 运行 | ✅ 0.3.32（引擎 0.2.67） |
| 夜间流水线：桥接 `nightly.yml`（ubuntu-latest + macos-15-intel）与引擎 `nightly.yml`（ubuntu-22.04 + macos-15-intel），常规 + `--ignored`，报告与日志 artifacts | ✅ 0.3.32（引擎 0.2.67） |
| 容量预算与文件上限：`logsMaxMB`（supervisor*.log / execution-service.log 轮转）、`diagnosticsKeep`/`diagnosticsMaxMB`（诊断包按份数+容量保留）、`databaseSoftLimitMB`（bridge.db 已用页+WAL 超限先清 traces 再删最旧会话，默认 4096MB，0 关闭）、`$TMPDIR/bidi-dump-*.bin` 20 份/32MB/7 天；worker/supervisor/导出/执行服务启动全链路接入并记录日志 | ✅ 0.3.33（引擎 0.2.67） |
| 控制台入口：数据库卡片「磁盘占用明细」与「清理预览」（只读，范围/目标容量估算）、日志与诊断卡片「按 Run 导出脱敏时间线」、设置表单容量字段（回显/保存/默认值） | ✅ 0.3.33（引擎 0.2.67） |
| 流畅度基线 D1–D6：supervisor 冷启动拆分、大库执行状态打开/轮询/切换耗时、TTFR 拆分（注入延迟与心跳不计、失败率）、工具结果到状态可见、流内取消与断流重试耗时；`performance-baseline.{json,md}` 与基线对比、`baselines/<platform>/performance.json` | ✅ 0.3.33（引擎 0.2.67） |
| 磁盘基线 E1–E8：固定负载（大回复/压缩触发/重启）增量与外推 1/8/24h、清理预览 vs 实测释放、容量上限验证、只读备份失败与 Linux tmpfs ENOSPC、lite 零增长、软上限实测；`disk-baseline.{json,md}`、`scripts/disk-soak.mjs --hours=1|8|24` 真长跑、`baselines/<platform>/disk.json` | ✅ 0.3.33（引擎 0.2.67） |
| 夜间流水线更新：引擎复制到包内 `bin/`、dispatch `hours`（≤5h）真长跑、350 分钟超时、macOS 系统钥匙串信任 + 指纹校验（修复 runner 上登录钥匙串阻塞）；引擎 CI macOS clippy 改 `macos-15-intel` | ✅ 0.3.33（引擎 0.2.67） |
| F1 安装旅程端到端（隔离 HOME/root、假系统命令、真实引擎 `--init-ca` 与真实暂存 supervisor）：全新安装 → 首次配置（待机→连接→对话→代理还原）→ 迁移到第二台机器（CA 复用、历史保留）→ 卸载（rc/入口恢复、CA 与数据保留）→ 重装（release 复用、再对话） | ✅ 0.3.34（引擎 0.2.67） |
| F2 进程级随机操作动作池（23 个动作：settings/timeline/connection、损坏 journal、只读 root、supervisor 启停/SIGKILL、控制台与执行服务 API、清理预览、保留清理）与 12 种子 × 40 步夜间回归、失败自动最小化与复现命令 | ✅ 0.3.34（引擎 0.2.67） |
| F3 边界条件场景：特殊字符路径（含真实 supervisor/引擎/对话与隔离 rc 钩子）、半写配置（settings/timeline/connection/journal）、只读 root、TZ 与未来时间、控制台并发保存/外部编辑/越界/畸形 JSON/`__proto__` | ✅ 0.3.34（引擎 0.2.67） |
| F4 长期累积场景：4 轮真实 supervisor/引擎对话 + 控制台/执行服务启停，采样进程/fd/活动资源/RSS/临时文件/诊断包并断言空闲回落；进程内服务器句柄回收单测 | ✅ 0.3.34（引擎 0.2.67） |
| 探索修复：`CURSOR_BRIDGE_HOME` 隔离下的 agents-window rc 钩子写入隔离 home（不再改写真实 `~/.zshrc`）；损坏 `settings-journal.json` 自动隔离为 `.corrupt-<epoch>`；supervisor 停止后不再因未清除定时器多存活约 12 秒（SIGTERM→退出 14.0s → 2.0s） | ✅ 0.3.34（引擎 0.2.67） |

| 历史会话多条 reasoning 签名兼容：官方 Claude 单条 assistant 消息含多个 `reasoning.signature`（thinking + narration）时保留首个并跳过其余，BYOK envelope 优先、多个 envelope 仍报冲突；修复旧会话切到桥接模型后恢复解码失败（issue #66） | ✅ 0.3.35（引擎 0.2.68） |
| MCP 工具归一化去重：`request.mcp_tools` 与 `RequestContext.tools` 重复或归一化碰撞时保留首个（`request.mcp_tools` 优先）并 warn，修复 `duplicate MCP tool name after normalization` 导致 MCP/Kettu 工具整轮不可用（issue #65） | ✅ 0.3.35（引擎 0.2.68） |
| Statsig bootstrap Connect-JSON 兼容：Molten 窗口 `application/json` 请求的 BootstrapStatsig 响应按 JSON 打补丁并写入 gate memory（`statsig-gate-memory.json`），上游拒绝/不可达/解码失败时按请求编码返回 JSON/proto 的 local 回退并保留 molten gates（issue #64 跟进） | ✅ 0.3.36（引擎 0.2.69） |
| Statsig gate memory 写入保护：仅真实账号 Authorization 且 `hash_used` 非空、`user.userID` 与主账号 `authId` 一致的上游响应才更新记忆；空表/缺 gate 不清空；账号指纹隔离与切换重置；`false` 观察需间隔 ≥60 秒二次确认才覆盖 `true`；`serving Cursor Statsig bootstrap` 日志增加 Molten gate 实际值与脱敏 `userID` 前缀（issue #64 再跟进） | ✅ 0.3.43（引擎 0.2.70） |
| 兼容 Magpie 0.1.7837+ Bun 运行时目录迁移：`setup.command` 依次探测 `${XDG_CONFIG_HOME:-~/.config}/magpie/runtimes/bun`、`~/.config/magpie/runtimes/bun` 与旧目录 `${XDG_CACHE_HOME:-~/.cache}/magpie/bun`、`~/.cache/magpie/bun`（选中目录交给 `state.json current` 解析，保持 bash 3.2 兼容）；控制台 `installerCommand()` 在非 Windows 且未显式设置 `MAGPIE_BUN` 时透传宿主 `process.execPath`（`startInstallJob` / `startDetachedSetup` / `runStatus` 合并 env），修复控制台升级/重启报「找不到 Magpie 的运行环境」（issue #68） | ✅ 0.3.44（引擎 0.2.70 不变） |
| Statsig bootstrap 客户端类型过滤与 gateMirror 兜底：请求头 `x-cursor-client-type` 或响应 `user.custom.clientType` 为 `cli` 的后台 `cursor-agent` worker 响应不写 gate memory、不记 `pending_false_since_ms`、不确认 `false`；`serving Cursor Statsig bootstrap` 日志增加 `client_type`；`local` 回退读取主账号匹配的 `cursor.agentsWindow.gateMirror`（`mirror=true` 纠正记忆缺失/污染 `false`，`mirror=false` 不破坏 60 秒二次确认防抖）（issue #64 第四次跟进） | ✅ 0.3.45（引擎 0.2.71） |
| Windows 引擎资产修复与安装诊断：win32-x64 0.2.69 改用 Docker builder 重建并更新摘要/资产指向 v0.3.38；`run()` 失败带退出码/NTSTATUS（如 0xC0000005 ACCESS_VIOLATION）、`verifyEngine()` 明确报「原生引擎无法在本机运行」、`lastLogLine` 优先展示失败行；上传脚本对本机可执行平台做 `--version` 自检（issue #67） | ✅ 0.3.38（引擎 0.2.69） |

## 运行模式、安装与升级

| 能力 | 状态 |
|---|---|
| 运行模式：默认 / 轻量（SQLite 不落盘） | ✅ 0.2.6 |
| 首次安装 / 插件升级自动初始化并启动后台（无需手动点「启动」） | ✅ 0.2.84 |
| 无供应商模型待机启动（引擎允许空模型目录并挂代理，后续配置模型自动热同步） | ✅ 0.2.84（引擎 0.2.35） |
| 引擎发布体积优化与 gzip 压缩分发（无感知升级，CA / 配置不变） | ✅ 0.2.85（引擎 0.2.36） |
| 升级/初始化不再被 180 秒超时截断：引擎下载支持断点续传、自动重试、进度展示与手动导入；控制台分别显示插件包、已安装后台与引擎版本并标注「升级未完成」；切换中断自动恢复旧后台（issue #43） | ✅ 0.2.95 |
| 轻量模式极致轻量化（诊断/遥测明细/Cursor trace 关闭、单连接内存库）与多工具调用工具轮 settled 竞态修复（`settled tool round has no completion barrier`） | ✅ 0.3.0 / 0.3.1（引擎 0.2.47 / 0.2.48） |
| 控制台启动/重启/自动初始化优先使用已安装的较新安装源，旧 Magpie 插件宿主副本不会再降级后台；旧引擎打不开被新引擎迁移过的 `bridge.db`（`Migration(VersionMissing)`）时明确提示恢复路径并指数退避重试；控制台区分旧插件副本与已安装后台版本 | ✅ 0.3.13（引擎 0.2.55） |
| Android App 配套与壳模式：远程控制页 `?shell=1` 壳模式（跳过首页守卫与首页滑动退出，覆盖层返回栈不变），新增 `window.__bridgeShellBack()` 返回助手（顶层弹窗/覆盖层 → 侧栏抽屉 → 会话详情回列表 → 返回 false 交还宿主），仅壳模式生效、默认浏览器/PWA 行为不变；配套 Android App `cursor-bridge-app`（Cursor Bridge v0.1.0：Mygo Go 原生壳 + 全屏 WebView 多设备管理/状态/Keystore 凭据/免登录/语音/上传，独立仓库发布 v0.1.0）；官网新增 App 端介绍与下载入口；新增 [docs/project-layers.md](project-layers.md) 说明桥接层 / 引擎层 / App 端三项目关系 | ✅ 0.3.80（引擎 0.2.75 不变） |
| 首页快捷入口与轻滑刷新：远程控制首页在 hero 下展示「上次会话」（全部主会话中 updatedAt 最新）与「活跃会话」（运行中 + 24 小时内更新；默认显示 3 条、可配置 1–10，超出点「更多」展开/收起，无数据隐藏）；设置新增「首页快捷入口」开关与数量选择（`homeSections` 跨设备同步，恢复默认一起复位），关闭活跃会话时数量下拉联动禁用；首页整页下拉刷新改为 80px 轻滑且仅在页面顶部触发（首页快捷列表中途下滑正常回滚，不再误触发整页重载），详情页 56px 加载更早 / 200px 刷新保持不变 | ✅ 0.3.81（引擎 0.2.75 不变） |
| Agent Host daemon 版本自愈（issue #74）：keepalive 心跳按 30 秒节流比对 `daemon.json` 与当前 Cursor 应用 `product.json` 构建（commit 的 `realCommit` 优先并兼容 `commitLastCharacter` 末位改写、否则 semver、否则构建时间），仅当 daemon 严格旧于当前应用且 `pid` 经 `pgrep -x grok-agents` 确认时自愈——先发 `ShutdownDaemon(only_if_idle + only_if_no_running_work，不带 only_if_no_other_client)`，被拒（有运行中任务）不动通道稍后重试，接受后释放自身 keepalive 通道、等旧进程退出（超时 SIGTERM）、用当前应用自带 `daemon.cjs` 拉起新版并重连（已有同版本新 daemon 则直接复用）；Windows / 自定义 daemon 目录 / 版本一致或未知一律不动 | ✅ 0.3.82（引擎 0.2.75 不变） |
| Agent Host daemon 身份注入（issue #74 第二层根因）：桥接 `spawnAgentHostDaemon` 拉起 daemon 时注入与 Cursor 客户端一致的 `AGENT_HOST_DAEMON_BUILD_IDENTITY`（`molten-glass:<version>:<realCommit>[:rg]:<contract>[:--sandbox-helper:<path>]`，复刻 app 引擎 fvn/OLi 的 detached 契约，HTTP 兼容性读 Cursor settings，默认 http2）；keepalive 每轮巡检经 `GetDaemonInfo` 记住 app 自启 daemon 的身份并缓存（`<root>/data/agent-host-daemon-identity.json`，按 version+commit 失效），spawn 时缓存优先、模板兜底；桥接拉起的 daemon 不再被客户端判为 foreign（`ForeignDaemonError`）→「智能体主机不可用」消失 | ✅ 0.3.82（引擎 0.2.75 不变） |
| App 系统通知 feed（`GET /api/execution/notifications?since=<ms>`）：位于现有 `/api/execution/*` 鉴权与令牌校验之后，返回当前 `pending[]`（运行中主会话的待处理审批/问答，含子代理冒泡归并父会话、精简字段截断）与 `events[]`（`completed/failed/error` 的最新 run 结束事件，`completed→done`、`failed/error→failed`，取消不产生；主会话过滤、失败摘要截断）；游标 `now-1500ms`、窗口左扩 1s（App 按事件 id 去重）、回看 12h、单次 50 条、首次无 `since` 只回基线；会话有排队续跑（`listQueuedTurns`）时暂缓事件并把游标回拨到该 run 之前；配套 Android App 0.2.2 四类系统通知（任务完成/失败、工具授权、等待回答）、设置页通知类型管理与点击直达会话（详见 `docs/notifications-design.md`） | ✅ 0.3.83（引擎 0.2.75 不变） |
| 壳模式侧栏「返回设备列表」入口：`?shell=1` 下左侧栏头部在设置按钮左侧新增图标按钮（`#shellDeviceList`，`devicesBack` 图标，aria/title「返回设备列表」）；仅宿主壳预置 `window.__bridgeShellOpenDeviceList()` 时显示并调用（宿主导航到同源哨兵后关闭设备页回设备列表）；浏览器 / PWA / 旧版 App 无该函数时隐藏，默认布局（设置按钮靠右）与行为不变；配套 Android App 0.2.4 注入该函数并在 `OnWillNavigate` 拦截哨兵路径回设备列表，Android 16 x86_64 模拟器端到端验证通过 | ✅ 0.3.84（引擎 0.2.75 不变） |
| 实况通知数据（`GET /api/execution/notifications` 新增 `active[]`）：运行中主会话的实时状态快照（`state` 取 `model`/`tool`/`waiting`，`idle` 与读取失败兜底 `waiting`；含模型名、最多 3 个工具名、`startedAt`；按 `updatedAt` 倒序、上限 20、标题截 40 字；只含主会话；不走游标，纯增量字段）；配套 Android App 0.2.5 实况通知：设置页「实况通知」开关（默认关闭、轮询 5 秒）、每设备一条静默常驻通知（渠道 `mygo.live`，标题「设备 · N 个任务运行中 [· M 个等待处理]」/ 正文随状态与待处理实时更新 / chip ≤7 字）、Android 16+ 请求 Live Update 提升（`ProgressStyle` indeterminate + `shortCriticalText` + `requestPromotedOngoing` + manifest `POST_PROMOTED_NOTIFICATIONS`，未提升为普通常驻通知）、单任务点击直达会话 / 多任务打开设备页、任务结束自动关闭、关闭开关立即消失、划掉抑制、与后台保活常驻通知分开（详见 `docs/live-notifications-design.md`） | ✅ 0.3.85（引擎 0.2.75 不变） |
| 壳模式侧栏「返回设备列表」入口样式修正：图标重绘（左箭头 + 屏幕、矮底座、间距收紧），按钮样式与设置按钮统一（透明底无边框、窄屏 36px 卡片阴影），位置保持在设置按钮左侧；`demo/` 同步 | ✅ 0.3.85（引擎 0.2.75 不变） |
| 会话列表待处理提示：新增轻量接口 `GET /api/execution/interactions/pending`（对运行中主会话聚合 `{conversationId, approval, question}`，子代理冒泡归父会话、`interactionId` 去重）；远程控制页独立轮询（可见 4 秒 / 后台 15 秒），在侧栏会话行、活跃会话与首页卡片显示「待授权 N」「待提问 N」徽标（待授权琥珀 / 待提问蓝，多类并存并排），处理或撤回后自动消失，待处理状态纳入列表渲染签名 | ✅ 0.3.86（引擎 0.2.75 不变） |
| AI 自动会话标题：新建会话先写截断标题，后台调用 Magpie 网关生成 4–8 字标题（`sessionTitleOutput` 清洗首行/围栏/引号/「标题：」前缀/尾标点、≤24 字），成功后 `SetSessionTitle` 回写 Cursor 并写入 ui settings `layout.sessionNames` / `sessionOriginalTitles`（广播刷新列表与面包屑）；生成期间用户手动改名则放弃；未连接/失败静默保留截断标题；生成标题前剥离 `>` 引用块前缀 | ✅ 0.3.86（引擎 0.2.75 不变） |
| 快捷短语 / 提示词模板与常用命令快捷按钮：ui settings 新键 `promptTemplates`（`{id,name,text,pinned}`，≤50 条、置顶 ≤5、正文 ≤2000 字，跨端同步）；输入 `/` 菜单新增「快捷短语」分组、`+` 菜单新增「快捷短语」入口（过滤），置顶模板显示为输入框上方 chip（点击插入当前输入框）；设置 →「管理快捷短语」弹窗增删改、置顶、上下移、删除确认 | ✅ 0.3.86（引擎 0.2.75 不变） |
| 消息引用回复：消息操作面板新增「引用回复」，输入框上方引用条（与全屏输入同步、可一键取消）；发送时先按原逻辑解析 `/` 命令与 `@`，再在正文前拼 `> 引用块`（新建会话与普通发送两条路径），发送成功 / 取消 / 切换会话清空；消息内 `> ` 引用块改为圆角卡片渲染 | ✅ 0.3.86（引擎 0.2.75 不变） |
| 会话总结 / 交接：`POST /api/execution/sessions/summary`（`ai` 限流桶、可取消）读取 trace 抽取 user / assistant 文本（跳过工具输出、≤24K 截断），调用 Magpie 网关生成「目标 / 已完成 / 当前状态 / 下一步 / 关键文件」交接摘要；详情页顶栏「会话总结」按钮弹层展示，可重新生成、复制、「在新会话中继续」（用会话工作区创建新会话并把摘要作为首条消息） | ✅ 0.3.86（引擎 0.2.75 不变） |
| 收藏消息（跨会话收藏夹）：ui settings 新键 `favorites`（`{conversationId,stepId,kind,snippet,title,createdAt}`，≤200 条、按会话 + 步骤去重）；消息操作面板「收藏消息 / 取消收藏」；设置 →「查看收藏夹」列出会话标题、摘录与时间，点击跳回原会话并高亮定位原消息 | ✅ 0.3.86（引擎 0.2.75 不变） |
| 桌面端顶栏标题栏：远程控制页顶栏在 ≥861px 宽度显示「远程控制」标题（详情页与面包屑以竖线分隔）；手机端隐藏，原精简顶栏保持不变 | ✅ 0.3.86（引擎 0.2.75 不变） |
| 壳模式侧栏「返回设备列表」图标最终样式：24 视窗大号左箭头（21px、深色）紧贴设置按钮左侧；引用条与消息引用块取消左侧竖条改圆角卡片 | ✅ 0.3.86（引擎 0.2.75 不变） |
| 修复「会话总结 → 在新会话中继续」新建会话无法启动：`sessions/new` 显式携带当前模型与参数（前端按 composer 已选模型 → 默认模型 → 首个可用模型解析；服务端在缺 `modelId` 时自动回退到当前连接的默认模型），不再让 Agent Host 回退到桥接不提供的官方默认模型而停在「新建会话启动中 / 尚无执行记录」 | ✅ 0.3.87（引擎 0.2.75 不变） |
| 项目与项目组说明 / 约束：`layout.projectNotes`（按项目路径，≤200 项 × 500 字）与 `groups[].note` / `groups[].constraints`（各 ≤1000 字）；侧栏项目行说明摘要、长按项目名或项目菜单「编辑项目说明…」；创建/编辑项目组可填说明与约束（长按组名/组菜单） | ✅ 0.3.88（引擎 0.2.75 不变） |
| 会话输入框快速注入项目说明：工具栏「项目说明」按钮 + 「+」面板「项目说明」项；弹窗按项目组分节（所属项目组置顶：组说明与约束默认勾选、一键全选本组、项目多选；其他项目组可引入）；按分组小节式模板插入（首行【相关项目说明】，项目绝对路径 + 说明） | ✅ 0.3.88（引擎 0.2.75 不变） |
| 新建会话选择服务端任意目录：`GET /api/execution/dirs?path=`（鉴权后；只列子目录、过滤隐藏目录、`~`/绝对路径、保留路径形状、初始目录不存在回退主目录）；「选择服务端目录」弹窗接在首页草稿工作目录切换与新建会话弹窗 | ✅ 0.3.88（引擎 0.2.75 不变） |
| 左侧栏层次优化与项目组拖动排序：项目组/项目/会话三层视觉（无左侧竖条）、把手加深常显；项目组 summary 拖动把手 + 插入指示线调整 `groups` 顺序，组菜单上移/下移 | ✅ 0.3.88（引擎 0.2.75 不变） |
| 配套 Android App 0.2.6：默认设备实时探测在线才进设备页首页、通知同会话不重载、编辑设备非认证字段本地保存、扫码独立全屏页面 | ✅ 0.3.88（引擎 0.2.75 不变） |
| 远程控制页展示与交互批次 A：代码字号独立缩放（`codeFontSize`，`--cx-code-scale` 仅作用代码块 / 文件预览 / diff / 终端 / JSON 表格）；Markdown 代码块语言别名归一化 + 无标注启发式推断 + tokenizer 高亮 + 语言角标（>20KB 跳过）；提醒词自动高亮（`keywordHighlight`，默认词表、红 / 琥珀两级、可编辑开关、代码块与用户消息不提示）；会话标签 / 颜色（`layout.sessionTags`，8 色色板 + ≤12 字标签，长按弹层设置）；对话大纲（每轮用户消息跳转高亮、分页外自动补拉、移动端防滚动恢复覆盖与粘底回拉）；回复重新生成（复用 `/api/execution/message/edit` 同一用户消息重跑）；图片查看器旋转 90° / 水平翻转（对调尺寸适配 + 屏幕水平翻转）；步骤耗时 0ms 隐藏与轮次兜底 | ✅ 0.3.89（引擎 0.2.75 不变） |
| 远程控制页项目自定义名称：`layout.projectNames`（按项目 key 存，≤300 项 × 60 字，跨端同步）；项目菜单「重命名项目…」弹层（留空恢复默认）；侧栏项目行、首页 / 活跃卡片、历史会话页、顶栏面包屑、项目说明弹窗与注入文本统一显示自定义名称（不改实际路径） | ✅ 0.3.89（引擎 0.2.75 不变） |
| 远程控制页顶栏三点功能菜单：右上角收敛为单个「⋯」按钮（`#topMoreOpen`），点击弹出「图标 + 功能名称」列表（设置 / 工作区 / 对话大纲 / 会话总结 / 语音对话 / 历史会话），按页面与可用状态动态显示；复用侧栏弹出菜单（支持图标与提示） | ✅ 0.3.89（引擎 0.2.75 不变） |
| 语音对话 502 修复：`lib/system-proxy.js` 探测环境变量与系统代理（macOS `scutil --proxy` / Windows Internet Settings 注册表）；有代理时 xAI Realtime WebSocket 走 Bun `proxy` 选项（域名由代理解析、保留 SNI 与子协议）、跳过 DoH 污染；无代理时 DoH 双端点（Cloudflare / Google）后回退域名直连；失败返回带代理提示的中文错误并写执行服务日志 | ✅ 0.3.89（引擎 0.2.75 不变） |
| 远程控制页效率与工作区批次 B：文件下载到手机（`GET /api/execution/file/raw` 原样流式 + 查看器下载按钮、移动端 share 优先 / `a download` 回退）；GitHub Issue 列表与详情（`GET /api/execution/git/issues|issue`）→ 检查项卡片一键预填新会话；自定义命令管理（`GET /api/execution/commands`、`POST /api/execution/cursor/save|delete`，只写工作区 `.cursor`，名称白名单 + `file_exists` 409）与只读技能列表；对话沉淀为 Cursor Rule / 命令（`POST /api/execution/sessions/distill` + 弹层编辑保存）；提示词微调（`prompt/optimize` 支持 `mode`：shorter / detailed / translate_en / translate_zh，✨ 旁下拉）；下轮输入预测（`POST /api/execution/suggestions`，输入框上方 chips，ui settings `followUps` 开关）；会话复盘（`POST /api/execution/sessions/retro`，机器统计 + transcript）；项目使用指南（`POST /api/execution/project/guide`，30 分钟缓存）；发图前标注（全屏 canvas 画笔 / 箭头 / 矩形 → 标注图重压缩上传）；会话导出长图（foreignObject → canvas PNG，会话级 + 单条消息 + 复制 Markdown） | ✅ 0.3.90（引擎 0.2.75 不变） |
| 顶栏三点菜单固定屏幕右上角：`openSidebarMenu(..., {pin:'top-right'})` + `.cx-project-menu.is-pinned`（位置 `calc(14px / var(--cx-zoom))` 不随页面缩放漂移，字号 / 尺寸跟随缩放，视觉 15px 基准）；侧栏菜单项基础字号 12.5→14px、图标 15→17px | ✅ 0.3.90（引擎 0.2.75 不变） |
| 远程控制页展示与渲染批次 C：文件历史版本（`GET /api/execution/git/file-log\|file-diff`，`git log --follow --numstat`；查看器「历史」按钮 → 提交列表 → 单文件 diff）；消息内 URL 链接预览（`GET /api/execution/link-preview` SSRF 防护 + LRU 缓存 + favicon data URL；消息尾部卡片 ≤3 个；ui settings `linkPreview` 开关）；回合回放（时间线逐步回放，播放/暂停/步进/1x-2x-4x/退出）；Mermaid 11 + KaTeX 0.16 自托管懒加载（```mermaid → SVG、$…$ / $$…$$ 公式；CSP `font-src 'self'`） | ✅ 0.3.91（引擎 0.2.75 不变） |
| 远程控制页会话与输入批次 C：会话 @ 引用（@ 菜单「会话引用」→ `@会话「标题」` token → `conversationRefs` → 服务端拼入 `extraContext`）；引导式新建会话（`POST /api/execution/prompt/guided`，「+」菜单与新建会话弹层入口 → 4 问向导 → 填入输入框）；记忆卡（ui settings `memories`；`[记忆] …` 自动注入 `extraContext`；设置 → 管理记忆卡）；无痕会话（ui settings `ephemeralSessions`；不进列表、离开自动彻底删除、转为正式会话）；上下文来源清单（`GET /api/execution/context-sources`，上下文占用浮层展示规则 / 记忆卡 / 附件 / 草稿引用） | ✅ 0.3.91（引擎 0.2.75 不变） |
| 远程控制页提醒与导出批次 C：页内提醒（完成 / 待授权 / 待回答 → 提示音 + 震动 + 标题未读计数，设置三个开关）与系统通知（SW `showNotification` + `notificationclick` 跳转）；导出文件保存到电脑（`POST /api/execution/export/save`：导出长图 / 导出会话 Markdown → 保存弹层选择服务端目录或下载到手机）；沉淀 Rule / 命令支持作用域（当前项目 / 用户全局 `~/.cursor`） | ✅ 0.3.91（引擎 0.2.75 不变） |
| 远程控制页全局搜索与选中引用批次 D：全局搜索（`GET /api/execution/search?q=&limit=`，跨项目会话标题含别名 + 消息正文；顶栏搜索按钮 / ⌘K / 功能菜单入口；结果分「会话」「消息」两组，匹配词高亮，点击会话跳转、点击消息打开会话并定位高亮该步骤；空态 / 无结果 / 失败重试；无痕会话不出现在结果中）；选中文字引用发问（消息正文选中文字 → 浮动「引用」按钮 → 复用引用条，发送时拼接 `> ` 引用块，截断 300 字；按钮按下防选区折叠 + 600ms 宽限） | ✅ 0.3.92（引擎 0.2.75 不变） |
| 远程控制页设置分组与功能菜单配置批次 D：设置弹窗重构为 7 个分组卡片（外观 / 显示与字号 / 首页 / 功能菜单 / 输入与智能 / 消息与提醒 / 连接），统一开关行与链接行（标题 + 说明 + 箭头）；ui settings 新键 `topMenu`（`{hidden}`，跨端同步）——「设置」「工作区」「历史会话」固定显示，其余 11 个功能菜单项可逐项开关；恢复默认一并重置 | ✅ 0.3.92（引擎 0.2.75 不变） |
| 文件查看器图片预览（批次 D 追加）：`GET /api/execution/file` 对 png / jpg / jpeg / jfif / webp / gif / bmp / ico / avif 返回 `kind:image` 元数据（≤50MB）；查看器经 `file/raw` 取 blob URL 渲染「图片」模式（点击进全屏图片查看器缩放 / 旋转 / 翻转 / 下载，文件历史照常），SVG 仍走文本预览；图片文件名纳入文件引用可直接点击预览；blob URL 引用计数回收。Shell 模式下载配合 `window.__bridgeDownloadName`（App 0.2.7 本地补丁下载通道，Android WebView blob/data 写入 Downloads、http(s) 交 DownloadManager）与 CSP `connect-src blob:` | ✅ 0.3.92（引擎 0.2.75 不变） |
| 命令与技能点击预览：设置 → 命令与技能弹层点行主体展开 / 收起 Markdown 正文（互斥展开，行名后 ▸ / ▾ 指示，行与预览合成卡片）；命令直接用已返回的 content；技能走 GET /api/execution/skill-content?name=&workspace=&conversation=（Agent Host ListSkills 按名称定位 fullPath 只读读取 ≤256KB，禁用 / 未知技能 404，缺名称 400）；技能正文按名称缓存 | ✅ 0.3.93（引擎 0.2.75 不变） |
| 语音对话 502 修复（Node runtime）：新增 lib/node-websocket.js 零依赖 RFC 6455 客户端（HTTP CONNECT 代理隧道、TLS SNI/ALPN http/1.1、握手校验、mask 帧、分片、ping/pong、close）；Node 下 xAI Realtime 改用它并按每次探测的系统代理建隧道（Bun 保持 proxy 选项），修复代理开启时实际直连 api.x.ai 超时 | ✅ 0.3.93（引擎 0.2.75 不变） |
| 命令与技能弹层样式修复：作用域标签 align-self: center（不再被拉伸成竖椭圆）；长工作区路径不再挤断分区标题（标题 nowrap、路径右对齐折行）；demo 同步 | ✅ 0.3.93（引擎 0.2.75 不变） |
| 图片标注支持文字（0.3.94）：发图前标注新增「文字」工具（T）——点画布位置弹出输入层（支持换行），文字使用所选颜色并按亮度自动反差描边，字号跟随粗细档位，超宽自动折行并收回到画布内；文字工具下点击已有文字再次编辑（预填原文原位替换，清空后保存即删除）；文字与画笔 / 箭头 / 矩形共用 strokes（撤销 / 清空 / 导出 PNG 自动包含）；移动端底部弹层 + 返回键栈；demo 同步 | ✅ 0.3.94（引擎 0.2.75 不变） |
| 远程 HTML 预览（0.3.95）：远程控制页「工作区 → 文件」长按 `.html` / `.htm` 文件（含搜索结果）约 0.55 秒弹出操作菜单「html远程预览」，点击后才 `POST /api/execution/html-preview` 校验在工作区内并登记 → 返回 `https://<固定域名>/p/<随机 slug>/<文件名>` → 系统浏览器新标签打开（被拦截退回链接弹层）；`GET /api/execution/html-preview` 返回 `{configured, ready}`，控制台未配好隧道（未开启或缺隧道名 / 固定域名 / Token）时长按完全无反应；预览静态服务在执行服务内回环端口按需启动（默认 3591），以 HTML 所在目录为根加载相对资源与内嵌 iframe，隐藏文件 / 路径穿越 / 符号链接越界 / 工作区外一律 404，24 小时滑动过期、同文件复用链接；独立 Cloudflare named-token 隧道 `html-preview-tunnel` 由桥接后台托管（state/log/token 独立，token 0600 经 TUNNEL_TOKEN_FILE 传入，不写 executionRemoteUrl）；控制台远程控制卡片新增「③ 远程 HTML 预览」配置组（隧道名 / 固定域名 / 端口 / Token / 回源地址 / 启停）；demo 同步 | ✅ 0.3.95（引擎 0.2.75 不变） |
| Bot 模式（0.3.96，引擎 0.2.76）：Bot 身份（SOUL）、长期记忆（MEMORY 一行一条 + 主题文件 + 归档 + 历史撤销）、Home Chat 与多 Chat、两层注入（首轮全量 + 指纹增量 + 24 小时 / 50 轮兜底）、不可信内容围栏与密钥扫描；自动化（5 段 cron 定时 / 一次性 / 事件，默认只读 `plan`，显式 `allowWrite` 才 `agent`，每日 24 次 / 并发 2 / 规则 10 分钟 3 次限额，立即运行）；4 类 Bot 通知（`bot_done` / `bot_failed` / `bot_ask` / `bot_approval`，Web 4 开关 + App 0.2.8）；M3 前端（设置 Bot 模式开关、首页 Bot 区块与待办摘要、侧栏 Bot 分组、Bot 管理设置页、空 Home Chat 首条消息闭环、待办聚合页、4 步创建向导、渠道连接页、hooks 管理页、上下文来源 Bot 组、唤醒来源胶囊、语音 `botId`）；M4 事件与渠道（通用 webhook HMAC-SHA256 验签 + 时间窗 + 限流 + 去重、GitHub 60 秒轮询 5 类事件、hooks 管理、connectors 探测）；M6 记忆二期（每晚 tidy-up 整理 + 手动整理 + 候选记忆采纳 / 忽略 + 主题编辑，只读记忆工具通道 spike 结论不可行）；默认工作目录 `~/.cursor-bridge/bots/<名称 slug>` 与创建时 `initGit` 默认开、`POST /api/execution/git/init`、工作区三态；`botMode` 默认关闭、关闭时 UI 与触发零影响且数据保留 | ✅ 0.3.96（引擎 0.2.76） |
| 远程控制端 Bot 配套 UI 迭代与全面样式 / 交互复核修复（0.3.96）：首页 Bot 显示数量（`homeSections.botCount` 1–10）与「显示更多」/ 收起；侧栏 Bot /「项目与会话」分组折叠与移动端整页滚动容器（保留滚动位置）；新建会话专注态；全局语音输入覆盖所有文本输入框（内嵌麦克风徽标、状态浮条、键盘避让、叠加层过滤）；旧 App 壳 CSS 覆盖防护；`#confirmModal` z-index 155、移动端 36px 触控、桌面 ESC 浮层栈兜底、`body:has(.cx-modal)` 滚动锁、`--cx-line-strong` 修正、旧桥接记忆降级 `#botMemLegacy` 等 | ✅ 0.3.96（引擎 0.2.76） |
| 引擎 0.2.77 · 异步子代理完成唤醒修复（0.3.98，issue #75）：子代理完成唤醒不再替换并 invalidate 父 generation，改为注入活动对话继续生成（`Finalizing`/`Ended` 窗口排入 `wake_pending` 由 turn-end 接续）；修复 `subagent=async` 下主对话并行运行后台 Task 子代理时，子代理完成后主对话偶发静默中断（空 `turnEnded`、无最终回复）；新增 2 项引擎集成测试 + 真实引擎二进制端到端对拍（0.2.77 续写回复 vs 0.2.76 复现中断） | ✅ 0.3.98（引擎 0.2.77） |
