# 页内提醒（声音 + 震动 + 标题计数）设计

> 状态：**规划完成，未开工**（2026-12-31 选定为第三批功能）
> 相关：`docs/task-notification-design.md`（任务事件通知，Web Push 验证后回滚暂缓）

## 1. 背景与定位

上一个「任务事件通知」验证显示：Web Push 链路能通到手机 Service Worker，但 Android/Edge
的系统通知弹不出来，已回滚暂缓。**页内提醒**是不依赖系统推送的轻量替代：

- **只要远程控制页/PWA 开着**，在关键事件发生时用 **声音 + 震动 + 标题栏计数** 提醒；
- 边界：不负责锁屏/杀后台后的唤醒（那是系统推送的领域，见已搁置的设计文档）；
- 零服务端改动、零外部依赖、零新增网络请求（纯前端）。

## 2. 事件（三类，全部用前端已有数据）

| 事件 | 判定依据（现有数据） | 提醒强度 |
|---|---|---|
| `done` 回合完成 | 同会话 `trace.live.state` 从非 idle → `idle` | 单短音 + 短震 |
| `approval` 待授权 | `state.data.interactions` 出现新的 `kind === 'exec_approval'` | 双音（更醒目）+ 长震 |
| `ask` 待回答 | `state.data.interactions` 出现新的 `kind === 'ask_question'` | 双音 + 长震 |

- 数据来源事实：`live` 状态机（`model/tool/waiting/idle`）与 `interactions`（`exec_approval` / `ask_question`）都在
  SSE `live` envelope 与 `/live`、`/trace` 轮询响应里（`applyStreamSnapshot` 约 `execution-ui.js:2756`、`loadLive`、`loadTrace`）。
- 失败（failed）提醒 MVP 不做（可后续加独立音型）。

## 3. 提醒手段

| 手段 | 实现 | 备注 |
|---|---|---|
| 声音 | Web Audio 合成 beep（`OscillatorNode`，无音频资源文件）：完成 = 单短音（~880Hz/160ms）；授权/提问 = 双音（如 880→1320Hz 各 120ms）。音量 ~0.35 | 浏览器自动播放策略要求用户手势解锁：监听首次 `pointerdown`/`keydown` 同步创建/`resume` 一个全局 AudioContext（参考现有语音的解锁手法） |
| 震动 | `navigator.vibrate()`：完成 `[120]`；授权/提问 `[60,40,60,40,60]` | Android Chrome/Edge 支持；iOS 无（静默忽略） |
| 标题 | `document.title` 加未读前缀：`(1) 远程控制 · …` | 回归焦点/进入对应会话清零 |

**标题现状**：`document.title` 目前只在 `updateHostIdentity()`（`execution-ui.js:12979`）一处按 host 名设置。
需抽出统一的 `refreshDocumentTitle()`，合并「host 名 + 未读计数」两个因素。

## 4. 检测机制（防误报设计）

前端新增一个小状态机 `state.pageNotice = {conversationId, liveState, seenInteractionIds: Set, unread: 0, lastAt: 0}`：

1. **只在「新数据应用到当前会话」后检查**（SSE `applyStreamSnapshot`、轮询 `/live`、`/trace` 加载完成）；
2. **切会话 / 首次加载 → 只重建基线**（记录当前 live 与 interaction id 集合，不触发提醒）；
3. `done`：`prev.liveState !== 'idle' && next.liveState === 'idle'` 且会话 id 相同 → 响一次；
   - 防抖：同会话 500ms 内不重复；
   - 切换会话时的空数据/加载态不能造成假的 `idle`（以 conversationId 匹配 + 数据 loaded 标记判断）。
4. `approval` / `ask`：`next.interactionIds - seenInteractionIds` 非空 → 按 kind 分类响；
   - 已通知过的 interactionId 记入会话级 `seenInteractionIds`（同一 interaction 重复出现不重复响）。
5. 重连/重复 envelope（同一帧重发）不会触发（纯「上一帧 → 本帧」比较）。

## 5. 开关（设备级偏好）

- 放 **localStorage**（设备相关：手机要震动，电脑不需要）：键如 `pageNotice`，值 `{sound: true, vibrate: true}`，默认都开。
  - 理由：与「声音/震动」强绑定的是设备（手机/桌面），走跨端 ui settings 会把手机震动同步到电脑，语义不对。
- UI：**显示设置弹窗**（`displaySettingsModal`，现有字体/缩放）里加一个「提醒」小节：提示音、震动 两个开关。
- 不加服务端设置（无跨端需求）。

## 6. 边界与降级

- AudioContext 未被用户手势解锁（从没点过页面）→ 不出声，标题/震动仍生效，不报错；
- iOS：`navigator.vibrate` 不存在 → 静默跳过；
- 非当前会话的完成（`overview.active` 里其他会话）→ **MVP 不提醒**（前端只有当前会话的 trace/interactions 数据）；后续可从 overview.active 补齐；
- 页面隐藏时：桌面浏览器后台 tab 的 SSE/轮询通常还在跑（声音可响）；Android PWA 切后台很快被系统挂起 → 不保证；
- 正在看该会话（页面可见）也照常提醒（简单可预期）；「前台不响」可留作后续子开关。

## 7. 实现落点（未开工）

| 文件 | 改动 |
|---|---|
| `control/execution-ui.js` | `initPageNotice()`（localStorage 开关 + 手势解锁 AudioContext + `visibilitychange` 清未读）；`playNoticeSound(kind)`（WebAudio 合成）；`vibrateNotice(kind)`；`pageNoticeOnFrame({conversationId, live, interactions, loaded})` 状态机并挂到 SSE/轮询数据应用点；`refreshDocumentTitle()` 合并未读计数（替换 `updateHostIdentity` 里的直接赋值） |
| `control/execution.html` + `control/execution.css` | 显示设置弹窗加「提醒」小节 + 两个开关（样式复用现有开关/滑块行） |
| 测试 | `test/execution.test.js` 追加静态断言（新增 id 存在、关键函数存在） |

- **无需服务端改动**、无新依赖、无新接口。

## 8. 里程碑

| 阶段 | 内容 |
|---|---|
| M1（MVP） | `done` / `approval` / `ask` 三类提醒 + 声音/震动/标题 + 显示设置两个开关 |
| M2（可选） | 跨会话完成提醒（overview.active）、失败音型、「页面可见时不响」开关 |

## 9. 待确认

- 声音/震动默认开是否符合预期（默认全开，可关）；
- 提醒是否要区分「/ask 与 /approval 的优先级/文案」—— 声音只区分「需要响应」和「完成」两类即可。
