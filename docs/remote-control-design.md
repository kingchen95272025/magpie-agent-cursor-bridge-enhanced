# 远程控制（公网访问）实现技术方案

> **状态**：设计定稿并已实施（2026-12-27）。本文件是实施与验收的方案依据；实施同步更新了 [控制台说明](console.md)、[当前能力清单](capabilities.md)、[CHANGELOG](../CHANGELOG.md)，并新增面向用户的 [远程控制使用说明](remote-control.md)（含脱敏截图）。
>
> 涉及代码：`control/execution-server.js`、`control/execution-ui.js`、`control/execution.html`、`control/server.js`、`control/ui.js`、`control/ui.html`、`control/ui.css`、`control/qr.js`、`lib/bridge-settings.js`、`lib/execution-service.js`、`lib/supervisor.js`、`bridge.js`。

## 目录

1. [背景与目标](#1-背景与目标)
2. [范围与非目标](#2-范围与非目标)
3. [现状：现有承重结构](#3-现状现有承重结构)
4. [总体设计与信任边界](#4-总体设计与信任边界)
5. [配置数据模型](#5-配置数据模型)
6. [访问控制与鉴权](#6-访问控制与鉴权)
7. [Host / Origin / 远程入口放行](#7-host--origin--远程入口放行)
8. [自动隧道管理](#8-自动隧道管理)
9. [链接与二维码拼装](#9-链接与二维码拼装)
10. [控制台 UI 与交互设计](#10-控制台-ui-与交互设计)
11. [执行页改动](#11-执行页改动)
12. [接口清单](#12-接口清单)
13. [安全复核与加固清单](#13-安全复核与加固清单)
14. [安全不变量（验收门槛）](#14-安全不变量验收门槛)
15. [兼容性与迁移](#15-兼容性与迁移)
16. [测试计划](#16-测试计划)
17. [实施顺序与文件清单](#17-实施顺序与文件清单)
18. [文档、截图与控制台入口交付](#18-文档截图与控制台入口交付)
19. [风险与限制](#19-风险与限制)

## 1. 背景与目标

**现状**（已核对的实现事实）：

- 执行页是独立服务 `control/execution-server.js`，默认监听 `0.0.0.0:<executionPort>`（默认 3590，可在控制台配置），供同局域网手机扫码访问。
- 准入只有三层：Host 白名单（回环 / 本机网卡 IP / 主机名，见 `execution-server.js:68`，不匹配返回 421）、Origin 白名单（`http:` + 同端口 + 白名单主机，`:464`，不匹配返回 403）、以及页面 HTML 内联的 per-process token（`/api/*` 校验请求头，`:492`，不匹配返回 403）。
- 该 token 对任何能打开页面的人可见（`GET /` 无门槛），**它不是身份认证**；同一局域网能访问该端口的人即可查看并控制会话。Host/Origin 白名单让公网域名（421）与 HTTPS Origin（403）无法接入。
- 控制台已有 `executionRemoteUrl` 预留字段（保存并在页头按钮优先打开），但不参与放行；二维码只编码 `lanUrls[0]`；没有密钥配置。公网远程控制当时标注为「后续版本实现」。

**目标**：

1. **连接密钥**：控制台配置多密钥列表（名称、启用/禁用、删除、轮换、默认密钥），远程链接与二维码自动携带密钥；所有访问统一校验（fail-closed）。
2. **公网接入**：支持托管 **Cloudflare 快速隧道**（随机域名）与 **固定域名**（Cloudflare 命名隧道 · Token / 本地配置文件两种）；保留「外部入口手填 `executionRemoteUrl`」。
3. **安全为前提**：密钥强度与恒定时间比较、严格读取不回落、HTTPS-only 远程入口、精确 Host/Origin 放行、HttpOnly 会话 Cookie、Token 不进命令行、日志脱敏、限流、供应链校验。
4. **交互简单友好**：三步渐进披露、字段按模式出现、提示只在需要时显示。
5. **交付**：使用说明文档 + ego 浏览器脱敏截图 + 控制台文档入口。

## 2. 范围与非目标

**范围内**：控制台密钥管理与隧道托管、执行服务准入与放行、执行页登录会话、链接/二维码拼装、使用说明与截图、相应测试与文档。

**非目标**：

- 不支持 Cloudflare 以外的托管隧道（ngrok、frp 等）；外部自建隧道/反代可用「外部入口」手填 `executionRemoteUrl` 兜底。
- 不做多用户 / 角色权限；连接密钥即访问权。不做密钥有效期、一次性码（静态密钥 + 可轮换，可后续迭代）。
- 不管理 TLS 证书（由 Cloudflare 边缘提供）。
- 不把控制台暴露到公网；控制台始终只监听 `127.0.0.1`，现有 Host/Origin 校验保持。
- 不自动改写 Cloudflare 后台配置或用户的本地 `config.yml`（固定域名回源或端口变化时只提示）。
- 不记录设备级 `lastUsedAt`（可选、后续再加）。

## 3. 现状：现有承重结构

| 层 | 现有实现 | 与本方案的关系 |
|---|---|---|
| 设置存储 | `lib/bridge-settings.js`：`<config>/bridge-settings.json`（0600，`atomic()` 原子写，`normalize()` 校验）；现有 `executionPort`、`executionRemoteUrl`、`executionService` | 新增密钥、访问控制开关、隧道字段；`read()` 解析失败会回落 defaults → **必须给执行服务提供严格读取**（见 §6.6） |
| 控制台服务 | `control/server.js` 仅监听 `127.0.0.1`，Host/Origin 双重校验（`control.test.js:248` 断言 `evilHost` 421）；`/api/settings` 写设置；`/api/open` 目标白名单（`config/data/repo/github/release/execution` 等） | 新增密钥 API、隧道 API、`docs-remote` 打开目标、保存日志脱敏 |
| 控制台 UI | 「远程控制」卡片：状态卡、启停/重启、本机/局域网地址、二维码（`renderExecutionQr`，当前取 `lanUrls[0]`）、公网链接输入框、保存 | 重排为三步渐进结构，新增密钥列表与隧道面板 |
| 执行服务准入 | Host/Origin 白名单、页面内嵌 token、`/api/*` 校验 token；`/healthz` 返回 `{ok,port,pid}` | 新增 auth/Cookie/密钥校验、remote origin 放行、拒绝 `Origin: null`、healthz 收口 |
| 启动托管 | `lib/execution-service.js` 由 `bridge.js supervise` 的 `reconcileExecutionService` 钩子驱动（`lib/supervisor.js:289`）：意图 `executionService=on/off`，状态写 `execution-service.json`，日志 `execution-service.log`，崩溃退避重启、端口变化重启 | 隧道托管按同一模式实现 `lib/execution-tunnel.js`，并列挂到监管器循环 |
| 二维码 | `control/qr.js` 纯前端字节模式 M 级编码，版本 1–10，**上限 213 字节**（`test/qr.test.js` 断言 213 可、214 抛错） | 拼 key 后必须做长度校验，超限隐藏二维码并提示，不让 `CxQr.encode` 抛错 |
| 页面 CSP | `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` | 移除内联 token 脚本后可收紧为 `script-src 'self'`；补 `referrer-policy: no-referrer` |
| 页面脚本 | `execution.html` 仅 2 个 `<script>`（第 320 行内联 token、第 321 行外链 `execution-ui.js`），**无内联事件处理器**；`execution-ui.js:16-17` 从 `window.__BRIDGE_TOKEN__` 取 token，5 处 fetch（`:665` state 轮询、`:1025` apiJson、`:3953` sessions、`:6433` 文件预览、`:7899` settings keepalive） | 改为 auth 下发 token + 统一请求封装 |

## 4. 总体设计与信任边界

```
        公网（不可信）                    本机（可信用户会话）
┌───────────────────────────────┐   ┌─────────────────────────────────────────────────────────┐
│ 手机浏览器                     │   │ 控制台 control/server.js（127.0.0.1 仅回环 + Host 校验）   │
│  https://host/（链接不含密钥）  │   │   /api/settings · /api/execution-keys · /api/execution-tunnel │
│        │ HTTPS（CF 边缘 TLS）   │   │        │ 读写                                          │
│        ▼                       │   │        ▼                                               │
│ Cloudflare 边缘（可解密，接受） │   │  bridge-settings.json（0600） / execution-tunnel.json     │
│        │ 加密隧道 QUIC/HTTP2    │   │  execution-tunnel.token（0600） / tools/cloudflared      │
│        ▼                       │   │        ▲                                               │
│ cloudflared（监管器托管子进程）  │   │ 桥接监管器 bridge.js supervise                          │
│        │ http://127.0.0.1:<port>│   │   ├─ execution-service（现有）                          │
└────────┼───────────────────────┘   │   └─ execution-tunnel（新，lib/execution-tunnel.js）     │
         ▼                           │        │ 回填 executionRemoteUrl                          │
               执行服务 control/execution-server.js（0.0.0.0:<executionPort>）                     │
               顺序校验：Host → Origin → (required ? Cookie/Key) → per-process token                │
               数据：bridge.db、工作区文件；控制经本机 Cursor Agent Host                               │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

**信任边界与已接受的取舍**：

- 公网流量的 TLS 在 Cloudflare 边缘终止，**Cloudflare 可见明文**（用户已确认接受）；Clash/代理节点只看到加密隧道。
- 执行服务仍监听 `0.0.0.0`（支持局域网扫码）；启用访问控制后局域网同样要求密钥。
- 控制台只监听 `127.0.0.1`，没有也不应有公网入口；密钥、设置的管理只在控制台进行。
- 本机其他同用户进程可读 `<config>/` 下的 0600 文件；跨用户不可读。这视为可信边界之内。

## 5. 配置数据模型

### 5.1 `bridge-settings.json` 新增/变更字段

| 字段 | 类型 | 默认 | 说明与校验 |
|---|---|---|---|
| `executionAccessRequired` | boolean | `false` | 访问控制总开关。`false` = 与现状一致（仅 token）；首次新增密钥自动置 `true`。`executionAccessKeys` 非空而本字段缺省时按 `true` 归一（fail-safe） |
| `executionAccessKeys` | array | `[]` | 多密钥列表，上限 20；每项见下表 |
| `executionDefaultKeyId` | string | `''` | 默认密钥 id（卡片主二维码/页头按钮/地址行使用）；为空或指向未启用项时回退「首个启用项」；无启用项为 `null` |
| `executionTunnel` | `'off' \| 'on'` | `'off'` | 隧道托管意图（同 `executionService` 的意图模型） |
| `executionTunnelProvider` | `'quick' \| 'named-token' \| 'named-config'` | `'quick'` | 隧道形态，见 §8.1 |
| `executionTunnelHostname` | string | `''` | 固定域名公网主机名（`named-*` 必填）；小写纯主机名：含点、≤253、无协议/路径/空白/端口、不是 IP 或 localhost |
| `executionTunnelConfigPath` | string | `''` | 本地 `config.yml` 路径（`named-config` 必填），支持 `~`；≤500；启动时校验存在且为普通文件 |
| `executionTunnelBinary` | string | `''` | 可选高级：手动指定 cloudflared 可执行文件路径（`~` 支持）；优先级见 §8.7 |
| `executionRemoteUrl` | string | `''` | **语义升级**：有效远程入口。**仅接受 `https://`**，拒绝含用户名/密码、`#`、空白、>500 字符的 URL。只取其 `origin` 参与 Host/Origin 放行，链接使用原值。旧 `http://` 值在非 strict 读取时归一为 `''`（该字段此前未启用，无实际存量迁移） |

`executionAccessKeys[]` 条目：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 短随机 id（如 `ek_` + 12 位 hex），唯一 |
| `name` | string | 设备/用途名称，trim 后 ≤40；空则显示「设备 N」 |
| `key` | string | 连接密钥：生成时为 `randomBytes(24).toString('base64url')`（32 字符，192 bit）；手填 `[A-Za-z0-9_-]{16,64}`；全表唯一 |
| `enabled` | boolean | 启用开关（默认 true） |
| `createdAt` | number | 毫秒时间戳 |
| `authMode` | `'key' \| 'totp' \| 'key+totp'` | 登录认证方式（默认 `key`）：`key` 仅连接密钥（现状）；`totp` 仅动态密码（登录页「动态密码」直接输入 6 位码，无需密钥；带密钥时仍可作设备身份）；`key+totp` 连接密钥 + 动态密码。`totp` / `key+totp` 要求 `execution-totp.json` 中有已确认的绑定（由控制台 API 校验，设置层只校验枚举） |

**规范化（`normalize`）**：
- 非 strict：丢弃非法条目（格式错误/重复 key/重复 id/超上限），非法值回落默认；
- strict（保存时）：抛出中文错误（`连接密钥需为 16–64 位字母、数字、下划线或连字符` 等），由 `POST /api/settings` / 密钥 API 返回 400；
- 校验 `executionDefaultKeyId` 必须指向已存在 id，否则清空（回退首个启用项）；
- **加密隧道 Token 不存放在 `bridge-settings.json`**（见 §5.3）。

### 5.2 语义约定

- `required = executionAccessRequired === true`
- `enabled = executionAccessKeys.filter(k => k.enabled)`
- `armed = required && enabled.length > 0`（公网放行与隧道启动的闸，见 §6.1）
- 托管隧道开启期间（`executionTunnel === 'on'`）`executionRemoteUrl` 由监管器接管：`POST /api/settings` 忽略请求体中的 `executionRemoteUrl`，控制台输入框只读；`executionTunnel === 'off'` 时才允许手填外部入口。
- 外部入口模式（`executionTunnel === 'off'` 且 `executionRemoteUrl` 非空）：不托管进程，仅用于放行与生成链接/二维码；前提同样要求 `armed`（§7）。

### 5.3 运行时文件与权限

| 路径 | 内容 | 权限 | 写入方 | 说明 |
|---|---|---|---|---|
| `<config>/bridge-settings.json` | 设置（含密钥明文） | 0600（已有） | 控制台服务、监管器 | 密钥明文存放（控制台需展示/复制）；**永不写日志、诊断包**；保存日志脱敏（§13） |
| `<config>/execution-tunnel.json` | 隧道运行状态（§8.2），**不含任何密钥/Token** | 0600 | 监管器 | 供控制台状态与 UI 读取 |
| `<config>/execution-tunnel.log` | cloudflared 输出 | 0600 | 监管器 | 用 `trimLogFile` 按 `logsMaxMB` 裁剪；不开启 debug 日志级别 |
| `<config>/execution-tunnel.token` | 命名隧道 Token（仅 `named-token` 用） | 0600 | 控制台 Token API | 通过 `TUNNEL_TOKEN_FILE` 环境变量传给 cloudflared（**不进命令行参数**）；清除 Token 时删除；不通过任何接口回显 |
| `<config>/execution-totp.json` | 每密钥 TOTP 绑定：confirmed secret、`boundAt`、`lastStep`（防重放）、恢复码 sha256 哈希列表、pending secret（§6.9） | 0600 | 控制台（begin / confirm / cancel / remove）、执行服务（验证成功后推进 `lastStep`） | 不写入 `bridge-settings.json`；接口只返回布尔状态（bound / pending / recoveryRemaining），不回显 secret；日志无 secret |
| `<config>/tools/cloudflared[.exe]` | 一键下载的 cloudflared | 目录 0700，文件 0700 | 控制台安装任务 | 校验 sha256 后原子替换；元数据 `tools/cloudflared.json`（版本/资产/摘要）0600 |

### 5.4 设置并发写

现状多个写者（控制台 `settingsQueue`、监管器 `setExecutionServiceDesired`、`bridge.js` 协议采纳等）都做「读-改-写」，新增的隧道回填也是写者。为避免丢失更新（如刚加的密钥被回填覆盖）：

- 在 `lib/bridge-settings.js` 提供统一的 `patch(root, mutate)`：在读→改→写全程持有跨进程写锁（`<config>/bridge-settings.lock`，独占创建 + 过期清理 + 退避重试）；控制台设置保存、密钥 API、隧道回填、既有 `setExecutionServiceDesired` 等写者统一走它；
- 只有值真的变化才落盘；
- 保留现有 `atomic()` 原子写与 0600 权限；目录 0700。

## 6. 访问控制与鉴权

### 6.1 状态与判定

```
required = settings.executionAccessRequired === true
enabled  = settings.executionAccessKeys.filter(k => k.enabled)
armed    = required && enabled.length > 0
```

| 状态 | 登录（`/api/execution/auth`） | 其它 `/api/*` | 远程 Host/Origin 放行 | 隧道启动 |
|---|---|---|---|---|
| `required=false`（默认，现状） | 直接下发 token（与今天等价：能开页面即可拿 token） | 只要求 per-process token | **不允许**（即使填了 `executionRemoteUrl`） | **不允许** |
| `required=true` 且 `enabled=0`（锁定态） | 401（无任何有效密钥） | 一律 401（fail-closed） | **不允许** | **不允许** |
| `required=true` 且 `enabled>0`（`armed`） | 需有效 Header key 或有效 Cookie，才下发 token（Header key 成功时同时 Set-Cookie） | 需（有效 Cookie **或** 有效 Header key）**且** 有效 per-process token | 仅放行 `executionRemoteUrl` 的 **https** origin（§7） | 允许（还需执行服务健康等，§8.4） |

**安全红线**：`required=true` 时即使列表为空或全部禁用也必须拒绝所有 `/api/*`，绝不回退成无鉴权状态。

### 6.2 密钥模型与比较

- **生成**：`randomBytes(24).toString('base64url')`（32 字符、192 bit）。控制台「新增密钥」默认直接生成（名称可留空默认「设备 N」）；手填入口收在「手动输入」折叠内，格式 `[A-Za-z0-9_-]{16,64}`，不满足拒绝保存。
- **上限**：20 条。**唯一性**：key、id 全表唯一。
- **默认密钥**：`executionDefaultKeyId`；缺失/指向未启用项时回退首个启用项。禁用/删除默认密钥后自动回退，不会让二维码无声失效（UI 上明确显示当前默认）。
- **比较**：对每个启用密钥与候选值分别计算 SHA-256 摘要并 `timingSafeEqual`（长度固定，避免长度泄漏）；遍历全部启用项不提前返回；任一匹配即通过。候选值不记录到日志/错误信息。
- **吊销**：禁用/删除/轮换（`regenerate` 换新 key 同 id）后，**下一个请求**即失效（执行服务每请求读取设置，无秒级缓存；§6.6 的 mtime 优化也只允许「每请求 stat 后决定是否重新解析」）。
- **错误响应统一**：401 `{ok:false, error:'需要连接密钥'}`（不区分「不存在 / 已禁用 / 错误」）。

### 6.3 登录流程（登录遮罩 → HttpOnly Cookie + token）

```
手机/浏览器  https://host/   （控制台生成的链接/二维码不含密钥；旧 #k=<key> 链接仍兼容）
  1) GET /                     → 页面壳（HTML 不再内联 token；CSP script-src 'self'）
  2) 登录遮罩先选三种模式之一（记住上次选择：localStorage['bridge-execution-access-mode'] = key|code|both，默认 key）：
       连接密钥         → 只填连接密钥；POST /api/execution/auth 带 X-MagpieBridge-Key: <key>
       动态密码         → 只填 6 位动态码或恢复码；POST 不带 key，body {totp}
       连接密钥 + 动态密码 → 同时填两个输入框；POST 带 key + body {totp}
     （旧 #k=<key> 链接：JS 解析 location.hash 的 k → 立即清掉 hash → 带 key 头 POST；
       若返回 totp_required 则按设备方式自动切到「动态密码」或「连接密钥 + 动态密码」并预填密钥）
  3) POST /api/execution/auth 判定：
       ├─ required=false                              → 200 {ok:true, token, accessRequired:false}
       ├─ 已有有效 Cookie 且无 key 头                  → 200 {ok:true, token, accessRequired:true}（不重发 Cookie）
       ├─ key 头有效且 authMode=key                    → 200 + Set-Cookie（key 即凭证）
       ├─ key 头有效且 authMode=totp / key+totp         → 需 body {totp}：缺失 401 {code:'totp_required', mode}；
       │                                                 校验通过 200 + Set-Cookie；错误 401 {code:'totp_invalid'}
       ├─ 无 key 头 + body {totp}（动态密码模式）        → 仅匹配「已启用且 authMode=totp」的密钥（恢复码同样匹配）：
       │                                                 命中 200 + Set-Cookie；无此类设备 401 {code:'totp_not_configured'}；
       │                                                 未命中 401 {code:'totp_invalid'}（走节流）；key+totp 密钥永不匹配
       └─ 其它（无效/缺失）                            → 401 {ok:false, code:'access_key_required', error:'需要连接密钥'}
  4) 页面仅把 token 保存在内存；后续所有 fetch 带 X-MagpieBridge-Token: <token>（Cookie 由浏览器自动附带）
  5) 任何 API 返回 401 → 停止轮询/请求，弹出登录遮罩（打开上次记忆的模式）；输入后重走 3)
  6) 退出：POST /api/execution/auth/logout → 200 {ok:true} + Set-Cookie 让会话 Cookie 过期
     （Max-Age=0；远程 HTTPS 加 Secure）→ 页面清空内存 token 并 location.reload() 回到登录遮罩
```

- 密钥**不写入** localStorage/sessionStorage/URL query（localStorage 只存上次选择的模式 key/code/both）；旧 `#k=` 链接的 hash 在页面加载后即被替换。
- 刷新/重开同一 origin 的页面：Cookie 仍有效 → 无需重新登录；换密钥/禁用/删除/重绑动态密码后 → 401 → 遮罩。
- 快速隧道换域名后是新 origin（旧 Cookie 不适用），需重新登录；固定域名重启后仍有效。

### 6.4 会话 Cookie 规格

- **名称**：`bridge_exec_session`
- **值**：`<keyId>.<hmac>`，`hmac = base64url(HMAC-SHA256(key=UTF-8(连接密钥), message="v2:" + keyId + ":" + fingerprint))`；`fingerprint` 为该密钥当前已确认 TOTP secret 的 `sha256(secret)` 前 16 位 hex（无绑定为 `none`，`execution-totp.json` 损坏为 `corrupt`）。绑定 / 重新绑定 / 解绑后 fingerprint 变化，旧 Cookie 立即失效（§6.9）。
- **属性**：`HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`（30 天）；当请求 Host 匹配远程入口（HTTPS）时加 `Secure`；本地/局域网 http 不加（否则 Cookie 不发送）。
- **校验**：解析 Cookie → 用 `keyId` 在当前**启用**密钥中查找（找不到 → 无效）→ 用该 key 与当前 fingerprint 重算 HMAC → `timingSafeEqual` 比较。因此：禁用、删除、轮换 key 或 TOTP 绑定变化后旧 Cookie 立即失效；`executionAccessRequired=false` 时不参与判定。升级到 v2 后旧 v1 Cookie 一律失效，浏览器重新登录一次。
- **CSRF**：`SameSite=Lax` + 现有 Origin 校验 + per-process token 头三重防护；跨站无法附带自定义头。
- **Cookie 不写日志**；响应头里的 `Set-Cookie` 不进入任何错误/调试输出。
- **退出**：`POST /api/execution/auth/logout` 回应 `Set-Cookie: bridge_exec_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`（远程 HTTPS 加 `Secure`），浏览器随即删除该 Cookie；服务端无状态、不维护吊销列表（会话仅由 key + fingerprint 派生），因此退出只清当前浏览器，不影响其他设备。该接口不要求有效会话（可清理已失效的 Cookie）。

### 6.5 守卫顺序与响应码

执行服务每个请求按顺序：

| 顺序 | 检查 | 失败响应 |
|---|---|---|
| 1 | Host 解析与白名单（回环/网卡/主机名+ownPort，或 armed 时的远程 https host；§7） | 421 `misdirected request` |
| 2 | Origin（存在时）必须在白名单内；`Origin: null` 拒绝 | 403 `origin not allowed` |
| 3 | `GET /healthz` | 见 §7.4（回环返回 `{ok,port,pid}`；非回环只回 `{ok:true}`） |
| 4 | 静态壳/资源 `GET /`、`/execution.html`、`/execution.css`、`/execution-ui.js` | 200（无名钥；**不再内联 token**） |
| 5 | `POST /api/execution/auth` | 按 §6.3（401 / 429） |
| 6 | 其它 `/api/*`：`required` 时先验（有效 Cookie 或有效 Header key） | 401 `需要连接密钥` |
| 7 | 再验 per-process token（`X-MagpieBridge-Token`） | 403 `控制口令无效` |
| 8 | 路由处理 | — |

限流（§6.7）命中时优先返回 429（在 auth / 密钥校验失败路径）。

### 6.6 严格读取（fail-closed）

`lib/bridge-settings.js` 现有 `read()` 在解析失败时返回 default（`executionAccessRequired: false`）——执行服务**不得**用它做安全判定。

- 新增 `readForEnforcement(root)`：返回 `{ok:true, settings}` 或 `{ok:false, error}`；缺失文件（全新安装）→ `{ok:true, defaults}`。
- 解析失败/损坏：若处于 Windows 瞬时占用（现有 `RETRY_CODES`）且本进程有上次成功读取值（`lastGood`）→ 返回 `lastGood`（其中仍带有 `required=true` 等安全字段）；否则 `{ok:false}`。
- 执行服务在 `{ok:false}` 时：所有 `/api/*`（含 `/api/execution/auth`）返回 503 `{ok:false, error:'读取访问控制配置失败，请稍后重试'}`；**不回落**为未启用；远程 Host/Origin 也不放行（按未 armed 处理）。
- 为兼顾「吊销下一请求即生效」与性能：每个请求做 `stat`（mtimeMs/size/ino）——变化才重新解析；stat 失败/解析失败走上述 fail-closed 逻辑。不引入秒级 TTL 缓存。

### 6.7 防暴力与限速

- 自动生成密钥 192 bit；手填下限 16 字符（96 bit 以上）；控制台对短 key 给出内联强度提示。
- 失败计数按「来源」分桶：
  - 当请求 Host 命中远程入口（`armed`）时：取 `CF-Connecting-IP`（必须是合法 IP；缺失则退回 socket 地址）；
  - 其它（本机/局域网）：取 socket `remoteAddress`（不信任转发头）。
- 策略（建议值，可调）：同一来源 60 秒内累计 ≥10 次密钥/Cookie 校验失败 → 429 + `Retry-After: 30`（封禁 30 秒）；每次失败附加 100ms 延迟；成功一次即清零该桶；全局失败计数同时触发全局限速上限（防换源）。Map 上限 1000 条并定期清理，避免内存滥用。
- 401 文案统一，不回显「key 是否存在」；不把尝试的密钥写入日志。

### 6.8 响应头与 CSP

执行服务 HTML 响应保持 `cache-control: no-store`、`x-content-type-options: nosniff`，并调整：

- CSP：`default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`（移除 `script-src` 的 `'unsafe-inline'`；已核实 `execution.html` 无内联事件处理器、仅 2 个 `<script>`；移除内联 token 后只剩外链脚本）；
- 新增 `referrer-policy: no-referrer`；
- API JSON 响应保持 `cache-control: no-store`（现有 `sendJson` 已带）。

### 6.9 TOTP 动态密码（每密钥独立绑定）

- **协议（`lib/totp.js`，零依赖）**：RFC 6238 TOTP / RFC 4226 HOTP，默认 6 位 / 30 秒 / HMAC-SHA1（各 Authenticator App 的公共子集）；Base32（RFC 4648，无填充）160-bit 密钥；校验窗口 ±1 步（时钟容错），统一步长只接受一次（防重放，`lastStep`）；`timingSafeEqual` 比较；otpauth URI 的 issuer / account 仅为展示标签，不需要域名、证书或外网。`verifyTotp` 单测覆盖 RFC 6238 Appendix B 六个向量。
- **存储（`lib/execution-totp.js`）**：`<config>/execution-totp.json`（0600，`atomic` 写入），每 key 一条记录：`{secret, boundAt, lastStep, recovery: [sha256hex...], pending?: {secret, createdAt}}`。`readExecutionTotpStore` 缺失文件 → `{ok:true, keys:{}}`；损坏 → `{ok:false}`（需要 TOTP 的密钥一律 **fail-closed**）。secret 永不进入 `bridge-settings.json`、控制台响应、日志或诊断包；控制台只拿到 `{bound, boundAt, recoveryRemaining, pending}` 状态（overview 的 `executionTotp` 与 `/api/execution-totp`）。
- **绑定流程（只在本机控制台）**：`begin` 生成 pending secret（已有 confirmed 绑定在确认前保持有效）并一次性返回 `{secret, uri}`（页面用现有离线 `qr.js` 本地渲染二维码，另显示手动密钥）→ 用户在 Microsoft Authenticator / Google Authenticator 等 App 添加账户 → 输入 App 当前 6 位码 `confirm`（15 分钟 TTL；校验 pending secret，成功则激活：重置 `lastStep`、生成 8 个一次性恢复码并只返回一次，存 sha256 哈希）→ 若认证方式为 `key` 则自动置 `key+totp`。`cancel` 仅删 pending；`remove` 删整条绑定并把 `authMode` 回落 `key`；删除连接密钥时同步清理记录。
- **登录流程（`control/execution-server.js` 的 `POST /api/execution/auth`）**：`keyEntry`（Header key）或 `cookieEntry` 先行判定；`authMode=key` 维持现状；`authMode` 为 `totp` / `key+totp` 时需 POST body `{totp}`：为空 → `401 {code:'totp_required', mode}`（不记失败）；验证前先确认绑定可用（store 损坏或无绑定 → `503 {code:'totp_unavailable'}`，fail-closed）；`verifyExecutionTotp` 通过 6 位码（推进 `lastStep`）或恢复码（一次性消耗）→ 发 token + Set-Cookie；错误 → `401 {code:'totp_invalid'}` 且走现有 `authBuckets` 节流（10 次/分钟 → 429 + 30s，100ms 延迟）；合法码先验证后节流（不被他人失败误伤，与密钥判定同原则）。仅 `totp` 模式下 Header key 不再直接授权普通 `/api/*`（只识别设备，必须换到已验证的 Cookie 会话）；`key` 模式不变。
- **仅动态码登录（无密钥）**：`POST /api/execution/auth` 无 key 头且 body `{totp}` 时，遍历「已启用且 `authMode=totp`」的密钥逐一 `verifyExecutionTotp`（6 位码与恢复码均可；`key+totp` 密钥永不匹配，无此类设备返回 `401 {code:'totp_not_configured'}`，未命中 `401 {code:'totp_invalid'}` 并走节流；绑定缺失/store 损坏 → `503 totp_unavailable` fail-closed）。
- **会话撤销**：Cookie v2 带入 TOTP fingerprint（§6.4），绑定 / 重新绑定 / 解绑后旧 Cookie 下一次请求即 401。
- **执行页 UI**：登录遮罩顶部先选三种模式（分段标签，`aria-selected` 标记选中；`localStorage['bridge-execution-access-mode']` 记住上次选择，默认 `key`）：「连接密钥」只显示密钥输入框；「动态密码」只显示动态码输入框（`autocomplete="one-time-code"`，下方「使用恢复码」切换数字键盘 ↔ 文本输入，`#accessGateTotpInput:not(:placeholder-shown)` 加等宽字距）；「连接密钥 + 动态密码」同时显示两个输入框。提交按模式发 key 头 / `{totp}` / 两者；`totp_invalid`、429、503、`totp_not_configured` 分别提示；`totp_required` 时按设备方式自动切换（`totp` →「动态密码」；`key+totp` →「连接密钥 + 动态密码」并预填密钥）并给出提示。旧 `#k=` 链接仍兼容（读取后清 hash），同样自动进入对应模式。已识别设备的密钥仅存页面内存（登录成功/离开清空），切换模式保留并预填回密钥框；无效密钥清除。登录遮罩显示期间（`state.awaitingAccess`）暂停轮询（`poll()` / `pollSoon()` 直接返回），`noteAccessRequired()` 在遮罩可见时不再重置，避免切到 Authenticator 再切回（`visibilitychange`）时被 401 打回。
- **控制台 UI**：密钥行新增认证方式分段切换（三段按钮，未绑定时后两档呈灰态，仍可点击并直接打开绑定对话框）与绑定状态（状态点：未绑定灰 / 已绑定绿；剩余恢复码数量）、「绑定动态密码 / 重新绑定 / 解绑」；绑定对话框展示二维码、手动密钥、6 位确认框与一次性恢复码。相关 API：`GET/POST /api/execution-totp`（`begin` / `confirm` / `cancel` / `remove`）；`POST /api/execution-keys` 的 `update` 接受 `authMode`（`totp` / `key+totp` 需已绑定，否则 400）。

## 7. Host / Origin / 远程入口放行

### 7.1 远程入口校验

- `executionRemoteUrl` 保存时：`https://` 开头、无用户名密码、无 `#`、无空白、≤500；解析失败拒绝。只取 `origin`（`new URL(v).origin`）参与放行。
- 运行时若无法解析或非 https → 视为无远程放行（**不报错、不放行**）。
- 远程放行条件：`armed` 为真（§6.1）。`!armed` 时 `executionRemoteUrl` 不进入任何白名单。

### 7.2 Host

- `executionAllowedHosts(port, {bindHost, interfaces, hostname, remoteUrl, armed})` 扩展（保持现有导出与旧测试兼容，新增可选参数）：
  - 本地集合（与现状一致）：`localhost`、`127.0.0.1`、`::1`、本机非内部网卡 IPv4/IPv6（排除 `169.254.*`、`fe80:*`）、`os.hostname()`（含 `.local` 互推）、显式 bind 地址，统一生成 `name:ownPort` 形式；
  - 远程集合（仅 `armed && 合法 https remoteUrl`）：`{hostname}:{port}`（`port = url.port || 443`）；若 `port === 443`，同时接受不带端口的 `{hostname}`（浏览器 HTTPS 请求的 Host 通常不带端口）。
- `parseHostHeader(value)` 改写：允许无端口形式（`port = null`），并做整串校验（去空格、最多一个冒号、方括号 IPv6 规则）；无端口的 Host 只允许匹配远程集合，本地集合仍要求 `:ownPort`。
- 对比为小写精确匹配；不做通配符、后缀匹配、尾点宽松。

### 7.3 Origin

- 未带 Origin（非浏览器客户端）→ 跳过本项（仍需 token + 密钥/Cookie）。
- `Origin: null` → **拒绝**（403）。这是对现有实现（`execution-server.js:460` 跳过 `'null'`）的收紧。
- 解析 Origin（拒绝含用户名密码）：命中以下之一才通过：
  - 本地：`protocol === 'http:'`、`Number(port || 80) === ownPort`、hostname 属于本地集合；
  - 远程：`armed` 且 `origin 字符串 === remoteOrigin`（HTTPS，精确等于 `new URL(executionRemoteUrl).origin`，协议、端口均由 URL 归一化）。
- 说明：Cloudflare 隧道转发时浏览器发出的 `Origin: https://<域名>` 不会被 cloudflared 改写，必须由远程放行承接。

### 7.4 `/healthz`

- 解析 Host 为回环（`localhost` / `127.0.0.1` / `::1`）时返回现有 `{ok:true, port, pid}`（供控制台与监管器探活）；
- 其它 Host（局域网/公网）只返回 `{ok:true}`。

## 8. 自动隧道管理

### 8.1 三种 provider

| provider | 必填项 | cloudflared 命令 | 运行判定 | 公网地址 |
|---|---|---|---|---|
| `quick`（快速隧道） | 无（需 `armed`） | `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<executionPort> --metrics 127.0.0.1:<空闲回环端口>` | 日志匹配 `/https:\/\/[a-z0-9-]+\.trycloudflare\.com/` → `running` | 抓到的随机 URL（重启即变） |
| `named-token`（固定域名 · Token） | `executionTunnelHostname` + Token 文件 | `cloudflared tunnel --no-autoupdate run`，环境变量 `TUNNEL_TOKEN_FILE=<绝对路径>` | 日志出现 `Registered tunnel connection` → `running` | `https://<hostname>`（固定；路由在 Cloudflare 后台配置） |
| `named-config`（固定域名 · 本地配置） | `executionTunnelHostname` + `executionTunnelConfigPath` | `cloudflared tunnel --no-autoupdate --config <path> run`，`cwd=path.dirname(path)` | 同上 | `https://<hostname>`（固定；ingress 在用户 config.yml 配置） |

- 所有 provider 都由**桥接监管器**托管（`lib/execution-tunnel.js`，仿 `lib/execution-service.js`），不是控制台进程内起子进程。
- `spawn` 一律参数数组、不经 shell；`--no-autoupdate` 禁止 cloudflared 自行升级。
- metrics 端口：启动前用回环临时端口探测取一个空闲端口传入，避免多实例默认 `20241…` 冲突。
- Token 传递：`TUNNEL_TOKEN_FILE`（已核实 cloudflared 支持 `TUNNEL_TOKEN` / `TUNNEL_TOKEN_FILE` 环境变量），Token 不出现在 argv/ps。

### 8.2 意图、状态与日志

- 意图来自 `bridge-settings.json` 的 `executionTunnel`（`off|on`）与 provider 相关字段。
- 状态文件 `<config>/execution-tunnel.json`（0600，监管器用 `atomic()` 发布；**不含密钥/Token**）：

```json
{
  "managedBy": "bridge-supervisor",
  "desired": "on",
  "provider": "quick",
  "status": "running",
  "pid": 43210,
  "hostname": "",
  "url": "https://xxxx.trycloudflare.com",
  "lastAutoUrl": "https://xxxx.trycloudflare.com",
  "restarts": 0,
  "retryAt": "",
  "rateLimitedUntil": "",
  "lastError": "",
  "warning": "",
  "updatedAt": 1798272000000
}
```

- `status ∈ {stopped, waiting, starting, running, error}`；`warning` 用于非致命提示（如固定域名模式下执行端口已变更，见 §8.6）；`retryAt` 为下次自动重试时间（ISO，仅 `status=error` 且等待退避/冷却时非空），`rateLimitedUntil` 为快速隧道 429 限流冷却截止时间（ISO，防手动/桥接重启绕过冷却）。
- 日志 `<config>/execution-tunnel.log`（0600），追加写入并受 `logsMaxMB` 裁剪；合并 cloudflared 的 stdout/stderr，同时供 URL/注册行解析；不启用 debug 日志级别。

### 8.3 监管器集成

- 新 `lib/execution-tunnel.js` 暴露 `createExecutionTunnelManager({root, home, spawn, log, errorLog, manageExit, now, ...})`，接口形状对齐 `lib/execution-service.js`：`reconcile(settings)`、`shutdown()`。
- `bridge.js` supervise 中创建并与 `executionService` 并列挂接：
  - `lib/supervisor.js` 新增 `reconcileExecutionTunnel` 回调（与 `reconcileExecutionService` 同一循环，见 `lib/supervisor.js:289`）；
  - `bridge.js` 里 `supervisor` 构造参数 `reconcileExecutionTunnel: state => executionTunnel.reconcile(state.settings)`；
  - 进程退出清理 `await executionTunnel.shutdown()`（与 `executionService.shutdown()` 同处）。
- 与 `executionService` 一样串行化 reconcile pass、维护 `desired`/`signature`、发布状态。
- 隧道启动逻辑依赖执行服务健康：用回环 `http://127.0.0.1:<executionPort>/healthz` 探测（超时短），不健康 → 不拉起，`status='waiting'`。

### 8.4 启动前置（三层防线）

1. **控制台**：无启用密钥 / `required=false` / 执行服务未运行 / cloudflared 不可用时，「开启远程访问 / 启动隧道」按钮禁用并给出内联原因；启动前若已有手动 `executionRemoteUrl`，弹确认「启动托管隧道将替换当前手动填写的远程链接」。
2. **监管器**：reconcile 中再次校验：
   - `armed` 为假 → 停止子进程，`status='error'`，`lastError='未启用访问控制或没有启用的连接密钥，隧道不会启动'`；
   - provider 必填项缺失/主机名非法/config 文件不存在 → 停止，`status='error'` + 具体原因；
   - 执行服务不健康 → 不启动，`status='waiting'`；
   - cloudflared 不可用 → 停止，`status='error'`，`lastError='未找到 cloudflared，请先安装'`。
3. **执行服务**：`armed` 为假时远程 Host/Origin 不放行（§7）——即使隧道意外在跑，请求也会被 421/403 拒绝；`required=true` 且无启用密钥时所有 API 401。

开关联动：关闭 `executionAccessRequired`、禁用最后一个启用密钥、删除全部密钥 → 下一次 reconcile 立即停止隧道（`executionTunnel` 意图一并置 `off` 由控制台 action 处理/或监管器按 armed 停止），控制台给出明确提示。

### 8.5 `executionRemoteUrl` 回填规则

- **托管隧道开启期间，`executionRemoteUrl` 由监管器接管**（控制台输入框只读，`POST /api/settings` 忽略该字段的写入）：
  - `quick`：抓取到 URL 后写入；重启换新 URL 后覆盖写入并更新 `lastAutoUrl`；
  - `named-*`：写入 `https://<hostname>`（固定值；hostname 变更时更新）；
  - 写入经 `patchBridgeSettings`（§5.4），仅值变化时落盘，不覆盖其它字段。
- **启动前**：若 `executionRemoteUrl` 非空且与即将使用的隧道地址不同（用户手填的外部链接），控制台在启动动作前弹确认，确认后由隧道接管（清空旧值再回填）。
- **停止/关闭隧道**：若 `executionRemoteUrl === lastAutoUrl`（仍是自动值）→ 清空并清 `lastAutoUrl`；否则不动（外部手填值保留）。`executionTunnel=off` 时允许手动编辑 `executionRemoteUrl`（外部入口）。
- 目的：让执行服务的远程放行（§7）与气泡/二维码/页头按钮都只需读 `executionRemoteUrl` 一个真相源。

### 8.6 失败恢复、端口变化、provider 切换、停止

- **崩溃/退出**：指数退避重启（1s → 2s → … 上限 30s），`restarts++`；`lastError` 取日志末尾摘要；`quick` 重启会得到新 URL → 覆盖回填，旧书签失效。
- **快速隧道 429 限流**：cloudflared 输出 `quick tunnel provisioning failed with status 429`（或 `failed to request quick Tunnel ... 429`）时走独立退避 30s→60s→120s→240s→5min 封顶与冷却保持，详见 §22。
- **连续健康失败**：可选与 execution-service 类似的处理（子进程存活但日志长时间无注册行 → 重启阈值）；最低要求为进程存活 + 注册/URL 判定。
- **配置签名**：`provider | hostname | configPath | executionTunnelBinary | executionPort | sha256(token 文件) | armed`。签名变化 → 停旧起新（切换 provider、改主机名、改 Token、改端口、开关访问控制都走这一条）。
- **执行端口变化**：`quick` 自动重启并使用新端口；`named-token` / `named-config` 的回源不在本机（Cloudflare 后台 / 用户 `config.yml`），不重启但写 `warning='执行端口已变更：请把 Cloudflare 回源（或 config.yml 的 service）改为 http://127.0.0.1:<新端口>'`；控制台固定域名模式常驻显示「当前应配置的回源地址 + 复制」，`named-config` 还会读取配置中的 `hostname` / `service` 行做对照提示（不修改用户文件）。
- **停止**：`executionTunnel=off` → SIGTERM 子进程（等待退出，超时强杀），状态 `stopped`，pid 清空；按 §8.5 清理自动 URL。
- **桥接停止**：`shutdown()` 一并停止隧道子进程；意图保留，下次桥接启动按需恢复（quick 会得到新 URL）。
- **旧书签**：快速隧道换域名后旧链接 404/530；旧 origin 的 Cookie 不适用；需重新扫码。固定域名重启地址不变、Cookie 保留。

### 8.7 cloudflared 获取

**检测顺序**（每项都要求是文件且可执行）：

1. 环境变量 `CURSOR_BRIDGE_CLOUDFLARED`（绝对路径）；
2. 设置项 `executionTunnelBinary`（支持 `~` 展开）；
3. `<config>/tools/cloudflared`（`<config>/tools/cloudflared.exe` on Windows）——一键下载位置；
4. `PATH` 查找 `cloudflared` / `cloudflared.exe`（处理 `.exe` 后缀与 PATHEXT）。

状态接口回报 `cloudflared: {available, path, version, source: 'env'|'setting'|'downloaded'|'path'}`；`--version` 异步探测并缓存（进程存活期间）。对用户提供的路径，若所在目录组/全员可写，只在状态里给 `warning`，不阻止。

**一键安装**（控制台 `POST /api/execution-tunnel/install`）：

1. 单飞（同时只允许一个安装任务，进程内状态，GET 状态带 `install:{running,error}`）。
2. 请求 `GET https://api.github.com/repos/cloudflare/cloudflared/releases/latest`（带 User-Agent），按平台/架构取精确资产名：

   | 平台 | 资产 |
   |---|---|
   | macOS arm64 | `cloudflared-darwin-arm64.tgz` |
   | macOS x64 | `cloudflared-darwin-amd64.tgz` |
   | Linux x64 | `cloudflared-linux-amd64` |
   | Linux arm64 | `cloudflared-linux-arm64` |
   | Windows x64 | `cloudflared-windows-amd64.exe` |

3. **必须**从 API 响应取得该资产的 `digest`（`sha256:<64 hex>`）；缺失 → 中止并提示「无法校验下载内容，已取消安装」（fail-closed）。
4. 复用 `lib/engine-assets.js` 的 `defaultDownload`（curl + 代理环境变量 + 断点续传，fetch 兜底）下载到临时文件；计算 sha256 必须与 digest 一致，否则删除并报错。
5. 解包：`.tgz` 用安全解包（只接受单条目 `cloudflared`，拒绝绝对路径/`..`；Windows/Linux 直接可执行文件）；`chmod 0700`。
6. 运行 `--version`（5s 超时）确认可执行且版本行含 `cloudflared version`；
7. 原子移动到 `<config>/tools/cloudflared`（目录 0700，文件 0700），写 `tools/cloudflared.json`（`{version, asset, sha256, downloadedAt}`）；
8. 失败清理临时文件；错误信息明确（网络/代理/磁盘/校验）。

**Token（命名隧道）**：

- 控制台 `POST /api/execution-tunnel/token` 校验后写入 `<config>/execution-tunnel.token`（0600），`DELETE` 删除；任何接口只回 `tokenSet: true/false`，**不回显 Token**；保存日志/错误里脱敏。
- 校验：trim 后无空白，长度 40–1024，字符集 `[A-Za-z0-9+/=_-]`。
- 启动 `named-token` 时以 `TUNNEL_TOKEN_FILE=<绝对路径>` 注入子进程环境变量，argv 不含 Token；清理 Token 后签名变化触发重启（因 `armed` 前置字段缺失 → 停止并报错提示 Token 未设置）。

**本地配置（`named-config`）**：

- 校验 `executionTunnelConfigPath`（`~` 展开）为存在的普通文件；读取其文本（≤256KB）仅用于在控制台提示中显示 `hostname:` / `service:` 行与端口对照；**不修改、不回写**。
- `cloudflared` 以 `--config <path>` 且 `cwd=path.dirname(path)` 运行（兼容配置里的相对路径如 `credentials-file`）。
- 用户需已按 Cloudflare 本地隧道流程准备好 `config.yml`（`tunnel:`、`credentials-file:`、`ingress:` 指向 `http://127.0.0.1:<executionPort>`）与对应凭据文件；使用说明文档给出完整步骤。

### 8.8 固定域名前提与控制台提示

- `named-token`：在 Cloudflare Zero Trust 后台创建命名隧道并复制 Token；为 Public Hostname 配置 `cursor.example.com`，Service 指向 `http://127.0.0.1:<executionPort>`（回源地址随端口变化需到后台修改）；DNS 由 Cloudflare 管理。
- `named-config`：本机执行过 `cloudflared tunnel login`、`create`、`route dns`；`config.yml` 的 ingress 指向本机端口。
- 控制台在固定域名模式下常驻展示「当前应配置的回源地址：`http://127.0.0.1:<executionPort>`」+ 复制按钮；检测到配置（后台未知）或 config 文件中的端口与当前端口不一致时给出告警。
- 固定域名地址稳定：重启不影响链接/二维码与已登录 Cookie；可叠加 Cloudflare Access（邮箱验证码等）作为额外一层（与连接密钥不冲突）。

### 8.9 限制与预期

- 快速隧道：免费、无 SLA、地址重启即变；Cloudflare 可见明文；并发/带宽不保证。
- 固定域名：依赖域名在 Cloudflare 解析；`executionTunnelToken` 是账户级隧道凭据（能使用该隧道），等同密钥保护；`named-config` 的配置文件由用户维护。

## 9. 链接与二维码拼装

**默认密钥解析**：

```
resolveDefaultKey(settings):
  enabled = settings.executionAccessKeys.filter(k => k.enabled)
  if (!settings.executionAccessRequired || enabled.length === 0) return null
  return enabled.find(k => k.id === settings.executionDefaultKeyId) || enabled[0]
```

**纯地址约定**（0.3.41 起）：控制台生成的所有地址行、复制按钮、页头「远程控制」按钮与二维码**一律是纯地址**，不再拼 `#k=`——连接密钥 / 动态密码由登录遮罩的输入框收集（见 §6.9）。旧的 `#k=<key>` 链接仍兼容（页面读取后立即清 hash）。

- 旧版（≤0.3.40）曾在 `required=true` 时给所有入口拼 `#k=<默认密钥>`；该行为已移除，`executionOpenUrl` 只返回纯地址。

**页面地址行**：

- 本机：`http://127.0.0.1:<port>/`（服务运行与否均显示，沿用现有行为）
- 局域网：`lanUrls` 每一项（`readExecutionServiceStatus` 现有 `lanUrls`）
- 公网：`executionRemoteUrl`（合法 https 时显示；快捷隧道自动回填或手填）
- 地址行带复制按钮（复制纯地址）；复制成功给短暂「已复制」反馈。

**页头「远程控制」按钮**：`executionOpenUrl(settings, {key})`：

- 优先 `executionRemoteUrl`（https），否则本机 `http://127.0.0.1:<port>/`；返回纯地址 URL（`/api/open` 的 `execution` target 使用它，不拼 `#k=`）。

**二维码目标优先级**（保留现有「执行服务运行中才显示二维码」语义）：

1. 合法 `executionRemoteUrl` 存在 → `remote`（纯地址），说明文字「手机扫码访问（公网）」；
2. 否则首个 `lanUrls` → `lan`（纯地址），说明文字「手机扫码访问（局域网）」；
3. 两者都没有 → 隐藏二维码并提示（沿用现状）。

**长度校验**：`CxQr.encode` 上限 213 字节（version 10）。按 **UTF-8 字节数**检查：> 213 时**隐藏二维码**并在原位显示内联提示「链接过长，无法生成二维码，请改用复制链接」；不调用 `CxQr.encode` 以免抛错。纯地址下 trycloudflare 随机域名（约 50 字符）≈ 55 字节，正常不超限；超长自定义域名/路径才触发。

## 10. 控制台 UI 与交互设计

**原则**：配置简单、交互友好、必要 tips、**必要时才显示**（渐进披露）。不铺陈静态长说明，长内容进「查看步骤」折叠与使用说明文档。

### 10.1 卡片布局（三步，状态驱动）

```
┌ 远程控制 ────────────────────────────────────────────────── [使用说明] ┐
│ ● 运行中 · 0.0.0.0:13590 · PID 76018                           端口 [13590] │
│                                                                              │
│ ① 连接密钥    ✓ 2 个可用 · 默认：我的手机                    [管理 ▾]        │
│    没有可用密钥时：一行提示 + [新增连接密钥]（主按钮）                          │
│                                                                              │
│ ② 公网访问    ○ 未开启                              [开启远程访问]（主按钮）   │
│    方式 [快速隧道（免账号）▾]                                                  │
│    固定域名时展开：主机名 / 接入方式(Token·本地配置) / 对应字段 / 回源地址        │
│                                                                              │
│ ③ 手机访问    https://xxx.trycloudflare.com      [复制链接] [二维码]          │
│    （快速隧道才显示：重启后地址会变，需重新扫码）                                │
│    ▸ 高级：已有自己的隧道或反代（默认折叠，展开才出现 executionRemoteUrl 输入）    │
└──────────────────────────────────────────────────────────────────────────────┘
```

- 顶部状态行、端口输入沿用现有实现与样式。
- 「开启远程访问」一站式：无启用密钥时自动创建一个默认密钥（名称「我的设备」）→ 确保执行服务已启动（`executionService=on`）→ 以当前方式启动隧道；成功后就地展示 ③。已有启用密钥时跳过创建。
- 手动输入密钥收在「新增密钥」的折叠里（默认自动生成）；Token/配置路径等按 provider 条件出现（§10.4 表）。
- 现有大段 Beta 说明/「后续版本·本期未启用」文案改为状态驱动的短提示；公网能力转为可用（Beta 徽标保留至正式发版再议）。

### 10.2 密钥管理（「管理」展开后）

- 摘要行：可用数量、默认密钥名；展开列表每行：名称（可点改，行内保存）、密钥（默认掩码 `••••••`，显示/复制按钮）、启用开关、默认标记（「设为默认」或单选）、操作（复制链接 / 二维码 / 重新生成（确认）/ 删除（确认））。
- 新增：`+ 新增连接密钥` → 默认生成 32 字符 key（名称可留空，自动「设备 N」）；折叠内支持手填（`[A-Za-z0-9_-]{16,64}`，不合法即提示）。
- 「访问控制」开关：`executionAccessRequired`，关闭需二次确认「关闭后任何能访问的人都能控制会话，且会停止公网隧道」；首次新增密钥自动开启。
- 禁用最后一个密钥 / 全部删除：内联警告「当前没有可用密钥，所有访问将被拒绝（fail-closed）；公网隧道已停止」。
- 地址行与二维码均为纯地址（不含密钥）；每行操作含显示/复制密钥、设为默认、重新生成、删除与认证方式/动态密码绑定。

### 10.3 公网访问面板

- provider 选择（分段/下拉）：快速隧道 / 固定域名 · Token / 固定域名 · 本地配置。
- 按 provider 条件字段（见 §10.4）；「查看配置步骤」`<details>` 内写 Token 获取步骤、config.yml 示例与回源地址说明。
- 状态与操作：未启动/等待执行服务/启动中/运行中/失败原因（`lastError`）；按钮：开启（主）/停止/重启；cloudflared 不可用时显示 `安装 cloudflared`（安装过程显示进度/失败原因）。
- 固定域名：常驻「回源地址：`http://127.0.0.1:<port>`」+ 复制；端口变更后显示 `warning`；`named-config` 显示从 config 读取到的 hostname/service 片段对照。
- 「高级：外部入口」折叠：`executionRemoteUrl` 输入框（`executionTunnel=on` 时禁用并标明「由隧道自动管理」）、说明（自己跑隧道/反代时填 https 地址）。

### 10.4 「何时才显示」清单（验收逐条核对）

| 元素 | 显示条件 |
|---|---|
| 状态行、端口、① 摘要 | 始终 |
| 「新增连接密钥」主按钮 /「先启用连接密钥」内联提示 | 无启用密钥时 |
| 密钥管理列表（改名/启停/删除/复制/默认/轮换） | 点「管理」展开后 |
| 「执行服务未运行」引导 | 执行服务未运行时 |
| 方式选择 | 始终，默认快速隧道 |
| 主机名输入 | provider 为 `named-*` |
| Token 输入 | provider = `named-token` |
| 配置文件路径输入 | provider = `named-config` |
| 回源地址 + 复制、「查看配置步骤」 | `named-*` |
| 「安装 cloudflared」按钮 | 未检测到 cloudflared 且尝试开启时（或隧道已开启但缺二进制） |
| 「快速隧道重启会换地址」提醒 | 仅 `quick` |
| 外部入口 `executionRemoteUrl` 输入 | 「高级」折叠展开后 |
| 二维码 | 执行服务运行 + 有可用地址 + 拼 key 后 ≤213 字节；否则只显示原因 |
| 失败原因 / 日志入口 | 仅失败时 |
| 端口变更告警（改 CF 回源/配置文件） | `named-*` + 端口变化后 |
| 执行页「输入连接密钥」遮罩 | 仅 API 返回 401 时 |
| 复制成功、保存成功、生成成功等反馈 | 操作后短暂显示 |

### 10.5 Tips 规范

- 复用现有 `.tip`（`data-tip`，role=button/tabindex，支持点击与键盘）：只挂在需要解释的字段（连接密钥、隧道方式、回源地址、密钥安全提示）；不为显而易见的字段加问号。
- 需要解释「为什么」的用**内联短句**贴触发点（禁用按钮旁必须有可读原因，如「请先添加并启用连接密钥」），不靠 tooltip 兜底。
- 长内容（Token 获取、config 示例、Cloudflare Access、限制）放「查看配置步骤」`<details>` 与 `docs/remote-control.md`，不在卡片常驻。
- 错误与恢复动作成对出现：失败原因 + 重试按钮 + 日志入口。

### 10.6 文档入口（使用说明）

- 「远程控制」卡片右上角（summary 操作区）放「使用说明」按钮（样式对齐现有链接/ghost 按钮）。
- 点击打开**内置 `<dialog>`**（复用 `store-dialog` 样式，如 `#remoteDocsDialog`）：展示「快速上手 6 步 + 关键概念 + 安全提示」；离线与 Magpie WebView 内均可看。
- 弹窗底部「完整说明」→ `POST /api/open` `{target:'docs-remote'}` → 服务端由 `repoUrl` 派生固定地址（`<repoUrl>/blob/HEAD/docs/remote-control.md`；仅本仓库固定文档页，沿用 `release` target 的前缀白名单写法，不接受任意 URL），用宿主 OS 浏览器打开。

## 11. 执行页改动

**服务端（`control/execution-server.js`）**

- 新增 `POST /api/execution/auth`（§6.3）。
- 新增 `POST /api/execution/auth/logout`（§6.3）：让 `bridge_exec_session` 过期（`Max-Age=0`，远程 HTTPS 加 `Secure`），不要求有效会话。
- 移除 `pageHtml()` 的 `__CONTROL_TOKEN__` 替换与 `execution.html:320` 的内联脚本（HTML 纯静态壳）；CSP 收紧为 `script-src 'self'`（§6.8）。
- `/api/*` 守卫顺序按 §6.5；除 `/api/execution/auth` 外仍要求 per-process token（从 auth 响应获取）。
- 严格读取 → fail-closed（§6.6）。

**页面（`control/execution-ui.js`）**

- 去掉 `window.__BRIDGE_TOKEN__` 依赖；改为模块内 `let token = ''`。
- 启动流程：`readHashKey()` → 立即 `history.replaceState(null, '', location.pathname + location.search)`（保留 `?theme=`）→ `POST /api/execution/auth`（有 hash key 则带 `X-MagpieBridge-Key`）→ 成功：`token = res.token`，进入正常轮询；失败 401：显示「输入连接密钥」遮罩，不启动轮询。
- 遮罩：输入框 + 「进入」按钮（表单/Enter 提交）→ 调 auth → 成功收起并启动；失败就地提示「连接密钥无效」；限流 429 显示「尝试过于频繁，请稍后再试」。
- 请求头统一：新增 `authHeaders()`（`X-MagpieBridge-Token: token; content-type`），替换 5 处 fetch（state 轮询 `:665`、`apiJson` `:1025`、sessions `:3953`、文件预览 `:6433`、settings keepalive `:7899`）；Cookie 由浏览器自动附带，页面不读写 Cookie。
- 401 处理：停止轮询/定时器，打开遮罩；403（token 失效，如服务重启后）：调一次 auth 换新 token 后重试，仍失败再进遮罩/提示刷新。
- 退出按钮：手机列表页在侧栏顶部 `#sidebarLogout`、桌面与手机详情页在右上角 `#logoutBtn`（与主题切换同尺寸的图标按钮）→ `logoutConnection()` 调 `POST /api/execution/auth/logout` → 清空内存 token → `location.reload()` 回到登录遮罩（模式记忆保留）。
- 不再使用 localStorage 存密钥（也不存 token）。
- 其余（主题、轮询周期 `POLL_MS=1200`、相对路径 `apiPath`、etag 等）不变。

## 12. 接口清单

### 12.1 控制台服务（`control/server.js`，127.0.0.1 + Host/Origin 校验）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET / POST | `/api/settings` | 现有。新增字段进入 `normalize`；保存日志脱敏；`executionTunnel=on` 时忽略请求体里的 `executionRemoteUrl` |
| POST | `/api/execution-keys` | 密钥管理，见下（`update` 支持 `authMode`：`key` / `totp` / `key+totp`，TOTP 模式需已绑定动态密码） |
| GET / POST | `/api/execution-totp` | 每密钥 TOTP 绑定：GET 返回 `{ok, keys:{<id>:{bound,boundAt,recoveryRemaining,pending}}}`（不含 secret）；POST `{action:'begin'|'confirm'|'cancel'|'remove', id, code?}`：`begin` 返回一次性 `{secret, uri, account}`，`confirm` 校验 6 位码并返回一次性 `recoveryCodes` 与最新 `settings`（未开启时自动置 `key+totp`），`remove` 回落 `authMode=key` |
| GET | `/api/execution-tunnel` | 隧道状态 + cloudflared/安装/依赖信息 |
| POST | `/api/execution-tunnel/start` / `stop` / `restart` | 写入 `executionTunnel` 意图并等待状态（对齐 execution-service 端点语义） |
| POST | `/api/execution-tunnel/install` | 启动 cloudflared 下载安装（单飞，异步；状态经 GET 读取） |
| POST / DELETE | `/api/execution-tunnel/token` | 保存/清除命名隧道 Token（写入/删除 0600 文件；永不回显） |
| POST / DELETE | `/api/execution-tunnel/mail-password` | 保存/清除 SMTP 授权码（写入/删除 `<config>/execution-tunnel-mail.json` 0600；永不回显） |
| POST | `/api/execution-tunnel/test-mail` | 用当前已保存的通知设置即时发送测试邮件（配置不完整 400；投递失败 502） |
| POST | `/api/open` | 现有 target 基础上新增 `docs-remote`（固定指向本仓库 `docs/remote-control.md` 的 GitHub 页面） |

**`POST /api/execution-keys`**（在 `settingsQueue` + `patchBridgeSettings` 锁内执行；全部经控制台 Host/Origin 校验）：

```jsonc
// 新增（key 省略/为空 → 服务端生成 32 字符 base64url；自动置 executionAccessRequired=true；
//       若当前无默认密钥则设为默认；返回新建条目）
{"action":"add","name":"我的手机","key":""}
// 改名 / 启停
{"action":"update","id":"ek_3f9a2c1b","name":"我的手机","enabled":true}
// 轮换（同 id 换新 key → 旧 key 与旧 Cookie 立即失效）
{"action":"regenerate","id":"ek_3f9a2c1b"}
// 删除（确认；若删除的是默认则回退首个启用项）
{"action":"remove","id":"ek_3f9a2c1b"}
// 设默认
{"action":"set-default","id":"ek_3f9a2c1b"}
// 开关访问控制（关闭时同时把 executionTunnel 置 off，UI 二次确认）
{"action":"set-required","required":false}
```

返回 `{ok:true, settings:<最新设置>, key?:<新建条目>}`；错误 400 带中文提示；找不到条目 404。

**`GET /api/execution-tunnel`** 返回示例：

```jsonc
{
  "ok": true,
  "desired": "on",
  "status": "running",             // stopped | waiting | starting | running | error
  "provider": "quick",
  "url": "https://xxxx.trycloudflare.com",
  "hostname": "",
  "pid": 43210,
  "restarts": 0,
  "lastError": "",
  "warning": "",
  "armed": true,                    // required && 启用密钥 > 0
  "tokenSet": false,
  "notify": {
    "enabled": true, "passwordSet": true, "problem": "",
    "lastNotifiedUrl": "https://xxxx.trycloudflare.com", "lastNotifyAt": "2026-12-27T10:00:00.000Z",
    "lastNotifyError": "", "pendingNotifyUrl": ""
  },
  "cloudflared": {"available": true, "source": "path", "path": "/opt/homebrew/bin/cloudflared", "version": "2026.12.2"},
  "install": {"running": false, "error": ""},
  "execution": {"running": true, "port": 13590}
}
```

**`POST /api/execution-tunnel/start`** 前置拒绝（409/400 + 原因）：`!armed`、执行服务未运行、provider 必填项缺失、cloudflared 不可用。成功时置 `executionTunnel=on` 并返回最新状态；**`restart`** 采用现有 execution-service restart 的「先 off 等旧进程退出再 on」语义。

### 12.2 执行服务（`control/execution-server.js`）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/execution/auth` | 登录：Header key / Cookie / 无密钥动态码换 per-process token；可能 Set-Cookie（§6.3、§6.4）；TOTP 模式额外接受 body `{totp}`（6 位动态码或恢复码）；无 key 头 + `{totp}` 为动态密码模式（仅匹配 `authMode=totp` 密钥）；响应码 `totp_required` / `totp_invalid` / `totp_unavailable` / `totp_not_configured`（§6.9） |
| POST | `/api/execution/auth/logout` | 退出当前连接：`Set-Cookie` 让 `bridge_exec_session` 过期（`Max-Age=0`，远程 HTTPS 加 `Secure`）；不要求有效会话；返回 `{ok:true}` |
| GET | `/healthz` | 回环：`{ok,port,pid}`；其它 Host：`{ok:true}` |
| — | 其它 `/api/*` | 顺序：Host → Origin →（required 时 Cookie/Header key）→ per-process token |

## 13. 安全复核与加固清单

| 编号 | 风险 | 加固 |
|---|---|---|
| H1 | `bridge-settings.read()` 解析失败回落 defaults（`executionAccessRequired=false`）→ fail-open | `readForEnforcement` 严格读取（§6.6）：损坏 fail-closed 503；Windows 瞬时占用可退回 `lastGood`（仍含 required=true）；远程放行要求 `armed` |
| H2 | 填了 `executionRemoteUrl` 但未启用密钥 → 公网无鉴权 | `armed` 为远程放行唯一闸（执行服务 §7）；隧道启动 UI/监管器/执行服务三层拦截（§8.4） |
| H3 | `http://` 远程链接明文传输 key/token | `executionRemoteUrl` 仅 https、无凭据；运行时解析失败不放行；Origin 精确比较 |
| H4 | `Origin: null` 在现有代码被跳过（`execution-server.js:460`） | 收紧为：带 Origin（含 `null`）必须命中白名单，否则 403 |
| H5 | localStorage 存密钥可被同源 XSS 持久窃取 | 登录遮罩输入 连接密钥/动态码 → `POST /api/execution/auth` → HttpOnly SameSite=Lax（远程 Secure）Cookie；页面 token 鉴权后下发只存内存；CSP 去 `'unsafe-inline'`；`Referrer-Policy: no-referrer`；localStorage 只存模式选择；旧 `#k=` hash 立即清 |
| H6 | Token 经命令行参数泄露给同机其他用户 / 设置接口回显 | Token 单独 0600 文件 + `TUNNEL_TOKEN_FILE`；`GET` 只回 `tokenSet`；日志脱敏 |
| H7 | 弱密钥/暴力猜测 | 默认 192-bit；手填 16–64；按来源失败限速 + 全局限速；401 文案统一；常量时间比较全部启用 key |
| H8 | 公网 `/healthz` 暴露 pid/port | 仅回环返回完整字段，其余 `{ok:true}` |
| H9 | 日志、诊断、状态文件含密钥/Token | 保存日志脱敏 `bridge settings saved`（`control/server.js:2116`）；Token 不进 bridge-settings；状态文件无密钥；已核对诊断包不包含设置文件 |
| H10 | cloudflared 供应链 | 固定 GitHub Release API + 精确资产名 + 强制校验 API `digest: sha256:…`（缺失即取消）+ `defaultDownload`（curl/代理/续传）+ 安全解包 + `--version` 校验 + 0700 存放 + `--no-autoupdate` |
| H11 | 设置并发丢更新（密钥被回填覆盖等） | `patchBridgeSettings` 跨进程写锁 + 仅变化时写（§5.4） |
| L1 | 点击劫持/缓存/嗅探 | 保持现有 `frame-ancestors 'none'`、`no-store`、`nosniff`、无 CORS；控制台保持 127.0.0.1 + Host 校验 |

## 14. 安全不变量（验收门槛）

1. `!armed`（`required=false` 或无启用密钥）：隧道不可能启动；`executionRemoteUrl` 的 Host/Origin 不放行（421/403）；`required=true` 时所有 `/api/*` 401。
2. 配置文件损坏/读取失败：执行服务 fail-closed（503），不存在「无鉴权窗口」。
3. 禁用、删除或轮换某密钥后：**下一个请求**即 401，无秒级缓存窗口。
4. 远程请求只认配置的 https origin；其它公网域名 421/403；`Origin: null` 403；Host 无端口仅用于远程 https 443。
5. 公网响应（HTML/JSON/healthz）永不出现 key、token、pid；日志、诊断、状态文件、保存设置日志永不出现 key/token。
6. 未 armed 时隧道无法启动（控制台/监管器/执行服务三层各自独立拦截）。
7. `executionRemoteUrl` 非 https 或带凭据：拒绝保存；运行时不参与放行。
8. HTML 无内联 token、无内联脚本；CSP `script-src 'self'`；`referrer-policy: no-referrer`。
9. 文档截图中的二维码必须由假 key 生成，逐图通过脱敏清单。

## 15. 兼容性与迁移

- **默认未启用**（`executionAccessRequired=false`、`executionTunnel=off`）：功能行为与现状一致（页面仍可直接打开，只是 token 改为经 `/api/execution/auth` 下发，对用户无感）。
- `executionRemoteUrl`：此前为预留字段且不参与放行，无实际存量；非 strict 读取时非 https 值归一为 `''`，strict 保存拒绝并提示。
- **现有测试**：`executionAllowedHosts` 保持旧签名兼容（新增可选参数）；原有「回环/局域网放行、公网域名 421」断言不变；页面 token 内联相关断言随实现更新（若无则新增无内联断言）。
- `executionService` 意图、`executionPort`、`/api/execution/state` etag 等不变。
- 控制台文案更新：公网远程控制从「后续版本 · 本期未启用」改为可用；Beta 徽标保留（是否转正随发版另定）。
- 无需数据迁移。

## 16. 测试计划

**`test/execution.test.js`（新增/修改）**

1. `required=false`：`POST /api/execution/auth` 200 返回 token；带 token 调 API 200；无需密钥/Cookie；HTML 不含 `__BRIDGE_TOKEN__`。
2. `required=true` + 启用密钥：auth 无 key 401；错误 key 401；正确 `X-MagpieBridge-Key` → 200 + `Set-Cookie: bridge_exec_session=...`（HttpOnly/SameSite=Lax）+ token；随后 Cookie+token 调 API 200；Header key+token 也可 200。
3. Cookie 失效：篡改 hmac / 旧 keyId / 禁用 key / 删除 key / 轮换 key → 下一请求 401；重新用新 key auth 成功。
4. fail-closed：`required=true` 且 0 启用密钥 → auth 与所有 `/api/*` 401；设置文件损坏 → 503；文件缺失 → 视为默认（未启用）。
5. 远程放行：`armed` + `remoteUrl=https://demo.example.com` → `Host: demo.example.com`（无端口）与 `Origin: https://demo.example.com` 的 GET/POST 通过；`Host: demo.example.com:443` 通过；`Host: demo.example.com:8443` 拒绝；`Origin: http://demo.example.com` 拒绝；其它公网域名 421/403；`!armed` 时 remote 421/403；`Origin: null` 403。
6. `/healthz`：回环返回 pid/port；`Host: demo.example.com` 只返回 `{ok:true}`。
7. 限速：若干次（如 10 次）错误密钥后返回 429 + `Retry-After`；正确 key 清除计数。
8. 响应头：CSP `script-src 'self'` 且不含 `'unsafe-inline'`；`referrer-policy: no-referrer`。

**`test/control.test.js`（新增/修改）**

1. `/api/execution-keys`：add 生成 32 字符 key、自动 `required=true`、首条自动默认；手填非法拒绝；重复 key/id 拒绝；上限 20；update 改名/启停；regenerate 换 key 且 id 不变；remove 后默认回退；set-default；set-required=false 关闭时同时 `executionTunnel=off`。
2. 保存日志脱敏：触发保存后，日志函数收到的行不含任何 key/Token 明文。
3. `executionOpenUrl`：remote 优先，否则本机；返回纯地址（不含 `#k=`）。
4. `/api/execution-tunnel` 状态拼装（存根状态文件）；start 在 `!armed`/执行服务未运行/缺必填项/无 cloudflared 时 409 或 400 并带原因。
5. `/api/open` `docs-remote` 只打开本仓库文档页；非该目标仍然走原白名单。
6. 二维码链接拼装与 213 字节超限判断（可导出纯函数单测）。

**`test/tunnel.test.js`（新）**

1. 前置：`armed=false` 不起子进程、状态 error；执行服务不健康 → waiting；cloudflared 缺失 → error。
2. `quick`：假 spawn 输出含 trycloudflare URL → 状态 running、`executionRemoteUrl` 回填、`lastAutoUrl` 记录；换 URL → 覆盖。
3. `named-token`：argv 不含 token；env 含 `TUNNEL_TOKEN_FILE`；指向 0600 文件；日志出现 `Registered tunnel connection` → running；`url=https://hostname`。
4. `named-config`：`--config <path>`、cwd=配置目录；config 缺失报错；hostname/service 对照提示。
5. 崩溃重启：退避序列（1s/2s/…/30s）、`restarts` 递增、`lastError` 填充。
6. 端口变化：quick 签名变化重启；named 不重启但 `warning` 含新端口。
7. provider/hostname/token 变更：签名变化重启；停止隧道：`remoteUrl === lastAutoUrl` 时清空，否则保留。
8. 安装：假下载返回资产 + digest → 校验通过并落盘 0700；digest 缺失/不匹配 → 中止且不落盘。

**`test/qr.test.js`**：保持既有；新增长度阈值辅助函数用例（不调用 `CxQr.encode` 超限）。

**真机/端到端验收**：手机扫码自动进入（无需输 key）；换 key 后旧手机下一刷新显示输入遮罩；删除 key 后 401；quick 隧道重启换域名后旧链接失效、新二维码可扫；固定域名重启地址不变；关闭访问控制后隧道停止且局域网需重开？(按设计：关闭后回到现状无密钥)；桥接重启后隧道自动恢复；截图脱敏逐图复核。

## 17. 实施顺序与文件清单

| 步骤 | 文件 | 主要内容 |
|---|---|---|
| 1 | `lib/bridge-settings.js` | 新字段默认值、`normalize` 校验（keys/default/tunnel/hostname/configPath/remoteUrl https-only）、`readForEnforcement`、`redactSettingsForLog`、`patch` 跨进程写锁 |
| 2 | `control/execution-server.js`、`test/execution.test.js` | `readForEnforcement`、auth 端点、Cookie 签发/校验、密钥门、限速、Host/Origin 放行（remote/Origin null/无端口 Host）、healthz 收口、CSP/referrer、移除页面内联 token |
| 3 | `control/execution-ui.js`、`control/execution.html` | hash→auth→内存 token、统一 `authHeaders()`、401 遮罩与停轮询、403 重鉴权；去 `__BRIDGE_TOKEN__` |
| 4 | `control/server.js`、`control/ui.js`、`control/ui.html`、`control/ui.css`、`control/qr.js`（辅助） | 密钥 API、settings 日志脱敏与 remoteUrl 保护、`executionOpenUrl` 拼 key、`/api/open docs-remote`；卡片三步 UI、密钥管理、链接/二维码、按需显示与 tips；`test/control.test.js` |
| 5 | `lib/execution-tunnel.js`（新）、`lib/supervisor.js`、`bridge.js`、`control/server.js`、`control/ui.*` | 隧道管理器（三 provider、前置、URL 回填、退避、告警、清理）、监管器挂接、cloudflared 检测/下载校验、隧道 API/状态与 UI 面板；`test/tunnel.test.js` |
| 6 | 文档与验证 | `docs/console.md`、`docs/capabilities.md`、`CHANGELOG.md`；全量测试；真机验收（§16） |
| 7 | `docs/remote-control.md`、`docs/images/remote-control/*`、`control/ui.*`、`docs/README.md`、`README.md` | 使用说明、ego 浏览器截图（脱敏）、控制台「使用说明」入口（dialog + `docs-remote`）、文档导航更新 |

## 18. 文档、截图与控制台入口交付

### 18.1 使用说明 `docs/remote-control.md`（随实现交付）

提纲：

1. 功能概览与安全模型（连接密钥 / 动态密码、登录遮罩三模式、统一校验、fail-closed、Cookie 会话、per-process token 的关系）
2. 快速上手：配置连接密钥 → 启动执行服务 → 选择隧道方式 → 手机扫码
3. 三种公网形态：快速隧道；固定域名 · Token（Zero Trust 后台建隧道 + Public Hostname + 回源地址）；固定域名 · 本地配置（`cloudflared tunnel login/create/route dns` + `config.yml` 示例）
4. 多设备密钥管理：新增/改名/默认/禁用/删除/轮换；换 key 即时生效；分享链接的边界
5. 手机端使用：输入框登录（连接密钥 / 动态密码 / 两者）、Cookie 记忆、记住上次模式（旧 `#k=` 链接兼容）
6. 常见问题与排障：cloudflared 未装/下载失败、隧道失败日志、端口变更提示、旧书签失效（快速隧道换域名）、二维码过长、代理/网络、Cloudflare Access 叠加
7. 安全提示：分享链接即分享控制权、Token 勿外泄、Cloudflare 边缘可见明文、公网 `/healthz` 收口、建议轮换密钥

同时更新：`docs/README.md`「按目标查找」、`README.md` 文档入口、`docs/console.md` 远程控制章节、`docs/capabilities.md`、`CHANGELOG.md`。

### 18.2 截图（ego 浏览器 + 脱敏）

- 仅使用 **ego-browser** skill 截取；产物放 `docs/images/remote-control/`，在 `docs/remote-control.md` 中引用。
- **隔离演示环境**：临时 `CURSOR_BRIDGE_HOME` + 合成 `bridge.db`/会话数据；不直接从真实控制台/真实会话截图。
- **脱敏清单（逐图核对）**：
  - 用户名与主目录路径（`/Users/...`）、主机名、局域网 IP、Tailscale IP；
  - 真实域名 / 隧道 URL（用 `cursor.example.com` 等占位）；
  - 连接密钥、隧道 Token（掩码或假值）；**二维码必须由假 key 生成**（不得扫出真实 key）；
  - 会话标题、工作区路径、聊天/工具调用内容、邮箱、GitHub 用户名、模型/调用统计。
- 计划截图（5–8 张）：控制台密钥列表与默认密钥、三步主界面与二维码、快速隧道运行态、固定域名 · Token 配置、固定域名 · 本地配置、手机执行页、无密钥输入遮罩、失败/端口变更提示。

### 18.3 控制台文档入口

- 远程控制卡片右上角「使用说明」按钮 → 内置 `#remoteDocsDialog`（`<dialog>`，复用 `store-dialog` 样式）：快速上手 6 步 + 关键概念 + 安全提示。
- 弹窗底部「完整说明」→ `POST /api/open {target:'docs-remote'}` → 打开本仓库 `docs/remote-control.md`（GitHub 页面，由 `repoUrl` 派生，不接受任意 URL）。
- 同步在 `docs/README.md` 与 `README.md` 文档导航加入使用说明与技术方案链接。

## 19. 风险与限制

- **Cloudflare 边缘可见明文**（TLS 在此终止）——已与用户确认接受；Clash/代理节点只见加密隧道。
- 快速隧道：免费、无 SLA、重启换域名（旧书签/旧 origin Cookie 失效需重扫）；Cloudflare 偶发限流（429 处理见 §22）。
- 固定域名 · Token：Token 为账户级隧道凭据，等同密钥保护；端口变化需到 Cloudflare 后台同步回源地址。
- 固定域名 · 本地配置：需要用户先完成 `cloudflared tunnel login/create/route dns`；`config.yml` 由用户维护，控制台不改写，端口变化需手动同步。
- Cookie 依赖浏览器允许（隐私模式可能仅会话级）；清除站点数据/更换浏览器后需重新扫码或用 key 重新登录。
- 手填弱密钥会降低安全性（有内联强度提示）；自动生成 192-bit 为推荐路径。
- 非多用户系统：能拿到任一启用密钥的人拥有与控制台相同的会话控制权。
- 项目未实现对旧 `http://` 远程链接的兼容（该字段此前为预留，无存量）。

## 20. 快速隧道地址变化邮件通知（0.3.39）

- **分层**：`lib/mail-notify.js` 只负责「配置校验 → 正文模板 → MIME → curl 投递」；`lib/execution-tunnel.js` 只负责「何时通知」（触发、去重、冷却、重试、状态持久化）；控制台只负责配置与展示。
- **投递**：本机 `curl --config -`，配置经 stdin 传入（`url`/`user`/`login-options`/`mail-from`/`mail-rcpt`/`upload-file`），授权码不出现于 argv 与持久文件；固定 `login-options = "AUTH=LOGIN"`（QQ SMTP 对 curl 默认协商的 AUTH PLAIN 答复异常，AUTH LOGIN 在 QQ/163/Gmail 均可用）；465 用 `smtps://`，其它端口 `smtp://` + `ssl-reqd`；临时邮件文件在 `os.tmpdir()` 的私有目录（0600），发送后清理；15s 超时。主题 RFC 2047、正文 base64、CRLF 头；邮箱字段经 `bridge-settings.js` 严格校验，杜绝头注入。
- **触发**：quick 隧道 `handleOutput` 抓到新 URL 时与每轮 `reconcileOnce` 调用 `flushUrlNotify()`（fire-and-forget）；`pendingNotifyUrl` 始终是当前 `running` 状态下的 live `url`，不使用上一进程遗留的地址；固定域名 provider 不触发。
- **去重与节流**：`lastNotifiedUrl` 相同跳过；`lastNotifyAt + 10min` 冷却窗口内只记录 `pendingNotifyUrl`，窗口结束后由 reconcile 补发；失败记录 `lastNotifyError`，60s 后重试最多 3 次，新地址到达重置失败计数；配置不完整只记录错误不发送。状态字段全部写入 `execution-tunnel.json`（不含授权码）。
- **手动触发绕过冷却（0.3.41）**：10 分钟冷却只合并自动重启（崩溃退避、45s 启动超时）造成的换址；以下手动来源置 `forceNotify = true` 或写标记文件 `execution-tunnel.notify`，`flushUrlNotify` 检测到后跳过冷却立即发送（发送成功后清除 `forceNotify`）：新监管器进程启动（重启桥接控制台）、`reconcile` 中 desired `off → on`（启动/重启隧道或重新开启执行服务）、配置签名变化导致重启（方式 / 端口 / 命名隧道 Token / 配置路径等）、控制台路由调用 `requestExecutionUrlNotify(root)`（`/api/execution-tunnel/start|restart`、`/api/execution-service/start|stop|restart`）。
- **密钥**：`<config>/execution-tunnel-mail.json`（0600）仅存 `{password}`；`GET /api/execution-tunnel` 只回 `notify.passwordSet`，`POST /api/execution-tunnel/mail-password` 写入、`DELETE` 清除、`POST /api/execution-tunnel/test-mail` 做即时测试。
- **安全取舍**：邮件正文只给裸地址（不含密钥）；冷却窗口同时抑制崩溃循环导致的邮件轰炸；发送失败不改变隧道状态机。
- **启动超时兜底（0.3.40）**：快速隧道子进程启动后 `QUICK_START_TIMEOUT_MS`（45s）内仍未抓到 URL 时，`reconcileOnce` 终止该进程（`restarts+1`、`lastError` 记「快速隧道启动超时（45 秒内未分配到地址），正在自动重启」），按崩溃退避（1s→30s）重新拉起；针对真机实测中 cloudflared 通过 precheck 后卡死无输出、进程存活但 0% CPU、长期停在 `starting` 的情况；不适用于固定域名 provider（启动即有固定 URL）。

## 21. 多主机识别与主机名称（0.3.40）

- **配置**：`bridge-settings.json` 新增 `hostLabel`（trim、≤60 字符、拒绝控制字符，严格保存 / 非严格读取回退 `''`）。留空表示跟随 `os.hostname()`；每台电脑各自维护自己的设置与自定义名称。`bridge-settings.js` 导出 `validHostLabel()` 与 `hostIdentity(settings, systemHostname = os.hostname()) -> {name, system, custom}`，作为控制台、执行页与邮件唯一的主机身份来源。
- **控制台**：`overview()` 返回 `host`；前端 `renderHostIdentity()` 更新页头徽标 `#hostBadge`、`document.title`（`<主机名> · Grok Build（Cursor）· Magpie Bridge 控制台`）与「远程控制」卡片顶部「本机主机名」表单（显示系统主机名、输入框 placeholder、自定义时标注）。保存走既有 `PATCH /api/settings` 风格的 `saveExecutionTunnelField({hostLabel})`，成功后本地更新 `lastOverview.host` 并即时重绘，不等 `/api/status` 的 2 秒缓存；`hostLabelDirty` 防止状态轮询覆盖未保存输入。
- **执行页**：`GET /api/execution/state` 在完整响应与 `unchanged`（etag 命中）响应中都附带 `host`；`host` 不进入 `executionEtag` 的稳定缓存判定（unchanged 也回传 host），因此控制台改主机名后已打开的手机页面在下一轮轮询（1.2s）即可更新徽标与标题，无需刷新或重启执行服务。页面在侧栏品牌行（`#sideHostTag`）和详情顶栏（`#topHostTag`）各显示一个徽标，标题同步为 `<主机名> · 远程控制 · Grok Build（Cursor）· Magpie Bridge`。
- **邮件**：`tunnelUrlSubject()/tunnelTestSubject()` 在 `【Grok Build 桥接】` 后插入 `<主机名> · `；正文新增 `主机：<自定义名>（<系统主机名>）` 行，自定义名与系统主机名相同或未设置时只展示一次。`sendTunnelUrlNoticeMail/sendTunnelTestMail` 从 `settings.hostLabel` 取自定义名称，`systemHostname` 可注入（测试用）。通知管理器的 `notifyConfigSignature` 不包含 `hostLabel`（改名称不影响投递成败，不必解除失败暂停）。
- **测试**：`bridge-settings` 覆盖 `hostLabel` 校验与 `hostIdentity` 回退；`mail-notify` 覆盖主题/正文主机名、自定义名与系统名去重、无主机名退化；`execution` 覆盖状态 `host`（含 unchanged 与清除回退）；`execution-tunnel` 覆盖 `/api/status` 的 `overview.host` 与自定义保存/清除。

## 22. 快速隧道 HTTP 429 限流处理（0.3.46）

- **定位**：`quick tunnel provisioning failed with status 429` 是 cloudflared 向 Cloudflare 快速隧道创建接口（`api.trycloudflare.com`）申请随机域名时收到的 HTTP 429，属 Cloudflare 对网络出口 IP 的限流（共享 NAT / 代理 / VPN 出口或短时间创建过多），不是 Windows/平台适配问题；cloudflared precheck 全 PASS、同一二进制等待约 2 分钟后同一命令可成功，直接 `curl https://api.trycloudflare.com/tunnel` 同样返回 `HTTP/1.1 429` + `error code: 1015`（`Server: cloudflare`）。
- **识别**：`QUICK_RATE_LIMIT_PATTERN` 匹配 `quick tunnel provisioning failed with status 429` 与 `failed to request quick Tunnel ... 429`；快速隧道子进程输出命中（`childRateLimited` / `outputBuffer`）后退出即判定为限流，`lastError = QUICK_RATE_LIMIT_MESSAGE`（中文说明 + 固定域名建议），不再显示原始英文行。
- **退避**：独立计数 `rateLimitRetries` 与 `rateLimitDelay()`：`QUICK_RATE_LIMIT_BACKOFF_MS`（30s）起步、每次翻倍、`QUICK_RATE_LIMIT_MAX_BACKOFF_MS`（5min）封顶（30s→60s→120s→240s→300s）；普通崩溃/启动超时仍用 `backoffDelay()`（1s→30s）。两者均可通过管理器构造参数注入（测试）。
- **冷却保持**：`rateLimitedUntil` 写入 `execution-tunnel.json`；`stopWithCleanup`（控制台 off→on / 重启隧道）、配置签名变化、以及新监管器进程启动（读回 `rateLimitedUntil`）都不会绕过冷却；`reconcileOnce` 在冷却期内保持 `status='error'` + 中文 `lastError` 并输出 `retryAt`，到期后才拉起 cloudflared。拿到 URL、非 429 退出、启动超时、spawn 失败、切换到固定域名 provider、冷却过期后停机时清零计数。
- **状态与界面**：`stateSnapshot` 输出 `retryAt`（`status='error'`、无子进程且 `nextStartAt` 未到时为 ISO 时间，普通崩溃退避同样携带）与 `rateLimitedUntil`；`readExecutionTunnelStatus` 透出 `retryAt`；控制台 `renderExecutionTunnel` 按 `retryAt` 在提示后追加「约 N 秒后自动重试」（4 秒轮询刷新）。
- **测试**：`execution-tunnel` 新增 3 项：429 中文提示 + 30s→60s→120s 退避 + off→on 不绕过 + 拿址后恢复 1s 普通退避；退避翻倍与封顶（注入 1s/3s）；429 冷却跨桥接重启保持。

