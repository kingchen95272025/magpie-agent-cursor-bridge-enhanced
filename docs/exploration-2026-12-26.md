# 探索性测试轮记录（Issue #62 批次 5 · 2026-12-26）

> 插件 0.3.33 → 0.3.34（引擎 0.2.67 不变）；F1–F4 全量方向。方法：隔离环境（临时 HOME/root/settings + 模拟 Magpie 网关 + 真实引擎 `--init-ca`/真实引擎进程），系统命令（`launchctl`/`systemctl`/`security`/`certutil`/`magpie`）注入假实现；夜间场景与本地多轮探索共用同一套动作池与夹具。

## 1. 覆盖场景

| 方向 | 落点 | 做了什么 |
|---|---|---|
| F1 安装 → 首次配置 → 迁移 → 卸载 → 重装 | `test/nightly/scenarios/install-journey.mjs`（新增 nightly 场景 `install-journey`） | 隔离临时 HOME/root：`verifyPackageFiles`/`verifyEngine` → `initializeCertificate`（真实引擎 `--init-ca`；macOS 预置夜间受信 CA，Linux 走真实生成 + argv/trust 标记）→ `stage` + 激活日志 → `activate`（假 launchctl/systemctl + 假 launch 启动真实暂存 release 的 supervisor）→ 校验 plist/systemd unit 路径、旧 release 剪枝、`installation.json`；安装 wrapper/shell hook/env hook/`cursor-agent` 入口并确认预置 rc 与官方入口被保留；无模型待机（`standby`）→ 写入模型（`connected`）→ 真实对话回包、代理写入隔离 Cursor settings 与 journal；SIGTERM 停止后代理还原；把配置根复制到「第二台机器」重新安装：CA 复用不变、历史保留、真实对话可用；模拟卸载（stopJob/restoreProxy/remove* 与 rc/入口恢复，CA 与数据保留）；重装：release 复用、CA/历史保留、再次对话成功 |
| F2 随机操作多轮 | `test/harness/explore-actions.mjs`（新增）、`test/harness/basic-actions.mjs`（拆出）、`test/nightly/scenarios/random-ops.mjs`（升级为 12 种子 × 40 步） | 动作池从 5 个文件级动作扩展到 23 个：bridge-settings 写入/半截/非法、timeline、connection 半截/禁用、损坏 settings journal（apply/restore）、只读 root 往返、真实 supervisor 启动/优雅停止/SIGKILL、控制台服务启停 + `/api/settings`（合法/越界/畸形 JSON）+ 清理预览 + 诊断导出、执行服务启停 + 状态接口、清理预览、保留清理；种子 + `roll` 可确定性回放，失败自动 `minimizeFailure` 收缩并给复现命令（`--pool=explore`）。本地加轮 25 种子 × 60 步、40 种子 × 50 步本地探索全部通过 |
| F3 边界条件 | `test/nightly/scenarios/boundary.mjs`（新增 nightly 场景 `boundary`） | 特殊字符路径（空格/中文/单引号/`$`/`#`）：settings/timeline/connection/proxy journal 及真实 supervisor + 引擎 + 对话；半写配置（bridge-settings、timeline、connection、settings-journal）；只读 root（写入报明确错误、timeline 静默、无部分状态）；时区切换（UTC ISO 时间戳一致）、未来 mtime / 未来时间戳行不被误删、过期行被清；控制台并发保存合并、外部编辑保留、越界值/畸形 JSON/只读目录 400 且文件不变、`__proto__` 不污染；隔离 rc 钩子（真实 HOME 的 rc 文件哈希不变） |
| F4 长期累积 | `test/nightly/scenarios/accumulation.mjs`（新增 nightly 场景 `accumulation`）+ `test/handles.test.js`（新增单测） | 同一隔离安装上 4 轮循环：真实 supervisor + 引擎 → 对话 → SIGTERM 停止 → 控制台服务启停 + `/api/settings` + `POST /api/diagnostics` → 执行服务启停 + 状态接口；每轮采样子进程、fd（`lsof`/`/proc`）、活动资源、RSS、临时转储、诊断包、根目录文件；空闲后断言回落（无子进程、无监听 server 句柄、fd/RSS 有界、诊断包每轮 +1、临时文件不超上限、各轮耗时无恶化、DB 完整性）；进程内单测反复启停控制台/执行服务器 8 轮，断言监听句柄归零、活动资源不增长、无监听器泄漏告警 |

## 2. 新发现问题（每个附最小复现；均为小缺陷，本批修复并加入回归）

### F3-1 隔离 home 下 supervisor 仍改写真实用户的 shell rc（已修复）

- **现象**：以 `CURSOR_BRIDGE_HOME=<临时目录>` 启动 `bridge.js supervise` 时，`~/.zshrc` 的 agents-window 注入块被改写成指向该临时 root 的 `agent-env`。D1 性能场景（`test/nightly/scenarios/performance-baseline.mjs`）在本机运行时曾把真实 `~/.zshrc` 指向已删除的 `cursor-bridge-perf-d1-*` 目录。
- **根因**：`bridge.js` 的 `ensureAgentsWindowHook()` 调用 `installEnvHook({root})` 时未传 `home`，默认 `os.homedir()` 忽略 `CURSOR_BRIDGE_HOME`。
- **最小复现**：`HOME=<真实 home> CURSOR_BRIDGE_HOME=<临时目录> CURSOR_BRIDGE_ROOT=<临时 root> node bridge.js supervise`（1 秒后检查真实 `~/.zshrc`）。
- **修复**：`installEnvHook({root, home: homeDir()})`（`bridge.js`）。
- **回归**：`test/supervisor.test.js`「supervisor start writes the agents-window hook into CURSOR_BRIDGE_HOME, not the real home」；`boundary` 场景在特殊路径 supervisor 检查中同时断言隔离 home 收到钩子且真实 rc 文件哈希不变。
- **附带处理**：本机被 D1 污染的 `~/.zshrc` 已按真实配置根恢复。

### F3-2 损坏的 `settings-journal.json` 让 apply/restore 永久抛错（已修复）

- **现象**：journal 文件内容不可解析时，`applyProxy`/`restoreProxy` 直接 `JSON.parse` 抛 `Unexpected end of JSON input`；supervisor 每次启动/连接/停止都失败并保留坏文件，`bridge.js restore` 与卸载路径也会报错。
- **最小复现**：向 `settings-journal.json` 写入 `{"settings":"x","entries":` 后调用 `applyProxy(settings, journal, 'http://127.0.0.1:18889')` 或 `restoreProxy(journal)`。
- **修复**：`lib/settings.js` 新增 `readJournal()`：解析失败时把文件改名为 `<journal>.corrupt-<epoch>` 保留诊断并 `console.error`，随后按无 journal 继续（与「settings.json 损坏时保留 journal 待重试」的既有语义区分开）。
- **回归**：`test/settings.test.js`「a corrupt settings journal is isolated so connect, disconnect and uninstall keep working」；`boundary` 场景 `half-written-config` 检查。

### F4-1 supervisor 收到 SIGTERM 后多存活约 12 秒（已修复）

- **现象**：引擎已在 SIGTERM 后立即退出、supervisor 也已打印 `[bridge] supervisor stopped`，但 Node 进程仍保持存活约 12 秒（实测 SIGTERM → 退出 14.0s；F4 场景每轮 `stopMs=9004ms` 被 SIGKILL）。launchd/systemd/控制台「停止」与安装升级都会等这段延迟，表现为停止慢或超时（此前 D1 冷启动场景观察到 supervisor SIGTERM 12s 不退出）。
- **根因**：`lib/supervisor.js` `terminate()` 用 `Promise.race([done, wait(engineStopTimeoutMs)])` 等待引擎退出；引擎先退出后，`wait()` 创建的 12 秒 `setTimeout`（被引用）未清理，继续撑住事件循环。
- **最小复现**：启动真实 supervisor 并完成一轮对话后发 SIGTERM，记录从信号到进程退出的时间（修复前 14.0s，修复后 2.0s）。
- **修复**：`terminate()` 改用可取消并 `unref()` 的 `setTimeout`，`Promise.race` 结束后 `clearTimeout`；超时后仍按原逻辑 SIGKILL 并等待退出。
- **回归**：`test/supervisor.test.js`「shutdown clears the engine stop timer instead of lingering for the full grace period」（子进程计时断言；旧实现 3036ms 失败、修复后 24ms 通过）；`accumulation` 场景新增 `stop-graceful-bounded`（每轮 `stopMs` < 6s）与 `stop-not-slower`，`stopMs` 从 9.0s 降至 2.0s。

## 3. 观察（未确认为缺陷）

- **待机 → 连接目录热加载窗口**：supervisor 在引擎启动时写入 `effective.json`（待机 0 模型 → 连接后 1 模型），引擎最多 2 秒轮询后才把新模型哈希注册进 store；窗口内用新哈希发 Run 会被引擎当作非本地模型转发 Cursor 上游并返回 400（真实客户端只能从引擎目录得知哈希，冲突窗口极小）。测试改为轮询 `model_configs` 等待注册后再发 Run。
- **并发建库窗口的清理预览**：`bridge.db` 刚由待机引擎创建、迁移尚未建表时，`previewCleanup(scope:'sessions')` 抛出「数据库缺少会话表，无法按天清理」（控制台返回 400）；属瞬态，随机动作池按预期结果记录。
- **随机操作工具调用形态**：`cleanup-preview`/`retention-prune` 在无引擎、空库时返回 `exists:false` 等正常结果；`POST /api/diagnostics {run}` 在未连接时返回 502 与明确提示，动作池按预期结果接受。

## 4. 盲区（本轮未覆盖及原因）

- 慢磁盘写入延迟未模拟（夜间 runner 无可控故障文件系统）；仅覆盖只读目录与超时改写。
- 系统时间真正跳变（`clock_settime`）未做；用不同 `TZ` 子进程与未来 mtime/未来时间戳行模拟。
- 第三方 Magpie 插件与桥接并发修改 `bridge-settings.json` 未纳入（外部编辑器 + 控制台并发已测：外部编辑保留、控制台自身写入串行合并）。
- F1 在 macOS 使用夜间预置受信 CA（新 CA 的生成与信任已有 `install.test.js` 单测；自动信任需要钥匙串授权，不适合夜间）。
- 真实 Grok Build GUI、Remote SSH 真机、浏览器首屏/滚动帧（Tier 2）仍需发版前抽测；Windows 夜间未跑（PR CI 单测仍覆盖 Windows）。
- 真实 8h/24h 长跑依赖 `scripts/disk-soak.mjs` 或 `workflow_dispatch hours`（宿主单 job 6h 上限）。
- Linux 运行器上 F1/F3/F4 的首次远端执行结果见 `docs/test-blueprint.md` §16（夜间流水线）。

## 5. 轮次与完成情况

- 本地探索（darwin-arm64，引擎 0.2.67）：F2 随机操作 25 种子 × 60 步、40 种子 × 50 步全部通过；12 个夜间场景本地全绿（见蓝图 §16）。
- 新增回归：单元测试 5 项（共计 566 项：537 通过 / 29 平台跳过 / 0 失败）；夜间场景 3 个 + `random-ops` 升级。
