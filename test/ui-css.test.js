import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// ui.js 用 className / dataset 生成节点：样式表里的选择器一旦被删或改名，
// 对应节点会静默失去样式（功能还在，界面坏掉），所以把两条约束固化成测试：
//   1. 基线选择器零删除——确实要删时，同步更新 test/fixtures/ui-css-selectors.json，
//      让删除变成一次显式决定，而不是顺手重排样式时的意外。
//   2. ui.js / ui.html 用到的类名都必须有规则——新增节点忘了写样式时立刻报错。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(root, 'control/ui.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const baseline = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/ui-css-selectors.json'), 'utf8'));

// 有意不给样式的类名：
//   action-col / drag-col / show-col —— 模型表格的列钩子，列宽由 nth-child 规则控制
//   chat-msg-assistant —— 语义钩子；助手消息刻意保持纯文本，与用户气泡区分
const STRUCTURAL_ONLY = new Set(['action-col', 'drag-col', 'show-col', 'chat-msg-assistant']);

const hasRule = (name) => new RegExp(`\\.${name.replace(/-/g, '\\-')}(?![a-zA-Z0-9_-])`).test(css);

// className 右侧可能是模板字符串：静态片段与 ${...} 里的引号字符串都要算进去
function classTokens(expression) {
  const out = [];
  for (const group of expression.matchAll(/\$\{([^}]*)\}/g)) {
    for (const quoted of group[1].matchAll(/'([^']*)'|"([^"]*)"/g)) out.push(quoted[1] ?? quoted[2]);
  }
  for (const segment of expression.replace(/\$\{[^}]*\}/g, ' ').matchAll(/['`]([^'`]*)['`]/g)) out.push(segment[1]);
  return out;
}

test('stylesheet keeps every baseline selector', () => {
  const missing = baseline.filter((selector) => !css.includes(selector));
  assert.deepEqual(missing, [], `ui.css 缺少基线选择器：${missing.join(' | ')}`);
});

test('every class used by the console markup has a rule', () => {
  const script = fs.readFileSync(path.join(root, 'control/ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'control/ui.html'), 'utf8');
  const used = new Set();
  const collect = (text) => {
    for (const token of text.split(/\s+/)) if (/^[a-z][a-z0-9-]*$/.test(token)) used.add(token);
  };
  for (const match of script.matchAll(/\.className\s*=\s*([^;]+);/g)) classTokens(match[1]).forEach(collect);
  for (const match of script.matchAll(/classList\.(?:add|remove|toggle)\('([^']+)'\)/g)) collect(match[1]);
  for (const match of html.matchAll(/class="([^"]+)"/g)) collect(match[1]);

  const unstyled = [...used].filter((name) => !STRUCTURAL_ONLY.has(name) && !hasRule(name)).sort();
  assert.deepEqual(unstyled, [], `这些类名在 ui.js / ui.html 里被使用，但 ui.css 没有对应规则：${unstyled.join(' ')}`);
});
