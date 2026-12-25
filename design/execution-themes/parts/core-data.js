/* ==========================================================================
 * 数据层：图标（复用项目 svgIcon 路径）、真实文案、参数选项、演示会话与轨迹数据
 * 本文件与 core-app.js 在同一 IIFE 中执行；主题模板通过 ctx 访问所有辅助方法。
 * ========================================================================== */
const BRAND_TITLE = '远程控制';
const BRAND_SUB = 'Grok Build（Cursor）· Magpie Bridge';
const BETA_NOTE = 'Beta 测试版：本期仅实现局域网远程控制，用于测试；公网远程控制将在后续版本实现。';
const BETA_NOTE_2 = '读取 bridge.db；输入、停止与问答经由本机 Cursor Agent Host。';
const BETA_NOTE_3 = '页面含本机执行内容（命令、路径、输出），请勿外传。';

const ICONS = {
  terminal: '<path d="M2.5 4.5l4 3.5-4 3.5M8.2 11.5h5"/>',
  search: '<circle cx="7" cy="7" r="4"/><path d="M10 10l3.5 3.5"/>',
  sparkle: '<path d="M8 1.8l1.6 4.1 4.1 1.6-4.1 1.6L8 13.2l-1.6-4.1L2.3 7.5l4.1-1.6z" fill="currentColor" stroke="none"/>',
  globe: '<circle cx="8" cy="8" r="5.2"/><path d="M2.8 8h10.4M8 2.8c1.7 1.5 2.6 3.3 2.6 5.2s-.9 3.7-2.6 5.2M8 2.8C6.3 4.3 5.4 6.1 5.4 8s.9 3.7 2.6 5.2"/>',
  question: '<circle cx="8" cy="8" r="5.2"/><path d="M6.2 6.3a1.9 1.9 0 1 1 2.7 1.7c-.6.3-.9.8-.9 1.4"/><circle cx="8" cy="11.4" r=".5" fill="currentColor" stroke="none"/>',
  chevron: '<path d="M6 3.5L10.5 8 6 12.5"/>',
  'chevron-down': '<path d="M4 6l4 4 4-4"/>',
  'chevron-up': '<path d="M4 10l4-4 4 4"/>',
  file: '<path d="M4 2.2h5l3 3v8.6H4z"/><path d="M9 2.2v3h3"/>',
  list: '<path d="M2.8 4.2l.9.9 1.6-1.8M2.8 8.2l.9.9 1.6-1.8M2.8 12.2l.9.9 1.6-1.8M8 4.3h5.2M8 8.3h5.2M8 12.3h5.2"/>',
  flag: '<path d="M3.6 2.4v11.4M3.6 3.2h7.2l-1.6 2.6 1.6 2.6H3.6"/>',
  clock: '<circle cx="8" cy="8" r="5.2"/><path d="M8 4.8V8l2.2 1.4"/>',
  database: '<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/>',
  monitor: '<rect x="2.2" y="3" width="11.6" height="8" rx="1.5"/><path d="M5.5 13.5h5M8 11v2.5"/>',
  wrench: '<path d="M10.4 2.4a3.1 3.1 0 0 0-3.9 3.9L2.9 9.9a1.5 1.5 0 0 0 2.1 2.1l3.6-3.6a3.1 3.1 0 0 0 3.9-3.9L10.7 6.3 9.7 5.3z"/>',
  folder: '<path d="M2.2 4.4c0-.7.5-1.2 1.2-1.2h2.8l1.3 1.5h5.1c.7 0 1.2.5 1.2 1.2v5.7c0 .7-.5 1.2-1.2 1.2H3.4c-.7 0-1.2-.5-1.2-1.2z"/>',
  menu: '<path d="M2.5 4h11M2.5 8h11M2.5 12h11"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  expand: '<path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9"/>',
  pin: '<path d="M9.6 2.2l4.2 4.2-1.9 1.9-1.2-1.2-2.4 2.4.3 2.1-1 1-2-2-2.4 2.4-.9-.9 2.4-2.4-2-2 1-1 2.1.3 2.4-2.4-1.2-1.2z"/>',
  grip: '<circle cx="6" cy="4" r=".8" fill="currentColor" stroke="none"/><circle cx="10" cy="4" r=".8" fill="currentColor" stroke="none"/><circle cx="6" cy="8" r=".8" fill="currentColor" stroke="none"/><circle cx="10" cy="8" r=".8" fill="currentColor" stroke="none"/><circle cx="6" cy="12" r=".8" fill="currentColor" stroke="none"/><circle cx="10" cy="12" r=".8" fill="currentColor" stroke="none"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  more: '<circle cx="3.5" cy="8" r=".9" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r=".9" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r=".9" fill="currentColor" stroke="none"/>',
  layers: '<path d="M8 2.5l5.5 3L8 8.5 2.5 5.5zM2.5 8L8 11l5.5-3M2.5 10.5L8 13.5l5.5-3"/>',
  moon: '<path d="M13 9.6A5.3 5.3 0 0 1 6.4 3a5.3 5.3 0 1 0 6.6 6.6z"/>',
  sun: '<circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/>',
  trash: '<path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2h5.8l.6-8.2M6.8 7v3.6M9.2 7v3.6"/>',
  back: '<path d="M10.5 3L5.5 8l5 5"/>',
  up: '<path d="M8 12.8V3.2M4.2 6.8L8 3l3.8 3.8"/>',
  down: '<path d="M8 3.2v9.6M4.2 9.2L8 13l3.8-3.8"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1.4" fill="currentColor" stroke="none"/>',
  check: '<path d="M3.4 8.2l2.8 2.8 6.4-6.4"/>',
  'arrow-right': '<path d="M2.8 8h10.2M9.2 4.2L13 8l-3.8 3.8"/>',
  sliders: '<path d="M2.5 5h11M2.5 11h11"/><circle cx="6" cy="5" r="1.6" fill="currentColor" stroke="none"/><circle cx="10.2" cy="11" r="1.6" fill="currentColor" stroke="none"/>',
  code: '<path d="M5.4 4.5L2.2 8l3.2 3.5M10.6 4.5L13.8 8l-3.2 3.5"/>',
  link: '<path d="M6.5 9.5l3-3M5 11l-1 1a2.1 2.1 0 0 1-3-3l2-2a2.1 2.1 0 0 1 3 0M11 5l1-1a2.1 2.1 0 0 1 3 3l-2 2a2.1 2.1 0 0 1-3 0" transform="translate(0.5 -0.5) scale(0.92)"/>',
  info: '<circle cx="8" cy="8" r="5.2"/><path d="M8 7.2v3.6"/><circle cx="8" cy="5" r=".6" fill="currentColor" stroke="none"/>',
  panel: '<rect x="2" y="2.8" width="12" height="10.4" rx="1.6"/><path d="M10 2.8v10.4"/>',
  refresh: '<path d="M13 8A5 5 0 1 1 11.7 4.3M13 2.4v3.2H9.8"/>',
  bell: '<path d="M4 10.5V7a4 4 0 0 1 8 0v3.5l1 1.5H3zM6.6 12.6a1.5 1.5 0 0 0 2.8 0"/>'
};

function icon(name, size = 16, cls = '') {
  const body = ICONS[name] || ICONS.file;
  return `<svg class="ic ${cls}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const MODES = [
  {id: 'agent', label: 'Agent', hint: '默认执行：读写文件、运行命令'},
  {id: 'plan', label: 'Plan', hint: '只读规划：先调研并给出计划'},
  {id: 'debug', label: 'Debug', hint: '调试：结合运行轨迹系统排查问题'},
  {id: 'multitask', label: 'Multitask', hint: '多任务：并行运行并协调多个任务'},
  {id: 'ask', label: 'Ask', hint: '只读问答：解释代码与方案'}
];
const MODELS = [
  {id: 'grok-4', label: 'grok-4'},
  {id: 'grok-4-fast', label: 'grok-4-fast'},
  {id: 'grok-code-fast-1', label: 'grok-code-fast-1'}
];
const PARAM_OPTIONS = {
  mode: MODES.map((m) => ({value: m.id, label: m.label, hint: m.hint})),
  model: MODELS.map((m) => ({value: m.id, label: m.label})),
  context: [{value: '200K', label: '200K'}, {value: '1M', label: '1M'}],
  effort: [
    {value: 'low', label: 'Low'},
    {value: 'medium', label: 'Medium'},
    {value: 'high', label: 'High'},
    {value: 'xhigh', label: 'Extra High'},
    {value: 'max', label: 'Max'}
  ],
  fast: [{value: 'off', label: '关闭'}, {value: 'on', label: '开启'}]
};
const PARAM_META = {
  mode: {label: '模式', icon: 'layers'},
  model: {label: '模型', icon: 'sparkle'},
  context: {label: '上下文', icon: 'database'},
  effort: {label: '推理', icon: 'sliders'},
  fast: {label: 'Fast', icon: 'flag'}
};

const WORKSPACES = [
  {label: 'magpie-agent-cursor-bridge-enhanced', path: '~/Code/tools/magpie-agent-cursor-bridge-enhanced'},
  {label: 'cursor-byok-enhanced', path: '~/Code/engine/cursor-byok-enhanced'},
  {label: 'orca', path: '~/Code/tools/orca'}
];

const FILES = [
  {path: 'control/execution.css', name: 'execution.css', dir: 'control/', ext: 'css'},
  {path: 'control/execution.html', name: 'execution.html', dir: 'control/', ext: 'html'},
  {path: 'control/execution-ui.js', name: 'execution-ui.js', dir: 'control/', ext: 'js'},
  {path: 'control/execution-server.js', name: 'execution-server.js', dir: 'control/', ext: 'js'},
  {path: 'test/execution.test.js', name: 'execution.test.js', dir: 'test/', ext: 'js'},
  {path: 'docs/console.md', name: 'console.md', dir: 'docs/', ext: 'md'},
  {path: 'control', name: 'control/', dir: '', ext: 'folder'}
];

const SLASH_ITEMS = [
  {kind: 'mode', value: 'agent', label: 'Agent', hint: '切换运行模式 · 默认执行：读写文件、运行命令'},
  {kind: 'mode', value: 'plan', label: 'Plan', hint: '切换运行模式 · 只读规划：先调研并给出计划'},
  {kind: 'mode', value: 'ask', label: 'Ask', hint: '切换运行模式 · 只读问答：解释代码与方案'},
  {kind: 'cmd', value: '/compact', label: '/compact', hint: '技能 · 压缩当前会话上下文，保留关键结论'},
  {kind: 'cmd', value: '/review', label: '/review', hint: '技能 · 审查当前改动并给出风险清单'},
  {kind: 'cmd', value: '/explain', label: '/explain', hint: '命令 · 解释文件或代码的实现逻辑'},
  {kind: 'cmd', value: '/clear', label: '/clear', hint: '命令 · 清理上下文，开启新话题'}
];

const DIFF_CSS = [
  {t: ' ', n: '913', s: '@media (max-width: 860px) {'},
  {t: '-', n: '914', s: '  .cx-card > summary { flex-wrap: wrap; min-height: 42px; }'},
  {t: '-', n: '915', s: '  .cx-card-sub { order: 5; flex-basis: 100%; margin-left: 30px; }'},
  {t: '-', n: '916', s: '  .cx-session-pin, .cx-session-delete { width: 28px; height: 28px; }'},
  {t: '+', n: '914', s: '  /* 卡片化契约：主标题单行 + 元信息独立行 + 状态胶囊固定右侧 */'},
  {t: '+', n: '915', s: '  .cx-card > summary { display: grid; grid-template-columns: auto 1fr auto; align-items: center; min-height: 52px; }'},
  {t: '+', n: '916', s: '  .cx-card-sub { grid-column: 2; margin-left: 0; font-size: 12px; }'},
  {t: '+', n: '917', s: '  .cx-session-row { min-height: 60px; position: relative; }'},
  {t: '+', n: '918', s: '  .cx-swipe-actions { position: absolute; right: 0; top: 0; bottom: 0; }'},
  {t: '+', n: '919', s: '  .cx-composer-safe { padding-bottom: calc(10px + env(safe-area-inset-bottom)); }'},
  {t: '-', n: '917', s: '  .cx-stream { padding-bottom: calc(60dvh + 148px); }'},
  {t: '+', n: '920', s: '  /* 底部留白改由实测 composer 高度写入 CSS 变量，杜绝大面积空档 */'},
  {t: ' ', n: '920', s: '}'},
  {t: ' ', n: '921', s: ''}
];

const CODE_CSS_LINES = [
  '.cx-card {',
  '  background: var(--cx-card);',
  '  border: 1px solid var(--cx-line);',
  '  border-radius: 14px;',
  '  overflow: hidden;',
  '}',
  '.cx-card > summary {',
  '  display: flex;',
  '  align-items: center;',
  '  gap: 8px;',
  '  min-height: 44px;',
  '  padding: 10px 12px;',
  '  cursor: pointer;',
  '  list-style: none;',
  '}',
  '.cx-card[data-state="pending"] {',
  '  border-color: var(--cx-accent-line);',
  '}',
  '.cx-card-meta {',
  '  margin-left: auto;',
  '  font-size: 11.5px;',
  '  color: var(--cx-muted);',
  '}'
];

const CODE_UI_JS = [
  'function renderShellCall(round, call, openKeys) {',
  '  const key = callKey(round, call);',
  '  const args = fieldsOf(call);',
  '  const command = args.command.text;',
  '  const pending = callIsPending(call);',
  '  const details = makeFold("cx-card cx-shell", key, {',
  '    open: openKeys.has(key) || (firstTime && pending)',
  '  });',
  '  details.dataset.state = pending ? "pending" : "done";',
  '  return details;',
  '}'
];

const MD_SAMPLE = [
  '## 远程控制（独立页入口与配置）',
  '',
  '远程控制页由独立服务 `control/execution-server.js` 提供，默认监听局域网地址，**不在控制台内渲染**。',
  '',
  '- 侧栏项目管理：支持项目组、项目钉住、拖动排序与「加载更多」。',
  '- 回答提问：`AskQuestion` 等待回答时，通过 `WatchSessionInteractions` 获取待处理交互。',
  '- 文件预览：`Read`、`Write` 与 `StrReplace` 卡片支持 Markdown 预览、源码与变更对比。',
  '',
  '详细实现参见 control/execution-ui.js 与 control/execution.css。'
].join('\n');

const ASK_QUESTIONS = [
  {
    id: 'q1',
    prompt: '移动端会话列表中，「钉住」与「删除」希望怎样触发？',
    options: [
      {id: 'swipe', label: '左滑会话卡露出操作按钮', desc: '列表最干净，标题显示空间最大'},
      {id: 'menu', label: '收进右侧「⋯」更多菜单', desc: '发现成本低，点击两次完成操作'},
      {id: 'both', label: '两者同时支持（推荐）', desc: '左滑快捷操作，⋯ 菜单保底可发现'}
    ],
    allowMultiple: false
  },
  {
    id: 'q2',
    prompt: '手机详情页优先收进底部弹层（Bottom Sheet）的内容有哪些？（可多选）',
    options: [
      {id: 'params', label: '模型 / 模式 / 参数设置', desc: '替代一排拥挤的下拉框'},
      {id: 'agents', label: '主 / 子代理编队切换', desc: '替代横向盲滑的胶囊条'},
      {id: 'stats', label: '上下文占用与摘要统计', desc: '收进概览面板按需查看'}
    ],
    allowMultiple: true
  }
];

function initialData() {
  return {
    groups: [
      {id: 'grp-core', name: '核心项目'},
      {id: 'grp-tools', name: '工具链'}
    ],
    projects: [
      {id: 'p-bridge', name: 'magpie-agent-cursor-bridge-enhanced', short: 'magpie-bridge', path: '~/Code/tools/magpie-agent-cursor-bridge-enhanced', groupId: 'grp-core', pinned: true, collapsed: false},
      {id: 'p-engine', name: 'cursor-byok-enhanced', short: 'cursor-byok', path: '~/Code/engine/cursor-byok-enhanced', groupId: 'grp-core', pinned: false, collapsed: false},
      {id: 'p-orca', name: 'orca', short: 'orca', path: '~/Code/tools/orca', groupId: 'grp-tools', pinned: false, collapsed: true}
    ],
    sessions: [
      {id: 's-main', projectId: 'p-bridge', title: '远程控制卡片化改版', status: 'running', running: true, statusLabel: '运行中', rel: '刚刚', pinned: true, subagents: ['sub-2', 'sub-1', 'sub-3']},
      {id: 's-wait', projectId: 'p-bridge', title: '控制台模型预设回退策略', status: 'waiting', running: false, statusLabel: '待回答', rel: '3 分钟前', pinned: false},
      {id: 's-blob', projectId: 'p-bridge', title: 'Issue #61 缺失 Blob 引用边修复', status: 'completed', running: false, statusLabel: '已完成', rel: '2 小时前', pinned: false},
      {id: 's-diff', projectId: 'p-bridge', title: 'Write 行级 diff 渲染缓存', status: 'completed', running: false, statusLabel: '已完成', rel: '5 小时前', pinned: false},
      {id: 's-engine-1', projectId: 'p-engine', title: '引擎 ring 替换体积优化', status: 'running', running: true, statusLabel: '运行中', rel: '1 分钟前', pinned: false},
      {id: 's-engine-2', projectId: 'p-engine', title: 'Blob 下载并发与重试限制', status: 'completed', running: false, statusLabel: '已完成', rel: '4 小时前', pinned: false},
      {id: 's-orca-1', projectId: 'p-orca', title: '终端分屏快捷键冲突排查', status: 'completed', running: false, statusLabel: '已完成', rel: '昨天', pinned: false}
    ],
    subagents: {
      'sub-1': {id: 'sub-1', parentId: 's-main', title: '移动端样式断点调研', status: 'completed', running: false, statusLabel: '已完成', rel: '刚刚', duration: '48s',
        prompt: '探索 control/execution.css 中所有 @media 断点与底部留白规则，汇总移动端布局冲突点。',
        result: '已定位 6 处移动端冲突：底部面板叠加预留 60dvh + 312px、卡片 summary 强制换行、钉住/删除按钮仅 28px 等。'},
      'sub-2': {id: 'sub-2', parentId: 's-main', title: '底部弹层交互实现', status: 'running', running: true, statusLabel: '运行中', rel: '刚刚', duration: '1m 12s',
        prompt: '实现移动端通用 Bottom Sheet 容器（顶部抓手、Esc 关闭、内容区独立滚动、底部固定操作按钮），供提问面板与设置复用。',
        result: ''},
      'sub-3': {id: 'sub-3', parentId: 's-main', title: '触控目标尺寸审查', status: 'completed', running: false, statusLabel: '已完成', rel: '2 分钟前', duration: '36s',
        prompt: '检查会话列表与工具卡中所有按钮的触控区域是否满足 44×44px。',
        result: '共检查 47 个交互节点，发现 11 处图标按钮热区在 26–32px 之间，已整理替换方案。'}
    }
  };
}

function findProject(data, projectId) {
  return data.projects.find((p) => p.id === projectId) || data.projects[0];
}

function findSession(data, id) {
  if (data.subagents[id]) return data.subagents[id];
  return data.sessions.find((s) => s.id === id) || data.sessions[0];
}

function dotState(item) {
  if (!item) return 'idle';
  if (item.running || item.status === 'running') return 'running';
  if (item.status === 'waiting') return 'waiting';
  if (item.status === 'failed' || item.status === 'error') return 'error';
  if (item.status === 'cancelled') return 'error';
  return 'done';
}

function extBadge(path) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(path || ''));
  const ext = m ? m[1].toLowerCase() : 'file';
  const map = {js: 'JS', ts: 'TS', css: 'CSS', html: 'HTML', md: 'MD', json: 'JSON', py: 'PY', terminal: 'TERM'};
  return {ext, label: map[ext] || ext.toUpperCase()};
}
