# Changelog

## 0.3.98（引擎 0.2.77 不变：首页首屏一次加载）

- **首页首屏聚合接口**（`control/execution-server.js`）：新增 `GET /api/execution/home`——overview（会话概览）+ 服务端设置（`settings` / `settingsVersion`）+ Bot 列表（含运行状态与待办计数）+ 待办快照（`notifications.pending`，与 `/api/execution/notifications` 同一口径并带 Bot 归属注解）一次计算返回；`GET /api/execution/bots` 的列表构建抽为 `botsListPayload()` 共用；之后的轮询仍走各自接口（overview etag / bots / notifications / settings）。
- **首页首次加载一次渲染**（`control/execution-ui.js`）：`loadOverview()` 首次走 `/api/execution/home`，`applyHomeBootstrap()` 先把 Bot 列表、待办快照与服务端设置全部就位（期间拦掉 bots / notifications 的重复请求与设置单独拉取），overview 数据随后走正常渲染路径——首页三栏（Bot / 上次会话 / 活跃会话）一次画完，不再因 overview / settings / bots / notifications 四个接口逐个到达而计算跳动多次；旧服务端无聚合接口（404 / 405）时自动退回原流程。Bot 总开关增加本地缓存（`cx-bot-mode-v1`），服务端设置到达前按上次已知值显示。
- **加载中预占位（骨架屏）**（`control/execution.html`、`control/execution.css`、`control/execution-ui.js`）：首屏数据到达前按本地缓存的显示设置（`homeSections` / `botMode`）摆出三栏骨架占位（Bot `botCount` 张、上次会话 1 张、活跃会话 `activeCount` 张），占位卡与真实卡同尺寸同布局；数据一次到达后整块替换，加载中的首页不再从空白逐步撑开。
- **测试与验证**：`npm test` 1278 项 / 1248 通过 / 30 skipped / 0 失败（新增 `/api/execution/home` 聚合字段与一致性测试、首页聚合 + 骨架接线静态断言；F1 断言随 botMode 本地缓存更新；`demo/` 同步）。隔离执行服务 + Android 模拟器（App 0.2.10，tunnel-test）实测：首屏只发一次 `api/execution/home`（其余为 live / interactions 等独立轮询；bots / notifications 的刷新按 10 秒节流在之后才发生）；DOM 探针：load 时骨架已显示（`S:0:0:0:1`），约 5 秒后一次替换为真实三栏（`:1:1:3:1`），中间无跳变；限速网络下骨架屏（Bot 3 / 上次会话 1 / 活跃会话 3）视觉正常。
- 版本号升至 0.3.98。

## 0.3.97（引擎 0.2.77：异步子代理完成唤醒修复，issue #75）

- **修复（issue #75：异步后台子任务完成时主对话偶发静默中断）**：
  - **现象**：`subagent=async` 下主对话并行启动多个后台审查任务（Task 子代理）并继续生成时，后台子代理完成后主对话突然停止生成，没有报错也没有最终回复；`engine.log` 依次出现 `superseded_same_transport`（取消原生成）、同一通知重判 `stale` 跳过、重发判 `duplicate`、后续完成 `parent transport already closed`。
  - **根因**：引擎服务端唤醒路径 `TransportCommand::WakeBackgroundCompletion`（`cursor-byok-enhanced` `server/src/cursor/conversation/runtime.rs`）为唤醒父对话总是经 `start_generation` 替换当前 generation，替换会 `invalidate_generation(previous_run, "superseded_same_transport")` 并取消原 run；被唤醒完成通知的 origin 恰好就是该 run，新 generation 在 `spawn_run_request` 重评同一通知时被判 `stale` 并 consume，随后 `finish_consumed_stream` 以空 `turnEnded` 收流。
  - **修复（引擎 0.2.77）**：唤醒时父 run 仍在 `Running` 则改为向该 generation 的 `runtime_actions` 注入 `RuntimeAction::BackgroundCompletion`（与活动流上到达的 `BackgroundTaskCompletionAction` 同一路径：中断当前模型轮 → 带通知继续 → 成功后去重），不替换 generation、不 invalidate 自身 origin；父 run 已停止生成但 `RunFinished` 未处理（`Finalizing`/`Ended`）时先将通知排入 `wake_pending`，由 turn-end 处理器启动下一 generation；其余情况（等待动作、prepare 中、无 run）保持原逻辑。`invalidate_generation` 的既有门禁（用户取消 / 新消息替换 → 旧代后台完成作废）不变。
  - **测试与验证**：引擎 `server/tests/resume_and_cancel.rs` 新增 2 项集成测试（`wake_background_completion_during_active_parent_generation_is_not_discarded`、`consecutive_background_completion_wakes_during_generation_both_reach_the_model`）；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test -p cursor-server` 全绿（378 lib + 全集成套件 0 failed）。真实引擎二进制 + Connect 协议 + mock Magpie 网关端到端对拍（父对话生成中后台 Task 子代理完成）：0.2.77 父对话收到续写回复并带上完成通知（日志 `background completion injected into active parent generation`），0.2.76 复现空回复静默中断（`superseded_same_transport` + stale 跳过）。
  - **引擎**：固定标签升级为 `engine-0.2.77`（commit `d85f8880bb00f0f262e28ff478319478761c5ffe`），五平台引擎重建并更新 `integrity.json`。
- 版本号升至 0.3.97。

## 0.3.96（引擎 0.2.76：Bot 模式）

- **引擎 0.2.76（Bot 模式引擎侧 M0，`cursor-byok-enhanced`）**：修复运行中转发用户消息路径 `server/src/cursor/compile/break_messages.rs::compile_user_message_action` 把 `prepend_user_messages` 与 `user.subagent_system_reminder` 合并进 `action_context` 时误用字面量 `"\\n\\n"` 导致各块以反斜杠加 n 相连的问题，改为真实换行 `join("\n\n")`（补 6 项单测：真实换行拼接、多段 prepend + reminder 段序保持、reminder 原样透传、空 / 纯空白过滤、`InjectContextAction` 不消费 reminder）；新增 `server/tests/bot_context.rs` 6 项契约测试（`subagentSystemReminder` 单字符串进入运行时上下文且不泄漏到 `turn_user.text`、`StartPlanAction` 不消费 reminder、子代理不继承父 reminder、转发用户消息的 reminder 下一模型轮次可见等）；新增 `docs/BOT-MODE.md` 说明引擎侧上下文注入契约；`cargo test --locked -p cursor-server` 598 passed / 0 failed / 7 ignored。
- **Bot 存储、身份、记忆与上下文注入（M1）**（`control/bot-store.js`、`control/bot-memory.js`、`control/bot-context.js`、`control/bot-ai.js`、`control/execution-server.js`）：新增 `/api/execution/bots*` 路由（Bot CRUD、chats / ensure-home / reset-home、SOUL 与 AI 生成 / 重写、memory 增删改查、memory/history 与逐条撤销、主题文件、context/refresh、ai/memories 整理建议）；数据全部落桥接机磁盘（`~/.config/magpie-cursor-bridge/bots.json` 与 `bots/<id>/`，目录 0700、文件 0600、原子写）；SOUL ≤4000 字符，MEMORY 一行一条（≤200 条且 ≤16000 字符，行内保留来源），主题文件 ≤50 个（单文件 ≤16000 字符），历史保留 90 天 / 1000 条且撤销前按当前行 hash 校验，疑似密钥条目脱敏不可撤销；「首轮全量 + 之后按 `context-state.json` 指纹只发变化 + 定期兜底（24 小时 / 50 轮 / 缺失 / 手动刷新）」两层注入，SOUL / MEMORY / 主题 / Home 摘要与外部事件按随内容自适应长度的围栏包裹并声明为数据而非指令；`botMode`（`{enabled:false}` 默认关闭）作为「呈现 + 触发」门，关闭时入口隐藏、不注入、不读写上下文状态且数据全保留；Bot 会话仍是普通 Cursor 会话（`bot-sessions.json` 映射）。
- **自动化与通知（M2）**（`control/bot-cron.js` 新增、`control/bot-runner.js` 新增、`control/bot-scheduler.js` 新增、`control/bot-notify.js` 新增、`control/bot-store.js`、`control/execution-server.js`、`control/execution-ui-settings.js`）：零依赖 5 段 cron 解析；自动化规则支持定时（cron，本机时区）、一次性（once）、事件三类，`GET/POST /bots/:id/automations`、`PATCH/DELETE /bots/:id/automations/:ruleId`、`POST .../run`（立即运行）、`GET /bots/runs`、`GET /bots/events`；调度器 15 秒 tick、启动恢复 running→interrupted、关机错过的定时 / 一次性只补跑一次、一次性 skipped 不消耗、每日 24 次 / 全局并发 2 / 规则 10 分钟 3 次限额；自动触发默认 `mode:'plan'` 只读，规则显式 `allowWrite:true` 才 `agent` 且写操作仍走 exec-approval；单次运行 15 分钟超时（等待提问 / 授权时暂停计时），`runIn` 支持 Home Chat 或新 Chat，记录 runs / events 并由 bridge.db `turnId` 关联；通知 feed 新增 4 类 Bot 通知（`bot_done` / `bot_failed` / `bot_ask` / `bot_approval`，自动 run 事件统一 `id = botrun:<runId>` 防重复，抑制通用 done / failed，skipped 不通知，botMode 关过滤全部 Bot 项）；ui settings 新增 `botNotify {autoDone, autoFailed, ask, approval}`（默认全开）；Web 新增自动化整页（规则卡、启停、立即运行、编辑、删除、最近运行与 wake 事件）与 5 步向导（触发 → 配置 → 提示词 AI 润色 → 执行确认 → 确认创建，支持 AI 解析草稿），设置弹窗新增 Bot 通知 4 开关，页内提醒按 Bot 类型分流（`ask_question` / `exec_approval` → `bot_ask` / `bot_approval`，自动 run 完成由轮询与 live 转 idle 延迟重探命中，避免误发通用通知），系统通知补 4 类 Bot 文案；配套 App M5（App 0.2.8）新增 4 类 Bot 通知与设置页 4 开关、持久化与旧桥接静默降级。
- **Bot 前端入口与管理（M3 第一批）**（`control/execution.html`、`control/execution.css`、`control/execution-ui.js`）：设置弹窗新增「Bot 模式」分组与总开关（`botMode`，切换即保存并即时生效）；首页 Bot 区块（Bot 卡片 + 有 pending 时的待办摘要卡 + 0 Bot 引导卡「用一句话描述，AI 帮你创建一个 Bot」）；侧栏 Bot 分组（Bot 行 / 管理 / ＋新建 Bot / 待办计数）；功能菜单「Bot」→ Bot 管理面板；Bot 会话过滤（带 `botId` 的会话从项目分组与首页上次 / 活跃会话隐藏，关闭 Bot 模式恢复普通会话展示）；Bot 管理设置页（身份与暂停、SOUL + AI 优化、长期记忆「记忆｜历史」页签含增删改 / 冲突提示 / 来源 / 撤销、AI 整理外发确认与采纳 / 忽略、主题查看、会话与上下文、模型与工作区、危险区删除 `keepFiles`）；空 Home Chat 首条消息闭环（待发视图 → 发送 → 进入正常会话详情）；会话详情 Bot 菜单（Bot 设置 / 新建 Home Chat / 刷新上下文）。
- **Bot 待办聚合、创建向导、渠道 / hooks 与语音入口（M3 第二批 + M4 前端）**（`control/execution.html`、`control/execution.css`、`control/execution-ui.js`）：待办聚合页 `#botNeedsPage`（全部 / 等待回答 / 待授权 / 已完成，去回答跳会话、允许 / 拒绝走 `interactions/respond`、已完成卡查看会话，入口为首页待办摘要卡与侧栏「待办 N」）；4 步创建向导（一句话描述 / AI 生成 / 手动模板 → 名称 / 头像色 / SOUL + AI 重写 → 工作区 / 模型 / 工作方式 / 提问位置 → 完成页含一键建自动化 / 去渠道连接 / 首条消息预填）；渠道连接页（GitHub 状态探测与连接指引、Webhook 管理入口、其余渠道「未连接 · 敬请期待」）；hooks 管理页（source 启停 / 新增 / 生成与轮换 secret，明文仅弹层展示一次）；上下文来源浮层「Bot 上下文」组（SOUL / MEMORY / 主题 / 最近刷新 + 刷新上下文）；会话头部 Bot 摘要与 Chat 切换 / chatMore、唤醒来源胶囊（时间线按事件合并 `bots/events`）；语音绑定（Bot 会话发起语音自动附带 `botId`，`POST /voice/call/start` 支持 `botId` 并先定位 Home Chat，面板标题显示「与 <Bot> 对话中」，`send_task` 落 Home Chat 并注入 Bot reminder）。
- **事件与渠道（M4 后端）**（`control/bot-events.js` 新增、`control/execution-git.js`、`control/bot-store.js`、`control/execution-server.js`、`control/execution-voice.js`、`control/execution-ui-settings.js`）：通用 webhook 入站 `POST /api/execution/hooks/:source`（鉴权前显式分叉但保留 Host 白名单；HMAC-SHA256(timestamp + "." + rawBody)、±300 秒时间窗、`timingSafeEqual`、64 KB 上限、60 次/分/IP + 全局 300 次/分限流、eventKey 去重；重复 `duplicate:true`、botMode 关 202 `skipped:true` 不派发不补跑）；GitHub 轮询（仅存在启用 github 事件规则时每 60 秒调用 `gh`，事件集 `issue_opened` / `issue_comment` / `pr_opened` / `pr_merged` / `ci_failed`，首次 `since=now` 不回放、去重、失败退避至 10 分钟，botMode 关推进游标不派发）；`GET/PATCH /bots/hooks*` 与 `POST /bots/hooks/:source/secret`（永不返回 secret，生成 / 轮换 32 字节 hex 仅本次返回一次）、`GET /bots/connectors` 与 `POST /bots/connectors/github/connect`（`gh auth login` 未登录 409 `gh_unauthenticated`、无 gh 424 `gh_missing`）；`homeSections.showBots` 与功能菜单 `topMenu` 白名单追加 `bot` / `automation`。
- **记忆二期：tidy-up 与候选记忆（M6）**（`control/bot-tidy.js` 新增、`control/bot-memory.js`、`control/bot-store.js`、`control/bot-runner.js`、`control/bot-notify.js`、`control/execution-server.js`、`lib/ai-assist.js`）：每晚 tidy-up 独立 60 秒调度（03:00–08:00 窗口 + 抖动、`night` / `week`、超时 10 分钟、跳过 botMode 关 / 暂停 / 忙碌 / 无模型；计划校验 op 级跳过 `badRef` / `protected` / `secret` / `badTopic` 与上限保护，应用前并发 hash 校验，写 `kind:'tidy-up'` 历史可撤销，连续失败 10 次自动关闭并通知）与手动立即整理；候选记忆提炼（回合终态触发 + 60 秒防抖、pending ≤20、`memoryAutoCapture` 默认关、采纳写入 MEMORY / 忽略、不自动写入）；`GET /bots/:id` 增 `tidyUp` 状态、`POST /bots/:id/memory/tidy-up`、`GET /bots/:id/memory/candidates` 与 accept / ignore；Bot 设置页记忆页二期（整理设置与外发说明、上次整理摘要、立即整理轮询、候选区采纳 / 忽略、主题新建 / 编辑，`archive.md` 只读，旧桥接 404 隐藏二期区块）；只读记忆工具通道 spike 结论为**不可行**（桥接进程无法向 Cursor agent 注册自定义工具，留待引擎侧支持，记录于 `docs/bot-mode/bot-memory-context-design.md §4.6`）。
- **遗留优化批次**（`control/bot-tidy.js`、`lib/ai-assist.js`、`control/bot-store.js`、`control/execution-server.js`、`control/execution-ui.js` + App）：忽略候选去重与 tidy-up 防回流（任意状态候选归一化文本去重，ignored 候选带入 tidy-up 输入围栏并拒绝 `add`，全量 ignored 兜底）；`GET /bots/:id/memory/history` 透出 `total`；页内提醒 `turnId` 精确匹配（live 与 `runs.turnId` 一致，避免误发通用通知）；`memoryTidy` 默认值文档统一；App 冷启动默认设备沿用上次设备、前台 / 快照恢复 WebView 自动刷新（stale 戳检测、busy 门控）、设置页开关行整行点击；旧桥接 404 降级验证。
- **Bot 默认工作目录与 Git 初始化**（`control/bot-store.js`、`control/execution-git.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.css`、`control/execution.html`）：创建 Bot 未指定 `workspace` 时自动创建 `~/.cursor-bridge/bots/<名称 slug>`（保留 Unicode 字母数字、符号折叠为 `-`、≤40、冲突追加 `-2` / `-3`、目录 0755；改名不搬迁、删除保留目录）；`POST /api/execution/bots` 默认 `initGit:true`（`git init -b main`，空目录写 `.gitignore` 并创建初始提交，非空仅 init，嵌套目录 `nested:true`，身份缺省写 repo 级兜底，失败不阻断创建，响应 `gitInit`）；新增幂等 `POST /api/execution/git/init`（按会话解析工作区，Bot / 普通会话通用）；工作区面板三态（正常 Git 仓库 / 非 Git 显示状态卡与「初始化 Git 仓库」按钮、源代码管理与检查项禁用 / unborn 显示「尚无提交」）；无 GitHub 远端中文提示 `no_github_remote`；工作区 JSON 写路由坏 JSON 统一 400。
- **远程控制端 UI 迭代**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.css`、`control/execution.html`）：首页 Bot 显示数量 `homeSections.botCount`（1–10、默认 3，超出显示「显示更多（还有 N 个）」/ 收起）；侧栏 Bot 与「项目与会话」分组可折叠（localStorage 记忆）并与顶部「全部收起 / 全部展开」联动，移动端抽屉改为单一整页滚动容器（重渲染保留滚动位置）；新建会话专注态（隐藏 Bot / 上次会话 / 活跃会话三栏，仅保留欢迎区、输入框与工作区选择，不持久化）；全局语音输入覆盖所有文本输入框（`#voiceBadgeLayer` 内嵌麦克风徽标：多行右下 / 单行右侧、按 `voiceButtons.input` 门控、密码 / 只读 / 隐藏 / 登录门禁排除、写回按光标插入并派发 `input` / `change`；`#voiceGlobalPanel` 状态浮条与移动端键盘避让；叠加层 `voiceBadgeOverlayScope` 仅保留最上层浮层内徽标）；旧 App 壳 CSS 覆盖防护（移动端关键声明 `!important` 加固）。
- **全面样式 / 交互复核修复**（`control/execution.css`、`control/execution-ui.js`、`control/execution.html`）：`#confirmModal` z-index 155 避免被浮层遮挡；移动端 6 类 Bot 按钮触控高度 36px 与页签不换行；桌面 ESC 捕获阶段兜底（未被专门处理器消费时按浮层栈只关最上层，`wsActionSheet` 等入栈）；修正不存在的 `--cx-line-strong`；safe-area / 视口单位按 `--cx-zoom` 换算；`body:has(.cx-modal:not([hidden]))` 等滚动锁；旧桥接记忆降级基础形态 `#botMemLegacy`（全文编辑 + 保存 + AI 整理）；`el()` 按钮默认 `type="button"`；P2 / P3 小项与未修项记录见 `docs/bot-mode/remote-control-ui-review-2027-01-02.md`。
- **文档**：12 份 Bot 相关文档迁入 `docs/bot-mode/` 并修复全部引用；新增 `docs/bot-mode/bot-mode-introduction.md`（对外介绍）与 `docs/bot-mode/bot-mode-usage-guide.md`（使用指南，含 26 张演示截图与隐私脱敏自检）；`docs/README.md` 与 README 入口同步。
- **配套 Android App 0.2.8（独立仓库 `cursor-bridge-app`）**：Bot 模式 4 类通知与 4 开关（Bot 自动任务完成 / 失败 / 等待回答 / 等待工具授权，需桥接 0.3.96+）、冷启动默认设备沿用上次设备、前台 / 快照恢复自动刷新探针、设置页开关行整行点击、设置页「查看历史更新记录」分页与全屏阅读、检查更新说明可滚动 + 全屏、App 壳注入样式带版本戳并禁用旧缓存。
- **测试与验证**：全量 `npm test` 1276 项 / 1246 通过 / 30 skipped / 0 失败（30 项为 Windows 专用用例在非 Windows 跳过）；引擎 `cargo test --locked -p cursor-server` 598 passed / 0 failed / 7 ignored；App `go test -count=1 ./...` 115 PASS。隔离环境（独立临时 home 与隔离端口）与真实环境（本机真实桥接部署 + 公网登录（连接密钥 + 动态码）+ Android 模拟器）均完成端到端验收：Bot 创建 / 对话 / 记忆与撤销 / 历史 / 主题 / 自动化与立即运行 / 签名 webhook 事件触发 / 待办聚合 / 四类通知 / 工作目录与 Git 初始化 / 工作区三态 / UI 迭代 / 样式复核回归，以及旧桥接 404 降级；全程无 console 报错，验收产生的临时改动按基线归一 / 清理；修复 Windows 下 `gitEnv` 隔离（透传 HOME/USERPROFILE）与跨平台测试适配（bot-tidy 事件循环保活、POSIX 权限断言按平台跳过、无 sqlite3 用例跳过、Windows 路径比较规范化、静态断言兼容 CRLF）。`demo/`、README 与文档版本号更新至 0.3.96。

## 0.3.95（引擎 0.2.75 不变：远程 HTML 预览）

- **远程 HTML 预览**（`lib/html-preview-tunnel.js` 新增、`control/html-preview.js` 新增、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：远程控制页「工作区 → 文件」（及文件搜索结果）长按 `.html` / `.htm` 文件约 0.55 秒弹出操作菜单「html远程预览」（长按高亮 + 震动，点击防误触；复用现有浮动菜单，点空白 / 返回键关闭，长按本身不再直接跳转），点击该菜单项才向执行服务 `POST /api/execution/html-preview`（`{conversation, path}`，write 限流桶）提交文件；另新增 `GET /api/execution/html-preview` 返回 `{configured, ready}`（隧道开启 + 隧道名 / 固定域名 / Token 齐全才算已配置），前端进入文件视图时拉取缓存（5 秒节流），控制台未配好隧道时长按完全无反应（不弹菜单、不震动、不请求登记）。服务端复用 `resolveWorkspaceFile` 校验文件在当前会话工作区内且为 HTML，登记后返回公网链接形如 `https://<固定域名>/p/<随机 slug>/<文件名>`，页面随即 `window.open` 系统浏览器新标签打开（被拦截时退回 `#remotePreviewModal` 链接弹层，可复制或点「在浏览器打开」，Android 走 intent 跳转）。非 HTML 400、工作区外 403、隧道未开启 `html_preview_disabled` / 启动中 `html_preview_tunnel_not_ready`、预览端口不可用 `html_preview_server_failed` 均给出中文提示。
- **预览静态服务**（`control/html-preview.js`）：执行服务内独立回环 HTTP 服务（仅绑 `127.0.0.1:<htmlPreviewPort>`，默认 3591，按需启动），托管在 `control/execution-server.js` 进程中；以被预览 HTML 所在目录为静态根，同级 / 子目录相对资源（CSS / JS / 图片 / iframe）可加载，`..` 穿越、符号链接越界与 `.` 开头的隐藏文件（`.env` / `.git` 等）一律 404，`/p/<slug>` 302 到文件路径，GET/HEAD，`no-store` + `nosniff`；链接为 16 字节随机 slug，同一文件重复长按复用同一链接，24 小时无访问自动失效（每次访问顺延、最多 200 条）。
- **独立预览隧道**（`lib/html-preview-tunnel.js`、`bridge.js`、`lib/bridge-settings.js`）：第二个独立 Cloudflare named-token 隧道管理器（`htmlPreviewTunnel` / `htmlPreviewTunnelName` / `htmlPreviewHostname` / `htmlPreviewPort`），状态 / 日志 / Token 文件独立（`html-preview-tunnel.json/.log/.token`：Token 存 0600 文件并经 `TUNNEL_TOKEN_FILE` 传给 cloudflared，不进 `bridge-settings.json`、不进 argv 与日志，不写 `executionRemoteUrl`）；桥接后台 reconcile 托管（崩溃退避 1s→30s、配置变更重启、桥接断开停止、重连恢复）。
- **控制台配置**（`control/server.js`、`control/ui.html`、`control/ui.js`、`control/ui.css`）：远程控制卡片新增「③ 远程 HTML 预览」配置组——隧道名、固定域名、监听端口、Token 保存 / 清除、Cloudflare 回源地址 `http://127.0.0.1:<端口>` 一键复制、配置步骤说明、开启预览隧道 / 停止 / 重启 / 安装 cloudflared 按钮与状态轮询；新增 `GET /api/html-preview-tunnel`、`POST /api/html-preview-tunnel/start|stop|restart|token`、`DELETE /api/html-preview-tunnel/token`（不返回 Token 明文）。
- **测试与验证**：`npm test` 945 项 / 915 通过 / 30 跳过 / 0 失败（新增 `test/html-preview.test.js` 8 项：设置归一与严格校验、Token 文件 0600 与隔离、隧道管理器启停 / 前置校验 / 崩溃退避 / 配置变更重启、预览服务相对资源与穿越 / 隐藏文件 / 符号链接拒绝与滑动过期、控制台 API 不回显 Token、执行服务路由与预览端口联动、各端接线断言）。真实端到端：Cloudflare 新建命名隧道 `tunnel-html`（Public Hostname → `http://127.0.0.1:3591`），Token 经控制台保存，控制台显示「运行中」；ego 浏览器经公网 `tunnel-1` 登录远程控制页 → 工作区 → 文件 → 长按 `design/execution-themes/index.html` → 弹出 `https://tunnel-html.230350.xyz/p/<slug>/index.html` 并完整渲染（3 个内嵌 iframe 主题页与 `parts/*.css` 相对资源均加载成功）；公网探测 page / nestedHtml / CSS = 200，穿越 / `.env` / `.git` / 工作区外 = 404；控制台停止→开启通过；日志与设置无 Token 泄露。`demo/`、README 与文档版本号更新至 0.3.95。

## 0.3.94（引擎 0.2.75 不变：图片标注支持文字与再次编辑）

- **图片标注文字工具**（`control/execution.html`、`control/execution-ui.js`、`control/execution.css`）：发图前标注工具栏新增「T 文字」工具（`data-tool="text"`）——选中后点击画布任意位置弹出文字输入弹层（`#annotateTextModal`，复用弹层体系，支持换行），确定后把文字画到点击处。文字按当前颜色填充并按亮度自动加反差描边（亮色配深色描边、暗色配浅色描边，浅 / 深背景都可读）；字号跟随粗细档位（细 / 中 / 粗 → 16 / 32 / 64 @1000px 基准）；超宽按字符自动折行（保留手动换行），超出右 / 下边界时整块收回到画布内；文字作为 `strokes` 中一种笔迹，撤销 / 清空 / 完成导出（`xxx-annotated.png`）自动包含。
- **文字再次编辑**（`control/execution-ui.js`）：文字工具下点击已有文字（最上层优先，按文字块实际几何命中并带手指友好外扩）重新打开弹层——标题「编辑文字」、预填原文、按钮「保存」，保存后原位替换（保留原颜色 / 字号 / 位置）；清空后保存即删除该文字；点空白处仍为新建。文字块布局（折行 + 边界回收）抽为 `annotateTextMetrics`，绘制与命中检测共用同一份几何结果。
- **移动端体验**：文字弹层复用底部 Bottom Sheet 样式，输入框 16px 防 iOS 聚焦缩放；`pointerdown` 先 `preventDefault` 再同步聚焦以自动弹出软键盘；弹层注册 overlay 返回栈，系统返回先关文字弹层再关标注层；标注按钮提示文案更新为「标注图片（画笔 / 箭头 / 矩形 / 文字）」。
- **测试与验证**：`npm test` 937 项 / 907 通过 / 30 跳过 / 0 失败（接线断言补充 `#annotateTextModal` / `#annotateTextInput` / `#annotateTextLabel`、`data-tool="text"`、`annotateTextMetrics` / `annotateTextHitTest` 等）。隔离服务 E2E（桌面 + 移动 390×844）：文字创建与锚点吻合、点击已有文字编辑后像素包围盒原位更新、清空保存删除、空文本确定保留弹层、黄色大字长文本自动折行与边界回收、移动端底部弹层与返回键栈（2→1→0），点完成导出附件 ready。`demo/`、README 与文档版本号更新至 0.3.94。

## 0.3.93（引擎 0.2.75 不变：命令与技能预览、语音 502 修复、命令弹层样式修复）

- **命令与技能点击预览**（`control/agent-host.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.css`）：设置 →「命令与技能」弹层里点命令 / 技能行主体即可展开 / 收起正文预览（同一时间只展开一项，行名后带 ▸ / ▾ 指示，行与下方预览合成一张卡片）：命令直接用 `/api/execution/commands` 已返回的 `content` 渲染；技能新增 `GET /api/execution/skill-content?name=&workspace=&conversation=`（经 Agent Host `ListSkills` 按名称定位 `fullPath` 读取技能文件，只读 ≤256KB；禁用 / 未知技能 404，缺名称 400）；预览区复用 `renderMarkdown`（frontmatter / 标题 / 列表 / 代码块），技能正文按名称缓存，失败点击重试。
- **语音对话 502 修复**（`lib/node-websocket.js` 新增、`control/execution-voice.js`）：发布 runtime 为 Node v24，其全局 WebSocket（undici）静默忽略 `proxy` 选项，且 `NODE_USE_ENV_PROXY` 只在进程启动时读取一次——系统代理开启时语音 WebSocket 实际仍直连 `api.x.ai` 并在 10s 后超时（`realtime_unreachable`）。新增零依赖 RFC 6455 客户端（HTTP CONNECT 代理隧道含 Proxy-Authorization、TLS SNI + ALPN http/1.1、握手校验、mask 帧、分片重组、ping→pong、close 握手；接口对齐浏览器 WebSocket 子集）；`openRealtimeSocket` 在非 Bun 运行时改用它，每次通话按 `detectSystemProxy` 动态探测的代理建隧道（Bun 保持原生 `proxy` 选项）。经系统代理真实 `callStart` 1.5s 成功。
- **命令与技能弹层样式修复**（`control/execution.css`）：作用域标签（用户级（只读）/ 工作区 / 技能来源）是 `align-items: stretch` 行的直接子元素被拉伸成竖椭圆 → `.cx-command-tag` 加 `align-self: center`；长工作区路径把分区标题挤成两行 → 标题 `flex: 0 0 auto; white-space: nowrap`，路径 `min-width: 0; text-align: right; overflow-wrap: anywhere`。
- **测试与验证**：`npm test` 937 项 / 907 通过 / 30 跳过 / 0 失败（新增 `test/node-websocket.test.js` 5 项：连接与文本帧 / 分片 / ping-pong / 干净关闭、握手失败、HTTP CONNECT 代理隧道、不可达代理；`skill-content` 路由测试、Agent Host `skillContent` 断言、修改与预览接线测试）。验证：代理（127.0.0.1:7897）经真 `api.x.ai` 假密钥 1.4s 返回 HTTP 400（链路通）、真实凭据 `callStart` 1561ms 成功、`callStop` 正常；隔离服务移动端 390×844（浅色 / 深色）命令与技能预览展开 / 收起 / 互斥 E2E 通过。`demo/`、官网文案与文档版本号更新至 0.3.93。

## 0.3.92（引擎 0.2.75 不变：远程控制批次 D 全局搜索 + 选中文字引用发问）

- **全局搜索**（`control/execution.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：新增 `searchExecution(dbPath, {query, limit, sessionNames, projectNames})`——跨项目搜索「会话标题」（含会话别名与项目别名，同时匹配项目名 / 项目路径）与「消息正文」（复用 `searchExecutionMessages`，`limit` 可调 1–50，语音工具默认 6 不变）；消息命中附带 `stepKey`（用户消息 `u:<messageId>`，助手消息经 `tool_round_id` 解析为 round 步 `r:<roundId>`），片段去除 `<user_query>` / `<system_reminder>` 包装并保留匹配词上下文。新增路由 `GET /api/execution/search?q=&limit=`（read 限流桶；`q` ≤100 字否则 400，`limit` 1–50 默认 20；空查询返回空结果）。前端新增全局搜索弹层（`#globalSearchModal`，`.cx-search-card`）：入口为顶栏搜索按钮（`#globalSearchOpen`，桌面 / 手机均显示）、桌面 ⌘K / Ctrl+K 快捷键、顶栏功能菜单「全局搜索」；输入防抖 220ms 请求（AbortController 取消上一次、结果按序号守卫）、清空按钮、搜索中 / 空态提示 / 无结果 / 失败重试；结果分「会话」「消息」两组（会话显示别名标题 + 项目 + 相对时间；消息显示「我 / 助手」标签 + 会话标题 + 项目 + 时间 + 片段，匹配词 `<mark class="cx-search-mark">` 高亮，DOM 节点构建）；点击会话命中跳转会话，点击消息命中打开会话后自动定位该步骤（`resolveSearchHitStepKey` 按 stepKey / id / 时间邻近兜底，分页窗口外循环「加载更早」补拉，`flashTimelineNode` 高亮闪烁）；无痕会话不出现在结果中。
- **选中文字引用发问**（`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：在消息时间线任意用户 / 助手步骤正文中选中文字（桌面拖选或手机长按选区手柄）→ 选区附近浮出「引用」按钮（`#selectionQuoteBtn`，固定定位、自动避开窗口边缘）；`selectionchange` 防抖 120ms 计算、按最近步骤节点归属（输入框 / 全屏输入内选区不触发）；点击后写入 `state.composerQuote`（复用引用条与发送时的 `> ` 引用块拼接，截断 300 字），聚焦输入框并清除选区；按钮按下时阻止选区折叠，选区折叠后留 600ms 宽限期等点击完成；滚动 / Esc / 点击别处 / 切换会话自动隐藏。
- **顶栏功能菜单显示配置**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：ui settings 新键 `topMenu`（`{hidden: [id]}`，默认全部显示，跨端同步；归一化去重、忽略未知 id）；「设置」「工作区」「历史会话」为固定项始终显示，其余 11 项（全局搜索 / 项目指南 / 对话大纲 / 回合回放 / 会话总结 / 会话复盘 / 沉淀为 Rule 命令 / 导出会话长图 / 导出会话 Markdown / 复制会话 Markdown / 语音对话）可在设置「功能菜单」分组逐项开关；`topMenuItems()` 按配置过滤（语音通话进行中始终保留「结束语音对话」）；隐藏「全局搜索」不影响顶栏搜索按钮与 ⌘K；恢复默认一并重置。
- **设置弹窗分组归类与样式统一**（`control/execution.html`、`control/execution.css`、`control/execution-ui.js`）：原平铺列表重构为 7 个分组卡片——外观（主题 / 对话密度）、显示与字号（字体 / 缩放 / 代码字号）、首页（上次会话 / 活跃会话 / 数量）、功能菜单（11 项开关 + 固定项说明）、输入与智能（输入建议 / 语音按钮 / 快捷短语 / 记忆卡 / 命令与技能）、消息与提醒（提醒词高亮 / 链接预览 / 提醒三项 / 收藏夹 / 语音记录）、连接（退出当前连接）；统一使用分组标题 + 圆角卡片 + 细分隔线的行样式（开关行 / 链接行：标题 + 说明 + 右侧箭头），快捷短语 / 记忆卡 / 收藏夹入口文案带数量。
- **文件查看器图片预览（追加）**（`control/execution-server.js`、`control/execution-ui.js`）：`GET /api/execution/file` 对常见图片格式（png / jpg / jpeg / jfif / webp / gif / bmp / ico / avif，≤50MB）返回 `{kind:'image', mimeType, path, bytes, modifiedAt}` 元数据（不再 415「暂不支持预览二进制文件」）；`file/raw` 补充 bmp / ico / avif / jfif 的 Content-Type；前端图片经 raw 路由取回转 blob URL 在查看器「图片」模式渲染（标题 `PNG · 12KB` 等、点击进入全屏图片查看器可缩放 / 旋转 / 翻转 / 下载、下载按钮与文件历史照常可用），blob URL 按引用计数回收（侧栏预览 + 全屏共用不互踩）；图片扩展名加入文件引用识别，消息里的 `shot.png` 等文件名可直接点击预览；SVG 仍走文本预览并保留源码 / 变更标签，其它二进制保持 415。
- **保存到手机（Android App 配套）**（`control/execution-server.js`、`control/execution-ui.js` + App 0.2.7）：页面 CSP `connect-src 'self' blob:`（允许页面 / 壳层读取自身 blob 下载）；`saveBlobDownload` 与图片查看器下载在点击锚点前写入 `window.__bridgeDownloadName`（blob/data 下载没有响应头，WebView 的 DownloadListener 拿不到 `a[download]` 文件名）；配套 App 0.2.7 在 Mygo Android WebWindow 增加本地补丁下载通道（`setDownloadListener`：blob / data 经页面读出字节写入公共 Downloads（Android 10+ MediaStore，`IS_PENDING` 收尾），http(s) 交 DownloadManager 带 Cookie / UA；文件名优先取 `window.__bridgeDownloadName`），实测导出长图 / Markdown / 查看器图片下载均落盘 `/sdcard/Download` 且文件名正确。
- **测试与验证**：`npm test` 929 项 / 899 通过 / 30 跳过 / 0 失败（新增 `searchExecution` 单测、批次 D 搜索路由测试、UI 接线测试、功能菜单配置 / 设置分组测试、文件图片预览测试各 1 项；语音搜索测试补充 `limit` 断言）。Web 真机（隔离服务 17993 + 种子 DB，ego-browser 390×844 移动视口）与 Android 模拟器 App（AVD cursor-bridge-api36 + Cursor Bridge 0.2.6 + tunnel-test + WebView CDP）双端 E2E 通过：顶栏按钮 / ⌘K / 功能菜单入口、跨项目搜索与匹配高亮、用户与助手消息命中跳转并高亮定位、别名会话搜索、空态 / 无结果 / Esc 关闭；选中文字浮出「引用」→ 引用条 → 发送请求体携带 `> ` 引用块（Web 捕获 fetch 请求体；App 端 stub 收到 `sendUserMessage` 文本 `> 登录页样式问题\n\n请解释这段`）；设置弹窗分组卡片渲染、功能菜单逐项开关（Web 与 App 双端：关闭后菜单过滤、刷新 / 重开持久化、服务端 `topMenu` 落盘、恢复默认后菜单恢复）；文件引用 `shot.png` / `photo.jpg` → 查看器图片预览 + 全屏图片查看器（Web 与 App 双端）；App 0.2.7 端导出长图（71KB）/ 导出 Markdown / 查看器 PNG 下载均落盘 `/sdcard/Download`（`conversation-conv-img.png` / `conversation-conv-img.md` / `shot.png`）。`demo/`、官网文案与文档版本号更新至 0.3.92。

## 0.3.91（引擎 0.2.75 不变：远程控制批次 C 10 项 + 导出文件保存与沉淀作用域）

- **文件历史版本**（`control/execution-git.js`、`control/execution-server.js`、`control/execution-ui.js`）：`fileLog(workspace,{path,limit,skip})`（`git log --follow --numstat`，累计每个提交对该文件的加删行数）；新增路由 `GET /api/execution/git/file-log|file-diff`；全屏文件查看器头部新增「历史」按钮（`#fileViewerHistory`）：提交列表（sha · subject · 作者 · 相对时间 · +N -M）→ 点击查看该提交对该文件的 diff（复用 `viewerDiff` / `appendDiffRows`）。
- **消息内 URL 链接预览**（`control/execution-server.js`、`control/execution-ui.js`、`control/execution-ui-settings.js`）：新增 `GET /api/execution/link-preview?url=`（read 限流桶；仅 http/https；SSRF 防护：DNS 解析后拒绝私有 / 环回 / 链路本地 / 保留地址，自定义 lookup 固定已校验 IP 防 DNS rebinding，重定向逐跳校验 ≤3 跳；超时 4.5s、响应体 ≤512KB、仅 text/html；解析 og:title / twitter:title / `<title>` / description / site_name / favicon → data URL；LRU 缓存 200 条 + 失败短缓存）；消息渲染后在尾部追加预览卡片（最多 3 个 URL，按 URL 缓存去重；失败 / 关闭开关时不显示）；ui settings 新键 `linkPreview`（`{enabled}` 默认开，设置「消息内链接显示预览卡片」开关，关闭后前后端都不发外网请求）。
- **回合回放**（`control/execution-ui.js`、`control/execution.css`）：三点菜单「回合回放」→ 底部控制条（`#replayBar`：播放/暂停、上一步、下一步、进度 n/m、1x/2x/4x 调速、退出回放）；按步骤时间轴逐步显示时间线节点（按步骤时间戳差值压缩延迟）；实时更新重渲染后自动恢复回放可见性；切换会话 / 回首页自动退出。
- **Mermaid 图表 + 数学公式渲染**（`control/vendor/mermaid|katex`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.css`）：自托管 mermaid 11.4.1（`securityLevel: 'strict'`）与 KaTeX 0.16.11（含 woff2 字体）；只在页面出现 ` ```mermaid ` 或 `$公式$` 时懒加载（`ASSETS` 注册 `/vendor` 静态文件，CSP 增加 `font-src 'self'`）；mermaid 代码块 → 占位容器 → DOMParser 解析为 DOM 节点替换（保留 svg id 以匹配 mermaid 内联样式作用域，不拼接 HTML 字符串）；`$...$` 行内与 `$$...$$` 块级公式 → KaTeX；渲染失败保留原文。
- **会话 @ 引用**（`control/execution-server.js`、`control/execution-ui.js`）：`@` 菜单新增「会话引用」分组（按标题 / ID 匹配会话，最多 8 条，排除当前会话）；选中插入 `@会话「标题」` token；发送时（新建会话与发送消息两条路径）把文本中仍存在的 token 对应会话 id 作为 `conversationRefs` 传给服务端（≤3 个、排除自身）；服务端读取被引用会话最近 1–2 轮文本（每个 ≤2000 字、总量 ≤6000 字）拼进 `extraContext`。
- **引导式新建会话**（`lib/ai-assist.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：`DEFAULT_GUIDED_PROMPT_INSTRUCTIONS` + `generateGuidedPrompt()`；`POST /api/execution/prompt/guided`（目标 / 模块 / 约束 / 期望 + `buildWorkspaceContext` → 结构化 prompt）；入口：「+」菜单「引导我写」与新建会话弹层「引导我写」按钮 → 向导弹层（4 问）→ 生成后填入输入框（新建会话来源先完成弹层设置进入草稿再填入）。
- **记忆卡**（`control/execution-ui-settings.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：ui settings 新键 `memories`（`{id,scope:'global'|'workspace',workspace?,text,enabled,updatedAt}`，≤50 条、每条 ≤500 字，跨端同步）；设置「管理记忆卡」弹层（新建 / 编辑 / 启停 / 删除确认、作用域全局或当前项目）；服务端在新建会话与发送消息时把启用的记忆卡（global + 命中当前工作区）拼成 `[记忆] …` 追加进 `extraContext`（总量 ≤4000 字）。
- **无痕会话**（`control/execution-ui-settings.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：ui settings 新键 `ephemeralSessions`（`{[conversationId]:{createdAt,title}}`）；新建会话弹层与「+」菜单「无痕会话」开关；`sessions/new` 支持 `ephemeral:true`（跳过 IDE 历史镜像）；无痕会话从侧栏 / 活跃会话 / 首页卡片隐藏；离开会话或回首页自动调用会话删除链路彻底删除（运行中 409 保留标记稍后重试，overview 刷新时节流补清）；详情页顶部提示条：「转为正式会话」/「结束并删除」。
- **上下文来源清单**（`lib/ai-context.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：`listWorkspaceRuleEntries()` 结构化规则清单（只含元数据、不含正文）；新增 `GET /api/execution/context-sources?conversation=&workspace=`（规则文件 / 生效记忆卡 / 本会话附件）；上下文占用浮层打开时加载：规则文件（含 alwaysApply 与大小）、记忆卡、本会话附件、草稿中的 @ 引用（排除 @会话 token）。
- **页内提醒 + 系统通知**（`control/execution-ui.js`、`control/execution.html`、`control/pwa/sw.js`）：会话完成（live 非 idle → idle）、待授权、待回答时 WebAudio 合成提示音 + `navigator.vibrate` 震动 + 标题未读计数（`(N) …`，页面可见时清零）；状态机挂在 SSE / 轮询 / trace 数据应用点，切会话 / 首次加载只重建基线；设备级 localStorage 偏好（默认全开），设置「提醒」小节三个开关（提示音 / 震动 / 系统通知）；系统通知通过 Service Worker `showNotification`（Android Chrome 兼容），`sw.js` 补回 `notificationclick`（聚焦并跳转对应会话）。
- **导出文件保存到电脑**（`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：新增 `POST /api/execution/export/save`（用户选择服务端目录后写入；文件名白名单、扩展名按类型强制、重名自动加序号；图片 base64 ≤30MB / Markdown ≤2MB）；「导出会话长图」与新增「导出会话 Markdown」菜单项 → 保存弹层（`#exportSaveModal`：文件名 / 大小、保存到电脑目录「选择路径…」复用服务端目录选择器、保存到电脑 / 下载到手机）。
- **沉淀 Rule / 命令作用域**（`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：`cursor/save|delete` 支持 `scope: 'workspace' | 'user'`（用户全局写 `~/.cursor/rules|commands`）；沉淀弹层新增「生效范围」分组（当前项目 / 用户全局），提示与保存按钮文案随作用域变化，toast 显示保存路径。
- **测试与验证**：`npm test` 924 项 / 894 通过 / 30 跳过 / 0 失败（新增 ai-assist 引导式 2 项、ai-context 规则清单 1 项、execution-git fileLog 1 项、服务端路由 1 项、UI 设置归一 1 项、UI 接线 1 项）。Web 真机（隔离服务 17993 + 本地 mock AI 网关 17995 + 种子 DB，ego-browser 390×844 移动视口）与 Android 模拟器 App（AVD cursor-bridge-api36 + Cursor Bridge 0.2.6 + tunnel-test + WebView CDP）双端 E2E 通过：Mermaid / 公式 / 链接预览卡片、文件历史与 diff、回合回放、记忆卡、上下文来源、@ 会话引用、引导我写、无痕过滤与开关、沉淀用户全局落盘、导出长图 / Markdown 保存到电脑（PNG 172–190KB）、链接预览开关与提醒设置持久化。`demo/`、官网文案与文档版本号更新至 0.3.91。

## 0.3.90（引擎 0.2.75 不变：远程控制批次 B 效率与工作区 10 项 + 顶栏三点菜单固定右上角）

- **文件下载到手机**（`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：新增 `GET /api/execution/file/raw?conversation=&path=` 原样流式返回工作区内的普通文件（复用抽取的 `resolveWorkspaceFile()` 边界校验：realpath 后必须仍在工作区内、仅普通文件、≤50MB 否则 413；按扩展名给 Content-Type、`Content-Disposition: attachment; filename*=UTF-8''…`、`no-store`、`nosniff`）；文件查看器头部新增「下载」按钮（加载中 / 出错 / 终端视图隐藏）。前端 `saveBlobDownload()`：移动端若支持文件分享（`navigator.canShare({files})`）优先系统分享（App WebView / PWA 的 `a download` 可能不落盘），否则 `<a download>` 下载。
- **GitHub Issue → 会话**（`control/execution-git.js`、`control/execution-server.js`、`control/execution-ui.js`）：`issues(workspace,{state,limit,fresh})`（`gh issue list`，30 秒缓存 + fresh 10 秒语义，未安装 / 未登录 / 无远端给出中文引导）与 `issueDetail(workspace,{number})`（`gh issue view`，正文截 6000 字、不存在返回 `issue:null`）；新增路由 `GET /api/execution/git/issues|issue`。工作区「检查项」页新增 GitHub Issues 卡片（#号 · 标题 · 作者 / 标签 / 时间，刷新按钮），点击任一条经 `startNewSessionDraft` 打开首页草稿并把 `请处理 issue #N：标题 + 正文` 预填进输入框。
- **斜杠命令 / 技能管理 UI**（`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：新增 `GET /api/execution/commands`（复用 `readCommands`，列出工作区 + 用户级命令）与通用 `.cursor` 写接口 `POST /api/execution/cursor/save|delete`（只允许工作区 `.cursor/commands|rules`、名称 `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` 且禁 `..`、`overwrite` 缺省同名 409 `file_exists`、命令同名旧 `.txt` 覆盖时清理、原子写）；设置 →「管理自定义命令」弹层：命令列表（工作区级可新建 / 编辑 / 删除 + 确认弹窗，用户级只读标记）、技能只读列表（`ListSkills`）；保存 / 删除后清空 options 缓存使 `/` 菜单即时生效。
- **对话沉淀为 Cursor Rule / 命令**（`lib/ai-assist.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：`DEFAULT_DISTILL_INSTRUCTIONS` + `generateDistilledMarkdown()`（输出 `name: <kebab>` 首行 + 文件内容，`distillOutput()` 解析清洗）；`POST /api/execution/sessions/distill`（`ai` 限流桶，trace → transcript）；三点菜单「沉淀为 Rule / 命令」弹层：选择 Cursor Rule（`.mdc`，含 frontmatter）/ 斜杠命令（`.md`）→ 生成草稿 → 文件名与内容可编辑 → 保存到工作区（复用 `cursor/save`，同名文件确认覆盖）。
- **提示词微调快捷动作**（`lib/ai-assist.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：`PROMPT_ADJUST_MODES`（shorter / detailed / translate_en / translate_zh，服务端固定内置指令，未知 mode 回退普通优化）；`POST /api/execution/prompt/optimize` 支持 `mode`（微调模式跳过 workspace 上下文）；✨ 旁新增小下拉按钮（普通输入与全屏输入都有）：优化提示词 / 更简洁 / 更详细 / 翻成英文 / 翻成中文，复用撤销与竞态守卫。
- **下轮输入预测（AI 建议回复）**（`lib/ai-assist.js`、`control/execution-server.js`、`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：`DEFAULT_FOLLOW_UP_INSTRUCTIONS` + `generateFollowUps()` + `followUpOutput()`（去编号 / 引号 / 去重、≤24 字、最多 4 条、取 transcript 尾部 4K）；`POST /api/execution/suggestions`（空内容返回空数组）；前端回合空闲后（非子代理、无待处理交互、无输入文本）按 trace 签名去抖请求并缓存，输入框上方显示建议 chips（`#composerSuggestions`，点一下填入输入框，用户打字即隐藏）；ui settings 新键 `followUps`（`{enabled}` 默认开，跨端同步；设置「输入建议」开关，关闭立即隐藏）。
- **会话复盘**（`lib/ai-assist.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：`DEFAULT_RETRO_INSTRUCTIONS` + `generateSessionRetrospective()`；`POST /api/execution/sessions/retro`（机器统计 `retroFactsFromSteps`：用户轮数 / 模型回合数 / 总时长 / 慢回合（TTFT）/ 失败异常调用 / 重复调用 / 错误摘录 + 精简 transcript → 报告）；三点菜单「会话复盘」弹层（复用总结弹层样式，重新生成 / 复制）。
- **项目使用指南**（`lib/ai-assist.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：`DEFAULT_PROJECT_GUIDE_INSTRUCTIONS` + `generateProjectGuide()`；`POST /api/execution/project/guide`（`buildWorkspaceContext` → 安装 / 构建 / 测试 / 运行 / 常用命令 / 目录要点，按工作区内存缓存 30 分钟，`refresh:true` 强制重算）；三点菜单「项目指南」弹层（重新生成 / 复制）。
- **发图前标注**（`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：图片附件 chip 新增「标注」入口 → 全屏标注层（`#imageAnnotateModal`）：画笔 / 箭头 / 矩形、红黄蓝白 4 色 × 3 档粗细、撤销 / 清空、Pointer Events 触摸绘制；「完成」把 canvas 导出 PNG（带 `-annotated` 文件名）作为新原图重新压缩上传并替换已上传附件 ID，取消 / 关闭不落盘。
- **会话导出长图**（`control/execution-ui.js`）：零依赖方案——DOMParser 构建同款节点离屏测量高度 → SVG `foreignObject` → Image → canvas（宽 720，2x 或 1x 自适应，高度上限 12000）→ PNG blob 下载；三点菜单「导出会话长图」导出整会话（user + 助手回复文本，跳过工具细节），消息操作面板「导出长图」导出单条消息；另加「复制会话 Markdown」。
- **顶栏三点菜单固定屏幕右上角**（`control/execution-ui.js`、`control/execution.css`）：`openSidebarMenu(..., {pin:'top-right'})` + `.cx-project-menu.is-pinned`——位置用 `calc(14px / var(--cx-zoom,1))` 始终贴在屏幕右上角（不随页面缩放漂移，运行时改缩放原地不动）；字号与尺寸跟随页面缩放（视觉 15px 基准）；同时侧栏菜单项基础字号 12.5→14px、图标 15→17px。
- **测试与验证**：`npm test` 917 项 / 887 通过 / 30 跳过 / 0 失败；新增 ai-assist 8 项（微调指令映射与跳过上下文、followUpOutput / distillOutput 清洗、复盘 / 指南 / 建议 / 沉淀调用）、git issues 1 项、服务端路由 4 项（file/raw 字节与头部 / 越界 / 鉴权，commands + cursor save/delete 边界，retro / suggestions / distill / project/guide 路由与缓存，followUps 设置归一）、UI 接线 1 项（弹层与函数存在性、`is-pinned` 等样式）。Web 真机（隔离服务 + 本地 mock AI 网关，ego-browser 移动 390×844 视口）与 Android 模拟器 App（AVD cursor-bridge-api36 + Cursor Bridge 0.2.6 + tunnel-test + WebView CDP）双端 E2E 通过：建议 chips、微调菜单、复盘 / 项目指南 / 沉淀落盘、命令管理增删、文件引用 → 查看器 → 下载、Issue 列表 + 预填新会话、发图标注重上传、导出长图 PNG、followUps 开关联动、右上角菜单布局。App WebView 无下载监听（既有平台限制），长图 / 文件下载在模拟器上仅验证流程与 toast。`demo/`、官网文案与文档版本号更新至 0.3.90。

## 0.3.89（引擎 0.2.75 不变：远程控制批次 A 展示与交互 + 项目重命名 / 顶栏三点功能菜单 / 语音对话系统代理修复）

- **代码字号独立缩放**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：ui settings 新增 `codeFontSize`（80–160%、5% 步进、跨端同步 + 首屏 localStorage）；`--cx-code-scale` 只作用于代码块（回复代码块 `.cx-md-pre`、文件预览 `.cx-code-body`、`.cx-pre`、`.cx-diff`、终端输出、`.cx-shell-cmd`、`.cx-task-result`、JSON 表格及移动端字号覆盖），与整体字体 / 缩放叠加；设置弹窗新增「代码字号」滑块与说明，「恢复默认」一并重置。
- **Markdown 代码块语言识别与高亮**（`control/execution-ui.js`、`control/execution.css`）：围栏语言别名归一化后复用已有 `tokenizeCode` tokenizer 高亮（不改变复制文本）；无语言标注时按内容启发式推断（JSON / HTML / PHP / diff / SQL / Shell / 终端 / Python / JS / TS / CSS）；超过 20KB 跳过高亮；代码块右上角显示语言角标（`data-lang` 伪元素），普通文本保持纯文本降级。
- **提醒词自动高亮**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：ui settings 新增 `keywordHighlight`（`{enabled, keywords}`，默认开启 + 默认词表 error/failed/exception/warning/失败/报错/异常/警告，≤20 词 / 每词 ≤24 字，ASCII 大小写不敏感去重，空词表回退默认）；助手正文与思考中的命中词包 `<mark class="cx-kw">`（error 类红色、warning 类琥珀），行内代码 / 代码块与用户消息不提示；显示设置新增开关与词表编辑，修改后即时重建时间线并跨端同步；`apiJson` 错误兜底显示 `code`。
- **会话标签 / 颜色**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：`layout.sessionTags`（`{label ≤12 字, color}`，8 色预设色板，跨端同步）；长按会话的重命名弹层新增色板与标签输入（再次点击取消颜色、留空清除），侧栏会话行 / 活跃会话 / 首页快捷卡片显示色点胶囊并纳入渲染签名。
- **对话大纲**（`control/execution.html`、`control/execution-ui.js`、`control/execution.css`）：顶栏功能菜单「对话大纲」弹层列出每轮用户消息摘要 + 时间，点击跳转并高亮；分页窗口之外自动循环「加载更早」；移动端关闭浮层后等待历史回退的滚动恢复稳定再滚动，并解除粘底跟随防止轮询拉回底部。
- **回复重新生成**（`control/execution-ui.js`）：助手回合操作面板新增「重新生成回复」，复用同一用户消息（只读确认弹层）与现有 `POST /api/execution/message/edit` 链路重跑该回合（可选还原工作区文件）。
- **图片预览旋转 / 水平翻转**（`control/execution.html`、`control/execution-ui.js`、`control/execution.css`）：全屏图片查看器新增「旋转 90°」「水平翻转」按钮；90°/270° 时按对调后的舞台尺寸约束布局盒避免裁切、平移边界按视觉宽高计算；`scale` 置于 `rotate` 之前使翻转始终相对屏幕水平方向；切换图片或重开重置。
- **步骤耗时小补**（`control/execution-ui.js`）：调用耗时只在 >0 时显示（不再出现 0ms）；轮次耗时优先 `llm_calls`，缺失时用 `updatedAt - at` 兜底，两者皆无则不显示。
- **项目自定义名称 / 重命名**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`）：`layout.projectNames`（按项目 key 存，≤300 项、≤60 字，跨端同步）；项目菜单新增「重命名项目…」弹层（留空保存恢复默认名称）；侧栏项目行、首页 / 活跃会话卡片、历史会话页、顶栏面包屑、项目说明弹窗与注入文本统一使用自定义名称（不改实际路径）。
- **顶栏右上角收敛为三点功能菜单**（`control/execution.html`、`control/execution-ui.js`、`control/execution.css`）：移除顶栏分散的功能图标按钮，改为单个「⋯」按钮（`#topMoreOpen`），点击弹出「图标 + 功能名称」列表——设置 / 工作区 / 对话大纲 / 会话总结 / 语音对话（开启且可用时显示，通话中变为结束语音对话）/ 历史会话，按当前页面与状态动态显示；复用侧栏弹出菜单样式并支持图标与提示。
- **语音对话 502 修复**（`lib/system-proxy.js` 新建、`control/execution-voice.js`、`control/execution-server.js`）：执行服务进程未继承系统代理导致 DoH（cloudflare-dns.com）超时与直连 api.x.ai 被阻断。新增系统代理探测（环境变量 `HTTPS_PROXY`/`ALL_PROXY`/`HTTP_PROXY` → macOS `scutil --proxy` / Windows 注册表 Internet Settings），有代理时 xAI Realtime WebSocket 经 Bun WebSocket `proxy` 选项连接（域名由代理解析，保留 SNI 与 `xai-client-secret.*` 子协议）；无代理时 DoH 双端点（Cloudflare → Google）失败后回退域名直连；失败返回带代理提示的中文错误并写入执行服务日志 `voice call start failed`。
- **测试与验证**：`npm test` 903 项 / 873 通过 / 30 跳过 / 0 失败；新增代码字号 / 提醒词 / 会话标签 / 项目名称规范化、系统代理解析与语音代理路径单测；Web 真机（隔离服务 13591：代码字号、提醒词开关与词表、代码块语言识别与角标、标签、大纲跳转、重新生成、图片旋转/翻转、项目重命名、三点菜单）与 Android 模拟器 App（三点菜单、项目重命名、大纲跳转、图片旋转/翻转、重新生成、代码字号设置）双端验收；真实配置下语音对话经系统代理成功连接 xAI（2.6 秒建连）。`demo/` 同步，官网与文档版本号更新至 0.3.89。

## 0.3.88（引擎 0.2.75 不变：项目说明与约束注入、项目组拖动排序、新建会话选择服务端目录、侧栏层次优化 + 配套 Android App 0.2.6）

- **项目与项目组说明 / 约束**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：ui settings `layout` 扩展 `projectNotes`（按项目 key 即工作区绝对路径存，≤200 项、每项 500 字）与 `groups[].note` / `groups[].constraints`（各 ≤1000 字，空字段省略保持旧数据形状）；服务端 normalize 与前端 `normalizeProjectLayout` 同步支持，跨端同步沿用 `layout` 设置。侧栏项目行名称下显示一行项目说明、项目组行显示「说明 · 约束」摘要；**长按项目名称**或项目菜单「编辑项目说明…」、「编辑项目组（名称/说明/约束）…」/ 长按组名打开编辑弹窗（创建项目组时也可填写说明与约束）。
- **会话输入框注入项目说明**（`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：输入框工具栏新增「项目说明」按钮，同时「+」添加到消息面板新增「项目说明」项（会话详情与首页草稿均可用）；弹窗按项目组分节——当前会话所属项目组置顶（项目组说明与约束默认勾选、可一键全选本组项目、项目多选），其他项目组列后可选其项目说明（每组可全选）；确认后按分组小节式模板插入输入框：首行 `【相关项目说明】`，其后 `项目组：/ 说明：/ 约束：` 与 `项目：/ 路径：/ 说明：`（项目绝对路径 + 说明，多行说明保留原文），选中项目按列表顺序罗列。
- **新建会话选择服务端任意目录**（`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：新增 `GET /api/execution/dirs?path=`（位于既有 `/api` 鉴权与令牌校验之后；只列直接子目录、过滤隐藏目录、支持 `~` 与绝对路径、≤400 项截断；返回的路径保留用户看到的形状而不展开符号链接，从而与会话项目路径 / 项目组匹配保持一致；初始目录不存在时前端自动回退用户主目录）。新增「选择服务端目录」弹窗（上一级 / 主目录 / 路径输入回车跳转 / 目录列表 / 选择当前目录）；入口：首页草稿工作目录切换 pop 的「浏览服务端目录…」、新建会话弹窗工作区的「浏览」按钮。
- **左侧栏层次与把手**（`control/execution.css`）：项目组淡蓝区块 → 项目浅灰蓝标题块 → 会话透明缩进（不使用左侧强调竖条）三层结构，项目/项目组拖动把手加深加大常显可见；项目说明与项目组摘要单行省略并带完整文本提示。
- **项目组拖动排序**（`control/execution-ui.js`、`control/execution.css`）：项目组 summary 新增拖动把手，拖动时幽灵块 + 插入指示线，松手调整 `layout.groups` 顺序并跨端同步；组菜单新增「上移 / 下移」与「编辑项目组…」。
- **配套 Android App 0.2.6（独立仓库 `cursor-bridge-app`）**：默认设备冷启动实时探测（Overview，6 秒超时）——在线直接进入远程控制页首页、不在线停留设备列表；通知跳转目标与当前页面相同（同会话，或首页目标且当前就在首页）时不重新加载 WebView；编辑设备只改名称/平台/图标/默认设备时本地直接保存（沿用已保存的连接密钥 / Cookie / 认证方式，不再要求补填凭据）；扫码改为独立全屏「扫码添加」页面（相机预览全屏 + 顶部提示 + 底部取消扫码，返回键/取消只关闭扫码页回编辑页）。
- **测试与文档**：`test/execution.test.js` 新增 layout 新字段规范化、`listServerDirectories` 纯函数与 `GET /api/execution/dirs` 路由用例；全量 `npm test` 896 项 / 866 通过 / 30 跳过 / 0 失败；`demo/` 前端与官网版本同步（v0.3.88 / Cursor Bridge v0.2.6），`README.md`、`README.en.md`、`docs/capabilities.md`、`docs/project-layers.md`、`docs/remote-control.md`、`docs/geo.md`、推广文案版本号同步。

## 0.3.87（引擎 0.2.75 不变：修复「会话总结 → 在新会话中继续」新建会话无法启动）

- **根因**：会话总结弹层的「在新会话中继续」调用 `POST /api/execution/sessions/new` 时只传了 `{workspace, mode, text}`、**没有传 `modelId`**。新会话还没有 `requestedModel`，Agent Host 的 `sendUserMessage` 在缺省模型时会回退到它自己的官方默认模型（桥接不提供该模型），于是会话既不进入执行也不写入 `bridge.db`——接口仍返回 200，页面先显示「新建会话启动中…」，等待超时后变成「尚无执行记录」空态。
- **修复（前端）**：`continueFromSummary()` 按新建会话草稿相同的规则解析模型与参数——取当前 composer 已选模型（`state.composerModel`）→ 当前连接默认模型（`options.defaultModelId`）→ 首个可用模型；必要时按工作区重新 `loadOptions`；用 `buildModelParameters` 带上上下文 / 推理深度 / Fast 参数，并以当前模式调用 `sessions/new`（`{workspace, mode, modelId, parameters, text}`）；无可用模型时给出中文提示并恢复按钮。
- **修复（服务端兜底）**：`POST /api/execution/sessions/new` 在调用方未带 `modelId` 时，自动从 `control.options({workspace})` 取当前连接的默认模型（`defaultModelId` → 首个模型）并解析默认参数，避免任何调用方再触发 Agent Host 的官方默认模型回退（Agent Host 不可用时保持原行为）。
- **测试**：`test/execution.test.js` 新增「sessions/new 缺 modelId 回退到当前连接默认模型」用例（断言 `sendUserMessage` 收到回退的 `modelId` 与默认参数，并校验前端「在新会话中继续」请求体带 `modelId`/`parameters`）；全量 `npm test` 872 项 / 842 通过 / 30 跳过 / 0 失败；`demo/` 前端同步。

## 0.3.86（引擎 0.2.75 不变：远程控制页第一批 7 项功能——会话列表待处理提示 / AI 自动会话标题 / 快捷短语与置顶快捷按钮 / 消息引用回复 / 会话总结交接 / 收藏消息 + 桌面顶栏标题栏；侧栏返回图标最终样式）

- **会话列表待授权/待提问提示**（`control/execution-server.js`、`control/execution-ui.js`、`control/execution.css`）：新增轻量接口 `GET /api/execution/interactions/pending`（位于既有 `/api/execution/*` 鉴权与令牌校验之后）——对运行中主会话调用 `interactionsWatchFor()`（含子代理冒泡），按目标会话聚合 `{conversationId, approval, question}`，`interactionId` 去重、非法 kind / id 忽略（纯函数 `pendingInteractionSummary`，有单测）。前端新增独立轮询 `polling.pending`（可见 4 秒 / 后台 15 秒，随侧栏与 overview 一起暂停/恢复），写入 `state.pendingInteractions`；侧栏会话行、顶部活跃会话与首页快捷卡片显示「待授权 N」「待提问 N」徽标（`.cx-pending-chip`：待授权琥珀、待提问蓝，多类并存并排），待处理状态纳入 `renderSessions` / `renderActiveSessions` / `renderHomeSections` 渲染签名，处理完成或撤回后下一次轮询（或授权/回答提交成功后立即）自动消失。
- **AI 自动会话标题**（`lib/ai-assist.js`、`control/execution-server.js`）：`createAiAssist` 新增 `generateSessionTitle`（`max_tokens` 64、20 秒超时，`sessionTitleOutput` 取首行、去代码围栏/引号/「标题：」前缀/尾部标点、上限 24 字）；`setNewSessionTitle()` 先写截断标题，再 fire-and-forget 调 `scheduleAiSessionTitle()`——生成成功后 `control.setSessionTitle` 回写 Cursor 并把 AI 标题写入 ui settings `layout.sessionNames`（同时记录 `sessionOriginalTitles` 截断标题快照供「恢复默认」），`broadcastStreamSettings()` 推送后列表 / 活跃栏 / 面包屑即时更新；生成期间用户手动改名（`sessionNames[id]` 已存在）则放弃覆盖；Magpie 未连接或失败静默保留截断标题；`sessionTitleFromText` 先剥掉 `> ` 引用块前缀（引用回复不再让标题变成被引用内容）。
- **快捷短语 / 提示词模板 + 常用命令快捷按钮**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：ui settings 新增键 `promptTemplates`（`{id, name, text, pinned}`，最多 50 条、置顶最多 5 条、正文 2000 字、名称 40 字，跨端同步与迁移）；输入 `/` 菜单新增「快捷短语」分组（按名称/正文过滤，选中替换 `/` 词元为模板正文）、`+` 菜单新增「快捷短语」入口（`openSlashPicker('template')` 过滤）；置顶模板显示为输入框上方横向滚动 chip（`#composerQuickPhrases`），点一下插入当前输入框（普通 / 全屏输入均可）；设置弹窗新增「管理快捷短语」弹窗（列表、新建/编辑、置顶开关、上下移、删除确认，超限提示）。
- **消息引用回复**（`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：消息操作面板新增「引用回复」动作（再次点击取消当前引用），输入框上方与全屏输入底部显示引用条（`#composerQuote` / `#composerFullscreenQuote`，摘录 + ✕ 取消）；发送时先按原逻辑解析 `/` 命令与 skills，再把 `> 引用块`（逐行加 `> `）拼在用户正文之前（新建会话与 `/api/execution/message` 两条路径一致），发送成功 / 取消引用 / 切换会话时清空；引用块与消息内 `> ` 引用块均改为圆角卡片渲染（不使用左侧竖条）。
- **会话总结 / 交接**（`lib/ai-assist.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`）：新增 `POST /api/execution/sessions/summary`（`ai` 限流桶、可取消、`{conversation}` → `{ok, summary}`）：读取会话 trace，抽取 user / assistant 文本（跳过工具调用与思考，≤24K 字符、超长保留首尾），交给 Magpie 网关生成「目标 / 已完成 / 当前状态 / 下一步 / 关键文件」交接摘要（`generateConversationSummary`）；详情页顶栏新增「会话总结」按钮（`#sessionSummaryOpen`），弹层 `#sessionSummaryModal` 渲染摘要，支持重新生成、复制、「在新会话中继续」（用该会话工作区调用 `sessions/new`，把摘要 + 衔接语作为首条消息创建新会话并跳转）。
- **收藏消息（跨会话收藏夹）**（`control/execution-ui-settings.js`、`control/execution-ui.js`、`control/execution.html`）：ui settings 新增键 `favorites`（`{conversationId, stepId, kind, snippet, title, createdAt}`，最多 200 条、摘录 200 字、按会话 + 步骤去重、仅用户/助手文本消息）；消息操作面板新增「收藏消息 / 取消收藏」；设置弹窗新增「查看收藏夹」弹层（会话标题、摘录、时间、「我」标记与取消收藏），点击条目跳回原会话并高亮定位原消息（`.cx-step-flash`）。
- **桌面端顶栏标题栏**（`control/execution.html`、`control/execution.css`）：顶栏新增「远程控制」标题（`#topbarTitle`），仅在 ≥861px 宽度显示（首页填补空白、详情页与面包屑之间以竖线分隔）；手机端隐藏，原精简顶栏布局保持不变。
- **侧栏「返回设备列表」图标最终样式**（`control/execution-ui.js`、`control/execution.css`，与上一批并行改动合并）：`devicesBack` 改为 24 视窗大号左箭头（21px、深色），紧贴设置按钮左侧 6px（设备按钮吸收剩余空间、设置按钮取消 auto 外边距）；隐藏时设置按钮仍靠右。
- **测试与验证**：`npm test` 871 项 / 841 通过 / 30 跳过 / 0 失败；新增用例——`pendingInteractionSummary` 聚合/冒泡去重、待处理接口端点；`promptTemplates` / `favorites` 规范化 / 持久化 / 迁移；会话总结路由（transcript 抽取、空会话 409、鉴权）；AI 会话标题成功回写与用户抢改放弃；ai-assist 标题清洗 / 总结调用。Web 真机（隔离执行服务 + 真实 Magpie 网关）端到端验证：徽标出现与处理后消失、模板管理/置顶 chip/`/` 菜单/`+` 菜单插入、引用回复发送文本、真实 AI 摘要与「在新会话中继续」、AI 标题（生成「修复登录页按钮错位」并显示在列表）、收藏夹跳转高亮；Android 模拟器（API 36 + Cursor Bridge 0.2.5 + tunnel-test）验证首页/抽屉徽标、置顶 chip 插入、总结弹层、长按操作面板、引用条与引用发送。
- **文档与演示**：`docs/next-batch-features.md` 标注第一批实施进度；`docs/capabilities.md`、`docs/remote-control.md`、`docs/project-layers.md`、`README.md`、`demo/index.html` 版本号与能力说明同步；`demo/` 前端同步。

## 0.3.85（引擎 0.2.75 不变：实况通知 active 快照 + 配套 Android App 0.2.5；侧栏返回入口图标/样式修正）

- **实况通知数据**（`control/execution-server.js`）：`GET /api/execution/notifications` 新增 `active[]` 当前状态快照（不走游标）：运行中的主会话（`overviewSnapshot().data.active` → `readExecutionLiveState`）映射为 `{conversationId, conversationTitle, projectName, state(model|tool|waiting), label, model, tools[≤3], startedAt}`；`idle` 与读取失败按 `waiting` 兜底；按 `updatedAt` 倒序、上限 20 条；标题截 40 字；子代理不进快照；纯增量字段，旧 App 忽略。`test/execution-notify.test.js` 新增 `notificationActiveItem` 单测、端点 active 断言与 20 条上限用例。
- **配套 Android App 0.2.5（独立仓库 `cursor-bridge-app`）**：设置页「通知」组新增「实况通知」开关（默认关闭，`notifications.json` 加 `live` 字段，旧文件兼容默认 false）。任务运行中各设备一条静默常驻通知（渠道 `mygo.live` 低重要性、`setOngoing`、`setOnlyAlertOnce`）：标题「设备 · N 个任务运行中 [· M 个等待处理]」、正文「“最近会话” [等 N 个任务] · 状态（模型生成中 / 调用工具：X / 等待客户端响应）[· 待授权/待回答]」、状态栏胶囊文本（≤7 字：待授权 / 待回答 / N 个任务 / 运行中）；新 App 移动插件 `livenotify`（Kotlin）直调 `NotificationManager`：Android 16+ 以 `ProgressStyle` indeterminate、`setShortCriticalText`、`android.requestPromotedOngoing` extra 与 manifest `POST_PROMOTED_NOTIFICATIONS` 请求提升为 Live Update（未提升自动为普通常驻通知，`FLAG_PROMOTED_ONGOING` 仅返回值观察）。点击：单任务直达会话、多任务打开设备页（ID `cbn|<machine>|live|<conv 或 ->|live` 复用 `mygo.notification` 点击链路）；实况开启时轮询间隔 5 秒（否则 8 秒）；未开保活退后台暂停、回前台恢复；任务全部结束自动关闭并由四类事件通知接管；用户划掉后按运行/待处理集合变化解除抑制；开关关闭 / 删除设备 / 清除凭据即时关闭；旧桥接（无 `active` 字段）静默不显示并在设置页提示升级；与后台保活常驻通知分开显示。
- **壳模式侧栏「返回设备列表」入口修正**（`control/execution-ui.js`、`control/execution.css`）：图标重绘（左箭头 + 屏幕，矮底座、间距收紧），按钮样式与设置按钮统一（透明底无边框、窄屏 36px 卡片阴影），位置保持在设置按钮左侧；`demo/` 同步、`test/execution.test.js` 断言更新。
- **模拟器验收（Android 16 / API 36.0 arm64）**：开关默认关闭与落盘；`dumpsys notification` 可见 `flags=ONGOING_EVENT|ONLY_ALERT_ONCE`、`android.template=Notification$ProgressStyle`、`progressIndeterminate=true`、`shortCriticalText`、`requestPromotedOngoing=true`、渠道 `mygo.live` LOW；状态/待处理切换实时更新；单任务点击直达会话、多任务点击打开设备页；任务全部结束自动关闭（完成通知正常接管）；关闭开关立即消失；保活开→后台持续更新、保活关→后台停止更新且回前台立即恢复。`FLAG_PROMOTED_ONGOING` 未置位（API 36.0 无提升管线，预期）；实机状态栏胶囊需 Android 16 QPR1+ / ColorOS 16 真机验证。

## 0.3.84（引擎 0.2.75 不变：壳模式侧栏「返回设备列表」入口 + 配套 Android App）

- **壳模式侧栏返回入口**（`control/execution.html`、`control/execution-ui.js`、`control/execution.css`）：App 壳模式（`?shell=1`）下，左侧栏头部在设置按钮左侧新增「返回设备列表」图标按钮（`#shellDeviceList`，`devicesBack` 图标：返回箭头 + 屏幕；`aria-label`/`title`「返回设备列表」）。仅当宿主壳预置 `window.__bridgeShellOpenDeviceList()` 时显示（新版 App 在文档起始脚本注入），点击调用该函数由宿主直接关闭设备页回到设备列表；浏览器 / PWA / 旧版 App 没有该函数时按钮保持隐藏，默认行为与布局（设置按钮靠右）完全不变。
- **配套 Android App（独立仓库 `cursor-bridge-app` v0.2.4）**：设备页 PreloadScript 注入 `window.__bridgeShellOpenDeviceList()`（导航到同源哨兵路径 `/__bridge_shell__/device-list`），`OnWillNavigate` 识别并取消该导航后调用 `closeMachine()` 回设备列表；旧版页面不含按钮、新版页面在旧版 App 中自动隐藏。已在本机 Android 16 x86_64 模拟器端到端验证：侧栏按钮位于设置按钮左侧、真实触摸点击后 WebView 关闭回到设备列表，系统返回行为保持正常。
- **测试**：`test/execution.test.js` 新增侧栏入口标记 / 顺序 CSS（按钮在设置左侧、隐藏时设置按钮仍靠右）/ 壳模式显示与调用断言；`demo/` 前端同步。App 仓库新增 `internal/app/webview_test.go`（注入脚本与哨兵导航识别）。

## 0.3.83（引擎 0.2.75 不变：App 消息提醒通知 feed 接口 + 配套 Android App 0.2.2）

- **App 系统通知 feed**（`control/execution-server.js`、`control/execution.js`）：新增 `GET /api/execution/notifications?since=<毫秒游标>`（位于现有 `/api/execution/*` 会话 Cookie/连接密钥与页面令牌校验之后），供 Android App 前台轮询四类系统通知（任务完成 / 任务失败 / 工具授权审批 / 等待回答问答）：
  - `pending[]`：对 `overviewSnapshot().active` 的每个运行中主会话调用 `interactionsWatchFor()`（与页面 `/live` 同源，含子代理冒泡合并），按 `interactionId` 去重、目标归并到父会话；输出精简字段（审批 `operation/path/command/toolName/toolTitle/reason`，问答 `title/question/questionCount`，统一截断，空字段不输出）。
  - `events[]`：新增 `readFinishedRuns()`，按时间窗口 `updated_at_ms ∈ (since-1000ms, now-1500ms]` 读取 `runs`（仅 `completed/failed/error`，默认只取「会话最新 run 且无 running run」；旧库缺 `failure_*` 列自动降级），映射 `completed→done`、`failed/error→failed`，取消 / 停止不产生事件；只保留主会话（子代理会话不单独通知）；事件 `id=<runId>:<status>`、`failure` 摘要截断。
  - 游标与防漏：`cursor = now-1500ms`（刚结束的 run 先沉淀 1.5 秒再读取）；窗口左扩 1 秒由 App 按事件 id 去重；回看上限 12 小时、单次最多 50 条（倒序保留最新）；无 `since` 的首次请求只返回基线与当前 `pending`。
  - 排队续跑防护：候选 run 的会话若仍有 `listQueuedTurns` 排队轮次，暂缓产生事件并把游标回拨到该 run 之前，待队列清空、会话真正停下后再判定，避免队列续跑中途误报「任务完成」。
- **配套 Android App（独立仓库 `cursor-bridge-app` v0.2.2）**：四类系统通知与设置页通知类型管理（任务完成 / 任务失败 / 工具授权 / 等待回答全局开关，`notifications.json` 持久化，发送测试通知与权限失败提示）；审批 / 问答按「设备 + 类型 + 会话」聚合、处理完自动关闭、点击抑制；任务完成 / 失败按事件 id 去重；点击通知直达对应会话（`?shell=1&conversation=<会话ID>`，含冷启动与同设备 WebView 内导航）；仅 App 前台轮询、退后台不轮询、回前台补发期间完成的任务；设备列表「等待输入」数改由 feed `pending` 不同会话数统计；旧版桥接（404）静默降级为无通知。同批附带：设备列表拖动排序（「排序」模式，顺序存 `machines.json`）、设备图标（设备平台类型 macOS / Windows / Linux 默认徽标 + 自定义图片上传 / 恢复默认）；方案、实施记录与模拟器验收见 `docs/notifications-design.md`。
- **测试**：新增 `test/execution-notify.test.js`（4 个用例：状态映射与 `pending` 字段截断 / 子代理归并、`readFinishedRuns` 窗口边界 / 重叠 / latestOnly / 取消不发布 / 旧 schema 回退 / limit、通知接口基线与 `pending` 去重、按游标返回 done/failed 事件与排队延后 / 游标回拨 / 后续补发）；全量 859 项测试通过（829 通过 / 30 平台跳过 / 0 失败）。
- **文档**：新增 `docs/notifications-design.md`（产品方案、接口契约、实施记录与模拟器验收）；`docs/remote-control.md` 补充 Android App 系统通知 / 设备图标 / 设备排序说明；`docs/capabilities.md`、`docs/project-layers.md`、`docs/README.md` 同步。

## 0.3.82（引擎 0.2.75 不变：修复 Cursor 升级后 keepalive 阻断旧版 `grok-agents` 替换，导致「本地智能体不可用」）

- **根因（issue #74）**：Cursor 3.37+ 客户端发现 Agent Host daemon（`grok-agents`）构建与自身不一致时，会发 `ShutdownDaemon({only_if_no_other_client:true, requester_client_instance_id:<自己>})` 替换旧 daemon；daemon 侧 `resolveOtherClientShutdownRefusal` 把除 requester 外的所有打开的 surface channel 计为「其它客户端」而拒绝（`ShutdownDaemon(only_if_no_other_client=true) refused: otherOpenSurfaceChannels=1`，本机 `~/.grok/agent-host-daemon/daemon.log` 两次升级窗口均有实证）。远程控制服务的 `createAgentHostKeepalive` 常驻持有 `OpenAgentHostSurfaceChannel`（client id `magpie-execution-keepalive-*`），既挡住了客户端换掉旧 daemon 的请求，又压住旧 daemon 的 60 秒空闲退出——于是升级后界面提示「本地智能体不可用」、重启客户端无效，只有手动杀掉旧 `grok-agents` 才恢复。
- **修复**（`control/agent-host.js`）：keepalive 心跳（`onReady`）按 30 秒节流巡检 daemon 构建，仅当 daemon **严格旧于**当前应用时自愈：
  - 构建读取与比较（`readAgentHostDaemonBuild` / `readCursorAppBuild` / `compareAgentHostBuilds`）：读 socket 同目录 `daemon.json`（`cursorVersion` / `commit` / `buildDate`）与当前应用 `product.json`（`version` / `realCommit` / `date`）；与 Cursor 引擎同款规则——commit 优先（`realCommit` 优先，兼容 `commitLastCharacter` 末位改写后的 `commit`），否则 semver 版本，否则构建时间；同版本 / 更新 / 未知一律不动。
  - 自愈前校验（`planAgentHostDaemonReconcile`）：非 Windows、未设 `CURSOR_BRIDGE_AGENT_HOST_SOCKET` / `MOLTEN_GLASS_DAEMON_DIR`、`pid` 存活且 `pgrep -x grok-agents` 能确认、`hostname` 本机一致、`built` 非 false；任一不满足只跳过。
  - 替换流程（`reconcileAgentHostDaemonBuild`）：先发 `ShutdownDaemon({reason:'magpie-bridge: replace stale daemon after app update', onlyIfIdle:true, onlyIfNoRunningWork:true})`——**故意不带 `only_if_no_other_client`**（否则新客户端自己的 channel 也会让请求永远被拒），由 daemon 原子判定有无运行中任务/等待回答的会话；被拒则不动通道、冷却后重试；被接受后才释放自己的 keepalive 通道，等待旧进程退出（15s 上限后 `SIGTERM`，再 10s 仍未退则放弃下轮重试），随后用当前磁盘上 Cursor.app 自带 `daemon.cjs`（沿用桥接代理/CA 环境）拉起新版并重连；若期间已有其它客户端拉起同版本新 daemon 则直接复用不再拉起。
- **同一 issue 的第二个根因：桥接拉起的 daemon 被客户端判为「外国进程」**：Cursor 客户端只认可带 `AGENT_HOST_DAEMON_BUILD_IDENTITY` 的 daemon（app 启动 daemon 时注入，形如 `molten-glass:3.37.9:<commit>:rg:--conversation-state-layout:linear:--detached:…`）；桥接 `spawnAgentHostDaemon` 之前不注入，daemon 报 `1.0.0+start:<pid>`，app 引擎 `cvn()` 解析失败 → `ForeignDaemonError` → 「智能体主机不可用 / 本地智能体目前无法运行」（本机 `Cursor Agent Host.log` 每次客户端启动均复现；手动杀掉 daemon 后客户端约 4 秒自救拉起自己的 daemon 才恢复）。
  - `control/agent-host.js` 新增 `buildAgentHostDaemonIdentity`（复刻 app 引擎 `fvn`/`OLi` 的 molten-glass detached 契约：`version` + `realCommit` + `:rg`、contract 指纹、`--sandbox-helper:<path>` launcher extra；HTTP 兼容性从 Cursor settings 的 `cursor.general.disableHttp2` / `disableHttp1SSE` 读取，默认 http2，经 `protocolFromSettings`）、`rememberAgentHostDaemonIdentity`（keepalive 巡检时经 `GetDaemonInfo` 记住 app 自己启动的 daemon identity，缓存到 `<root>/data/agent-host-daemon-identity.json` 并按 version+commit 失效）与 `agentHostDaemonIdentityForSpawn`（缓存优先、模板兜底）；`spawnAgentHostDaemon` 注入 `AGENT_HOST_DAEMON_BUILD_IDENTITY`。
  - 测试（`test/agent-host.test.js`）新增 4 个用例（模板逐字节契约、Cursor settings 改 http1.1、无 rg/无 sandbox helper、缓存命中与失效、`remember` 只接受 app 身份、spawn 注入）；真机实测：杀掉客户端拉起的 daemon 后桥接 keepalive 2.5 秒内抢先拉起新 daemon（`XPC_SERVICE_NAME=local.magpie.cursor-bridge`），`GetDaemonInfo.buildIdentity` 与客户端自建 daemon 逐字节一致，Grok Build 窗口「智能体主机不可用」通知消失、客户端正常驱动 daemon（MCP 加载 / sign-in）。
- **测试**（`test/agent-host.test.js`）：新增 13 个用例——构建比较（realCommit / commitLastCharacter / semver / buildDate / unknown）、`product.json` 与 `daemon.json` 读取、reconcile 计划（一致 / 更旧 / 更新 / pid 不在运行列表 / 自定义目录 / Windows / hostname / 缺文件）、`reconcileAgentHostDaemonBuild`（ShutdownDaemon 参数断言：带 onlyIfIdle+onlyIfNoRunningWork、不带 onlyIfNoOtherClient；忙时拒绝不动；SIGTERM 兜底；超时放弃；复用其它客户端新 daemon；spawn 失败）以及 keepalive 集成（同版本不动作、更旧版本替换并重连、被拒不丢通道）。
- **实测**：隔离临时 HOME + 真实 Cursor 3.37.9 bundle daemon——(1) keepalive 通道打开时，客户端风格 `ShutdownDaemon(only_if_no_other_client=true)` 返回 `refusedOtherClient:true, otherOpenSurfaceChannels=1`（复现 issue）；(2) 把临时 `daemon.json` 改为 3.36.17 后，keepalive 自动关停旧 daemon（pid 变化）、以当前 bundle 拉起 3.37.9 并重连（`daemon.json` 恢复 3.37.9 / `7dd8d6c…ee92`）；本机真实 daemon（3.37.9）版本一致时 4 秒巡检无任何动作、pid 保持不变。

## 0.3.81（引擎 0.2.75 不变：远程控制首页「上次会话 / 活跃会话」快捷入口 + 可配置开关与数量 + 首页下拉刷新修复）

- **首页快捷入口**（`control/execution.html`、`control/execution-ui.js`、`control/execution.css`）：远程控制首页在欢迎标题下新增两个快捷区块——**上次会话**（全部主会话中 `updatedAt` 最新的一个）与**活跃会话**（运行中的会话 + 最近 24 小时内更新过的会话；运行中优先、其余按更新时间倒序，默认显示 3 条，可配置 1–10 条，超出点「更多」展开全部并可收起）；卡片显示标题、项目、状态与相对时间，点击直接进入会话，无数据或关闭开关时隐藏对应区块；首页停留时每 30 秒刷新相对时间，进入会话后再返回恢复默认折叠。
- **设置与跨设备同步**（`control/execution-ui.js`、`control/execution-ui-settings.js`）：设置弹窗新增「首页快捷入口」——分别开关「显示上次会话」「显示活跃会话」，以及「活跃会话显示数量」下拉（1–10 个，默认 3）；关闭活跃会话时数量下拉联动禁用；新增服务端设置键 `homeSections`（规范化钳制与迁移，随其他界面设置跨设备同步），「恢复默认」一并复位并回写。
- **首页下拉刷新修复**：首页快捷列表可滚动后，页面不在顶部时下滑原本会被误判为整页下拉并触发 200px 重载；现在首页/列表页仅在页面位于顶部时接管整页下拉，列表中途下滑恢复正常回滚；同时首页整页下拉阈值独立为 80px 轻滑（与左侧栏会话列表刷新一致），不再需要长距离拖动，详情页 56px 加载更早 / 200px 刷新逻辑保持不变。
- **文档与演示**：`docs/remote-control.md`、`docs/capabilities.md` 同步首页快捷入口与下拉手势说明；在线演示前端从 `control/` 同步（`demo/execution-ui.js`、`demo/execution.css`、`demo/app.html`），官网 `demo/index.html` 版本与能力列表更新至 0.3.81。
- **测试**（`test/execution.test.js`）：新增 `homeSections` 服务端规范化/持久化/迁移用例、首页快捷区块与设置控件断言、轻滑阈值与顶部判定断言。

## 0.3.80（引擎 0.2.75 不变：远程控制页 `?shell=1` 壳模式完善 + Cursor Bridge Android App 配套 / 官网 App 介绍 / 三项目关系文档）

- **远程控制页壳模式返回助手**（`control/execution-ui.js`、`test/execution.test.js`）：`?shell=1` 壳模式下新增 `window.__bridgeShellBack()`，供 Cursor Bridge Android App 等 WebView 宿主经 `Page.Eval` 询问——依次处理顶层弹窗 / 覆盖层 → 关闭侧栏抽屉 → 会话详情回列表；返回 `false` 表示已在首页且无浮层，由宿主接管（关闭设备页回设备列表）。覆盖层返回栈、首页守卫跳过与首页滑动退出禁用逻辑保持不变；不带 `shell=1` 的网页端 / 浏览器 / PWA 默认行为完全不变。
- **Android App 配套（独立仓库 `cursor-bridge-app` v0.1.0）**：基于 Mygo 的 Android 客户端——多设备管理 / 状态监控 / Keystore 凭据 / 默认设备，设备页全屏 WebView 加载 `/?shell=1`，免二次登录、语音输入、图片 / 文件上传与返回逐层处理；已发布 v0.1.0 APK / AAB。本插件 0.3.80+ 提供完整返回体验，旧版执行服务自动降级（首页第一下返回打开网页侧栏）。
- **官网新增 App 端介绍**（`demo/index.html`、`demo/assets/shot-app-page.png`、`demo/README.md`）：新增「Android App：Cursor Bridge」区块——多设备管理 / 凭据安全 / 状态监控 / 全屏远程控制 / 返回键与壳模式 / 沉浸式界面、App 真机截图、下载与源码链接、使用前提与版本要求；顶部导航、快速上手与文档入口同步，页面版本更新为 v0.3.80。
- **文档**：新增 `docs/project-layers.md`（桥接层 / 引擎层 / App 端三个项目的关系、职责边界、总体关系图、版本配对与发布关系、凭据边界与联调方式）；README 新增「三个项目：桥接层 · 引擎层 · App 端」总览与 Android App 入口；`docs/remote-control.md` 新增 Android App 使用说明；`docs/README.md` 与 `docs/capabilities.md` 同步。此前入库的 `docs/next-batch-features.md` 调研与 `magpie-plugin-usage` 仓库技能一并随本版发布。
- **测试**：`test/execution.test.js` 增加 `window.__bridgeShellBack` 相关断言；壳模式与远程控制相关用例通过。

## 0.3.79（引擎 0.2.75 不变：远程控制 AI 辅助——输入框「优化提示词」、提交信息「生成提交信息」、Alma 默认提示词与控制台自定义提示词）

- **远程控制页「优化提示词」**（`control/execution.html`、`control/execution-ui.js`、`control/execution.css`、`control/execution-server.js`）：输入框上方工具栏（模型信息 chips 之后、收起按钮之前）与全屏输入底部新增 ✨ 按钮；点击调用 `POST /api/execution/prompt/optimize` 重写当前草稿（草稿作为 user 消息，系统提示词取内置默认或控制台自定义；上限 24,000 字符、超时 45 秒），进行中变为旋转环且再次点击取消（`AbortController`，客户端断开即中止上游），完成后写回输入框（同步高度、关闭 `/` `@` 菜单、光标到末尾）并保留一次「撤销优化」；手动编辑清除撤销；请求期间用户改过文本则丢弃结果不覆盖（Alma 同款）；失败居中 toast，不新增页内提示条。默认系统提示词取自 Alma `PROMPT_OPTIMIZE_BASE_INSTRUCTIONS` + `PROMPT_OPTIMIZE_HERDR_SUFFIX`（最小适配：去掉 Alma 专用 `@[label](alma://...)` 一行，保留 `@`/`/` 标记与编码场景语境）；优化器重写草稿前会读取服务端按会话构建的 `<workspace_context>`（`lib/ai-context.js`）：当前工作区现状（路径、分支、未提交/已暂存/冲突文件清单、近期提交、顶层目录布局）与规则——全局 User Rules（`~/.grok/AGENTS.md`、`~/.grok/CLAUDE.md`、`~/.claude/CLAUDE.md`、`~/.grok/rules`、`~/.claude/rules`、`~/.cursor/rules` 与 `~/.grok/config.toml` 的 `extra_rule_dirs`）及项目 Cursor Rules（`AGENTS.md`/`CLAUDE.md`/`.cursorrules`（含完整业务模块清单）与 `.cursor/rules`、`.grok/rules`、`.claude/rules` 索引 + 按草稿关键词选取的相关规则正文，内容去重并按预算截断），系统提示词要求据此对齐规范并在有用时引用具体规则文件/分层/路径，但不得把规则原文抄进优化结果；默认提示词同时要求实现/改需求类草稿按工程简报重写：一行目标 + 分点「对标与参考」（优先对标系统已有最佳实践，点名可参考的模块/功能/规则文件，必要时要求助手先定位最接近的现有实现再动手）、「功能点」、「需求范围」（范围内外与约束），简单问题保持简短；`POST /api/execution/prompt/optimize` 支持可选 `conversation`（前端自动携带当前会话，首页草稿映射到该工作区的会话）用于定位工作区，无会话或无工作区时退化为无上下文优化；输出清洗移植 Alma `promptOptimizeOutput`（去外层代码围栏/成对引号，空结果回退原文）。
- **远程控制页「生成提交信息」**（`control/execution-git.js`、`control/execution-server.js`、`control/execution-ui.js`）：源代码控制底部提交信息框与全屏提交信息底部新增 ✨ 按钮（存在未提交更改时即可用，无暂存也可先生成或编辑，暂存后直接提交；无更改或冲突时禁用）；点击调用 `POST /api/execution/git/commit-message`，服务端优先通过新增 `git.stagedDiff` 读取 `git diff --cached`（限定当前工作区前缀，≤8,000 字符截断并附 `... (diff truncated)`），无暂存时通过新增 `git.changesDiff` 回退到全部未提交更改（已跟踪 diff + 未跟踪文件清单与前 6 个文件的预览片段，同样限前缀与 8,000 字符），按 Alma 的 Conventional Commits 简体中文提示词生成提交信息并填入草稿（默认提示词要求符合输入框规范：第一行 `<type>(scope): 标题`，空一行后用 2–5 条 `- ` 要点写正文，简单改动可省略正文；不得输出引号/代码围栏/解释）（保存草稿、同步输入框/全屏/高度），支持取消、一次撤销与「请求期间编辑/提交则不覆盖」；无任何更改返回 409 `nothing_staged`（附最新 status）；失败居中 toast。修复无暂存文件时提交信息框、全屏输入与 ✨ 按钮全部禁用导致「点击没反应」的问题。
- **模型调用与边界**（`lib/ai-assist.js` 新建）：`createAiAssist` 读取 `connection.json`（`chooseConnection` + 本机 HTTP 网关校验），以 `Authorization: Bearer <key>` 调用 Magpie 网关 `POST /chat/completions`（`model` 跟随 Magpie → Agents 当前连接模型，`stream:false`，超时 45 秒 / 60 秒，Token 上限 4096 / 1024）；未连接、未选模型、网关不可达、HTTP 非 2xx、空响应均有中文错误与错误码，日志只记字符数/耗时/状态、不记提示词与 diff。两项新接口位于现有 `/api/*` 鉴权之后，使用独立 `ai` 限流桶（默认 20 次/分钟）；不改引擎、不加依赖。
- **默认提示词与自定义**（`lib/bridge-settings.js`、`control/server.js`、`control/ui.html`、`control/ui.js`）：`bridge-settings.json` 新增 `aiAssist: {promptOptimize, commitMessage}`（各 ≤16,000 字符，空串 = 内置默认，便于后续升级默认提示词自动生效）；控制台新增「AI 辅助提示词」折叠卡片（复用 Agent Review 卡片样式）：默认展示内置提示词、整段修改保存后覆盖、「恢复默认提示词」还原并保存回默认；`GET /api/settings` 与 `/api/status` 的 `settings.promptDefaults` 下发内置文本（前端不重复维护）。Alma 为 MIT，已在 `THIRD_PARTY_NOTICES.md` 注明归属。
- **工作区面板「未找到会话工作区」修复**（`control/execution-server.js`）：新增统一的服务端工作区解析 `resolveConversationWorkspace`（仅用服务端可信来源，仍不接受客户端路径）：先查 `bridge.db` 用户提示词的 `Workspace Path:`，再查 fork 预览记录（`execution-forks.json`，含父链回溯），最后对 pending / 未落库会话查询 Agent Host `sessionState.workspace`（30 秒正缓存）。修复首页/详情打开工作区时选中未落库 fork 预览会话（或尚未写入数据库的新会话）导致 git 状态、文件树、文件预览与工作区文件接口返回 404「未找到会话工作区」；`/api/execution/file`、`/api/execution/workspace-files` 与语音工作区解析复用同一函数。
- **一键清空输入**（`control/execution.html`、`control/execution-ui.js`、`control/execution.css`）：会话输入框（主输入框工具栏模型信息之后 / 全屏输入底部）与提交信息框（源代码控制底部 / 全屏提交信息）在有内容时显示 × 清空按钮；点击清空文本并复位高度、聚焦输入框，同时取消进行中的优化/生成请求、清除撤销态（不删除附件）；空内容时隐藏，只读/冲突或操作进行中时禁用。`cx-clear-btn` 悬停为红色提示。
- **测试与文档**：新增 `test/ai-assist.test.js`（默认提示词/清洗/截断/连接与错误处理/超时与取消），扩展 `execution-git`（`stagedDiff`：未暂存排除、前缀范围、截断、unborn 仓库）、`execution`（两条路由的自定义提示词透传、409/400/415/403、独立 ai 限流桶、远程页控件静态断言）、`bridge-settings` / `control`（`aiAssist` 归一化、保存/读取与 `promptDefaults` 下发）；同步 `docs/remote-control.md`、`docs/console.md`、`docs/capabilities.md`。

## 0.3.78（引擎 0.2.75 不变：远程控制在线演示静态站、文档与截图全面更新、控制台远程控制卡片新增「在线体验」入口）

- **远程控制在线演示（`demo/`，GitHub Pages：<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/>）**：复用真实远程控制页前端（`control/execution.html` / `execution.css` / `execution-ui.js` 原样拷贝），在浏览器内加一层 Mock 请求层（`demo/demo/mock.js` 拦截全部 `/api/execution/*` 与 SSE）和演示数据世界（`demo/demo/data.js`、`conversations.js`），纯静态、不连接任何服务器、无真实用户数据。覆盖 16 个业务场景入口（运行中实时执行 / 等待提问 AskQuestion / 等待工具授权 / 消息队列与待办 / 子代理会话 / 已完成子代理树 / 图片消息 / 失败会话 / 工作区源代码控制 / 文件树与预览 / 历史会话 / 长会话加载更早 / MySQL 报表 MCP / 语音记录 / 首页新建会话 / 登录页），完整交互状态机（发送消息后模拟一轮 Agent 执行、停止、AskQuestion 作答、授权允许/拒绝、队列编辑/立即发送/重排/删除、新建会话、重命名、删除、fork、Git 暂存/提交/推送/分支切换、显示设置、三种登录模式 + 恢复码）；移动端优先（演示条吸顶、侧栏抽屉、底部输入岛），桌面端双栏；`demo/index.html` 为演示首页（亮点、截图、场景直达、凭据提示、GitHub 链接），顶部「在线演示」控制条可随时切换场景。`.github/workflows/pages.yml` 在 `master` 更新 `demo/` 时自动发布 GitHub Pages（`build_type: workflow`），仓库 homepage 指向该在线演示（官网）地址；`demo/sync-from-control.sh` 用于同步真实前端到演示站。
- **控制台远程控制卡片新增「在线体验」入口**（`control/ui.html`、`control/ui.js`、`control/server.js`）：卡片标题栏新增「在线体验」按钮，调用 `POST /api/open {target:'demo'}` 在浏览器打开在线演示地址（`/api/open` 白名单新增固定 `demo` 目标，与 `docs-remote` / `release` 同风格）。
- **控制台顶栏右上角新增「官网」按钮**（`control/ui.html`、`control/ui.css`、`control/ui.js`）：品牌渐变实心样式（区别于其余 ghost 按钮），点击经 `/api/open {target:'demo'}` 在系统浏览器打开官网 / 在线演示（GitHub Pages）；`package.json` 的 `homepage` 与 GitHub 仓库 homepage 同步指向该地址。
- **演示首页改为官网式着陆页**（`demo/index.html`）：项目总览（参考 README 的「它解决什么问题 / 不修改安装包等边界」）、工作原理（架构图 + 6 步请求链路）、核心能力、怎么搭配 Magpie 使用（6 步配置流程 + 安装地址 + CLI + 控制台截图）、手机远程控制亮点（含场景直达 / 截图 / 功能全景）、快速上手与文档导航，顶栏 / Hero / 页脚均带项目 GitHub 链接。
- **文档与截图全面更新（全部使用演示数据重截，零隐私）**：`README.md`「手机远程控制（Beta）」改写为亮点章节（在线体验、亮点列表、四步上手、8 张新截图）；`docs/remote-control.md` 新增「0. 亮点与在线体验」（能力矩阵 + 12 张新截图）并替换登录遮罩 / 手机详情 / 列表旧图；`docs/README.md` 索引新增在线体验行；截图经 ego 浏览器从演示站重截——执行页 19 张（`docs/images/remote-control/execution-mobile-*.png` / `execution-desktop-*.png` / 登录三种模式）与控制台 9 张（`console-overview/models/diagnostics.png`、`remote-control/console-remote-card/totp-dialog/totp-recovery/docs-dialog.png`，以 `CURSOR_BRIDGE_HOME` 隔离的演示控制台 + 假 supervisor/引擎/health 桩生成，主机名 / 局域网 IP 均为演示值）。
- **测试与验证**：`node --test test/control.test.js` 61 项全部通过；本地 8765 静态服务与线上 GitHub Pages 均用 ego 浏览器实测：`app.html` 场景加载、发消息模拟执行、停止、AskQuestion 作答、两次工具授权、Git 暂存→提交→推送、历史会话、语音记录、登录遮罩一键登录均正常，控制台 0 页面错误。
- 版本号升至 0.3.78（引擎 0.2.75 不变，引擎资产仍指向 v0.3.76）。

## 0.3.77（引擎 0.2.75 不变：issue #52 停用/移除插件后模型列表残留与官方模型不可用——断开时清理 Cursor Agent Host 守护进程、执行服务与隧道随连接启停）

- **修复（issue #52 最新回复 WindFree-spec：Magpie 停用/移除插件后重启 Cursor 仍残留 Magpie 模型列表、Cursor 自带套餐 GPT 模型报错找不到模型）**：
  - **根因**：Cursor 3.34+ 的模型目录由常驻的 Agent Host 守护进程（`grok-agents`）提供——目录在内存中缓存，刷新失败时保留旧列表（`daemon.cjs` 的 `createAvailableModelsCatalog`，本机 3.37.7 `daemon.log` 可见 `keeping the Ns-old model list`）；其代理由 IDE 推送的 `http.proxy` 优先，为空时**回退到守护进程自身环境变量 `HTTPS_PROXY`**；Windows 上守护进程继承从桥接 VBS 启动器启动的 Cursor 环境（`agent-env.cmd` 的死代理），且进程跨 Cursor 重启存活（`--detached`，无客户端且无运行中回合 60 秒才 idle 退出）。0.3.9 的清理只覆盖了 `settings.json` / `agent-env.cmd` / 开始菜单快捷方式，没有覆盖 daemon 进程层：插件停用/移除后旧 daemon 仍带着死代理 → 重启 Cursor 复用同一 daemon → 模型目录刷新失败保留缓存（Magpie 列表），官方模型请求失败。另有两处插件侧缺陷加重该链路：`control/agent-host.js` 的 `bridgeProxyFromRoot()` 在断开后仍从 `status.lastProxy` 取到已死端口并注入新 daemon；`lib/execution-service.js` 的执行服务及 Cloudflare 隧道只由 `bridge-settings` 的 `executionService`/`executionTunnel` 决定，与连接状态解耦，`control/execution-server.js` 的 Agent Host keepalive 持续打开 surface channel 让旧 daemon 永不 idle 退出。
  - **断开清理守护进程（`lib/cursor-agent.js`、`bridge.js`、`control/server.js`、`install.js`）**：新增 `reapStaleAgentHostDaemon` / `windowsDaemonInventory` / `processStartTimeMs` / `parseElapsedSeconds` / `daemonEnvProxy` / `agentHostDaemonSnapshot`。supervisor 断开持续 20 秒后开始清理（短暂的桥接重启/升级不触发，避免重启时误杀 daemon 触发 Cursor 重启），此后断开期间每 5 秒复查直到旧 Cursor 退出；控制台「停止」与 `setup.command uninstall` 也会立即清理一次；`status.json` 记录 `disconnectedAt`、`daemon-reap.json` 记录 `oldCursorSeenAt`，supervisor 重启后从 `status.json` 恢复断开时刻。POSIX：读 daemon 环境（Linux `/proc`、macOS `pgrep -fl`），`HTTPS_PROXY` 仍指向桥接代理才结束；读不到环境时按启动时间兜底（启动早于断开时刻即结束）。Windows：无法免提权读环境，按时间规则——存在启动早于断开时刻的 Cursor 主进程时结束所有 daemon，旧 Cursor 全部退出后只结束启动时间早于其最后存活时刻的孤儿 daemon，新 Cursor 拉起的干净 daemon 不动。隔离根（测试/便携副本）不触碰真实 daemon。
  - **lastProxy 不再注入（`control/agent-host.js`）**：`bridgeProxyFromRoot` 只在 `status.state` 为 `connected`/`standby` 且 `status.proxy` 存在时返回代理，断开后不再把 `lastProxy` 交给 `spawnAgentHostDaemon`。
  - **执行服务与隧道随连接启停（`lib/supervisor.js`、`lib/execution-service.js`、`lib/execution-tunnel.js`、`bridge.js`）**：supervisor 每轮把 `active: engineAlive()` 传给 `reconcileExecutionService` / `reconcileExecutionTunnel`；断开（无引擎）时执行服务与 Cloudflare 隧道停掉并释放 Agent Host 保活，`bridge-settings` 中 `executionService`/`executionTunnel` 的开启意图保留，重连后自动恢复。
  - **诊断与 FAQ（`control/diagnostics.js`、`control/server.js`、`docs/faq.md`）**：诊断包 `injection.agentHostDaemon`（守护进程数量/pid、是否仍带桥接代理）与 `stale-agent-daemon` 提示；更新 issue #52 相关 FAQ 条目；「强制重置」状态清单加入 `daemon-reap.json`。
- **测试与验证**：`node --test test/*.test.js` 817 项 787 通过 / 30 Windows 跳过 / 0 失败（新增 12 项：POSIX/Windows 清理规则与 20 秒宽限、进程启动时间解析、PowerShell 清单解析、`agentHostDaemonSnapshot`、`bridgeProxyFromRoot` 断开态不注入、执行服务/隧道 active 启停、诊断提示、supervisor active 透传）。本机 macOS + Cursor 3.37.7 真机验证：`bash setup.command` 重装/重启桥接（升级间隙）期间 `grok-agents` daemon 保持原 pid 未被清理（20 秒宽限生效）；将 `connection.json` 清空模拟 Magpie 断开后 4 秒时 daemon 仍存活、执行服务与隧道已停，20 秒后 supervisor 日志 `ended stale grok-agents daemon after disconnect (pid=…, 5955)` 旧 daemon 结束（断开期间 Cursor 立即重拉、仍带旧代理环境的 daemon 每 5 秒继续清理）；恢复 `connection.json` 后桥接、执行服务与隧道自动恢复（`desired=on`、running），新 daemon 不再被清理。
- 版本号升至 0.3.77（引擎 0.2.75 不变，引擎资产仍指向 v0.3.76）。

## 0.3.76（引擎 0.2.75：Task 子代理可选全部模型（issue #72）、远程页源代码控制对齐 Orca 移动端、fork 内容恢复与删除父会话保护、全局遮罩 loading + 居中 toast）

- **引擎 0.2.75（issue #72：子代理功能优化）**：Task 工具描述改为动态列出桥接模型目录——`{{SUBAGENT_MODEL_OPTIONS}}` 占位符由 `prompt_spec` 按 `store.models()`（`model_hash` 作 slug、显示名、`model_id`/`model_aliases` 作别名）与插件 `configured_models()` 渲染 `- inherit` 与 `- <slug> (<显示名>)`，主对话可要求子代理使用任意已接入模型（如 Opus/Sonnet），不再写死官方 5 个 slug；Task `model` 显式参数优先并经目录归一（slug / 别名如 `group/sonnet` / 唯一显示名如 `Sonnet`，未命中透传），控制台 Task Models 设置仅作缺省并按 `subagent_type` 匹配（`general-purpose` == `generalPurpose`；`Disabled` 只拒绝对应类型，仅 `generalPurpose` 被禁用时移除 Task 工具）；`SubagentModelOption` 与 `ConversationDependencies.plugins` 注入接入。验证：引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（586 passed / 0 failed / 7 ignored）；真机 Task 显式指定 Sonnet 运行成功（引擎日志 `resolved run model model_id=4335169a0544c1c2 ... subagent=true`，子代理回答正常）。五平台引擎由 `engine-0.2.75` 重建。
- **fork 会话内容恢复与删除父会话保护**（`control/agent-host.js`、`control/execution.js`、`control/execution-server.js`、`control/execution-ui.js`）：
  - **根因与机制**：实测 Agent Host 的 `ForkSession` 会把历史 blob（9 个 piece）复制进 fork 自己的 `sessions/<forkId>/session.sqlite`（独立 root blob），删除父会话只删父会话的 host storage，fork 仍可正常打开；引用只存在于插件预览层——`readForkPreviewTrace` 从父会话 `bridge.db` trace 裁剪预览，父会话在 `bridge.db` 被删后预览为空，页面显示「尚无执行记录」。
  - **修复**：`agent-host.js` 新增 `sessionMessages({sessionId})`（`AttachSession` 的 `conversationState.rootPromptMessagesJson` blobId → `GetSessionBlobs` 批量取回 JSON 消息，≤32 个/次、32MB 上限）；`execution.js` 新增 `traceFromAgentHostMessages`（跳过 system 与 `request-context:` 注入，解析 `<timestamp>` / `<user_query>`，assistant `reasoning` / `text` / `tool-call` 与 tool `tool-result` 按 `toolCallId` 合并为 steps/calls，fields 对齐 `normalizeFields`，轮次详情可用）；`readForkPreviewTrace` 父会话 trace 可用时仍用裁剪预览（保留模型/耗时），否则用 fork 自己在 Agent Host 的历史拷贝兜底（含旧 fork、父已删）；fork 记录持久化 `workspace` 并从 Agent Host `sessionState` 回填旧记录，父删后按 fork 工作区归属项目。
  - **删除保护**：`POST /api/execution/sessions/delete` 先查 `execution-forks.json` 中的子 fork；存在且未带 `acknowledgeForks: true` 返回 `409 {code:'fork_children', forks:[{id,title}]}` 且不删除任何数据；前端弹窗切为二次确认（列出分支名，说明删除父会话不会删除分支、分支保留自己的历史内容），再确认才删除；删除范围只含父会话 + subagent，不连带删除 fork；成功响应带 `forkChildren` 并提示「N 个分支会话已保留」。
- **远程控制页「源代码控制」对齐 Orca 移动端**（`control/execution-git.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.css`、`control/execution.html`）：顶栏标题改为「源代码控制」+ 分支副标题 + 「···」操作菜单（已发布分支：推送 / 获取 / 拉取 / 快进 / 同步 / 从 <base> 变基 / 切换分支 / 打开提交记录 / 刷新源代码控制 / 强制推送（仅强制推送为红色危险项）；未发布分支：推送 + 发布分支 + 获取 等）；后端新增 `fast-forward`（`pull --ff-only`）、`rebase`（`baseRef`）、`force-push`（`--force-with-lease`）与 `branch-compare` 接口，diff 支持 `scope=branch` + `base`（merge-base 对比）；视图含 更改/PR 分段、分支状态行（已是最新/未发布/变基冲突数、↑ahead ↓behind）、`N 个提交` 行、冲突/未提交/已暂存分区与「全部暂存/全部取消暂存」、Orca 风格文件行（状态字母配色、名称/目录/原路径、+/- 统计、暂存/取消暂存按钮、左滑露出「放弃」）、`此分支上 N`（对比 base 已提交变更）与提交记录/详情；底部「下一步」操作条（全部暂存 / 提交信息输入 + 提交 N 个文件 / 发布分支 / 推送/拉取/同步）。
- **操作反馈改为全局遮罩 loading + 居中 toast**（`control/execution.html`、`control/execution.css`、`control/execution-ui.js`）：移除页面内嵌提示条 `#wsNotice` / `.cx-ws-notice` / `setWsNotice`；新增 `#globalBusy` 全屏遮罩（半透明模糊 + 居中卡片 spinner + 文案，z-index 160）与 `WS_BUSY_LABELS`：获取/推送/发布分支/拉取/快进/同步/变基/强制推送/切换分支/提交/刷新点击后立即显示「正在获取…」等遮罩，结束先隐藏遮罩再 `showCenterTip` 居中 toast 显示结果（错误为红色错误 toast）；暂存/取消暂存等毫秒级操作不弹遮罩，错误一律 toast；新增 `wsRunRefresh`。
- **测试与验证**：`node --test test/*.test.js` 805 项 775 通过 / 30 Windows 跳过 / 0 失败（新增 `traceFromAgentHostMessages`、`agent-host sessionMessages`、删除 409 `fork_children` 与父删后 fork trace 内容、Orca 源代码控制静态断言、遮罩/toast 断言）；本机真机：两个父已删的 fork（测试测试哈哈(copy)、测试测试哈哈哈(copy)）恢复内容显示，无确认删除父会话返回 409 且父会话仍在，UI 二次确认流程通过，源代码控制「获取」显示遮罩与「已获取」toast；引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（586 passed / 0 failed / 7 ignored）；五平台引擎由 `engine-0.2.75` 重建。
- 版本号升至 0.3.76（引擎 0.2.75，五平台引擎资产随 v0.3.76 发布）。

## 0.3.75（引擎 0.2.74 不变：远程会话同步进 Cursor IDE 历史、左侧栏进入的会话返回回抽屉、首屏/加载/抽屉动效）

- **远程新建 / fork 的会话同步进 Cursor IDE Chat History，并可点开查看历史对话**（新增 `control/cursor-ide-sync.js`，`control/agent-host.js`、`control/execution-server.js`、`control/sqlite-worker.js`）：根因是 IDE 的 Chat History 读 `state.vscdb` 的 `composerHeaders` + `cursorDiskKV` 的 `composerData:<id>` + `bubbleId:<id>:<bubbleId>`，而远程控制页新建 / fork 的会话只存在于 Agent Host（Agents Window 实时读 ListSessions 所以能看到）。`agent-host.js` 新增 connect+proto 的 `AttachSession` 读取 `sessionConversationState`（拿到与 IDE 完全一致的 `~base64(ConversationStateStructure)`）；`cursor-ide-sync.js` 从 Agent Host 会话 sqlite（复制主库 + WAL 才能读到新消息）解析 root prompt 消息，取 `<user_query>` 用户文本、`reasoning` 思考与 `text` 最终回答，克隆本机 Cursor 已有真实会话的模板生成 human / thinking / text 气泡与 headers，写入 `composerHeaders`、`composerData`（**必须 inline 格式**：无 `headerLog`、headers 内联进 `fullConversationHeadersOnly`；手写 chunked `headerLog` 会被 IDE Reload 归零导致对话空白）与 `bubbleId:` 行；bubble id 用 `deterministicUuid`（重同步原地覆盖），注册表 `cursor-ide-sync.json` 记录已镜像会话，Cursor 原生会话永不触碰，用户从 IDE 删除则标记 suppressed 不复活，`workspaceId` 按 `workspaceStorage/*/workspace.json` 匹配。接入点：`sessions/new`、语音新建、`sessions/fork` 成功后 `schedule`（0/2.5/8/20/45s 重试直到出现最终回答）；每 25s `sweep` 回填与更新（overview allProjects；无状态 / 无模板会话 30 分钟冷却，避免阻塞队列）；`sessions/title` 改名同步、`sessions/delete` 同步删除镜像；`sqlite-worker.js` 的语句拆分改为引号感知 `splitSqlStatements`（Windows Bun 路径下 JSON 里的分号不再被切坏）。IDE 不会实时刷新，需 Reload Window / 重启 Cursor 才出现新行与更新后的对话。
- **左侧栏进入的会话，返回时回到左侧栏（「从哪进就从哪返」）**（`control/execution-ui.js`）：`selectConversation` 记录进入来源 `state.detailOrigin = 'drawer'`（进入详情前抽屉是打开的）；`showHomeInternal` 完成后 `openSidebarDrawer()` 重新打开抽屉（顶部返回按钮与系统返回手势均生效）；`openHome` / `startNewSessionDraft` 清空来源避免误触发；手机详情页返回按钮 title 改为「返回上一页」。
- **首屏 / 加载 / 抽屉动效重做**（`control/execution-ui.js`、`control/execution.css`、`control/execution.html`）：`<main data-booting="1">` 首屏启动动效——顶部滑光加载条（`cx-boot-bar`）+ Logo 弹入与呼吸光环（`cx-home-logo-pop` + `cx-logo-breathe`）+ 标题下 shimmer 占位，首次 `render` 或进入登录门时 `finishBootLoading()` 收尾；首页 hero / 标题 / 输入栏入场动画（每次回首页重放）与手机端 `cx-pane-in-left`；左侧栏骨架屏重做（头像 + 两行行卡、`cx-shimmer` 扫光、`cx-skeleton-in` 错峰，详情加载骨架复用），首次列表数据到达后项目块依次入场（`.cx-list-enter`，仅播一次）；抽屉关闭退场动画——`closeSidebarDrawer` 清 `data-drawer`（状态即时生效）同时挂 `.cx-drawer-out` 240ms 滑出（打开 `cx-drawer-in` 缓动更弹），覆盖点会话 / 抽屉内新建会话回首页 / Esc / 系统返回所有关闭路径。
- **测试与验证**：`node --test test/*.test.js` 799 项 769 通过 / 30 Windows 跳过 / 0 失败（新增 `test/cursor-ide-sync.test.js` 16 项；`test/execution.test.js` 增补返回来源、抽屉退场与加载动效静态断言）。本机真机（ego 手机视口 390×844）：抽屉点会话 → 返回 / 系统返回重新打开抽屉；慢网验证 `data-booting` 滑光条 / Logo 双动画 / 骨架 shimmer 与列表入场；抽屉滑出 `cx-drawer-out`；远程新建与 fork 会话同步进 IDE Chat History 并点开可见历史（新建、fork `(copy)`、自动回填 19 个旧会话）。
- 版本号升至 0.3.75（引擎 0.2.74 不变，引擎资产仍指向 v0.3.71）。

## 0.3.74（引擎 0.2.74 不变：Agent Host 认证自愈、僵尸运行会话清理与强制终止/删除、fork 命名与列表复制、首页默认选项跟随会话、左侧栏下拉刷新）

- **Agent Host 认证自愈（根治「读取模型失败：Agent Host ListModels 调用失败：listing models needs an access token」偶发）**（新增 `lib/cursor-credentials.js`，`control/agent-host.js`、`control/execution-voice.js`）：根因是 Cursor 3.36.x 的 Agent Host daemon（`grok-agents`）只在内存保存认证槽，只有 IDE/CLI 通过 `UpdateDaemonAuth` 推送凭据才 `runDaemonSignIn` 安装令牌；daemon 重启（Cursor 自动更新 / 崩溃 / 空闲退出）后若没有客户端重推，`ListModels` 直接以 `failed_precondition: listing models needs an access token` 失败，官方模型回合也 `unauthenticated`（Magpie 模型不受影响）。桥接侧新增自愈：`listModels` 遇到缺 token 错误时读取本机 Cursor 登录凭据（`state.vscdb` 的 `cursorAuth/accessToken` 密文经 macOS 钥匙串 / Windows DPAPI 解密，回退 `cursor.accessToken` 明文并跳过过期 JWT，`readCursorAccessToken`）→ `UpdateDaemonAuth`（固定 `clientInstanceId: magpie-cursor-bridge-auth-repair`，带 `issuedAtMs`/`expiresAtMs`，幂等）→ 短延迟重试 `ListModels`（120/200/350/500ms）；成功冷却 30s、失败 60s、并发共享一个修复任务；`createAgentHostControl({readAuthToken})` 可注入。凭据解密/解析函数从 `control/execution-voice.js` 抽到 `lib/cursor-credentials.js` 共享（voice 保留 re-export，行为不变）。实测：kill daemon 后 `GET /api/execution/options` 自动恢复 6 个模型（`execution-service.log`：`agent host auth repaired from the local Cursor credential`）。
- **僵尸「运行中」会话清理与强制终止 / 强制删除**（`control/execution.js`、`control/execution-server.js`、`control/execution-ui.js`）：根因是 Cursor / daemon 重启或回合丢失后 `bridge.db` 的 `runs.status='running'`、`llm_calls.status='running'` 与 `conversations.active_run_id` 永远不收尾——停止时 Agent Host 已 `IDLE` 返回 `not_running`，会话却一直占活跃会话栏且删除返回 409「请先停止后再删除」。新增 `settleStaleRuns`（与引擎 `finish_run('cancelled')` 同形：运行行改 `cancelled`、运行中 `llm_calls` 补 `finished_at_ms`/`duration_ms`、释放 `active_run_id`、写 `invalidated_generations`）；`/api/execution/interrupt` 在 `not_running` 或 `force:true` 时自动收尾并返回 `{interrupted:true, settled:true, forced, reason}`；`/api/execution/sessions/delete` 对残留状态（`sessionState` 无运行回合 / 会话不存在）直接放行、真正运行中仍 409，`force:true` 先尽力 `interruptTurn` 再删除；前端停止提示「已终止并清理残留运行状态 / 已强制终止并清理运行状态」，`still_running` 弹出「强制终止会话」确认，删除遇 409 时确认弹窗切为「强制删除」二次确认。另修复 `readExecutionTrace` 的 `live` 计算：待处理 `tool_round` 与 running `llm_call` 仅当其所属 run 仍在运行才算 live（引擎正常取消留下的 pending round 曾让已取消会话一直显示「等待工具结果」并拦住删除）。
- **首页新建会话默认选项跟随最近一次会话 + 桌面端回到首页按钮**（`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：新增 `rememberComposerChoice()`，在模式/模型/参数变更（含移动端设置弹窗）、会话选项加载、发送消息后把当前选择写回 newSession 偏好（跨刷新、跨设备同步）；`renderHomeState` 与 `enterHomeDraft` 在返回首页/刷新时按偏好（`preferSaved`）初始化草稿，修复刷新后首页固定回 Agent / Sonnet / 1M / Max 的问题；桌面端顶栏侧栏开关旁新增回到首页按钮 `#homeOpen`（`.cx-home-open`，仅桌面端会话详情页显示，移动端沿用返回箭头）。
- **分支会话命名 `源(copy)`、实时入列、列表快捷复制与重名序号**（`control/execution-server.js`、`control/execution-ui.js`、`control/execution.css`、`control/agent-host.js`）：fork 默认名改为 `源(copy)`（对 copy 再复制不叠加括号）；重名时依次序号递增 `源(copy 2)`、`源(copy 3)`…（`nextUniqueCopyTitle` 收集 fork 记录与 DB 会话显示标题）；旧版 `源 · 分支` 记录自动迁移并同名去重落盘（现有 3 条变为 `hi(copy)` / `hi(copy 2)` / `hi(copy 3)`）。`mergeForkPreviews` 把未落库 fork 以 `forked` 状态（「分支」标签、accent 圆点）实时并入父会话所在项目的会话列表（`/api/execution/overview` 与 `/api/execution/sessions`，etag 含 fork 签名），落库后不再重复且列表 / 活跃栏 / trace 仍使用 fork 名称（不再显示源首条消息）；改名同步 fork 记录并刷新缓存，删除时清理 fork 记录，未落库 fork 可沿父链归属项目；`FORK_PREVIEW_TTL_MS` 7 天 → 30 天。会话列表每项新增「复制会话」按钮（`.cx-session-fork`，顺序：钉住 / 复制 / 删除）：`POST /api/execution/sessions/fork` 不带 `turnId` / `messageId` 即整份复制（`control.forkSession` 不传 `throughTurnId` 让 daemon 克隆当前会话状态，不依赖逐轮事件历史，daemon 重启后的旧会话也可复制），复制后 toast「已创建副本：xxx」并实时出现在列表，不切换当前页。
- **左侧栏 / 首页下拉刷新**（`control/execution-ui.js`、`control/execution.css`）：`pullGestureMode` 区分三种手势——会话详情页（原逻辑：轻拉加载更早 / 远拉刷新整页）、**左侧栏抽屉内**下拉（列表在顶部时，≥80px 松开刷新会话列表：清 etag → `loadOverview` 全量，不整页重载、不关抽屉；提示「下拉 / 松开刷新会话列表」）、**首页 / 列表页全局**下拉（提示「下拉 / 松开刷新页面」→ 刷新整页）。修复抽屉打开时被 `trackOverlayOpen('sidebarDrawer')` 当成浮层阻断下拉的问题（仅非抽屉浮层阻塞手势）；`.cx-pull-hint` z-index 58 → 62（抽屉 z-index 60）；抽屉打开时同样 `overscroll-behavior-y: contain`。
- **测试与验证**：`node --test test/*.test.js` 782 项 752 通过 / 30 Windows 跳过 / 0 失败（新增 `test/cursor-credentials.test.js` 5 项，`test/execution.test.js` / `test/agent-host.test.js` 增补认证自愈、僵尸收尾与强制操作、取消后 live、首页默认选项与桌面首页按钮、fork 列表 / 落库标题 / 旧名迁移 / 整份复制序号、下拉手势静态断言等）；本机真机（macOS 热同步后）：kill daemon 验证自愈、僵尸会话 30c9689f 点停止自动收尾并删除、首页刷新后沿用 Opus 选择、桌面宽屏首页按钮、真实 fork / 落库标题保持、列表复制得到 `hi(copy 4)`、抽屉与首页下拉（触摸序列）全部通过。
- 版本号升至 0.3.74（引擎 0.2.74 不变，引擎资产仍指向 v0.3.71）。

## 0.3.73（引擎 0.2.74 不变：远程控制页消息复制 / 编辑重发 / 检查点 / 分支会话，停止可靠性与首页手势修复）

- **停止任务可靠性修复（问题现象：点「终止任务」后页面显示已停止，刷新或切侧栏仍活跃，需多次点击才真正停止）**（`control/execution-ui.js`、`control/execution-server.js`、`control/agent-host.js`）：根因是停止请求没有超时与重试——隧道/公网抖动时一次挂起的请求会让 `state.interrupting` 永久锁死停止按钮，后续点击被直接忽略，而实际请求未到达 Agent Host daemon；服务端 `tick` 也只会带着空的 turnId 调 `InterruptTurn`。前端停止请求新增 10s 超时（`STOP_REQUEST_TIMEOUT_MS`）、瞬时失败自动重试一次（`STOP_AUTO_RETRIES` / `STOP_RETRY_MIN_INTERVAL_MS`）与超时后可再次点击；Agent Host `interruptTurn` 在瞬断时重建会话重试、刷新 runningTurnId 再试一次并返回 `still_running`，不再误用其他会话 turnId；服务端在 daemon 报 `not_running` / `still_running` 且未指定 turnId 时回退读取 `bridge.db` 最新运行中的 `runs.cursor_request_id` 再中断。
- **首页全面屏手势**（`control/execution-ui.js`）：手机端首页系统返回 / 手指从左往右滑改为两段式：第一次轻滑（≥56px）打开左侧栏并消耗一次历史守卫、提示「再返回一次退出页面」，再次返回 / 第二次左→右滑或一次长滑（≥50% 屏宽）才由浏览器 / PWA 原生退出页面；由返回手势打开的侧栏再次左→右滑同样视为第二次；独立 PWA 退出优先 `window.close()`，普通标签页走历史返回；会话页与浮层仍保持逐级返回。
- **用户消息一键复制与操作面板**（`control/execution-ui.js`、`control/execution.html`、`control/execution.css`）：用户消息右侧新增「复制」按钮（Clipboard API + 隐藏 textarea 回退），复制成功居中提示「已复制」；长按 520ms 或右键任意用户消息 / 助手回复打开底部操作面板（Orca 移动端风格）：复制消息、编辑并重新发送、从此消息 / 从此回复创建分支；每条用户消息显示「检查点 #N」徽标，点击打开同一面板。
- **编辑历史消息并重新发送**（`control/agent-host.js`、`control/execution-server.js`、`control/execution.js`、`control/execution-ui.js`）：新增 `AttachSession` 历史回放取目标回合开始前的 `conversationState`（`conversationStateBeforeTurn`）、`sessionState` 读取运行中回合与 requestedModel、`editUserMessage`（`SendAction` 携带 `baseHistory` + 原始 `messageId` + `requestedModel`，可选 `restoreFileCheckpoints`）；服务端新增 `POST /api/execution/message/edit`（运行中返回 409 `running`，定位不到检查点返回 409 `no_checkpoint`）；前端编辑弹窗支持修改文本、勾选「同时还原工作区文件」、提交后刷新并提示「已重新发送」。`readExecutionTrace` 按 `conversation_checkpoints` / `checkpoint_messages` / `input_anchors` 解析检查点链活动分支，只展示当前分支的用户消息、回合、调用与模型记录，旧分支行保留在 `bridge.db` 中不显示；用户步骤新增 `turnId` / `userMessageId` / `checkpointIndex`。
- **从此消息创建分支会话**（`control/agent-host.js`、`control/execution-server.js`、`control/execution-ui.js`）：新增 `forkSession`（`ForkSession` 携带 `throughTurnId` 与客户端生成的 `forkSessionId`，不重试避免重复 fork）与 `POST /api/execution/sessions/fork`；分支会话首条消息落库前只存在于 Agent Host，服务端用 `cutTraceForFork` 从父会话活动轨迹裁出截至目标回合的完整历史，记录到 `execution-forks.json` 并通过 `/api/execution/trace`、`/live`、`/call`、`/file`、SSE `/stream` 提供预览（修订号统一、不显示 pending），前端创建后立即进入分支会话并可继续发送消息，首条消息后落库并自动切回真实会话轨迹，原会话不受影响。
- **测试与文档**：`test/agent-host.test.js` 新增 `sessionState`、`conversationStateBeforeTurn`、`editUserMessage`、`forkSession` 4 项；`test/execution.test.js` 新增活动分支过滤与检查点元数据、`cutTraceForFork`、编辑接口、分支接口与 trace/live/call/stream 预览测试及 UI 静态断言；`docs/remote-control.md` 与 `docs/capabilities.md` 补充说明；修复 `test/nightly/scenarios/{accumulation,boundary,control-concurrency}.mjs` 在 Windows 下未隔离 `APPDATA`/`LOCALAPPDATA` 导致 nightly 写入真实配置根的问题（本次修复过程中发现并恢复被 nightly 误写的本机 bridge-settings / connection 配置与数据库测试行）。
- **验证**：`node --test test/*.test.js` 763 项 714 通过 / 47 Windows 跳过 / 2 项本机环境因素失败（真实 supervisor 占用导致既有 supervisor 测试失败；并行高负载下 SSE 限速测试偶发，`test/execution-access.test.js` 单跑 12/12 通过）；Chrome 移动视口 390×844 自动化验证一键复制与 toast、检查点徽标/面板、编辑重发请求体（`messageId`/`turnId`/`restoreFileCheckpoints`）、分支创建后预览渲染继承历史且全流程无 404；本机 Windows 0.3.73 执行服务与公网固定隧道启动验证通过。
- 版本号升至 0.3.73（引擎 0.2.74 不变，引擎资产仍指向 v0.3.71）。

## 0.3.72（引擎 0.2.74 不变：远程控制页语音能力支持 Windows 凭据）

- **问题与根因**：0.3.71 的语音能力（Voice Input / Voice Chat）凭据层只实现了 macOS Keychain 解密——`control/execution-voice.js` 的 `keychainSecret()` 对非 darwin 平台直接抛出 `unsupported_platform`（设计文档原计划「其它平台（Windows DPAPI / Linux keyring）后续适配」）；Windows 上 `/api/execution/voice/status` 返回 `{available:false, reason:"unsupported_platform"}`，前端提示「当前平台暂不支持语音」，开启语音按钮后麦克风与语音对话均不可用。语音 RPC（`StreamStt` / `MintRealtimeVoiceSecret`）与 xAI Realtime 中继本身跨平台（引擎同一份二进制），缺的只是读取 Cursor 登录令牌。
- **Windows 凭据解密**（`control/execution-voice.js`）：新增 `decryptCursorWindowsSafeStorage` 与 `windowsSafeStorageKey()`——读取 `<APPDATA>/Cursor/Local State` 的 `os_crypt.encrypted_key`（base64，去掉 `DPAPI` 前缀），经 PowerShell `[System.Security.Cryptography.ProtectedData]::Unprotect`（CurrentUser）解出 32 字节 AES 密钥（插件宿主 PATH 可能不含 WindowsPowerShell，按 `lib/install.js` 的 `powershellExecutable()` 绝对路径解析；PowerShell 脚本自行读取 Local State，blob 不经过命令行）；再按 Chromium Windows `v10` 格式 `nonce(12) || AES-256-GCM 密文 || tag(16)` 解密 `cursor-safe-storage:v1:` 载荷，得到与 macOS 相同的 Cursor 访问 JWT。密钥与令牌只驻留执行服务内存并缓存，不写日志不落盘。macOS 钥匙串路径不变；Linux（keyring / basic_text）仍未适配（返回 `unsupported_platform`）；明文令牌在各平台仍可直接使用。
- **验证**：`node --test test/*.test.js` 751 项 635 通过 / 116 Windows 跳过 / 0 失败（`test/execution-voice.test.js` 新增 4 项：Windows `v10` AES-256-GCM 往返与错误密钥/长度/篡改校验、DPAPI Local State 密钥路径与 PowerShell 调用断言、注入密钥与密钥读取失败 `no_keychain`、Linux `unsupported_platform`）；本机 Windows 真机（Bun 1.5.0 运行时，真实 Cursor `state.vscdb` + `Local State` + 运行中的 0.2.74 引擎）：`voice.status()` 返回 `{ok:true, available:true, voiceChat:true, voiceId:"ara"}`；Voice Input `transcribe` 用 Windows 中文 TTS（Microsoft Huihui，16 kHz PCM16）实测转写「你好，请用一句话介绍你现在能做什么。」（约 1.1 s）；Voice Chat `callStart`（`MintRealtimeVoiceSecret` → DoH → api.x.ai WebSocket）连接成功（约 1.8 s）后 `callStop` 正常关闭。
- 版本号升至 0.3.72（引擎 0.2.74 不变，引擎资产仍指向 v0.3.71）。

## 0.3.71（引擎 0.2.74：远程控制页语音能力 Voice Input / Voice Chat、历史会话整页与控制页体验优化）

- **远程控制页语音能力**（`control/execution-voice.js` 新增，`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/execution.css` 等接入；设置弹窗「语音按钮」两个独立开关 `voiceButtons` 服务端同步、默认隐藏）
  - **Voice Input（语音输入）**：输入框麦克风按钮或长按输入框触发；状态条依次为 preparing（正在准备麦克风…）/ listening（正在聆听，可以说话了 + 计时、电平波形、取消）/ transcribing（正在转写…）。服务端接通引擎 `StreamStt`（h2c Connect bidi，`createStreamSttSession`）：`POST /api/execution/voice/stt`（一次性回退）与流式会话 `/voice/stt/start` → `/voice/stt/audio?sessionId&seq`（12 kHz PCM16 原始分块，有序重排/幂等/缺口 1.5s 跳过）→ `/voice/stt/stop`（可携带尾部音频 `seq/pcm16/finalSeq`，服务端等待在途分块补齐后收尾，省一次 RTT）；`/stt/audio` 响应回传引擎实时中间文本，前端录音期间在状态条下方预览（`#voiceInputPreview`），停止瞬间把中间文本立即填入输入框（不聚焦），最终结果到达后 `replaceComposerText` 原位替换（失败移除/插入兜底）；开始点击即并行建立转写会话与麦克风、采集缓冲 2048 帧；本地停止→最终文本约 0.47s，模拟 700ms 隧道 RTT 下约 1.26–1.29s。
  - **Voice Chat（语音对话）**：中继 `MintRealtimeVoiceSecret` → DoH 解析 api.x.ai → xAI Realtime WebSocket（IP + SNI/Host、子协议 `xai-client-secret.*`）。路由 `/api/execution/voice/call/{start,audio,config,cancel-response,stop,events}`（新增 `/call/config` 重发 `session.update`、`/call/audio` 支持 `seq` 有序重排/重复幂等/1.5s 缺口跳过、SSE 断开自动 `callStop` 释放并发）；客户端 `createOrderedUploader` 并发 3、按 RTT 自适应批大小（≤2s/包、30s 队列、10s 超时、失败重试一次靠 seq 去重）；默认 **G.711 μ-law 8 kHz 省流**（上下行各约 8 KB/s，为 24k PCM 的 1/6），Quality 可切 High 24k（实测可完整通话）；默认**全屏**（`#voiceCallPanel[data-mode="full"]` 挂 body：大波形、脉冲 logo、气泡转写、收起/静音/设置/记录/挂断五按钮；`voiceCallFull` overlay 移动端系统返回只收起为半屏、不挂断）可切回半屏语音条；计时 + 28 根实时波形 + 状态文字（聆听中/思考中…/说话中…/已静音）、点波形打断、半双工（助手说话时暂停上传麦克风并清队列，防外放回声吞字）、播放 180ms 抖动缓冲与 `response-done` 等实际播完才切回聆听中；Voice 29 音色 / Speed / Quality / Language / Microphone 配置菜单（`position: fixed` 锚定设置按钮向上弹出不遮输入框，localStorage `cx-voice-prefs-v1`，通话中实时生效）；语音记录（`cx-voice-records-v1` 保留 30 条，通话条「记录」+ 设置弹窗「查看历史语音对话」回看）。
  - **语音工具集与进展播报**：默认 8 个工具（`send_task`、`recall_text_messages`、`search_conversations`、`peek_changes`、`peek_runs`、`peek_agents`、`stay_silent`、`end_the_call`）；只读工具复用 `searchExecutionMessages`（`control/execution.js` 新增跨会话消息搜索，支持 this-chat/earlier/everything、日期、id）与 `computeDiffRows`、git 状态/PR/CI 检查、trace 与子代理导航；`send_task` 经 Agent Host `sendUserMessage({voiceCall:true})`（`control/agent-host.js` 写入 `sentByVoiceCall`）；`voiceWatchWork` 轮询任务完成后以 `work_landed`（`async_update.add`）让实时模型播报结果；`stay_silent` 不开启新回复，`end_the_call` 挂断。
  - **引擎 0.2.74（语音通话会话语义 M0–M3）**：`protocols/cursor/agent_v1.proto` 补齐语音字段与消息；`server/src/cursor/voice_call.rs` 状态机（pending answer / fallback reminder / 终态话语 / `SendToCall` 元工具 / `voice_call_notes` / `inherits_voice_call` / `voice_call_time_task_ids`）；根 run 注入语音 reminder 与 `SendToCall`、本地拦截 `SendToCall` 生成 compat MCP 结果、turn 终态发出 `voice_call_utterance` 并把语音状态写入每个 checkpoint；测试 24 单测 + 3 集成，全量 576 passed / 0 failed / 7 ignored。
- **历史会话整页与返回恢复**：顶栏最右新增时钟图标（`#sessionHistoryOpen`）打开整页历史会话（`#sessionHistoryPage`，对齐工作区/git 管理布局：标题与总数、搜索、刷新、按置顶 → 运行中 → 最近更新排序，行内标题/项目/时间/状态/置顶标签）；每页 20 条、搜索模式 100 条/页并边搜边补全（最多 600）、`#sessionHistoryBody` 滑到底加载下一页；服务端 `/api/execution/sessions` 按项目缓存 30s（`sessionsMemo`，`fresh=1` 绕过、新建/改名/删除清缓存），前端 `state.sessionHistory.cache` 按项目缓存（再次打开零请求秒开，>15s 后台静默刷新，刷新保留旧列表并替换第一页）；移动端从历史页点进会话后详情页返回/系统返回回到历史页并保留搜索词、高亮与滚动位置，历史页再返回回到进入前（首页或原会话）；从详情页打开历史页选会话返回历史页后再返回回原会话。
- **远程控制页体验与视觉优化**：首页启动页（logo + 欢迎语）与首页工作目录快速切换（chip + 搜索/绝对路径浮层）；设置弹窗重设计（统一中性色/细分隔线、抽屉开关动画、居中轻提示替代底部提示行、语音开关与语音记录入口）；工作区/git 管理/文件查看器/全屏输入/顶栏统一底色 `var(--cx-bg)` 去分割线（全屏沉浸感）、文件查看器灰底白卡、manifest 主题/背景 `#F5F5F5`；移动端侧栏 `#sessionList` 恢复纵向滚动；输入框占位符放大时单行省略不裁切（移动端「输入消息…」）；语音按钮与发送按钮间距、顶栏图标尺寸统一。
- **验证**：`node --test test/*.test.js` 747 项 717 通过 / 30 Windows 跳过 / 0 失败（新增 `test/execution-voice.test.js` 27 项，`test/execution.test.js` 增补语音/历史会话/返回恢复断言）；ego-browser 移动端 390×844 真机端到端（真实中文 WAV 注入 + 受托点击）：全屏默认/切半屏/系统返回收起、配置菜单位置、点波形打断、Standard 8k 与 High 24k 通话、语音对话末段语音→首音频 1.31s（模拟 700ms RTT 1.58s）、音频排程 0 间隙、语音输入停止→最终 0.47s（模拟 700ms RTT 1.26–1.29s）与实时中间文本预览；引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（576 passed / 0 failed / 7 ignored）；五平台引擎由 `engine-0.2.74` 重建，darwin-arm64 先行验证后其余四平台 Docker 构建。
- 其他修复：`lib/settings.js` 隔离损坏的设置 journal 时备份文件名增加唯一后缀，避免同一毫秒内二次隔离覆盖前一份诊断备份（Linux CI 偶发断言）；静态断言测试读取 HTML/CSS/JS 统一归一化 CRLF 换行（Windows CI）。
- 版本号升至 0.3.71（引擎 0.2.74，五平台引擎资产随 v0.3.71 发布）。

## 0.3.70（引擎 0.2.73 不变：远程控制页会话改名回写 Grok Build（Cursor））

- **问题与根因**：远程控制页的长按重命名此前只把别名写入执行服务 UI 设置 `layout.sessionNames`（`execution-ui-settings.json`），仅覆盖远端页展示，没有任何写回 Grok Build（Cursor）的路径；Cursor 侧会话标题来自 Agent Host 会话目录（`ListSessions` / `meta.json` 的 `title`）与本地 `composerHeaders` 镜像，因此远端改名不会同步到桌面端。
- **Agent Host 标题读写**（`control/agent-host.js`）：新增 `sessionTitle({sessionId})`（`ListSessions` 取当前 `title`）与 `setSessionTitle({sessionId, title})`（`SetSessionTitle` 写回）。清除标题时显式发送空串而非省略字段：实测 daemon 在 `title` 省略时只清 sidecar，内存 `live.title` 仍残留导致 `ListSessions` 继续返回旧标题；空串会同时清掉 `live.title` 与 sidecar，Cursor 桌面端对账后恢复正常标题。
- **服务端接口**（`control/execution-server.js`）：新增 `POST /api/execution/sessions/title`（沿用现有鉴权）：校验会话 ID 与标题长度（≤200），`capture: true` 时先读取 Cursor 原标题并返回 `previousTitle` / `captured`（读取失败不阻断写回且 `captured: false`），会话不存在返回 `404 session_not_found`，daemon 异常 `502`，控制对象不支持 `501`。
- **前端重命名流程**（`control/execution-ui.js` / `control/execution-ui-settings.js`）：`saveSessionRename` 改为异步调用回写接口，同步中禁用按钮并显示「同步中…」；成功提示「会话已重命名并同步到 Grok Build」，失败保留本地别名并提示「仅本页生效，未同步到 Grok Build：原因」。布局新增 `sessionOriginalTitles`（首次成功同步时记录 Cursor 原标题快照），清除别名时用快照回写恢复（空快照则清除标题），同步成功后删除快照；旧版本遗留的纯本地别名没有快照，直接清除不会触碰 Cursor 原标题，重新保存一次即可建立快照并同步。服务端与客户端布局规范化同步支持该字段（上限 500 条、标题 200 字）。
- **验证**：全量 `node --test test/*.test.js` 716 项 686 通过 / 30 Windows 跳过 / 0 失败（`test/agent-host.test.js` 新增 `sessionTitle` / `setSessionTitle` 断言；`test/execution.test.js` 新增 `POST /api/execution/sessions/title` 鉴权/校验/capture/404/501 断言与布局规范化、前端源码断言）。真实 Agent Host 实测：临时会话经 HTTP 接口设置标题 → `ListSessions` / `meta.json` 更新 → 清除恢复为空；真实 Cursor 会话写入标题后当前标签页即时更新，`state.vscdb.composerHeaders` 随 WatchSessions 对账同步，还原后界面与数据库均恢复原值（临时测试会话已清理）；本机 `setup.command` 重装为工作区构建并重启执行服务与隧道，经公网隧道确认新 `execution-ui.js` 已包含回写接口调用。
- 版本号升至 0.3.70（引擎 0.2.73 不变，引擎资产仍指向 v0.3.69）。

## 0.3.69（引擎 0.2.73：Windows 快捷入口目录打开修复、AskQuestion 异步完成动作支持）

- **修复 Windows 控制台「快捷入口」目录点不开（issue #71 现象 B）**（`control/server.js`）：`run()` 原来写死 `windowsHide: true`；`/api/open` 在 Windows 用 `explorer.exe <target>` 打开目录时，libuv 的 `windowsHide` 会写入 `STARTUPINFO` 的 `wShowWindow = SW_HIDE`，explorer 作为 GUI 进程创建的文件夹窗口继承隐藏状态（窗口被创建但不可见）；explorer 退出码仍为 1 被 `/api/open` 当作成功，前端没有错误提示，表现出来就是「点击没反应」。`.log` 文件能打开是因为文件被交给默认程序（记事本自行显示），不受 explorer 的 STARTUPINFO 影响。`run()` 新增 `windowsHide` 选项（默认仍为 `true`，其余 PowerShell/探测调用保持隐藏控制台），`/api/open` 的 GUI opener 传 `windowsHide: false`。
- **引擎 0.2.73：支持 Cursor 异步提问完成动作 `AsyncAskQuestionCompletionAction`（issue #71 现象 A）**：模型发起 AskQuestion 挂起等待用户选择时，Cursor 3.36 在「回答后 30 秒未收到 completion echo 重投」「会话加载/重开时重放已提交或已取消的问卷」「无 live 交互时补交答案或取消」等场景发送 `AsyncAskQuestionCompletionAction`（按 `original_tool_call_id` 携带 `AskQuestionResult`）。旧引擎把该动作归为 unsupported：RunRequest 路径返回 `unsupported Cursor RunRequest action: AsyncAskQuestionCompletionAction`（客户端重试失败后重建会话，本轮已流式输出的思考与工具上下文丢失）；活跃流 ConversationAction 路径只 warn 忽略（`ignoring unsupported runtime ConversationAction`），用户答案不会进入模型上下文。新引擎在活跃流按 `original_tool_call_id` 结算 pending AskQuestion 交互（与 `AskQuestionInteractionResponse` 走同一结果通道，重复/未知调用幂等忽略），在 RunRequest 路径按 Resume 续跑并把答案/取消结果注入 pending 工具轮（优先于 store 中旧的 interrupted 结算 head）。
- **验证**：引擎 `cargo test --locked -p cursor-server` 549 passed / 0 failed / 7 ignored（新增 `server/tests/ask_question_completion.rs` 3 项：活跃流异步完成结算并继续模型调用、RunRequest 携带答案续跑且无 interrupted 兜底、rejected 原因进入模型历史）；插件 `node --test test/*.test.js` 715 项 685 通过 / 30 Windows 跳过 / 0 失败（新增 `quick entry folder opens without windowsHide` 静态断言）；本机 0.3.68 + 引擎 0.2.72 真机复测：Agent Host 触发 AskQuestion 挂起约 12 分钟（引擎每 30s 日志 `tool round still waiting for client tool results`，无超时），`RespondToInteraction` 回答后同一 run `tool result committed` → `model context prepared provider_call_index=1` → `Run ended outcome=Completed`，上下文正常续跑。
- 版本号升至 0.3.69（引擎 0.2.73，引擎资产指向本次 Release）。

## 0.3.68（引擎 0.2.72 不变：修复移动端新建会话首次点击无反应）

- **修复移动端「新建会话」首次无反馈、第二次才成功**（`control/execution-ui.js`）：`startNewSessionDraft` 在 `state.pane !== 'detail'` 分支只更新状态与 history，漏调 `applyPane()`；移动端 CSS 以 `.cx-app[data-pane="list"] .cx-main { display: none; }` 隐藏主区，导致从列表页首次进入草稿态时 `data-pane` 仍为 `list`、弹窗已关闭而草稿输入栏被隐藏（没有任何反馈、也没进入会话页面）；第二次因 `state.pane` 已是 `detail` 走 else 分支补上 `applyPane()` 才成功。现改为条件分支后统一调用 `applyPane()`，与 `selectConversation` / `openPendingConversation` 对齐。
- **草稿态 URL 与 history 不再携带旧会话**（`control/execution-ui.js`）：`paneUrlFor` / `paneHistoryState` 在 `state.newSessionDraft` 存在时把 conversation 视为空，避免从列表页进入草稿态时把上一个会话的 `?conversation=` 写回 URL 与 `history.state.cxConversation`（刷新或返回会误入旧会话并丢失草稿）。
- **验证**：全量 `node --test test/*.test.js` 714 项 684 通过 / 0 失败 / 30 Windows 跳过（`test/execution.test.js` 新增静态断言）；隔离临时 home + 临时执行服务 + ego 浏览器移动视口 390×844 实测：列表页「新建会话 → 开始会话」首次即切到草稿页（`data-pane="detail"`、`.cx-main` 可见、空状态提示与输入栏提示可见），从旧会话返回列表再新建时草稿态 URL 无 `conversation`、`history.state.cxConversation` 为空、刷新回到列表，桌面 1400×900 新建会话回归正常。
- 版本号升至 0.3.68（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.67（引擎 0.2.72 不变：工具授权审批、子代理页审批与新建会话修复）

- **工具授权（exec approval）协议适配**（`control/agent-host.js`）：`WatchSessionInteractions` 的 `AgentHostPendingInteraction.execApproval`（`AgentHostApprovalRequest`）纳入 `normalizeInteractions`——输出 `kind: 'exec_approval'`、`operation`（delete/write/read/shell/mcp）、`path/command/workingDirectory/reason/toolName/toolTitle/isNewFile/blockReason/allowlistEntries`，并从 `interactionId` 解析子代理气泡归属（`:subagent:<childSessionId>:<parentToolCallId>:` / `:subagent-surfaced:`，不携带大体积 write diff）；新增 `respondExecApproval`，通过 `RespondToInteraction` 的 `execApproval` oneof 提交（`answeredByThePerson: true`）。
- **拒绝原因与文案修复**（`control/agent-host.js` / `control/execution-ui.js`）：拒绝必须带 `reason`（与 Cursor 客户端 Skip 一致：delete=`User rejected the delete operation`、read=`User rejected the read operation`、shell/mcp=`User chose to skip`、write=`Review cancelled or rejected`，兜底 `User rejected the operation`）；修复不带 reason 时 daemon `DeleteRejected{reason:""}` 让模型收到空错误、误称「已删除」的问题。
- **授权接口**（`control/execution-server.js`）：`POST /api/execution/interactions/respond` 支持 `kind: 'exec_approval'` + `approved` 布尔值（缺宿主方法返回 501），与 AskQuestion 的 `interactionResponse` 分流。
- **远程控制页审批 UI**（`control/execution.html` / `execution.css` / `execution-ui.js`）：输入岛上方新增 `#approvalDock` 审批面板（盾牌徽标、待授权/已允许/已拒绝状态、操作胶囊、来源、等宽路径/命令框、确认提示与「拒绝 / ✓ 允许」）；工具卡片（Delete/Write/Shell/Read/MCP/Task）内嵌 `.cx-approval` 授权条（操作图标 + 路径框 + 胶囊按钮），Delete 卡片 meta 改为「等待授权…」、正文提示「等待授权后执行删除…」；live 卡与顶栏显示「等待授权」；审批交互变化时按 step 签名只重渲染命中卡片；子代理 Task 卡片按 `parentToolCallId` 关联授权条。
- **子代理会话页授权**（`control/execution-server.js` / `control/execution-ui.js`）：服务端 `interactionsWatchFor` 合并 bubble 到父会话的审批（记录父子归属、按 `childSessionId` 过滤并附加 `ownerConversationId`、SSE 额外订阅父会话、trace 构建后刷新流），live/state/SSE 共用；前端 `updateComposer` 对子代理页有授权时保留底部容器（`data-approval-only="1"`，隐藏输入框相关块），`submitApprovalDecision` 优先用 `ownerConversationId`（父会话）提交，`approvalSourceText` 在子代理页取 `navigation.parent.description` 作为子代理名；trace 到达后补拉一次 live 消除首次进入竞态。
- **新建会话健壮性**（`control/execution-ui.js`）：新建会话弹窗不再依赖会话数据就绪即可打开；`loadOptions` 合并并发请求并加 20s 超时（超时/网络错误给出中文提示）；提交时选项不可用或出错强制重拉、模型未就绪回退默认/首个可用模型、创建期间显示「正在创建新会话…」且请求 60s 超时；等待新会话落库窗口由 25s 放宽到 120s。
- **验证**：全量 `node --test test/*.test.js` 714 项 684 通过 / 0 失败 / 30 Windows 跳过（`test/agent-host.test.js` 新增 exec approval 解析与 `respondExecApproval` 断言；`test/execution.test.js` 新增接口分流、子代理合并、审批 UI 静态断言）；真机（隔离临时 home + 临时执行服务 + ego 浏览器）：普通 Delete 允许→文件删除 / 拒绝→保留，子代理删除在父会话与子代理页均出现授权并可审批，移动端 585px 视口与桌面 1650px 视口布局正常。
- 版本号升至 0.3.67（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.66（引擎 0.2.72 不变：远程控制页交互与标识优化）

- **源代码管理 Markdown 默认预览**（`control/execution-ui.js`）：`workspaceDiffViewerOptions` 识别 `.md/.markdown/.mdx/.mdc`，传入 `sourceText = data.after`、`markdown: true`，有正文时 `defaultMode: 'preview'`，同时保留「变更 / 预览 / 源码」页签；截断时提示「文件较大：已截断显示」，被删除的文件仍回退「变更」视图；移动端全屏查看器与桌面双栏右列预览共用。
- **提问面板答完一题自动定位下一题**（`control/execution-ui.js`）：新增 `askQuestionAnswered` / `revealNextAskQuestion`；单选题点选后自动找下一个未答问题，未完整可见时平滑滚动到面板顶部附近（已完整可见则不动，最后一题不动）；多选题与手填文本不自动跳，避免打断输入。
- **待办清单固定在输入框上方**（`control/execution.html` / `execution.css` / `execution-ui.js`）：新增 `#todoDock` 停靠在 `#composer` 输入框上方，展示当前会话时间线里最新 TodoWrite 清单——「x/y 完成 · 当前进行中项」、细进度条与完整列表（复用待办样式）；点击头部可折叠/展开；输入框收起时隐藏；高度经 `--cx-composer-h` 参与底部留白与粘底跟随；清单过长被 trace 延迟时自动补拉一次 call 详情再渲染；子代理 / 新建会话 / 待机状态不显示。
- **子代理卡片「任务详情」默认折叠**（`control/execution-ui.js`）：`foldOpen` 新增 `{ignoreDensity}` 选项，子代理卡片 `cx-task-more` 改为 `foldOpen(key, openKeys, false, {ignoreDensity: true})`——即使「详细」对话密度档或首次出错也不自动展开，只有用户点击（或已保存展开态）才展开。
- **跳转按钮组固定屏幕位置**（`control/execution-ui.js` / `execution.css`）：`#jumpStack` 反向补偿 html zoom（`applyJumpZoom`，`style.zoom = 1/总缩放`）使按钮保持视觉 38/40px、右边距 12/20px，不随字体大小 / 缩放比例变化；位置存储改屏幕视觉坐标（`bridge-execution-jump-position-v3`，清理 v2/v1）；缩放 / 字体变化时 `freezeJumpPosition()` 把当前屏幕位置冻结，拖动与 `applyJumpPosition` 直接使用视觉 px（不再除以缩放倍率）；被输入岛遮挡时自动顶到输入岛上方 10px 且不改写保存坐标；`--cx-jump-bottom` 改用视觉值；删除 `data-zoom-tight/ultra` 下把 `.cx-jump` 缩成 34/30px 的旧规则。
- **会话文件卡片操作标识**（`control/execution-ui.js` / `execution.css`）：`fileSummary` 新增 `op` 参数与 `FILE_OP_LABELS`，在摘要最前显示彩色胶囊徽标——新增（绿）/ 编辑（蓝）/ 读取（灰）/ 删除（红）；`Write` 且服务端 `knownBefore`（先前完整读过该文件）→ 编辑，否则新增；`StrReplace` → 编辑；`Read` → 读取；`Delete` → 删除（去掉统计区重复的红色「删除」胶囊）。初版同时加的左侧 3px 色条已按反馈去掉，只保留徽标。
- **源代码管理区分新增 / 修改并排序**（`control/execution-ui.js` / `execution.css` / `control/execution-git.js`）：文件行左侧裸字母（U/M/A/D）改为中文操作徽标 `cx-ws-op`——新增（绿，未跟踪 / A / C）、修改（蓝，M 及其他）、删除（红，D）、重命名（琥珀，R）、冲突（红）；徽标 `title` 保留原始 git 状态（如「git 状态：M」）；`statusForRepo` 的未提交 / 已暂存列表排序改为**修改类（M/D/R 等）在前、新增（untracked / A / C）在后**，同类按路径排序。
- **验证**：全量 `node --test test/*.test.js` 712 项 682 通过 / 0 失败 / 30 Windows 跳过（`test/execution.test.js` 新增静态断言与 git status 混合排序断言，等待 `GIT_STATUS_CACHE_MS` 缓存过期）；隔离临时 home + 临时执行服务 + ego 浏览器实测：md 默认预览与页签切换、提问面板 3 题自动定位（0→292→456）、待办清单显示 / 折叠 / 进度、详细密度下 50/51 折叠区仅 task-more 默认折叠且点击展开、移动 390×844 与桌面 1650×870 的 jumpStack 缩放固定与拖动保存 v3、文件卡 6 种标识与颜色、源代码管理混合仓库排序（修改→删除→新增）与已暂存（修改→新增）徽标。
- 版本号升至 0.3.66（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.65（引擎 0.2.72 不变：修复进行中会话不再跟随最新内容）

- **根因**（`control/execution-ui.js`）：
  - 跟随判定依赖每次 `render()` 前的实时测距 `isNearBottom(160)`：live 卡追加、图片加载、`--cx-composer-h` 留白变化、后台标签页 rAF 挂起恢复等**不经过 render 的高度增长**会把距底拉出 160px，下次 render 测距失败就被永久判为「已离开底部」，从此不再跟随（移动端单个工具卡片常超过 160px）。
  - 手机从列表重进会话时无条件恢复离开时的 `scrollTop`，而运行中的会话在列表停留期间已增长多屏 → 停在旧位置（如第 18 轮附近）且后续同样不再跟随；离开时没有记录「当时是否在底部」。
- **粘底跟随状态**（`control/execution-ui.js`）：新增 `state.stickBottom`（用户意图跟随最新），由真实滚动手势（触摸 / 滚轮 / 拖动滚动条 / 键盘）期间的 scroll 事件按距底 160px 维护；程序滚动（回到最新 / 回顶 / 恢复位置）与内容增高触发的 scroll anchoring 不改写它。`render()` 跟随判定改为 `state.firstRender || state.stickBottom`；上滑离开底部解除，滚回底部 / 点「回到最新」恢复，回顶 / 定位到任务卡解除。
- **补滚触发**：`refreshLiveSurface()`（live 卡追加 / 替换）、`--cx-composer-h` 高度变化（提问面板展开、队列出现、输入框长高、输入岛隐藏）、`#timeline` / `#summary` 的 `ResizeObserver`、`visibilitychange` 回前台时，粘底状态下补滚到最新。
- **离开记忆 `entry.ui.atBottom`**：离开会话（返回列表 / 切换会话）时记录是否在底部；再次进入若在底部 → 直接滚到最新继续跟随，读历史 → 仍恢复旧位置且不抢滚。
- **回到最新按钮**：`updateJump()` 的底部判定同步参考粘底状态，异步增高瞬间不再闪现。
- **验证**：全量 `node --test test/*.test.js` 712 项 682 通过 / 0 失败 / 30 Windows 跳过（`test/execution.test.js` 增加粘底跟随 / 离开记忆静态断言）；隔离执行服务 + 浏览器实测：移动 390×844（初始落底、DOM 异步增高 600px 自动补滚、触摸上滑读历史后内容增长不抢滚、点「回到最新」恢复跟随、底部离开列表重进滚到最新、中间位置离开重进恢复原位置且不跟随），真实 sqlite 增量经服务端推送（粘底自动跟随 / 读历史不抢滚），桌面 1650×870 内部滚动容器同场景回归通过。
- 版本号升至 0.3.65（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.64（引擎 0.2.72 不变：桌面端宽屏布局优化 + 移动端下拉手势）

- **桌面端会话页主列对齐**（`control/execution.css`）：≥861px 新增 `--cx-col-w: 1200px` 居中主列——顶栏 `.cx-topbar`、会话内容 `.cx-stream`、输入区 `.cx-composer-box` 及 ask 面板 / 消息队列 / 收起条 / 提示统一到 1200px 主列；`.cx-composer`、`.cx-stream` 左右内边距归零使三者左右边缘对齐；`.cx-scroll` 增加 `scrollbar-gutter: stable both-edges`，滚动条不再让内容列偏移（实测 1642px 视口：topbar / stream / composerBox 均 x=460、宽 1092；≤1200 主区时撑满对齐）。
- **桌面端工作区双栏布局**（`control/execution.css` / `execution.html` / `execution-ui.js`）：
  - **hub**：三列横向入口卡（图标、名称、描述、右上数量徽标），去掉 860px 大留白。
  - **双栏**（源代码管理「更改」Tab / 文件 / 提交详情）：`#workspacePanel[data-split="1"]` 网格 `clamp(300px, 32vw, 380px) + 1fr`——左列列表（源代码管理底部保留提交区 `#wsFoot`），右列新增 `#wsSide` 内嵌预览：点击行在右列渲染 diff / 文件预览 / 提交文件差异（选中行高亮、空态提示、模式页签（变更/代码/预览/源码）、「全屏查看」按钮），不打开全屏查看器、不压返回手势栈；轮询 / 写操作按 `sideSig` 去重不重建预览（选中不丢）；文件经暂存 / 取消暂存或外部改动离开当前分区时 `wsPrunePreview()` 清除过时预览。
  - **查看器复用**：从 `renderFileViewer` / `openFileViewer` 抽出 `buildViewerModel()`、`renderViewerBody()`、`appendViewerTabs()` 供全屏查看器与右列内嵌预览共用（行为不变）。
  - PR Tab / 检查项 / 提交记录 / 分支为 1200px 单列居中；窗口缩放跨 861px 断点或进出紧凑模式时 `syncWorkspaceLayoutOnResize()` 自动在双栏与单列间切换并清空选中；`syncOverlayHistoryForViewport()` 在跨断点进入移动视图时对齐 history overlay 深度，修复「桌面打开工作区 → 缩窗 → 打开并关闭全屏查看器误关工作区面板」。
  - 移动端（≤860px）样式与交互零改动：仍为单列 + 全屏浮层查看器。
- **移动端会话详情下拉手势**（`control/execution-ui.js` / `execution.css` / `execution.html`）：页面在顶部轻轻下拉（≥56px）自动触发「加载更早」继续拉取更早内容；继续下拉到 ≥200px 松开才 `location.reload()` 整页刷新；顶部状态胶囊 `#pullHint`（下拉加载更早内容 → 继续下拉松开刷新页面 → 松开刷新页面）；`body:has(.cx-app[data-pane="detail"]) { overscroll-behavior-y: contain; }` 屏蔽浏览器原生下拉刷新，避免轻拉误刷新；不在页面顶部、向上 / 横向滑动、输入区与各浮层内、桌面端（>860px）不接管，双指捏合缩放不冲突。
- **验证**：全量 `node --test test/*.test.js` 712 项 682 通过 / 0 失败 / 30 Windows 跳过（新增宽屏主列 / 双栏 / 下拉手势静态断言）；tunnel-1 真机实测：桌面 1642 / 1600 视口对齐与双栏（hub 三列、源代码管理 / 文件 / 提交详情右列预览、PR / 检查项 / 提交记录 / 分支单列、暗黑主题、跨断点切换与嵌套浮层修复）、移动 390×844 回归（会话页 / 工作区 / 点击文件仍全屏查看器）、下拉手势（轻拉 130px 自动加载更早 41→47 节点、重拉 300px 松开 `navType=reload`、touchCancel 不刷新、非顶部与向上滑正常滚动、桌面端不触发）。
- 版本号升至 0.3.64（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.63（引擎 0.2.72 不变：修复进入会话后滚动定位错位）

- **根因 1：底部留白晚一帧**（`control/execution-ui.js` `updateComposer`）：手机端 `.cx-stream` 底部留白由 `--cx-composer-h` 决定；进入会话时输入岛从隐藏变显示，但 `updateComposer()` 没有同步调用 `syncComposerOffset()`，该变量只靠 `ResizeObserver` 异步回调更新，晚于紧随其后的 `requestAnimationFrame(scrollToLatest)`，滚动用的是输入岛隐藏时的高度，滚完后页面又被 composer 高度（实测 123px，个别会话 277px）撑高，停在「旧底」之上，不同会话差值不同。
- **根因 2：列表位置覆盖会话记忆**（`saveActiveUi` / `activateEntryUi` / `selectConversation` / `openPendingConversation`）：手机从列表页点会话时，`selectConversation` 先把 `pane` 置为 `detail` 再调 `activateEntryUi` → `saveActiveUi()` 把当前 `scrollView().top()`（列表页的 0）写进上一个会话的 `entry.ui.scrollTop`，该会话下次重访就回到顶部；桌面不受影响（始终为 detail）。
- **修复**：`updateComposer()` 的 visible / hidden 分支都同步调用 `syncComposerOffset()`；`saveActiveUi({saveScroll})` 默认仅在 `state.pane !== 'list'` 时保存 `scrollTop`，`selectConversation` 传 `{saveScroll: !enteringDetail}`、`openPendingConversation` 传 `{saveScroll: !fromList}`；`render()` 的 restoring / nearBottom 的 rAF 内再同步一次 composer 留白后执行定位作为兜底。
- **验证**：手机视口（375×812，真机 `13590`）：A 首次到底、滚到 120 后回列表再进入恢复 120（连续 3 次稳定）；B 首次到底、重访恢复上次位置；桌面视口（1650×870）：A 首次 418/418 到底、A 滚 150→B→A 恢复 150、B 重访恢复 2382/2383；`test/execution.test.js` 41 项通过。残余 5~15px 级小偏差来自手机浏览器地址栏收起导致 `innerHeight` 828→812 变化对即时滚动的 clamp（浏览器行为，非逻辑问题）。
- 版本号升至 0.3.63（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.62（引擎 0.2.72 不变：移除远程控制页底部提示语与侧栏状态筛选按钮）

- **移除底部提示语**（`control/execution.html` / `control/execution.css`）：会话页面底部三行提示语（连接密钥提醒 / 读取 bridge.db 说明 / 本机执行内容勿外传）整体删除，同步清理 `.cx-foot` 两条已无引用的样式规则；页面底部更清爽（安全说明仍保留在控制台与文档中）。
- **移除侧栏会话状态筛选按钮**（`control/execution.html` / `control/execution.css` / `control/execution-ui.js`）：删除「全部 / 运行中 / 已完成」三个胶囊按钮（`#sideFilterBar`、`.cx-filter-pill` 等样式），并移除 `state.sessionStatusFilter`、`applyStatusFilter`、按钮事件绑定及 `sessionMatchesView` 的运行中/已完成判断；搜索过滤（`sessionSearch`）保持不变，活跃会话栏隐藏条件简化为「无活跃会话即隐藏」。
- **验证**：执行页测试 41 项通过（断言改为校验筛选 UI 与状态变量已移除、底部提示语不再出现）；真实页面手机视口（375×812）验证侧栏布局与搜索过滤（29→3→29 行）正常；真机 `13590` 热同步验证后随本版正式发布。
- 版本号升至 0.3.62（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.61（引擎 0.2.72 不变：SVG 图片预览、提交信息全屏输入、.mdc 规则文件预览）

- **SVG 文件默认图片预览**（`control/execution-ui.js` / `control/execution.css`）：文件查看器支持按 `data:image/svg+xml` 渲染 SVG（`<img>` 展示，不注入 DOM；文本 ≤ 640K 字符且含 `<svg` 才启用）。标签页顺序「图片 / 变更 / 代码」，SVG 一律默认选中「图片」；文本来源取 `sourceText`，否则取 diff 的变更后文本（`viewerDiff` 新增 `afterText`），覆盖工作区差异/提交记录 diff（`openWorkspaceDiff` 对 SVG 额外传 `sourceText`）、文件面板预览、文件引用与工具卡片全屏（写文件/替换/读文件）等入口。点击图片复用全屏图片查看器（双指缩放、双击放大、拖动、保存 `.svg`）；渲染失败时提示切换到变更/代码视图。
- **Git 提交信息栏加大 + 全屏输入**（`control/execution-ui.js` / `control/execution.css` / `control/execution.html`）：源代码管理底部提交框加高（`min-height` 84px、`max-height` 220px、`rows=3`，手机端 96px 与 16px 字号），占位提示「提交信息（第一行是标题，空行后可写正文）」，右上角新增全屏展开按钮（`#wsCommitExpand`，随输入框禁用状态同步）。全屏面板 `#commitFullscreen` 复用 `.cx-fullscreen` 样式（标题「提交信息」、通栏输入框、字数与 `Ctrl/⌘ + Enter 提交` 提示、「完成」按钮），输入实时同步到面板输入框与 `sessionStorage` 草稿，`Ctrl/⌘ + Enter` 走既有主操作（暂存/提交），Esc 与手机返回手势只关闭全屏（不误退工作区），关闭工作区时一并收起。
- **`.mdc` 规则文件按 Markdown 预览**（`control/execution-ui.js`）：`isMarkdownPath` 加入 `mdc`（Cursor 规则文件），文件面板 / 文件引用 / 工具卡片全屏 / diff 等入口默认进入「预览 / 源码」双视图；源码高亮排除列表同步加入 `mdc`（与 `.md` 一样不做通用代码高亮）；`renderMarkdown` 新增 YAML frontmatter 识别（首行 `---` 起、到下一个 `---` 止且块内全为 YAML 风格行，避免误判普通正文），frontmatter 渲染为灰底代码块（`cx-md-frontmatter`），后续正文照常渲染。
- **Esc 层级修复**（`control/execution-ui.js`）：图片查看器叠在文件查看器 / 工作区之上时 Esc 只关闭最上层（`stopImmediatePropagation`）；文件查看器叠在工作区面板上时 Esc 只关闭文件查看器，不再连带返回工作区上一级。
- **验证**：全量 `node --test test/*.test.js` 712 项 682 通过 / 0 失败 / 30 Windows 跳过（新增 SVG 图片模式、`.mdc` 预览与 frontmatter、提交全屏面板与样式断言）；真实页面（隔离执行服务 + ego 浏览器，桌面 1650×870 与手机 375×812 视口）验证：SVG 差异行与文件面板默认图片、图片/变更/代码标签切换、点击全屏缩放与保存按钮、提交框加大与全屏输入实时同步/完成/Esc、`.mdc` frontmatter 代码块与标题/列表/代码块渲染、Esc 逐层关闭（图片 → 文件 → 工作区）。
- 版本号升至 0.3.61（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.60（引擎 0.2.72 不变：远程控制会话文件附件落盘位置改到 Cursor 项目目录）

- **附件落盘位置调整**（`control/execution-uploads.js` / `control/execution-server.js`）：上传的非内联文件附件不再复制到 `<当前工作区>/.magpie-uploads/`（会在 git 仓库里产生未跟踪目录），改为复制到 `~/.cursor/projects/<slug(工作区绝对路径)>/magpie-uploads/<附件id>__<文件名>`。slug 规则与 Cursor 内置项目目录一致（非字母数字替换为 `-`、合并连续 `-`、去首尾 `-`，对应 Cursor `resolveWorkspaceReadRoots` 的 `~/.cursor/projects/<slug>` 读根），模型 Read 工具可直接读取消息中的本地路径；消息 `[上传文件] … 本地路径：…` 与 `selectedContext.files` 内联文本路径同步指向新位置。
- **兼容旧数据**：旧版本已落盘在 `.magpie-uploads` 的未发送附件，下次发送时自动迁移到新目录并删除旧文件；过期清理同时识别新目录与旧 `.magpie-uploads` 目录。已发送附件的历史消息保持不变。
- **验证**：`npm test` 712 项 682 通过 / 0 失败 / 30 Windows 跳过（新增 slug 编码与旧位置迁移用例，发送/清理用例改为断言新目录且工作区不生成 `.magpie-uploads`）；tunnel-1 真机实测上传后文件落盘 `~/.cursor/projects/<slug>/magpie-uploads/`、临时工作区保持空白。
- 版本号升至 0.3.60（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.59（引擎 0.2.72 不变：远程控制页新增「工作区」面板——源代码管理 / 文件 / 检查项）

- **工作区面板（参考 Orca 移动端会话右侧栏）**：会话页顶栏新增分支图标入口（`#workspaceOpen`），打开全屏「工作区」页（`#workspacePanel`，`z-index: 65`，低于确认弹窗 70 与文件查看器 110），首页三个入口：**源代码管理**、**文件**、**检查项**；手机系统返回手势逐级回退（预览/确认框 → 二级页 → 首页 → 会话）。
- **源代码管理**（`control/execution-ui.js`）：
  - 分支头显示当前分支与同步状态（已是最新 / 落后 N / N 个未推送 / 未发布 / 尚无提交 / 无分支 / 已分叉），提供「拉取 / 推送 / 发布分支」主操作（分叉时隐藏并提示到桌面端处理）；合并/变基/挑选进行中显示提示条。
  - 更改 / PR 两 Tab：未提交 / 已暂存 / 冲突分区列表（状态字母 U/M/A/D/R、`+N -N`、重命名来源 `origPath`）；行内 `+` 暂存、`−` 取消暂存、「全部取消暂存」、回收站放弃（`openConfirmDialog` 二次确认，位于面板之上）；点击行打开差异视图（复用 `fileViewer` diff 模式与语法高亮；服务端每侧 128 KiB 上限 + 前端 4000 行上限，截断时提示）。
  - 底部提交栏：空变更显示「没有更改」并禁用；存在冲突时禁用暂存/提交并提示「请先在桌面端解决冲突」；无暂存时主按钮为「全部暂存」（`all:true`），有暂存时为「提交」/「提交并推送」；提交草稿按会话存 `sessionStorage`；超时/失败响应附最新状态并提示可能已完成。
  - 提交记录（未推送/HEAD 标签、加载更多）、提交详情（作者/时间/推送状态/文件列表 → 提交内 diff）、分支选择（当前/未发布/被其他 worktree 占用禁用；有未提交改动时确认后切换并自动返回）。
- **文件面板**：`GET /api/execution/workspace/tree` 单层懒加载（附 `git check-ignore` 忽略标记，含 worktree `.git` 跳过与符号链接不跟随），目录/文件状态徽标（含父目录聚合），点击文件复用 `/api/execution/file` 全屏预览（Markdown 预览/源码切换），搜索框复用 `workspace-files`（防抖、结果预览、无结果提示、焦点保持）。
- **检查项 / PR Tab**：经本机 `gh pr view --json` 读取 PR 摘要与 `statusCheckRollup`，归一化 CheckRun / StatusContext 并按失败/等待/通过/中性四分组；`gh` 缺失、未登录、非 GitHub 远端或无 PR 时显示引导或空态；60 秒缓存、刷新按钮最小间隔 10 秒。
- **服务端**（新增 `control/execution-git.js`；`control/execution-server.js` 新增 `/api/execution/git/*` 与 `/api/execution/workspace/tree`）：所有 git 命令 `execFile/spawn` 参数数组、`-C repoRoot` + `--literal-pathspecs`（兼容 `app/[id]` 等文件名）+ `core.fsmonitor=false`，`commit/push` 带 `--no-verify`；环境变量按平台白名单（POSIX/Windows），`git`/`gh` 均用 `findExecutable` 定位；路径基准对外为工作区相对、对内为仓库根相对，子目录工作区按前缀过滤/裁剪；porcelain v2 `-z` 解析（含 NUL 分支头、detached/unborn、重命名、未跟踪目录降级）、numstat、name-status；diff 用 `cat-file -s` + 有界 `cat-file blob` 读取，工作区文件 `realpath` 边界校验；写操作每仓库串行锁 + 远程操作互斥（含排队），状态 2 秒缓存 + single-flight，未跟踪行数统计预算（30 文件 × 128 KiB + 缓存），已认证读写限速（180/60 次每分）与 git/gh 子进程并发上限 4；错误统一 `{ok:false,error,code}` 并附最新 `status`（`not_a_repo` / `path_outside_workspace` / `path_not_in_status` / `unsupported_path` / `conflicts_unresolved` / `staged_outside_workspace` / `nothing_staged` / `no_remote` / `no_upstream` / `no_branch` / `non_fast_forward` / `diverged` / `index_locked` / `remote_operation_in_progress` / `git_timeout` 等）。
- **安全**：新接口继承既有 Host/Origin/Cookie/TOTP/token 守卫，只接受会话 ID 解析出的工作区（不接受 `workspace` 参数）；`discard` 仅允许当前未暂存/未跟踪路径且未跟踪项仅删除普通文件（`lstat` + `unlink`，拒绝目录/符号链接/越界/gitdir/`.git` 段）；冲突未解决时禁止全部暂存/取消暂存/提交；不支持强制推送、`reset --hard`、删除分支与历史重写；非 UTF-8 文件名只读；提交信息拒绝 NUL 并以 `--message=` 传递；子进程不透传整个 `process.env`。
- **会话页顶栏精简**（`control/execution.html` / `execution.css` / `execution-ui.js`）：顶栏不再显示主机名胶囊（左侧栏 `#sideHostTag` 保留）；手机端（≤860px）隐藏重复的「退出连接」「主题切换」（左侧栏保留），并把「设置 / 工作区」两枚图标加大到 42px 点击区域（图标 22px）；两按钮对调顺序为「设置（齿轮图标）→ 工作区（分支图标）」，工作区靠右更好点按。
- **双击会话标题回到顶部**（`control/execution-ui.js` / `execution.css`）：双击/双点按移动端顶栏固定标题或桌面面包屑中的会话标题（380ms 内两次点击，忽略标题内按钮/链接）将会话内容平滑滚回顶部（与 ↑ 跳转按钮一致）；标题禁止选中避免干扰双击。
- **验证**：全量 `node --test test/*.test.js` 711 项 681 通过 / 0 失败 / 30 Windows 跳过（新增 `test/execution-git.test.js` 22 项：状态/差异/重命名/大文件截断/方括号路径/放弃白名单/子目录作用域/冲突守卫/推送拉取与分叉/分支占用/提交历史/忽略规则/路径校验/并发锁/gh 降级与缓存/解析器/环境白名单，另 `test/execution.test.js` 新增工作区路由、限流与 gh 注入、前端源码断言）；真机（`tunnel-1.example.com` + ego 浏览器，390×844 手机视口与桌面视口，使用临时测试仓库与会话、测后清理）验证：首页、状态/分支/同步、修改/未跟踪/已暂存/提交内 diff、放弃确认弹窗层级与真实放弃、暂存/取消暂存/全部暂存/全部取消暂存、提交、提交并推送、推送、提交记录/详情、分支切换确认与返回、外部改动 4 秒轮询、冲突状态与写操作禁用、2 万行大文件 128 KiB/4000 行截断、文件树展开/忽略标记/预览/搜索、检查项与 PR Tab 的 `gh` 未登录引导、系统返回手势逐级回退。
- 版本号升至 0.3.59（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.58（引擎 0.2.72 不变：远程控制会话图片/文件上传与拍照、新建会话草稿态、长按重命名、Agent Host 保活与自动唤醒）

- **远程控制会话附件上传与拍照**：
  - **服务端**（新增 `control/execution-uploads.js`，`control/execution-server.js` / `control/execution.js` / `control/agent-host.js`）：`POST/GET/DELETE /api/execution/attachments` 原始二进制流式上传（图片 8MB / 文件 50MB，按魔数嗅探 JPEG/PNG/WebP/GIF，非图片按文件处理；图片 24h、文件 30d、未发送队列 30d 定时清理）；上传内容暂存 `<配置目录>/data/execution-uploads/`，发送后图片写入消息并保留在 `bridge.db`；任意二进制文件发送前复制到 `<工作区>/.magpie-uploads/<id>__<safeName>`（Cursor 文件工具受工作区作用域限制，落盘后模型可直接用 Read 等工具访问）；≤64KB 的 UTF-8 文本走 `selectedContext.files` 内联；图片以 `selectedContext.selectedImages`（uuid / mimeType / base64 data / dimension / path）编译进消息，支持纯图片空文本；文件路径说明放入 `selectedContext.extraContext`，用户消息正文只保留 `[附件] 文件名` 摘要；队列消息的 `selectedContext` 在编辑与“立即发送”间完整保留；用户消息 trace 步骤增加 `images:[{index,mimeType}]` 元数据（不内联字节），新增 `GET /api/execution/message-image?conversation=&message=&index=` 从 `bridge.db` `messages.payload_json` 读取 base64 图片（ETag/304 + 24 项/64MB LRU），桌面与手机统一回显历史图片；CSP `img-src 'self' data: blob:`。
  - **前端**（`control/execution-ui.js` / `execution.html` / `execution.css`）：Orca 风格「添加到消息」底部弹层（拍照 / 照片 / 文件 / 工作区文件 / 技能 / 命令 / 先做计划；技能/命令复用斜杠菜单按 kind 过滤，先做计划切换 composerMode=plan）；拍照使用 `<input type="file" accept="image/*" capture="environment">`，三个文件入口用透明 `<input type=file>` 原生覆盖整行确保 iOS Safari / Android / 桌面直接调起；图片客户端高保真压缩默认开启（长边 ≤1600px、总像素 ≤120 万、WebP q90 / JPEG q92 取更小者、剥离 EXIF，已达标保持原字节，解码失败回退原文件），附件条每张可切换「压缩 / 原图」与发送前移除（切换时删除旧暂存）；支持多图、文件上传状态/失败重试、纯图片消息、全屏输入框附件与队列附件保真；用户图片气泡网格显示并接入全屏查看器（双击 / 双指缩放 / 拖动 / 左右滑动切换 / 下滑关闭 / 下载，下载使用同步 anchor 点击保留手势）；从 bridge.db 回显的桌面历史图片同样可查看。
  - **小米浏览器 PWA 兼容**：保留原生透明 input 覆盖（普通网页 / 桌面 / Chrome PWA 正常）；仅小米 UA + standalone/fullscreen 时点击文件控件做 700ms 被动探测（`blur` / `visibilitychange` / `change` 视为已调起），未调起则弹引导（展示链接、复制链接、`intent://...;S.browser_fallback_url=...` 在浏览器打开、原生控件兜底），不阻断未来外壳修复；实测小米 PWA 外壳缺少 `onShowFileChooser` / `onPermissionRequest`，属系统外壳限制，改用 Edge / Chrome PWA 或普通浏览器可正常上传。
- **新建会话改为纯设置 + 输入栏草稿态**：新建弹窗仅保留工作区、模型与运行参数、运行模式等会话设置，移除弹窗内提示词输入与全屏提示词；确认后关闭弹窗并在底部会话输入栏进入草稿态（`state.newSessionDraft` / `NEW_SESSION_DRAFT_ID`、`renderNewSessionDraftState`），输入首条消息点击发送时才调用 `/api/execution/sessions/new` 创建会话，草稿支持附件、技能、命令与 `@` 文件引用；切换会话自动清除草稿；`/api/execution/options` 的不可用/错误结果不再缓存 30 秒，输入栏与新会话弹窗在 Agent Host 恢复期间自动退避重试（2.5s→15s），页面回到可见时也立即刷新。
- **左侧栏会话长按重命名**：侧栏会话列表与活跃会话栏支持 pointer 长按（550ms，220ms 高亮，移动超过 10px / 抬起 / 取消即终止，并抑制后续 click 与左滑误触）打开重命名弹窗；别名保存到 `layout.sessionNames`（服务端 `normalizeExecutionUiLayout` 与客户端 `normalizeProjectLayout` 同步，最多 500 条、内容规范化），覆盖侧栏 / 置顶 / 活跃列表 / 面包屑 / 固定标题 / 摘要 / 搜索；留空或改回原标题恢复默认显示。
- **Agent Host 保活与自动唤醒兜底**（`control/agent-host.js` / `control/execution-server.js`）：
  - **根因**：Cursor 以 `--detached` 启动 `grok-agents` daemon（含 60 秒无客户端宽限），只有持有 `OpenAgentHostSurfaceChannel` 长连接的客户端才计入客户端；远程控制只用短 unary RPC 与服务端流，Cursor 侧释放 surface channel 且无运行中任务后 daemon 会以 `reason:"idle"` 正常退出。
  - **保活**：远程控制服务运行期间持有 `OpenAgentHostSurfaceChannel` 长连接（独立 client id `magpie-execution-keepalive-<pid>-<随机>`，声明仅 `magpie-keepalive` 未知种类使 daemon 认为该通道拒绝全部 surface 回调；意外收到 invocation 立即回 `RespondAgentHostSurfaceCallback` 的 `error.code=UNIMPLEMENTED_KIND`；消费 15s 心跳，45s 无心跳判定超时并按 2s→30s 退避重连；服务关闭时主动释放，daemon 可正常空闲退出）。
  - **自动唤醒**：socket 缺失时使用 Cursor 自带 `resources/helpers/node` + `extensions/cursor-agent-host/dist/agent-host-daemon/dist/bin/daemon.cjs`，按 `--detached --listen unix://<socket> --blobs-dir <root> --agents-dir <root> --third-party-extensibility off --sandbox-helper ... --metrics --process-metrics --link-shared-payment-token-log-redaction` 后台拉起同款 daemon（不重启 Cursor.app）；复用 `cursorProxyEnv` 注入 `status.json` 的 `proxy/lastProxy` 与 `data/ca/ca.crt`，日志追加 `daemon.log`；支持唤醒冷却 30s 与不可用退避 5min；Windows（daemon 由应用托管）与自定义 daemon 目录跳过自动拉起，仍保留保活/重连。`createExecutionServer` 新增 `agentHostKeepalive` 选项，`main()` 启用，`server.close` 停止。
- **验证**：全量 `node --test test/*.test.js` 686 项：657 通过 / 29 平台跳过 / 0 失败（新增 `test/execution-attachments.test.js` 上传存储/限额/清理/工作区落盘/接口/消息组装/队列/trace 图片/ETag/UI 钩子与 CSP 断言，agent-host 新增 selectedContext、surface 保活/回调响应/心跳超时、自动唤醒/重连/退避、daemon 启动参数与环境、服务集成停止断言）；真机（`tunnel-1.example.com` + 真实 Agent Host/模型）验证照片压缩（1.9MB→393KB / 2400×1800→1264×948）、原图切换与删除、图片气泡与全屏查看器全部手势/下载、多图、md 内联与 PDF 落盘 Read「可访问」、排队带图自动执行/编辑/立即发送仍保留图片、桌面历史图回显、纯图片消息、新会话弹窗草稿真实创建并回复「新建OK」、长按重命名持久化与恢复默认；隔离临时 HOME 用真实 Cursor bundle 实测保活：唤醒 1.1s、保持 68s（越过 60s 阈值）仍存活、停止 guard 后 61.1s 输出 `no client and nothing running for 60000ms; exiting` 并清理 socket；本机服务重启后日志出现 `agent host keepalive connected（远程控制运行期间 daemon 不会空闲退出）`。
- 版本号升至 0.3.58（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.57（引擎 0.2.72 不变：远程控制页性能与实时性整改，接口拆分 + 分窗懒加载 + SSE 推送）

- **服务端接口拆分与缓存（P0）**：新增 `GET /api/execution/overview`（概览/列表/活跃会话，`etag` 未变返回 `unchanged`）、`GET /api/execution/trace`（按会话 `etag`、`revision`）、`GET /api/execution/live`（轻量实时状态/交互/队列）；旧 `/api/execution/state` 兼容壳保留一个次版本；会话级 LRU 缓存 + 会话指纹（COUNT/SUM(TEXT)/状态计数/rowid/`msg_chars`/关联父子代理/全局签名/stat 门控/single-flight）、`/sessions` 复用 overview memo、队列写操作即时失效缓存、响应 gzip（>1KB）与静态资源 ETag/304。
- **前端首帧、缓存与增量渲染（P0）**：会话级数据/滚动/折叠/草稿缓存，已访问会话切换同步无骨架；`applyEnvelope`、`ensureToken({force})` 单飞换 token、`apiFetch` 401/403 重试；overview/live/trace 独立循环与退避、`refreshNow` 一次性刷新；keyed timeline patch 复用步骤节点、渲染签名守卫、显式滚动容器与每会话滚动恢复、隐藏页保护、重复 watch 失败日志退避/去重、`rpcCall` 共享 http2 连接池。
- **Trace 轻量化与懒加载（P1）**：`lightenTrace` 延迟大字段（`LIGHT_TEXT_KEEP=2048`）并下发 `fieldMeta/preview/change/detailHash/detailKey/subagent`；`/trace` 返回最近 `minRounds=24`、`maxSteps=240` 的窗口（游标分页、`cursorMissed`）；新增 `GET /api/execution/call` 按 `round/index/call` 懒加载步骤详情与 diff；前端“加载更早”（滚动锚点、focus 自动翻页、失败重试）、卡片摘要使用轻量字段、正文与全屏查看走 `/call` 详情（占位/错误重试/缓存）。
- **SSE 实时推送与回退（P1.5）**：
  - 新增 `GET /api/execution/stream`（`fetch + ReadableStream + TOKEN 头`，不使用 EventSource、token 不进 URL）：握手即发 `hello`（不等待 RPC/完整 trace），事件 `hello/live/trace-changed/settings-changed/ping/error`（每连接 `seq` 单调递增）；`streamHub` 共享 25s 心跳（每 tick 重验 Host/Origin/armed/remoteUrl/token/Cookie/plain-key/最新 TOTP）、2s 队列调度、DB 目录 `fs.watch` + 2.5s stat 兜底/去抖（dirty 只算 `ensureRevision`，不构建完整 trace）、共享 agent-host `subscribe`（交互去抖推送）、背压（每类保留最新快照、256KB/10s 断开）、每客户端桶 6/全局 64 限额（429 `too_many_streams` 不记认证失败）、12h 绝对寿命、`res.on('close')` 唯一清理、包装 `server.close` 先关闭全部流；设置变更广播 `settings-changed`。
  - 前端 `state.stream` 状态机：完整 SSE 帧解析（`\r\n`/`\r`/`\n`、注释、多行 data、UTF-8 跨块、256KB buffer）、首帧 12s/稳态 60s 看门狗、`seq`/generation 去重、`trace-changed` single-flight + `pendingTraceRevision`、退避 1s→30s、连续 3 次失败回退 1s `/live` 轮询并在恢复后对齐、401/403 单飞换 token、429 不进登录门、`offline/online/visibilitychange/pagehide/pageshow` 暂停与恢复、切换会话重建流、`?stream=0` / localStorage 回滚开关；退出登录先 abort 流。
- **Cloudflare 隧道缓存破坏**：实测隧道对 `.js/.css` 下发 `cache-control: max-age=14400`；页面引用 `execution.css` / `execution-ui.js` 增加 `?v=<version>-<size>-<mtime>` 指纹查询串，发版后旧浏览器缓存立即失效并加载新前端。
- **验证**：`npm test` 672 项、643 通过 / 0 失败 / 29 Windows 跳过（新增 SSE 服务端/鉴权限额/心跳撤销/绝对寿命/pending/关闭清理、agent-host subscribe、前端 SSE 静态约束、静态资源指纹断言）；本机安装 `0.3.56-k7eZO4` 后经 `https://tunnel-1.example.com` 真机验证：SSE 握手 49ms 收到 `hello`、初始 `live` 正常，真实发送消息实时更新（steps 4→6、无骨架、无报错），25s 心跳连续 >100 秒存活，cloudflared QUIC 闪断后客户端 1 秒内自动重连，离线/在线恢复、移动端 390×844、长会话 31→59 步加载更早、全屏详情懒加载、`?stream=0` 1s 轮询回退均通过。
- 版本号升至 0.3.57（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.56（引擎 0.2.72 不变：远程控制页新增对话密度设置与捏合缩放比例提示，「显示设置」改名「设置」）

- **对话密度（参考 Cursor 的 Conversation Density）**：远程控制页设置弹层新增「对话密度」三档「精简 / 平衡 / 详细」（新设置项 `conversationDensity`，默认 `balanced`；服务端按 key 持久化并多端同步，localStorage 首屏缓存 `bridge-execution-density`；严格校验三值之一，非法值 400，migrate 采纳首次设备本地值且不覆盖已有服务端值）：
  - **精简 compact**：工具调用卡片只保留单行摘要并锁定折叠（不显示折叠箭头、点击/键盘不展开、不渲染参数/结果/差异正文）；出错或等待中的卡片仍自动展开便于排障；`AskQuestion` 始终可交互。
  - **平衡 balanced（默认）**：与 0.3.55 行为完全一致（默认折叠可展开，首次出错 / 等待中自动展开）。
  - **详细 detailed**：所有思考过程与所有工具调用卡片（文件修改 Write/StrReplace/Delete、命令执行 Shell、读取/搜索、Task 及内部明细、TodoWrite、UpdateCurrentStep、AskQuestion、MCP、通用等）全部默认展开，不依赖首次出现；切换档位即刻生效，1.2 秒轮询重渲染后仍保持全部展开。
  - 用户手动展开 / 收起记录在 `foldOverrides`，轮询重渲染后保持（详细档手动收起不会被默认值顶回）；切档或切会话时清空并按新档位默认重新应用；`html[data-density]` 供 CSS 使用。
- **设置弹层改名**：远程控制页「显示设置」统一改名「设置」（弹层标题、顶栏与侧栏入口按钮 `aria-label`/`title`、关闭按钮描述）。
- **手机端捏合缩放比例提示**：双指捏合页面期间屏幕中央实时显示「缩放 N%」（`#zoomHud`，随捏合动态更新），松手后停留约 0.7 秒再淡出；尺寸除以 `--cx-zoom` 抵消页面整体缩放保持视觉大小恒定，`pointer-events: none` 不挡手势，`prefers-reduced-motion` 下关闭过渡。
- **验证**：`test/execution.test.js` 33/33（新增对话密度归一化 / migrate / 接口 / 静态钩子断言、捏合缩放提示静态断言，并更新 `SERVER_SETTING_KEYS` 精确断言）；全量 `node --test test/*.test.js` 663 项 634 通过、29 平台跳过、0 失败；真实页面验证：平衡默认仅错误卡片自动展开、详细 7/7 全展开且手动收起跨 3.2 秒轮询保持、精简锁定 4 张正常卡片且错误卡片仍可展开、刷新后档位保留并与服务端同步；移动端模拟捏合 100%→150%→200% 实时更新、松手 250ms 仍显示 / 950ms 后隐藏且缩放比例落盘同步。
- 版本号升至 0.3.56（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.55（引擎 0.2.72 不变：左侧栏活跃会话栏无会话时整栏隐藏 + 会话搜索栏上下外边距对齐）

- **现象**：① 远程控制页左侧会话管理栏在无活跃会话时仍显示「活跃会话 / 暂无正在工作的会话」，占用纵向空间；② 会话搜索栏上外边距偏小（移动端紧贴玻璃头部下沿 2px），与下外边距（10px）不一致。
- **修复**：
  - **活跃会话栏动态显隐（`control/execution-ui.js`）**：`renderActiveSessions` 改为 `activeSection.hidden = !active.length || state.sessionStatusFilter === 'completed'`（无活跃会话或筛选「已完成」时整栏隐藏，有活跃会话时动态显示，计数与卡片照常）；删除空态文案「暂无正在工作的会话」及列表清空逻辑。
  - **初始防闪烁（`control/execution.html`）**：`<section class="cx-active" aria-label="活跃会话" hidden>` 默认隐藏，首帧渲染后由脚本按数据显隐。
  - **清理样式（`control/execution.css`）**：移除不再使用的 `.cx-active-empty` 样式。
  - **搜索栏上下外边距一致（`control/execution.css`）**：桌面 `.cx-side-search-wrap` 上内边距 `0 → 2px`（与头部 10px 相加为 12px，匹配下边距 10px + 新建会话区 2px）；移动端 `.cx-side-search-wrap` 改为 `padding: 10px 14px 10px`（上外边距与下外边距同为 10px）。
- **验证**：`test/execution.test.js` 29/29（页面 `.cx-active` 初始 `hidden`、`activeSection.hidden = !active.length || ...` 断言、空态文案与 `.cx-active-empty` 不再出现、搜索栏上下内边距断言）；全量 `node --test test/*.test.js` 659 项 630 通过、29 平台跳过、0 失败。
- 版本号升至 0.3.55（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.54（引擎 0.2.72 不变：跳转按钮默认会话右下角，位置仅本机保存不再跨设备同步）

- **现象**：远程控制页 ↑/↓ 跳转按钮组显示在侧栏右侧中部，而不是默认的会话右下角——其它设备拖动过的位置经服务端设置同步到了当前设备，且位置会跨设备互相覆盖。
- **修复（`control/execution-ui.js`）**：
  - **移除服务端同步**：`SERVER_SETTING_KEYS` 去掉 `jumpPosition`；删除 `localSettingValue` / `applyRemoteSetting` 的 `jumpPosition` 分支；拖动结束不再 `queueSettingSync('jumpPosition', ...)`，仅写入本机 `localStorage`（服务端仍兼容接收旧客户端上传，避免旧版本反复重试）。
  - **默认右下角锚点**：本地存储键升级为 `bridge-execution-jump-position-v2`，启动时清理旧键 `bridge-execution-jump-position`，丢弃历史跨设备同步坐标，回到 CSS 默认定位（桌面 `right: 20px; bottom: var(--cx-jump-bottom)`，移动端 `right: 12px` 且浮在输入岛上方）；手动拖动后按本机坐标固定，仍可随时拖动调整。
- **验证**：`test/execution.test.js` 29/29（`SERVER_SETTING_KEYS` 不含 `jumpPosition`、无 `queueSettingSync('jumpPosition')` / `key === 'jumpPosition'`、v2 存储键与旧键清理、CSS 默认右下角锚点断言）；全量 `node --test test/*.test.js` 659 项 630 通过、29 平台跳过、0 失败。
- 版本号升至 0.3.54（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.53（引擎 0.2.72 不变：小米浏览器浅色主题省略 theme-color 走默认白色兜底，shell=xiaomi 标记）

- **现象**：0.3.52 重装后小米浏览器仍显示灰色状态栏（`fullscreen` 未被外壳采用），白色 `theme-color` 继续被外壳压暗成 `#999999`。
- **修复**：
  - **浅色默认白色兜底（`control/execution-server.js` / `control/execution-ui.js`）**：小米浏览器（UA 匹配或 manifest 链接带 `shell=xiaomi`）在浅色主题下不再输出 `<meta name="theme-color">`、`<meta name="android-navigation-bar-color">` 与 manifest `theme_color`，交给外壳默认（白色）状态栏兜底；暗黑主题继续下发 `theme_color #191C24` / `background_color #101217`（外壳压暗后约等于页面暗色画布）。前端 `paintTheme` 改用 `applyThemeMeta(name, content)`（`null` 删除、缺失则创建），并在 manifest 链接同步 `theme` 与 `shell=xiaomi`。
  - **`shell=xiaomi` 兜底识别**：小米 UA 下发的页面 HTML 中 manifest 链接带 `&shell=xiaomi`，前端 UA 命中时也会自动补该参数；`isXiaomiBrowser(req, url)` 对 UA 与 query 均识别，避免外壳以非浏览器 UA 拉取 manifest 时漏判。
  - **manifest 请求日志**：`themedManifest` 输出一行 `manifest: display=... theme=... xiaomi=... ua=...` 便于确认外壳实际请求。
- **验证**：`test/execution.test.js` 29/29（小米 UA/`shell=xiaomi` 浅色 manifest 无 `theme_color` + fullscreen、暗色 `#191C24`、小米页面无 theme-color meta 且链接带 `shell=xiaomi`、Chrome UA 保持 standalone/`#FFFFFF`）；全量 `node --test test/*.test.js` 659 项 630 通过、29 平台跳过、0 失败。
- **已知边界**：小米浏览器是否采用无 `theme-color` 的默认白色状态栏由外壳决定；已安装网页应用需卸载重装后重新拉取 manifest（或直接重新打开由页面刷新 manifest 链接）。
- 版本号升至 0.3.53（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.52（引擎 0.2.72 不变：小米浏览器网页应用改为沉浸全屏，规避外壳状态栏压暗与白底导航条）

- **现象**：0.3.51 重新安装网页应用后，小米浏览器里浅色主题的状态栏仍为灰色 `#999999`（外壳始终使用白色状态栏图标，并把浅色 `theme_color` 压暗约 40%）；`viewport-fit=cover` 未生效（外壳不支持内容延伸到状态栏），底部导航条也不读取 `theme_color` 恒为白色。
- **原因**：小米浏览器 PWA 外壳的系统栏绘制限制，网页侧无法让独立模式下的浅色状态栏变白。
- **修复**：
  - **小米 UA 下发沉浸全屏清单（`control/execution-server.js`）**：新增 `isXiaomiBrowser(req)`（UA 匹配 `XiaoMi/MiuiBrowser` / `MiuiBrowser` / `MIBrowser`）；命中的请求由 `/manifest.webmanifest` 输出 `display: "fullscreen"` + `display_override: ["fullscreen"]`（主题色/背景色仍按主题动态下发），其他浏览器保持 `standalone` 不变。
  - **全屏安全留白（`control/execution.css`）**：新增 `@media (display-mode: fullscreen)` 规则，为侧栏头部（32px）、顶栏（26px）、文件查看器头部（30px）、全屏输入头部（26px）增加顶部呼吸位，避免摄像头挖孔 / 屏幕顶边遮挡标题行；全屏下页面以自身浅/暗主题铺满，切换主题即时一致，下滑可临时呼出系统栏。
- **验证**：`test/execution.test.js` 29/29（新增小米 UA manifest 为 `fullscreen` + `display_override`、Chrome UA 保持 `standalone` 断言）；全量 `node --test test/*.test.js` 659 项 630 通过、29 平台跳过、0 失败；`/manifest.webmanifest?v=<version>&theme=light` 带小米 UA 返回 `display: fullscreen`、`theme_color #FFFFFF`，带 Chrome UA 返回 `display: standalone`。
- **已知边界**：`display` 变更需卸载重装网页应用才会被外壳采用；全屏模式下系统状态栏/导航条隐藏（下滑可临时呼出），属于用沉浸体验换取颜色完全一致的取舍；其他浏览器（Chrome / Edge）保持独立模式并使用动态主题色。
- 版本号升至 0.3.52（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.51（引擎 0.2.72 不变：状态栏 / 底部导航条按页面黑白主题动态下发与跟随）

- **现象**：小米手机安装网页应用后，状态栏在浅/暗主题下都呈灰色 `#999999`（实测白色 `theme_color` 被外壳压暗约 ×0.6），暗黑主题下底部导航条仍为白色；切换黑白主题时系统栏不跟随变化。
- **原因**：manifest `theme_color` 与页面 `<meta name="theme-color">` 都是静态浅色值；已安装 PWA 启动时读取固定的主题色，且部分外壳会压暗浅色主题色；缺少 `viewport-fit=cover` 时支持全面屏的壳无法用页面背景铺满系统栏区域。
- **修复**：
  - **服务端按主题下发（`control/execution-server.js`）**：新增 `PWA_THEME`（浅色 `themeColor #FFFFFF` / `background #F1F4F9` / `nav #FFFFFF`；暗黑 `themeColor #191C24` / `background #101217` / `nav #101217`）；页面路由按 `?theme=` → 已保存的主题设置 → `Sec-CH-Prefers-Color-Scheme` 请求头确定主题，下发对应 `<meta name="theme-color">`、`<meta name="android-navigation-bar-color">` 与 manifest 链接 `?v=<version>&theme=<theme>`；`/manifest.webmanifest` 动态输出对应 `theme_color` / `background_color`；页面响应增加 `Accept-CH: Sec-CH-Prefers-Color-Scheme`。
  - **运行时同步（`control/execution-ui.js`）**：`paintTheme()` 除 `theme-color` 外同步更新 `android-navigation-bar-color` 与 `<link rel="manifest">` 的 `theme` 参数（切换主题即更换 manifest URL，促使浏览器重取对应主题色）；新增 `THEME_NAV_COLORS`（浅 `#FFFFFF` / 暗 `#101217`）。
  - **全面屏与方案声明（`control/execution.html` / `control/execution.css`）**：viewport 增加 `viewport-fit=cover`（激活既有 safe-area 内边距，支持 edge-to-edge 的浏览器由页面背景铺满状态栏/导航条区域并随主题实时变化）；新增 `<meta name="color-scheme" content="light dark">`；`:root` 背景取 `--bg`。
  - **全屏查看器关闭按钮归位（`control/execution.css`）**：移动端 `.cx-file-viewer-tools { display: contents; }`，标题区 `order: 1`、关闭按钮 `order: 2; margin-left: auto` 固定在首行右侧，多标签切换行 `order: 3; flex: 1 0 100%` 单独占第二行；修复标签隐藏（单模式）时 × 被 `space-between` 挤到左侧的问题；全屏输入、各弹窗与下拉选择器头部关闭按钮复核均在右侧。
- **验证**：`node --test test/execution.test.js` 29/29（含浅/暗主题 meta、`android-navigation-bar-color`、manifest 动态值、已保存主题与 `?theme=` 覆盖、`viewport-fit=cover`、`Accept-CH` 断言）；全量 `node --test test/*.test.js` 659 项 630 通过、29 平台跳过、0 失败；ego lite 移动视口实测：切换浅/暗主题时 `theme-color` 在 `#FFFFFF` ↔ `#191C24`、`android-navigation-bar-color` 在 `#FFFFFF` ↔ `#101217`、manifest 链接在 `?v=<版本号>&theme=light` ↔ `&theme=dark` 间切换，dark manifest 拉取返回 `theme_color #191C24` / `background_color #101217`；服务端已保存暗色主题时页面首屏即为暗色 meta 与 `&theme=dark` 链接。
- **已知边界**：系统栏最终由浏览器 / 系统外壳绘制——小米浏览器（旧 Chromium 内核）对浅色 `theme_color` 存在约 ×0.6 压暗、底部导航条在 HyperOS 上常见恒白，属外壳限制；可先重新打开或卸载重装网页应用（拉取新 manifest），仍不一致时可改用 Chrome / Edge 安装或浏览器标签页访问（动态 meta 已生效）。
- 版本号升至 0.3.51（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.50（引擎 0.2.72 不变：全面屏返回手势、浮层返回栈、加载骨架与切换动效、头部按钮归位、manifest 版本化）

- **现象**：① 小米手机已安装的网页应用状态栏仍为蓝色（0.3.49 已改白，但浏览器缓存了旧 manifest）；② 退出连接 / 主题按钮离主机名较远，且与关闭按钮相邻易误触；③ 手机端全面屏返回手势直接退出网页 / PWA，无法在详情→列表、子页与全屏文件预览 / 弹窗间回退；④ 页面切换与会话加载没有过渡动画和加载反馈，显得生硬。
- **修复**：
  - **manifest 版本化缓存破坏（`control/execution-server.js` / `control/pwa/sw.js`）**：页面下发时把 `<link rel="manifest">` 改写为 `/manifest.webmanifest?v=<version>`（每次发版换 URL，促使浏览器重新拉取新 manifest）；Service Worker 壳缓存升为 `remote-shell-v2`，清掉旧离线页面壳。
  - **手机端头部按钮归位（`control/execution.css`）**：`.cx-side-brand` 改为按内容收缩（`flex: 0 1 auto`），order 改为「品牌 1 → 退出连接 2 → 主题 3 → 关闭列表 4」，关闭按钮 `margin-left: auto` 单独靠右留出安全间距；`data-zoom-tight` 改为自动宽度并允许品牌行换行，避免高缩放挤压。
  - **全面屏返回手势（`control/execution-ui.js`）**：移动端接入 History API——页面切换以 `cxPane / cxConversation / cxDepth` 记录，详情→列表、详情间（主子代理 / 切换会话）逐级回退，一级页再返回才退出；深链详情以列表为基线条目，返回先回列表；界面返回 / 收起列表走 `history.go(-depth)`。并引入统一浮层返回栈（`cxOverlay / cxOverlayDepth`）：文件全屏查看、全屏输入、新建会话、会话设置、显示设置、项目组、确认弹窗、下拉选择器、工作区菜单、项目菜单、上下文浮层打开各占一条历史，返回先关最上层浮层（支持两级嵌套如 新建会话→工作区菜单）；界面关闭浮层自动回收历史条目；提交中拒绝关闭时回滚历史保持对齐。
  - **加载反馈与切换动效（`control/execution-ui.js` / `control/execution.css` / `control/execution.html`）**：列表首屏骨架卡片（`#listSkeleton`，数据到达或出错时清除并去掉 `aria-busy`）；会话切换详情骨架（居中的 spinner + 「正在加载会话…」+ 3 张骨架卡，同时隐藏旧会话摘要与输入区避免陈旧内容闪现）；新建会话等待态 spinner；会话轨迹切换淡入（`cx-trace-enter`）；移动端列表↔详情滑动淡入过渡（`cx-pane-in-left/right`）；`prefers-reduced-motion` 下全部禁用。
- **验证**：`node --test test/execution.test.js` 29/29；全量 `node --test test/*.test.js` 659 项 630 通过、29 平台跳过、0 失败；ego lite 移动视口（393×852）实测：manifest 链接带 `?v=<版本号>`；头部「主机名 → 退出连接 → 主题 →（留白）→ 关闭」位置正确；列表→详情→子代理详情→回退主会话→回退列表逐级返回，深链详情返回列表不退出；文件全屏 / 全屏输入 / 显示设置 / 新建会话→工作区菜单 返回均只关最上层浮层，界面关闭后历史自动对齐；限速下首屏与切换骨架、轨迹淡入可见。
- **已知边界**：已安装 PWA（WebAPK / 小米浏览器桌面应用）的状态栏配色由浏览器安装时固化的 manifest 决定，manifest 版本化会触发重新拉取，但个别浏览器仍需重新打开甚至卸载重装网页应用后才生效。
- 版本号升至 0.3.50（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.49（引擎 0.2.72 不变：远程控制页 PWA 顶部状态栏主题色贴合页面 + 手机端退出连接按钮移入首行）

- **现象**：小米手机安装网页应用（PWA）后顶部系统状态栏被染成高饱和深蓝，与页面浅色画布 / 玻璃顶栏割裂；手机端一级页头部「退出连接」图标独占一行，浪费纵向空间。
- **原因**：`<meta name="theme-color">` 与 manifest 的 `theme_color` 沿用了强调色 `#2B5BFF`；移动端 `.cx-side-brand` 首行仅按 2 个图标按钮预留宽度（`calc(100% - 92px)`），第 3 个按钮（退出连接，order 4）被挤到第二行，再被 `::after` 换行伪元素隔开。
- **修复**：
  - **状态栏主题色（`control/pwa/manifest.webmanifest` / `control/execution.html` / `control/execution-ui.js`）**：默认 theme-color 改为贴近浅色玻璃顶栏的 `#FFFFFF`（manifest `theme_color` 与页面 meta 同步）；新增 `THEME_BAR_COLORS`（浅色 `#FFFFFF` / 暗黑 `#191C24`），`paintTheme()` 同步更新 `meta[name="theme-color"]`，启动、手动切换主题与多端设置同步都跟随页面明暗主题。
  - **手机端头部布局（`control/execution.css`）**：首行预留宽度改为 3 个 32px 图标按钮 + 3 个 6px 间距（`flex: 1 1 calc(100% - 114px)`），排序改为「退出连接(2) → 关闭列表(3) → 主题(4)」，换行伪元素 order 5，全部收起 / 跟随活跃 / 显示设置依次 6 / 7 / 8；图标按钮统一 32px（与次行胶囊同高）、品牌行间距 6px，主机名胶囊完整显示（`My MacBook Pro` 不再截断）；`data-zoom-tight` 下显示设置按钮 order 同步为 8。
- **验证**：`test/execution.test.js` 增补断言（页面 theme-color 为 `#FFFFFF` 且不含 `#2B5BFF`、manifest `theme_color #FFFFFF` / `background_color #F1F4F9`、脚本 `THEME_BAR_COLORS` 与 `meta[name="theme-color"]` 更新、移动端头部 order 链）；`node --test test/execution.test.js` 29/29 通过；ego lite 移动视口（393×852）实测：退出连接 / 关闭 / 主题三按钮与品牌区同一行（中心 y 均为 36），主机名胶囊 107/107 完整显示，主题切换后 meta 在 `#FFFFFF` ↔ `#191C24` 间切换；桌面视口（1650×870）布局无变化。
- 版本号升至 0.3.49（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.48（引擎 0.2.72 不变：远程控制页 PWA 安装适配，Chromium 内核浏览器可「安装网页应用」到桌面）

- **现象**：在小米手机浏览器打开远程控制页，「添加到桌面」弹窗里「安装网页应用」为灰色不可选（提示「该页面不支持作为应用安装」），只能「创建快捷方式」。
- **原因**：页面此前没有 Web App Manifest、应用图标与 Service Worker，且 CSP 为 `default-src 'none'` 未放行 manifest / worker，Chromium 内核浏览器（小米浏览器、Chrome、Edge 等）的 PWA 可安装性判定失败。另外局域网 `http://<局域网IP>:<端口>` 不是安全上下文，浏览器本来就不提供「安装网页应用」。
- **修复**：
  - **PWA 资源（`control/pwa/`）**：新增 `manifest.webmanifest`（`name` / `short_name: 远程控制`、`display: standalone`、`id`/`start_url`/`scope` 为 `/`、`theme_color #2B5BFF`、`background_color #F1F4F9`、192/512 `any` 与 512 `maskable` 图标）；图标由 `ui/cursor.svg` 生成（8-bit PNG；maskable 为全出血深底 + 居中图形）；新增透传型 `sw.js`：`install` 时 `skipWaiting`、`activate` 时清理旧壳缓存并 `clients.claim()`，`fetch` 只处理同源页面导航（网络优先，页面壳作离线兜底），**不拦截 API、不缓存任何业务数据与凭据**。
  - **执行服务（`control/execution-server.js`）**：静态资源表新增 `/manifest.webmanifest`（`application/manifest+json`）、`/sw.js`（`text/javascript`）与三个图标（`image/png`）；页面 CSP 增加 `manifest-src 'self'; worker-src 'self'`。
  - **页面与脚本（`control/execution.html` / `control/execution-ui.js`）**：`<head>` 增加 `<link rel="manifest">`、`theme-color`、`icon`、`apple-touch-icon`、`mobile-web-app-capable` 等声明；页面脚本仅在安全上下文（HTTPS / localhost）注册 `/sw.js`（scope `/`），注册失败静默，不影响原有登录与轮询。
  - **文档**：`docs/remote-control.md` 增加「添加到桌面 / 安装为网页应用」说明与小米浏览器「安装网页应用」灰置条目（必须 HTTPS 隧道地址或 localhost；快速隧道换址后已安装应用会指向旧域名，长期使用建议固定域名隧道）；README 同步。
- **验证**：`test/execution.test.js` 扩展断言（manifest 字段与 MIME、192/512/maskable 图标 200 且 `image/png`、`/sw.js` 200 且 `javascript`、页面 `rel="manifest"` 与 `theme-color`、CSP `manifest-src` / `worker-src`、脚本含 `serviceWorker.register('/sw.js'`）；全量 `node --test test/*.test.js` **659 项：630 通过、29 平台跳过、0 失败**；用 ego lite（Chromium 内核）打开临时执行服务经 CDP 实测：`Page.getAppManifest` 无错误、`Page.getInstallabilityErrors` 返回空数组、Service Worker 已激活并接管页面（`navigator.serviceWorker.controller` 为 `/sw.js`）。
- 版本号升至 0.3.48（引擎 0.2.72 不变，引擎资产仍指向 v0.3.47）。

## 0.3.47（引擎 0.2.72：修复失败重试后上下文丢失与 `Cursor stable history shrank`，失败时保留中途思考与工具卡片，issue #69）

- **现象**（issue #69）：长任务运行 10 多分钟后遇到网络/上游失败，客户端重试后中途思考与执行上下文被丢弃、agent 从头重做（界面显示 `Server error / The server failed 4 times`）；本机历史 `bridge.db` 与 Cursor Agent Host 日志还出现 `protocol error: Cursor stable history shrank from N to M roots`（如 8→7、3→2 roots）。
- **根因**：引擎 `cursor/compile/run.rs` 对带 `input_id`（`cursor:user:<message_id>`）的用户输入重发一律经 `store.anchor_input`（`ON CONFLICT DO NOTHING`）固定回首次请求的轮前 checkpoint，`match_checkpoint_prefix` 只按 `initial_messages`（request-context + 用户消息）向前匹配，停在该轮用户消息之后，跳过分支上已提交的全部工具轮次（模型上下文只剩用户消息）；若重试请求携带最新 `conversation_state`（Cursor 处理 `ConversationCheckpointUpdate` 后重发 `UserMessageAction` 的形态），`CheckpointBuilder.base` 的根消息数量多于 run checkpoint，`checkpoint/roots.rs::project_roots` 报 `Cursor stable history shrank from N to M roots`。另外 `cursor/conversation/output.rs` 在 `RunOutcome::Failed` 时直接 `worker.abort()`，失败尝试已流出的思考/文本与未完成工具调用（`StepBuffer::finish_model_attempt` 保留的 partial steps）不会随 checkpoint 下发，客户端 `resumeFromCheckpoint` 重建时整段丢弃。
- **修复（引擎 0.2.72 / `cursor-byok-enhanced` `53b8722`）**：
  - **重发已存在输入按 Resume 续跑（`cursor/compile/run.rs`）**：带 `input_id` 的 `UserMessageAction` / `StartPlanAction` 若 `runtime:{event_id}` 已存在于 store、客户端 `conversation_state` 已包含该 runtime 事件（带进度的重试）且分支末尾不是已完成的 assistant 终答（`retries_existing_runtime`），不再用锚点覆盖 base，直接以客户端 `conversation_state` 导入的 checkpoint 为 base；不新建 turn / 不重写 runtime 消息，`decode_pending_round` 按严格 Resume 守卫（副作用工具不重放、优先 store 结清结果 / head），`RunAction::Resume`。编辑重发（同 message_id 不同文本 → 不同 `event_id`）与陈旧状态（不含该 runtime 事件）保持原有锚点行为；`classified Cursor RunRequest action` 日志新增 `resumed_existing_input`。
  - **失败保留 partial steps（`cursor/conversation/output.rs`）**：`RunOutcome::Failed` 时在 `worker.abort()` 前把失败尝试保留的 partial text/thinking 与未完成工具调用（`compat::failure_with_message` 标记为失败并下发工具完成事件）追加到 pending steps，并以最后已提交 checkpoint（`head_checkpoint`）best-effort 发布一次 `Settled` checkpoint（无 partial steps 不发布；发布失败/超时仅 warn，不覆盖原始 provider 错误）；客户端重试重建时保留中途思考与失败工具卡片，且这些步骤作为后续 turn 步骤的不可变前缀。
- **构建与资产**：四个构建脚本与 CI 固定 `engine-0.2.72`（commit `53b87229ba7fbb46ac72b8c186a771d981f5fb6d`）；五平台引擎重建（darwin arm64/x64 来自 engine-assets 工作流 run 52236947998 产物，linux x64/arm64 与 win32-x64 本机 Docker builder 构建并在 Windows 本机 `--version` 校验通过）；`integrity.json` `engineVersion` 0.2.72、各平台摘要与 `engineAssets` 更新指向 `v0.3.47`。
- **验证**：引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（**546 passed / 0 failed / 7 ignored**，新增 `server/tests/resend_after_failure.rs` 4 项：失败后同 id 重发带最新 checkpoint 保留已提交工具轮；陈旧无状态重发不触发 shrank；失败尝试含 thinking/partial text/未完成 Shell 调用发布 3 步失败 checkpoint 且原错误保留、Resume 后步骤前缀不变；同 id 改文本编辑重发仍截断回轮前状态）；桥接 `node --test test/*.test.js` **659 项：565 通过、94 平台跳过（Windows 本机）、0 失败**。
- 版本号升至 0.3.47（引擎 0.2.72）。

## 0.3.46（引擎 0.2.71 不变：快速隧道 HTTP 429 限流识别、慢速退避与冷却保持）

- **现象**（Windows 本机远程控制开启快速隧道）：首次创建即报 `quick tunnel provisioning failed with status 429`；监管器按普通崩溃退避（1s→2s→4s→…→30s）在约 2 分钟内连续请求 11 次均 429，期间手动「重启隧道」还会把退避重置回 1s，约 2 分钟后才成功分配 `trycloudflare.com` 地址（隧道随后连接与 `/healthz` 均正常）。
- **定位**：不是 Windows 适配问题——429 由 cloudflared 请求 Cloudflare 快速隧道创建接口（`api.trycloudflare.com`）时返回，属 Cloudflare 对当前网络出口 IP 的限流（共享 NAT / 代理 / VPN 出口，或短时间创建隧道过多）；同一次启动中 cloudflared precheck 全部 PASS，同一二进制等待约 2 分钟后同一命令成功，直接 `curl https://api.trycloudflare.com/tunnel`（不经过 cloudflared）同样返回 `HTTP/1.1 429` 与 `error code: 1015`（`Server: cloudflare`），说明是 Cloudflare 对该出口 IP 的站点级限流；日志中的 Windows 提示（不加载系统根证书池、不自动更新）均为信息级。桥接侧问题是：直接透传原始英文报错、对 429 沿用 1s→30s 崩溃退避持续打创建接口、手动 off→on / 重启隧道会重置退避。
- **修复（`lib/execution-tunnel.js`）**：
  - **识别与中文说明**：快速隧道子进程输出匹配 `quick tunnel provisioning failed with status 429` 或 `failed to request quick Tunnel ... 429` 时，`lastError` 改为「Cloudflare 快速隧道创建被限流（HTTP 429 Too Many Requests）：当前网络出口（共享 IP / 代理 / VPN）短时间内创建隧道过多或出口已被 Cloudflare 限流；已自动放慢重试，也可切换网络/代理出口、等待一段时间或改用固定域名隧道」。
  - **专用慢速退避**：429 退出使用独立计数与退避，`QUICK_RATE_LIMIT_BACKOFF_MS` 30 秒起步、每次翻倍、`QUICK_RATE_LIMIT_MAX_BACKOFF_MS` 5 分钟封顶（30s→60s→120s→240s→300s）；普通崩溃退出、启动超时仍为 1s→30s；两者均可在管理器构造参数注入（测试）。
  - **冷却保持**：429 冷却截止时间 `rateLimitedUntil` 在控制台 off→on / 重启隧道 / 配置变化时不重置，并写入 `execution-tunnel.json` 跨桥接重启保持，冷却结束后才重新拉起 cloudflared；拿到隧道地址、非 429 退出、启动超时、spawn 失败、切换到固定域名 provider 或冷却过期后停机时清零计数。
  - **状态与界面**：状态文件与 `GET /api/execution-tunnel` 新增 `retryAt`（下次自动重试时间 ISO，普通崩溃退避同样携带）与内部 `rateLimitedUntil`；控制台「远程控制」错误提示按 `retryAt` 追加「约 N 秒后自动重试」（随 4 秒轮询刷新）。
- **测试**：`test/execution-tunnel.test.js` 新增 3 项（429 中文提示、30s→60s→120s 退避、off→on 不绕过冷却、拿到地址后恢复普通 1s 退避；退避翻倍与封顶；429 冷却跨桥接重启保持），状态测试补 `retryAt: ''` 断言；全量 `node --test test/*.test.js` **659 项：565 通过、94 平台跳过（Windows 本机）、0 失败**。
- 版本号升至 0.3.46（引擎 0.2.71 不变，引擎资产仍指向 v0.3.45）；README、docs/install、docs/capabilities、docs/console、docs/remote-control、docs/remote-control-design、docs/faq 同步。

## 0.3.45（引擎 0.2.71：Statsig bootstrap 按客户端类型过滤，后台 CLI worker 的 false 不再污染 gate memory；local 回退以桌面 gateMirror 兜底，修复 issue #64 第四次被踢回旧窗口）

- **现象**（issue #64 第四次跟进）：升级到 0.3.43/0.3.44（引擎 0.2.70）后真机再次复现被踢回内置 Agents Window：
  - 桌面端 `BootstrapStatsig`（`user_id=auth0|user_0…`）把 `molten_agents_window` / `molten_agents_window_open_beta` 评估为 `true` 并写回 `statsig-gate-memory.json`；仅 10 秒后台批处理进程（先 10 次匿名 `user_id=-`，再连续 8 次同一主账号）返回 `false` 触发 60 秒防抖挂起，96 秒后下一波同账号 `false` 正式确认，记忆被覆写为 `false`；
  - 随后网络瞬时失败触发 `local` 回退，7ms 后客户端记录 `Agents Window opens the built-in Agents Window` 并关闭 Molten；而同一时刻 `state.vscdb` 的 `cursor.agentsWindow.gateMirror` 与 `workbench.experiments.statsigBootstrap` 始终为 `true`。
- **根因**：上游对 Molten gates 的评估依赖客户端类型：桌面端（Windows IDE `x-cursor-client-type: ide`、Molten `molten-glass` / Statsig user `clientType: "glass"`）评估为 `true`；本机后台常驻的 `cursor-agent` CLI worker（`index.js` / `connect-pool-worker.js` 的 `BootstrapStatsig` 请求固定带 `x-cursor-client-type: cli`，Statsig user 固定 `custom.clientType = "cli"`）携带同一主账号时评估为 `false`。引擎 0.2.70 的写入准入不检查客户端类型，CLI worker 每 1–3 分钟的周期性 `false` 满足全部准入条件（真实 Authorization、主账号 `userID`、`hash_used=djb2`、非空 gate），间隔 >60 秒的第二轮 `false` 即击穿确认防抖。
- **修复（引擎 0.2.71 / `cursor-byok-enhanced` `8ef9092`）**：
  - **客户端类型准入（`cursor/services/analytics.rs`）**：`GateMemoryContext` 新增 `client_type`（入站请求头 `x-cursor-client-type`，trim + 小写）；请求头或响应 `user.custom.clientType` 任一为 `cli` 的 bootstrap 不写记忆、不记 `pending_false_since_ms`、不确认 `false`；缺失/未知客户端类型保持 fail-open，桌面端与未来桌面类型不受影响。
  - **日志**：`serving Cursor Statsig bootstrap` 增加 `client_type`（响应 `user.custom.clientType`，本地回退 `-`）；`updated Statsig gate memory` / `delaying unconfirmed false Statsig gate update` 同时输出 `client_type`。
  - **`local` 回退 gateMirror 兜底（`local_app/account.rs` + `analytics.rs`）**：`local_response` 改为异步并读取 `cursor.agentsWindow.gateMirror`；`primary_agents_window_gate_mirror()` 只读校验 mirror `authId` 与主账号一致（`gate` 必须为布尔、缺省 `openBeta` 按桌面解析语义视为 `false`，busy timeout 500ms，失败返回 `None`）；同账号时 `mirror=true` 纠正记忆中缺失或已污染的 `false`，`mirror=false` 不覆盖已记住的 `true`（保留 60 秒二次确认防抖）；记忆缺失或其他账号以 mirror 为准；无 mirror / 主账号不可读保持原行为；`local_config()`（虚拟账号缓存）不读 mirror。
- **构建与资产**：四个构建脚本与 CI 固定 `engine-0.2.71`（commit `8ef90926e4cf989c74a3c0f1414de796d53dfaf3`），五平台引擎重建（darwin arm64/x64 来自 engine-assets 工作流 run 52114495599 产物，linux x64/arm64 与 win32-x64 本机 Docker builder 构建并校验）；`integrity.json` `engineVersion` 0.2.71、各平台摘要与 `engineAssets` 更新指向 `v0.3.45`。
- **验证**：引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（**542 passed / 0 failed / 7 ignored**，新增 analytics 3 + account 1 + statsig 集成 2）；隔离引擎真机实测（0.2.71 win32-x64 真实二进制 + 回环模拟上游 + 临时 `state.vscdb` 主账号夹具）**54/54 检查通过**，覆盖桌面 `glass` 种子、CLI 批次（请求头/响应 `cli`）不改记忆不记 pending、单一信号也拦截、桌面 `false` pending 与过期间隔确认、回拨后 CLI 仍不能确认、`local` 回退 JSON 编码 + mirror 纠正/保留/他账号忽略/缺失填充、proto 路径与日志 `client_type` 字段；桥接 `node --test test/*.test.js` **656 项：562 通过、94 平台跳过（Windows 本机）、0 失败**；DRY_RUN 五平台资产校验通过。
- 版本号升至 0.3.45（引擎 0.2.71）。

## 0.3.44（引擎 0.2.70 不变：兼容 Magpie 0.1.7837+ Bun 运行时目录迁移，修复控制台升级/重启报「找不到 Magpie 的运行环境」）

- **现象**（issue #68）：macOS 将 Magpie 升级到 0.1.7837 后，从控制台重启/升级桥接插件（v0.3.41 → v0.3.42）时旧桥先被停止，安装任务以退出码 1 结束（`install-job.log` 报「找不到 Magpie 的运行环境」），更新与启动同时失败；手动 `ln -s "$HOME/.config/magpie/runtimes/bun" "$HOME/.cache/magpie/bun"` 后可正常完成安装。
- **根因**：Magpie 0.1.7837 将托管 Bun 运行时从 `~/.cache/magpie/bun` 迁至 `~/.config/magpie/runtimes/bun`（`<版本>/magpie-bun` 与 `state.json` 的布局不变）；0.3.43 及以前 `setup.command` 只探测旧目录，`control/server.js` 的 `installerCommand()` 也没有把控制台宿主正在使用的 `process.execPath` 通过 `MAGPIE_BUN` 透传给 `setup.command`；控制台升级链路（分离 worker）先停旧桥再启动安装器，找不到运行时后服务即不可用。
- **修复**：
  - `setup.command`：按 `${XDG_CONFIG_HOME:-$HOME/.config}/magpie/runtimes/bun` → `$HOME/.config/magpie/runtimes/bun` → `${XDG_CACHE_HOME:-$HOME/.cache}/magpie/bun` → `$HOME/.cache/magpie/bun` 顺序探测托管 Bun（每个目录取首个可执行 `*/magpie-bun`，选中目录交给 `state.json current` 解析版本），`MAGPIE_BUN` 与包内 `bin/runtime` 的优先级不变；保持 macOS 自带 bash 3.2 兼容。
  - `control/server.js`：新增 `installerHostEnv()`；`installerCommand()` 在非 Windows、未显式设置 `MAGPIE_BUN` 且 `process.execPath` 可执行时返回 `{MAGPIE_BUN: process.execPath}`；`startInstallJob`、`startDetachedSetup` 与状态探测 `runStatus` 的 spawn 环境合并该变量（显式 `MAGPIE_BUN` 优先），`update-worker.js` 原样继承。
- **测试与文档**：新增 `test/setup-command.test.js` 8 项（bash 语法、新版目录命中并按 `state.json current` 选版本、旧版目录回退、新旧并存新优先、新目录无可执行文件时回退旧目录、XDG 未设置时 `~/.config` 兜底、两者皆无报原文错误、显式 `MAGPIE_BUN` 优先；无 bash 的平台自动跳过，macOS/Ubuntu CI 执行）；`test/control.test.js` 新增 `installerHostEnv` / `installerCommand` 透传与优先规则、非 Windows 安装任务环境透传用例；本机 Git Bash 对 7 个目录布局场景实测通过（修复前「仅新版布局」复现退出码 1）；`docs/faq.md` 增加排障条目与临时软链绕过说明。
- 版本号升至 0.3.44（引擎 0.2.70 不变，引擎资产仍指向既有 v0.3.43 Release）。

## 0.3.43（引擎 0.2.70：BootstrapStatsig gate memory 写入准入、账号隔离与 false 确认防抖，修复 issue #64 再次被踢回旧窗口）

- **现象**（issue #64 再跟进）：升级到 0.3.36（引擎 0.2.69）后 Connect-JSON 解码报错消失、Molten 窗口正常走 `source="upstream"`，但仍复现被踢回旧版内置 Agents Window（审核者 48 小时内 3 次）：
  - `statsig-gate-memory.json` 被覆写为 `{"molten_agents_window":false,"molten_agents_window_open_beta":false}`，而同一时刻 Cursor 自己落盘的 `~/.grok/build-desktop/cloud-blobs/statsig-bootstrap.json` 与 `state.vscdb` 的 `cursor.agentsWindow.gateMirror` 均为 `true`；
  - `engine.log` 在 4 秒内捕获 12 次 `BootstrapStatsig` 突发响应（`hash_used="djb2"` 全量 gate）把两个 Molten gate 评估为 `false`，另有多次 `hash_used=""` 仅剩引擎 6 个补丁 gate 的空表响应；网络抖动触发 `local` 回退后 9ms 客户端记录 `Agents Window opens the built-in Agents Window` 并关闭 Molten。
- **根因**：引擎 `cursor/services/analytics.rs::remember_molten_gates` 对任意成功解码的 2xx 上游 bootstrap 无条件覆写 gate memory：空表响应两个 Molten gate 为 `None` 被写成 `{}` 清空记忆；不同评估上下文/账号的 `false` 响应可直接覆盖已确认的 `true`，随后 `local` 回退读到空记忆或 `false` 把客户端切回内置窗口。
- **修复（引擎 0.2.70 / `cursor-byok-enhanced` `6dce921`）**：
  - **写入准入（`analytics.rs`）**：仅当请求带真实 `Authorization`（非本地虚拟账号 token）、响应 `hash_used` 非空且非 `none`、`user.userID` 非空且非 `local_ultra`/匿名，并可读取主账号时与 `state.vscdb` 的 `authId` 一致才更新记忆；缺失的 gate 保留旧值、空表/无 Molten gate 响应完全不更新。
  - **账号隔离**：`GateMemory` 增加账号指纹（SHA-256 前 16 位，不落盘明文 userID），账号切换时重置为新账号记忆。
  - **false 确认防抖**：任何 `false` 观察先记录 `pending_false_since_ms`，间隔 ≥60 秒再次观察到 `false` 才写入；期间保持已确认的 `true`，收到 `true` 立即清除 pending；突发响应只算一次待确认。
  - **主账号识别（`local_app/account.rs`）**：新增只读 `primary_account_auth_id()`（依次读取 `cursorAuth/cachedScopedProfile` → `cursor.agentsWindow.gateMirror` → `cursor.agentsWindow.requestAccount` 的 `authId`，busy timeout 500ms，缺失/被占用/损坏安全返回 `None`）；`CURSOR_BYOK_CURSOR_STATE_DB` 仅用于测试隔离。
  - **日志可见性**：`serving Cursor Statsig bootstrap` 增加 `molten_agents_window`、`molten_agents_window_open_beta` 实际布尔值与脱敏 `user_id` 前缀（前 12 字符 + `…`）；记忆更新、延迟未确认 `false`、忽略非主账号响应输出结构化日志。
- **构建与资产**：四个构建脚本与 CI 固定 `engine-0.2.70`（commit `6dce92121495f2e6ec9c3c2460efbcde76e5041e`），五平台引擎重建；`integrity.json` `engineVersion` 0.2.70、各平台摘要与 `engineAssets` 更新指向 `v0.3.43`。
- **验证**：引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（**536 passed / 0 failed / 7 ignored**，新增 analytics 6 + account 1 + statsig 集成 1）；隔离引擎真机实测（0.2.70 win32-x64 真实二进制 + 回环模拟上游 + 临时 `state.vscdb` 主账号夹具）**40/40 检查通过**，覆盖真实账号 `true` 种子、空表不清空、他账号/未认证 `false` 忽略、主账号突发 `false` 保持 `true` 并记 pending、网络失败 JSON local 回退仍返回 `molten=true`、过期间隔后二次 `false` 确认写入；桥接 `node --test test/*.test.js` **645 项：560 通过、85 平台跳过（Windows 本机）、0 失败**；DRY_RUN 五平台资产校验通过。
- 版本号升至 0.3.43（引擎 0.2.70）。

## 0.3.42（引擎 0.2.69 不变：远程控制显示设置、字体/缩放比例与双指捏合缩放，全档位样式适配）

- **背景**：远程控制页此前只有主题切换，手机上查看长会话时无法按需放大或缩小界面；本批新增显示设置入口、字体大小与缩放比例两个偏好，以及手机双指捏合缩放，并让 50%–320% 各档位下的排版保持可读、可控。
- **设置与同步（`control/execution-ui-settings.js`）**：新增 `fontSize`（80%–160%）与 `zoom`（50%–200%）两个设置键，服务端按 5% 步进归一化、越界钳制、非法类型返回 400；沿用 `GET/PUT /api/execution/settings` 与 `migrate` 多设备同步，localStorage 作为首屏缓存。
- **显示设置面板（`control/execution.html` / `execution-ui.js`）**：顶栏与侧栏头部新增「显示设置」按钮（滑块图标），面板含字体大小与缩放比例两个自由滑块、当前百分比与总缩放提示、「恢复默认」与「完成」；拖动即时预览，松手后写入服务端同步；桌面为 Dialog、手机为 Bottom Sheet；打开时同步禁用底下的自定义下拉浮层。
- **整体缩放层（`execution.css` / `execution-ui.js`）**：字体大小与缩放比例均为整体界面缩放、相乘生效（`html { zoom: var(--cx-zoom) }`，总倍率 0.4–3.2）；所有 `dvh/vh/vw` 视口单位与安全区 `env(safe-area-inset-*)` 统一除以 `--cx-zoom` 补偿；JS 侧 fixed 浮层定位（`/` 与 `@` 菜单、下拉选择器、项目菜单、拖动 ghost、跳转按钮）、侧栏拖宽、会话左滑位移、文件查看器定位与 `--cx-composer-h` 均按视觉→布局坐标换算；跳转按钮改由实测输入框位置驱动 `--cx-jump-bottom`，始终浮在输入岛上方且不遮挡输入行。
- **手机双指捏合**：页面内接管两指触摸调整「缩放比例」（rAF 节流实时预览，松手吸附 5% 步进后保存并同步），阻止浏览器原生缩放（含 iOS `gesturestart` / `gesturechange` / `gestureend`），第二指落下时立即取消会话卡左滑；粗指针设备（平板、横屏手机等）同样启用。
- **全档位样式适配（有效宽度 = 视口宽 / `--cx-zoom`）**：
  - 桌面有效宽度 ≤860px 进入紧凑模式：隐藏侧栏、菜单按钮呼出浮层侧栏、隐藏页脚；紧凑叠加极窄有效宽度时浮层侧栏整体纵向滚动，避免头部占满后看不到项目与会话。
  - tight（≤340px）：摘要统计与表单栅格改单列、长数值换行显示；手机侧栏头部按「品牌行 → 图标行 → 收起/跟随行」整齐排布（隐藏主机标签等次要信息、显示设置并入图标行）；项目行隐藏拖动与新建按钮、保留名称/计数/菜单；手机会话行隐藏行内操作按钮（保留左滑）；筛选胶囊换行；输入行隐藏上下文圆环，摘要只保留模式 + 模型（省略号）。
  - ultra（≤210px）：隐藏「+」引用按钮与次要顶栏/侧栏入口；摘要只保留模式胶囊；新建会话与弹窗底部按钮纵向占满；弹窗标题与按钮不换行。
  - 细节修复：主机标签改为可省略文本、弹窗标题省略、摘要统计栅格改为自适应列数、会话标题/活跃会话省略、左滑操作区仅在滑动/展开时显示（消除高倍率下圆角边缘底色透出）；100% 基准样式保持不变。
- **测试与文档**：`test/execution.test.js` 新增显示设置规范化、接口往返、静态契约与全档位适配断言；更新 README、`docs/console.md`、`docs/remote-control.md`、`docs/capabilities.md`；全量测试 645 项（通过 616，跳过 29，失败 0），Chromium 桌面 80%–320%、手机模拟 100%–320%、纯字体 160%、320px 窄屏与 900px 窄窗 × 320% 边缘场景逐屏核对无横向溢出与控件越界。
- 版本号升至 0.3.42（引擎仍为 0.2.69，引擎资产不变）。

## 0.3.41（引擎 0.2.69 不变：远程控制动态密码（Authenticator App），每连接密钥独立绑定）

- **背景**：连接密钥与 `#k=` 链接是静态 bearer 凭据——链接被转发、截图或日志泄漏后，拿到链接的人都能直接进入远程控制页。本批为每个连接密钥加入可选的 TOTP 动态密码（RFC 6238，标准 Authenticator App：Microsoft Authenticator / Google Authenticator / 1Password 等；**无需域名、无需外网、离线校验**），并在控制台按密钥配置认证方式。
- **协议层（`lib/totp.js`，零依赖）**：Base32（RFC 4648，无填充）160-bit 密钥；6 位 / 30 秒 / HMAC-SHA1（App 公共子集）；`verifyTotp` 支持 ±1 步时钟容错、`timingSafeEqual` 比较、按时间步防重放（`lastStep`）；`otpauth://` URI（issuer/account 仅展示标签）；恢复码（8 个 `XXXX-XXXX`，sha256 哈希存储）；RFC 6238 Appendix B 六个测试向量全部通过（`test/totp.test.js` 6 项）。
- **存储层（`lib/execution-totp.js` + `<config>/execution-totp.json`，0600）**：每个连接密钥一条记录 `{secret, boundAt, lastStep, recovery[], pending?}`；secret 不进 `bridge-settings.json`、不进日志/诊断包、任何接口不回显（只返回 `{bound, boundAt, recoveryRemaining, pending}` 状态）；认证方式要求动态密码但绑定不可用/文件损坏时 **fail-closed**（503 `totp_unavailable`）；`begin` 写 pending（已有 confirmed 绑定在确认前保持有效）、`confirm` 用 6 位码确认（15 分钟 TTL）并一次性返回 8 个恢复码、`cancel` 只删 pending、`remove` 删整条。
- **设置与认证方式**：`bridge-settings.json` 的 `executionAccessKeys[]` 新增 `authMode`：`key`（默认，仅连接密钥，与原来一致）/ `totp`（**仅动态密码**：`#k=` 链接/密钥只识别设备，登录必须 6 位动态码或恢复码）/ `key+totp`（**连接密钥 + 动态密码** 双因素）。`totp` / `key+totp` 需先绑定（`POST /api/execution-keys` 的 `update` 校验，未绑定 400「请先为该密钥绑定动态密码」）；绑定确认成功后默认自动置 `key+totp`，可随时在控制台切换三档。
- **执行服务（`control/execution-server.js`）**：`POST /api/execution/auth` 在连接密钥/会话 Cookie 判定后，对 TOTP 模式读取 body `{totp}`（6 位动态码或一次性恢复码）：缺失 → `401 {code:'totp_required', mode}`（不记失败）；无效 → `401 {code:'totp_invalid'}` 并走现有 `authBuckets` 节流（10 次/分钟 → 429 + 30s、100ms 延迟）；配置不可用 → `503 {code:'totp_unavailable'}`；成功 → 发 token + Cookie。`totp` / `key+totp` 模式下 Header key 不再直接授权普通 `/api/*`（需换到已验证的 Cookie 会话）；`key` 模式行为不变。验证成功推进 `lastStep`（同一时间步不可重放），恢复码用一次即作废。
- **Cookie v2**：`bridge_exec_session` 的 HMAC 由 `v1:<keyId>` 升级为 `v2:<keyId>:<fingerprint>`（fingerprint = 已确认 secret 的 sha256 前 16 位 hex，无绑定为 `none`）——绑定 / 重新绑定 / 解绑后旧 Cookie 下一次请求即 401；升级后旧 v1 Cookie 一律失效，需重新登录一次（输入连接密钥或重新扫码）。
- **控制台**：密钥行新增「认证方式」分段切换（三段按钮：仅连接密钥 / 仅动态密码 / 连接密钥 + 动态密码；未绑定时后两档呈灰态，点击直接打开绑定对话框）与绑定状态（状态点：未绑定灰 / 已绑定绿；剩余恢复码）、「绑定动态密码 / 重新绑定 / 解绑」；认证方式行以虚线与上方操作分隔；公网访问「方式」下拉改用控制台统一的 `.field.select` 自绘箭头样式并限制最大宽度 420px（不再使用原生 select 外观、不再拉满整行）；绑定对话框 `#executionTotpDialog` 本地离线渲染 `otpauth://` 二维码（复用 `control/qr.js`）、显示手动密钥、6 位确认框，成功后一次性展示 8 个恢复码（可复制）；`GET/POST /api/execution-totp`（`begin / confirm / cancel / remove`，`settingsQueue` 串行）；`overview.executionTotp` 返回脱敏绑定状态；删除连接密钥时同步清理 TOTP 记录；解绑后认证方式回落 `key`。
- **复核修正（交互与样式全面复核）**：绑定对话框加入并发保护——确认请求在途时锁定取消/Esc/重复 Enter（不会丢失一次性恢复码），生成二维码期间禁用输入与确认，同一密钥关闭后立即重开以请求序号丢弃过期响应并串行「取消 → 生成」；`done` 步骤隐藏空页脚并聚焦「我已保存，完成」、状态行播报成功；对话框内复制反馈改为显示在对话框状态行（此前写到被遮罩挡住的卡片底部），密钥加载完成前禁用复制按钮；绑定/完成步骤补 flex 间距、空二维码占位隐藏；分段切换 hover 不再盖掉选中态底色，未绑定两档改为可点击（直接进入绑定）并呈灰态；`execution-totp.json` 损坏时仍可切回「仅连接密钥」（按保存的 `authMode` 渲染选中态）；确认成功提示按实际认证方式显示；执行页动态码步骤新增「使用恢复码」切换（数字键盘 ↔ 文本输入、限长/占位/文案同步）、提交中锁定侧链链接与重复提交、迟到 401 不再重置正在填写的动态码步骤、仅动态密码副标题改为「该设备仅用动态密码验证」；窄屏（≤620px）分段控件可折行；「本机主机名」的说明文字改用标题旁 `?` 提示（默认不再常显整段说明，悬停/点击显示）。
- **修复手机端动态码步骤被切回密钥输入**：在「仅动态密码 / 连接密钥 + 动态密码」模式下，页面先显示「需要动态密码」，但用户切到 Authenticator 再切回浏览器（`visibilitychange → pollSoon → poll`）时，轮询请求 401 的失败分支会 `resetAccessFlow()` 并把遮罩重置成「需要连接密钥」；现登录门显示期间暂停轮询（`poll()` / `pollSoon()` 守卫，`state.awaitingAccess` 时直接返回），轮询失败分支遇已打开的动态码步骤不再重置，并让 `enterTotpStep(mode, key)` 显式携带识别设备的密钥（防止并发重置丢失 `#k=` 密钥导致提交时报「连接密钥已失效」）；同一修复补充 `noteAccessRequired()`（登录门可见期间不再重置步骤）、`poll()` 在门显示时直接跳过。**手动切换兜底**：动态码步骤点「使用其他连接密钥」回到密钥输入（已识别设备的密钥预填并暂存在内存中，直到登录成功），密钥步骤出现「改用动态密码」胶囊按钮可一键切回动态码输入（纯本地切换，提交时再校验）；无效密钥会清除记忆并隐藏入口。验证：390×844 视口复现（`visibilitychange` 前「需要动态密码」→ 后变「需要连接密钥」），修复后连续触发两次仍保持动态码步骤且可正常登录；`#k=` 链接与手动输入密钥两条路径均通过。
- **纯地址链接与三模式输入登录**：控制台不再把连接密钥拼进 URL——地址行、复制按钮、二维码、页头「远程控制」按钮与 `/api/open` 的 `execution` 目标全部为纯地址（`executionOpenUrl` 不再拼 `#k=`；移除 `executionWithKey`/`withExecutionAccessKey` 与每行「复制链接」按钮，控制台说明文案同步）；手机登录遮罩顶部先选三种模式「连接密钥」「动态密码」「连接密钥 + 动态密码」（分段标签，`localStorage['bridge-execution-access-mode']` 记住上次模式，默认连接密钥），再按模式显示输入框；「动态密码」模式无需密钥——`POST /api/execution/auth` 无 key 头且 body `{totp}` 时遍历「已启用且 `authMode=totp`」的密钥逐一校验（6 位码与恢复码均可，`key+totp` 永不匹配，无此类设备 401 `totp_not_configured`，错误 401 `totp_invalid` 共用节流）；「连接密钥」模式输入需要动态码的设备密钥时按 `totp_required` 自动切到「动态密码」（仅动态密码设备）或「连接密钥 + 动态密码」（双因素，预填密钥）；「连接密钥 + 动态密码」模式同屏两个输入框一次提交；旧 `#k=` 链接仍兼容（读取后清 hash，同样自动进入对应模式）；新增 3 项服务端单测（无密钥动态码登录含恢复码与重放、`key+totp` 密钥不被无密钥动态码匹配、多密钥下按码匹配到对应仅动态密码设备）；验证：390×844 手机视口实测三模式切换、自动切换（仅动态密码 →「动态密码」、双因素 →「连接密钥 + 动态密码」并预填密钥）、无密钥动态码登录、模式记忆与旧 `#k=` 链接进入双因素模式。
- **手机端登录遮罩样式复核（对齐执行页移动端设计语言）**：≤860px 时遮罩卡片圆角 24px（与 Bottom Sheet 一致）、间距与标题字号放大（21px）、输入框 46px 高 + **16px 字号**（避免 iOS 聚焦自动缩放）、提交按钮 46px（14.5px 字号）、底部加安全区留白；「使用恢复码 / 使用其他连接密钥」由小号下划线文本改为胶囊按钮（桌面 30px、手机 40px 触控高度）；提示行按语义着色——默认灰为提示（如「请输入连接密钥」「正在验证…」不再显示为红），`data-tone="error"` 才为红错误；动态码/恢复码输入值加等宽字距；恢复码模式副标题单独文案；桌面端尺寸不变（输入 44px / 14px、卡片 400px）。
- **执行页（`control/execution-ui.js` / `execution.html` / `execution.css`）**：带 `#k=` 的链接或手动密钥提交后若收到 `totp_required`，同一遮罩切到「需要动态密码」步骤（`autocomplete="one-time-code"`，接受 6 位动态码 / 恢复码）并显示「使用其他连接密钥」返回；`totp_invalid` / 429 / 503 / 连接密钥失效分别提示；两步流程中连接密钥只保存在内存。
- **文档**：`docs/remote-control.md` 新增「3.1 动态密码（Microsoft 等）」及排障/安全/文件说明；`docs/remote-control-design.md` 新增 §6.9、Cookie v2 规格、字段/接口/文件表；`README.md`、`docs/console.md`、`docs/capabilities.md` 同步。
- **测试**：新增 `test/totp.test.js`（6 项：base32、RFC 6238 向量、±1 窗口、防重放、otpauth URI、恢复码）与 `test/execution-totp.test.js`（10 项：存储 0600/状态脱敏/损坏 fail-closed、重绑保持旧密钥与取消、防重放与恢复码一次性、`key+totp` 与 `totp` 登录、重绑/解绑撤销旧 Cookie、缺失绑定/损坏存储 503、错码节流与合法码不被误伤、恢复码登录、控制台 API begin/confirm/模式切换/解绑/删除清理）；`test/bridge-settings.test.js` 补 `authMode` 断言；`test/execution-totp.test.js` 追加 3 项（无密钥动态码登录含恢复码与重放、`key+totp` 密钥不被无密钥动态码匹配、多密钥按码匹配到对应仅动态密码设备）；`test/execution.test.js` 的 `executionOpenUrl` 断言改为纯地址。新增 `test/execution-access.test.js` 2 项退出登录测试（logout 让会话 Cookie 过期且不要求有效会话、Cookie 立即失效后 API 401）与 `test/execution-tunnel.test.js` 3 项通知触发测试（手动标记绕过冷却、新监管器首轮立即发送、desired off→on 与配置签名变化绕过）；全量 `node --test test/*.test.js` **643 项：614 通过、29 平台跳过（macOS 本机）、0 失败**。
- **隔离环境真实浏览器冒烟**：临时 `CURSOR_BRIDGE_HOME` 启动控制台（13580）与执行服务（13590）：控制台新增密钥 →「绑定动态密码」二维码/手动密钥/6 位码确认 → 一次性恢复码 → 认证方式三档切换（未绑定时后两档呈灰态，点击打开绑定对话框）→ 解绑二次确认 → 回退「仅连接密钥」；执行页 `#k=` 链接自动进入「需要动态密码」步骤（连接密钥输入隐藏、hash 已清）、错误动态码提示、正确动态码后遮罩消失、HttpOnly Cookie 对 `document.cookie` 不可见、`execution-totp.json` 的 `lastStep` 推进（防重放持久化）。
- **说明与已知取舍**：确认绑定后的同一步长内该 6 位码仍可用于首次登录（`lastStep` 从 0 起，保留「刚绑完即用」体验）；`execution-totp.json` 的读改写（验证推进 `lastStep`/消耗恢复码与控制台绑定写入）没有额外跨进程锁，极端并发下可能丢一次写入（`atomic` 保证文件不损坏，单用户场景风险低）；TOTP 属于持有设备因素，推荐「连接密钥 + 动态密码」双因素。
- **退出当前连接，重新连接**：执行页新增「退出」按钮（手机列表页在侧栏顶部 `#sidebarLogout`、桌面与手机详情页在右上角 `#logoutBtn`，与主题切换同尺寸的图标按钮，沿用现有「本机主机名」等图标的样式）；点击调用新增的 `POST /api/execution/auth/logout`，服务端回应 `Set-Cookie: bridge_exec_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`（远程 HTTPS 加 `Secure`）让本机会话过期，页面清空内存 token 后刷新回到登录遮罩（保留上次记忆的三种模式，可立即重新输入连接密钥或动态密码）；该接口不要求有效会话（可清理已失效 Cookie），只影响当前浏览器，不吊销其他设备。
- **地址变化邮件通知：保留冷却逻辑，补全触发点（手动操作绕过冷却）**：10 分钟冷却继续保留，但只用于合并崩溃退避、45 秒启动超时等自动重启造成的换址；以下手动操作产生的新地址立即发信，不再被冷却窗口吞掉——重启桥接控制台（新监管器进程，`forceNotify` 初始为真）、启动 / 重启隧道（`reconcile` 中 desired `off → on`）、修改隧道方式 / 执行端口 / 命名隧道 Token / 配置路径等导致重启（配置签名变化置 `forceNotify`）、控制台路由调用标记文件 `execution-tunnel.notify`（`requestExecutionUrlNotify(root)`，覆盖 `/api/execution-tunnel/start|restart` 与 `/api/execution-service/start|stop|restart`）；发送成功后清除 `forceNotify`，失败重试与暂停逻辑不变。新增 3 项单测（手动标记绕过冷却、新监管器首轮立即发送、desired off→on 与签名变化绕过）。
- 版本号升至 0.3.41（引擎仍为 0.2.69，引擎资产不变）。

## 0.3.40（引擎 0.2.69 不变：多主机控制台主机名称与地址变化邮件主机标识）

- **背景**：多台电脑运行桥接控制台并共用同一通知邮箱时，控制台界面与地址变化邮件无法区分是哪台主机。
- **主机名称设置**：`bridge-settings.json` 新增 `hostLabel`（≤60 字符，自动去首尾空白、拒绝控制字符；留空回退 `os.hostname()`）；`bridge-settings.js` 新增 `validHostLabel()` 与 `hostIdentity()`（返回 `{name, system, custom}`）统一主机身份。每台电脑各自保存在本机设置中，互不影响。
- **控制台**：页头标题旁新增主机名徽标（`#hostBadge`，悬停显示系统主机名）并写入浏览器标签页标题（`<主机名> · Grok Build（Cursor）· Magpie Bridge 控制台`），多台电脑的标签页可一眼区分；「远程控制」卡片顶部新增「本机主机名」设置（显示系统主机名与是否使用自定义名称，留空即恢复系统主机名，保存后即时刷新徽标；状态轮询不覆盖未保存输入）。`/api/status` 的 `overview.host` 返回主机身份。
- **手机执行页**：侧栏品牌行与详情顶栏新增主机名徽标（`#sideHostTag` / `#topHostTag`），浏览器标签页标题同步带主机名；`GET /api/execution/state` 的完整与 `unchanged` 响应均携带 `host`，控制台修改主机名称后已打开的页面下一轮轮询即更新，无需刷新。
- **地址变化邮件**：主题带主机名称（如 `【Grok Build 桥接】办公室 Mac · 快速隧道地址已更新`），正文新增 `主机：<名称>（系统主机名）` 行（自定义名与系统主机名相同或未设置时只写一次）；测试邮件同样带主机名称。未设置主机名称时使用系统主机名。
- **快速隧道启动超时兜底**：快速隧道子进程启动后 45 秒（`QUICK_START_TIMEOUT_MS`）仍未抓到地址时——真机实测发现 cloudflared 可通过 precheck 但卡住无输出、进程存活且 0% CPU、长期停在「启动中」——监管器终止该进程、记录 `lastError`「快速隧道启动超时（45 秒内未分配到地址），正在自动重启」、`restarts+1`，并按崩溃退避（1s→30s）重新拉起；恢复取得地址后正常触发地址变化通知。
- **测试**：`test/bridge-settings.test.js` 新增 1 项（`hostLabel` 校验与 `hostIdentity` 回退）、`test/mail-notify.test.js` 新增 1 项（主题/正文主机名、去重与退化）并更新既有断言、`test/execution.test.js` 新增 1 项（执行状态 `host` 含 unchanged 与清除回退）并补充状态断言、`test/execution-tunnel.test.js` 新增 2 项（`/api/status` 主机身份与自定义保存/清除；快速隧道启动超时终止并按退避重启），三处完整设置断言补 `hostLabel: ''`。全量 `node --test test/*.test.js` **619 项：590 通过、29 平台跳过（macOS 本机）、0 失败**；隔离控制台与执行服务用真实浏览器冒烟（主机名徽标、标签页标题、自定义保存/清空回退、执行页侧栏与顶栏徽标）通过；真机实测控制台自定义主机名、测试邮件与换址通知邮件均带主机名（`办公室 Mac`）。
- 版本号升至 0.3.40（引擎仍为 0.2.69，引擎资产不变）。

## 0.3.39（引擎 0.2.69 不变：快速隧道地址变化邮件通知）

- **背景**：Cloudflare 快速隧道每次重启（崩溃自动重启、桥接重启、重新开启、端口变更）都会分配新的随机 `trycloudflare.com` 地址；不在电脑旁时无法及时获知新地址。本批为快速隧道加入「地址变化邮件通知」，把新地址发送到用户自己的邮箱。
- **配置与密钥**：`bridge-settings.json` 新增 `executionNotifyEmail`（off/on）、`executionNotifyEmailTo`（收件邮箱，留空发给发件邮箱）、`executionNotifySmtpHost`、`executionNotifySmtpPort`（默认 465，1–65535）、`executionNotifySmtpUser`（发件邮箱/SMTP 账号）；设置严格校验邮箱、主机与端口（非法值读取回退默认、保存拒绝）。SMTP 授权码/应用专用密码存 `<config>/execution-tunnel-mail.json`（0600），不进设置 JSON、不进日志、接口只回 `passwordSet`。
- **投递（`lib/mail-notify.js`，零新依赖）**：用本机 `curl` 发信——465 端口走 `smtps://` 隐式 TLS，其它端口走 `smtp://` + `ssl-reqd`（强制 STARTTLS）；固定 `login-options = "AUTH=LOGIN"`（实测 QQ SMTP 对 curl 默认协商的 AUTH PLAIN 答复异常而拒绝，AUTH LOGIN 返回 235 并可正常投递）；配置经 stdin（`--config -`）交给 curl，授权码不进 argv 也不落持久文件；RFC 2047 编码 UTF-8 主题、base64 正文、CRLF 头与 Message-ID；临时邮件文件在私有临时目录（0600）并于发送后清理；15 秒超时与简明失败信息（截取 curl 退出码与 stderr 尾部）。邮件正文只含裸地址、原地址、变更时间、隧道重启次数，**不含 `#k=` 连接密钥**。
- **触发与去重（`lib/execution-tunnel.js`）**：仅快速隧道触发（固定域名不变，不通知）；首次拿到地址与每次换址都通知；`execution-tunnel.json` 持久化 `lastNotifiedUrl`/`lastNotifyAt`/`lastNotifyError`/`pendingNotifyUrl`，同址重打不重发、跨桥接重启不重复；**10 分钟冷却窗口**内多次换址只保留最新待发地址，冷却结束由下一轮 reconcile 补发；发送失败约 60 秒后重试、最多 3 次（新地址到达重置），连续失败后暂停自动重试、修改通知配置（服务器/端口/账号/收件/授权码）后恢复；未开启/未启用访问控制/停止时不发送，配置不完整或未保存授权码时记录明确错误；发送 fire-and-forget，不阻塞隧道状态机。
- **控制台**：「② 公网访问」新增「地址变化邮件通知（快速隧道）」折叠区：开关、SMTP 服务器（QQ/163/Gmail 候选）与端口、发件/收件邮箱、「保存授权码/清除」、保存通知设置、发送测试邮件，并显示配置不完整、最近已通知地址与时间、冷却中待发送地址、最近错误；快速隧道步骤说明补充邮件通知。`GET /api/execution-tunnel` 增加 `notify` 对象；新增 `POST/DELETE /api/execution-tunnel/mail-password`、`POST /api/execution-tunnel/test-mail`。
- **测试**：新增 `test/mail-notify.test.js`（8 项：授权码文件与 0600、配置校验、新旧地址正文与无密钥、MIME 编码与防头注入、curl 配置/授权码不进 argv/STARTTLS/失败与超时/临时文件清理、通知与测试邮件文案）；`test/execution-tunnel.test.js` 新增 5 项（首次与换址通知 + 冷却合并最新地址、失败记录与重试、连续失败暂停与配置变更恢复、默认关闭/缺配置/固定域名不通知、邮件 API 保存不回显与测试邮件）并补充状态断言；`test/bridge-settings.test.js` 新增 1 项（默认值、归一化与严格校验）。全量 `node --test test/*.test.js` **614 项：585 通过、29 平台跳过（macOS 本机）、0 失败**；真实 QQ 邮箱实测投递成功（`smtp.qq.com:465` + QQ 授权码，AUTH LOGIN 235 / 250 收件；实测中发现并修复 curl 默认 AUTH PLAIN 被 QQ 拒绝的问题）；隔离 `CURSOR_BRIDGE_HOME` 启动控制台并用真实浏览器冒烟（字段回显、保存与非法输入拒绝、授权码 0600 写入、开关切换、最近通知/冷却中待发送状态显示）。
- 版本号升至 0.3.39（引擎仍为 0.2.69，引擎资产指向不变）。

## 0.3.38（引擎 0.2.69 win32-x64 重新构建：修复 issue #67 Windows 0.3.36/0.3.37 升级后后台初始化失败）

- **现象**（issue #67）：Windows 升级到 0.3.36 / 0.3.37 后后台初始化失败，控制台提示「命令退出码 1：原生引擎已下载并通过校验（win32-x64）」；手动导入报 `cursor-magpie-bridge-0.2.69-win32-x64.exe failed:`；卸载重装、改端口均无效；0.3.35（引擎 0.2.68）正常。
- **根因**：0.3.36 上传的 `cursor-magpie-bridge-0.2.69-win32-x64.exe.gz` 是 GitHub Actions 的 ubuntu-22.04 mingw 交叉构建产物（linker 2.38）；该二进制在本机 Windows 启动即崩溃（`--version` 退出码 3221225477 / 0xC0000005 ACCESS_VIOLATION，stdout/stderr 均为空），但其 SHA-256 与 `integrity.json` 一致，所以下载校验通过后 `verifyEngine()` 运行 `--version` 失败。0.2.67/0.2.68 发布时已确认该 CI 工作流的 Windows 产物不可用并改用 Docker builder / 本机交叉构建，本次 0.2.69 又误用了 CI 产物。旧安装器在进程无输出时只抛 `…exe failed: `，控制台 `lastLogLine` 又把失败行略过、显示了上一行「已下载并通过校验」。
- **修复**：
  - **win32-x64 引擎资产**：用 Windows 主机 Docker builder（Debian bookworm mingw-w64 / Rust 1.100.1，与 0.2.68 可用产物一致的工具链）从 `engine-0.2.69`（`f856091`）重新构建；新产物 `--version` 输出 `0.2.69`、`--init-ca` 与最小连接启动到迁移完成正常。`integrity.json` 的 `platforms.win32-x64` 更新为 `ea670d8d…`，`engineAssets.files['win32-x64'].release` 指向 `v0.3.38`；其余四平台资产仍指向 `v0.3.36`，摘要不变。
  - **安装器诊断（`lib/install.js`）**：`run()` 失败信息改为 `… 执行失败（退出码/NTSTATUS）`，如 `退出码 3221225477（0xC0000005 ACCESS_VIOLATION）`，保留输出并带明确的「失败」关键字；`verifyEngine()` 对 `--version` 无法运行时明确报「原生引擎无法在本机运行（…）」，版本不符时给出期望/实际值（`exitStatusText()` 覆盖信号与 spawn 错误）。
  - **控制台错误归类（`control/server.js`）**：`lastLogLine` 关键字补充 `failed`，旧版本英文 `…exe failed:` 日志与新的中文失败行都会优先于下载成功行展示。
  - **上传自检（`scripts/upload-engine-assets.sh`）**：生成上传计划时对当前宿主机可直接执行的平台运行 `--version` 自检（Windows 主机检查 win32-x64），崩溃或版本不符直接拒绝上传；`docs/development.md`、`docs/faq.md`、`docs/capabilities.md` 同步补充说明与排障条目。
- **验证**：本机 Windows 10 x64 复现 0.2.69 原资产 `--version` 退出 3221225477（0xC0000005）且无输出、0.3.37 的 setup 报「命令退出码 1：原生引擎已下载并通过校验（win32-x64）」；重建后的 0.2.69 win32-x64 `--version` 输出 `0.2.69`、`--init-ca` 与最小连接启动正常；上传自检对崩溃产物返回「引擎自检失败」拒绝上传、对新产物通过。`node --test test/*.test.js` **600 项：517 通过、83 平台跳过（Windows 本机）、0 失败**（新增 `verifyEngine`/`run` 崩溃诊断 2 项、`lastLogLine` 引擎崩溃归因 1 项）。本机由 0.3.35 自动初始化升级到 0.3.38 成功（`status.json` connected，运行中的 win32-x64 引擎摘要与 `integrity.json` 一致）。
- 版本号升至 0.3.38（引擎仍为 0.2.69）。

## 0.3.37（引擎 0.2.69 不变：远程控制——连接密钥、公网隧道与使用说明）

- **背景**：执行页此前只有页面内嵌的 per-process token 与局域网 Host/Origin 白名单——token 对任何能打开页面的人可见，无法安全地开放到公网。本批为远程控制加入连接密钥、HttpOnly 会话、公网隧道托管与使用说明。
- **连接密钥与访问控制**：`bridge-settings.json` 新增 `executionAccessRequired`、`executionAccessKeys`（多密钥列表，上限 20）、`executionDefaultKeyId` 及隧道字段（`executionTunnel`、`executionTunnelProvider`、`executionTunnelHostname`、`executionTunnelConfigPath`、`executionTunnelBinary`）；`executionRemoteUrl` 收紧为仅 `https://`（无凭据、无 `#`）。执行服务按请求严格读取设置（`readForEnforcement`：损坏/不可读 fail-closed 返回 503；Windows 瞬时占用回退 lastGood）；`/api/*` 统一校验连接密钥或 `bridge_exec_session` HttpOnly Cookie（`POST /api/execution/auth`）+ 页面令牌；`required=true` 且无启用密钥时一律 401；禁用/删除/轮换密钥下一请求即失效；按来源限流（远程 `CF-Connecting-IP`、其它 socket 地址）+ 全局限速；常量时间比较全部启用密钥。页面 HTML 不再内联 token，CSP 改为 `script-src 'self'`、新增 `Referrer-Policy: no-referrer`；`armed`（已启用访问控制且有启用密钥）时才放行 `executionRemoteUrl` origin（Host 支持无端口 443），拒绝 `Origin: null`；非回环 `/healthz` 只返回 `{ok:true}`。保存设置日志脱敏（key → `***`）；设置写入统一跨进程锁（`patch`）。
- **链接与二维码**：默认密钥以 `#k=` fragment 拼接到本机/局域网/公网地址、复制按钮、二维码与页头「远程控制」按钮（`executionOpenUrl`）；二维码优先使用公网地址、否则首个局域网地址；拼装后超过 213 字节隐藏并提示改用复制链接。
- **公网隧道（`lib/execution-tunnel.js`，桥接监管器托管）**：支持 `quick`（Cloudflare 快速隧道，随机 `trycloudflare.com` 地址）、`named-token`（固定域名 · Token，Token 存 0600 文件经 `TUNNEL_TOKEN_FILE` 传入，不进 argv）、`named-config`（固定域名 · 本地 `config.yml`，`--config` 运行且不改写用户配置）与外部入口手填 `executionRemoteUrl`。强前置：`armed`、执行服务健康、cloudflared 可用；禁用/删除全部密钥或关闭访问控制自动停隧道并清空自动回填地址；快速隧道抓取 URL / 固定域名写入 `https://<hostname>` 回填 `executionRemoteUrl`；崩溃指数退避重启，快速隧道重启换址；端口变化时快速隧道重启、固定域名给出告警；`execution-tunnel.json` 状态不含密钥；日志 `execution-tunnel.log` 受 `logsMaxMB` 裁剪。监管器钩子 `reconcileExecutionTunnel` 与 `reconcileExecutionService` 并列。
- **cloudflared 一键安装**：优先级 `CURSOR_BRIDGE_CLOUDFLARED` → `executionTunnelBinary` → `<config>/tools/cloudflared` → PATH；从 GitHub Release API 取当前平台资产，**必须**拿到 `digest: sha256:…` 才下载（缺失即中止），经 `defaultDownload`（curl/代理/续传）后校验 sha256、安全解包 `.tgz`/复制、`--version` 探测并原子落盘 0700，安装为单飞任务。
- **执行页（`execution-ui.js`）**：#k= → 清 hash → `POST /api/execution/auth` → 内存 token（不写 localStorage）；401 显示「需要连接密钥」遮罩并停止轮询；403（服务重启后页面令牌轮换）自动用会话 Cookie 换新 token；5 处 fetch 统一经 `authHeaders()`。
- **控制台交互**：「远程控制」卡片重排为三步渐进式（① 连接密钥 → ② 公网访问 → ③ 手机访问）；密钥管理面板（新增/手动输入/启停/显示/复制密钥/复制链接/设为默认/重新生成/删除，二次确认弹窗）；按 provider 条件显示主机名/Token/配置路径/回源地址/步骤；字段编辑短保护窗口避免状态轮询回写；「使用说明」弹窗与 `POST /api/open` 的 `docs-remote` 目标（仅本仓库文档页）；新增 `POST /api/execution-keys`、`GET /api/execution-tunnel`、`POST /api/execution-tunnel/start|stop|restart|install`、`POST/DELETE /api/execution-tunnel/token`；页头按钮打开时始终确保执行服务运行并带 `#k=`。
- **文档与截图**：新增 `docs/remote-control.md`（使用说明，含 7 张 ego 浏览器截取的脱敏截图，演示密钥与遮蔽的局域网 IP）、`docs/remote-control-design.md`（技术方案）；更新 `docs/console.md`、`docs/capabilities.md`、`docs/README.md`、`README.md`。
- **代码复核加固**（独立审查代理复核后修复）：`readForEnforcement` 不再把默认（未启用）快照当作损坏/删除文件的兜底（仅 `required=true` 的 lastGood 可兜底，其余 fail-closed）；隧道崩溃退避仅在子进程存活超过宽限期后归零（1s→2s→…，不再退化为固定 1s）；`/api/settings`、`setExecutionServiceDesired`、协议采纳及其它读改写写者全部改走 `patchBridgeSettings` 跨进程锁（损坏设置文件保存被拒绝、并发不丢密钥/回填值）；鉴权先判定授权再限流（合法密钥/Cookie 永不被 429 误伤），仅在回环 socket（cloudflared 回源）时采信 `CF-Connecting-IP` 并校验 IP；`shutdown()` 等待在途 reconcile 且各 await 后检查 stopped（不再遗留 cloudflared）；禁用/删除最后启用密钥时自动把 `executionTunnel` 置 `off`；隧道日志纳入 `logsMaxMB` 周期裁剪与容量轮转；`/healthz` 同时要求 Host 与 socket 均为回环；`applyAutoUrl` 失败在后续 reconcile 重试、`clearAutoRemoteUrl` 失败保留 `lastAutoUrl`；cloudflared 安装先备份旧文件再替换（失败回滚）、清理继承环境中的 `TUNNEL_TOKEN(_FILE)`、探测要求可执行位、Token 文件原子写；联动修复执行页「使用说明」按钮点击折叠卡片、多网卡地址复制首个链接、密钥开关失败回滚、手动远程链接被托管隧道替换前二次确认。
- **测试**：新增 `test/execution-access.test.js`（8 项：无密钥/带密钥/Cookie、吊销即时失效、fail-closed、远程 origin、Origin null、限流与合法请求不被误伤、Host 白名单）与 `test/execution-tunnel.test.js`（16 项：资产映射、Token 文件、探测顺序、安装校验、隧道前置/回填/换址、命名隧道、指数退避、shutdown 竞态、最后密钥禁用/删除关隧道意图、控制台密钥 API 与日志脱敏、损坏设置拒绝保存）；`test/bridge-settings.test.js` 新增 7 项（含 lastGood 降级 fail-closed）；`test/execution.test.js` 适配页面无内联 token/CSP/新增表单与 `executionOpenUrl` 带密钥断言。全量 `npm test` **597 项：568 通过、29 平台跳过（Windows 本机）、0 失败**。
- **隔离环境真机实测**：临时 `CURSOR_BRIDGE_HOME` + 合成演示数据启动控制台与执行服务；控制台新增/设为默认/删除演示密钥 → 地址行/二维码带 `#k=`；带 `#k=` 打开执行页自动登录（hash 清除、无 localStorage、HttpOnly Cookie 不暴露给 JS）；无 Cookie 的 origin 显示遮罩且 API 401，输入密钥后解锁；禁用唯一密钥后本机页下一请求 401 进入遮罩、隧道自动停止并清空 `executionRemoteUrl`；重新启用后隧道自动重启并换新地址；一键安装 cloudflared（真实下载 `.tgz`、sha256 校验、解包、`--version`）；真实 Cloudflare 快速隧道公网访问（页面 200 且无内联 token、auth 200 且 Cookie 带 Secure、cookie+token 调 API 200、`/healthz` 仅 `{ok:true}`、错误密钥 401、公网链接在浏览器扫码式打开）；固定域名 Token/本地配置表单按需显示与 Token 保存/清除。
- 版本号升至 0.3.37（引擎与引擎资产不变，仍为 0.2.69 / 指向 `v0.3.36` 资产）。

## 0.3.36（引擎 0.2.69：BootstrapStatsig 支持 Connect-JSON 响应并写入 gate memory，local 回退与请求编码对齐）

- **引擎 0.2.69（五平台重建，issue #64 跟进）**：
  - **现象**：升级到 0.3.29+ 后 Molten 窗口仍偶发被踢回内置 Agents Window；`engine.log` 反复出现 `Cursor Statsig bootstrap was invalid`（重试一次后 `using local bootstrap`）：`status=200 OK content_type=application/json content_encoding=- body_len≈1192534 body_prefix_hex=7b22636f6e666967223a227b5c22666561747572655f6761`（`{"config":"{\"feature_ga…`）；纯 Molten 运行期间 `statsig-gate-memory.json` 从未生成；上游短暂不可达（`error sending request`）同样回退 local 丢 molten gates。
  - **根因**：Molten Agents Window 以 Connect-JSON（`Content-Type: application/json`）请求 `BootstrapStatsig`，上游返回 `{"config":"<转义 Statsig config>","generatedAtMs":…}`；引擎 `cursor/services/analytics.rs::patch_upstream` 只按 protobuf 解码，合法 JSON 响应每次刷新都失败并回退；`remember_molten_gates` 只在 proto 成功路径调用，JSON 响应永远写不进 gate memory；`local_response` 固定返回 `application/proto`，与 JSON 请求编码不匹配。
  - **修复**：`uses_json_encoding` 按 `Content-Type` 媒体类型（`application/json` / `application/connect+json`，忽略参数与大小写）识别编码；`patch_upstream` 按响应编码分派 `patch_proto_upstream` / `patch_json_upstream`（解析 `config` 字符串 → `patch_statsig_config`（固定 gate 补丁 + `remember_molten_gates` + 日志）→ 写回并保留外层字段，支持 Connect envelope 重封；解压过的响应移除编码头）；`local_response(wants_json)` 按请求编码返回 JSON（`generatedAtMs` 为 proto3 JSON 字符串）或 proto，所有回退路径（读取请求体失败、上游拒绝、上游不可达、解码失败）共用并保留记忆 molten gates。
  - **引擎测试**：`analytics.rs` 新增 5 项单测（`recognizes_connect_json_content_types`、`patches_connect_json_bootstrap_and_remembers_molten_gates`、`patches_framed_connect_json_bootstrap`、`rejects_invalid_connect_json_bootstrap`、`local_response_matches_request_encoding`）；`tests/statsig_bootstrap.rs` 新增 3 项 JSON 集成用例（JSON 上游成功写记忆与 gzip/molten=false 覆盖、连续坏响应 JSON 回退、上游不可达时 JSON/proto 各自编码回退并保留记忆）；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（528 passed / 0 failed / 7 ignored）。
- **构建与资产**：四个构建脚本与 CI 固定 `engine-0.2.69`（commit `f85609161a3bc45c98d5210134db1d45b7fec8ca`），五平台引擎重建；`integrity.json` `engineVersion` 0.2.69、各平台摘要与 `engineAssets` 更新指向 `v0.3.36`。
- **本机实测**：隔离引擎（0.2.69 二进制 + 回环模拟上游）25/25 检查通过（JSON 上游 200 打补丁并生成 gate memory、HTML 坏响应重试一次后 JSON 回退带记忆 gates、上游不可达 JSON/proto 各自编码回退带记忆 gates）；本机升级 0.3.36 后连接正常。
- **测试**：桥接 `node --test test/*.test.js` **566 项：537 通过、29 平台跳过（Windows 本机）、0 失败**。
- 版本号升至 0.3.36。

## 0.3.35（引擎 0.2.68：issue #66 历史会话多条 reasoning 签名恢复解码兼容、issue #65 MCP 工具归一化重名去重）

- **引擎 0.2.68（五平台重建，issue #66）**：
  - **根因**：Cursor 官方 Anthropic 模型（如 `claude-opus-5-5-high-fast`）的单条 assistant 历史消息可能包含多个带独立不透明 `signature` 的 `reasoning` 块（`thinking` + `narration`）；`checkpoint/messages/decode.rs` 的 `decode_assistant` 假设单条消息最多一个签名，遇到第二个直接返回协议错误 `Cursor assistant has multiple reasoning signatures`，旧会话切换到任意桥接模型后在 checkpoint 恢复准备阶段 `decode_failed`（上游模型一次都不会被调用，客户端重试 4 次后报 `The server failed 4 times`）。
  - **修复**：新增 `merge_replay_signature`：多个官方不透明（`cursor_opaque`）签名保留首个并跳过其余（`thinking` 仍拼接全部 reasoning 文本）；单个 BYOK replay envelope（`cursor-byok:v1:`）替换此前的不透明签名；同一消息出现多个 BYOK envelope 仍返回协议错误。
- **引擎 0.2.68（issue #65）**：
  - **根因**：Cursor CLI 会把同一批 MCP 工具同时发送在 `AgentRunRequest.mcp_tools` 与 `RequestContext.tools`；`compile/context.rs` 的 `dynamic_mcp` 对 `direct.chain(contextual)` 逐项插入，第二次遇到同一归一化名称（或不同原始名归一化碰撞，如 `.`/`/` 转为 `_`）时返回 `duplicate MCP tool name after normalization`，整个 Run 在编译 prompt 前失败，MCP 与 Kettu 工具整轮不可用。
  - **修复**：按归一化名称先去重，保留先出现的定义（`request.mcp_tools` 优先，重复项在解析 schema 前跳过）；原始名称不同但归一化碰撞时 `warn` 并保留第一个；空名称与缺失 `input_schema` 校验保持不变。
- **引擎测试**：`cursor/checkpoint/messages/tests.rs` 新增 4 项（issue #66 双签名 + tool-call 解码、双签名拼接 thinking 并往返编码、多个 BYOK envelope 仍拒绝、BYOK envelope 优先于 opaque）；`cursor/compile/context.rs` 新增 4 项（request/context 重复工具去重、归一化碰撞保留首个、重复项缺 schema 不报错、唯一工具缺 schema 仍拒绝）；引擎 CI（`cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace --all-targets`）**570 项通过 / 0 失败 / 7 ignored**。
- **构建与资产**：四个构建脚本与 CI 固定 `engine-0.2.68`（commit `effc5ff0da1463c2e63cba181743c83a26c71435`），五平台引擎重建；`integrity.json` `engineVersion` 0.2.68、各平台摘要与 `engineAssets` 更新指向 `v0.3.35`。
- **测试**：桥接 `node --test test/*.test.js` **566 项：483 通过、83 平台跳过（Windows 本机）、0 失败**。
- 版本号升至 0.3.35。

## 0.3.34（引擎 0.2.67 不变：issue #62 批次 5 探索性测试轮——F1 安装/迁移/卸载旅程、F2 进程级随机操作、F3 边界条件、F4 长期累积；修复 rc 钩子隔离、损坏 journal 隔离与停止后 12 秒退出延迟）

- **F1 安装 → 首次配置 → 迁移 → 卸载 → 重装（`test/nightly/scenarios/install-journey.mjs`，nightly 场景 `install-journey`）**：
  - 隔离临时 HOME/root，`launchctl`/`systemctl`/`security`/`certutil`/`magpie` 注入假 `exec`/`launch`，真实引擎 `--init-ca` 与真实暂存 release 的 supervisor/引擎运行：校验包/引擎 → CA → `stage` → 激活日志 → `activate`（plist/systemd unit 路径、旧 release 剪枝、installation.json）→ 安装 wrapper/shell hook/env hook/`cursor-agent` 入口并确认预置 rc 与官方入口保留 → 待机 → 连接模型 → 真实对话回包与代理/还原 → 配置根复制到第二台机器重新安装（CA 复用、历史保留、对话可用）→ 模拟卸载（stopJob/restoreProxy/rc/入口恢复，CA 与数据保留）→ 重装（release 复用、CA/历史保留、再对话）。
- **F2 随机操作多轮（`test/harness/explore-actions.mjs`、`basic-actions.mjs`、`test/nightly/scenarios/random-ops.mjs`）**：
  - 动作池由 5 个文件级动作扩展到 23 个（bridge-settings 写入/半截/非法、timeline、connection 半截/禁用、损坏 settings journal、只读 root、真实 supervisor 启停/SIGKILL、控制台服务启停与 `/api/settings`/清理预览/诊断导出、执行服务启停与状态接口、清理预览、保留清理）；`createActionContext`/`closeActionContext` 统一管理子进程与服务器；夜间 12 种子 × 40 步，失败自动最小化并给 `node test/harness/random-ops.mjs --seed=<n> --steps=40 --pool=explore` 复现命令；CLI 新增 `--pool=explore`。
- **F3 边界条件（`test/nightly/scenarios/boundary.mjs`，nightly 场景 `boundary`）**：
  - 特殊字符路径（空格/中文/单引号/`$`/`#`）下 settings/timeline/connection/journal 与真实 supervisor+引擎+对话；半写 bridge-settings/timeline/connection/settings-journal；只读 root（明确报错、timeline 静默、无部分状态）；TZ 切换（UTC ISO 一致）、未来 mtime 与未来时间戳行不被误删；控制台并发保存合并、外部编辑保留、越界/畸形 JSON/只读目录 400 且文件不变、`__proto__` 不污染。
- **F4 长期累积（`test/nightly/scenarios/accumulation.mjs`、nightly 场景 `accumulation`；`test/handles.test.js`）**：
  - 同一隔离安装 4 轮：真实 supervisor+引擎对话/停止、控制台服务启停与请求、执行服务启停与状态接口；采样子进程、fd、活动资源、RSS、临时转储、诊断包、文件数；空闲后断言回落（无子进程/无监听 server 句柄/fd 与 RSS 有界/诊断包每轮 +1/临时文件不超上限/耗时无恶化/DB 完整性）；进程内单测反复启停控制台与执行服务器 8 轮断言句柄归零、活动资源不增长、无监听器泄漏告警。
- **修复（探索发现的小缺陷，均附最小复现与回归）**：
  - `bridge.js`：`ensureAgentsWindowHook()` 未把 `CURSOR_BRIDGE_HOME` 传给 `installEnvHook`，隔离/便携运行时会把真实用户 `~/.zshrc` 的 agents-window 块改写为临时 root；改为 `home: homeDir()`（`test/supervisor.test.js` + `boundary` 场景回归）。
  - `lib/settings.js`：损坏的 `settings-journal.json` 让 `applyProxy`/`restoreProxy` 永久抛错；新增 `readJournal()` 将其改名为 `.corrupt-<epoch>` 保留诊断并告警，继续按无 journal 处理（`test/settings.test.js` + `boundary` 回归）。
  - `lib/supervisor.js`：`terminate()` 的 `engineStopTimeoutMs` 定时器在引擎先退出后未清除，supervisor 打印 stopped 后仍被撑住约 12 秒才退出（实测 SIGTERM→退出 14.0s）；改为可取消 + `unref()` 的 `setTimeout` 并在引擎退出时 `clearTimeout`（SIGTERM→退出 2.0s；`test/supervisor.test.js` 计时用例 + `accumulation` 场景 `stop-graceful-bounded` 回归）。
- **测试**：新增 `test/handles.test.js`（1 项）与 `supervisor/settings` 回归 3 项、`nightly.test.js` 探索动作池清单 1 项；桥接全量 `node --test test/*.test.js` **566 项（537 通过、29 平台跳过、0 失败）**；本地夜间场景 12 个（原 9 个 + install-journey/boundary/accumulation，random-ops 升级）全绿；F2 本地探索 25 种子 × 60 步与 40 种子 × 50 步通过。
- **文档**：新增 `docs/exploration-2026-12-26.md`（探索记录：场景/发现/最小复现/盲区）；`docs/test-blueprint.md` 批次 5 标记完成并新增 §16 实施记录；`docs/development.md`、`test/harness/README.md`、`docs/capabilities.md` 同步。
- **版本**：插件 0.3.34；引擎保持 0.2.67（无原生改动，`engineAssets` 沿用 `v0.3.32`）。
- 版本号升至 0.3.34。

## 0.3.33（引擎 0.2.67 不变：流畅度与磁盘基线、容量预算与日志/诊断/临时文件上限、控制台占用明细/清理预览/按 Run 导出入口）

- **容量预算与文件上限（issue #62 批次 4，E3/E8）**：
  - 新增 `lib/capacity.js`：`trimLogFile`（copy-truncate 单代轮转，原 inode 截断，适配 launchd/systemd/子进程已打开的追加 fd）、`pruneDiagnostics`（按份数与总字节保留最新诊断包，最新一份始终保留）、`pruneTempDumps`（`$TMPDIR/bidi-dump-*.bin` 按 20 份 / 32MB / 7 天清理）、`pruneCapacity` 汇总与 `capacitySummaryLine`。
  - 设置新增：`logsMaxMB`（默认 4，supervisor*.log 与 execution-service.log 各自上限）、`diagnosticsKeep`（默认 20）、`diagnosticsMaxMB`（默认 50）、`databaseSoftLimitMB`（默认 4096，0 关闭）；`bridge-settings` 校验与 `/api/settings` 回显同步。
  - `bridge.js retain` / `lib/retention.js` 参数扩展为 `retain ROOT tracesDays sessionsDays [softLimitMB]`；`pruneDatabase(..., {softLimitMB})` 超限时先批量清空 traces，仍超则按最旧会话（每批 ≤10）继续删至回落到上限或批次预算，预算按已用页（`(pageCount-freelistCount)*pageSize`）+ WAL 计量，结果附 `softLimit` 摘要；worker 随后执行 `pruneCapacity` 并写入 `retention.json`。
  - supervisor 启动时执行一次容量清理，周期 retention 在非 lite 模式始终运行（即使两个按天范围设为 0）；`execution-service` 启动前按 `logsMaxMB` 裁剪日志；`POST /api/diagnostics`（完整诊断包与按 Run 导出）写完后裁剪诊断包与临时文件并记录日志。
- **控制台 UI**：
  - 数据库管理卡片新增「磁盘占用明细」（`occupancy` 各类别大小/文件数与策略标签）与「清理预览」（范围/目标容量 → `GET /api/database/cleanup/preview` 展示将删除行数、预计释放、建议天数与说明，只读不执行）。
  - 日志与诊断卡片新增「按 Run 导出脱敏时间线」输入框与导出按钮（`POST /api/diagnostics {run}`，显示保存路径，404/502 错误提示）。
  - 设置表单新增容量字段（`logsMaxMB`、`diagnosticsKeep`、`diagnosticsMaxMB`、`databaseSoftLimitMB`）并纳入回填、保存与默认值。
- **流畅度基线 D1–D6（`test/nightly/scenarios/performance-baseline.mjs`、`test/nightly/baseline.mjs`）**：
  - D1 supervisor 冷启动总耗时与引擎 spawn→ready 拆分（3 样本）；D2 大库（1200 消息 + 200 工具轮 + 400 调用）执行状态冷开与 etag 轮询；D3 切换会话/子代理的 unchanged 复用；D4 10 轮 TTFR 拆分（注入 60/200ms 延迟与 300ms 心跳，`ttfb/ttft/ttfr/duration/overhead`、失败率）；D5 工具结果写库→状态接口可见耗时（轮询间隔单列）；D6 流内取消（connect-client 新增 `cancelAfterMs`）停止耗时与断流后同消息重试耗时；`/runs` 归零。
  - 报告 `performance-baseline.{json,md}`（p50/p95/max、环境、未测项、基线对比）；初始基线提交 `test/nightly/baselines/darwin-arm64/performance.json`；基线文件缺失时仅报告不失败。
- **磁盘基线 E1–E8（`test/nightly/disk-load.mjs`、`disk-baseline.mjs`、`scripts/disk-soak.mjs`）**：
  - 固定负载：小回复、128KB 大回复、压缩触发（20K 模型窗口 + 50K 用量锚点）、引擎重启，共 8 轮；快照 `bridge.db`/WAL/blobs/消息/检查点/llm_calls 与 `readOccupancy` 全类别增量，输出 MB/轮、按测得节拍的 1/8/24h 线性外推（明确标注外推）；E2 `previewCleanup` 与 `cleanDatabase(traces + VACUUM)` 实测释放对比（逐表计数一致、预计释放口径差异附说明）与完整性校验；E3/E8 生成超限日志/诊断包/临时文件验证 `pruneCapacity`；E5 只读备份目录失败路径（清理被拒且库完好）+ Linux nightly 尝试 tmpfs 模拟 ENOSPC（无权限/非 Linux 记未测）；E7 lite 固定负载零新增/零增长；真实库验证 `databaseSoftLimitMB` 软上限；报告 `disk-baseline.{json,md}`，基线 `test/nightly/baselines/darwin-arm64/disk.json`。
  - `scripts/disk-soak.mjs --hours=1|8|24`（可 `--rounds-per-hour` 控节奏）真实长跑并记录 1h/8h/24h 断点占用；`nightly.yml` 增加 `workflow_dispatch` `hours`（≤5h）执行真实长跑。
- **夜间流水线与首次远端运行修复**：
  - 桥接 `nightly.yml`：fetch 后将引擎复制到包内 `bin/`（D1 supervisor 使用）、`hours` 输入、作业超时 350 分钟、macOS CA 信任仅使用系统钥匙串（登录钥匙串在 runner 会挂起）并校验指纹；首次远端运行暴露并修复：`cleanup-soak` 并发写入 SQLite busy（`.timeout 10000`）、夜间场景默认 `env` 导致未读取 `CURSOR_BRIDGE_NIGHTLY_CA_DIR`（`prepareEngineData` 读取 `process.env` + 单测）。
  - 引擎 CI `desktop-rust` 的 macOS 运行器由 `macos-latest` 改为 `macos-15-intel`（避开 arm64 排队取消；commit `4f634ef`）。
- **测试**：新增 `test/capacity.test.js`（5 项：日志轮转、诊断包保留、临时转储、容量汇总、软上限 traces→最旧会话顺序）；扩展 `bridge-settings`/`retention`/`control`（诊断导出后裁剪 + UI 接线）/`nightly.test.js`（基线汇总与对比、固定负载脚本）与 `ui-css`；桥接全量 `node --test test/*.test.js` 561 项（532 通过、29 平台跳过、0 失败）；本机 9 个夜间场景全绿（真实引擎 0.2.67，约 93 秒）。
- **文档**：`docs/test-blueprint.md` 批次 4 标记完成并新增 §15 实施记录；`docs/development.md` 夜间/基线/长跑命令；`test/harness/README.md`、`docs/capabilities.md`、`README.md` 同步。
- **版本**：插件 0.3.33；引擎保持 0.2.67（无原生改动，`engineAssets` 沿用 `v0.3.32`）。
- 版本号升至 0.3.33。

## 0.3.32（引擎 0.2.67：回环测试官方上游、夜间故障注入/长稳测试与夜间流水线；桥接侧新增跨层夜间场景与报告）

- **引擎 0.2.67（五平台重建）**：
  - 新增 `CURSOR_BRIDGE_OFFICIAL_UPSTREAM`（仅 `http://` 回环 `127.0.0.1` / `localhost` / `[::1]`，无认证/查询/片段；非回环或非法地址启动前拒绝）把官方透传指向本地模拟上游；`CursorHarness::set_official_upstream` 同步本地 router fallback 与 MITM 代理的 `CursorProxy`，未设置时保持 `https://api2.cursor.sh`。单测 `official_upstream_override_accepts_only_plain_loopback_http`。
  - 新增 `tests/support/mock_provider.rs`（本地 HTTP/SSE 模拟上游：状态码、延迟、SSE 注释心跳、逐条事件、usage/done、中途断流、无首包 `Stall`，记录请求方法/路径/查询/头/正文）与 `tests/support/nightly.rs`（真实 `ProviderRouter` 装配、`/__byok-api__/runs` 探测、Connect Run 辅助、`target/nightly-reports/*.json` 写入）。
  - 新增 `tests/three_way.rs`（C1/C5：同一探针组三路径对照，透传方法/路径/查询/头/正文与 429 透传、注入延迟 vs 额外耗时、BYOK 工具清单、401 分类、实际 HTTP 版本）、`tests/fault_matrix.rs`（C3/C4：快速 5 项 + `#[ignore]` 3 项覆盖 408/429/500/502/503 重试、持续 503 止于 9 次、中途断流保留部分输出、无首包超时、仅心跳空闲超时、心跳不计入 TTFR、仅 usage/done）、`tests/multi_window.rs`（A5 两窗口 steer/steer/cancel/重发编号恰一次；A8 父 Run + 后台 Shell + 兄弟会话交错归属与 `/runs` 峰值/归零）、`tests/long_session.rs`（B1/B2/B3 两轮自动压缩跨 Store 重开、双图根压缩+重开 blob 哈希一致、B5 pending 工具跨两次重开）、`store/migrations.rs` 长版（迁移 8–13 各阶段中断恢复保留 100 条消息与检查点、新版本库 999 打开被拒绝）。
  - 新增 `.github/workflows/nightly.yml`（每日 schedule + `workflow_dispatch`；`ubuntu-22.04` + `macos-15-intel`；常规 `cargo test -p cursor-server` + `-- --ignored`；日志与 `target/nightly-reports/*.json` artifacts）。
- **桥接侧：夜间场景、夹具与报告（issue #62 批次 3）**：
  - `test/harness/connect-client.mjs`：最小 Connect/protobuf 客户端（BidiAppend + RunSSE、KV 自动 ACK、断流/重连/取消、`modelHash`、HTTP 探测）；`test/harness/mock-gateway.mjs` 扩展 `/v1/responses` SSE 脚本（`textReply`/`errorReply`/`heartbeatOnlyReply`/`heartbeatThenTextReply`/`usageOnlyReply`/`midStreamDisconnectReply`/`stallReply`、响应头立即刷新、请求与响应脚本记录）；`test/harness/engine-runtime.mjs`（引擎二进制解析、`prepareEngineData` 隔离 CA、启动/重启/停止与 stderr 尾部）。
  - `test/nightly/run-all.mjs` + `report.mjs`：七个跨层场景顺序执行、JSON/MD 报告（脱敏、摘要、样本、未测项、失败最小复现）、`$GITHUB_STEP_SUMMARY` 追加、失败退出码 1；`test/nightly/fetch-engine.mjs` 按 `integrity.json` 下载并校验引擎资产。
  - 场景：`real-engine-injection`（C3/C4：正常 TTFR 拆分、429 重试一次、401 快速失败、中途断流部分输出、仅 usage/done、心跳不计 TTFR）、`three-way`（C1/C5：官方直连 / 回环透传 / BYOK 同一探针组 + 后端 HTTP/1.1 与 MITM 代理 h1/h2 ALPN）、`real-engine-restart`（B5/B6：SIGTERM 重启续聊保留历史、SIGKILL 后再续聊、`quick_check` 与外键干净、Run 报告跨重启可查）、`ssh-reconnect`（C6：SSH 隧道管理器断连退避重连与单进程约束、传输断开取消 + 重发同消息幂等不重复、上游/客户端/桥接分层诊断）、`control-concurrency`（A5：两执行页并发状态读取与队列 edit/cancel/reorder/send-now/interrupt，计数恰一次、409 保留）、`cleanup-soak`（B8：保留天数边界 + 共享 blob/edges 保留、并发写入下清理、retention worker SIGKILL 后重试、lite 运行零新增/零增长）、`random-ops`（F2：4 个种子 × 60 步回放与最小化）。
  - 新增 `.github/workflows/nightly.yml`（每日 schedule + `workflow_dispatch`，`ubuntu-latest` + `macos-15-intel`：下载并校验引擎资产、生成并信任隔离 CA、全量单测、夜间场景、报告 artifacts）；新增 `test/nightly.test.js`（6 项夹具单测）。
- **文档**：`docs/test-blueprint.md` 新增 §14 批次 3 实施记录；`docs/development.md` 增夜间命令与引擎引脚；`test/harness/README.md`、`docs/capabilities.md`、`README.md` 同步。
- **测试**：桥接 `node --test test/*.test.js` 551 项（522 通过、29 平台跳过、0 失败）；引擎 `cargo fmt --check` / `cargo clippy -p cursor-server --all-targets -- -D warnings` / `cargo test -p cursor-server` 512 项 / `-- --ignored` 7 项全绿；本机 7 个夜间场景全部通过（真实引擎 0.2.67，约 36 秒）。
- **版本**：插件 0.3.32；引擎 0.2.67（五平台重建，`integrity.json` `engineVersion` 0.2.67、资产指向 `v0.3.32`）。
- 版本号升至 0.3.32。

## 0.3.31（引擎 0.2.66：取消后不再派发审批等待超时结果、P0 回归用例与完整性夹具；桥接侧修复失效模型隔离、修正清理预览口径并补 C7/E6/预览一致性测试）

- **引擎 0.2.66（五平台重建）**：
  - 修复（issue #62 批次 2 A2）：Auto-Review 分类器挂起期间收到 CancelAction 后，分类器超时/返回的 fail-closed 审批结果仍会派发工具。`RunHandle::cancellation_token` + `ToolDispatcher::start_batch(..., cancelled)`（工具循环入口与 `review_call` 返回后检查取消，已取消即停止派发）+ `output.rs` 传入 run 取消令牌；`tools/mod.rs` 与 `tests/tool_round.rs` 现有调用补 `&|| false`。分类器等待本身仍按其 deadline 结束。新增 `tests/auto_review.rs::cancel_while_the_auto_review_classifier_is_pending_stops_without_dispatching_tools`。
  - 测试与夹具（14 项）：A1 `concurrent_sessions_keep_numbered_followups_isolated`、A3 取消结算 + `WriteCounter`、A4 `cancel_during_generation_then_resending_the_message_completes_fresh`、B1/B3 `compacted_history_survives_follow_up_and_a_store_reopen`、B2 `image_history_continues_across_two_turns_without_kv_fetches`、B5 `pending_tool_round_resumes_after_the_store_is_reopened`、B6 `upgrade_after_an_interrupted_migration_stage_completes_and_keeps_rows`、C3 429 重试/401 快速失败（含 `model_cycle` 单测）、C4 `is_valid_response_event` 单测与 `heartbeat_only_streams_do_not_produce_a_visible_response`、`fixtures::assert_database_integrity`（`foreign_key_check` + `quick_check` + 悬空 `blob_edges`）接入新增用例。
- **桥接侧：失效模型隔离（C2，issue #62）**：
  - `lib/config.js` 新增 `resolveStaleSelection(raw)`：目录非空且选中模型不在目录时返回 `{text: {...model:''}, model}`；`lib/supervisor.js` 捕获 `selected model missing from catalogue` 后改用降级连接（保留 gateway/key/完整目录）继续运行，引擎与代理不停止、官方与其它 Magpie 模型保持可用，`status` 带稳定 `warning` 提示 `selected model missing from catalogue: <model>; reselect the model in Magpie → Agents (other models and official models remain available)`，恢复有效选择后 warning 清除且不重启引擎；`validate()` 严格校验不变。
  - `control/diagnostics.js` 新增 `model-selection` hint（提示到 Magpie → Agents 重新选择）；`control/server.js` 的诊断包也会对 `status.warning` 做归类。
- **桥接侧：清理预览口径修正（B8/E4）**：
  - `previewCleanup` 的 `traces` 范围与 `cleanDatabase` 的 `buildTracesScript` 对齐（手动 traces 清理为全量、`cutoff: null`），`targetBytes` 对非 `sessions` 范围返回建议 0，并补充各范围 `notes`；新增 `previewCleanup` 与真实 `cleanDatabase` 计数逐表一致的测试。
- **新增桥接测试**：`test/supervisor.test.js`（重启后发布新 proxy/backend 且 `reconcileAgentsWindow` 收到新地址、失效模型告警与恢复）、`test/config.test.js`、`test/diagnostics.test.js`、`test/control.test.js`（status.warning 归类）、`test/database.test.js`（分支共享附件 + `blob_edges` 保留）、`test/storage-report.test.js`（预览与清理一致）。
- **文档**：`docs/test-blueprint.md` 批次 2 标记完成并新增 §13 实施记录；`docs/capabilities.md` 与 `README.md` 版本同步。
- **测试**：桥接 `node --test test/*.test.js` 545 项（516 通过、29 平台跳过、0 失败）；引擎 `cargo fmt --check` / `cargo clippy -D warnings` / `cargo test -p cursor-server` 全绿（503 项）；`resolveStaleSelection` 降级连接经真实引擎（升级前 0.2.65）启动验证 `ready.models=2`、`/__byok-api__/runs` 200。
- **版本**：插件 0.3.31；引擎 0.2.66（五平台重建，`integrity.json` `engineVersion` 0.2.66、资产指向 `v0.3.31`）。
- 版本号升至 0.3.31。

## 0.3.30（引擎 0.2.65：按 Run 导出诊断接口与测试夹具；桥接侧新增按 Run ID 导出脱敏时间线、占用明细与清理预览、测试夹具与随机操作骨架、issue #62 测试蓝图）

- **引擎 0.2.65（五平台重建）**：
  - 新增只读接口 `GET /__byok-api__/runs/{run_id}`（issue #62 批次 1）：`Store::run_report`（`server/src/store/runs.rs`）返回 run 元数据、失效记录（`invalidated_generations`）、按 `provider_call_index` 排序的 `llm_calls`（最多 500 条，超出标 `llm_calls_truncated`）、`tool_rounds` 与调用摘要（最多 200 条，仅名称/状态/是否有结果/是否有参数错误/完成时间，不含 `arguments_json`/`result_content`/`assistant_json`）、按 `cursor_request_id` 关联的 `cursor_trace`；未知 Run 返回 404 `not_found`；不返回请求/响应正文；默认文件库与轻量内存库共用同一查询。
  - 测试夹具：`FakeProvider` 新增 `push_delayed` / `push_paced`（延迟与事件间隔，用于性能基线与故障注入）；新增 `write_counter` 唯一编号写入计数（`assert_once` / `assert_all_once`）；新增 `tests/run_report.rs`（3 项）与 `tests/harness_support.rs`（3 项）。
- **桥接侧：按 Run ID 导出脱敏时间线**：
  - 新增 `control/run-report.js`：`buildRunReport` 调引擎 `GET /__byok-api__/runs/{run_id}`，按 Run 时间窗（±60s）过滤 `timeline.json`，按 `runId` / `cursor_request_id`（无匹配时回退 `conversation_id`）过滤 `engine.log` 关联，附带 `classify` 提示，递归脱敏（Bearer/sk-/URL 查询串 → `[redacted]`）并截断 400 字符；不包含请求/响应正文与工具参数/结果。
  - 入口：`GET /api/diagnostics?run=<run_id>` 返回单 Run 报告（无参行为不变）；`POST /api/diagnostics` 带 `{"run":"<id>"}` 写入 `data/diagnostics/run-<id>-<stamp>.json`；CLI `node bridge.js run-report <run_id> [--backend=URL] [--out=file]`（默认读 `status.json` 的 backend；未知 Run 或旧引擎返回明确提示）。
- **桥接侧：占用明细与清理预览（只读）**：
  - `control/database.js` 新增 `readOccupancy`：数据库（`bridge.db` 与 WAL/SHM）、`engine.log`/`engine.log.1`、`supervisor*.log`、`execution-service.log`、`data/diagnostics`、`data/backups`、`data/ca`、`releases`、`engine-cache`、`$TMPDIR/bidi-dump-*.bin` 的文件级占用；`GET /api/database` 响应附带 `occupancy`（已有字段不变）。
  - 新增 `previewCleanup` 与 `GET /api/database/cleanup/preview?scope=traces|sessions|all|vacuum&olderThanDays=&targetBytes=&vacuum=0`：只读统计将删除行数、空闲页 / VACUUM 释放估算与 `targetBytes` 按日建议清理天数，不执行任何写操作。
- **测试夹具与随机操作骨架**：
  - 新增 `test/harness/`：`env.mjs` 隔离环境、`mock-gateway.mjs` 模拟 Magpie 网关、`fake-engine.mjs` 假子进程、`write-counter.mjs` 唯一编号写入计数、`random-ops.mjs`（种子 PRNG、`runScenario`、`replayEvents`、`minimizeFailure`、CLI 与示例动作池）、`README.md`（用法与探索记录模板）。
  - `test/manual-lifecycle.mjs` 网关不可达断言对齐 supervisor 行为：保持 `connected` + `warning` 且不还原代理，恢复后清除 warning。
  - 文档：新增 `docs/test-blueprint.md`（issue #62 测试蓝图：现状盘点、A–F 测试矩阵 43 条、性能/磁盘基线方案、CI 三层档位与 5 批路线）并挂入 `docs/README.md` 索引；`docs/development.md` 补充新接口/CLI/夹具说明。
- **测试**：桥接 `node --test test/*.test.js` 538 项（509 通过、29 平台跳过、0 失败；新增 14 项）；引擎 `cargo fmt --check` / `cargo clippy` / `cargo test` 全绿（489 项）；隔离真实引擎验证 `GET /__byok-api__/runs/{id}`（200/404、正文省略）、`bridge.js run-report`（脱敏/时间线/关联）、`previewCleanup` + `readOccupancy`（真实 14 迁移 schema、只读）。
- **版本**：插件 0.3.30；引擎 0.2.65（五平台重建，`integrity.json` `engineVersion` 0.2.65、资产指向 `v0.3.30`）。
- 版本号升至 0.3.30。

## 0.3.29（引擎 0.2.64：BootstrapStatsig 回退保留 Molten 门控与上游异常容错、后台 Shell 完成提示语条件化；桥接侧新增「daemon 未走代理」自动检测与空闲修复）

- **引擎 0.2.64（五平台重建）**：
  - issue #64：BootstrapStatsig 上游响应按 `Content-Encoding` / `Connect-Content-Encoding` 解压（gzip/x-gzip/deflate/br/zstd）后再解码，2xx 解码失败重试上游一次，失败日志带状态/编码/前 24 字节 hex 摘要；local 回退保留最近一次上游的 `molten_agents_window` / `molten_agents_window_open_beta` 门控（`statsig-gate-memory.json`），避免回退时客户端被踢回旧 Agents Window。
  - issue #63：后台 Shell 完成提示语条件化（仅结果改变结论、解除阻塞或需要用户操作时通知；`status=error` 仍须告知失败），新增 A + 两次 Steer 追问 + 后台完成时序/上下文/turn 归属回归测试。
  - 新增 `GET /__byok-api__/runs` 返回活跃 generation 数（供桥接判断客户端空闲后再修复 daemon 代理环境）。
- **桥接侧防护：Agents Window daemon 未走代理**：
  - 检测增强（`lib/cursor-agent.js`）：macOS `ps eww` 只显示被 Node 重写的进程标题，新增 `pgrep -fl grok-agents` 兜底（`daemonEnvironmentFromListing` / `hasEnvironmentTokens`），从标题后残留的环境段读取 `HTTPS_PROXY` / `NODE_USE_ENV_PROXY` / `NODE_EXTRA_CA_CERTS`；读到环境但缺少代理时状态判为 `proxy-missing`（控制台显示「daemon 未走代理」），不再停在 `connection-unverified`。
  - 自动修复（`lib/agents-window-repair.js`，经 `lib/supervisor.js` 周期回调接入 `bridge.js`）：监管器每 15 秒检查一次 `proxy-missing`；持续超过 10 秒宽限期且 `GET /__byok-api__/runs` 为 0（无执行中的 Run）时，优雅退出 Grok Build（仅 `osascript quit`，不强杀）后以 `open -na <app> --env HTTPS_PROXY=… NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=… NO_PROXY=127.0.0.1,localhost,::1` 重开，随后确认新 daemon 已走代理；有活跃 Run 时只记录一次日志并等待空闲；未知活跃状态视为忙碌；重启尝试 10 分钟冷却（冷却期仍继续探测以便确认恢复）；退出超时或启动失败不强杀、不重开。
  - 控制台：「daemon 未走代理」提示补充「桥接会在没有执行中的任务时自动带代理环境重开 Grok Build」；`docs/integrations.md` 与 `docs/cursor-agent-takeover.md` 同步说明。
- **测试**：新增 `test/agents-window-repair.test.js` 8 项（代理环境变量、宽限期后重启、活跃 Run 阻断与等待空闲、未知活跃视为忙碌、健康/断连/非 macOS 不动作、恢复清除 episode、失败冷却重试、`/runs` 接口与不可达处理）；`test/cursor-agent.test.js` 新增 macOS 环境列表解析用例；`node --test test/*.test.js` 524 项（495 通过、29 平台跳过、0 失败）。
- **版本**：插件 0.3.29；引擎 0.2.64（五平台重建，`integrity.json` `engineVersion` 0.2.64、资产指向 `v0.3.29`）。
- 版本号升至 0.3.29。

## 0.3.28（远程控制页 C 方案「通透浮岛」卡片化重设计：双主题视觉、搜索与筛选、左滑手势、Ask 最小化、动态底部留白、模式网格卡；引擎 0.2.63 不变）

- **视觉重设计（方案 C「通透浮岛 · Soft Bento」）**：
  - 重写 `control/execution.css`：浅色（画布 `#F1F4F9`、纯白浮卡、清透钴蓝 `#2B5BFF`）与暗黑（画布 `#101217`、深灰浮卡 `#191C24`、冰蓝 `#4B77FF`）双套 Token；悬浮 Bento 侧栏（22px 圆角）、悬浮顶栏胶囊与底部悬浮输入岛；工具卡 18px 大圆角浮卡与柔和阴影。
  - 侧栏按设计稿重排：品牌区「远程控制 BETA / Grok Build（Cursor）· Magpie Bridge」、搜索框、「＋ 新建会话」实心钴蓝主按钮、状态筛选胶囊、「项目与会话」小标题、圆点药丸「跟随活跃」。
  - 顶栏桌面两行面包屑（工作区路径小字 + 标题 + 右侧主代理徽标）；手机顶栏精简为返回箭头 + 标题 + 右侧主题，主视图隐藏「主代理」徽标与连接绿点（`svgIcon` 新增 `back`、`stop` 图标）。
  - 工具卡细节：Shell 图标深色终端方块、Todo 绿底、Ask 琥珀底、Task 紫罗兰底；卡头两行网格（标题行 + 与标题左缘对齐的 mono 副行）；Shell 命令与输出合并为一体深色圆角终端窗；Todo 增加进度条；「思考」折叠条使用蓝色 sparkle 图标；摘要工作区带文件夹图标、上下文数值品牌蓝高亮；手机摘要统计改为 2 列网格（奇数末格占满整行），长数值完整显示不再截断。
- **输入区与交互**：
  - 上下文圆环移到输入框旁并与发送/停止主按钮同为 44×44 等大对齐，无数据时不显示横杠，点击查看详情。
  - 输入框内嵌透明全屏开关（位于输入框内右端）、输入框圆角浅灰底与细边；手机输入字号 16px、placeholder 精简为「输入消息…」、输入框隐藏原生滚动条；新增 `＋` 引用按钮（插入 `@` 并弹出文件引用菜单）。
  - 运行中停止/发送主按钮互斥切换：空输入显示 44px 红底白方块停止圆钮，输入文字变回蓝色发送圆钮入队；手机参数摘要隐藏 Fast 胶囊与重复 chevron。
  - 提问（AskQuestion）面板可「收起 / 展开作答」，最小化为 46px 琥珀色胶囊（草稿保留、新提问自动展开）；底部留白改由 `ResizeObserver` 实测 `#composer` 高度写入 `--cx-composer-h` 动态驱动，删除 `60dvh + 148px` / `60dvh + 312px` / `340px` 等固定留白魔数。
- **侧栏搜索、筛选与手势**：
  - 新增搜索框（按会话标题、项目名、路径、会话 ID 过滤；输入不丢焦点；过滤时临时展开匹配项且不污染服务端持久化布局，清空后恢复原折叠状态）与状态筛选胶囊（全部 / 运行中 / 已完成）。
  - 手机会话卡支持左滑露出 68px×2「钉住 / 删除」大按钮（删除仍走二次确认），滑开时点击主区域先收起、不误跳转；桌面不启用。
  - 新建会话弹窗运行模式改为大网格卡片（桌面 3 列 / 手机 2 列），带中文说明副标题（Agent / Plan / Debug / Multitask / Ask）。
  - 子代理会话继续遵循原生隐藏底部输入区规则。
- **控制台**：`control/ui.css` 同步「远程控制」配置卡圆角卡片、胶囊按钮与二维码框风格（不删改原选择器）。
- **设计稿归档**：新增 `design/execution-themes/`（三套主题可交互原型、C 全页面设计全集 58 条目、构建与验证脚本）。
- **测试**：更新锁死旧样式的 CSS 断言并新增视觉/交互回归断言；`node --test test/*.test.js` 515 项（486 通过、29 平台跳过、0 失败）；隔离真实服务与 13590 线上实例实测通过（`pageerror` 为 0）。
- **版本**：0.3.28；引擎 0.2.63 与五平台引擎资产不变，`engineAssets` 继续指向 `v0.3.23`，无需重新构建或上传引擎资产。
- 版本号升至 0.3.28。

## 0.3.27（远程控制页：子代理折叠排序与侧栏子代理树、文件名引用预览、`@` 引用文件/文件夹、菜单浮层修复、弹窗放大、会话摘要统计、设置服务端多端同步；引擎 0.2.63 不变）

- **侧栏与子代理**：
  - 当前会话的关联子代理在侧栏对应行下显示缩进子代理树：头部显示数量与运行中数量，默认收起、点击标题展开/收起，展开状态持久化（`expandedSessionSubagents`，服务端同步）；运行中的子代理优先，其余保持原顺序，点击已完成的子代理只高亮并标注「当前」，不再改变列表顺序或跳到最前。
  - 修复桌面端「回到顶部 / 回到最新」圆形按钮点击无效：`setupJumpDrag` 改为拖动超过 6px 后才 `setPointerCapture`，不再吞掉按钮点击（拖动位置持久化不变）。
- **文件名高亮与点击预览**：
  - 助手 Markdown、用户消息与思考文本中的文件引用高亮为可点击 `.cx-file-ref`（支持相对/绝对/`~/` 路径、裸文件名、dotfile/特殊文件名、`:line`/`:line-end`/`#L` 行号；过滤 URL、域名路径、通配符模板与纯扩展名片段）。
  - 点击打开全屏 `#fileViewer`：Markdown 预览/源码切换、代码语法高亮、行号高亮并滚动定位；加载/错误态与大文件截断提示。
  - 新增 `GET /api/execution/file`（`readExecutionWorkspace` + `readWorkspacePreview`）：按会话工作区解析路径，`realpath` 校验工作区边界（拒绝 `..` 与符号链接逃逸），仅普通文本文件（二进制 415、单文件 1.5MB 截断），裸文件名唯一匹配兜底、重名返回 409。
- **`@` 引用与输入菜单**：
  - 新建会话提示词、会话输入框与全屏输入支持输入 `@` 引用文件或文件夹：列出当前工作区顶层条目，继续输入按文件名/路径片段搜索；选中文件插入 `@路径 `、文件夹插入 `@路径/ `；用户消息中的 `@路径.md` 仍可按文件引用高亮与预览。
  - 新增 `GET /api/execution/workspace-files`（`listWorkspaceEntries`）：工作区 realpath 校验，跳过 `node_modules` / `.git` / `dist` / `build` 等目录，限制 16000 条/400ms，索引缓存 30 秒，按前缀与文件名匹配排序。
  - `/` 与 `@` 菜单统一由 `setupTokenMenu` 控制并改为 `position: fixed` 浮层（`positionFloatingMenu`）：按输入框上下可用空间自动决定方向、最多 380px 高、内部滚动、视口内夹紧并随滚动/缩放重定位；修复新建会话弹窗技能菜单被滚动容器裁剪只剩一行半的问题（全屏输入仍使用底部 dock）。
- **界面**：桌面端新建会话弹窗单独放大（宽 760px、最高 88dvh/860px、提示词输入区 164px、内边距与模式按钮同步加宽），移动端保持全宽底部弹层；会话摘要新增「开始执行 / 执行时间 / 上下文 / 推理深度 / Fast」总统计（运行中实时刷新，移动端可横向滚动，旧库缺列兼容）。
- **设置服务端持久化与多端同步**：
  - 新增 `control/execution-ui-settings.js`，设置保存在 `<config>/execution-ui-settings.json`（0600 + 原子写入，按 key 规范化、相同值不递增 `version`）；覆盖项目布局与钉住项目/会话（分组、排序、钉住、折叠/展开、子代理树展开）、主题、侧栏显隐与宽度、跳转按钮位置、输入框折叠、新建会话偏好（模式/模型/工作区/参数）以及各会话运行模式。
  - 新增 `GET /api/execution/settings`、`PUT /api/execution/settings`、`POST /api/execution/settings/migrate`；`/api/execution/state` 的完整与 `unchanged` 响应都携带 `settingsVersion`，在线页面轮询发现变更后自动拉取并幂等应用（拖动侧栏/项目/跳转按钮期间延后，新建会话弹窗打开时不打断编辑）。
  - 浏览器 localStorage 仅作首屏缓存；首次升级自动把本地旧设置按 key 迁移到服务端（只补服务端缺失值，不覆盖已有值）；写请求防抖合并、失败重试、`pagehide` 以 `keepalive` 兜底，未提交的本地值优先于远端。
- **测试**：`node --test test/*.test.js` 515 项（486 通过、29 平台跳过、0 失败）；新增工作区文件列表、文件预览安全边界、设置存储/接口/迁移与版本号、子代理折叠排序、菜单浮层与 `@` 引用等用例及前端静态断言。浏览器实测：桌面 1650×870 与移动端 390×844 下弹窗放大、技能与 `@` 菜单完整显示并正确插入；子代理默认收起、展开与点击已完成子代理顺序不变；临时隔离服务验证旧本地设置迁移、清缓存新设备恢复、双页面实时同步主题/钉住项目/钉住会话/侧栏/输入框折叠/按钮位置/新建会话偏好/会话模式及服务重启恢复；真实 13590 已迁移现有设置并保持。
- **文档**：`docs/console.md`、`docs/development.md`、`docs/capabilities.md` 同步上述能力与设置存储/接口说明。
- **版本**：0.3.27；引擎 0.2.63 与五平台引擎资产不变，`engineAssets` 继续指向 `v0.3.23`，无需重新构建或上传引擎资产。
- 版本号升至 0.3.27。

## 0.3.26（执行页「新建会话」按钮改为低饱和鼠尾草绿强调样式；引擎 0.2.63 不变）

- **界面（远程控制/实时执行页）**：侧栏「＋ 新建会话」按钮由高饱和绿色主按钮（`#16a34a`）改为与页面暖灰纸感 + 低饱和鼠尾草绿一致的强调样式：`--cx-accent-wash` 底色 + `--cx-accent-line` 描边，文字使用正文色，悬停时描边转为 `--cx-accent` 并加深底色，扁平无阴影；亮/暗主题均自动适配，与侧栏选中态、运行模式选择保持同一视觉语言。
- **测试**：`test/execution.test.js` 更新执行页 CSS 断言，校验新建会话按钮使用 accent-wash/line 且不再包含硬编码 `#16a34a`；插件 `node --test test/*.test.js` 510 项（438 通过、72 平台跳过、0 失败）。
- **文档**：`docs/console.md`、`docs/development.md`、`docs/capabilities.md` 同步按钮样式说明。
- **版本**：0.3.26；引擎 0.2.63 与五平台引擎资产不变，`engineAssets` 继续指向 `v0.3.23`，无需重新构建或上传引擎资产。
- 版本号升至 0.3.26。

## 0.3.25（Windows 远程控制页面无法检测 Cursor Agent Host 修复；引擎 0.2.63 不变）

- **修复（Windows 平台远程控制页面新建会话提示「未检测到 Cursor Agent Host（请先打开 Grok Build / Cursor）」）**：
  - **根因**：Windows 上 Cursor Agent Host daemon（`grok-agents`）不使用 Unix socket 文件，而是在命名管道上提供同一 `agent.v1.AgentHostService` Connect/HTTP2 服务。管道名由 Cursor 的 `agentHostDaemonEndpoint` 生成：`\\.\pipe\<pipePrefix>-<用户名>-<sha256(小写 daemon 根目录)前 12 位>`（Grok Build 默认根目录 `%USERPROFILE%\.grok\agent-host-daemon`、前缀 `grok-build-desktop`；独立版根目录 `%USERPROFILE%\.molten-glass`、前缀 `molten-glass`）。`control/agent-host.js` 原先只枚举 `daemon.sock` 并用 `stat.isSocket()` 校验，Windows 命名管道既不在这些路径、`stat` 也不是 socket，导致始终判定未检测到 Agent Host。
  - **修复**：`control/agent-host.js` 在 `win32` 下按 Cursor 相同规则推导命名管道候选（覆盖 `%USERPROFILE%`、`MOLTEN_GLASS_DAEMON_DIR`、`.grok/build-desktop`、`.molten-glass`、`.cursor-agents`，兼容大小写/斜杠/`\\?\` 前缀与用户名替换），并以 `\\.\pipe\` 枚举兜底（过滤 `-grep` 管道，优先当前用户与 Grok Build 前缀）；`CURSOR_BRIDGE_AGENT_HOST_SOCKET` 显式覆盖同样支持管道路径；HTTP/2 一元与流式调用沿用现有 `http2.connect`，协议不变。
  - **验证**：`test/agent-host.test.js` 新增 Windows 管道名推导、候选排序/过滤单测与 Windows 命名管道发现及 `ListModels` / `CreateSession` / `SendAction` 端到端用例；插件 `node --test test/*.test.js` 510 项（438 通过、72 平台跳过、0 失败）；Windows 真机（Cursor 3.36.4、Grok Build，daemon 监听 `\\.\pipe\grok-build-desktop-admin-fc566230fcfb`）实测 `findAgentHostSocket()` 命中该管道、`/api/execution/options` 返回 `available: true` 与 6 个模型。
- **文档**：`docs/console.md`、`docs/capabilities.md` 补充 Windows 命名管道说明。
- **版本**：0.3.25；引擎 0.2.63 与五平台引擎资产不变，`engineAssets` 继续指向 `v0.3.23`，无需重新构建或上传引擎资产。
- 版本号升至 0.3.25。

## 0.3.24（实时执行过程与远程控制 Beta（仅局域网远程控制测试）；项目/会话管理、消息队列、主题切换与素雅视觉；引擎 0.2.63 不变）

- **实时执行过程与远程控制（Beta）**：
  - **范围说明**：控制台「远程控制」按钮与配置卡片均带 Beta 徽标与说明条，明确**本期仅实现局域网远程控制，用于测试；公网远程控制将在后续版本实现**；预留的公网远程控制链接仅保存地址并供页头按钮打开外部地址，不提供公网访问与控制能力。
  - **独立执行服务**：新增 `control/execution-server.js`，默认监听 `0.0.0.0`（可用 `--host 127.0.0.1` / `CURSOR_BRIDGE_EXECUTION_HOST` 收紧），读取 `bridge.db` 并渲染 Cursor 风格执行流；Host/Origin 仅放行回环、本机网卡地址、主机名与显式绑定地址，保留每进程令牌与 CSP；控制台显示本机/局域网地址与离线二维码。执行服务由桥接监管器托管（持久意图 `executionService`、崩溃/健康检查自动重启、端口变化重启、自动接管外部监听、随桥接启停）。
  - **执行页能力**：项目→会话分组（每项目默认 5 个、分页加载更多）与活跃会话栏；主/子代理标签与 Task 卡片定位；Read/Write/StrReplace 与 Markdown 预览/全屏/语法高亮/行级前后 diff，Shell 终端高亮与全屏终端；消息队列显示、编辑、删除、立即发送、上下排序与全屏编辑；项目钉住/拖拽排序/项目组/全部收起展开；会话钉住（独立树默认收起、手动展开并持久化）与二次确认删除；桌面侧栏显示隐藏、拖动调宽（260–560px，双击/Enter 复位，键盘微调）；浅色/暗色主题切换（`?theme` > localStorage > 系统，显式 URL 参数同步）；移动端两级页面、关闭按钮回退、自定义下拉与底部设置弹窗、输入框折叠/全屏输入/上下文圆环。
  - **执行页控制**：经本机 Cursor Agent Host daemon 支持新建会话（工作区、5 种运行模式、模型与上下文/推理/Fast 参数、斜杠命令与技能）、发送消息、停止当前回合、`AskQuestion` 回答面板、跟进消息队列；新增 `control/agent-host.js` 与 `/api/execution/options`、`sessions/new`、`message`、`interrupt`、`interactions/respond`、`queue/edit|cancel|send-now|reorder`、`sessions/delete` 等接口。
  - **视觉刷新**：整体改为暖灰纸感 + 低饱和鼠尾草绿强调，去掉高饱和紫/亮黄描边、渐变与发光阴影，弱化钉住/项目操作/选中态并扁平化 Task 与错误卡片，柔和语法与文件类型配色；新建会话按钮继续使用绿色 `#16a34a`。文档同步更新 `docs/console.md`、`docs/development.md`。
- **测试**：插件 `node --test test/*.test.js` 507 项（479 通过、28 平台跳过、0 失败）；新增 execution、agent-host、qr、supervisor、platform 用例；浏览器实测桌面/移动端、浅色/暗色、侧栏调宽与持久化、钉住会话默认收起、主题切换与无横向溢出。
- **版本**：0.3.24；引擎 0.2.63 与五平台引擎资产不变，`engineAssets` 继续指向 `v0.3.23`，无需重新构建或上传引擎资产。
- 版本号升至 0.3.24。

## 0.3.23（后台完成重复投递收流补发空 turnEnded，修复客户端判掉线持续重投；issue #45；引擎 0.2.63）

- **修复（issue #45 最新现场：Bridge 0.3.22 / 引擎 0.2.62 / Grok Build 3.36.4，取消旧轮次后同一后台完成通知被反复重投，前台追问长时间无输出）**：
  - **根因**：客户端（Grok Build 3.36.4 `@anysphere/agent-client`）只把收到 `interactionUpdate.turnEnded` 的流当正常完成；流结束但没有 `turnEnded` 时抛 `Stream ended without turnEnded — connection likely dropped mid-stream`（`isTransport: true`），按传输错误指数退避重投同一后台完成通知。引擎此前只有 `stale` 分支（`FinishConsumed`）发空 `turn_ended(None)`；`duplicate` 分支（`FinishDuplicate`、`spawn_run_request` 全已接受 / 并发 claim 被拒 / 有效完成并入活跃 run / `StaleTarget`）直接结束流，导致同一完成通知以不同 transport request ID 持续重投（0.13s → 4.85s → 13.68s → … → 277s，间隔指数退避封顶约 70s），直到 5 分钟去重窗口（`BACKGROUND_COMPLETION_RETRY_WINDOW`）过期重新判 `stale` 才结束（与现场 `+343s` 回到 `stale` 一致）。重投期间宿主 wakeup turn 占住 turn 队列，renderer 报 `host turnStarted event mismatched turnId expectedTurnId=B actualTurnId=D1..D4`，前台追问 B 一直未进入引擎（无开流 / 无 `user_message` 入站），90s 后被用户新提交 C 取消（`Request aborted before first token`）。
  - **引擎 0.2.63（`cursor-byok-enhanced`，commit `ee852f5`）**：`cursor/conversation/runtime.rs` 中 `FinishDuplicate` 与 `FinishConsumed` 合并为同一收流分支，均先发空 `turn_ended(None)` 再 `finish_success`；`spawn_run_request` 的 all-accepted 重复、并发 claim 被拒、有效完成并入活跃 run（活跃 run 不在本 transport 时）与 `StaleTarget` 统一走 `finish_consumed_stream`（空 `turnEnded` + `RunFinished Success`）。`handlers.rs` 的 `only_duplicate` 判定与 `duplicate_completion` / `consumed_completion` trace 字段保持不变，便于对照日志。
  - **测试**：引擎 `tests/resume_and_cancel.rs`（duplicate resend 与二次重复投递均断言空 `turnEnded`）与 `tests/conversation_delivery.rs`（并入活跃 run、重复完成用例断言自身流以空 `turnEnded` 收尾）；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（28 套件 472 项通过）。
  - **协议 harness 对照（真实 TLS / HTTP2 / Connect 帧，本机引擎二进制）**：旧 0.2.62 在 D1（stale→duplicate resend）与 D7（旧轮多后台工具 → 取消 → 同一完成通知重复投递 6 次 → 下一条用户消息）失败（`expected an empty turn_ended before stream end`）；0.2.63 default / lite 均 14/14，每轮投递（stale 与 duplicate）都收到空 `turnEnded` + 空 end、0 模型调用、0 工具派发；新 user turn 正常进入模型上下文。
  - **本机真机实测（macOS Apple Silicon，Grok Build 3.36.4，引擎 0.2.63）**：新会话中 Background Shell（`sleep 70`, `block_until_ms=0`）+ 前台 Shell（`sleep 150`）→ 点击 Stop 取消（`cancel action received` → `generation invalidated` → `Run ended outcome=Cancelled`）→ 后台 Shell 完成时客户端发 `background_task_completion`（`verdict=stale`，`background completion consumed; finishing stream without execution only_duplicate=false`）→ daemon 日志 `[nal_agent_retries] Request successful actionCase:"backgroundTaskCompletionAction"`（attempt 0，无重试、无 `Stream ended without turnEnded`、renderer 无 `mismatched turnId`）→ 随后发送新追问，引擎 `classified Cursor RunRequest action action="user_message"` → `Run ended outcome=Completed`，界面回复 `OK`。
  - **插件**：版本号升至 0.3.23，CI 固定 `engine-0.2.63` / `ee852f510656ef62043041b74475acdd4812b810`；`integrity.json` 更新 `engineVersion` 与 `v0.3.23` 引擎资产计划（五平台 `.gz` 摘要随本次重建更新）；`docs/capabilities.md` 记录修复；`test/diagnostics.test.js` 增加 duplicate 收流日志命中 `stale-completion` 提示的断言。
- 版本号升至 0.3.23。

## 0.3.22（控制台「模型」卡片：改名、Fast 预设列与显示名快速填入默认值；引擎 0.2.62）

- **控制台「模型」卡片（原「模型显示名」）**：
  - **改名**：卡片标题由「模型显示名」改为「模型」，摘要、说明文案、`data-tip` 与文档同步；`agent.js` 插件说明同步。
  - **Fast 预设列**：表格新增「Fast 预设」下拉（跟随默认 / 开启（Fast）/ 关闭），与 Context / Effort 预设一致随行内「保存」或「保存全部」写入 `bridge-settings.json` 的 `modelPresets[id].fast`（布尔值；缺省跟随引擎默认非 Fast）；`applyModelPreferences` 为每个模型写入 `preset.fast`（`"true"` / `"false"` / `""`），旧引擎忽略该键，新引擎据此区分显式清除。
  - **显示名快速填入**：显示名列输入框旁新增「默认」按钮，点击把 Magpie 原名快速填入输入框（按引擎 `short_name` 规则仅剥离旧目录末尾 ` · 模型ID` 段，可继续修改或保存；留空仍跟随原名）；输入框 placeholder 同步使用同一默认名。
  - **测试**：`test/bridge-settings.test.js` 新增 Fast 预设规范化/严格校验/目录透传断言；`test/control.test.js` 新增卡片标题、Fast 列、默认按钮静态断言；插件 `node --test test/*.test.js` 480 项（424 通过、56 平台跳过、0 失败）。
- **引擎 0.2.62（`cursor-byok-enhanced`，commit `6e0094f`）**：
  - `effective.json` `preset.fast`（缺失=保留已存值兼容旧插件，空串=清除，`"true"`/`"false"`=设置）；`ModelConfigInput/ModelConfig` 增加 `preset_fast`（兼容 `on`/`off`/`1`/`0`）；迁移 `0014_model_preset_fast.sql` 为 `model_configs` 增加 `preset_fast`；`replace_bridge_models` 目录重建保留未携带的既有 Fast 预设、空串清除、有值写入。
  - `available_model()` 将合法 Fast 预设作为默认变体（`fast == default_fast`），非法值 warn 回退 `false`；`ModelSpec` 增加 `latency_explicit`，Cursor 请求显式 `fast` 参数（含 `fast=false`）优先，未携带时 `ModelConfig::configure()` 才应用 `preset_fast`。
  - 引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings` 通过；`cargo test --locked -p cursor-server` 在 Linux 容器中 lib 303 + bin 14 及集成测试通过（Windows CRLF 工作区下 `prefix_stability` / `root_encoding` 3 项既有模板换行敏感失败，与本次改动无关）。
- **插件**：版本号升至 0.3.22，构建脚本与 CI 固定 `engine-0.2.62` / `6e0094fa10eb5d806e01037f4da068d3762fcfd9`，五平台引擎重建，`integrity.json` 摘要与 v0.3.22 资产计划更新；`CHANGELOG` / `README` / `docs` 同步。
- 版本号升至 0.3.22。

## 0.3.21（继续历史会话 checkpoint 发布报 SQLite 787 外键失败修复；issue #61；引擎 0.2.61）

- **修复（issue #61：v0.3.19 起，继续已有长会话发送新消息时 Agent 中断并显示 Server error，日志 `failed to build or publish Cursor checkpoint` / `(code: 787) FOREIGN KEY constraint failed`，重试与 resume 仍失败）**：
  - **根因**：0.3.19（引擎 0.2.59）的编辑锚点把请求 `conversation_state`（`base`）中全部历史 `turns` 与 `root_prompt_messages_json` 的 Blob ID 作为 `blob_edges` 子引用写入；恢复历史会话时这些 Blob 只存在于客户端 `agentKv:blob:*`，桥接本地 `blobs` 表没有对应记录，`blob_edges.child_blob_id` 外键（SQLite 787）失败，checkpoint 发布中止，Run 失败；复用 turn 的 wrapper edges 与 Read 图片 `step_blob_edges` 对本地缺失 Blob 有同类暴露。
  - **引擎 0.2.61（`cursor-byok-enhanced`，commit `9b2a5b3`）**：`store/cas.rs` 的 `Store::put_blob` 写入前按 child 是否存在于本地 `blobs` 分组，只为存在的 child 写 `blob_edges`；缺失 child 的边跳过并输出聚合 `warn`（`parent_blob_id` / `skipped_edges` / `fields` / `first_child_blob_id`），不阻断 checkpoint 发布；不主动回拉历史 Blob（checkpoint 只回传 ID，`hydrate_messages` / `ensure_turn` 已有按需 GET + SHA-256 校验）。`put_blob_tx` 的 `blobs` / `blob_edges` 写入错误包装为 `Error::Store`，文案带表名与 `parent_blob_id` / `child_blob_id` / `field_name` 上下文。
  - **测试**：引擎 `store::cas` 2 项单测 + `tests/root_encoding.rs::history_resume_with_missing_local_turn_blob_publishes_checkpoint`（删除本地历史 turn Blob 后带 state 续聊仍发布 settled checkpoint，历史 turn id 原样保留，anchor state 经 `SetBlobArgs` 下发）；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（lib 302 + bin 14 + 集成测试）；插件 `node --test test/*.test.js` 479 项（451 通过、28 平台跳过、0 失败）。
  - **本机实测（macOS Apple Silicon，Grok Build 3.36.4，修复前 0.3.20/引擎 0.2.60 vs 修复后引擎 0.2.61）**：新建测试会话首轮完成后删除桥接库中该轮 turn Blob（模拟客户端持有、本地缺失）；修复前发送第二条消息 4 次 `(code: 787) FOREIGN KEY constraint failed`、界面 `Agent error: Server error. The server failed 4 times.`；替换为 0.2.61 引擎（supervisor 原位重启、代理端口不变）后同会话重试成功：日志 `WARN cursor_server::store::cas: Blob edges reference Blobs missing from the local store; skipped ... fields=["conversation_state.turns[0]"]`，多轮工具调用与 checkpoint 持续发布无失败，手动取消 `Run ended outcome=Cancelled` 正常。
  - **插件**：版本号升至 0.3.21，构建脚本与 CI 固定 `engine-0.2.61` / `9b2a5b3a0c43d7e85b3ad0b0908807e159112cd2`，五平台重建，`integrity.json` 与 v0.3.21 引擎资产同步；`docs/capabilities.md` 记录修复。
- **引擎**：升级至 0.2.61（`engine-0.2.61`，commit `9b2a5b3a0c43d7e85b3ad0b0908807e159112cd2`）；五平台重建，`engineAssets` 指向 `v0.3.21` 的 `.gz` 资产。
- 版本号升至 0.3.21。

## 0.3.20（控制台虚拟账号（cursor@ai.com）登录与真实账号切换；虚拟账号下 Computer Use；issue #56；引擎 0.2.60）

- **新增（控制台「账号」卡片：虚拟账号免登录 + 真实账号切换；issue #56 虚拟账号下支持 Computer Use）**：
  - **控制台卡片**：概览下方新增「账号」卡片。顶部醒目提示按模式区分（真实账号绿色「真实账号登录，功能更加完整」+ 说明；虚拟账号琥珀色「虚拟账号：部分功能无法使用」+ 说明，两行结构），显示当前账号（真实账号（邮箱）/ 虚拟账号（cursor@ai.com）/ 未登录）、真实账号备份状态与 Grok Build 运行状态（运行中提示「切换时将自动重启」）；切换行提供「使用虚拟账号（免登录）」「切回真实账号」（无备份时「退出虚拟账号（去登录真实账号）」）与操作提示（切换账号会自动重启 Grok Build（Cursor）；切到虚拟账号时会自动备份真实账号凭据）。点击切换弹出二次确认弹窗（标题 +「需要重启 Grok Build（Cursor）」），点「确认并重启」后自动完成退出、切换与重新启动。
  - **服务端路由（`control/server.js`）**：新增 `GET /api/account`（经引擎 `GET /__byok-api__/account` 读取状态并附带 `cursorRunning`；未连接返回 `connected:false`）与 `POST /api/account/switch`（未连接 503；校验 `mode`；若 Grok Build 运行中先调用 `quitCursor()` 优雅退出并在超时后强制结束，退出失败则中止并返回错误；随后转发引擎 `POST /__byok-api__/account/switch`，完成后调用 `launchCursor()` 重新启动，返回 `restarted` / `launched` / `launchError`；切换失败但客户端原本在运行时也会重新启动客户端）。`lib/platform.js` 新增 `cursorQuitFor` / `cursorForceQuitFor` / `cursorLaunchFor`（macOS osascript+open、Windows taskkill+Cursor.exe、Linux pkill TERM/KILL+`cursor`），`control/cursor-store.js` 新增 `quitCursor` / `launchCursor`。
  - **引擎 0.2.60（`cursor-byok-enhanced`，commit `5a322f8`）**：本地 Statsig 回退追加 `local_computer_use` gate（仅读到本机 `~/.cursor/computer-use-sidecar/installed.json` 的官方 manifest URL 或 `CURSOR_BRIDGE_COMPUTER_USE_MANIFEST_URL` 覆盖时开启）与 `local_computer_use_sidecar_manifest` 动态配置（`darwin` / `win32.{x64,arm64}`）；账号注入写 `cursor.accessToken` 与 `workbench.experiments.statsigBootstrap` 缓存；新增 `/__byok-api__/account`（状态）与 `/__byok-api__/account/switch`（虚拟 ↔ 真实账号，`<data_dir>/account-backup.json` 0600 备份恢复；详见引擎 CHANGELOG）。
  - **测试**：引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（lib 300 + 集成测试）；插件 `node --test test/*.test.js` 479 项（451 通过、28 平台跳过、0 失败；新增跨平台退出/启动命令与 `quitCursor` 等待退出用例）。
  - **本机实测（macOS，Grok Build 3.36.4，控制台 + 真机客户端）**：点「使用虚拟账号（免登录）」弹窗「切换到虚拟账号 / 需要重启 Grok Build（Cursor）」→ 确认并重启：控制台自动退出 Grok Build、切换（生成 0600 备份 15 项、写入虚拟令牌与含 `local_computer_use` gate 的 Statsig 缓存）并重新启动；提示「已切换到虚拟账号，Grok Build（Cursor）已自动重启」，新进程**首次启动**即 `local_computer_use gate on at activation`、sidecar 0.0.1030 校验通过、`serving Cursor Statsig bootstrap source="local"`；客户端把虚拟令牌加密为 `cursor-safe-storage:v1:`（347 字节），`cursor.accessToken` 保持虚拟令牌、无真实账号回写。点「切回真实账号」弹窗「切回真实账号」→ 确认并重启：自动退出、恢复原密文（859）、原 JWT（413）与真实 Statsig 缓存并删除备份，重新启动后提示「已切回真实账号，Grok Build（Cursor）已自动重启」，`source="upstream"`、Computer Use 日志正常。
  - **插件**：版本号升至 0.3.20，构建脚本与 CI 固定 `engine-0.2.60` / `5a322f812eed6a2ba74fc27e62683d3bc8b23915`，`integrity.json` 五平台摘要与 v0.3.20 引擎资产计划更新；`docs/console.md` 新增「账号」章节、`docs/faq.md` 与 `docs/capabilities.md` 同步。
- **引擎**：升级至 0.2.60（`engine-0.2.60`，commit `5a322f812eed6a2ba74fc27e62683d3bc8b23915`）；五平台重建，`engineAssets` 指向 `v0.3.20` 的 `.gz` 资产。
- 版本号升至 0.3.20。

## 0.3.19（issue #59 复测：Cursor 3.35.19 编辑已发送消息仍报错；每轮 UserMessage 写入 conversation_state_blob_id 锚点；引擎 0.2.59）

- **修复（issue #59 复测：Cursor 3.35.19 下新建对话「发消息 → Stop/完成 → 编辑已发送消息重发」仍报 `turn N is not in the model prompt`，引擎日志无新 RunRequest，错误在客户端本地抛出）**：
  - **根因（3.35.19 客户端行为）**：客户端编辑重发（`Rme`）先读被编辑轮 `UserMessage.conversation_state_blob_id`（proto 字段 10）指向的历史 `ConversationStateStructure`，`turns` 前缀一致就直接采用；字段为空才退回到 `state.rootPromptMessagesJson` 中按 `{"role":"user"` 前缀 + `<user_query>\n{文本前 200 字}` 文本匹配，且 3.35.19 的备用路径不解析 32 字节 Blob 引用。agent-host daemon 只在官方本地 loop 路径为 `UserMessage` 写入 field 10（`stateBeforeMessageBlobId`）；BYOK 桥接引擎原样保存客户端 `UserMessageAction.user_message`（无 field 10），而 daemon 持久化的 `rootPromptMessagesJson` 全为 32 字节 Blob 引用（linear root 的 `promptPrefix`/`body`），备用路径必然匹配失败——与根消息内容、字段顺序无关（0.3.17 的 role 首位修复仍必要且已生效）。
  - **引擎 0.2.59（`cursor-byok-enhanced`，commit `f6e1e29`）**：`checkpoint/turns.rs::ensure_turn` 在写入新 turn 的 `UserMessage` 前调用 `anchor_user_message_state`：`conversation_state_blob_id` 为空时把本轮开始前的 `ConversationStateStructure`（`CheckpointBuilder.base`，来自请求的 `conversation_state`）编码为 Blob，经 `BlobSynchronizer::persist`（`SetBlobArgs`）下发，并写入 `UserMessage.conversation_state_blob_id`；锚点 Blob 与 `UserMessage` Blob 附 Blob edges（turns / root_prompt_messages_json / anchor）。新增 `warn_missing_state_anchor`：复用既有 turn（resume / 续写）时若其 `UserMessage` 缺 field 10 记录 warn 日志便于诊断。客户端快路径校验 `anchor.turns == state.turns[..r]` 严格成立。
  - **边界**：升级前生成的旧 turn 的 `UserMessage` 没有 field 10，3.35.x 下编辑这些旧消息仍会失败（需新建会话）；升级后的新消息一律带锚点；3.36.4 兼容。
  - **测试**：引擎 `server/tests/root_encoding.rs` 新增 `user_message_anchors_pre_turn_state_for_history_edit_fast_path`（首轮锚点空 state、第二轮锚点 turns 严格等于被编辑前缀、锚点 Blob 经 `SetBlobArgs` 下发、锚点 root 与 pre-turn 一致）；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（459 passed, 0 failed；lib 291 + bin 14 + 集成测试）；插件 `node --test test/*.test.js` 476 项（448 通过、28 平台跳过、0 失败）。
  - **本机实测（macOS Apple Silicon，Grok Build 3.36.4，引擎 0.2.59）**：新会话发送消息 → `session.sqlite` 中 `UserMessage` blob 出现 field 10（锚点 `5edc5f44…`，空 pre-turn state），锚点经 `getSessionBlobs` 可读且 SHA-256 与 Blob id 一致；编辑该消息重发成功（同一 `user_message_id`、`turns=0`）；发送 `sleep 120` 执行中点击 Stop（日志 `cancel action received` / `pending tool call settled as interrupted` / `Run ended outcome=Cancelled`）后编辑重发成功（同一 `user_message_id`、`turns=1 root_messages=4`），新 turn 的锚点为含 1 个 turn 的 pre-turn state（daemon `agentHost:anchor:5f39d12e…` 索引按需重建，`getSessionBlobs` 返回 182 字节、SHA-256 一致）；resume / 续写路径无自检告警。
  - **插件**：版本号升至 0.3.19，构建脚本与 CI 固定 `engine-0.2.59` / `f6e1e29a082b75e95a729a56ae7b409cba3d598a`，`integrity.json` 五平台摘要与 v0.3.19 引擎资产计划更新；无插件运行时代码改动。
- **引擎**：升级至 0.2.59（`engine-0.2.59`，commit `f6e1e29a082b75e95a729a56ae7b409cba3d598a`）；五平台重建，`engineAssets` 指向 `v0.3.19` 的 `.gz` 资产。
- 版本号升至 0.3.19。

## 0.3.18（模型默认 Context / Effort 预设，更新与重启后保留；引擎 0.2.58；issue #58）

- **新增（issue #58：为每个模型配置默认的上下文长度（Context）与思考程度（Effort）预设，插件/引擎更新、重启桥接后保留，不被模型目录重新生成的默认值覆盖；不再支持的档位回退默认并提示）**：
  - **控制台**：`bridge-settings.json` 新增 `modelPresets`（`模型 ID → {context?, effort?}`，空/缺省跟随模型默认；context 为标准 `200k/356k/500k/800k/1m` 或正整数 token 数，effort 为 `low/medium/high/xhigh/max`，最多 200 条）；「模型显示名」卡片表格新增「Context 预设」「Effort 预设」两列下拉，行内「保存」与「保存全部」一并保存；`applyModelPreferences` 为每个模型写入 `preset: {context, effort}`（空串=显式清除）到 `effective.json`；`/api/agent/models` 返回模型声明窗口 `context` 供校验自定义数值档位；supervisor 的 `modelPrefsSignature` 纳入 `modelPresets`，预设变更即时刷新 `effective.json`。
  - **失效提示**：当前模型可用 Context = 标准 5 档 ∪ 声明窗口数值；若保存的预设不在其中，控制台该行显示「Context 预设 X 已不受当前模型支持，将回退默认」（Effort 同理）；引擎同时回退默认并记录 warn 日志。
  - **引擎 0.2.58（`cursor-byok-enhanced`）**：`effective.json` `preset` → `ModelConfigInput.preset_context/preset_effort`；迁移 `0013_model_presets.sql` 给 `model_configs` 增加 `preset_context`/`preset_effort`；`replace_bridge_models` 在目录重建时保留未携带的既有预设（旧插件/待机刷新不重置）、空串清除、有值写入；`available_model()` 将合法预设作为默认变体（`is_default_*` 与显示名后缀随之变化），不支持的预设回退（Context → 声明窗口/200k，Effort → high）并 warn；`ModelConfig::configure()` 在请求未携带 context/effort 时回退有效预设，请求显式参数仍优先（Cursor 模型菜单里的手动偏好在客户端按模型哈希保存，不会被预设覆盖）。
  - **测试**：引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（lib 291 + bin 14 + 集成测试全部通过）；插件 `node --test test/*.test.js` 476 项（448 通过、28 平台跳过、0 失败）。
  - **本机实测（macOS，Grok Build 3.36.4）**：控制台给 Fable 设 Context=200K、Effort=Medium → 重启 Grok Build 后模型选择器显示「Fable Medium」，发送请求日志 `resolved run model model_id=ea79fdfa… effort="medium" fast=false context=200000`；Opus 在客户端手动设为 200K/Medium 后控制台预设改为 1M/High，请求仍为 `effort="medium" context=200000`（手动偏好优先）；重启引擎后预设保留；预设改为不支持的 `128000` 后引擎日志 `model preset is not supported … preset=128000 fallback=1m`、客户端默认变体回退 `context=1m`、控制台该行显示回退提示；清空预设后引擎清除 `preset_*` 列。
  - **插件**：版本号升至 0.3.18，构建脚本与 CI 固定 `engine-0.2.58` / `697e01ee50a26c34cebcddcf3299942fad97f753`，`integrity.json` 五平台摘要与 v0.3.18 引擎资产计划更新。
- **引擎**：升级至 0.2.58（`engine-0.2.58`，commit `697e01ee50a26c34cebcddcf3299942fad97f753`）；五平台重建，`engineAssets` 指向 `v0.3.18` 的 `.gz` 资产。
- 版本号升至 0.3.18。

## 0.3.17（修复暂停后编辑已发送消息重发报错 `turn N is not in the model prompt`；引擎 0.2.57；issue #59）

- **修复（issue #59：暂停任务后编辑已发送的消息再次提交报错「无法重新提交此消息：turn N is not in the model prompt」）**：
  - **根因**：Cursor 客户端编辑/回滚历史时按根消息 JSON 的字节前缀识别消息——`_be`（`molten/dist/engine/engine.cjs`）只在以 `{"role":"user"` 开头的根消息中搜索 JSON 转义的 `<user_query>\n{用户文本前 200 字}`，找不到即抛出该错误；`SP` 的 toolCallId 回滚替换（`{"role":"tool"` 前缀）与 `<user_info>` 路径重写同样依赖 `role` 首位。引擎 `wire_message` 原先经 `serde_json::Map` 序列化，而 `cursor-server` 目标构建未启用 `serde_json/preserve_order`（`Map = BTreeMap`），顶层键按字母序输出为 `{"content":…,"id":…,"role":"user"}`，前缀检查恒为 false，任意编辑重发都会失败（与是否 Stop 无关，取消链路无额外影响）。
  - **引擎 0.2.57（`cursor-byok-enhanced`，commit `c699dfe`）**：`checkpoint/messages/encode.rs` 新增定序结构 `WireMessage`（`role → content → id → providerOptions`），`stable_messages` / `staged_tool_round` / `staged_final` 统一走新编码；不启用全局 `serde_json/preserve_order`，避免既有 `bridge.db` 的 `payload_json` 键序变化触发同 id 不同内容错误。`checkpoint/roots.rs::project_roots` 按 `BlobId::digest` 比对根 Blob：一致复用，不一致（旧键序 / system prompt 变化）重新 persist 并经 `SetBlobArgs` 下发；升级后旧会话下一条消息会一次性把全部根消息迁移为新键序。新增单测 `root_messages_encode_role_first_and_match_client_history_edit` 与集成测试 `server/tests/root_encoding.rs` 两项。
  - **测试**：引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（lib 287 + bin 13 + 集成测试全部通过）；插件 `node --test test/*.test.js` 475 项（447 通过、28 平台跳过、0 失败）。
  - **本机实测（macOS Apple Silicon，Grok Build 3.36.4）**：旧会话发新消息后客户端会话库中的根 Blob 全部迁移为 `{"role":"…` 开头；编辑最后一条消息重发成功（同一 `user_message_id`、`turns=1` 截断历史）；发送 `sleep 120` 长命令执行中点击 Stop（日志 `cancel action received`、`pending tool call settled as interrupted`、`Run ended outcome=Cancelled`）后编辑该消息重发成功（同一 `user_message_id`、`turns=3` 截断历史）；编辑第 3 轮旧消息成功（`turns=2` 截断）。注：旧会话升级后不先发新消息而直接编辑历史消息仍会失败一次（根 Blob 尚未迁移，属客户端本地状态限制）。
  - **插件**：版本号升至 0.3.17，构建脚本与 CI 固定 `engine-0.2.57` / `c699dfe8cb281ecc1dd7ed9ccf9802f2799b9e77`，`integrity.json` 五平台摘要与 v0.3.17 引擎资产计划更新；无插件运行时代码改动。
  - **兼容范围**：本机 Grok Build（Cursor）3.36.4 上完成上述真机实测，`CURSOR_TESTED` 上限由 3.35.4 扩至 3.36.4（范围 3.28.x–3.36.4），README / 控制台文档与兼容性测试同步。
- **引擎**：升级至 0.2.57（`engine-0.2.57`，commit `c699dfe8cb281ecc1dd7ed9ccf9802f2799b9e77`）；五平台重建，`engineAssets` 指向 `v0.3.17` 的 `.gz` 资产。
- 版本号升至 0.3.17。

## 0.3.16（文档：README 精简与多文档拆分；引擎 0.2.56 不变）

- **文档结构**：README 由 957 行 / 约 122 KB 精简为 320 行 / 约 21.4 KB，保留介绍、工作原理、快速上手、开发摘要、致谢与文档导航；按主题拆分与整理：
  - 新增 `docs/README.md` 文档中心，按读者目标索引全部文档；
  - 新增 `docs/install.md`：前置条件、安装初始化与 Windows / Linux 平台差异；
  - 新增 `docs/integrations.md`：Cursor CLI / Grok CLI、Agents Window、Remote-SSH 与独立 Agents Window Remote-SSH 接管；
  - 新增 `docs/architecture.md`：协议细节、模型目录与显示名、数据与安全；
  - 新增 `docs/development.md`：目录结构、构建流程、发布引擎资产、修改引擎、测试与调试；
  - 扩充 `docs/upgrade-from-upstream.md`：完整差异总览、历史版本原理详解、沿用上游原理与差异边界；
  - 整理 `docs/console.md`（按控制台卡片分节）、`docs/faq.md`（按类别分组 61 条）与 `docs/capabilities.md`（按模块分组 81 条能力）。
- **链接与校验**：README 顶部文档入口与文末文档导航覆盖全部文档；`docs/faq.md`、`docs/plugin-usage.md`、`docs/install.md` 中 Remote-SSH 等交叉链接同步指向新文档；全部文档内部链接与锚点校验 0 失效，版本号、路径、命令、默认值、issue 编号与代码块均保留。
- **引擎**：无变化，仍为 0.2.56（`engineAssets` 继续引用 `v0.3.14` 的五平台 `.gz` 资产）。
- 版本号升至 0.3.16。

## 0.3.15（文档与 FAQ：官方 MCP / 插件市场 / 云端技能依赖真实账号登录；引擎 0.2.56 不变；issue #56）

- **排查结论（issue #56：桥接后官方 MCP / 工具不显示，市场报 `[unauthenticated] Error`）**：
  - 引擎在桥接启动时调用 `local_app/account.rs::inject_if_missing()`：当 Cursor/Grok Build 的 `state.vscdb` 没有真实 `cursorAuth/accessToken` 时注入本地体验账号（`cursor@ai.com`、Ultra，仅用于免登录使用 Magpie 模型与官方模型共存）；已有真实令牌时不会覆盖。
  - 使用本地体验账号时，官方插件市场 / 云端技能请求带本地令牌转发上游返回 401（`[unauthenticated]`），`GetEffectiveUserPlugins` 由引擎本地返回空，`BootstrapStatsig` 上游 401 后回退本地配置（只有桥接必需的 6 个 gate），因此 Computer Use / App Control / Subscriptions / Origin 等依赖官方账号的云端插件与工具不加载；浏览器控制等本地工具仍正常连接。已登录真实账号时 `engine.log` 为 `serving Cursor Statsig bootstrap source="upstream"`，官方云端能力走上游。
  - 本机验证（0.3.14 / 引擎 0.2.56）：真实账号 `state.vscdb` 下 Statsig `source="upstream"`；用本地体验令牌经桥接代理调用 `GetEmail`/`GetMe` 返回 `cursor@ai.com`、`GetEffectiveUserPlugins` 返回 200 空、`BootstrapStatsig` 日志 `Cursor Statsig bootstrap was rejected ... status=401` → `source="local"`（仅 6 个 gate）。
- **文档**：README「3.9 常见问题」新增该现象的原因与处理（登录真实账号、确认 `engine.log` 无 `injected local Cursor account` 且 Statsig 为 `source="upstream"`），能力表同步记录。
- **引擎**：无变化，仍为 0.2.56（`engineAssets` 继续引用 `v0.3.14` 的五平台 `.gz` 资产）。
- 版本号升至 0.3.15。

## 0.3.14（官方模型 HTTP/2 转发启用 native-tls ALPN；引擎 0.2.56；issue #57）

- **修复（issue #57：开启官方模型共存后，官方模型 `grok-4.6`、`gemini-4-neon` 等转发到 `agentn.global.api5.cursor.sh` 全部失败；`engine.log` 记录 `forwarding HTTP/2 Cursor Run` 后 `Cursor upstream HTTP/2 Run failed ... error sending request`，`UpdateConversationMetadata` 等请求同样 502）**：
  - **根因**：引擎 0.2.53（issue #52）起官方模型 HTTP/2 `AgentService/Run` 与 `CursorProxy` 转发改经 reqwest + `use_native_tls()` 客户端；`server/Cargo.toml` 开启了 `http2` 与 `native-tls` 但缺少 `native-tls-alpn`。reqwest 0.12 中 native-tls 后端的 ALPN 通告（`request_alpns(["h2", "http/1.1"])`）与 h2 切换（`negotiated_alpn() == b"h2" → negotiated_h2()`）全部受该特性门控，未启用时客户端只能发 HTTP/1.1。`agentn.global.api5.cursor.sh` 是 HTTP/2-only 服务端（`api2.cursor.sh` 同时支持 HTTP/1.1 与 HTTP/2），因此被路由到 api5 的官方模型 Run 与元数据请求必然 `error sending request`。
  - **引擎 0.2.56（`cursor-byok-enhanced`，commit `22b484c`）**：`server/Cargo.toml` 的 reqwest features 增加 `native-tls-alpn`（启用 `native-tls/alpn` + `hyper-tls/alpn`；native-tls 0.2.18 的 Schannel / Security Framework / OpenSSL 后端均实现 ALPN，不引入新依赖、不改 `Cargo.lock`）。native-tls 客户端通告 `h2, http/1.1` 并按协商结果使用 HTTP/2；不支持 h2 的上游与本地 HTTP 连接保持原行为。`network.rs` 新增 `native_tls_clients_advertise_h2_over_alpn` 回归用例：捕获 `client_builder` 发出的 TLS ClientHello，断言 ALPN 列表包含 `h2` 与 `http/1.1`（移除该特性即失败：`client did not advertise h2 ALPN: []`）。
  - **测试与真机验证**：`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（lib 286 + bin 13 + 集成测试全部通过；本机 CRLF 检出下既有的 `prefix_stability` 模板断言失败与本次改动无关）。Windows 10 隔离引擎经代理请求 `POST https://agentn.global.api5.cursor.sh/agent.v1.AgentService/UpdateConversationMetadata`：0.2.55 返回 502 `http error: error sending request for url (...)`；0.2.56 返回 415 `Unsupported Media Type`（到达服务端，日志 `forwarded Cursor backend request ... upstream_host=agentn.global.api5.cursor.sh status=415`），`api2.cursor.sh` 同请求保持 415 正常；本机直连 `agentn.global.api5.cursor.sh` 仅 HTTP/2 可访问（`curl --http2` 200、`--http1.1` 协议错误）。
  - **插件**：版本号升至 0.3.14，构建脚本 / CI 固定 `engine-0.2.56` / `22b484c63422efe9b14a701b1fea59e38200afce`，`integrity.json` 五平台摘要与 v0.3.14 引擎资产计划更新；无插件运行时代码改动。
- **引擎**：升级至 0.2.56（`engine-0.2.56`，commit `22b484c63422efe9b14a701b1fea59e38200afce`）；五平台重建，`engineAssets` 指向 `v0.3.14` 的 `.gz` 资产。
- 版本号升至 0.3.14。

## 0.3.13（控制台重启不降级、Supervisor 引擎迁移诊断与启动退避；引擎 0.2.55 不变）

- **修复（真机复现：升级/重启桥接插件时旧 Magpie 插件宿主把后台重新装回旧版本，0.3.6/引擎 0.2.51 面对已迁移到 0012_model_aliases 的 bridge.db 启动失败 `Migration(VersionMissing(12))`，监管进程每 ~2 秒重试并刷日志，状态误报 `check certificate trust`）**：
  - **根因一（控制台降级）**：`startInstallJob`/`runSetup` 始终用控制台所在插件副本（Magpie 缓存目录）的 `install.js`，忽略 `installation.json` 记录的已安装源码；当插件宿主副本旧于已安装后台（源码安装后、Magpie 插件更新尚未应用宿主重启、降级等）时，「启动/重启/自动初始化」会静默降级后台。`control/server.js` 新增 `resolveSetupSource`/`choosePackageSource`/`isPackageSource`/`packageSourceVersion`，`startInstallJob` 与手动引擎导入优先使用较新的有效安装源；`control/host.js` 的 `repoRoot` 在 `control-location.json`、`installation.source`、当前副本中选最新版本；`maybeAutoSetup` 在已安装后台版本高于当前控制台版本时返回 `skipped / installed-newer`，旧宿主不再自动重装旧版；`overview` 新增 `consoleStale` 并修正 `upgradePending`（仅当控制台包版本高于后台时为真），控制台提示旧副本与后台版本不一致。
  - **根因二（错误诊断与重试）**：引擎启动失败时 supervisor 固定报「check certificate trust」，且未采集 stderr、没有退避。`lib/supervisor.js` 采集引擎 stderr 尾部，新增 `engineStartFailureMessage()`：识别 `Migration(VersionMissing(N))` 并明确提示数据库已被更新版本引擎迁移、旧引擎无法降级启动，给出升级插件/强制重置恢复路径；其他错误携带最后关键行（证书相关保留提示）；连续启动失败指数退避 2s→4s→8s→16s→30s。`control/diagnostics.js` 新增 `engine-schema-newer` 诊断规则。
  - **测试**：新增 supervisor（迁移错误文案、stderr 捕获、退避）、auto-setup（旧控制台不降级）、control（源码选择优先级、detached install job 使用较新安装源、consoleStale/upgradePending）、diagnostics 用例；全量 `node --test test/*.test.js` 475 项（419 通过、56 平台跳过、0 失败）。
  - **Windows 真机验证**：本机 Magpie 缓存宿主为 0.3.6、bridge.db 已由引擎 0.2.52+ 迁移到 0012 的真实现场；修复后旧宿主副本触发重启/自动初始化均安装 0.3.12 + 引擎 0.2.55 并 connected；重载插件宿主后控制台 0.3.13（package/installed 一致、consoleStale=false）；`/api/selftest` 全层通过（安装/连接/后台引擎/代理/TLS/Windows 系统根证书/Magpie 网关/模型请求 668ms BRIDGE_OK）；控制台「重启」实际执行 install-job done、监管 PID/引擎 PID 正常更新且 connected；Chrome 无头渲染控制台显示已连接、已安装后台与引擎版本正确。
- **引擎**：无变化，仍为 0.2.55（`engineAssets` 继续引用 `v0.3.12` 的 `.gz` 资产）。
- 版本号升至 0.3.13。

## 0.3.12（根会话 MCP 目录精简、默认 Context 跟随模型声明窗口与规则去重；引擎 0.2.55；issue #55）

- **修复（issue #55：根会话全量内联 MCP `input_schema` 导致 `request-context` 不可压缩爆炸，叠加 1M 模型默认 Context=200K 触发 `context overflow after compaction`）**：
  - **根因一**：引擎 `compile/context.rs` 的 `mcp_catalog_mode()` 对根运行无条件返回 Full，`compile_mcp_descriptor()` 把 481 个 MCP 工具的完整 `input_schema` / `definition_path` 内联进 `<mcp_meta_tools>`（issue 实测约 1.7MB、47.5 万 tokens）；压缩阶段 `compaction.rs::partition()` 保留最新 `request-context:*` 消息，`validate_compacted()` 发现 `prompt + 保留消息 + 摘要` 仍超过预算即报错，固定底噪大于预算时压缩永远无法收敛。
  - **根因二**：引擎 `services/model_catalog.rs` 的 `DEFAULT_CONTEXT = "200k"` 对所有模型固定，模型目录默认变体始终是 200K；客户端默认变体发送 `context=200k`，`compile/model.rs` 解析为 200,000 后 `configuration.rs::configure()` 以请求参数优先，覆盖了模型在 `effective.json` / `model_configs` 声明的 `context = 1,000,000`，压缩预算只有 180,000。
  - **引擎 0.2.55（`cursor-byok-enhanced`）**：`mcp_catalog_mode(context)` 不再区分根运行与子代理，完整目录估算超过 8,000 tokens 即 Compact（只输出 server + 工具名 + 120 字符用途，引导 `GetMcpTools` → `CallMcpTool`）；`compile/run.rs` 在 Compact 运行的 prompt 工具集缺少 `GetMcpTools` 时（Ask / Plan / Debug / Multitask 静态清单未声明）从内置工具目录补入其定义，普通运行的工具集与前缀摘要不变；`request-context` 的 `rules` / `non_file_rules` / `cloud_rule` 按 `trim()` 内容去重并保持顺序；`default_context_value()` 让目录默认变体跟随声明窗口（1M → `1m`、500K → `500k`、自定义窗口用数值、未声明保持 `200k`），`is_default_*` 与显示名后缀基于该默认档位，用户手动选档仍以请求参数为准。
  - **测试**：引擎新增 `context.rs` 根/子代理大目录 Compact、481 工具场景、规则去重，`model_catalog.rs` 1M / 500K / 自定义 / 未声明默认变体，`compile/model.rs` `context=1m` 解析、`prompting/compiler.rs` 内置工具解析，以及集成测试 `server/tests/mcp_catalog_compaction.rs`（Agent/Plan 大目录精简且 `GetMcpTools` 可调用、Plan 小目录保持 Full 且不注入）；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server` 全绿（lib 285 项 + 集成测试全部通过）；插件 `node --test test/*.test.js` 469 项（441 通过、28 平台跳过、0 失败）。
  - **本机实测（macOS Apple Silicon，0.3.12 + 引擎 0.2.55，Grok Build 3.35.19）**：同一会话升级前（0.2.54）最新 `request-context` 为 471,887 字符、`<mcp_meta_tools>` 106,824 字符 / 101 个工具含 101 份 `<input_schema>`；升级后内嵌 Agent 面板与 Agents Window 新回合的 `request-context` 均为 383,191 / 382,447 字符，`<mcp_meta_tools>` 降至 17,388 字符、0 份 `<input_schema>`（101 个工具名与短描述，引导 `GetMcpTools`）；默认变体 Sonnet High（未手动选 Context）升级前日志为 `effort="high" fast=false context=200000`，升级后同模型同变体为 `context=1000000`；Agents Window 通过 MCP 调用 `user-datetime.get_current_datetime` 成功返回当前时间并完成回合；切到 Plan 模式后大目录同样精简并正常完成回合；`cursor-agent-official -p` 经隔离 0.2.55 引擎返回 `OK`。
- **引擎**：升级至 0.2.55（`engine-0.2.55`，commit `e30b3fae3a131f80c6c8a4eec11a03dc849d8ce7`；包含 0.3.11 未单独发布的 issue #54 显示名修复）；五平台重建，`engineAssets` 指向 `v0.3.12` 的 `.gz` 资产。
- 版本号升至 0.3.12。

## 0.3.11（模型显示名保留供应商，控制台别名原样显示；引擎 0.2.54；issue #54）

- **增强（issue #54：多个供应商共用同名模型时，Grok Build（Cursor）新增模型列表 / 模型选择器无法区分供应商）**：
  - **根因**：Magpie `/v1/models` 的 `magpie_label` 为「模型名 · 供应商」（如 `GPT-6.1 Sol · 供应商`、`DeepSeek V4 Pro · 供应商B`），`connection.json` 的模型 `name` 保存该标签；引擎 `short_name()` 按 ` · ` 切段只取第一段，把供应商后缀丢弃（原始动机是规避上游 `${name} · ${id}` 拼出的三段长名）。
  - **引擎 0.2.54（`bin/cursor-magpie-bridge.rs`）**：默认 `display_name` 保留完整「模型名 · 供应商」标签，仅剥离末尾与模型 ID 相同的段（`Opus · routing group · group/opus` → `Opus · routing group`），空名回退 `id`；`BridgeModel` 新增 `alias` 字段，`alias: true`（控制台自定义显示名）原样显示、不追加供应商、不剥离任何段，别名留空回退 `id`。
  - **插件（0.3.11）**：`lib/config.js` `gatewayModels()` 名称优先取 live 目录的 `magpie_label`（带供应商），其次 `name` / 连接记录 name / `id`；`lib/bridge-settings.js` `applyModelNames()` 自定义显示名时附加 `alias: true`；控制台「模型显示名」`?` 说明更新（默认「模型名 · 供应商」完整显示、别名原样显示）；README 2.5 / 5.4 同步。
  - **测试**：插件新增 `gatewayModels` magpie_label 优先、`applyModelNames` alias 标记与控制台文案断言；引擎新增默认标签保留供应商 / 三段剥 ID / 同名不同供应商区分 / 别名原样用例；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test --locked -p cursor-server --bin cursor-magpie-bridge`（13 项）通过。
  - **本机实测（macOS Apple Silicon，0.3.11 + 引擎 0.2.54）**：默认模型在 Grok Build（Cursor）Settings → Models 显示完整「模型名 · 供应商」（如 `Sonnet · routing group`、`MiniMax-M4 · Qoder CN`、`DeepSeek V4.1 Flash · DeepSeek`、`GPT-6.2 Sol · 供应商`），控制台自定义显示名的模型（`Opus`、`Fable`）原样显示、不追加供应商；`model_configs` 各模型 `model_hash` 与升级前一致；隔离环境假网关实测同名双供应商显示为 `DeepSeek V4 Pro · 供应商A` / `DeepSeek V4 Pro · 供应商B`，别名显示为 `我的别名 · 任意`；`cursor-agent-bridge -p --trust "Say OK only."` 返回 `OK`，引擎日志路由到原模型哈希 `e19b4cad1d926986`。
- **引擎**：升级至 0.2.54（`engine-0.2.54`），五平台重建，`engineAssets` 指向 `v0.3.11` 的 `.gz` 资产。
- 版本号升至 0.3.11。

## 0.3.10（修复 issue #53 复测：插件宿主 PATH 缺 WindowsPowerShell 导致「安装证书」报 Executable not found；引擎 0.2.53 不变）

- **修复（issue #53 复测：升级 0.3.8 后点击「安装证书」仍失败，报 `Executable not found in $PATH: "powershell"`；用户以管理员运行 Magpie、把 `System32` 加入系统 PATH 并重启仍无效）**：
  - **根因**：`powershellExecutable()` 只用 `platform.findExecutable(['powershell','pwsh'])` 查 PATH，找不到时退回裸名 `powershell`；PowerShell 实际位于 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（不在 `System32` 根下）。Magpie 插件宿主（`magpie-bun.exe`）的 PATH 未包含该目录时，Bun 的 `spawnSync` 直接报 `Executable not found in $PATH: "powershell"`（本机用 Magpie 自带 Bun + 精简 PATH 精确复现，绝对路径可正常执行）；同时 `machineRootTrusted()` 也依赖 PowerShell 回读本机 Root，导致已提权直连 `certutil` 成功也无法识别、UAC 提权路径无法执行。另 `lastLogLine` 未匹配「证书未加入…」行，自动初始化提示误取「原生引擎已下载并通过校验」作为失败详情。
  - **修复（`lib/install.js`、`control/server.js`）**：`powershellExecutable(environment)` 改为优先解析 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（含 `Sysnative`、`ProgramFiles\PowerShell\7\pwsh.exe` 候选），最终回退标准绝对路径而不再返回裸名；`windowsCertutilExecutable` 与 `windowsRegExecutable` 同样从 `SystemRoot`/`SYSTEMROOT`/`windir` 绝对定位（含 `Sysnative` 兜底）。本机 Root 信任回读改为注册表探针 `reg query HKLM\SOFTWARE\Microsoft\SystemCertificates\Root\Certificates\<SHA1>`（绝对路径 `reg.exe`，非提权可读，不依赖 PowerShell；本机在 Bun + 精简 PATH 下实测可用），安装器 `trustWindowsCertificateDetailed()`、控制台 `/api/certificate` 与 `/api/selftest` 的系统根证书检查共用。`lastLogLine` 失败行正则补充 `未加入|Executable not found|not found|ENOENT|spawn`，自动初始化提示显示真正的证书错误。
- **测试与验证**：`test/install.test.js` 新增 PowerShell 绝对路径候选（空 PATH 命中 `WindowsPowerShell\v1.0\powershell.exe`）、注册表探针（存在/不存在、不调用 PowerShell）用例；`test/control.test.js` 新增精简 PATH 下提权脚本使用绝对 PowerShell 路径、信任探针走 `reg query`、`lastLogLine` 优先证书错误用例；全量 468 项（412 通过、56 平台跳过、0 失败）；本机用 Magpie 自带 `magpie-bun.exe` + 精简 PATH 实测：注册表探针识别真实已信任 CA、`installBridgeCertificate` 返回已受信任（无需 PowerShell）、控制台接口/按钮流程通过；UAC 弹窗确认仍无法自动点击，已由单元测试覆盖。
- **引擎**：无变化，仍为 0.2.53（`engineAssets` 继续引用 `v0.3.9` 的 `.gz` 资产）。
- 版本号升至 0.3.10。

## 0.3.9（issue #52：Windows 残留注入清理与自检诊断加固；引擎 0.2.53 官方目录超时与 HTTP/2 官方模型转发）

- **修复（issue #52：Windows 使用插件后断开/移除仍显示 Magpie 模型列表、内置模型不可用、需要重装 Cursor）**：
  - **根因**：Magpie 插件页移除只恢复 `connection.json`，不会执行本插件 `setup.command uninstall`；Windows 停止使用硬终止，`agent-env.cmd` / 被接管的开始菜单快捷方式可能残留，Cursor 从桥接 launcher 启动时继续注入失效的 `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS`；Cursor 会把模型目录持久化在 `state.vscdb`（`availableDefaultModels2` / `aiSettings`），代理未恢复时无法刷新官方目录；`connectionText()` 只取第一个可读候选，旧/坏文件可能遮蔽断开；自检 TLS 显式使用 `ca.crt`，不能证明 Windows 系统根已信任。
  - **Windows 生命周期清理（`bridge.js`、`lib/windows-launch.js`、`lib/install.js`、`install.js`）**：supervisor 每次状态发布把开始菜单接管与连接状态对齐（connected/standby 安装，disconnected/error/stopped 还原快捷方式并移除 launcher），`createWindowsLaunchSync` 对重复状态去重；`stopJob`（Windows/Linux/macOS）与 `uninstall` 显式调用 `removeAgentEnv`，卸载时 `restoreProxy` 失败/跳过不再中止并输出具体键名；控制台「停止」与 supervisor 日志输出 restore 跳过的键。
  - **连接文件读取（`lib/config.js`、`bridge.js`、`control/server.js`）**：新增 `chooseConnection` / `chooseConnectionText`，在多候选路径中选择最新且可解析的 JSON 对象；supervisor 与控制台共用，避免过期 `%APPDATA%` 或半写文件遮蔽有效连接/断开。
  - **自检与诊断（`control/selftest.js`、`control/diagnostics.js`、`control/server.js`）**：Windows `/api/selftest` 新增「Windows 系统根证书」检查（读取 LocalMachine Root 实际信任）；诊断包新增 `injection` 快照与残留提示（`stale-cursor-proxy` / `stale-agent-env` / `stale-windows-launch` / `pending-proxy-journal`），并归类 `Cursor catalog upstream timed out/unavailable`；README FAQ 补充手动清理与模型列表缓存说明。
  - **引擎 0.2.53**：官方目录上游请求 4 秒超时并回退缓存/本地目录；出站 reqwest 客户端 10 秒 `connect_timeout`；HTTP/2 官方模型 `AgentService/Run` 改用 native-tls + 系统代理的 reqwest 流式转发（启用 `http2`）；vendored hudsucker 优先使用系统根证书（`rustls-native-certs`），空库回退 webpki roots（详见引擎 CHANGELOG）。
- **测试与验证**：插件全量 464 项（408 通过、56 平台跳过、0 失败）；引擎 `cargo fmt --all -- --check`、strict clippy、`cargo test --locked -p cursor-server --lib` 279 通过（全量仅既有 Windows CRLF 模板断言失败，与本次无关）；Windows 真机隔离生命周期 5 项 PASS（断开清理陈旧 `agent-env.cmd`、连接写入代理/env/接管快捷方式、断开精确还原设置+移除 env+恢复快捷方式、重连、最终清理）；Windows 新引擎在挂起假代理下 `AvailableModels` 4.04 秒返回 200 并回退本地目录（日志 `Cursor catalog upstream timed out timeout_ms=4000`）。
- **引擎**：升级至 0.2.53（`engine-0.2.53`，commit `f6992e65f8daa847f262537e30844851ce10df77`；五平台重建，`engineAssets` 指向 `v0.3.9` 的 `.gz` 资产）。
- 版本号升至 0.3.9。

## 0.3.8（修复 Windows 证书安装路径拆分与诊断缺失，控制台新增「安装证书」兜底；引擎 0.2.52 不变；issue #53）

- **修复（issue #53：Windows 上证书加入本机受信任根失败、退出码 1 且未出现 UAC 窗口，两处根证书库均无证书）**：
  - **根因**：`trustWindowsCertificate()` 用 PowerShell `Start-Process -FilePath certutil.exe -ArgumentList @('-addstore','Root','<cert>') -Verb RunAs -WindowStyle Hidden -Wait` 提权安装。Windows PowerShell 5.1 会把 `-ArgumentList` 数组用空格拼接且不加引号（本机实测含空格路径被拆成多个参数），证书路径含空格（Windows 用户名或配置目录带空格）时 certutil 收到残缺路径必然失败；Magpie 已以管理员身份运行时 `-Verb RunAs` 不弹 UAC，与 issue「无 UAC 窗口、两处根证书库均无证书」的现象吻合。另外 `exec(..., {optional:true})` 的退出码与 stderr 被完全丢弃，PowerShell 被策略拦截、Start-Process 抛错、用户取消 UAC 或 certutil 失败都只显示同一句「请在管理员确认窗口选择『是』后重试」。随包引擎只读 `CERT_SYSTEM_STORE_LOCAL_MACHINE` Root，Windows 上暂不支持免系统根的连接方式。
  - **安装器（`lib/install.js`）**：新增 `trustWindowsCertificateDetailed()`：先回读本机 Root；若当前进程已有管理员权限（Magpie 以管理员身份启动）直接执行 `certutil -addstore -f Root <cert>`（不经 PowerShell/Start-Process，Node 参数转义可正确处理空格/中文/单引号路径）；否则再走一次 UAC 提权并回读校验。提权脚本改用单个已加引号的 `-ArgumentList` 字符串（`-addstore -f Root "<cert>"`），修复含空格路径拆分；保留 PowerShell/certutil 的退出码与 stderr 关键行写入安装日志；`initializeCertificate()` 失败信息附带具体原因与「或在控制台点『安装证书』」提示。
  - **控制台兜底（`control/server.js`、`control/ui.*`）**：新增 `POST /api/certificate` 与 Windows 专用「安装证书」按钮（异步执行、占用共享 busy 锁）。CA 缺失时用已安装 release / 仓库 / 缓存引擎执行 `--init-ca`；依次检查本机 Root → 已信任直接返回 → 直连 certutil → UAC 提权回读校验；失败时返回具体错误、证书路径与手动命令 `certutil -addstore -f Root "<路径>"`，并提示可在管理员终端运行或双击 `ca.crt` 导入「本地计算机 → 受信任的根证书颁发机构」。自动初始化失败且错误与证书相关时，控制台恢复步骤追加「安装证书」提示。
- **测试与验证**：`test/install.test.js` 新增含空格/单引号路径引用断言、已提权直连 certutil 成功路径、失败详情进入错误信息；`test/control.test.js` 新增 `installBridgeCertificate` 分支（已信任/直连/提权/失败/缺证书/非 Windows）、`/api/certificate` 端点与 busy 锁用例、按钮静态断言；顺带修复 Windows 上 manual engine import 测试未隔离 `%APPDATA%/%LOCALAPPDATA%` 导致的真实引擎缓存污染。全量测试 456 项（400 通过、56 平台跳过、0 失败）；本机 Windows 10 真机验证：控制台页面（Chrome 无头真实渲染）显示「安装证书」按钮并点击成功，真实 PowerShell 回读本机 Root 命中已信任证书，正常/失败（注入）两条界面路径均正确输出提示与手动命令。
- **引擎**：无变化，仍为 0.2.52（`engineAssets` 继续引用 `v0.3.7` 的 `.gz` 资产）。
- 版本号升至 0.3.8。

## 0.3.7（模型哈希与显示名解耦，保留旧哈希兼容别名；引擎 0.2.52；issue #11）

- **修复（issue #11：控制台修改模型显示名导致 Cursor 旧会话丢失原选模型）**：
  - **根因**：引擎 `model_hash()` 的哈希输入包含 `display_name`；控制台热改显示名会改写 `effective.json` 的 `name`，目录热更新后 `model_hash` 变化，而 Cursor 以 `AvailableModel.name`（即 `model_hash`）持久化选模标识，旧会话因此报 `unknown model` 或回落到其他模型。
  - **引擎修复（0.2.52）**：`model_hash()` 仅按路由身份 `request_url + model_id + api_key (+ openai_endpoint for OpenAI)` 计算，`display_name` / `tooltip_data` / `group_name` 成为纯展示字段；不同供应商或路由的同名模型仍按路由与凭据区分。
  - **旧哈希兼容别名**：新增迁移 `0012_model_aliases.sql` 的 `model_aliases(alias_hash, model_hash)` 表；`replace_bridge_models` 将旧公式哈希（旧库行标识与 `legacy_model_hash`）及历史别名延续到新主标识；`Store::model()` 支持按别名解析；`AvailableModels` 通过 `id_aliases` 暴露本地模型别名；`update_model` 同路由旧行保留原标识；删除模型同步清理别名。显示名热更新后主标识稳定、历史别名持续保留。
  - **测试与验证**：引擎新增 `model::configuration`、`store::models`、`services::model_catalog`、`bin/cursor-magpie-bridge` 用例并通过 `cargo fmt --check`、strict clippy 与全量 `cargo test -p cursor-server`；本机真实引擎目录改名后 `model_hash` 保持稳定，0.2.51 旧库升级后旧哈希仍可解析为别名；插件全量测试通过；Grok Build 真机实测：改显示名后旧会话直接续聊无需重选模型。
- **引擎**：升级至 0.2.52（`engine-0.2.52`，commit `9208880`；五平台重建，`engineAssets` 指向 `v0.3.7` 的 `.gz` 资产）。
- 版本号升至 0.3.7。

## 0.3.6（修复取消后旧代后台完成仍启动新模型循环；引擎 0.2.51；issue #45）

- **修复（issue #45：已取消/被新 generation 取代的旧代后台任务完成通知仍会启动新的模型循环，按旧要求继续写文件/派发工具）**：
  - **根因**：客户端以无 parent headers 的独立 transport 派发 `background_task_completion`；引擎将其编译为 `starts_turn=true` 的独立 root Run，在无 active run 时经 `deliver` 入 pending 并立即 `take_pending` 折叠回 `initial_messages` 启动全新模型循环（`RunAction::Start`）。取消（`CancelAction`/prepare 取消）与替换路径没有登记「发起代已失效」，首次送达的旧任务通知可跨过取消边界继续执行；0.2.49 的取消结清、Resume 守卫与 120s 看门狗均不覆盖该新轮。
  - **引擎修复（0.2.51）**：
    - **失效代登记与回查**：`CancelAction`、同 transport 新 generation 替换、`activate` 抢占前代时登记失效 run（内存 + `invalidated_generations` 迁移表，跨重启生效；transport 断开/引擎退出不登记）；新增 `tool_call_origins` 按 `tool_call_id` 回查发起代（`tool_round_calls → tool_rounds → runs`）。
    - **逐项判定与消费/执行分离**：`evaluate_background_completion` 判定 `valid/stale/progress_only/duplicate/unknown_origin` 并过滤；stale/进度/重复只记入去重表，不触发模型或工具；整批不可执行时以空 `TurnEndedUpdate` + 正常结束流 ack（不启动 generation）。覆盖无/有 parent headers、活跃流 `ConversationAction`、内部 `WakeBackgroundCompletion`、`pending` 队列（`take_pending_eligible`/`restore_pending`）与 `forward_background_completion` 兜底；并发重复完成由 Claim 去重，`prepare` 后与 `activate` 前在 `generation_gate` 下二次校验。
    - **诊断**：HTTP/2 `agent run stream opened/closed` 与其他帧记录；`background completion item verdict`（request_id/tool_call_id/verdict/origin_run_id/status）、`background completion evaluated`、`background completion consumed without execution`、`generation invalidated for background completions`；`model context prepared` 增加 `simulated_messages`、`user_message_ids`；pending 日志增加 `pending_depth`。
    - **插件诊断**：`control/diagnostics.js` associations 汇总新字段/计数（completionVerdicts/completionsEvaluated/staleCompletionsConsumed/generationsInvalidated/streamsOpened/streamsClosed），`classify` 新增 `stale-completion` 提示。
  - **测试与验证**：引擎新增集成测试 3 项（stale 消费无模型/无工具 + 重发去重 + 新用户 turn 正常、progress-only ack、completed origin 正常唤醒对照），`cargo fmt --check`/strict clippy/全量 `cargo test -p cursor-server` 通过；插件全量 451 项（425 通过/26 平台跳过/0 失败）；隔离协议 harness 既有 7 场景 + 新增 D1–D6 在新引擎 default/lite 均 13/13（旧 0.2.49 对照 8/13）；Grok Build / Cursor 3.35.12 真机复测：正常未取消后台完成 `verdict=valid` 正常唤醒且无 `turnStarted mismatch`；取消 + 新指令后旧代后台完成延迟到达时 `verdict=stale`、`consumed without execution`、空回合正常关流，客户端 23ms 收到 `Request successful` 且无重试，无 `host turnStarted event mismatched turnId`，界面与后续 Steer（`inject_context`）正常。
- **引擎**：升级至 0.2.51（`engine-0.2.51`，commit `1ed3fea`；五平台重建，`engineAssets` 指向 `v0.3.6` 的 `.gz` 资产）。
- 版本号升至 0.3.6。

## 0.3.5（修复提交信息 525 与 Fork 后历史图片 prepare 失败；引擎 0.2.50；issue #48/#50）

- **修复（issue #50：经桥接「AI 生成提交信息」稳定 `HTTP 525`）**：
  - **根因**：提交设置为空 `model_id`（直连；插件控制台未暴露提交模型设置时始终如此）时，引擎 `commit_message::forward_direct` 错误复用 Tab 设置 `tab_settings().service_url()`；默认 `TabMode::Public` 指向公共 Tab 服务 `https://tab.leokun.cn`，`WriteGitCommitMessage` 被转发到该主机并收到 Cloudflare 525（实测 `tab.leokun.cn` 的 `/` 与 `WriteGitCommitMessage` 均返回 525），而 Cursor 官方直连 `api2.cursor.sh` 正常。
  - **引擎修复**：直连提交信息直接走 `proxy::forward`，遵循代理写入的 `x-server-upstream-url` 回到原始 Cursor 主机（无头模式回退 `CursorProxy` 上游）；Tab 设置只作用于 Tab/CPP 路由。转发日志新增 `upstream_host`（不含 query/凭据）便于识别转发目标。
- **修复（issue #48：Fork 含历史图片的会话后纯文本追问失败，`Cursor message is missing image`，8 次重试均未调用模型）**：
  - **根因**：Cursor 客户端在 checkpoint root 消息中把历史图片序列化为 `{"type":"image","image":{"__type":"Uint8Array","hex":"..."},"mimeType":"image/jpeg"}`（AI-SDK Uint8Array JSON 形态）；引擎 `messages::decode` 只接受 `image` 为 base64 字符串，`required_string(part,"image")` 对对象返回 `None` 并报 `Cursor message is missing image`。图片本体内联在十六进制中，客户端已传、并非 blob 缺失；引擎此前只读写自己写入的 base64 形态，Fork 后分支首次以 Magpie 模型水合客户端原始 root 消息时触发。首次等待约 20 秒来自 243 条 root 的串行 KV GET，之后命中本地 `bridge.db` 缓存约 8 ms 在同一消息再次失败。
  - **解码兼容**：支持 `Uint8Array` hex（含 `__type`/裸 `hex`）、data URL、旧 base64 字符串、`data` 字段（base64/Uint8Array/字节数组）及 `mimeType`/`mediaType` 回退；无法解码返回带 part 序号与编码类型的 `Error::Attachment`，不静默丢图、不记录图片正文。编码端保持 base64 字符串输出，避免破坏已发布 checkpoint 前缀。
  - **工具结果图片**：`decode_tool_result` 解析 `experimental_content` 中的图片到 `provider_parts`；`provider_parts` 非空时随消息持久化，`encode.rs` 将图片按 `{"type":"image","data":base64,"mimeType":...}` 写回 `experimental_content`；旧版已持久化、缺少 `provider_parts` 的同一工具结果消息导入时一次性补全（其余字段一致，真实内容冲突仍拒绝）。
  - **prepare 诊断与容错**：`hydrate_messages` / `compile/images.rs` 输出脱敏结构化字段（`root_message_index`、`blob_id`、`part_index`、`image_encoding`、`message_id`、`image_index`、`image_reference`、`lookup_result`、`timeout_ms`，不含图片字节或正文；故障日志用 `error` 级以保留在轻量模式）；缺失 Blob 时 250ms 后重试一次；`GET_TIMEOUT` 超时单列 `Error::BlobTimeout`（`unavailable`）；历史 root 消息缺失或历史图片不可解码返回 `failed_precondition`（非重试，避免对同一不可恢复错误反复自动重试），当前轮 `SelectedImage` 缺 blob/缺 payload 保留 `invalid_argument` 并附 message id / image index / Blob 提示。
- **引擎**：升级至 0.2.50（`engine-0.2.50`，commit `07a6ce6`；五平台重建，`engineAssets` 指向 `v0.3.5` 的 `.gz` 资产）。
- **测试**：引擎 `messages` 单测 6 项、`commit_message` 直连转发 1 项、新增 `image_history` 8 项；`cargo fmt --check`、strict clippy、全量 `cargo test -p cursor-server` 通过（273 lib + 全部集成测试）；插件全量 450 项（424 通过、26 平台跳过、0 失败）通过；本机 macOS（Apple Silicon）隔离真实引擎验证通过（#48 Cursor `Uint8Array` 历史图片进入模型请求、malformed 历史图片返回 `failed_precondition` 且日志字段齐全、#50 `WriteGitCommitMessage` 转发到 `api2.cursor.sh` 不再 525），本机升级 0.3.5 / 引擎 0.2.50 后后台状态 `connected`。
- 版本号升至 0.3.5。

## 0.3.4（本机 cursor-agent 注入面同步导出小写代理变量与 no_proxy；引擎 0.2.49 不变）

- **修复（本机 shell 设了小写代理变量时 cursor-agent / Agents Window 绕过桥接）**：
  - **`agent-env`（`envText`）**：POSIX 分支在导出大写 `HTTPS_PROXY` 后镜像导出 `https_proxy="$HTTPS_PROXY"`（Node/undici 小写优先）；Windows 环境变量大小写不敏感，保持 `set "HTTPS_PROXY=..."` 不变。
  - **Agents Window 环境钩子（`envHookText`）**：`NO_PROXY` 先并入主机原有小写 `no_proxy` 条目（`${no_proxy:+,$no_proxy}`）再导出小写 `no_proxy="$NO_PROXY"`，保证 `127.0.0.1` / `localhost` 回环直连豁免不被主机小写 `no_proxy` 覆盖。
  - **一次性命令（`shellCommand`）**：POSIX 命令前缀同时带 `HTTPS_PROXY` 与 `https_proxy`，与控制台展示、手动试用一致。
- **引擎**：无变化，仍为 0.2.49（纯插件 JS 升级，`engineAssets` 继续引用 `v0.3.2` 的 `.gz` 资产）。
- **测试**：`test/cursor-agent.test.js` 补充小写变量断言与一次性命令断言；全量 450 项通过（424 通过、26 平台跳过、0 失败）。
- 版本号升至 0.3.4。

## 0.3.3（Remote-SSH 远端 profile 同时导出小写代理变量与 no_proxy 对称补齐；合并 PR #51）

- **修复（Remote-SSH 独立 Agents Window 请求绕过桥接，报 `Unknown model ID`）**：
  - **根因**：远端主机 `.bashrc` 的 `proxy_on` 会把小写 `https_proxy` / `http_proxy` 指向局域网 Clash；Node/undici（`NODE_USE_ENV_PROXY=1`）优先读取小写变量（`process.env.https_proxy ?? process.env.HTTPS_PROXY`），而 profile 块此前只覆盖大写 `HTTPS_PROXY` / `HTTP_PROXY`，远端 agent host 仍走局域网代理、绕过本机桥接。
  - **修复（PR #51）**：在带 `/dev/tcp` 端口探测的守卫块内同时导出 `https_proxy="$HTTPS_PROXY"`、`http_proxy="$HTTP_PROXY"`；桥接关闭时块不执行，不覆盖主机原有代理。
  - **no_proxy 对称补齐**：`NO_PROXY` 先合并主机原有大小写 `no_proxy` 条目（`${NO_PROXY:+,$NO_PROXY}${no_proxy:+,$no_proxy}`）再导出小写 `no_proxy="$NO_PROXY"`（undici 对 `no_proxy` 同样小写优先），保证 `127.0.0.1` / `localhost` 回环直连豁免不被主机小写 `no_proxy` 覆盖。
- **引擎**：无变化，仍为 0.2.49（纯插件 JS 升级，`engineAssets` 继续引用 `v0.3.2` 的 `.gz` 资产）。
- **测试**：`test/remote-ssh.test.js` 补充小写代理变量与 `no_proxy` 断言；CI 三平台（macOS / Ubuntu / Windows）通过。
- 版本号升至 0.3.3。

## 0.3.2（0.3.1 真机复现根治：取消结清、Resume 守卫、用户消息不丢、轻量库连接重建；引擎 0.2.49；issue #45/#46/#47）

- **修复（issue #45/#46/#47：0.3.1 复现的场景 A/B）**：
  - **取消结清 pending 工具轮**：引擎 `run/tool_round.rs` 在取消时把未完成调用提交为 interrupted 结果（`pending tool call settled as interrupted`），不再把 `pending_tool_calls` 留给客户端；支持 Cursor `CancelAction.interrupted_pending_tool_call_resolutions`（`ShellResult`/`TaskResult`；`UserMessageAction` 携带的 resolutions 同样生效）；取消路径不等待 checkpoint Blob 确认，慢/不读的客户端不会阻塞 canceled 结束帧。
  - **Resume 不重复派发**：`compile::prepare` 不再无条件重放 `conversation_state.pending_tool_calls`：纯只读调用（Read/Grep/Glob/ReadLints/WebSearch/WebFetch）允许重放；含副作用工具（Shell/Write/Edit/Delete/Task/MCP）或 store 已有派发记录时不重放，优先使用客户端 resolutions 与 store 已结清结果、缺失记 interrupted，并优先以包含全部结果的 store checkpoint head 为 base；新 turn（UserMessage/InjectContext/StartPlan/BackgroundTaskCompletion）携带旧 pending 时把旧 assistant + tool 结果作为 interrupted 写入历史（与 base 已有内容去重）。
  - **Resume 工具轮看门狗**：重放的 pending 工具轮默认 120 秒（`CURSOR_BRIDGE_RESUME_TOOL_TIMEOUT_MS`）无客户端结果时结清为 interrupted、向客户端发 abort 并继续模型循环（`resumed tool round timed out waiting for client results`），迟到结果丢弃；所有工具轮每 30 秒记录 `tool round still waiting for client tool results`。
  - **用户文本不丢**：投递不再以 `RunPhase::Running` 为前提（prepare 缓冲、finalizing 入队）；投递失败回放当前请求或使用 registry 记住的会话请求模板启动新 generation；`ForwardAction` 的 Start 真正启动 generation；prepare 阶段取消生效；`InjectContextAction` 将同会话别名的 `expected_run_id` 重定向到活跃 request id（额外记录执行 `run_id` 别名）；指向其它会话仍拒绝且被拒绝的 `injection_id` 不占用去重名额；TurnCompleted 时自动消费 closing 期间入队的 pending 消息。
  - **轻量模式内存库不再丢 schema/数据**：`connect_lite()` 使用命名共享内存库 + 进程级锚点连接，连接池因被中止查询丢弃并重建连接后仍打开同一库，不再出现 `no such table: runs / conversation_checkpoints`（0.3.1 轻量模式下取消后的注入因此直接失败）。
  - **诊断**：`bidi append received` / `agent run stream message received` 新增 `interrupted_resolutions`、`resolution_tool_call_ids`（仅 id）；新增结清/跳过重放/重放/看门狗超时/新 generation 等日志；轻量模式可用 `CURSOR_BRIDGE_LOG_FILTER`（如 `cursor_server=info`）临时输出 INFO 日志（不切换存储模式）。
  - **插件诊断包**（`control/diagnostics.js`）：`extractAssociations` 新增 `interruptedResolutions` / `resolutionToolCallIds` / `pendingSettled` / `clientResolvedTools` / `replaySkipped` / `replayAllowed` / `resumeTimedOut` / `toolWaitLogs` / `injectionRejected` / `injectionsRetargeted` / `userMessagesDropped` / `newGenerations` / `queuedGenerations` / `usingStoreHead`；`classify` 新增 `injection-rejected`、`user-message-dropped`、`resume-settled`、`tool-wait` 提示。
- **引擎**：升级至 0.2.49（五平台重建，`engineAssets` 指向 `v0.3.2` 的 `.gz` 资产）。
- **测试**：引擎 267 lib + 全部集成测试通过；插件全量 449 项（423 通过、26 平台跳过、0 失败）通过；本机 macOS（Apple Silicon）真机链路验证通过。
- 版本号升至 0.3.2。

## 0.3.1（修复多工具调用工具轮竞态导致子代理中断；轻量模式保留 error 级日志；引擎 0.2.48）

- **修复（多子代理并发仍报 `Stopped with error` / `settled tool round has no completion barrier`）**：
  - **根因**：引擎 `conversation/output.rs` 处理 `CommitCause::ToolResult` 时，用重新查询的 `tool_round` 实时快照 `status == Settled` 判断本次提交是否结清本轮。同一轮 ≥2 个工具调用时，结果 A 提交（未结清，无 barrier）后结果 B 很快提交（结清，带 barrier）；输出任务若在 B 提交后才处理 A，则看到已结清快照而 A 没有 barrier，抛出 Protocol 错误并中断整条 Run 流。客户端 daemon 日志本轮捕获 93 次 `ConnectError: [invalid_argument] settled tool round has no completion barrier`，resume 重试到 attempt 8 后子代理 `Stopped with error`。轻量模式单连接 SQLite 让输出只读查询排在结清提交之后，几乎必现；默认模式 WAL 多连接同样存在该竞态但偶发。
  - **引擎 0.2.48（`cursor-byok-enhanced` commit `02b3521`，标签 `engine-0.2.48`）**：
    - `tool_round_settled` 改为取自本次提交事件自带的 `state.barrier.is_required()`（引擎仅在 `committed.settled == true` 时附加 barrier），删除基于过期快照的误报错误分支；快照只用于读取工具调用详情；`BreakMessages` 中断路径按每条结果的 barrier 处理结清。
    - 新增 `server/tests/tool_round_barrier.rs`：一轮两个 Read 调用、两个结果连续回传；轻量单线程修复前首轮必现失败，修复后轻量/默认/并发场景通过；引擎全量 `cargo test -p cursor-server` 406 项通过。
  - **轻量模式日志策略调整**：引擎 `init_diagnostics` 的轻量过滤器从 `off` 改为 `cursor_server=error`，正常转发仍零日志，仅协议/存储等错误写入 stderr 并由插件落入 `engine.log`；迁移诊断输出、观测明细与 Cursor trace 仍保持关闭；插件不再丢弃轻量模式引擎 stderr（错误日志写 `engine.log`），`timeline.json` 与 Windows 控制台镜像日志仍不写。
  - **轻量模式代理端口跨重启保留（插件）**：`status.json` 在断开/停止时保留 `lastProxy`，supervisor 下次启动优先复用该端口；修复重装或重启后端口变化导致已启动的 `grok-agents` 守护进程仍用旧环境、请求绕过本地代理直连 Cursor 上游而报 `AI Model Not Found / Unknown model ID` 的问题（已实测两次 supervisor 重启端口保持不变）。
- **插件**：轻量模式错误日志恢复写入 `engine.log`，控制台说明同步更新；版本号升至 0.3.1。
- **引擎**：升级至 0.2.48（五平台重建，`engineAssets` 指向 `v0.3.1` 的 `.gz` 资产）。
- **测试**：引擎 `cargo fmt --check`、`cargo clippy -D warnings`、全量 406 项通过；插件全量 448 项（422 通过、26 平台跳过、0 失败）通过；本机 macOS（Apple Silicon）真机验证通过。
- 版本号升至 0.3.1。

## 0.3.0（轻量模式极致轻量化与静默；引擎 0.2.47）

- **轻量模式从「仅换存储后端」升级为真正的轻量路径（`CURSOR_BRIDGE_RUN_MODE=lite`，默认模式行为不变）**：
  - **引擎日志静默**：引擎 `init_diagnostics` 在轻量模式使用 `off` 过滤器，不再格式化/输出任何 tracing 日志（stdout 的 `ready` / `catalogue` 事件不变）；`connect_lite` 跳过迁移诊断输出与 `log_sqlite_state` 的十余条 PRAGMA 查询。
  - **观测明细短路**：`CallRecorder` 仅保留每次模型调用的 `start` / `usage` / `finish` 最小记录（供 `latest_context_usage` 压缩估算锚点与取消状态使用）；不记录请求体、响应头、首字/首有效响应计时与响应分片，不产生分片缓冲与定时任务；`CursorTraceService` 不启动 worker，trace recorder 初始即 DISABLED，事件零分配。
  - **单连接内存 SQLite**：`connect_lite()` 连接池从 8 降为 1（固定连接不回收），消除 shared-cache 表级锁导致、且不走 `busy_timeout` 的 `SQLITE_LOCKED`，同时降低内存与调度开销。
  - **插件侧静默**：supervisor 在轻量模式下丢弃引擎 stderr（仍持续读取避免管道阻塞），不创建/轮转 `engine.log`；不写 `timeline.json`（新增 `recordTimelineForMode` 统一守卫）与 Windows 控制台镜像日志；仅保留 `status.json` 供控制台展示状态。
- **默认模式同样受益的通用优化（协议行为不变）**：
  - 请求体单次序列化：OpenAI Chat / Responses / Anthropic provider 只序列化一次请求 JSON，HTTP 请求与 telemetry 共用同一份字节，不再为记录字节数二次 `serde_json::to_string`。
  - 遥测写入失败降级：`CallRecorder` 所有存储写入失败改为 warn 后忽略，不再把观测失败传入模型流中断对话；分片缓冲失败后丢弃，避免无界增长。
  - Cursor trace 关闭时零开销：`is_disabled()` 跳过负载拷贝、metadata 扫描与每响应 `TraceStreamSink` 任务。
  - 新增迁移 `0010_llm_calls_conversation_created`（`conversation_id, created_at_ms DESC`），避免 `latest_context_usage` 随 `llm_calls` 增长全表扫描。
- **引擎**：升级至 0.2.47（`cursor-byok-enhanced` commit `0218d63`，标签 `engine-0.2.47`；五平台资产 `engineAssets` 指向 `v0.3.0`）。
- **测试**：引擎新增轻量模式 recorder / trace 服务 / 单连接并发读写测试，全量 `cargo test -p cursor-server` 通过；插件新增 `recordTimelineForMode` 轻量静默测试，全量 448 项（422 通过、26 项按平台跳过、0 失败）。
- 版本号升至 0.3.0（主版本 0，二级版本 2→3，三级版本 99 已达上限自动进位）。

## 0.2.99（RunRequest 动作显式分类、取消别名路由与无正文诊断日志；引擎 0.2.46；issue #45/#46/#47）

- **修复（issue #45/#46：旧 Run 取消后带旧 run_id 的恢复请求恢复 pending tool round，前台追问被忽略、无回复）**：
  - **根因**：引擎 `compile::action` 只识别 `UserMessageAction` / `BackgroundTaskCompletionAction` / `ExecutePlanAction` / `SummarizeAction`；RunRequest 携带 `InjectContextAction` / `StartPlanAction` / `SubscriptionNotificationAction`（含追问文本）等动作时全部落入默认分支，按 `RunAction::Resume { conversation_state.pending_tool_calls }` 重放旧 pending 工具轮并丢弃追问内容；`messages` 表无新 user 记录、模型上下文无追问，日志因 `bidi::trace_metadata` 未映射这些动作只显示 `action="other"` 且 `user_message_id=""`。
  - **引擎 0.2.46（`cursor-byok-enhanced` commit `e50ac60`，标签 `engine-0.2.46`）**：
    - `compile::action` 穷尽分类 15 种动作：`InjectContextAction`（UserContext / SystemContext，事件 `inject-context:<id>`）、`StartPlanAction`、`SubscriptionNotificationAction` 作为新 turn 编译；仅 `ResumeAction` / 无 action / `GoalContinuationAction` 允许 `RunAction::Resume` 重放 pending 工具轮；`CancelAction` / `CancelSubagentAction` 交由 runtime 直接按取消处理（覆盖以 RunRequest 携带取消的情况）；`ShellCommandAction` / `BackgroundShellAction` / `BackgroundSubagentAction` / `AsyncAskQuestionCompletionAction` 返回显式 `unsupported Cursor RunRequest action: ...` Protocol 错误，绝不静默重放旧工具；非 Resume 动作携带 `pending_tool_calls` 时记录忽略日志。
    - 取消归属增加 request id / run id 别名兜底（旧 request_id 新流可定位会话并转发到活跃 transport）；完全无法归属的取消记录 `cancel action dropped: no conversation binding` 并 warn 丢弃，不误取消其它会话；取消全链路日志与取消原因（同 transport 新 generation 取代、跨 transport 接管、transport 断开、命令通道关闭、引擎关闭）；运行结束后的迟到 `ExecClientMessage` 忽略并记录日志，迟到工具结果不会重启模型调用。
    - 无正文诊断日志：接收（精确 action 变体、`request_run_id`、`injection_id`、`expected_run_id`、`user_message_id`、`pending_tool_calls`、`turns`、`root_messages`）；排队/投递（`queueing runtime message ...`、`message delivery result`、`runtime message delivery finished`、`taking queued messages ...`、`runtime message delivered ...`、`breaking ... for newer message`）；模型上下文（`model context prepared`：消息/角色计数、最近 6 条消息 ID、`trailing_user_message`、`continue_tail`；`initial runtime messages committed`）；工具轮派发（`dispatching tool round to client transport`：`request_id` / `round_id` / `tool_call_ids`）。
    - 插件诊断包（`control/diagnostics.js`）：`extractAssociations` 新增 HTTP/2 接收行（`agent run stream message received`）与 `classified Cursor RunRequest action` 动作、`pendingToolCalls` / `resumedPendingTools`、`injectionIds`、`modelContexts` / `trailingUserMessage` / `continueTail`、取消状态（`cancelReceived` / `cancelForwardedTo` / `cancelApplied` / `cancelDropped`）；`classify` 新增 `cancel-unbound`（取消无会话绑定）与 `unsupported-action`（未支持 RunRequest 动作）提示。
  - **测试**：引擎新增 `server/tests/resume_and_cancel.rs` 7 项集成测试（InjectContext/StartPlan RunRequest 新 turn、未支持动作拒绝、RunRequest Cancel、别名取消恢复中的工具轮并忽略迟到结果、无绑定取消不误取消、跨 transport 追问打断恢复工具轮）；引擎全量 `cargo test -p cursor-server` 401 项通过；插件全量测试与 CI 通过；本机 macOS（Apple Silicon）真实 HTTP/2 链路实测通过。
- **引擎**：升级至 0.2.46（五平台重建，`engineAssets` 指向 `v0.2.99` 的 `.gz` 资产）。
- 版本号升至 0.2.99。

## 0.2.98（后台完成与前台续聊并发加固：HTTP/2 多流、跨 transport 排队与 InjectContext 重定向、日志补齐；引擎 0.2.45；issue #45）

- **修复（issue #45：0.2.97 后台完成通知触发独立运行后，前台续聊长时间无输出，工具仍在执行）**：
  - **分析**：`rejecting bidi append with incomplete parent headers` 是 0.2.57 / 引擎 0.2.21 起对无 parent headers 的客户端派发后台完成的预期回退（当普通 root Run 执行）；任何到达引擎的前台 Run / 新 generation 都会经 `ConversationRegistry::activate` 与 `store::claim_run` 抢占后台 Run。后台 Run 持续执行工具而前台未出现新 user 记录，说明前台续聊未成为 Run 或被静默丢弃。
  - **引擎 0.2.45（`cursor-byok-enhanced` commit `c38513a`，标签 `engine-0.2.45`）**：
    - **HTTP/2 路由加固**：帧改用 transport 级单调 seqno（`AUTO_SEQNO` + `TransportHandle::allocate_append_seqno`），同 `x-request-id` 第二流不会再按从 0 重置的旧序号被静默丢弃；`OrderedInbox` 报告 Stale / Duplicate 并记录 warn。无模型首帧的 HTTP/2 流增加有界等待（默认 500ms，`set_model_peek_timeout` 可调），超时按本地路由并返回响应；RunRequest / ConversationAction 日志补齐 action、conversation_id、injection_id、expected_run_id、user_message_id。
    - **跨 transport 排队与 ownership**：`ActiveRun` 记录拥有者 transport，`ConversationRegistry` 保留 request / run id → conversation 别名（容量 1024）；新增 `TransportCommand::ForwardAction`，非 owning transport 上的 `UserMessageAction` / `BackgroundTaskCompletionAction` / `InjectContextAction` / `CancelAction` / `CancelSubagentAction` 转发给同 conversation 的活跃 transport。
    - **InjectContext 重定向与去重**：同 conversation 的 `expected_run_id` 指向旧 run 时重定向到当前活跃 request_id 并接收；不同 conversation 或未知 run 仍拒绝并记录 `context injection rejected`。注入 / 用户消息按 `injection_id` / `message_id` 去重，`queued / delivered / rejected / user_message_appended` 状态事件同时回发来源流与拥有者流。
    - **日志**：客户端派发后台完成无 parent headers 时改为 info（`client-dispatched background completion has no parent headers; running on its own transport`），不再误报 WARN；`activate` 取消旧 Run、注入 forward / retarget / deliver / reject、重复用户消息、HTTP/2 action 接收与乱序丢弃补日志。
  - **测试**：引擎新增 inbox Stale/Duplicate 单测、HTTP/2 无模型首帧与同 request_id 第二流用例、InjectContext 同 conversation 重定向与非 owner transport 转发/状态回显集成用例；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings` 通过；`--lib` 263、`interrupt` 19、`conversation_delivery` 4、`agent_stream` 4 通过；全量 `--no-fail-fast` 仅本机 Windows 工作区 CRLF prompt 模板导致的既有 `prefix_stability` 断言失败，与本次改动无关。插件更新固定引擎标签 / commit、`integrity.json` 与版本断言；插件全量 446 项（390 通过、56 项按平台跳过、0 失败）。
- **引擎**：升级至 0.2.45（五平台重建，`engineAssets` 指向 `v0.2.98` 的 `.gz` 资产）。
- 版本号升至 0.2.98。

## 0.2.97（Auto-Review 恢复重放复用审批决定、审批下发日志与普通手动审批兼容实验开关；引擎 0.2.44；issue #44 补充反馈）

- **改进（issue #44 补充反馈：官方 Auto-Review 超时转人工后聊天面板没有可操作审批按钮，会话恢复后同一 tool_call_id 再次审核并再次超时）**：
  - **引擎 0.2.44（`cursor-byok-enhanced` commit `a8a5db9`，标签 `engine-0.2.44`）**：
    - **恢复重放复用审批决定**：`AutoReviewState` 按 `(conversation_id, tool_call_id)` 记录最近手动审批决定（`Block{reason}` 或实验模式 `Plain`，TTL 10 分钟）；`RunAction::Resume` 重放 pending 工具轮时命中缓存直接复用，不再调用分类器、不再等待一次超时；日志输出 `auto review approval decision reused for resumed tool call` 与 `reused` 字段。
    - **恢复与审批下发日志**：`RunAction::Resume` 重放 pending tool round 时输出 `resuming pending tool round from conversation state`（`run_id` / `calls` / `tool_call_ids`）；`ToolDispatcher::start` 派发 `Block` / `PlainManualApproval` 后输出 `auto review manual approval request dispatched`（`tool_call_id` / `tool` / `message_id` / `reason` / `plain_manual_approval`），便于与客户端是否收到审批请求对证。
    - **实验开关 `plainApprovalOnFailure`（默认关闭）**：开启后，分类器**失败**（超时 / 网络 / 5xx / 空响应 / 无效响应，不含分类器明确拒绝）转手动审批时不写 `smart_mode_approval`（仅 `skip_approval=false` + `smart_mode_classifier_allowed=false`），让客户端走默认手动审批卡片；明确的 `ALLOW` / `BLOCK` 判定不受影响。
  - **插件控制台（「Auto-Review」卡片）**：
    - 新增「普通手动审批兼容（实验）」开关（`plainApprovalOnFailure`，默认关闭），提示说明其只影响分类失败路径、用于排查客户端审批按钮不显示；配置随 `bridge-settings.json` 保存并纳入 supervisor 重启签名。
  - **测试**：引擎新增恢复重放复用 Block 决定、plain 模式下发与编码、配置序列化等断言（259 单测 + 全部集成测试通过）；插件更新默认配置 / 归一化 / 严格校验 / 控制台保存与 supervisor 签名断言，全量 446 项（420 通过、26 项按平台跳过、0 失败）。
- **引擎**：升级至 0.2.44（五平台重建，`engineAssets` 指向 `v0.2.97` 的 `.gz` 资产）。

## 0.2.96（Auto-Review 分类器容错：超时可配置、瞬时失败重试一次、可选备用 Magpie 审核与失败原因细化；引擎 0.2.43；issue #44）

- **改进（issue #44：Official Auto-Review 分类器偶发超时后直接转人工，失败原因不可区分）**：
  - **引擎 0.2.43（`cursor-byok-enhanced` commit `b01ae47`，标签 `engine-0.2.43`）**：
    - 分类器超时可配置：`autoReview.officialTimeoutSeconds` / `magpieTimeoutSeconds` 默认 15 秒（范围 5–120 秒）；官方分类器由「发送 / 读取响应体各 10 秒」改为单次总 deadline，超时记录阶段（`request` / `response`）与耗时。
    - 失败类型细分：`ClassifyFailure` 区分超时、网络错误、鉴权失败（HTTP 401/403）、上游状态（5xx/429/其他）、空响应、无效响应、分类器返回错误结果与本地配置错误；手动审批 reason 写明分类来源、失败类型与耗时（例如「Auto-Review Cursor 官方分类器超时（上限 15 秒，已等待 15.0s），请手动审批。」），鉴权失败附带切换 Magpie 模型的提示；官方明确拒绝仍保留原 `block_reason`。
    - 瞬时失败重试一次（`autoReview.retryOnce`，默认开启）：仅对超时、网络错误、5xx/429、空响应与无效响应重发一次同样的只读分类 RPC（`attempt_index=1`），不重放会话、不重复执行工具；鉴权失败、配置错误与明确结论不重试。
    - 备用审核（`autoReview.backup {enabled, model}`，默认关闭，需显式启用并指定模型）：仅当官方分类器无结论失败（超时 / 网络 / 5xx / 空响应 / 无效响应 / Error 结果）时，用所选 Magpie 模型复核同一分类载荷；官方明确的 ALLOW/BLOCK 保留原判；备用失败仍转手动审批并在 reason 里写明主 / 备失败摘要；备用给出的 BLOCK 前缀「备用审核（Magpie 模型复核）」。
    - `review_call` 失败日志新增 `source` / `error_kind` / `stage` / `elapsed_ms` / `attempts` / `fallback_used` / `backup_error_kind`，成功日志补 `source` / `attempts` / `fallback_used` / `fallback_from`。
  - **插件控制台（「Auto-Review」卡片）**：
    - 新增「官方分类超时」「Magpie 分类超时」（5–120 秒数字输入，默认 15 秒，可设 30 秒）、「瞬时失败重试一次」开关（默认开启）、「备用审核」开关与「备用复核模型」下拉；提示说明备用审核会把工具调用参数、工作区路径与最近对话上下文发送给所选 Magpie 模型及其供应商。
    - 配置随 `bridge-settings.json` 的 `autoReview` 保存（`officialTimeoutSeconds` / `magpieTimeoutSeconds` / `retryOnce` / `backup`），supervisor 签名纳入新字段，修改后自动重启引擎生效；旧配置缺省时按默认值补齐。
  - **测试**：引擎新增超时阈值与可配置生效、明确拒绝不触发备用、超时重试后转备用、备用超时、401 不重试不备用、瞬时 5xx 单次重试与 `attempt_index=1`、配置默认 / 校验 / 序列化、失败分类与 reason 文本等用例；插件新增超时 / 备用归一化与严格校验、控制台 `/api/settings` 保存与拒绝、supervisor 因超时 / 重试 / 备用变化重启等断言。引擎全部单元测试与集成测试通过；插件全量 446 项（420 通过、26 项按平台跳过、0 失败）。
- **引擎**：升级至 0.2.43（五平台重建，`engineAssets` 指向 `v0.2.96` 的 `.gz` 资产）。

## 0.2.95（修复升级时引擎下载被 180 秒超时截断、临时文件残留与版本展示缺口；issue #43）

- **修复（issue #43：macOS arm64 升级到 0.2.94 时引擎下载失败，后台停留在 0.2.92、残留两份 0.2.42 临时文件）**：
  - **根因**：
    - 控制台把 `setup` 子进程限制在固定 180 秒（`ACTION_TIMEOUT`，`capture()` 到点直接 `SIGTERM`），而引擎下载器自身允许 curl `--max-time 900`（15 分钟）；慢速下载到 13.8% 就被截断，被杀的进程不进入 `ensureEngine` 的清理分支，`.download-<pid>-<ts>` 临时文件永久残留（0.2.93 的 `darwin-arm64.gz` 资产 11,643,750 字节，13.8% ≈ 1.6 MB，与残留量级吻合）。`auto-setup` 与控制台「启动/重启」共用同一条路径。
    - 下载器没有断点续传：每次尝试都是新临时文件名并从零开始；curl 失败后删除文件转 `fetch` 从头下载，而 `fetch` 没有超时/中断，网络挂起时会一直占满 180 秒再被杀。curl 的退出码与错误行（`stdio: inherit`）不进入异常文本，`fetch` 的 `error.cause` 丢失，最终只剩「请检查网络或代理」。
    - 临时文件清理只在 `catch` 分支执行，`pruneEngineCache` 只在安装成功后执行，超时/失败/孤儿 curl 留下的文件不会清理。
    - `install.js` 在 `ensureEngine → verifyEngine → initializeCertificate → stage → activate(stopJob)` 之前不触碰旧服务（下载校验期间旧服务本应继续运行）；但 `activate` 窗口被外部信号或 Magpie 宿主重载打断时只在抛错路径回滚， abrupt kill 会留下「旧服务已停、新服务未起、`installation.json` 仍是旧版本」的状态（与 issue 观察到的「后台未加载、原生引擎未运行、仍显示 0.2.92」吻合）。
    - 控制台「版本」只显示 `installation.json`（已安装后台），不显示插件包版本（0.2.94）与目标引擎版本（0.2.42），也没有「升级未完成」标注与恢复步骤；`auto-setup.json` 已保存的日志未展示。
    - `connection.json` 由 Magpie 写入（本仓库没有写它的路径，`setup` 也不碰它与 `bridge-settings.json`）；空对象 `{}` 在 `lib/config.js` `validate()` 判定为无效连接，`supervisor` 因此进入 `disconnected`。何时被清空需结合 Magpie 侧日志确认，控制台本次增加提示与一键重连。
  - **下载器（`lib/engine-assets.js`）**：
    - 固定 `.part` 断点文件：curl 使用 `-C -`，fetch 回退发送 `Range` 续传（206 追加、200 重写、416 重新从零下载一次）；解压/校验失败（SHA-256 不匹配、gzip 损坏）丢弃断点并从零重试；镜像拒绝 Range（curl 33 或 HTTP 416）自动去 `-C -` 重下一次。
    - 外层最多 3 次尝试（网络类失败退避 1s/2s 后续传重试），curl `--max-time 600`、fetch 空闲超时 60s/总时长 10 分钟。
    - 失败原因细化：捕获 curl 退出码与 stderr 错误行、展开 fetch `cause`，错误文本包含失败原因、已尝试次数、下载地址、跳过候选与手动导入提示。
    - 残留清理：每次下载前清理旧版 `.download-*`、遗留 `.unpacked` 与不属于当前引擎的 `.part`；成功/失败路径清理当前临时文件；设置 `localOnly` 供手动导入校验使用，校验失败不会落到网络下载。
    - 离线目录支持直接放 Release 的 `.gz` 资产：解压后在内存中校验 SHA-256 并写入 cache，不再要求手动解压。
    - 下载进度写入 `engine-download.json`（状态、尝试次数、百分比、已下载/总字节，300ms 节流），成功后删除、失败保留。
  - **分离式安装任务（`control/server.js`、`control/update-worker.js`）**：
    - `auto-setup`、控制台「启动」「重启」、手动导入改为复用一键升级的分离 worker（`control/update-worker.js`）执行 `setup.command`；请求立即返回 `pending`，控制台轮询 `/api/status` 的 `job`（`install-job.json/log/exit`），不再持有 180 秒子进程超时，也不受 Magpie 插件宿主重载影响；`stop/status` 保持直连，连接模型/强制重置仍等待同一任务完成。
    - worker 支持 `BRIDGE_WORKER_TIMEOUT_MS` 总时限（安装任务 40 分钟）：子进程独立进程组，超时先 `SIGTERM` 再 5 秒后 `SIGKILL` 整组（Windows 用 `taskkill /T /F`），退出码 124，不再留下孤儿 curl 写临时文件。
    - `readInstallJobState` 与 `readUpdateState` 同构：worker 写结束标记，缺失标记且 pid 死亡判失败，超过 45 分钟判超时；输出尾部脱敏后供控制台显示；`busy` 状态来自任务文件，接口返回 `{busy, job, overview}`，并带下载进度。
    - `maybeAutoSetup` 在瞬时下载失败（curl/fetch/超时/网络/5xx，且非 SHA-256、404、证书等确定性错误）时自动退避 15 秒重试 1 次（`attempt` 记录在 `auto-setup.json`），失败原因改为优先取真正的错误行而非最后一行「请检查网络或代理」提示。
  - **激活崩溃安全（`install.js`、`lib/install.js`）**：
    - `activate` 前写 `activation.json`（旧版本、release、plist/systemd unit/Windows 启动项快照）；`installation.json` 改为在 `activate` 成功后、`pruneReleases` 之前写入并及时清理 journal。
    - 下一次 setup 获取安装锁后、下载前执行 `recoverInterruptedActivation`：若 journal 持有者已死且安装版本尚未到达目标版本，恢复旧 plist/unit/启动项并拉起旧 release（macOS `launchctl bootout + bootstrap`、Linux systemd `daemon-reload + enable --now`、Windows 重启旧 release 并恢复登录自启），再继续本次初始化；已安装目标版本或持有者仍存活时仅清理陈旧 journal。
  - **控制台（`control/server.js`、`control/ui.js`、`control/ui.html`、`control/ui.css`）**：
    - 总览「版本与环境」拆分为「插件包 / 已安装后台 / 引擎版本（已安装 → 目标）」；`overview` 新增 `packageVersion`、`upgradePending`、`targetEngineVersion`、`installJob`、`engineDownload`、`lastModel` 与 `connection.blank`。
    - 「升级未完成」横幅给出三方版本与恢复步骤（启动重试 / 手动导入 / `CURSOR_BRIDGE_ENGINE_ASSET_DIR`），新增可折叠「安装日志」展示 `auto-setup.json` 的日志尾部；自动初始化/执行任务时在忙碌文字与输出区显示「引擎下载 xx%（已下载 / 总大小）」。
    - 新增「手动导入引擎」：`POST /api/engine/import` 流式接收（上限 64 MB）`.gz` 或可执行文件 → 本机按包内 `integrity.json` 校验 SHA-256 → 写入引擎缓存 → 启动安装任务；校验失败立即返回具体原因。
    - `connection.json` 为空对象时「连接模型」卡片提示「Magpie 连接配置为空」，记录上次成功连接的模型（`last-model.json`）并提供「重连上次模型」按钮；下拉自动选中该模型。
  - **兼容性**：`install.js` 仍按原有顺序先下载校验再停旧服务；`bridge-settings.json`、`connection.json` 不被 setup 修改；不重建引擎。
- **测试**：
  - 新增下载器用例（断点续传、瞬时失败重试、最终失败原因与进度文件、离线目录 `.gz`、陈旧临时文件清理、fetch Range/416/空闲超时、curl 续传）、激活日志与恢复用例（存活/已安装跳过、macOS plist、Linux systemd unit）、auto-setup 重试与失败分类用例、控制台任务状态/死 worker/超时/worker 40 分钟时限、手动导入校验成功/失败、版本字段与 `connection.blank`/`lastModel`、UI 控件存在性断言。
  - 插件全量 445 项（419 通过、26 项按平台跳过、0 失败）。
- **实测**：
  - 隔离环境夹具（模拟安装器分阶段写入 `engine-download.json` 10% → 50% → 85% 后完成）：`/api/status` 依次返回 `busy.label=启动` 与进度 10/50/85，任务完成 `exit=0`；`overview` 从 `installed 0.2.94 / upgradePending=true` 变为 `installed 0.2.95 / upgradePending=false`。
  - 真实浏览器（ego lite）打开隔离夹具的升级未完成页面：版本区显示「插件包 0.2.95 / 已安装后台 0.2.94 · 升级未完成 / 引擎版本 0.2.42」，错误横幅包含三方版本与恢复步骤，「手动导入引擎」与「安装日志」卡片可见，连接空提示与「重连上次模型：group/opus」按钮出现并自动选中上次模型。
- **引擎**：保持 0.2.42 不变（`engineAssets` 继续指向 `v0.2.93` 的 `.gz` 资产）。
- 版本号升至 0.2.95。

## 0.2.94（修复 Magpie 切换深浅色后已打开的内嵌控制台不跟随；issue #42）

- **修复（issue #42：macOS 上 Magpie 从深色切到浅色后，已打开的桥接控制台仍整页显示深色）**：
  - **根因**：`ui/console-page.js` 在插件页里读取一次 `magpie.ready` 的当前主题，把 `theme` / `tokens` 写进控制台 URL 后让 sandbox iframe 跳到 `127.0.0.1`（或 `magpie web` 的服务代理）；`control/ui.js` 的 `applyTheme()` 只在加载时读 URL 参数，之后没有任何同步逻辑。刷新页面时仍沿用首次跳转时的旧参数，只有重新进入插件页才会重新取主题。
  - **宿主机制**：Magpie 插件页的 sandbox iframe 跳到本地控制台后仍是同一个 frame（WindowProxy 不变），宿主在主题/语言变化时会继续向该 frame 发送 `postMessage({magpie:1, event:"theme", data:{dark, lang, tokens}})`，并响应 `{magpie:1, id, method:"theme"}` 查询；此前只有插件页自带的 `_magpie/bridge.js` 监听这些消息，控制台页面没有监听。
  - **修复（`control/ui.js`）**：
    - 监听来自 `window.parent` 的宿主 `theme` 推送，实时更新 `html[data-theme]`、`color-scheme` 与全部 `--magpie-*` 令牌（移除新主题中不存在的旧令牌），双向切换即时生效且不刷新页面，保留已展开的面板与未保存的编辑；
    - 加载、`pageshow` 与页面重新可见时主动发送 `method:"theme"` 查询当前主题，获取后同步更新 URL 中的 `theme`/`tokens` 参数，因此「刷新页面」与重新进入插件页都会得到最新主题，不再依赖首次跳转的旧参数；
    - 独立浏览器直接打开控制台（无 URL `theme` 参数、无宿主消息）时，监听 `prefers-color-scheme` 变化跟随系统外观；
    - `ui/console-page.js` 保留首次跳转的 `theme`/`tokens` 参数用于首屏绘制（避免闪烁），并补充说明。
  - **测试**：新增控制台用例断言宿主 `theme` 推送、`method:"theme"` 查询、`pageshow`/可见性重查、令牌增删、URL 同步、系统外观监听与主题路径无 `location.reload()`；全量 425 项（371 通过、54 项按平台跳过、0 失败）。本机用 Chrome headless 复刻 Magpie 的 sandbox iframe（跨源 OOPIF）+ 宿主主题推送/查询：旧 URL 参数被宿主当前主题覆盖；深色→浅色→深色推送均即时更新主题与 `--magpie-*` 且 `<details>` 展开状态、未保存输入值保留；刷新页面在宿主主题已变化时经查询纠正为新主题；独立浏览器跟随 `prefers-color-scheme` 切换。
- **引擎**：保持 0.2.42 不变（`engineAssets` 继续指向 `v0.2.93` 的 `.gz` 资产）。
- 版本号升至 0.2.94。

## 0.2.93（修复官方模型共存时目录回退清空模型偏好与选中项回到 Auto；控制台提示避免显示名与官方同名；issue #40）

- **修复（issue #40：开启「显示 Grok Build 官方模型」后，启动桥接时选中的模型回到 Auto、手动关闭的官方模型（如 GPT-5.6 Sol）又出现）**：
  - **定位**：
    - Cursor/Grok Build 客户端每次收到 `AvailableModels` 响应都会把 `aiSettings.modelOverrideDisabled` 过滤为「当前目录中存在的模型 name」，缺失的官方模型禁用记录会被永久删除；读取上次选中的模型时，若其 name 不在当前目录（且目录存在非 `default` 模型），会回退 `default`（Auto）。这与 issue 中 `modelOverrideDisabled` 为空、`defaultOn = true` 的快照一致。
    - 官方共存模式下（引擎 `model_catalog.rs` 的 `catalog_response()`），官方上游网络错误、返回非 2xx 或合并/解帧失败时会回退「只有本地 Magpie 模型」的 200 目录；客户端把该响应当作完整目录，触发上述不可逆的偏好清理与 Auto 回退。
    - 「Magpie 模型与 Grok Build 官方模型同名」不是这两个现象的直接根因：客户端偏好与选中项按模型 `name`（本地模型为 16 位 `model_hash`，官方为 slug）匹配，显示名（`client_display_name`）只用于展示与搜索。但引擎 `short_name()` 会把 `GPT-5.6 Sol · 供应商` 截成 `GPT-5.6 Sol`，与官方同名时菜单与 Settings → Models 会出现两个同名项，可能关闭其中一个却仍看到另一个。
  - **引擎 0.2.42 修复**：`AvailableModels` / `GetUsableModels` 分别缓存最近一次成功的官方目录 payload（内存 + `<data>/model-catalog/<endpoint>.bin` 持久化，30 天 TTL，记录帧格式与 `Content-Type`）：
    - 上游网络错误、合并/解帧失败、5xx / 429 / 408 时，用缓存官方目录 + 当前本地目录重新合并返回（日志 `using cached official catalog`）；没有缓存时保持原纯本地回退（`using local catalog`）；引擎重启后从磁盘恢复缓存；
    - 401 / 403 等鉴权或客户端错误仍回退纯本地目录，不向未登录或无权限用户展示缓存的订阅模型；
    - `unary_payload()` 支持 gzip 压缩帧（flags=1）解压后合并，解压失败按合并失败处理。
  - **控制台提示**：「模型显示名」卡片行内提示与 `?` 说明补充：自定义显示名请避免与 Grok Build 官方模型显示名同名（含 `·` 截断说明与出现两个同名项时的现象说明）。
- **测试**：
  - 引擎新增上游失败/5xx/429 复用缓存、401/403 不泄露缓存、引擎重启后磁盘缓存、过期缓存忽略、gzip 压缩帧合并、缓存编码往返与损坏拒绝用例；`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test -p cursor-server` 全部通过。
  - 插件新增控制台模型显示名卡片同名提示断言；插件全量 424 项（399 通过、25 项按平台跳过、0 失败）。
  - 引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test -p cursor-server` 全部通过（`model_catalog` 17 项含 6 项新增缓存/压缩帧用例）。
- **实测**：
  - 隔离引擎（darwin-arm64 0.2.42 + 本机已信任 CA，`CURSOR_BRIDGE_OFFICIAL_MODELS=1`，上游经不可达代理模拟失败）：预置官方目录缓存时 `AvailableModels` 返回 200，包含缓存官方模型 `cursor-gpt-5.6-sol` 与两个本地模型 hash，日志 `Cursor catalog upstream unavailable; using cached official catalog`；无缓存时返回 200 仅本地模型，日志 `using local catalog`；直连真实网络（未登录 401）时即使有缓存也只返回本地模型，日志 `Cursor catalog upstream rejected request; using local catalog status=401 Unauthorized`。
  - 本机升级 0.2.93（引擎 0.2.42）：`cursor-agent-bridge -p --trust "Say OK only."` 返回 `OK`，`engine.log` 记录 `routing HTTP/2 Cursor Run to BYOK provider` 与 `Run ended outcome=Completed`。
- **引擎**：升级至 0.2.42（`engine-0.2.42`，commit `0c78d07`），五平台引擎从该标签重建，`engineAssets` 指向 `v0.2.93` 的 `.gz` 资产。
- 版本号升至 0.2.93。

## 0.2.92（旧会话续接不再无限悬挂；诊断包新增重连时间线与关联摘要；issue #38）

- **修复（issue #38：引擎重启或旧会话重连后旧会话一直停在「Planning next moves」）**：
  - **现象**：新窗口可用，但同一 SSH 工作区里一个分支有工具调用进展，原会话长时间停在「Planning next moves」+ Stop；手动 Stop 后恢复可输入，历史保留。renderer 日志出现 `[AgentHostService] host turnStarted event mismatched turnId`。
  - **分层定位**：
    - `host turnStarted event mismatched turnId` 属于 Grok Build（Cursor）客户端 `AgentHostService` 会话事件（`agent_v1.proto` 的 `AgentHostSessionEvent.turn_started / turn_settled`，按 `turn_id` 关联）；桥接引擎只处理 `AgentService/Run` 推理流（按 `request_id` / `conversation_id` / `run_id` 组织），不产生也不解析 `turn_started`，这条日志只能说明客户端侧 turn 状态机在恢复时对不上。
    - 桥接/引擎侧与现象高度吻合的薄弱点：引擎路由表（`local` / `upstream`）只在进程内存中，`TransportRegistry::wait_route()` 等不到匹配的 `BidiAppend`/HTTP2 `Run` 注册路由时会无限等待。引擎重启（控制台改设置、升级、崩溃自愈）或旧 transport 结束后，客户端若对旧 `request_id` 续接 `RunSSE`/`RunPoll`（不再重发 `BidiAppend`），请求连响应头都不返回，界面停在「Planning next moves」直到手动 Stop；新窗口/新分支发出新的 append 建立路由，所以正常。引擎优雅退出（SIGTERM）会向现有 SSE 发送 cancelled 结束帧，但强杀、崩溃或网络断开时客户端收不到，就走续接路径。
    - 另：引擎按 `conversation_id` 只保留一个 active run（新 run 会取消不同 `run_id` 的旧 run，旧消息返回 `StaleTarget`，已有测试）；若分支与原会话共用 `conversation_id` 才会互相取消，需实际日志确认。
  - **引擎 0.2.41 修复**：`TransportRegistry::wait_route()` 改为有界等待（默认 20 秒，`set_route_wait_timeout()` 可调，测试注入短值），超时返回 `None`；`RunSSE`/`RunPoll` handler 超时后返回 HTTP 200 的 Connect `not_found` 结束帧（`route_unavailable_response`，message 为 `run request is no longer available; the bridge engine may have restarted`），并记录 `no append registered a route before the wait timeout` warn 日志（含 `request_id`、`timeout_ms`）与 trace 结束原因。正常「流先于 append 到达」的竞态（`RunPoll`/`RunSSE` 先打开、append 随后注册路由）仍在等待窗口内正常恢复。
- **诊断增强（对应 issue #38 验收建议 4）**：
  - 新增 `lib/timeline.js`：桥接根目录 `timeline.json`（0600、原子写，保留最近 200 条），仅在状态签名变化（绝不在 2 秒轮询上写盘）、`SIGTERM`/`SIGINT`、外部协议采纳、Remote-SSH 隧道起停/同步失败/清理/重同步等时点追加事件；字段经 `redact` 后截断。
  - `control/diagnostics.js` 新增 `extractAssociations()`：从引擎日志（2 MiB 尾部、已脱敏）提取最近请求摘要 `associations.requests`（`requestId`、`conversationId`、`modelId`、路由 `local_byok`/`cursor_official`、`actions`、`outcome`、`routeTimeouts`、`toolCallIds`、`firstSeen`/`lastSeen`）与 `associations.toolCalls`（`toolCallId`、`requestId`、`conversationId`、`agentId`）；只保留标识与结果，不含请求/消息内容。
  - `buildDiagnostics()` 新增 `timeline`、`associations`、`remoteSsh`；`classify()` 新增「路由等待超时」提示，引擎日志的 `no append registered a route before the wait timeout` 会在控制台归类显示。
- **回归测试（对应 issue #38 场景）**：
  - 插件新增：`switching the selected Magpie model hot-swaps the catalogue without restarting the engine`（同一长会话切换 Magpie 模型/目录热更新，引擎不重启、代理地址不变）、Remote-SSH 管理器时间线事件记录（隧道启动 / 档案同步 / 隧道失败 / 档案移除）、诊断包 `timeline` / `associations` / `remoteSsh` / `route-timeout` 提示、`extractAssociations` 解析与时间线模块（截断、脱敏、损坏容错）用例。
  - 引擎新增：`run_sse_for_an_unknown_request_ends_with_not_found_after_route_timeout`、`run_poll_for_an_unknown_request_ends_with_not_found_after_route_timeout`。
  - 插件全量 423 项（398 通过、25 项按平台跳过、0 失败）；引擎 `cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings`、`cargo test -p cursor-server` 全部通过。
- **实测**：
  - 隔离引擎（darwin-arm64 0.2.41）：未知 `request_id` 的 `RunSSE` / `RunPoll` 均在 20.0 秒后返回 200 + Connect `not_found` 结束帧，日志记录 warn（`timeout_ms=20000`）。
  - 本机升级 0.2.92：`cursor-agent-bridge -p --trust "Say OK only."` 真实对话返回 `OK`，`engine.log` 记录 `routing HTTP/2 Cursor Run to BYOK provider` 与 `Run ended outcome=Completed`；控制台 `/api/diagnostics` 返回 `timeline`（状态事件）、`associations`（含该会话 `request_id`/`conversation_id`/`model_id`/`outcome=Completed`）、`remoteSsh`，并识别「路由等待超时」提示。
- **说明**：#38 提到的 `AgentHostService` 客户端 turn 状态机与跨休眠 / Wi-Fi 切换后的旧流迟到事件不在桥接可控范围；本次从可观测性（时间线 / 关联摘要）与引擎悬挂两处收敛风险。分支并行是否共用 `conversation_id` 可按诊断包 `associations.requests[].conversationId` 核对。
- **引擎**：升级至 0.2.41（`engine-0.2.41`，commit `4f088b7`），五平台引擎从该标签重建，`engineAssets` 指向 `v0.2.92` 的 `.gz` 资产。
- 版本号升至 0.2.92。

## 0.2.91（修复停止桥接后残留代理注入导致官方模型反复重连；issue #37）

- **修复（issue #37）**：macOS 上点击「停止」后控制台提示「后台已停止，Grok Build 代理已还原」、代理端口也无监听，但 `~/.zshrc` 的 `cursor-bridge agents-window` 段仍从残留的 `agent-env` 注入旧 `HTTPS_PROXY`；Grok Build 使用官方模型时持续 `connect ECONNREFUSED` 并反复重连。
  - **根因**：`agent-env` 只在 supervisor 优雅退出的 `finally` 中删除（`update('stopped') → syncAgentEnv → removeAgentEnv`）。`stopBridge` 确认进程停止后没有显式清理；supervisor 的 `stop()` 等待引擎退出最长 12 秒，超过原 10 秒宽限（或停止发生在引擎启动等待中）时会被 `SIGKILL` 跳过 `finally`，而控制台仍报告已停止。同源的 `~/.grok/config.toml` 桥接模型块、以及控制台写 `stopped` 时残留的旧 `proxy`/`pid`/`backend` 字段也未处理。
  - **修复**：
    - `bridge.js`：`SIGTERM`/`SIGINT` 到达即同步删除 `agent-env` 并还原 Grok CLI 模型块，`stopping` 标志阻止后续状态发布重新写回；
    - `control/server.js` `stopBridge`：确认全部进程停止后显式 `removeAgentEnv` + `removeGrokConfig`；监管进程宽限 10s→20s、macOS `launchctl bootout` 超时 15s→25s；
    - 控制台「停止」：写 `stopped` 时清除 `proxy`/`pid`/`backend` 旧字段，成功提示追加「已打开的 Grok Build 窗口需完全退出后重新打开，才能解除已注入的代理环境」；
    - `RESET_STATE_ENTRIES` 补 `agent-env.cmd`（Windows 强制重置）。
  - 说明：`~/.zshrc` 的 `agents-window` 标记块保留（无 `agent-env` 时是空操作，下次启动自动恢复注入），用户原有 `HTTPS_PROXY` 不再被覆盖；临时处理可手动删除 `agent-env` 文件解除注入。
  - **测试**：新增 3 项控制台用例（全停后清理 env 与 grok 块、存活进程保留 env、stop 动作清字段与提示）；全量 416 项（391 通过、25 项按平台跳过、0 失败）。隔离环境实测：`SIGTERM` 后 50ms 即被 `SIGKILL` 时 `agent-env` 已删除、grok 块已还原、`VSCODE_RESOLVING_ENVIRONMENT=1 zsh -lic "printenv HTTPS_PROXY"` 无输出。
- **引擎**：保持 0.2.40 不变（`engineAssets` 继续指向 `v0.2.90` 的 `.gz` 资产）。
- 版本号升至 0.2.91。

## 0.2.90（修复 checkpoint system 消息编码导致切回官方模型报错；issue #36）

- **修复（issue #36）**：在 Magpie 会话中继续发送消息、切回官方模型或混用模型时，Cursor 报 `Invalid conversation message: System message content must be a string, got array`（`ERROR_CUSTOM_MESSAGE`）。
  - **根因**：引擎 `server/src/cursor/checkpoint/messages/encode.rs` 的 `stable_messages()` 将系统提示词构造成 `ProjectedContent::Parts([Text])`，`wire_message()` 对所有角色统一调用 `wire_content()`，把 `Parts` 序列化为数组。Magpie 会话写入 Cursor checkpoint 的 system root 因此为 `{"role":"system","content":[{"type":"text",...}],"id":"system"}`；续聊走官方模型时，Cursor 官方后端通过 KV `GetBlob` 读取该 blob 并校验，要求 system `content` 必须是字符串，直接返回 `InvalidArgument`。
  - **修复**：引擎 0.2.40 的 `wire_message()` 对 `Role::System` 走专用 `wire_system_content()`，要求单个文本 part 并输出 `Value::String`；`user` / `assistant` / `tool` 编码保持不变；`decode_text()` 本就兼容旧数组，已有 checkpoint 可正常读取。**受影响旧会话**：升级后先在会话中切换到任一 Magpie 模型发送一轮（如「继续」），引擎会重写字符串 system root，之后再切回官方模型即可正常继续；新建会话直接可用。
  - **测试**：引擎新增 system root 字符串编码与解码往返、旧数组 system root 解码、system 非文本内容报错用例；`cargo test -p cursor-server`（跳过本机 CRLF 既有模板断言）与严格 clippy 通过。真机验证（Grok Build 3.35.4 Windows x64，隔离 profile）：旧 Magpie 会话（system blob 为数组）切官方 Auto 发送复现 `Invalid conversation message`；升级 0.2.40 后先用 Magpie 发送「继续」将 system blob 更新为字符串，再切官方 Auto 发送成功；新会话 Magpie → 官方 Auto 同样成功。
- **引擎**：升级至 0.2.40（`engine-0.2.40`，commit `f59c285`），五平台引擎从该标签构建，`engineAssets` 指向 `v0.2.90` 的 `.gz` 资产。
- **文档**：README 功能表与构建说明、`docs/plugin-usage.md` 版本号同步更新。
- 版本号升至 0.2.90。

## 0.2.89（独立 Agents Window 的 Remote-SSH 经本机 Magpie 推理；issue #35）

- **新增（独立 Agents Window Remote-SSH，issue #35）**：独立 Agents Window 连接 Remote-SSH 时，远端智能体主机在服务器上直接访问 Cursor API，且不读取 IDE 的 `cursorAgentHost.remoteInferenceRoute`，本地菜单选择 Magpie 模型会得到 `AI Model Not Found / Unknown model ID`。
  - 新增 `lib/remote-ssh.js`：从 `~/.ssh/config`（含 `Include`/通配 include）和 Agents Window 的 `molten/ssh-hosts.json` 发现 SSH 主机；为每台显式启用的主机维护独立的 `ssh -N -T -o BatchMode=yes -o ExitOnForwardFailure=yes -R 127.0.0.1:<远端端口>:127.0.0.1:<本机代理端口> -- <host>` 进程；本机代理端口变化时自动重建隧道，断开/停用时回收子进程。
  - 通过本机 `ssh` 把桥接 CA 原子写入远端 `~/.magpie-cursor-bridge/ca.crt`，并在远端当前生效的 bash 登录 profile（`.bash_profile`/`.bash_login`/`.profile`，均不存在时创建 `.bash_profile`）维护 `# >>> magpie-cursor-bridge remote >>>` 标记块；块内先用 `/dev/tcp` 探测远端隧道端口，再导出 `HTTPS_PROXY`/`HTTP_PROXY`/`NODE_USE_ENV_PROXY`/`NODE_EXTRA_CA_CERTS`/`NO_PROXY`，桥接关闭时不影响官方模型直连（guard 使用 fd 9，不干扰 Molten 连接脚本依赖的 fd 3）；损坏的标记块会拒绝改写。
  - `lib/bridge-settings.js` 新增 `remoteSsh: {hosts: [], port: 18672}`（默认关闭、端口 1024–65535 可配置）；supervisor 每轮以当前引擎代理 reconcile 隧道与远端同步；停用主机/卸载桥接时移除远端标记块与 CA（失败会在控制台/卸载输出提示，并清理本地状态）。
  - 控制台新增「Remote-SSH（独立 Agents Window）」卡片：列出可配置主机、逐主机启用/停用/重新同步、显示隧道 PID/失败原因、远端同步状态与端口设置，并提示首次配置后完全退出重开 Agents Window。
- **测试**：全量 413 项（359 通过、54 项按平台跳过、0 失败）；新增 `test/remote-ssh.test.js` 7 项（设置与主机发现、profile 安装/幂等/清理/损坏保护、隧道参数与状态机、失败重试、端口切换、resync、清理失败与重新启用），并补充控制台 `/api/remote-ssh` 接口与卡片断言。
- **真机验证（Windows 10 + Grok Build 3.35.4 + Debian 12 SSH 测试容器）**：基线远端选 Magpie 模型发送消息报 `Unknown model ID: 668d440798377978`；使用 `lib/remote-ssh.js` 实际管理器建立隧道并同步远端 `.profile`/CA 后重连 Agents Window，发送 `hi` 经本机桥接完成（`engine.log`: `routing Cursor Run to BYOK provider`、`Run ended outcome=Completed`，界面收到回复）；停用后远端标记块、CA 目录与隧道均已清理；另以 headless Chrome 验证控制台卡片渲染与状态显示。
- **文档**：README 新增「3.13 独立 Agents Window 的 Remote-SSH 本机路由」（含限制与手动/密码认证主机方案）、故障排查表；`docs/plugin-usage.md` 新增 5.3 节与常见问题条目。
- **引擎**：保持 0.2.38 不变（`engineAssets` 继续指向 `v0.2.88` 的 `.gz` 资产，无需重新下载）。
- 版本号升至 0.2.89。

## 0.2.88（Auto-Review 分类器接管，升级引擎 0.2.38；issue #34）

- **新增（Auto-Review Run Mode，issue #34）**：此前桥接模型的目录项没有声明分类器支持，Grok Build（Cursor）的 Run Mode 无法启用「Auto-Review」，引擎也不处理 `aiserver.v1.AiService/ClassifyAgentAutoReview`。
  - **引擎 0.2.38**：本地与插件模型在 `AvailableModels` 中写入 `supports_smart_mode_classifier = true`；对 Shell、MCP、`fetch_mcp_resource`、WebFetch 构造分类请求（目标、工作区、project/user/admin auto-run instructions、最近 2 条 user/assistant 对话）；官方模式用当前 Run 捕获的 Cursor 凭证调用官方 `ClassifyAgentAutoReview`（10 秒超时），Magpie 模式用指定模型本地分类（15 秒超时）。任何错误、空结果或非 ALLOW 结果按 fail-closed 写入手动审批原因；ALLOW 写 `skip_approval=true` + `smart_mode_classifier_allowed=true`，BLOCK 写 `smart_mode_approval{request_id, reason}`。
  - **本地端点**：Magpie 模式下由引擎本地响应 `POST /aiserver.v1.AiService/ClassifyAgentAutoReview`（覆盖 managed-local / 私有推理客户端直连请求），官方模式原样转发上游。
  - **控制台「Auto-Review」卡片**：可选「Cursor 官方分类器（官方服务，默认）」或「Magpie 模型（本地分类）」并全局指定一个 Magpie 模型；保存写入 `bridge-settings.json` 的 `autoReview`，supervisor 自动重启引擎生效。官方模式失败不回退自动放行（fail-closed 转手动审批），无订阅或需要本地分类时切换为 Magpie 模型。
  - **请求上下文补齐**：无内联 `RequestContext` 且无 `request_context_parts` 的 `UserMessageAction` / `ExecutePlanAction` 会通过 exec 协议 `RequestContextArgs` 向客户端请求上下文（10 秒超时回退），修复 headless `cursor-agent -p` 不带上下文导致 Auto-Review 不启用；同时补齐 blob 上下文刷新时的 `env` 与 auto-run 权限字段。
  - **修复**：同一 `tool_call_id` 重复分类导致 `llm_calls.call_id` 唯一约束冲突；分类调用 ID 改用 UUID。
- **测试**：插件全量 404 项（350 通过、54 项按平台跳过、0 失败）；引擎新增 `server/tests/auto_review.rs` 4 项及工具编码/派发单测，`cargo test -p cursor-server`（本机 CRLF 检出下 1 个既有模板断言跳过）与严格 clippy 通过。
- **真机验证（Grok Build 3.35.4 Windows x64，隔离配置）**：设置 → 智能体 → 自动运行 → 模式切换为「自动审核」，模型选择 DeepSeek-Flash High MAGPIE：
  - 官方分类器：`echo auto-review-ok` 自动运行并输出结果；`git push --force https://example.invalid/magpie-test.git main` 被拦截，界面显示「智能体需要你批准才能运行」及官方分类原因；
  - Magpie 分类器：`echo magpie-review-ok` 自动运行；同一强制推送命令被本地 Magpie 分类器拦截为手动审批（`classifier source="magpie" model="qoder-cn/dfmodel"`）；
  - 修改 `autoReview` 设置后 supervisor 自动重启引擎并应用；工作区无本地 Orca hook 干扰时命令真实执行并回显。
- **引擎**：升级至 0.2.38（`engine-0.2.38`，commit `6dcd56f`），五平台引擎从该标签重建，`engineAssets` 指向 `v0.2.88` 的 `.gz` 资产。
- 版本号升至 0.2.88。

## 0.2.87（修复内嵌控制台「端口设置」白屏/返回失败，补充访问诊断）

- **问题（issue #33 追加反馈）**：在 Magpie 内嵌控制台点击「端口设置」后页面空白/连接失败；在独立浏览器里打开控制台点它只会退回上一页。
- **根因**：Magpie 用 `sandbox="allow-scripts"` 的 iframe 承载插件页，`ui/console-page.js` 让 iframe 从 `wails.localhost/_magpie/plugin/<token>/console.html` 跳到 `127.0.0.1:3580`。在 Windows 上该 iframe 变成跨源 OOPIF 后，控制台里的 `history.back()` 返回 `wails.localhost` 插件页的请求不再经过 Wails 资源处理器，而是走网络并报 `ERR_CONNECTION_REFUSED`；独立浏览器中则只是回到之前页面/新标签页，并不是端口设置页。
- **修复**：控制台「端口设置」按钮移除 `history.back()`，改为页内 `<dialog>` 弹窗：显示当前控制端口（`127.0.0.1:<port>`），并说明在 Magpie → 插件选项或插件页的端口设置卡片中修改 `controlPort`；内嵌页与独立浏览器分别给出对应说明。弹窗支持关闭按钮、确认按钮与点击遮罩关闭。
- **Magpie web 代理访问**：`package.json` 的 `magpie.page` 新增 `service: {port: 3580, option: "controlPort"}`；`ui/console-page.js` 优先使用 Magpie 注入的 `magpie.service`（`magpie web` 通过 Magpie 自身的服务代理访问控制台，跨机器浏览器可用），桌面窗口仍回退 `127.0.0.1`。`control/ui.js` 的 API 请求支持 `/_magpie/plugin/<token>/_magpie/service/` 前缀；控制台 HTML 的 CSP 补充 `'self'`，由 Magpie 的 `servePageService` 重写到代理地址（沙箱内的显式回环来源保留）。
- **诊断**：
  - 控制台 `GET /` 记录一行 `console page requested (<User-Agent>)`（WebView2 为 `Edg/...`，浏览器为 `Chrome/...`），写入 Magpie `app.log`（带 `plugin: [cursor-bridge-control]` 前缀），用于判断内嵌 iframe 是否真正请求到控制服务；
  - 新增无需口令的 `GET /healthz`，返回 `{ok: true, port}`，便于确认控制服务可达。
- **测试**：补充端口设置弹窗/无 `history.back()` 断言、`magpie.service` 与代理路径断言、`/healthz` 与访问日志/CSP 断言、manifest `magpie.page.service` 断言；全量 402 项（348 通过、54 项 Windows 用例跳过、0 失败）。另本机以 Chrome 模拟 Magpie 沙箱页与 `/_magpie/service/` 反向代理验证：独立浏览器弹窗显示 `embeddedHidden: true`、内嵌代理页完整渲染并经代理调用 `/api/status` 等接口。
- **引擎**：保持 0.2.37 不变（`engineAssets` 继续指向 `v0.2.86` 的 `.gz` 资产，无需重新下载）。
- 版本号升至 0.2.87。

## 0.2.86（修复 Grok Build 3.34.23/3.35.4 卡在「正在重新连接…」，升级引擎 0.2.37）

- **修复（issue #32 / #33）**：Grok Build 3.34.23 / 3.35.4 在 HTTP/2 被禁用（控制台「请求协议」显示「HTTP/1.1 · 客户端设置」）时，会为 `AgentService/Run` 启用 `wss://api2.cursor.sh/agent/v1/run`（Agent WebSocket 传输）。桥接只实现 HTTP 传输，代理会把升级请求原样转发到 Cursor 官方，客户端拿不到本地 Magpie 模型响应，于是一直停在「正在重新连接…」。
- **引擎 0.2.37**：本地与上游 `BootstrapStatsig` 都会把 `nal_websocket_client`（原名与 djb2 哈希键）置为 `false`，客户端回到 HTTP/1.1 `BidiAppend/RunSSE` 或 HTTP/2 `AgentService/Run`；同时代理对 cursor 主机的 `/agent/v1/run` WebSocket 升级返回 `426 Upgrade Required`，客户端识别后记住改走 HTTP，覆盖客户端缓存旧 gate 的情况。
- **兼容范围**：Grok Build（Cursor）已实测范围扩展到 3.28.x–3.35.4（3.34.23 / 3.35.4 已适配）。
- **临时规避（已在 0.2.85 可操作）**：控制台「可编辑参数 → 运行与引擎 → 请求协议选择」选「HTTP/2」，重启引擎后完全退出并重开 Grok Build。

## 0.2.85（引擎体积优化与压缩分发、控制台概览整理，引擎 0.2.36）

- **引擎发布体积优化（引擎 0.2.36）**：引擎仓库根 `Cargo.toml` 新增 `[profile.release]`：`strip = "symbols"`、`lto = "thin"`、`codegen-units = 1`；保留 `panic = "unwind"` 与全部 8 种 tree-sitter 语法。五平台引擎体积（原始 → 新，括号内为 gzip 后下载大小）：
  - macOS arm64：51.1 → 33.7 MB（gzip 11.6 MB）
  - macOS x64：53.1 → 35.5 MB（gzip 12.5 MB）
  - Windows x64：86.3 → 36.0 MB（gzip 12.5 MB）
  - Linux x64：53.5 → 44.0 MB（gzip 14.6 MB）
  - Linux arm64：49.0 → 40.9 MB（gzip 14.4 MB）
- **统一加密后端为 ring**：`rcgen` 去掉 `aws_lc_rs` feature（使用默认 `ring`），本地代理 `RcgenAuthority` 与 rustls connector 改用 `rustls::crypto::ring::default_provider()`；vendored `hudsucker` 的 `tokio-rustls` 关闭默认 feature 并显式启用 `ring`，不再经默认值引入 `aws-lc-rs`；`aws-lc-rs` / `aws-lc-sys`（CMake 构建的 4.3 MB 静态库）与 `cmake`、`fs_extra` 等依赖从 `Cargo.lock` 移除。
- **本地 CA 兼容（无感知升级）**：ring 不提供 RSA 密钥生成，新建 CA 改为 ECDSA P-256；既有 RSA CA 私钥仍由 `KeyPair::from_pem` 正常加载并继续签发叶子证书，**已信任 CA 的用户升级后无需重新信任**。本机以 0.2.84 的旧 RSA 3072 CA 实测：新引擎 `--init-ca` 返回 `{"ca":"ready"}`、CA 文件与 SHA-256 不变，经代理 HTTPS 叶证书由旧 CA 正常签发；空目录新建 CA 为 ECDSA P-256。
- **引擎资产 gzip 压缩分发**：`integrity.json` 的资产名带 `.gz` 后缀（如 `cursor-magpie-bridge-0.2.36-darwin-arm64.gz`）；`ensureEngine` 下载后流式 gunzip 再按 `integrity.json` 的二进制 SHA-256 校验，缓存与 stage 布局保持未压缩二进制名，校验成功后清理临时压缩包；`upload-engine-assets.sh` 上传前以 gzip -9 压缩并显示「原始 → 压缩」大小；`CURSOR_BRIDGE_ENGINE_ASSET_DIR` 离线目录可放未压缩二进制（资产名去掉 `.gz` 或 `cursor-magpie-bridge` 均可识别）；旧 Release 的未压缩资产与旧版本插件不受影响。
- **无感知升级**：沿用 0.2.84 起的插件宿主自动初始化；升级只下载更小的 `.gz` 资产并 stage 新 release，旧 release 与引擎缓存由既有清理逻辑移除，`connection.json`、模型目录、CA 与设置保持不变。
- **控制台概览整理与引擎版本**：仍为原来的一整块卡片，块内用行首小标题分「运行状态 / 连接与模型 / 版本与环境」三组：组标题占每行第一列，字段区用 subgrid 继承同一套列轨道（8 列及更宽时每组一行、列宽等距；更窄时字段换行仍从字段列对齐，≤520px 改为单列）；新增「引擎版本」显示底层原生引擎版本（`overview.engine.version` 读取安装 release / 仓库 `integrity.json` 的 `engineVersion`）；「控制服务」精简为 `PID · N 分钟`（超过 1 小时显示小时/天，完整表述在悬停提示），「自动清理」与「安装时间」同为完整时间格式（失败原因与调用/会话数在悬停提示），所有字段保持单列等宽；代理/后端端口显示为 `127.0.0.1:端口`（完整 URL 在悬停提示），`release` 显示目录名（完整路径在悬停提示）。
- **测试**：桥接全量 400 项（375 通过、25 项 Windows 用例跳过、0 失败）；新增 gzip 资产下载解压/离线未压缩文件/损坏压缩包/解压后摘要不匹配（含成功路径无临时压缩包残留）5 项，以及概览 `engine.version` 接口断言、分组与引擎版本/端口展示断言。引擎 `cargo fmt --all -- --check`、严格 clippy 与 `cargo test -p cursor-server` 全部通过。
- **实测**：本机 macOS arm64 真机回归：0.2.84 / 引擎 0.2.35 直接 `bash setup.command` 升级至 0.2.85 / 引擎 0.2.36，新 release `0.2.85-TvWzm4`（旧 release 自动清理）；CA、connection、模型（8 个）不变；经代理 HTTPS 200 且叶证书签发者 `CN=Cursor BYOK Local CA`；`cursor-agent` 真实模型请求返回 `OK`（引擎日志 `Run ended outcome=Completed`）；控制台概览在宽屏 / 8 列（1400px）/ 窄屏下截图验证等宽列对齐、无截断。
- **引擎**：升级至 0.2.36（`engine-0.2.36`，commit `dda2cd8`），五平台引擎从该标签重建，`engineAssets` 指向 `v0.2.85` 的 `.gz` 资产。
- 版本号升至 0.2.85。

## 0.2.84（首次安装自动启动与无模型待机启动，引擎 0.2.35）

- **首次安装 / 升级自动启动**：插件宿主（`control/host.js`）启动控制服务时调用 `maybeAutoSetup`：缺少 `installation.json`、安装版本与当前插件不一致（覆盖 Magpie 市场更新只替换插件文件、不执行 `setup.command` 的情况）或 release 缺失时，自动执行 `setup.command` / `install.js setup` 完成初始化并启动后台，不再要求用户先点「启动」；已安装且版本一致时不打扰，用户手动「停止」后也不会被宿主重载自动拉起。进度写入 `auto-setup.json`，控制台显示「正在自动初始化…」或失败原因（附安装器最后一行输出）并可点「启动」重试；同版本运行中或已失败不会在宿主重载时重复触发，遗留的死亡 pid 记录会被新尝试接管。
- **无供应商模型待机启动（引擎 0.2.35）**：允许空模型目录与空选中模型。引擎 `catalogue()` 接受 `models: []`、`model: ""`；`replace_bridge_models` 允许空目录清空模型表；`set_bridge_default_model_hash` 接受 `Option<&str>`，空选择清除默认模型哈希；热更新时目录从空变为有模型或再次清空均自动生效，无需重启。插件 `lib/config.js` 的 `validate()` 相应放宽；`bridge.js` 在 Magpie 尚无可用供应商模型（`/v1/models` 为空）且 `connection.json` 缺失或仅为部分文件时合成 standby 连接（网关取 Magpie `gateway.json`，回退 `127.0.0.1:3425/v1`，Key 为固定 agent key `magpie-cursor-bridge`）；`supervisor` 在空目录下仍启动原生引擎并挂好代理，发布 `standby`（等待模型）状态，模型连接后热切换到 `connected` 同一引擎 PID，显式断开（`enabled: false` 或仍有模型时移除连接）仍停止引擎并还原代理；服务端 / CLI 对无模型场景的校验同步放宽。
- **控制台与自检**：新增「等待模型」状态与琥珀色状态点；「连接模型」卡片文案改为说明引擎已就绪、连接后模型自动同步；自动初始化进行中/失败通过提示条显示，成功或安装完成后自动清除；分层自检接受 `standby` 并在无连接待机时用固定 agent key 检查网关、跳过模型请求。
- **测试**：新增自动初始化（首次、版本升级、失败不重试、输出行提取、并发保护、死亡 pid 接管）6 项、连接解析与配置 3 项、监督器 standby→connected 热切换 2 项、自检待机 1 项；全量 395 项（370 通过、25 项 Windows 用例跳过、0 失败）。引擎新增空目录待机、空选择保留目录、非空选择越界拒绝、默认哈希设置/清除与空目录替换用例，`cargo test -p cursor-server` 与严格 clippy 通过。
- **实测**：引擎空目录启动 `ready models=0` → 写入模型 `catalogue models=2` → 清空 `catalogue models=0`；隔离环境监督器端到端验证 standby→connected（同一引擎 PID、effective 自动更新）→ 显式断开（引擎退出）→ 重连；真机由插件宿主自动触发初始化并成功安装 0.2.84、后台服务与引擎正常运行。
- **引擎**：升级至 0.2.35，五平台引擎从 `engine-0.2.35` 重建，`engineAssets` 指向 `v0.2.84`。
- 版本号升至 0.2.84。

## 0.2.83（Windows 非默认安装目录 Grok Build 版本检测修复）

- **现象**（issue #31，Windows）：Grok Build 安装在非 C 盘或其他自定义目录时，控制台概览的「Grok Build」显示「未检测到」；同一安装的模型与代理功能不受影响。
- **根因**：`lib/platform.js` 的 `cursorVersionFor()` 在 win32 只探测 `ProgramFiles` / `ProgramFiles(x86)` / `%LOCALAPPDATA%\Programs` 下的 `cursor`、`Cursor`、`Grok Build` 固定目录（macOS 为 `/Applications/Cursor.app`，Linux 为 `/usr/share/cursor`、`/opt/cursor`，均为固定路径），非默认目录读不到 `resources/app/package.json`，版本为 `null`，`cursorCompatibility(null)` 返回 unknown，控制台因此显示「未检测到」并提示确认安装在默认位置。
- **修复**：概览版本改走 `lib/windows-launch.js` 的 `grokBuildVersionFor()`：先按原固定路径快速探测；Windows 未找到时复用启动入口的安装发现（卸载注册表 `DisplayIcon` / `InstallLocation`、开始菜单快捷方式、桥接启动入口清单 `windows-launch.json` 记录的 `target`），从发现的 `Cursor.exe` / `Grok Build.exe` / `grok-build.exe` 所在目录读取版本。发现扫描会启动 PowerShell，结果（含未找到）缓存 60 秒，控制台轮询不会重复扫描；注册表与已知路径探测补齐 `grok-build.exe` 命名，Windows 启动入口安装发现也可回退到清单记录的安装位置；未检测到版本的兼容提示文案同步更新。
- **测试**：新增 6 项用例：非默认盘符注册表路径解析、开始菜单快捷方式指向非默认目录、默认路径优先且非 Windows 不扫描、回退发现与缓存 TTL/异常降级、启动入口清单回退读取版本、Windows 真实开始菜单枚举读取非默认版本；全量 383 项（Windows 328 通过、55 项按平台跳过、0 失败）。
- 版本号升至 0.2.83（未改引擎，`engineAssets` 继续指向 `v0.2.82` 的引擎 0.2.34 资产）。

## 0.2.82（子代理跨模型继承推理强度，引擎 0.2.34）

- **引擎 0.2.34（修复子代理指定不同模型时没有推理强度）**：父代理 Opus（1M Max Fast）并将 Explore/Task 子代理模型设为 Sonnet（1M Max Fast）时，子代理请求 `group/sonnet` 的 `reasoning_effort` 为空、`fast=0`，Magpie 请求日志没有「推理强度」行。原因是 0.2.33 只在子代理与父代理同模型时继承父参数，跨模型时没有参数来源。
- **修复（引擎）**：父请求的 `subagent_model_overrides`（Cursor Task Models 设置，例如 `explore → Sonnet × 1M × max × fast`）随请求模型快照一起保存；子代理请求编译时按自身模型 id 匹配当前请求 / 父请求的 override，应用其 effort、fast 与上下文档位（`inherited="subagent_model"` / `"parent_subagent_model"`），无匹配时再回退到同模型父继承（`"parent"`）。`resolved run model` 日志新增 `overrides` 字段，便于核对 Task Models 设置是否随请求下发。
- **真机回归**（Grok Build 3.34 Multitask 会话，父 Opus 1M Max Fast，Explore Subagent Model = Sonnet 1M Max Fast）：两个并行子代理请求均为 `group/sonnet`、`reasoning_effort=max`、`fast=1`、`context=1m`；各自执行 Shell（`sonnet-a-ok` / `sonnet-b-ok`）→ 完成 → Task 结果回父会话 → 父代理汇总成功；Magpie routing 日志全部 `effort=max`。
- **验证**：引擎单元/集成测试与严格 clippy 全部通过（新增跨模型 override、override 无 effort 忽略、同模型父继承回退用例）；五平台引擎（darwin-arm64 / darwin-x64 / win32-x64 / linux-x64 / linux-arm64）从 `engine-0.2.34` 构建；插件测试 377 项（354 通过，23 项 Windows 用例跳过）。
- **引擎**：升级至 0.2.34，`engineAssets` 指向 `v0.2.82`。
- 版本号升至 0.2.82。

## 0.2.81（控制台请求协议读取防老化）

- **修复（控制台请求协议偶发误报 HTTP/1.1）**：`daemon.log` 长时间运行后增长到超过尾部读取窗口，`daemonNetworkFor` 因尾部 256KB 内找不到 `started with [` 而回退到 64KB 头部，命中了历史切换时留下的 `http1.1` 启动记录；`cursorNetworkFor` 在 daemon 与结构化日志冲突时优先 daemon，控制台因此显示「HTTP/1.1 · 客户端设置」，而 Grok Build 设置仍为 HTTP/2、请求也正常（引擎日志持续 `routing HTTP/2 Cursor Run`）。本机实测：`daemon.log` 头部两条旧启动记录均为 `http1.1`，最新 HTTP/2 启动记录随日志增长滑出 256KB 窗口后即可复现。
- **修复（读取逻辑统一）**：`lib/cursor-network.js` 新增 `findLastLine()`，从文件末尾按 256KB 分块反向扫描、跨块拼接残行，命中第一条（最新）记录即停；扫描上限 4MB，窗口内找不到返回 `null`，不再回退到文件头部旧记录。`structuredNetworkFor`（结构化日志 `Transports rebuilt`）、`daemonNetworkFor`（daemon 启动行）、legacy 网络日志三处读取统一使用该函数；`observed transportMode` 仅取最新尾部窗口作辅助提示。`lib/cursor-agent.js` 的 `daemonLogCompatibility()` 改用导出的 `latestDaemonCompatibility()`，控制台显示与 `reconcileDaemonProtocol()` 协议重载判定同源，避免日志增长后两边读到不同旧记录。
- **验证**：新增 3 个协议检测回归用例（结构化日志最新记录滑出 tail、daemon 最新启动行滑出 tail、启动行跨 256KB 块边界）与 1 个 reconcile 用例；插件测试 377 项（354 通过，23 项 Windows 用例跳过）。用本机真实日志副本追加 600KB 模拟增长：修复前输出「HTTP/1.1 · 客户端设置」（与截图一致），修复后输出「HTTP/2」。
- 版本号升至 0.2.81（未改引擎，`engineAssets` 继续指向 `v0.2.80` 的引擎 0.2.33 资产）。

## 0.2.80（Task 子代理继承父代理推理强度与 Fast，引擎 0.2.33）

- **引擎 0.2.33（修复子代理没有推理强度）**：Grok Build 的 Task / Multitask 子代理请求此前 `reasoning_effort` 为空、`fast=0`，父代理则是 `max` / `fast=1`。原因是 Cursor 客户端解析 Task `model` 参数后只把裸父模型 id 传给子代理 run，`requested_model` 不带父代理选中的 `context` / `reasoning` / `fast`；桥接 Anthropic 模型配置显式 `anthropic_thinking_effort: none`，不补默认思考档位，发往上游的 `/v1/messages` 没有 `output_config.effort`，Magpie 请求日志也就没有「推理强度」行。
- **修复（引擎）**：会话注册表按请求 ID 保留解析后的模型选择（最近 256 条快照）；子代理请求带 `x-parent-request-id` 父请求头且自身未携带 reasoning 参数时，若与父请求是同一模型，继承父请求的 reasoning effort、fast 标志与上下文档位（不同模型不继承）。曾尝试把 Task `model` 注入为目录变体字符串 `hash[context=…,reasoning=…,fast=…]`，真机实测会被 Cursor 原样发往官方上游并报 `ERROR_BAD_MODEL_NAME`，因此保持注入裸模型 id。
- **可观测性**：新增 INFO 日志 `resolved run model`（model_id / effort / fast / context / subagent / inherited）。
- **真机回归**（本机 Grok Build 3.34，Opus 1M Max Fast）：
  - 同步子代理（`run_in_background=false`）：父请求 max/fast → 子代理请求 `subagent=true inherited=true`、effort=max、fast=1 → 执行 Shell `echo subagent-work-ok` → 子代理 `Run ended Completed` → Task 结果（含 Subagent ID 与输出）提交进父会话 → 父代理第二轮请求（max/fast）汇总回复成功。
  - 异步后台子代理（`run_in_background=true`）：父请求启动 Task 后结束本轮 → 子代理同样继承 max/fast 并执行 Shell 命令 → 完成后桥接 `background completion delivered to parent` / `waking parent for background completion` → 父代理被唤醒并汇报子代理结果；客户端随后重发的完成通知被去重并在自身 stream 正常结束，无重试循环。
  - 验证后已把本机子代理模式恢复为用户原设置 `sync`。
- **验证**：引擎单元与集成测试全部通过、严格 clippy 无警告；五平台引擎（darwin-arm64 / darwin-x64 / win32-x64 / linux-x64 / linux-arm64）从 `engine-0.2.33` 构建；插件测试 373 项（350 通过，23 项 Windows 用例跳过）。
- **引擎**：升级至 0.2.33，`engineAssets` 指向 `v0.2.80`。
- 版本号升至 0.2.80。

## 0.2.79（控制台模型顺序与未连接标注，引擎 0.2.32）

- **引擎 0.2.32（控制台模型顺序完全生效）**：此前引擎解析 `effective.json` 时按 `m.id != c.model` 把当前选中模型强制排到目录第 0 位，控制台 `modelOrder` 调整的顺序在 Grok Build 列表里总被选中模型抢占第一。现在 `catalogue()` 保留控制台应用 `modelOrder` 后的顺序；选中模型改由 `service_settings.bridge_default_model_hash` 单独记录，`GetDefaultModel` / `GetDefaultModelForCli` 优先返回该模型（哈希缺失或失效时回退第一行），保持新会话默认模型行为不变；引擎每 2 秒热更新连接文件时同时更新默认模型哈希与目录。
- **控制台（模型顺序与未连接标注）**：「模型显示名」表格按 `modelOrder` 排序渲染（未列出的按 Magpie 目录顺序跟随，规则与引擎一致），修复刷新页面后行顺序回到目录原序、以及「保存全部」可能把自定义顺序覆盖回目录序的问题。`/api/agent/models` 新增 `connected` 列表（用连接 key 请求网关，与 supervisor 同源；无连接时为 `null`），不在连接目录中的模型在名称旁标注琥珀色「未连接」徽标（悬停提示不会出现在 Grok Build 菜单），顶部统计显示未连接数量，说明文案同步更新。
- **控制台说明**：模型显示名卡片的长说明收敛为一行简短提示（拖动排序、勾选菜单、请求格式与未连接标注），完整规则（排序即时保存、未连接模型来源、请求格式重算模型 ID、Cursor 自带 Settings → Models 开关独立、选中模型作为默认模型）收进标题旁的 `?` 悬浮/点击提示，保持控制台干净整洁。
- **说明**：Grok Build 自带 Settings → Models 的开关是 Cursor 本地状态（`modelOverrideDisabled`），独立于控制台「菜单」勾选（`modelHidden`）；关闭的模型会被 Cursor 排到列表末尾且不进模型选择器，与桥接顺序无关。
- **验证**：引擎 210 项单测与集成测试通过（新增顺序保留、默认模型哈希优先与回退用例），严格 clippy 无警告；插件 373 项测试（350 通过，23 项 Windows 用例跳过）；本机升级 0.2.79 + 引擎 0.2.32 实测 `AvailableModels` 返回顺序为 Sonnet→Opus→Fable→Haiku→MiniMax-M4→DeepSeek-V4.1-Flash→GPT-6.2 Sol→GPT-6.3 Astra，`GetDefaultModel` / `GetDefaultModelForCli` 仍返回当前选中的 Opus 哈希。
- **引擎**：升级至 0.2.32，`engineAssets` 指向 `v0.2.79`。
- 版本号升至 0.2.79。

## 0.2.78（请求协议切换动态自适应，无需手动重启）

- **控制台切换动态生效**：在「请求协议选择」切换档位后，桥接写入 Cursor `disableHttp2` / `disableHttp1SSE` 两键；Grok Build 扩展宿主会热切换传输（结构化日志 `trigger: protocol_settings`）。3.34+ 的 `grok-agents` daemon 只在启动时读取协议，桥接会根据设置文件与 daemon 启动日志自动重载它（`SIGTERM` 后 Grok Build 约 2 秒内以新协议重新拉起），全程无需重启 Grok Build。加入约 2.5 秒冷静期等待扩展宿主感知设置变化，并避免对同一 PID 重复发送信号。
- **Grok Build 内切换自动采纳**：在 Cursor 设置页（HTTP Compatibility Mode）切换协议时，桥接不再因协议键外部改动而暂停，而是采纳用户选择、更新 journal 恢复基线并同步 `bridge-settings.json` 与控制台下拉；控制台轮询会动态更新协议选择，不覆盖用户未保存的选择。断开连接时保留用户在 Grok Build 内做过的新选择。
- **引擎不再因协议切换重启**：引擎固定以跟随客户端模式启动（`CURSOR_BRIDGE_HTTP_PROTOCOL=auto`），显式档位由 Cursor 设置键与重载后的 daemon 执行；切换协议只更新代理设置，引擎 PID 保持不变，进行中的对话不受引擎重启影响。
- **控制台文案**：请求协议说明、提示与不一致告警改为自动切换说明，移除「完全退出并重启 Grok Build」的手动步骤。
- **验证**：插件测试 349 项通过（新增外部协议采纳、协议推断、daemon 延迟重载/冷却/信号去重、Windows 命令行回退与不重启引擎用例）；本机真机实测控制台 auto↔http2↔http1.1↔http1.0 与 Grok Build 设置页 HTTP/1.1→HTTP/2 切换，均在 Cursor 不重启、引擎 PID 不变的情况下完成 daemon 自动重载，且三种协议真实对话分别返回成功（HTTP/2 走 `local_app::agent_stream`、HTTP/1.1 走 BidiAppend/SSE、HTTP/1.0 走 RunPoll）。
- **引擎**：不变（0.2.31），`engineAssets` 继续指向 `v0.2.77` 的资产。
- 版本号升至 0.2.78。

## 0.2.77（请求协议选择与 HTTP/1.0 / HTTP/1.1 / HTTP/2 全兼容）

- **修复（控制台「请求协议」显示未检测到）**：旧检测只查找 `Cursor Agent Host Network*.log`，Cursor 3.34.19 已改为写入 `Cursor Structured Logs.log` 的结构化 JSON（`Transports rebuilt` 的 `mode` / `http1Reason`）与 `grok-agents` daemon 日志。现在优先解析结构化日志，其次 daemon 日志的 `--http-compatibility`，最后回退旧网络日志；控制台显示实际协议、原因、数据来源与「控制台请求协议选择」。
- **新增（请求协议选择）**：控制台「可编辑参数 → 运行与引擎」新增「请求协议选择」下拉，默认「自动（跟随 Grok Build 默认，不改写设置）」，可选 HTTP/1.1（SSE，兜底）/ HTTP/1.0（轮询）/ HTTP/2。显式档位按同一对 Cursor 设置写入 `cursor.general.disableHttp2` / `disableHttp1SSE`（新旧客户端共用）；「自动」不改写两键、释放旧桥接写入的键，并让引擎 `GetServerConfig` 跟随客户端默认（3.34.19 实测为 HTTP/2），协商失败时客户端仍回退 HTTP/1.1 SSE。切换会重启引擎，并提示完全退出重启 Grok Build。
- **引擎 0.2.31（三协议与新旧版本）**：
  - HTTP/1.0：实现 `AgentService/RunPoll` 本地长轮询（`BidiPollResponse` 十六进制数据、跨 poll 连续 `seqno`、`eof`），上游 run 保持转发；
  - HTTP/2：实现 `AgentService/Run` Connect 双向流本地接管（增量拆帧、gzip 压缩帧解压、首帧模型判定本地/上游，官方模型保留原始前缀透传）；内置 `hudsucker` 补丁保留上游 HTTP/2，不再强行降级 HTTP/1.1；
  - Agent Review：新增 `StreamBugBotAgentic`（h2 bidi）与 `StreamBugBotAgenticPoll` 本地入口；
  - `GetServerConfig` 随 `CURSOR_BRIDGE_HTTP_PROTOCOL` 决定是否解除 `FORCE_ALL_DISABLED`：`auto` / `http2` 解除，`http1.1` / `http1.0` 及未设置时保持强制 HTTP/1.1 兜底。
- **兼容性**：旧版客户端（≤3.33）沿用 `disableHttp2`，HTTP/1.0 档位会自动回退 HTTP/1.1 SSE；3.34+ 由扩展换算 `--http-compatibility`。原有 HTTP/1.1 SSE 路径与 issue #26/#28 修复保持不变。
- **验证**：引擎全量测试通过（新增 Connect 拆帧/解压、h2 Run 本地与上游、RunPoll 本地/上游端到端、Agent Review 轮询与 GetServerConfig 档位用例）；插件全量测试通过（新增协议检测、设置映射、控制台校验与 supervisor 重启用例）；本机真机实测覆盖自动、HTTP/1.1、HTTP/1.0（轮询）、HTTP/2（双向流）与协议检测显示。
- **引擎**：升级至 0.2.31，`engineAssets` 指向 `v0.2.77`。
- 版本号升至 0.2.77。

## 0.2.76（Agent Review 上下文修复、预算档位与自定义提示词）

- **修复（上下文去重过激）**：0.2.75 实机 review 中，247 个上下文文件因「diff 已完整包含」被全部跳过，输入只剩 8.7K 的 hunk，模型随即请求 `read`。diff 实际只含 hunk 行，未改动的上下文仍然重要。引擎 0.2.29 取消整份去重，上下文统一按 hunk 行号 ±20 行切片，并限制在输入预算的 40% 内；实测输入约 30–50K，仍远低于旧版 169K。
- **新增（上下文预算档位）**：「可编辑参数 → 接管与集成」新增「Agent Review 上下文预算」：省（约 50K）/ 标准（约 100K）/ 深入（约 200K），引擎仍按模型窗口自动收敛；保存后引擎自动重启生效。
- **新增（自定义提示词，引擎 0.2.30）**：控制台新增「Agent Review 提示词」编辑框，默认显示引擎内置提示词；保存自定义文本后生效，点「恢复默认提示词」还原内置文本。官方模式忽略该设置；引擎侧限制 32K 字符、控制台限制 16K。
- **排序**：上下文文件按「被 diff 引用优先、改动量降序」填充，避免少量大改被大量小文件淹没。
- **验证**：引擎 203 项单测与严格 clippy 通过；插件 331 项测试通过；本机实测输入 47.9K token、diff 全量纳入、review 发现 1 个问题。
- **引擎**：升级至 0.2.30，`engineAssets` 指向 `v0.2.76`。
- 版本号升至 0.2.76。

## 0.2.75（Agent Review 上下文降占与裁剪）

- **问题**：启用 Magpie 模式后，单次 Agent Review 的上下文占用达到 169K/200K token、缓存命中 0%（issue #26 用户反馈）。根因是引擎输入预算写死 `600K` 字符且不感知模型窗口，每次必然吃满；同时 diff 从文件头硬切、context 文件全量附带，多轮之间也没有利用前缀缓存。
- **预算（引擎 0.2.28）**：输入改为模型窗口感知的 token 预算，默认 100K；按「窗口 − 输出预留 − 工具预留」收敛，小窗口同步缩小预留，不再生成空 review；下发 provider 的 `max_tokens` 与预算使用同一个输出预留，避免 input + output 超窗。
- **裁剪**：diff 按改动行数降序，并为 context 预留 25% 预算；跳过 lock 文件、生成代码、vendored 与构建目录（含仓库根目录）；context 只保留 diff 引用的源码，diff 已完整包含的不再重复；被引用文件按 diff hunk 行号 ±40 行切片（纯删除 hunk 用旧行号锚点），替代头部字节硬切。
- **缓存**：Anthropic 请求同时标记首条 user（稳定的 review 前缀）与最新 user，多轮 review 的第二轮可复用首轮前缀；此前只标记最新消息，大前缀无法命中。
- **工具降级**：客户端拒绝执行 read/grep/ls 后记忆 1 小时，后续 review 首轮直接要求最终结论；仍保留一次纠正机会，避免模型不配合时返回空报告。工具结果单条上限 24K 字符、整轮累计 48K 字符。
- **可观测性**：新增 `bugbot review input rendered` 日志，记录估算 token 与 diff/context 的保留、过滤、截断、去重数量，便于按真实仓库校准预算。
- **验证**：引擎 200 项单测与 3 项 Agent Review 集成测试通过，严格 clippy 无警告。
- **引擎**：升级至 0.2.28，五平台重建，`engineAssets` 指向 `v0.2.75`。
- 版本号升至 0.2.75。

## 0.2.74（修复 Read 图片工具卡片裂图）

- **问题**：Agent 通过 `Read` 读取本地图片/截图后，模型能看到图并作答，但 Grok Build 聊天窗口里的工具卡片显示裂图（issue #28）。根因是引擎只把图片写入本地 `bridge.db`，随后把工具结果改写成引用式 `DataBlobId`，却从未通过 `SetBlobArgs` 同步给客户端；渲染时 `getSessionBlobs` 查不到 Blob，重试后回退 `mg-media://` fetch 触发 CSP/CORS 拦截。
- **修复（引擎 0.2.27）**：Read 图片 Blob 先经 `BlobSynchronizer::persist` 同步给客户端，成功后才改写为 `DataBlobId`；同步失败保留内联图片字节并记录 warn，不再让裂图升级为整轮 Run 失败。checkpoint Step 同步补充 `BlobEdge`，防止 `clear_statistics` 误回收仍被 Turn 引用的图片。
- **可观测性**：同步成功记录 `synchronized Read-tool image Blob to Cursor`（路径、字节数、BlobID）。
- **验证**：引擎新增 `read_image_blob_sync` 集成测试 3 条（同步 + 父边、客户端拒绝同步时降级、同一图片重复读取只同步一次）；Grok Build 3.34.19 实机对照，修复前客户端只有 BlobID 引用，修复后同步成功且卡片可渲染。
- **引擎**：升级至 0.2.27，五平台重建，`engineAssets` 指向 `v0.2.74`。
- 版本号升至 0.2.74。

## 0.2.73（Remote-SSH 窗口的 Agent 经本机 Magpie 推理）

- **Remote-SSH 本机路由（PR #27，感谢 @blacker521）**：桥接连接后把缺省或为 `auto` 的 `cursorAgentHost.remoteInferenceRoute` 临时设为 `always`，远端 Agent Host 通过编辑器已有连接把 AgentService 请求交回本机，再由本机代理转给 Magpie；文件操作与终端命令仍在远程工作区执行，无需在服务器安装 Magpie 或做反向端口转发。
- **覆盖范围**：默认档案与已关联 SSH 工作区的命名档案分别处理；`workbench.settings.applyToAllProfiles` 共享设置时沿用默认档案；显式 `never` / `always` 不覆盖；连接期间改成其他值或删除会保留。该键仅在 Agent Host 启动时读取，远程窗口需执行一次 `Developer: Reload Window`。
- **评审修复**：命名档案的 `settings.json` 不可写时改为跳过并在日志提示，不再抛错暂停整个桥接（重连后重试）；拒绝 `__proto__` 作为档案 id，journal 查询改用 `Object.hasOwn`，避免原型键导致恢复记录丢失。
- **兼容范围**：Grok Build（Cursor）已实测范围扩展到 3.28.x–3.34.19（3.34.19 已验证）。
- **边界**：Private Inference 环境忽略 `always`；独立 Agents Window 与远程 CLI 不适用；Cursor 说明该键同时作用于 WSL 与容器，本次仅实机验证 Remote-SSH。
- **引擎**：不变（0.2.26），`engineAssets` 继续指向 `v0.2.72` 的资产。
- **测试**：新增 Remote-SSH 路由 9 个用例（逐字恢复、共享设置、新关联档案、端口变化、升级接管、手动覆盖、不可写降级、保留键）；全量 `node --test` 通过。
- 版本号升至 0.2.73。

## 0.2.72（Agent Review 支持 Magpie 模型）

- **控制台新增「Agent Review 模型」**：可在「官方模型（官方计费）」与「Magpie 模型（本地 review）」之间切换，并为后者全局指定一个 Magpie 模型；保存后引擎自动重启生效。
- **本地 review（引擎 0.2.26）**：桥接引擎本地服务 `StreamBugBotAgenticSSE`，读取 diff 与上下文文件，调用所选 Magpie 模型并返回问题列表；输入按 600K 字符预算裁剪，避免超出模型上下文。
- **多轮工具协议**：支持 read/grep/ls 的 exec 往返与多轮迭代；当前 Cursor 客户端只回心跳、不执行本地工具时，15 秒后降级为直接输出结论（约 30 秒完成），不再多轮空等。
- **边界**：官方模式保持原有行为（官方模型与计费）；Magpie 模式在无工具执行时结论基于 diff 与上下文，深度可能弱于官方 bugbot。
- **引擎**：升级至 0.2.26，五平台重建，`engineAssets` 指向 `v0.2.72`。
- 版本号升至 0.2.72。

## 0.2.71（修复 Agent Review 一直 Reviewing）

- **问题**：使用桥接时点「Agent Review」，界面一直停在 `Reviewing your changes...`（issue #26）。根因是 Cursor 的 bugbot 通过 `BidiAppend` 上传 `StreamBugBotAgenticClientMessage`，引擎按 Run 会话的 `AgentClientMessage` 解码失败后返回 400，配对的下行 SSE 永远等不到 start。
- **修复（引擎 0.2.25）**：无法解码为 `AgentClientMessage` 的 `BidiAppend` 原样转发 Cursor 上游，并把该 `request_id` 标记为 upstream 路由，同一会话后续消息（KV / exec 结果）不再被误判为本地 Run；空载荷或非法编码的请求仍按本地 400 处理。
- **边界**：Agent Review 使用 Cursor 官方模型（默认 `claude-sonnet-5-thinking-high`）与官方计费，Magpie 不参与；没有官方权益的账号会收到上游的明确错误，不再无限等待。
- **引擎**：升级至 0.2.25，五平台重建，`engineAssets` 指向 `v0.2.71`。
- **测试**：引擎新增 `tests/agent_review.rs`（bugbot 载荷转发上游、可解码消息不泄漏上游、bugbot 载荷不能解码为 `AgentClientMessage`）；`cargo clippy -D warnings` 与全量测试通过。
- 版本号升至 0.2.71。

## 0.2.70（一键升级改为后台安装，修复 Release 说明链接）

- **一键升级不再被宿主切换打断**：控制台的升级请求只负责 `git fetch/merge`，随后启动 detached 安装 worker（`control/update-worker.js`）；`setup` 在独立进程里继续执行，不再随 Magpie 插件宿主一起被结束。控制台通过 `GET /api/update/state` 轮询 `update.json` 与 `update.exit`，连接中断时显示「升级进行中」而不是 `Load failed`。
- **跨页面恢复**：升级进行中刷新或重开控制台，会读取状态文件并继续显示进度；完成后自动重载。失败会回显退出码与日志尾行。
- **并发保护**：升级运行期间再次点升级，或执行启动/停止/重启，会收到 409「正在升级，请稍候」；状态文件是跨宿主/跨页面的权威锁。
- **查看 Release 说明**：Magpie WebView 阻止 `target="_blank"`，链接改为调用 `/api/open` 由宿主 OS 打开；服务端只允许打开本仓库的 Release 地址。
- **过渡说明**：从 0.2.69 升到 0.2.70 仍由旧版控制台发起，旧路径仍可能中断；本次建议在终端执行 `bash setup.command`，之后的升级使用新的后台路径。
- **引擎**：不变（0.2.24），`engineAssets` 继续指向 `v0.2.69` 的资产，无需重复上传。
- **测试**：新增更新状态解析（running/done/failed/worker 死亡）与 worker 退出码用例；全量 `node --test` 通过。
- 版本号升至 0.2.70。

## 0.2.69（原生引擎改为按平台下载，仓库不再提交二进制）

- **背景**：五平台引擎二进制此前随仓库提交，每个重建引擎的版本会给仓库增加约 265.8 MiB；历史 bin blob 已占全部历史对象的 99%，插件通过 GitHub 安装时也会检出全部平台二进制。
- **分发改造**：`bin/` 不再入库（`.gitignore` 忽略，本地构建仍输出到该目录）。`integrity.json` 新增 `engineAssets`，按平台记录引擎所在的 Release 与资产名；安装时从 GitHub Release 下载当前平台引擎，用 `platforms[key]` 的 SHA-256 与 `engineVersion` 的 `--version` 双重校验。
- **安装器**：新增 `lib/engine-assets.js`；`verifyPackageFiles()` 先校验源码载荷，`ensureEngine()` 依次尝试 `CURSOR_BRIDGE_ENGINE_ASSET_DIR`、源码 `bin/`、`engine-cache/`、Release 资产；下载优先 curl（代理/重定向/重试），失败回退 fetch；校验通过后原子写入缓存，激活成功后清理旧缓存。下载发生在停止旧服务之前，失败不会中断现有桥接。
- **构建/发布**：四个 `build-native*.sh` 在重建引擎时写入对应平台的 `engineAssets`；新增 `scripts/upload-engine-assets.sh`，创建 Release 后按计划上传资产（支持 `DRY_RUN=1` 干跑），同名资产先删后传。
- **兼容**：引擎版本仍为 0.2.24，协议、数据库、CA 与设置不变；旧版本升级会复用现有 CA 与数据，只需一次约 50–80 MB 的引擎下载。`magpie plugin update` 不执行 setup，升级后仍需点控制台「启动」或重跑 `setup.command`。
- **测试**：安装器测试改为自造小引擎 fixture，不依赖仓库内二进制；新增资产命名/URL、离线目录、下载缓存、哈希不匹配、缓存清理用例；全量 `node --test` 通过。
- 版本号升至 0.2.69。

## 0.2.68（控制台新增「强制重置」兜底启动）

- **背景**：用户反馈从 0.2.37 升级到 0.2.67 后桥接无法启动：控制台显示「后台服务未加载 / 后台监视器未运行 / 原生引擎启动失败」，顶部提示 `invalid settings JSONC`，版本仍停留在 0.2.37。该错误来自 `lib/settings.js` 的 `document()`——Cursor 的 `settings.json` 在升级瞬间不是合法 JSONC（BOM、空文件或语法错误）时抛出；而安装脚本 `activate()` 在 `launchctl bootout` 之后裸调用 `restoreProxy()`，一旦抛错，安装会停在「旧服务已卸载、新 plist 尚未写入」的半途，后台服务自然无法启动。
- **根因修复（安装器容错）**：`activate()` 在停止旧服务后调用 `restoreProxy()` 不再是裸调用——还原失败只输出警告，继续写入新的 plist / unit 并启动；supervisor 启动后会重试还原。控制台「停止」动作同样容错：`settings.json` 损坏时仍记录 stopped 状态，并在输出中提示修复语法。这样普通「启动 / 重启 / 升级」不会再停在「旧服务已停、新服务未装」的半途。
- **新增「强制重置」按钮**：控制台动作栏新增「强制重置」（弹窗二次确认），用于常规「重启」无法恢复的场景：停止后台服务 → 扫描并结束所有来自本桥接 release 目录的残留 supervisor / 原生引擎进程（pid 文件丢失也能清理，且不会误杀 Magpie 宿主或控制服务）→ 将 `status.json`、`effective.json`、`agent-env`、`settings-journal.json`、`supervisor.lock` 备份到 `backups/reset-<时间戳>/` → 尽力还原 Cursor 代理设置（`settings.json` 损坏时只提示、不阻塞启动）→ 删除运行态文件 → 重新执行安装并启动。模型连接（`connection.json`）、可编辑参数（`bridge-settings.json`）、数据库与日志均保留。
- **服务端**：`POST /api/action` 新增 `reset` 动作，复用 `stopBridge`、`restoreProxy` 与 `runSetup`；残留进程扫描在 Windows 上通过 `powershell.exe` / `powershell` / `pwsh` 依次查找（旧版只认 `powershell`），源码目录只匹配本仓库的 `bridge.js supervise`，避免误杀同机其他副本。
- **测试**：新增残留进程匹配、重置备份与代理还原、坏 settings 仍能启动、按钮与确认弹窗绑定四组用例；全量通过。
- 引擎不变（`engineVersion` 0.2.24）。
- 版本号升至 0.2.68。

## 0.2.67（修复 Anthropic 请求格式默认开启最高档思考）

- **现象**：用户在控制台把某个模型的请求格式设为 Anthropic 后，Grok Build（Cursor）的 Agent 会读取大量文件、探索范围明显变大，与「AI Agent 会读好多没用的东西」的反馈一致。
- **根因**：引擎 `catalogue()` 对 Anthropic 类型没有写思考配置，`normalize_model_input` 按桌面应用的历史默认补成 `xhigh`，随后 `configure()` 置 `reasoning.enabled = true`。于是仅切换请求格式，每个请求都会带上 `thinking: {type: "adaptive", display: "summarized"}` 与 `output_config.effort: "xhigh"`；高 effort 会增加探索性工具调用（更多 read / grep）。OpenAI Chat / Responses 没有该默认，因此只在 Anthropic 格式出现。
- **修复（引擎 0.2.24）**：`catalogue()` 对 `endpoint: "anthropic"` 显式写入 `anthropic_thinking_effort: "none"`；`normalize_model_input` 识别 `none` 并归一为未设置；Cursor 请求显式携带的 effort / thinking 仍然优先透传。桌面应用的 `xhigh` 默认保持不变。
- **升级提示**：升级后必须重启桥接（控制台「重启」）以加载新引擎；随后到 Grok Build（Cursor）模型菜单刷新列表，并在新会话中重新选择模型，否则可能出现 `Unknown model ID`。
- **引擎**：五平台重建至 0.2.24（macOS arm64/x64、Windows x64、Linux x64/arm64），`integrity.json` 摘要更新。
- **测试**：引擎新增四组回归用例；插件全量 `node --test` 通过。
- 版本号升至 0.2.67。

## 0.2.66（修复系统代理劫走本机 Magpie 请求导致的 502）

- **现象**：开启系统代理（Clash/mihomo 等）且 `NO_PROXY` 不含 loopback 时，选择任何 Magpie 模型提问必然失败：`llm_calls` 记录 49–63 ms 的 `error / 502`（空响应体），Magpie 的 `usage.jsonl` 没有任何对应记录；`RUST_LOG=debug` 可见 `proxy(...) intercepts 'http://127.0.0.1:3425/'`。
- **根因**：桥接引擎是 Rust 进程，`reqwest` 默认读取系统代理，且没有浏览器的隐式 loopback 例外。supervisor 把 `process.env` 透传给引擎时没有像 Cursor/Grok 启动器那样注入 `NO_PROXY`，发往本机 Magpie 网关（`http://127.0.0.1:3425`）的请求被交给代理，代理转给远端节点后因无法回连用户本机而返回空 body 502。引擎内的 `LOCAL_NO_PROXY` 此前只在自定义代理模式生效，system 模式遗漏。
- **修复**：`spawnEngine` 为引擎子进程显式注入 `NO_PROXY`（`127.0.0.1,localhost,::1`），与 `cursor-agent` 环境钩子、Windows 启动入口的既有做法保持一致；合并而非覆盖用户已有的 `NO_PROXY`，公司内网直连例外不受影响；非 Windows 同时写入小写 `no_proxy`。
- **修复（附带缺陷）**：`http.proxyKerberosServicePrincipal` 不再被写成代理 URL。该键语义是 Kerberos 服务主体名（形如 `HTTP/proxy.example.com`），且本地代理从不返回 `407 + Negotiate`；旧版本 journal 中记录的 URL 会在升级后的第一轮立即恢复为用户原值并从 journal 移除，用户手动改过的值保持不动。
- **修复（附带缺陷）**：`http.noProxy` 不再无条件清空。连接期间保留用户已有例外，只剔除会破坏桥接接管的条目（`*` 与 `*.cursor.sh` / `api2.cursor.sh` / `api3.cursor.sh`）；断开连接后完整恢复。
- **升级提示**：升级插件后必须重启桥接（控制台「重启」，或结束并重新启动后台服务），引擎子进程才会重新读取 `NO_PROXY`；仅重载控制台页面不够。
- **验证**：用 reqwest 0.12（与引擎相同的 `system-proxy` 配置）对本地目标与假代理做对照：未设置 `NO_PROXY` 时请求命中假代理、目标零连接，返回 502；设置 `NO_PROXY=127.0.0.1,localhost,::1` 后直连目标并返回 200。与 Issue 中的 `intercepts` 日志及毫秒级 502 完全对应。
- **测试**：新增 `NO_PROXY` 合并（保留用户条目、大小写去重、不修改输入、Windows 单键）、`http.noProxy` 合并过滤与旧 journal 迁移用例；全量 328 项，305 通过、23 项按平台跳过、0 失败。
- 原生引擎不变（`engineVersion` 0.2.23）。
- 版本号升至 0.2.66。

## 0.2.65（底层引擎改为直接构建 cursor-byok-enhanced）

- **引擎来源**：底层引擎改为直接使用 [kingchen95272025/cursor-byok-enhanced](https://github.com/kingchen95272025/cursor-byok-enhanced)：四个构建脚本固定克隆 `engine-0.2.23`（commit `a6f56a3`）并构建 `cursor-magpie-bridge`，删除 `source.patch` / `source-linux.patch` 与补丁应用步骤。
- **仓库关系**：引擎仓库是独立可用的网关与桌面应用，本插件只是其下游消费者；引擎源码、构建、版本与发布均以该仓库为准。
- **五平台重建**：macOS arm64/x64、Windows x64、Linux x64/arm64 均从 `engine-0.2.23` 标签重建；`integrity.json` 的 `engineVersion` 保持 `0.2.23`，各平台摘要按新二进制更新。
- **CI**：补丁校验改为“固定引擎标签/commit”校验；npm 包不再包含补丁文件。
- 版本号升至 0.2.65。

## 0.2.64（清理改为独立后台进程，忙碌状态跨页面可见）

- **现象一**：数据库清理进行中（大库备份 + 分批删除 + VACUUM 可持续数分钟），在另一个控制台标签页或刷新后的页面点击「重启」，会显示「重启失败：正在执行「数据库清理」，请稍候」，并被当作红色失败处理。互斥本身正确——清理正在停写、删除并压缩同一个数据库，此时放行重启会二次打断流程；问题在于界面无从得知服务端的锁。
- **现象二（更关键）**：清理请求是一个持续数分钟的 HTTP 长请求。控制台宿主一被重载（编辑插件源码、重启 Magpie），长请求即断：页面显示「清理失败：Load failed」，后台清理随宿主退出而中止，数据库保持原大小、桥接停在 stopped。2 GB 级数据库几乎每次清理都会遇到。
- **根因**：清理任务与 Magpie 插件宿主同生命周期，且界面只能从这次请求的响应里拿到结果；宿主退出后既无进度也无结果。
- **修复（独立后台进程）**：清理改为脱离宿主运行——`POST /api/database/cleanup` 立即返回 202 受理，`control/cleanup-worker.js` 在独立进程中依次执行「停止桥接 → 备份 → 分批删除 → VACUUM → 重启桥接」，进度与最终结果原子写入 `data/cleanup-status.json`。刷新页面、切换标签、重启 Magpie 甚至退出 Magpie 都不会中断清理，重新打开控制台即可看到进度或结果。
- **修复（进度与结果）**：控制台轮询 `/api/status` 的 `cleanup` 状态，清理弹窗显示当前阶段（备份 / 删除 / 压缩 / 重启）与已耗时，顶部忙碌条同步；完成后展示释放空间、备份路径与重启结果；进程被强杀时标记中断并解锁，不会永远卡在「正在清理」。
- **修复（请求断连不再误报）**：「清理失败：Load failed」不再作为清理失败的结论；请求受理后连接断开只影响这次 HTTP 连接，后台任务继续，页面恢复后自动接续展示。
- **修复（状态接口）**：服务端锁改为结构化记录（`label` / `startedAt` / `elapsedMs` / `phase`），`/api/status` 返回 `busy` 与 `cleanup`，所有忙碌拒绝统一返回 `{ok:false, code:"busy", busy:{…}}`；清理期间启停、重启、模型保存等入口在任意页面都按服务端状态禁用，误触重启改为「等待」提示并说明完成后会自动重启。
- **修复（提示重复）**：清理完成提示原先只靠 `sessionStorage` 去重，而 Magpie 面板是 `sandbox="allow-scripts"` 的 iframe，存储访问会抛异常，去重键永远存不下，导致状态轮询每 5 秒重复弹出「清理完成」。改为页面内存去重（存储仅作跨刷新兜底），并且只对 10 分钟内的新结果提示；后台自动保留任务（retention）不受影响，无数据时仅空跑一次即退出。
- **修复（清理缓存）**：后台清理结束后控制台自动丢弃 overview 与数据库统计缓存，刷新后看到的是清理后的真实大小。
- **测试**：新增「忙碌状态在 /api/status 可见、并发操作返回结构化 409、结束后锁复位」「清理 worker 受理→进度→结果、停止守卫拒绝清理」与「worker 未留结果即退出时标记中断并解锁」用例；全量 318 项，295 通过、23 项按平台跳过、0 失败。
- **实测**：本机 2.0 GiB 库执行「清空全部 + 备份 + VACUUM」耗时约 3 分 16 秒，库缩至 256 KB、释放约 1.96 GiB，`quick_check` 通过、桥接自动重启；清理期间控制台宿主重载过一次，任务未中断。
- 原生引擎不变（`engineVersion` 0.2.23）。
- 版本号升至 0.2.64。

## 0.2.63（行内保存请求格式修复）

- **修复**：模型卡片的行内「保存」此前只提交显示名，切换「请求格式」后点行内保存不会生效、刷新后回退；现在行内保存同时提交该行的请求格式。
- **提示**：请求格式保存成功后弹出确认框，按步骤说明「到 Grok Build（Cursor）模型菜单刷新列表 → 在新会话中重新选择模型 → 否则会出现 Unknown model ID」；卡片说明明确行内保存的范围。
- 原生引擎不变（`engineVersion` 0.2.23）。
- 版本号升至 0.2.63。

## 0.2.62（按模型指定请求格式）

- **新增（按模型请求格式）**：控制台「模型显示名」卡片每行新增「请求格式」下拉：未设置（保持桥接默认）、OpenAI（chat-completions）、Responses、Anthropic；配置写入 `bridge-settings.json` 的 `modelEndpoints`。只有显式选择才改变该模型的协议，未设置时仍走历史默认的 OpenAI Responses，既有安装行为完全不变。注意：引擎的模型 ID 由请求 URL 参与计算，切换请求格式会重新生成该模型的 ID，保存后需到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型，否则会出现 Unknown model ID。
- **修复（chat-only 供应商 400）**：当 Magpie 侧供应商只支持 chat-completions（如 newapi 的 deepseek / doubao / qwen 系）时，桥接此前把所有 `type: openai` 模型编译成 `/v1/responses`，请求因缺少 `messages` 被后端拒绝；现在为这些模型选择 chat-completions 后，引擎映射到 `/v1/chat/completions`，选择 Anthropic 则映射为 `anthropic` 类型与 `/v1/messages`。
- **一致性**：请求格式与隐藏项纳入模型偏好签名，保存后立即重写 `effective.json`（约 2 秒，不再等目录同步周期）；控制台搜索只匹配模型 ID 与显示名，不再被下拉选项文本干扰；请求格式改动会提示「未保存」。
- **引擎**：`User-Agent` 与 `--version` 统一为二进制实际版本，消除 0.2.21/0.2.22 的版本漂移。
- **测试**：新增请求格式的严格校验、trim/空值删除、仅显式设置才注入 `endpoint` 的用例；全套 316 项通过（293 通过、23 项平台跳过、0 失败）。
- 原生引擎升至 `0.2.23`，五平台重建。
- 版本号升至 0.2.62。

## 0.2.61（适配 Grok Build 3.33.30）

- **实测**：Grok Build（Cursor）3.33.30 实机验证通过。
- **兼容性**：`lib/compatibility.js` 的已验证上限从 3.33.10 提升到 3.33.30（范围标签 `3.28.x–3.33.30`），3.33.11 起的补丁版本不再标记「未验证」；控制台版本比较随门禁自动更新。README、使用教程与推广文同步；顺带修正 README 与使用教程中仍停留在 3.33.4 的旧引用。
- **测试**：兼容性测试的已实测用例加入 3.33.30，范围外用例改为 3.33.31，确保新的上限边界被断言锁定。
- 原生引擎不变（`engineVersion` 0.2.22）。
- 版本号升至 0.2.61。

## 0.2.60（子任务大 MCP 目录降级渲染与完成通知去重顺序修复）

- **修复（issue #21-1 子任务上下文超限）**：子任务请求（`subagent_type_name` 存在）且完整 MCP 目录估算超过 8,000 tokens 时，request-context 改为精简渲染：只输出服务器标识、工具名与 120 字符内的短用途，不输出 `input_schema` / `definition_path`；引导语改为先用 `GetMcpTools(server, toolName)` 取参数再 `CallMcpTool`。根会话与小目录保持原行为；`mcp_meta_tool_options.enabled` 不作为开关，因为客户端并不总设置该字段。
- **修复（旧目录不再进入模型）**：新增 `project_request_context_once`，模型输入投影只保留最新一条 request-context，并按本次渲染模式在内存中替换文本；旧检查点中的完整目录既不进入模型，也不进入压缩摘要与预算，`store` 中的持久化聊天保持原样。
- **修复（issue #21-2 完成通知占名额）**：完成通知的 5 分钟去重改为「受理成功后才记录」，且只对 `TaskFinished` 通知记录（进度通知与真正的完成共用 tool call id，不得占用名额）。结构校验在 handlers 层先行完成，失败不占名额；子编号缺失时从父检查点的 `subagent_runs_by_parent_tool_call_id` 绑定恢复，无法恢复才拒绝；已受理的重复通知在新 transport 上投递 `FinishDuplicate` 正常结束自己的流，handlers 与 runtime 双层拦截，并发重送只处理一次且不截断原请求。
- **测试**：新增精简渲染条件分支、367 工具规模预算、request-context 投影替换、子编号恢复/拒绝、进度通知不占名额、重复通知不产生第二次模型轮等用例；引擎 174 项库测试与全部集成测试通过。
- **验证边界**：以上为单元与协议级测试结论；真实 Grok Build 子任务（367 工具目录）与「先缺子编号失败、再补齐重发」场景仍需实机复测，`mcp_meta_tool_options` 的真实取值也待日志确认。
- 原生引擎升至 `0.2.22`，五平台重建。
- 版本号升至 0.2.60。

## 0.2.59（控制台视觉重做与「最近调用」下线）

- **视觉体系重做（控制台）**：`control/ui.css` 声明层全量重写，原有 295 个选择器零删除（现 332 个）。基础色、派生色、圆角、阴影与间距全部变量化；派生色一律由宿主优先的 `--magpie-*` 推出，Magpie 面板换肤时层次自动跟随。页头卡片化、指标网格、折叠卡、表格、说明气泡（新增尖角）、弹窗（毛玻璃背景）统一到同一套令牌。暗色下主按钮底色压深 38%，宿主注入浅色强调色时白字对比度由 2.98:1 提升到 4.70:1。
- **布局**：控制台不再限制最大宽度，只保留两侧 24px 内边距，在 Magpie 面板里吃满可用宽度（1600px 宽下概览指标由 6 列变为 9 列）。
- **提示形态**：去掉整行色条与左侧粗色条。成功提示改为底部浮起的胶囊，3.6 秒后自动消失（`notice()` 把动画拨回起点，连续两条提示各自完整显示）；警告与错误改为内容宽度的胶囊常驻，语义只用小圆点与描边颜色表达。
- **下线「最近调用」卡片**：控制台不再展示 `llm_calls` 列表，移除 `ui.html` 的卡片、`ui.js` 的 `loadCalls()` 与三个监听。`GET /api/calls` 接口与既有测试保持不变，需要时直接调接口。
- **修复（样式缺口）**：补上脚本在用但样式表缺失的 `.store-row-check`、`.store-size-cell`、`.store-confirm-type`；会话表 8 个固定列在窄面板会顶破卡片，改为容器内横向滚动；`.update-close` 图标按钮不再被通用按钮内边距吃光宽度；`.db-toolbar` 右侧多个按钮不再被均分。
- **端口设置页**：`ui/console.html` 内联样式对齐同一套令牌，id 与脚本不变。
- **测试**：新增 `test/ui-css.test.js` 与 `test/fixtures/ui-css-selectors.json`——基线选择器零删除、脚本与页面用到的类名必须有规则；全量 314 项，291 通过、0 失败、23 项按平台跳过。
- 文档同步：`README.md`、`docs/plugin-usage.md`（删除「最近调用」章节并重新编号）、`docs/promo-article.md`。
- 原生引擎不变（`engineVersion` 0.2.21）。
- 版本号升至 0.2.59。

## 0.2.58（Windows 真机复核后的三项修复）

- **复核**：在 Windows 10（936 代码页）真机复核 review 文档中全部 Windows 相关结论；第三批 P1-13/14/15 与 supervisor 锁双开均通过，P2 项按实测结果处理，详见 `docs/review-2026-12-03.md` 第九节。
- **修复（P2-47 安装锁）**：`installer.lock` 改为单文件 `openSync('wx')` 原子认领，pid 写入已持有的文件；陈旧锁用 rename 原子认领并复核 pid；释放前校验归属。修复前 Windows 30 轮 × 6 并发复测有 27 轮双持有，修复后 30/30 仅一个持有者。
- **修复（P2-22 Windows 快捷方式）**：应用更新重写官方快捷方式后再次接管时，刷新备份与 `originalArgs`/`original` 记录；卸载恢复更新后的官方命令行，不再丢失更新新增参数。
- **修复（P2-45 Windows 卸载）**：卸载时检测删除失败的登录自启文件并明确告警，提示下次登录可能再次启动桥接；不再静默报告已卸载。
- **测试**：新增 installer 锁单文件/归属、Windows 卸载残留检测、快捷方式应用更新后接管回归；Windows 真机全量 312 项，260 通过、0 失败、52 跳过；需 sqlite3 的用例另用 Bun 垫片跑通（312 项 / 297 通过 / 15 跳过 / 0 失败），Bun 专属 2 项在真实 Bun 下通过。
- 原生引擎不变（`engineVersion` 0.2.21）。
- 版本号升至 0.2.58。

## 0.2.57（修复后台子代理完成后主会话无法结束）

- **现象**（issue #20，0.2.54，macOS）：后台子代理（Multitask / backgroundTerminal）结束后，主会话仍停在运行态（Stop 按钮不消失），回合无法正常结束；客户端对同一条完成通知反复上报。
- **根因一（机制冲突，0.2.8 引入）**：桥接登记后台子代理后不再发送 `turn_ended`，并把父 transport 的续接窗口延长到 15 分钟，等待自己推送唤醒；Grok Build 的完成通知实际由客户端自行派发（一条不带 parent header 的全新 Run），且不接受服务端推送的 run（推送后约 0.6 秒被 cancel）。两套唤醒机制互斥，父回合永远等不到结束。
- **根因二（路由缺陷，0.2.45 引入）**：客户端派发的完成通知四个 `x-parent-*` 头全无、tool call id 只在请求体里；`parent_headers()` 把「无 parent request id、有 tool call id」判为残缺，返回 200 空响应静默丢弃。客户端等不到 run 流，按同一 tool call id 重复上报（实测 5 次 / 5 分钟）。
- **修复（回合结束正常化）**：有后台子代理时也发送 `turn_ended`，父 transport 恢复 2 秒空闲释放，不再挂 15 分钟；服务端主动唤醒保留为兜底，父 transport 已关闭时自然跳过。
- **修复（完成通知路由）**：没有父 request header 的 completion 不再丢弃，作为客户端派发的普通 Run 在当前 transport 上执行（上游 `prepare` 原生支持该 action，按 `conversation_id` 续接原会话）。
- **修复（幂等去重）**：同一 `conversation_id` + `tool_call_id` 的完成通知 5 分钟内只受理一次，重试不再触发第二次模型调用。
- 原生引擎升至 `0.2.21`，五平台全部重建（darwin-arm64 / darwin-x64 / win32-x64 / linux-x64 / linux-arm64），`integrity.json` 的分平台版本 pin 已全部清除。
- 全量 JS 测试 309 项，288 通过、21 项按平台跳过（与 0.2.56 基线一致；完成通知路由在引擎侧，需实机子代理场景验证）。
- 版本号升至 0.2.57。

## 0.2.56（第三批：平台兼容、数据层性能与安全加固）

- **修复（macOS）**：Agents Window 健康检查不再把 `pgrep -fl` 的 argv 当作环境变量，改以 lsof 连接证据判断；`lsof` 补上 `-a`，避免把全系统 ESTABLISHED 连接当成 daemon 的桥接证据。macOS 上不再误报「代理未注入」，无证据时显示「连接未验证」；Linux 仍以 /proc 环境为准，可读且无代理时保留「daemon 未走代理」提示。
- **修复（Orca/Linux）**：Orca 进程探测按平台区分，Linux 匹配上游真实的 `orca-ide` 可执行名（避开 GNOME 屏幕阅读器 orca），并给所有进程探测加 2 秒超时。
- **修复（grok）**：剥离托管块时只处理块区间与边界换行，块外内容逐字节保留（含多行字符串内的行尾空格与连续空行）；CRLF 文件不再残留裸 `\r`；BEGIN 无 END 时不再谎报「已还原」。
- **修复（数据层）**：无 sqlite3 的 Bun 环境把 SQL 移到一次性子进程执行，统计/清理不再阻塞 Magpie 事件循环；手动清理改为 LIMIT 分批 + 独立事务，自引用表按 id 倒序删除（12k 检查点从约 47s 降至约 5s）；清理结束后补清历史孤儿子行；worker/CLI 返回非法 JSON 时明确失败，不再当作「0 行删除」成功。
- **修复（安装）**：Windows ARM64 按实际运行的 win32-x64 引擎校验摘要；VBS 启动器改为 UTF-16LE + BOM，中文用户名路径不再乱码；Windows 升级失败恢复旧 release 自启并尝试拉起旧 supervisor；Linux 升级在分离进程成功后按升级前 is-enabled 状态恢复自启，失败才禁用单元。
- **修复（控制面板）**：Grok CLI / Cursor CLI 状态探测结果加短 TTL 缓存，面板轮询不再每次同步执行 pgrep/ps/lsof；日志脱敏覆盖 `x-api-key`、`gateway_key`、`x-auth-token`、`accesstoken`、`Authorization: Basic`，并修复新规则吞掉 URL 查询串后续敏感参数的问题；`api: v2`、`apiBaseUrl`、`token_count` 等普通标识不再误伤。
- **行为变更（数据库清理）**：手动清理从单事务改为分批事务。大库清理耗时更长但可中断、不再整单回滚；删除计数按批汇总；历史遗留的孤儿子行会在收尾时清理。API 响应结构不变。
- **测试**：新增 42 项（平台探测、TOML 往返、分批清理与 12k 检查点、Bun worker、VBS 编码、升级回滚、脱敏），全量 309 项，288 通过、21 项按平台跳过。
- 原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.56。

## 0.2.55（第二批：稳定性与原子写入）

- **修复**：settings.json 或 journal 持久损坏时，`applyProxy` 与 `stop()` 双双抛错不再让 supervisor 每 2 秒启动/终止引擎：先进入 paused 再尝试恢复；引擎启动阶段的同类失败一并覆盖。
- **修复**：自动清理回调记录失败时若 `retention.json` 不可写，不再产生未处理的 Promise rejection；失败只记录日志，清理调度继续，`pruning` 必定复位。
- **修复**：`supervisor.lock` 的陈旧锁回收改为 rename 原子认领 + 目录身份校验，消除两个 supervisor 并发双持有；锁所有者无法验证（ps/PowerShell 瞬时失败）时拒绝回收，而不是误杀活实例。
- **修复**：`installEntry` 改为「先写临时包装器 → 再换名」的原子序列，任一步失败回滚；entry 缺失而官方备份存在时自愈恢复；备份缺失时移除包装器，避免 `exec cursor-agent` 自循环。
- **修复**：rc 文件改为原子写并保留原权限与符号链接；目录只读而文件可写时回退原地写；内容未变不重写（setup 不再每次触碰 `.zshrc`）。
- **修复**：`atomic()` 默认保持 0600 且不跟随符号链接——含 Magpie 密钥的 `~/.grok/config.toml` 不会被放宽权限，也不会因符号链接把密钥写进 dotfiles 仓库；rc 写入显式启用跟链与保留权限。
- **修复**：数据库清理在后台未能完全停止时不再触碰数据库，返回 409 与失败详情，并尝试恢复后台；`/api/action` 的停止/重启按真实结果更新状态，不再谎报成功。
- **修复**：请求体超限与非法 JSON 现在返回 413/400（此前统一 500）；`/api/settings` 上限放宽到 256KB，支持完整模型列表保存。
- **行为变更（API）**：`/api/database/cleanup` 现在要求 `confirm: true`，缺失时返回 400；后台停止不完整时返回 409 且不执行清理。
- **性能**：网关故障告警不再包含滚动秒数，故障期间 status.json / agent-env / grok 配置只在故障开始时写一次；agent-env 内容相同跳过写入。
- **测试**：新增 30 项（锁并发、暂停语义、原子写/权限/符号链接、清理 409、413/400、confirm），全量 267 项，248 通过、19 项按平台跳过。
- 原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.55。

## 0.2.54（修复 P0：连接期间的用户设置不再丢失、rc 标记块损坏不再误删内容）

- **修复（P0）**：连接期间在 Grok Build（Cursor）中修改的无关设置（如 `editor.fontSize`）不再于停止/断开/升级时被整体回滚。根因是设置 journal 的全文快照在外部编辑后仍指向首次接管前的文本，恢复快路径会把它整份写回；现在只要磁盘文本偏离上次桥接写入，就先按 journal 记录反做托管键、重建撤销快照，再进入本轮写入。引擎重启换端口时的同类窗口与旧版本遗留 journal 的升级窗口一并覆盖；恢复快路径新增一致性守卫，快照与当前文件不符时退回逐键恢复。
- **修复（P0）**：rc 文件（`.zshrc`/`.bashrc`）中的桥接标记块损坏（BEGIN/END 缺失、重复或顺序颠倒）时，安装/移除不再追加第二个块或删除夹在中间的用户内容，而是零写入并返回 `corrupt`。标记识别改为按行精确匹配，支持 CRLF/BOM，块外内容逐字节保留；控制台三条接管路由返回 400 与可操作提示，setup 与 supervisor 启动路径也会明确记录，不再谎报成功。
- **测试**：新增 14 项回归用例（settings 4 项：同端口编辑、端口变化、托管值重排、旧 journal 升级；cursor-agent 9 项：孤立/重复/倒序标记、状态语义、块外空行、引用标记注释、注释掉的旧块、CRLF/BOM、env hook；控制服务 1 项：corrupt 返回 400）。全量 237 项，218 通过、19 项按平台跳过。
- **文档**：全量复核报告 `docs/review-2026-12-03.md` 入库，记录 P0×2、P1×15、P2 清单、运行时实测数据与三批修复计划。
- 原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.54。

## 0.2.53（控制台卡片标题加深）

- **界面**：控制台所有卡片与折叠面板标题（可编辑参数、Grok CLI 接管、Cursor CLI 接管、模型显示名、数据库管理、Grok Build（Cursor）存储、最近调用、日志与诊断、快捷入口等）由灰色 `muted` 改为正文前景色 `fg`：浅色主题下为深黑 `#1c1c1e`，深色主题下自动取近白 `#f4f4f5`，两个主题都保持对比。仅调整标题本身，副标题（`.hint`）与折叠箭头仍为灰色，信息层级不变。
- 原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.53。

## 0.2.52（新增 Grok CLI 接管、Cursor CLI 改名与操作区整理）

- **新增「Grok CLI 接管」卡片**：接管 `grok` 命令，让 Grok Build TUI 的模型菜单直接使用 Magpie 模型。实现方式与 Cursor CLI 不同：实测 Grok 2.0.9 会过滤桥接注入的 BYOK 模型（直连与经代理的 `grok models` 输出完全一致，只有 `grok-4.7`），因此改为在 `~/.grok/config.toml` 写入带标记的 `[model."magpie-*"]` 自定义模型块，`base_url` 指向 Magpie 网关、`api_backend = "chat_completions"`。7 个 Magpie 模型全部出现在菜单，`grok -p -m magpie-group-opus` 对话、工具调用与 stream-json 均已实测通过。
- **可逆与自愈**：标记块之外的用户配置（`[cli]`、自定义模型等）不被改动；块内使用稳定 slug（`group/opus` → `magpie-group-opus`）并检测同名表冲突，拒绝写入而不是制造重复表。桥接连上时由 supervisor 自动写入并随模型目录更新，断开时自动移除、恢复官方菜单；setup 首次安装即注入，卸载会移除该块。
- **意图持久化**：`bridge-settings.json` 新增 `grokTakeover`（默认 `on`）。在控制台关闭接管后，即使后台重启、Magpie 重连或状态抖动，supervisor 也不会把模型块重新写回；重新开启后自动恢复。控制台开关与卡片状态均以保存的意图为准，与 Orca 接管的处理方式一致。
- **菜单与 IDE 一致**：「模型显示名」保存的显示名、排序与隐藏列表会同步写入 grok 的模型块（隐藏模型从块内移除，当前选中模型始终保留），与 Cursor 侧共用同一份偏好。
- **官方模型共存边界**：Grok 2.0.9 在存在自定义模型时不再请求官方模型目录，菜单无法同时显示 `grok-4.7` 与 Magpie 模型（实测：带 `[models] default = "grok-4.7"` 时只显示官方模型，指向 Magpie 模型时只显示自定义模型）。接管期间 `grok-4.7` 仍可用 `grok -m grok-4.7` 或 `/model grok-4.7` 选择，面板与卡片均明确标注。Cursor CLI 侧不受影响：设置区「显示 Grok Build 官方模型」开启后，`cursor-agent` 与 IDE 共用同一份「官方 + Magpie」合并目录。
- **改名与布局**：原「Grok Build CLI 接管」卡片更名为「Cursor CLI 接管」（`cursor-agent` 命令），副标题改为「环境变量代理接管」；设置区「接管与集成」保持单行四项，顺序为「显示 Grok Build 官方模型 → 接管 Cursor CLI → 接管 Grok CLI → 接管 Orca 聊天」。「接管 Cursor CLI」升级为三态：关闭 / 仅 Magpie 模型 / 官方 + Magpie 共存，选第三项时自动同时开启官方模型目录合并（引擎重启一次），一处选择覆盖 Cursor CLI 的共存配置；Grok 下拉保持两态，并在提示与卡片中标注 2.0.9 不支持菜单共存。Orca 的 Grok 聊天读取同一份 `config.toml`，随配置自动生效，无需额外接管。
- **按钮样式修复**：两侧卡片操作按「CLI / Agents Window / Orca」分组，组内按钮 `white-space: nowrap`、整组允许换行，长中文按钮不再折成两行；工具栏按钮同样禁止折行。
- **卡片风格统一**：两张接管卡片改为与「可编辑参数」一致的分组布局——「运行状态」只读值 +「操作」按钮分组，全部说明文字移入 `?` 悬浮/点击提示，删除卡片内长段落、命令预览与重复提示。Grok 卡片保留 4 项关键状态（版本、接管状态、默认模型、配置文件），Cursor 卡片保留 8 项（版本、代理端口、包装器、直接接管、官方模型、官方入口、Agents Window、Orca）。状态值按正常/警告着色，重点回到操作按钮。
- **修复状态误报**：Grok 接管状态此前按连接目录总数判断是否过期，用户在「模型显示名」中隐藏模型后会一直显示「模型目录待同步」。现在按显示偏好过滤后的目录计算期望数量，块内容与期望一致时即视为已同步；setup 首次注入与后台同步使用同一份偏好。
- **界面细节**：控制台展示的所有绝对路径统一折叠为 `~`（配置、包装器、rc 文件、数据库、日志与诊断包），不再暴露账户目录；Cursor 操作区的主操作保留实心按钮，次要操作使用白底淡边框按钮并加大行距，置灰时仍保留按钮轮廓（不再像灰色文字）；底部平台说明移入标题旁的 `?` 提示，页面不再以长段落收尾。
- **版本门禁**：Grok Build（Cursor）3.33.10 已实测，控制台不再标记「未验证」。
- **测试**：新增 11 项 `lib/grok-cli.js` 测试（GROK_HOME 路径、slug 去重、TOML 转义、块解析/剥离、幂等安装、用户内容保留、冲突拒绝、状态与过期检测、断开还原、未安装跳过）；全量 219 项，200 通过、19 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.52。

## 0.2.51（Windows 支持 Agents Window 代理注入与诊断）

- **现象**（issue #19，Windows）：Grok Build 的 Agents Window 选择 Magpie 模型后报 `Model Not Available / Unknown model ID: <hash>`，同一安装的 IDE 窗口正常；控制台「Agents Window」在 Windows 上一直显示「当前平台不支持」。
- **根因**：VS Code / Grok Build 在 Windows 不解析登录 shell 环境（日志中的 `resolveShellEnv(): skipped (Windows)`），POSIX rc 钩子永远不会执行；Agents Window 的 `grok-agents` daemon 只继承父进程环境，Windows 上 `--environment-file` 又明确不受支持；主进程的 `http.proxy` 仅覆盖主进程。三者叠加后 daemon 始终直连上游，模型哈希不被识别。
- **修复（进程级启动入口）**：Windows 上把当前用户「开始」菜单中的 Grok Build 快捷方式接管为 `wscript.exe` + 隐藏启动器（原快捷方式先备份为 `.cursor-bridge.bak`）。启动器每次启动时以 UTF-8 读取桥接维护的 `agent-env.cmd`，只把 `HTTPS_PROXY` / `HTTP_PROXY` / `NODE_EXTRA_CA_CERTS` / `NODE_USE_ENV_PROXY` / `NO_PROXY` 写入自身进程环境后启动 Cursor.exe；存在代理时强制 `NODE_USE_ENV_PROXY=1`，并把 `127.0.0.1,localhost,::1` 补进 `NO_PROXY`。原快捷方式的命令行参数会原样转发。没有可接管的每用户快捷方式时，创建一个明确命名的「Grok Build (Magpie Bridge)」兜底入口。不改系统代理、不改全局用户环境、不需要管理员权限、不改官方二进制。
- **修复（Windows 诊断）**：控制台改为读取真实 `grok-agents` daemon（pid 文件 + WMI 命令行）、按 PID 统计 TCP 连接（代理端口与 443 分类）、读取 Windows 版 Statsig 缓存（workbench 的 `~/.cursor/statsig-cache.json`，兼容 `~/.grok/build-desktop/cloud-blobs`、`~/.molten-glass/cloud-blobs` 与托管模式 `MOLTEN_GLASS_DAEMON_DIR/build-desktop`）。健康状态分为 `未安装启动入口` / `等待 Agents Window` / `local-loop 未关闭` / `local-loop 缓存待重启` / 连接未验证 / 已生效；「修复 local-loop」在 Windows 上同样可用。实机（Grok Build 3.32.25）确认存在两种形态：Beta 模式会单独启动 `node.exe ... daemon.cjs --process-title grok-agents`，Default 模式由应用自身的 Node 服务托管 agent host；诊断优先读取独立 daemon，没有 daemon 进程时回退为统计 Grok Build 自身进程到桥接端口的 TCP 连接，观测到连接同样判定「已生效」。
- **修复（自愈与卸载）**：supervisor 每次启动幂等检查并修复启动入口（应用升级覆盖快捷方式后自动重建）；控制台提供「安装/修复 Windows 启动入口」与「恢复 Windows 官方入口」。卸载按清单恢复备份、删除桥接创建的入口和启动器；若 PowerShell 枚举失败则保留现状并在 setup 输出中说明，绝不盲删。
- **边界**：只接管每用户「开始」菜单入口；任务栏固定项、桌面快捷方式与所有用户（ProgramData）入口不会被改写（检测到会提示）。安全软件拦截 VBS/PowerShell 时入口不可用，setup 会报告原因。首次使用需从「开始」菜单启动 Grok Build；从任务栏固定项或旧快捷方式启动仍不会注入。
- 新增 14 项测试（Windows 启动器文本/编码/参数透传、快捷方式接管与恢复、等价路径/8.3 短路径下的快捷方式恢复、兜底入口与修复状态、真实 cscript 环境注入、Program Files 安装目录发现）；全量 208 项，Windows 上 172 通过、36 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.51。

## 0.2.50（修复 Windows 切换系统代理导致后台桥接停止）

- **现象**（issue #18，Windows）：切换 Clash 的「系统代理」开关后桥接自动停止；控制台显示「后台监视器未运行」「后台服务 stopped」，需要手动再点「启动」。0.2.49 修复了启动链路后「启动失败」不再出现，但切换代理仍会结束桥接。
- **根因**：Magpie 会监测系统代理，代理变化时更换自己的插件宿主进程（`%LOCALAPPDATA%\magpie\logs\app.log` 中的 `the proxy moved … a new host takes over`）。Windows 控制台的「启动」由插件宿主执行 setup，supervisor 作为插件宿主的子进程被派生；Magpie 更换宿主时 Windows 会结束旧宿主的整棵进程树，supervisor 与原生引擎随之退出。macOS 的 supervisor 归 launchd 管理，不在插件宿主进程树内，因此不受影响（这正是 macOS 已修复而 Windows 仍复现的平台差异）。
- **修复**：Windows 的启动/重启改为先注册按需计划任务（`local.magpie.cursor-bridge.supervise.<用户名>`），再用 `schtasks /Run` 拉起 supervisor。计划任务由 Task Scheduler 服务托管，不属于 Magpie 插件宿主的进程树，代理切换导致宿主更换时桥接继续运行。任务动作经隐藏窗口的 WScript 启动器执行（无控制台窗口），启动器等待 supervisor 退出，任务生命周期与后台保持一致；`MultipleInstancesPolicy=IgnoreNew` 防止重复实例，`ExecutionTimeLimit=PT0S` 避开默认 72 小时限制。
- **回退**：计划任务不可用（安全软件、组策略、任务名冲突）时仍按原方式直接启动，并在 setup 输出中说明原因；登录自启动不变，仍是启动文件夹 VBS（被拦截时回退 `HKCU` Run）。卸载会删除计划任务与启动脚本。
- **升级提示**：已有安装需要重新运行一次 setup，或在控制台点一次「启动」，新启动链路才会生效。
- 新增 3 项测试（计划任务优先启动、计划任务不可用时回退、任务 XML 与隐藏启动器、注册/卸载清理），全量 191 项，178 通过、13 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.50。

## 0.2.49（修复代理切换后后台桥接无法启动）

- **现象**（issue #18）：切换 Clash 代理开关后后台桥接停止；控制台显示「后台监视器未运行」「后台服务 stopped」，手动「启动」报「命令退出码 1」，需要反复操作才能恢复。
- **根因一（安装锁残留）**：`install.js` 的 `installer.lock` 只记录目录存在与否，不记录持有者。setup 在控制台重载或进程被强杀时无法清理，之后每次启动都直接报「另一个安装程序正在运行」，只有手动删除目录才能恢复。现在锁内记录 pid，持有者已退出时自动接管；`finally` 清理也不再因锁已被移除而抛错。
- **根因二（launchd 半加载状态）**：`launchctl bootstrap` 对「仍注册但没有进程」的 job 一律返回 5（Input/output error）。此前重试 5 次后抛「macOS 未能启动后台桥接」，正好对应退出码 1。现在 bootstrap 失败后检测 job 是否仍注册，注册则用 `launchctl kickstart -k` 拉起；`stopJob` 也不再死等 job 注销（此前会等满 20 秒并报「旧桥接尚未停止」），只要 launchd 与本地都没有存活进程就继续。
- **根因三（启动结果不可见）**：macOS 的 bootstrap 只检查 launchctl 返回码，supervisor 启动后立即退出也会被当作成功。现在与 Windows/Linux 一致，等待 `supervisor.lock` 中的进程存活，超时错误附带 `supervisor-error.log` 最后一条记录。
- **韧性**：supervisor 启动时读到半写或损坏的 Cursor `settings.json` 不再直接退出（此前 launchd 会反复拉起同一失败，控制台表现为「后台监视器未运行」且状态卡在 connected）；退出路径的 `stop()` 失败也不再阻止写入 `stopped` 状态。
- **诊断**：`applyProxy` 的外部改动错误现在带上具体键名、期望值与实际值，Clash 等程序改写了哪一项设置可以直接从控制台输出确认。
- 新增 6 项测试（残留安装锁接管、已注册 job 的 kickstart 兜底、无 pid 注册快速返回、损坏 settings 启动不崩溃、退出路径容错、错误信息含键名）；全量 188 项，178 通过、10 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.49。

## 0.2.48（检查更新强制刷新、结果弹窗化与一键升级）

- **背景**：发版后 Magpie 插件中心仍显示旧版本，用户需要确认控制台自身的更新状态，但旧版「检查更新」会命中服务端 10 分钟内存缓存，且新版本提示走顶部信息条，升级还需复制命令到终端执行。
- **强制刷新**：点击「检查更新」调用 `/api/update?force=1`，绕过 10 分钟缓存实时查询 GitHub；10 秒内重复点击复用上一次强制结果，避免未鉴权 GitHub API（60 次/小时/IP）被连点耗尽。
- **限流回退**：GitHub API 返回 403/429 或不可用时，自动改用 `github.com/.../releases/latest` 的网页重定向提取版本号，不消耗 API 配额；失败时在弹窗中直接显示原因。
- **结果弹窗化**：已是最新、发现新版本、检查失败三种结果统一用弹窗展示，移除顶部信息条与按钮旁的「上次检查时间」。弹窗采用版本对比块（当前版本 → 最新版本）、发布日期、右上角关闭；发现新版本时主按钮为「立即升级并重启」，升级后自动运行 setup 重启桥接后台；「已是最新」只显示当前版本与关闭按钮。
- **一键升级**：移除「复制升级命令」；源码安装且 origin 匹配即可一键升级，不再要求工作区干净。`git merge --ff-only` 在本地改动与更新冲突时拒绝合并并回报原因，不会覆盖未提交改动。
- **版本口径**：更新比对只看当前运行实例的 `installation.version` 与 GitHub Release `latest`，不读取、不展示 Magpie 插件市场索引版本；插件中心索引滞后由上游 `tagged.yml` 定期重建自愈。
- 新增 2 项测试（强制刷新绕过缓存与 10 秒防连点、API 限流回退到 Release 重定向）并扩充弹窗静态断言；全量 181 项，171 通过、10 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.48。

## 0.2.47（修复升级后 Agents Window 注入未生效与运行态不可见）

- **现象**：0.2.46 发布后仍有用户报告 Beta Agents Window 选择 Magpie 模型时报 `Model Not Available / Unknown model ID: <hash>`（issue #15）。`<hash>` 与桥接目录中的 16 位模型哈希同构，说明模型目录下发成功，但请求没有经过桥接，直达上游后不被识别。
- **根因（升级路径）**：`magpie plugin update` 只替换插件文件，不会执行 `setup.command`；0.2.46 新增的 Agents Window shell 钩子只在 setup 或控制台「接管 Grok Build CLI」时安装。只升级插件的用户因此拿不到钩子，后台也可能仍是旧引擎/旧进程，`grok-agents` 继续直连上游。真机只有 3.33.4 验证过；3.32.24 Beta 的旧 Statsig 缓存为 `true` 时是否会自行收敛，也依赖重启时序。
- **修复（升级自愈）**：supervisor 每次启动都幂等确保 Agents Window 钩子存在；钩子内容相同则不重写 rc 文件，失败只记日志，不影响桥接启动。控制台新增独立的「重新注入 Agents Window 环境」按钮，与 CLI 接管开关彻底解耦，不再需要为了补钩子去开关 CLI 接管。
- **修复（运行态可见）**：控制台「Agents Window」不再只显示「已启用/未启用」，而是读取真实 `grok-agents` 进程：是否运行、启动参数是否含 `--local-loop`、环境是否含桥接 `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS` / `NODE_USE_ENV_PROXY`、已建立的连接是否经过代理，以及 Statsig 缓存中 `agent_host_local_loop`（字面名或十进制哈希键，兼容布尔与 `{value:false}` 两种存法）的值。状态分为 `未注入` / `等待 Agents Window` / `daemon 未走代理` / `local-loop 未关闭` / `已生效`；若长期只有直连、没有桥接连接，显示提示而不判为故障（只有 Cursor API 域名经 MITM，其他 443 直连属正常）。
- **修复（旧缓存兜底）**：当诊断确认 `local-loop` 仍为 `true` 时，可点「修复 local-loop」显式写入 `<daemon-dir>/cloud-blobs/feature-flag-overrides.json`；只合并 `agent_host_local_loop=false`，保留用户已有的其他覆盖，原文件备份为 `.cursor-bridge.bak`，卸载时自动恢复或移除桥接创建的文件。不会静默修改 Grok Build 数据目录。
- **边界**：运行态诊断支持 macOS / Linux（macOS 通过 `pgrep -l` 读取进程参数区，Linux 读取 `/proc/<pid>/environ`）；Windows 与 fish 仍不支持 Agents Window 注入，控制台明确显示「当前平台不支持」。修复后仍需**完全退出（Cmd+Q）并重开 Grok Build**，仅重载窗口不会重建 daemon 环境。
- 新增 7 项测试（钩子幂等不重写、Statsig 双键解析、daemon 参数/环境解析、健康状态分级、覆盖文件合并/备份/恢复）；全量 177 项，167 通过、10 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.47。

## 0.2.46（修复 Agents Window 无法使用桥接模型）

- **现象**：Grok Build 3.33 的 Agents Window（Molten）选择 Magpie 模型后报 `Model Not Available / Unknown model ID: <hash>`；同一账号的 IDE Window 正常（issue #13）。
- **根因一（代理环境）**：Agents Window 的模型回合由独立 `grok-agents` 守护进程执行，它不读 IDE 的 `settings.json`，也不认 `MOLTEN_GLASS_PROXY_ROUTES`。桥接此前只把 `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS` 写进 `agent-env` 供 CLI 包装器使用，Grok Build 主进程、引擎与 daemon 都拿不到，请求直连上游。
- **根因二（Statsig 哈希）**：Cursor 客户端（workbench `Hashing.js` 与 Molten `soo`）把 gate 名哈希成 `hash*31+charCode` 的**十进制**字符串；桥接自 0.2.8 起使用 `5381*33^c` + base36，`set_gate` 写入的键永远查不到。workbench 先查字面名、再查哈希键，所以 IDE 一直正常；Molten 只查哈希键，`agent_host_local_loop` 保持上游的 `true`，daemon 带 `--local-loop` 走桥接未实现的 `RunInference`，上游因此不认 Magpie 模型哈希。
- **修复**：
  - 引擎 `djb2` 改为 `h*31+c` 十进制并删除 base36；单测改用客户端真实值；`log_gates` 记录 `hash_used`，便于后续版本对比。
  - `agent-env` 增加 `NODE_USE_ENV_PROXY=1`；setup 新增独立受管块 `# >>> cursor-bridge agents-window >>>`，仅在 `VSCODE_RESOLVING_ENVIRONMENT=1` 时 source `agent-env` 并补 `NO_PROXY` 回环；与「Grok Build CLI 接管」开关解耦，卸载时一并移除。仅支持 POSIX shell，fish 与 Windows 暂不支持。
- **验证**：
  - **修复前**（0.2.45 + 手工绕过）：daemon 启动参数无 `--local-loop`，日志 `https through the proxy HTTPS_PROXY names`，`lsof` 连到 `127.0.0.1:58160`，桥接收到 `BidiAppend` 并把模型路由到 BYOK，界面回复 `OK`；但 Statsig 保存值仍为 `agent_host_local_loop=true`，证明旧哈希未覆盖成功，真正生效的是 gate 覆盖文件。
  - **修复后**（0.2.46，移除覆盖文件）：桥接日志显示 `hash_used="djb2"` 且 gate 键为十进制（`119294905`、`1967931573` 等）；Statsig 保存值变为 `false`；daemon 启动参数无 `--local-loop`；再次发送消息，daemon 选择 `runtime:"connect"`，`BidiAppend` → BYOK → `Run ended outcome=Completed`，界面回复 `OK`。
  - 升级后的第一次重启可能先拉起一次 local-loop daemon（旧缓存为 `true`），引擎在首次 Statsig 同步后自动重启 daemon 收敛；后续启动直接使用 `false`。
- **平台**：darwin-arm64、darwin-x64、win32-x64 引擎升至 `0.2.20`；Linux 本次跳过，按 `platformEngineVersions` 保持 `0.2.16`，后续单独构建。
- 版本号升至 0.2.46；全量 170 项测试，160 通过、10 项按平台跳过。

## 0.2.45（修复 Grok Build 3.33 子代理完成通知被拒导致 Stopped with error）

- **现象**：Grok Build 3.33.4 的 Multitask 子代理完成后，界面偶发显示「Stopped with error」，并约每 90 秒重试一次完成上报；桥接日志同时出现 `400 Cursor subagent request must include both parent headers`。子代理本身正常完成（`Run ended outcome=Completed`），父代理也收到了工具结果，出错的是完成通知回传。
- **根因一**：3.33 的 `background_task_completion` 请求只带 `x-parent-request-id` / `x-root-parent-request-id`，不带 `x-parent-agent-tool-call-id`；父工具调用 id 实际在请求体 `BackgroundTaskCompletion.tool_call_id` 里。上游要求两个 header 同时存在，只带一个就 400。
- **根因二**：完成通知被受理后，客户端在同一 `request_id` 上继续发送的 append（心跳、exec 结果等）不再重复携带任何 parent header；这些请求同样被 400，导致整个唤醒 run 失败并触发客户端重试。
- 修复：recognized completion 从请求体补全父 tool call id；已绑定 parent 的 transport 对后续 append 跳过 header 校验并复用原 parent；无法确定父 transport 的 completion 返回 200 确认（父代理早已通过工具结果拿到输出），不再让客户端把 composer 收敛为 aborted/error。
- 诊断：parent header 不完整时记录四个 header 的存在性与 completion body 的 tool call id，便于后续版本差异排查。
- 验证：合成探针在同一 `request_id` 上先后发送「缺 tool_call_id 的 completion」与「无 parent header 的后续 append」，两次均返回 200；日志确认补全与复用路径生效。
- 平台：darwin-arm64、darwin-x64、win32-x64 引擎升至 `0.2.19`。Linux 引擎本次未重建，保持 `0.2.16`；`integrity.json` 新增 `platformEngineVersions` 分平台版本 pin，重建任一平台时构建脚本会自动清除对应旧 pin。
- 兼容性：实测上限从 3.32.24 提升到 3.33.4（本次在 Grok Build 3.33.4 上完成子代理、对话与工具调用实测），控制台、README、使用教程与推广文同步更新。
- 版本号升至 0.2.45；全量 168 项测试，158 通过、10 项按平台跳过。

## 0.2.44（Agent 显示名同步为 Grok Build（Cursor）· Magpie Bridge）

- Magpie → Agents 的插件行显示名从「Cursor · Magpie Bridge」改为「Grok Build（Cursor）· Magpie Bridge」，与 0.2.43 的品牌文案保持一致；插件 id `cursor-bridge`、配置目录与 `connection.json` 不变，已有连接无需重新配置。
- 控制台页面归属判断同时匹配新旧名称：升级瞬间若 Magpie 仍缓存旧清单，从本插件行打开入口也不会被误判为「其他 Agent 行」。
- README、使用教程、推广文与安装输出中的 Agent 行名称同步更新。
- 版本号升至 0.2.44；原生引擎不变（`engineVersion` 仍为 0.2.16）。
- 全量 168 项测试，158 通过、10 项按平台跳过。

## 0.2.43（Grok Build 品牌更名与实测范围更新）

- **品牌更名**：Cursor 已更名为 Grok Build。所有用户可见文案统一改称 Grok Build，关键位置保留「Grok Build（Cursor）」双说明：README 标题与首段、控制台页面标题、兼容性提示、安装与卸载输出、supervisor 暂停原因、诊断提示、插件 notice、npm 描述与 Magpie 插件页标题；`docs/plugin-usage.md`、`docs/promo-article.md`、`docs/cursor-agent-takeover.md` 同步更新。
- **技术标识保持不变**：包名与仓库名 `magpie-agent-cursor-bridge`、插件 id `cursor-bridge`、配置目录 `~/.config/magpie-cursor-bridge`、`Cursor.app` 安装路径与 `Cursor/User` 用户目录、`cursor-agent` / `cursor-agent-bridge`、`state.vscdb` 表名、CA 名称 `Cursor BYOK Local CA`、Agent Host 日志前缀、私有协议与 API 全部沿用旧拼写，升级不会破坏已安装实例、证书信任与既有配置。写入用户 shell 的标记块（`# >>> cursor-bridge >>>`）、包装器脚本（`Managed by Cursor Bridge`）与上游补丁 `source.patch` / `source-linux.patch` 也保持原样，确保旧安装可幂等移除、补丁不与上游冲突。
- **Agent 显示名保持「Cursor · Magpie Bridge」**：Magpie → Agents 中的入口名称不变，避免升级后用户找不到插件；控制台与文档中的操作指引继续使用该名称，产品叙述使用 Grok Build。
- **实测范围**：`lib/compatibility.js` 的已验证上限从 3.32.10 提升到 3.32.24（Grok Build 3.32.24 已验证），范围标签、控制台提示、README、使用教程与兼容性测试同步更新；`3.32.25` 及以上仍标记「未验证」。
- **测试**：兼容性测试覆盖 3.32.24 与新的上限边界，控制台网络诊断断言同步改名；全量 168 项，158 通过、10 项按平台跳过。
- 版本号升至 0.2.43；原生引擎不变（`engineVersion` 仍为 0.2.16）。

## 0.2.42（控制台显示请求协议与官方模型提示）

- 控制台概览新增「请求协议」：读取 Cursor Agent Host 的网络日志（`Cursor Agent Host Network (debug).log`），展示最后一条 `transports rebuilt` 的协议与 `http1 reason`。实测从 Cursor 设置中删除 `cursor.general.disableHttp2` 后，Cursor 3.32.14 仍会因服务端下发 `http2Config=FORCE_ALL_DISABLED`（`server_force_all`）使用 HTTP/1.1——这是 Cursor 的策略，不是桥接限制。日志缺失、格式变化或 Cursor 未启动时该项显示「未检测到」，不影响概览。
- 「显示 Cursor 官方模型」的说明补充：关闭时 Cursor 订阅的 Claude 等官方模型不会出现在菜单中；开启后若菜单未变化，需完全退出并重启 Cursor（仅重载窗口不够）。
- 新增 `lib/cursor-network.js` 与 6 项测试（服务端强制、客户端设置、会话回退、HTTP/2、未知格式、跨平台路径与最新日志发现）；全量 168 项测试通过。
- 版本号升至 0.2.42；原生引擎不变（`engineVersion` 仍为 0.2.16）。

## 0.2.41（修复控制台在 Magpie 沙箱内无法保存设置）

- **根因**：Magpie 用 `sandbox="allow-scripts"`（不含 `allow-forms`）承载插件页面，浏览器在该沙箱内会完全跳过表单提交——`submit` 事件根本不触发。控制台的「保存」按钮原本是 `type="submit"`、事件监听在表单 `submit` 上，因此在 Magpie 内嵌控制台里点击毫无反应；直接调 `/api/settings` 或在普通浏览器标签页打开却完全正常，所以此前难以复现。受影响的不仅是「显示 Cursor 官方模型」，而是整张「可编辑参数」表单。
- 修复：保存按钮改为 `type="button"` 并直接绑定 `click`，表单仍保留 `submit` 兜底；输入框内回车由 `keydown` 拦截后调用同一保存函数。在 `sandbox="allow-scripts"` 的不透明源 iframe 中实测开 → 关 → 开均可保存并触发引擎切换。升级后需要**刷新控制台页面**（已打开的旧页面仍是旧按钮）才能拿到新脚本。
- Windows 写盘加固（次要原因，一并保留）：`lib/bridge-settings.js` 改用与 `lib/settings.js` 相同的原子写，并针对 `EPERM` / `EBUSY` / `EACCES` 短暂重试；读取遇到瞬时占用时沿用上一次成功读取的值，不再回退默认值导致后台用错误模式重启引擎。
- 控制台保存只提交已加载完成的字段：首轮状态尚未返回时数字输入框为空，此前会把空值提交成 `NaN` 并触发严格校验失败；保存后回读校验，若控制台服务仍是升级前驻留内存的旧版本（不认识新字段），会明确提示「完全退出并重启 Magpie」。
- 概览版本行显示「插件版本 · 后台 <后台版本>」，不一致时标黄；开关已保存但引擎尚未切换时，「模型目录」显示「切换中」。
- 新增回归测试：控制台保存按钮不得依赖表单提交（静态断言按钮类型与 click 绑定）；Windows 瞬时 rename 失败重试且不残留临时文件、瞬时读失败复用上次成功值。安装测试的临时目录清理改为带重试的 `rmSync`，消除 Windows 上刚执行过的引擎副本被杀毒软件暂锁导致的偶发 `EPERM` 清理失败。
- 实测两种模式切换：开 → 关 → 开每次约 3–4 秒生效，引擎 PID 变化，代理端口（`http://127.0.0.1:18671`）与控制台服务保持不变，开关可逆。模式是引擎的启动参数（`CURSOR_BRIDGE_OFFICIAL_MODELS`），切换由后台就地重启引擎完成，进行中的对话可能中断一次；零重启热切换需要修改原生引擎（改为按请求读取模式）并重新构建各平台二进制，不在本版范围内。
- 版本号升至 0.2.41；原生引擎不变（`engineVersion` 仍为 0.2.16）。全量测试 129 通过、0 失败、33 项按平台跳过。

## 0.2.40（Cursor 官方模型与 Magpie 模型共存）

- 新增控制台开关「显示 Cursor 官方模型」（`bridge-settings.json` 的 `showOfficialModels`，默认关闭）。开启后 `AvailableModels` / `GetUsableModels` 先透传 Cursor 官方目录，再追加 Magpie 目录：官方模型无角标、按 Cursor 订阅计费；Magpie 模型保留 `MAGPIE` 角标、继续走本地引擎；Cursor 自带的 Auto 随官方目录恢复。关闭时保持原行为——只发布桥接目录、写入 `display_configuration` 隐藏 Auto，并且不请求官方目录。
- 合并失败时安全降级：Cursor 未登录（401）、离线、非 2xx 或无法解析的压缩帧，都会回退到本地目录并记录 `engine.log`，模型菜单不会变成空白，也不会向 Cursor 返回 500。
- 路由不需要新增逻辑：官方模型的 `model_hash` 不在本地模型表中，桥接按既有规则 `mark_upstream` 后原样转发 Cursor 官方；Magpie 模型仍由本地 Agent 引擎处理。
- 控制台状态卡片新增「模型目录」（仅 Magpie / 官方 + Magpie），保存开关后会重启引擎并提示当前对话可能中断一次；顺带修复 `runtime.mode` / `runtime.engineMode` 未透传到控制台、导致「切换中」状态不显示的问题。
- 原生引擎 `engineVersion` 升至 0.2.16（启动开关 `CURSOR_BRIDGE_OFFICIAL_MODELS`、合并回退保护）；插件版本升至 0.2.40。`build-native.sh` 与 `build-native-windows.sh` 的版本校验改为读取 `engineVersion`，与「插件版本与引擎版本可不同」的既有约定一致。
- 验证范围：Rust `model_catalog` 9 项单测通过（含合并与回退），JS 全量 151 项通过；真机验证了开关可逆、关闭时零上游请求、未登录 401 时正确回退本地目录。官方目录返回 200 时的混排、选择官方模型对话与 Auto 可见性依赖已登录的 Cursor 账号，未纳入本次自动化验证；从关闭切到开启后若 Auto 未恢复，重启一次 Cursor 可清除客户端缓存的隐藏状态。

## 0.2.39（修复 Cursor 关闭后无法读取存储）

- 修复「Cursor 完全退出后，Cursor 存储面板读取失败」：报错为 `in prepare, unable to open database file (14)`（`SQLITE_CANTOPEN`）。根因是 Cursor 干净退出时会删除 `state.vscdb-wal` / `state.vscdb-shm`，而 SQLite 的只读连接（`-readonly` / `bun:sqlite` 的 `readonly`）无权创建共享内存文件，第一条语句即失败。此前这形成一个死循环——Cursor 关闭时读不到会话列表、无法选择要删除的内容；Cursor 运行时能读，但删除被进程检测拒绝。
- `control/database.js` 的 `sqlite()` 现在只在真正的 `CANTOPEN` 上回退：以读写连接打开并立即设置 `PRAGMA query_only = ON`，由语句层拒绝任何写入，读取语义不变（实测 `INSERT` 返回 `attempt to write a readonly database`）。回退按数据库路径记忆，`-shm` 重新出现（Cursor 启动）或数据库被移除时自动失效。
- 只读连接默认设置 5 秒 `busy_timeout`：冷启动重建 sidecar 时，面板同一批并发查询（如 `readDatabase` 的一读加三路并发）会短暂争用 WAL 锁，此前约 4/30 的轮次直接报 `database is locked (5)`；等待即可通过，现在由 SQLite 内部重试。
- 回退设置三道安全边界：目标必须是已存在的普通文件，避免读写连接凭空创建空数据库；超时被终止的子进程不重试，避免等待时间翻倍；回退失败时不记录记忆。CLI 与 Bun 两条路径语义一致。
- 未放开删除约束：Cursor 运行中仍拒绝删除与压缩（它会把内存中的会话写回数据库）；关闭 Cursor 后即可在同一面板完成「浏览 → 选择 → 预览 → 删除」。错误提示改为区分「被 Cursor 写入占用」与「文件或目录权限不足」，不再一律建议关闭 Cursor。
- 修复 Linux 上 `cursorRunning()` 的误判：原先 `pgrep -f 'cursor'` 会匹配命令行里含该词的所有进程（包括 Magpie 自身的 `magpie-agent-cursor-bridge` 路径与 `cursor-agent`），导致 Cursor 已退出时仍被判定为运行中、删除永久被拒；现在按可执行名锚定 `(^|/)cursor( |$)`。macOS 与 Windows 的判断未变。
- 新增 4 项回归测试：WAL 库在 sidecar 被删除后仍可读取且拒绝写入、缺失路径不会被创建、冷启动并发读取等待瞬态锁、Cursor 存储面板「关闭态浏览 → 预览 → 删除」端到端用例。全量 157 项，149 通过、8 项按平台跳过。
- 本机实测（48.5 GB / 1271 万页 / 11902 个会话）：概览 479 ms、会话列表首页 16 ms、会话详情 204 ms、统计端点正常返回。
- Cursor 已实测范围升至 3.28.x–3.32.10（3.32.10 已验证）；控制台版本比较、README、使用文档与兼容测试同步更新。
- 版本号升至 0.2.39；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.38（Cursor 存储浏览、诊断与清理）

- 控制台新增「Cursor 存储」折叠卡片，浏览 Cursor 自己的 `globalStorage/state.vscdb`（与桥接的 `bridge.db` 相互独立）。概览显示文件 / WAL / SHM 体积、页数 × 页大小、空闲页、会话总数、主 / 子代理数量、有会话的工作区数与最近写入时间。
- 会话列表读取 `composerHeaders`（约 1.2 万行、13 MB，`recency` 与 `workspaceId` 均有索引），按 `recency` 倒序分页，可按主会话 / 子代理 / 归档筛选；`workspaceStorage/<hash>/workspace.json` 把 `workspaceId` 映射为真实项目路径，列表与筛选项显示项目名。
- 会话列表列序为 ID / 会话 / 项目 / 体积 / 更新时间 / 类型：ID 显示 8 位短值、悬停查看完整 UUID；体积在列表渲染后异步计算——一次请求把当前页 50 个会话的主键区间合并为单条 `UNION ALL` 语句（每个会话的 `bubbleId:` 区间 + `composerData` 行），结果按会话缓存 5 分钟，浏览与会话打开不被体积统计阻塞。
- 会话列表新增时间筛选：最近 7 天 / 1 个月 / 3 个月 / 半年 / 一年，反向的早于 7 天 / 1 个月 / 3 个月 / 半年，或自定义起止日期（按最近活动时间 `lastUpdatedAt`，为 0 的迁移行回退 `createdAt`）；时间参数按毫秒校验后才进入 SQL，非法值视为不限。
- 会话列表新增命名与模式筛选：已命名 / 未命名，以及 agent / chat / multitask；两项都读 `composerHeaders.value` 的 JSON 字段，约 1.2 万行全表判断，无额外扫描成本。
- 筛选区改为带标签的下拉组（项目 / 类型 / 时间 / 命名 / 模式），下拉统一 32 px 高度、圆角与自绘箭头（去掉各平台原生外观差异），「重置」按钮与下拉同高对齐；会话总数显示在重置按钮旁。
- 会话列表默认每页 10 条，可选 10 / 20 / 50 / 100，分页区显示「第 X / Y 页」；切换条数或重置筛选都会回到第一页。
- 会话详情由 `composerData:<composerId>` 单行读取加 `bubbleId:<composerId>:` 主键区间读取组成；消息按 value 内的 `createdAt` 排序（bubble key 是随机 UUID，key 顺序不等于时间顺序）。同一前缀下混有三类行：对话消息（UUID id）、Agent 工具调用（`call_*` id，正文在 `toolFormerData`）、流式快照（`/s:<n>` 后缀）。现在流式快照只计数不列出，工具调用默认显示（显示工具名 / 状态 / 参数摘要），可取消「显示工具调用」只看对话；详情头部同时给出消息、工具、分片三类数量。
- 会话详情改为弹窗：点击列表「打开」后在居中的模态框中查看消息，列表保持原位，不再把详情堆在页面底部；支持 Esc、遮罩与关闭按钮退出；原文弹窗叠在其上，Esc 逐层关闭。
- 会话详情改为 Cursor Chat 式布局：用户消息显示为浅灰气泡，助手回复为无边框正文；移除「上一页 / 下一页」，改为一次载入（上限 1500 条）后在弹窗内滚动到底自动追加 30 条，首屏不足一屏时自动补足。
- 工具调用按 Cursor 自身的 `toolStatusText` / `agent-conversation-phrase-copy` 语义渲染：单行「完成态动词 + 精简目标」，读取显示文件名（带行号区间）、搜索文件显示 glob、搜索内容显示 `pattern in 文件`、执行命令显示命令行、子代理显示任务描述、MCP 显示工具名；状态非 completed 时动词改为进行态或「尝试…」。行高约 26 px，点击展开参数与结果（ANSI 转义已清理），失败行标注「尝试…」。
- 修复 Magpie WebView 中会话弹窗消息区高度塌陷（只有标题栏、正文空白）：弹窗不再依赖 flex 自适应高度（WebView 内 flex 列布局把正文压成 0），改为内容自然撑开、正文区独立限高滚动（720 px，支持 `min(72vh, 780px)` 时取 72vh）。
- 修复会话列表「打开」按钮在窄列中被压成竖排文字：列宽增至 84 px 并给按钮最小宽度。
- 原文改为弹窗查看：点击消息上的「查看原文」打开模态框，显示格式化后的 JSON（超过 64 KB 不格式化）、原始大小与所在表；弹窗支持 Esc、遮罩点击与关闭按钮退出。
- 修复展开原文时报「key 含有非法字符」：`safeKey` 原先只允许字母数字和 `._:-`，而流式分片的 key 带 `/s:<n>` 后缀（本机样本中约 20% 的 bubble 行受影响），现在放行可打印 ASCII，仅拒绝引号、反斜杠与 GLOB 通配符。
- 体积诊断按 Cursor 官方 `storageSizeScanMain` 的 8 个前缀类别统计（Agent 内容块 / Agent 检查点 / Agent 产物 / 会话数据 / 消息正文 / 文件检查点 / 代码差异 / 云端代理缓存）外加 ItemTable；**打开面板不会扫盘**，每类需手动点击：小类直接精确统计（秒级），`Agent 内容块 / 会话数据 / 消息正文 / 文件检查点` 默认用 1/16 十六进制分桶采样外推（本机实测 1–25 秒），也可选择精确统计（内容块类可能数分钟）。结果按类别缓存 2 分钟，文件体积变化超过 1 GB 时提前失效；并发点击合并为同一个子进程。
- 「Cursor CLI 接管」卡片移到「可编辑参数」下方，与接管开关相邻；其余卡片顺序不变。
- Cursor 已实测范围升至 3.28.x–3.32.5，控制台对 3.32.5 显示「已实测」；兼容测试同步加入 3.32.0 / 3.32.5，范围外用例改为 3.33.0 与 3.32.6。
- 新增会话管理与删除（二期）：列表支持逐行勾选与「全选当前页」，选中后出现批量操作栏；「删除选中…」与「删除筛选结果…」共用同一确认弹窗，删除前先统计会话数、数据行数、数据体积、数据库大小、磁盘可用，以及 `exact / bubbleId / checkpointId / codeBlockPartialInlineDiffFates / composerHeaders` 各类行数。
- 删除范围严格限定在会话自身：`composerData` / `composerConversationState` / `composerConvHeaders` 精确键，`bubbleId:` / `checkpointId:` / `messageRequestContext:` / `codeBlockDiff:` / `codeBlockPartialInlineDiffFates:` 前缀，以及 `composerHeaders` 行和对应的 `composerChatViewPane` 残留键；**不触碰 `agentKv:blob`**（引用关系由 Cursor 官方 GC 负责），`inlineDiff:*` 按工作区归属、不随会话删除。
- 删除安全：服务端每次执行前检测 Cursor 进程（macOS/Linux 用 `pgrep`，Windows 用 `tasklist`），运行中直接拒绝并返回原因；前端要求勾选「我已完全退出 Cursor」并输入「删除」才可提交，弹窗内实时显示 Cursor 运行状态；一次最多 100 个会话，超出提示缩小筛选范围。
- 新增「清理与压缩」小节：「删除筛选结果」复用当前筛选条件（项目 / 类型 / 时间 / 命名 / 模式），超过 100 个会提示；「压缩…」显示数据库大小、空闲页、WAL、预计临时空间与磁盘可用，空间不足 1.1 倍时拒绝执行，完成后显示前后大小与释放量。
- 卡片下方「官方清理入口」列出 Cursor 命令面板中的 `Developer: Delete Old Chats`、`Developer: GC Agent KV Blobs`、`Developer: Reclaim Free Space`，并注明它们会保护仍在工作区会话列表中的聊天；本模块不代为执行这些命令，删除与压缩走自己的确认与进程检测流程。
- 所有查询通过 `-readonly` 打开数据库（Windows 回退 Bun 内置 SQLite），WAL 模式下可与 Cursor 的写入并存，Cursor 运行中即可浏览；查询带 `busy_timeout`、分级超时与结果上限，长统计不占用控制台的其他请求。
- 实现分层：`lib/platform.js` 抽出 `cursorUserDirFor` 并新增 `cursorGlobalStorageFor` / `cursorWorkspaceStorageFor`（三平台一致）；`control/cursor-store.js` 提供查询、分类扫描与受保护的写操作（会话删除、VACUUM）；`control/server.js` 新增 `/api/cursor-store/*` 路由；`control/database.js` 导出 `sqlite` / `quoteText` 供复用，并允许调用方调整输出缓冲上限。
- 新增 `test/cursor-store.test.js`（19 项：三平台路径、workspace 映射、概览、缺库降级、列表筛选与分页、消息时间排序与截断、单条读取与注入拒绝、分类精确统计、采样外推、类别定义、会话体积与缓存、时间窗口筛选、分片与工具分离、命名/模式筛选、删除预览与执行、压缩、Cursor 运行检测）；全量 153 项，145 通过、8 项按平台跳过。
- 版本号升至 0.2.38；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.37（修复 Windows「对话一次后断开」与自启动被拦截）

- 修复 Windows 上「对话一次后就断开」（issue #1）：自动保留策略原先在 supervisor 进程内执行，Windows 随包运行时（Bun）的 `bun:sqlite` 全同步，`quick_check` 与分批删除会让事件循环停顿数秒到数分钟；期间 supervisor 停止读取引擎 stderr，引擎写日志被 64 KiB 管道背压阻塞，Cursor 的回合随即卡死。默认保留策略恰好在启动 60 秒后首次执行，因此表现为「第一次对话后断开」。现在保留任务改由独立子进程 `bridge.js retain` 执行，supervisor 只等待并解析一行 JSON 结果，数据库再大也不阻塞引擎与对话。
- 引擎崩溃重启或模式切换不再先还原再写回 Cursor 的 `http.proxy`：Cursor 每次看到代理变化都会重建传输层，正在进行的对话会立即断开。替换引擎沿用已记录的代理端口，代理设置全程不动；只有真正断开（连接文件失效、外部改动代理、停止后台）才还原。
- Magpie 网关目录连续失败时不再停止正在运行的引擎：运行中的引擎仍持有上一份完整目录，supervisor 改为发布带 `warning` 的 `connected` 状态并持续重试，网关恢复后自动回到正常状态；只有没有引擎在跑且超过「网关断线容错」时才回退到 Cursor 自带后端。
- `connection.json` 写到一半或处在 unlink/rename 间隙时不再误判为断开：引擎存活期间容忍 5 秒的解析失败，持续无效才按断开处理，避免 Magpie 更新目录时打断对话。
- Windows 后台的 `console.log` / `console.error` 现在镜像写入 `supervisor.log` / `supervisor-error.log`（4 MiB 轮转一份 `.1`），无控制台运行时也能从控制台「日志与诊断」看到启动、重启、网关告警与错误。
- 修复 Windows 自启动 VBS 被安全软件拦截时 setup 直接报错退出（issue #2）：启动文件夹写入失败时自动改用 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 注册表项，命令指向安装目录下隐藏窗口的 `supervisor-launch.vbs`；两种方式都不可用时只打印警告并继续启动后台服务，setup 不再中止。卸载会同时清理启动文件夹 VBS、兜底 VBS 与注册表值，控制台「后台服务」也能识别两种自启动形式。
- 新增 `test/retention.test.js`（子进程参数、结果解析、失败与超时），supervisor 与 install 用例覆盖保留任务不阻塞主循环、引擎崩溃不触碰代理、目录持续故障保留引擎、连接文件半写入、Windows 注册表兜底/全被拦截/双形式卸载。
- 测试：全量 134 项；本机 Windows 119 通过、15 项按平台跳过，macOS/Linux 跳过项相应减少。
- 版本号升至 0.2.37；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.36（参数卡片默认收起与 Cursor 3.31.17 兼容）

- 「可编辑参数」改为折叠卡片，默认收起，点击标题或右侧箭头展开；收起时标题右侧显示当前运行模式（如「默认模式 · 展开编辑」），展开后的编辑、保存与提示行为不变。
- 折叠卡片的卡片外壳（去内边距、标题布局、展开箭头、状态文字）抽成共享规则，「模型显示名」「数据库管理」「可编辑参数」三张卡片复用同一套样式；键盘聚焦 `summary` 时显示焦点环。
- 修复保存后状态滞后：`POST /api/settings` 写盘后清空 2 秒概览缓存，控制台保存成功后同步更新本地快照并立即刷新摘要，运行模式不再在「已保存」提示后短暂显示旧值。
- 参数表单的 9 个控件补充 `aria-label`，屏幕阅读器可读出参数名与单位，不再只读到「秒 / MB / 天」。
- 修复窄屏展开参数卡片时出现横向滚动：`?` 提示气泡隐藏时不再保留布局盒；提示改为悬浮/聚焦即时显示。
- Cursor 已实测范围更新为 3.28.x–3.31.17；控制台对 3.31.17 显示「已实测」，超出范围仍标记「未验证」。
- 同步 README、`docs/plugin-usage.md`（含适用版本与安装示例）与 `docs/promo-article.md` 中的适配范围与参数卡片描述。
- 兼容测试更新：实测用例加入 3.31.17；全量 123 项，118 通过、5 项按平台跳过。
- 版本号升至 0.2.36；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.35（Orca 接管改为持久配置）

- 修复 Windows 包装器标记识别：Windows 版包装器以 `rem Managed by Cursor Bridge` 写入，此前标记检查只认 POSIX 的 `# Managed by Cursor Bridge`，导致安装后显示「未安装」且无法移除；现两种注释形式都按桥接管理处理。
- 修复包装器身份依赖进程 PATH 的问题：后台服务（launchd/systemd）与控制台/setup 的 PATH 不同，会把桥接自己写入的 override 误判为用户自定义命令（关闭失效），或补写一个从未安装的 `<root>/bin/cursor-agent-bridge`。现改为按磁盘上带标记的包装器文件识别与实际安装位置，身份不再随进程环境漂移；包装器未安装时跳过注入，不写死路径。
- 修复 Orca 配置写入的跨进程临时文件冲突：临时文件名加入进程号，setup、控制台与 supervisor 并发写入不再互相截断或改名。
- 测试脚本 `manual-lifecycle.mjs` 使用 `CURSOR_BRIDGE_HOME` 隔离 Orca 配置，避免 live 测试改写真实用户目录。
- 「可编辑参数」改为四组多行布局（运行与引擎 / 接管与集成 / 模型与日志 / 数据保留）；9 项说明从常驻文字改为 `?` 悬浮提示，点击可固定、点击外部或 Esc 关闭，触屏同样可读。
- 「可编辑参数」新增「接管 Orca 聊天」下拉（开启=自动维持 / 关闭，默认开启），写入 `bridge-settings.json` 的 `orcaTakeover`；下方「Cursor CLI 接管」卡片的两个按钮同步回写同一意图，两处状态不再分叉。
- Orca 运行中切换不再报错：意图立即保存，`lib/orca.js` 新增 `reconcileOrca`，由 supervisor 在 Orca 退出后自动补写或移除 `agentCmdOverrides.cursor`（设置变更立即执行，其余每 30 秒重试一次）；实际写入或移除只记录一次日志。
- setup 读取同一设置：关闭后重跑 setup 不再无条件写回兜底配置；Orca 已配置自定义 cursor 命令时始终跳过。
- 关闭只停用 Orca 配置兜底，「官方入口」接管保持独立；控制台「Orca 聊天」状态会如实区分「已接管 / 等待 Orca 退出 / 已关闭 · 官方入口仍接管」。
- 测试：新增设置校验、`reconcileOrca` 分支与 supervisor 调度用例；全量 122 项，117 通过、5 项按平台跳过。
- 版本号升至 0.2.35；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.34（Orca 聊天接管与官方入口接管）

- 新增官方入口接管：setup 将 `~/.local/bin/cursor-agent` 替换为桥接包装器，官方入口保留为 `cursor-agent-official`；Orca 聊天、终端、脚本等所有直接调用 `cursor-agent` 的入口统一走桥接。控制台新增「官方入口」状态与「接管官方入口 / 恢复官方入口」按钮，`/api/cursor-agent` 新增 `entry` 状态与 `entry-install` / `entry-remove` 动作。
- 根因：Orca 的「启动聊天」直接 spawn `cursor-agent --list-models` / `cursor-agent acp`，不经过登录 shell，且忽略 Orca 自己的 `agentDefaultEnv` / `agentCmdOverrides`（实测其 ACP 进程只带 `CURSOR_CONFIG_DIR`，无 `HTTPS_PROXY`）。
- 新增 `lib/orca.js`：检测 `orca-data.json` 并写入 Orca 配置作为兜底（不会覆盖用户已有的自定义命令；Orca 运行中则跳过）。uninstall 同时恢复官方入口并清理 Orca 配置。
- 官方 CLI 自更新会重建 `cursor-agent` 入口；重跑 setup 或点控制台「接管官方入口」即可修复。Orca 的模型目录会持久缓存旧列表，接管后若仍显示官方模型，重启一次 Orca 即可。
- 测试：新增入口替换与 Orca 用例；全量 113 项，108 通过、5 项按平台跳过。
- 版本号升至 0.2.34；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.33（Cursor CLI 接管）

- 新增 Cursor CLI（`cursor-agent`）接管：CLI 与 IDE 使用同一套 `agent.v1` / `BidiAppend` 协议，共用原生桥接与 Magpie 模型目录，无需改动引擎。
- 新增 `lib/cursor-agent.js`：CLI 探测、`--version` 解析、`agent-env` 环境文件与 `cursor-agent-bridge` 包装器的生成/安装/移除；同名但非桥接生成的文件不会被覆盖或删除。
- supervisor 随 `status.json` 同步维护 `agent-env`：代理端口变化时原子重写，断开/停止时删除，包装器自动退回直连。
- 控制台新增「Cursor CLI 接管」卡片：CLI 版本与已实测标记、代理端口、环境文件、包装器状态，支持安装/移除包装器与复制启动命令；新增 `GET/POST /api/cursor-agent`。
- 「可编辑参数」新增「接管 Cursor CLI」开关（即时生效，**默认开启**）：在 `~/.zshrc` / `~/.bashrc` 写入带标记的同名 shell 函数，交互式 shell 直接输入 `cursor-agent` 即注入代理；仅替换标记块，可随时停用，Windows 不支持。setup 默认写入，uninstall 移除；折叠卡片保留详细状态与包装器操作。
- 新增 cursor-agent 独立版本门禁：已实测 `2026.11.19`，低于/高于范围分别提示升级或先验证。
- setup 自动安装包装器（优先 `~/.local/bin`），uninstall 仅移除带标记的包装器。
- 端到端实测：`--list-models` 返回 Magpie 模型、`-p` 对话、文件写入与 shell 工具回环均走本地引擎；调研与复现命令见 `docs/cursor-agent-takeover.md`。
- 测试：新增 13 项 cursor-agent 用例；全量 101 项，96 通过、5 项按平台跳过。
- 版本号升至 0.2.33；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.32（Cursor 3.31.3 兼容）

- Cursor 已实测范围更新为 3.28.x–3.31.3；控制台对 3.31.3 显示「已实测」，超出范围仍标记「未验证」。
- 同步 README、`docs/plugin-usage.md` 与 `docs/promo-article.md` 中的适配范围表述。
- 兼容测试更新：实测用例加入 3.31.3，超出范围用例改用 3.32.0（原 3.31.0-insider 已落入新范围内）。
- 推广文标题改用 cursor-bridge 简称，便于阅读。
- macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.32；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.31（停止按钮、3.30.20 兼容与 Magpie 图文教程）

- 控制台新增「停止」按钮：停止 supervisor 与原生引擎、还原 Cursor 代理设置，不卸载服务、不删除数据；再次点「启动」恢复。`POST /api/action` 新增 `stop`，并在停止后写入 `state: stopped` 状态。
- Cursor 已实测范围更新为 3.28.x–3.30.20；控制台对 3.30.20 显示「已实测」，超出范围仍标记「未验证」。
- 新增 `docs/plugin-usage.md` 图文教程：Magpie 基础概念、供应商维护、模型与路由组、两层可见性、Agent 连接、控制台入口（侧栏 / Agent 菜单 / 已安装插件）、数据库、最近调用、日志自检、更新与卸载。
- 教程包含 9 张真实截图：Magpie 添加供应商、Agents 页面、已安装插件行、侧栏「Cursor 桥接控制台」入口，以及控制台总览/模型/数据库/最近调用/日志诊断；本地路径、PID、模型名与敏感数据已脱敏或替换为示例。
- 新增 `docs/promo-article.md` 推广短文（292 字）：面向普通用户说明 Magpie + 桥接插件的作用与四步用法，含供应商、Agents 与控制台截图；图片与详细教程均使用 GitHub 绝对地址，开头/结尾附项目地址。
- 测试更新版本范围与示例版本；macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.31；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.30（折叠卡片状态文字对齐与 GitHub 入口修复）

- 控制台「模型显示名」「数据库管理」「最近调用」「日志与诊断」四张折叠卡片的状态文字（展开后编辑 / 展开时统计 / 展开时读取）改为与右侧展开箭头同组右对齐，不再停留在卡片中部。
- 修复 GitHub 入口在 Magpie WebView 中点击不跳转：`target="_blank"` 被 WebView 阻止；点击改由 `/api/open` 的 `github` 目标调用本机默认浏览器（macOS `open` / Windows `explorer` / Linux `xdg-open`），地址仍来自 `package.json`。
- macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.30；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.29（控制台 GitHub 入口）

- 控制台顶部「刷新页面」右侧新增 GitHub 仓库入口；地址从 `package.json` 的 `homepage` / `repository` 解析，未配置或非 GitHub 地址时自动隐藏。
- 链接地址由服务端以 JSON 注入页面，避免字符串拼接注入；使用 `target="_blank"` 与 `rel="noreferrer"` 在新标签页打开。
- 测试新增页面包含仓库地址、无 `__REPO_URL__` 残留的断言；macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.29；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.28（最近调用视图与更新检查）

- 新增「最近调用」卡片与 `GET /api/calls`：从 `llm_calls` 按 `created_at_ms` 索引读取最近 25/50/100 条，显示时间、模型、状态、耗时、输入/输出/总 token、HTTP 状态与错误摘要；支持「只看错误」，错误内容复用日志脱敏规则；旧版引擎缺少新遥测列时自动回退到基础字段。
- 新增更新检查 `GET /api/update`：读取 GitHub latest Release，与当前 `installation.json` 版本比较，返回当前/最新版本、Release 地址、安装方式（source/unknown）、是否可一键升级与手动命令；成功结果缓存 10 分钟。
- 新增一键升级 `POST /api/update`：仅在「干净源码 checkout + origin 指向本仓库 + 存在更新」时执行 `git fetch --tags`、`git merge --ff-only <tag>` 与 `setup.command`，要求 `confirm:true`；Magpie 托管或源码有未提交改动时返回明确的手动升级命令，不擅自改写。
- 控制台顶部新增「检查更新」，发现新版本时显示版本对比、Release 链接、升级/复制命令按钮；升级完成后提示刷新页面或重启 Magpie 加载新控制台。
- 测试新增最近调用字段/排序/错误脱敏/缺失数据库、版本比较；macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.28；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.27（Cursor 版本探测、分层自检与模型管理）

- 新增 Cursor 版本探测：从 macOS `Contents/Resources/app/package.json` 与 Windows/Linux `resources/app/package.json` 读取版本，与已实测范围 3.28.x–3.30.8 比较；控制台概览显示「已实测 / 未验证」，诊断包同步包含版本与兼容提示。
- 新增分层自检（`control/selftest.js`、`POST /api/selftest`）：依次检查插件版本、Magpie 连接、引擎 PID、代理端口 TCP、经本地代理到 `api2.cursor.sh` 的 TLS 握手与本机 CA、网关模型目录，以及可选的极短模型请求（默认勾选，可能计费）。结果以检查表显示失败层与耗时；它覆盖到模型层，Cursor Bidi/RunSSE 的原生往返仍由构建侧的 `magpie_smoke` 示例覆盖。
- 模型管理增强：`bridge-settings.json` 新增 `modelHidden`，控制台模型表格新增「菜单」勾选、搜索框与行内「测试」；「保存全部」一次保存名称、顺序与隐藏项。当前选中的模型即使被隐藏也始终保留，避免目录校验失败导致引擎停止。
- 新增 `POST /api/agent/test`：校验模型仍在 Magpie 目录后，发送一条 `max_tokens=8` 的极短请求并返回延迟与文本；受控制口令与 Host/Origin 校验保护。
- 测试新增 Cursor 兼容矩阵、版本文件读取、自检分层（含 CONNECT 拒绝、TCP 可达性）、模型隐藏/保留当前模型、模型测试接口；macOS 本机 86 项测试 81 通过、5 项按平台跳过。
- 版本号升至 0.2.27；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.26（数据库保留策略与日志诊断）

- 新增自动保留策略：`bridge-settings.json` 增加 `tracesRetentionDays`（默认 7 天）与 `sessionsRetentionDays`（默认 0=关闭）；supervisor 每 6 小时在后台分批删除过期调用日志/历史会话，不中断对话、不执行 VACUUM，轻量模式下跳过。删除按批提交并启用 busy timeout，失败时 1 小时后重试，结果写入 `retention.json`。
- 控制台「可编辑参数」新增两项保留天数；概览新增「自动清理」一栏，显示上次执行时间、删除的调用/会话数量或失败原因。
- 新增日志与诊断：控制台折叠卡片可读取 `engine.log` / `supervisor.log` / `supervisor-error.log` 尾部（100–1000 行），按证书、端口、网关、协议、连接停滞、启动超时、代理改动归类并给出操作建议；「导出诊断包」把状态、设置、版本、平台、保留结果与脱敏日志写入 `data/diagnostics/diagnostics-<时间>.json` 并返回路径，避免 WebView 下载限制。
- 日志脱敏统一覆盖 `Authorization: Bearer`、`sk-`、JSON/键值形式的 `key`/`token`/`secret`/`password`；诊断包不包含 Magpie 网关密钥。
- 新增 `control/diagnostics.js`（尾部读取/脱敏/归类）、`GET /api/logs`、`GET /api/diagnostics`；控制台数据库管理仍保持手动清理、备份与 `quick_check` 不变。
- 测试新增自动保留（在线分批、关闭范围、lite 跳过）、日志尾部与截断、脱敏、错误归类、日志 API 与诊断包凭据隔离；macOS 本机 76 项测试 71 通过、5 项按平台跳过。
- 版本号升至 0.2.26；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.25（CI 修复：Linux 单元文件测试按平台跳过）

- 修复 GitHub Actions Windows 作业失败：`linux service unit` 用例在 Windows 上仍会执行，`path.join` 生成反斜杠路径导致断言失败。该单元文件只在 Linux 安装路径生成，测试现与 `linux activation` 等用例一致，按 `IS_LINUX` 跳过；Linux CI 仍完整覆盖。
- 版本号升至 0.2.25；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.24（核心可靠性：supervisor 测试、三平台 CI、清理备份）

- 新增 `lib/supervisor.js`：把连接判定、引擎启停/重启、网关断线宽限、模式切换、模型目录热更新与代理恢复从 `bridge.js` 抽成依赖注入的状态机；`bridge.js` 保留锁、状态文件、日志轮转与信号处理。行为保持不变，所有副作用可测试。
- 新增 9 项 supervisor 测试：未连接、首次启动、网关短暂失败与恢复、运行模式重启、显示名热更新、外部代理改动暂停、引擎崩溃重启、先还原代理再终止引擎、启动即退出报错。
- 新增 `.github/workflows/test.yml`：macOS / Ubuntu / Windows 三平台运行语法检查与全部测试；Linux 额外安装 `sqlite3` 并校验 `source.patch` 与 `source-linux.patch` 可依次应用。
- 数据库清理新增备份与完整性检查：`VACUUM INTO` 在删除前生成一致快照（包含 WAL 已提交内容），默认目录 `data/backups`，保留最近 3 份；服务端默认仅对 `sessions` / `all` 备份；控制台按范围设置默认值（`sessions` / `all` 勾选，`traces` 不勾选），可手动调整。清理后执行 `PRAGMA quick_check`，结果随响应返回并在控制台提示。
- 控制台数据库清理卡片新增「清理前备份数据库」开关；确认文案与结果提示包含备份路径、大小与检查结果。
- 测试新增 supervisor 状态机与数据库备份/保留策略用例；macOS 本机 67 项测试 63 通过、4 项按平台跳过。
- 版本号升至 0.2.24；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.23（P0 止血：版本单一来源与安装复用）

- 修复控制台数据库清理前的等待竞态：`databasePending` 是 `{deep, promise}` 包装对象，之前 `await databasePending` 会立即返回，正在进行的统计读事务并未结束，VACUUM 仍可能与其抢锁；改为 `await databasePending.promise`，清理前真正等待统计读结束。
- 修复连接文件候选读取：`safeConnection` 之前遇到第一个“存在”的 `connection.json` 就停止，若该文件损坏（半写、旧路径），不会再尝试后续候选，控制台误报“未连接”。新增 `readConnection()` 逐个解析，损坏则继续；Windows/Linux 的双路径兜底真正生效。
- 新增 `version.js` 作为运行时版本单一来源：`agent.js`、`bridge.js` 与控制台 User-Agent 统一从它读取；`verifyPackage` 校验 `version.js`、`package.json`、`integrity.json` 与原生引擎版本一致，测试断言改为动态读取，避免发版漏改。
- 移除 `package.json` 中不存在的 `npm-shrinkwrap.json` 发布条目（项目无运行时 npm 依赖），README 的发版同步说明改为 `version.js` / `package.json` / `integrity.json` / 原生引擎四处。
- 安装器 release 复用：stage 前计算载荷、引擎摘要与运行时身份（size/mtime）指纹；同版本同内容直接复用已有 release，内容或运行时变化才新建。`release.json` 最后写入，作为完整落盘的标记；各平台 `pruneReleases` 只保留当前激活的 release。macOS 之前每次启动/重启/清理都会新增一份 100MB+ release 且从不清理，现已与 Windows/Linux 一致。
- Magpie 模型目录同步改为实时名称优先：网关返回的 `name` / `context_window` 覆盖 `connection.json` 里记录的旧副本，Magpie 中改名后无需重新连接即可在 Cursor 菜单看到；仅在网关缺字段时回退。
- `package.json` 增加 `engines.node >= 20`，明确 Node 与 Bun 的运行基线。
- 测试新增：release 复用与内容变化失效、release 剪枝、连接候选跳过损坏文件、网关名称实时优先与 User-Agent 版本；版本配对测试改为读取 `version.js`。macOS 本机 57 项测试 53 通过、4 项按平台跳过。
- 版本号升至 0.2.23；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.22（模型显示名与排序增强）

- 「模型显示名」改为独立折叠卡片：默认收起，与「数据库管理」交互一致；展开时才读取模型目录并渲染表格。
- 新增操作列与单行保存：每个模型一行，行内「保存」只更新该模型的显示名，不影响其他模型、顺序或其他设置。
- 支持拖动行调整 Cursor 菜单顺序：拖动后自动保存到 `modelOrder`；拖到表格外自动恢复原顺序；底部「保存全部」一次保存名称与顺序。
- `bridge-settings.json` 新增 `modelOrder`（模型 ID 顺序数组）；未列出的模型按 Magpie 目录顺序追加。supervisor 在写入 `effective.json` 前先排序再应用显示名，引擎热更新目录，约 2–4 秒生效，无需重启。
- 模型列文字改为正常前景色；保存按钮位于卡片右侧；显示名与顺序只影响 Cursor 菜单，不改变模型 ID、路由与计费。
- 测试新增 `modelOrder` 校验、排序映射与 API 保存用例；版本号升至 0.2.22，原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.21（模型显示名自定义）

- 控制台「可编辑参数」新增「模型显示名」：模型列表中的每个模型都有一个显示名输入框，留空使用 Magpie 原名；只覆盖写入 `effective.json` 的 `name`，模型 ID 不变，因此路由、计费与连接语义完全不受影响。
- 配置写入 `bridge-settings.json` 的 `modelNames`（模型 ID → 显示名），由 supervisor 在同步模型目录时应用。显示名变化会更新 `effective.json`，引擎热更新模型目录，**不需要重启引擎或中断当前对话**。
- 保存采用增量合并：只修改当前列出的模型，未展示模型（网关离线或目录未加载）的配置会保留；清空输入表示清除该模型的覆盖。
- 校验：显示名 trim 后最多 80 字符，最多 200 条；非法项在保存时返回 400 并指出具体模型；非严格读取时丢弃非法项并回退。
- 控制台保存后提示「Cursor 菜单将在数秒内刷新」，README 与 Agent notice 同步说明；测试新增显示名校验、映射与 API 保存用例。
- 版本号升至 0.2.21；原生引擎源码未改动，各平台引擎仍固定为 `engineVersion` 0.2.15。

## 0.2.20（macOS Intel x64 适配）

- 新增 macOS Intel x64 原生引擎 `bin/darwin-x64/cursor-magpie-bridge`，并在 `integrity.json` 增加 `platforms.darwin-x64` 摘要；arm64 保持历史布局 `bin/cursor-magpie-bridge`，`enginePathFor()` 在 darwin 上按架构分流，旧包仍可读取。
- 安装器解除 Intel Mac 限制：`darwin` 的 `arm64` 与 `x64` 均受支持，LaunchAgent、证书信任、控制台与卸载流程完全一致；不再要求 Intel Mac 自行构建。
- 新增 `scripts/build-native-macos-x64.sh`：在 Apple Silicon 上安装 `x86_64-apple-darwin` target 并交叉编译（`CMAKE_OSX_ARCHITECTURES=x86_64`），产出 Intel 引擎并更新分平台摘要；Rosetta 可用时直接执行 `--version` 自检，否则用 `strings` 校验版本常量。
- README 更新平台支持、前置条件、目录结构、构建流程与故障排查；测试新增 darwin x64 引擎路径断言。
- 版本号升至 0.2.20；原生引擎源码未改动，macOS / Windows / Linux 引擎仍固定为 `engineVersion` 0.2.15。

## 0.2.19（Linux 适配）

- 新增 Linux x64 / arm64 完整支持：随包原生引擎 `bin/linux-<arch>/cursor-magpie-bridge`、按架构分目录、纳入 `integrity.json` 的 `platforms.linux-x64|arm64` 摘要；`lib/platform.js` 的 `enginePathFor()` 与 `serviceSupported` 同步扩展。Linux 产物以 glibc 2.34（Debian 12 / Ubuntu 22.04）为基线，并以 vendored 方式静态链接 OpenSSL，不依赖目标系统的 `libssl` 版本；arm64 产物在 amd64 容器内交叉编译，无需拉取额外的 Docker 镜像。
- 新增 systemd 用户单元守护：安装器写入 `~/.config/systemd/user/local.magpie.cursor-bridge.service`（`Restart=on-failure`、`UMask=0077`、日志追加到 `supervisor.log` / `supervisor-error.log`），执行 `daemon-reload` 与 `enable --now`；停止、重启、卸载均走 `systemctl --user`，并等待 supervisor/引擎退出。
- 无 systemd 用户实例（容器、部分 WSL、精简发行版）时回退为**分离进程**立即启动，单元文件保留供下次登录接管；systemd 明确拒绝单元时自动 `disable`，避免每次登录重复失败。
- Linux 证书信任全程无需 root：把 CA 路径写入 Cursor 的 `~/.config/Cursor/argv.json`（`certificate-authority`，保留原文件注释），并在存在 `certutil` 时导入用户 NSS 库 `~/.pki/nssdb`；两条路径都会写入 `data/ca/trusted.json` 指纹标记，系统级 CA 仅打印可选命令提示。
- 新增 Linux 专属引擎补丁 `source-linux.patch`：`is_installed()` 在系统 anchor 之外同时接受 Cursor `argv.json` 与 NSS 导入标记，使其与零 root 安装方式一致；macOS / Windows 的引擎判定与二进制不受影响。
- 新增构建入口：`scripts/build-native-linux.sh`（Linux 主机原生构建）与 `scripts/build-native-linux-docker.sh`（在 macOS/Linux 上用 Docker 构建 x64 与 arm64，带 Cargo 缓存卷）；构建前依次应用 `source.patch` 与 `source-linux.patch`，并以 `integrity.json` 的 `engineVersion` 校验 `--version`。
- 控制台在 Linux 启用「启动 / 状态 / 重启」：安装入口统一为 `bash setup.command`，服务状态读取单元文件与 `supervisor.lock`，停止时调用 `systemctl --user stop` 并兜底终止残留进程；页脚、命令提示与 Agent notice 同步更新。
- Linux 每次 setup 后清理旧 release，只保留当前版本；卸载时删除 systemd 单元并 `daemon-reload`。
- 测试新增 Linux 路径、引擎布局、systemd 单元、`argv.json`（保留注释）、NSS 导入与信任标记用例；macOS 专属用例改为按平台跳过。验证结果：macOS 本机 46 项通过；Debian 12 容器内 45 项通过（5 项 Windows 专属跳过）；完成 `setup → argv.json/NSS → 无 systemd 回退 → 卸载` 端到端冒烟；arm64 产物经 QEMU 执行 `--version` 返回 0.2.15。
- 版本号升至 0.2.19；macOS / Windows 引擎构建不变（`engineVersion` 仍为 0.2.15），Linux 引擎由同一上游提交 + Linux 信任补丁构建。

## 0.2.18（易用性：控制台一键连接模型）

- 控制台新增「连接模型」卡片：未连接时直接列出 Magpie 模型目录（读取 `~/.config/magpie/gateway.json` 中的本机网关地址并请求 `/v1/models`，只访问 `127.0.0.1`），选择一个模型点「连接并启动」即可。后台未运行时自动先执行一次 setup，因此首次安装也能一键完成「安装 → 选择模型 → 引擎运行」。
- 连接通过 Magpie 自己的 CLI（`magpie cursor-bridge <model>`）完成，`magpie ls`、Magpie Agents 页面与 `connection.json` 保持一致；连接后控制台最多等待 20 秒，直接显示引擎是否已启动。
- 原生引擎状态区分「等待连接 / 启动中… / 启动失败 / 未运行」：未选择模型时显示「等待连接」而不是令人误解的「未运行」，并在提示中说明这是正常待机状态。
- 新增 `GET /api/agent/models` 与 `POST /api/agent/connect`，均受控制口令与 Host/Origin 校验保护；`createControlServer` 支持注入连接实现以便测试。
- README 补充「未连接 = 待机」说明与一键连接方式；版本号升至 0.2.18，原生引擎不变（仍固定为 0.2.15）。

## 0.2.17（Windows 连接修复）

- 修复 Windows 下「启动」后原生引擎始终未运行：Magpie 的 Agent 沙箱不暴露 `process`，`agent-platform.js` 因拿不到平台信息回退到 macOS 布局，`connection.json` 实际写入 `%USERPROFILE%\.config\magpie-cursor-bridge\`；而 supervisor 只轮询 `%APPDATA%\magpie-cursor-bridge\`，永远处于 `disconnected`，因此不会拉起引擎。现在 `lib/platform.js` 新增 `connectionFilesFor()`，supervisor 与控制台按顺序读取两个候选位置（`%APPDATA%` 优先，`~\.config` 兜底），macOS/Linux 仍只有原路径。
- 控制台概览的 `connection` 与 supervisor 使用同一组候选路径，连接状态不再误报「未连接」。
- 版本号升至 0.2.17；原生引擎未改动，仍由 `integrity.json` 的 `engineVersion` 固定为 0.2.15 并按 SHA-256 校验。

## 0.2.16（Windows 适配修复）

- 修复 Windows「启动」失败（控制台提示「命令退出码 1」）：`schtasks /SC ONLOGON` 需要管理员权限，普通账户只会得到「拒绝访问」。Windows 改为在用户启动文件夹写入隐藏窗口的 `.vbs` 启动器，并立即以分离进程启动 supervisor，安装与登录自启均无需提权；0.2.15 预览版留下的计划任务会在安装/卸载时自动删除。
- 修复证书信任：随包引擎只把 LocalMachine Root 中的证书视为受信任，之前的 `certutil -addstore -user Root` 永远无法通过引擎的 `requires an already trusted CA` 检查（引擎以退出码 1 结束）。现在先读取本机 Root，必要时通过一次 UAC 提权安装并回读验证；之后启动不再询问。取消授权时会给出明确提示。
- Windows 停止后台时同时终止 supervisor 与其派生的原生引擎：TerminateProcess 不会触发 Node/Bun 的退出清理，只杀 supervisor 会把引擎留成孤儿；终止前校验命令行，避免进程号被无关程序复用时误杀。
- Windows 下探测进程命令行、运行安装器与数据库 CLI 时统一隐藏窗口（`windowsHide`），避免状态轮询与「启动」操作闪出控制台窗口；该参数在 macOS/Linux 上无效果。
- `magpieConfigDirFor()` 在 Windows 改用 Magpie 实际使用的 `%USERPROFILE%\.config\magpie`（`magpie data` 报告的位置）。之前指向 `%APPDATA%\magpie`，安装器读不到 `plugins.json`，会重复登记插件，导致两个控制服务争用 3580 端口并反复输出 `EADDRINUSE`。检测到重复登记时会提示但不擅自删除。
- Windows 每次 setup 后清理旧 release（每份约 100–190 MB），只保留当前版本。
- 控制台在 Windows 改为读取启动文件夹与 `supervisor.lock` 判断后台状态，不再查询计划任务；「重启」提示与页脚同步更新。
- 数据库面板在缺少 `sqlite3` 可执行文件时自动改用 Magpie 内置 Bun 的 `bun:sqlite`（Windows 默认没有 sqlite3）；macOS 仍优先使用系统 sqlite3，行为不变。
- 测试适配 Windows：路径断言进入临时沙箱、跳过 Unix 文件权限断言、证书与激活用例按平台分支，数据库用例在无 sqlite3 时跳过。
- 版本号升至 0.2.16。原生桥接源码未改动，沿用已发布的 0.2.15 引擎构建；`integrity.json` 新增 `engineVersion` 单独固定随包引擎版本，插件版本与引擎版本分别校验（旧包缺少该字段时仍要求两者完全一致，macOS 行为不变）。

## 0.2.15（本地增强版）

- 新增 Windows x64 原生引擎：`bin/win32-x64/cursor-magpie-bridge.exe`，交叉编译产物为自包含 PE（仅依赖 Windows 系统 DLL），并纳入 `integrity.json` 的分平台摘要。
- `bridge.js` 按平台选择引擎（Windows 为 exe），Windows 下跳过 Unix `umask`。
- 安装器支持 Windows：证书信任改用 `certutil -addstore -user Root`，后台通过计划任务 `local.magpie.cursor-bridge`（登录自启 + 立即运行）守护，卸载时删除任务；`stage` 只携带当前平台的引擎与运行时。
- 控制台在 Windows 上启用「启动 / 重启」：通过宿主运行时执行 `install.js`，停止时结束计划任务并终止 supervisor/engine；状态查询走 `schtasks` + `supervisor.lock`。
- 修复 `source.patch` 中 `tokio::signal::unix` 缺少 `#[cfg(unix)]` 保护导致 Windows 编译失败的问题，改用跨平台的 termination future。
- 新增 `scripts/build-native-windows.sh`，在 macOS 上用 mingw-w64 交叉编译 Windows 产物并更新分平台摘要。
- 版本号升至 0.2.15，macOS 与 Windows 原生桥接按新版本号重建。

## 0.2.14（本地增强版）

- 修复 0.2.12 引入的插件加载回归：Magpie 的 agent 沙箱只解析 `agent.js` 同目录模块并拒绝 `node:` 内置模块，之前 `agent.js` 直接导入 `node:os` / `node:path` / `lib/platform.js`，导致插件清单加载失败、侧栏与 Agent 行异常。
- 平台路径计算移入无导入的 `agent-platform.js`（仅使用 `globalThis.process`，缺失时回退 macOS 默认值），`agent.js` 改为导入同目录模块。
- 修复 0.2.12 引入的稳定副本缺依赖问题：`setup.command` 注册的 `~/.local/share/magpie-cursor-bridge` 只复制了 `control`/`ui`，而 `control/host.js` 已依赖 `../lib/platform.js`；现在同时复制 `lib`、`vendor` 与 `agent-platform.js`。
- `lib/install.js` 的 payload 与 `package.json` 的 `files` 加入 `agent-platform.js`，确保发布包与 release 目录包含该文件。
- 版本号升至 0.2.14，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.13（本地增强版）

- 数据库统计从三次全表扫描降为一次：`messages` 的行数、按天增长与会话分布共用一次 `GROUP BY`；实测 2.6GB 库从 3.0 秒降至 2.3 秒。
- 内容块（`blobs` / `blob_edges`）的体积改为按需统计：默认快速统计跳过逐行读取 blob 正文，控制台新增「精确统计」按钮补齐；实测精确统计 3.4 秒。
- 修复 `engine.log` 运行期不轮转的问题：改为按累计写入量轮转，不再依赖 supervisor 重启；超过上限时滚动到 `engine.log.1`。
- Cursor `settings.json` 按 mtime/size/inode 缓存解析结果，supervisor 每 2 秒的代理检查不再重复解析同一份 10–50KB JSONC。
- Magpie `plugins.json` 同样按文件标识缓存，2 秒端口轮询不再重复解析。
- 控制台状态接口增加 2 秒快照缓存，多面板并发轮询只执行一组 `ps`/`launchctl`。
- `/api/settings` 写操作串行化，避免两个面板同时保存时互相覆盖。
- 前端轮询在页面隐藏时退避到 30 秒。
- 原生 SQLite：WAL 下 `synchronous` 调整为 `NORMAL`（崩溃最多丢失最近事务，不损坏数据库），每连接缓存 8MB、mmap 64MB，改善多会话并发写入与读延迟。
- 版本号升至 0.2.13，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.12（本地增强版）

- 新增 `lib/platform.js` 跨平台抽象层：配置/数据目录、Cursor 配置与安装目录、Magpie 配置目录、进程命令行探测、打开路径、`sqlite3` 与 `bash` 探测全部按平台解析；macOS 的路径与行为保持不变。
- Windows：配置与数据目录改用 `%APPDATA%` / `%LOCALAPPDATA%`，存在旧 `~/.config` 数据时自动沿用；进程探测改用 PowerShell；打开路径改用 `explorer`；`renameSync` 在目标文件被占用时短暂重试。
- Linux：配置与数据目录遵循 XDG，打开路径改用 `xdg-open`。
- 非 macOS 平台：安装器、证书信任与服务守护明确提示「仅 macOS」；控制台禁用「启动/重启」并显示原因，「状态」仍可读取 `status.json`。
- `package.json` 移除 `os: darwin` 与 `cpu: arm64` 的硬限制（原生引擎仍需对应平台构建产物）；`agent.js` 的 Cursor 目录与连接文件路径改为按平台计算。
- 新增 `test/platform.test.js` 覆盖 macOS / Linux / Windows 三套路径布局。
- 版本号升至 0.2.12，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.11（本地增强版）

- 修复控制台在插件重载、端口切换或升级后提示「控制口令无效」的问题：收到 403 且错误为「控制口令无效」时自动重新加载页面以获取当前令牌；15 秒冷却避免异常环境下的重载循环，冷却期内改为明确提示手动刷新，不再误报「控制服务不可达」。
- 控制台头部新增「刷新页面」按钮（重新加载页面并获取当前口令）；原「刷新」按钮更名为「刷新状态」（仅重新读取运行状态，不更新口令），避免两者语义混淆。
- 版本号升至 0.2.11，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.10（本地增强版）

- 控制台新增「数据库管理」卡片：按会话与消息、检查点、运行与工具调用、请求调用日志、内容存储（blob）、配置与系统六类展示 `bridge.db` 的表行数与内容体积，并给出数据库文件、WAL、索引与空闲页、页大小及最近写入时间。
- 新增最近会话与近 7 天消息增长视图，便于判断历史数据分布。
- 新增分级清理：调用日志（`llm_calls` / `cursor_run_traces`）、按天清理历史会话（blob 内容保留）、仅 VACUUM 压缩、清空全部运行数据（保留模型配置与服务设置）。清理前暂停桥接，完成后自动重启；全量清空需输入「清空全部」二次确认。
- 统计与清理通过系统自带 `/usr/bin/sqlite3` 执行，只读统计不持有长期连接；内容体积按 UTF-8 字节计算，避免中文文本被低估。
- 快捷入口新增「数据目录」。
- 版本号升至 0.2.10，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.9（本地增强版）

- 修复通过 Magpie 插件页从 GitHub 安装后启动报 `Cannot find package 'jsonc-parser'` 的问题：`jsonc-parser` 以 ESM 运行时形式 vendored 到 `vendor/jsonc-parser`，不再依赖 `npm install`。
- staging 与安装校验改为读取 vendored 目录；移除 `package.json` 的 npm 依赖与 `npm-shrinkwrap.json`。
- 版本号升至 0.2.9，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.8（本地增强版）

- 控制台新增「子代理模式」：
  - `异步后台`（默认）：保持现状，子代理在后台运行，完成后由桥接唤醒父代理继续。
  - `同步阻塞`：原生层强制 Task 以 `run_in_background=false` 下发，客户端内联执行子代理，父代理等待其结果；同时 `is_background` 恒为 false，不进入后台唤醒逻辑。
  - 切换后 supervisor 在数秒内重启引擎，下一次 Task 调用生效。
- 原生层新增 `CURSOR_BRIDGE_SUBAGENT_MODE`（`async` / `sync`），仅在 `sync` 时改写 `SubagentArgs.run_in_background`。
- 版本号升至 0.2.8，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.7（本地增强版）

- 修复 Multitask 后台子代理完成后父代理不继续的问题：
  - 本地 Statsig bootstrap 显式启用 `long_running_jobs`。Cursor 未登录时上游 bootstrap 返回 401，客户端只有在 gate 开启时才会派发后台任务完成通知；缺失它时子代理即使跑完也不会唤醒父代理，这是本次的主因。
  - `is_background` 保留两条异步信号：模型显式 `run_in_background` 与客户端回报的 `SubagentBackgroundReason`，任一为真即按后台处理；只有两者都没有时才视为同步。异步模式语义不变。
  - 活跃流上收到 `BackgroundTaskCompletionAction` 不再被当作 unsupported action 丢弃：父 run 仍在输出时注入通知并打断当前 round；已结束时用完成通知重放父请求，开启新一轮模型调用。
  - 收到完成通知时把 `subagent_runs_by_parent_tool_call_id` 的状态从 `Backgrounded` 更新为 `Success / Error / Aborted` 并写入完成时间；界面不再停在 “Stopped”。
- 原生桥接启动时初始化 tracing，诊断日志走 stderr 进入 `engine.log`（默认 `cursor_server=info`，可用 `RUST_LOG` 覆盖）；stdout 仍只承载 supervisor 解析的 ready 事件。
- 同步阻塞模式（`run_in_background=false` 或客户端同步完成）路径不变。
- 版本号升至 0.2.7，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.6（本地增强版）

- 控制台新增「运行模式」：默认模式（现状）与轻量模式。轻量模式把整个 SQLite 放入引擎进程内存（sqlx shared-cache 内存库）：请求转发、会话、工具调用照常工作，但不再写入 `data/bridge.db`；引擎重启后会话历史清空。
- supervisor 每轮读取 `bridge-settings.json`；运行模式变化后自动重启原生引擎，当前对话可能中断一次。
- 接入此前声明但未生效的三个参数：模型目录同步间隔、网关断线容错、引擎日志上限现在由 `bridge.js` 实际读取（前两者下一轮生效，日志上限下次后台启动生效）。
- 控制台概览新增「运行模式」「数据库」：轻量模式显示「内存 · 不落盘」；`status.json` 增加 `mode` / `engineMode`，可区分已保存与已应用。
- 原生桥接读取 `CURSOR_BRIDGE_RUN_MODE=lite` 时改用 `Store::connect_lite()`；内存库保持共享缓存与常驻连接，避免空闲回收后丢失表结构。
- 版本号升至 0.2.6，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.5（本地增强版）

- Magpie Agent 行菜单新增「桥接控制台」入口（侧栏插件组同名页面）：打开本机控制台执行启动（`bash setup.command`）、状态（`bash setup.command status`）与重启（`launchctl bootout` + 终止进程 + `setup.command`），并展示运行概览、日志与目录快捷入口。代理卡片内部由 Magpie 内置 UI 渲染，插件无法直接插入控件。
- 新增可编辑参数 `~/.config/magpie-cursor-bridge/bridge-settings.json`：模型目录同步间隔（默认 15 秒）、网关断线容错（默认 60 秒）、引擎日志上限（默认 4 MiB）；控制台保存后下一轮生效（日志上限下次后台启动生效）。
- 控制服务由 Magpie 插件宿主拉起，仅监听 `127.0.0.1`（默认 3580），带每次启动随机口令并校验 `Host`/`Origin`；后台桥接停止时仍可启动。
- 修复控制台在 Magpie 沙箱页中 CSS/JS 被 CSP `'self'` 拦截的问题（沙箱为 opaque origin）：改为显式 `http://127.0.0.1:<port>` / `http://localhost:<port>` 源，样式与按钮恢复。
- Agent 行与侧栏插件页改用 Cursor 官方图标（`ui/cursor.svg`，`agent.icon` 内联 data URI）。
- 修复 `setup.command` 在插件按本地路径注册时误判未注册、重复注册本地描述符的问题。
- 版本号升至 0.2.5，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.4（本地增强版）

- 模型选择器显示名只保留第一段（如 `Opus`、`Sonnet`、`Fable`、`Qwen4-Max-Preview`），不再拼接 ` · routing group` 与模型 ID，避免三段长名挤占 Cursor 的模型列表。
- 短名规则：取 Magpie 模型名中第一个 `·` 之前的部分；名称为空时回退到模型 ID。

## 0.2.3（本地增强版）

- 修复 Cursor 3.29+ 无法发起对话：客户端新增 `bidi_append_binary_encoding_disabled` 开关（默认关闭），首个 `BidiAppend` 改用 `data_binary`（tag 4，原始 protobuf 字节）而不是 `data`（hex 字符串）。旧桥接直接拒绝 `data_binary`，返回 `InvalidArgument`，客户端标记为不可重试并空等 30 秒，最终提示 "Connection stalled"。现在 `decode` 同时接受两种编码。
- 解码失败时将原始二进制写入 `$TMPDIR/bidi-dump-<seqno>.bin`（原为 `.hex` 文本），便于继续对齐协议。
- 版本号升至 0.2.3，避免与上游 0.2.2 的 release 目录和校验摘要混淆。

## 0.2.2

- 修复 Cursor 3.27 起 Composer 完全不可用：Cursor 服务端会灰度下发 `agent_host_local_loop`（本地循环运行时），此后 `BidiAppend` 里装的是新的 `RunInferenceRunRequest` 报文，与桥接的 `AgentRunRequest` 不兼容，表现为 `protobuf decode error` → HTTP 502 → Composer 提示 "The server failed 4 times"。现在在 Statsig bootstrap 中显式关闭该开关，回退到桥接支持的经典 agent 循环。
- 兼容 `ConversationStateStructure.plan` 的 wire type 变化：该字段改为未知字段跳过，不再中断整包解析。
- 本机监听端口持久化到 `network_ports`：桥接重启不再换端口，Cursor 不需要跟着重启。
- Magpie 网关短暂不可用时不再立即断开（保留 60 秒宽限，状态里给出 `warning`），连续超时才回退到 Cursor 官方服务。
- 模型目录未变化时不再每 15 秒重写 `effective.json`。
- 原生桥接的诊断输出写入 `~/.config/magpie-cursor-bridge/engine.log`（0600，超过 4 MiB 轮转），便于排查协议变更。
- 监视器 lock 增加命令行校验，避免进程号复用导致启动被误判为"已有实例"。
- 服务 plist 增加 `LimitLoadToSessionType=Aqua`。
- 协议解码失败时把原始报文写到 `$TMPDIR/bidi-dump-<seqno>.hex`，供后续协议对齐。

## 0.2.1

- Hide Cursor Auto in the bridge model picker using Cursor's display configuration, including clearing cached Auto controls. Magpie models and route groups remain selectable.

## 0.2.0

- Standard Magpie Agent package with an explicit file allowlist and bundled JavaScript dependency.
- Independent, per-machine certificate initialization; no original Cursor BYOK installation needed.
- Explicit macOS certificate trust step with SSL trust verification; existing certificates preserved.
- Setup reuses Magpie's Bun and keeps a local runtime copy, removing the dependency on user-installed Node.
- Plugin/native version pairing and native SHA-256 verification.
- Complete version directories and rollback of launch configuration after failed service registration.
- Status reports the actual running version. Updating the plugin requires rerunning setup to activate the matching service.
- Apple Silicon macOS only; no installation lifecycle scripts and no credentials in the package.

## 0.1.1

- Return only Magpie's model catalogue, without appending Cursor subscription models.

## 0.1.0

- Cursor protocol bridge through Magpie, background lifecycle, and recoverable proxy settings.
