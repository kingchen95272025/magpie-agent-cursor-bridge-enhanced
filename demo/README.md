# 远程控制 · 在线演示（静态 Demo）

> 部署地址：<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/>

这套静态演示把**真实远程控制页**（`control/execution.html` + `execution.css` + `execution-ui.js`）原样复用，只在浏览器里用 Mock 请求层（`demo/mock.js`）替换后端：所有 `/api/execution/*` 请求都由演示数据世界应答，**不连接任何服务器、全部为虚构演示数据**。

## 目录结构

| 文件 | 说明 |
|---|---|
| `index.html` | 官网式首页：项目介绍（参考 README）、工作原理、核心能力、搭配 Magpie 配置步骤、远程控制亮点、Android App（Cursor Bridge）介绍与下载、截图预览、场景直达与凭据提示（移动端优先） |
| `app.html` | 真实 `control/execution.html` 的拷贝（资源相对路径 + 注入 `demo/*` 脚本） |
| `execution.css` / `execution-ui.js` | 真实前端代码的原样拷贝（`control/sync-from-control.sh` 可同步） |
| `demo/data.js` | 演示世界骨架：项目、工作区文件、Git、模型选项、设置 |
| `demo/conversations.js` | 全部业务场景的会话时间线（trace） |
| `demo/mock.js` | Mock 请求层：fetch/SSE 拦截 + 认证 + 状态机 + 全部接口 |
| `demo/bar.js` / `demo/demo.css` | 顶部「在线演示」控制条（场景切换 / 登录页 / 重置）与登录凭据提示 |
| `assets/` | 演示首页素材：架构图、控制台截图、远程控制演示截图与 App 真机截图（`shot-app-page.png`） |

## 功能覆盖（100%）

- **场景入口**（顶部控制条可随时切换）：运行中 · 实时执行 / 等待提问 AskQuestion / 等待授权 / 消息队列与待办 / 子代理会话 / 已完成子代理树 / 图片消息 / 失败会话 / 工作区源代码控制 / 文件树与预览 / 历史会话 / 长会话加载更早 / MySQL 报表 / 语音记录 / 首页新建会话 / 登录页
- **可交互状态机**：发送消息后模拟一轮 Agent 执行（思考 → 读文件 → 检索 → 终端 → 回复逐步出现）、停止、AskQuestion 作答、工具授权允许 / 拒绝、消息队列编辑 / 立即发送 / 重排 / 删除、新建会话、重命名、删除、fork、Git 暂存 / 提交 / 推送 / 分支切换、设置（主题 / 密度 / 字号 / 缩放 / 语音按钮 / 首页快捷入口）、登录遮罩三种模式 + 恢复码
- **演示凭据**：连接密钥 `nebula-demo-key-2026`（双因素设备）、动态密码任意 6 位数字、恢复码 `DEMO-2026`；登录页有一键填入按钮

## 本地预览

```bash
python3 -m http.server 8765 --directory demo
# 打开 http://127.0.0.1:8765/
```

## 同步真实前端

真实前端更新后运行：

```bash
bash demo/sync-from-control.sh
```

脚本会重新拷贝 `control/execution.css`、`control/execution-ui.js`、`control/pwa/*`，并从 `control/execution.html` 重新生成 `app.html`（相对化资源路径 + 注入演示脚本）。
