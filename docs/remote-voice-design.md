# 远程控制页语音能力（Voice Input / Voice Chat）调研与实现技术方案

> **状态**：调研与本机最小功能性验证完成（2026-12-29）；M1（Voice Input）、M2（Voice Chat 中继）、M3（语音工具集 + `work_landed` 进展播报）已合并主分支（`feat/remote-voice` → `master` / 引擎 `main`）并随插件 **0.3.71**（引擎 **0.2.74**）发布（2026-12-30）。**已确认决策**：浏览器 ↔ 执行服务通道采用 **SSE + POST 分块**；Voice Chat 与会话联动按 **完整复刻 Cursor 语音通话** 作为目标设计（见 5.4）。**输入框样式调整**：上下文圆环移到上一行左侧；输入框左侧新增「麦克风」按钮（语音输入），页面右上角新增「波形」按钮（语音对话），对齐 Grok Build/Cursor 交互（见 5.5）。**语音按钮显示开关（2026-12-29 追加）**：两个语音按钮在远程设置页各自独立配置是否显示，**默认都不显示**（见 5.5）。**内部会话字段写入能力已实测**：Agent Host 的写/读通道可用，引擎 `cursor-byok-enhanced` 已补齐 voice proto 字段与语音状态机（M1/M2/M3，见 5.4 第 6 条）。

> **实施进展（2026-12-30，`feat/remote-voice` 分支，未提交未发版）**
>
> 桥接已实现：`control/execution-voice.js`（凭据读取/解密：state.vscdb + macOS Keychain / Windows DPAPI + AES-256-GCM、虚拟账号回退 account-backup.json；`status` GetRealtimeVoice 探测；`transcribe` StreamStt h2c；Voice Chat 中继：Mint → DoH → xAI Realtime WS，音频上行/下行、转写；**默认语音工具集 8 个**：`send_task`、`recall_text_messages`、`search_conversations`、`peek_changes`、`peek_runs`、`peek_agents`、`stay_silent`、`end_the_call`（对齐 Cursor 默认计划，工具名/参数一致）；`send_task` → `sendUserMessage(voiceCall:true)` + `function_call_output` + `response.create`；**`work_landed` 进展播报**：任务完成后以 `async_update.add`（topic `work_landed`）推给实时模型播报最终答复；并发/空闲超时）· `control/execution-server.js` 新增 `/api/execution/voice/{status,stt,call/start,call/audio,call/cancel-response,call/stop,call/events}`（沿用 `/api/` 鉴权，SSE 周期复核）+ 只读工具实现（`voiceRecallMessages` / `voiceSearchConversations` / `voicePeekChanges` / `voicePeekRuns` / `voicePeekAgents`）+ `voiceWatchWork` 轮询会话完成并回传最终答复 · `control/execution.js` 新增 `searchExecutionMessages`（跨会话消息搜索，供 `search_conversations`）、导出 `computeDiffRows`（供 `peek_changes`）· `control/agent-host.js` `sendUserMessage` 支持 `voiceCall`（`sentByVoiceCall`）· 前端：圆环移至上一行工具条最左、输入框左侧麦克风按钮（图标加大，长按输入框亦可触发语音输入）、顶栏右上角波形语音对话按钮（默认隐藏）、设置弹窗「语音按钮」两个独立开关（server 键 `voiceButtons`，默认 `{input:false,chat:false}`，说明文案收进 `?` tips）、Voice Input 录音（24k PCM 重采样）→ 转写填入输入框、Voice Chat 通话面板（转写/工具/任务/静音/打断/挂断 + PCM 播放队列 + 工具中文标签）、状态探测与不可用/非安全上下文提示。
>
> 引擎（cursor-byok-enhanced）已实现：§4 proto 字段补齐（UserMessage 27/28/34/35/36/41、AgentRunRequest 35、ConversationStateStructure 43–47、InteractionUpdate 30 + VoiceCallUtterance/PendingAnswer/Notes）、§5.A/B/C 状态机（clearStale / addVoiceCallTimeMessage / fallback reminder / closeVoiceCallAnswer TERMINAL 话语事件 / checkpoint 回写 / stale / 失败取消路径 / reopen / clip）、**§5.D M2**（`duringVoiceCall` + `SendToCall`：reminder 切换（`voiceCallSystemReminder` / 继承文案）、工具定义注入（根 run）、`record_voice_call_send` SEND 话语与 `ended_on_send`、`voiceCallUtterance` 事件、turn 结束跳过 text fallback）、**§5.E M3**（`voice_call_notes` 日志透传、`voice_call_time_task_ids` 状态透传回写、`inherits_voice_call` 继承判定）；`cargo fmt` + `clippy -D warnings` + `cargo test -p cursor-server` 全量通过（voice_call 单测 24 + 集成 3）。
>
> 测试：桥接 `test/execution-voice.test.js`（21 项）+ `test/execution.test.js`（44 项）+ 全量 `node --test test/*.test.js` 738 项通过（708 pass / 30 skip）；真机验证：`/voice/status`、`/voice/stt`、Voice Chat 中继（转写 → send_task → 工具回填 → 二次播报）、设置开关持久化、输入框布局截图、新 8 工具 session.update 建连成功（ego-browser，`已连接，可以直接说话`）。
>
> 尚未实现（后续）：版本号 / CHANGELOG / 发版；可选的 `work_overheard`（thinking-notes）与进度类 `work_landed`/`progressUpdates` 细化（当前只在任务完成/失败/取消时播报一次结果）。

> **真机端到端调通与 Grok Build 语音功能对齐（2026-12-30 晚）**：修复手机真机「已连接但说话无回复」——① 点击语音按钮时在同步用户手势内解锁采集/播放 AudioContext（`unlockVoiceAudio`），`startVoiceCapture` 不再 `await context.resume()`（无手势时 resume 会挂起并把采集卡死）；② 音频上传由固定 4800B/100ms 小包改为按已累积队列整块发送（≤1 秒/块、队列上限 30 秒，自动匹配 RTT，公网隧道下保持实时）；③ SSE 断开（页面关闭/刷新）自动 `callStop` 释放并发额度（once guard），`connectVoiceCallEvents` 按 callId 忽略旧通话 abort，上传连续失败提示；④ 音频块上限 256KB、`/call/start` 支持 `voiceId/speed/language`、新增 `/api/execution/voice/call/config`（`callConfigure` 重发 `session.update` 实时改配置）。对齐 Grok Build：语音条（计时 + 28 根实时波形按 user/assistant 状态着色 + 状态文字 聆听中/思考中/说话中/已静音 + 麦克风/设置/记录/挂断图标按钮）、配置菜单（Voice 29 音色 · Speed 0.75x–2x · Language Auto-detect + 28 语言 · Microphone 设备枚举；localStorage `cx-voice-prefs-v1` 持久化、通话中实时生效、麦克风热切换重连采集）、语音记录（实时转写气泡 + 历史记录列表/详情，localStorage `cx-voice-records-v1` 保留 30 条；通话条「记录」按钮看当前/列表，设置弹窗「查看历史语音对话」随时回看）。真机端到端验证（真实中文语音 WAV 作为麦克风输入，本机 13590）：转写「你：你好，请用一句话介绍你现在能做什么。」→「助手：你好！我是你的编程语音助手…」+ 19 个音频块播放、上传 160 块、计时/状态/配置/记录均通过；测试全量 742（712 pass / 30 skip / 0 fail）；部署 release `0.3.70-1SkKZM`。
>
> **语音性能整改、全屏模式与语音输入体验（2026-12-30 深夜）**：
> **根因实测**：① 本机直连 xAI Realtime 实测回合固有延迟仅 1.0–1.6 s（末段语音到达 → server_vad 静音 0.5 s → 首音频 0.35–1.0 s；`session.updated` 确认 xAI 默认 `threshold 0.85 / silence_duration_ms 500 / prefix_padding_ms 333`）；② 卡顿/20 秒延迟的两大传输根因：旧的「单请求串行、每块 ≤1 s」上传在隧道 RTT 下吞吐上限 ≈ 1 s 音频/RTT、积压越滚越大；24 kHz PCM16 上下行约 128 KB/s（base64）远超隧道可用带宽（本机 Clash 客户端侧实测 7–32 KB/s）；③ 另实测 **Cloudflare 隧道对无 `content-length` 的 `fetch` 流式请求体会整段缓冲后才转发源站**（浏览器 `ReadableStream` 上传在本地 HTTP/1.1 直接不支持，经隧道则 8 秒后才到达），因此放弃流式请求体上传；④ 播放无抖动缓冲、xAI 提前推完音频后台状态提前切回聆听中、外放回声可能触发自我打断（吞内容）。
> **桥接实现**：**G.711 μ-law 默认省流**（xAI 支持 `audio/pcmu` 8 kHz，实测转写/回复/VAD 正常，上下行各约 8 KB/s 原始 / 10.7 KB/s base64，为 24k PCM 的 1/6；`buildVoiceSessionUpdate` 默认 `pcmu`，`callStart/callConfigure` 支持 `audioFormat`，设置菜单新增 **Quality** 行 Standard 8k / High 24k，通话中切换重发 `session.update` 并重连采集/切换解码）；**有序流水线分块上传**：`/call/audio` 支持 `seq`，`callAudio` 按 `audioNextSeq + audioPending` 服务端重排、重复 seq 幂等、缺口 1.5 s 超时跳过；客户端 `createOrderedUploader` 最多 3 个并发在途、按 RTT 自适应批大小（≤2 s/包、队列 30 s、单请求 10 s 超时、失败重试 1 次自动去重）；**流式语音输入会话**：`/voice/stt/start`（`transcribeOpen` 打开 StreamStt）→ `/voice/stt/audio?sessionId&seq`（原始二进制分块，服务端重排）→ `/voice/stt/stop`（返回最终文本；支持 `discard`），客户端录音期间以 12 kHz PCM16（实测识别正确且比 24 kHz 少一半流量，24 KB/s）并发上传，失败/不可用回退一次性 `/voice/stt`；**播放抖动缓冲**：首块/欠载后预留 180 ms 排程，`sources` 跟踪、`response-done` 等实际播完再切回聆听中，`response-cancelled`/`speech-started`/点波形打断时 `flushVoicePlayback` 立即停播；**半双工**：助手说话期间暂停上传并丢弃未发麦克风音频，点波形 `interruptVoiceCall` 打断；**启动提速**：去掉点击时 `refreshVoiceStatus(force)` 阻塞、采集与 `call/start` 并行（连接前缓冲音频）、采集缓冲 2048 帧。
> **前端**：语音对话**默认全屏**（`#voiceCallPanel[data-mode="full"]` 挂到 body 覆盖全屏：大波形/环形脉冲 logo/气泡转写/底部五按钮 收起·静音·设置·记录·挂断），可切回半屏语音条；全屏为 `voiceCallFull` overlay（移动端系统返回只收起为半屏、不挂断）；**配置菜单**改 `position: fixed` 锚定设置按钮、自动向上弹出并限制在视口内（不再压住输入框）；**语音输入状态条** `#voiceInputPanel`：`preparing`（正在准备麦克风… 动画）→ `listening`（正在聆听，可以说话了 + 计时 + 电平波形 + 取消）→ `transcribing`（正在转写…）；长按输入框同样进入该流程。
> **验证**：本地 ego-browser（390×844，真实中文 WAV 注入 + 受托点击）：全屏默认/切半屏/系统返回收起、菜单在面板上方且不遮挡输入区、点波形打断、音质切 24k 完整回复（17 块 0 间隙）；语音对话末段语音→首音频可听 **1.31 s**、16 块音频排程间隙全 0；模拟 700 ms RTT 反向代理下 **1.58 s**、间隙全 0、上行并发峰值 3；语音输入本地停止→填入 **0.65–0.7 s**、700 ms RTT 下 **1.9 s**（流式上传 11 块并发 2 + stop）。测试全量 746（716 pass / 30 skip / 0 fail）；部署 release `0.3.70-lzlopR`。遗留：`work_overheard` 等播报细化；隧道可用带宽受本机代理路由影响仍建议保持默认 Standard 8k。
>
> **语音输入二次提速（2026-12-30 深夜续）**：探测真实 StreamStt 发现引擎在录音期间就回传中间文本（首个 partial ≈1.7 s，之后持续更新；停止后收尾固定 ≈0.4 s）。改造：① `createStreamSttSession` 新增 `onText`/`text()`，`/stt/audio` 响应回传当前中间文本；前端录音期间在语音输入状态条下方实时预览（`#voiceInputPreview`），**停止瞬间把最后的中间文本立即填入输入框**（不聚焦），最终结果到达后 `replaceComposerText` 原位替换（失败则插入、出错则移除）；② **停止请求合并尾部音频**：`createOrderedUploader` 新增 `detachPending()`/`lastSeq`，`/stt/stop` 接收 `{seq, pcm16, finalSeq}`，服务端先写入尾包并等待在途乱序分块补齐（`VOICE_STT_FINISH_WAIT_MS=1500`）后收尾，省掉「等上传 idle 再 stop」的一次 RTT；③ `/stt/start` 提前到点击瞬间与 `getUserMedia` 并行；STT 上传并发 2→3、单请求超时 8 s；④ 取消/结束竞态下延迟建立的会话自动 `discard`。实测：本地停止→最终替换 **0.47 s**（原 0.65–0.7 s），停止→可见文字 ≈0.01 s（中间文本即时插入）；700 ms RTT 代理下停止→最终 **1.26–1.29 s**（原 1.93 s），说话中实时预览陆续出现（首字 ≈2.4 s，之后每 0.3–0.7 s 更新）；取消/长按正常。测试全量 747（717 pass / 30 skip / 0 fail）；部署 release `0.3.70-yPLZzR`。
>
> 面向的入口：Grok Build（Cursor）输入框右侧的 **Start voice chat**（实时语音对话）与 **Voice Input（⌘⇧+Space）**（语音输入/听写）。
>
> 相关文档：[远程控制使用说明](remote-control.md) · [远程控制实现技术方案](remote-control-design.md) · [工作原理详解](architecture.md) · 返回 [文档中心](README.md)

## 目录

1. [结论](#1-结论)
2. [本机最小功能性验证（2026-12-29）](#2-本机最小功能性验证2026-12-29)
3. [协议细节：两条独立通道](#3-协议细节两条独立通道)
4. [总体架构与信任边界](#4-总体架构与信任边界)
5. [模块设计](#5-模块设计)
6. [接口清单（草案）](#6-接口清单草案)
7. [安全与隐私](#7-安全与隐私)
8. [分阶段实施 M0–M3](#8-分阶段实施-m0m3)
9. [测试与验收](#9-测试与验收)
10. [风险与限制](#10-风险与限制)

## 1. 结论

**可行。** 远程控制页可以通过本机已运行的桥接基础设施，复用 Grok Build（Cursor）账号的官方语音能力：

| 能力 | 通道 | 结论 |
|---|---|---|
| Voice Input（语音输入/听写） | Cursor 后端 `aiserver.v1.AiService/StreamStt`（Connect bidi 流） | ✅ 经本机引擎后端转发可用，返回 `KIND_FINAL` 转写文本 |
| Voice Chat（实时语音对话） | `MintRealtimeVoiceSecret` → xAI Realtime WebSocket（`grok-voice-3.0`） | ✅ 签发、握手、VAD 断句、转写、音频回复、`send_task` 工具调用闭环全部实测通过 |

关键事实：

- **不需要改 Cursor 客户端，也不需要改引擎路由**：语音 RPC 走引擎的 `fallback(proxy::forward)` 原样转发到 `api2.cursor.sh`；执行服务只要带上本机 Cursor 登录令牌调用引擎后端（`status.json.backend`）即可。
- **凭据**：`state.vscdb` 的 `cursorAuth/accessToken` 是 OS 安全存储加密值（`cursor-safe-storage:v1:`）：macOS 上可用钥匙串条目 `Cursor Safe Storage` / `Cursor Key` 解密为有效 JWT；Windows 上用 Cursor `Local State` 的 `os_crypt.encrypted_key`（DPAPI，当前用户）解出 32 字节 AES 密钥，再以 AES-256-GCM 解 `v10` 载荷（12 字节 nonce + 密文 + 16 字节 tag）同样得到有效 JWT（0.3.72 起）。执行服务侧自行解密，浏览器永远拿不到令牌。
- **Voice Input 必须用 `StreamStt`**：实测 `TranscribeAudio` 与 `TextToSpeech` 均返回 `401 "Upgrade to Pro."`，`GetDictationAccess` 返回 404；`StreamStt` 可用且实时（partial/segment/final 事件模型）。
- **Voice Chat 走 xAI Realtime**：`MintRealtimeVoiceSecret` 返回 `clientSecret` / `model: grok-voice-3.0` / `websocketUrl: wss://api.x.ai/v1/realtime?strip_transcript_speech_tags=true` / `voiceId: ara` / `idleSeconds: 600`。WebSocket 用子协议 `xai-client-secret.<clientSecret>` 鉴权，OpenAI Realtime 兼容事件流；输入/输出 PCM16 均为 24 kHz。
- **网络前提（必须处理）**：本机系统 DNS 把 `api.x.ai` 污染解析到 `108.160.172.200`（直连超时）；DoH（`cloudflare-dns.com`）返回真实 Cloudflare 边缘 `104.18.18.80 / 104.18.19.80`，以「IP 建连 + `servername: api.x.ai` + `Host: api.x.ai`」可通。**Bun 运行时会忽略 JS 层 `dns.lookup` 补丁**，实现必须用 DoH + 显式 IP/SNI（Bun 的 `WebSocket` 构造支持 `{protocols, headers, tls:{serverName}}`，已实测）。
- **与会话联动**：实时语音侧可定义 `send_task` function 工具（与 Cursor 自身语音计划同名同语义）；模型产出 `function_call` 后由执行服务调用现有 Agent Host `sendUserMessage` 写入会话，再回填 `function_call_output` + `response.create` 让语音模型播报结果——实测闭环通过（用模拟输出验证，未触碰真实会话）。

## 2. 本机最小功能性验证（2026-12-29）

环境：Cursor 3.36.19（桥接 0.3.70 / 引擎 0.2.73）、执行服务运行时 Bun 1.5.0、macOS arm64。

### 2.1 凭据与转发

| 验证项 | 做法 | 结果 |
|---|---|---|
| 读取登录令牌 | 只读打开 `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` 的 `ItemTable` 键 `cursorAuth/accessToken`；`security find-generic-password -s "Cursor Safe Storage" -a "Cursor Key" -w` 取钥匙串密钥；`PBKDF2-SHA1(iter=1003, len=16)` + `AES-128-CBC(IV=0x20×16)`，去掉开头 `v10` 3 字节 | ✅ 解出有效 HS256 JWT（`aud=https://cursor.com`，`exp` 为签发后约 24 h） |
| 经引擎转发 | `POST http://<status.json.backend>/aiserver.v1.AiService/<Method>`，请求头 `authorization: Bearer <token>`、`content-type: application/json`、`connect-protocol-version: 1` | ✅ `DashboardService/GetMe` 200；引擎日志出现 `forwarded Cursor backend request ... upstream_host=api2.cursor.sh` |
| 语音状态 | `GetRealtimeVoice` | ✅ 200 `{"voiceId":"ara","voiceChat":"VOICE_CHAT_STATE_ON"}` |
| 语音密钥签发 | `MintRealtimeVoiceSecret` `{surface:"desk", language:"zh"}` | ✅ 200 `{clientSecret, model:"grok-voice-3.0", websocketUrl:"wss://api.x.ai/v1/realtime?strip_transcript_speech_tags=true", voiceId:"ara", idleSeconds:600}`（带 `agentId` 时未返回 `sessionPlan`，客户端有本地默认计划回退） |
| 不可用接口 | `TranscribeAudio`、`TextToSpeech` | ❌ 401 `Upgrade to Pro.`（本账号/当前接口门槛；本方案不依赖） |
| 不可用接口 | `GetDictationAccess`、`GetDictationVocabulary` | ❌ 404（api2 无此路由；客户端听写实际走 `StreamStt`） |

### 2.2 Voice Input：`StreamStt`

- 用 `say` 生成 16 kHz / 16-bit / mono 中文 WAV，按 Cursor 客户端的消息模型发送：
  - 连接：`node:http2`（h2c）到引擎后端 `POST /aiserver.v1.AiService/StreamStt`，`content-type: application/connect+json`、`connect-protocol-version: 1`。
  - 请求帧（5 字节 Connect envelope：flags=0x00 + 4 字节大端长度 + JSON）：
    1. `{"config":{"language":"zh"}}`
    2. `{"audio":{"pcm16":"<base64 PCM16>"}}` × N（可 100 ms 分块）
    3. `{"control":{"type":"TYPE_STOP"}}`
    4. end-stream 帧（flags=0x02，body `{}`）
  - 响应帧：`{"text":"你好，这是语音输入测试","isFinal":true,"kind":"KIND_FINAL"}` ✅（Node 24 与 Bun 1.5.0 均通过）

### 2.3 Voice Chat：xAI Realtime

- 连接：`websocketUrl` 追加 `model=grok-voice-3.0`；子协议 ``xai-client-secret.<clientSecret>``。因 DNS 污染，先用 DoH 得到真实 IP，再 `new WebSocket('wss://<ip>/v1/realtime?...', {protocols:[...], headers:{Host:'api.x.ai'}, tls:{serverName:'api.x.ai'}})`（Bun 1.5.0 实测 `WS OPEN`）。
- `session.update`（要点）：
  ```json
  {
    "type": "session.update",
    "session": {
      "voice": "ara",
      "instructions": "<系统指令>",
      "turn_detection": {"type": "server_vad"},
      "audio": {
        "input":  {"format": {"type": "audio/pcm", "rate": 24000}, "transport": "json",
                   "transcription": {"model": "grok-transcribe", "language_hint": "zh"}},
        "output": {"format": {"type": "audio/pcm", "rate": 24000}, "transport": "json", "speed": 1}
      },
      "tools": [{"type": "function", "name": "send_task", "description": "...",
                 "parameters": {"type": "object", "properties": {"request": {"type": "string"}}, "required": ["request"]}}]
    }
  }
  ```
  实测 `session.updated` 回显 `audio.input.format = {type:"audio/pcm", rate:24000}`、`audio.output.format` 同、`tools` 长度 1。注意：`format` 必须是对象（传字符串 `"pcm16"` 会报 `invalid type: string "pcm16", expected struct AudioFormat`）。
- 上行：`{"type":"input_audio_buffer.append","audio":"<base64 PCM16 24 kHz mono>"}`，100 ms 一块（按 40 ms 间隔发送约等于实时流）。
- 下行事件（实测序列）：`session.created` → `conversation.created` → `session.updated` → `input_audio_buffer.speech_started` → `conversation.item.input_audio_transcription.updated`（增量）→ `input_audio_buffer.speech_stopped` → `input_audio_buffer.committed` → `conversation.item.input_audio_transcription.completed`（用户话语定稿）→ `response.created` → `response.output_audio_transcript.delta`（助手文字增量）→ `response.audio.delta`（base64 PCM16 24 kHz 音频增量）→ `response.output_audio_transcript.done` → `response.output_audio.done` → `response.done`。
- 工具闭环（实测）：语音“请让编程助手帮我看看当前项目的 Git 状态。” → `response.function_call_arguments.done` `{call_id, name:"send_task", arguments:"{\"request\":\"请查看当前项目的 Git 状态…\"}"}` →（模拟）回填 `conversation.item.create {item:{type:"function_call_output", call_id, output}}` + `{"type":"response.create"}` → 助手播报“编程助手反馈： 当前分支是 master，工作区干净，没有未提交的改动。” → `response.done`。

### 2.4 网络与依赖

- `api2.cursor.sh`：系统 DNS 可直连（200）。
- `api.x.ai`：系统 DNS → `108.160.172.200`（超时）；DoH → `104.18.18.80 / 104.18.19.80`（401 未鉴权，连通）。
- Bun 1.5.0：`node:http2`（StreamStt）、`WebSocket`（`protocols/headers/tls` 选项）、`node:crypto`（解密）均可用；**`dns.lookup` 的 JS 补丁对 Bun 内部解析无效**（Node 有效）。

## 3. 协议细节：两条独立通道

```text
Voice Input（听写）：  浏览器录音 → 执行服务 → 引擎后端 → api2.cursor.sh
                        aiserver.v1.AiService/StreamStt（Connect bidi，config→audio→STOP）

Voice Chat（对话）：   浏览器音频 ⇄ 执行服务中继 ⇄ wss://api.x.ai/v1/realtime
                        mint 走 引擎后端 → api2.cursor.sh（MintRealtimeVoiceSecret）
                        对话上下文与工具经 session.update 下发；工具调用回到执行服务执行
```

两者不共享通道、不共享状态，可独立交付、独立开关、独立降级。

## 4. 总体架构与信任边界

```text
手机浏览器（远程控制页；HTTPS 隧道 = 安全上下文）
  │ 同源 Cookie + 页面令牌 + Host/Origin（现有鉴权机制）
  ▼
执行服务 control/execution-server.js（0.0.0.0:<executionPort>）
  ├─ 凭据层：Cursor 登录态（state.vscdb + Keychain 解密；虚拟账号回退备份）
  ├─ Voice Input：StreamStt 客户端（Connect bidi over h2c → 引擎后端）
  ├─ Voice Chat：通话中继（Mint → DoH 解析 → xAI Realtime WS → 事件/音频转发）
  └─ 会话联动：Agent Host sendUserMessage / 读取会话（复用现有 control）
  │ HTTP/2 h2c + Bearer（本机回环）
  ▼
引擎后端 status.json.backend（127.0.0.1:<port>）──fallback proxy::forward──▶ api2.cursor.sh
执行服务 ── TLS（IP + SNI/Host = api.x.ai）──▶ wss://api.x.ai/v1/realtime
```

- 浏览器既不接触 Cursor 令牌，也不直连 x.ai；所有语音流量经执行服务本机中继。
- 新端点必须复用现有 `authorizeStreamRequest` / Cookie + 页面令牌 + Host/Origin 校验与限流（`execution-server.js` 现有机制），并增加语音专属限额（并发通话数、单帧大小、单次时长、空闲超时）。

## 5. 模块设计

### 5.1 凭据层（新增 `control/execution-voice.js` 或独立 `control/voice-auth.js`）

- `readCursorAccessToken({home})`（macOS / Windows）：
  1. 只读读 `state.vscdb` 的 `ItemTable.cursorAuth/accessToken`（`cursor-safe-storage:v1:` + base64；解密后为 JWT）；
  2. macOS：钥匙串 `security find-generic-password -s "Cursor Safe Storage" -a "Cursor Key" -w` → `PBKDF2-SHA1(1003, 16)` → `AES-128-CBC`（IV 16 个 0x20，去首 3 字节 `v10`，去 PKCS#7 填充）；
  3. Windows（0.3.72）：`<APPDATA>/Cursor/Local State` 的 `os_crypt.encrypted_key`（base64，去 `DPAPI` 前缀）经 PowerShell `ProtectedData.Unprotect`（CurrentUser，插件宿主 PATH 可能缺 WindowsPowerShell，按绝对路径解析）解出 32 字节 AES 密钥 → `AES-256-GCM` 解 `v10` 载荷（12 字节 nonce + 密文 + 16 字节 tag）；
  4. 解析 JWT `exp` 做内存缓存（到期前 10 分钟重读；RPC 401 时强制重读一次）。
- 虚拟账号模式（`/__byok-api__/account` 返回 `mode: "virtual"`）时，`state.vscdb` 内是本地假令牌；真实令牌在引擎管理的 `account-backup.json`（备份文件位置由引擎决定），读不到则提示「请在电脑上切回真实账号后重试」。
- Linux（keyring / basic_text）尚未适配：加密凭据返回 `unsupported_platform`，Voice 功能整体禁用并给出原因（明文令牌仍可用）。
- 令牌只驻留执行服务内存，不写日志、不进前端、不写 `bridge.db`。

### 5.2 引擎转发适配

- 从 `root/status.json` 读 `backend` 与 `state`；仅 `state === "connected"` 时启用语音。
- 提供统一 `cursorRpc(method, body)`（JSON unary）与 `performStreamStt(pcmChunks, {language})`（h2c + Connect 帧编码/解码）两个最小封装。

### 5.3 Voice Input

**前端（`control/execution-ui.js`）**

- 输入框工具栏新增麦克风按钮（对标 Cursor 的 Voice Input）；点击开始、再点结束；录音中显示波形/时长与取消。
- 采集：`getUserMedia({audio})` → `AudioContext` + `AudioWorklet`（`ScriptProcessor` 兜底）重采样为 24 kHz PCM16 mono（实测 16 kHz 亦可识别，按客户端的 24 kHz 对齐）。
- 交互：结束后把转写文本插入 composer（可编辑再发送）；或提供「说完直接发送」偏好。

**后端接口（两档，先做 A）**

- A（最小）：`POST /api/execution/voice/stt`（原始 PCM16 24 kHz 字节或 base64）→ 服务端向 `StreamStt` 写 `config → audio×N → STOP → end-stream`，返回 `{ok, text}`。一次请求完成，延迟约 1–2 s。
- B（可选增强）：`POST .../voice/stt/start` → `POST .../voice/stt/audio`（分块）→ `GET .../voice/stt/events`（SSE `partial/segment/final`）→ `POST .../voice/stt/stop`，提供实时 partial 显示。复用现有 SSE 模式，不引入新依赖。

### 5.4 Voice Chat

**后端通话中继（`control/execution-voice.js`）**

- `start`：鉴权 →（语言）`MintRealtimeVoiceSecret` → DoH 解析 `api.x.ai`（缓存 TTL）→ 逐个 IP 尝试 `new WebSocket(ipUrl, {protocols:["xai-client-secret.<secret>"], headers:{Host:"api.x.ai"}, tls:{serverName:"api.x.ai"}})` → 发送 `session.update`（voice/instructions/tools/audio 24 kHz/`server_vad`）→ 收到 `session.created`/`session.updated` 后返回 `callId`。
- `audio`：浏览器分块上传 PCM16 24 kHz（100 ms）→ 转发 `input_audio_buffer.append`。
- `events`：SSE 推送（已确认通道：浏览器 POST 分块上传 + 上行 SSE 下行；不引入 WebSocket 依赖）：
  - `user-transcript`（增量/定稿）；`assistant-transcript`（增量/定稿）
  - `audio`（base64 PCM16 24 kHz 增量，供浏览器排队播放）
  - `tool`（`function_call` 名称与参数）
  - `state`（connecting / live / closed）、`error`（含 session_limit / concurrent_sessions 等分类）
- `stop`：关闭 WebSocket、释放会话；空闲按 mint `idleSeconds`（600 s）自动挂断；并发上限（如 1 通/principal）、单帧与总时长上限。
- `session.update` 的 `instructions`：固定基线 + 会话上下文摘要（工作区路径、会话标题、最近消息摘要，限制长度，防注入）+ `send_task` 工具定义。
- 事件/方法对齐 Cursor 客户端（`xai-client-secret` 子协议、`session.update`、`input_audio_buffer.append`、`conversation.item.create`、`response.cancel`、`response.create`、`conversation.item.truncate` 等），保证后续兼容。

**工具与会话联动（目标：完整复刻 Cursor 语音通话；已确认方向）**

目标是与 Cursor 桌面端语音通话对会话的语义保持一致（而非仅轻量的 `send_task` 摘要）。按客户端拆包观察，需要覆盖的协议面：

1. **会话上下文与语音话语（request context 语音字段）**
   - 客户端观测到的 `agent.v1` 字段：`UserMessage` / RequestContext 上的 `sent_by_voice_call`、`during_voice_call`、`inherits_voice_call`、`voice_call_id`、`voice_call_notes {request, message_id}`、`voice_calls_read_utterances`、`voice_call_utterances`（`VoiceCallUtterance {id, kind: KIND_SEND | KIND_TERMINAL, text, answers_message_ids, failed}`）、`voice_call_pending_answer {message_ids, reads_utterances, ended_on_send, reopened_terminal_id, call_id}`、`voice_call_time_task_ids`、`writes_voice_call_utterances`、`transcript_parent_conversation_id` 等。
   - 服务端/守护进程回传的 `agent.v1` 更新 `voice_call_utterance`（客户端 `voiceCallUtteranceStream` 按 composerId 订阅并保留最近 50 条）。
   - **实现前必须先探测**：Agent Host 的 `SendMessage` / `SendAction` 是否接受携带上述语音 request-context 字段的消息/动作（当前远程页只用了 `sendUserMessage` → `userMessageAction`）；若不接受，需要评估等价替代字段的语义损失。

2. **语音工具集（对齐客户端默认会话计划）**
   - 本地工具：`send_task`（把任务发给当前会话）、`recall_text_messages`、`search_conversations`、`peek_changes`、`peek_runs`、`peek_agents`、`stay_silent`、`end_the_call`。
   - 云端工具：`ExecuteCloudAgentVoiceTool`（本方案只面向本地会话，可不启用）。
   - 服务器未下发 `sessionPlan` 时使用客户端默认计划：默认菜单（voices/speeds/languages）、`replyLines`（缺省回复文案）、`timing`（`serverReadTimeoutMs` / `sendTaskTimeoutMs` / `progressPollIntervalMs` / `progressIdleHoldMs`）、`toolsJson` 对应的工具定义；`session.update` 的 `instructions` 必须与工具/回复文案配套（含 `send_task` 指令、`work_landed` / `work_overheard` 等语义）。

3. **进展与结果播报**
   - 客户端以 `conversation.item.create` 写入 `function_call` + `function_call_output` 对（如 `work_landed`、`work_overheard`、`user_message` 等进度注记）以及 `async_update.add` 帧，让实时模型继续播报会话进展/结果。
   - 需要监听会话运行与交互状态（现有 Agent Host watch / bridge.db 轨迹）来生成这些更新。

4. **通话生命周期与客户端行为对齐**
   - `callId`、`agentId`（会话 ID）、`agentEpoch`、`sessionPlan`、mint 重试、`idleSeconds` 挂断、重连/`resumption`、barge-in（`response.cancel`、`conversation.item.truncate`）、静音、以及 `ReportRealtimeVoiceFeedback` / `SaveCloudAgentVoiceCall` 等记录类 RPC（是否需要上报待定）。

5. **内部会话字段写入能力调研结论（2026-12-29 实测，已完成）**

   在隔离测试会话（`CreateSession` 临时工作区 `/tmp/voice-probe/ws` → `SendAction` 带语音字段 → `AttachSession` 观察事件 → `DeleteSessions` 清理）实测：

   - **Agent Host 写通道可用**：`SendAction`（`agent.v1.AgentHostService/SendAction`）的 `action.userMessageAction.userMessage` 可带 `sentByVoiceCall` / `duringVoiceCall` / `inheritsVoiceCall` / `voiceCallsReadUtterances` / `voiceCallId`（`agent.v1.UserMessage` 字段 28/34/35/36/41，daemon proto 已定义）。用 `sentByAgentId` 诊断字段收到 daemon 日志 `[rpc] SendAction claimed message authorship; cleared sentByAgentId`，证明 JSON 语音字段确实解析进 proto；`AUTHORSHIP_FIELDS` 只清 `sentByAgentId / sender / replyAudience / replyToToolCallId / summarizedToolCallId`，**不会清语音字段**；daemon 原样把 action 交给 connect 客户端 → `AgentRunRequest{action}`。
   - **读通道可用**：`AttachSession`（server stream）的 `AgentHostSessionEvent` 含 `interactionUpdate`（`InteractionUpdate` 字段 30 = `voice_call_utterance`）与 `conversationState`（`ConversationStateStructure` 字段 43–47 = `voice_call_utterances` / `voice_call_pending_answer` / `voice_call_time_task_ids` / `writes_voice_call_utterances` / `voice_calls_read_utterances`）；`CreateSession.initial_history` / `SendAction.base_history` 也是 `ConversationStateStructure`。daemon 侧 proto / 事件通道齐全（实测已收到 `conversationState`、`interactionUpdate`、`turnStarted/turnSettled` 事件）。
   - **本机 daemon 的语音状态机不参与**：该构建 `createAgentHost2` 传入 `managedLocalFactory = undefined`，turn 路由全部是 `runtime: "connect"`（日志 `managed-local-unavailable` / `gate-off`）；daemon 内置的 voice 状态机（`addVoiceCallTimeMessage`、`voiceCallSystemReminder`、`send_to_call`、`closeVoiceCallAnswer` 等）只在 local loop 生效。
   - **真正的卡点：桥接引擎 `cursor-byok-enhanced` 不认识语音字段**。桥接连接时 connect 客户端由本地引擎接管（日志 `cursor_server::cursor::conversation::runtime: starting Cursor run generation from RunRequest ... action="user_message"`，引擎自己跑 conversation runtime，等价「官方后端」）。引擎 `protocols/cursor/agent_v1.proto` **没有任何 voice 字段**（`UserMessage` 只到字段 23、`AgentRunRequest` 只到 27、`ConversationStateStructure` 只到 33、`InteractionUpdate` 无 `voice_call_utterance`），prost 解码会丢弃未知字段。实测结果：测试轮次完成后 `AttachSession` 收到的 `conversationState` 无 `voiceCallPendingAnswer` / `voiceCallUtterances`，无 `voiceCallUtterance` 交互更新；bridge.db 记录的 request-context 与引擎生成的 prompt 里没有 `<system_reminder> A voice call is open ...` 提醒，也没有任何语音字段痕迹。
   - **共性影响（推论）**：桥接启用期间，Cursor 桌面端自带的语音通话同样会丢失语音语义——桌面端语音的 `send_task` 也是经 `submitMessage(..., {sentByVoiceCall: true})` → `SendAction` 进入同一条 `AgentRunRequest → 引擎` 链路，引擎同样会丢弃 `sent_by_voice_call`。这不是远程页独有的问题，可作为推动引擎改造的论据。
   - 结论：**写/读通道在 Agent Host 侧可用，但「完整复刻」必须先在引擎（cursor-byok-enhanced）补齐协议字段与语音通话语义**（见 6）。

6. **引擎前置改造清单（M3 的前置依赖，已实施 2026-12-30）**

   > **引擎侧详细设计（2026-12-29）：`cursor-byok-enhanced/docs/VOICE-CALL.md`**（proto 补齐清单、状态机、prompt/工具、事件与状态回写、代码落点、测试计划、发布与回滚）。以下为摘要；**M1/M2/M3 均已实现并通过 `cargo fmt` / `clippy -D warnings` / `cargo test -p cursor-server`**：
   >
   > - M1：proto 字段、`voice_call.rs` 状态机、`compile/run.rs` 提醒注入、`conversation/output.rs` turn 结束 close 与事件发射、`checkpoint` 回写。
   > - M2：`run.rs` 注入 `SendToCall` 工具定义（root run）与 `voiceCallSystemReminder` / 继承提醒切换；`output.rs` 在 `ExecuteToolRound` 本地拦截 `SendToCall`（`record_voice_call_send` → SEND utterance 事件 + `ended_on_send`；compat MCP card 返回 `"ok"` / 拒绝文案；`close_voice_call_answer` 跳过 text fallback）。
   > - M3：`voice_call_notes` 日志透传；`voice_call_time_task_ids` 随 state 透传回写；`inherits_voice_call` 继承判定（reminder/reads 继承）。

   1. `protocols/cursor/agent_v1.proto`（并重新生成 Rust 类型）：
      - `UserMessage` 增 `sent_by_voice_call = 28`、`during_voice_call = 34`、`inherits_voice_call = 35`、`voice_calls_read_utterances = 36`、`voice_call_id = 41`（`sender` / `reply_to` 等相邻字段是否一并补，按需评估）；
      - `AgentRunRequest` 增 `voice_call_notes = 35`（`VoiceCallNotes { request, message_id }`）；
      - `ConversationStateStructure` 增 `voice_call_utterances = 43`、`voice_call_pending_answer = 44`、`voice_call_time_task_ids = 45`、`writes_voice_call_utterances = 46`、`voice_calls_read_utterances = 47`，以及 `VoiceCallUtterance { id, kind: SEND|TERMINAL, text, answers_message_ids, failed }`、`VoiceCallPendingAnswer` 消息类型；
      - `InteractionUpdate` 增 `voice_call_utterance = 30`。
   2. 引擎 conversation runtime 复刻 Cursor agent-core 的语音通话状态机（参考 daemon bundle 中的 `voice-call-answers.js` / `send-to-call.js` / `voice-call-time.js` / `voice-call-utterances.js`）：
      - 处理用户消息语音字段：维护 `voiceCallPendingAnswer`（`during_voice_call && (sent_by_voice_call || inherits_voice_call)` → `readsUtterances = true`；仅 `sent_by_voice_call` 的「unstamped」消息 → `readsUtterances = false`）；
      - 注入语音 system reminder：unstamped → `VOICE_CALL_UNSTAMPED_FALLBACK_REMINDER`（“A voice call is open on this chat and will speak your final answer aloud…”）；`readsUtterances = true` → `send_to_call` 指引并暴露 `send_to_call` 工具；
      - `send_to_call` 工具：记录 SEND 话语并通过 `InteractionUpdate.voice_call_utterance` 发出，`pending.endedOnSend = true`；
      - turn 结束 `closeVoiceCallAnswer`：生成 TERMINAL 话语（结束文案）并发出事件、写入 conversation state 的 voice 字段（`voiceCallUtterances` 上限 8 条等）；对齐 `clearStaleVoiceCallAnswer` / `reopenVoiceCallAnswerOnResume`；
      - 会话状态与事件序列化保留上述 voice 字段（`ConversationStateStructure` ↔ `InteractionUpdate`）。
   3. 发版：按既定流程发布引擎（`cursor-byok-enhanced` 独立仓库、固定 tag 构建）与插件版本。
   4. 验证（引擎改动后）：重跑本调研脚本（带语音字段的 `SendAction`），应看到 `AttachSession` 出现 `interactionUpdate.voiceCallUtterance`（SEND/TERMINAL）与 `conversationState` 的 voice 字段；模型 prompt 出现语音 reminder。

> 过渡方案（仅供参考，非目标）：若完整复刻遇到引擎改造范围过大，可先以 `send_task` → `sendUserMessage` + `function_call_output` 播报作为降级路径；但已确认的目标设计为完整复刻。

**前端音频与 UI**

- 采集同上（24 kHz PCM16）；播放：base64 PCM → `Int16Array` → `AudioBuffer(24000)` 排队播放；用户说话或点打断时清空队列并发 `response.cancel`。
- 通话卡片：状态、实时转写（用户/助手）、静音、打断、挂断；错误与非安全上下文提示。
- **安全上下文限制**：`getUserMedia` 只在 HTTPS 或 `localhost` 可用。公网 `https://<tunnel>` 满足；纯局域网 `http://<LAN-IP>:<port>` 不满足 —— UI 需提示「语音需通过公网 HTTPS 链接或本机打开」，必要时引导使用隧道地址。

### 5.5 输入框（composer）样式与语音按钮布局（已实现）

**现状（`control/execution.html` / `control/execution.css` / `control/execution-ui.js`）**

- 上一行 `.cx-composer-tools`：`composerSettingsOpen`（模式/模型/上下文/推理筛选摘要）+ `.cx-tool-scroll` 的 5 个下拉（模式/模型/上下文/推理/Fast）+ `composerFold`（收起）。
- 下一行 `.cx-composer-main`：`composerPlus`（+，图片/文件/引用）、`composerInput`、`composerExpand`（全屏）、`.cx-composer-side` 内 `composerUsage`（`.cx-context-ring` 上下文占用圆环，如 17%）、`composerStop`（停止）、`composerSend`（↑ 发送）。

**目标布局（2026-12-29 用户要求）**

1. **上下文圆环上移**：把 `#composerUsage`（`.cx-context-ring`）从 `.cx-composer-side` 移到上一行 `.cx-composer-tools` 的最左侧（在 `composerSettingsOpen` 摘要之前），与 Agent/模型/上下文档位/推理强度等 chips 同一行；圆环的尺寸、占比、`data-level` 配色与 `composerUsagePop` 点击弹层逻辑不变，弹层改相对上一行左侧定位（仍向上弹出）。输入行右侧只保留停止/发送。
2. **两个语音按钮（2026-12-29 二次调整：通话按钮移至右上角）**：
   - **麦克风（Voice Input）**：输入行 `.cx-composer-side` 内、`composerStop`/`composerSend` 左侧（`[麦克风] [停止] [发送]`）；图标加大到 24px（移动端同样 24px），提升可点击识别度；点击开始/结束录音，**长按输入框（约 480ms 且未移动）同样触发语音输入**（录音中或语音输入按钮未开启时不触发）。
   - **波形（Voice Chat）**：**移至顶栏右上角 `.cx-top-right`**（设置齿轮左侧），仅在存在主会话输入框或在通话中显示；尺寸对齐顶栏图标按钮（桌面 36×36、移动端 42×42，图标 18/22px）；通话中高亮 `is-calling`，点击开始通话/挂断并显示通话面板。
   - 不可用状态：引擎未连接、凭据不可用或非安全上下文（非 HTTPS/localhost）时禁用并给出原因提示（见 5.3 / 5.4）；是否显示按钮由下方「语音按钮显示开关」决定。
   - **显示开关**：两个按钮是否显示由远程设置页分别配置，**默认都不显示**（见下方「语音按钮显示开关」）。
   - 现有 `+`（附件）、全屏按钮、折叠条（`composerCollapsedBar`）保持不变。
3. **输入框整体样式优化（届时一并处理）**：配合圆环上移，调整上一行与输入行的高度/间距对齐（chips 与圆环同高、更紧凑）；保持折叠态、全屏输入、极窄屏（`html[data-zoom-tight="1"] .cx-context-ring { display: none }`）等现有规则不回归。

**语音按钮显示开关（远程设置页配置，2026-12-29 追加，待实现）**

- **需求**：麦克风（Voice Input）与波形（Voice Chat）两个按钮在远程控制页「设置」弹窗（移动端设置页）中**各自独立**配置是否显示；**默认都不显示**（未配置/未开启时按钮不渲染）。
- **设置项（服务端多端同步，沿用现有远程页设置体系）**：
  - 键：`voiceButtons`（写入 `execution-ui-settings.json`，加入 `EXECUTION_UI_SETTING_KEYS`）；
  - 值：`{ "input": false, "chat": false }`（两个独立布尔值；缺省或 false = 不显示）；
  - 默认与重置：`{input:false, chat:false}`；设置弹窗「恢复默认」（`displaySettingsReset`）一并重置为全 false；
  - 同步：`PUT /api/execution/settings {key:"voiceButtons", value}`（现有 per-key 写入 + `settings-changed` 推送，多端同步）；localStorage 作首屏缓存（新增 `VOICE_BUTTONS_STORAGE`；`localSettingValue` 兼容旧缓存，缺省不显示）。
- **设置页 UI（`#displaySettingsModal`「设置」弹窗）**：
  - 新增「语音按钮」分组（位于缩放设置之后）：
    - 开关 1：**显示语音输入按钮**——输入框左侧 · 语音转文字；
    - 开关 2：**显示语音对话按钮**——页面右上角 · 实时语音对话；
  - 两个开关互相独立，可只开其一；语音按钮不配说明文案（输入框左侧 / 页面右上角副提示已自明），对话密度与缩放比例说明收进标题旁的 `?` tips（默认隐藏，点击展开），设置页保持精简。
- **行为矩阵**：

  | `voiceButtons.input` | `voiceButtons.chat` | 麦克风按钮 | 波形按钮 |
  |---|---|---|---|
  | false（默认） | false（默认） | 不渲染 | 不渲染 |
  | true | false | 显示（不可用时禁用+提示） | 不渲染 |
  | false | true | 不渲染 | 显示（不可用时禁用+提示） |
  | true | true | 显示 | 显示 |

- **实现提示**：
  - `control/execution-ui-settings.js`：`EXECUTION_UI_SETTING_KEYS` 增 `'voiceButtons'`；`normalizeSetting` 增加 case（仅保留 `input`/`chat` 两个布尔键，其余丢弃；非对象按 `{input:false, chat:false}`）；默认值/快照包含该键。
  - `control/execution-ui.js`：`SERVER_SETTING_KEYS` 增 `'voiceButtons'`；state 增 `voiceButtons`（默认全 false）；`applyRemoteSetting`/`localSettingValue` 增分支；`updateDisplayControls` 同步两个开关；composer 渲染处按开关决定是否渲染 `composerVoiceInput`/`composerVoiceChat`（空会话/折叠态/全屏态读取同一状态）；切换开关时 `queueSettingSync` 上传。
  - `control/execution.html`：`#displaySettingsModal` 增加「语音按钮」分组两个开关（`id="displayVoiceInput"` / `id="displayVoiceChat"`，带 `aria-label`/`title` 与提示文案）。
  - 测试：设置归一化（缺省/部分键/非法值）、多端同步与本地缓存回落、默认不显示、恢复默认、两开关互不影响。

**实现提示**

- `execution.html`：`<button id="composerUsage" class="cx-context-ring">` 从 `.cx-composer-side` 移至 `.cx-composer-tools` 子元素首位；`.cx-composer-side` 内 `composerSend` 前新增 `composerVoiceInput`、`composerVoiceChat` 两个按钮（带 `aria-label` 与 `title`）。
- `execution.css`：`.cx-composer-tools` 左侧容纳圆环；`.cx-context-pop` 定位改左对齐（相对输入框或 tools 行）；新增 `.cx-voice-btn` 基础样式与录音/通话激活态；同步移动端媒体查询。
- `execution-ui.js`：`composerUsage` 现有逻辑与弹层事件不变（仅换容器）；新按钮绑定 5.3 / 5.4 语音流程，状态类（如 `is-recording` / `is-calling`）驱动图标切换；折叠/全屏态下按钮显示规则与现有 `composerStop` 一致。

### 5.6 与现有代码的接入点

| 关注点 | 现有位置 |
|---|---|
| 鉴权/Origin/token/限流 | `control/execution-server.js`（`authorizeStreamRequest`、`tokenMatches`、Host/Origin 检查） |
| SSE 流中枢 | `control/execution-server.js` `handleStreamRequest` / `sendStreamEvent` / `createStreamClient` |
| Agent Host 发送与读取 | `control/agent-host.js` `sendUserMessage` / `listSessions` / watch 系列 |
| 配置根与状态 | `control/execution-server.js` `root`、`statusFile`；`status.json.backend` |
| 远程页设置与多端同步 | `control/execution-ui-settings.js`（`EXECUTION_UI_SETTING_KEYS`、`normalizeSetting`、`execution-ui-settings.json`）；`control/execution-ui.js`（`SERVER_SETTING_KEYS`、`applyRemoteSetting`、`localSettingValue`、`queueSettingSync`）；`control/execution.html` `#displaySettingsModal` |
| 前端入口 | `control/execution-ui.js` composer 工具栏、`control/execution.html` |

## 6. 接口清单（草案）

所有接口：沿用现有 Cookie + 页面令牌 + Host/Origin 校验；同一 principal 限流；请求体大小上限；日志不记录音频与转写正文。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/execution/voice/status` | `{ok, available, reason?, voiceChat, secureContextHint?}`（凭据可解密、引擎 connected、DoH 可用性探测） |
| POST | `/api/execution/voice/stt` | 上传一段 PCM16 24 kHz（`audio/pcm` 原始字节或 base64）→ `{ok, text}` |
| POST | `/api/execution/voice/call/start` | `{sessionId?, language?}` → `{ok, callId, voiceId, expiresAt}` |
| POST | `/api/execution/voice/call/audio` | `{callId, pcm16: base64}`（或二进制）→ `{ok}` |
| GET | `/api/execution/voice/call/events?callId=` | SSE：`state` / `user-transcript` / `assistant-transcript` / `audio` / `tool` / `error` / `closed` |
| POST | `/api/execution/voice/call/cancel-response` | 打断当前回复（`response.cancel`） |
| POST | `/api/execution/voice/call/stop` | 挂断并释放 |

## 7. 安全与隐私

- 令牌：只在执行服务内存；不落盘、不进日志、不下发浏览器；401 时重读（必要时提示回到电脑端刷新登录）。
- 语音数据：默认不落盘、不写 `bridge.db`；日志仅记状态/错误码。音频经本机 → 隧道（Cloudflare 边缘可见明文）→ Cursor / xAI 官方服务，需在 UI 与文档中提示。
- 访问控制：语音端点与现有执行服务同一套 fail-closed 鉴权；增加并发通话数、帧大小、会话时长、每日用量上限等配额；通话结束/超时/执行服务退出时清理会话。
- `send_task` 注入：只允许调用 `sendUserMessage`（写入当前会话），不接受任意命令/路径；会话 ID 必须属于当前可见会话列表；工具输出做长度截断。

## 8. 分阶段实施 M0–M3

1. **M0 凭据与探测**：新增 `control/execution-voice.js`（令牌解密、缓存、`/voice/status` 自检：mint + DoH 解析）；不改现有行为，语音不可用时按钮隐藏/禁用。
2. **M1 Voice Input**：按 5.5 布局把上下文圆环移到上一行左侧，发送按钮左侧新增麦克风按钮（受设置页「显示语音输入按钮」开关控制，默认不显示）；录音重采样 + `POST /voice/stt` + 填入 composer；单元测试与真机验证。
3. **M2 Voice Chat（中继）**：发送按钮左侧新增波形按钮（受设置页「显示语音对话按钮」开关控制，默认不显示）与通话卡片（采集/播放/转写/静音/打断/挂断）、通话中继（start/audio/events/stop）、并发与超时限制。
4. **M3 完整复刻 Cursor 语音通话联动**：按 5.4 的协议面逐项对齐——request-context 语音字段（`sent_by_voice_call`、`during_voice_call`、`voice_call_notes`、`voice_call_utterances` 等）、完整语音工具集（`send_task` / `recall_text_messages` / `search_conversations` / `peek_changes` / `peek_runs` / `peek_agents` / `stay_silent` / `end_the_call`）、进展播报（`conversation.item.create` 的 function_call/function_call_output 对与 `async_update.add`）、默认会话计划与回复文案、通话生命周期（重连/barge-in/挂断）。**前置依赖**：先按 5.4 第 6 条在引擎（cursor-byok-enhanced）补齐 voice proto 字段与语音状态机并发布，否则语音字段会在引擎解码时被丢弃、会话端无语音语义（2026-12-29 实测结论，见 5.4 第 5 条）。

每个阶段独立可发布；M1 最先交付价值，M2/M3 可在功能开关下灰度。

## 9. 测试与验收

- 单元测试（`node --test test/*.test.js` 风格）：令牌解密（固定 fixture）、JWT exp 缓存/401 重读、Connect 帧编解码、DoH 解析器、StreamStt 会话、通话状态机（事件映射/超时/清理）、鉴权与限额。
- 真机验收（Cursor 3.36.19 + 本机执行服务）：
  - 输入框布局：上下文圆环位于上一行左侧；发送按钮左侧有麦克风与波形两个按钮（与 Grok Build/Cursor 一致）；
  - 语音按钮显示开关：默认均不显示；设置页可分别开启/关闭两个按钮；恢复默认后回到不显示；多端同步生效；
  - Voice Input：手机经 HTTPS 隧道录音 → 正确转写中文 → 填入输入框；
  - Voice Chat：通话建立 → 用户语音转写 → 助手语音/文字回复 → `send_task` 写入会话 → 播报工具结果；挂断后资源清理；
  - 失败路径：引擎未连接、令牌过期/虚拟账号、DNS 污染不可解析、非安全上下文（局域网 http）均有明确提示与降级。

## 10. 风险与限制

- **官方接口稳定性**：依赖 Cursor 的 `StreamStt` / `MintRealtimeVoiceSecret` 与 xAI Realtime 协议（`grok-voice-3.0`）；官方可能调整字段/权益。当前实测 `GetRealtimeVoice=ON`、`StreamStt/Mint=200`；`TranscribeAudio/TextToSpeech=401`（不使用）。需做功能开关与降级（语音不可用时保留纯文本）。
- **令牌生命周期**：JWT `exp` 约 24 h；需要重读/刷新策略；虚拟账号模式下需用真实账号备份令牌，可能需用户切回。
- **DNS 污染环境**：必须 DoH 解析 + IP/SNI 直连并缓存；Cloudflare 边缘 IP 变化时重解析；无 DoH 网络时语音通话不可用（Voice Input 仍可用，因为走 api2.cursor.sh）。
- **安全上下文**：局域网纯 HTTP 页面无法使用麦克风，需 HTTPS 隧道或 localhost。
- **流量**：Voice Chat 音频双向约 48 KB/s（24 kHz PCM16），base64 后约 64 KB/s 每方向；公网隧道流量与延迟需提示，可加开关限制。
- **完整复刻的内部协议依赖（已实测，前置引擎改造）**：Agent Host 侧的写/读通道可用（`SendAction` 的 `UserMessage` 语音字段不被 `AUTHORSHIP_FIELDS` 清除；`AttachSession` 事件含 `interactionUpdate`/`conversationState`，proto 已定义 `voice_call_utterance` 与 voice 状态字段）；但桥接引擎（cursor-byok-enhanced）目前**完全不认识语音字段**（proto 缺失 + prost 丢字段、无语音状态机），实测端到端无语音提醒/状态/话语事件（见 5.4 第 5 条）。因此 M3 的「完整复刻」以引擎改造（5.4 第 6 条）为前置；官方内部协议可能变更，需要功能开关与降级方案。
