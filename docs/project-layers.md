# 三个项目的关系：桥接层 · 引擎层 · App 端

> 本文对应 [README](../README.md#三个项目桥接层--引擎层--app-端) 的「三个项目」一节，说明本仓库（桥接层）、`cursor-byok-enhanced`（引擎层）与 `cursor-bridge-app`（App 端）各自的职责、边界、数据流、版本配对与发布关系。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 一句话概览

| 层 | 仓库 | 产物 | 跑在哪 | 一句话职责 |
|---|---|---|---|---|
| **桥接层** | `kingchen95272025/magpie-agent-cursor-bridge-enhanced`（本仓库） | Magpie 插件（`agent.js`）、本机控制台（`127.0.0.1:3580`）、远程控制执行服务（`control/execution-server.js`，默认 `3590`）+ 远程控制网页、安装/升级/监管器（`install.js` / `bridge.js` / `supervisor`） | 电脑本机（macOS / Windows / Linux） | 把 Magpie 模型接进 Grok Build（Cursor），并对外提供手机远程控制入口（网页 + HTTPS 隧道 + 鉴权） |
| **引擎层** | `kingchen95272025/cursor-byok-enhanced`（独立仓库、独立标签） | 原生二进制 `cursor-magpie-bridge`（Rust） | 电脑本机（由桥接层监管器拉起） | 本地协议转译与 Agent 运行核心：Grok Build 私有协议 ↔ Magpie OpenAI 兼容网关、工具循环、会话/检查点/数据库、模型目录与网络代理 |
| **App 端** | `kingchen95272025/cursor-bridge-app`（独立仓库，当前 v0.2.8） | Android APK（Mygo / Go 原生壳 + WebView） | 手机（Android 8.0+，arm64-v8a） | 一个 App 管理并连接多台电脑：设备列表/状态/凭据/默认设备，进入设备后全屏 WebView 复用桥接层的远程控制网页 |

## 总体关系图

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 电脑本机                                                                      │
│                                                                              │
│  Grok Build（Cursor / Cursor CLI / Grok CLI）                                  │
│        │  http.proxy → 127.0.0.1:58160（本机 CA MITM）                         │
│        ▼                                                                      │
│  ┌──────────────────────────── 桥接层（本仓库）────────────────────────────┐   │
│  │ Magpie 插件 agent.js + 后台监管器 bridge.js / supervisor                 │   │
│  │   ├─ 每 15s 同步 Magpie 模型目录 → effective.json                        │   │
│  │   ├─ 按 integrity.json 配对、下载、拉起引擎（cursor-magpie-bridge）       │   │
│  │   └─ 托管远程控制执行服务（:3590）与 cloudflared 隧道                     │   │
│  │ 控制台 127.0.0.1:3580（本机网页，远程控制/密钥/隧道/模型/日志/数据库管理） │   │
│  │ 远程控制执行服务 :3590（远程控制网页 + /api/execution/* + Host/Origin 鉴权）│   │
│  └───────────────┬───────────────────────────────────────┬─────────────────┘   │
│                  │ spawn / 校验摘要 / 生命周期管理          │ 只读 bridge.db  │
│                  ▼                                       │ 控制经 Agent Host│
│  ┌──────────── 引擎层（cursor-byok-enhanced）───────────┐│                 │
│  │ cursor-magpie-bridge（Rust 原生二进制）              ││                 │
│  │  · 本地 TLS 代理、Cursor Connect / protobuf 协议转译  ││                 │
│  │  · Agent 循环、工具调用编排、上下文压缩、检查点       ││                 │
│  │  · 会话/调用存储 data/bridge.db、模型目录合并         ││                 │
│  └───────────────────────┬──────────────────────────────┘│                 │
│                          │ HTTPS（OpenAI 兼容）           │                 │
└──────────────────────────┼───────────────────────────────┼─────────────────┘
                           ▼                               │
                 Magpie Gateway 127.0.0.1:3425/v1          │
                           │                               │
                           ▼                               ▼
                     模型提供商                        ┌─────────────────────────────┐
                                                     │ 手机 / 浏览器                │
                                                     │  · 浏览器直连：远程控制网页   │
                                                     │  · App 端（cursor-bridge-app）│
                                                     │    原生壳 + 全屏 WebView      │
                                                     │    HTTPS → 执行服务 :3590     │
                                                     └─────────────────────────────┘
```

## 各层职责与边界

### 1. 桥接层（本仓库，`magpie-agent-cursor-bridge-enhanced`）

**负责**

- 作为 Magpie 插件注册（`agent.js` / `package.json`），与 Magpie 的 Agents 页面、模型目录（`GET /v1/models`，15 秒同步）对接；
- 安装与版本配对：`install.js` 根据 `integrity.json` 校验插件包、下载并校验对应平台的原生引擎资产（`engineVersion` / 平台 SHA-256 / `engineAssets`），落盘到 `releases/<版本>/`；
- 后台监管器（`bridge.js` / supervisor）：启停引擎、代理设置备份与恢复（`settings-journal.json`）、崩溃退避、数据库清理、状态与日志；
- 本机控制台（`127.0.0.1:3580`）：启停/自检、模型管理、远程控制密钥与隧道、日志诊断、数据库清理、在线演示入口；
- 远程控制：执行服务 `control/execution-server.js`（默认 `0.0.0.0:3590`）托管远程控制网页（`control/execution.html` / `execution-ui.js` / `execution.css`）与 `/api/execution/*` 接口，读 `bridge.db` 展示会话、经本机 Cursor Agent Host 下发控制动作，负责 Host/Origin 校验、连接密钥 / TOTP / 会话 Cookie 鉴权、SSE、附件上传与文档/语音等页面能力；cloudflared 隧道托管（快速隧道 / 固定域名 / 外部入口）；
- 为 App 端提供网页壳模式（`?shell=1` + `window.__bridgeShellBack()`，0.3.80 起；侧栏「返回设备列表」入口的 `window.__bridgeShellOpenDeviceList()` 钩子，0.3.84 起）、通知 feed（`pending`/`events`，0.3.83 起；实况通知 `active` 快照，0.3.85 起）与网页端全部 UI/功能。

**不负责**

- 协议转译、Agent 循环、会话/检查点存储（由引擎层完成）；
- 模型路由与计费（由 Magpie 完成）；
- 手机端原生设备管理/Keystore（由 App 端完成）。

### 2. 引擎层（`cursor-byok-enhanced`）

**负责**

- `cursor-magpie-bridge` 原生二进制（Rust）：本机 TLS 代理（独立 CA）、Grok Build / Cursor Connect 与 protobuf 协议解析/转译、Agent 运行循环与工具调用编排、上下文压缩、检查点、`bridge.db` 存储与迁移、模型目录合成（`effective.json`）、网络代理与官方模型转发；
- 引擎测试、迁移与性能基线（`cargo test`，见 [test-blueprint.md](test-blueprint.md)）；
- 由 `cursor-byok-enhanced` 维护源码与引擎标签（如 `engine-0.2.76`）；桥接仓库的 `scripts/build-native*.sh` / `scripts/upload-engine-assets.sh` 按 `integrity.json` 配对构建并上传为桥接层的 GitHub Release 资产，用户侧 `install.js` 只下载与校验二进制，不直接面向用户发版。

**不负责**

- 不直接与手机、浏览器或远程控制网页交互；远程控制页面的读库/控制走桥接层的执行服务；
- 不做 Magpie 插件注册、控制台 UI、隧道与 App 壳。

### 3. App 端（`cursor-bridge-app`，Cursor Bridge v0.2.8）

**负责**

- Android 原生壳（Mygo / Go）：多设备 profile（名称、HTTPS 地址、认证方式、默认设备）、添加/编辑/删除设备、扫码或手填地址、`/healthz` + `Auth` + `Overview` 验证、设备列表与前台状态监控（在线 / 离线 / 需验证 / 限流 / 运行中 / 等待输入）；
- 凭据安全：连接密钥与会话 Cookie 存 Android Keystore（`mygo.Secrets`），不落明文、不写日志；
- 设备页宿主：根窗口内全屏嵌入式 WebView 加载 `base_url/?shell=1`，`PreloadScript` 预置会话 Cookie（免二次登录）、中和重复安全区、宿主覆盖样式（底部输入卡片等）、注入侧栏「返回设备列表」钩子 `window.__bridgeShellOpenDeviceList()`（0.2.4 起，导航到同源哨兵 `/__bridge_shell__/device-list`，`OnWillNavigate` 拦截后关闭设备页）；`SetPermissionHandler` 仅对本机 origin 放行麦克风/相机；返回键经 `window.__bridgeShellBack()`（新版）或 `history.state`（旧版降级）逐层处理，首页回设备列表；
- 复用网页全部会话能力：实时执行流、发消息、停止、AskQuestion、工具授权、队列、工作区源代码控制、历史会话、语音输入、图片/文件上传等。

**不负责 / 不接触**

- App 不直接连接 Magpie 网关或引擎层，也不读取 `bridge.db`；所有数据与操作只通过桥接层执行服务的 HTTPS 接口与远程控制网页完成；
- 不保存 Magpie 密钥、引擎配置或隧道 Token（这些只存在电脑本机）；
- 对桥接层的依赖：v0.2.8 推荐配合桥接层 **≥ 0.3.96**（Bot 模式 4 类通知与 Bot 管理入口需要 0.3.96+ 的 Bot 通知 feed、页面与 Bot 路由；实况通知需要 0.3.85+ 的通知 feed `active` 字段；侧栏「返回设备列表」入口需要 0.3.84+ 的页面与新 App 钩子配合；系统通知 feed 接口 `GET /api/execution/notifications` 需要 ≥ 0.3.83）；仅返回体验需要 ≥ 0.3.80（`?shell=1` 与 `__bridgeShellBack`）；未升级的旧版服务端自动降级（无系统通知 / 实况通知 / Bot 通知开关静默并提示升级；侧栏无返回入口；首页返回先触发网页首页守卫打开侧栏，再按一次回设备列表）且不报错。

## 版本配对与发布关系

| 维度 | 桥接层 | 引擎层 | App 端 |
|---|---|---|---|
| 版本节奏 | 独立发版 `v0.3.x`（当前 `v0.3.96`） | 独立标签 `engine-0.2.x`（当前 `0.2.76`） | 独立发版 `v0.2.x`（当前 `v0.2.8`） |
| 配对方式 | `integrity.json`：`version` + `engineVersion` + 引擎各平台资产名/摘要 | 由桥接层按标签固定源码构建、作为桥接层 Release 资产分发 | App 的 `mygo.json` 版本 + 对桥接层页面的 `?shell=1` 参数兼容 |
| 升级方式 | Magpie → Plugins（`github:...#v0.3.96`）或本机源码安装 | 随桥接层发版自动下载/校验/切换，用户无需单独安装 | GitHub Release 下载 APK（当前使用 debug key 签名，正式分发前配置自有 keystore） |
| 兼容承诺 | 网页端 / PWA / 旧版 App 默认行为不变；不带 `shell=1` 行为与之前完全一致 | 协议/字段保持向后兼容，引擎版本随桥接层锁定 | 旧版桥接（无 `shell=1`）自动降级，不阻塞使用 |

## 关键数据与凭据边界

- **电脑本机**（`~/.config/magpie-cursor-bridge/`、`~/.local/share/magpie-cursor-bridge/`）：`connection.json`（Magpie 网关配置）、`effective.json`（模型目录）、`bridge-settings.json`（控制台设置与连接密钥）、`execution-totp.json`（动态密码绑定）、`execution-tunnel.token`（隧道 Token，0600）、`data/bridge.db`（会话/调用/检查点，敏感数据）、`releases/<版本>/`（当前激活版本与引擎二进制）；
- **手机端**：只保存所选电脑的地址、认证方式与连接密钥/Cookie（Android Keystore）；不保存 Magpie 密钥、模型配置、隧道 Token 或 `bridge.db` 内容；
- **链路**：手机 →（HTTPS，Cloudflare 边缘终止 TLS 或固定域名/自建反代）→ 桥接层执行服务（Host/Origin 校验 → 连接密钥/TOTP/Cookie → 页面令牌）→ 只读 `bridge.db` 与 Cursor Agent Host；App 的 WebView 与浏览器访问的是同一套 `api/execution/*` 与网页资源。

## 开发与联调

- 只改桥接层网页/接口：运行 `npm test`（重点 `test/execution.test.js`）并用 `node control/execution-server.js` 起本机服务自测；在线演示站（`demo/`）为静态 Mock，不连接真实服务。
- 改引擎层：在 `cursor-byok-enhanced` 内构建/测试，按 [development.md](development.md) 的「发布引擎资产」流程在桥接层发版时配对；
- 调 App：在手机添加电脑本机启动的远程控制地址（Release 仅接受 HTTPS；公网可用控制台里的快速隧道/固定域名），App 端文档见 [cursor-bridge-app](https://github.com/kingchen95272025/cursor-bridge-app)（`docs/design.md` 记录设计、真机验证与完成情况，`docs/testing.md` 为真机验收清单）。
