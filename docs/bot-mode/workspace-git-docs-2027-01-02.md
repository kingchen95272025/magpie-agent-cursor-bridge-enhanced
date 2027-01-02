# Bot 默认工作目录 / Git 初始化 + Bot 文档迁移与新增（2027-01-02）

> 范围：Bot 默认工作目录自动创建、创建时 Git 初始化、旧 Bot 与工作区面板三态兼容；以及 Bot 相关文档迁入 `docs/bot-mode/`、新增介绍与使用指南。本文所有数字与场景取自当日隔离验收与真实环境（Web / Android 模拟器）复验记录，已做隐私脱敏（不含个人路径、域名、密钥与真实 Bot 名称）。

## 1. 结论摘要

- **默认工作目录**：创建 Bot 未指定 `workspace` 时，服务端在 `~/.cursor-bridge/bots/<名称 slug>` 自动创建独立子目录；Bot 改名不搬迁目录，删除 Bot 保留目录。
- **Git 初始化默认开启**：`POST /api/execution/bots` 默认 `initGit: true`，创建后执行 `git init -b main` + 初始提交（空目录）/ 仅 init（非空目录），失败不阻断 Bot 创建，结果写入响应 `gitInit`。
- **旧 Bot 就地兼容**：不批量迁移旧工作目录；`workspaceSource` 缺省补写 `custom`；已有 Git 目录直接可用，非 Git 目录可在工作区面板一键初始化。
- **工作区面板三态**：正常 Git 仓库 / 非 Git（状态卡 +「初始化 Git 仓库」按钮，源代码管理与检查项禁用）/ unborn（已 init 无提交的「尚无提交」文案）；新增 `POST /api/execution/git/init` 幂等接口（Bot 会话与普通会话通用）。
- **文档整理**：12 份 Bot 相关文档 `git mv` 进 `docs/bot-mode/` 并修复全部引用；新增对外介绍与使用指南（共 26 张演示截图）并完成隐私脱敏自检；全量链接校验 0 失效。
- **验收**：隔离 API 42 PASS / 隔离 Web 31 PASS；真实部署（6 文件覆盖 + 新进程由 supervisor 自动拉起）+ 真实 Web / App 复验通过；`npm test` 1276 项 1246 通过 0 失败 30 skipped。

## 2. 工作目录与 Git：已确认的四项方案

| # | 方案 | 落地 |
|---|---|---|
| 1 | 默认工作目录 | `~/.cursor-bridge/bots/<名称 slug>`，服务端自动创建（0755）；显式传入 `workspace` 则视为自定义目录（realpath） |
| 2 | 初始化 Git 默认开 | 创建时 `git init -b main`；空目录同时创建初始提交；仓库级身份兜底（全局缺 `user.name` / `user.email` 时写 local 兜底）；已有仓库自动跳过 |
| 3 | 旧 Bot 不迁移、就地兼容 | `workspace` 原样保留，`workspaceSource` 缺省补写 `custom`；改名 / 改其它字段不改变 workspace；旧 Bot 可在工作区面板就地初始化 Git |
| 4 | 工作区面板三态兼容 + 就地初始化 | 正常态、非 Git 态（状态卡 + `#wsInitGit`）、unborn 态（「尚无提交」）；源代码管理 / 文件 / 检查项按状态启用或带副标题禁用 |

## 3. 实现

### 3.1 默认目录与 slug 规则

- `workspaceSlugFor(name, id)`：保留 Unicode 字母 / 数字（含中文）；空白与符号折叠为单个 `-` 并去首尾 `-`；按码点截断 ≤40；结果为空或全非法时回退 `bot-<id 前 8 位>`。
- 冲突追加：与默认根下已有目录或 `bots.json` 现有 `workspace`（大小写不敏感）冲突时依次追加 `-2`、`-3`…，总长仍 ≤40；Bot 已删除但目录保留时同名重建同样触发目录级冲突。
- `workspaceSource`：创建时未显式指定为 `default`，显式指定（或 PATCH 修改 workspace）为 `custom`；落盘 `bots.json`（`initGit` 不落盘，属保留字段）。
- 目录权限：默认根与新建子目录 0755；Bot 私有数据文件保持 0600。

### 3.2 `POST /api/execution/bots` 的 `initGit` 与 `gitInit`

- 请求体可选 `initGit`（布尔，默认 `true`）；非布尔 → `400 invalid_request`（「initGit 必须是布尔值」，不创建 Bot / 目录）。
- 响应 `200 {ok, bot, gitInit?}`：`gitInit` 为 `{ok, already, initialCommit, nested?, code?, error?}`；`initGit: false` 时无 `gitInit` 字段。
- 初始化失败不阻断创建：`gitInit = {ok:false, code, error}` 并记日志，Bot 仍创建成功，可稍后在「工作区」面板重试。

### 3.3 `git.init(workspace)` 行为表

| 场景 | 行为 | 返回 |
|---|---|---|
| 已是仓库根 | 跳过，不重复 init / 提交，不写 `.gitignore` | `already:true, initialCommit:false` |
| 空工作区（忽略 `.git` 后无条目） | `git init -b main` + 写 `.gitignore`（`.DS_Store` / `Thumbs.db`）+ 初始提交 `Initial commit`（空内容用 `--allow-empty`，`-c commit.gpgsign=false`） | `ok:true, already:false, initialCommit:true` |
| 非空非 Git 目录 | 仅 `git init -b main`，不自动提交、不写 `.gitignore`（unborn） | `ok:true, already:false, initialCommit:false` |
| 位于外层 Git 仓库的子目录 | 在当前目录创建独立嵌套仓库，workspace 成为仓库根 | 同上并带 `nested:true` |
| 路径不存在 / 非目录 | 抛错 | `404 workspace_not_found` |
| git 不可用 / 无法执行 | 抛错 | `424 git_unavailable` |

- 初始提交前执行身份兜底：全局 / 系统未配置 `user.name` 或 `user.email` 时写 repo 级 local 兜底（`<系统用户名>` / `<用户名>@localhost`），已有配置不覆盖。

### 3.4 `POST /api/execution/git/init`

- 请求 `{conversation}`：按会话解析 workspace（Bot Home 会话与普通会话通用；不接受客户端传路径，避免越权）。
- 成功 `200 {ok, already, initialCommit, nested?, gitInit, status}`（`status` 含 `repo.root` 等）；幂等，重复调用返回 `already:true`。
- 错误码：`conversation` 缺失 / 非法 → `400 invalid_request`；会话或目录不存在 → `404 workspace_not_found`；`text/plain` → `415 unsupported_media_type`；`application/json` 坏 JSON → `400 invalid_request`（本轮修复，原为 500）；git 不可用 → `424 git_unavailable`。
- 写限流沿用工作区写限流（默认 60 次/分）→ 超限 `429 rate_limited`（正常 UI 使用无影响，脚本批量写时重试即可）。

### 3.5 前端

- **创建向导第 3 步**：`#botWorkspaceModeSeg`「默认目录（推荐）/ 自定义目录」分段；默认显示 `#botWorkspaceDefaultHint`（`~/.cursor-bridge/bots` 下按名称自动创建），自定义显示 `#botWorkspaceCustomField`（输入框 + 浏览，`#botWorkspaceInput`）；`#botInitGit` 开关默认勾选，行内说明 + `#botInitGitHint`（默认目录：创建时自动初始化；自定义：已有仓库自动跳过；失败不影响创建可稍后重试）；完成页显示「工作区（默认目录 / 自定义目录）」与 Git 仓库状态（「已初始化 Git 仓库并创建首次提交」/「已初始化 Git 仓库（未创建首次提交）」/「已初始化 Git 仓库」）。
- **Bot 设置 → 模型与工作区**：`#botSetWorkspaceSource` 显示「默认目录 / 自定义目录」+ 路径 + 「修改工作目录」；`#botWorkspaceModal` 回填原路径、浏览 / 取消 / 保存；保存成功显示「已保存新工作目录：新建会话 / 新建 Home Chat 后生效（当前会话仍用旧目录）」+「新建 Home Chat」「完成」，toast 同义提示；弹窗说明「Bot 改名不会自动搬迁工作目录」。仅显式自定义路径才会 PATCH `workspace`，避免把 `default` 误改。
- **工作区面板三态**：
  - 正常（Git 仓库）：hub 标题为分支名，菜单「源代码管理 | 分支 main」（或「未发布」等状态）、「文件 | 目录名」、「检查项 | PR 与 CI 检查」均可点；
  - 非 Git：状态卡 `.cx-ws-notrepo`「当前工作区还不是 Git 仓库」+ 说明「文件可正常使用；源代码管理与 PR/CI 检查需要 Git 仓库。初始化后可在这里查看更改、提交与检查项。」+ `#wsInitGit`「初始化 Git 仓库」+「重试」；「源代码管理」禁用（副标题「需先初始化 Git 仓库」）、「检查项」禁用（副标题「需 Git 仓库与 GitHub 远端」）、「文件」可点（空目录显示「空目录」）；点 `#wsInitGit` → 全局遮罩「正在初始化 Git 仓库…」→ toast「已初始化 Git 仓库」→ 状态卡消失、菜单恢复可点；
  - unborn（已 init 无提交）：「源代码管理 | 尚无提交（暂存并提交第一个更改）」；源控页分支「main（尚无提交）」、空态标题「尚无提交」+ 副说明「暂存并提交第一个更改」；检查项无远端时显示中文提示「当前仓库没有配置 GitHub 远端」（`no_github_remote`）。

## 4. 验收中修复的小问题

1. **坏 JSON 500 → 400**：`readWorkspaceJsonBody` 捕获 `readJsonBody` 的解析 / 类型 / 过大错误，统一转 `400 invalid_request`；`POST /api/execution/bots`、`POST git/init` 等工作区 JSON 写路由一致。
2. **检查项无远端英文文案**：`no git remotes found`、`none of the git remotes` 等 gh 输出统一映射为 `no_github_remote` 中文「当前仓库没有配置 GitHub 远端」。
3. **`#botInitGitHint` 被隐藏**：新建向导原 `initGitHint.hidden = !existing` 导致新建时隐藏；改为恒显示（`hidden = false`），两态文案（默认目录 / 自定义目录已有仓库自动跳过）均可读。
4. **unborn 文案接入**：`wsRepoStateLabel` 接入 hub 副标题「尚无提交（暂存并提交第一个更改）」、源控页分支「main（尚无提交）」与空态标题「尚无提交」，不再只显示「没有更改」。

## 5. 验收

- **隔离验收**（隔离服务 + 隔离 home + `/tmp` 临时目录，未触真实环境）：
  - API 44 项：**42 PASS**，另 1 项 OBSERVE（PATCH `{initGit}` 被保留字段忽略，属预期）与 1 项 FAIL（`application/json` 坏 JSON 返回 500，随后按 §4 修复，真实 API 3.3 复验为 400）；覆盖默认目录 / slug / 冲突 / `initGit` 各分支 / `git/init`（含错误码）/ 旧 Bot 兼容 / `bots.json` 落盘 / 清理。
  - Web 32 项：**31 PASS** + 1 WARN（`#botInitGitHint` 隐藏，随后已修，真实验收确认可见）；覆盖向导第 3 步（默认 / 自定义）、设置修改工作目录、工作区面板三态与 `#wsInitGit`、移动 390×844 无横向溢出。
- **真实部署**：覆盖 release `control/` 6 个文件（`bot-store.js` / `execution-git.js` / `execution-server.js` / `execution-ui.js` / `execution.css` / `execution.html`），逐文件 `cmp` 一致、`node --check` 通过；结束旧进程后新进程由 supervisor 自动拉起，健康检查 200，公网页面资产戳与 release 一致、日志无报错。
- **真实 API / Web**：默认目录真实创建并验真（`~/.cursor-bridge/bots/<名称>` 下 `.git` / `.gitignore` / `Initial commit` / `main`、`workspaceSource=default`）；同名冲突 `-2`、符号名折叠、`initGit:false`、非法 `initGit` 400、坏 JSON 400、`git/init`（空目录 / 非空 / 已仓库 `already` / 普通会话通用）、PATCH 修改工作目录、旧 Bot 兼容；工作区面板正常态 / 非 Git 三态 / `#wsInitGit` / unborn「尚无提交」、检查项 `gh` 未登录引导。首轮 API 2 项 / Web 2 项 FAIL 均为脚本时序或统计口径误报（批量写触发 60 次/分限流 429 与受牵连项；文件列表加载等待不足、临时目录校验计入浏览器 profile），复核后均通过。
- **真实 App**（Android 模拟器，App 0.2.7）：向导第 3 步默认 / 自定义切换 + `#botInitGit` 勾选 + `#botInitGitHint` 完整两行显示；Bot 设置「修改工作目录」弹窗回填 / 取消（原 Bot 无改动）；工作区正常态、非 Git 三态、`#wsInitGit` 初始化（遮罩 + toast + 菜单恢复）、unborn 文案；移动端无横向溢出；console error / exception 0（仅预期业务 409 `not_a_repo`）。
- **测试数字**：`npm test` 1276 项：1246 通过 / 0 失败 / 30 skipped（2027-01-02 15:34 实测，已含本轮全部新增测试）。

## 6. 文档迁移与新增

- **12 份文档 `git mv` 到 `docs/bot-mode/`**：
  `bot-layer-frontend-integration-design.md`、`bot-memory-context-design.md`、`bot-mode-e2e-design.md`、`bot-mode-review-2027-01-01.md`、`m1-live-e2e-report.md`、`m2-bot-automation-notify-e2e-report.md`、`m3-bot-ui-e2e-report.md`、`m4-events-m3-ui-e2e-report.md`、`m6-memory-phase2-e2e-report.md`、`opt-backlog-improvements-2027-01-02.md`、`orca-bot-memory-context.md`、`orca-bot-vs-remote-voice.md`。
- **链接修复**：`docs/README.md` 12 处旧链接改指 `bot-mode/…`；迁移文档正文路径引用 8 处（复核记录 3、M6 报告 2、遗留优化报告 2、Orca 记忆调研 1）；`design/bot-layer` 引用同步（`README.md` 5 行 8 处、`index.html` 2 处、`parts/shell.html` 2 处）。
- **`docs/README.md` 索引**：新增「Bot 模式介绍」「Bot 模式使用指南」两行，原 12 行改指新目录；本次再补两行（[远程控制端 UI 复核报告](remote-control-ui-review-2027-01-02.md)、本报告）。
- **新增两份文档**：
  - `bot-mode-introduction.md`（449 行）：对外介绍——设计理念、架构、关键机制、与 Orca bot 对照、安全边界、已知限制；
  - `bot-mode-usage-guide.md`（499 行）：完整使用指南（第 1–13 章，配演示截图）。
- **演示截图 26 张**（`docs/bot-mode/images/`）：在临时演示环境 + 虚构 demo 数据下生成；隐私脱敏自检通过——不含个人域名、用户名、真实密钥 / 令牌与真实环境数据。
- **链接校验**：`docs/` 与 `design/` 相对链接全部可解析，0 失效。
- **源码注释路径**：5 个文件 8 处 `docs/…` 设计文档路径更新为 `docs/bot-mode/…`（`bot-ai.js`、`bot-context.js`、`bot-events.js`、`bot-tidy.js`、`execution-server.js`）。

## 7. 遗留与说明

- 删除 Bot 不删除工作目录（设计保留，如需清理请手动处理）；保留目录会使同名重建追加 `-2` / `-3`。
- 空目录经 `#wsInitGit` 会按设计自动创建初始提交（进入正常态「分支 main / 没有更改」）；unborn「尚无提交」只在非空目录仅 init 不提交时出现；unborn 源控页仍带既有提示「无法解析用于比较的基础分支」。
- 非 Git 工作区打开面板期间每 3.5 秒轮询 `git/status` 会产生预期 `409 not_a_repo` 日志（业务拒绝，非故障）。
- 桌面浮层缩窄到移动视口后关闭的历史回退行为属既有实现（非本次改动），真实移动路径正常。
- App 壳旧缓存 CSS 覆盖问题与 App 端更新记录等见 [远程控制端 UI 复核报告](remote-control-ui-review-2027-01-02.md)。
