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
open('demo/app.html', 'w', encoding='utf-8').write(out)
print('demo/app.html regenerated')
PY
