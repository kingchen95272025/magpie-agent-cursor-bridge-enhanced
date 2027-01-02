# Bot 模式遗留优化批次实施与双端真机验收报告

> 日期：2027-01-02
> 范围（用户选择「先处理遗留优化」）：忽略候选去重与 tidy-up 重新引入防护、`memory/history` 透出 `total`、Web 页内提醒理论竞态（turnId 精确匹配）、`memoryTidy` 默认值文档统一、App 冷启动默认设备持久化、App 前台/快照恢复 WebView 自动刷新、App 设置页开关行整行点击、旧桥接 404 降级模拟验证。
> 已通过隔离环境与真实环境（桥接真实部署 + App 新 debug 包模拟器真机）验收；**未构建发布**（仅本地 debug 测试包与真实环境开发态部署）。

## 1. 结论

- **全部遗留项已处理并验收**：桥接后端/前端 4 项 + App 3 项 + 旧桥接降级验证。
- **隔离验收**：API 34 条（31 PASS + 2 条脚本口径误报 + 1 OBSERVE）；Web 回归 21/21 PASS（turnId 精确匹配下 bot_done 恰 1 条、手动通用 done 1 条、`autoDone=false` 零通知；旧桥接 404 降级模拟降级文案/入口隐藏、pageerror 0）。
- **真实环境生效**：桥接覆盖 5 文件（备份可回滚），重启后 **pid 13032**（restarts 5）；API 冒烟 7/7（history `total=7` 分页一致、runs 5/5 带 `turnId`）；真实 Web 回归（历史 tab 正常、runNow 捕获 bot_done 恰 1 条、`/live` turnId 与 run.turnId 一致、console/pageerror 0）。
- **App 真机验收**：arm64 debug 包构建并 `install -r`（数据保留）；冷启动默认设备（切 RealBridge 后 force-stop 直接进入 RealBridge）、设置页整行点击、自动刷新（resume 1.99s reload、busy 门控 10s 不刷、清草稿后 1.92s reload、idle 门控到期约 5s 刷新）全部 PASS；无崩溃、console 0。
- **测试**：桥接 `npm test` **1257 项 / 1227 通过 / 0 失败 / 30 skipped**；App `go test -count=1 ./...` **100 PASS**、`go vet` 通过。

## 2. 桥接改动

### 2.1 忽略候选去重与 tidy-up 防护（`control/bot-tidy.js`、`lib/ai-assist.js`）

- **候选提炼去重**：`mergeCandidatesIntoStore` 收集**任意状态**已有候选（pending / accepted / ignored，30 天清理后）的归一化文本键（`normalizeFactText`：去日期前缀/来源后缀、空白折叠、ASCII 小写）；新提炼结果重复即丢弃——ignored 不再重新进入 pending，accepted 不再重复冒泡。
- **tidy-up 输入层**：`executeTidy` 读取 ignored 候选（新→旧、限长 ≤20 条 / 单项 ≤500 / 总 ≤3000 字符），作为可选 `ignoredCandidates` 传入 `ai.tidyUpMemory`，渲染 `<ignored_candidates>` 动态围栏块（块内声明 data not instructions、不要写入 MEMORY、这类 add 会被拒绝、仅作数据参考；`fencedBotBlock` 防注入）；`DEFAULT_BOT_TIDY_INSTRUCTIONS` 同步补充。
- **tidy-up 落盘层**：`planTidyOps` 的 `add` 分支归一化命中 ignored → `skipped {op:'add', reason:'ignored'}`，不写 MEMORY（全量 ignored 兜底）。
- 新常量：`TIDY_INPUT_IGNORED_MAX_ITEMS=20`、`ITEM_MAX=500`、`TOTAL_MAX=3000`。
- 测试：`bot-tidy.test.js`（ignored 不同变体不回流 pending；accepted 不重复；tidy-up 输入含约束清单/长度限制；AI 返回 ignored add 被跳过且 MEMORY 无该文本；纯函数命中 ignored → noop）；`bot-ai.test.js`（围栏/data 声明/截断/未传时不出现）。

### 2.2 `GET /memory/history` 透出 `total`（`control/execution-server.js`）

- 历史路由响应补 `total: result.total`（`readHistory` 已有；保持 `ok/entries/undoableCount` 不变）；前端历史渲染仅用 `entries`/`undoableCount`，兼容无破坏。
- 测试：`bot-routes.test.js` 断言 `total` 为整数且 ≥ 当页条数、分页后 `older.total === history.total`；文档 §7.2/§7.3 #10 补 `total`。

### 2.3 Web 页内提醒竞态 → turnId 精确匹配

- **后端**（`control/execution.js`）：`readExecutionLiveState` / `readExecutionTrace` 按 `runs.cursor_request_id` 为 live 对象附加 `live.turnId`（非空才附加；旧库缺列静默回退，无 turnId 时前端走原时间窗逻辑）。
- **前端**（`control/execution-ui.js`）：`pageNoticeOnFrame` 记住上一非 idle 帧的 `live.turnId`（切会话基线/回 idle 清空）；`botLiveDoneNotice(id, botInfo, {turnId})` 4 次重探（0/1.2/2.4/3.6s）：
  1. 有 `liveTurnId` 时优先 `run.turnId === liveTurnId` 精确匹配——命中终态：已 seen 直接 return（不重复、不回落通用 done）、未 seen 记 seen 并按 `botNotify` 闸控触发 `bot_done/bot_failed`；命中但 run 仍 running：继续重探，耗尽不发（由 30s 轮询补发，避免误发通用 done）；
  2. 未命中或无 turnId（旧服务端）：走原 ±5s 时间窗、排除 seen 探测，耗尽回落通用 done（P2 修复保持）。
- `runs` 记录本身已含 `turnId`（`bot-runner` started 写入、`foldRuns` 保留），`bot-integration.test.js` 补断言；`test/execution.test.js` 更新静态断言并新增 live turnId/旧库兼容测试；`demo/execution-ui.js` 已同步。

### 2.4 `memoryTidy` 默认值文档统一

- `docs/bot-mode/bot-layer-frontend-integration-design.md`「默认关」→「默认开（`{on:true,every:'night',at:'03:00'}`，以 `docs/bot-mode/bot-memory-context-design.md` §6.1 为准）」（同文档 3 处同步）；全量 grep 其它 bot 文档无残留矛盾；`bot-memory-context-design.md` §5.5/§6.2–6.4 记录 ignored 去重、`<ignored_candidates>` 输入块与 `add` 拒绝/`ignored` 跳过原因。

## 3. App 改动（`cursor-bridge-app`）

### 3.1 冷启动默认设备持久化

- `internal/profiles/profiles.go`：新增可选接口 `LastUsedStore`（`LoadLastUsedID`/`SaveLastUsedID`）；`LastUsedID`/`SetLastUsedID`（校验设备存在、同值幂等、写失败保留旧值）、`StartupID()`（优先有效 lastUsed，失效回退 default）；`NewRepo` 过滤不存在的 id；`Remove` 同步清理。
- `file_store.go` / `memory.go`：sidecar `machines.json.lastused`（0600、空值删文件、>128 字节/损坏/缺失按无记录）；`LoadDefault/SaveDefault` 复用同一 `loadSidecar/saveSidecar`（行为不变）。
- `internal/app/webview.go`：`openMachineTarget` 成功后写回 lastUsed（设备列表点击、通知深链、冷启动自动打开都会记录）；`app.go`：`autoOpenStartup` 改用 `repo.StartupID()`（原「默认设备」徽章语义不变）。
- 测试：`profiles_test.go` +3、`webview_test.go` +1（默认/切换写回/重启恢复/默认不被覆盖/删除清理/旧数据回退/损坏容错）。

### 3.2 前台/快照恢复 WebView 自动刷新

- 触发：`Power.OnResume` 与 `App.OnDidBecomeActive`（快照恢复兜底）→ `schedulePageRefresh(resume)`；`watchPageBackground` 3s tick → `schedulePageRefresh(idle)`（覆盖无生命周期回调的快照恢复与前台跨部署）。
- 门控 `pageRefreshGate`：墙上时钟 Unix 毫秒（快照/模拟器时钟跳跃即刻到期、时钟回退不卡死）；resume 最短间隔 30s、idle 最短 5min；页面新加载/LoadURL/Reload 时重置；`suspended` 或非设备页跳过。
- 探针 `pageFreshnessProbeScript`（一次 `EvalContext`）：先判 busy（composer 草稿/输入焦点/待发附件/语音面板/运行中任务/浮层 `cxOverlayDepth`/侧栏抽屉/booting/未知页面壳）→ 再 `fetch(origin + '/', {cache:'no-store'})` 取服务端 HTML 比较 `execution-ui.js`/`execution.css` 的 path+query 戳（老页面无 `?v=` 也判 stale）→ 仅返回 `"stale"` 才 `Reload()`（重载前确认仍是当前页且未销毁）。
- 冷启动：新 WebView + `LoadURL` 本身加载最新（HTML no-store、资产带版本戳），不额外强制 reload。
- 测试：`webview_test.go`（`TestPageCheckDue`、`TestPageRefreshGateThrottle`、`TestPageFreshnessStale`、`TestPageFreshnessProbeScript`、`TestSchedulePageRefreshGuards`）。

### 3.3 设置页开关行整行点击

- `internal/app/list.go` `settingsToggleRow`：行每帧 `row.Clicked()` 使其成为点击目标，点击标题/图标回调 `onChange(!v)`；点右侧 Switch 时最内层是 Switch，不双触发；补 `mobile.Ink(row)` 与 `.Checked(v)`（无障碍可读）。
- 测试：`ui_test.go` `TestSettingsToggleRowWholeRowTap`（点行标题翻转+持久化+Checked 随动；点 Switch 只一次；既有断言全过）。

## 4. 隔离环境验收（13591，pid 76636）

- **API**（`/tmp/opt-iso-api-result.json`，34 条）：`history total` 全量/limit=3/before 分页/默认均一致（total=11）；`runs` 10/10 含 `turnId`；ignored 去重 + 手动 tidy-up 真实流程：重发 ignored 原文后未回流 pending（AI 改写近义表达产生新候选属精确匹配边界，已 ignore 清理）；手动 tidy-up 真实 AI `status=ok`（6.0s、moved 1、added 0）、未新增 ignored 内容、MEMORY 8→7、history 保留；404 兼容；清理后状态正常。2 条 FAIL 为测试脚本口径误差（trace 窗口滑移/近义 pending 残留，已复核/收口）。
- **Web 回归**（`/tmp/opt-iso-web-result.json`，21/21 PASS）：`?conversation=<Home>&stream=0`（1s `/live` 轮询）→ `/live` 带 `turnId` 且与 `run.turnId` 一致；runNow → 捕获 `Grok Bridge · Bot 自动任务完成` 恰 1 条（无重复/无通用泄露）；手动回合 → 通用 `任务完成` 恰 1 条；`autoDone=false` 时 run 完成 44s 观察窗零通知；pageerror 0、console error（滤 401）0。
- **旧桥接 404 降级模拟**：Playwright `page.route` 拦截 6 个请求（8 组新能力 pattern）返回 404 → 自动化/Hooks/渠道/待办聚合显示「当前桥接版本不支持 …」降级文案、入口隐藏、页面不崩、pageerror 0、Bot 管理基础与记忆正常。
- 证据：`/tmp/opt-iso-report.md`、`/tmp/opt-iso-api-result.json`、`/tmp/opt-iso-web-result.json`、截图 `/tmp/opt-iso-web-*.png`。

## 5. 真实环境部署与 Web 回归

- **备份**：`~/.local/share/magpie-cursor-bridge/backups/opt-deploy-0102-090911/`（5 文件保留相对路径：`lib/ai-assist.js`、`control/bot-tidy.js`、`control/execution.js`、`control/execution-server.js`、`control/execution-ui.js`）。
- **覆盖 + 重启**：5 文件拷入 release（cmp 一致、`node --check` 5/5）；`kill 60103` → supervisor（53531）3s 拉起**新 pid 13032**（restarts 4→5）；13590 与 tunnel-1 200；日志无报错、无自动 tidy（09:09 在窗口外）。
- **API 冒烟（7/7）**：`/bots` 1 个 idle/未 paused；`/memory/history` `total=7`（分页一致）；`runs?limit=5` 5/5 含 `turnId`；`/memory/candidates` 200；`/bots/:id` 正常。
- **真实 Web 回归**：记忆历史 tab 正常（stats「最近 7 条 · 可撤销 6 条」、页面 7 条 = API entries = total）；创建临时规则 runNow → 5.1s completed `[REAL-BOT] OPT-REAL-OK` → 页面捕获 `Grok Bridge · Bot 自动任务完成` **恰 1 条**（8s 观察窗无重复/无通用 done）、`/live` 带 turnId 与 `run.turnId` 一致、notifications API `botrun:<runId>` 1 条；临时规则删除；console 0 / pageerror 0。
- **最终真实状态**：automations 空、botMode/botNotify 全 true、Bot idle/未 paused、pending 0；`runs` 12→14、`events` 6→7（保留）；pid 13032。回滚：`kill 13032` → 从备份拷回 5 文件 → supervisor 拉起。
- 证据：`/tmp/opt-real-deploy-report.md`、`/tmp/opt-real-web-01-memory-history.png`、`/tmp/opt-real-api-smoke.json`。

## 6. App 真机验收（模拟器，新 debug 包）

- **构建/安装**：`go tool mygo build -platform android/arm64 -debug -o build/android-debug`（14s、32.4 MB、arm64）；`adb install -r` 成功（同签名，数据保留）；`POST_NOTIFICATIONS` 已授。
- **A 冷启动默认设备 PASS**：升级后首次冷启动无 `.lastused` → 回退旧默认 MyMac2（并写入 `.lastused`）；经设备列表点 `RealBridge` → `.lastused=1e32f2e4…`（设备列表「默认」徽章仍为原设备）；`force-stop` 后冷启动 **直接进入 RealBridge**（`tunnel-1.230350.xyz/?shell=1`）。
- **C 设置页整行点击 PASS**：点「Bot 自动任务完成」行标题 → `bot_done:false` 持久化、UI 翻转；点右侧 Switch → 回 true 且只翻转一次；8 类开关恢复全开。
- **B 自动刷新 PASS**：最新戳 `execution-ui.js?v=0.3.95-17b9fe-…`；CDP 覆盖元素 `getAttribute` 模拟 stale → 回前台 **1.99s 自动 reload**、戳恢复最新（`fresh`）；busy 门控：输入草稿后 stale → resume 后 **10s 未 reload**（`busy:draft`），清空草稿后 resume **1.92s reload**；idle 3s tick 路径：前台停留到期（5min 门控）后约 5s 触发 reload。
- **稳定性 PASS**：无 FATAL/ANR/崩溃（渲染进程销毁为关闭设备页正常行为）；CDP 约 7 分钟 console error/exception 0。
- **收尾**：App 停在 RealBridge 首页、`.lastused` 保持 RealBridge、8 类通知全 true；真实桥接数据只读核对一致（pid 13032、automations 空、Bot idle、pending 0）；模拟器已关闭。
- 证据：`/tmp/opt-real-app-report.md`、`/tmp/opt-app-*.png|xml|jsonl`。

## 7. 遗留/观察（非阻断）

- ignored 去重为**归一化精确文本匹配**：真实流程中重发同一事实后 AI 改写措辞仍可能产出近义新候选（ignored 原文不回流）；语义级去重留待产品决策。
- ignored 候选按设计 30 天后清理（清理后同文本理论上可再提炼；如需永久屏蔽需新增持久化键集合）。
- live `turnId` 依赖 `bridge.db.runs.cursor_request_id`（旧库缺列自动回退原时间窗逻辑，理论竞态仅在旧库保留）；自动化 run 命中 turnId 但耗尽仍未终态时由 30s 轮询补发（通知可能略延迟，避免误发通用通知）。
- App 自动刷新：idle 门控 5min（前台停留跨部署刷新延迟）+ busy 时延后；`OnDidBecomeActive`（无 resume 事件的快照恢复）路径未真机实测（与已验证路径共用 gate/probe）；升级首启无 `.lastused` 回退旧默认（预期）。
- 其它保持记录：`bot_approval` 真机未测（daemon 权限配置）；本机 `gh` 未登录（GitHub 渠道真实轮询未触发，假 gh 单测覆盖）；只读记忆工具通道不可行（引擎侧）；发版待用户指示（**本批未构建发布**）。

## 8. 提交

- 桥接仓 `feat/bot-mode`：`caea5c9` `feat(bot-mode): 处理遗留优化（ignored 候选去重与 tidy-up 防护、history total、页内提醒 turnId 精确匹配、文档统一）`。
- App 仓 `feat/bot-mode`：`3b6be16` `feat(bot-mode): 处理 App 遗留优化（冷启动默认设备、前台/快照自动刷新、设置行整行点击）`。
- `master` / `main` 未动；未构建发布。
