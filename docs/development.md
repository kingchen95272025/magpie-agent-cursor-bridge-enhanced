# 开发指南

> 本文对应 [README](../README.md#四如何开发) 第四章，包含目录结构、构建流程、引擎资产发布、引擎修改、测试与调试。
>
> 返回 [README](../README.md) · 文档中心 [docs/README.md](README.md)

## 目录

1. [目录结构](#目录结构)
2. [构建流程](#构建流程)
3. [发布引擎资产](#发布引擎资产)
4. [修改引擎的正确姿势](#修改引擎的正确姿势)
5. [测试](#测试)
6. [调试](#调试)

## 目录结构

```text
.
├── agent.js                 # Magpie Agent 插件入口（id: cursor-bridge）
├── version.js               # 运行时版本单一来源（agent / supervisor / UA）
├── bridge.js                # 后台监视器：目录同步、启停桥接、代理接管
├── install.js               # 安装器：校验、证书、stage、注册、激活；macOS/Linux 经 setup.command 调用，Windows 的「启动」直接调用它
├── setup.command            # macOS/Linux 初始化入口（转调 install.js：setup/status/uninstall/--version）
├── control/                 # Agent 行菜单控制台：插件宿主服务 + 本机 HTTP 控制台
│   ├── host.js              # 由 Magpie 插件宿主加载，守护控制服务与端口切换
│   ├── server.js            # 127.0.0.1 控制 API：启动/状态/重启/参数/日志/诊断/自检
│   ├── diagnostics.js       # 日志尾部、脱敏与错误归类
│   ├── selftest.js          # 分层自检：代理端口、MITM 证书、网关目录、模型请求
│   ├── ui.html / ui.css / ui.js
├── ui/                      # Magpie 插件页与 Agent 行菜单入口（沙箱页）
│   ├── console.html
│   ├── console-page.js
│   └── cursor.svg           # Grok Build（Cursor）官方图标（Agent 行 / 侧栏页）
├── lib/
│   ├── config.js            # connection.json 校验与 Magpie 模型目录拉取
│   ├── compatibility.js     # Grok Build（Cursor）/ Cursor CLI 已实测范围与版本比较
│   ├── cursor-agent.js      # Cursor CLI 探测、agent-env 与 cursor-agent-bridge 包装器
│   ├── remote-ssh.js        # 独立 Agents Window Remote-SSH 反向隧道与远端环境同步
│   ├── timeline.js          # 有界重连/状态时间线（诊断包 timeline）
│   ├── grok-cli.js          # Grok CLI 自定义模型端点注入与撤销
│   ├── windows-launch.js    # Windows 启动入口：开始菜单快捷方式接管、VBS 启动器与环境注入
│   ├── bridge-settings.js   # 可编辑参数（运行模式、保留策略、模型显示名/顺序/隐藏）
│   ├── supervisor.js        # 引擎启停/重启/断线容错状态机（依赖注入，可测试）
│   ├── install.js           # 版本配对、证书、release stage、LaunchAgent / systemd 单元
│   ├── engine-assets.js     # 按平台解析/下载/校验原生引擎（Release 资产或本地目录）
│   └── settings.js          # Grok Build settings.json 的原子写与代理恢复
├── bin/                     # 本地构建产物（gitignored；发布时上传为 Release 资产）
├── scripts/build-native.sh  # macOS arm64：复用缓存源码 → cargo build → 写摘要
├── scripts/build-native-macos-x64.sh # Apple Silicon 上交叉编译 Intel x64
├── scripts/build-native-windows.sh        # macOS/Linux 上交叉编译 Windows x64
├── scripts/build-native-windows-docker.sh # Windows 主机（Git Bash + Docker）上构建 Windows x64
├── scripts/build-native-linux.sh          # Linux 原生构建（Linux 主机或容器内）
├── scripts/build-native-linux-docker.sh   # macOS/Linux/Windows 上用 Docker 并行构建 x64 + arm64
├── scripts/engine-build-common.sh         # 共享辅助：缓存、jobs、摘要片段合并、Windows 主机/其余平台并行编排
├── scripts/engine-linux-builder.Dockerfile # 引擎 Docker 构建镜像（Linux 交叉工具链 + Windows x64 mingw）
├── scripts/upload-engine-assets.sh        # 把五平台引擎上传到对应 GitHub Release
├── .github/workflows/test.yml # 三平台 CI：语法检查、测试、固定引擎标签校验
├── docs/                    # 文档中心与详细文档（入口见 docs/README.md）
├── test/                    # Node 测试
├── integrity.json           # 插件/引擎版本、SHA-256 与 Release 资产计划
└── CHANGELOG.md
```

## 构建流程

`scripts/build-native.sh`：

```text
1. 准备固定标签源码：复用或浅克隆 engine-0.2.72 到 ~/.cache/cursor-bridge-engine/sources/<tag>
2. 校验 HEAD == 53b87229ba7fbb46ac72b8c186a771d981f5fb6d
3. cargo build --release --locked -p cursor-server --bin cursor-magpie-bridge
   （target 位于 ~/.cache/cursor-bridge-engine/target/<platform>，依赖跨发版复用）
4. 复制到 bin/，校验 --version 与 integrity.json 的 engineVersion 一致
5. 写平台摘要片段并合并 integrity.json（version + engine + platforms.darwin-arm64 + engineAssets.darwin-arm64）
```

构建缓存默认位于 `${XDG_CACHE_HOME:-$HOME/.cache}/cursor-bridge-engine`，可用 `CURSOR_BRIDGE_ENGINE_CACHE` 覆盖：`sources/<tag>/` 保存按标签复用、提交校验通过的源码树，`target/<platform>/` 按平台保存 Cargo 产物。首次冷编仍需编译全部依赖，之后发版只重编变更的 workspace crate 并重新链接，不再重复编译约 847 个依赖。

`engineAssets` 记录该平台资产所在的 Release 与文件名（`cursor-magpie-bridge-<engineVersion>-<平台>.gz`，上传前 gzip 压缩，安装器下载后解压并按 `integrity.json` 的二进制 SHA-256 校验）；某平台本次未重建时保留原 Release 指向，不会重复上传。

**Windows x64**（在 macOS 上交叉编译）：

```sh
brew install mingw-w64
rustup target add x86_64-pc-windows-gnu
bash scripts/build-native-windows.sh
```

产出 `bin/win32-x64/cursor-magpie-bridge.exe`，并写入 `integrity.json` 的 `platforms.win32-x64` 摘要。

**Windows 主机（Git Bash + Docker Desktop）**：不需要本机 Rust，在共享 builder 镜像内交叉编译 Windows x64 与 Linux x64/arm64，源码、Cargo registry 与 target 都放在 Docker 命名卷（Linux VM 的 ext4）里，不经过 NTFS 绑定挂载；产物写回 `bin/`，Windows 产物还会在宿主机再执行一次原生 `--version` 校验：

```sh
bash scripts/build-native-windows-docker.sh         # 仅 win32-x64
bash scripts/build-native-linux-docker.sh           # 仅 linux-x64 + linux-arm64
bash scripts/engine-build-common.sh windows-host    # 三者并行（Docker <4GB 内存时自动串行）+ 统一合并 integrity
```

Docker Desktop（WSL2 后端）内存建议调到 8GB：在 `%USERPROFILE%\.wslconfig` 写 `memory=8192MB`，执行 `wsl --shutdown` 后重启 Docker Desktop，用 `docker info` 确认 `Total Memory` 约为 7.7GiB。容器内 Cargo jobs 会按 Docker CPU 数与每 GiB 1 个 job（上限 6）自动推导，`windows-host` 的总预算还会受 Docker 内存限制（Docker 内存不足 4GB 时自动改为串行；也可用 `CURSOR_BRIDGE_PARALLEL_JOBS` 覆盖）。macOS 的 darwin-arm64 / darwin-x64 仍需在 Mac 上构建。

**macOS Intel x64**（在 Apple Silicon 上交叉编译；arm64 仍由 `build-native.sh` 产出到历史路径 `bin/cursor-magpie-bridge`）：

```sh
bash scripts/build-native-macos-x64.sh
```

脚本安装 `x86_64-apple-darwin` target，产出 `bin/darwin-x64/cursor-magpie-bridge`，并写入 `integrity.json` 的 `platforms.darwin-x64` 摘要。Rosetta 可用时直接执行 `--version` 自检，否则回退 `strings` 校验版本常量。

**其余四平台并行编排**（darwin-arm64 构建并本机实测通过之后）：

```sh
bash scripts/engine-build-common.sh remaining
```

并发执行 `build-native-macos-x64.sh`、`build-native-windows.sh` 与 `build-native-linux-docker.sh`，总 Cargo jobs 预算默认等于 CPU 核数（上限 8，可用 `CURSOR_BRIDGE_PARALLEL_JOBS` 覆盖）并按并发构建数均分；各脚本先把平台摘要写入 `bin/.engine-build/` 片段（设置 `CURSOR_BRIDGE_DEFER_INTEGRITY=1` 时暂不合并），全部结束后由编排器统一合并一次 `integrity.json`，避免并发读改写丢更新。单个脚本独立运行时仍会在结束时立即合并自己的摘要片段。若上次合并被中断，可手动执行 `bash scripts/engine-build-common.sh merge`。

**Linux x64 / arm64**：可用 Docker 从 macOS、Linux 或 Windows（Git Bash + Docker Desktop）主机构建。两个架构都在预构建的 `linux/amd64` 镜像内并行完成：x64 原生编译，arm64 用 Debian 的 `aarch64-linux-gnu` 工具链交叉编译（只需 Debian 源与 `static.rust-lang.org` 可达，不依赖 Docker Hub 的 arm64 镜像）：

```sh
bash scripts/build-native-linux-docker.sh                 # 默认并行构建 x64 + arm64
CURSOR_BRIDGE_LINUX_ARCHES=arm64 bash scripts/build-native-linux-docker.sh
CURSOR_BRIDGE_LINUX_TESTS=1 bash scripts/build-native-linux-docker.sh  # 额外运行 Linux cargo test
```

也可直接在 Linux 主机上构建（在目标发行版上构建即可获得一致的 glibc 基线；原生直跑默认执行 `cargo test`，可设 `CURSOR_BRIDGE_SKIP_TESTS=1` 跳过）：

```sh
bash scripts/build-native-linux.sh
```

两者都复用/克隆 `cursor-byok-enhanced` 的固定标签；Linux target 使用 vendored OpenSSL（`Cargo.lock` 已在引擎仓库锁定），产出 `bin/linux-<arch>/cursor-magpie-bridge` 并写入 `integrity.json` 的 `platforms.linux-<arch>` 摘要。Docker 方式首次使用会从 `scripts/engine-linux-builder.Dockerfile` 构建一次共享镜像 `cursor-bridge-linux-builder:bookworm`（基于 `rust:1-bookworm`，预装 cmake / libssl-dev / pkg-config / python3 / perl / git、aarch64 与 mingw-w64 交叉工具链、rustfmt / clippy 与 `aarch64-unknown-linux-gnu`、`x86_64-pc-windows-gnu` target），之后 Linux 与 Windows 构建都不再执行 `apt-get`；可用 `CURSOR_BRIDGE_BUILDER_IMAGE`（旧名 `CURSOR_BRIDGE_LINUX_IMAGE`）指定自备镜像，用 `CURSOR_BRIDGE_RUST_BASE_IMAGE` 指定构建该镜像时的 Rust 基础镜像（默认 `rust:1-bookworm`，Docker Hub 不可达时可换成镜像站标签）。交叉编译的 arm64 / Windows 产物用 `strings` 校验版本常量，x64 原生构建产物直接执行 `--version`。macOS/Linux 主机的 Docker 命名卷为 `cursor-bridge-cargo-registry-<arch>`、`cursor-bridge-target-<arch>`、`cursor-bridge-source-<arch>`；Windows 主机共用 `cursor-bridge-cargo-registry`、`cursor-bridge-source`，target 卷为 `cursor-bridge-target-win32-x64` / `cursor-bridge-target-linux-{x64,arm64}`。在 Apple Silicon 上构建 `linux/amd64` 建议在 Docker Desktop / OrbStack 中启用 Rosetta，否则走 QEMU 模拟，耗时显著增加。

依赖：Git、Rust/Cargo、Python 3（Windows 交叉编译另需 mingw-w64；macOS x64 交叉编译需 Xcode Command Line Tools；Linux Docker 构建需 Docker；Windows 主机经 Git Bash + Docker Desktop 构建时无需本机 Rust，容器内使用共享 builder 镜像）。`CARGO_BUILD_JOBS` 默认按 CPU 核数推导（最多 6；Docker 容器内同时按 Docker 内存每 GiB 1 个 job 收紧），可覆盖：

```sh
CARGO_BUILD_JOBS=4 bash scripts/build-native.sh
```

### 构建缓存与清理

- 宿主机缓存：`~/.cache/cursor-bridge-engine`（`sources/` 每个标签约 20–30MB，`target/<platform>/` 每个平台约 1–2GB）；重置缓存直接删除该目录。
- 摘要片段目录 `bin/.engine-build/` 在合并后自动清空并删除；中断后可用 `bash scripts/engine-build-common.sh merge` 补合并。
- Docker 命名卷：macOS/Linux 主机为 `cursor-bridge-cargo-registry-{x64,arm64}`、`cursor-bridge-target-{x64,arm64}`、`cursor-bridge-source-{x64,arm64}`；Windows 主机为共享的 `cursor-bridge-cargo-registry`、`cursor-bridge-source` 与 `cursor-bridge-target-win32-x64`、`cursor-bridge-target-linux-{x64,arm64}`。干净重建时删除对应卷即可。
- Docker 构建镜像：`cursor-bridge-linux-builder:bookworm`（Linux 与 Windows 共用）可用 `docker image rm` 删除，下次构建会重新生成；旧版单用途 `cursor-rust-win` / `cursor-rust-tools` 镜像已废弃，可删除释放空间。
- `cargo test` / `cargo check --tests` 会在 target 卷的 `debug/` 下持续累积历史测试二进制（每次源码改动都会新增目录），长期可能增长到十几 GB 且不会自动回收。清理它不影响 release 产物缓存（下次测试会重新编译测试依赖）：

  ```sh
  docker run --rm -v cursor-bridge-target-win32-x64:/target cursor-bridge-linux-builder:bookworm rm -rf /target/debug
  ```

  Linux 目标同理替换卷名（`cursor-bridge-target-linux-x64` 等）。
- Docker Desktop（WSL2）的数据盘是一个 `ext4.vhdx`（位置见 Docker Desktop 设置或 `HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss`）。`docker image prune` / 删除卷释放的是虚拟机内部空间，`.vhdx` 文件不会自动缩小：清理后可在管理员 PowerShell 执行 `wsl --shutdown`，再用 `Optimize-VHD -Path <ext4.vhdx 路径> -Mode Full`（或 `diskpart` 的 `compact vdisk`）压缩；普通用户权限下则保持清理后的空闲空间供后续构建复用，避免撞到 Docker Desktop 的虚拟盘上限。

## 发布引擎资产

二进制不再提交到仓库。创建 Release 后上传本次重建的平台引擎：

```sh
GITHUB_TOKEN_kingchen95272025=... bash scripts/upload-engine-assets.sh vX.Y.Z
```

脚本只上传 `integrity.json.engineAssets.files[key].release == vX.Y.Z` 的平台，逐个校验 SHA-256，同名资产存在时先删除。上传完成后用户运行 `setup.command` 才能自动下载新引擎；引擎未重建的版本可不执行。

上传前脚本还会对**当前宿主可直接执行的平台**（Windows 主机上的 win32-x64，或 macOS/Linux 主机上的本机平台）运行 `--version` 自检：退出码非 0 或输出与 `engineVersion` 不符时拒绝上传（issue #67：`engine-assets.yml` 在 ubuntu-22.04 用 mingw 交叉构建的 win32-x64 曾在 Windows 上启动即 0xC0000005，但 SHA-256 校验完全通过；Windows 产物须用 `scripts/build-native-windows-docker.sh` 或 macOS 上的 `scripts/build-native-windows.sh` 构建并在 Windows 上验证）。

推荐先建**草稿** Release（draft）再上传、最后发布：

```sh
RELEASE_ID=<草稿 Release id> bash scripts/upload-engine-assets.sh vX.Y.Z
```

这样 `vX.Y.Z` tag 只在资产就绪后创建，用户不会拿到缺资产的版本。

## 修改引擎的正确姿势

**不要直接改编译产物，也不要在本仓库给上游打补丁**。原生引擎的源码、构建与发布都在 `cursor-byok-enhanced`：

```sh
# 1. 在引擎仓库修改并验证
cd cursor-byok-enhanced
cargo fmt --all && cargo clippy -p cursor-server --all-targets -- -D warnings
cargo test -p cursor-server

# 2. 提交、提升引擎版本并打标签
git tag -a engine-0.2.72 -m "cursor-byok-enhanced engine 0.2.72"
git push origin main engine-0.2.72

# 3. 回到本仓库更新四个构建脚本与 CI 的固定标签/commit
#    scripts/build-native*.sh、.github/workflows/test.yml
# 4. 重建五平台引擎，更新 integrity.json 的 engineVersion 与摘要
#    Windows 主机：bash scripts/engine-build-common.sh windows-host（win32-x64 + linux-x64 + linux-arm64）
#    Mac 主机：darwin-arm64 / darwin-x64 分别用 scripts/build-native.sh 与 scripts/build-native-macos-x64.sh
# 5. 创建 Release 后上传本次重建的平台资产：scripts/upload-engine-assets.sh vX.Y.Z
```

插件版本号变更时，三处必须同步：`version.js` 的 `version`（运行时实际读取）、`package.json` 的 `version`、`integrity.json` 的 `version`。官网与 GEO 文件（`demo/index.html` 与 `demo/en.html` 的 JSON-LD `softwareVersion` / 安装地址 / 页脚、`demo/llms.txt`、`demo/llms-full.txt`、`demo/sitemap.xml` 的 `lastmod`、`README.md` / `README.en.md` 的当前版本与 FAQ）也需同步，清单见 [docs/geo.md](geo.md#3-维护清单发版时同步)，`test/geo.test.js` 会校验版本一致性与结构化数据。

原生引擎版本由引擎仓库标签与 `server/src/bin/cursor-magpie-bridge.rs` 的三处字符串（`--version`、Usage、User-Agent）决定；本仓库通过 `integrity.json` 的 `engineVersion` 与各平台摘要匹配随包二进制。`verifyPackageFiles` 与 `verifyEngine` 同时校验 `version.js`、`package.json`、`integrity.json` 与原生引擎版本，任一不一致都会拒绝安装；测试中的版本断言直接从 `version.js` 读取，无需手改。

## 测试

```sh
node --test test/*.test.js
```

覆盖范围：

- **通用**：独立 CA 生成、版本配对与摘要、证书信任流程、release 复用与剪枝、release stage 不覆盖运行中版本、激活失败回退、代理设置恢复、配置校验、连接候选兜底、supervisor 状态机（首次连接、网关断线恢复、模式切换、目录热更新、外部改动暂停、引擎崩溃不触碰代理、目录持续故障保留引擎、连接文件半写入、在线保留策略）、自动清理子进程（参数、结果解析、失败与超时）、数据库清理备份与 `quick_check`、在线保留策略、日志尾部/脱敏/错误归类、Grok Build 版本兼容矩阵、分层自检、模型隐藏与单模型测试、最近调用字段与错误脱敏、版本比较。
- **Windows**：启动文件夹、Run 注册表兜底、全部自启动方式被拦截仍继续安装、双形式卸载、按需计划任务优先启动与不可用时回退、隐藏启动器与任务注册/卸载清理、Agents Window 启动入口文本/编码/参数透传、快捷方式接管与恢复、兜底入口与修复状态、真实 cscript 环境注入、Program Files 安装目录发现、Windows 非默认安装目录 Grok Build 版本发现与缓存、应用内 agent host 的桥接连接判定。
- **Linux**：systemd 单元、argv.json 注释保留、NSS 导入与信任标记、无 systemd 回退。

GitHub Actions 在 macOS、Ubuntu、Windows 三平台运行同一套语法检查与测试；Linux 额外安装 `sqlite3` 并校验固定引擎标签指向预期 commit。

Linux 平台分支可在 Debian 12 容器内完整验证（构建产物已在 `bin/linux-x64` 与 `bin/linux-arm64`）：

```sh
docker run --rm --platform linux/amd64 -v "$PWD:/work" -w /work rust:1-bookworm bash -c '
  sed -i "s|http://deb.debian.org|https://deb.debian.org|g" /etc/apt/sources.list.d/debian.sources
  apt-get update -qq && apt-get install -y -qq --no-install-recommends nodejs sqlite3 libnss3-tools ca-certificates
  node --test test/*.test.js'
```

已有正常连接时，可手动验证生命周期（不会生成模型请求）：

```sh
node test/manual-lifecycle.mjs
```

共享测试夹具与随机操作骨架位于 `test/harness/`（issue #62 批次 1/5）：`env.mjs` 隔离环境、`mock-gateway.mjs` 模拟 Magpie 网关、`fake-engine.mjs` 假子进程、`write-counter.mjs` 唯一编号写入计数、`random-ops.mjs` 种子回放与失败最小化、`basic-actions.mjs` 文件级动作池、`explore-actions.mjs` 进程级探索动作池（supervisor/控制台/执行服务/只读根/损坏配置）。用法见 [`test/harness/README.md`](../test/harness/README.md)：

```sh
node test/harness/random-ops.mjs --seed=7 --steps=50 --out=/tmp/random-ops
# 进程级探索动作池（supervisor 启停、控制台/执行服务 API、损坏配置等）
node test/harness/random-ops.mjs --seed=7 --steps=40 --pool=explore --out=/tmp/random-ops
```

夜间场景（issue #62 批次 3–5）位于 `test/nightly/`：使用真实引擎二进制（`CURSOR_BRIDGE_ENGINE_BIN` → 本机已安装版本 → 本机构建缓存），缺二进制时真实引擎场景标记 skipped。CI 通过 `node test/nightly/fetch-engine.mjs <dir>` 按 `integrity.json` 下载并校验（输出可执行文件路径），再把引擎复制到包内 `bin/`（D1 supervisor 冷启动与 F1/F4 使用）。共 12 个场景：真实引擎注入矩阵、三对照、重启恢复、SSH 模拟断连、两执行页并发、清理长稳、磁盘基线（E1–E8）、流畅度基线（D1–D6）、安装/首次配置/迁移/卸载/重装旅程（F1）、边界条件（F3）、长期累积（F4）、随机操作种子（F2，12 种子 × 40 步）。探索记录见 [`docs/exploration-2026-12-26.md`](exploration-2026-12-26.md)。

```sh
# 运行全部夜间场景并写出 reports/nightly/nightly-report.{json,md}
CURSOR_BRIDGE_ENGINE_BIN=/path/to/cursor-magpie-bridge node test/nightly/run-all.mjs --out=reports/nightly
# 只跑单个场景
node test/nightly/run-all.mjs --only=real-engine-injection --out=reports/nightly
# 流畅度/磁盘基线（写 performance-baseline.* / disk-baseline.*，按平台读取 test/nightly/baselines/<platform>/*.json 对比）
node test/nightly/run-all.mjs --only=performance-baseline --out=reports/nightly
node test/nightly/run-all.mjs --only=disk-baseline --out=reports/nightly
# 批次 5 探索场景（F1 安装旅程 / F3 边界 / F4 累积 / F2 随机操作）
node test/nightly/run-all.mjs --only=install-journey,boundary,accumulation,random-ops --out=reports/nightly
# 真实时长磁盘长跑（1/8/24h 断点；--rounds-per-hour 控制节奏，默认按首轮实测节拍全速）
node scripts/disk-soak.mjs --hours=1 --rounds-per-hour=12 --out=reports/nightly
# 按 integrity.json 下载并校验当前平台引擎（夜间流水线同款）
node test/nightly/fetch-engine.mjs /tmp/nightly-engine
```

基线文件位于 `test/nightly/baselines/<platform>/performance.json` 与 `disk.json`（`darwin-arm64` 已提交；新平台首次运行后可从报告 JSON 复制）；缺少基线时报告只记录本次指标、不失败。GitHub 宿主 runner 单 job 上限 6h，`nightly.yml` 夜间默认跑短固定负载并线性外推 1/8/24h，`workflow_dispatch` 的 `hours`（≤5h）会执行 `scripts/disk-soak.mjs` 实测。

隔离 CA 约定：`CURSOR_BRIDGE_NIGHTLY_CA_DIR` 指向含 `ca/ca.crt` 与 `ca/ca.key` 的预置目录（CI 生成并在 macOS 加入系统钥匙串信任）；macOS 本机自动复用已受信的桥接 CA；Linux 在隔离数据目录写入 `ca/trusted.json`；均不存在时执行 `--init-ca`（macOS 未受信时引擎会拒绝启动，属预期）。

## 调试

| 目标 | 方法 |
|---|---|
| 看后台状态 | `bash setup.command status`（Windows：`node install.js status`），或 Magpie → Grok Build（Cursor）· Magpie Bridge 行菜单「桥接控制台」 |
| 看桥接诊断 | macOS/Linux：`~/.config/magpie-cursor-bridge/engine.log`；Windows：`%APPDATA%\magpie-cursor-bridge\engine.log`；控制台「日志与诊断」可直接读取尾部、查看错误归类，并把脱敏诊断包写入 `data/diagnostics/` |
| 运行分层自检 | 控制台「日志与诊断」→「运行自检」；覆盖插件版本、Magpie 连接、引擎、代理端口、MITM 证书、网关目录与可选模型请求 |
| 看最近调用 | `GET /api/calls?limit=25&errors=1`；来自 `llm_calls` 的模型、耗时、token 与脱敏错误摘要 |
| 看实时执行过程 | 远程控制功能带 **Beta** 徽标：本期仅实现局域网远程控制，用于测试；公网远程控制将在后续版本实现。独立服务（不在桥接控制台内渲染，默认监听 `0.0.0.0` 供局域网访问）：控制台「远程控制」卡片（标题带 Beta 徽标与说明条）状态卡与「启动服务 / 停止服务 / 重启服务 / 刷新状态」按钮点按后写入意图 `executionService: on/off`，由桥接后台监管进程（`bridge.js supervise` + `lib/execution-service.js`，崩溃/无响应自动重启、端口变化重启、自动接管外部监听、桥接停止时一并停止；状态 `execution-service.json`、日志 `execution-service.log`）托管；`/healthz` 返回 `pid`，`/api/execution-service/restart` 停止旧进程后重新拉起托管进程（外部启动进程也可停止）；页头「远程控制」按钮（带 Beta 徽标）一键自动启动并打开浏览器（配置了预留的公网远程控制链接时优先打开该链接）；也可手动 `node control/execution-server.js`（或 `npm run execution`；默认监听 `0.0.0.0` 并读取卡片保存的端口，`--port 3590` 临时覆盖、`--host 127.0.0.1` 或 `CURSOR_BRIDGE_EXECUTION_HOST=127.0.0.1` 收紧为仅本机回环、`--open` 自动开浏览器），本机打开 `http://127.0.0.1:3590/`，同局域网设备打开 `http://<本机局域网IP>:3590/`（状态卡两行展示本机/局域网地址并在中间生成局域网二维码（`control/qr.js` 离线编码，运行中显示）；Host/Origin 仅放行回环、本机网卡地址与主机名，公共域名仍 421/403，保留令牌与 CSP）；`GET /api/execution/state?conversation=<id>` 带页面内联令牌。读取 `bridge.db` 的 runs / tool_rounds / tool_round_calls / llm_calls / messages（含无工具调用时存放在 `messages` 的最终 assistant 回复）；侧栏顶部为活跃会话栏（跨项目列出运行中主会话，点击直达），下方按项目分组（项目取 prompt 的 Workspace Path），每个项目默认 5 个主会话、点「加载更多」按 `GET /api/execution/sessions?project=&offset=&limit=` 分页；顶栏右侧主题切换按钮（`#themeToggle`，移动端列表头 `#sidebarThemeToggle`，两者共用 `.cx-theme-toggle` 与同一监听；`?theme=dark|light` 优先，其次 localStorage `bridge-execution-theme`，否则跟随系统 `prefers-color-scheme`；点击切换并持久化，显式 URL 参数同步更新）；桌面侧栏可显示/隐藏（顶栏菜单按钮，状态存 localStorage）并可拖动右缘调整宽度（`#sidebarResize` / `.cx-side-resize`，CSS 变量 `--cx-side-w`，260–560px 且保证主区至少 420px；持久化 `bridge-execution-sidebar-width`，双击/Enter 恢复 294px、方向键微调，移动端隐藏拖柄）；移动端为两级页面：项目会话列表（一级整页，列表头部吸顶，头部右侧圆形 × 按钮关闭列表并返回会话、恢复阅读位置；列表头关闭按钮通过 `closeListTarget` 回退到 `state.data.selected`，跟随模式下也不会消失；详情页顶栏左侧菜单图标按钮重新展开列表）→ 会话详情（二级，移动端顶栏单行固定：菜单按钮 · 运行状态 · 一行当前会话标题（主代理与子代理一致、超长单行省略，滚动长会话时始终可见）· 行尾右对齐的主/子代理标识与「主代理 →」切换；摘要区不再重复标题），不再固定项目栏在详情头部；详情页右下角提供仅箭头（↑/↓）的圆形「回到顶部」「回到最新」快捷按钮（无文字，运行中最新按钮 accent 提示；可拖动到任意位置并持久化 `bridge-execution-jump-position`）；子代理经 Task 卡片/标签切换，从子代理返回主代理（「主代理 →」按钮或子代理标签条「主会话」）时自动定位到该子代理对应的 Task 卡片（短暂描边高亮）。侧栏项目支持钉住/拖动排序/项目组（新建、重命名、删除、项目移入移出、未分组直列）、项目行右侧「＋」快捷新建会话、全部收起/展开、布局与折叠持久化 `bridge-execution-project-layout`；会话支持钉住/取消钉住（`pinnedSessions` 快照 + 项目内独立「钉住的会话」树，默认收起、手动点击展开，展开状态存布局 `expandedPinnedSessions`，全部收起时一并收起）与二次确认删除（`POST /api/execution/sessions/delete`，运行中 409，bridge.db 用 `deleteExecutionConversations` 清理会话/消息/运行/工具轮次等，Agent Host 走 `deleteSessions` 并返回警告）；当前主会话（含正在查看其子代理）存在关联子代理时，在侧栏该会话行下渲染可折叠缩进子代理树（`renderSessionSubagents` / `sessionSubagentInfo`，`.cx-session-subagents` / `.cx-session-subagent`，默认收起、点击头部展开/收起，展开状态持久化 `expandedSessionSubagents`；运行中优先、其余保持原顺序，选中仅高亮标记「当前」不参与排序，点击 `navigateTo` 跳转子代理）；助手/用户/思考文本中的文件引用高亮为 `.cx-file-ref`（`parseFileRef` / `appendPlainWithFileRefs` / `appendCodeWithFileRefs`），点击 `openFileRef` 通过 `GET /api/execution/file?conversation=&path=`（`readExecutionWorkspace` + `readWorkspacePreview`）读取当前工作区内文件并在全屏查看器预览/语法高亮/行号定位（realpath 边界校验，拒绝工作区外与符号链接逃逸，二进制 415，上限 1.5MB，裸文件名唯一匹配兜底、重名 409）；输入框输入 `@` 打开文件/文件夹引用菜单（`setupMentionMenu` / `mentionTokenAt`，三处挂载 `#newSessionMention` / `#composerMention` / `#composerFullscreenMention`，经 `GET /api/execution/workspace-files?conversation=&workspace=&q=` 调用 `listWorkspaceEntries` 枚举当前工作区，跳过 `node_modules`/`.git`/`dist`/`build` 等目录并限 16000 条/400ms、索引缓存 30s；选中文件插入 `@路径 `、文件夹插入 `@路径/ `，`parseFileRef` 预览时剥离前导 `@`）；`/` 与 `@` 菜单共用 `setupTokenMenu`，以 fixed 浮层（`positionFloatingMenu`）按输入框上下可用空间自动展开并限制在视口内，避免新建会话弹窗滚动容器裁剪（全屏输入仍用 `.cx-slash-dock` 底部停靠）；桌面端新建会话弹窗按 `#newSessionModal` 单独放大（`min(760px, 100%)`、提示词 `min-height: 164px`，移动端媒体查询保持全宽底部弹层）；远程控制页偏好设置（项目布局与钉住项目/会话、分组/排序/折叠/展开、主题、侧栏显隐与宽度、跳转按钮位置、输入框折叠、新建会话偏好、会话运行模式）改为服务端持久化（`control/execution-ui-settings.js`，`<config>/execution-ui-settings.json`，按 key 规范化去重写入并递增 `version`，`atomic()` 原子落盘）；接口 `GET/PUT /api/execution/settings` 与 `POST /api/execution/settings/migrate`（首次把浏览器本地旧值按键补齐，不覆盖服务端已有 key）；`/api/execution/state` 完整与 `unchanged` 响应均携带 `settingsVersion`，前端 `queueSettingSync`/`flushSetting` 防抖合并写入（`pagehide` keepalive 兜底），轮询发现版本变化后 `fetchAndApplySettings`/`applyRemoteSetting` 拉取并幂等应用（拖动侧栏/项目/跳转按钮期间延后；`localStorage` 仅作首屏缓存；新建会话弹窗打开时不打断编辑），`settingsPending` 中未提交的本地值优先且应用远端值不回声触发保存；新建会话按钮使用鼠尾草绿强调样式（`--cx-accent-wash` 底色 + `--cx-accent-line` 描边）；第二阶段控制（经本机 Cursor Agent Host daemon 的 `agent.v1.AgentHostService` Connect JSON 接口（macOS/Linux 经 Unix socket，Windows 经命名管道），`control/agent-host.js`）：侧栏「＋ 新建会话」弹层支持输入或自定义下拉选择工作区、5 种运行模式（Agent / Plan / Debug / Multitask / Ask）、模型与上下文/推理深度/Fast 参数（来自 `ListModels` 的参数定义与默认变体）及提示词，提示词 `/` 菜单可选模式、自定义命令（`.cursor/commands`、`~/.cursor/commands`）与技能（`ListSkills`，选中项作为 `selectedContext` 附加）；详情底部输入框桌面为胶囊工具条（模式/模型/上下文/推理/Fast + 上下文占用圆环，点击圆环看详情）与「全屏输入」全屏编辑层（草稿双向同步、slash 菜单、Ctrl/⌘+Enter 发送）；移动端显示设置摘要胶囊加圆环，点按摘要打开与新建会话同风格的「会话设置」底部弹窗；运行模式经 `AttachSession` 的 conversationState.mode 初始化，发送带入 `mode`/`requestedModel`，运行中可「■ 停止」经 `InterruptTurn` 中断；输入框滚动条隐藏、Fast 选项显示 开启/关闭；输入框可折叠为底部“输入消息…”胶囊条并展开（`#composerFold` / `#composerUnfold`，状态存 localStorage `bridge-execution-composer-collapsed`，折叠时移动端缩小跳转按钮偏移与 stream 底部留白）；Shell 命令卡片支持终端高亮与全屏终端（`scanCodeTokens` / `appendTerminalTokens` / `#fileViewer` terminal 模式，sh 命令词法 + 输出 terminal 词法）；文件卡片支持 MD 预览/全屏查看与代码全屏语法高亮（`#fileViewer`、`tokenizeCode`、`renderMarkdown`），Write/StrReplace 基于会话内完整读取/写入快照计算行级前后 diff（`buildFileChanges` / `computeLineDiffRows`），无快照时按片段或新增展示并注明；`cursor-root` 镜像的重复助手文本在轨迹中去重。运行中跟进消息进入 Agent Host 消息队列（`ListQueuedTurns` / `EditQueuedTurn` / `CancelQueuedTurn` / `ReorderQueuedTurns`，立即发送用 `SendAction` 的 `AGENT_HOST_SEND_DELIVERY_NOW` + `replaceQueuedTurnId`）：输入框上方队列面板显示、编辑、删除、立即发送与上下排序，`/api/execution/state` 合并 `queue` 并参与 etag，队列 API 为 `/api/execution/queue/edit|cancel|send-now|reorder`；队列编辑复用 `#composerFullscreen`（`fullscreenMode === 'queue'`，`openQueueFullscreen`，保存走 `saveQueueEdit({fromFullscreen:true})`，全屏模式禁用 slash 菜单、Esc 同步草稿回行内编辑）；`AskQuestion` 等待时经 `WatchSessionInteractions` 合并 `interactions` 到状态，回答面板停靠在输入框上方（`#askDock`，移动端高度 60dvh、桌面 min(60vh,540px)，内容区滚动、底部提交栏固定，时间线卡片仅只读摘要），提交走 `RespondToInteraction`；API：`GET /api/execution/options`、`POST /api/execution/sessions/new`、`POST /api/execution/message`、`POST /api/execution/interrupt`、`POST /api/execution/interactions/respond`、`GET /api/execution/settings`、`PUT /api/execution/settings`、`POST /api/execution/settings/migrate` |
| 检查更新 | 控制台顶部「检查更新」（强制刷新，结果显示在弹窗）；源码安装可直接「立即升级并重启」，失败原因显示在弹窗内 |
| 看 Linux 服务日志 | `journalctl --user -u local.magpie.cursor-bridge -f`，或 `~/.local/share/magpie-cursor-bridge/releases/<version>/supervisor.log` |
| 看最近模型调用 | `sqlite3 data/bridge.db "SELECT ... FROM llm_calls ORDER BY created_at_ms DESC LIMIT 10"` |
| 看 Agent 运行 | `data/bridge.db` 的 `runs`、`cursor_run_traces` |
| 按 Run 导出脱敏时间线 | `GET /api/diagnostics?run=<run_id>`（返回单 Run 报告）；`POST /api/diagnostics` 带 `{"run":"<run_id>"}` 写入 `data/diagnostics/run-<id>-<stamp>.json`；CLI：`node bridge.js run-report <run_id> [--backend=URL] [--out=file]`（引擎需提供 `GET /__byok-api__/runs/{run_id}`，即 0.2.65+） |
| 看磁盘占用与清理预览 | `GET /api/database` 的 `occupancy` 字段（数据库/WAL、日志、诊断包、备份、CA、releases、engine-cache、`bidi-dump`）；`GET /api/database/cleanup/preview?scope=traces|sessions|all|vacuum&olderThanDays=&targetBytes=&vacuum=0` 只读预览（不执行清理） |
| 协议解码失败 | 桥接会把原始报文写到 `$TMPDIR/bidi-dump-<seqno>.bin` |
| 验证 `data_binary` | 通过代理发送带 `data_binary` 字段的 `BidiAppend`，应返回业务错误而非 `not part of the captured protocol` |

**注意**：

- 默认模式下 `bridge.db` 会持续增长（本机已超过 2 GB），排查时请用 `LIMIT` 限制查询范围；切换到轻量模式后不再写入，但旧文件会保留。
- 调用日志默认保留 7 天、历史会话默认不自动清理；supervisor 启动独立子进程在线分批删除过期数据（不阻塞引擎与对话），但不执行 VACUUM。需要立即回收磁盘空间请使用控制台的手动清理。
- 手动清理在独立后台进程中执行（控制台只展示进度），刷新页面或重启 Magpie 不会中断任务；弹窗显示备份 / 删除 / 压缩 / 重启阶段与已耗时，重新打开控制台会继续显示进度或结果。
- 控制台清理前可对非 `vacuum` 范围勾选备份：`sessions` / `all` 默认勾选，`traces` 默认不勾选；备份使用 `VACUUM INTO` 快照写入 `data/backups` 并保留最近 3 份；清理后执行 `PRAGMA quick_check` 并显示结果。
