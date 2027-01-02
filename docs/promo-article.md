# Grok Build（Cursor）接入任意模型：Magpie + 桥接插件（Cursor 免费 / 自定义模型 / BYOK / 远程控制 / Android App）

> 推广 / 外链文案（2027-01-02，对应 v0.3.97 / 引擎 0.2.77 / Cursor Bridge v0.2.8）。各平台发布时可按下方「平台短版」取用，请勿修改事实与免责声明。英文版见 [promo-article-en.md](promo-article-en.md)，GEO 说明见 [geo.md](geo.md)。

## 一句话

**Cursor 已更名为 Grok Build（原 Cursor）。** 用 Magpie + 这个开源桥接插件，不用买 Cursor 官方订阅、不用登录 Cursor 账号，就能在 Cursor 里用 DeepSeek、Kimi、Qwen、Claude 等你自己的模型；还能用手机扫码远程控制 Cursor 会话，配套 Android App。

- 官网 / 在线演示（远程控制无需安装直接体验）：<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/>
- 英文页：<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/en.html>
- GitHub：<https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced>
- Android App（Cursor Bridge）：<https://github.com/kingchen95272025/cursor-bridge-app>
- AI 索引：<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms.txt>

## 亮点（对应五个常见搜索）

- **Cursor 免费使用**：虚拟账号免登录 + Magpie 模型，不买订阅也能在 Cursor 里对话、写代码、调用工具；插件 MIT 开源免费。不修改或破解客户端，Cursor 官方模型仍需真实账号与订阅；模型费用取决于 Magpie 里的供应商或套餐（部分有免费额度）。
- **Cursor 自定义模型**：把 Magpie 里配置的模型与路由组接进 Cursor 模型菜单（约 15 秒同步），可改显示名、排序、隐藏与 Context / Effort / Fast 预设；Cursor CLI（`cursor-agent`）与 Grok CLI（`grok`）共用同一套模型。
- **Cursor BYOK**：自带基于 `cursor-byok-enhanced` 的本地引擎，无需单独安装 Cursor BYOK，也不要同时开启 Cursor BYOK 接管；与 cc-switch 可并存，路由与计费统一由 Magpie 负责。
- **Cursor 远程控制**：手机扫码看实时执行流、继续发消息、回答 AskQuestion、批准工具授权、管理消息队列、看工作区源代码控制与历史会话、语音对话；支持局域网 / Cloudflare 快速隧道 / 固定域名，支持 TOTP 动态密码与双因素。
- **Cursor App**：配套 Android App「Cursor Bridge」v0.2.8（独立仓库），多设备管理、Keystore 凭据、系统通知与实况通知（Android 16 Live Update）。

## 正文（通用长版）

Cursor（现名 Grok Build）好用，但模型菜单基本被官方账号、订阅和后端锁死；想用更划算的模型或自己的 API，只能绕路。Magpie 是一个开源的本地 AI Agent 枢纽，把多家供应商和套餐汇入本机网关；再装一个桥接插件「Grok Build（Cursor）· Magpie Bridge（增强版）」，就能让 Cursor 直接读取 Magpie 的模型目录。

工作原理不复杂：插件在本机起一个代理，把 Cursor 的请求转成 Magpie 网关（`127.0.0.1:3425/v1`）的 OpenAI 兼容请求，再把模型的流式回复翻译回 Cursor 协议。它不修改 Cursor 安装包、不注入代码、不复制供应商密钥；断开或卸载会还原代理设置。模型路由和计费都在 Magpie 里，带 `MAGPIE` 角标的模型走 Magpie，官方模型可以共存（默认关闭）。

用法四步：

1. 安装 Magpie，在「供应商」添加并测试你的模型，再到「Agents」为「Grok Build（Cursor）· Magpie Bridge」分配模型或路由组；
2. 在 Magpie → Plugins 添加固定版本地址：`github:kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.3.97`；
3. 完全退出并重启 Grok Build（Cursor），在模型菜单选择带 `MAGPIE` 角标的模型（控制台「连接模型」卡片也能直接连，无需重启）；
4. 需要手机远程控制时，打开控制台 `http://127.0.0.1:3580` →「远程控制」卡片 → 新增连接密钥 → 启动执行服务（默认端口 `3590`）→ 手机扫码输入密钥或动态密码；公网可选 Cloudflare 快速隧道（免账号）或固定域名隧道。

支持 macOS（Apple Silicon / Intel）、Windows 10/11、Linux；适配 Grok Build（Cursor）3.28.x ～ 3.36.4；无需 Cursor BYOK 或 Rust（复用 Magpie 自带的 Bun 运行时）。完整文档见仓库 `docs/`（安装 `docs/install.md`、远程控制 `docs/remote-control.md`、排障 `docs/faq.md`）与官网 `llms-full.txt`。

![在 Magpie 里添加供应商](https://raw.githubusercontent.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/master/docs/images/magpie-provider-add.png)
![在 Agents 里连接 Grok Build（Cursor）· Magpie Bridge](https://raw.githubusercontent.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/master/docs/images/magpie-agents.png)
![Grok Build（Cursor）桥接控制台](https://raw.githubusercontent.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/master/docs/images/console-overview.png)

**在线演示**（真实远程控制界面 + 虚构演示数据，不用安装）：
<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/app.html?scene=running&conversation=demo-nebula-running>
演示凭据：连接密钥 `nebula-demo-key-2026` · 动态密码任意 6 位数字（如 `123456`）· 恢复码 `DEMO-2026`。

## 平台短版

### V2EX / 即刻 / 朋友圈

Cursor 已经改名 Grok Build，但模型菜单还是只认官方订阅。分享一个开源方案：Magpie + 桥接插件，不用 Cursor 账号或订阅就能在 Cursor 里用 DeepSeek / Kimi / Qwen 或任意 Magpie 自定义模型；还能手机扫码远程控制 Cursor 会话、看实时执行流、批准工具授权，配套 Android App。演示不用装：<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/>（MIT 开源，不修改客户端，官方模型仍需真实账号订阅）

### 知乎 / 少数派（引导式）

标题：Cursor 免费使用 + 自定义模型：Magpie 桥接插件完整上手指南

开头先回答三个问题：Cursor 能免费用吗？能——装「Grok Build（Cursor）· Magpie Bridge」后用虚拟账号和 Magpie 里的模型即可，插件 MIT 开源，不破解客户端。怎么加自定义模型？在 Magpie → Agents 分配模型，约 15 秒同步进 Cursor 模型菜单。能手机远程控制吗？能——控制台启动远程控制服务后扫码，支持 AskQuestion、工具授权、消息队列、源代码控制与语音。正文接「通用长版」。

### 掘金 / CSDN（技术向）

标题：从 Cursor（Grok Build）协议转译到手机远程控制：Magpie 桥接插件 v0.3.97 实践

要点：本地 MITM 代理 + Cursor Connect / protobuf 协议转译；Magpie 网关 `127.0.0.1:3425/v1`；控制台 `127.0.0.1:3580`；远程控制 `3590` + 连接密钥 / TOTP / Cloudflare 隧道；多任务子代理与虚拟 / 真实账号切换；macOS / Windows / Linux 全平台。正文接「通用长版」的技术段落，配控制台与手机端截图。

## 发布注意

- 保持事实与版本一致：当前 v0.3.97（引擎 0.2.77）、Cursor Bridge v0.2.8、适配 Cursor 3.28.x ～ 3.36.4。
- 免责声明：社区增强版插件，与 Magpie 官方无关；Cursor 官方模型仍需真实账号与订阅；不要把插件描述为破解或绕过官方登录。
- 每个平台正文末尾回链官网 / 英文页 / GitHub；英文社区用 [promo-article-en.md](promo-article-en.md)。
- 发布记录与后续观察见 [docs/geo.md](geo.md)。
