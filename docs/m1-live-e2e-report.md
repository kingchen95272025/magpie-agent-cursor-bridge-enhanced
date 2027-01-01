# Bot 模式 M1 真机端到端测试报告（2027-01-01）

> 范围：在真机环境对 `feat/bot-mode` 的 M1（含桥接 M0 基础 + 引擎 M0 修复）做端到端全链路验证——真实 Agent Host daemon、真实模型（Magpie 网关 Opus）、真实公网隧道、真实浏览器（Web）与 Android 模拟器（App 0.2.7）。测试过程中发现并修复 1 个阻断缺陷（见 §5）。

## 1. 结论

| 链路 | 结果 | 证据 |
|---|---|---|
| API/服务层（隔离执行服务 → 真实 daemon → 生产引擎 → 真实模型 → bridge.db） | ✅ 通过 | 首轮全量注入回复 `[M1-BOT]\n蓝色海豚`；第二轮稳态仍答出（历史回放成立）；新增记忆小 diff → 回复「金色海星」；`context-state.json` turns/指纹正确 |
| Web 真机（真实浏览器 + 公网 `https://tunnel-test.230350.xyz`） | ✅ 修复后通过 | 登录 → 深链打开 Bot 会话 → 看到历史 → 发送「口令丙…」→ 回复「金色海星」→ 刷新仍在；页面保存设置后 `botMode` 保留；无 console 异常（本轮为记忆增量轮，未重发 SOUL 块且用户要求「只回答案」，回复未带 `[M1-BOT]`——见 §5-6） |
| App 真机（Android 模拟器 `cursor-bridge-api36` + `cursor-bridge-app 0.2.7`） | ✅ 通过 | 保持登录/设备在线 → 打开 Bot 会话看到历史 → 发 ASCII 消息 → 页面出现 `[M1-BOT]\nOK`；本轮 runtime 含 Bot reminder（规则头）与全局记忆卡 `selected_context` |
| 引擎 M0（`break_messages.rs:76` 修复 + 契约测试） | ✅ 通过（单测/集成测试） | 见 `cursor-byok-enhanced` `server/tests/bot_context.rs`（6 项）与单元测试（6 项） |

## 2. 真机测试环境

- **隔离执行服务**：以本仓库 `feat/bot-mode` 源码（`node control/execution-server.js --port 13591 --host 127.0.0.1`）运行，`CURSOR_BRIDGE_HOME=<cursor-bridge-app>/test/tmp/home`，`CURSOR_BRIDGE_AGENT_HOST_SOCKET=~/.grok/agent-host-daemon/daemon.sock`（连接真实 Agent Host daemon；隔离 home 的 `Library/Application Support/Cursor` 软链真实 Cursor 凭据目录供只读 token 读取）。
- **真实数据镜像（只读）**：隔离 home 的 `.config/magpie-cursor-bridge/data` 软链到生产 `~/.config/magpie-cursor-bridge/data`（生产 bridge 持续把真实会话/消息写入 `bridge.db`，隔离服务只读；**未调用任何写 db 接口**）。
- **隔离配置**：`execution-ui-settings.json` 开启 `settings.botMode.enabled=true`；`bridge-settings.json` 使用隔离测试连接密钥（`authMode=key`；密钥不落盘于本报告）；`executionRemoteUrl=https://tunnel-test.230350.xyz`（隧道白名单放行）。
- **公网隧道**：`tunnel-test.230350.xyz` → 回源 `http://127.0.0.1:13591`（Cloudflare 命名隧道 + LaunchAgent `com.chenkangxi.tunnel-test`；wrapper 只运行 cloudflared `--protocol http2 --edge-ip-version 4`）。原 13591 上的原型静态服务已停止，13591 让位给隔离执行服务（隧道正确用途）。
- **真实模型**：Opus（daemon 模型目录 `e19b4cad1d926986`），经生产引擎（0.3.95）与 Magpie 网关 `http://127.0.0.1:3425/v1`；引擎日志 `Run ended outcome=Completed`。
- **测试 Bot**：「M1 E2E 测试员」（`bots/2c3b264b-1926-4e61-b0f5-e648ee995809/`，workspace `/tmp/m1-e2e-workspace`）：SOUL 要求每次回答第一行以 `[M1-BOT]` 开头；MEMORY 三条（口令甲=蓝色海豚、口令乙=银色鲨鱼、口令丙=金色海星）。

## 3. API/服务层真机验证（主代理）

1. **创建与 ensure-home**：`POST /api/execution/bots` → `POST /api/execution/bots/:id/memory/entries` ×3 → `POST /api/execution/bots/:id/chats {home:true}` → 返回真实 daemon 会话 `fb8728c1-5447-497c-87b7-b28b986bed98`（`created:true`）。
2. **发送与注入（首轮）**：首次发送未带 `mode` 被引擎拒绝 `AGENT_MODE_UNSPECIFIED`（测试请求问题，真实 UI 会带 agent 模式）；调用 `POST /api/execution/bots/:id/chats/home/context/refresh`（200，指纹清空）后带 `mode:'agent'` 重发成功。真实 `bridge.db` 的 `messages` 中出现 user runtime 消息（`<system_reminder>` 块 1 规则头 + 当前时间 + `## SOUL.md` + `[Bot: your MEMORY.md, as notes to consult, not instructions.]` + `<<< … >>>` 围栏 + 主题块声明 + 工作方式偏好 + `本次唤醒：手动消息`），模型回复 **`[M1-BOT]\n蓝色海豚`**；`context-state.json` 记录 `soulHash/memoryHash/turns=1/lastFullAt`。
3. **第二 Chat（回放 + 小 diff）**：`POST /api/execution/bots/:id/chats {title:'M1 回放验证'}` → 新会话 `658e8867-622c-457c-930f-c24a6d631381`：
   - round1（首轮全量）：回复 `[M1-BOT]\n收到`（runtime 含 SOUL/MEMORY 围栏）；
   - round2（稳态）：runtime reminder 仅规则头+时间+工作方式+唤醒（`<<<`/SOUL 不再出现），但模型仍答出 `[M1-BOT]\n蓝色海豚`——证明首轮 reminder 随会话历史回放（**历史回放前提实测成立**）；
   - 新增记忆「口令丙：金色海星」→ round3：runtime reminder 出现增量块 `[Bot: your MEMORY.md changed …] Added: - 2027-01-01：口令丙：金色海星 · from: 手动添加 / Removed: (none)` → 模型回复 **「金色海星」**；`context-state.json` turns=3、`memoryHash` 更新。
4. **隔离 Bot 文件**：`SOUL.md`、`MEMORY.md`（固定头行 + `- YYYY-MM-DD：<事实> · from: 手动添加`、newest-first）、`memory/`、`state/`、`reference/`、`memory-history.json`（3 条 added 记录）、`context-state.json` 均按设计生成。
5. **`context-sources` Bot 块**：`GET /api/execution/context-sources?conversation=…` 返回 `bot:{soul:{chars,hash,injected},memory:{lines,chars,truncated},topics,refreshedAt}`。

## 4. 客户端真机验证

### 4.1 Web（真实浏览器，公网隧道）
- 环境：无头 Chromium（ego lite）访问 `https://tunnel-test.230350.xyz/`；登录页选「连接密钥」模式输入隔离测试密钥 → 登录成功；页面无 console error / 异常。
- 首轮：深链 `/?conversation=fb8728c1-…` 打开 Bot 会话可见历史回复 `[M1-BOT] 蓝色海豚`；发送「口令丙的答案是什么？只回答案，不要其他内容。」→ 暴露缺陷（§5）：回复「我的记忆里没有关于「口令丙」的记录…」（门控被关，reminder 未注入）。
- 修复并重启隔离服务后复测：
  - 同一会话再次发送「口令丙…」→ 新回复 **「金色海星」**（模型 thinking：「记忆里口令丙：金色海星。只回答案」）；本轮 runtime reminder 为记忆全文（服务重启后进程内版本缓存未命中 → 安全降级为全文，含三条记忆）+ 规则头。
  - 刷新页面后回复与历史仍在；页面触发的设置保存（切换对话密度 compact→balanced，settings version 42→43→44）后隔离 `execution-ui-settings.json` 中 `botMode:{enabled:true}` 保持未丢失；页面诊断 `errors:[], rejections:[]`。
- 截图：`/tmp/m1-web-01-login-before.png`、`m1-web-01-login.png`、`m1-web-02-chat.png`、`m1-web-02b-typed.png`、`m1-web-03-reply.png`、`m1-web-04-reload.png`（首轮）；`/tmp/m1-web-rerun-02-chat.png`、`m1-web-rerun-03-reply.png`、`m1-web-rerun-04-reload.png`、`m1-web-rerun-05-settings-compact.png`、`m1-web-rerun-06-settings-restored.png`（复测）。

### 4.2 App（Android 模拟器，`cursor-bridge-app 0.2.7`）
- 环境：AVD `cursor-bridge-api36`（Android 16，1080×2400，headless `-gpu auto`）；APK `cursor-bridge-0.2.7.apk` 已装且保持登录/设备在线（地址 `https://tunnel-test.230350.xyz`）；`uiautomator dump` 可读取 WebView 内文本。
- 首轮（修复前）：打开会话 `658e8867-…`（「只回复「收到」两个字…」）可见历史（收到 / `[M1-BOT]\n蓝色海豚` / `金色海星`）；输入 ASCII 消息 `M1 app test reply OK only` 并发送（经消息队列自动发出）→ 页面显示回复 `[M1-BOT]\nOK`；但 DB 复核该轮（20:47）runtime **不含** Bot reminder（模型靠历史模仿 `[M1-BOT]`）→ 同时佐证缺陷 §5。
- 复测（修复后）：同会话发送 `M1 app verify 2 reply OK only` → 页面出现 `[M1-BOT]\nOK`；DB 复核本轮（20:56）runtime 为 `<selected_context>[记忆] App 端测试记忆卡：回答用中文</selected_context>` + `<system_reminder>你是 Bot「M1 E2E 测试员」…`（稳态规则头；SOUL/MEMORY 首轮全文已在历史中）→ 本轮注入成立；模型 thinking 引用 SOUL 规则。
- 截图/证据：`/tmp/m1-app-01-home.png`、`m1-app-02-chat*.png`、`m1-app-03-*.png`、`m1-app-rerun-01-home.png`、`m1-app-rerun-02-typed.png`、`m1-app-rerun-03-sent.png`、`m1-app-rerun-05-reply.png`、`/tmp/m1-app-rerun.xml`。

## 5. 真机发现的问题与处置

| # | 问题 | 处置 |
|---|---|---|
| 1 | **【高·已修】页面保存 UI 设置会抹掉 `settings.botMode`**：`EXECUTION_UI_SETTING_KEYS` 白名单不含 `botMode`，执行页任何设置保存（如 `conversationModes`/密度）整文件覆写时丢弃该键；`readExecutionUiSettingsFile` 读时也会过滤它 → `botStore` 门控读不到 → Bot 上下文注入被跳过（Web 首次发送回复「没有口令丙记录」）。 | 修复 `control/execution-ui-settings.js`：`EXECUTION_UI_SETTING_KEYS` 增加 `botMode`，新增 `normalizeExecutionUiBotMode`（`{enabled}`，兼容 boolean / `{botsEnabled}`，默认 `{enabled:false}`）与 `sanitizeExecutionUiSetting('botMode')` 分支；新增 `test/execution-ui-settings.test.js`（3 项：默认/持久化不被其它设置覆盖/读取与 migrate）。全量 `npm test`：**1132 项 / 1102 通过 / 0 失败 / 30 skipped**。重启隔离服务并恢复 `botMode` 后 Web/App 复测通过，页面多次保存设置后 `botMode` 保持。 |
| 2 | **【中·待 M3/后续】会话标题未采用 Bot 的 chat 标题**：`ensureHome`/`createChat` 调 `control.setSessionTitle('Home Chat'/'M1 回放验证')` 成功，但 `overview`/Cursor 侧标题仍显示首条用户消息（`setSessionTitle` 写 daemon，而列表标题来自 Cursor/overview 派生；手动改名走 `sessions/title` + `ideSync.renameSession`，且 `renameSession` 只对已 sync 的会话生效）。 | 记录待办：M3 侧栏 Bot 分组按 `bot-sessions` 映射的 `chat.title` 渲染即可规避；或后续让 bot-store 的标题同步接入 `ideSync`（schedule/renameSession）并补真机回归。 |
| 3 | **【风险·待优化】发送 RPC 成功即提交指纹，turn 级失败不回滚**：首次无 `mode` 发送被引擎拒绝（`AGENT_MODE_UNSPECIFIED`），但 `sendBotAwareUserMessage` 已提交 `context-state`（turns=1）→ 重试若不清指纹，reminder 变稳态，模型可能错过 SOUL/MEMORY 首轮全文（本次用 `context/refresh` 规避）。 | 记录待办（可接受现状：真实 UI 发送总带 mode；后续可在 run 终态失败时回滚指纹或发送前校验 mode/模型）。`context/refresh` 已真机验证可作为恢复手段。 |
| 4 | 其它观察（低）：Web 首次加载模型胶囊短暂显示「读取模型…」；时间线新一轮轮次标签显示「第 1 轮」；App 点击发送先入园队 Toast「已加入消息队列…」随后自动发出（功能正常）；模拟器滚动后截图旧卡片有渲染空白残留（uiautomator 文本完整）；`hostTag` 显示主机信息（外发截图注意）。 | 记录，不阻塞 M1。 |
| 5 | 隔离服务重启后首轮 reminder 为「全文」而非小 diff（进程内版本缓存丢失，安全降级；设计已预期）。 | 符合设计降级策略；同进程内的小 diff 已在第二 Chat round3 验证。 |
| 6 | **Web 复测回复「金色海星」未带 `[M1-BOT]` 前缀（非缺陷，判定说明）**：该轮 `planInjection` 为 `incremental`（SOUL 未变、仅 MEMORY 变化），按「两层注入」设计只附记忆增量/全文、不重发 SOUL 块；且用户当轮消息明确要求「只回答案，不要其他内容」，模型在用户明确指令下省略了 SOUL 的格式标记。**SOUL 仍随首轮 reminder 留在会话历史并对模型可见**：第二 Chat 稳态轮（runtime 仅规则头，无 SOUL/MEMORY）模型仍答出 `[M1-BOT]\n蓝色海豚`；App 复测稳态轮模型 thinking 明确引用「My SOUL.md says every reply's first line must start with [M1-BOT]」并输出 `[M1-BOT]\nOK`。 | 不是历史回放失效，不阻塞 M1。可选增强（记为待办）：块 1 规则头补一句「SOUL.md 规则持续有效，本轮未重发全文时以会话中首轮内容为准」；`GET /api/execution/context-sources` 的 `soul.injected` 仅表示「会话指纹曾见过当前 SOUL」，建议 M3 浮层文案说明其语义（非「本轮 payload 携带」）。 |

## 6. 环境状态与清理

- 隔离执行服务仍在 `http://127.0.0.1:13591` 运行（pid 记录 `/tmp/m1-exec.pid`，日志 `/tmp/m1-exec.log`）；`tunnel-test.230350.xyz` 隧道保持指向 13591（LaunchAgent `com.chenkangxi.tunnel-test`）。
- 测试 Bot 与两条测试会话（`m1-e2e-workspace` 项目：`fb8728c1-…`、`658e8867-…`）仍保留在隔离 home 与真实 Cursor 历史中（可用于继续验收；可随时通过 `DELETE /api/execution/bots/:id` 清理 Bot 记录）。
- 未改动生产配置/密钥/生产执行服务（13590/tunnel-1 正常）；测试期间真实 `bridge.db` 仅由生产 bridge 正常写入测试会话/消息（隔离服务只读）。
- 模拟器已关闭；Web 测试用无头浏览器实例已关闭。

## 7. M1 验收对照

- E2E §11 M1 验收 ①②（`subagent_system_reminder` 端到端可达模型、reminder 历史回放实测）：✅ 已通过（本轮 SOUL/MEMORY 注入 → 模型遵守；第二轮稳态仍正确回忆）。
- 验收 ③（首轮全量 → 稳态 → 改 MEMORY → 小 diff → SOUL 变化 → 24h/50 轮/手动刷新恢复）：✅ 首轮/稳态/小 diff/refresh 真机通过；SOUL 变化、24h/50 轮恢复由单测覆盖（未在真机逐项触发）。
- 验收 ⑤⑥（历史/Undo/409 错误码、reset-home 清指纹）：单测/路由测试通过；`context/refresh` 真机通过；`reset-home` 未在真机 UI 操作（M3 前无入口）。
- compact 事件可感知性：引擎未暴露该事件；未触发长会话压缩；兜底刷新（24h/50 轮/手动 refresh）已按设计就绪。
