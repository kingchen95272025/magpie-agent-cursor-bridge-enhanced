# Bot 模式 M3 前端（Bot 入口 / 设置页）实施与真实环境真机验收报告（2027-01-01）

> 范围：按用户确认的「先做 M3 前端 Bot 入口」实施第一批（F1）+ 第二批（F2），在隔离环境（13591）自动化自测后，部署到本机真实桥接（release 0.3.95-f728rL，无重启），并在真实公网（`https://tunnel-1.230350.xyz`，key+动态码）完成 Web 真实浏览器与 Android 模拟器 App 真机验收。

## 1. 结论
| 项 | 结果 |
|---|---|
| 前端实现（F1+F2） | ✅ 完成：设置「Bot 模式」开关、首页 Bot 区块、侧栏 Bot 分组与 Bot 会话过滤、功能菜单 Bot → 管理页、创建 Bot（表单 + AI 生成）、**完整 Bot 设置页**（身份/暂停、SOUL + AI 优化、记忆/历史/撤销/主题/AI 整理外发确认、新建 Home Chat、刷新上下文、删除 keepFiles）、**空 Home Chat 首条消息闭环**、会话详情 Bot 菜单 |
| 测试 | ✅ `npm test`：**1134 项 / 1104 通过 / 0 失败 / 30 skipped**（含新增 F1/F2 静态断言与 demo 同步） |
| 真实环境部署 | ✅ 已覆盖真实 release 前端（`control/execution.html|css|ui.js`；备份 `backups/m3-frontend-0101-224934/`；assetStamp 自动刷新，**未重启**执行服务 pid 46908） |
| 真实环境 Web 真机 | ✅ 步骤 1–7 全部通过（登录/入口/过滤/打开 Bot 会话/发消息/设置页/新建 Home Chat/创建 Bot 闭环/删除/开关降级恢复/0 console 错误） |
| 真实环境 App 模拟器 | ✅ 步骤 1–5 通过（0.2.7 真实设备 RealBridge；新 UI 生效、Bot 会话收发、管理/设置页移动端浏览） |
| 验收发现小问题 | 2 项已修复并重新部署：删除 Bot 后管理列表瞬时旧数据；移动端记忆/历史页签竖排换行 |

## 2. 实现摘要
### 2.1 F1（Bot 入口）
- 设置弹窗新增「Bot 模式」分组（`#displayBotMode`，server setting `botMode {enabled}`，默认关；`SERVER_SETTING_KEYS`/`applyServerSettings` 接入；切换即保存并即时生效）。
- `state.botMode/bots/botsAvailable/botsLoaded`；`loadBots()`（`GET /api/execution/bots`，仅开启时加载，404/不可用降级）；overview 刷新节流同步。
- 首页 Bot 区块（`#homeBotBlock`）：Bot 卡片（头像 glyph/tone、名称、soulSummary）、0 Bot 引导卡「用一句话描述，AI 帮你创建一个 Bot」、「＋ 新建 Bot」、「管理」。
- 侧栏 Bot 分组（`#sidebarBots`）：Bot 行（点击打开 Home Chat）、「管理」「＋ 新建 Bot」。
- **Bot 会话过滤**：Bot 模式开启时带 `botId` 的会话从项目分组 / 首页上次与活跃会话中隐藏（只通过 Bot 入口打开）；关闭 Bot 模式恢复为普通会话展示。
- 功能菜单「Bot」→ Bot 管理面板（列表/新建/打开/设置）。
- 创建 Bot 弹窗：名称/头像色/SOUL（4000 计数）/工作区（校验绝对路径）/模型下拉（`options`）/工作方式/提问位置 +「AI 生成配置」（`POST /ai/generate` 填充）+ 提交 `POST /bots` → 自动进入其 Home Chat。
- `openBotChat`：`POST /bots/:id/chats {home:true}` 幂等 ensure-home → 刷新 overview → 打开会话（已有 home 一次成功）。

### 2.2 F2（Bot 管理/设置页 + 空 Home Chat 闭环）
- 管理面板升级：左侧 Bot 列表（打开/设置）+ 右侧设置视图（移动端单栏 + 返回）。
- 设置视图：**身份**（名称保存、暂停/恢复开关+状态）；**SOUL**（textarea ≤4000 计数、保存、AI 优化：方向/自定义 → `ai/rewrite-soul` 外发提示 + 预览 + 应用）；**长期记忆**（「记忆｜历史」页签；统计；添加/重复 409「已在记忆中」/满 409 提示；编辑/删除；历史页 Added/Removed/来源/撤销 + `undo_stale`/`undo_not_possible` 提示；记忆主题只读列表与查看；**AI 整理**：先弹外发确认（取消不发请求）→ `ai/memories {confirmed:true}` 建议 → 采纳/忽略）；**会话与上下文**（chats 列表含旧 Home 标记；打开 Home Chat、新建 Home Chat 确认 `reset-home`、刷新上下文 `context/refresh`）；**模型与工作区**（只读展示）；**危险区**（删除 Bot 确认弹窗：级联说明 + keepFiles 勾选 → `DELETE ?keepFiles=1`）。
- **空 Home Chat 首条消息闭环**（修 F1 遗留）：新建 Bot / 新建 Home Chat 后的空 daemon 会话（未入 overview）进入「待发视图」（标题 +「发送第一条消息开始对话；SOUL 与长期记忆会在首轮注入。」+ composer），发送走 `POST /api/execution/message {conversation: sessionId, mode:'agent', modelId, parameters}`（模型取 Bot 默认或可用默认）→ 轮询 overview 待会话出现 → 进入正常会话详情；之后再次点 Bot 直接打开历史。
- 会话详情菜单（`topMenuItems`）：detail 会话带 `botId` 且 Bot 模式开启时增加「Bot 设置 / 新建 Home Chat / 刷新上下文」。
- 样式：全部复用 cx-* 变量与组件（暗黑兼容、无 border-left 强调条、含 ≤860px 移动端适配）。

## 3. 隔离环境自动化自测（13591，Playwright）
- F1：入口（首页/侧栏/菜单/设置开关）、过滤（带 botId 会话隐藏、无 botId 保留）、点击 Bot 打开 Home Chat、开关降级/恢复、创建弹窗字段/AI 生成/真实创建/删除清理、移动端与暗黑布局；截图 `/tmp/m3-f1-*.png`。
- F2：设置页全链路（名称/暂停、SOUL 保存、AI 优化真实网关、记忆增删改/重复提示/历史撤销/undo 409、AI 整理外发确认取消/确认真实空态 + mock 建议采纳忽略、主题只读、刷新上下文、新建 Home Chat、删除 keepFiles 实测）；**空 Home Chat 首条消息闭环**（新建 Bot → 待发视图 → 首条消息真实模型回复 → 正常会话；reset-home 同）；F1 回归；截图 `/tmp/m3-f2-*.png`。自建数据已清理（保留原测试 Bot 与会话）。

## 4. 真实环境部署
- 将 `control/execution.html`、`control/execution.css`、`control/execution-ui.js` 覆盖到真实 release `~/.local/share/magpie-cursor-bridge/releases/0.3.95-f728rL/control/`（备份 `~/.local/share/magpie-cursor-bridge/backups/m3-frontend-0101-224934/control/`）。
- 静态资源按文件 mtime/size 生成 `?v=` 戳（`assetStamp`），**无需重启**：真实执行服务 pid 46908 持续运行，`/` 已引用新 `execution-ui.js?v=…`、HTML 含 `homeBotBlock/sidebarBots/displayBotMode`、CSS 含新类；`tunnel-1` 200。
- 验收后修复两项小问题（§6）再次覆盖三文件并确认新戳生效。

## 5. 真实环境真机验收
### 5.1 Web 真机（真实浏览器 + `https://tunnel-1.230350.xyz`，key + 动态密码）
1. 登录成功（真实 key + 现算 TOTP；登录前 401 为页面探测噪声）。
2. 新 UI 入口全部出现：设置弹窗「Bot 模式」分组开关为开；首页 Bot 区块「Bot 1 / M1 真机测试员 / 管理 / ＋ 新建 Bot」；侧栏 Bot 分组；功能菜单「Bot」；项目 `tmp/m1-e2e-workspace` 只剩 2 个旧隔离普通会话（3 个真实 Bot 会话被过滤）。
3. 点击 Bot → 打开 Home Chat（`a6606b55`，历史含 `[REAL-BOT]`/红色珊瑚）→ 发送「真机 UI 入口测试：真机口令的答案是什么？只回答案，不要其他内容。」→ 7s 新回复「红色珊瑚」。
4. 功能菜单「Bot」→ 管理面板 →「M1 真机测试员」设置页：SOUL 135/4000、长期记忆 3 条 · 196/16000（红色珊瑚/青色水母/琥珀蝴蝶，`from: 手动添加`）、主题 0、历史 3 条可撤销、chats 3 个、模型/工作区；暂停开→关状态与 `bots.json` 同步；刷新上下文 toast；**M1 的 SOUL/MEMORY/记忆历史文件哈希未变**（仅 `context-state.json` 更新）。
5. **新建 Home Chat**：确认弹窗 → 待发视图 → 发送「真机 UI 新建 Home Chat：请按规则回答真机口令（只回答案，不要其他内容）。」→ 15s 回复 `[REAL-BOT] 红色珊瑚` → 正常会话详情；chats 变 4 条（新 Home `b2f9a6cb-…` + 旧 Home `a6606b55`）。
6. **创建 Bot UI 闭环**：＋新建 Bot → brief →「AI 生成配置」11s 成功（生成名「M3 真机 UI 测试 Bot」、SOUL 763 字、含 `[UI-BOT]`）→ 名称「M3 真机 UI Bot」/工作区 `/tmp/m1-e2e-workspace`/模型默认 → 创建 → 待发视图 → 发「你好，请按你的规则回应」→ 9s 回复 `[UI-BOT] …` → 会话正常；管理页删除（keepFiles=false）→ 提示「已删除 Bot『M3 真机 UI Bot』」，`bots.json` 仅剩 M1、`bots/<id>/` 移除。
7. **Bot 模式降级/恢复**：关闭 → 首页区块/侧栏分组/菜单 Bot 消失、项目列表恢复显示 Bot 会话；再开启 → 入口恢复与过滤恢复；最终真实 `execution-ui-settings.json`：`botMode:{enabled:true}`（version 808+，其它设置保留）。
8. 诊断：console error 0、异常 0、network failures 0；登录后除探测 401 外无 ≥400。截图 `/tmp/m3-real-web-*.png`。

### 5.2 App 模拟器真机（0.2.7，AVD cursor-bridge-api36；真实设备 `RealBridge`，已登录）
1. 启动模拟器 → 打开 App → 初始 WebView 为快照恢复的**旧 DOM（旧前端）**；真实下滑刷新后加载新前端资源（`execution-ui.js?v=0.3.95-148c76-…`）——新 UI 在 App WebView 生效（见 §6-5 观察）。
2. 新 UI 验证：首页 Bot 区块（Bot 1 / 管理 Bot / 新建 Bot /「M1 真机测试员」）；侧栏抽屉 Bot 分组；功能菜单含「Bot」。
3. 点击 Bot → 当前 Home Chat（当时 `a6606b55`；历史 `[REAL-BOT] 红色珊瑚`）→ `adb input text` 发送 `M3 real app ui test reply OK only` → 3.1s 回复 `OK`（模型按「OK only」字面要求省略了 SOUL 的 `[REAL-BOT]` 前缀——模型思考记录该冲突，非前端丢字/非注入失效）。
4. 管理面板（移动端底部弹层）→「M1 真机测试员」设置页只读浏览（身份/SOUL 135/4000/长期记忆 3 条 · 196/16000/历史/会话与上下文/模型与工作区/危险区）→ 返回列表/关闭正常；设置弹窗「Bot 模式」开关视觉为开；logcat 无前端 error；真实数据未改。
5. `adb emu kill` 关闭模拟器。截图 `/tmp/m3-real-app-*.png`。

## 6. 验收发现与处置
| # | 发现 | 处置 |
|---|---|---|
| 1 | 删除 Bot 成功后立刻重开管理面板，可能闪现旧列表（toast 早于 `loadBots()` 完成） | 修复 `confirmBotDelete`：先 `await loadBots(); refreshBotSurfaces();` 再提示（已部署） |
| 2 | 移动端（窄屏）设置页「记忆｜历史」页签文字竖排换行 | `.cx-bot-set-tabs .cx-seg-btn` 增加 `white-space: nowrap; word-break: keep-all;` 与窄 padding；隔离 390×844 验证 computed `nowrap`、高 28px，截图 `/tmp/m3-fix-tabs-mobile.png`（已部署） |
| 3 | 真实网关「AI 整理」两次调用均返回空建议（显示「没有新的记忆建议」空态） | 空态正常；建议列表采纳/忽略流程用 route 拦截模拟验证通过；后续可在更丰富会话上复验真实建议 |
| 4 | 用户明确「只回答案 / OK only」时模型省略 `[REAL-BOT]` 前缀 | 模型对用户指令与 SOUL 格式的权衡（thinking 有记录）；SOUL 历史回放仍有效；非前端/注入缺陷 |
| 5 | App 快照恢复可能展示旧版本前端 DOM，需下拉刷新/重开才加载新版 | 观察项：后续可在 App 恢复前台时对远程控制 WebView 做 reload/版本校验（非本次范围）；真实用户下拉刷新即可更新 |
| 6 | Bot 会话在项目列表的标题仍为首条用户消息（M1 遗留）；旧桥接降级仅代码路径；自动化/待办/通知 4 开关/通知中心未做 | 记录遗留；侧栏 Bot 分组入口已弱化标题影响；M2 后补齐剩余 M3 |

## 7. 真实环境当前状态
- 真实执行服务 pid 46908（13590）运行 M1 后端 + M3 前端（最新 assetStamp）；`tunnel-1` 200；真实 `botMode.enabled=true`。
- 真实 Bot「M1 真机测试员」保留；Home Chat 已切换为新会话 `b2f9a6cb-3925-47a4-9db7-87740b4cee35`（旧 Home `a6606b55-…` 保留为旧 Home）；临时「M3 真机 UI Bot」已删除（其会话 `291c3a4c-…` 按删除说明保留为普通会话）。
- 真实历史保留测试会话（`a6606b55`、`864fa978`、`165e90d2`、`b2f9a6cb` + 旧隔离 `fb8728c1`、`658e8867`、`291c3a4c`）。
- 隔离服务（13591）与 `tunnel-test` 保留用于隔离回归；仓库工作区含本轮前端改动（`control/` 3 文件、`demo/` 3 文件同步、`test/execution.test.js`）。
