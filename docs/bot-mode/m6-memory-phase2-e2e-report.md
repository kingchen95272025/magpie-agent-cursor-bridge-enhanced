# Bot 模式 M6 记忆二期（tidy-up + 候选记忆）实施与双环境真机验收报告

> 日期：2027-01-02
> 范围：M6 阶段二记忆增强（`control/bot-tidy.js`、`lib/ai-assist.js` 两个新 AI 方法、tidy-up 调度/校验/应用/撤销/失败自动关闭与通知、候选记忆提炼与采纳/忽略、Bot 设置页记忆页签二期 UI 与主题编辑、只读记忆工具通道 spike）。
> 已在隔离环境（13591）完成 API + Web 真机验收，部署到真实 release 并在真实公网（`https://tunnel-1.230350.xyz`，真实 key + 动态码）完成 Web 与 Android 模拟器 App 真机验收。
> 分支：桥接仓 `feat/bot-mode`（`master` 未动，未构建发版）。

## 1. 结论

- **功能完成**：tidy-up 每晚自动整理（独立 60s 调度、窗口 03:00–08:00 + 抖动、校验/保护/应用/撤销、连续失败 10 次自动关闭并通知）、候选记忆提炼（回合终态 + 防抖 + 采纳/忽略，不自动写入）、记忆页二期 UI（整理设置/外发说明/上次摘要/立即整理/候选区/主题新建编辑）；只读记忆工具通道 spike 结论为**不可行（留待引擎侧支持）**，已写入 `docs/bot-mode/bot-memory-context-design.md §4.6` 末尾。
- **隔离验收**：API **42/42 PASS**（真实 AI 候选产出并采纳/忽略、手动 tidy-up 真实 `status=ok` → 撤销回滚 MEMORY、`archive.md` 保留、文件 0600）；Web 二期 UI 全部通过（W2 自定义 select picker 脚本适配后 8/8；console 1 条为故意触发密钥 409 的预期业务拒绝）。
- **真实环境生效**：release 覆盖 10 文件（备份可回滚），重启后 supervisor 拉起 **新 pid 60103**；重启 tick 命中 03:00–08:00 窗口自动执行一次真实 tidy-up（`status=noop`、MEMORY 未变）；真实 API 38/38 PASS；真实公网 Web 全项通过（含真实 AI tidy-up `ok` → 历史 tidy-up 条目 → **真实 UI 撤销**）；真实 App 记忆页二期 4/4 PASS（只读）。
- **测试**：桥接 `npm test` **1253 项 / 1223 通过 / 0 失败 / 30 skipped**；App 无改动。
- **观察（非阻断）**：被忽略的候选文本在后续回合可能被再次提炼（真实环境出现一次，已用产品 undo 回滚）；`GET /memory/history` 未透出 `total`；`tidyUp` 定时失败自动关闭/`not_connected` 等由单测覆盖（真机未触发）。

## 2. 实施内容

### 2.1 后端

| 文件 | 行数 | 说明 |
|---|---|---|
| `control/bot-tidy.js`（新） | 1610 | tidy-up 独立调度（60s tick、unref；窗口 03:00–08:00 本机时区 + `sha256(botId)%3600000` 抖动；`night` 每日≤1 / `week` 距上次成功≥6 天；slot 去重；超时 10min；跳过 botMode 关/paused/忙碌/no_model/idle/asleep）；手动 `runNow`（忽略 botMode/paused/on）；输入组装（MEMORY 全行带 `L<n>#<hash4>`、主题单≤3000 总≤12000、归档尾≤6000、最近会话 ≤10chat×2000 总≤12000）；计划校验（op 级跳过 `badRef/protected/secret/badTopic`、`tooManyAdded` 裁剪、`duplicate`；整轮拒绝 `tooManyRemoved/tooManyFiled/tooLong`；`changed` 不计失败；`noOp`/`notApplied`/`timedOut`）；保护规则（无日期行/密钥行、add 新行不可被引用、移出≤25% 至少 1 行、归档/主题≤20 行/晚、add≤6 条/晚、目标~60 行硬限 200）；应用顺序（快照→校验→并发 hash 检查→侧文件 archive/topic→原子替换 MEMORY→history `kind:'tidy-up'`→摘要 `tidyUp.last`）；失败 10 次自动 `on:false`+`turnedOff:true`；候选提炼（同 Bot 串行 60s 防抖、输入转录≤3000+MEMORY≤3000+SOUL≤500、超时 45s、输出≤5/≤500、去重/密钥丢弃、pending≤20、keep 100、ignored 30 天）；`watchTurn` 手动/语音回合终态轮询 |
| `lib/ai-assist.js`（改） | +321 | `tidyUpMemory` / `extractMemoryCandidates`（内部 complete、独立超时/maxTokens、连接检查、围栏与清洗）；`checkConnection` |
| `control/bot-memory.js`（改） | +45 | `applyTidyUpResult`（再次 hash 校验 + 上限 + 原子替换 MEMORY + history `{kind:'tidy-up'}`；撤销只回滚 MEMORY） |
| `control/bot-store.js`（改） | +147 | bots.json 归一化 `memoryTidy:{on:true,every:'night',at:'03:00'}`、`memoryAutoCapture:false`、`tidyUp` 状态；`updateBotTidyState`；候选文件读写（`bots/<id>/memory-candidates.json`，0600） |
| `control/bot-runner.js`（改） | +15 | 可选 `onRunFinished` 回调（自动 run 终态触发候选提炼入队） |
| `control/bot-notify.js`（改） | +31 | 合成 tidy-up 自动关闭失败事件 `id:tidyup:<botId>:<at>`（`type:bot_failed`、`automationName:'记忆整理'`、一次、window/botMode 过滤） |
| `control/execution-server.js`（改） | +118 | tidy-up / candidates 路由；`GET /bots/:id` 增 `tidyUp:{setting,last,running,failureCount,turnedOff}`；`PATCH /bots/:id` 支持 `memoryTidy`/`memoryAutoCapture`；bot-tidy 生命周期（listen/close）；手动/语音/自动回合终态挂钩候选提炼 |

**新增 API**（`/api/execution`，错误格式 `{ok:false,code,error}`）：

- `POST /bots/:id/memory/tidy-up` → `202 {ok:true,running:true}`；`409 tidy_running` / `bot_busy`；`503 not_connected`；`404 bot_not_found`（不产生 `runs.jsonl` run；忽略 botMode/paused）
- `GET /bots/:id/memory/candidates`（可选 `?status=pending|accepted|ignored`）→ `{ok,candidates[],pending,pendingMax:20,updatedAt}`
- `POST /bots/:id/memory/candidates/:cid/accept` → `{ok,candidate(status:'accepted'),entry,memory}`（写 MEMORY + history `kind:'ai'`、source「AI 提炼」）；`409 candidate_not_pending` / `memory_duplicate` / `memory_full`；`404 candidate_not_found`
- `POST /bots/:id/memory/candidates/:cid/ignore` → `{ok,candidate(status:'ignored')}`；`409 candidate_not_pending`
- `GET /bots/:id`：`tidyUp {setting,last,running,failureCount,turnedOff}`、`bot.memoryTidy`、`bot.memoryAutoCapture`
- `PATCH /bots/:id`：接受 `memoryTidy`（可部分合并；`on:boolean`、`every:'night'|'week'`、`at:HH:MM`）与 `memoryAutoCapture:boolean`；非法 400 `invalid_request`

**数据**：`bots.json` 新字段 `memoryTidy`（默认 `{on:true,every:'night',at:'03:00'}`）、`memoryAutoCapture`（默认 false）、`tidyUp:{last,failureCount,turnedOff,slot,...}`；`tidyUp.last` = `{at,tookMs,chats,status:'ok'|'noop'|'failed'|'changed'|'timed_out',error?,learned[],replaced[],filed:[{topic,count}],moved,merged,skipped[]}`；`bots/<id>/memory-candidates.json`（0600）。

### 2.2 前端（记忆页二期 + 主题编辑）

- **整理设置**：`#botMemTidyOn`、`#botMemTidyEvery`（night/week，走自定义 picker）、`#botMemTidyAt`（默认 03:00）、`#botMemTidySave`；开关旁**外发说明**（MEMORY/主题摘要/归档片段/最近会话转录、限额与 10 分钟超时）；`turnedOff` 黄条提示 + `#botMemTidyReenable`「重新开启」。
- **上次整理摘要** `#botMemTidyLast`：状态 chip（已整理/无需整理/整理失败/已放弃/整理超时）、时间、耗时、读取会话数、指标胶囊（新增/替换移出/移动/合并/跳过）、`learned/replaced/filed/skipped` 分节；空态。
- **立即整理** `#botMemTidyRun`：202 后按钮「整理中…」+ `#botMemTidyRunning` 提示 + 每 3s 轮询 `GET /bots/:id`（上限 200 次，重开设置自动续轮询）；409 `tidy_running`/`bot_busy`、503 `not_connected` 友好提示；完成后 toast 并按 `last.status` 反馈、刷新记忆/历史/候选。
- **候选记忆** `#botMemCandidates/#botMemCaptureToggle/#botMemCandList/#botMemCandCount`：pending 卡（text/date/reason/来源会话）→「采纳」/「忽略」；`memoryAutoCapture` 开关（说明仅生成候选不自动写入）；空态（开关开/关文案不同）。
- **主题新建/编辑**：`#botMemTopicNew` 新建 `#botTopicEditBox`（名称 + 内容 textarea + 字数 + 错误提示 + 保存）；查看弹层新增「编辑」；`archive.md` 保持只读；非法名/密钥/超限错误提示。
- **旧桥接降级**：candidates/tidy-up 404 时隐藏二期区块，不报错。
- 样式仅 `cx-*` / `--cx-*`；暗黑与 390×844 移动端无横向溢出；`demo/` 同步。

### 2.3 只读记忆工具通道 spike（§4.6）

**结论：不可行，留待引擎侧支持**——`control/agent-host.js` 仅暴露 SendAction/Interrupt/交互响应等，无工具 schema 注入或工具调用回流桥接的通道；skills/commands 只是发给 Cursor 的文本；MCP 是 Cursor/daemon 全局配置，无法按 Bot 会话动态注入或由 Bot 模式门控。需 `cursor-byok-enhanced` 提供自定义只读工具通道后再按 §4.6 约束实现 `bot_memory_search`/`bot_memory_read`。已写入 `docs/bot-mode/bot-memory-context-design.md §4.6` 末尾。

## 3. 隔离环境验收（13591）

- **环境重启**：kill 63999 → 新 pid 33249；新路由与启动日志正常。重启时 07:22 落在窗口内，tick 自动执行一次真实 tidy-up（`status=noop`，2.26s），符合设计。
- **API（`/tmp/m6-iso-api-result.json`）**：**42/42 PASS**。候选：真实 AI 产出 1 条（偏好：先给结论再给理由、称呼队长）→ accept 200（`source:'AI 提炼'`、history `kind:'ai'`）→ 重复 409 `candidate_not_pending`、不存在 cid 404、status 过滤/非法 400；手动 tidy-up：202 → 并发 409 `tidy_running` → 真实 AI **`status=ok`**（6.0s、merged 1、moved 1、replaced 1）→ 旧行入 `memory/archive.md`、history `kind:'tidy-up'` → **undo 200，MEMORY 完全回滚、archive.md 保留**；`memory-candidates.json` 0600；404 `bot_not_found`；清理后 autoCapture=false/设置默认/pending 0/idle。
- **Web（`/tmp/m6-iso-web-result.json`）**：W0/W1/W3–W7 PASS（二期区块渲染与外发文案；整理设置保存回显（W2 因原生 select 被自定义 picker 增强，脚本适配后 6/6 PASS）；`memoryAutoCapture` 开关；真实两轮候选产生→卡片→忽略→空态、第二轮重复→采纳→记忆/历史刷新；立即整理真实 ok（8.1s、learned 1、「已整理｜耗时 7.3 秒｜新增 1 条｜替换/移出 1 条｜移动 1 行｜合并 1 组」+历史 tidy-up 撤销按钮）；主题新建/查看/编辑/重开/非法名/密钥拒绝；390×844 无横向溢出；W8 残留候选清理后达标）；console 1 条为故意触发密钥 409 的预期业务拒绝，pageerror 0。
- 证据/截图：`/tmp/m6-iso-report.md`、`/tmp/m6-iso-web-*.png`、`/tmp/m6-iso-api-result.json`、`/tmp/m6-iso-web-result.json`。

## 4. 真实环境部署

- **备份**：`~/.local/share/magpie-cursor-bridge/backups/m6-deploy-0102-074223/`（保留相对路径的 9 个文件：`lib/ai-assist.js`、`control/bot-memory.js`、`bot-notify.js`、`bot-runner.js`、`bot-store.js`、`execution-server.js`、`execution.html`、`execution.css`、`execution-ui.js`）。
- **覆盖**：从仓库拷贝 10 文件到 release：新增 `control/bot-tidy.js` + 覆盖 9 文件（cmp 一致、`.js` 语法检查通过）。
- **重启**：`kill 29792` → supervisor（pid 53531）拉起**新 pid 60103**（restart #4）；13590 与 tunnel-1 `/healthz` 200；日志无 bot-tidy/candidate 报错、无重启循环。
- **自动整理真机首次生效**：重启 tick 命中 03:00–08:00 窗口（07:42:31）→ 对真实 Bot 自动执行 tidy-up → `status=noop`（tookMs 2974、chats 4、无变更）；真实 Bot 归一化补全 `memoryTidy={on:true,every:'night',at:'03:00'}`、`memoryAutoCapture=false`、`tidyUp`。
- **API 冒烟/验收（38/38 PASS）**：详情/默认；PATCH 校验（week/03:30 回读、非法 400、恢复默认、autoCapture=true 回读）；真实候选（真实 AI 产出 2 条：偏好「老板/先结论后理由」+ Plan 模式 shell 限制 → 采纳 1 条（`source:'AI 提炼'`、history `kind:'ai'`）、留 1 条 pending 给 Web；重复/错误状态 409、不存在 404、过滤）；手动 tidy-up（202 → 并发 409 → 3.0s `status=noop`）；文件 0600/字段/404；清理（autoCapture=false、设置默认、idle、pending 0、runs 12 行/events 6 行未变）。
- **回滚**：备份 9 文件拷回 + 删除 `control/bot-tidy.js` + `kill 60103` 等 supervisor 拉起；数据快照 `/tmp/m6-real-baseline/`；测试新增 `memory-candidates.json` 与 `memory/real-env-memo.md` 可删。

## 5. 真实公网 Web 验收（`https://tunnel-1.230350.xyz`）

- W0 真实 UI 登录（key + 动态码；尝试 1 次成功）；W1 二期区块渲染/外发说明/上次摘要（截图 `/tmp/m6-real-web-01-memory-phase2.png`）；W2 整理设置真实保存回显（自定义 select picker；聚焦复验 8/8：每周 + 03:30 → 恢复每晚 + 03:00）；W3 `memoryAutoCapture` 开关；W4 候选卡片：采纳 API 遗留 pending（toast/记忆新增/history ai），再发消息制造 Neovim 候选 → 页面忽略（toast/ignored/空态）→ 关闭开关（API false）。
- **W5 立即整理**：点 `#botMemTidyRun` → 「整理中…」/提示条 → 5.6s 完成，真实 AI **`status=ok`**（tookMs 4939、learned 1 Neovim）→ toast 与 `#botMemTidyLast` 更新（「已整理｜01/02 07:50｜耗时 4.9 秒｜新增 1 条｜…」）；历史 6 条含「记忆整理」+ 撤销按钮（截图 `03-*`、`04a-*`）。
- **W5 补：真实 UI 撤销**：点击「撤销」→ toast「已撤销」、MEMORY 6→5 条（Neovim 移除）、history 新增 `undo`（of tidy-up）、原 tidy-up 行撤销按钮消失、主题保留（截图 `04b-history-undone.png`）——撤销分支真机补齐。
- W6 主题：新建 `real-env-memo.md` → 查看 → 编辑 → 重开持久（保留）；W7 移动 390×844 无布局溢出；W8 最终状态合规、console 0 / pageerror 0。
- 证据：`/tmp/m6-real-web-*.png`、`/tmp/m6-real-deploy-web-report.md`、`/tmp/m6-real-api.py`、`/tmp/m6-real-web-undo.py`。

## 6. 真实环境 App 验收（模拟器 `RealBridge`，412×839，只读）

- **4/4 PASS**：App 直接位于 `RealBridge`（登录态有效）；`location.reload()` 后资产指纹与 13590 一致（`execution-ui.js?v=0.3.95-17b2ab-…`）；Bot 管理 →「M1 真机测试员」→ 记忆页签：`#botMemTidy` 二期区块全部渲染（整理设置开/每晚/03:00/保存、外发说明、`#botMemTidyLast` 真实 ok 摘要「已整理｜01/02 07:50｜耗时 4.9 秒 · 读取 1 个会话｜新增 1 条｜…Neovim…」、`#botMemTidyRun`、候选空态「暂无待确认」、主题 `real-env-memo.md` + `#botMemTopicNew`、统计「5 条 · 379 / 16000 字符」）；主题查看弹层（编辑/关闭，不保存）；`#botMemCaptureToggle` 开→API true→关→API false（恢复）；历史页签 7 条（undo/tidy-up/ai×2/manual×3）；无横向溢出；CDP 重载后 console error/exception 为 0、无崩溃/ANR；真实数据前后快照一致（仅时间戳变化）；App 保持 `RealBridge`，模拟器已关闭。
- 观察：App 恢复的旧页面需 reload/冷启才加载新资产（既有现象）；time 控件在英文 locale 显示 3:00 AM（value 仍 03:00）。
- 证据：`/tmp/m6-app-*.png|xml`、`/tmp/m6-app-cdp-log.jsonl`、`/tmp/m6-app-api-snapshots.jsonl`、`/tmp/m6-real-app-report.md`。

## 7. 自动化测试

- 桥接仓 `npm test`：**1253 项 / 1223 通过 / 0 失败 / 30 skipped**。新增 `test/bot-tidy.test.js`（1334 行：调度窗口/抖动/周槽/slot/跳过条件、校验码逐条、应用与撤销、`changed/timedOut/notApplied/invalidOutput`、失败 10 次自动关闭与通知、候选防抖/限额/去重/采纳/忽略/清理、`watchTurn`、路由 202/409/503/404）；扩展 `bot-ai.test.js`、`bot-store.test.js`、`bot-routes.test.js`、`bot-integration.test.js`；`execution.test.js` M6 静态断言（记忆页二期控件/主题编辑）。
- `demo/` 已 `sh demo/sync-from-control.sh` 同步。

## 8. 当前环境状态与遗留

- **真实环境**：执行服务 pid 60103（13590；supervisor 53531，restart #4）；真实 Bot「M1 真机测试员」（idle、未 paused、pending 0）：`memoryTidy={on:true,every:'night',at:'03:00'}`、`memoryAutoCapture=false`、`tidyUp.last` = ok（07:50:33，learned 1，已通过产品 undo 回滚 MEMORY）、`failureCount=0`；MEMORY 5 条/10 行；history 7 条（manual 3 / ai 2 / tidy-up 1 / undo 1）；候选 3 条（accepted 2 / ignored 1 / pending 0）；主题 `memory/real-env-memo.md`（新建保留）；`runs.jsonl` 12 行 / `events.jsonl` 6 行未变；`automations.json` 空；hooks `real-hook-verify` 停用；模拟器已关闭；备份与回滚见 §4。
- **隔离环境**：13591 pid 33249 保留运行；Bot idle；tidyUp last ok（未撤销）；memoryAutoCapture=false；memoryTidy 默认；MEMORY 8 条；history 11 条；候选 4 条（accepted 2 / ignored 2 / pending 0）；主题 `iso-m6-topic.md`；hooks `iso-hook` 启用 / `iso-hook2` 停用。
- **观察与后续优化建议**：
  - 已忽略候选的文本在后续回合可能被再次提炼（`bot-tidy.js` 去重仅比对 MEMORY+pending，不含 ignored；真实环境 Neovim 候选出现一次并被 tidy-up 重新新增，已用产品 undo 回滚）——建议后续评估提炼输入/去重排除 ignored。
  - `GET /memory/history` 未透出 `total`（`bot-memory.js` 已计算，`execution-server.js` 未返回）。
  - `turnedOff` 自动关闭提示 / 失败 10 次自动关闭+通知 / `not_connected` 503：单测与前端 mock 覆盖，真机未触发（需 10 次失败或无模型环境）。
  - 只读记忆工具通道不可行（spike 结论，需引擎侧支持）。
  - 既有观察保持：bot_approval 真机未测（daemon 权限配置）；本机 gh 未登录（GitHub 渠道真实链路由假 gh 单测覆盖）；旧桥接 404 降级未真机；Web 页内提醒理论低概率竞态；App 恢复旧前端需 reload/冷启；fresh 登录后立即开 Bot 管理偶发列表未加载。
- **里程碑状态**：M0–M6 全部完成（Bot 模式功能完整）。按约定「功能完整后再发版」且用户最近指示「不要构建发布」→ **未构建、未发版**；发版可另行指示。

## 9. 提交

- 桥接仓 `feat/bot-mode`：`ab2b316` `feat(bot-mode): 实施 M6 记忆二期（tidy-up/候选记忆）并完成双环境真机验收`。
- App 仓无改动；`master` 未动；未构建发布。
