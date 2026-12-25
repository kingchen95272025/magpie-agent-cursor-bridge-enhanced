# 测试夹具与随机操作骨架（issue #62 批次 1）

本目录是 issue #62 测试蓝图「批次 1 · 测试与诊断基座」落地的共享测试夹具，供后续批次（P0 回归、故障注入、探索性测试）复用。它不改变既有测试；新测试按需引入。

## 文件

| 文件 | 用途 |
|---|---|
| `env.mjs` | `createIsolatedEnvironment(t)`：临时 home/root/settings，设置 `CURSOR_BRIDGE_ROOT` / `CURSOR_BRIDGE_HOME` / `CURSOR_BRIDGE_SETTINGS` 与平台变量（Windows `APPDATA`/`LOCALAPPDATA`、XDG），结束时自动恢复并清理；`writeSettings(env, settings)` 写入临时 `bridge-settings` 夹具 |
| `mock-gateway.mjs` | `createMockGateway({models, delayMs, status, failFirst})`：模拟 Magpie 网关（`GET /v1/models`）与 OpenAI Responses 流式端点（`POST /v1/responses`，脚本化 `textReply` / `errorReply` / `heartbeatOnlyReply` / `heartbeatThenTextReply` / `usageOnlyReply` / `midStreamDisconnectReply` / `stallReply`，记录请求与响应脚本，`pushResponse` 追加脚本） |
| `fake-engine.mjs` | `fakeEngine(options)`：与 `lib/supervisor.js` 契约一致的假子进程（ready 行、stderr、kill、退出行为） |
| `write-counter.mjs` | `createWriteCounter()`：带唯一编号的模拟写入计数（`record` / `count` / `assertOnce` / `assertAllOnce`），用于消息不丢、不重复执行断言 |
| `random-ops.mjs` | 随机操作测试骨架：种子 PRNG、`runScenario`（记录 opIndex + roll 事件序列）、`replayEvents`（确定性回放）、`minimizeFailure`（失败序列自动收缩为最小复现）、CLI（`--pool=basic|explore`）；重新导出 `basicActions` |
| `basic-actions.mjs` | 批次 1 文件级动作池（settings / timeline / connection 文件） |
| `explore-actions.mjs` | 批次 5 探索动作池：在文件级动作上扩展进程级动作（真实 supervisor 启停/SIGKILL、控制台服务启停与 `/api/settings`/清理预览/诊断导出、执行服务启停与状态接口、损坏 settings journal、只读 root、半截/非法设置、清理预览、保留清理），`createActionContext`/`closeActionContext` 管理子进程与服务器 |
| `connect-client.mjs` | 最小 Connect/protobuf 客户端：`startRun`（BidiAppend + RunSSE、KV 自动 ACK、`dropAfterMs` 断流、`reconnectAfterMs` 重连）、`cancelRun`、`httpRequest`、`modelHash`，解码文本/工具轮结束/追加消息/摘要/KV/EndStream |
| `engine-runtime.mjs` | `resolveEngineBinary`（`CURSOR_BRIDGE_ENGINE_BIN` → 本机安装 → 构建缓存）、`prepareEngineData`（隔离 CA 准备）、`writeConnection`、`initCa`、`startEngine`（ready 解析、stderr 尾部、优雅/强杀停止） |

## 用法

```js
import {createIsolatedEnvironment} from './harness/env.mjs';
import {createMockGateway} from './harness/mock-gateway.mjs';
import {createWriteCounter} from './harness/write-counter.mjs';

test('scenario', async (t) => {
  const env = createIsolatedEnvironment(t);        // 隔离 root/home/settings
  const gateway = await createMockGateway({models: ['group/opus']});
  t.after(() => gateway.close());
  const writes = createWriteCounter();
  writes.record('shell', 'u-001');
  writes.assertOnce('shell', 'u-001');
});
```

随机操作骨架（CLI）：

```sh
node test/harness/random-ops.mjs --seed=7 --steps=50 --out=/tmp/random-ops
# 进程级探索动作池（supervisor / 控制台 / 执行服务 / 只读根 / 损坏配置）
node test/harness/random-ops.mjs --seed=7 --steps=40 --pool=explore --out=/tmp/random-ops
# 输出 events.jsonl；失败时同时输出 minimal.json（最小复现操作序列），退出码 1
```

代码中复用：

```js
import {runScenario, minimizeFailure, basicActions} from './harness/random-ops.mjs';

const result = await runScenario({seed: 7, steps: 50, actions, setup});
if (!result.ok) {
  const minimal = await minimizeFailure(result.events, actions, {setup});
}
```

约束：

- 动作池中的每个动作以 `(context, roll)` 为参数，`roll ∈ [0, 1)` 由种子派生并记录在事件里，回放与最小化只依赖事件序列（`opIndex` + `roll`）。
- 夹具只读/只写临时目录；不得触碰真实 `~/.config/magpie-cursor-bridge` 或用户配置。
- `basicActions()` 覆盖设置、时间线、连接文件；`explorationActions()` 另外覆盖真实 supervisor / 控制台 / 执行服务 / 只读根 / 损坏配置；预期内的拒绝（越界值、只读写入、畸形 JSON、未连接时按 Run 导出 502）作为结果记录，抛错才是发现。

## 探索记录模板（每轮探索填一次；首轮已写入 `docs/exploration-2026-12-26.md`）

```text
探索轮次：YYYY-MM-DD / 插件版本 0.3.x / 引擎 0.2.x
覆盖场景：
新发现问题（每个附最小复现；必要时单独开单并回挂 #62）：
已修复并加入自动化：
盲区（本轮未覆盖及原因）：
```

夜间跨层场景位于 `test/nightly/`（入口 `node test/nightly/run-all.mjs --out=reports/nightly`，单个场景加 `--only=<id>`），使用 `connect-client.mjs` + `engine-runtime.mjs` + `mock-gateway.mjs` 驱动真实引擎；报告生成与脱敏在 `test/nightly/report.mjs`；批次 4 新增 `baseline.mjs`（分位数汇总、平台基线文件与对比）、`disk-load.mjs`（固定磁盘负载）、`scenarios/performance-baseline.mjs` 与 `scenarios/disk-baseline.mjs`；批次 5 新增 `scenarios/install-journey.mjs`（F1）、`scenarios/boundary.mjs`（F3）、`scenarios/accumulation.mjs`（F4）并把 `scenarios/random-ops.mjs` 升级为 12 种子 × 40 步探索动作池，探索记录见 [`docs/exploration-2026-12-26.md`](../../docs/exploration-2026-12-26.md)。

完整矩阵、基线与批次计划见 [`docs/test-blueprint.md`](../../docs/test-blueprint.md)。
