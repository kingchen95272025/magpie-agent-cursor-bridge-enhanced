# 实况通知（Android Live Updates）调研与方案

> 状态：**已实施**（2026-12-31；桥接 **0.3.85** + Android App **0.2.5**）。调研阶段决策：开关默认关闭、轮询间隔 5 秒；实施确认：多任务点击打开设备页、保活常驻通知与实况通知分开显示。范围：桥接执行服务（`/api/execution/notifications` 扩展运行中会话数据）+ Android App（实况/实时进度通知渲染、设置开关、与后台保活联动）。关联：[消息提醒重设计方案](notifications-design.md)（桥接 0.3.83 + App 0.2.2）、App `docs/design.md` §20–§21、[实施与验收记录](#九实施与验收记录2026-12-31)。
>
> 本文回答两个问题：能不能做成“跟外卖 App 一样实时更新的系统实况通知”；如果能，产品与技术方案是什么、依赖什么、风险在哪里。

## 一、结论摘要

**能做「实时更新的系统通知」，但要分三档能力，不能笼统说“能”或“不能”。**

| 档位 | 能力 | 覆盖范围 | 结论 |
|---|---|---|---|
| A. Android 官方 Live Updates | 状态栏胶囊（status chip）+ 锁屏/通知栏置顶 + 不可折叠的进度/状态卡片 | 原生 Android 16 QPR1+（SDK 36.1）、Pixel、OPPO ColorOS 16（官方兼容 Android 16 Live Updates）；其他 ROM 不确定 | **可做，尽力而为**：结构满足即请求提升，系统提升才显示胶囊；未提升自动降级为普通常驻通知；不保证必有胶囊 |
| B. 通用常驻实时进度通知 | 通知栏/锁屏可见的一条常驻通知，随任务状态实时刷新（标题/正文/不确定进度条） | Android 8+ 全机型，不依赖系统提升与厂商白名单 | **100% 可控，推荐作为一期主体** |
| C. 国产 ROM 私有实况（小米焦点通知/超级岛、华为实况窗、vivo 原子岛） | 系统级岛/胶囊/实况卡片 | 需企业资质、上架、厂商推送、邮件申请/白名单/场景审核 | **不投入**（个人/开源侧载 App 基本拿不到）；OPPO ColorOS 16 走 A 即可 |

**推荐落地方案**：

1. **一期**：做 B（所有 Android 版本可用的实时进度常驻通知），同时在 Android 16+ 上尽量套用 A 的结构字段（`ProgressStyle`、`setShortCriticalText`、`requestPromotedOngoing`、manifest 权限）；系统提升则显示胶囊，不提升就是普通常驻通知，用户体验不降级。
2. **两个前置依赖**（缺一不可）：
   - **后台保活**：实时更新要求 App 退后台后仍持续轮询。现有通知引擎在 `suspended` 时停止轮询，需要复用 App 设置页新增的「后台保活」前台服务（App 0.2.3 规划），未开启保活时实况通知只在 App 前台实时刷新、退后台暂停、回前台恢复。
   - **桥接数据**：现有 `/api/execution/notifications` 只返回 `pending`（待授权/待问答）与 `events`（已结束的 run），没有“运行中会话的实时状态”。需在 feed 增加 `active[]`（数据源 `overviewSnapshot().active` + `readExecutionLiveState`：模型生成中 / 调用工具 / 等待响应）。
3. **厂商私有通道二期再评估**：小米 HyperOS 焦点通知/超级岛门槛高且社区反馈 HyperOS 3 上 Android 16 提升 API 被拒；华为实况窗要求已上架 + 月活 ≥1000 + 固定场景枚举（无编程场景）；vivo 原子岛需上架 + 评审 + 白名单。OPPO ColorOS 16 已原生兼容 Android 16 Live Updates，跟随 A 即可适配流体云。

---

## 二、Android 16 官方 Live Updates：能力与约束（已核对本地 SDK）

### 2.1 成为 Live Update 的结构条件（全部满足）

- 通知样式必须是 Standard、`BigTextStyle`、`CallStyle`、`ProgressStyle` 或 `MetricStyle` 之一；
- manifest 声明普通权限 `android.permission.POST_PROMOTED_NOTIFICATIONS`（normal 级，无需运行时弹窗）；
- 请求提升：`EXTRA_REQUEST_PROMOTED_ONGOING`（extra 键 `"android.requestPromotedOngoing"` = `true`）或 `NotificationCompat.Builder#setRequestPromotedOngoing(true)`；
- 必须 `setOngoing(true)`（`FLAG_ONGOING_EVENT`）且设置 `contentTitle`；
- 不能使用自定义 `RemoteViews`（`setCustomContentView`）、不能是 `setGroupSummary(true)`、不能 `setColorized(true)`；
- 通知渠道重要性不能是 `IMPORTANCE_MIN`；
- OEM 可追加条件（如小米/三星/华为各自策略）。

### 2.2 判定与降级 API

- `Notification.FLAG_PROMOTED_ONGOING`：系统实际提升后置位的 flag（App 不能直接设置）；
- `Notification.hasPromotableCharacteristics()`：只检查结构条件，不看用户是否关闭该 App 的 Live Updates；
- `NotificationManager.canPostPromotedNotifications()`：检查权限 + 用户是否允许（需 `try/catch`，部分 36.0 机器运行时可能缺实现）；
- `Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS`（+ `Settings.EXTRA_APP_PACKAGE`）：跳到系统里允许该 App 发 Live Updates 的设置页，需捕获 `ActivityNotFoundException`；
- 状态栏 chip：`setShortCriticalText` 最大 96dp，少于 7 个字完整显示，超出按空间截断/只剩图标；也可用 `setWhen` 显示倒计时/时间。

### 2.3 版本坑（本地环境实测 + 社区共识）

- **Android 16 是两个版本**：基础 Android 16（API 36）引入 `ProgressStyle`、`setShortCriticalText`、`FLAG_PROMOTED_ONGOING`、`canPostPromotedNotifications`；**提升管线 / 权限 / setter 在 Android 16 QPR1（SDK 36.1 / `Build.VERSION.SDK_INT_FULL`）才补齐**。两者 `Build.VERSION.SDK_INT` 都是 36，需用 `SDK_INT_FULL` 区分。
- 本机 `platforms/android-36/android.jar` 核对结果：
  - 已有：`Notification.ProgressStyle`（`setProgress` / `setProgressSegments` / `setProgressPoints` / 起止与 tracker 图标 / `setProgressIndeterminate` / `setStyledByProgress`）、`Notification.Builder.setShortCriticalText`、`Notification.FLAG_PROMOTED_ONGOING`、`NotificationManager.canPostPromotedNotifications()`、`Notification.hasPromotableCharacteristics()`、`Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS`；
  - **缺少**：`Notification.Builder.setRequestPromotedOngoing`、`EXTRA_REQUEST_PROMOTED_ONGOING` 常量、`Manifest.permission.POST_PROMOTED_NOTIFICATIONS` 常量（36.1 才补齐）。
- 实现绕行（社区通用做法）：按 `compileSdk 36` 编译时，用 `Bundle` 写入 extra `"android.requestPromotedOngoing" = true`，并在 manifest 用字面量声明 `android.permission.POST_PROMOTED_NOTIFICATIONS`；或用 `androidx.core:core-ktx ≥ 1.17` 的 `NotificationCompat`（Mygo 目前是 `core-ktx 1.16.0`，需要升级或新建原生插件直接调用平台 API）。
- 本机 AVD 是 Android 16.0（API 36），大概率验证不出“提升”效果（可用于验证结构、渠道、`dumpsys notification` 字段、点击与降级）；真正验证胶囊需要 Android 16 QPR1+ 真机/镜像或 OPPO ColorOS 16 真机。
- 社区报告 HyperOS 3 上 `setRequestPromotedOngoing` 触发 hidden API 拒绝且不置 `PROMOTED_ONGOING`；因此不能以“小米手机能看到胶囊”作为验收前提。

### 2.4 Google 使用规范（影响产品口径）

- 适用：**进行中（ongoing）、用户主动发起（user-initiated）、时间敏感（time-sensitive）**的活动，官方示例为导航、打车、外卖配送；官方明确不适用：广告/推广、聊天消息、普通提醒、即将到来的日历事件、功能快捷入口。
- AI 编程任务运行属于「进行中、用户发起、需要持续关注」的**边界合理场景**：只能“请求提升”，系统可随时不提升或降级；用户划掉后**不要反复重弹**（需监听删除并在同一任务周期抑制）；不要用它做营销或常驻入口。
- 结论：产品上不要承诺“一定有胶囊/灵动岛”，文案统一叫「实况通知（部分系统支持胶囊显示）」。

---

## 三、国产 ROM 实况能力调研（2026-12-31）

| 厂商/系统 | 能力名 | 接入门槛 | 对本项目可行性 |
|---|---|---|---|
| 小米 HyperOS 2 / 3 | 焦点通知 / 超级岛 | 小米企业开发者认证 + 应用上架 + 开通 MiPush + 邮件向 `mipush-permission@xiaomi.com` 申请焦点通知权限（每年续期）+ 设备白名单联调；客户端在通知 extras 写 `miui.focus.param`（`param_v2` JSON）+ `miui.focus.pics`，协议版本 ≥3 且 `content://miui.statusbar.notification.public` 的 `canShowFocus` 可查；未获授权时系统不显示焦点岛（可回退普通通知） | **不可行**（无企业主体/上架/审核周期；个人侧载拿不到授权；且 HyperOS 3 对 Android 16 API 有拒绝记录） |
| 华为 HarmonyOS / EMUI | 实况窗（Live View Kit） | 正式权限要求应用已上架且月活 ≥1000；场景为固定枚举（打车/外卖/航班/列车/排队/取件/赛事/租赁/计时/运动/导航等，**没有编程/AI 任务场景**）；单应用最多 11 个场景、生命周期 ≤8 小时；需 AGC 申请并重新生成 Profile | **不可行** |
| OPPO ColorOS 16 | 流体云 | 官方宣布完整接入 Android 16 Live Updates API：**遵循谷歌实时活动规范即可直接适配流体云**；旧版 ColorOS 的流体云走意图共享（IntelligentIntent），需联系 OPPO 确认并加白名单 | **随 Android 16 Live Updates 自然覆盖**（一期 A 即可，无需额外通道） |
| vivo OriginOS | 原子岛 / 原子通知 | 先在 vivo 应用商店上架，再提交材料、评审、分配 scene 开权限；无公开开放接口；已支持应用集中在导航/打车/出行/外卖等场景 | **不可行** |

**结论**：不做厂商私有实况通道；OPPO ColorOS 16 靠 Android 16 Live Updates 覆盖，原生 Android 16 QPR1+ 靠系统提升，其余机型统一落到通用常驻实时进度通知（方案 B）。

---

## 四、产品方案

### 4.1 触发与展示

- **触发**：设备上至少有一个运行中主会话（`overviewSnapshot().active` 非空）。没有运行任务时不存在实况通知。
- **粒度**：**每台设备一条**（多机可辨；同一设备多任务聚合），静默更新（`setOnlyAlertOnce(true)`、低重要性渠道、无声音/震动），不替代现有的待授权/待回答/完成/失败提醒。
- **文案（示例）**：

| 状态 | 标题 | 正文（示例） | chip（≤7 字） |
|---|---|---|---|
| 模型生成中 | `书房电脑 · 1 个任务运行中` | `“修复登录页样式问题” · 模型生成中` | `运行中` |
| 调用工具 | `书房电脑 · 1 个任务运行中` | `“重构配置加载” · 调用工具：Shell` | `运行中` |
| 等待响应 | `书房电脑 · 1 个任务运行中` | `“修复登录页样式问题” · 等待客户端响应` | `运行中` |
| 多任务 | `书房电脑 · 2 个任务运行中` | `“修复登录页样式问题” 等 2 个任务 · 模型生成中` | `2 个任务` / `运行中` |
| 有待处理交互 | `书房电脑 · 1 个任务运行中 · 1 个等待处理` | 与上方相同，可追加「待授权 / 待回答」提示 | `待授权` / `待回答` |
| 任务全部结束 | 自动关闭实况通知；由现有「任务完成 / 任务失败」一次性通知接管 | — | — |

- **聚合规则**：同设备多个运行会话时取最近更新的一个展示正文 + 总数后缀；若设备存在待授权/待回答，正文追加「· 1 个等待处理」（待授权/待回答本身仍由现有四类通知提醒，避免漏掉声音/横幅提醒）。
- **点击**：设备只有一个运行中会话时直达该会话；多个运行会话时打开该设备页（与待处理通知的直达会话互不冲突）。点击沿用现有 `mygo.notification` extra → `HandleNotificationClick(id)` 解析 `cbn|<machine>|live|<conv 或 ->|live` 的路径（详见 5.2）。
- **关闭与抑制**：
  - 任务全部结束（无运行中主会话）→ 自动关闭实况通知；
  - 用户手动划掉 → 记录抑制，直到该设备出现新的运行任务（从 0→1）或现有任务状态变化为新的等待处理才重新出现，避免反复弹；
  - 关闭「实况通知」开关或删除设备/清除凭据 → 立即关闭实况通知并丢弃状态。
- **设置**：
  - 设置页「通知」分组新增开关「实况通知」（默认关闭；`notifications.json` 增加 `live` 字段，兼容旧文件默认 false）；
  - 副标题说明：`任务运行中在通知栏/锁屏实时显示进度；部分 Android 16 / ColorOS 16 机型可显示状态栏胶囊`；并提示「退后台实时更新需开启「后台保活」」；
  - 不新增通知类型到现有四类开关（它是状态条，不是提醒事件），独立一个开关。
- **与后台保活的关系**：
  - 未开启保活：实况通知只在 App 前台实时刷新；退后台停止轮询（现有兜底逻辑不变），回前台立即刷新；
  - 开启保活：前台服务让轮询在后台继续（8 秒节奏，可按需降到 5 秒），实况通知后台持续更新；
  - 保活的常驻服务通知（「Cursor Bridge 正在后台监听」）与实况通知**分开**：前者表示服务在运行，后者只在有任务运行时存在（避免把保活通知误当成任务进度）。

### 4.2 非目标（本期不做）

- 小米焦点通知/超级岛、华为实况窗、vivo 原子岛等厂商私有通道；
- FCM / 远程推送（需 Google 服务与桥接推送通道，且国行无 GMS 不可用）；
- 百分比进度（桥接只有阶段状态：模型/工具/等待，不伪造进度条，ProgressStyle 使用 indeterminate 或分段点）；
- 正在查看的会话抑制实况（延续现有「照常提醒」决策）。

---

## 五、技术方案

### 5.1 桥接：`/api/execution/notifications` 增加 `active[]`

**响应扩展**（向后兼容：旧 App 忽略该字段；新 App 对旧桥接无该字段时静默关闭实况通知）：

```json
{
  "ok": true,
  "now": 1790000000000,
  "cursor": "1790000000000",
  "pending": [],
  "events": [],
  "active": [
    {
      "conversationId": "conv-1",
      "conversationTitle": "修复登录页样式问题",
      "projectName": "tools/magpie-agent",
      "state": "model",
      "label": "模型生成中",
      "model": "Opus",
      "tools": [],
      "startedAt": 1789999990000
    },
    {
      "conversationId": "conv-2",
      "conversationTitle": "重构配置加载",
      "projectName": "tools/magpie-agent",
      "state": "tool",
      "label": "等待客户端返回工具结果",
      "model": "",
      "tools": ["Shell"],
      "startedAt": 1789999980000
    }
  ]
}
```

- 数据源：`overviewSnapshot().active`（主会话 running 列表，字段已含 `id` / `title` / `projectName` / `updatedAt`）→ 对每个运行中主会话调用 `readExecutionLiveState(dbPath, conversationId)`（返回 `state: model|tool|waiting|idle`、`label`、`model`、`names`、`startedAt`）；`idle` 的运行中会话按 `waiting` 兜底（避免 UI 闪烁）。
- 只保留主会话（用 `allProjects` 主会话映射过滤子代理，与 `pending` 一致）；按 `updatedAt` 倒序、上限 20 条；`title` 截断约 40 字；`tools` 最多 3 个。
- 性能：每个活跃会话 3 条轻量 SQL（`llm_calls` / `tool_rounds`+`tool_round_calls` / `runs`），`overviewSnapshot` 已有记忆化；实况开启时 App 轮询 5 秒（仅活跃设备；已确认），无实况开关时沿用 8 秒。新增 `test/execution-notify.test.js` 用例覆盖 active 映射、`idle` 兜底、子代理过滤、上限。
- 不改变现有 `pending` / `events` / 游标语义；`active` 是当前状态快照，不走游标。

### 5.2 App：原生实况通知通道（Mygo 当前缺口）

**缺口**：`mygo.NewNotification`（Android `HostImpl.post`）固定使用 `mygo` / `mygo.silent` 渠道、`setAutoCancel(true)`、无 `setOngoing` / `ProgressStyle` / `setShortCriticalText` / extras / `deleteIntent`，无法表达实况通知。两条路：

- **推荐（一期）**：新增 App 内 Mygo 移动插件 `livenotify`（与后台保活的 `keepalive` 插件同构：`mygo-plugin.json` + `android/*.kt`，Kotlin 编进宿主 `dev.mygo` 包，Go 侧 `mygo.Native("livenotify").Call(...)`），由 Kotlin 直接调用 `NotificationManager` / `Notification.Builder`：
  - 渠道 `mygo.live`：`IMPORTANCE_LOW`（静默、无震动；非 `IMPORTANCE_MIN` 满足提升条件）；`setShowBadge(false)`；
  - 普通形态（所有 Android 8+）：`setOngoing(true)`、`setOnlyAlertOnce(true)`、`setShowWhen(false)`、`setContentTitle/Text`、`BigTextStyle`（或 API 36+ 的 `ProgressStyle().setProgressIndeterminate(true)`）；
  - Android 16+ 提升：API 36+ 时加 `setShortCriticalText("运行中"/"待授权"/"待回答"/"2 个任务")`；`Notification.Builder.addExtras(Bundle().apply { putBoolean("android.requestPromotedOngoing", true) })`；API 34+ `startForeground` 不相关（这是普通通知，不是前台服务通知）；manifest 用插件 `permissions` 加 `POST_PROMOTED_NOTIFICATIONS`（字面量，本地 SDK 36 无常量）；运行时 `canPostPromotedNotifications()` 用 `try/catch` 包裹，仅作提示不一定拦截；发送后用 `NotificationManager.getActiveNotifications()` 检查 `FLAG_PROMOTED_ONGOING` 记日志（不改变 UX）；
  - 点击：PendingIntent 指向 `MyGoActivity`，`putExtra("mygo.notification", id)` + `FLAG_ACTIVITY_SINGLE_TOP`，复用现有 `MyGoActivity.openIntent` → `Event.notificationClicked(id)` → App `HandleNotificationClick` 的整条链路；通知 ID 沿用现有 5 段形状 `cbn|<machine>|live|<convOrDash>|live`（`<convOrDash>` 为运行会话 ID 时点击直达该会话，为 `-` 时点击打开设备页），`parseNotifyNotificationID` 对 `live` 类型特判；
  - 划掉检测：`setDeleteIntent` 用 PendingIntent 指向一个广播/服务（或直接 `mygo.notification` 同款自定义 action），插件 `PluginHost.emit("livenotify", "dismissed", ...)` 回到 Go；Go 设置抑制状态；
  - 其他：`setOnlyAlertOnce(true)` 确保更新不重复响铃；`setSilent(true)`（API 29+）双保险；目标 API 36 以下 `ProgressStyle` 不调用（`Build.VERSION.SDK_INT >= 36` 守卫）。
- 备选：给 `third_party/mygo` 的 `NotificationOptions` 打补丁加 `Ongoing / Progress / ShortCriticalText / PromotedOngoing / DeleteIntent` 等字段（改动 Mygo 通用 API，影响面更大；暂不推荐）。

**App Go 侧状态机**（`internal/app/notify.go` 扩展，或新 `live.go`）：

- 每设备 `liveState{cursor/shownID/suppressed/running []activeItem/pendingCount}`；
- 每轮 feed 后：`active` 为空 → 关闭该设备 live 通知；非空 → 根据「任务数 + 最近会话状态 + 是否有待处理交互」生成标题/正文/chip + 目标会话，内容变化才更新（同 ID 原地更新）；用户 dismiss 且内容未出现新状态 → 不重发；
- 待处理计数来自 feed `pending`（按会话去重）；任务结束的完成/失败仍走现有事件通知（`done`/`failed` 开关）；
- 设置 `live` 开关关闭 / 删除设备 / 清除凭据 → 关闭通知并清状态；
- 需要保活时 `notifyPollInterval` 可由 8s 调为 5s（或保持 8s，列为待确认项）；
- 冷启动点击：沿用 `pendingNotifyOpen`（`notifyTarget` 增加 live 类型；空 `conversationID` 表示只打开设备）。

### 5.3 版本与兼容

- 桥接：新增 `active` 字段属于纯增量响应字段，随下个版本（**0.3.85**）发布；旧 App 无影响。
- App：实况通知依赖桥接返回 `active`；旧桥接（404 或无 `active`）时静默关闭「实况通知」开关（置灰/提示需升级桥接）。
- Mygo：不需要升级第三方库；新插件由 `mygo build` 自动并入 Gradle/Manifest（与 `keepalive` 插件同一机制）。如后续希望少写插件，可评估给 Mygo 上游补 `NotificationOptions` 扩展。

---

## 六、验证与验收

### 6.1 单元测试

- 桥接：`active` 映射（`model` / `tool` / `waiting` / `idle` 兜底）、只保留主会话、上限与截断、空 active、旧响应兼容；
- App：live 状态机（0→1 显示、内容变化更新、1→0 关闭、dismiss 抑制、新任务重新出现）、文案与 chip 长度（≤7 字）、ID 解析与点击目标、开关持久化与旧文件兼容、Android <36 降级路径；
- UI：设置页「实况通知」开关与提示、关于页文案。

### 6.2 模拟器验收（API 36.0 arm64 headless）

- 模拟器无法验证系统“提升”效果，只验证：通知存在 `FLAG_ONGOING_EVENT`、`ProgressStyle`/`shortCriticalText` 字段进入 `dumpsys notification`、渠道非 MIN、点击直达会话、任务结束后自动关闭、划掉后不重弹、关闭开关即消失、未开保活时退后台停止刷新/回前台恢复；
- `dumpsys notification --noredact` 检查是否存在 `PROMOTED_ONGOING`（预期 false，记录为观察项）。

### 6.3 真机验收清单（需要 Android 16 QPR1+ / ColorOS 16）

1. 通知栏/锁屏：常驻实时更新、无重复响铃、任务结束自动消失；
2. 状态栏胶囊：`FLAG_PROMOTED_ONGOING` 置位、chip 文案正确、点击进入会话；
3. 用户划掉后同一任务不重弹；
4. 后台保活开启时锁屏后持续更新；关闭保活后退后台不更新、回前台恢复；
5. OPPO ColorOS 16：流体云是否显示（随 Android 16 API）；
6. 小米 HyperOS：预期无胶囊（记录普通通知表现，不要求焦点通知）。

---

## 七、实施拆解

| 阶段 | 内容 | 预估 |
|---|---|---|
| 阶段 1 | 桥接 feed `active[]` + 测试；App `livenotify` 插件（普通常驻通知形态）+ Go 状态机 + 设置开关 + 单测 | 约 2–3 人日 |
| 阶段 2 | Android 16 提升字段（`ProgressStyle` / `shortCriticalText` / promoted extra / manifest 权限 / 日志检测）+ 模拟器验收 | 约 1 人日 |
| 阶段 3 | 真机验证（Pixel / ColorOS 16 / HyperOS）与文案打磨；决定是否继续跟进厂商私有通道 | 视设备而定 |

**决策**：已立项并实施（2026-12-31，见第九节）。开关默认关闭、轮询间隔 5 秒；多任务时点击打开设备页；保活常驻通知与实况通知分开显示。

---

## 八、参考来源

- Android Developers — [Create live update notifications（Views）](https://developer.android.com/develop/ui/views/notifications/live-update)、[Compose 版与 promotion characteristics](https://developer.android.com/develop/ui/compose/notifications/live-update)
- Android Developers — [以进度为中心的通知（Android 16）](https://developer.android.com/about/versions/16/features/progress-centric-notifications)、[Notification API 参考](https://developer.android.com/reference/android/app/Notification)、[NotificationCompat.Builder](https://developer.android.com/reference/androidx/core/app/NotificationCompat.Builder)
- Android Developers — [Foreground service timeouts（Android 15+）](https://developer.android.com/develop/background-work/services/fgs/timeout)、[Service types required（Android 14+）](https://developer.android.com/about/versions/14/changes/fgs-types-required)
- 小米澎湃 OS 开发者平台 — [焦点通知开发指南](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2131)、[接入流程](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2132)、[常见 Q&A](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2146)
- 社区整理 — [FOCUS_NOTIFICATION_AND_SUPER_ISLAND.md](https://github.com/saya-ch/dsh-mobile/blob/main/docs/FOCUS_NOTIFICATION_AND_SUPER_ISLAND.md)
- 华为开发者联盟 — [申请实况窗正式权限](https://developer.huawei.com/consumer/cn/doc/harmonyos-Guides/liveview-formal-authority)、[开通实况窗服务权益](https://device.harmonyos.com/cn/docs/apiref/harmonyos-guides/liveview-rights)
- OPPO — [ColorOS 16 流体云兼容 Android 16 Live Updates 报道](https://www.ithome.com/0/890/345.htm)、[流体云开放平台文档](https://open.oppomobile.com/documentation/page/info?id=13258)
- vivo — [原子通知接入指导](https://dev.vivo.com.cn/documentCenter/doc/894)、[原子通知技术规范](https://dev.vivo.com.cn/wap/documentCenter/doc/896)
- 社区实践 — [voltra ADR 0008（Live Updates API surface）](https://github.com/callstackincubator/voltra/blob/main/docs/adr/0008-android-ongoing-notification-live-updates-api.md)、[NexioSchedule #128（HyperOS 3 提升被拒）](https://github.com/HaoZai000/NexioSchedule/issues/128)、[flutter_local_notifications #2810](https://github.com/MaikuB/flutter_local_notifications/pull/2810)

---

## 九、实施与验收记录（2026-12-31）

**已实施版本**：桥接 **0.3.85** + Android App **0.2.5**（配套发布）。

### 9.1 落地要点

- **桥接**（`control/execution-server.js`、`test/execution-notify.test.js`）：`GET /api/execution/notifications` 新增 `active[]` 快照（`notificationActiveItem`：`state` 取 `model/tool/waiting`，`idle` 与读取失败按 `waiting` 兜底；`conversationTitle` 截 40 字；`tools` 去重最多 3 个；按 `updatedAt` 倒序、上限 20；只含主会话）。
- **App**（`cursor-bridge-app`）：`internal/bridgeclient` `NotifyActive` + `NotifyFeed.ActiveSupported`（区分旧桥接无 `active` 字段）；`internal/app/notify_prefs.go` 新增 `live` 开关（默认关）；`internal/app/live.go` 文案 / 状态机 / 轮询集成；`internal/app/livenotify/` 移动插件（Kotlin `LiveNotifyPlugin`，渠道 `mygo.live`、`mygo-plugin.json` 声明 `POST_PROMOTED_NOTIFICATIONS`）；`list.go` 设置页开关与关于文案；`icons.go` `iconActivity`。
- **放置与点击**：每设备一条；通知 ID `cbn|<machine>|live|<conv>|live`（多任务为 `-`）；单任务点击直达会话、多任务点击设备页；`parseNotifyNotificationID` 对 `live` 特判。
- **Android 16 提升**：API 36+ 通知走 `Notification.ProgressStyle().setProgressIndeterminate(true)` + `setShortCriticalText(chip)` + `addExtras(android.requestPromotedOngoing=true)`；<36 用 `BigTextStyle`。提升请求 extra 用字面量键（本地 SDK 36.0 无公开常量），manifest 权限字面量声明。系统实际提升后在 `dumpsys` 观察 `FLAG_PROMOTED_ONGOING`（插件 `promoted` 返回值）。
- **抑制**：`active()` 轮询对账（`NotificationManager.getActiveNotifications()` 的 live 标签集合）判断用户划掉；`liveKey`（运行会话集合 + 待处理 kind@conv 集合）变化才解除抑制。未用静态广播 receiver（进程未启动时无宿主上下文的风险）。
- **轮询**：实况开关开启时 `notifyLoop` 间隔 5 秒（否则 8 秒）；`pollWanted = 四类任一 || live`；未开保活退后台暂停、回前台立即补一次。

### 9.2 与初稿的差异

- 通知 ID 由 `cbn|live|<machineID>|<convOrDash>` 改为沿用现有 5 段 `cbn|<machine>|live|<convOrDash>|live`（与四类通知同一解析路径，`live` 段特判）。
- 划掉检测改为 **轮询对账**（`livenotify.active()`）而不是 `setDeleteIntent` 广播（少一个 manifest receiver；延迟一个轮询周期）。
- `setSilent(true)` 未使用（`Notification.Builder` 无此方法；渠道 LOW + 无声音 + `setOnlyAlertOnce` 足够）。

### 9.3 模拟器验收（Android 16 / API 36.0 arm64，`cursor-bridge-api36`）

| 验收项 | 结果 |
|---|---|
| 开关默认关闭；打开后落盘 `"live": true`；关闭落盘 `"live": false` | ✅ |
| 每台设备一条实况通知：`id=27766`（0x6c76）、`channel=mygo.live`（importance 2 / LOW）、`flags=ONGOING_EVENT\|ONLY_ALERT_ONCE\|SILENT`、`category=progress` | ✅（`dumpsys notification`） |
| Android 16 结构字段：`android.template=android.app.Notification$ProgressStyle`、`android.progressIndeterminate=true`、`android.shortCriticalText=待授权`、`android.requestPromotedOngoing=true` | ✅（`dumpsys`） |
| 文案：多任务 `pc2 · 2 个任务运行中 · 2 个等待处理` / `“等待回答的会话” 等 2 个任务 · 模型生成中 · 待授权/待回答`；单任务 `pc2 · 1 个任务运行中 · 1 个等待处理` / `“等待审批的会话” · 调用工具：Shell · 待授权` | ✅ |
| 状态实时更新（model → waiting、model → tool）静默原地更新（同 ID） | ✅ |
| 任务全部结束 → 实况通知自动关闭（0 条），done 事件通知接管 | ✅ |
| 切换单/多任务 → 旧 ID 关闭、新 ID 出现（点击目标 `conv` ↔ `-`） | ✅ |
| 点击：单任务直达会话详情；多任务打开设备页（`mygo.notification` extra 等价路径） | ✅ |
| 关闭开关 → 通知立即消失（1.2 秒内、不等轮询） | ✅ |
| 保活开启 + 退后台 → 改状态后 8 秒内通知正文更新 | ✅ |
| 保活关闭 + 退后台 → 12 秒不更新；回前台 2.5 秒内恢复更新 | ✅ |
| `FLAG_PROMOTED_ONGOING` | ⚠️ 未置位（API 36.0 无提升管线，预期；真机胶囊待 Android 16 QPR1+ / ColorOS 16 验证） |
| 用户划掉抑制 | ⚠️ 模拟器上 ongoing 通知不可滑动清除，未做端到端验证；状态机由单测覆盖（`TestReconcileLiveLifecycle`） |

### 9.4 待办 / 后续

- **真机验证**（Android 16 QPR1+ / ColorOS 16 流体云 / 小米 HyperOS）：状态栏胶囊是否提升、胶囊文案与点击、锁屏卡片显示。
- 划掉抑制在允许划掉 ongoing 通知的 ROM 上复测。
- 可选：`Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS` 跳转入口（当前未提供）。
