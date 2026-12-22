# Grok Build（Cursor）· Magpie Bridge 插件使用教程

> 适用版本：`0.2.98`。本文控制台截图来自真实实例；本地路径、PID、模型名与部分列表已脱敏或替换为示例数据。

---

## 目录

1. [Magpie 是什么](#一magpie-是什么)
2. [先把供应商维护好](#二先把供应商维护好)
3. [安装前准备](#三安装前准备)
4. [安装插件](#四安装插件)
5. [控制台总览](#五控制台总览)
6. [可编辑参数](#六可编辑参数)
7. [模型显示名、顺序与隐藏](#七模型显示名顺序与隐藏)
8. [数据库管理](#八数据库管理)
9. [日志、自检与诊断包](#九日志自检与诊断包)
10. [更新与升级](#十更新与升级)
11. [常见问题](#十一常见问题)
12. [卸载与还原](#十二卸载与还原)

---

## 一、Magpie 是什么

Magpie 是本机的**模型网关与路由层**：它把不同供应商的模型统一成一套本地接口，再交给 Grok Build、Claude Code 等 Agent 使用。

```text
供应商（OpenAI / Anthropic / DeepSeek / …）
        │  API Key、Base URL、模型列表
        ▼
     Magpie
   ├─ 模型目录
   ├─ 路由组（多个模型合成 group/<id>，可排序 / 轮询 / 备用）
   └─ 本地网关 127.0.0.1:3425/v1（OpenAI 兼容）
        │
        ▼
Agent（Grok Build（Cursor）· Magpie Bridge 等）
        │
        ▼
Grok Build
```

对本插件来说，Magpie 是**上游**：Grok Build Bridge 不保存任何供应商 Key，只使用 Magpie 分配给 Agent 的网关地址与 Key；模型路由、计费、配额与供应商配置都在 Magpie 中完成。

### 1.1 核心概念

| 概念 | 含义 | 在本插件中的对应 |
|---|---|---|
| **供应商 Provider** | 一个模型厂商及其 API Key / Base URL / 模型列表 | 上游；Bridge 不直接接触供应商 Key |
| **模型 Model** | 供应商提供的具体模型，标识为 `provider/model` | Grok Build 菜单里的每个模型；Bridge 的模型目录同步自 Magpie |
| **路由组 Routing group** | 把多个模型合成一个 `group/<id>`，按策略选择或备用 | 在 Grok Build 里表现为一个模型；选择它就是选择整个组 |
| **Agent** | 使用 Magpie 的应用，例如 Grok Build Bridge、Claude Code | 在 Magpie → Agents 中连接本插件 |
| **网关 Gateway** | Magpie 的本机 OpenAI 兼容接口，通常是 `127.0.0.1:3425/v1` | Bridge 的 `connection.json` 指向它；所有对话请求都发往这里 |
| **可见模型 Visible** | Magpie 允许某个 Agent 看到的模型范围 | 与 Bridge 的「菜单勾选」是两层控制，见 2.5 |

### 1.2 推荐的基础使用顺序

1. 在 Magpie 添加至少一个供应商，填入 Key；
2. 测试供应商，确认模型列表可用；
3. 在 Magpie 选择/整理要用的模型，必要时给模型起显示名；
4. 如果有多家供应商或多个模型，建议创建一个路由组；
5. 在 Magpie → Agents 中选择 **Grok Build（Cursor）· Magpie Bridge** 和模型/路由组；
6. 再安装、启动本插件，重启 Grok Build。

---

## 二、先把供应商维护好

> 这一节是使用本插件的前提。供应商没配好，Bridge 即使显示「已连接」，模型请求也会失败。

### 2.1 第一次添加供应商

在 **Magpie → 供应商** 页面：

1. 点「添加供应商」；
2. 选择内置预设（OpenAI、Anthropic、DeepSeek、Qwen、Kimi 等），填入 API Key；
3. 或选择「自定义」，填写 Base URL、Key 与模型 ID；
4. 保存后点「测试」，确认返回正常；
5. 确认模型列表中至少有一个可用模型。

![Magpie 添加供应商](images/magpie-provider-add.png)

对应的 CLI 方式（可选）：

```sh
magpie presets                                  # 查看内置供应商预设
magpie provider add <preset> <你的 Key>          # 按预设添加
magpie provider add <name> base_url=... key=... models=...   # 自定义
magpie providers                                # 查看已有供应商、模型与使用者
magpie provider test <id>                       # 测试供应商
```

> Provider Key 只保存在本机 Magpie 配置中，不会写入本插件或 Grok Build 的设置文件。请勿把 Key 填到 `bridge-settings.json`。

### 2.2 供应商日常维护

| 场景 | 做法 | 对 Bridge 的影响 |
|---|---|---|
| 更换 API Key | Magpie → 供应商 → 编辑 → 更新 Key → 测试 | 无需重装 Bridge；下一轮目录同步后继续可用 |
| 新增模型 | 在供应商的模型列表中添加模型 ID | 15 秒内同步到 Bridge；Grok Build 菜单出现新模型 |
| 删除模型 | 从供应商或 Magpie 模型列表中移除 | 目录同步后 Grok Build 菜单消失；若正在使用会被校验拒绝 |
| 供应商额度耗尽 | 更换 Key、切换供应商，或配置路由组备用模型 | 选择路由组时自动切换；单模型会直接报错 |
| 多账号 | 在 Magpie 中为同一供应商添加多个账号 | 可在路由组/策略中分配 |
| 临时停用 | 在 Magpie 中禁用或移除供应商 | 依赖它的模型从目录中消失 |

CLI 辅助：

```sh
magpie provider key <id>       # 查看/更新 Key（按命令提示）
magpie provider models <id>    # 查看模型列表
magpie provider fallback <id> <provider/model>…   # 配置备用模型
magpie accounts                # 查看各订阅/账号的额度与重置时间
```

### 2.3 模型标识与显示名

- Magpie 中模型的真实标识是 `provider/model`，例如 `openai/gpt-4.1`、`deepseek/deepseek-chat`；
- 路由组的标识是 `group/<id>`，例如 `group/opus`；
- **模型 ID 决定路由与计费，不能随意改**；想改 Grok Build 菜单里的名字，请在 Bridge 的「模型显示名」中设置（见第七节）；
- 也可以先在 Magpie 中给模型设置全局显示名：

```sh
magpie model name <provider/model> "<显示名>"
magpie model name <provider/model> --reset
```

### 2.4 路由组（多模型时推荐）

当你有多个供应商或多个同类模型时，建议创建一个路由组：

1. Magpie → **路由组** → 新建；
2. 添加成员模型（可以是不同供应商）；
3. 选择路由策略：按顺序、轮询、按用量、按配额、最快、最便宜、权重、备用等；
4. 选择会话粘性（session / turn / auto / off）；
5. 保存后，在 Agents 中把 Grok Build（Cursor）· Magpie Bridge 连接到 `group/<id>`。

CLI 示例：

```sh
magpie groups
magpie group add fast models=provider/a,provider/b routing=order stays=session
magpie group <id>
```

Bridge 会把 `group/<id>` 当作一个普通模型同步到 Grok Build 菜单；显示名、顺序与隐藏仍由 Bridge 控制。

### 2.5 两层模型可见性

模型「看不到」通常有两层原因，按顺序检查：

| 层 | 位置 | 作用 |
|---|---|---|
| **Magpie 可见性** | Magpie → Agent（Grok Build（Cursor）· Magpie Bridge）的可见模型 / `magpie visible` | 决定这个 Agent 能拿到哪些模型；不在范围内的模型 Bridge 根本收不到 |
| **Bridge 菜单显示** | 控制台 → 模型显示名 → 「菜单」勾选 | 决定 Grok Build 菜单里显示哪些模型；隐藏只影响展示，不改变路由 |

排查顺序：先在 Magpie 确认模型/路由组已分配给 Grok Build（Cursor）· Magpie Bridge，再检查 Bridge 的菜单勾选与搜索条件。

### 2.6 网关与运行状态

- Magpie 必须保持运行（主窗口、菜单栏或 `magpie web` 均可）；
- 网关地址通常为 `127.0.0.1:3425/v1`，可在 Magpie 左下角或设置中查看；
- Bridge 的 `connection.json` 保存网关地址与 Agent Key；控制台的「代理端口 / 后端端口」显示当前链路；
- Magpie 短暂不可达时，Bridge 保留正在运行的引擎并持续重试（状态仍为「运行中」，`status.json` 附带网关告警）；只有没有引擎在跑且持续不可达超过容错时间（默认 60 秒）才停止并交回 Grok Build 自带后端；
- 控制台「日志与诊断 → 运行自检」会检查 Magpie 网关、模型目录与当前模型。

### 2.7 供应商故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| `HTTP 401` / `unauthorized` | Key 无效、过期或复制不全 | 在 Magpie → 供应商更新 Key 并「测试」 |
| `HTTP 429` / 额度不足 | 配额耗尽、并发过高 | 更换 Key/账号，或使用路由组与备用模型 |
| 模型不在目录 | 模型 ID 拼写错误、供应商未启用该模型 | 在 Magpie 检查供应商模型列表，重新同步 |
| 连接超时 / TLS 错误 | Base URL 不可达、代理冲突、证书问题 | 在 Magpie 测试供应商；确认本机网络与代理设置 |
| Bridge 显示「网关不可用」 | Magpie 未运行或网关端口变化 | 启动 Magpie；在 Agents 中重新连接模型 |
| Grok Build 菜单没有新模型 | 两层可见性之一未放开 | 先查 Magpie Agent 可见范围，再查 Bridge 菜单勾选 |

---

## 三、安装前准备

| 项目 | 要求 |
|---|---|
| Grok Build（Cursor） | 3.28.x ～ 3.33.30 为已实测范围（3.33.30 已验证）；更高版本控制台会标记「未验证」 |
| Magpie | 已安装并正在运行；首次安装时可以先不配置供应商模型，桥接会以待机「等待模型」启动 |
| 平台 | macOS（Apple Silicon / Intel）、Windows x64、Linux x64 / arm64 |
| 权限 | macOS 首次信任证书需系统授权；Windows 首次信任证书需一次管理员确认；Linux 无需 root |

不需要安装 Cursor BYOK、Rust 或 Node；插件运行在 Magpie 自带的 Bun 上。

---

## 四、安装插件

### 4.1 从 Magpie 插件页安装

在 **Magpie → Plugins** 添加快捷安装地址（固定版本）：

```text
github:<owner>/magpie-agent-cursor-bridge-enhanced#v0.2.98
```

完整地址见 README 顶部的安装地址，把末尾 tag 换成目标版本即可。

安装后插件宿主会自动执行初始化并启动后台服务，无需手动点「启动」；若需手动重试，可在对应插件目录执行：

```sh
bash "$HOME/.config/magpie/plugins/node_modules/magpie-agent-cursor-bridge/setup.command"
```

Windows 若需手动重试，可打开 **Grok Build（Cursor）· Magpie Bridge** 行菜单 →「桥接控制台」，点「启动」或按提示重试。

### 4.2 本机源码安装

```sh
cd <项目目录>
bash setup.command
```

初始化会完成：版本与 SHA-256 校验、按当前平台下载原生引擎（首次约 11.6–14.6 MB 的 gzip 压缩资产，解压后约 33.7–44.0 MB，来自 GitHub Release 资产）、生成本机 CA 并信任、stage 运行目录、注册 Magpie 插件、启动后台服务。下载失败会保留 `.part` 断点并自动续传重试（最多 3 次）；也可把 Release 的 `.gz` 资产或解压后的可执行文件放到 `CURSOR_BRIDGE_ENGINE_ASSET_DIR` 指定目录后重跑 setup，或在控制台「版本与环境」中点击「手动导入引擎」选择文件（校验 SHA-256 后写入缓存并继续初始化）。之后在 **Magpie → Agents** 选择 **Grok Build（Cursor）· Magpie Bridge** 和一个模型，重启 Grok Build 即可。

> 升级/初始化在独立的分离进程中执行，不受控制台请求超时或 Magpie 插件宿主重载影响；下载校验完成前旧后台继续运行。控制台会分别显示插件包、已安装后台与引擎版本，升级未完成时给出恢复步骤与安装日志。

> 未配置供应商模型或未选择模型时，原生引擎仍会启动并挂好代理，控制台显示「等待模型」；之后在 Magpie 配置并连接模型即可自动同步，不是故障。

### 4.3 在 Magpie 连接模型

![Magpie Agents 页面中的 Grok Build（Cursor）· Magpie Bridge](images/magpie-agents.png)

1. 打开 **Magpie → Agents**；
2. 找到 **Grok Build（Cursor）· Magpie Bridge** 一行；
3. 在右侧下拉框选择模型或路由组（如 `group/<id>`），打开行尾开关；
4. 点「详情」可以展开模型列表、上下文窗口与连接文件；
5. 首次连接后重启 Grok Build，让代理设置与模型菜单生效。

---

## 五、控制台总览

### 5.1 入口在哪里

Bridge 控制台的入口有三个位置，打开的是同一个本机页面 `http://127.0.0.1:3580`：

1. **Magpie 左侧栏 → 插件 → Grok Build（Cursor）桥接控制台**（下图红框）；
2. **Magpie → Agents → Grok Build（Cursor）· Magpie Bridge 行菜单**中的「桥接控制台」；
3. 插件页「已安装」中的 `magpie-agent-cursor-bridge-enhanced`，其说明写明会「为侧栏添加一个页面」并「在 Agent 的菜单中添加菜单项」。

![左侧栏的 Grok Build（Cursor）桥接控制台入口](images/magpie-sidebar-console.png)

![已安装插件行](images/magpie-installed-bridge.png)

### 5.2 总览

打开 **Magpie → Grok Build（Cursor）· Magpie Bridge → 桥接控制台**，或直接访问 `http://127.0.0.1:3580`。

![控制台总览](images/console-overview.png)

| 区域 | 说明 |
|---|---|
| 顶部按钮 | **启动 / 停止 / 状态 / 重启** 调用与命令行相同的安装入口；**停止** 会停止后台并还原 Grok Build 代理，不卸载服务、不删除数据；升级未完成时出现**手动导入引擎**；**端口设置** 在页内弹窗显示当前控制端口，并说明到 Magpie 的插件选项或插件页端口设置卡片中修改 `controlPort` |
| 右上角 | **刷新状态** 重新读取运行信息；**检查更新** 读取 GitHub 最新版本；**刷新页面** 获取新的控制口令；**GitHub** 通过本机默认浏览器打开项目仓库 |
| 状态卡片 | 插件包版本、已安装后台版本（含「升级未完成」标注与运行中版本）、引擎版本（已安装 → 目标）、Grok Build 版本与兼容提示、运行模式、模型目录模式、数据库大小、自动清理结果、后台监视器 / 引擎 PID、代理与后端端口、当前模型；运行中下载显示百分比与已下载体积 |
| 可编辑参数 | 折叠卡片，默认收起；标题右侧显示当前运行模式。展开后为运行模式、子代理模式、请求协议选择、同步间隔、断线容错、日志上限、调用日志 / 历史会话保留天数、接管 Orca、显示 Grok Build 官方模型 |
| 折叠卡片 | 模型显示名、数据库管理、日志与诊断；右侧文字与箭头对齐，展开后加载数据 |

> 控制台只监听 `127.0.0.1`，每次启动生成随机口令；插件重载或升级后若提示「控制口令无效」，点「刷新页面」即可。

### 5.3 独立 Agents Window 的 Remote-SSH

控制台「Remote-SSH（独立 Agents Window）」卡片用于把独立 Agents Window 的 SSH 会话模型请求转回本机桥接（issue #35）：

- 卡片会列出 `~/.ssh/config`（含 `Include`）和 Agents Window 历史中用过的 SSH 主机；默认全部关闭，逐个点「启用」。
- 启用后后台为该主机启动 `ssh -N -R` 反向隧道（默认远端 `127.0.0.1:18672` → 本机桥接代理端口，可修改远端端口），并同步远端 `~/.magpie-cursor-bridge/ca.crt` 与 bash 登录 profile 的带标记代理环境；状态行会显示隧道 PID 与远端同步结果。
- **首次启用或修改后，请完全退出并重开 Agents Window（或断开重连远程主机）**，再在 SSH 会话中选择带 `MAGPIE` 角标的模型使用。
- 需要本机可无交互 SSH 登录远端（密钥/agent）；密码或 2FA 主机请按 [独立 Agents Window 的 Remote-SSH 本机路由](integrations.md#独立-agents-window-的-remote-ssh-本机路由) 的手动方案配置。
- 停用主机或卸载桥接时会尝试移除远端标记块与 CA；若远端暂时不可达，控制台/卸载输出会提示手工清理方法。

---

## 六、可编辑参数

卡片默认收起，点击标题或右侧箭头展开；收起时标题右侧显示当前运行模式（如「默认模式 · 展开编辑」）。

| 参数 | 默认值 | 生效方式 |
|---|---:|---|
| 运行模式 | 默认模式 | 切换会重启引擎；轻量模式使用单连接内存 SQLite，不写 `bridge.db`，同时不写 `timeline.json`，并关闭调用明细与 Cursor trace（`llm_calls` 仅保留每次模型调用 start/usage/finish 最小记录）；正常转发零日志，仅 error 级日志写入 `engine.log` |
| 子代理模式 | 异步后台 | 切换会重启引擎；同步阻塞会强制 `run_in_background=false` |
| 请求协议选择 | 自动 | 自动跟随 Grok Build 默认协议（H2 协商失败会回退 HTTP/1.1）；可显式选择 HTTP/1.1（SSE，兜底）、HTTP/1.0（轮询）、HTTP/2。切换动态生效，无需重启：扩展宿主热切换传输，桥接自动重载 `grok-agents` daemon（约 2–4 秒），引擎不重启；在 Grok Build 设置中切换 HTTP Compatibility Mode 也会被自动采纳并回写到此处 |
| 显示 Grok Build 官方模型 | 关闭 | 切换会重启引擎；开启后菜单同时显示官方模型与带 `MAGPIE` 角标的 Magpie 模型，官方模型按 Grok Build 订阅计费，Auto 随官方目录恢复；关闭只显示 Magpie 模型 |
| 模型目录同步间隔 | 15 秒 | 下一轮循环生效 |
| 网关断线容错 | 60 秒 | 下一轮循环生效；短暂断线不会立刻切断代理 |
| 引擎日志上限 | 4 MiB | 下次后台启动生效 |
| 调用日志保留 | 7 天 | 由独立子进程后台分批清理，不占用主循环、不中断对话；`0` 表示不自动清理 |
| 历史会话保留 | 0（关闭） | 同上；开启后按天清理历史会话，blob 内容保留 |
| Auto-Review 分类器 | Cursor 官方分类器 | 对应控制台「Auto-Review」卡片；保存后重启引擎。官方模式用当前 Cursor 账号调用官方 `ClassifyAgentAutoReview`（按 Cursor 规则计费，失败按 fail-closed 转手动审批）；选择「Magpie 模型」时由引擎在本地用所选模型分类，并本地响应 `/aiserver.v1.AiService/ClassifyAgentAutoReview`（供 managed-local / 私有推理客户端直连）。官方 / Magpie 分类超时默认 15 秒（可设 5–120 秒，如 30 秒）；「瞬时失败重试一次」默认开启（超时 / 网络错误 / 5xx/429 / 空响应只重发一次分类请求，不重放会话、不重复执行工具，401/403 与明确结论不重试）；「备用审核」默认关闭，开启后仅在官方分类器无结论失败时用所选备用 Magpie 模型复核，官方明确放行 / 拒绝不会覆盖，备用失败仍转手动审批。失败转手动审批时审批卡片会写明分类来源、失败类型与耗时。会话恢复（Resume）重放同一 pending 工具调用时复用上次审批决定，不再重复调用分类器；「普通手动审批兼容（实验）」默认关闭，开启后分类失败转手动审批时不写 `smart_mode_approval`（按普通手动审批卡片下发），仅用于排查客户端审批按钮不显示的问题 |

保存后，设置写入 `~/.config/magpie-cursor-bridge/bridge-settings.json`。控制台的「可编辑参数」和「模型显示名」两个表单只提交各自字段，服务端会与现有配置合并，不会互相清空。

---

## 七、模型显示名、顺序与隐藏

展开「模型显示名」卡片：

![模型显示名与排序](images/console-models.png)

- **显示名**：留空使用 Magpie 原名；只改 Grok Build 菜单标签，不改变模型 ID、路由与计费。
- **菜单勾选**：取消勾选后该模型从 Grok Build 菜单隐藏；**当前选中的模型即使隐藏也始终保留**，避免路由失效。
- **拖动排序**：拖动行首 `⋮⋮` 调整 Grok Build 菜单顺序。
- **搜索**：按模型 ID 或名称过滤。
- **测试**：向 Magpie 网关发送一条极短请求，按钮显示延迟，失败时给出错误。
- **保存**：行内「保存」只更新该行名称；名称、顺序与隐藏项由底部「保存全部」一起提交。

保存后约 2–4 秒写入引擎目录，无需重启引擎；重新打开 Grok Build 模型菜单即可看到。

---

## 八、数据库管理

展开「数据库管理」卡片：

![数据库管理](images/console-database.png)

- 按「会话与消息 / 检查点 / 运行与工具调用 / 请求调用日志 / 内容存储 / 配置」分类展示行数与内容体积。
- 「精确统计」会扫描全部 blob 正文，耗时更长；快速统计不读取 blob 正文。
- 「最近会话」「近 7 天消息增长」帮助判断数据分布。
- **清理调用日志**：删除模型调用与 Grok Build 请求追踪。
- **清理历史会话**：删除指定天数前未更新的会话、消息、检查点与运行记录；blob 内容保留。
- **压缩**：只执行 VACUUM，回收空闲页。
- **清空全部运行数据**：删除全部会话与调用数据，保留模型配置与服务设置；需输入「清空全部」确认。

清理默认会先暂停桥接，完成后自动重启；勾选「清理前备份数据库」时会用 `VACUUM INTO` 生成快照到 `data/backups`，保留最近 3 份。清理后执行 `PRAGMA quick_check` 并显示结果。自动保留策略只做在线分批删除、不执行 VACUUM，需要立即回收磁盘空间时仍使用本卡片的手动清理。

大库清理（备份 + 分批删除 + VACUUM）可持续数分钟，任务在独立后台进程中执行：确认后立即受理，弹窗与顶部状态会显示当前阶段（备份 / 删除 / 压缩 / 重启）和已耗时。清理期间可以刷新页面、切换标签或重启 Magpie，任务不会中断；重新打开控制台会继续显示进度或最终结果，完成后自动刷新数据库统计。若清理进程被系统强制结束，控制台会标记中断并解除锁定，可按需重新发起。

---

## 九、日志、自检与诊断包

展开「日志与诊断」卡片：

![日志与诊断](images/console-diagnostics.png)

### 9.1 日志尾部

- 选择 `engine.log` / `supervisor.log` / `supervisor-error.log`，读取最近 100–1000 行。
- 控制台会自动按证书、端口、网关、协议、连接停滞、启动超时、代理改动归类并给出建议。
- 日志内容在返回前统一脱敏（`Authorization`、`sk-`、JSON/键值形式的 key/token/secret/password）。

### 9.2 分层自检

点「运行自检」会依次检查：

1. 插件版本（`installation.json`）
2. Magpie 连接（模型、密钥、网关）
3. 后台监视器与原生引擎 PID
4. 代理端口 TCP 可达
5. 经本地代理到 `api2.cursor.sh` 的 TLS / MITM 证书链路
6. Magpie 网关模型目录与当前模型
7. 可选的一条极短模型请求（默认勾选，可能计费）

结果以检查表显示失败层与耗时。自检覆盖到模型层；Grok Build `BidiAppend/RunSSE` 的完整原生往返仍由构建侧的 `magpie_smoke` 示例覆盖。

### 9.3 诊断包

点「导出诊断包」会把状态、设置、版本、平台、保留结果与脱敏日志写入：

```text
~/.config/magpie-cursor-bridge/data/diagnostics/diagnostics-<时间>.json
```

返回文件路径；不会包含 Magpie 网关密钥。诊断包同时包含：

- `timeline`：桥接状态切换（连接 / 待机 / 暂停 / 错误 / 停止，含引擎 PID、代理端口）、信号与协议采纳、Remote-SSH 隧道起停 / 同步失败等有界事件列表（最近 200 条，0600 权限，来自桥接根目录 `timeline.json`）；
- `associations`：从引擎日志脱敏尾部提取的最近请求摘要（`request_id`、`conversation_id`、`model_id`、路由、`action`、运行 `outcome`、`routeTimeouts` 与 `tool_call_id`），便于按会话/轮次对齐客户端日志；只含标识与结果，不含消息内容；
- `remoteSsh`：Remote-SSH 隧道与远端同步状态快照。

---

## 十、更新与升级

点顶部「检查更新」：

- 读取 GitHub latest Release，与当前 `installation.json` 版本比较；结果缓存 10 分钟。
- **干净源码安装**（源码 checkout 无未提交改动、`origin` 指向本项目）：显示「升级并重启」，执行 `git fetch --tags` → `git merge --ff-only <tag>` → `setup.command`。
- **Magpie 托管安装或源码有改动**：显示手动升级命令，不自动改写源码。
- 升级完成后建议刷新页面或重启 Magpie，以加载新的控制台代码。

---

## 十一、常见问题

| 现象 | 处理 |
|---|---|
| 控制台提示「控制口令无效」 | 插件重载 / 升级后旧页面令牌过期；点「刷新页面」重新获取 |
| 点了「停止」后 Grok Build 还能用吗 | 会还原 Grok Build 代理，Grok Build 回到原官方路径；再次点「启动」恢复桥接。停止不是卸载 |
| 安装或升级后是否要手动点「启动」 | 不需要：插件宿主会自动初始化并启动后台；自动初始化失败时控制台会显示原因，可点「启动」重试 |
| 原生引擎「等待模型」 | 尚未配置供应商模型或尚未在 Magpie → Agents 选择模型；引擎已待机就绪，配置并连接模型后会自动同步，不是故障 |
| 切回官方模型 / 混用模型继续对话报 `System message content must be a string, got array` | 旧版引擎写入的 checkpoint system 消息为数组，官方模型校验失败 | 升级 0.2.90 后在受影响会话先用任一 Magpie 模型发送一轮（如「继续」）刷新 checkpoint，再切回官方模型；新会话直接可用 |
| 停止桥接后官方模型仍反复重连 | 0.2.90 及以前强杀 supervisor 时 `agent-env` 残留，`agents-window` 钩子继续注入旧代理端口 | 升级 0.2.91；临时删除 `agent-env` 后完全退出并重新打开 Grok Build |
| 重启桥接/引擎或断线后，旧窗口的旧会话一直停在「Planning next moves」 | 旧会话续接的 `RunSSE`/`RunPoll` 使用旧 `request_id`，引擎重启后路由不存在；0.2.40 及以前的引擎会无限等待 | 升级 0.2.92（引擎 0.2.41）：20 秒后返回 `not_found` 结束帧，客户端结束该轮后可重新发送；控制台会提示「路由等待超时」，诊断包 `timeline` 可核对重启时间 |
| 开启「显示 Grok Build 官方模型」后，启动桥接时选中的官方模型回到 Auto、手动关闭的官方模型又出现 | 官方目录上游暂时失败时，旧引擎回退「仅本地目录」的 200 响应；客户端会删除目录中缺失模型的禁用偏好（`modelOverrideDisabled`）并把选中的模型回退为 Auto；Magpie 显示名与官方同名时菜单会出现两个同名项 | 升级 0.2.93（引擎 0.2.42）：缓存最近一次成功的官方目录，上游失败/5xx/429 时合并缓存而非返回纯本地目录（401/403 不读缓存）；控制台「模型显示名」提示自定义显示名避免与官方同名；已丢失的禁用偏好需在目录恢复后重新关闭一次 |
| Magpie 切换浅色/深色后已打开的内嵌控制台仍停在旧配色 | 0.2.93 及以前控制台只在首次跳转时读取一次 URL 里的 `theme`/`tokens`，不监听宿主后续的主题变化，刷新页面也会沿用旧参数 | 升级 0.2.94：控制台实时跟随 Magpie 宿主推送的主题与配色，加载和刷新时主动查询宿主当前主题；双向切换即时生效，无需刷新或重启桥接 |
| Auto-Review 超时转手动审批后看不到批准/拒绝按钮；会话恢复后同一命令被再次审核并再次超时 | 0.2.96 及以前：手动审批请求已送达客户端并登记为阻塞待决策（无障碍提示「Agent needs your approval to run…」），按钮显示受客户端渲染与会话恢复状态影响；会话恢复（Resume）时引擎重新执行 pending 工具调用并再次分类/超时 | 升级到 0.2.97（引擎 0.2.44）：恢复重放同一 pending 调用时复用原审批决定，不再重复分类 / 二次超时，并新增恢复重放与审批请求下发日志；控制台「普通手动审批兼容（实验）」可让分类失败按普通手动审批下发（不带分类原因）用于与客户端对证；若仍不显示请附客户端日志到 issue #44 |
| 后台任务完成前后发送新指令或「继续」，前台长时间停在「Taking longer than expected…」、缺工具卡，后台工具仍在执行 | 0.2.97 及以前引擎：无 parent headers 的客户端派发后台完成作为独立 root Run 执行；HTTP/2 同 request_id 第二流 seqno 从 0 重置被丢弃、无模型首帧流挂起，跨 transport 的续聊 / InjectContextAction 只查本地 generation 或 expected_run_id 不匹配时直接拒绝 | 升级到 0.2.98（引擎 0.2.45）：HTTP/2 transport 级单调 seqno 与无模型首帧 500ms 有界回退；非 owning transport 续聊转发到活跃 Run，同会话 InjectContext 重定向并去重，queued/delivered/rejected/appended 状态回发来源流；若仍复现请附脱敏引擎日志到 issue #45 |
| 旧 Run 取消后追问无回复、后台继续执行旧任务，或点击 Stop 后同一 Run 仍新增模型请求与工具轮 | 0.2.98 及以前引擎：RunRequest 中携带追问的 `InjectContextAction` / `StartPlanAction` 等动作被当作 Resume，重放旧 pending 工具轮并丢弃追问；取消在无会话绑定的流上被静默丢弃，RunRequest 取消被误当 Resume；迟到工具结果缺少忽略保护 | 升级到 0.2.99（引擎 0.2.46）：追问动作按新 turn 编译（不再重放旧工具轮），仅 Resume/无动作/GoalContinuation 允许恢复 pending 工具轮，未支持动作显式报错；取消支持旧 request/run id 别名跨 transport 转发，补全取消/丢弃原因日志；新增不含正文的接收、排队、模型上下文纳入与工具轮派发日志，便于对照 issue #46/#47 采集 |
| Auto-Review 官方分类器偶尔超时后转手动审批，分不清是超时、鉴权失败还是被拒绝 | 0.2.95 及以前官方分类器固定 10 秒超时（发送与读响应各算一次）、失败不重试，任何失败显示同一句通用英文文案 | 升级 0.2.96（引擎 0.2.43）：控制台「Auto-Review」卡片可设分类超时（默认 15 秒，5–120 秒）、开启瞬时失败重试一次（默认开启）与备用 Magpie 审核（仅无结论失败时复核）；失败的手动审批原因显示分类来源、失败类型与耗时（issue #44） |
| 升级后后台仍是旧版本、控制台提示初始化失败，或引擎下载中途停下并残留临时文件 | 旧版控制台把 setup 子进程限制在固定 180 秒（慢速下载会被截断并留下临时文件），下载器没有断点续传；切换窗口被中断时旧服务不会自动恢复 | 升级 0.2.95：初始化/启动/重启改为分离式后台任务，下载支持断点续传、最多 3 次重试与进度展示并显示具体失败原因；控制台分别显示插件包/已安装后台/引擎版本与「升级未完成」恢复步骤，可点「手动导入引擎」选择 `.gz` 或可执行文件；切换中断会在下次初始化时自动恢复旧后台（issue #43） |
| connection.json 为空对象（`{}`），控制台提示未连接 | Magpie 在插件更新/重载 agent 时可能清空连接配置，桥接将其视为无连接 | 控制台「连接模型」卡片会提示配置为空；选择模型后点「连接模型」，或直接点「重连上次模型」（桥接会记住上次成功连接的模型） |
| 启动失败，日志提到证书 | 重新运行 `setup.command`；Windows 确认一次管理员授权，Linux 检查 `argv.json` / NSS |
| 端口被占用 | 关闭重复的桥接实例；必要时在 Magpie 面板修改控制端口 |
| 日志出现协议解码失败 | Grok Build 私有协议可能已变化；先运行分层自检，再升级桥接或回退 Grok Build |
| Agents Window 报 `Model Not Available / Unknown model ID` | 展开「Cursor CLI 接管」，看「Agents Window」诊断：未注入则点「重新注入 Agents Window 环境」；`local-loop 未关闭` 则点「修复 local-loop」。之后**完全退出并重开 Grok Build**（macOS 用 Cmd+Q），仅重载窗口无效 |
| 独立 Agents Window 连接 Remote-SSH 后选 Magpie 模型报 `Model Not Available / Unknown model ID` | 远端智能体主机在服务器上直连 Cursor API，不读取 IDE 的 `remoteInferenceRoute`；展开「Remote-SSH（独立 Agents Window）」卡片启用该主机并完全退出重开 Agents Window（或断开重连远程主机） |
| 模型菜单没有某个模型 | 先查 Magpie Agent 可见范围，再查 Bridge「模型显示名」的菜单勾选与搜索条件 |
| 开启「显示 Grok Build 官方模型」后仍只有 Magpie 模型 | Grok Build 未登录或官方目录请求失败时会回退本地目录；确认 Grok Build 已登录，并查看 `engine.log` 中的 upstream 日志 |
| 官方模型与 Magpie 模型如何区分计费 | 无角标为 Grok Build 官方模型（按 Grok Build 订阅计费）；带 `MAGPIE` 角标为 Magpie 模型（按 Magpie 计费） |
| 模型请求 401 / 429 | 在 Magpie → 供应商更新 Key 或切换账号；必要时使用路由组备用模型 |
| 磁盘占用持续增长 | 调低「调用日志保留」天数、开启「历史会话保留」，或使用数据库管理手动清理 / 压缩 |

---

## 十二、卸载与还原

```sh
bash setup.command uninstall
```

会停止后台服务、移除启动项、还原 Grok Build 代理设置并移除 Magpie 插件登记；证书、数据与恢复记录保留。若从 Magpie 插件页安装，请同时在插件页移除该插件。

---

## 下一步

- 协议原理、版本适配与构建流程：见 [README](../README.md) 第二、四、五节。
- 变更记录：见 [CHANGELOG](../CHANGELOG.md)。
- 问题反馈：请附上控制台「日志与诊断」导出的脱敏诊断包与 Grok Build 版本。
