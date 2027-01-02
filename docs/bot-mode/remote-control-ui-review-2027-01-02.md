# 远程控制端全面样式/交互复核 + 本轮 UI 迭代（2027-01-02）

> 范围：对远程控制端（`control/execution.html` / `execution.css` / `execution-ui.js` / `execution-ui-settings.js`）做全面静态复核并修复；在真实环境 Web（桌面 1440×900 / 移动 390×844）与 Android 模拟器（App 0.2.7）复验；随后完成本轮用户需求驱动的 UI 迭代并真实部署验证。本文已做隐私脱敏（不含个人路径、域名、密钥、真实 Bot 名称与进程号）。

## 1. 范围与结论

- **静态复核**：2027-01-02 12:07 快照，按 P1 / P2 / P3 分级记录问题并逐项修复（未修项记录在 §6）。
- **动态复核**：真实环境 Web + App 全项 PASS（ESC 兜底、confirmModal 命中、移动触控、滚动锁、旧桥接降级、回归）；见 §3。
- **本轮 UI 迭代**：首页 Bot 显示数量、侧栏分组折叠与移动端整页滑动、新建会话专注态、全局语音输入（所有文本输入框内嵌麦克风徽标）、旧 App 壳 CSS 覆盖防护、App 更新记录（简述）；均真实部署并双端验证；见 §4。
- **测试**：`npm test` **1276 项：1246 通过 / 0 失败 / 30 skipped**（2027-01-02 15:39 实测，含本轮全部新增测试与叠加层过滤断言）。

## 2. 静态复核发现与修复（按原编号）

### P1

| 编号 | 发现 | 修复 |
|---|---|---|
| P1-1 | 确认弹窗被部分浮层遮挡、中心不可点 | `#confirmModal { z-index: 155; }`：高于工作区 65 / 弹窗 70 / 嵌套弹窗 80 / 全屏 90 / 徽标 118 / picker 120 / 图片查看 140 / 标注 150，低于 toast 170 与登录门禁 200 |
| P1-2 | 移动端 Bot 相关按钮触控高度不足 36px | 移动端（≤860px）6 类按钮统一 36px：`.cx-bot-set-tabs .cx-seg-btn`、`.cx-bot-mem-action`、`.cx-bot-manage-link`、`.cx-side-bots-needs`（`#sidebarBotNeeds`）、`.cx-side-bots-add`、`.cx-bot-hub-open`；页签 `white-space: nowrap` 不换行 |
| P1-3 | 桌面 ESC 契约不一致：焦点不在按钮/特定元素时浮层关不掉 | 新增捕获阶段快照（栈顶 + 栈版本）+ `wire()` 末尾统一兜底 `handleOverlayEscapeFallback`：未被专门处理器消费时按浮层栈关闭最上层且只关一层；`wsActionSheet` 补入 `trackOverlayOpen` 栈（`sessionHistory`、`annotateTextModal` 等原有入栈一并纳入兜底）；`sessionHistory` 挂在详情页下方时不误关 |
| P1-4 | CSS 引用不存在的 `--cx-line-strong`，虚线胶囊/边框不可见 | 统一改为 `--line-strong`（首页「显示更多」、`.cx-more-sessions`、`.cx-home-more` 等） |

### P2

- **安全区 / 缩放**：`env(safe-area-inset-*)` 与视口单位（`dvh` / `100vw`）统一除以 `--cx-zoom` 补偿，`zoom` 缩放下高度与底部留白不再溢出。
- **body 滚动锁**：新增 `body:has(.cx-modal:not([hidden])) { overflow: hidden; }` 覆盖全部 `.cx-modal` 弹窗；`body.cx-ws-panel-open`、`body.cx-annotate-open` 等工作区面板 / 标注整页同步锁底层滚动，关闭后恢复。
- **旧桥接记忆降级基础形态**：`/memory` 新接口 404 或旧格式返回时显示 `#botMemLegacy`（全文编辑 textarea +「保存长期记忆」+「✦ AI 整理」），隐藏页签 / 条目 / 添加行 / 主题 / 候选 / 历史等新能力，统计显示「基础版 · 全文编辑」。
- **reconcile pending 防重**：`scheduleOverlayReconcile` 增加 `overlayReconcilePending` 防重入，避免重复 `history.go(-n)`。
- **dvh 缩放**：移动端布局视口单位统一按 `--cx-zoom` 换算（侧栏抽屉、主区、弹层、输入区等）。
- **createBotBackdrop 清理**：移除对已不存在的 `#createBotBackdrop` 的无效事件绑定（改为绑定现存 `#botWorkspaceBackdrop` 等）。

### P3

- `el()` 创建 `button` 时默认设置 `type="button"`，避免表单内误提交。
- `closeBotDeleteModal` / `closeBotWorkspaceModal` 支持 `{force: true}`：删除 / 保存进行中在切换、重开等流程下可强制关闭而不被 busy 拦截。
- 进入记忆编辑 / 重开面板时重置 `botManageUi.editMemory`，避免残留上一次编辑态。

### 未修项（记录）

- `replayBar`、`voiceConfigMenu` 未入 `trackOverlayOpen` 浮层栈（ESC 兜底暂不覆盖这两个浮层）；
- 部分 aria / tab 角色不完整；
- 仍有常驻 `setInterval` 定时器未统一清理；
- 少量死变量；
- `--sc-*` token 仍分散使用，未统一并入 `--cx-*`。

## 3. 动态复核结果（真实环境 Web + App 均 PASS）

- **ESC 兜底**：设置弹窗、历史会话页、Bot 管理、创建向导（焦点在输入框与失焦两种）、嵌套「Bot 管理 → 修改工作目录」均只关闭最上层；结束残留浮层 0。`#newSessionModal` 当前无 UI 入口（`openNewSession` 仅定义无调用点），其入栈与 ESC 处理仍在，兜底机制由其余弹窗实测覆盖。
- **confirmModal 中心命中**：Bot 设置触发「新建 Home Chat？」确认弹窗 computed z-index=155，卡片中心 `elementFromPoint` 命中框内；点「取消」关闭且无写请求（数据不变）。
- **移动触控**：390×844 下上述按钮 offsetHeight=36（87% 缩放时 computed≈35.99 属亚像素）、页签同行不换行。
- **滚动锁**：移动端 `body` overflow 由 auto → 打开设置变 hidden（`:has` 命中）→ 滚轮 500px 后 `scrollY` 不变 → 关闭恢复；桌面 `:has` 命中且 `#scroll` 不可滚；工作区面板 `body.cx-ws-panel-open` + hidden，关闭后类移除。
- **旧桥接降级**：拦截 `/bots/<id>/memory` 与 `/memory/history` 返回 404 → 出现 `#botMemLegacy`（textarea 可编辑 +「保存长期记忆」+「✦ AI 整理」，stats=「基础版 · 全文编辑」），页签 / 条目 / 候选 / AI 建议区隐藏；取消拦截重开恢复正常形态；未保存任何内容。
- **回归**：自动化页「5 条规则 · 6 个 Bot」正常打开/关闭；创建向导第 3 步 `#botInitGitHint` 可见；真实 Bot Home 可打开；工作区面板正常态（源代码管理 / 文件 / 检查项）；关闭回首页；console error（过滤登录 401 / 预期 404）0、pageerror 0；未新建 / 删除 Bot、会话与数据。

## 4. 本轮 UI 迭代（真实部署生效，Web + App 验证）

### 4.1 首页 Bot 显示数量

- 新增 `homeSections.botCount`：与 `activeCount` 同规则（整数 1–10、默认 3、非法回退默认）；写入服务端设置并同步本地。
- 设置弹窗新增「首页 Bot 显示数量」`#displayHomeBotCount`（1–10）；「显示 Bot 区块」（`#displayHomeBots`）关闭或 Bot 模式关闭时禁用并置灰。
- 首页 Bot 区块按 `botCount` 截断渲染；超出时末尾显示虚线胶囊「显示更多（还有 N 个）」（`#homeBotShowMore`），点击展开全部并变为「收起」（`#homeBotShowLess`），再点收起；展开态仅存内存（刷新回到截断）。
- 虚线胶囊使用 `--line-strong`（P1-4 修复后可见）；6 个 Bot 时默认 3 卡 +「还有 3 个」，设置改 5 → 5 卡 +「还有 1 个」，不产生额外 API 请求；桌面 / 移动均无横向溢出。

### 4.2 侧栏 Bot /「项目与会话」折叠与移动端整页滑动

- 新增 `#sidebarBotsToggle` / `#sidebarSessionsToggle`：分组标题行可点击折叠 / 展开（`aria-expanded`、列表 `hidden`、`.is-collapsed`），折叠后标题行保留数量、待办与「管理 / ＋ 新建 Bot」入口。
- 折叠态持久化到 `localStorage`（`cx-sidebar-bots-collapsed-v1` / `cx-sidebar-sessions-collapsed-v1`），刷新保持。
- 顶部「全部收起 / 全部展开」（`#projectCollapseAll`）与两个分组联动：收起 = 两区块 + 全部项目 / 分组；展开全部还原，按钮文案随之切换。
- 移动端抽屉为单一整页滚动容器（`.cx-sidebar` overflow-y auto；`#sessionList` / `#sidebarBotsList` 不再自身滚动）；桌面端侧栏保持块内滚动（Bot 列表 max-height 180px overflow auto、会话列表 overflow auto）。
- 列表重建前后保存 / 还原 `sidebar.scrollTop`，重渲染保留滚动位置。

### 4.3 新建会话专注态

- 新增 `state.homeNewSessionFocus` + `#homeView.cx-home-new-session`：专注态隐藏 `#homeQuick`（Bot / 上次会话 / 活跃会话三栏），仅保留欢迎区、输入框与工作区选择。
- 入口置位：侧栏「＋ 新建会话」（`#newSessionOpen`）、项目行 `+`、`startNewSessionDraft()`；退出恢复：打开已有会话、`showHome` / 返回首页、发送首条消息、清空草稿。
- 专注态仅存内存（刷新回到普通首页）；专注态下首页隐藏 `#homeOpen`（详情页才显示）；项目 `+` 进入时工作区预填对应项目路径。
- 验证：桌面与移动端（抽屉入口）三栏隐藏 / 恢复、无残留空白与横向溢出；未发送消息。

### 4.4 全局语音输入覆盖所有文本输入框（内嵌麦克风徽标）

- `#voiceBadgeLayer`（z-index 118）按目标动态维护徽标：多行 textarea 右下内嵌（宿主底部留白 34px）、单行 input 右侧内嵌垂直居中；右侧有浏览 / 清除等悬浮按钮时自动让位（写入 `--cx-voice-badge-pad`）。
- 显示门控仅由 `voiceButtons.input`（设置「显示语音输入按钮（输入框与弹窗）」）决定：不可用 / 非安全 / 语音对话进行中仍显示但为禁用态，点击居中 toast 提示原因；排除密码、只读、隐藏、登录门禁输入框；`#composerInput` 走原麦克风按钮不显示徽标。
- 点击启动 / 停止 / 取消：pointerdown 不抢焦点与选区；写回按光标插入并派发 `input` / `change`，遵守 `maxlength`，恢复选区，单行输入框换行转空格，空输入再次点击直接写入。
- 状态浮条 `#voiceGlobalPanel`（位于 `#voiceGlobalDock`，z160）：准备 / 聆听 / 转写 + 计时 + 波形 + 取消；移动端叠加键盘遮挡高度 `--cx-vv-bottom`，不遮输入区与发送按钮。
- **叠加层过滤**（`voiceBadgeOverlayScope`）：弹窗 / 整页 / 查看器 / 全屏 / 抽屉 / picker / 项目菜单等覆盖型浮层打开时，按浮层栈（退化按 z-index）取最上层覆盖容器，仅保留该浮层内输入框的徽标（浮层外 / 下层目标的徽标隐藏，浮层关闭后恢复）；移动端抽屉展开时侧栏算覆盖层，桌面常驻侧栏不参与。该修复已合入工作区（`control/execution-ui.js`、`test/execution.test.js`、`demo/` 同步）并在既有语音输入测试内补断言，随下一批前端热更新部署生效。
- 真实语音状态：验收期间上游语音接口返回 `upstream 401`（引擎侧上游凭据过期 / 刷新滞后），`voice/status` 为 `available:false`，期间按可用性显示禁用态并点击提示原因；随后状态自动恢复 `available:true`，徽标与主输入框麦克风按钮恢复可用。
- 验证：真实 Web 覆盖创建向导、Bot 设置（记忆 / SOUL）、自动化向导、全屏输入、全局搜索、工作区提交全屏等输入框（真实不可用门控 + 路由层测试桩全链路：开始 → partial → 停止 → 写回 → 取消），composer 原麦克风不回归，排除项与登录门禁验证；真实 App 覆盖向导、抽屉搜索、Bot 设置记忆、主输入框；console / pageerror 0。

### 4.5 旧 App 壳 CSS 覆盖防护

- 旧版 App 壳 `mygo-safe-override` 用 `fetch('/execution.css', {cache:'force-cache'})` 取旧缓存 CSS 并后置注入 `<style>`，同名旧类覆盖新样式（如 `.cx-field-hint` 的 nowrap + ellipsis 把新提示截成单行）。
- 网页侧防护：移动端关键滚动 / 布局声明统一 `!important` 加固（侧栏抽屉滚动容器、侧栏头部 static、会话列表不再自身滚动、活跃列表等），旧壳下仍以新规则为准；新壳修复后保留无副作用。
- App 侧修复：override 脚本按页面 `execution.css?v=<版本戳>` 带戳并以 `cache:'no-store'` 拉取（不再命中旧缓存）；修复随 App 发布（App 0.2.8 发布说明）。
- 验证：模拟器内 `#botInitGitHint` 完整两行显示（clientHeight=scrollHeight），注入 CSS 含最新规则与 `--line-strong` 等新样式。

### 4.6 App：更新记录与更新说明（简述）

- 设置页「更新」组新增「查看历史更新记录」：分页加载（每页 10 条、过滤 draft / prerelease、版本降序去重、触底自动加载、失败点击重试、内存缓存），点版本进入完整 Markdown 阅读页（全屏 / 退出全屏、在 GitHub 查看）。
- 检查更新发现新版本时「更新说明」改为限高 200dp 的可滚动完整 Markdown +「全屏」入口；详见 App 仓文档（`docs/design.md` §19.4）。

## 5. 验证与部署记录

- **真实环境前端多次热更新**：将仓库 `control/` 的 CSS / JS / HTML 覆盖到 release 目录（临时文件 + 原子 mv 替换），逐文件 `cmp` 一致、`node --check` 通过；页面资产戳（`?v=<版本>-<内容戳>`）自动刷新，**无需重启**（执行进程全程未变）；每次覆盖前备份旧文件到 `backups/`（`final-ui-*` / `slide-fix-*` / `voice-ui-*` / `newsession-ui-*` / `badge-ui-*` 等）并保留回滚方法。
- **真实 Web 验收**：桌面 1440×900 与移动 390×844；首页 Bot 数量 A1–A4、侧栏折叠与滑动 B1–B5、静态修复动态验证 C1–C6、新建会话专注态 T1–T5、语音全框 W1–W10、内嵌徽标 56 项（含回归 6 项）。
- **真实 App 验收**（Android 模拟器，App 0.2.7）：App 壳 CSS 修复、首页数量、侧栏折叠与滑动、36px 触控、新建会话专注态、语音徽标与门控；徽标 App 12 项；console error / exception 0、无 FATAL / ANR。
- **数据面**：验收全程未新建 / 删除 Bot、会话、自动化与记忆（临时改动按基线归一），最终 settings / bots / automations / bot-sessions 与基线一致。
- **`npm test`**：1276 项 / 1246 通过 / 0 失败 / 30 skipped。

## 6. 遗留与观察

- `#newSessionModal` 是遗留弹窗，当前无 UI 入口（`openNewSession` 无调用点），可择机清理。
- 快速开关首页「显示 Bot 区块」时，页面轮询可能短暂应用旧的 server settings（控件 1 秒内短暂禁用后自愈），最终状态正确。
- 真实环境 settings 曾出现外部并发写入（非本轮操作），已按基线归一复检；验收期间建议避免多端同时改设置。
- 旧 App 壳仍可能因缓存 CSS 覆盖新样式：需升级 App 0.2.8（含壳修复）；网页侧 `!important` 加固已尽量兜底。
- Annotate（图片标注整页，z150）内嵌输入框的徽标层 z118 低于标注层，会被遮挡（该浮层内徽标不可点，属层级例外）。
- 未修项：`replayBar` / `voiceConfigMenu` 未入浮层栈；aria / tab 角色不完整；常驻 timer、死变量、`--sc-*` token 等 P3 记录。
- 真实环境历史遗留（与本轮无关，仅记录）：真机 `bot_approval` 待真实触发、`gh` 未登录、只读记忆工具通道未实现等。
- 语音真实链路：上游 401 期间以测试桩验证写回链路，恢复后已复测状态为可用；模拟器 `-no-audio` 下 getUserMedia 行为受限（记录实际，不强制成功）。
- 语音徽标叠加层过滤（`voiceBadgeOverlayScope`）已合入工作区并通过 `npm test`（断言并入既有语音输入测试，测试总数不变），尚未提交、未重新部署；徽标本体与门控已在真实环境部署验证。
