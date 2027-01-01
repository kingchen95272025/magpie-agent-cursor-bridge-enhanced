# Bot 模式 M2 自动化与通知（含 App M5）实施与双环境真机验收报告

> 日期：2027-01-02
> 范围：M2（自动化与通知：桥接服务端 + Web 自动化页/通知 UI）+ App M5（4 类 Bot 通知）。已在隔离环境（13591 + Android 模拟器）完成端到端真机验收，部署到本机真实 release（`0.3.95-f728rL`）并在真实公网（`https://tunnel-1.230350.xyz` 登录、真实 key + 动态码）完成 Web 与 Android 模拟器 App 真机验收。
> 分支：桥接仓与 App 仓均在 `feat/bot-mode`（`master` / `main` 未动，未构建发版）。

## 1. 结论

- **功能完成**：桥接服务端（cron / runner / scheduler / notify / store / 路由 / 生命周期）、Web 前端（自动化整页 + 5 步向导 + 通知 4 开关 + 页内提醒 Bot 分流）、App（4 类 Bot 通知 + 4 开关 + 设置页 + 持久化）均已实现。
- **隔离验收**：后端 API 69/69 PASS；Web 32/32 PASS；App 模拟器 A/B/D/E/F/G 6 项 PASS，C（bot_approval）未实测（共享 daemon 权限策略限制）。
- **真实环境生效**：release 覆盖 10 文件（备份可回滚），重启真实执行服务后 supervisor 自动拉起 **新 pid 28035**；真实公网 Web 45 项检查 43 PASS + 2 项时序误报（非缺陷）；真实 App：自动任务完成（同 run 仅 1 条通知）/ 等待回答 / 手动通用 done / 收尾 PASS，bot_approval 未实测（同上）。
- **真机过程中发现并修复 4 个缺陷**：1 个 P0（`deliveredAs` QUEUE 被误判为忙）、2 个 P1（通知 feed 同一 run 双 id 致 App 双通知；Web 页内提醒竞态）、1 个 P2（手动 Bot 回合被旧自动化 run 吞掉）；设计文档已同步修订。
- **测试**：桥接 `npm test` **1197 项 / 1167 通过 / 0 失败 / 30 skipped**；App `go test -count=1 ./...` **90 PASS / 0 FAIL**，`go vet ./...` 通过。

## 2. 实施内容

### 2.1 桥接服务端（`control/`）

| 文件 | 行数 | 说明 |
|---|---|---|
| `bot-cron.js`（新） | 164 | 零依赖 5 段 cron 解析与 `nextRun(expr, fromMs, tz='local')`；0/7=周日；不支持 L/W/#；本机时区 |
| `bot-runner.js`（新） | 854 | 单次自动化 run：门控顺序（active → botMode → paused → 并发 → 限额）；默认 `mode:'plan'`、仅 `allowWrite:true` 用 `agent`；user 文本固定短指令「按本轮唤醒提示执行任务。」、真正指令在 reminder 块 6；`runIn=home/new`；超时 15min（pending interaction 等待中暂停计时）；runs started/finished、wake 事件、`nextCtx` 成功才回写、turnId 关联 bridge.db |
| `bot-scheduler.js`（新） | 305 | 15s tick + 启动即 tick；启动恢复 running→interrupted(startup)；关机错过 schedule/once 只补跑一次（仅 botMode 开）；once `skipped` 不消耗（busy/limit 延后 60s；botmode/paused 保持）；active false→true 重算 nextRunAt 不补跑；每日 24 / 全局并发 2 / 规则 10min 3 次限额；事件派发入口预留（M4） |
| `bot-notify.js`（新） | 392 | feed Bot 注解：pending/events/active 加 `botId/botName`（events 加 `automationName`）；type 增 `bot_done/bot_failed`；自动化 run 事件（改写通用事件与 runs 终态合成）**统一 `id = 'botrun:<runs.jsonl runId>'`、`runId` 同值**，单 feed 同 run 只一条；抑制通用 done/failed；手动 Bot 会话保留 `done/failed` + botId/botName；skipped 不通知；botMode 关过滤全部 Bot 项；服务端不做类型开关过滤 |
| `bot-store.js`（改） | 1973 | `automations.json` / `runs.jsonl` / `events.jsonl` 读写；runs 按 runId 折叠、滚动 5MB×3；启动恢复；每日/规则限频计数；删除 Bot 级联删除自动化 |
| `execution-server.js`（改） | 8306 | runner/scheduler 初始化与生命周期（listen 启动、server.close 停止并在途 interrupt）；automations/runs/events 路由；notifications 接 `annotateBotFeed`；`GET /bots` 增 pending/status/activity；`automationsCount` 真实值；settings PUT botMode 变更 / automations 写后 retick；runner 依赖注入（send/ensureHome/createChat/isSessionBusy/getRunStatus/interrupt/pending/记忆卡/Home 摘要/模型/窗口） |
| `execution-ui-settings.js`（改） | 638 | 新增 ui 设置键 `botNotify`（`{autoDone,autoFailed,ask,approval}` 默认全 true，仅显式 false 关闭） |

**API**（均在 `/api/execution` 下，`handleBotRoutes` 内静态段先于 `:id`）：

- `GET/POST /bots/:id/automations`（列表含 botName/lastRun；创建校验 name≤60、prompt≤2000、kind schedule|once|event、cron 语法、once 未来时间、事件源）
- `PATCH/DELETE /bots/:id/automations/:ruleId`（归属校验；改 trigger 或 active false→true 重算 nextRunAt）
- `POST /bots/:id/automations/:ruleId/run`（`scheduler.runNow`，忽略 botMode/active/paused、不计限额；返回 `{ok,runId}` 不阻塞；忙 409 `bot_busy`）
- `GET /bots/runs?botId=&automationId=&limit=&before=&since=`（limit 上限 200）
- `GET /bots/events?conversationId=&since=&limit=`
- 错误格式 `{ok:false, code, error}`：400 `invalid_request`、404 `bot_not_found` / `automation_not_found`、409 `bot_busy`
- `GET /api/execution/notifications` 字段只增不改（既有四类通知回归通过）

**数据文件**（`~/.config/magpie-cursor-bridge/`，权限 0600）：`automations.json`、`runs.jsonl`（started/finished 折叠）、`events.jsonl`（wake）。

**真机修订（重要）**：真实 agent-host daemon 对**空闲会话的正常发送**也返回 `deliveredAs=AGENT_HOST_SEND_DELIVERY_QUEUE`（消息入队并立即执行，4–8s 完成）。忙判定只保留发送前检查（会话 QUEUED / 进行中 turn / running run）；发送后 `deliveredAs` 仅记录进 started 作诊断，不再判忙。设计文档 §5.5 / §7.2 / §10 / §12.1 已修订。

### 2.2 Web 前端（`control/execution.html|css|ui.js` + `demo/` 同步）

- **`botNotify` 同步与 4 开关**：`SERVER_SETTING_KEYS` / state / `applyServerSettings` / `queueSettingSync` / 恢复默认保留 `botMode` 与 `theme`；设置弹窗「Bot 模式」分组新增「Bot 通知」小节：`#displayBotNotifyAutoDone`、`#displayBotNotifyAutoFailed`、`#displayBotNotifyAsk`、`#displayBotNotifyApproval`（默认开，Bot 模式关时置灰并提示）。
- **自动化整页**（`#automationPage`）：只读提示条、规则卡（启用胶囊 / 触发描述 / 所属 Bot / 下次运行 / 最近运行 / 开关 / ⋯ 立即运行·编辑·删除）、最近运行列表（可展开 wake 事件）、刷新、新建；旧桥接 404 降级隐藏入口。
- **新建/编辑 5 步向导**（`#automationWizardModal`）：① 触发（AI 解析 `bots/ai/automation` 草稿或手动：定时/一次性/事件）→ ② 配置（名称/提示词/Bot/运行位置/写权限风险提示）→ ③ 提示词 AI 润色（`ai/polish-prompt`，预览/应用/放弃）→ ④ 执行确认 → ⑤ 确认创建；编辑从第 2 步回填且 Bot 锁定；无 `resultTo`；400 错误按字段回到对应步骤。
- **页内提醒 Bot 分流**：Bot 会话 `ask_question`/`exec_approval` → `bot_ask`/`bot_approval`（不重复通用类型）；自动 run 完成由约 30s 轮询 `bots/runs?since=`（初值 now、runId 去重、受 `botNotify` 闸控）+ live 转 idle 时**延迟重探**（最多 4 次 0/1.2/2.4/3.6s、±5s 时间窗、排除已处理 run；命中未处理 run → 记 seen 并受闸控触发，开关关闭则不发也不回落；耗尽无命中的手动回合 → 通用 done；无任何时间戳抑制）。
- **`showSystemNotice` 4 类文案**：`Grok Bridge · Bot 自动任务完成 / 失败 / 等待回答 / 等待授权`（与设备总闸 sound/vibrate/system 与门）。
- 样式仅复用 `cx-*` / `--cx-*`，暗黑兼容、390×844 移动无横向溢出；`sh demo/sync-from-control.sh` 同步。

### 2.3 App（`cursor-bridge-app`，M5）

- `internal/bridgeclient/types.go`：`NotifyPending` + `BotID/BotName`；`NotifyEvent` + `BotID/BotName/AutomationName`（omitempty）；Type 注释含 `bot_done|bot_failed`。
- `internal/app/notify_prefs.go`：`NotifyBotDone/Failed/Ask/Approval`（值 `bot_done/bot_failed/bot_ask/bot_approval`）；`notifyKinds` 8 项；`NotifyPrefs` 4 项默认 true（旧 `notifications.json` 缺字段回退默认）；`validNotifyKind` 纳入；**`saveLocked()` 写回 Types map 8 键**。
- `internal/app/notify.go`：`bot_done→NotifyBotDone`、`bot_failed→NotifyBotFailed`（按 event.ID 去重，`botrun:<runId>` 生效）；`BotID!=""` 时 `exec_approval→NotifyBotApproval`、`ask_question→NotifyBotAsk`；4 标签「Bot 自动任务完成 / Bot 自动任务失败 / Bot 等待你的回答 / Bot 等待工具授权」；标题「设备 · 标签」、正文 `botName · 会话名` 前缀（自动完成附自动化名）；`notifyTestBody` 遍历 8 类。
- `internal/app/list.go`：设置页「通知」组现有 4 开关之后插入 4 个开关（key `notifyBotDone/Failed/Ask/Approval`），首行 subtitle「仅 Bot 模式开启时会出现」。
- 测试：`go test -count=1 ./...` 90 PASS（含新增 `TestNotifyBotPendingContent`、`TestNotifyBotEventContent`、`TestReconcileBotPendingLifecycle`、`TestReconcileBotEvents`、`TestSetNotifyPrefClosesBotKind`、`TestNotifyFeedBotFields` 等）；`go vet ./...` 通过。

## 3. 真机验收发现与修复

| # | 级别 | 现象 | 根因 | 修复 |
|---|---|---|---|---|
| 1 | P0 | 隔离真机自动化 run 全部 `skipped:busy`（100ms 内），模型实际已回复；once 被误消费；无 bot_done 通知 | 设计假设 `deliveredAs` 含 QUEUE 即忙，但真实 daemon 对空闲会话正常发送也返回 `AGENT_HOST_SEND_DELIVERY_QUEUE`（消息入队立即执行） | `bot-runner.js` 删除发送后 QUEUE→skipped 分支（deliveredAs 仅诊断落盘）；`bot-scheduler.js` skipped 一律不消耗 once；单测假 control 改真实语义；设计文档修订 |
| 2 | P1 | App 同一 completed run 偶发弹两条「Bot 自动任务完成」 | feed 改写通用事件时保留 `<dbRunId>:completed`，跨 `since` 窗口后同一 run 又以合成 `botrun:<runId>` 出现，App 按 event id 去重失效 | `bot-notify.js` 统一自动化 run 事件 `id='botrun:<runs.jsonl runId>'`、`runId` 同值、单 feed 去重（改写/合成互斥）；新增跨窗口回归单测；真实 App 复测单条 |
| 3 | P1 | Web `autoDone=false` 时自动化 run 完成仍泄露通用「任务完成」；恢复后 bot_done 被抑制窗误吞（漏发） | live 探测仅 2 次/1.2s 短于 runner 2.5s 写盘滞后 → 落空写 `liveDoneAt` 并回落通用 done；`handleBotRunNotices` 按 `liveDoneAt` 20s/120s 窗口抑制后续 bot_done | 删除 `botLiveDoneAtMap`/时间抑制；`botLiveDoneNotice` 改为 4 次延迟重探（0/1.2/2.4/3.6s）；命中按 `botNotify` 闸控，关闭不发也不回落；耗尽回落通用 done |
| 4 | P2 | 手动 Bot 回合在自动化 run 终态后 20s 内完成时无任何通知（被吞） | 探测窗口 `startedAt-20000` 命中已 seen 的旧自动化 run → 静默 return，不回落通用 done | 时间窗收紧为 ±5s（`BOT_LIVE_DONE_MATCH_MS=5000`）+ 跳过已 seen run + 重探耗尽回落通用 done |

## 4. 隔离环境真机验收（13591 + 模拟器）

- **后端 API**（round 3，`/tmp/m2-iso-api-result.json`）：**69 PASS / 0 FAIL**。覆盖：鉴权与新路由、`botNotify` 读写与磁盘持久化、automations CRUD 与全部 400/404（含跨 Bot 越权）、once 定时自动触发（completed `ISO-ONCE-OK`、active=false、lastRun 更新、wake 事件）、立即运行（completed `ISO-CRON-OK`、runs 过滤/分页、wake `手动 · 立即运行`）、409 `bot_busy`、paused 与 botMode 门控 skip（`reason=paused/botmode`）、botMode 关 feed 过滤（恢复 true）、通知 feed（`type=bot_done`、`id=botrun:<runId>`、**跨窗口 id 稳定**、无通用 done 重复、skipped 不通知、手动 Bot 会话仍通用 done+botId/botName、ask_question pending 注解+应答收尾）、文件 0600 与 JSONL 合法、临时规则清理。
- **Web**（round 4，`/tmp/m2-iso-web-result.json`）：**32 PASS / 0 FAIL**。登录、4 开关双向持久化、自动化整页/5 步向导（真实 AI 解析 4.5s、润色 3.5s）/创建/立即运行/编辑回填/开关/删除、W17 捕获 bot_done 恰 1 条（`Grok Bridge · Bot 自动任务完成`）与 title 未读前缀、W17m 手动回合通用 done 恢复正常、W22 `autoDone=false` 无泄露、W23b 恢复后正常触发、移动 390×844 无溢出、console 0 / pageerror 0。
- **App 模拟器（隔离）**（`/tmp/m2-app-notify-report.md`）：A bot_done PASS、B bot_ask PASS（pending 带 botId/botName → 通知 → 回答后回收）、D 开关关闭与持久化 PASS（`notifications.json` 8 键、force-stop 重启保持）、E botMode 关闭过滤 PASS、F 失败/中断 bot_failed PASS、G 点击深链 PASS（`?shell=1&conversation=…`）；**C bot_approval 未实测**（共享 daemon 会话权限 `workspace_readonly` + deny `Shell/Mcp`，无 exec_approval）。
- 证据/截图：`/tmp/m2-iso-web-*.png`、`/tmp/m5-*.png`、`/tmp/m2-iso-report.md`。

## 5. 真实环境部署

- **备份**：`~/.local/share/magpie-cursor-bridge/backups/m2-deploy-0102-042501/control/`（覆盖的 6 个文件）。
- **覆盖**：从仓库 `control/` 拷贝 10 个文件到 `~/.local/share/magpie-cursor-bridge/releases/0.3.95-f728rL/control/`（新增 `bot-cron.js`/`bot-runner.js`/`bot-scheduler.js`/`bot-notify.js`；覆盖 `bot-store.js`/`execution-server.js`/`execution-ui-settings.js`/`execution.html`/`execution.css`/`execution-ui.js`）；逐文件 `cmp` 一致、`node --check` 通过。
- **重启**：`kill 46908` → supervisor（pid 53531）4s 拉起**新 pid 28035**（restarts=2、lastError 清空）；13590 与 tunnel-1 返回 200；日志无 `[bot]` 报错/无崩溃循环/无意外 run；真实 home 重启后未产生意外 automations/runs/events。
- **API 冒烟（真实 key + 动态码）**：`/api/execution/bots` 200（1 Bot、idle、pending 0/0）、`/bots/:id` automationsCount=0、`/bots/runs` 200 空、`/notifications` 基线正常。
- **回滚方法**：备份 6 文件拷回 release、删除新增 4 文件、`kill 28035` 等 supervisor 拉起（勿动隔离 13591 的 node 进程）。

## 6. 真实环境 Web 验收（`https://tunnel-1.230350.xyz`）

- 45 项检查 43 PASS + 2 项时序误报（非缺陷）+ 2 项可选跳过（真实手动消息、移动视口）；console / pageerror 过滤登录前 401 后为 0。
- 真实 UI 登录（key + 动态码）；4 个 Bot 通知开关默认开；关闭 `autoDone` → 真实 `execution-ui-settings.json` 中 `settings.botNotify.autoDone=false` 且 `botMode` 保持 → 恢复全 true。
- 向导 5 步真实 AI 解析 5.7s（draft kind=once）、AI 润色 4.2s；**规则 A**「真实环境自动化验证」预约 87.3s 后由真实 scheduler（15s tick）自动触发 → run completed `[REAL-BOT] REAL-AUTO-OK`、规则 `active=false/nextRunAt=null`、通知捕获 1 条「Grok Bridge · Bot 自动任务完成」（via sw；body 含 Bot 名 / 规则名 / 会话名）、title 未读前缀 `(1)`、最近运行与规则卡刷新。
- **规则 B**（cron 远期 `0 4 1 1 *`）：创建/规则卡字段/立即运行（completed `[REAL-BOT] REAL-RUN-OK`）/最近运行/编辑第 2 步回填（Bot 锁定）/改名保存/开关 off+on/删除确认全通过。
- 清理与最终状态：临时规则全部删除；真实 home `botMode.enabled=true`、`botNotify` 全 true（settings version 836）、`automations.json` 空、runs 2 条 completed 无悬挂、Bot 未 paused、Home Chat `b2f9a6cb-…` 保留。
- 证据：`/tmp/m2-real-web-*.png`（25 张）、`/tmp/m2-real-web-result.json`、`/tmp/m2-real-deploy-report.md`。

## 7. 真实环境 App 验收（模拟器切 `RealBridge`）

- **A 真实 Bot 自动任务完成 PASS**：临时规则立即运行 → run `r-1798836127967-12c0` completed `[REAL-BOT] REAL-APP-OK` → App 通知 `RealBridge · Bot 自动任务完成` / `“M1 真机测试员 · 真机 UI 新建 Home Ch…”已完成（真实App通知验证）`，tag 哈希为 `sha1("botrun:r-1798836127967-12c0")`；20s 复核仍仅 1 条（双 id 修复真实验证通过）。
- **B Bot 等待你的回答 PASS**：真实 ask_question（6.4s，question `REAL-ASK-OK`）→ `RealBridge · Bot 等待你的回答` → API 回答 → 回合收尾、pending 清空、通知回收。
- **C 手动通用 done PASS**：`RealBridge · 任务完成`，正文带 `M1 真机测试员 ·` 前缀（手动 Bot 回合不走 Bot 类型）。
- **D bot_approval 未实测**：plan 模式模型拒绝执行 shell；agent 模式 shell 被真实 daemon 权限配置直接拦截，未出现 `exec_approval`（与隔离一致）。
- **E 收尾 PASS**：临时规则 DELETE；真实 home `automations` 空、`botMode=true`、`botNotify` 全 true、Bot 未 paused/idle/pending 0、无 running（本次 2 条 completed run 保留）；App 保持 `RealBridge` 为当前设备，模拟器已关闭（App 数据保留）。
- 观察：Android 单包 50 条通知上限（通知栏堆满后新通知被系统静默拒绝，测试需先清理）；共享 `bridge.db` 导致跨设备前缀通知噪声；Home Chat 历史长标题导致正文字符串截断。
- 证据：`/tmp/m5-dumpsys-*.txt`、`/tmp/m5-*-notification.png` / `/tmp/m5-A-notification.png` 等、`/tmp/m2-real-app-report.md`。

## 8. 自动化测试

- 桥接仓 `npm test`：**1197 项 / 1167 通过 / 0 失败 / 30 skipped**（skipped 为既有 Windows 专用用例）。新增 `test/bot-cron.test.js`(6)、`bot-runner.test.js`(16)、`bot-scheduler.test.js`(11)、`bot-notify.test.js`(12)、`bot-integration.test.js`(6)、`bot-store.test.js` +9、`execution-ui-settings.test.js` botNotify、`execution.test.js` M2 静态断言（4 开关、自动化页/向导、`runs?since` 轮询、通知文案、`botNotify` 闸控等）。
- App 仓 `go test -count=1 ./...`：90 PASS / 0 FAIL；`go vet ./...` 通过。
- `demo/` 已 `sh demo/sync-from-control.sh` 同步。

## 9. 当前环境状态与遗留

- **真实环境**：执行服务 pid 28035（13590；supervisor 53531，restarts=2）；`botMode.enabled=true`、`botNotify` 全 true；`automations.json` 空；`runs.jsonl` 4 条 completed（真实 Web 2 + 真实 App 2）与 `events.jsonl` 保留；真实 Bot「M1 真机测试员」与 Home Chat `b2f9a6cb-…` 保留；模拟器已关闭；备份与回滚见 §5。
- **隔离环境**：13591 pid 72405 保留运行；`botMode=true`、`botNotify` 全 true、临时规则 0、Bot idle；`docs/` 与测试产物见 `/tmp/m2-iso-*`。
- **遗留与观察**：
  - `bot_approval` 真机未实测（共享 daemon 会话权限 `workspace_readonly` + deny `Shell/Mcp`，未触发 exec_approval；App 映射与桥接 feed 由单测覆盖），需在支持 exec-approval 的权限配置下补测。
  - Web 页内提醒存在理论低概率竞态：若 30s `runs` 轮询恰在 live 重探期间先处理并 seen 该 run，重探排除 seen 后 4 次耗尽可能回落通用 done，与已触发 bot_done 形成双通知（round 4 多次运行未复现）。
  - Android 单包 50 条通知上限（系统行为）；App 设置页开关行仅右侧 Switch 可点（既有 UI）；Home Chat 历史长标题正文截断。
  - **未纳入本批**：M3 剩余（待办聚合页与入口、`homeSections.showBots`、功能菜单 `bot/automation` 显示配置、会话 summary Bot 首行与 Chat 切换、chatMore 项、唤醒来源胶囊、4 步创建向导整页、上下文来源 Bot 组、语音绑定 `botId`、hooks 管理页）；M4 事件与渠道（webhook / GitHub 轮询 / hooks / connectors）；M6 二期（候选记忆 / tidy-up / 只读记忆工具通道）。
  - **发版**：按此前约定「功能完整后再发版」；当前真实环境为本地开发态部署，正式版升级会覆盖 release。

## 10. 提交

- 桥接仓 `feat/bot-mode`：`6a23612` `feat(bot-mode): 实施 M2 自动化与通知（桥接/Web）并完成隔离与真实环境双端验收`（M2 后端/前端/设计修订/测试/demo）。
- App 仓 `feat/bot-mode`：`3e1ab5d` `feat(bot-mode): 实施 M5 四类 Bot 通知与开关`（4 类通知、4 开关、持久化与测试）。
- `master` / `main` 未动；未构建发布。
