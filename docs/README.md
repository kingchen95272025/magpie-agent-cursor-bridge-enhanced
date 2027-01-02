# 文档中心

> [README](../README.md) 是主入口，包含项目速览、快速上手、手机远程控制、工作原理、开发摘要与文档导航；本目录收录详细文档与历史记录。

## 按目标查找

| 我想… | 文档 |
|---|---|
| 第一次安装与使用（含截图） | [插件使用教程](plugin-usage.md)、[README 快速上手](../README.md#三快速上手) |
| 安装、初始化与 Windows / Linux 平台差异 | [安装与平台差异](install.md) |
| 了解控制台各项功能 | [控制台说明](console.md) |
| 使用远程控制（连接密钥、公网隧道、手机访问、排障） | [远程控制使用说明](remote-control.md) |
| **在线体验远程控制**（真实界面 + 虚构演示数据） | [远程控制 · 在线演示](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/)（源码：[demo/](../demo/)） |
| 查看远程控制（公网访问、连接密钥、隧道）实现技术方案 | [远程控制实现技术方案](remote-control-design.md) |
| 查看远程控制页语音能力（Voice Input / Voice Chat）调研与方案 | [远程控制页语音能力方案](remote-voice-design.md) |
| 了解 Bot 模式的设计理念、原理与机制（对外介绍） | [Bot 模式介绍](bot-mode/bot-mode-introduction.md) |
| 查看 Bot 模式完整使用指南（含演示截图） | [Bot 模式使用指南](bot-mode/bot-mode-usage-guide.md) |
| 查看 Orca bot 与 Cursor 语音通话的功能对照与复刻可行性方案 | [Orca bot 与语音通话调研](bot-mode/orca-bot-vs-remote-voice.md) |
| 查看 Bot 层与现有远程控制前端深度兼容的总体设计 | [Bot 层前端深度兼容总体设计](bot-mode/bot-layer-frontend-integration-design.md) |
| 查看 Bot 模式端到端全流程打通详细设计（三项目：桥接 / 引擎 / App） | [Bot 模式端到端详细设计](bot-mode/bot-mode-e2e-design.md) |
| 查看 Bot 模式设计方案的多子代理复核结论与修订记录（2027-01-01） | [Bot 模式复核与修订记录](bot-mode/bot-mode-review-2027-01-01.md) |
| 查看 Bot 记忆与上下文详细设计（Orca 分层记忆、两层注入、历史/撤销、tidy-up 二期） | [Bot 记忆与上下文详细设计](bot-mode/bot-memory-context-design.md) |
| 查看 Bot 模式 M1 真机端到端测试报告（真实 daemon/模型、Web 浏览器、Android 模拟器） | [M1 真机测试报告](bot-mode/m1-live-e2e-report.md) |
| 查看 Bot 模式 M3 前端（Bot 入口/设置页）实施与真实环境真机验收报告 | [M3 前端真机验收报告](bot-mode/m3-bot-ui-e2e-report.md) |
| 查看 Bot 模式 M2 自动化与通知（含 App 4 类 Bot 通知）实施与隔离/真实环境真机验收报告 | [M2 自动化与通知真机验收报告](bot-mode/m2-bot-automation-notify-e2e-report.md) |
| 查看 Bot 模式 M4 事件与渠道 + M3 剩余界面（待办页/向导/渠道/hooks 等）实施与双环境验收报告 | [M4 事件与 M3 剩余界面真机验收报告](bot-mode/m4-events-m3-ui-e2e-report.md) |
| 查看 Bot 模式 M6 记忆二期（tidy-up 整理/候选记忆/记忆页二期 UI）实施与双环境真机验收报告 | [M6 记忆二期真机验收报告](bot-mode/m6-memory-phase2-e2e-report.md) |
| 查看 Bot 模式遗留优化批次（ignored 去重、history total、页内提醒 turnId、App 冷启动/自动刷新/整行点击）实施与双端真机验收报告 | [遗留优化批次真机验收报告](bot-mode/opt-backlog-improvements-2027-01-02.md) |
| 查看远程控制端全面样式/交互复核与 UI 迭代（首页数量/侧栏折叠/语音输入全框覆盖/新建会话专注态）报告 | [远程控制端 UI 复核报告](bot-mode/remote-control-ui-review-2027-01-02.md) |
| 查看 Bot 默认工作目录与 Git 初始化、Bot 文档迁移与新增文档说明 | [工作目录与文档迁移报告](bot-mode/workspace-git-docs-2027-01-02.md) |
| 查看 Orca bot 记忆与上下文机制的实机调研（Orca 1.4.271） | [Orca bot 记忆与上下文调研](bot-mode/orca-bot-memory-context.md) |
| 查看消息提醒（系统通知）重设计方案（App 端任务完成 / 审批 / 问答通知） | [消息提醒重设计方案](notifications-design.md) |
| 查看实况通知（Android Live Updates）调研与实施方案（0.3.85 / App 0.2.5） | [实况通知调研与方案](live-notifications-design.md) |
| 了解三个项目的关系（桥接层 / 引擎层 / App 端） | [三个项目关系说明](project-layers.md) |
| 下载 / 开发 Android App（Cursor Bridge） | [cursor-bridge-app](https://github.com/kingchen95272025/cursor-bridge-app)（[Releases](https://github.com/kingchen95272025/cursor-bridge-app/releases)、[设计文档](https://github.com/kingchen95272025/cursor-bridge-app/blob/main/docs/design.md)） |
| 接管 Cursor CLI / Grok CLI、Agents Window、Remote-SSH | [客户端与平台接入](integrations.md) |
| 理解协议细节、模型目录与数据安全 | [工作原理详解](architecture.md) |
| 排查问题 | [常见问题与排障](faq.md) |
| 查某个版本有哪些能力 | [当前能力清单](capabilities.md) |
| 理解协议原理与上游差异 | [与原版的升级点](upgrade-from-upstream.md) |
| 参与开发、构建、发布与调试 | [开发指南](development.md) |
| 查看测试蓝图与发版回归计划（issue #62） | [测试蓝图](test-blueprint.md) |
| 查看调研与历史报告 | [cursor-agent 接管调研](cursor-agent-takeover.md)、[复核报告（2026-12-03）](review-2026-12-03.md) |
| 查看版本变更 | [CHANGELOG](../CHANGELOG.md) |
| 查阅推广短文（外链 / GEO 引用用文案） | [中文推广文案](promo-article.md) · [English promo copy](promo-article-en.md) |
| 让 AI 搜索 / 大模型正确理解与引用本项目（GEO） | [GEO 说明与维护](geo.md) · 官网 [llms.txt](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms.txt) / [llms-full.txt](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms-full.txt) · [中文 FAQ](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/#faq) / [English page](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/en.html) · [English README](../README.en.md) |
