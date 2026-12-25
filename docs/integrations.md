# 客户端与平台接入

> 本文对应 [README](../README.md#39-扩展接入) 的 3.9 节，说明 Cursor CLI / Grok CLI、Agents Window 与 Remote-SSH 的接管方式、步骤与限制。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 目录

1. [Cursor CLI 与 Grok CLI 接管](#cursor-cli-与-grok-cli-接管)
2. [Agents Window（Molten）代理环境](#agents-windowmolten代理环境)
3. [Remote-SSH 本机路由](#remote-ssh-本机路由)
4. [独立 Agents Window 的 Remote-SSH 本机路由](#独立-agents-window-的-remote-ssh-本机路由)

## Cursor CLI 与 Grok CLI 接管

### Cursor CLI（cursor-agent）

Cursor CLI（`cursor-agent`）与 IDE 共用同一套 `agent.v1` / `BidiAppend` 协议，因此共享桥接引擎与模型目录；区别只在接管方式：CLI 不读 Grok Build 的 `settings.json`，只能通过 `HTTPS_PROXY` 环境变量进入本机代理。

setup 会自动安装 `cursor-agent-bridge`（优先 `~/.local/bin`，该目录不在 PATH 时退回安装目录的 `bin/`）：

```sh
cursor-agent-bridge --list-models
cursor-agent-bridge -p --model <模型ID> "只回复：收到"
```

包装器只做三件事：载入桥接写出的 `~/.config/magpie-cursor-bridge/agent-env`、导出 `HTTPS_PROXY` 与 `NODE_EXTRA_CA_CERTS`、启动官方 `cursor-agent`。**不会修改官方二进制**；桥接断开时 `agent-env` 会被删除，包装器自动退回直连。

控制台「Cursor CLI 接管」卡片提供安装/移除包装器、复制一次性启动命令，并显示 CLI 版本是否落在已实测范围（已实测：`2026.11.19`）。CLI 运行时会改写 `~/.cursor/cli-config.json` 的默认模型，属正常行为，可用 `/model` 切回。

**Orca「启动聊天」接管**：Orca 会直接 spawn `cursor-agent --list-models` / `cursor-agent acp`，不经过 shell，且忽略自己的 `agentDefaultEnv` / `agentCmdOverrides`。setup 会把 `~/.local/bin/cursor-agent` 替换为桥接包装器（官方入口保留为 `cursor-agent-official`），使 Orca 聊天、终端与脚本统一接管；控制台「官方入口」可一键恢复。官方 CLI 自更新会重建入口，重跑 setup 或点控制台「接管官方入口」即可修复。Orca 会持久缓存旧模型目录，接管后若仍显示官方模型，重启一次 Orca 即可。

Orca 自己的 `agentCmdOverrides.cursor` 作为兼容兜底，由控制台「可编辑参数 → 接管 Orca 聊天」持久管理：

- 开启时后台在 Orca 退出后自动写回（Orca 退出时会重写该文件），关闭时自动移除；Orca 运行中切换会在其退出后完成，setup 读取同一设置。
- 包装器按磁盘上实际安装的文件识别，不依赖启动进程的 PATH，后台服务与控制台的判断因此一致；包装器未安装时跳过写入。
- 关闭只停用这层兜底，「官方入口」接管不受影响；控制台状态会区分「已关闭」与「已关闭 · 官方入口仍接管」。
- Orca 已配置自定义 cursor 命令时不会被覆盖。

**直接输入 `cursor-agent` 就接管**（默认开启，可在控制台「可编辑参数」中关闭）：setup 在 `~/.zshrc`（或 `~/.bashrc`）写入带 `# >>> cursor-bridge >>>` 标记的函数块，通过同名 shell 函数注入环境变量，并用 `command cursor-agent` 调用官方二进制。重新打开终端后生效，仅作用于交互式 shell，脚本与 IDE 集成不受影响；关闭开关只移除该标记块。控制台「接管 Cursor CLI」为三态：关闭 / 仅 Magpie 模型 / 官方 + Magpie 共存；选第三项会同时开启官方模型目录合并（引擎重启一次），`cursor-agent --list-models` 即可同时看到官方与 Magpie 模型。Windows 不支持函数式接管，请使用 `cursor-agent-bridge`。

### Grok CLI（grok）

`grok` 与 `cursor-agent` 来自同一个二进制，但模型目录行为不同：实测 Grok 2.0.9 会过滤桥接注入的 BYOK 模型，经代理与直连的 `grok models` 输出完全一致（只有 `grok-4.7`）。因此 Grok CLI 不用代理包装器，而是把 Magpie 网关写成 Grok 的自定义模型端点：

```toml
# ~/.grok/config.toml（由桥接维护的标记块，块外配置不受影响）
[model."magpie-group-opus"]
model = "group/opus"
base_url = "http://127.0.0.1:3425/v1"
name = "Opus · routing group"
api_key = "<Magpie 网关密钥>"
api_backend = "chat_completions"
context_window = 1000000
```

接管后 `grok models` 会列出全部 Magpie 模型，`grok -m magpie-group-opus` 直接对话。桥接启动时 supervisor 按 `connection.json` 自动写入并随模型目录更新，桥接断开时移除该块、恢复官方菜单。控制台「Grok CLI 接管」卡片提供一键接管/恢复、复制启动命令，设置区「接管 Grok CLI」可即时开关；开关状态保存在 `bridge-settings.json` 的 `grokTakeover`，关闭后不会被后台重连悄悄打开。「模型」卡片中的名称、排序与隐藏列表同样作用于 grok 菜单。

**官方模型共存边界**：Grok 2.0.9 在存在自定义模型时不再请求官方模型目录，菜单无法同时显示 `grok-4.7` 与 Magpie 模型（`[models] default` 指向哪一侧，目录就只显示哪一侧）；接管期间官方 `grok-4.7` 仍可用 `grok -m grok-4.7` 或 `/model grok-4.7` 选择。Cursor CLI 侧不受此限制：设置区「显示 Grok Build 官方模型」开启后，`cursor-agent` 与 IDE 共用「官方 + Magpie」合并目录。Orca 的 Grok 聊天读取同一份 `config.toml`，随配置自动生效，无需单独接管。

块内模型使用稳定 slug（`group/opus` → `magpie-group-opus`）；若 `config.toml` 块外已存在同名 `magpie-*` 表，桥接会拒绝写入并在控制台提示，避免产生重复表。

## Agents Window（Molten）代理环境

Grok Build 的 Agents Window（Molten）由 `grok-agents` 守护进程执行模型回合；3.32.x 实机确认 Beta 模式会单独启动该 daemon，Default 模式由应用自身的 Node 服务托管。它不读 IDE 的 `settings.json`，也不认 `MOLTEN_GLASS_PROXY_ROUTES`，因此 `http.proxy` 对它无效。POSIX 平台需在 Grok Build 解析登录 shell 环境时把 `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS` 注入主进程；Windows 不解析登录 shell 环境，0.2.51 起改用进程级启动入口（见下文）。

0.2.46 起 setup 会在同一个 shell rc 文件中写入第二个**独立**标记块：

```sh
# >>> cursor-bridge agents-window >>>
if [ "${VSCODE_RESOLVING_ENVIRONMENT:-}" = "1" ] && [ -f "$AGENT_ENV" ]; then
  . "$AGENT_ENV"
  export NODE_USE_ENV_PROXY=1
  export NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1,localhost,::1"
fi
# <<< cursor-bridge agents-window <<<
```

- 只在 Grok Build 启动时解析环境的那一刻生效，普通终端与其他应用不受影响；
- 修改后需要**完全退出并重开 Grok Build**（仅关闭窗口不够）；
- POSIX 平台仅支持 zsh / bash；fish 不支持（可在启动 Grok Build 前手动设置环境变量）；Windows 使用下方的启动入口方案；
- 与「接管 Cursor CLI」开关解耦：关闭 CLI 接管不会移除这个块，卸载会同时移除。

0.2.46 同时修正 Statsig gate 键的哈希：Cursor 客户端（workbench 与 Molten）实际使用 `hash*31+charCode` 的**十进制**字符串，旧版桥接使用 `5381*33^c` 的 base36，导致 Molten 读不到桥接写入的 `agent_host_local_loop=false`，Agents Window 切到桥接未实现的 `RunInference`。升级后无需再手工写 `feature-flag-overrides.json`；升级后的第一次重启可能先拉起一次 local-loop daemon（旧缓存为 `true`），引擎会在首次 Statsig 同步后自动重启 daemon，等待数秒即可，后续启动直接使用 `false`。

0.2.47 起升级路径与运行态都有兜底：

- **无需手动重跑 setup**：`magpie plugin update` 只替换插件文件，不会执行 `setup.command`；0.2.84 起插件宿主检测到首次安装或版本变化会自动执行初始化并重启后台；supervisor 每次启动也会幂等补齐 Agents Window 钩子（内容相同则不重写 rc 文件）。控制台「重新注入 Agents Window 环境」可手动触发，与「接管 Cursor CLI」开关互不影响。
- **运行态诊断**：「Agents Window」一行读取 `grok-agents` 进程（新版本没有独立 daemon 时回退到 Grok Build 自身进程），显示是否运行、是否带 `--local-loop`、环境中是否有 `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS`，以及 Statsig 缓存中的 `agent_host_local_loop`。状态为「daemon 未走代理」「local-loop 未关闭」时，按提示修复后完全退出并重开 Grok Build；只有直连、没有桥接连接时显示提示（仅 Cursor API 域名经 MITM，其他 443 直连属正常）。
- **daemon 未走代理的自动修复（0.3.29）**：Grok Build 应用内重启/自动更新后，主进程环境可能缺少代理变量，新起的 daemon 会直连 Cursor 上游，所有 BYOK 模型报 `AI Model Not Found`。macOS 上 `ps eww` 只显示被 Node 重写的进程标题，0.3.29 补 `pgrep -fl grok-agents` 兜底读取标题后残留的环境段，从而把这种情况判为「daemon 未走代理」（此前只能显示「未见代理连接」）。监管器每 15 秒检查一次：状态持续超过 10 秒且引擎 `GET /__byok-api__/runs` 报告没有执行中的 Run 时，优雅退出 Grok Build（仅发起退出请求，不强杀）并以桥接环境（`HTTPS_PROXY` / `NODE_USE_ENV_PROXY=1` / `NODE_EXTRA_CA_CERTS` / `NO_PROXY=127.0.0.1,localhost,::1`）重新打开；有活跃 Run 时只记录一次并等待空闲后再修；重启尝试有 10 分钟冷却，退出超时或启动失败不会强杀也不会重开。
- **旧缓存兜底**：若 3.32.x Beta 的 Statsig 缓存仍为 `true`，点「修复 local-loop」写入 `feature-flag-overrides.json`（原文件备份为 `.cursor-bridge.bak`，卸载时自动恢复或移除桥接创建的文件）。这是显式操作，桥接不会静默修改 Grok Build 数据目录。
- 修复后必须**完全退出（Cmd+Q）并重开 Grok Build**；仅关闭窗口或重载窗口不会让 daemon 重建环境。

**Windows：进程级启动入口（0.2.51，issue #19）**

Windows 的 Grok Build 不解析登录 shell 环境（日志中的 `resolveShellEnv(): skipped (Windows)`），POSIX rc 钩子永远不会执行；`grok-agents` daemon 只继承父进程环境，Windows 上 `--environment-file` 又明确不受支持，因此必须在进程启动前注入：

- setup 与 supervisor 会把当前用户「开始」菜单中的 Grok Build 快捷方式（`%APPDATA%\Microsoft\Windows\Start Menu\Programs`，递归查找）改为 `wscript.exe` + `%APPDATA%\magpie-cursor-bridge\grok-build-launch.vbs`；原快捷方式备份为 `.cursor-bridge.bak`，原命令行参数保留并转发；应用升级覆盖快捷方式后，supervisor 下次启动自动修复。
- 启动器每次启动读取 `agent-env.cmd`（UTF-8），只注入 `HTTPS_PROXY` / `HTTP_PROXY` / `NODE_EXTRA_CA_CERTS` / `NODE_USE_ENV_PROXY` / `NO_PROXY`；存在代理时强制 `NODE_USE_ENV_PROXY=1`，并把 `127.0.0.1,localhost,::1` 补进 `NO_PROXY`。
- 没有可接管的每用户快捷方式时，创建「Grok Build (Magpie Bridge)」兜底入口；控制台提供「安装/修复 Windows 启动入口」与「恢复 Windows 官方入口」。卸载按清单恢复备份并删除启动器。
- 不改系统代理、不改全局用户环境、不需要管理员权限、不改官方二进制。任务栏固定项、桌面快捷方式与 ProgramData 下的所有用户入口不会被改写；从这些位置启动不会注入（检测到所有用户入口时控制台会提示）。安全软件拦截 VBS/PowerShell 时入口不可用，setup 会报告原因。
- Windows「Agents Window」运行态诊断读取 daemon pid 文件与命令行、按 PID 统计 TCP 连接（代理端口 vs 443），并读取 Windows 版 Statsig 缓存（`~/.cursor/statsig-cache.json`、`~/.grok/build-desktop/cloud-blobs`、`~/.molten-glass/cloud-blobs`）。Beta 模式读取独立的 `grok-agents` daemon；Default 模式由应用内 Node 服务托管 agent host，无独立进程时按 Grok Build 自身进程的连接统计，观测到桥接连接同样显示「已生效」；「修复 local-loop」同样可用，修复后仍需完全退出并重开 Grok Build。

## Remote-SSH 本机路由

用本机 Grok Build 的 IDE 打开 GPU 服务器目录时，模型菜单在本机加载，右侧 Agent 的请求却可能从服务器发出，而服务器的 `127.0.0.1` 访问不到本机代理。

桥接连接后会把本机用户设置中缺省或为 `auto` 的 `cursorAgentHost.remoteInferenceRoute` 临时设为 `always`：远端 Agent Host 通过编辑器现有连接把 AgentService 请求交给本机，再由本机代理转给 Magpie；文件操作和终端命令仍在远程工作区执行。无需在服务器安装 Magpie、复制密钥或证书，也无需设置 SSH 反向端口转发。

1. 在本机启动桥接，确认本地 IDE 可以正常对话。
2. 在已打开的远程 IDE 窗口执行 `Developer: Reload Window`（Agent Host 启动时才读取路由设置）。
3. 在右侧 Agent 新建对话，选 Magpie 模型发送短消息；检查本机控制台的最近调用或 `engine.log` 中的 `routing Cursor Run` 和 `Run ended`。

本地窗口忽略该选项。默认档案和已关联 Remote-SSH 工作区的命名档案分别读取用户设置；桥接只在已有的命名档案设置文件中管理这一个键，使用共享设置的档案沿用默认档案。改动会影响同一档案下支持此选项的远程 IDE 窗口。

桥接保留显式的 `never` 和 `always`；连接期间改成其他值或删除此项也会保留，断开时恢复桥接改过的值，已打开的窗口需再次重载。若某个档案的 `settings.json` 不可写，本次连接会跳过该档案并在日志中提示，重新连接后重试，其余接管不受影响。若某台主机仍失败，请检查远程设置和工作区设置是否覆盖了本机选项。

此功能依赖编辑器内置的 [AgentService 本机路由](https://forum.cursor.com/t/cant-use-cursor-agent-with-ssh/171811)，不适用于远程 CLI；Private Inference 环境会忽略 `always`。独立 [Agents Window](https://forum.cursor.com/t/stuck-on-reconnecting-your-message-will-send-once-connected-while-connected-to-ssh-or-container/180082) 与 IDE 右侧 Agent 的网络路径可能不同，需按下一节配置反向隧道接管。

## 独立 Agents Window 的 Remote-SSH 本机路由

独立 Agents Window 连接 Remote-SSH 时，远端智能体主机（agent host daemon）运行在服务器上并直接从服务器网络访问 Cursor API；它不读 IDE 的 `settings.json`，也不支持 `cursorAgentHost.remoteInferenceRoute`（该路由目前只在 IDE 右侧 Agent 生效）。本地模型菜单仍能选到 Magpie 模型，但远端返回 `AI Model Not Found / Unknown model ID`。Cursor 官方表示正在为独立窗口补齐该能力。

桥接提供可选的反向隧道接管（默认关闭，按主机显式启用）：

- 控制台展开 **Remote-SSH（独立 Agents Window）** 卡片；主机会从本机 `~/.ssh/config`（含 `Include`）和独立 Agents Window 用过的 SSH 主机中列出；
- 对启用的主机，后台运行独立的 `ssh -N -R 127.0.0.1:<远端端口>:127.0.0.1:<本机代理端口>` 隧道（默认远端端口 18672，可在卡片修改；仅监听远端回环地址）；
- 通过本机 `ssh` 把桥接 CA 写入远端 `~/.magpie-cursor-bridge/ca.crt`，并在远端当前生效的 bash 登录 profile（`~/.bash_profile` / `~/.bash_login` / `~/.profile`，均不存在时创建 `~/.bash_profile`）维护带标记的代理环境块；
- 代理环境块先用 `/dev/tcp` 检查远端隧道端口，只有隧道在线时才导出 `HTTPS_PROXY` / `HTTP_PROXY` / `NODE_USE_ENV_PROXY` / `NODE_EXTRA_CA_CERTS` / `NO_PROXY`，因此桥接关闭或未连接时远端仍直接访问官方模型，不会指向死代理；
- 停用主机或卸载桥接时，后台通过 `ssh` 移除远端标记块与 CA（失败会在控制台或卸载输出中提示）。

使用步骤：

1. 确认本机可用无交互 SSH 登录远端（密钥或 ssh-agent）；远端有 bash，`sshd` 允许 TCP 转发（`AllowTcpForwarding yes`，默认开启），且远端端口 18672 未被占用（可在卡片修改）。
2. 本机桥接处于连接状态。打开控制台「Remote-SSH（独立 Agents Window）」卡片，点目标主机「启用」；数秒内隧道启动并显示「远端环境已同步」。
3. **完全退出并重开 Agents Window**（或断开重连该 SSH 主机），让远端 daemon 重新读取登录 profile。
4. 在独立 Agents Window 的 SSH 会话里选带 `MAGPIE` 角标的模型发送消息；本机 `engine.log` 应出现 `routing Cursor Run to BYOK provider` 与 `Run ended outcome=Completed`。

限制与说明：

- 首次配置、修改远端端口、或远端 profile/CA 被修改后，都需要重新连接 Agents Window / 重开 Agents Window；断开桥接不会自动结束已打开的远端 SSE 会话，若桥接停止后远端会话报错，重连主机即可恢复官方直连。
- 仅启用显式选中的主机；修改远端配置需要本机以密钥/agent 无交互登录远端。使用密码或交互 2FA 的主机请按下方手动方案在远端执行一次。
- 远端进程以 bash 登录 shell 启动；`sh -l` 回退（无 bash）时不会导出代理变量。远端已有的 `NODE_EXTRA_CA_CERTS` 会被桥接设置覆盖，需要同时信任其他 CA 时请自行合并。
- 本机代理端口变化时隧道会自动重建，远端端口不变，无需重新同步 profile；远端端口变化会重新同步 profile 并重建隧道。
- 上游 Cursor 可能在未来版本为独立 Agents Window 实现原生本机路由；若已支持，可在卡片停用/移除本机配置，或改用官方方案。

**手动 / 密码认证主机方案**（与自动方案等价，仅配置一次）：

1. 本机桥接运行中，记下状态里的本机代理端口（默认 `18671`）。在远程服务器上保持一条反向隧道（或在 `~/.ssh/config` 对应 Host 加入 `RemoteForward 127.0.0.1:18672 127.0.0.1:18671` 后重连；多个 SSH 连接并存时可能端口占用，失败时保留一条即可）：

   ```sh
   ssh -N -T -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
     -R 127.0.0.1:18672:127.0.0.1:18671 <你的主机别名>
   ```

2. 把本机 CA 复制到远端（路径：macOS/Linux `~/.config/magpie-cursor-bridge/data/ca/ca.crt`，Windows `%APPDATA%\magpie-cursor-bridge\data\ca\ca.crt`），保存为远端 `~/.magpie-cursor-bridge/ca.crt`（目录 700、文件 600）。
3. 在远端当前生效的 bash 登录 profile 末尾追加（保持 `exec 9<>`，不要使用 fd 3；Molten 的连接脚本依赖 fd 3 传递 stdin）：

   ```sh
   # >>> magpie-cursor-bridge remote >>>
   if [ -n "${BASH_VERSION:-}" ] && (exec 9<>/dev/tcp/127.0.0.1/18672) 2>/dev/null; then
     export HTTPS_PROXY="http://127.0.0.1:18672"
     export HTTP_PROXY="http://127.0.0.1:18672"
     export NODE_USE_ENV_PROXY=1
     export NODE_EXTRA_CA_CERTS="$HOME/.magpie-cursor-bridge/ca.crt"
     export NO_PROXY="127.0.0.1,localhost,::1${NO_PROXY:+,$NO_PROXY}"
   fi
   # <<< magpie-cursor-bridge remote <<<
   ```

4. 完全退出并重开 Agents Window 后使用 Magpie 模型。停用时删除上述标记块、`~/.magpie-cursor-bridge/ca.crt` 并结束隧道进程。
