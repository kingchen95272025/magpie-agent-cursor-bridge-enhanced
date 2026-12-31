#!/bin/sh
# 从 control/ 同步真实前端到 demo/（保留 demo/ 下的演示脚本）
set -e
cd "$(dirname "$0")/.."
cp control/execution.css demo/execution.css
cp control/execution-ui.js demo/execution-ui.js
cp control/pwa/icon-192.png control/pwa/icon-512.png control/pwa/icon-maskable-512.png demo/pwa/
python3 - <<'PY'
src = open('control/execution.html', encoding='utf-8').read()
out = src.replace('href="/manifest.webmanifest"', 'href="manifest.webmanifest"')
out = out.replace('href="/pwa/icon-192.png"', 'href="pwa/icon-192.png"')
out = out.replace('src="/pwa/icon-192.png"', 'src="pwa/icon-192.png"')
out = out.replace('<script src="execution-ui.js"></script>',
  '<script src="demo/data.js"></script>\n<script src="demo/conversations.js"></script>\n<script src="demo/mock.js"></script>\n<script src="execution-ui.js"></script>\n<script src="demo/bar.js"></script>')
out = out.replace('<title>远程控制 · Grok Build（Cursor）· Magpie Bridge</title>',
  '<title>远程控制 · 在线演示 · Grok Build（Cursor）· Magpie Bridge</title>')
demo_meta = '''<meta name="description" content="Grok Build（Cursor）· Magpie Bridge 远程控制在线演示：真实界面 + 虚构演示数据，无需安装即可体验运行中会话、AskQuestion、工具授权、消息队列、工作区源代码控制、历史会话与语音。">
<link rel="canonical" href="https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/app.html">
<meta name="robots" content="index, follow">
<meta property="og:type" content="website">
<meta property="og:title" content="远程控制 · 在线演示 · Grok Build（Cursor）· Magpie Bridge">
<meta property="og:description" content="无需安装即可体验 Grok Build（Cursor）· Magpie Bridge 的手机远程控制：真实界面 + 虚构演示数据。">
<meta property="og:url" content="https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/app.html">
<link rel="manifest" href="manifest.webmanifest">'''
out = out.replace('<link rel="manifest" href="manifest.webmanifest">', demo_meta)
open('demo/app.html', 'w', encoding='utf-8').write(out)
print('demo/app.html regenerated')
PY
