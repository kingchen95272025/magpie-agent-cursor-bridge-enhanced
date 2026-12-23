# 安装与平台差异

> 本文对应 [README](../README.md#32-安装) 的 3.1–3.2 节，完整说明前置条件、初始化流程与 Windows / Linux 平台差异；最短安装步骤见 README。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 目录

1. [前置条件](#前置条件)
2. [安装](#安装)
3. [Windows 差异](#windows-差异)
4. [Linux 差异](#linux-差异)

## 前置条件

- macOS（Apple Silicon 或 Intel x64）、Windows 10/11 x64，或 Linux x64/arm64（随包产物以 glibc 2.34 为基线，即 Debian 12 / Ubuntu 22.04 及以上；OpenSSL 以 vendored 方式静态链接，无 `libssl` 运行时依赖；更老的发行版可在本机运行 `scripts/build-native-linux.sh` 原生构建；需 systemd 用户实例，无 systemd 时回退为分离进程）；
- macOS：Magpie 与 Grok Build 均安装在 `/Applications`；Windows：使用默认安装位置（Magpie 在 `%LOCALAPPDATA%\Programs\magpie`，Grok Build 在 `%LOCALAPPDATA%\Programs\cursor`）；Linux：Magpie 在 `PATH` 或 `~/.local/bin`、`/usr/local/bin`、`/usr/bin`，Grok Build 安装位置不限；
- Magpie 中已配置至少一个可用模型；
- 无需安装 Cursor BYOK 或 Rust；各平台运行时都直接复用 Magpie 自带的 Bun。
- Linux 可选安装 `nss-tools`（Debian/Ubuntu 为 `libnss3-tools`）以获得用户 NSS 证书库导入；未安装时仍会写入 Grok Build `argv.json`，不影响使用。

## 安装

从 Magpie 插件页安装（推荐）：在 **Magpie → Plugins** 添加固定版本地址：

```text
github:kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.3.22
```

安装或升级后，插件宿主会在首次安装或版本变化时**自动执行初始化并启动后台服务**，无需先手动点「启动」。未配置供应商模型时，原生引擎也会以「等待模型」就绪运行；之后在 Magpie 添加供应商并连接模型即可自动热同步。自动初始化失败时，控制台会显示原因，可点「启动」重试；也可在终端手动运行一次初始化：

```sh
bash "$HOME/.config/magpie/plugins/node_modules/magpie-agent-cursor-bridge/setup.command"
```

本机源码安装：

```sh
cd <项目目录>
bash setup.command
```

初始化会：

1. 校验源码载荷与版本一致性，并按当前平台下载原生引擎（GitHub Release 资产）：用 `integrity.json` 的 `platforms[key]` 做 SHA-256 校验、用 `engineVersion` 校验 `--version`；源码 `bin/` 或 `engine-cache/` 中已有可信引擎时优先复用。离线/镜像安装可把资产放到 `CURSOR_BRIDGE_ENGINE_ASSET_DIR` 指定目录。
2. 复用已有证书；首次安装时生成本机 CA 并完成平台信任：macOS 请求系统授权、Windows 加入本机 Root、Linux 写入 Grok Build `argv.json` 并尽力导入用户 NSS 库。
3. 把完整版本目录 stage 到 `releases/0.2.46-xxxxxx`；载荷、引擎与运行时都未变化时直接复用已有目录，各平台只保留当前激活的 release。
4. 把 `~/.local/share/magpie-cursor-bridge` 注册为本地 Magpie 插件。
5. 停止旧后台、切换服务定义（LaunchAgent / 启动文件夹或 Run 注册表项 / systemd 用户单元）、启动新后台。

> 首次初始化会下载 gzip 压缩后的当前平台引擎（约 11.6–14.6 MB，解压后约 33.7–44.0 MB，视平台）；下载失败时会打印资产 URL 与离线目录提示。引擎按 `engineVersion` 命名缓存，插件升级但引擎未重建时不会重复下载。

完成后在 **Magpie → Agents** 选择 **Grok Build（Cursor）· Magpie Bridge** 和一个模型，再重启 Grok Build。也可以直接在控制台「连接模型」卡片中从 Magpie 模型目录选择并点「连接模型」：控制台会调用 Magpie 的 agent 接口写入连接，模型随后自动同步到 Grok Build 菜单（引擎已在运行，无需重启）。**尚未配置供应商或未选择模型时，桥接仍会启动原生引擎并挂好代理，状态显示「等待模型」，这不是故障**；之后配置并连接模型，数秒内自动变为「已连接」。

Windows x64 不必使用终端：从 Magpie 插件页安装或升级后会自动调用 `install.js setup` 初始化并启动；需要手动重试或修复时，在 Magpie 的 **Grok Build（Cursor）· Magpie Bridge** 行菜单打开「桥接控制台」，点「启动」即可（等价于在包目录执行 `node install.js setup`）。

### Windows 差异

1. **证书**：随包引擎只信任 **LocalMachine Root** 中的证书，因此首次启动会把证书加入本机「受信任的根证书颁发机构」并弹出一次 UAC 管理员确认，之后不再询问；取消授权时控制台会提示证书未受信任。0.3.8 起可在控制台点「安装证书」单独重试（Magpie 已以管理员运行时直接调用 `certutil`，否则仍弹出一次 UAC），失败时输出 PowerShell/certutil 的具体原因与手动导入命令。0.3.10 起 PowerShell、`certutil`、`reg` 均按 `%SystemRoot%\System32` 下的绝对路径查找（PowerShell 在 `System32\WindowsPowerShell\v1.0`，不依赖插件宿主 PATH），本机 Root 信任回读改为读取注册表 `HKLM\SOFTWARE\Microsoft\SystemCertificates\Root\Certificates\<SHA1>`。
2. **登录自启**：优先写入 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\local.magpie.cursor-bridge.vbs`（通过 WScript 隐藏窗口启动），普通用户即可安装与卸载。该文件被安全软件拦截/删除时，安装器改用 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 注册表项，命令指向安装目录下同样隐藏窗口的 `supervisor-launch.vbs`；两种方式都不可用时只提示警告并继续启动后台，setup 不会失败。重跑 setup 或点「启动」会重新尝试启动文件夹方式并清理兜底项。
3. **按需计划任务**：控制台「启动 / 重启」通过 `local.magpie.cursor-bridge.supervise.<用户名>` 拉起后台，任务动作用隐藏窗口的 WScript 运行 supervisor。Magpie 在系统代理变化时会更换插件宿主进程并结束旧宿主的进程树，直接由控制台派生的 supervisor 会随之退出（issue #18）；计划任务由 Task Scheduler 服务托管，不受影响。计划任务仅用于启动，不是登录自启；被安全软件或组策略拦截时回退为直接启动，setup 输出会说明原因。卸载会同时删除计划任务与启动脚本。
4. **安装目录**：`%LOCALAPPDATA%\magpie-cursor-bridge`，`releases\` 下只保留当前版本，旧版本在每次「启动」后自动清理。
5. **避免重复登记**：若 Magpie 插件列表同时登记了本仓库路径和 `%LOCALAPPDATA%\magpie-cursor-bridge` 两份，请移除其中一份，否则两个控制服务会争用同一端口。安装器检测到重复时会提示，但不会擅自删除登记。
6. **连接文件位置**：Magpie 的 Agent 沙箱在 Windows 下拿不到进程环境，`connection.json` 实际由 Magpie 展开 `~` 写入 `%USERPROFILE%\.config\magpie-cursor-bridge\`；后台会同时读取该位置与 `%APPDATA%\magpie-cursor-bridge\`，无需手动复制。后台状态、数据库与 release 仍在 `%APPDATA%` / `%LOCALAPPDATA%`。
7. **Agents Window 注入**：不走 shell rc（Windows 不解析登录 shell 环境），而是接管当前用户「开始」菜单中的 Grok Build 快捷方式：`wscript.exe` 运行隐藏启动器，每次启动读取桥接维护的 `agent-env.cmd` 并注入代理/证书变量后再启动 Cursor.exe。首次安装后请从「开始」菜单启动 Grok Build；任务栏固定项与桌面快捷方式不会被改写（详见 [Agents Window（Molten）代理环境](integrations.md#agents-windowmolten代理环境)）。

### Linux 差异

Linux x64/arm64 安装或升级后同样会自动初始化并启动；需要手动重试时在控制台点「启动」或在包目录执行 `bash setup.command`。

1. **后台守护**：由 systemd 用户单元 `~/.config/systemd/user/local.magpie.cursor-bridge.service` 守护（`Restart=on-failure`，登录自启）；日志追加到 `supervisor.log` / `supervisor-error.log`，也可用 `journalctl --user -u local.magpie.cursor-bridge` 查看。
2. **无 systemd 回退**：`systemctl --user` 不可用（容器、未启用 systemd 的 WSL、精简发行版）时，安装器回退为分离进程立即启动 supervisor，并保留单元文件；下次登录若 systemd 用户实例可用会自动接管。控制台「后台服务」此时显示「ready」或「stopped」，实际运行状态以「后台监视器」的 PID 为准。
3. **证书信任（无需 root）**：安装器把 CA 路径写入 Grok Build 的 `~/.config/Cursor/argv.json`（`certificate-authority`），并在检测到 `certutil` 时导入用户 NSS 库 `~/.pki/nssdb`；两者任一成立，随包引擎即认为 CA 已受信任。若还需系统级信任，按安装日志最后一行提示执行一次 `sudo cp ... && sudo update-ca-certificates`（Debian/Ubuntu）或 `sudo update-ca-trust extract`（Fedora/RHEL/Arch）。
4. **安装目录**：`~/.local/share/magpie-cursor-bridge`，每次 setup 只保留当前 release，旧版本在激活成功后自动清理。
5. **重启客户端**：Grok Build 需要重启一次才能读取新的 `argv.json` 与模型目录；若模型菜单仍为空，先确认 `~/.config/Cursor/User/settings.json` 的 `http.proxy` 已由桥接写入。

> 若同时装有上游 GitHub 插件，请先移除，避免两个同名 agent 争用连接：
>
> ```sh
> magpie plugin rm github:nodlles/magpie-agent-cursor-bridge
> ```
