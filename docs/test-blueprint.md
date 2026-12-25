# 发版回归、长稳与探索性测试蓝图（Issue #62）

> 回应 [issue #62](https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/issues/62)：建立发版回归与长稳测试，系统排查会话中断、交互卡顿和磁盘占用增长。
>
> 本文盘点**桥接层**（本仓库，插件 0.3.29 / 引擎 0.2.64）与**引擎层**（`cursor-byok-enhanced` 0.2.64）的测试现状，给出测试矩阵、性能/磁盘基线方案、CI 落地计划与分批实施路线。
>
> **状态**：批次 1–5 已实施（详见 §12–§16）。原蓝图（2026-12-25）先产出方案，各批次实施前按门禁单独确认。

## 目录

1. [结论摘要](#1-结论摘要)
2. [范围与分层边界](#2-范围与分层边界)
3. [现状基线](#3-现状基线)
4. [测试矩阵](#4-测试矩阵)
5. [性能基线方案（P1 流畅度）](#5-性能基线方案p1-流畅度)
6. [磁盘基线方案（P1 磁盘占用）](#6-磁盘基线方案p1-磁盘占用)
7. [CI、夜间与发版前验证落地](#7-ci夜间与发版前验证落地)
8. [工具与诊断能力规划](#8-工具与诊断能力规划)
9. [分批实施路线](#9-分批实施路线)
10. [风险、边界与盲区](#10-风险边界与盲区)
11. [与 issue #62 清单的逐项映射](#11-与-issue-62-清单的逐项映射)

## 1. 结论摘要

1. **两层已有可观的「组件契约级」测试，缺的是跨层、可重复、可量化的端到端验证。**
   桥接层 29 个测试文件约 13.1k 行（另有 1 个手动生命周期脚本；最近记录 524 项：495 通过、29 平台跳过、0 失败）；引擎层 324 个单元测试 + 158 个集成测试（25 个主题文件，按 `#[test]`/`#[tokio::test]` 统计）。这些测试大多以依赖注入、`FakeProvider`、临时目录和微型 HTTP 服务驱动单个组件；issue 中反复出现的问题（消息不丢、不重复执行、故障分层、长稳与磁盘增长）恰恰发生在组件之间与长时间运行的边界上。
2. **PR CI 只覆盖「单测 + 语法 + 引擎标签校验」，没有夜间、故障注入、性能或磁盘基线。**
   引擎 `cargo test` 只在 Linux 运行（ubuntu-22.04），macOS/Windows 只跑桌面端 clippy；桥接测试不到引擎仓库；两仓库没有把「插件版本 × 引擎版本」组合起来验证的流水线。
3. **真实验证仍依赖手动。**
   `test/manual-lifecycle.mjs` 是唯一生命周期脚本，且其「网关不可达 → error」断言与当前 supervisor 的容错行为已不一致（见 [风险与盲区](#10-风险边界与盲区)）；真实客户端（Grok Build GUI）与 Remote SSH 验证依靠人工点按。
4. **计时与诊断的数据基座已经存在，可直接用来建立基线。**
   引擎 `llm_calls` 记录 `queue_ms` / `ttfb_ms` / `ttft_ms` / `ttfr_ms`（首个有效响应，按 `is_valid_response_event` 剔除心跳、用量与完成标记）/ `duration_ms` / `http_status` / `error_kind`；引擎有 `cursor_run_traces` 与 trace artifacts；桥接有脱敏 `timeline.json`、诊断包（日志尾部、关联提取、注入诊断）与 `/__byok-api__/runs`。缺的是统一口径、固定负载、采样报告与跨版本对比。
5. **磁盘治理只有「按时间」没有「按容量」。**
   `pruneDatabase` 支持调用日志/会话按天批删（不 VACUUM）；控制台手动清理支持范围清理 + 备份 + `quick_check` + VACUUM；`data/backups` 保留 3 份、`releases/` 与 `engine-cache/` 只保留当前版本、`engine.log` 4 MiB 轮转。但 `data/diagnostics`、`execution-service.log`、`supervisor.log`、`$TMPDIR/bidi-dump-*.bin` 没有上限，也没有容量预算、占用明细（文件分类）与清理预览。
6. **建议按 5 批落地**（见[第 9 章](#9-分批实施路线)）：
   ① 测试与诊断基座（按 Run ID 导出脱敏时间线、占用明细与清理预览、随机测试骨架）→
   ② P0 跨层回归进入 PR CI →
   ③ 故障注入与夜间长稳 →
   ④ 流畅度与磁盘基线报告 →
   ⑤ 探索性测试轮（安装/迁移、随机操作、边界、长期累积）。
   每批完成后在 issue #62 下记录新增覆盖、发现的问题与遗留盲区。

## 2. 范围与分层边界

### 2.1 两层职责（测试归属的地基）

| 行为域 | 主要责任层 | 代表实现 |
|---|---|---|
| Run 生命周期、模型调用、工具轮次、检查点、上下文压缩 | 引擎层 | `server/src/run`、`server/src/cursor`、`server/src/provider` |
| 存储与迁移（`bridge.db`、blobs、`llm_calls`、`cursor_run_traces`） | 引擎层 | `server/src/store`、`server/migrations` |
| 网络与协议代理、官方模型转发、HTTP 版本协商 | 引擎层 | `server/src/api`、`server/src/network.rs`、`vendor/hudsucker` |
| 进程监管、引擎启停、代理设置还原、端口迁移 | 桥接层 | `bridge.js`、`lib/supervisor.js`、`lib/settings.js` |
| 安装/升级/卸载/自启动/证书信任/Remote-SSH/Agent 接管 | 桥接层 | `install.js`、`lib/install.js`、`lib/remote-ssh.js`、`lib/cursor-agent.js` |
| 控制台 API、数据库管理、诊断包、自检 | 桥接层 | `control/server.js`、`control/database.js`、`control/diagnostics.js`、`control/selftest.js` |
| 实时执行页与 Agent Host 控制（队列/停止/问答） | 桥接层 | `control/execution-server.js`、`control/execution.js`、`control/agent-host.js` |
| 数据目录、环境变量、桥接 ↔ 引擎 HTTP 接口 | 跨层契约 | `CURSOR_BYOK_DATA_DIR`、`effective.json`、`/__byok-api__/*`、`status.json` |

### 2.2 三条原则

- **场景发生在哪一层，用例就归哪一层**；跨层只保留接口契约和端到端冒烟，避免在两层重复建设。
- **基线条目必须能拆分「上游等待」与「桥接/引擎自身耗时」**，心跳、用量、完成标记不计入首个有效响应（沿用引擎 `provider::is_valid_response_event` 口径）。
- **本轮只输出蓝图**；测试、CI 与产品代码改动留在后续批次，按批次单独复核。

## 3. 现状基线

### 3.1 仓库与版本

| 项目 | 桥接层（本仓库） | 引擎层（`cursor-byok-enhanced`） |
|---|---|---|
| 当前版本 | 0.3.29（工作区有未提交的 0.3.29 改动，含 `lib/agents-window-repair.js`） | 0.2.64（commit `d52fcf5`，工作区干净） |
| 语言/运行时 | Node >= 20（本机 v24.18.0），`type: module` | Rust workspace（`server`、`apps/desktop`、`crates/semble-core`、`support/benchmarks/semble`） |
| 测试入口 | `node --test test/*.test.js` | `cargo test --workspace --all-targets` |
| 数据库落点 | `<config>/data/bridge.db`（经 `CURSOR_BYOK_DATA_DIR=<root>/data` 传给引擎） | `server/src/bin/cursor-magpie-bridge.rs` 连接 `root.join("bridge.db")` |
| 版本契约 | `version.js`、`package.json`、`integrity.json` 三者一致；引擎 pin `engineVersion`、`engineAssets` 与 `platforms` 各平台摘要 | 引擎标签 `engine-0.2.66`，由桥接 `integrity.json` 与 CI 校验 |

### 3.2 桥接层测试资产

29 个 `*.test.js`（约 13.1k 行）+ 1 个手动脚本 `manual-lifecycle.mjs` + `fixtures/` 目录；最近记录 **524 项：495 通过、29 平台跳过、0 失败**。下表括号内为文件中 `test()` 声明数，合计 524，与最近一次 `node --test` 记录一致。

| 领域 | 文件（用例数） | 关键覆盖 |
|---|---|---|
| 安装与平台 | `install.test.js` 66、`windows-launch.test.js` 23、`platform.test.js` 15、`auto-setup.test.js` 10、`compatibility.test.js` 4 | 独立 CA、引擎摘要与包校验、证书信任、release 剪枝与回滚、激活日志（interrupted upgrade 还原 plist/systemd）、自动初始化去重、Windows 启动器/快捷方式/任务、平台路径 |
| 配置与接入 | `settings.test.js` 30、`bridge-settings.test.js` 24、`config.test.js` 11、`grok-cli.test.js` 22、`orca.test.js` 14 | SSH/JSONC 精确还原、设置校验与回退、代理恢复日志、连接候选与待机、Grok/Orca 接管块 |
| 进程监管与生命周期 | `supervisor.test.js` 31、`supervisor-lock.test.js` 9、`agents-window-repair.test.js` 8、`remote-ssh.test.js` 8、`retention.test.js` 5 | 引擎启停/崩溃恢复/端口迁移/目录热更新/外部改动暂停、锁回收、daemon 代理检测与空闲修复、SSH 隧道与状态时间线、清理子进程 |
| 控制台与诊断 | `control.test.js` 54、`diagnostics.test.js` 17、`selftest.test.js` 6、`ui-css.test.js` 2 | 控制 API、诊断包脱敏与关联提取、注入诊断、分层自检、UI 选择器 |
| 数据与执行视图 | `cursor-agent.test.js` 61、`cursor-store.test.js` 22、`database.test.js` 21、`execution.test.js` 26、`sqlite-worker.test.js` 6、`cursor-network.test.js` 13、`agent-host.test.js` 6、`timeline.test.js` 3 | 代理环境与包装器、Cursor 数据只读总览、清理/备份/`quick_check`、保留策略、执行页状态与 API（含队列接口）、SQLite worker、网络协商日志、Agent Host RPC、时间线 |
| 其他 | `engine-env.test.js` 6、`qr.test.js` 1 | 回环 `NO_PROXY` 注入、二维码编码 |

已知局限：

- **真实引擎参与极少**：`install.test.js` 仅在引擎文件存在时用 `--init-ca`（`skip:!fs.existsSync(engine)`）；其余用假引擎/包夹具。
- **没有跨层进程级验证**：桥接测试不启动真实引擎，执行页用临时 SQLite 与假 Agent Host。
- **没有性能/磁盘测量**：`database.test.js` 校验清理正确性，但不量化增量与释放。
- **手动脚本已过时**：`test/manual-lifecycle.mjs` 仍影响「网关不可达 → error」状态。

### 3.3 引擎层测试资产

**324 个单元测试**（`server/src`，82 个文件）+ **158 个集成测试**（`server/tests`，25 个主题文件）。

| 主题 | 文件（用例数） | 关键覆盖 |
|---|---|---|
| 中断与取消 | `interrupt.rs` 19、`resume_and_cancel.rs` 16 | 运行时 cancel 中止活动 exec、新消息打断并续接、注入打断等待中的工具与忽略迟到结果、取消别名路由、取消后结算 pending round 且跳过重放、无 Store 历史时不经重放副作用工具 |
| 工具轮次 | `tool_round.rs` 18、`tool_round_barrier.rs` 1 | exec 等待客户端结果、无终态关闭变工具错误、exec id 单调不复用、重复 tool_call_id、后台 shell 超时与身份保留、动态 MCP 定义一致 |
| 并发与投递 | `conversation_delivery.rs` 7、`error_lifecycle.rs` 7、`cursor_transport_lifecycle.rs` 2 | 后台子代理/Shell 完成唤醒父代理、Steer 追问顺序、重试复用运行时消息、provider 失败从当前检查点重试并保留已输出、新 Run 替换活动 Run、abort 关闭输出 |
| 历史与恢复 | `image_history.rs` 8、`checkpoint_recovery.rs` 4、`compaction.rs` 6、`root_encoding.rs` 4、`read_image_blob_sync.rs` 3、`prefix_stability.rs` 13、`mcp_catalog_compaction.rs` 1 | 含图历史与缺失图片重试、坏图 `failed_precondition`、checkpoint 依赖内容寻址、恢复时 pending 工具先恢复、压缩重建与溢出重试一次、根消息编码与旧 Blob 摘要迁移、MCP 大目录精简 |
| 协议与转发 | `connect_wire.rs` 6、`protocol_modes.rs` 4、`external_api.rs` 12、`statsig_bootstrap.rs` 1、`resume_timeout.rs` 1 | Connect 帧格式、RunPoll/RunSSE 转发与路由超时 `not_found`、外部 API 与限流、Statsig 引导容错 |
| 审查与提交 | `auto_review.rs` 11、`agent_review.rs` 3、`commit_message.rs` 6 | 分类器超时/重试/备用/失败分支、Bugbot 上行转发、提交信息走配置模型 |
| 知识与其他 | `knowledge_rules.rs` 2、`local_rules_context.rs` 1、`cursor_trace_queue.rs` 2 | 规则 CRUD、trace 异步落库与有序 artifact |

已知局限：

- 集成测试均为 **进程内** 驱动（`TransportRegistry` + `FakeProvider`），不启动真实二进制、不经过真实网络与 MITM，也没有「客户端进程被杀/重连」的进程级场景。
- 没有真实网关故障注入矩阵：`429/5xx`、无首包、仅心跳、半途断流没有集中在同一套脚本里对照。
- 没有性能与磁盘断言/基准（`support/benchmarks/semble` 是检索质量基准，与流畅度无关）。
- 迁移测试覆盖 CRLF/LF 校验和历史兼容、阶段超时，但**没有「升级中断后半途数据库」的真实恢复演练**，也没有外键完整性巡检。
- macOS/Windows 的 `cargo test` 不在 CI 中（只有 clippy）。

### 3.4 CI 与发版流水线现状

| 流水线 | 触发 | 平台 | 内容 | 缺口 |
|---|---|---|---|---|
| 桥接 `.github/workflows/test.yml` | push `master`、PR、`workflow_dispatch` | `macos-15-intel`、`ubuntu-latest`、`windows-latest` | 语法检查、单测、Linux 校验引擎 pin 标签 commit | 无 schedule、无集成/长稳/性能/磁盘、无跨层用例 |
| 引擎 `.github/workflows/ci.yml` | PR、push `main` | 主要 Linux（ubuntu-22.04）；桌面端 clippy 在 Windows/macOS | `cargo fmt --check`、`cargo clippy --workspace --all-targets -D warnings`、`cargo test --workspace --all-targets`、前端 `npm run check` | 无 schedule；server 测试不在 Windows/macOS；无故障注入/基准 |
| 引擎 `engine-assets.yml` / `release.yml` | 手动 / 标签 | 多平台 | 五平台引擎资产构建与 Release | 发版前无自动化真机抽测门禁 |

发版流程（人工）：提交 → annotated tag → 推送 → 构建/上传各平台资产 → GitHub Release → 本机升级验证。

### 3.5 可复用基座（建基线的前置条件）

| 能力 | 位置 | 用途 | 现有限制 |
|---|---|---|---|
| `FakeProvider` | 引擎 `server/tests/support/fake_provider.rs` | 确定性事件流、错误、挂起、门控（`push` / `push_error` / `push_pending` / `push_gated`） | 进程内；无延迟/字节级流控 |
| `FakeCursor` 与抓包夹具 | 引擎 `server/tests/support/fake_cursor.rs` | Connect 帧与 protobuf 编解码 | 仅协议夹具 |
| 微型 HTTP 服务 / mock 网关 | 桥接 `test/*.test.js` 内 `createServer` | 模拟 Magpie 网关、Agent Host、控制 API | 各测试各自实现，未沉淀为共享夹具 |
| 隔离环境变量 | `CURSOR_BRIDGE_ROOT`、`CURSOR_BRIDGE_HOME`、`CURSOR_BRIDGE_SETTINGS`、`CURSOR_BYOK_DATA_DIR`、`CURSOR_BRIDGE_RUN_MODE=lite` | 临时工作区与轻量模式 | 只支持目录隔离，未封装「整套隔离环境」脚本 |
| 计时字段 | 引擎 `llm_calls`（`queue_ms`、`ttfb_ms`、`ttft_ms`、`ttfr_ms`、`first_valid_response_at_ms`、`duration_ms`、`http_status`、`error_kind`）；`cursor_run_traces`（`received_at_ms`、`first_response_at_ms`、`finished_at_ms`、字节数、事件数） | 性能基线与故障分层 | 无统一采样/报告；桥接侧读取与渲染耗时未埋点 |
| 有效响应判定 | 引擎 `provider/event.rs::is_valid_response_event`（Text/Thinking/ToolCall 类事件；心跳、用量、完成标记不计） | 「首个有效响应」口径 | 无线程/等待细分（如审批等待） |
| 诊断与时间线 | `lib/timeline.js`（200 条、脱敏、lite 不写）、`control/diagnostics.js`（`redact`、`classify`、`extractAssociations`、`diagnoseInjection`）、`/api/diagnostics`（日志 300 行 + 关联 2000 行 + timeline + injection + retention + remoteSsh）、`control/selftest.js` | 分层诊断与脱敏 | 无按 Run ID 过滤；`execution-service.log`、诊断包无上限 |
| 运行态接口 | 引擎 `/__byok-api__/runs`（活动 generation 数）、`/__byok-api__/account`；桥接 `/api/status`（含 overview 快照）、`/api/database`、`/api/execution/state`、执行服务 `/healthz` | 长稳与状态断言 | `/runs` 仅计数，不能按 Run 展开 |
| 清理能力 | `bridge.js retain` → `pruneDatabase`（时间维度、批删、不 VACUUM）；`cleanDatabase`（`traces` / `sessions` / `all` / `vacuum` + 备份 + `quick_check`）；`pruneReleases`、`pruneEngineCache`；`engine.log` 4 MiB 轮转 | 磁盘基线与清理验证 | 无容量预算、无清理预览、无文件分类占用明细 |

### 3.6 缺口总览（与 issue 清单对照）

| issue 条目 | 最强现有覆盖（证据） | 主要缺口 | 风险 |
|---|---|---|---|
| P0 消息与工具安全 | 引擎 `interrupt.rs` / `resume_and_cancel.rs` / `tool_round.rs` / `conversation_delivery.rs`；桥接 `execution.test.js` 队列接口单测 | 跨层真实端到端；多窗口并发混战；带唯一编号的模拟写入计数；审批等待/工具已执行未回传/流式中打断的组合矩阵；取消后不重放与「结果未知提示核对」的联测 | 高 |
| P0 历史与恢复 | 引擎 `image_history.rs` / `checkpoint_recovery.rs` / `compaction.rs` / `root_encoding.rs`；桥接 `database.test.js`（共享 blob 保留） | 压缩后续聊、Fork 再发纯文本、数据库升级中断的专门组合；附件引用与 SQLite 外键完整性巡检；升级/降级真实演练 | 高 |
| P0 故障隔离 | 引擎 `protocol_modes.rs` / `error_lifecycle.rs` / `auto_review.rs`；桥接 `supervisor.test.js` / `remote-ssh.test.js` / `install.test.js` / `auto-setup.test.js` | 三对照（官方直连 / 官方透传 / BYOK）统一脚本；429/5xx、无首包、仅心跳、半途断流集中注入；HTTP 版本与工具可用性实测；退出后代理恢复的端到端断言 | 高 |
| P1 流畅度 | `llm_calls` 计时字段、`cursor_run_traces`、`/api/execution/state`、`selftest` | 无采样脚本与报告；无 p50/p95、失败率、CPU/峰值内存；未拆分上游等待与桥接额外耗时；前端首屏/滚动/切换窗口未测 | 中 |
| P1 磁盘占用 | `pruneDatabase`、`cleanDatabase`、`readDatabase`、`retention.test.js`、`database.test.js` | 无固定负载与 1/8/24h 增量；无容量预算与时间上限扩展；无占用明细（文件分类）与清理预览；低磁盘/清理中断/并发写入恢复未验证；`diagnostics` / `execution-service.log` / `supervisor.log` / `bidi-dump-*.bin` 无上限 | 中高 |
| 探索性测试 | `install.test.js`、`auto-setup.test.js`、`settings.test.js`（只读/外部编辑）、`control.test.js`（诊断脱敏） | 用户旅程端到端；带种子与最小复现的随机操作测试；边界条件系统化；长期累积（句柄/子进程/连接/定时器/临时文件） | 中 |
| 交付要求 | `manual-lifecycle.mjs`（过时）、诊断包（全量） | 按 Run ID 一键导出脱敏时间线；夜间流水线；发版前真机抽测清单与报告格式 | 中 |

## 4. 测试矩阵

**档位定义**：`PR` = 每次 PR/推送都跑（快速、确定性、无真实网络）；`夜` = 每晚调度（故障注入、长稳、基线）；`发版前` = 发版前人工或真机抽测清单（真实客户端、Remote SSH）。

**层定义**：`引擎` = `cursor-byok-enhanced`；`桥接` = 本仓库；`跨层` = 桥接 → 真实引擎 → 模拟上游的进程级链路。

### 4.1 A. 消息与工具安全（P0，关联 #45）

| ID | 场景 | 层 | 现有覆盖 | 缺口与新增（含验收标准） | 档位 |
|---|---|---|---|---|---|
| A1 | 流式中 Queue / Steer / Send Now 的顺序与不丢消息 | 引擎 + 跨层 | `conversation_delivery.rs`（`steer_followups_then_background_shell_completion_keeps_order`、`background_completion_joins_the_active_run_instead_of_replacing_it`）；`interrupt.rs`（`queued_user_message_after_turn_ended_starts_the_next_turn`、`runtime_user_message_action_interrupts_and_continues_with_new_message`）；桥接 `execution.test.js` 队列 API（edit/cancel/send-now/reorder 经 Agent Host） | 新增跨层端到端：每条注入消息带唯一编号（`u-001`…），在模拟上游请求与最终消息历史中各出现且仅出现一次；Send Now 替换指定队列项；断言不丢、不串会话 | PR（引擎顺序）+ 夜（端到端） |
| A2 | 等待审批时 Stop | 引擎 + 跨层 | `auto_review.rs`（分类器超时、重试、备用、显式拒绝不重试）；`interrupt.rs` `runtime_cancel_action_aborts_active_exec_before_canceled_end_stream` | 新增：审批挂起中收到 Stop/取消，审批决定不再下发、不挂起下一次运行；断言 Run 终态为 cancelled 且无遗留待审批记录 | PR + 夜 |
| A3 | 工具已执行但结果未回传时打断 | 引擎 + 跨层 | `resume_and_cancel.rs`（`cancel_settles_pending_round_and_stale_resume_skips_replay`、`resume_does_not_replay_side_effecting_pending_call_without_store_history`、`resume_replays_read_only_pending_call_and_commits_its_result`）；`tool_round.rs` `exec_stream_close_without_a_terminal_result_becomes_a_tool_error` | 新增「唯一编号模拟写入计数」：模拟工具执行一次后立刻打断并恢复，计数必须为 1；断言不重放副作用工具、结果未知可识别；执行页 Stop（Agent Host `InterruptTurn`）联动验证 | PR + 夜 |
| A4 | 流式输出中打断与重试 | 引擎 | `error_lifecycle.rs` `provider_failure_retries_from_the_current_checkpoint_without_hiding_partial_output`；`interrupt.rs` `injected_user_context_interrupts_automatic_compaction` | 新增：打断后同消息重发与重试的幂等性；部分输出的保留/丢弃规则固定为断言；断言上游不收到重复的同一轮请求 | PR |
| A5 | 多窗口并发 | 引擎 + 桥接 | `interrupt.rs`（`context_injection_on_non_owner_transport_is_forwarded_and_echoed`、`a_replaced_run_cannot_overwrite_its_cancelled_status`）；`cursor_transport_lifecycle.rs`（transport 退出与新 generation）；桥接 `control.test.js`（`/api/status` 共享 busy 锁与结构化 409） | 新增：两个窗口同时 Queue/Steer/Stop/重试同一会话与不同会话；带编号统计写入次数与跨会话污染；桥接多控制台/多执行页并发请求 | 夜 |
| A6 | 取消后不重放旧操作 | 引擎 | `resume_and_cancel.rs` 多条；`tool_round.rs` `duplicate_tool_call_id_across_rounds_does_not_wedge_the_run` | 新增：随机操作叠加取消后，巡检工具调用次数与历史无重复执行；恢复路径与重放守卫交叉验证 | PR + 夜 |
| A7 | 结果未知时提示核对 | 引擎 + 桥接 | `tool_round.rs`（`exec_stream_close_without_a_terminal_result_becomes_a_tool_error`、`tool_success_is_not_inferred_from_debug_text`） | 新增：interrupted/pending 结算后的语义（工具错误 vs「结果未知」）固定为可判定信号；执行页/客户端呈现联测；验收：从事件流与状态接口都能稳定识别「执行过但结果未知」 | PR（语义）+ 夜（呈现） |
| A8 | 多会话交错与后台完成 | 引擎 | `conversation_delivery.rs`（后台子代理/Shell 完成、重试复用运行时消息）；`error_lifecycle.rs` `newer_run_request_on_one_bidi_stream_replaces_the_active_run` | 新增：主会话 + 子代理 + 后台 Shell 交错运行时的归属断言（消息、上下文、工具结果不串会话）；`/__byok-api__/runs` 计数与真实活动一致 | 夜 |

### 4.2 B. 历史与恢复（P0，关联 #48、#55、#60、#61）

| ID | 场景 | 层 | 现有覆盖 | 缺口与新增（含验收标准） | 档位 |
|---|---|---|---|---|---|
| B1 | 纯文本长会话 | 引擎 | `compaction.rs`（摘要替换、自动压缩 preflight、增量 preflight 跨模型切换）；`root_encoding.rs` 4 项 | 新增固定种子长会话操作器：超过模型窗口 → 自动压缩 → 续聊 → 重启恢复；断言消息完整、顺序正确、引用有效 | PR（短版）+ 夜（长版） |
| B2 | 含图长会话 | 引擎 | `image_history.rs` 8 项（缺失图片重试、坏图 `failed_precondition`、部分上下文返回）；`read_image_blob_sync.rs` 3 项 | 新增：多图 + 压缩 + 续聊组合；图片 blob 内容哈希与引用一致性；清理后图片仍可读 | PR + 夜 |
| B3 | 压缩后续聊 | 引擎 | `compaction.rs`（`summarize_replaces_model_history_and_preserves_cursor_history`、`provider_overflow_refusal_compacts_and_retries_once` 等） | 新增：压缩后继续发纯文本/带图消息并重启引擎；断言压缩前后用户可见历史连续、模型收到的请求包含摘要与保留消息 | PR + 夜 |
| B4 | Fork 再发纯文本 | 引擎 | `image_history.rs` `forked_history_with_cursor_uint8array_image_root_reaches_the_model`（含图 Fork 历史）；`root_encoding.rs`（根消息编码、旧根 Blob 摘要迁移） | 新增：#48 的直接回归（含图历史 Fork 后纯文本追问）；Fork 后编辑/重试；断言无历史图片依赖时不再报 missing image | PR |
| B5 | 重启恢复旧 checkpoint | 引擎 + 跨层 | `checkpoint_recovery.rs` 4 项（内容寻址、pending 工具先恢复、哈希不匹配拒绝） | 新增：真实进程重启（关闭引擎再启动、Store 重开）后恢复旧 checkpoint；断言工具待办与上下文一致；跨版本恢复 | PR（进程内）+ 夜（真实重启） |
| B6 | 数据库升级中断 | 引擎 + 桥接 | 引擎 `migrations.rs` 4 项（CRLF/LF 校验、历史升级不改 checksum、侧车路径、阶段超时）；桥接 `diagnostics.test.js` 的 `engine-schema-newer` 提示 | 新增：升级写入一半/进程被杀后重启恢复；旧引擎打开新库被拒并给出可读提示；降级回退演练；验收：库可打开、数据完整、报错可定位 | PR + 夜 |
| B7 | 附件引用、历史完整性与外键 | 引擎 + 桥接 | `checkpoint_recovery.rs` 哈希校验；`database.test.js` 共享 blob 保留 | 新增「历史完整性巡检」工具：`PRAGMA foreign_key_check`、`quick_check`/`integrity_check`、孤立 blob、悬空 checkpoint/checkpoint_messages 引用；在历史与恢复用例后自动运行；验收：零违规 | PR（巡检函数）+ 夜（长会话后） |
| B8 | 清理/保留不破坏历史 | 桥接 + 引擎 | `database.test.js`（`session cleanup removes old conversations and keeps shared blobs`、`trace cleanup removes call logs but keeps conversations`、`full cleanup clears runtime data, keeps configuration, then vacuums`）；`retention.test.js` 5 项 | 新增：清理与并发写入交错、清理 worker 被杀后重试、保留天数边界（刚过界/未过界）、lite 模式零写盘；断言保留历史与分支共用附件完好 | PR + 夜 |

### 4.3 C. 故障隔离（P0，关联 #37、#40、#56、#57）

| ID | 场景 | 层 | 现有覆盖 | 缺口与新增（含验收标准） | 档位 |
|---|---|---|---|---|---|
| C1 | 三对照统一脚本（官方直连 / 接管下官方透传 / BYOK） | 跨层 | `protocol_modes.rs`（RunPoll/RunSSE 转发、路由超时 `not_found`）；`agent_review.rs`（Bugbot 上行转发）；`supervisor.test.js` mock 网关 | 新增同一脚本对同一组请求跑三种路径：成功、耗时、实际 HTTP 版本、可用工具、错误码、退出后代理恢复；输出对照报告；验收：三路径结果可比较、差异有记录 | 夜 + 发版前 |
| C2 | 目录为空与模型下架 | 桥接 + 引擎 | `config.test.js`（待机连接、空目录待机）；`supervisor.test.js`（standby、目录热更新、目录持续故障保留引擎）；#40 修复记录 | 新增：选中模型从目录消失时隔离失效模型而非整条链路（#37 场景）；保留官方模型可用性；控制台/诊断给出「去哪里重新选择」的明确提示；空目录 → 有模型不重启引擎 | PR（状态机）+ 夜（端到端） |
| C3 | 429/5xx 与重试 | 引擎 + 跨层 | `error_lifecycle.rs` 错误结构与可重试标记；`auto_review.rs` 重试/备用；`external_api.rs` 限流 | 新增统一注入脚本：429/500/502/503 的可重试性、退避、计费安全、错误透传客户端；断言不重复扣费、不重复执行工具 | PR（策略）+ 夜（端到端） |
| C4 | 无首包、仅心跳、半途断流 | 引擎 | `provider/event.rs::is_valid_response_event`（心跳/用量/完成不计）；`interrupt.rs` `client_heartbeat_returns_a_server_protocol_heartbeat`；`protocol_modes.rs` 路由超时；`error_lifecycle.rs` `provider_failure_retries_from_the_current_checkpoint_without_hiding_partial_output` | 新增注入矩阵：只有心跳、首包前断流、中途断流、只发 usage/done；断言超时上限、重试次数、首字计时不含心跳、客户端收到明确错误分类（上游/客户端/桥接） | PR（计时口径）+ 夜（注入矩阵） |
| C5 | HTTP 版本协商与工具可用性 | 引擎 + 桥接 | `cursor-network.test.js` 13 项（协商日志解析、三协议映射）；`vendor/hudsucker` 保留 h2；`agent-review` 相关测试 | 新增：实际协商结果断言（h1/h2）、官方工具/MCP/Computer Use 在接管下可用（#56）、`NO_PROXY` 回环例外；验收：报告实际 HTTP 版本与工具清单 | 夜 + 发版前 |
| C6 | SSH 重连 | 桥接 | `remote-ssh.test.js` 8 项（隧道启动、同步、失败、时间线、缺 CA） | 新增：真实断线重连时「界面可发送但后台仍执行」的防重复发送与状态一致；分层诊断区分上游、客户端、桥接；验收：重连后不重复发起同一 Run | 发版前（真机）+ 夜（模拟断连） |
| C7 | 代理换端口 | 桥接 | `supervisor.test.js`（run 模式切换携带代理端口、外部代理改动暂停与恢复、停止前还原 Cursor 设置）；`settings.test.js`（`Remote-SSH uses the local AgentService route across port changes`、新代理端口后用户编辑保留）；`agents-window-repair.test.js`（`/runs` 空闲判定） | 新增：端口变化后 Agent Host / 执行服务 / Grok Build 恢复链路；旧端口拒绝连接的诊断提示；验收：无残留旧端口注入 | PR + 夜 |
| C8 | 升级失败/中断 | 桥接 | `install.test.js`（激活日志恢复 plist/systemd、release 剪枝、回滚）；`auto-setup.test.js` 重试与去重；`control.test.js` 一键升级 | 新增：下载一半、激活失败、插件重载中断的恢复演练；旧版本残留清理；验收：恢复后引擎/设置/代理一致且可再次升级 | PR |
| C9 | 退出后代理恢复 | 桥接 | `supervisor.test.js`（`a failing restore during shutdown still publishes stopped`、`stop restores Cursor settings before terminating the engine`、`a connection file caught mid-write does not stop the running engine`）；`bridge.js` SIGTERM 先删 agent-env（#37）；`agents-window-repair.test.js` 8 项 | 新增：停止/崩溃/信号（含 SIGKILL supervisor）/卸载后代理设置、agent-env、zshrc 钩子、launchd/systemd、Agents Window 启动入口全部断言；验收：无残留注入、用户原代理设置保留 | PR（组件）+ 发版前（真机） |

### 4.4 D. 流畅度（P1）

| ID | 场景 | 层 | 现有数据源 | 缺口与新增（含验收标准） | 档位 |
|---|---|---|---|---|---|
| D1 | 冷启动（守护进程 → connected） | 桥接 + 引擎 | `status.json` 时间戳；`timeline.json` 状态转换；引擎 ready 事件 | 新增采样脚本：记录进程启动到 `connected` 的阶段耗时；报告 p50/p95；验收：分阶段可解释 | 夜 |
| D2 | 长会话打开与滚动 | 桥接 | `/api/execution/state` 响应时间、etag；执行页前端 | 新增：长会话（>1k 消息/工具调用）下状态接口耗时与浏览器首屏/滚动帧耗时；验收：p50/p95 与样本数报告 | 夜 + 发版前 |
| D3 | 切换窗口/会话 | 桥接 | 执行页状态接口缓存（`cachedOverview`、etag） | 新增：切换会话/子代理的状态请求耗时；验收：无重复全量读取 | 夜 |
| D4 | 发送到首个有效响应 | 引擎 + 跨层 | `llm_calls.ttfr_ms` / `first_valid_response_at_ms`（口径 `is_valid_response_event`）、`cursor_run_traces` | 新增统一口径：上游首包 vs 桥接/引擎额外耗时拆分（`request_started_at_ms` → `response_headers_at_ms` → `first_event_at_ms` → `first_text_at_ms`）；心跳不计入；验收：报告 p50/p95、失败率、拆分项 | 夜 |
| D5 | 工具完成到界面更新 | 跨层 | `tool_rounds` / `tool_round_calls` 时间戳、`messages` 写入时间、执行页轮询 | 新增：工具结果写入 → 状态接口可见 → 页面渲染的阶段耗时；验收：拆分客户端轮询间隔与服务端处理 | 夜 |
| D6 | 停止与重连耗时 | 桥接 + 跨层 | `timeline.json` 事件时间、`status.json`、`/__byok-api__/runs` | 新增：Stop 请求到 Run 终止、重连到可发送的耗时；验收：与上游等待分离 | 夜 |

> 指标口径、采样方法与阈值策略见[第 5 章](#5-性能基线方案p1-流畅度)。

### 4.5 E. 磁盘占用（P1）

| ID | 场景 | 层 | 现有能力 | 缺口与新增（含验收标准） | 档位 |
|---|---|---|---|---|---|
| E1 | 固定负载与 1/8/24 小时增量 | 跨层 | `readDatabase` 分类统计、`fileSummary`（数据库与 WAL 大小） | 新增固定负载脚本（重复图片、大型工具输出、多次 Fork、长会话）+ 定时采样；记录 `bridge.db`、WAL、blobs、trace、日志、缓存、旧引擎各自增量；验收：每类有 MB/轮 与 MB/天 曲线 | 夜 |
| E2 | 清理前后实际释放 | 桥接 | `cleanDatabase`（备份/删除/压缩/`quick_check` 阶段回调）、`pruneDatabase` | 新增测量：清理前、删除后（未 VACUUM）、VACUUM 后文件系统实际大小；验收：释放字节与预计一致并被记录 | 夜 |
| E3 | 容量与时间上限 | 桥接 + 引擎 | `pruneDatabase`（`tracesRetentionDays`、`sessionsRetentionDays`）；`engine.log` 4 MiB 轮转；`backups` 3 份；`releases`/`engine-cache` 只留当前 | 新增预算设计：`diagnostics`、`execution-service.log`、`supervisor.log`/`supervisor-error.log`、`$TMPDIR/bidi-dump-*.bin` 的时间 + 容量上限；`bridge.db` 容量保底；验收：超限自动裁剪且有日志 | 夜 |
| E4 | 占用明细与清理预览 | 桥接 | `readDatabase`（表分类）；`/api/database` | 新增：文件级占用明细（数据库/WAL/日志/诊断/备份/缓存/旧引擎）；清理预览（按范围/天数/容量预估将删除行数与释放字节，不执行）；验收：预览与实测误差可解释 | PR |
| E5 | 低磁盘、清理中断、并发写入恢复 | 桥接 + 引擎 | `cleanDatabase` 备份优先、批处理事务；`retention.test.js` 超时终止 | 新增故障注入：磁盘将满、清理 worker 被杀后重启、清理期间引擎持续写入；验收：不损坏数据库、可重试、无重复数据 | 夜 |
| E6 | 共享附件保留 | 桥接 | `database.test.js` `session cleanup ... keeps shared blobs` | 新增：多分支/Fork 共用图片与工具输出时按会话清理；验收：保留分支附件完好、无孤立 blob 泄漏 | PR |
| E7 | 轻量模式零增长 | 桥接 + 引擎 | 轻量模式说明（内存库、不写 `bridge.db`、不写 timeline、最小 `llm_calls`） | 新增：固定负载下断言磁盘零增长、旧库不变、日志仅 error 级；验收：无新增写盘文件 | PR + 夜 |
| E8 | 日志/诊断/备份/旧引擎上限 | 桥接 | `engine.log` 轮转；`backups` 3 份；剪枝 | 新增：逐项上限测试与占用明细接入；验收：每类都有上限与清理入口 | PR |

### 4.6 F. 探索性测试

| ID | 方向 | 现有基础 | 探索方法与产出 |
|---|---|---|---|
| F1 | 全新安装 → 首次配置 → 迁移到另一台机器 → 卸载再装 | `install.test.js` 66 项、`auto-setup.test.js` 10 项、`windows-launch.test.js` 23 项、`lib/install.js` 激活日志 | 编写隔离环境端到端脚本（临时 HOME/root/settings，真实引擎 `--init-ca` 与假网关），按用户视角走完整旅程；记录「难发现、报错后无恢复路径、显示值与生效值不一致」的问题；每轮输出清单与最小复现 |
| F2 | 随机操作测试 | 无 | 模拟上游 + 临时工作区 + 随机种子：随机组合开关窗口、改配置、切工作区、并发操作、异常退出；记录种子与事件顺序；失败时自动收缩为最小复现步骤；回归用例固化进自动化 |
| F3 | 边界条件 | `settings.test.js`（只读 SSH、`__proto__`、外部编辑）、`cursor-agent.test.js`（只读 rc 目录）、`control.test.js`（诊断脱敏） | 系统化清单：特殊字符路径、跨时区/系统时间跳变、配置文件写到一半、只读目录、慢磁盘、多插件同时修改设置；检查自恢复与是否静默覆盖用户配置 |
| F4 | 长期累积 | 无（仅手动生命周期） | 反复打开关闭会话、控制台、执行服务，观察空闲后子进程数、连接（`lsof`/`netstat`）、文件句柄、定时器、临时文件能否回落；追踪越用越慢与越用越占空间的原因 |

**探索记录要求**：每轮记录「新探索的场景 / 发现（含证据与最小复现）/ 仍存在的盲区」；新发现缺陷独立开 issue 并回挂 #62，修复后加入回归矩阵；未确认的现象标注「待验证」，不写入缺陷结论。

## 5. 性能基线方案（P1 流畅度）

### 5.1 目标与原则

- **拆分来源**：每个耗时指标都要能回答「这是上游等待，还是桥接/引擎自身开销」。上游延迟用可控夹具注入，总耗时减去注入延迟即自身开销。
- **心跳不算响应**：首个有效响应沿用引擎 `provider/event.rs::is_valid_response_event` 的口径（文本、思考、工具调用开始/参数/结束）；transports marker、usage、done 与 provider 心跳不计入。
- **先报告后门禁**：基线期（前 3 个版本）只记录、对比，不让夜间任务失败；数据稳定后再把 p95 退化与失败率设为软阈值，硬门禁只针对功能正确性（如无法完成首轮对话）。
- **环境可追溯**：每份报告记录插件版本、引擎版本、OS/架构、Node/Rust 版本、样本数与脚本参数，保证跨版本可比。

### 5.2 指标口径

| 指标 | 定义 | 数据源 / 计算 | 备注 |
|---|---|---|---|
| 冷启动耗时 | supervisor 进程启动 → `status.state` 首次进入 `connected`/`standby` | `status.json`、`timeline.json` 事件时间戳 | 拆分：插件加载、引擎 spawn → ready、代理发布 |
| 发送到首个有效响应（TTFR） | 请求发出 → 首个有效响应事件 | `llm_calls.ttfr_ms`（已按 `is_valid_response_event` 记录）；分项还有 `ttfb_ms`（响应头）、`ttft_ms`（首个文本） | 心跳/usage/done 不计入；官方转发路径 `ttfr_ms` 为空（见 `control/service.rs` 的 trace 记账） |
| 上游等待 | 请求发出 → 上游首字节 / 首个有效事件 | `ttfb_ms`；合成负载中为夹具注入的已知延迟 | 报告中单列，不参与自身回归判定 |
| 桥接/引擎额外耗时 | 总耗时 − 上游等待 | 合成负载：端到端实测 − 注入延迟；生产数据：`ttfr_ms` − 首事件相对耗时（`first_event_at_ms` − `request_started_at_ms`） | 需同时报告两者，避免口径混淆 |
| 工具完成到界面更新 | 工具结果写库 → 状态接口可见 → 页面渲染 | `tool_rounds` / `tool_round_calls` 时间戳、`messages` 写入、`/api/execution/state` 响应、浏览器 Performance API | 拆分客户端轮询间隔与服务端处理 |
| 长会话打开与滚动 | 打开长会话（>1k 消息）到可交互；滚动帧耗时 | `/api/execution/state` 服务端耗时与响应大小；浏览器 Performance API（首屏、长列表滚动） | 区分首次全量与后续 `etag=unchanged` |
| 切换窗口/会话 | 切换会话、子代理、项目时状态刷新耗时 | 执行页状态接口与缓存命中 | 断言无重复全量读取 |
| 停止耗时 | 发出 Stop → Run 终态、`/__byok-api__/runs` 归零 | `runs.status/updated_at_ms`、`/runs` 计数、客户端收到 `turnEnded` | 与上游等待分离 |
| 重连耗时 | 断线/重连事件 → 重新 `connected` 且可发送 | `timeline.json`、`status.json` | 结合 #38 场景 |
| 失败率 | 未得到有效响应或未在超时内进入终态的样本占比 | 各场景样本统计 | 心跳类不计作成功 |
| CPU 与峰值内存 | 桥接 supervisor、引擎、执行服务进程的均值/峰值 | 进程采样（ps/任务管理器对应接口 + Node `process.memoryUsage`） | 长稳期间按时间采样 |

> 说明：`llm_calls.queue_ms` 当前在 `start_llm_call` 中固定写 0，尚未承载排队语义；基线报告不依赖该字段，后续如需区分排队与执行需补埋点。

### 5.3 测量架构

```text
合成客户端（脚本，带唯一编号消息）
   │  协议：Grok Build / Connect（或按场景直接调用执行页 API）
   ▼
桥接 supervisor ──► 真实引擎二进制（CURSOR_BYOK_DATA_DIR=<临时 root>/data）
                         │
                         ▼
                   模拟上游（可配置：首包延迟、分片间隔、心跳、429/5xx、断流）
   │
   └─► 采集：llm_calls 计时字段、runs/tool_rounds、status.json、timeline.json、
             进程采样（CPU/RSS）、页面 Performance 指标 → 汇总 JSON/Markdown 报告
```

- **引擎层基准**：在 `server/tests` 或独立 `bench` 入口用 `FakeProvider` 注入固定事件数与延迟，度量引擎处理路径（不含网络）；用于 PR / 夜间对比引擎自身回归。
- **跨层基线**：脚本启动真实引擎与模拟上游，受 `CURSOR_BRIDGE_ROOT`、`CURSOR_BRIDGE_HOME`、`CURSOR_BRIDGE_SETTINGS`、`CURSOR_BYOK_DATA_DIR` 隔离，不触碰本机真实配置。
- **前端指标**：执行页（`control/execution-server.js` 提供页面）首屏与滚动在浏览器中采集；发版前抽测可复用本机 CDP 截图路径。
- **统一报告**：输出 `results/performance-<version>.json` 与 `.md`，字段包含 `version`、`engineVersion`、`samples`、`failures`、`p50`、`p95`、`max`、`cpuAvg/cpuPeak`、`rssPeak`、`upstreamMs`、`overheadMs`、`environment`；对比「上一稳定版」给出变化百分比。

### 5.4 采样与阈值策略

| 阶段 | 做法 |
|---|---|
| 基线期（前 3 个版本） | 每版至少 20 个样本/场景（夜间可更多）；只产出报告与对比，不设失败阈值 |
| 稳定期 | p95 较上一稳定版退化 > 20% 或失败率 > 5% 时夜间任务标 warning；功能正确性失败直接失败 |
| 发版前 | 抽测真实客户端与 Remote SSH；报告中记录未自动化覆盖项（见第 7 章 Tier 2） |

### 5.5 需新增的埋点与工具

- 桥接侧：`/api/execution/state` 服务端耗时与响应大小（可在响应头或日志记录）、执行页首屏与滚动指标上报脚本、Stop → 终态耗时记录（结合 `timeline.json`）。
- 引擎侧：无需新增计时字段即可起步；补充 `ttfb_ms` / `ttfr_ms` / `ttft_ms` 的口径说明（已有代码注释不足时补齐文档）。
- 工具：固定负载驱动脚本、模拟上游（可配置延迟与故障）、报告生成器（JSON + Markdown 对比上一版本）；均放在后续批次实现，命名与放置位置在第 9 章批次中确定。

## 6. 磁盘基线方案（P1 磁盘占用）

### 6.1 观测清单与现有上限

| 路径 / 对象 | 增长源 | 当前上限 / 清理 | 状态 |
|---|---|---|---|
| `data/bridge.db` | 会话、消息、checkpoint、blobs、`llm_calls`、请求/响应块、`cursor_run_traces` 与 artifacts | 仅按时间修剪 `traces`（默认 7 天）；`sessions` 默认不自动删；手动清理 + VACUUM | 无容量预算 |
| `bridge.db-wal` / `-shm` | 并发写入与长事务 | SQLite 自动 | 长稳期间需观测 |
| `engine.log` / `engine.log.1` | 引擎 stderr（诊断信息） | `logLimitMB`（默认 4 MiB）轮转 1 份 | 已覆盖 |
| `supervisor.log` / `supervisor-error.log` | launchd/systemd 追加写入；Windows 由 `mirrorConsoleToFiles` 镜像控制台输出（4 MiB 轮转到 `.1`） | macOS/Linux 无轮转 | 缺统一上限 |
| `execution-service.log` | 执行服务 stdout/stderr + 启动行追加 | 无 | 缺上限 |
| `data/diagnostics/diagnostics-*.json` | 控制台导出诊断包 | 无 | 缺上限 |
| `data/backups/bridge-*.db` | 手动清理前备份（`VACUUM INTO`） | 保留最近 3 份 | 已覆盖 |
| `data/ca/` | 本机 CA 证书与私钥 | 固定 | 无需清理 |
| `releases/`、`engine-cache/` | 升级下载与激活 | 只保留当前版本（`pruneReleases`、`pruneEngineCache`） | 已覆盖 |
| `$TMPDIR/bidi-dump-*.bin` | 协议解码失败落盘（按 `append_seqno` 命名） | 无 | 缺清理 |
| `timeline.json`、`retention.json`、`effective.json`、`status.json`、`execution-ui-settings.json` | 运行态快照 | `timeline.json` 200 条有界 | 已覆盖（小文件） |

### 6.2 固定负载模型

- **负载内容**：固定脚本依次执行 N 轮对话（大小可控的文本）、重复图片上传（多轮同一图片验证 blob 去重/引用）、大型工具输出（多 KB～多 MB）、长上下文触发压缩、K 次 Fork、一次引擎重启、若干次执行页/控制台查询与诊断包导出。
- **模式**：默认模式与轻量模式（`runMode=lite`）各跑一组；轻量模式断言零增长（不创建/不写入 `bridge.db`、不写 timeline、日志仅 error）。
- **时间断点**：1h / 8h / 24h；夜间任务按环境预算选择 8h 或 24h；短负载（等效操作数）可在 PR 与夜间 1h 断点复用。
- **采样项**：每类文件/表的字节数与行数快照（`du`/`stat` + SQLite 表统计），以及清理前后的文件系统实际大小；产出 MB/轮与 MB/天 增长率。

### 6.3 容量预算与清理能力设计（当前缺口）

| 能力 | 现状 | 建议设计 |
|---|---|---|
| 时间 + 容量双约束 | 仅时间（`tracesRetentionDays`、`sessionsRetentionDays`） | 增加容量上限（如 `diagnosticsMaxMB`、`logsMaxMB`、`bridgeDbSoftLimitMB`）；超限按最旧优先清理并记录日志；默认值保守、控制台可调 |
| 占用明细 | `readDatabase` 提供表分类；`fileSummary` 提供数据库与 WAL 大小 | 扩展为文件级明细：数据库/WAL、日志（逐个）、诊断包、备份、CA、`releases`、`engine-cache`、临时文件；统一在 `/api/database` 返回 |
| 清理预览 | 无（只有执行入口） | 新增预览接口（如 `GET /api/database/cleanup/preview?scope=&olderThanDays=&targetBytes=`）：只计算不执行，返回将删除的行数、预计释放字节、是否需要备份、受影响表 |
| 日志与诊断上限 | `engine.log` 有轮转；其余无 | `execution-service.log`、`supervisor*.log` 加轮转或上限；`data/diagnostics` 按数量/时间/容量保留（默认保留最近 N 份）；`bidi-dump` 写盘前检查上限并按需清理 |
| 共享附件保护 | `database.test.js` 已验证会话清理保留共享 blob | 保留并扩展到「历史与分支共用附件」与清理中断重试场景 |
| 低磁盘与中断恢复 | 清理使用批事务 + 备份优先 | 新增 ENOSPC 与 worker 被杀后的恢复测试；失败不破坏库、可重试 |

### 6.4 验证与验收

- 每个磁盘场景的通过标准：文件与表统计符合预期增长；清理前后实际释放字节与预测一致（可解释偏差）；`quick_check` 与 `foreign_key_check` 通过；共享附件可用；重复执行清理无重复数据或报错。
- 报告输出：`results/disk-<version>.json` 与 `.md`，包含负载参数、时间断点、每类文件/表增量、清理前后大小、增长率与对比上一稳定版。
- 失败判据：无界增长（超过预算无清理动作）、清理后数据损坏或附件丢失、清理中断后无法恢复、轻量模式出现磁盘写入。

## 7. CI、夜间与发版前验证落地

### 7.1 三层档位

| 档位 | 触发 | 平台 | 内容 | 失败策略 |
|---|---|---|---|---|
| **Tier 0 · PR 门禁** | PR、push、`workflow_dispatch` | 桥接：`macos-15-intel`、`ubuntu-latest`、`windows-latest`；引擎：ubuntu-22.04（现有） | 现有语法检查与单测 + **P0 最小集**：A1/A2/A3/A4/A6、B1–B5/B7/B8、C2/C3/C4 的确定性引擎用例；桥接侧 C7/C8/C9/E4/E6/E7 新增单元；跨层只保留轻量契约（mock 引擎/临时库） | 直接失败；保持快速（先测基线再定时长预算） |
| **Tier 1 · 夜间** | `schedule`（每日）+ `workflow_dispatch` | Linux + `macos-15-intel`（Windows 视成本加入） | 故障注入矩阵（C1/C3/C4/C5/C6 模拟）、长稳（A5/A8/B1/B2/B3/B5/B6/B8 长版）、性能/磁盘基线（D/E）、随机操作（F2 固定/随机种子）、引擎测试扩展到 macOS/Windows | 功能失败 red；基线退化 warning（稳定期后启用）；产物存档 |
| **Tier 2 · 发版前** | 发版前人工执行 | macOS（arm64/x64）、Windows；Remote SSH 真机 | 真实 Grok Build 客户端与 Remote SSH 抽测：官方直连/透传/BYOK 切换、Agents Window 自动修复、SSH 重连、升级/卸载、界面耗时感知；按清单勾选并记录 | 记录到 Release 说明与 #62；未测项显式列出 |

实施要点：

- **不在三平台 PR CI 塞入大体积真实引擎**：真实引擎的跨层场景放 Tier 1（使用已发布/预构建的引擎资产）与 Tier 2。
- **引擎测试平台扩展**：PR 保持 Linux；夜间把 `cargo test`（至少 `-p cursor-server`）扩到 macOS/Windows，成本超预算时先每周一次再评估。
- **夜间 workflow 命名与位置**：新增 `.github/workflows/nightly.yml`（桥接仓库）；引擎仓库在 `ci.yml` 增加 `schedule` 或新增 `nightly.yml`。
- **GitHub schedule 提醒**：仓库 60 天无提交时定时任务会被自动停用；发版或定期 push 可保持活跃，必要时在文档标注。
- **失败产物**：失败时上传报告、最小复现步骤、随机种子、相关日志尾部（已脱敏），便于本地回放。
- **Flake 纪律**：不静默重试；超时上限明确；用唯一编号计数与固定种子降低随机性；flake 记录在夜间报告中单独统计。

### 7.2 报告与指标公布格式

每份定期报告（夜间 summary / 发版前记录）包含：

| 字段 | 内容 |
|---|---|
| 版本信息 | 插件版本、引擎版本、commit、报告时间 |
| 环境 | OS/架构、Node/Rust 版本、client 版本（真机抽测） |
| 样本与结果 | 样本数、通过 / 失败 / 未测（逐场景） |
| 耗时 | 各指标 p50 / p95 / max；上游等待与自身额外耗时拆分 |
| 资源 | CPU 均值/峰值、峰值内存（按进程） |
| 磁盘增量 | 各路径/表增量（MB/轮、MB/天）；清理前后大小 |
| 跨版本对比 | 与上一稳定版的耗时与磁盘增量变化百分比 |
| 结论与未覆盖项 | 与优先级结论；为何未测、何时补测 |

> 「未测项」必须显式出现，不能把未覆盖算作通过。

### 7.3 与发版流程的衔接

- 发版前：执行 Tier 2 清单；确认 Tier 0 全绿；nightly 最近一次无红色失败（基线 warning 允许带说明发布）。
- 发布说明中记录：版本、引擎版本、Tier 2 抽测平台与客户端版本、已知未测项。
- 发布后：本机升级验证（沿用既有流程）；在 #62 更新本轮覆盖与发现。

## 8. 工具与诊断能力规划

> 本章为后续批次的工具设计说明，**本轮不实现**。

### 8.1 按 Run ID 一键导出脱敏时间线（issue 明确诉求）

- **现状**：`/api/diagnostics` 导出全量诊断包（日志尾部 300 行、2000 行关联提取、200 条 timeline、注入诊断、retention、Remote SSH 状态）；`/__byok-api__/runs` 只返回活动 generation 计数；`extractAssociations` 从 `engine.log` 按 `request_id` / `run_id` / `conversation_id` / `tool_call_id` / `call_id` / `exec_id` 归并请求与工具调用关联。**不能按单个 Run 导出**。
- **目标**：给定 Run ID（或 request_id），生成一份可分享的脱敏 JSON，包含：
  - 版本与环境（插件/引擎版本、平台）；
  - Run 元数据（`runs` 行：conversation、kind、status、创建/更新时间）；
  - 关联模型调用（`llm_calls` 计时与错误摘要，不回传请求/响应正文）；
  - 工具轮次摘要（`tool_rounds` / `tool_round_calls`：名称、状态、错误分类）；
  - 路由 trace 摘要（`cursor_run_traces`：字节数、事件数、首响应耗时）；
  - 相关日志摘录（按时间排序，经 `redact` 脱敏）；
  - `timeline.json` 中该时间窗的事件（状态迁移、信号、Remote SSH、Agent 修复）。
- **实现落点（建议）**：
  - 引擎：新增只读接口（如 `GET /__byok-api__/runs/{run_id}` 或查询参数），从 Store 与内存态汇总 run 关联数据；lite 模式从内存库查询；
  - 桥接：`GET /api/diagnostics?run=<id>` 或独立接口 + 写入 `data/diagnostics/run-<id>-<stamp>.json`；控制台提供「按 Run 导出」入口；CLI 可加 `bridge.js run-report <id>`；
  - 脱敏：复用 `control/diagnostics.js` 的 `redact` 与字段白名单；限制单份大小；不包含用户凭据、网关 key、请求/响应正文。
- **验收**：给定 Run ID 生成文件不含密钥与正文；包含定位该 Run 所需的全部时间线、状态与耗时拆分；真实 Run 与失败 Run 各至少一个样例。

### 8.2 占用明细与清理预览

- 在 `/api/database` 已有表分类基础上补充文件级明细（日志、诊断包、备份、CA、缓存、旧引擎、临时文件）；新增清理预览接口（只计算不执行，返回预计删除行数、释放字节与备份需求）。详见[第 6 章](#6-磁盘基线方案p1-磁盘占用)。

### 8.3 随机操作测试骨架

- **输入**：`seed`、操作权重、时长/步数、隔离环境（临时 `root`/`home`/`settings`、模拟上游、假 Agent Host）。
- **操作池**：开关窗口、改配置、切工作区、并发发送/停止/审批响应、异常退出（SIGKILL 子进程）、触发清理与诊断导出。
- **记录**：`events.jsonl`（每步 `op`、参数、结果、时间）；失败时输出回放命令。
- **最小化**：对失败序列做删减收缩（保持失败性质不变），得到最小复现操作列表。
- **验收**：同一 seed 可确定性回放；失败自动产出最小复现；确认的缺陷转为固定回归用例。

### 8.4 测试夹具沉淀

- 桥接侧：把当前分散在各测试中的「隔离环境 + mock 网关 + 假引擎 + 临时 SQLite + Agent Host 桩」沉淀为共享测试辅助（例如 `test/helpers/`），避免重复实现，并为 Tier 1 跨层脚本复用。
- 引擎侧：扩展 `server/tests/support/fake_provider.rs` 支持可控延迟、事件节奏与心跳；保留现有 `push` / `push_gated` 等契约。

## 9. 分批实施路线

| 批次 | 内容 | 覆盖矩阵 | 主要产出 | 验收标准 |
|---|---|---|---|---|
| **批次 1 · 测试与诊断基座** ✅ | 按 Run ID 导出脱敏时间线（引擎接口 + 桥接入口/CLI）；占用明细与清理预览接口设计/实现；共享测试夹具（隔离环境、mock 上游、假引擎、唯一编号写入夹具）；随机操作骨架与探索记录模板；修复 `manual-lifecycle.mjs` 过时断言（2026-12-25 已完成，见[§12 实施记录](#12-批次-1-实施记录)） | 交付要求（Run ID）、E4、F2 基础、A1/A6 夹具 | 新接口与脚本、夹具模块、模板 | 样例 Run 可导出合规 JSON；预览不执行；种子回放可用 |
| **批次 2 · P0 跨层回归进 PR CI** ✅ | 补齐 A/B/C 缺口中的确定性用例：唯一编号模拟写入、审批等待 Stop、压缩后续聊、Fork 纯文本、升级中断恢复、历史完整性巡检、目录失效模型隔离；桥接侧 C7/C8/C9/E6/E7 单元；P0 最小集纳入 Tier 0；引擎 CI 增夜间平台扩展（2026-12-25 已完成，见[§13 批次 2 实施记录](#13-批次-2-实施记录)） | A1–A4、A6、B1–B5、B7、B8、C2、C3、C4、C7、C8、C9、E6、E7 | P0 最小回归集、CI 更新 | Tier 0 全绿且时长在预算内；P0 最小集可重复通过 |
| **批次 3 · 故障注入与夜间长稳** ✅ | 三对照脚本（C1）、429/5xx/无首包/仅心跳/半途断流注入矩阵（C3/C4）、HTTP 版本与工具可用性（C5）、SSH 模拟断连（C6）、多窗口并发（A5/A8）、长会话/含图/重启恢复/升级中断长版（B1/B2/B3/B5/B6/B8）、新增夜间 workflow 与报告产物（2026-12-25 已完成，见[§14 批次 3 实施记录](#14-批次-3-实施记录)） | C1–C6、A5、A8、B 长版 | 夜间流水线、注入脚本、报告 artifacts | 夜间连续跑通；失败可定位并附最小复现 |
| **批次 4 · 流畅度与磁盘基线** ✅ | D1–D6 采样与报告脚本；E1–E8 固定负载与时间断点；容量预算与日志/诊断/临时文件上限实现；清理预览接入控制台；跨版本对比报告（2026-12-26 已完成，见[§15 批次 4 实施记录](#15-批次-4-实施记录)） | D1–D6、E1–E8 | 基线报告（JSON+MD）、容量预算实现 | 报告字段齐全（含未测项）；清理释放与预测一致；无界增长项清零 |
| **批次 5 · 探索性测试轮** ✅ | 按 F1–F4 逐方向开展：安装/首次配置/迁移/卸载端到端；随机操作多轮（随机种子）；边界条件清单；长期累积回落测量；发现问题单独立项并回挂 #62，修复后入回归（2026-12-26 已完成，见[§16 批次 5 实施记录](#16-批次-5-实施记录)） | F1–F4 | 探索记录、问题清单与新 issue、回归用例 | 每轮有场景/发现/盲区记录；确认缺陷有最小复现 |

批次执行规则：

- 每批开始前按门禁复核实施方案；完成后更新本蓝图（标记完成项）、在 #62 评论进展（新增覆盖、发现、盲区）。
- 任意批次若发现新缺陷：独立开单（附最小复现），修复后加入对应矩阵；不阻塞本批其他条目但需在记录中标注。
- 批次可并行部分（如探索与基线）按维护节奏调整，但批次 1 的基座先行。

## 10. 风险、边界与盲区

| 风险 / 边界 | 影响 | 应对 |
|---|---|---|
| 真实客户端（Grok Build GUI）无法完全自动化 | 界面卡顿、交互问题可能被漏测 | Tier 2 发版前真机抽测清单；浏览器侧指标覆盖执行页；不把模拟 GUI 当通过 |
| Remote SSH 依赖外部主机与网络 | 夜间只能模拟断连 | 发版前真机抽测；`remote-ssh.test.js` 模拟与状态时间线配合 |
| 上游服务波动 | 生产 TTFR 无法直接比较 | 基线以合成延迟为主；报告单列上游等待；生产数据仅作观察 |
| 平台差异（Windows 进程/路径/权限、macOS launchd、Linux systemd） | 测试通过但平台行为不同 | 三平台 PR 单测 + 夜间平台扩展 + 发版前抽测；Windows 专项清单 |
| macOS arm64 runner 容量受限 | CI 排队或取消 | 沿用 `macos-15-intel`（现有注释与经验） |
| 引擎构建/测试成本高 | PR CI 时长不可接受 | 真实引擎与多平台 `cargo test` 放夜间；PR 仅确定性单元/契约 |
| 版本组合（插件 × 引擎） | 旧引擎配新插件或反之 | 引擎 pin + `engineVersion` 校验；发版前抽测关键组合与降级提示 |
| 数据隐私 | 诊断/时间线/报告泄露密钥或正文 | 全链路脱敏（`redact` + 白名单）；默认不含正文；用户显式触发并本地保存；报告脱敏后上传 |
| 探索性测试会暴露未修复缺陷 | 总单范围扩大 | 新缺陷独立开单、附最小复现；修复后入回归；未确认现象不写结论 |
| Flake 与不确定性 | 误报/漏报 | 唯一编号计数、固定种子、确定性夹具、明确超时；禁止静默重试；flake 单独统计 |
| 过时脚本与文档漂移 | 误导后续维护 | 批次 1 修复 `manual-lifecycle.mjs`；每批更新本蓝图与 `docs/development.md` |
| GitHub schedule 60 天无提交自动停用 | 夜间任务静默停止 | 定期回顾；在夜间失败/停用告警中体现；发版活跃自然保持 |

**本轮明确未覆盖（盲区）**：

- `apps/desktop`（引擎仓库桌面端）与桥接的交叉场景；
- 第三方插件（Magpie 插件生态）与桥接并发修改设置的组合场景（先列入 F3 探索，不预先断言）；
- 长时间（>24h）真实客户端挂机与休眠唤醒（列入探索方向，后续按需要扩展夜间负载）。

## 11. 与 issue #62 清单的逐项映射

| issue #62 条目 | 蓝图位置 | 计划批次 |
|---|---|---|
| P0 消息与工具安全（Queue/Steer/Send Now/Stop/重试/多窗口并发；审批等待、工具已执行未回传、流式中打断；唯一编号模拟写入；结果未知提示） | [§4.1 A1–A8](#41-a-消息与工具安全p0关联-45) | 批次 1（夹具）、2、3 |
| P0 历史与恢复（纯文本、含图长会话、压缩后续聊、Fork 再发纯文本、重启恢复旧 checkpoint、数据库升级中断；附件引用、历史完整性、SQLite 外键） | [§4.2 B1–B8](#42-b-历史与恢复p0关联-48-55-60-61) | 批次 2、3 |
| P0 故障隔离（三对照；目录为空、模型下架、429/5xx、无首包、仅心跳、半途断流、SSH 重连、代理换端口、升级失败；HTTP 版本、工具、超时上限、退出后代理恢复） | [§4.3 C1–C9](#43-c-故障隔离p0关联-37-40-56-57) | 批次 2、3、4（C9 发版前） |
| P1 流畅度（冷启动、长会话打开和滚动、切换窗口、发送到首个有效响应、工具完成到界面更新、停止和重连耗时；p50/p95、失败率、CPU 与峰值内存；区分上游等待；心跳不计入） | [§4.4 D1–D6](#44-d-流畅度p1)、[§5](#5-性能基线方案p1-流畅度) | 批次 4 |
| P1 磁盘占用（默认/轻量固定负载；1/8/24h 增量：bridge.db、WAL、blobs、trace、日志、缓存、旧引擎；清理前后释放；容量和时间限制、占用明细、清理预览；低磁盘、清理中断、并发写入恢复；保留共用附件） | [§4.5 E1–E8](#45-e-磁盘占用p1)、[§6](#6-磁盘基线方案p1-磁盘占用) | 批次 1、4 |
| 交付：CI 固化 P0 最小用例 | [§7.1 Tier 0](#71-三层档位) | 批次 2 |
| 交付：每晚跑故障注入与长稳 | [§7.1 Tier 1](#71-三层档位) | 批次 3 |
| 交付：发版前在支持的平台上抽测真实客户端与 Remote SSH | [§7.1 Tier 2](#71-三层档位)、[§7.3](#73-与发版流程的衔接) | 批次 3 起及每次发版 |
| 交付：公布版本、样本数、通过/失败/未测、与上一稳定版的耗时及磁盘增量对比 | [§7.2](#72-报告与指标公布格式) | 批次 3、4 |
| 交付：按 Run ID 一键导出的脱敏时间线 | [§8.1](#81-按-run-id-一键导出脱敏时间线issue-明确诉求) | 批次 1 |
| 探索方向：全新安装、首次配置、迁移、卸载再装 | [§4.6 F1](#46-f-探索性测试) | 批次 5（可提前小范围） |
| 探索方向：可重复的随机操作测试（种子、事件顺序、最小复现） | [§4.6 F2](#46-f-探索性测试)、[§8.3](#83-随机操作测试骨架) | 批次 1（骨架）、5 |
| 探索方向：边界条件（特殊字符路径、时区/系统时间、半写配置、只读目录、慢磁盘、多插件改设置） | [§4.6 F3](#46-f-探索性测试) | 批次 5 |
| 探索方向：长期累积（子进程、连接、句柄、定时器、临时文件回落） | [§4.6 F4](#46-f-探索性测试) | 批次 5 |
| 总单跟踪：每轮记录场景、发现、盲区；新问题独立开单并回挂 | [§4.6 探索记录要求](#46-f-探索性测试)、[§9 批次执行规则](#9-分批实施路线) | 全程 |

---

**复核与推进**：本蓝图需经维护者复核后再进入批次 1；各批次实施前按对应范围单独确认，完成后回写本蓝图状态并在 issue #62 记录进度。

## 12. 批次 1 实施记录

**完成日期**：2026-12-25。范围按批准方案执行（控制台 UI 入口留给批次 4）。

| 交付项 | 引擎层（`cursor-byok-enhanced`） | 桥接层（本仓库） |
|---|---|---|
| 按 Run ID 导出脱敏时间线 | `Store::run_report`（`server/src/store/runs.rs`：run 元数据、invalidated、`llm_calls` 最多 500 条、`tool_rounds` + 调用摘要最多 200 条、按 `cursor_request_id` 的 `cursor_trace`；**不含**请求/响应正文、工具参数与结果、assistant 正文）；路由 `GET /__byok-api__/runs/{run_id}`（`server/src/api/cursor/handlers.rs`，未知 Run 404 `not_found`；lite 内存库同样可用）；集成测试 `server/tests/run_report.rs` 3 项 | `control/run-report.js`（`buildRunReport`：调用引擎接口、按 Run 时间窗 ±60s 过滤 `timeline.json`、按 `request_id`/`conversation_id` 过滤 `engine.log` 关联、`classify` hints、递归 `redact` + 400 字符截断）；`GET /api/diagnostics?run=<id>`、`POST /api/diagnostics {run}` 写入 `data/diagnostics/run-<id>-<stamp>.json`；`bridge.js run-report <run_id> [--backend=URL] [--out=file]`；测试 `test/run-report.test.js` 4 项 |
| 占用明细与清理预览 | —（只读桥接数据库） | `control/database.js`：`readOccupancy(paths)`（数据库 + WAL/SHM、引擎/后台/执行服务日志、诊断包、备份、CA、releases、engine-cache、`bidi-dump-*.bin` 文件级明细）；`previewCleanup(dbPath, {scope, olderThanDays, targetBytes, vacuum})` 只读计数与释放估算（VACUUM 空闲页、`targetBytes` 按日建议天数），不写库；`GET /api/database` 附带 `occupancy`；新增 `GET /api/database/cleanup/preview`；测试 `test/storage-report.test.js` 4 项 |
| 共享测试夹具与随机操作骨架 | `server/tests/support/fake_provider.rs` 增 `push_delayed` / `push_paced`；新增 `server/tests/support/write_counter.rs`；冒烟测试 `server/tests/harness_support.rs` 3 项（当前离线/延迟/写入计数） | `test/harness/`：`env.mjs`（隔离环境）、`mock-gateway.mjs`（模拟 Magpie 网关）、`fake-engine.mjs`（假子进程）、`write-counter.mjs`（唯一编号写入计数）、`random-ops.mjs`（种子 PRNG、`runScenario`、`replayEvents`、`minimizeFailure`、CLI 与示例动作池）、`README.md`（用法 + 探索记录模板）；测试 `test/harness.test.js` 6 项 |
| 修复 `manual-lifecycle.mjs` 过时断言 | — | 网关不可达时断言保持 `connected` + `warning` 含 `Magpie gateway unavailable`、代理未被还原；恢复后断言 warning 清除；`until` 轮询上限放宽到 60 秒。行为已由 `test/supervisor.test.js`（`a transient gateway failure keeps the engine and recovers on the next refresh`、`a sustained catalogue outage keeps the running engine and the proxy`）覆盖 |

**验证结果**

- 桥接：`node --test test/*.test.js` **538 项：509 通过、29 平台跳过、0 失败**（原 524 项 + 新增 14 项）。
- 引擎：`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings` 通过；`cargo test -p cursor-server` **489 项全部通过**（新增 6 项）。
- 隔离环境真实引擎验证（debug 构建的 `cursor-magpie-bridge` + 临时 `CURSOR_BYOK_DATA_DIR`，复用本机已信任 CA，跑完删除临时目录）：
  - `GET /__byok-api__/runs/{id}` 对真实 Run 返回 200 并省略正文；未知 Run 返回 404 `not_found`；
  - `bridge.js run-report run-1` 对真实引擎输出脱敏报告（Bearer/URL 查询串替换为 `[redacted]`，不含工具参数/结果/assistant 正文），时间线与日志关联过滤正确；
  - `previewCleanup`（sessions/traces/all）与 `readOccupancy` 在真实引擎 14 个迁移后的库上只读正确，预览前后库文件字节一致。
- `manual-lifecycle.mjs` 未在本机真实运行：脚本会触发全局 Agents Window 检测（可能重开正在使用的 Grok Build），其断言逻辑与 `supervisor.test.js` 的既有自动化用例一致，且 `node --check` 语法检查通过。

**未做 / 后续**

- 控制台 UI 入口（按 Run 导出、占用明细与预览展示）留在批次 4 与数据库/诊断卡片一起实现。
- 容量预算与日志/诊断/临时文件上限实现、固定负载与 24h 磁盘基线属于批次 4。
- 未回帖 issue #62（按用户选择，后续批次统一回复）。
- 版本已随插件 0.3.30 / 引擎 0.2.65 发布（Release v0.3.30）。

## 13. 批次 2 实施记录

**完成日期**：2026-12-25。范围按批准方案执行（引擎新增测试与夹具；桥接修复 C2 并补 C7/B8/E4/E6 测试）；实施中发现一个引擎 P0 缺陷并一并修复（见 A2）。

### 引擎层（`cursor-byok-enhanced`）

| 矩阵 | 落点 | 内容 |
|---|---|---|
| A1 | `tests/conversation_delivery.rs` | `concurrent_sessions_keep_numbered_followups_isolated`：会话 A 两次编号 follow-up（u-a1/u-a2）与会话 B 一次（u-b1）分别落入各自请求历史，`WriteCounter` 断言每个编号 appended 恰一次、不串会话；末尾 `assert_database_integrity` |
| A2 | `tests/auto_review.rs` | `cancel_while_the_auto_review_classifier_is_pending_stops_without_dispatching_tools`：分类器挂起（`magpie_timeout_seconds: 1`、不重试）时发送 CancelAction → run 以 `canceled` 结束且**不派发** Shell；**发现并修复缺陷**：此前取消后分类器超时仍会派发工具 |
| A3 | `tests/resume_and_cancel.rs` | 现有 `cancel_settles_pending_round_and_stale_resume_skips_replay` 接入 `WriteCounter`：客户端收到 exec 后记一次写入，取消结算 + 恢复不重放 → 计数恰为 1 |
| A4 | `tests/error_lifecycle.rs` | `cancel_during_generation_then_resending_the_message_completes_fresh`：响应挂起时取消 → 以相同消息重发 → 新 run 仅输出新内容、provider 请求数 2 |
| B1/B3 | `tests/compaction.rs` | `compacted_history_survives_follow_up_and_a_store_reopen`：自动压缩 → 续聊 → 关闭连接池并重开同一数据库 → 再续聊；摘要保留、400K 原文不复活、`assert_database_integrity` |
| B2 | `tests/image_history.rs` | 降级组合（按方案允许）：`image_history_continues_across_two_turns_without_kv_fetches` 双图历史 + 两轮纯文本续聊、零 KV GET、两图均到达模型；**压缩 + 图片**组合未做（留批次 3 长版） |
| B4 | 已有覆盖 | `image_history.rs::forked_history_with_cursor_uint8array_image_root_reaches_the_model` 已直接覆盖 #48 回归（含图 fork 历史 + 纯文本追问）；批次 2 未重复新增 |
| B5 | `tests/checkpoint_recovery.rs` | `pending_tool_round_resumes_after_the_store_is_reopened`：staged pending 工具 → 关闭 store 池并重开同一 DB + 新 registry → resume 先派发 pending 工具再调模型完成；`assert_database_integrity` |
| B6 | `src/store/migrations.rs` | `upgrade_after_an_interrupted_migration_stage_completes_and_keeps_rows`：迁移仅到 v8 的旧库（含已插入会话/消息）→ `run` 继续到 v14，数据保留、新列存在、外键检查干净 |
| B7 | `tests/support/fixtures.rs` | 新增 `assert_database_integrity(&Store)`（`foreign_key_check` + `quick_check` + 悬空 `blob_edges` 检查），接入 A1/B1/B2/B5/C3/C4 用例与 `harness_support` smoke |
| C3 | `tests/error_lifecycle.rs`、`src/run/model_cycle.rs` | 429 重试一次后完成（`rate_limited_provider_retries_once_and_completes`，含一次 5 秒重试延迟）；401 立即失败不重试（`rejected_provider_request_fails_fast_without_retry`）；单测补 429/5xx/408 可重试与 401/403/404/422 快速失败 |
| C4 | `src/provider/event.rs`、`tests/error_lifecycle.rs` | `is_valid_response_event` 单测（transport 标记/用量/完成不计入，内容事件计入）；`heartbeat_only_streams_do_not_produce_a_visible_response`（仅标记/用量/完成无文本输出，有 TextDelta 才有可见响应） |
| C2（跨层支撑） | 桥接降级后的连接格式由真实引擎验证（见下） | — |
| C8/C9/E7 | 已有覆盖登记 | C8：`install.test.js` 激活失败回滚、`auto-setup.test.js` 下载重试、`control.test.js` update worker 超时；C9：`supervisor.test.js` 停止还原顺序与关闭期失败、`cursor-agent.test.js` env 往返；E7：`supervisor.test.js` lite 跳过清理、`timeline.test.js` lite 不写盘、引擎 lite 单测 |

**A2 发现的引擎缺陷与修复**（超出原「引擎不改产品代码」范围，按规范一并修复）：

- **现象**：Auto-Review 分类器挂起时用户按 Stop（CancelAction），run 以 `canceled` 结束，但分类器超时后的 fail-closed 手动审批结果仍会继续派发工具（`ExecServerMessage`）给客户端。
- **修复**：`server/src/run/handle.rs` 增加 `RunHandle::cancellation_token()`（克隆取消令牌）；`server/src/cursor/tools/mod.rs` 的 `ToolDispatcher::start_batch` 增加 `cancelled: &(dyn Fn() -> bool + Send + Sync)`，在工具循环入口及 `review_call` 返回后检查取消，已取消则中止批次不再派发；`server/src/cursor/conversation/output.rs` 在派发工具批次前取 run 取消令牌传入。分类器等待本身仍按其 deadline 结束（取消不会立即中断 classify，后续可再优化）。
- **配套**：`tools/mod.rs` 与 `tests/tool_round.rs` 的现有 `start_batch` 调用同步补 `&|| false`。

### 桥接层（本仓库）

| 矩阵 | 落点 | 内容 |
|---|---|---|
| C2 | `lib/config.js`、`lib/supervisor.js`、`control/diagnostics.js`、`control/server.js` | 新增 `resolveStaleSelection(raw)`：目录非空且选中模型不在目录时返回 `{text: {...model: ''}, model}`；supervisor 捕获 `selected model missing from catalogue` 后改用降级连接（model 置空、保留 gateway/key/目录），引擎与代理保持运行、官方与其它 Magpie 模型继续可用，`status` 带稳定 warning（`selected model missing from catalogue: <model>; reselect the model in Magpie → Agents (other models and official models remain available)`），恢复有效选择后 warning 清除且不重启引擎；`HINTS` 新增 `model-selection`；`buildDiagnostics` 对 `status.warning` 也做分类 |
| C2 测试 | `test/config.test.js`、`test/supervisor.test.js`、`test/diagnostics.test.js`、`test/control.test.js` | 降级函数单测；supervisor 失效模型保持 connected + warning + 恢复清除；diagnostics hint 文案；`/api/diagnostics` 从 `status.json` warning 生成 hint |
| C7 | `test/supervisor.test.js` | `a restarted engine publishes its new proxy and backend addresses`：崩溃重启后发布新 proxy/backend 端口、`reconcileAgentsWindow` 收到新地址、旧地址不残留（harness 增加 `reconcileAgentsWindow`/自定义 proxy/backend 支持） |
| B8 / E4 | `test/storage-report.test.js`、`control/database.js` | `previewCleanup matches the rows a real cleanup removes`：sessions/traces 预览的 `willDelete` 与 `cleanDatabase` 实际 `counts` 逐表一致；**修正 preview 口径**：手动 traces 清理为全量（与 `buildTracesScript` 一致），`cutoff` 返回 null、非 sessions 的 `targetBytes` 建议为 0，并补充各范围 notes |
| E6 | `test/database.test.js` | `session cleanup keeps attachments shared across branches and their edges`：清理旧会话后共享 blob、`blob_edges` 与引用它们的 trace artifact 保留；随后 traces 清理只删 artifact，blob/edges 仍在，外键干净 |
| C8/C9/E7 | 已有覆盖登记 | 同引擎层表格（桥接侧既有测试）；未新增 |

### 验证结果

- 桥接：`node --test test/*.test.js` **545 项：516 通过、29 平台跳过、0 失败**（原 538 项 + 新增 7 项）。
- 引擎：`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings` 通过；`cargo test -p cursor-server` **503 项全部通过**（原 489 项 + 新增 14 项）；clippy + 全量测试约 112 秒（本机缓存热）。
- 隔离真实引擎验证（release 0.2.65 + 临时数据目录 + 本机已信任 CA）：`resolveStaleSelection` 生成的降级连接（`model: ''`、保留 2 个模型目录）可被真实引擎接受——`ready.models = 2`、proxy/backend 就绪、`GET /__byok-api__/runs` 返回 200。

### 未做 / 后续

- B2 的「图片历史 + 上下文压缩」组合留待批次 3 长版；C5/C6 与三对照脚本体在批次 3。
- 控制台 UI 入口、容量预算、流畅度/磁盘基线在批次 4；探索轮在批次 5。
- C8/C9 的完整真机端到端（含真实客户端与 Remote SSH）在批次 3 与发版前抽测。
- 批次 2 已随插件 0.3.31 / 引擎 0.2.66 发布（Release v0.3.31，五平台资产 5/5，本机升级验证通过）；issue #62 仍未回帖（保持 in_progress）。

## 14. 批次 3 实施记录

**完成日期**：2026-12-25。**发布**：插件 0.3.32 / 引擎 0.2.67（五平台资产 5/5，本机升级验证通过）。

### 门禁确认

- **C1 三对照**：在真实引擎上跑「官方直连 / 官方透传 / BYOK」——引擎新增仅回环 `CURSOR_BRIDGE_OFFICIAL_UPSTREAM`（随 0.2.67 发布），非回环或非法地址在启动前拒绝。
- **缺陷处理**：小缺陷本批修复，大缺陷另开单（本批未发现需要修复的产品缺陷；引擎取消/断开语义、压缩替换历史语义按既有设计记录）。
- **夜间平台**：桥接 `ubuntu-latest` + `macos-15-intel`；引擎 `ubuntu-22.04` + `macos-15-intel`；Windows 继续由 PR CI 覆盖并列入未测项。
- **发版节奏**：完成后按前两批发版（0.3.32 / 0.2.67）；issue #62 仍暂不回帖（保持 in_progress）。

### 引擎层（cursor-byok-enhanced 0.2.67，commit `f29af4b`）

| 矩阵 | 落点 | 内容 |
|---|---|---|
| C1 / C5 | `server/tests/three_way.rs`、`server/src/bin/cursor-magpie-bridge.rs`、`server/src/local_app/mod.rs` | `CURSOR_BRIDGE_OFFICIAL_UPSTREAM` 仅接受 `http://` 回环基础地址（单测覆盖拒绝 https/外网/认证/query）；`CursorHarness::set_official_upstream` 覆盖本地 router fallback 与 MITM 代理。`three_paths_report_comparable_metrics` 对同一探针组跑直连 / `router_with_upstream` 透传 / BYOK（真实 HTTP + Connect RunSSE）：透传方法/路径/查询/头/正文与 429 状态体一致、注入延迟 80ms 下的额外耗时拆分、BYOK 工具清单含 Shell/Read/Task、401 分类、实际 HTTP 版本，写 `three-way.json` |
| C3 / C4 | `server/tests/fault_matrix.rs`、`server/tests/support/mock_provider.rs`、`server/tests/support/nightly.rs` | 本地 SSE mock 上游（脚本化状态码/延迟/注释心跳/逐条事件/usage+done/断流/无首包）。快速 5 项：401/403/404/422 快速失败不重试、无首包在请求 deadline 内超时（无 ttfr/ttfb）、仅心跳空闲看门狗收束、心跳不计入 `ttfr_ms`/`ttft_ms`、仅 usage/done 无有效响应。`#[ignore]` 3 项：408/429/500/502/503 各重试一次成功（5s 退避）、持续 503 止于 9 次尝试、中途断流保留部分输出并重试一次（仅成功尝试落库） |
| A5 / A8 | `server/tests/multi_window.rs` | 两窗口同会话 steer→steer→cancel→新窗口重发：编号消息 appended 事件与最终历史各恰一次、取消终态 `canceled`、`/runs` 归零。父 Run（子代理完成启动）+ 后台 Shell 完成 + 兄弟会话交错：上下文归属不串、runtime 完成消息各一次、`/runs` 峰值 2→1→0、`runs` 状态齐全 |
| B1 / B2 / B3 / B5 | `server/tests/long_session.rs`（`#[ignore = "nightly long"]`） | 两轮自动压缩跨 Store 重开（摘要链保留、超长原文不复活）；双图根 + 自动压缩 + 重开（压缩前图片根到达模型、摘要请求见超大回答、压缩后续聊见摘要、压缩后图片 blob 哈希一致且可读、零 KV GET）；pending 工具轮跨两次 Store 重开后续聊 |
| B6 | `server/src/store/migrations.rs`（`#[ignore = "nightly long"]`） | 迁移 8–13 各阶段中断后完成升级，保留 100 条消息与检查点，外键/quick_check 通过；新版本库（迁移 999）打开被拒绝并给出可读错误 |
| 夜间流水线 | `.github/workflows/nightly.yml` | 每日 `cron: 41 18 * * *` + `workflow_dispatch`；`ubuntu-22.04` + `macos-15-intel`；常规 `cargo test -p cursor-server` + `-- --ignored`；写入 step summary，上传日志与 `target/nightly-reports/*.json` |

说明：B2 长版确认并记录既有设计行为——压缩会以摘要替换历史模型上下文，历史根图片不会在压缩后的模型请求中单独保留；本批按「压缩前图片可达 + 摘要携带超大回答 + 压缩后可续聊 + 图片 blob 持久化哈希一致可读」断言，未改动压缩语义。

### 桥接层（本仓库 0.3.32）

| 矩阵 | 落点 | 内容 |
|---|---|---|
| 夹具 | `test/harness/connect-client.mjs` | 最小 Connect/protobuf 客户端：BidiAppend + RunSSE、KV 自动 ACK、`dropAfterMs` 断流、`reconnectAfterMs` 重连、取消、`modelHash`、HTTP 探测；解码文本/回合结束/追加消息/摘要/KV/EndStream |
| 夹具 | `test/harness/engine-runtime.mjs`、`test/harness/mock-gateway.mjs` | 引擎二进制解析（`CURSOR_BRIDGE_ENGINE_BIN` → 本机安装 → 构建缓存）、隔离 CA 准备（seeded / 本机已受信 CA / `--init-ca` / Linux `trusted.json`）、启动/重启/停止；mock 网关扩展 `/v1/responses` SSE 脚本与响应头立即刷新 |
| 场景 | `test/nightly/scenarios/real-engine-injection.mjs` | C3/C4 真实引擎端到端：正常延迟 TTFR/ttfb 拆分、429 重试一次（2 次尝试记录 429→200）、401 快速失败（1 次尝试、报告含 401）、中途断流保留部分输出并重试（首尝试 ttfr 非空）、仅 usage/done 无文本无错、心跳 300ms 不计入 TTFR（ttfr ≥ 250、ttfb < 250） |
| 场景 | `test/nightly/scenarios/three-way.mjs` | C1/C5 真实引擎：直连 / `CURSOR_BRIDGE_OFFICIAL_UPSTREAM` 透传（方法/路径/查询/头/正文一致、429 体透传、80ms 注入延迟与额外耗时）/ BYOK（工具清单、401 分类）；后端 HTTP/1.1 与 MITM 代理 CONNECT + TLS ALPN h1/h2（`GetServerConfig` 本地路径 200，alpn `http/1.1` 与 `h2`） |
| 场景 | `test/nightly/scenarios/real-engine-restart.mjs` | B5/B6 真实引擎：SIGTERM 重启后同会话续聊的模型输入包含上一轮用户与助手内容、Run 报告跨重启可查；SIGKILL 后再续聊成功；`quick_check=ok`、外键干净 |
| 场景 | `test/nightly/scenarios/ssh-reconnect.mjs` | C6：SSH 管理器隧道断开 → 退避期内不重复拉起 → 到点重连同参数、健康 reconcile 单隧道进程、时间线事件齐全；分层诊断（gateway/route-timeout/proxy/stalled）互不混淆；真实引擎 RunSSE 断流 → run `cancelled` → 同 `message_id` 新 run 重试完成、重试输入中消息恰一次、每次尝试 1 次 provider 调用、DB 完整 |
| 场景 | `test/nightly/scenarios/control-concurrency.mjs` | A5 桥接：两个执行服务实例（两页面）并发 12 次状态读取（200）+ 40 个队列/中断请求（edit/cancel/reorder/send-now/interrupt）全部 200、按会话计数恰一次、无串会话；`edited:false` 保留结构化 409 |
| 场景 | `test/nightly/scenarios/cleanup-soak.mjs` | B8：保留天数边界（5 天前后 1 小时）+ 共享 blob/edges 保留；并发写入期间 `pruneDatabase` 无错且新行保留、外键干净；`bridge.js retain` worker 25ms 被 SIGKILL 后重试继续清理并保持完整；lite 运行相对启动基线零新增/零增长、无 `bridge.db`/WAL |
| 场景 | `test/nightly/scenarios/random-ops.mjs` | F2：4 个固定种子 × 60 步，失败自动最小化并给出复现命令 |
| 报告 | `test/nightly/run-all.mjs`、`report.mjs`、`fetch-engine.mjs` | 顺序执行、JSON/MD 报告（脱敏、摘要、样本、未测项、失败最小复现与回放命令）、step summary、失败退出码；按 `integrity.json` 下载校验引擎资产 |
| 流水线 | `.github/workflows/nightly.yml` | 每日 `cron: 23 18 * * *` + `workflow_dispatch`（可选 `only`）；`ubuntu-latest` + `macos-15-intel`：下载校验引擎、生成并信任隔离 CA（macOS 加入系统钥匙串；Linux 用每库 `trusted.json`）、全量单测、夜间场景、报告与日志 artifacts |
| 单测 | `test/nightly.test.js` | 6 项：Connect 编码/解码/模型哈希、mock 网关脚本与注入、报告脱敏与输出、引擎二进制解析 |

C6 行为记录：真实引擎中 RunSSE 传输断开触发 `TransportCommand::Disconnect`，引擎按设计取消活动 run 并移除路由（重连旧 request id 会等待 20 秒路由超时后 `not_found`）。场景按真实语义断言「断开 → run canceled → 客户端同 `message_id` 重发 → 消息不重复写入、每次尝试各 1 次 provider 调用」。

### 验证结果

- 桥接：`node --test test/*.test.js` **551 项：522 通过、29 平台跳过、0 失败**（原 545 项 + `nightly.test.js` 6 项）。
- 引擎：`cargo fmt --all -- --check`、`cargo clippy -p cursor-server --all-targets -- -D warnings` 通过；`cargo test -p cursor-server` **512 项通过**；`cargo test -p cursor-server -- --ignored` **7 项通过**（本机运行需 `NO_PROXY=127.0.0.1,localhost,::1`：系统代理开启时既有 `provider::attempt` 传输用例会走系统代理，属于本机环境差异；CI 无系统代理）。
- 夜间场景本机全绿（真实引擎 0.2.67，7/7，约 36 秒）：`real-engine-injection` 21.2s、`three-way` 2.5s、`real-engine-restart` 6.7s、`ssh-reconnect` 3.3s、`control-concurrency` 0.1s、`cleanup-soak` 2.8s、`random-ops` 0.3s。
- 发布：v0.3.32（引擎 0.2.67 五平台资产 5/5，本机升级验证通过）——桥接 commit `e99d12f` / tag `v0.3.32` / Release `497455679`；引擎 commit `f29af4b` / tag `engine-0.2.67`。

### 未测项 / 后续

- Windows 夜间不纳入（PR CI 仍跑桥接单测；真实引擎跨层脚本为 POSIX 路径）。
- 真实 Grok Build GUI、Remote SSH 真机仍属 Tier 2 发版前抽测。
- 官方上游经 MITM 代理的 h2 透传未测（h2 协商断言在本地 Cursor 路径；官方透传经引擎后端 h1）。
- 无首包超时上限与重试上限在真实引擎二进制受 30/60 分钟常量约束，跨层只验证「挂起/超时行为」的引擎层可配置超时版本；随机动作池尚未覆盖 supervisor/执行服务动作。
- 控制台 UI 入口、容量预算、流畅度/磁盘基线在批次 4；探索轮在批次 5。

## 15. 批次 4 实施记录

**完成日期**：2026-12-26。**发布**：插件 0.3.33 / 引擎 0.2.67 不变（无原生改动，`engineAssets` 沿用 v0.3.32）。

### 门禁确认

- **长稳断点**：夜间短负载实测速率并线性外推 1/8/24h（报告标注外推）；另提供 `scripts/disk-soak.mjs --hours=1|8|24` 本地长跑与 `nightly.yml` dispatch `hours`（≤5h）实测（GitHub 宿主 runner 单 job 上限 6h）。
- **DB 软上限**：`databaseSoftLimitMB` 默认 4096MB，0 关闭；超限先清 traces，再按最旧会话删至回落或单轮批次预算，记录日志。
- **低磁盘演练**：只读备份目录失败路径 + Linux nightly 尝试 tmpfs ENOSPC（不可用或非 Linux 记未测）。
- **发版**：完成后发布插件 0.3.33；issue #62 仍暂不回帖（保持 in_progress）。

### 容量预算与上限（产品实现）

| 项 | 落点 | 内容 |
|---|---|---|
| 容量工具 | `lib/capacity.js` | `trimLogFile`（copy-truncate 单代轮转，原 inode 截断）、`pruneDiagnostics`（份数+字节，最新一份始终保留）、`pruneTempDumps`（20 份 / 32MB / 7 天）、`pruneCapacity` 汇总 |
| 设置 | `lib/bridge-settings.js`、`control/ui.html`、`control/ui.js` | `logsMaxMB`(4)、`diagnosticsKeep`(20)、`diagnosticsMaxMB`(50)、`databaseSoftLimitMB`(4096, 0 关闭)；严格校验 + 回填/保存/默认值 |
| 数据库软上限 | `control/database.js::pruneDatabase`、`bridge.js retain`、`lib/retention.js` | 参数 `softLimitMB`；超限先批量清 traces 再删最旧会话（每批 ≤10，最多 50 批）；已用页 `(pageCount-freelistCount)*pageSize` + WAL 计量；结果 `softLimit` 摘要；`retain` 末参传 `softLimitMB` 并执行 `pruneCapacity` |
| 接入点 | `bridge.js`、`lib/supervisor.js`、`lib/execution-service.js`、`control/server.js` | supervisor 启动清理 + 非 lite 周期 retention 始终运行（含软上限）；执行服务启动前裁剪日志；诊断导出（完整包与按 Run）后裁剪诊断包/临时文件并记录日志 |

### 控制台 UI

- 数据库卡片：磁盘占用明细（`occupancy` 各类别大小/文件数/策略标签）、清理预览（范围/目标容量 → `GET /api/database/cleanup/preview`，只读展示预计删除/释放/建议天数/说明）。
- 日志与诊断卡片：按 Run 导出脱敏时间线（Run ID → `POST /api/diagnostics {run}`，显示保存路径与错误）。
- 设置卡片：容量字段回显/保存；`ui-css.test.js` 选择器约束与 `control.test.js` 接线断言。

### 流畅度基线 D1–D6（`test/nightly/scenarios/performance-baseline.mjs`、`test/nightly/baseline.mjs`）

| 指标 | 实现 |
|---|---|
| D1 冷启动 | 3 次样本：supervisor 启动→status connected 总耗时；同引擎 spawn→ready 拆分，`pluginOverhead = total − engine`（本机 release：p50 total 268ms / engine 265ms / 插件 2ms） |
| D2 长会话打开/滚动 | 种子大库（1200 消息 + 200 工具轮 + 400 调用 + 3 会话）启动执行服务；冷开耗时（~30ms）、响应字节（~253KB）、8 次 etag 轮询不变（unchanged 8/8） |
| D3 切换会话/子代理 | 3 会话 × 3 次 etag 切换（unchanged 9/9，p50 0ms） |
| D4 TTFR | 10 轮：注入 60/200ms 延迟 + 3 轮 300ms 心跳；`ttfb/ttft/ttfr/duration/overhead` p50/p95/max、失败率；本机 ttfr p50 78ms，overhead p50 6ms，失败率 0 |
| D5 工具完成到状态可见 | 写库 pending→completed + 结果标记后按 200ms 轮询 `/api/execution/state`；服务端可见 ~23ms（轮询间隔单列） |
| D6 停止与重连 | `cancelAfterMs` 流内取消：stop p50 10ms；断流后同 message 重试完成 ~2.07s（含引擎重置/重连链路）；`/runs` 取消后 active 0 |
| 报告与对比 | `performance-baseline.{json,md}`（p50/p95/max、环境、未测项、基线变化百分比）；`test/nightly/baselines/darwin-arm64/performance.json` 初始基线；`connect-client` 新增 `cancelAfterMs` |

### 磁盘基线 E1–E8（`test/nightly/disk-load.mjs`、`disk-baseline.mjs`、`scripts/disk-soak.mjs`）

| 项 | 实现与结果 |
|---|---|
| E1 固定负载 | 8 轮：小回复、128KB 大回复、20K 窗口 + 50K 用量锚点触发压缩、引擎重启；快照 db/WAL/blobs/消息/检查点/llm_calls/occupancy 增量。本机单轮 16.7s、db +0.79MB、blobs +0.52MB；按测得节拍（215 轮/h）线性外推 1/8/24h（明确标注 `linear extrapolation`）；`scripts/disk-soak.mjs --hours=1|8|24` 真实长跑，`--rounds-per-hour` 控节奏 |
| E2 清理释放 | `previewCleanup(traces)` 行数与 `cleanDatabase(traces + VACUUM)` 实际逐表一致（llm_calls 11/11）；实测释放 4.16MB；`estimatedReclaimBytes`（仅删前 freelist）与实测差异附口径说明；`quick_check=ok` + 外键/悬空边干净 |
| E3/E8 上限 | 超限生成：supervisor.log 3MB / execution-service.log 2MB / 6 个诊断包 / 25 个临时转储 → `pruneCapacity` 轮转日志到 1MB、诊断留 3 份、临时留 20 份；真实库软上限（0.05MB）先清 traces 再删最旧会话 1 个并记录 `softLimit` 摘要 |
| E4/E6 | 占用明细（occupancy）纳入报告；共享附件保留由批次 1/2 的 `database.test.js` 与 `cleanup-soak` 继续覆盖 |
| E5 低磁盘 | 只读备份目录：清理被拒（VACUUM INTO 无法建备份）且原库 `quick_check=ok`；Linux nightly 尝试 4MB tmpfs 模拟 ENOSPC（成功挂载则验证失败后原库完好；不可用/非 Linux 记未测）；并发写入与 worker SIGKILL 重试沿用 `cleanup-soak` |
| E7 lite | 3 轮固定负载相对启动基线零新增/零增长、无 `bridge.db`/WAL |
| 基线 | `disk-baseline.{json,md}`；`test/nightly/baselines/darwin-arm64/disk.json` 初始基线 |

### 夜间流水线与首次远端运行修复

- 桥接 nightly 首次远端运行：Linux 作业通过（修复 `cleanup-soak` 并发写入 `.timeout 10000`，commit `aa466b8`）；macOS 场景因 `prepareEngineData` 未读取 `CURSOR_BRIDGE_NIGHTLY_CA_DIR` 生成未受信 CA 失败，修复为读取 `process.env` 并在 workflow 校验钥匙串指纹（commit `c66d2d1`）；发现 runner 上 `security add-trusted-cert -k login.keychain-db` 会等待交互挂起，改为仅系统钥匙串 + sudo；batch 4 首次偏远运行再次暴露执行状态大库未遵循 Linux XDG 目录（`performance-baseline` 失败），修复后 **nightly run `51816026558`（commit `1204525`）在 darwin-x64 与 linux-x64 双平台全绿**（单测 + 9 场景）。Linux 作业的 E5 tmpfs ENOSPC 实测生效（备份报 `database or disk is full (13)`，原库 `quick_check=ok`）；darwin-x64 按约定记未测。已提交 `test/nightly/baselines/{darwin-arm64,darwin-x64,linux-x64}/{performance,disk}.json` 初始基线。
- 引擎 nightly：ubuntu-22.04 作业通过（常规 + `--ignored`）；同批 macOS-15-intel 作业排队后被 runner 取消，已重新 dispatch（run `51815440309`，ubuntu 再次通过，macOS 复测中）；引擎 CI push 的 macOS 桌面 clippy 因 `macos-latest` 容量取消，已改 `macos-15-intel`（commit `4f634ef`，CI 通过）。
- 桥接 `nightly.yml`：fetch 后复制引擎到包内 `bin/`、`hours` dispatch 输入（≤5h 真长跑）、作业 350 分钟超时。

### 验证结果

- 桥接：`node --test test/*.test.js` **561 项：532 通过、29 平台跳过、0 失败**（batch 3 为 551 项）；`test/capacity.test.js` 5 项、`nightly.test.js` 9 项、控制台 UI 接线/诊断裁剪测试通过。
- 夜间场景（本机真实引擎 0.2.67，9/9 全绿，约 93 秒）：`real-engine-injection` 21.0s、`three-way` 2.5s、`real-engine-restart` 6.6s、`ssh-reconnect` 3.2s、`control-concurrency` 0.1s、`cleanup-soak` 2.6s、`disk-baseline` 23.2s、`performance-baseline` 30.8s、`random-ops` 0.2s。
- 发布：v0.3.33（插件-only，引擎 0.2.67 与 `engineAssets` v0.3.32 不变；本机升级验证通过：`0.3.33`、`connected`、6 models、引擎 `--version` 0.2.67、`/__byok-api__/runs` 200、真实 run-report `{plugin:0.3.33, engine:0.2.67}`）——桥接 commit `5b67ece` / tag `v0.3.33` / Release `497510198`。

### 未测项 / 后续

- D2/D5 浏览器首屏与滚动帧耗时不在夜间自动采集（Tier 2 手动/CDP）。
- 真实 8h/24h 断点不在 GitHub 宿主夜间内（6h 上限）：夜间为短负载实测 + 线性外推，真实长跑用本地 `scripts/disk-soak.mjs` 或 dispatch `hours ≤ 5h`。
- macOS ENOSPC 未模拟（Linux tmpfs 尝试可用性取决于 runner 权限）；真实 Grok Build GUI 与 Remote SSH 真机仍属 Tier 2。
- Linux/macOS 平台基线文件已随夜间成功运行提交（`baselines/linux-x64/`、`baselines/darwin-x64/`）；引擎 nightly macOS 作业首次被 runner 取消，已重新 dispatch 复测中。
- 批次 5 探索轮已完成（见 §16）；issue #62 已统一回帖。


## 16. 批次 5 实施记录

**完成日期**：2026-12-26。**发布**：插件 0.3.34 / 引擎 0.2.67 不变（无原生改动，`engineAssets` 沿用 v0.3.32）。**探索记录**：[`docs/exploration-2026-12-26.md`](exploration-2026-12-26.md)。

### 门禁确认

- **引擎 nightly 核查**：run `51815440309` 实际已双平台 success（macOS `rust-cache` post 步骤约 2 分钟属正常保存缓存）；用户选择不改 workflow，直接进入批次 5。
- **F1 隔离方式**：使用 `lib/install.js` 导出函数编排旅程，`launchctl`/`systemctl`/`security`/`certutil`/`magpie` 注入假 `exec`/`launch`；真实引擎 `--init-ca` 与真实暂存 release 的 supervisor/引擎在隔离目录运行，不修改产品入口。
- **范围与深度**：F1/F3/F4 作为 nightly 场景并加入 `run-all`；F2 动作池扩展到进程级（supervisor 启停/SIGKILL、控制台与执行服务 API、半截配置、只读文件、诊断导出），多种子多轮（12 种子 × 40 步）；F4 循环 4 轮采样进程/句柄/连接/RSS/临时文件并断言回落 + 进程内 handle 回收单测。
- **缺陷处理**：小缺陷本批修复并加入回归，大缺陷开单（本轮均为小缺陷，无新 issue）；**发版**：完成后发插件 0.3.34；issue #62 批次 5 完成后统一回帖。

### 探索场景与夹具

| 方向 | 落点 | 内容 |
|---|---|---|
| F1 | `test/nightly/scenarios/install-journey.mjs` | 新装（校验包/引擎、CA、stage、激活日志、激活、plist/unit、旧 release 剪枝、installation.json、wrapper/rc/入口）→ 首次配置（待机 → 连接 → 代理写入隔离 Cursor settings/journal → 真实对话）→ 迁移到第二台机器（配置根复制、CA 复用、历史保留、真实对话）→ 卸载（stopJob/restoreProxy/rc/入口恢复、CA 与数据保留）→ 重装（release 复用、CA/历史保留、再对话） |
| F2 | `test/harness/explore-actions.mjs`、`basic-actions.mjs`、`test/nightly/scenarios/random-ops.mjs`、`test/harness/random-ops.mjs` | 23 个动作（文件级 + 进程级），`createActionContext`/`closeActionContext` 管理子进程与服务器；夜间 12 种子 × 40 步；失败最小化并给 `--pool=explore` 复现命令；CLI 新增 `--pool=explore` |
| F3 | `test/nightly/scenarios/boundary.mjs` | 特殊字符路径（数据层 + 真实 supervisor/引擎/对话 + 隔离 rc 钩子）、半写配置（settings/timeline/connection/journal）、只读 root、时区与未来时间/未来行、控制台并发保存/外部编辑/越界/畸形 JSON/只读目录/`__proto__` |
| F4 | `test/nightly/scenarios/accumulation.mjs`、`test/handles.test.js` | 4 轮：真实 supervisor+引擎对话/停止、控制台服务启停与请求、执行服务启停与状态接口；采样子进程/fd/活动资源/RSS/临时转储/诊断包/文件数；空闲后断言回落、耗时无恶化、DB 完整性；进程内服务器 8 轮启停句柄回收单测 |

### 发现与修复（小缺陷，均附最小复现与回归）

| 编号 | 问题 | 根因 / 修复 | 回归 |
|---|---|---|---|
| F3-1 | 隔离 `CURSOR_BRIDGE_HOME` 下 supervisor 仍改写真实用户 `~/.zshrc` 的 agents-window 块（D1 场景在本机曾污染真实 rc） | `bridge.js` `ensureAgentsWindowHook()` 调用 `installEnvHook({root})` 未传 `home`，默认 `os.homedir()`；改为 `home: homeDir()` | `test/supervisor.test.js` 隔离 rc 钩子用例；`boundary` 场景断言隔离 home 收到钩子且真实 rc 哈希不变 |
| F3-2 | 损坏的 `settings-journal.json` 使 `applyProxy`/`restoreProxy` 永久抛错（连接/停止/卸载均失败） | `lib/settings.js` 新增 `readJournal()`：解析失败改名为 `.corrupt-<epoch>` 留作诊断并告警，按无 journal 继续（与 settings.json 损坏保留 journal 的语义区分） | `test/settings.test.js` 损坏 journal 隔离用例；`boundary` 场景 `half-written-config` |
| F4-1 | supervisor 发 SIGTERM 后即使引擎已退出、已打印 stopped，进程仍多存活约 12 秒（实测 14.0s；控制台/launchd/systemd 停止显慢） | `lib/supervisor.js` `terminate()` 的 `wait(engineStopTimeoutMs)` 定时器未清除并继续引用事件循环；改为可取消 + `unref()` 的 `setTimeout`，引擎退出即 `clearTimeout` | `test/supervisor.test.js` 子进程计时用例（旧实现 3036ms 失败 / 修复后 24ms）；`accumulation` 场景 `stop-graceful-bounded`（`stopMs` 9.0s → 2.0s） |

观察（未确认为缺陷，记录在探索文档）：待机→连接后引擎 2s 轮询热加载新模型哈希前的并发窗口（测试改为轮询 `model_configs`）；空库迁移窗口内 `previewCleanup(sessions)` 的 400 提示；`POST /api/diagnostics {run}` 未连接时 502 提示。

### 验证结果

- 桥接：`node --test test/*.test.js` **566 项：537 通过、29 平台跳过、0 失败**（批次 4 为 561 项）；新增单测 5 项（损坏 journal 隔离、supervisor rc home、supervisor 停止定时器、进程内服务器句柄回收、探索动作池清单）。
- 本地多轮探索（darwin-arm64，引擎 0.2.67）：F2 随机操作 25 种子 × 60 步与 40 种子 × 50 步全部通过；修复后 12 种子 × 40 步连续 3 次通过。
- 本地夜间场景（12 个）：全绿（darwin-arm64，约 2.5 分钟）；双平台夜间流水线同样 12/12（见下）。

### 发布与远端验证

- **发布**：v0.3.34（插件-only，0 资产；引擎 0.2.67 与 `engineAssets` v0.3.32 不变）——桥接 commit `f867880` / tag `v0.3.34` / Release `497578319`（https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/releases/tag/v0.3.34 ）。
- **本机升级验证**：`bash setup.command` → 0.3.34（release `0.3.34-nKOmOT`）、`connected` / 6 models、引擎 `--version` 0.2.67、`/__byok-api__/runs` 200、`node bridge.js run-report <run>` 正常输出。
- **夜间远端**：run `51825159187`（commit `f867880`）**darwin-x64 与 linux-x64 双平台 success**（各 12/12 场景，0 失败；linux 总 3m02s、darwin 总 3m42s）。新场景耗时：linux `install-journey` 20.5s / `boundary` 4.4s / `accumulation` 20.0s / `random-ops` 7.2s；darwin `install-journey` 21.6s / `boundary` 5.5s / `accumulation` 21.9s / `random-ops` 8.9s。
- **推送 CI**（`test.yml` run `51825123602`）：ubuntu-latest、macos-15-intel、windows-latest 三平台 Node 作业全部 success。
- **issue #62**：已统一回帖汇总批次 1–5（交付、夜间验证、探索发现与盲区）。

### 未测项 / 后续

- 慢磁盘未模拟；真实系统时钟跳变未做（用 TZ 子进程 + 未来 mtime/未来时间戳行模拟）。
- 第三方 Magpie 插件并发写 `bridge-settings.json` 未覆盖（外部编辑 + 控制台并发已测）。
- F1 在 macOS 使用夜间预置受信 CA（新 CA 生成/信任由 `install.test.js` 单测覆盖）。
- 真实 Grok Build GUI、Remote SSH 真机、浏览器首屏/滚动帧仍属 Tier 2 发版前抽测；Windows 夜间未跑（PR CI 单测覆盖）。
- 真实 8h/24h 长跑仍由 `scripts/disk-soak.mjs` / dispatch `hours` 承担。
