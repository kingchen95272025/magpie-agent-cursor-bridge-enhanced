# 工作原理详解：协议、模型目录与数据安全

> 本文对应 [README](../README.md#26-更多原理) 第二章 2.6「更多原理」；总体架构、请求链路、Agent 循环与远程控制原理见 README 第二章——其中 [2.4 网页端远程控制会话原理](../README.md#24-网页端远程控制会话原理) 与 [2.5 远程隧道控制原理](../README.md#25-远程隧道控制原理) 是远程控制的原理概览，完整实现方案见 [远程控制实现技术方案](remote-control-design.md)。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 目录

1. [两个关键的协议细节](#两个关键的协议细节)
2. [模型目录与显示名](#模型目录与显示名)
3. [数据与安全](#数据与安全)

## 两个关键的协议细节

**（1）消息编码：`data` 还是 `data_binary`**

`BidiAppendRequest` 同时定义了两个载荷字段：

```proto
message BidiAppendRequest {
  string data = 1;          // hex 编码的 AgentClientMessage（3.28 及以前）
  BidiRequestId request_id = 2;
  int64 append_seqno = 3;
  bytes data_binary = 4;    // 原始 protobuf 字节（3.29+ 默认）
}
```

Grok Build 3.29+ 由客户端开关 `bidi_append_binary_encoding_disabled`（默认 **false**）控制，默认改用 `data_binary`。上游 0.2.2 只接受 `data`，因此会直接返回 `InvalidArgument`。**0.2.3 起两种编码同时接受**。

**（2）模型标识：hash 而不是 ID**

Grok Build 请求里的 `requested_model.model_id` 是桥接生成的 `model_hash`（如 `4dabda0dfea1a42a`），不是 `group/opus`。桥接用 `model_configs.model_hash` 查表决定本地路由还是转发官方。

## 模型目录与显示名

- 监视器每 15 秒请求 Magpie `GET /v1/models`，变化时原子写入 `effective.json`；
- 原生桥接读取 `effective.json`，在 `AvailableModels` 响应里返回 Magpie 目录；
- 默认只发布桥接自己的目录，并写入 `display_configuration` 隐藏 Grok Build 内置的 Auto 入口；
- **合并模式**（控制台「显示 Grok Build 官方模型」，默认关闭）：同一响应会先透传 Grok Build 官方目录，再追加 Magpie 目录，因此官方模型与 Magpie 模型同时可选；Magpie 模型按 `named_model_section_index` 与 `model_picker_badges` 显示为「Cursor Models」分节中的 `MAGPIE` 角标，官方模型无角标。此时 `display_configuration` 不再注入，Grok Build 的 Auto 视图随官方响应恢复。官方模型请求按 `model_hash` 查表未命中，原样转发 Grok Build 官方并按 Grok Build 订阅计费；Magpie 模型仍走本地引擎。
- **0.2.54 起**默认 `display_name` 保留 Magpie 模型名的「模型名 · 供应商」完整标签，多个供应商共用同名模型时可凭供应商区分；仅去掉末尾与模型 ID 相同的段（兼容旧目录的三段名），tooltip 仍保留完整 ID；控制台自定义显示名（别名）原样显示，不自动追加供应商：

| Magpie 名称 | 显示名 |
|---|---|
| `Opus · routing group` | `Opus · routing group` |
| `Opus · routing group · group/opus` | `Opus · routing group` |
| `Qwen4-Max-Preview · Qoder CN` | `Qwen4-Max-Preview · Qoder CN` |
| 控制台别名 `我的 Opus` | `我的 Opus` |

- **0.2.55 起**模型选择器的默认 Context 档位跟随该模型声明的上下文窗口（`effective.json` 的 `context_window_tokens`）：声明 1M 的模型默认变体为 `1m`（压缩预算约 90 万 tokens），500K 默认 `500k`，非标准窗口使用对应数值档位（如 `128000`），未声明窗口仍默认 `200k`；手动选择其他 Context 档位仍生效。升级后若旧会话的模型选择器仍显示 200K，手动切到 1M 或新开会话即可。

## 数据与安全

```text
~/.local/share/magpie-cursor-bridge/
  agent.js、package.json          # 注册到 Magpie 的稳定插件入口
  releases/版本-随机后缀/          # 完整版本目录（含下载的引擎与 bin/runtime）
  engine-cache/平台/              # 原生引擎下载缓存（激活后只保留当前版本）
~/.config/magpie-cursor-bridge/
  connection.json                 # Magpie 写入的私有连接配置（含网关 key）
  effective.json                  # 当前生效的模型目录快照
  installation.json               # 当前安装版本与 release 路径
  settings-journal.json           # Grok Build 代理恢复记录（连接时存在）
  status.json                     # 后台运行状态
  engine.log                      # 原生桥接诊断（0600，4 MiB 轮转；轻量模式仅写 error 级）
  bridge-settings.json            # 控制台设置与连接密钥（0600）
  execution-service.json / .log   # 执行服务（远程控制页）托管状态与输出
  execution-ui-settings.json      # 远程控制页跨设备偏好
  execution-tunnel.json / .log    # 公网隧道状态（不含密钥 / Token）与 cloudflared 输出
  execution-tunnel.token          # 命名隧道 Token（0600，配置后存在）
  tools/cloudflared               # 控制台一键下载的 cloudflared（0700）
  data/ca/                        # 本机证书与私钥
  data/bridge.db                  # 会话、调用、检查点（会持续增长）
```

- 监听地址只在本机回环，不对外暴露；例外是执行服务（远程控制页，默认 `0.0.0.0:3590`）：启用访问控制后本机 / 局域网 / 公网统一校验连接密钥，无可用密钥时所有 API 返回 401（fail-closed）；控制台始终只监听 `127.0.0.1`；
- 远程入口只接受 `https://`，其 origin 只有在访问控制已启用且至少有一个启用密钥时才加入执行服务的 Host / Origin 白名单；公网流量经 Cloudflare 边缘终止 TLS，Cloudflare 可见明文（已接受的取舍）；
- CA 与私钥仅存在本机，首次安装时请求 macOS 信任；
- 桥接只对 Grok Build 域名做协议转换，其余流量原样转发；
- `bridge.db` 会记录完整会话与调用，属于敏感数据，注意备份与清理；
- **轻量模式**（控制台可切换）把 SQLite 整体放入引擎进程内存（单连接固定池）：不创建、不写入 `bridge.db`，请求转发、工具轮次、上下文压缩与会话状态在进程内完整可用；同时关闭状态时间线，不记录请求/响应正文、首字计时与 Cursor trace（`llm_calls` 仅保留每次模型调用 `start` / `usage` / `finish` 的最小记录）；正常转发零日志，仅 error 级日志写入 `engine.log`；引擎重启后会话历史清空，旧 `bridge.db` 保留但不再增长。
