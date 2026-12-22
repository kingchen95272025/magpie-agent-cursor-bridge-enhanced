# 与原版的升级点

> 本文对应 [README](../README.md#五与原版的升级点) 第五节，收录完整差异总览、0.2.3 / 0.2.4 / 0.2.7 等历史改动背后的协议与渲染原理、沿用上游原理与差异边界。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 目录

1. [差异总览](#差异总览)
2. [Multitask 后台子代理完成后的接管（0.2.7）](#multitask-后台子代理完成后的接管027)
3. [3.29+ 的 data_binary 编码：为什么是「卡住」而不是报错（0.2.3）](#329-的-data_binary-编码为什么是卡住而不是报错023)
4. [模型显示名只动渲染层（0.2.4 / 0.2.54）](#模型显示名只动渲染层024--0254)
5. [沿用上游、但值得说明原理的部分](#沿用上游但值得说明原理的部分)
6. [未改变的部分（差异边界）](#未改变的部分差异边界)

## 差异总览

| 项目 | 上游 0.2.2 | 增强版 0.2.46 | 机制 |
|---|---|---|---|
| Grok Build 3.29+ / 3.30.20 | ❌ 30 秒后 “Connection stalled” | ✅ 正常对话 | 上行编码从 hex 文本改为原始 protobuf 字节 |
| `BidiAppend` 载荷 | 只接受 `data`（tag 1，hex） | `data_binary`（tag 4）优先，`data` 兜底 | 同一消息的两种编码，共用一个解码器 |
| 模型选择器显示名 | `Opus · routing group · group/opus` | `Opus` | 展示名与路由标识解耦 |
| 解码失败转储 | `.hex` 文本 | `.bin` 原始字节 | 3.29+ 的载荷本就不经过 hex |
| Grok Build 3.27 / 3.28.x | ✅ | ✅ | 公共路径未改动 |
| 运行模式 | 仅文件库 | 默认 + 轻量（单连接内存库 + 错误级日志） | 轻量模式不写 `bridge.db`、`timeline.json`，关闭调用明细与 Cursor trace，正常转发零日志、仅 error 级写入 `engine.log`，只保留核心转发与压缩锚点 |
| Multitask 后台子代理 | 完成后不接管，子代理停在 Stopped | 完成即唤醒父代理，状态回写 Success | 完成通知进入运行时，不再当作 unsupported action 丢弃 |
| 子代理完成通知 header（3.33） | 双 header 强校验，completion 被 400 | 从请求体补全 tool call id，后续 append 复用已绑定 parent | 子代理不再显示 Stopped with error，客户端停止约 90 秒重试 |
| 后台子代理完成后的回合结束（0.2.57） | 父 turn 延迟结束、续接窗口挂 15 分钟等推送唤醒 | 父 turn 正常结束，完成通知由客户端自行派发并在新 transport 上执行 | 两套唤醒机制互斥；改为客户端派发并做 5 分钟幂等去重 |
| 分发方式 / 版本 | GitHub 插件页 / 0.2.2 | 本机 fork / 0.2.46 | 避免与上游 release 目录、摘要互相覆盖 |

## Multitask 后台子代理完成后的接管（0.2.7）

Grok Build 的 Multitask 把子代理放到后台：父对话先结束自己的 turn，子代理完成后客户端再发一条完成通知，唤醒父代理继续。桥接在这条链路上有三处断点，叠在一起表现为「子代理停在 Stopped，父代理不再说话」：

| 断点 | 原因 | 修复 |
|---|---|---|
| 完成派发 | 客户端只在 Statsig gate `long_running_jobs` 开启时派发后台完成通知；Grok Build 未登录时上游 bootstrap 401，桥接的本地 bootstrap 没有这个 gate | 本地 bootstrap 与上游 patch 两条路径都显式启用 |
| 完成通知 | 活跃流上的 `BackgroundTaskCompletionAction` 落到 unsupported 分支被忽略 | 运行中注入通知并打断当前 round；已结束则用完成通知重放父请求 |
| 状态回写 | checkpoint 永远写 `Backgrounded`，`Success / Error / Aborted` 从未写入 | 收到完成通知时按 `BackgroundTaskStatus` 更新状态与完成时间 |

**异步语义保留**：`is_background` 同时接受模型显式 `run_in_background` 意图与客户端 `SubagentSuccess.background_reason` 回报，任一为真即按后台处理。下行 `agent.v1.TaskArgs` 本身没有后台字段（3.30.20 实测），客户端是否异步执行由它自己的模式决定；两条信号取并集，异步模式不被降级。

**同步阻塞不受影响**：模型显式 `run_in_background=false` 且客户端同步完成时，两条信号都为空 → `is_background=false` → 工具结果直接回到模型循环，不经过后台状态机。

**3.33 的完成通知 header 兼容（0.2.45）**：Grok Build 3.33 的 `background_task_completion` 只带 `x-parent-request-id` / `x-root-parent-request-id`，父工具调用 id 放在请求体 `BackgroundTaskCompletion.tool_call_id`；同一 `request_id` 的后续 append（心跳、exec 结果）则完全不带 parent header。上游要求两个 header 同时存在，这两种请求都会被 400 拒绝，客户端因此把任务标为「Stopped with error」并每约 90 秒重试。0.2.45 从请求体补全 tool call id、已绑定 parent 的 transport 对后续 append 复用原 parent，并对无法确定父 transport 的完成通知返回 200 确认；三个平台引擎升至 `0.2.19`，Linux 引擎暂保持 `0.2.16` 并在 `integrity.json` 的 `platformEngineVersions` 中单独 pin。

**0.2.57：完成通知改由客户端派发（issue #20）**：Grok Build 在后台任务结束后会自行发一条 `background_task_completion` Run，四个 `x-parent-*` 头全无、tool call id 只在请求体里；0.2.45 的宽容分支把它判为「无法绑定父 transport」并返回 200 空响应，客户端等不到 run 流，便按同一 tool call id 重复上报（实测 5 次 / 5 分钟）。同时 0.2.8 起的服务端主动唤醒要求父 transport 保持打开（延迟 `turn_ended`、续接窗口 15 分钟），而 Grok Build 不接受服务端推送的 run（推送后约 0.6 秒被 cancel），两套机制互斥，主会话因此停在运行态。0.2.57 恢复回合正常结束（父 transport 2 秒空闲释放），把无父头的 completion 当作客户端派发的普通 Run 在当前 transport 上执行，并按 `conversation_id` + `tool_call_id` 做 5 分钟幂等去重；服务端唤醒保留为父 transport 仍存活时的兜底。

## 3.29+ 的 data_binary 编码：为什么是「卡住」而不是报错（0.2.3）

```text
Grok Build 3.29+（gate bidi_append_binary_encoding_disabled 默认 false）
        │  BidiAppend 改用 data_binary（tag 4）装 AgentClientMessage
        ▼
旧桥接：data_binary 非空 → 返回 Protocol 错误 → InvalidArgument
        │  客户端判定不可重试，只丢弃这条上行消息
        ▼
下行 RunSSE 流仍处于打开状态，但没有 AgentServerMessage 可读
        │  30 秒无入站 → stall detector 触发
        ▼
界面提示 “Connection stalled”
```

因果的要点是**错误在上行通道，症状在下行通道**：`BidiAppend`（无状态追加）与 `RunSSE`（服务端流）是两条独立请求（见 [README 2.3](../README.md#23-agent-循环为什么是两个请求)），上行失败不会关闭下行流。“stalled” 指的是下行长时间没有数据，而不是上行那一次错误；只看 Grok Build 侧日志容易误判成网络或账户问题。

**修复原理：解编码与解协议分开**

```rust
let payload = if !request.data_binary.is_empty() {
    request.data_binary.clone()      // 3.29+：原始 protobuf 字节
} else if !request.data.is_empty() {
    hex::decode(&request.data)?      // 3.28 及以前：hex 文本
} else {
    return Err(Error::Protocol("BidiAppend contains no AgentClientMessage".into()));
};
```

- `data` 和 `data_binary` 承载的是**同一个** `AgentClientMessage`，区别只在外层编码（hex 字符串 vs 原始字节）。两代客户端的字段号（`1/2/5/3/4/6/7/8`）已交叉验证一致，所以正确做法是把载荷先归一到字节，再交给同一个解码器，而不是并排维护两套协议实现。
- 分支依据是**字段是否为空**，不是版本号或 User-Agent。Grok Build 若把 gate 灰度关回去，`data_binary` 为空，自动落回 hex 分支；反之亦然。桥接因此对客户端的灰度回退免疫，也不需要每次升级 Grok Build 后补版本判断。
- 解码失败转储改为 `.bin`：3.29+ 的载荷不再经过 hex，落原始字节可原样喂给 `protoc --decode` 复现，同时避免“转储内容 ≠ 实际载荷”。

## 模型显示名只动渲染层（0.2.4 / 0.2.54）

模型条目里有三个各司其职的字段，上游把前两个混用了：

| 字段 | 作用 | 增强版取值 |
|---|---|---|
| `display_name` | Grok Build 模型选择器的主标签 | `Opus · routing group`（0.2.54 起；0.2.4–0.2.53 为 `Opus`） |
| `tooltip_data` | 悬浮提示 | `Magpie / group/opus` |
| `model_id` | 请求中的 `model_hash`，决定路由与计费 | 不变 |

上游用 `"${name} · ${id}"` 生成 `display_name`，而 Magpie 的模型名本身已含 ` · routing group`，拼接后成为三段；选择器宽度有限，三段名被截断成难以辨认的前缀。0.2.4 起 `short_name()` 取第一个 ` · ` 之前的部分避免三段长名；0.2.54 起（issue #54）为区分多个供应商共用的同名模型，默认显示名保留完整的「模型名 · 供应商」标签，仅剥离末尾与模型 id 相同的段（如 `Opus · routing group · group/opus` → `Opus · routing group`）；名称为空时回退 `id`，保证标签非空。控制台自定义显示名以 `alias: true` 随目录下发，引擎原样显示（不追加供应商、不剥离任何段）。

`model_id` 参与哈希与路由查表（见 [模型目录与显示名](architecture.md#模型目录与显示名)），所以短名改造**只能**停在渲染层。两处原生改动（0.2.3 的解码、0.2.4 的短名）都必须重建二进制并重算 `integrity.json` 摘要，否则安装器的版本配对校验会拒绝加载（见 [发布引擎资产](development.md#发布引擎资产)）。

## 沿用上游、但值得说明原理的部分

- **3.27 本地循环开关与 Statsig 哈希**：Grok Build 用 Statsig gate `agent_host_local_loop` 决定客户端走新的本地循环（`RunInferenceRunRequest`）还是经典 agent 循环。桥接在 `BootstrapStatsig` 的响应里把该 gate 置为 `false`。客户端的键不是 Statsig 官方文档里的 base36 djb2，而是 `hash*31+charCode` 的**十进制**字符串（workbench 的 `Hashing.js` 与 Molten 的 `soo` 一致）；旧版桥接用 `5381*33^c` + base36，覆盖键对不上。workbench 先查字面名、再查哈希键，所以 IDE 一直正常；Molten 只查哈希键，gate 保持上游的 `true`，Agents Window 于是切到桥接未实现的 `RunInference`。0.2.46 修正算法与进制，并在日志中记录 `hash_used`。
- **隐藏 Auto**：在 `AvailableModels` 的 field 15 下发 `hide_routed_model_view = true`，并附带一个**空的** `NoButton` 子消息。空消息必须显式编码存在——protobuf 的 presence 本身就是语义，它负责覆盖客户端此前缓存的 Auto 控件；字段缺省等于不表态，客户端会沿用旧配置。
- **其余沿用**：15 秒目录同步（内容未变不重写）、端口持久化、网关 60 秒宽限、代理 journal 恢复、独立 CA。

## 未改变的部分（差异边界）

- 不修改 Grok Build 安装包或二进制；
- 不改变 Grok Build 的登录与账号体系；
- 不接管 Tab 补全；
- 不改变 Magpie 网关的模型路由与计费；
- 不向上游推送任何内容，本 fork 仅在本机使用。
