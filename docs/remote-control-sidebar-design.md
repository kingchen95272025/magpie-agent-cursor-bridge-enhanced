# 远程控制页「工作区」面板技术方案（参考 Orca 移动端会话右侧栏）

> **状态**：**已实施并通过真机实测，随 0.3.59 发布（2026-12-29，引擎 0.2.72 不变）**。设计稿 v3 经两轮子代理复核（§11.3 / §11.4）后按本文实现：`control/execution-git.js`（新增）+ `/api/execution/git/*`、`/api/execution/workspace/tree` 路由 + `control/execution-ui.js` / `execution.html` / `execution.css` 工作区面板。自动化测试：`npm test` 711 项（681 通过 / 0 失败 / 30 Windows 跳过）。真机（390×844 手机视口 + 桌面视口）验证：首页、源代码管理（diff / 暂存 / 取消暂存 / 全部暂存 / 全部取消暂存 / 放弃确认 / 提交 / 提交并推送 / 推送 / 提交记录与详情 / 分支切换 / 冲突禁用 / 轮询 / 128KiB+4000 行截断）、文件树 / 搜索 / 预览、检查项与 PR Tab 的 `gh` 未登录引导、返回手势逐级回退。
>
> **依据**：本机 Orca 客户端内置移动端界面（`/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/mobile-web` 语言包）与 3 张 Orca 移动端截图的逐项对照；当前仓库 `0.3.57`；复核时实测的 git 行为（子目录 pathspec、porcelain v2 `-z`、numstat 重命名/二进制格式、`%(worktree)` 字段、无 origin 推送、大 blob 超 `maxBuffer` 等）。
>
> **涉及代码**：`control/execution-git.js`（新增）、`control/execution-server.js`、`control/execution.html`、`control/execution-ui.js`、`control/execution.css`、`test/execution-git.test.js`（新增）、`test/execution.test.js`、`docs/remote-control.md`。不改引擎、不改 `bridge.db` schema、不改鉴权模型。
>
> **已确认决策（2026-12-29 用户确认）**：① 允许在远程页执行 git 写操作（暂存/提交/推送/拉取/放弃），破坏性操作二次确认 + 同仓库串行锁；② PR 与「检查项」（PR CI checks）纳入为 P2，`gh` 不可用时优雅降级；③ 入口为顶栏按钮 + 全屏「工作区」页（含首页 → 二级页）；④「文件」面板本轮只做浏览 + 搜索 + 预览，不做编辑/新建/重命名/删除/上传。

## 目录

1. [背景与目标](#1-背景与目标)
2. [Orca 移动端能力对照](#2-orca-移动端能力对照)
3. [范围与非目标](#3-范围与非目标)
4. [总体架构](#4-总体架构)
5. [服务端设计](#5-服务端设计)
6. [前端设计](#6-前端设计)
7. [安全设计](#7-安全设计)
8. [分阶段实施与文件清单](#8-分阶段实施与文件清单)
9. [测试计划与验收](#9-测试计划与验收)
10. [风险与缓解](#10-风险与缓解)
11. [决策记录、复核修订与待定项](#11-决策记录复核修订与待定项)

---

## 1. 背景与目标

远程控制页（`control/execution-server.js` + `control/execution-ui.js`）目前只覆盖「看会话 + 发消息 + 看文件引用/预览」：手机端无法查看当前工作区的 git 改动、文件树，无法暂存/提交/推送，也看不到分支 PR 的 CI 检查。Orca 移动端在会话右侧栏提供了一套完整的「工作区」能力（源代码管理 / 文件 / 检查项），用户在手机上即可完成常见收尾动作。

目标：在远程控制页以同样的信息架构实现「工作区」面板，保持移动端优先（手机 + Cloudflare 隧道为主场景），同时满足公网暴露下的安全边界。

验收指标（端到端）：

| 场景 | 目标 |
|---|---|
| 打开工作区面板 | 顶栏一次点击进入；首帧 ≤ 1s（本地），隧道 ≤ 2s |
| 状态刷新 | 仅面板可见时约 4s 轮询（single-flight）；写操作后立即回写最新状态（响应内嵌 `status`） |
| 更改列表 | 未提交/已暂存/冲突分区；文件行含状态字母、`+N -N`、暂存/取消暂存/放弃菜单 |
| diff | 点击文件进入差异视图（复用现有全屏 `fileViewer` 差异模式）；每侧 ≤ 128 KiB、行数 ≤ 4000，超出截断提示 |
| 文件 | 目录树懒加载、搜索文件、点击预览（复用现有 `fileViewer`） |
| 检查项（P2） | PR 与 CI 检查分组（失败/等待/通过/中性）；`gh` 缺失或未登录时展示引导而非报错 |
| 返回手势 | 手机系统返回逐级回退：文件预览/确认框 → 二级页 → 工作区首页 → 会话 |
| 安全 | 新接口继承现有 Host/Origin/Cookie/TOTP/token 守卫；新面板不接受客户端路径参数；写操作有状态白名单、路径校验、二次确认与并发/速率约束（威胁模型见 §7.2） |

---

## 2. Orca 移动端能力对照

依据 Orca Mobile 内置语言包（`sourceControl` / `files` / `pullRequest` 等分组）与截图，逐项对照本方案：

| Orca 移动端能力 | 本方案 | 阶段 |
|---|---|---|
| 工作区首页：源代码管理 / 文件 / 检查项 三个入口 | 顶栏按钮 → 全屏「工作区」首页，同三入口（**未提交数/检查状态徽标为本方案增强**，Orca 截图首页无徽标） | P0（检查项入口先展示引导态） |
| 源代码管理 · 分支头：当前分支、切换分支、`已是最新 / 落后 N / N 个未推送 / 未发布` | 分支胶囊 + 同步状态文案；分支切换（P1）；`无分支`/`未诞生`（unborn）状态提示 | P0 只读 / P1 写 |
| 源代码管理 · 更改 / PR 两 Tab | 「更改」Tab（P0）；「PR」Tab（P2，**缩减版**：PR 摘要 + 检查项 + 外链，不含评审/评论/合并） | P0 / P2 |
| 文件行：状态字母（U/M/A/D/R）、`+N -N`、行内暂存 `+` / 取消暂存 / 放弃 | 同款行布局；`+` 暂存、`−` 取消暂存、`⋯` 行内菜单「放弃」；**全部暂存 / 全部取消暂存** | P0 / P1 |
| 点击文件看 diff（staged / unstaged / commit） | 复用 `fileViewer` 的 diff 模式（before/after 文本 → 客户端 diff + 高亮） | P0 |
| 底部提交信息 + `全部暂存` / `提交` | 底部固定操作栏（无暂存时主按钮为「全部暂存」，有暂存时为「提交」） | P1 |
| 提交并推送 / 推送 / 拉取 / 同步 / 发布分支 | 分支头主操作按状态切换：拉取 / 推送 / 同步 / 发布分支；不做强制推送；detached/unborn 隐藏 | P1 |
| 提交记录与提交详情 | 「提交记录」二级页 + 「提交」详情页（文件列表 → diff） | P1 |
| 文件页：目录树（懒加载）、状态徽标、忽略标记、搜索文件、预览 | 同款目录树 + 搜索 + 复用文件预览；**不做编辑/新建/改名/删除/上传** | P0 |
| 检查项：PR 关联、CI checks 分组（失败/等待/通过/中性）、在网页上打开 | P2 通过 `gh` CLI 读取；不可用时引导安装/登录 | P2 |
| 创建 PR、冲突解决编辑器、提交信息 AI 生成、内容搜索（在文件中）、端口/终端、完整评审面板 | 本轮不做 | — |

---

## 3. 范围与非目标

**范围内**

- `control/execution-git.js`（新增）：git 执行层（状态、diff、暂存/提交/推送/拉取/分支/历史）+ 可注入的命令执行器，纯 Node 内置模块。
- `control/execution-server.js`：新增 `/api/execution/git/*`、`/api/execution/workspace/tree` 路由，复用 `readExecutionWorkspace(database, conversation)`；沿用现有鉴权与信封。
- `control/execution.html` / `control/execution-ui.js` / `control/execution.css`：顶栏入口、全屏工作区面板（首页/源代码管理/文件/检查项/提交记录/提交详情/分支列表）、返回手势接入、轮询与刷新、确认弹窗复用。
- 测试：`test/execution-git.test.js`（临时 git 仓库夹具）+ `test/execution.test.js` 中路由与前端源码断言。
- 文档：`docs/remote-control.md` 增加使用说明；`CHANGELOG.md` 随发版更新。

**非目标（本轮不做）**

- 文件写操作（编辑保存、新建/重命名/删除、上传到工作区）。
- 强制推送（`--force-with-lease`）、`reset --hard`、删除分支、rebase/merge/cherry-pick 操作入口（仅**展示**正在进行的合并/变基/挑选状态与冲突文件）。
- 冲突解决编辑器（冲突文件可看 diff，解决在桌面端完成）。
- **嵌套仓库发现**：工作区不在 git 仓库内（`git -C workspace rev-parse --show-toplevel` 失败）时，不向下寻找子目录仓库，源代码管理显示「不可用」。
- **非 UTF-8 文件名**的写操作：这类条目只读展示（替换字符 + 标记），不可暂存/放弃/切换（见 §7.11）。
- 内容搜索（在文件中）、提交信息 AI 生成、PR 创建与编辑、PR 评审/评论/合并、GitLab 专有面板（经 `gh` 只能读 GitHub，GitLab 归入后续）。
- 不改 `bridge.db` schema、不改鉴权模型、不改隧道/服务托管逻辑、不改引擎。

---

## 4. 总体架构

### 4.1 分层

```
┌───────────────────────────── 前端（execution-ui.js / execution.html / execution.css）─────────────────────────────┐
│  顶栏入口 #workspaceOpen → 全屏浮层 #workspacePanel（z-index 65，低于 .cx-modal 70 与 fileViewer 110）            │
│    view 栈：hub → {source, files, checks} → {commits, commit, branches}                                          │
│    复用：trackOverlayOpen/Closed（返回手势，唯一 token）、fileViewer（diff/预览）、computeLineDiffRows/          │
│          tokenizeCode、confirmModal（放弃确认）、el()/svgIcon/apiFetch/authHeaders                                │
│    独立轮询：仅面板可见时 ~4s 拉 status（single-flight）；打开/操作后立即刷新；关闭即停                            │
└───────────────┬───────────────────────────────────────────────────────────────────────────────────────────────┘
                │ /api/execution/git/*  /api/execution/workspace/tree  /api/execution/file  /api/execution/workspace-files
┌───────────────▼───────────────────────────── 服务端（execution-server.js）───────────────────────────────────────┐
│  现有守卫：Host / Origin / Cookie / TOTP / token header（新路由位于 tokenMatches 之后）                            │
│  工作区解析：conversation → readExecutionWorkspace(database, conversation) → realpath + 目录校验                  │
│  新增路由：git/status | git/diff | git/stage | git/unstage | git/discard | git/commit | git/push | git/pull |    │
│            git/sync | git/log | git/commit | git/branches | git/checkout | git/fetch | git/pr | workspace/tree   │
└───────────────┬───────────────────────────────────────────────────────────────────────────────────────────────┘
                │ 调用（纯函数导出，可单测；runner 可注入）
┌───────────────▼───────────────────────────── git 执行层（execution-git.js）──────────────────────────────────────┐
│  runGit(repoRoot, args) → execFile('git', ['-C', repoRoot, '--literal-pathspecs', '-c', 'core.fsmonitor=false', …])│
│  路径基准：对外=工作区相对 POSIX 路径；对内=仓库根相对路径（全部 git 命令 -C repoRoot 执行）                        │
│  porcelain=v2 -z 解析 / numstat 汇总 / bounded blob diff / 每仓库串行队列 / 超时与输出上限 / 环境白名单           │
│  P2：runGh(repoRoot, args) → findExecutable 定位 gh，可用性探测与缓存                                            │
└───────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
                │
          工作区目录（git 仓库，与 Cursor Agent 共用）
```

### 4.2 设计原则

1. **复用优先**：文件预览/差异渲染/返回手势/确认弹窗/主题与缩放体系全部复用现有实现，只补「工作区面板」这一层新 UI 与 git 执行层。
2. **服务端解析工作区**：新面板接口只接受 `conversation` + 相对路径，不接受 `workspace` 参数；工作区路径由 `bridge.db` 会话元数据解析。**同时如实说明：`conversation` 不是权限边界**（持有效连接凭据者本就可经既有 `sessions/new` 指定任意目录、经 `workspace-files?workspace=` 搜索任意目录），真正的边界是连接密钥/动态密码 + Cookie/TOTP + Origin/Host + token 头（详见 §7.2）。
3. **读写分离、写操作最小集**：读接口无副作用可缓存；写接口串行、有超时、可确认、按状态白名单执行、无强制/历史重写操作。
4. **薄模块**：git 层一个模块承载，不再拆「status/diff/mutation 三个类」；命令执行器可注入（测试不依赖真实 `gh`）。
5. **独立生命周期**：工作区面板的轮询与请求不进入主页面 1s/SSE 循环，关闭面板即释放。

---

## 5. 服务端设计

### 5.1 模块与命令执行约束（`control/execution-git.js`）

- 统一执行入口：

```js
runGit(repoRoot, args, {timeout = 8000, maxBuffer = 2 * 1024 * 1024, runner = execGit} = {})
// 内部：execFile('git', ['-C', repoRoot, '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], {timeout, maxBuffer, windowsHide: true, env: gitEnv()})
```

- 约束：
  - **永远 `execFile` + 参数数组**，不拼 shell 字符串，不做任何字符串插值到参数里；所有 pathspec 前面加 `--`。
  - **所有 git 命令 `-C repoRoot`**（不是 `-C workspace`）：pathspec、`rev:path`、`:path` 统一以仓库根为基准，避免 cwd 与 pathspec 基准不一致（见 §5.2）。
  - `--literal-pathspecs`：禁用 pathspec magic 与通配符展开（不靠字符拒绝，兼容 `app/[id]/page.tsx` 这类合法文件名；仅保留 §5.2 的 `:`/`-` 开头拒绝，防止参数歧义）。
  - `-c core.fsmonitor=false`：防止仓库本地配置在 `git status` 时执行命令（`core.fsmonitor`）。
  - `git commit` / `git push` 加 `--no-verify`（跳过 pre-commit / commit-msg / pre-push）；其余钩子（`prepare-commit-msg`、`post-commit`、`post-checkout`、`post-merge` 等）仍可能执行——本机仓库可信前提下接受，文档明示（见 §7.7）。
  - **可执行文件解析**：`git` 与 `gh` 都用 `findExecutable(['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git', 'git'])` 方式解析（`lib/platform.js:40`；GUI/launchd 启动的 PATH 常缺 `/opt/homebrew/bin`、`/usr/local/bin`），避免 `ENOENT` 误判。
  - **环境变量白名单（按平台）**（不透传整个 `process.env`）：
    - POSIX：`PATH`、`HOME`、`USER`、`LOGNAME`、`TMPDIR`、`SSH_AUTH_SOCK`、`SSH_AGENT_PID`、`HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY`（大小写均保留）；
    - Windows：`PATH`、`SystemRoot`、`windir`、`ComSpec`、`PATHEXT`、`USERPROFILE`、`USERNAME`、`HOMEDRIVE`、`HOMEPATH`、`APPDATA`、`LOCALAPPDATA`、`TEMP`、`TMP`、`SSH_AUTH_SOCK`、代理变量（缺 `APPDATA` 会让 `gh` 找不到 `hosts.yml`、缺凭据变量会让 push/pull 鉴权失败）；
    - 固定值：`GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0`、`LC_ALL=C`、`LANG=C`；
    - `gh` 子进程额外增加：`GH_TOKEN`、`GITHUB_TOKEN`、`GH_HOST`、`GH_CONFIG_DIR`、`GH_PROMPT_DISABLED=1`、`NO_COLOR=1`。
  - 超时：本地操作 8s；网络操作（pull/push/sync）45s；fetch 30s；`gh` 15s；也受整体请求超时约束（Cloudflare 隧道 100s 内）。
  - 输出上限：普通命令 `maxBuffer` 2MB；blob 读取不使用 `git show` 整块读取，而是 `git cat-file -s` 预检大小 + 有界流式读取（见 §5.3.2）；`git status` 输出溢出时降级为 `--untracked-files=normal` 并标 `truncated: true`，不直接 500。
  - 错误映射（`code` → 中文提示）：`ENOENT` → 424 `git_unavailable`（未安装 git）；`not_a_repo`（工作区不在 git 仓库内）；`index_locked`（`index.lock` 存在：仓库正被其他进程操作，请稍后重试）；`nothing_staged`；`nothing_to_commit`；`staged_outside_workspace`；`conflicts_unresolved`（冲突未解决，禁止全部暂存/提交等）；`diverged`（已分叉，`pull --ff-only` 不可用）；`path_not_in_status`；`unsupported_path`；`no_remote`；`no_upstream` / `no_branch`；`non_fast_forward`；`auth_failed`；`timeout` → 504 `git_timeout`；`output_too_large` 等。
  - **每仓库串行队列**：`Map<repoRootReal, Promise>` 链式排队写操作；任务统一 `finally` 清理并保持链路存活（单个任务失败不能毒化后续队列）。
  - **远程操作互斥**：入口统一判定——只要该仓库的远程操作**已开始或已在队列中**，任何写请求（含本地写）立即返回 `409 {code:'remote_operation_in_progress'}`；远程操作结束（成功/失败/超时）在 `finally` 清除标记。
  - **已认证写请求速率约束**：现有代码只有登录失败节流，没有已认证请求限速；新增内存滑动窗口（按既有 `authClientId` 客户端标识，写接口 60 次/分钟，超限 429），并在文档如实说明（不是「沿用现有鉴权限速」）。
  - **读请求 single-flight**：`status` / `workspace/tree`（按 dir）/ `git/pr` 同一 key 的并发请求复用同一个在途 Promise；**读接口同样限流与限并发**：按 `authClientId` 读 token bucket（180 次/分钟）+ 全局 git/gh 子进程并发上限 4（信号量，超限排队/429），防止不同 query（不同 sha/dir）绕过 single-flight 放大子进程。
  - **测试注入**：命令执行器与 `createExecutionServer` 的 `gitRunner`/`ghRunner` 选项可注入，供模块级与路由级测试模拟 `ENOENT`/`gh` 各分支（见 §9.1）。
- 只读函数导出（便于单测）：`readGitStatus`、`readGitDiff`、`readGitLog`、`readGitCommit`、`listGitBranches`、`readPullRequest`（P2）；写函数：`stagePaths`、`unstagePaths`、`discardPaths`、`commitChanges`、`pushBranch`、`pullBranch`、`syncRepo`、`checkoutBranch`、`fetchRemote`（P2）。

### 5.2 路径基准与校验（v2 重写）

- **工作区来源**：路由层 `resolveWorkspace(conversation)` = `readExecutionWorkspace(database, conversation)`；需为存在的目录（realpath 后校验 `isDirectory`）。子代理/子会话由前端传主会话 `conversationId`（与现有 `openFileRef` 同一取法：`navigation.parent.conversationId || activeId || trace.conversation.id`）。
- **仓库根发现**：`git -C workspace rev-parse --show-toplevel`。该命令只向上解析，因此 `repoRoot` 必然是 `workspace` 本身或其祖先；失败即 `409 not_a_repo`（工作区不在 git 仓库内；嵌套仓库不支持，见 §3）。同时读取 `git rev-parse --absolute-git-dir` 用于隔离（见下）。
- **两套路径基准（v1 的核心错误已修正）**：
  - **对外（API / 前端 / 错误文案）**：工作区相对 POSIX 路径，如 `control/execution.js`。
  - **对内（所有 git 参数）**：仓库根相对 POSIX 路径。换算：
    - `prefix = path.relative(repoRootReal, workspaceReal).split(path.sep).join('/')`（`workspace === repoRoot` 时为空串）。
    - 显示 → 仓库：`repoPath = prefix ? `${prefix}/${displayPath}` : displayPath`；校验 `repoPath` 不以 `..` 开头、不越出 `prefix`。
    - 仓库 → 显示：仅保留位于 `prefix/` 前缀下的条目，截去前缀；不在前缀内的状态条目**丢弃**（子目录会话不显示、不操作仓库其他部分）。
  - **所有 git 命令 `-C repoRoot`**：pathspec（`-- <repoPath>`、`-- <prefix>` 或 `.`）、`rev:path`、`:path` 全部使用仓库根相对路径。
  - `git status` 在仓库根运行、输出仍是仓库根相对路径，由服务端按 prefix 过滤/裁剪后返回前端。
- **输入校验**（`normalizeRelPaths(workspaceReal, paths)`）：
  - 相对路径、长度 ≤ 1024、无 `\0` 与控制字符；
  - 按平台分隔符与 `/` 归一后（`path.normalize`），拒绝绝对路径、`..` 段（含 Windows `..\`）、以 `-` 开头、以 `:` 开头（pathspec magic）；**不拒绝 `*` `?` `[` `]` 等字符**（`app/[id]/page.tsx`、`[...slug]` 是合法文件名，通配与 magic 由全局 `--literal-pathspecs` 关闭，不靠字符拒绝）；
  - `path.resolve(workspaceReal, rel)` 后校验位于 `workspaceReal` 内（词法），写/删/读再 `realpath` 校验（见 §7.4）；**写操作拒绝目录**（「全部暂存/全部取消暂存」走显式 `all:true` 与 prefix）；**目录型入口**（`workspace/tree?dir=`）另用 `normalizeTreeDir`：同一套词法校验但允许目录（空串 = 工作区根），`realpath` 后在 `workspaceReal` 内；
  - 拒绝任何 realpath 落在 `absolute-git-dir`（`.git` 目录或 worktree 的 gitdir）内的路径；同时拒绝任一路径段名为 `.git`（linked worktree 的 `.git` 是普通文件、realpath 不在 gitdir 内，需按名字拒绝）；
  - 批量上限 200 个路径；
  - 已跟踪但工作区已删除的文件：`realpath` 会 ENOENT，改用**父目录 realpath** 校验（确保原路径位于工作区内）。
- **非 UTF-8 文件名**：git 输出按 Buffer 读取；`Buffer.toString('utf8')` 后重新编码比对，若字节不一致（非法 UTF-8）→ 该条目 `unsupported: true`，界面只读展示（替换字符），写操作（暂存/取消暂存/放弃/diff 请求）返回 `409 unsupported_path`（不提供十六进制令牌往返，避免破坏既有路径契约；有需求再立项）。
- **分支名 / SHA 校验**：分支名禁止以 `-` 开头、空白与控制字符，并用 `git check-ref-format --branch <name>` 判定且必须存在于本地分支列表；SHA 必须 `^[0-9a-f]{4,40}$` 且 `git rev-parse --verify <sha>^{commit}` 成功。

### 5.3 接口契约

统一约定：全部位于 `/api/execution/` 前缀，继承现有 `Host/Origin/Cookie/TOTP/token` 守卫；`cache-control: no-store`；大文本 gzip（`sendJson` 已实现）。错误统一 `{ok:false, error, code}`（写操作在命令已执行后失败/超时且可读取时，附 `status` 最新快照，便于前端判断「是否其实已成功」）：

- 400 `invalid_request`（参数格式非法：`..`、控制字符、`-`/`:` 开头、超长等）
- 401 / 403 / 429 / 503（既有鉴权语义）；403 `path_outside_workspace`（越界路径，与既有 `/api/execution/file` 的 403 风格统一）
- 404 `workspace_not_found`、`file_not_found`、`commit_not_found`
- 409 `not_a_repo`、`nothing_staged`、`staged_outside_workspace`、`conflicts_unresolved`、`diverged`、`path_not_in_status`、`unsupported_path`、`index_locked`、`operation_in_progress`、`remote_operation_in_progress`、`non_fast_forward`、`no_remote`、`no_upstream`、`no_branch`
- 415 `unsupported_media_type`（写接口非 `application/json`）
- 424 `git_unavailable`（未安装 git）
- 504 `git_timeout`

写操作成功后统一返回最新状态快照：`{ok:true, ..., status: <同 git/status 的 data>}`（写后先失效 status 缓存再取）；失败且命令可能已生效（超时/网络中断）时也尽量附 `status`。

#### 5.3.1 `GET /api/execution/git/status?conversation=`

```json
{
  "ok": true,
  "workspace": "/abs/workspace",
  "repo": {
    "root": "/abs/workspace",
    "branch": "master",
    "detached": false,
    "unborn": false,
    "head": "abc1234",
    "upstream": "origin/master",
    "ahead": 0,
    "behind": 0,
    "unpublished": false,
    "state": "uptodate"
  },
  "operation": {"kind": "", "conflicts": 0},
  "files": {
    "unstaged": [{"path": "control/execution.js", "status": "M", "additions": 68, "deletions": 9, "binary": false, "untracked": false}],
    "staged": [{"path": "docs/a.md", "status": "A", "additions": 12, "deletions": 0, "binary": false}],
    "conflicted": [{"path": "src/x.js", "status": "U"}]
  },
  "totals": {"unstaged": 2, "staged": 1, "conflicted": 0, "additions": 80, "deletions": 9},
  "truncated": false
}
```

- `state`：`uptodate | ahead | behind | diverged | unpublished | unborn | detached | nostatus`。
  - `detached`：`# branch.head (detached)`；`unborn`：空仓库（`# branch.oid (initial)`，无提交）；`unpublished`：有分支无 upstream；`nostatus`：无法获得分支信息。
  - 文件条目支持 `origPath`（重命名来源）与 `unsupported: true`（非 UTF-8 文件名）。
- 解析来源：`git status --porcelain=v2 --branch -z --untracked-files=all`：
  - **`-z` 下分支头也是 NUL 结尾**；分支头 `# branch.head/upstream/ab` 需按 NUL 切分解析；`# branch.oid (initial)` 表示空仓库。
  - 普通项 `1 XY ... path`、重命名/复制项 `2 XY ... Xscore path\0origPath`、冲突项 `u XY ... path`、未跟踪 `? path`。
  - `git diff --numstat -z`（未暂存）与 `git diff --cached --numstat -z`（已暂存）；重命名记录为 `added\tdeleted\t\0old\0new\0`，二进制为 `-\t-\tpath\0`，需按格式解析。
- 状态字母：`U`（未跟踪，对齐 Orca 截图的 U +375）、`M`、`A`、`D`、`R`、`C`、`T`；冲突单独列表（`status: 'U'` 表示 unmerged，界面用「冲突」分区区分，不与未跟踪的 U 混淆）。
- 未跟踪文件行数：**预算化**——最多统计 30 个未跟踪文件、单文件最多读 128 KiB（异步读取），结果按 `(path, size, mtimeMs)` 缓存；超出预算或超大文件 `additions: null`（界面不显示行数）。
- `operation.kind`：通过 `git rev-parse --git-path MERGE_HEAD` / `rebase-merge` / `rebase-apply` / `CHERRY_PICK_HEAD` 判定 `merge | rebase | cherry-pick | ''`（兼容 linked worktree 的 `.git` 文件）；`conflicts` = unmerged 条目数。
- 缓存：按 `realpath(repoRoot)` 缓存**未裁剪的仓库根原始 status** + single-flight（TTL 2s，用于并发合并与短时间重复请求，不是「减少轮询开销」——轮询间隔 4s 大于 TTL）；每次响应按请求工作区的 prefix 现算过滤/裁剪（避免同仓库不同子目录会话互相拿到错误结果）；写操作后失效同仓库缓存。
- 溢出降级：`status` 输出超过 `maxBuffer` 时用 `--untracked-files=normal` 重跑并返回 `truncated: true`，不 500。此模式下未跟踪目录以单条 `? dir/` 出现（标 `untrackedDir: true`），前端不对其做行数/diff/逐文件放弃。

#### 5.3.2 `GET /api/execution/git/diff?conversation=&path=&scope=&commit=`

`scope` ∈ `unstaged | staged | untracked | commit`（默认 `unstaged`；`commit` 需 `commit=<sha>`）。

```json
{
  "ok": true,
  "path": "control/execution.js",
  "origPath": "",
  "scope": "unstaged",
  "binary": false,
  "truncated": false,
  "before": "...",
  "after": "...",
  "note": ""
}
```

- **取值规则**（路径均为仓库根相对 `repoPath`）：
  - `staged` = `HEAD:repoPath` → `:repoPath`（index；**unborn 仓库无 HEAD，before 为空**）；`unstaged` = `:repoPath` → 工作区文件；`untracked` = 空 → 工作区文件；`commit` = `<sha>^1:repoPath` → `<sha>:repoPath`（根提交 before 为空）。
  - 删除文件 after 为空；新增 before 为空。
  - **重命名**：status 条目自带 `origPath`；请求可带 `origPath`，服务端必须与当前 status/`git diff -M --name-status -z`（commit 为 `git diff-tree -M --name-status -z -r <sha>^1 <sha>`；根提交用单参数 `git diff-tree --root -M --name-status -z -r <sha>`）解析结果一致才采用（不直接信任客户端）；before 取 `origPath`，响应回显 `origPath`。
- **大小与截断（v2 修订）**：双侧各上限 **128 KiB**（不是 512 KiB）。读 git blob 不用 `git show`（大 blob 会直接撞 `maxBuffer`），改用 `git cat-file -s <rev>:<path>` 预检 → `git cat-file blob` 有界流式读取（`spawn` 收集到上限即 kill），超出 `truncated: true`、`note = '差异过大，仅显示前 N 字节'`；工作区侧文件（`unstaged`/`untracked` 的 after）同样 `realpath` 边界校验 + 有界读取，不整块 `readFileSync`。
- 含 NUL 的前 8 KiB 判定 `binary: true`（界面显示「二进制文件，不支持文本差异」）。
- 前端用 `computeLineDiffRows(before, after)` + `tokenizeCode` 渲染（复用 `viewerDiff` 思路），并对 diff 行数设上限 **4000 行**（`openFileViewer` 新增 `rowCap` 透传给 `appendDiffRows` 的 `cap`；现有 `renderFileViewer` 调用未传 cap，实现时补上），超出显示截断提示。

#### 5.3.3 写操作（POST，JSON body 含 `conversation`，要求 `content-type: application/json`，否则 415）

| 路由 | body | 行为与约束 |
|---|---|---|
| `POST /api/execution/git/stage` | `{conversation, paths?: string[], all?: boolean}` | **冲突守卫**：存在 unmerged 条目（`operation.conflicts > 0`）时，`all:true` 与冲突路径一律 409 `conflicts_unresolved`（不把冲突标记暂存为已解决）。`paths`：逐文件 `git add -A -- <repoPaths>`；`all`：`git add -A -- <prefix 或 '.'>`。路径经 §5.2 校验且须存在于当前 status（否则 409 `path_not_in_status`）。成功返回 `{ok:true, status}` |
| `POST /api/execution/git/unstage` | `{conversation, paths?: string[], all?: boolean, origPath?}` | **冲突守卫**：`all:true` 或冲突路径 → 409 `conflicts_unresolved`（`git restore --staged` 对 unmerged 条目会报错）。`paths`：`git restore --staged -- <repoPaths>`；**重命名须同时传新旧路径**（该 path 在 status 中带 `origPath` 时一并传入；请求可带 `origPath` 但以服务端 status 核验）；`all`：`git restore --staged -- <prefix 或 '.'>`；**unborn 仓库回退 `git rm --cached -r -- <prefix 或 '.'>`**。成功返回 `{ok:true, status}` |
| `POST /api/execution/git/discard` | `{conversation, paths: string[]}` | **状态白名单**：只接受当前 status 中 `unstaged` ∪ `untracked` 的路径（已暂存文件需先取消暂存；同时有已暂存+未暂存改动的 MM 文件允许放弃未暂存部分；**冲突/unmerged 条目不在白名单**）。已跟踪文件：`git restore --worktree -- <repoPath>`（从 index 还原工作区）；未跟踪文件：校验为工作区内的普通文件（`lstat`，拒绝目录/符号链接/越界/gitdir 内/`.git` 段）后 `fs.unlink`。**不支持 `all`**，必须前端二次确认（列出文件，标明未跟踪将删除）。白名单在 `withRepoLock` 内**实时** status 上判定（绕过 2s 缓存，避免桌面端刚暂存的文件被当作未跟踪删除）。不在白名单 → 409 `path_not_in_status`。成功返回 `{ok:true, status}` |
| `POST /api/execution/git/commit` | `{conversation, message}` | **冲突守卫**：存在 unmerged 条目 → 409 `conflicts_unresolved`。`message.trim()` 1–5000 字符、拒绝 `\0`（400）；**index 模式，不带 pathspec**：先校验工作区前缀内的已暂存文件非空否则 409 `nothing_staged`；再校验**全量已暂存条目（含重命名的旧路径与新路径）全部落在工作区前缀内**——用 `git diff --cached --name-status -z`（或 `--no-renames --name-only -z`）解析（`--name-only` 在重命名时只给新路径，会漏掉旧路径）；prefix 为空时 pathspec 用 `.` 或省略。越界 → 409 `staged_outside_workspace`（提示先在桌面端处理）。`git commit --no-verify --message=<message>`（单参数，避免 `-` 开头歧义）。成功返回 `{ok:true, status, commit:{sha, subject}}` |
| `POST /api/execution/git/push` | `{conversation}` | 需要分支（detached/unborn → 409 `no_branch`）。有 upstream：`git push --no-verify`；无 upstream：解析发布远端（`git config --get branch.<name>.remote` → 否则 `git remote`：有 `origin` 用 `origin`，否则唯一 remote；多个无 origin → 409 `no_remote`），`git push --no-verify -u <remote> HEAD`。超时 45s。成功返回 `{ok:true, status}` |
| `POST /api/execution/git/pull` | `{conversation}` | 需要 upstream（否则 409 `no_upstream`）；`git pull --ff-only`（非快进 → 409 `non_fast_forward`）；超时 45s。成功返回 `{ok:true, status}` |
| `POST /api/execution/git/sync` | `{conversation}` | 若 `state === 'diverged'` 直接 409 `diverged`（`pull --ff-only` 在分叉时必然失败）；否则 `pull --ff-only`，成功且 ahead > 0 再 `push`；任一步失败即返回错误与最新 `status`（P1 可选 API；UI 默认不展示「同步」按钮） |
| `POST /api/execution/git/checkout` | `{conversation, branch}` | 校验分支名与本地存在性；`git switch <branch>`；分支被其他 worktree 占用/git 拒绝（会覆盖本地改动）时透传为 409 并带 git 可读信息。成功返回 `{ok:true, status}` |
| `POST /api/execution/git/fetch` | `{conversation}` | `git fetch --prune`（P2，显式刷新 ahead/behind；超时 30s）；成功返回 `{ok:true, status}` |

所有写操作在 `withRepoLock(repoRootReal, fn)` 内串行；写后失效该仓库的 status/log/pr 缓存；失败/超时响应在可读取时附带最新 `status`。

#### 5.3.4 `GET /api/execution/git/log?conversation=&limit=&skip=`

```
limit 1–50（默认 20），skip 0–10000
{ok:true, commits:[{sha, short, subject, author, date, isHead}], ahead, hasMore}
```
来源：`git log --format=%H%x1f%an%x1f%at%x1f%s%x1e -n <limit+1> --skip=<skip>`；空仓库（unborn）或 `HEAD` 不存在时**返回空列表**而不是报错；`isHead` 由 `git rev-parse HEAD` 比对；`ahead` 用于「未推送 N」标记。

#### 5.3.5 `GET /api/execution/git/commit?conversation=&sha=`

```
{ok:true, commit:{sha, short, subject, body, author, date, parents:[...]},
 files:[{path, status:'M|A|D|R', additions, deletions, binary}], pushed:true|false|null}
```
来源：按父提交数分支：普通/合并提交 `git diff-tree -r --numstat --no-commit-id <sha>^1 <sha>`（**合并提交以第一父为基准**，与 diff 的 `sha^1` 口径一致）；根提交用单参数 `git diff-tree --root -r --numstat --no-commit-id <sha>`（`<sha>^ <sha>` 对根提交无效）。文件状态字母另取 `git diff-tree ... --name-status -z`（`--numstat` 不含状态）；文件路径裁剪到工作区前缀；`pushed`（P2 可选）= `git merge-base --is-ancestor <sha> @{upstream}`（无 upstream 为 null）。

#### 5.3.6 `GET /api/execution/git/branches?conversation=`

```
{ok:true, current:"master", branches:[{name, current, upstream, occupiedBy:""}]}
```
来源：`git branch --format=%(refname:short)%x1f%(HEAD)%x1f%(upstream:short)`（**不用 `%(worktree)`，git 2.39 无此字段**）+ `git worktree list --porcelain` 解析各分支所属 worktree 路径；`occupiedBy` 非空（且不等于当前 repoRoot）表示被其他 worktree 占用，界面禁用切换。

#### 5.3.7 `GET /api/execution/git/pr?conversation=&fresh=1`（P2，经 `gh` CLI）

```json
{
  "ok": true,
  "available": true,
  "reason": "",
  "message": "",
  "pr": {
    "number": 63, "title": "...", "state": "OPEN", "url": "https://github.com/...",
    "headRefName": "master", "baseRefName": "main", "isDraft": false,
    "mergeable": "MERGEABLE", "reviewDecision": "", "updatedAt": "...",
    "checks": {
      "state": "failing",
      "failing": [{"name": "test", "workflow": "ci", "status": "COMPLETED", "conclusion": "FAILURE", "url": "..."}],
      "pending": [], "passed": [], "neutral": [{"name": "lint", "conclusion": "SKIPPED", "url": "..."}]
    }
  }
}
```

- 执行：`gh` 路径用 `findExecutable(['/opt/homebrew/bin/gh', '/usr/local/bin/gh', 'gh'])`（`lib/platform.js:40` 已有；launchd/GUI 启动的 PATH 可能不含 `/usr/local/bin`）；`gh pr view --json number,title,state,url,headRefName,baseRefName,isDraft,mergeable,reviewDecision,updatedAt,statusCheckRollup`（cwd = repoRoot，超时 15s，env 见 §5.1）。
- **`statusCheckRollup` 两种形态归一化**：
  - CheckRun：`{name, workflowName, status, conclusion, detailsUrl}`；
  - StatusContext：`{context, state, targetUrl}` → `name = context`、`url = targetUrl`，状态按 `state` 映射。
  - 分组：**失败**（`FAILURE`/`ERROR`/`TIMED_OUT`/`ACTION_REQUIRED`/`STARTUP_FAILURE`）、**等待**（`status != COMPLETED` 或 `state` 为 `PENDING`/`EXPECTED`）、**通过**（`SUCCESS`）、**中性**（`NEUTRAL`/`SKIPPED`/`CANCELLED`/`STALE`）。`checks.state` 取 `failing | pending | passing | neutral | none`（优先级 failing > pending > neutral > passing > none）。
- 降级：`gh` 不存在（`ENOENT` → `reason:'gh_missing'`，提示安装 GitHub CLI）；未登录（stderr 含 auth / `HTTP 401` / `Bad credentials` / `not logged into` → `gh_unauthenticated`，提示 `gh auth login`）；无 GitHub remote → `no_github_remote`；其他错误 → `error` + message。均返回 `200 {ok:true, available:false, ...}`。
- 无 PR：`gh pr view` 对「当前分支无 PR」通常退出码 1，需按 stderr 文案（如 `no pull requests found` / `could not resolve to a PullRequest`）识别为 `available:true, pr:null`，不落到 `error`。
- 缓存 60s（按 repoRoot + branch），commit/push 后失效；`fresh=1` 绕过缓存但设**最小刷新间隔 10s**，并与普通请求共用 single-flight。

#### 5.3.8 `GET /api/execution/workspace/tree?conversation=&dir=`

```json
{
  "ok": true,
  "workspace": "/abs/workspace",
  "dir": "control",
  "entries": [
    {"name": "pwa", "path": "control/pwa", "type": "dir", "ignored": false},
    {"name": "execution.js", "path": "control/execution.js", "type": "file", "size": 61234, "ignored": false},
    {"name": "link", "path": "control/link", "type": "symlink", "ignored": false}
  ],
  "truncated": false
}
```

- 单层列举（懒加载）：`fs.promises.readdir(path.join(workspaceReal, dir), {withFileTypes: true})`；排序：目录在前、按名称 `localeCompare`；文件带 `size`。
- **目录边界校验**：`dir` 经 §5.2 的 `normalizeTreeDir`（允许目录）校验后 `realpath` 并确认位于 `workspaceReal` 内（越界 403）；返回条目中的符号链接标为 `type: 'symlink'`，**不在树中跟随展开**。
- **不套用 `WORKSPACE_SKIP_DIRS`**：Orca 文件树会展示 `vendor` / `bin` 等目录（截图中可见）；仅跳过名为 `.git` 的条目（含 linked worktree 的 `.git` 普通文件）；单层条目上限 1000（超出 `truncated: true`）。
- `ignored`：对该层条目批量执行 `git -C repoRoot check-ignore -z --stdin`，标准输入用**仓库根相对路径**（`prefix ? prefix + '/' + displayPath : displayPath`，因所有 git 命令 `-C repoRoot`，传工作区相对路径会在子目录工作区漏标）；**无匹配时退出码为 1，属正常**；无 git 仓库时全为 false；界面用忽略图标弱化（对齐 Orca 截图中 `bin` 与 `.DS_Store` 的忽略标记）。
- 路径校验同 §5.2；`dir` 为空表示工作区根。
- 文件状态徽标与目录「含改动」标记由前端用 `/git/status` 结果计算（`path → status` 字母；目录取前缀匹配），不重复请求。
- single-flight：按 `(workspaceReal, dir)` 合并并发请求；文件系统读取异步，避免阻塞同进程的 SSE 心跳。
- 搜索复用现有 `GET /api/execution/workspace-files?conversation=&q=`（扁平文件列表，最多 40/60 条）。**该端点仍扫描 `WORKSPACE_SKIP_DIRS` 之外的目录且索引 TTL 30s**：树中可见的 `node_modules`/`vendor` 内文件搜不到，新建文件搜索可能滞后——界面在搜索无结果时提示「搜索不包含 node_modules/vendor 等目录」，后续可给 `limit` 参数透传（路由当前硬编码 40；`listWorkspaceEntries` 内钳制上限 60）。

#### 5.3.9 复用的既有接口

- `GET /api/execution/file?conversation=&path=` → 预览文件（`readWorkspacePreview`，`fileViewer` 数据源；越界返回 403，与新接口一致）。
- `GET /api/execution/workspace-files?conversation=&q=` → 搜索文件（面板**只传 `conversation`**；该端点既有的 `workspace` 参数仍被既有输入框/新建会话使用，保持现状）。

---

## 6. 前端设计

### 6.1 入口与页面骨架

- **入口**：会话页顶栏 `.cx-top-right` 增加 `#workspaceOpen`（文件夹/分支图标，复用 `.cx-display-toggle` 样式，`aria-label="工作区"`）。仅在会话详情页（有 conversation 且能解析工作区）可用；列表页不显示。
  - 窄屏空间：当前手机顶栏 `.cx-top-right` 已有 3 个按钮（`execution.html:78-84`），加工作区入口共 4 个 + 左侧 `#sidebarToggle`；`html[data-zoom-tight="1"]` 现只隐藏 `.cx-top-host`、`#logoutBtn`、`#themeToggle`、`.cx-mode-badge`（`execution.css:1655-1658`），**需把 `#workspaceOpen` 纳入评估**：必要时在 tight 模式也隐藏次要按钮或缩间距，并在 320/375px 宽度真机验证。
- **浮层层级**：`#workspacePanel` 为 `position: fixed; inset: 0; z-index: 65`——**高于** topbar(20)/composer(40)/jump-stack(30)，**低于** `.cx-modal`(70，含 `#confirmModal`)、`.cx-fullscreen`(90)、`fileViewer`(110)、picker(120)、imageViewer(140)、zoom-hud(150)、access-gate(200)。v1 的 105 会盖住确认弹窗，已修正（见 §11.3）。
- **HTML 骨架**（`control/execution.html` 末尾）：

```html
<div class="cx-ws" id="workspacePanel" hidden>
  <header class="cx-ws-head">
    <button id="wsBack" class="cx-icon-btn" type="button" aria-label="返回">‹</button>
    <div class="cx-ws-titlewrap"><strong id="wsTitle">工作区</strong><span id="wsSubtitle"></span></div>
    <button id="wsRefresh" class="cx-icon-btn" type="button" aria-label="刷新">⟳</button>
  </header>
  <div class="cx-ws-notice" id="wsNotice" hidden></div>
  <div class="cx-ws-body" id="wsBody" aria-live="polite"></div>
  <footer class="cx-ws-foot" id="wsFoot" hidden></footer>
</div>
```

- **首页 hub**（对齐截图 1，标题/副标题语义对齐 Orca）：
  - 标题 = 当前分支名（无分支时工作区 basename）；副标题 = 项目目录名（`workspaceBaseName`）。P0 尚未拉取分支时先用工作区 basename。
  - 列表三项（图标 + 名称 + 右侧 chevron）：
    1. 源代码管理 → `view: 'source'`，右侧显示未提交总数（**本方案增强**，Orca 首页无徽标）；
    2. 文件 → `view: 'files'`；
    3. 检查项 → `view: 'checks'`（P0 即展示入口，点开为引导态：「需要 PR 与 GitHub CLI，将在后续版本开放」/ P2 起真实数据）。
- **图标**：`svgIcon()` 现有集合含 `folder`/`file`/`chevron`/`more` 等，**不含 `branch`/`refresh`/`check`**，需在 `svgIcon` 映射中新增这三个图标。

### 6.2 状态模型与返回手势（v2 重写）

新增 `state.workspace`：

```js
{
  open: false,
  view: 'hub',            // 由 stack 顶派生：hub | source | files | checks | commits | commit | branches
  stack: [],              // 唯一真相：[{token, view, params}]，token 为全局递增唯一 id
  seq: 0,
  conversationId: '',     // 主会话 ID（子代理取 parent）
  workspace: '',          // 仅展示用；服务端仍按 conversation 解析
  status: null,           // /git/status 结果
  tree: new Map(),        // dir → {entries, loading, error}
  search: {query: '', results: [], loading: false},
  branches: null, pr: null, prState: null,
  commitMessage: '',      // 按 conversation 存 sessionStorage（仅本机，不跨设备；提交成功即清空）
  busy: '',               // 正在执行的写操作标识
  notice: '', noticeKind: '',
  error: '',
  pollTimer: null
}
```

- **浮层与返回手势（v2 修正，解决重复 id 与异步关闭竞态）**：
  - 面板打开：`trackOverlayOpen('workspacePanel', closeWorkspacePanel)`（根条目，对应 hub）。
  - 进入二级页：`workspacePush(view, params)` 生成唯一 `token = 'workspace:' + (++state.workspace.seq)`，压入 `stack` 并 `trackOverlayOpen(token, () => workspaceBack(token))`。**不得用 view 名作 id**（`trackOverlayOpen` 按 id 去重，`execution-ui.js:2922-2924`，同 view 重复压栈会导致 `overlays` 与 `cxOverlayDepth` 脱节）。
  - `workspaceBack(token?)`：**第一行同步**完成 `stack.pop()` + `trackOverlayClosed(entry.token)` + 渲染目标视图（或关闭面板），之后才允许异步拉数据/发起请求——`handlePopState`（`execution-ui.js:3023-3044`）要求 `close()` 同步减少 `overlays.length`，否则判 `refused` 并回补 history。
  - 返回目标若已在栈中（如分支切换后回 source）用 `workspaceBackTo(token)` 弹出直到目标层，禁止再 push 同一视图。
  - `closeWorkspacePanel()`：先同步关闭面板派生的子浮层（`closeFileViewer` / `closeConfirmDialog` / `closeSelectPicker` 若打开；**若 `confirmUi.busy` 为真 `closeConfirmDialog` 会直接 return——此时应等待确认结束或拒绝关闭**，避免 `confirmModal` 残留在 `overlays` 内），再**同步**逆序对所有 `stack` 条目调用 `trackOverlayClosed`，最后 `trackOverlayClosed('workspacePanel')`、隐藏面板、停轮询。多次 `trackOverlayClosed` 在同一微任务内由 `scheduleOverlayReconcile` 合并为一次 `history.go(-N)`（`execution-ui.js` 的 `scheduleOverlayReconcile`），不要拆到 `await` 之后。
  - **确认框与导航的时序**：`submitConfirmDialog` 在 `await confirmUi.action()` **之后**才关闭 `confirmModal`（`execution-ui.js` 的 `submitConfirmDialog`）。`onConfirm` 内**不要做 `workspaceBackTo` / 关面板等导航**——只执行写 API 并返回结果；导航在确认框关闭完成后再执行（回调/后续微任务）；否则会触发两次 `history.go` 并可能跨级后退。实现时增强 reconcile：`overlayReconcilePending` 为 true 时不再发起新的 `history.go`，等 popstate 到达后按最终长度补偿。
  - 压栈保护**仅在移动端生效**：`isMobileView() && (history.state?.cxOverlayDepth !== overlays.length || reconcile pending)` 时暂缓新压栈（合并到下一帧）；桌面端 `trackOverlayOpen` 不写 history，**不能套用该比较**（否则永远暂缓、无法进入二级页）。桌面返回/Esc 逻辑先判断 `fileViewer`/`confirmModal` 是否打开，避免一次 Esc 关多层。
- 工具函数：`workspacePush` / `workspaceBack` / `workspaceBackTo` / `closeWorkspacePanel`；`state.workspace.view` 从 `stack` 顶派生。
- 提交信息草稿：按 `conversation` 存 `sessionStorage`（仅本机、不跨设备；提交成功后清空；关闭面板保留，供下次打开恢复）。

### 6.3 源代码管理页（`view: 'source'`）

布局对齐截图 2：

1. **分支头**：分支胶囊（`master ⌄`，点击打开分支选择器 → P1）＋ 同步状态文案：
   - `totals.unstaged + totals.staged + totals.conflicted === 0` 且 `ahead/behind = 0` → 「已是最新」；
   - `behind > 0` → 「落后 N」；`ahead > 0` → 「N 个未推送」；`unpublished` → 「未发布」；`diverged` → 「领先 a，落后 b」；
   - **`detached` / `unborn` → 显示「无分支」并隐藏 拉取/推送/同步/发布分支 按钮**（`unborn` 仍可看文件与暂存/提交首次提交）；
   - **`diverged`（领先 a，落后 b）→ 隐藏主操作按钮**，并提示「已分叉，请在桌面端处理」（`pull --ff-only` 必然失败，不提供「同步」）；
   - 正在进行的 merge/rebase/cherry-pick → 顶部提示条「正在合并/变基/挑选 · N 个待解决」（仅展示，不提供执行）。
   - 主操作按钮（按状态取一）：`behind>0 && ahead===0` → 拉取；`ahead>0 && behind===0` → 推送；`unpublished && !unborn` → 发布分支；否则不显示（UI 不展示「同步」按钮，`/git/sync` 仅保留 API）。请求期间按钮 spinner + 禁用；远程操作进行中收到 409 时提示「请在远程操作完成后重试」。
2. **Tab 栏**（P2 起）：`更改` / `PR`（两段式分段控件，复用 `.cx-seg` 风格）。
3. **更改列表**（分区，行样式对齐截图 2）：
   - 分区标题：`未提交 N`（unstaged + untracked）、`已暂存 N`（标题右侧「全部取消暂存」→ `POST git/unstage {all:true}`）、`冲突 N`；
   - 行：状态字母（U/M/A/D/R，颜色区分）＋ 文件名 ＋ 目录（次行灰色）＋ 右侧 `+N -N`（`binary`/无行数时不显示）＋ 行内操作：
     - 未暂存/未跟踪行：`+`（暂存该文件）→ `POST git/stage {paths:[path]}`；
     - 已暂存行：`−`（取消暂存）→ `POST git/unstage {paths:[path], origPath?}`（重命名行带 status 的 `origPath`，否则只传新路径无法完整取消暂存）；
     - 未暂存/未跟踪行另有 `⋯` 行内菜单 →「放弃…」→ `openConfirmDialog` 二次确认（列出文件；未跟踪文件提示「将删除文件」）→ `POST git/discard {paths}`。**不复用 `bindSessionSwipe`**（其绑定硬编码 `#sessionList`/`.cx-session`/`.cx-swipe-track` 与 `-136px`，`execution-ui.js` 的 `bindSessionSwipe`，不可直接用于行）；已暂存行不提供放弃（先取消暂存）；
     - `unsupported: true` 行（非 UTF-8 文件名）：置灰、无操作按钮、不响应点击；`untrackedDir: true`（status 降级态）行不可 diff/放弃。
   - 点击行 → `openWorkspaceDiff(path, scope)`：`/git/diff`（重命名带 `origPath`）→ 复用 `openFileViewer({diff: viewerDiff(before, after, path), rowCap: 4000, ...})`（diff 渲染、高亮、行号；`fileViewer` 标题为文件名、meta 为目录 + `+N -N`；`binary`/`truncated` 用 `note` 提示）。
4. **底部提交栏**（固定 footer，`#wsFoot`）：
   - 文本域 `placeholder="提交信息"`（草稿见 §6.2；>5000 字符提示并禁用）；
   - 主按钮动态：**空变更（`totals` 全 0）→ 显示「没有更改」，输入与按钮禁用**；**存在冲突（`operation.conflicts > 0` 或 `files.conflicted` 非空）→ 禁用「全部暂存」「提交」「提交并推送」并提示「请先在桌面端解决冲突」**（服务端亦 409 `conflicts_unresolved`）；无已暂存文件 → 「全部暂存」（`POST git/stage {all:true}`）；有已暂存且消息为空 → 禁用并提示「请输入提交信息」；有已暂存且有消息 → 「提交」（`POST git/commit`）。提交成功：清空草稿 + 用返回的 `status` 重绘 + 轻提示「已提交 abc1234」。
   - 次按钮「提交并推送」：commit 成功后自动 push（与 Orca 的 commitAndPush 对齐）；**推送失败区分阶段**——提示「已提交 abc1234，推送失败：…」，避免用户误以为要重新提交。
   - **写操作失败/超时**：用响应中的 `status`（若有）重绘；`git_timeout` 时自动重拉 `status`，若 `ahead === 0` 且 upstream 已指向新提交则提示「可能已成功，请刷新确认」，不要诱导重复操作。
5. **提交记录入口**（P1）：`view: 'commits'`（列表含「未推送 N」标记）→ 提交详情 `view: 'commit'`（文件列表 → 点击文件看 commit diff，`scope: 'commit'`）。
6. **分支选择器**（P1）：`view: 'branches'`，列出本地分支（当前勾选；`occupiedBy` 非空禁用并说明被其他 worktree 占用），点击 → 有未提交改动时确认提示 → `POST git/checkout` → 确认框关闭后再 `workspaceBackTo(source token)` 并刷新（时序约束见 §6.2）。

### 6.4 文件页（`view: 'files'`）

布局对齐截图 3：

- 头部：标题「文件」+ 副标题为分支名（无分支时工作区 basename，对齐 Orca 截图 3 的 `master`）；搜索输入框（`placeholder="搜索文件"`，带清空按钮）。
- **树视图**（无搜索词时）：`/workspace/tree?dir=` 懒加载；行 = 图标（文件夹/文件/符号链接）+ 名称 + 右侧状态徽标（M/A/D/U/R）+ 忽略标记（⊘，`ignored: true`）。点击目录展开/收起（缓存 `state.workspace.tree`）；**符号链接行不可展开/预览**（标记为链接）；点击文件 → `openFilePreviewFromPanel(path)`（复用 `fetchFilePreview(conversation, path)` + `openFileViewer`，markdown 走预览模式、其余走源码模式）。
- **搜索视图**（有搜索词时）：防抖 250ms 调 `/workspace-files?conversation=&q=`（只传 conversation）；行显示完整相对路径（basename 加粗）；点击打开预览；无结果时提示「搜索不包含 node_modules/vendor 等目录」；空结果 / 加载中 / 错误态齐全。
- 状态徽标：从 `state.workspace.status.files` 构建 `Map<path, letter>`；目录徽标 = 其前缀下是否存在有状态文件（客户端前缀匹配，无需额外接口）。
- 预览 → 返回：`fileViewer` 是独立浮层；关闭后回到文件页（面板仍在原栈位）。

### 6.5 检查项页与 PR Tab（P2）

- **检查项页**（hub → checks）：顶部 PR 摘要卡（`#63 标题`、状态徽标、`在 GitHub 上打开` 外链）+ 四组列表（**失败 / 等待 / 通过 / 中性**，组标题带数量；行 = 检查名 + workflow/context 名 + 打开链接）；`pr.checks.state` 决定 hub 徽标颜色。
- 引导态（`available: false`）：按 `reason` 给出说明（未安装 `gh` → 安装指引；未登录 → `gh auth login`；非 GitHub 远端 → 提示仅支持 GitHub）；不阻断其他面板。
- 无 PR 态：`当前分支还没有关联 PR`（可选：提供 GitHub compare 页外链作为出口）。
- **PR Tab**（source → PR，**缩减版**）：复用 `/git/pr`：PR 摘要 + 检查项分组；不含评审人/评论/合并/创建（见 §2 对照表）。刷新按钮带 `fresh=1`（服务端最小间隔 10s），展示缓存时间。
- 巡检：检查项页可见时 30–60s 或手动刷新；不做高频轮询。

### 6.6 刷新、缓存与请求

- 打开面板：并行 `GET git/status`（+ 若当前 view 为 files 则 `workspace/tree`）；hub 展示计数。
- 轮询：仅当面板打开且 `view` ∈ {source, hub} 且 `document.visibilityState === 'visible'` 时，每 **4s** 拉 `/git/status`（带 `AbortController`；上一次未返回不叠加，服务端还有 single-flight）；写操作期间暂停轮询。
- 写操作后：直接用响应里的 `status` 重绘（不额外请求）；`log/commit/pr` 缓存失效，进入对应页时重新拉；`git_timeout` 自动重拉 status 并在必要时提示可能已成功。
- 关闭面板 / 切换会话：`clearTimeout`、abort 在途请求、复位 `state.workspace.stack`、`view` 回 `hub`；提交信息草稿按 conversation 保留在 sessionStorage（成功提交后清空）。
- 错误处理：面板内 `#wsNotice` 提示条（`state.workspace.notice/noticeKind`）与行内错误；401 触发既有 `noteAccessRequired()`；全局读取错误仍由 `#notice` 承载（`execution-ui.js:6317`）。

### 6.7 复用清单（必须复用，不重复造）

| 能力 | 现有实现 |
|---|---|
| DOM 构建 / 图标 | `el()`、`svgIcon()`、`iconSpan()`（`svgIcon` 需新增 `branch`/`refresh`/`check` 图标） |
| 请求/鉴权 | `apiFetch()`、`apiJson()`、`authHeaders()`、`apiPath()` |
| diff 渲染与高亮 | `computeLineDiffRows`、`tokenizeCode`、`appendDiffRows`（cap 参数已有但 `renderFileViewer` 未传，需给 `openFileViewer` 加 `rowCap`）、`viewerDiff`、`appendHighlightedCode`、`openFileViewer`（diff/source/preview 模式） |
| 文件预览 | `fetchFilePreview`、`openFileRef` 的 loading/error 模式 |
| 确认弹窗 | `openConfirmDialog`（`confirmModal`，z-index 70，位于面板 65 之上） |
| 返回手势 | `trackOverlayOpen` / `trackOverlayClosed`、`overlays` 栈（唯一 token，同步关闭） |
| 提示 | 面板内 `#wsNotice`（`state.workspace.notice`），不复用 `#notice`（其语义为全局读取错误/轻量模式） |
| 主题/缩放 | CSS 变量（`--cx-bg/--cx-card/--line/--cx-accent/--red-ink/--green-ink` 等）、`--cx-zoom` 与 `data-zoom-tight` |
| 文本安全 | 所有文件名、提交信息、分支名、PR 标题一律用 `textContent`/文本节点，禁止 innerHTML |
| **不可复用** | `bindSessionSwipe`（硬编码 `#sessionList`/`.cx-session`/`-136px`）→ 放弃改用行内 `⋯` 菜单 |

### 6.8 CSS

- 新增 `cx-ws-*` 命名段（约 180–230 行）：`cx-ws`（z-index 65）、`cx-ws-head`、`cx-ws-titlewrap`、`cx-ws-notice`、`cx-ws-body`、`cx-ws-foot`、`cx-ws-hub-item`、`cx-ws-row`（文件/提交行）、`cx-ws-badge`、`cx-ws-stat`（+/−）、`cx-ws-tree-row`、`cx-ws-empty`、`cx-ws-error`、`cx-ws-spinner`。
- 手机安全区：头部 `padding-top: calc((… + env(safe-area-inset-top, 0px)) / var(--cx-zoom, 1))`，底部提交栏 `env(safe-area-inset-bottom)`（与 `.cx-topbar` / `.cx-composer` 现有写法一致）。
- 触控目标 ≥ 40px；长路径单行省略 + `title`；暗黑主题走现有变量自动适配；缩放沿用 `--cx-zoom`（不新增缩放逻辑）。
- 桌面宽屏（≥861px，且非紧凑缩放）：
  - 会话页头部卡片、会话内容流、输入区统一到 `--cx-col-w: 1200px` 居中主列（`.cx-topbar` / `.cx-stream` / `.cx-composer-box` 左右边缘对齐；`.cx-scroll` 预留 `scrollbar-gutter: stable both-edges` 保证滚动条不破坏居中）。
  - 工作区：hub 改为三列横向入口卡；**源代码管理（更改 Tab）/ 文件 / 提交详情为双栏** —— 左列列表（源代码管理底部含提交区 `#wsFoot`），右列 `#wsSide` 内嵌预览（点击行在右列渲染 diff / 文件预览，行选中高亮；空态提示；支持模式页签与「全屏查看」按钮；不压返回手势栈、不打开全屏 `fileViewer`）；PR Tab / 检查项 / 提交记录 / 分支为 1200px 单列居中。双栏状态由 `#workspacePanel[data-split]` / `[data-view]` + `@media (min-width: 861px)` 控制，移动端（≤860px）保持原全屏浮层式 diff 与单列布局。
  - 双栏内嵌预览复用 `buildViewerModel()` / `renderViewerBody()` / `appendViewerTabs()`（与全屏 `fileViewer` 共用）；窗口跨 861px 断点或进出紧凑模式时 `syncWorkspaceLayoutOnResize()` 自动切换并清空选中，`syncOverlayHistoryForViewport()` 对齐移动端 history overlay 深度。

---

## 7. 安全设计

远程控制页可能经 Cloudflare 隧道暴露在公网，新增写能力会直接改写本机代码，风险等级高于只读浏览，必须逐条落地：

1. **鉴权继承**：所有新路由放在 `/api/execution/` 现有守卫之后（`required && !authorized` 与 `tokenMatches(req.headers[TOKEN_HEADER])` 的守卫块，`execution-server.js:2333-2346`）；Origin/Host 校验（`:2143-2150`）、限速、Cookie/TOTP 语义不变；不新增绕过路径。
2. **工作区解析与权限边界（v2 如实表述）**：新接口只接受 `conversation`，由 `readExecutionWorkspace(database, conversation)` 解析并 `realpath` 校验目录。**`conversation` 不是权限边界**：持有效连接凭据的调用方本就可经既有 `POST /api/execution/sessions/new` 指定任意目录工作区（`execution-server.js:2784-2800`）、经 `GET /api/execution/workspace-files?workspace=` 只读搜索任意目录（`:2757-2766`）。因此承诺是：① 新接口**不新增任意路径入口**（不接受 `workspace` 参数；面板搜索只传 `conversation`）；② 真正的边界是连接密钥/动态密码 + Cookie/TOTP + Origin/Host + token 头；③ 解析结果做 realpath 与目录校验，写操作再做状态白名单与 gitdir 隔离。另注：`readExecutionWorkspace` 取首条 `origin='prompt'` 用户消息中的 `Workspace Path:` 行（`execution.js:860-867`，同样服务于既有 `/api/execution/file`）；如果用户消息正文本身伪造该行，属既有行为，后续可单独评估改从会话元数据解析（本次不改）。
3. **命令注入与路径注入防护**：`execFile` + 参数数组 + `--`；所有 pathspec 使用 `--literal-pathspecs` 关闭 magic 与通配展开（不靠字符拒绝，兼容 `app/[id]` 等合法文件名）；`normalizeRelPaths` 拒绝 `:`/`-` 开头与路径段 `.git`；分支名/`sha`/commit message 单参数传递并校验（`--message=<msg>`，拒绝 `\0`，不经过 shell）。
4. **路径越界防护**：词法校验（相对、无 `..`、无控制字符、长度、数量上限）+ `realpath` 校验，覆盖**所有**入口：文件读取、diff 的 blob 路径、`workspace/tree` 的 `dir`（`normalizeTreeDir`）、`discard` 删除目标；拒绝 realpath 落在 `git rev-parse --absolute-git-dir` 内的路径，并拒绝任一段名为 `.git`（linked worktree 的 `.git` 为普通文件）；已删除文件用父目录 realpath 校验；符号链接不跟随（树中标为 `symlink` 不展开）；越界统一 403 `path_outside_workspace`。
5. **破坏性操作与冲突门禁**：
   - `discard` 服务端**状态白名单**（仅当前 `unstaged` ∪ `untracked`，锁内实时 status），不接受 `all`，未跟踪文件仅删除工作区内普通文件（`lstat` + `unlink`，拒绝目录/符号链接/越界/gitdir/`.git` 段）；前端必须 `openConfirmDialog` 二次确认并列出文件，未跟踪需明示「将删除文件」。
   - **冲突未解决（unmerged）时禁止 `stage {all:true}`、`unstage {all:true}`、冲突路径的 stage/unstage、`commit`**（409 `conflicts_unresolved`），避免把冲突标记暂存为已解决并提交；前端同步禁用按钮并提示「请先在桌面端解决冲突」。
   - 不提供强制推送、`reset --hard`、删分支、rebase/merge 执行；冲突解决仅在桌面端。
   - 提交/推送/拉取/切换分支均为显式按钮行为，不在轮询或打开页面时自动执行。
6. **资源与拒绝服务**：
   - 超时（本地 8s / 网络 45s / fetch 30s / gh 15s）、普通命令 `maxBuffer` 2MB（status 溢出降级 `truncated`）；diff 双侧 128 KiB、前端 4000 行；`workspace/tree` 单层 1000 条；批量路径 ≤ 200；`log limit ≤ 50`；未跟踪行数统计预算（30 文件 × 128 KiB，mtime+size 缓存）。
   - 每仓库串行队列 + 远程操作互斥（含排队中的远程操作）；读接口 single-flight；后台文件读取异步（不阻塞同进程 SSE 心跳）。
   - **已认证接口速率限制与并发上限**：写接口按 `authClientId` 滑动窗口 60 次/分钟；读接口 180 次/分钟；全局 git/gh 子进程并发上限 4（信号量，超限排队/429）——现有代码只有登录失败节流（`execution-server.js:2094-2124`），本方案新增，文档不再声称「沿用现有鉴权限速」。
7. **凭据与子进程执行面**：
   - `git` 使用本机既有 credential helper / SSH agent；`GIT_TERMINAL_PROMPT=0` 防挂起；`gh` 使用本机既有登录态；服务端不读取、不返回、不记录任何 token；错误信息里剥离远端 URL 中的凭据片段。
   - **环境变量按平台白名单**（§5.1）：不透传 `process.env` 给子进程；Windows 保留 `SystemRoot/windir/ComSpec/PATHEXT/USERPROFILE/USERNAME/HOMEDRIVE/HOMEPATH/APPDATA/LOCALAPPDATA/TEMP/TMP` 等必需变量；`gh` 才额外拿到 `GH_TOKEN`/`GITHUB_TOKEN`。
   - **钩子与仓库本地配置**：所有命令 `-c core.fsmonitor=false`（防 `git status` 触发仓库配置的命令执行）；`commit`/`push` 带 `--no-verify`（跳过 pre-commit/commit-msg/pre-push）；`prepare-commit-msg`、`post-commit`、`post-checkout`、`post-merge` 等其余钩子仍可能执行——本机仓库可信前提下接受，在 `docs/remote-control.md` 与风险表明示。
8. **XSS / 输出编码**：文件名、路径、分支名、提交信息、PR 标题/检查名全部来自外部，前端一律 `textContent` 或 `el()` 文本节点渲染；不拼 innerHTML；外链 `target="_blank" rel="noopener noreferrer"`，仅使用服务端校验的 `https://` URL（来自 `gh` 输出）。
9. **日志**：写操作记录到执行服务日志（操作名、会话 ID、仓库路径、路径数量/分支名，不记录完整提交信息与凭据），便于审计与排障。
10. **CSRF**：主防线是自定义 token 头（跨站表单不可设置）与 Origin 校验（`execution-server.js:2143-2150`）；写接口另显式校验 `content-type: application/json`（否则 415）——注意 `readJsonBody`（`:484-510`）本身不校验 Content-Type。
11. **非 UTF-8 文件名**：按 §5.2 标记 `unsupported: true` 并只读展示，写操作 409 `unsupported_path`；不引入字节令牌往返，避免路径契约复杂化。
12. **浏览器同源**：CSP 不变（`pageCsp()`），新 UI 不引入内联脚本与新来源。

---

## 8. 分阶段实施与文件清单

> **实施前置**：工作区当前有在途的会话附件上传改动——截至本稿 `git status` 为 **8 个已修改**（`control/agent-host.js`、`control/execution-server.js`、`control/execution-ui.js`、`control/execution.css`、`control/execution.html`、`control/execution.js`、`test/agent-host.test.js`、`test/execution.test.js`）+ **2 个未跟踪新增**（`control/execution-uploads.js`、`test/execution-attachments.test.js`），共 10 个工作区路径（实施前以实际 `git status` 为准）。新功能与其中多个文件重叠，实施前应先确认这批改动已提交（或基于其继续），避免混改；`execution-uploads.js` 与附件测试本方案不修改。

### P0 — 面板框架 + 文件 + 源代码管理只读

- `control/execution-git.js`（新增）：`runGit`（`-C repoRoot`、`--literal-pathspecs`、`-c core.fsmonitor=false`、env 白名单、超时/上限、runner 可注入）、`resolveRepo`（toplevel/prefix/gitdir）、路径换算与校验、`readGitStatus`、`readGitDiff`（bounded blob + 重命名 `origPath`）、porcelain v2 解析、numstat、错误映射、status 缓存 + single-flight。
- `control/execution-server.js`：`GET /api/execution/git/status`、`GET /api/execution/git/diff`、`GET /api/execution/workspace/tree`；复用 `readExecutionWorkspace`。
- `control/execution.html`：顶栏 `#workspaceOpen`、`#workspacePanel` 骨架（含 `#wsNotice`）。
- `control/execution-ui.js`：`state.workspace`、面板渲染（hub / source 只读 / files / checks 引导态）、唯一 token 浮层栈与同步返回、树懒加载与搜索、`openWorkspaceDiff`（复用 fileViewer + `rowCap`）、`svgIcon` 新增图标。
- `control/execution.css`：`cx-ws-*` 样式 + 顶栏按钮（z-index 65）。
- 测试：`test/execution-git.test.js`（临时 git 仓库：状态/差异/路径校验/非仓库/超时/未安装 git 注入/子目录/重命名/大 blob/符号链接）、`test/execution.test.js`（路由鉴权与响应、UI 源码断言）。

### P1 — 写操作 + 提交记录 + 分支切换

- `control/execution-git.js`：`stagePaths`、`unstagePaths`（含重命名 `origPath`）、`discardPaths`（状态白名单 + gitdir 隔离）、`commitChanges`（index 模式 + `--name-status` 作用域校验 + `staged_outside_workspace` + 冲突守卫 + `--no-verify --message=`）、`pushBranch`（remote 解析）、`pullBranch`、`syncRepo`、`checkoutBranch`（`git worktree list` 占用判断）、`listGitBranches`、`readGitLog`、`readGitCommit`、`withRepoLock`、`remoteOp` 标记、已认证读写限速与子进程并发信号量。
- `control/execution-server.js`：上述 POST 路由与 `git/log`、`git/commit`、`git/branches`；写接口 Content-Type 校验（415）与错误附 `status`；`gitRunner`/`ghRunner` 测试注入。
- `control/execution-ui.js`：行内暂存/取消暂存/放弃（`⋯` 菜单 + 确认）、已暂存分区「全部取消暂存」、底部提交栏（全部暂存 / 提交 / 提交并推送；空变更与冲突禁用态）、分支头主操作（拉取/推送/发布；detached/unborn/diverged 隐藏）、提交记录与提交详情、分支选择器、写后状态直出、超时提示「可能已成功」。
- 测试：写操作成功/失败路径（临时仓库 + 本地 bare remote 测 push/pull）、重命名越界拒绝与重命名取消暂存、冲突期 stage all/commit/unstage 拒绝、队列串行与远程操作互斥、队列失败不毒化、`index.lock` 映射、放弃白名单与确认参数校验、子目录 commit 越界拒绝、UI 断言。

### P2 — PR 与检查项 + 历史刷新

- `control/execution-git.js`：`runGh`（`findExecutable` 定位）、`probeGh`（缓存）、`readPullRequest`（CheckRun/StatusContext 归一化、无 PR 识别）、`fetchRemote`。
- `control/execution-server.js`：`GET /api/execution/git/pr`（`fresh=1` 最小间隔）、`POST /api/execution/git/fetch`。
- `control/execution-ui.js`：检查项页（四分组/引导态/无 PR 态）、PR Tab（缩减版）、刷新按钮 `fresh=1`、hub 徽标。
- 测试：`gh` 可用性分支（注入假 runner：缺失/未登录/无 PR 退出码 1/成功/失败结论/中性/StatusContext）、检查项分组映射、缓存失效与最小刷新间隔、UI 断言。

### 文档与发版

- `docs/remote-control.md`：新增「工作区面板」使用章节（入口、源代码管理、文件、检查项、安全边界与限制——含钩子/非 UTF-8/嵌套仓库说明）。
- `CHANGELOG.md` + `version.js` / `package.json` / `integrity.json`（按发版流程统一进位，例如 0.3.58 起；`lib/install.js` 校验与现有测试一致）。
- 真机验收：本机 + Cloudflare 隧道（`tunnel-1`）在手机浏览器 / PWA 上走通全部流程并截图。

---

## 9. 测试计划与验收

### 9.1 自动化测试（`node --test`）

**夹具隔离**：临时仓库（`git init` + `user.name/user.email` 写 repo-local 配置）不依赖 `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_NOSYSTEM`（它们会被 §5.1 的 env 白名单剥离，传不进子进程）——改为测试进程使用临时 `HOME`（POSIX）或临时 `USERPROFILE`/`APPDATA`（Windows）+ repo-local `git config` + 命令参数兜底（`-c commit.gpgsign=false -c init.defaultBranch=main -c core.autocrlf=false -c core.hooksPath=`），runner 支持测试注入 `env` 覆盖；避免用户本机 `commit.gpgsign`/hooks/`safe.directory` 干扰。Windows 符号链接用例沿用 `test/execution.test.js:1702-1706` 的 `symlinkOk` 跳过模式。

`test/execution-git.test.js`（新增）：

- 状态解析：干净仓库（`uptodate`）、未跟踪（U + 行数）、已修改（M + numstat）、已暂存（staged 分区）、重命名（R + `origPath`，含 `2` 条目与 numstat `-z` 格式）、复制/类型变更、删除、二进制（`-\t-`）、冲突（合并冲突生成 unmerged）、detached HEAD、unborn（空仓库）、无 upstream（unpublished）、ahead/behind（配合本地 bare remote）、status 溢出降级（`truncated: true`，未跟踪目录 `untrackedDir: true`）、unborn 的 staged diff before 为空。
- 路径基准：工作区 = 仓库根；**工作区为仓库子目录**（status 过滤/前缀裁剪；stage/unstage/commit/diff 作用域；`staged_outside_workspace` 拒绝，**含跨边界重命名（旧路径在 prefix 外、新路径在 prefix 内）拒绝**）；worktree（`.git` 文件）；不在仓库内（409 `not_a_repo`）；嵌套仓库（同样 `not_a_repo`）；`app/[id]/page.tsx` 这类含方括号路径可浏览/diff/暂存（不得被误拒）。
- 路径校验：`../`、`..\`（Windows）、绝对路径、`-rf` 开头、`:` 开头（pathspec magic）、控制字符、目录路径（写操作）、`.git` 段（含 linked worktree 的 `.git` 文件）、符号链接逃逸、批量超限 → 400/403/409。
- diff：`unstaged` / `staged` / `untracked` / `commit`（含根提交）、删除、新增、重命名（`origPath` 校验与不信任客户端）、二进制、超 128 KiB 截断（>2MB blob 不再撞 `maxBuffer`）。
- 写操作：stage / stage all / unstage / unstage all（含 unborn 仓库回退 `git rm --cached`；**重命名行取消暂存需带 `origPath` 才能完整还原**）/ discard（已跟踪还原、未跟踪删除、白名单外拒绝、`.git/config` 拒绝、目录拒绝、越界符号链接拒绝、已删除文件父目录校验）/ commit（空消息、无暂存、成功、`--no-verify`、**`\0` 消息拒绝**、**冲突期拒绝**、**unborn 首次提交成功**）/ push（发布新分支、普通推送、非快进失败、无 origin 时解析 remote、无 remote 报错、`auth_failed` 映射）/ pull（快进成功、非快进失败、无 upstream）/ sync / checkout（成功、脏树冲突失败、worktree 占用）/ log 与 commit 详情（含合并提交第一父口径、根提交单参数 `--root`、`--name-status` 状态字母）/ branch 列表与占用标记。
- 冲突守卫：unmerged 仓库下 `stage {all:true}`、`unstage {all:true}`、冲突路径的 stage/unstage、`commit`、`discard` 冲突路径全部被拒（`conflicts_unresolved` / `path_not_in_status`）；`diverged` 状态 `/git/sync` 返回 409 `diverged`。
- 并发：同仓库两个写操作串行；远程操作进行中（含排队中）第二次写请求 409；队列任务失败后下一次写仍可执行；`index.lock` 存在时错误映射；读接口速率/并发上限（信号量）。
- 降级：git 不存在（注入 runner 抛 `ENOENT`）→ 424；超时映射；push 超时但副作用已发生时响应带 `status`。
- 非 UTF-8 文件名：`unsupported: true`，写操作 409。
- `gh`（P2）：注入 runner 覆盖 `gh_missing` / `gh_unauthenticated`（含 `HTTP 401`/`Bad credentials`）/ `no_github_remote` / 无 PR（退出码 1 + stderr 文案 → `pr: null`）/ PR + checks 四分组（含 StatusContext、NEUTRAL/SKIPPED/CANCELLED/STALE）/ 调用失败；缓存与 `fresh=1` 最小间隔与 single-flight。

`test/execution.test.js` / `test/execution-access.test.js`：

- 新路由鉴权：无 token → 403、无 cookie（开启访问控制）→ 401、非法 `conversation` → 400、写接口无 `content-type: application/json` → 415、写接口超过速率 → 429。
- 路由行为：`conversation` → 工作区正确解析；`workspace/tree` 列举、忽略标记（`check-ignore` 退出码 1 正常、**子目录工作区输入用仓库根相对路径**）、符号链接目录逃逸被拒；`git/status` 字段与 `ok:true` 信封；写接口返回 `status`；新接口带 `workspace` 参数被忽略/拒绝；**通过 `createExecutionServer` 的 `gitRunner`/`ghRunner` 注入模拟 `ENOENT`/`gh` 各降级分支**。
- 重复缓存隔离：同一仓库下 `/repo` 与 `/repo/sub` 两个会话先后/并发拉 status，各自只看到 prefix 内文件（缓存存未裁剪原始状态）。
- UI 源码断言（沿用现有测试模式）：`#workspaceOpen` / `#workspacePanel` / `#wsNotice` 存在、注册 `trackOverlayOpen('workspacePanel'`、唯一 token 生成与同步 `trackOverlayClosed`、压栈保护带 `isMobileView()` 条件、调用 `/git/status`、文件路径走 `/workspace/tree`、z-index 约束（`cx-ws` < 70 < `fileViewer` 110）。

### 9.2 真机验收清单

- 手机（局域网 + 隧道）：顶栏进入工作区首页 → 三项入口；源代码管理显示分支/已是最新/未提交 N；文件行 `+N -N`；点文件看 diff（含大文件截断）；暂存/取消暂存/全部暂存/全部取消暂存；提交（空消息/无暂存/成功）；**面板内点放弃 → 确认弹窗可见可操作**；推送/拉取（或本地 bare 模拟）；文件树展开（含 vendor/bin 与忽略标记、符号链接）；搜索文件 → 预览 → 返回；系统返回手势逐级回退（预览 → 二级页 → 首页 → 会话）；PR/检查项（已登录 `gh` 环境）与降级引导；初始空仓库（unborn）与子目录工作区场景；隧道下慢 push 超时提示「可能已成功」。
- 桌面宽屏：会话页三者宽度对齐到 1200px 居中主列；工作区 hub 三列横排、源代码管理/文件/提交详情双栏（左列表 + 右内嵌预览，点击行右侧出 diff，轮询不丢选中、不重建预览），PR/检查项/提交记录/分支 1200px 单列；窄窗口（≤860px）自动回退移动单列与全屏查看器；键盘 Esc 关闭全屏查看器（且不一次关多层）。
- 回归：现有会话页主流程（消息、附件、文件引用预览、返回手势、主题/缩放/密度）不受影响。

### 9.3 验收门槛

- 新增测试全绿 + 现有测试无回归（`npm test`，Windows 跳过项除外）。
- 真机清单逐项通过，且所有写操作在手机上都有明确的二次确认/忙碌反馈/错误提示。
- 公网隧道下无鉴权绕过面；任意路径注入/越界/pathspec magic 测试全部拒绝。

---

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| git 边缘状态（detached HEAD、unborn 分支、worktree、子模块、合并提交、CRLF、非 UTF-8 文件名、大型仓库状态慢） | 解析错误或界面空白 | porcelain v2 `-z` 按 NUL 解析；逐项夹具测试；超时与上限；状态异常时显示「无分支/无状态」而非报错；`git` 输出按 Buffer 处理并标记非 UTF-8 路径只读 |
| 与 Cursor Agent 并发写工作区 / git | `index.lock` 冲突或提交内容混杂 | 同仓库串行队列；`index.lock` 明确提示重试；每次写操作后刷新状态；不做自动重试（避免二次提交） |
| 手机经隧道网络慢、push/pull 超时 | 操作无响应或误判失败 | 固定 45s 超时 + 进度态；超时/失败响应附最新 `status`，前端自动刷新并提示「可能已成功，请刷新确认」；不自动重试 |
| 大 diff / 大文件拖垮手机渲染 | 卡顿/白屏 | 服务端每侧 128 KiB 截断（bounded `cat-file` 读取，不撞 `maxBuffer`）+ 二进制标记；前端 diff 行数 4000 行上限（`appendDiffRows` 的 cap 需由 `openFileViewer` 透传——**现有 `renderFileViewer` 未传，实现时补**；不宣称已有虚拟化） |
| `gh` 版本差异/未登录/仅 GitLab | 检查项不可用 | `findExecutable` 定位 + 可用性探测缓存 + 引导态；`gh` 调用独立于其他面板；P2 单独验收 |
| 隧道下公网暴露写操作的风险 | 代码被改写/丢失 | 继承鉴权；新接口不接受路径参数；状态白名单 + gitdir 隔离；放弃确认；无强制推送；已认证写限速；日志审计；威胁模型如实说明（§7.2） |
| 仓库钩子 / 本地 git 配置在服务进程下执行 | 代码执行面 | `-c core.fsmonitor=false`、`--no-verify`（commit/push）、env 白名单（按平台）；`prepare-commit-msg`/`post-*` 钩子风险在文档明示并接受（本机仓库可信前提） |
| 冲突（merge/rebase/cherry-pick）进行中误操作 | 冲突标记被暂存/提交 | 服务端 `conflicts_unresolved` 守卫（stage all/unstage all/commit/冲突路径）+ 前端禁用按钮与提示；冲突解决仍留桌面端 |
| 文件树展示 `vendor`/`node_modules` 导致目录过大 | 首屏慢 | 单层懒加载 + 每层 1000 条上限 + `truncated` 提示；异步读取；不递归扫描 |
| 未跟踪大目录 / status 输出溢出 | 阻塞事件循环或面板不可用 | 行数统计预算（30 文件 × 128 KiB + 缓存）；`--untracked-files=all` 溢出时降级 `normal` 并标 `truncated`（目录条目不可 diff/放弃）；single-flight |
| 与在途附件上传改动相互踩踏 | 合并冲突 | 实施前先提交在途改动（截至本稿 8 改 + 2 新增，共 10 个路径，以实际 `git status` 为准）；本方案不改 `execution-uploads.js` 与附件测试 |

---

## 11. 决策记录、复核修订与待定项

### 11.1 已确认（2026-12-29，用户确认）

1. 远程页源代码管理**允许写操作**（P1：暂存/取消暂存/放弃/提交/推送/拉取/切换分支），破坏性操作二次确认，同仓库串行锁；不含强制推送与历史重写。
2. PR 与检查项（CI checks）**纳入 P2**，通过本机 `gh` CLI 读取；不可用时引导降级。
3. 入口形态：**顶栏按钮 + 全屏「工作区」页**（首页三项 → 二级页），复用现有浮层返回手势栈。
4. 文件面板本轮**只做浏览 + 搜索 + 预览**，不做文件写操作。

### 11.2 设计取舍记录

- diff 传输选用「before/after 双侧文本」而非 unified patch：复用前端现有 `computeLineDiffRows` + 语法高亮，与聊天内「文件变更」卡片视觉一致；代价是服务端做两次 blob 读取与大小截断（已用 bounded `cat-file` 控制）。
- 状态接口内置短缓存 + single-flight 而非 etag 长缓存：git 工作区变化无法用单一文件签名准确描述（未跟踪文件/修改时间多变），短 TTL + 写后失效 + 并发合并在实现上更简单可靠。
- 写操作响应内嵌最新 `status`（含失败/超时）：减少一次往返，保证手机端操作后的界面一致性，并支持「超时但实际成功」的判断。
- 路径统一「对外工作区相对、对内仓库根相对 + 全部 `-C repoRoot`」：一次消除 cwd/pathspec/rev:path 基准不一致，子目录与 worktree 场景都成立。
- 检查项与 PR 归入 P2 独立交付，避免 `gh` 依赖阻塞核心源代码管理能力上线。

### 11.3 复核修订记录（2026-12-29，两个独立子代理）

| 级别 | 复核发现 | 本稿修订 |
|---|---|---|
| P0 | 路径基准矛盾：`-C workspace` 下 pathspec 相对 workspace，而 `rev:path`/`:path` 相对仓库根；换算公式反向；嵌套仓库不可发现 | §5.2 重写：全部命令 `-C repoRoot`；对外/对内路径换算与 prefix 裁剪；嵌套仓库列为非目标（`not_a_repo`） |
| P0 | 面板 `z-index: 105` 盖住 `#confirmModal`（`.cx-modal` 70），放弃确认不可见 | §6.1/§6.8：面板降为 **z-index 65**（低于 modal 70 与 fileViewer 110）；验收加「确认弹窗可见」 |
| P0 | 子目录工作区 commit 带 pathspec 会绕过 index，不带 pathspec 会提交工作区外已暂存文件 | §5.3.3：commit 用 index 模式 + 作用域校验 + `staged_outside_workspace`（§5.2/§7） |
| P0 | `discard` 仅做 workspace 边界校验，未做状态白名单/gitdir 隔离，可删 `.git/config`、忽略文件、目录 | §5.3.3/§7.5：状态白名单（unstaged ∪ untracked）、普通文件 `lstat`+`unlink`、gitdir 隔离、已暂存不提供放弃 |
| P1 | 路径校验缺 pathspec magic/glob；`--literal-pathspecs` 缺失 | §5.1/§5.2/§7.3：`--literal-pathspecs` + 拒绝 `:`/`* ? [` |
| P1 | 大 blob `git show` 撞 `maxBuffer`（2MB），到不了截断分支；diff 渲染无虚拟化，512KiB 过大 | §5.3.2：`cat-file -s` + bounded 流式读取；每侧 **128 KiB**；前端 4000 行 cap 透传（明确现有未传）；§10 更正「虚拟化」表述 |
| P1 | discard 对已暂存新增/删除语义错误；白名单缺失（同 P0） | 已由状态白名单方案统一解决（仅 unstaged/untracked；MM 允许放弃未暂存部分） |
| P1 | `%(worktree)` 在 git 2.39 不存在；`pushed`/占用判断需改 | §5.3.6：改用 `git worktree list --porcelain` |
| P1 | 无 `origin` 时 `push -u origin HEAD` 失败 | §5.3.3：解析 `branch.<name>.remote` → `git remote`，无 remote 409 `no_remote` |
| P1 | 重命名 diff 的 before 取不到（缺 `origPath`） | §5.3.2/§5.3.3：status 带 `origPath`、服务端用 `-M --name-status` 校验后采用 |
| P1 | 多级浮层注册：view 名去重、异步关闭导致返回手势失效、残留子浮层 | §6.2 重写：唯一 token、同步关闭、批量逆序、压栈保护、先关子浮层 |
| P1 | 缺少「全部取消暂存」；默认「全部暂存」形成不可逆陷阱 | §2/§5.3.3/§6.3：`unstage {all:true}` + 已暂存分区标题按钮 |
| P1 | 非 UTF-8 文件名无法路径往返 | §3/§5.2/§7.11：标记 `unsupported: true` 只读展示，写操作 409 |
| P1 | 钩子/`core.fsmonitor`/env 透传的代码执行面 | §5.1/§7.7：`-c core.fsmonitor=false`、`--no-verify`、env 白名单、文档明示 |
| P1 | push 超时但实际成功未落到契约/测试 | §5.3/§6.3/§6.6/§9：错误附 `status` + 前端自动刷新 + 「可能已成功」提示 + 测试 |
| P1 | 远程操作排队期间并发判定不严谨；队列异常毒化 | §5.1：入口判定含排队中的远程操作；`finally` 保活 + 测试 |
| P1 | 已认证写无限速、未跟踪行数统计无预算、status 溢出不可用 | §5.1/§5.3.1/§7.6：60 次/分钟写限速、30×128KiB 预算、`--untracked-files=normal` 降级、single-flight |
| P1 | `conversation` 声称「不可指定路径」与既有接口不符 | §1/§4.2/§5.3.9/§7.2：如实说明 `conversation` 非权限边界，新接口不接受 `workspace` 参数 |
| P1 | `workspace/tree` 未做 realpath/符号链接边界；同步 IO | §5.3.8/§7.4：dir realpath、symlink 不展开、异步、single-flight |
| P2 | 文件树与搜索的跳过规则不一致、`limit` 实际未透传 | §5.3.8：说明搜索排除重目录并提示；`limit` 透传列为后续 |
| P2 | `gh` 两形态（CheckRun/StatusContext）、中性/取消、无 PR 退出码 1、PATH 问题、`fresh` 无限流 | §5.3.7/§6.5：四分组归一化、无 PR 识别、`findExecutable`、`fresh` 最小间隔 10s + single-flight |
| P2 | porcelain v2 解析细节（NUL 分支头、detached/initial、numstat 重命名/二进制格式、空仓 log、operation 路径、合并提交详情） | §5.3.1–§5.3.5：逐项写明并进测试 |
| P2 | Orca 对照表述（hub 徽标、标题语义、PR Tab 完整度） | §2/§6.1/§6.3/§6.4/§6.5：标注增强项、标题=分支/副标题=项目、PR Tab 为缩减版 |
| P2 | `bindSessionSwipe` 不可复用；`data-zoom-tight` 未含新按钮；缺图标；`#wsNotice` 未在骨架；403/422 错误码不一致；Content-Type 表述 | §6.1/§6.3/§6.7/§6.8/§7.10/§5.3：行内菜单替代滑动、tight 模式评估、新增图标、补 `#wsNotice`、统一 403、写接口 415 校验 |
| P2 | 测试夹具未隔离全局 git 配置；缺多类失败用例 | §9.1：夹具隔离 + 补齐用例清单 |

### 11.4 第二轮复核修订记录（v3，2026-12-29，同一对子代理）

第二轮逐条确认：原 P0 全部解决、无新增 P0；原 P1 中两条部分解决（环境白名单缺 Windows 变量、读接口无限速），其余已解决；同时新增以下修订：

| 级别 | 复核发现 | 本稿修订 |
|---|---|---|
| P1 | 拒绝 `* ? [` 会误伤合法文件名（Next.js `app/[id]/page.tsx`、`[...slug]`） | §5.1/§5.2/§7.3：删除字符级拒绝，保留 `--literal-pathspecs` + `:`/`-` 开头拒绝；测试加方括号路径夹具 |
| P1 | **冲突（unmerged）未守卫**：`全部暂存` 会把冲突标记标为已解决，随后可提交 | 新增 `conflicts_unresolved`：stage/unstage/commit/discard 拒绝冲突路径与 `all`；UI 禁用按钮并提示（§5.1/§5.3.3/§6.3/§7.5/§9.1） |
| P1 | env 白名单缺 Windows 必需变量（`APPDATA` 等）；`git` 未用 `findExecutable` | §5.1/§7.7：按平台白名单；git 与 gh 同样 `findExecutable`；测试夹具改用临时 HOME/本地配置（不再依赖会被剥离的 `GIT_CONFIG_*`） |
| P1 | `diverged` 状态「同步」按钮必然失败 | §5.3.3/§6.3：`/git/sync` 分叉时 409 `diverged`；UI 分叉隐藏主操作并提示；主按钮改为 拉取/推送/发布（不展示同步） |
| P1 | 重命名绕过 commit 越界校验（`--name-only` 只给新路径）；unstage 重命名只传新路径不完整 | §5.3.3/§6.3：commit 用 `--name-status -z`（或 `--no-renames`）校验新旧路径都在 prefix；unstage 带 `origPath` 并由服务端核验 |
| P1 | 压栈保护条件对桌面端成立导致永久暂缓 | §6.2：保护仅 `isMobileView()` 下生效 |
| P1 | 确认框 `action` 内导航触发双重 `history.go`；`confirmUi.busy` 时关面板残留 confirmModal | §6.2：`onConfirm` 只做 API，关闭后再导航；busy 时等待/拒绝关闭；reconcile pending 期间不再发起新 `history.go` |
| P2 | status 缓存存裁剪后结果会串子目录；discard 白名单需实时 status | §5.3.1/§5.3.3：缓存仓库根原始状态、每次按 prefix 派生；写操作白名单在锁内实时取 status |
| P2 | `check-ignore` 路径基准（`-C repoRoot` 需仓库根相对路径）；`.git` 条目（worktree 文件）；`dir` 校验不允许目录 | §5.2/§5.3.8：check-ignore 输入加 prefix；按名跳过 `.git` 条目；新增 `normalizeTreeDir` |
| P2 | 根提交 `diff-tree <sha>^ <sha>` 无效；`--numstat` 无状态字母；unborn staged before 未定义 | §5.3.2/§5.3.5：根提交单参数 `--root`；状态字母取 `--name-status -z`；unborn before 为空 |
| P2 | commit message 含 NUL 会抛错；`-` 开头有歧义 | §5.3.3：拒绝 `\0`；`--message=<message>` 单参数 |
| P2 | `STALE` 未归类；gh 未登录判定窄 | §5.3.7：`STALE` 归中性；匹配 `HTTP 401`/`Bad credentials` |
| P2 | 空变更仍显示「全部暂存」；提交并推送部分失败提示不明；`unpublished` 判据 | §6.3：空变更显示「没有更改」并禁用；「已提交 abc1234，推送失败」分阶段提示；判据改 `unpublished && !unborn` |
| P2 | 读接口无按主体限流/并发上限 | §5.1/§7.6：读 180 次/分钟 + 全局 git/gh 子进程并发上限 4 |
| P2 | HTTP 路由层测试无法注入 fake `gh`/`ENOENT` | §5.1/§9.1：`createExecutionServer` 支持 `gitRunner`/`ghRunner` 注入 |
| P2 | §8 在途改动计数与实际 `git status` 不符；行号引用漂移；`svgIcon` 表述矛盾 | §8 改为 8 改 + 2 新增（10 路径，以实际为准）；关键引用改用符号名；§6.1 图标表述更正 |

### 11.5 待定项（如无异议按默认实施）

1. 非 UTF-8 文件**内容**按替换字符展示并提示；非 UTF-8 **文件名**只读不可操作（默认，已写入 §5.2/§7.11）。
2. 不做 `gh pr create`；保留「在 GitHub 上打开」外链（默认）。
3. 提交信息草稿按 conversation 存 `sessionStorage`（仅本机、不跨设备、成功清空）（默认）。
4. hub 首页展示「已是最新 / N 个未提交」摘要与检查状态点（本方案增强，与 Orca 截图区分）（默认）。
5. 合并/变基/挑选仅展示状态与冲突列表，不提供执行入口；`prepare-commit-msg`/`post-*` git 钩子在可信本机仓库前提下接受执行（默认）。

