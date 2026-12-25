/* ==========================================================================
 * 状态与动作层：初始状态、场景预设、菜单/命令浮层 HTML、所有 data-action 分发
 * ========================================================================== */

function closeTransient(s) {
  s.paramPop = null;
  s.settingsOpen = false;
  s.usageOpen = false;
  s.openMenu = null;
  s.groupModal = false;
  s.confirmId = null;
  s.ctxMenu = null;
  s.nsFullscreen = false;
  s.fullscreenInput = false;
  s.agentsOpen = false;
}

function makeState(init = {}) {
  const s = {
    theme: init.theme === 'dark' ? 'dark' : 'light',
    device: init.device || 'desktop',
    scene: init.scene || 'running',
    pane: 'detail',
    currentConvId: 's-main',
    sidebarOpen: true,
    rightPanelOpen: true,
    followActive: true,
    allCollapsed: false,
    statusFilter: 'all',
    search: '',
    folds: defaultFolds(),
    summaryExpanded: false,
    params: {mode: 'agent', model: 'grok-4', context: '1M', effort: 'high', fast: 'off'},
    paramPop: null,
    settingsOpen: false,
    usageOpen: false,
    composerCollapsed: false,
    draft: '',
    openMenu: null,
    focusComposer: false,
    cursorPos: null,
    queue: [{id: 'q1', text: '补充：桌面端保留侧栏宽度拖动，双击恢复默认宽度。'}],
    queueOpen: false,
    runStopped: false,
    askVisible: false,
    askMin: false,
    askSubmitted: false,
    askDraft: {sel: {q1: ['both'], q2: ['params', 'agents']}, text: {q1: '', q2: ''}, error: ''},
    hasAsk: false,
    newSessionOpen: false,
    ns: {workspace: WORKSPACES[0].path, model: 'grok-4', context: '1M', effort: 'high', fast: 'off', mode: 'agent', prompt: '', wsMenu: false},
    nsFullscreen: false,
    groupModal: false,
    groupName: '',
    groupPicked: {},
    confirmId: null,
    ctxMenu: null,
    banner: null,
    liveState: '',
    emptyState: '',
    groupMode: 'create',
    customFlow: null,
    agentsOpen: false,
    viewer: null,
    fullscreenInput: false,
    sentMessages: [],
    toast: '',
    jumpAfterRender: ''
  };
  applySceneTo(s, s.scene);
  return s;
}

function applySceneTo(s, scene) {
  closeTransient(s);
  s.scene = scene;
  switch (scene) {
    case 'running':
      s.pane = 'detail'; s.currentConvId = 's-main'; s.askVisible = false; s.hasAsk = false;
      s.askSubmitted = false; s.askMin = false; s.runStopped = false; s.queueOpen = false;
      s.jumpAfterRender = 'bottom';
      break;
    case 'ask':
      s.pane = 'detail'; s.currentConvId = 's-main'; s.askVisible = true; s.askMin = false;
      s.hasAsk = true; s.askSubmitted = false; s.askDraft.error = ''; s.runStopped = false;
      s.folds['ask-tl'] = false;
      s.jumpAfterRender = 'bottom';
      break;
    case 'list':
      s.pane = 'list'; s.askVisible = false; s.hasAsk = false; s.askMin = false;
      break;
    case 'new':
      s.newSessionOpen = true; s.askVisible = false;
      break;
    case 'settings':
      s.pane = 'detail'; s.settingsOpen = true;
      break;
    case 'viewer-diff':
      s.pane = 'detail';
      s.viewer = {kind: 'file', title: 'execution.css', path: 'control/execution.css', badge: 'CSS', ext: 'css', tab: 'diff', canDiff: true, canPreview: true, diff: DIFF_CSS, add: 11, del: 5, meta: 'StrReplace · +11 −5'};
      break;
    case 'viewer-md':
      s.pane = 'detail';
      s.viewer = {kind: 'file', title: 'console.md', path: 'docs/console.md', badge: 'MD', ext: 'md', tab: 'preview', meta: 'docs/ · Markdown 预览'};
      break;
    case 'viewer-term':
      s.pane = 'detail';
      s.viewer = {kind: 'terminal', title: '运行执行页样式与交互回归测试', command: 'node --test test/execution.test.js', meta: '已完成 · 3.8s'};
      break;
    default:
      break;
  }
}

function openSessionById(inst, id) {
  const s = inst.s;
  const sub = inst.data.subagents[id];
  const sess = inst.data.sessions.find((x) => x.id === id);
  if (!sub && !sess) return;
  s.currentConvId = id;
  s.pane = 'detail';
  s.sentMessages = [];
  s.runStopped = false;
  closeTransient(s);
  s.agentsOpen = false;
  const target = sub || sess;
  s.askVisible = !sub && target.status === 'waiting';
  s.hasAsk = s.askVisible;
  s.askMin = false;
  s.askSubmitted = false;
  s.askDraft.error = '';
  s.jumpAfterRender = 'bottom';
}

function openFileViewerByAction(s, el) {
  const kind = el.dataset.kind || 'code';
  if (kind === 'terminal') {
    s.viewer = {kind: 'terminal', title: el.dataset.title || '终端命令', command: el.dataset.command || 'node --test test/execution.test.js', meta: el.dataset.meta || '终端输出'};
    return;
  }
  const path = el.dataset.path || 'control/execution.css';
  const {ext, label} = extBadge(path);
  const parts = path.split('/');
  const name = parts.pop();
  const isMd = ext === 'md';
  const canDiff = kind === 'diff';
  let tab = 'code';
  if (kind === 'diff') tab = 'diff';
  else if (kind === 'preview' || isMd) tab = 'preview';
  s.viewer = {
    kind: 'file', title: el.dataset.title || name, path, badge: label, ext,
    tab, canDiff, canPreview: true, diff: DIFF_CSS, add: 11, del: 5,
    line: el.dataset.line || '', meta: el.dataset.meta || (canDiff ? '变更对比 · +11 −5' : '工作区文件')
  };
}

function contextMenuHtml(inst) {
  const m = inst.s.ctxMenu;
  if (!m) return '';
  const s = inst.s;
  let items = [];
  if (m.kind === 'group') {
    items = [
      {action: 'rename-group', id: m.id, icon: 'file', label: '重命名项目组'},
      {action: 'delete-group', id: m.id, icon: 'trash', label: '删除项目组（项目移出）', danger: true}
    ];
  } else if (m.kind === 'session') {
    const sess = inst.data.sessions.find((x) => x.id === m.id) || inst.data.subagents[m.id];
    if (!sess) return '';
    items = [
      {action: 'pin-session', id: sess.id, icon: 'pin', label: sess.pinned ? '取消钉住会话' : '钉住会话'},
      {action: 'copy-id', id: sess.id, icon: 'link', label: '复制会话 ID'},
      {action: 'delete-session', id: sess.id, icon: 'trash', label: '删除会话', danger: true, disabled: Boolean(sess.running)}
    ];
  } else if (m.kind === 'project-full') {
    const proj = inst.data.projects.find((p) => p.id === m.id);
    if (!proj) return '';
    items = [
      {action: 'pin-project', id: proj.id, icon: 'pin', label: proj.pinned ? '取消钉住' : '钉住到顶部'},
      {sep: true},
      {action: 'noop-move', icon: 'chevron-up', label: '上移', disabled: true},
      {action: 'move-proj-down', id: proj.id, icon: 'chevron-down', label: '下移'},
      {sep: true},
      {heading: '移动到项目组'}
    ];
    for (const g of inst.data.groups) {
      items.push({action: 'move-proj-to', id: proj.id, group: g.id, icon: 'folder', label: g.name, checked: g.id === proj.groupId});
    }
    if (proj.groupId) items.push({action: 'move-proj-to', id: proj.id, group: '', icon: 'folder', label: '移出项目组'});
    items.push({sep: true});
    items.push({action: 'new-group-for-proj', ws: proj.path, id: proj.id, icon: 'plus', label: '新建项目组…'});
  } else {
    const proj = inst.data.projects.find((p) => p.id === m.id);
    if (!proj) return '';
    items = [
      {action: 'pin-project', id: proj.id, icon: 'pin', label: proj.pinned ? '取消钉住项目' : '钉住项目'},
      {action: 'new-session-in-project', ws: proj.path, icon: 'plus', label: '在此项目新建会话'},
      {action: 'move-project-group', id: proj.id, icon: 'folder', label: proj.groupId ? '移出项目组（未分组）' : '移动到下一个项目组'}
    ];
  }
  const style = s.device === 'mobile'
    ? ''
    : `style="left:${Math.max(8, Math.round(m.x))}px;top:${Math.round(m.y)}px;"`;
  return `<div class="ctx-layer ${s.device === 'mobile' ? 'is-sheet' : ''}">
    <div class="ctx-backdrop" data-action="close-menus"></div>
    <div class="ctx-pop" ${style} role="menu">
      ${s.device === 'mobile' ? '<div class="ctx-grab"></div>' : ''}
      ${items.map((it) => {
        if (it.sep) return '<div class="ctx-sep"></div>';
        if (it.heading) return `<div class="ctx-heading">${esc(it.heading)}</div>`;
        return `<button type="button" class="ctx-item${it.danger ? ' danger' : ''}" data-action="${it.action}" ${it.id ? `data-id="${esc(it.id)}"` : ''} ${it.ws ? `data-ws="${esc(it.ws)}"` : ''} ${it.group !== undefined ? `data-group="${esc(it.group)}"` : ''} ${it.disabled ? 'disabled' : ''}>${icon(it.icon || (it.checked ? 'check' : 'folder'), 16)}<span>${esc(it.label)}</span>${it.checked ? '<span style="margin-left:auto;font-weight:700">✓</span>' : ''}</button>`;
      }).join('')}
    </div>
  </div>`;
}

function menusHtml(inst, target) {
  const menu = inst.s.openMenu;
  if (!menu || menu.target !== target) return '';
  const q = (menu.q || '').toLowerCase();
  let inner = '';
  if (menu.type === 'slash') {
    const list = SLASH_ITEMS.filter((it) => !q || it.label.toLowerCase().includes(q) || it.hint.toLowerCase().includes(q));
    inner = `<div class="menu-cap">${icon('code', 13)}<span>模式、命令与技能${q ? ` · 过滤「${esc(q)}」` : ''}</span></div>` +
      (list.length ? list.map((it) => `<button type="button" class="menu-item" data-action="menu-pick" data-kind="${it.kind}" data-value="${esc(it.value)}"><strong>${esc(it.label)}</strong><span>${esc(it.hint)}</span></button>`).join('') : '<div class="menu-empty">没有匹配的命令或技能</div>');
  } else {
    const list = FILES.filter((it) => !q || it.path.toLowerCase().includes(q));
    inner = `<div class="menu-cap">${icon('folder', 13)}<span>引用工作区文件或文件夹${q ? ` · 过滤「${esc(q)}」` : ''}</span></div>` +
      (list.length ? list.map((it) => `<button type="button" class="menu-item file" data-action="menu-pick" data-kind="file" data-value="${esc(it.path)}">${icon(it.ext === 'folder' ? 'folder' : 'file', 15)}<span class="mi-path"><strong>${esc(it.name)}</strong><em>${esc(it.dir)}</em></span></button>`).join('') : '<div class="menu-empty">没有匹配的文件</div>');
  }
  return `<div class="menu-pop" data-menu-kind="${menu.type}">${inner}</div>`;
}

function showToast(inst, text) {
  const s = inst.s;
  s.toast = text;
  refreshToast(inst);
  clearTimeout(inst.toastTimer);
  inst.toastTimer = setTimeout(() => {
    if (s.toast === text) { s.toast = ''; refreshToast(inst); }
  }, 2400);
}

function refreshToast(inst) {
  inst.root.querySelectorAll('[data-slot="toast"]').forEach((slot) => {
    slot.innerHTML = inst.s.toast ? `<div class="ui-toast" role="status">${icon('check', 14)}<span>${esc(inst.s.toast)}</span></div>` : '';
  });
}

function refreshMenuSlots(inst) {
  inst.root.querySelectorAll('[data-slot="menus-composer"]').forEach((el) => { el.innerHTML = menusHtml(inst, 'composer'); });
  inst.root.querySelectorAll('[data-slot="menus-ns"]').forEach((el) => { el.innerHTML = menusHtml(inst, 'ns'); });
}

function autogrow(textarea) {
  if (!textarea) return;
  if (textarea.dataset.fullscreen === '1' || textarea.classList.contains('c-full-ta')) {
    textarea.style.height = '';
    textarea.style.overflowY = 'auto';
    return;
  }
  textarea.style.height = 'auto';
  const cap = textarea.dataset.role === 'ns-prompt' ? 280 : 160;
  const next = Math.min(textarea.scrollHeight, cap);
  textarea.style.height = `${next}px`;
  textarea.style.overflowY = next < textarea.scrollHeight ? 'auto' : 'hidden';
}

function detectTrigger(textarea) {
  const pos = textarea.selectionStart == null ? textarea.value.length : textarea.selectionStart;
  const before = textarea.value.slice(0, pos);
  const m = /(?:^|\s)([/@])([^\s@/]*)$/.exec(before);
  if (!m) return null;
  return {type: m[1] === '/' ? 'slash' : 'mention', q: m[2], start: pos - m[2].length - 1, end: pos};
}

function insertToken(inst, value, kind) {
  const s = inst.s;
  const target = s.openMenu ? s.openMenu.target : 'composer';
  const key = target === 'ns' ? 'prompt' : 'draft';
  const box = target === 'ns' ? inst.root.querySelector('[data-role="ns-prompt"]') : inst.root.querySelector('[data-role="composer-input"]:not([data-fullscreen])');
  let text = s[key] || '';
  if (s.openMenu && s.openMenu.start != null) {
    const st = Math.min(s.openMenu.start, text.length);
    const en = Math.min(Math.max(s.openMenu.end || st, st), text.length);
    const prefix = text.slice(0, st);
    const sep = prefix.endsWith(' ') || prefix.endsWith('\n') || prefix === '' ? '' : ' ';
    const inserted = `${sep}${value} `;
    text = prefix + inserted + text.slice(en);
    s.cursorPos = (prefix + inserted).length;
  } else if (box && kind === 'file') {
    text = text ? `${text.replace(/\s+$/, '')} ${value} ` : `${value} `;
    s.cursorPos = text.length;
  } else {
    text = `${text}${text && !text.endsWith(' ') ? ' ' : ''}${value} `;
    s.cursorPos = text.length;
  }
  s[key] = text;
  s.openMenu = null;
  s.focusTarget = target;
}

function handleAction(inst, action, el, event) {
  const s = inst.s;
  switch (action) {
    case 'toggle-theme':
      s.theme = s.theme === 'dark' ? 'light' : 'dark';
      break;
    case 'set-theme':
      s.theme = el.dataset.value === 'dark' ? 'dark' : 'light';
      break;
    case 'go-list':
      s.pane = 'list';
      closeTransient(s);
      break;
    case 'open-session':
      openSessionById(inst, el.dataset.id);
      break;
    case 'go-main':
      openSessionById(inst, inst.ctx.mainConvId());
      break;
    case 'toggle-agents':
      s.agentsOpen = !s.agentsOpen;
      break;
    case 'toggle-sidebar':
      s.sidebarOpen = !s.sidebarOpen;
      break;
    case 'toggle-right-panel':
      s.rightPanelOpen = !s.rightPanelOpen;
      break;
    case 'toggle-follow':
      s.followActive = !s.followActive;
      break;
    case 'collapse-all': {
      s.allCollapsed = !s.allCollapsed;
      inst.data.projects.forEach((p) => { p.collapsed = s.allCollapsed; });
      break;
    }
    case 'toggle-project': {
      const p = inst.data.projects.find((x) => x.id === el.dataset.id);
      if (p) p.collapsed = !p.collapsed;
      break;
    }
    case 'toggle-group': {
      const id = `group:${el.dataset.id}`;
      s.folds[id] = !s.folds[id];
      break;
    }
    case 'toggle-subs': {
      const k = `subs:${el.dataset.id}`;
      s.folds[k] = !s.folds[k];
      break;
    }
    case 'toggle-pinned': {
      const k = `pinned-tree:${el.dataset.id}`;
      s.folds[k] = !s.folds[k];
      break;
    }
    case 'load-more': {
      const k = `more:${el.dataset.id}`;
      s.folds[k] = true;
      showToast(inst, '已加载该项目更多历史会话');
      return;
    }
    case 'set-filter':
      s.statusFilter = el.dataset.value || 'all';
      break;
    case 'pin-session': {
      s.ctxMenu = null;
      const sess = inst.data.sessions.find((x) => x.id === el.dataset.id);
      if (sess) { sess.pinned = !sess.pinned; showToast(inst, sess.pinned ? '已钉住会话' : '已取消钉住'); }
      break;
    }
    case 'pin-project': {
      s.ctxMenu = null;
      const p = inst.data.projects.find((x) => x.id === el.dataset.id);
      if (p) p.pinned = !p.pinned;
      break;
    }
    case 'session-menu':
    case 'project-menu': {
      event.stopPropagation();
      const rect = el.getBoundingClientRect();
      const rrect = inst.root.getBoundingClientRect();
      const x = rect.right - rrect.left - 204;
      const y = rect.bottom - rrect.top + 6;
      const same = s.ctxMenu && s.ctxMenu.id === el.dataset.id && s.ctxMenu.kind === (action === 'session-menu' ? 'session' : 'project');
      s.ctxMenu = same ? null : {kind: action === 'session-menu' ? 'session' : 'project', id: el.dataset.id, x, y};
      break;
    }
    case 'close-menus':
      s.ctxMenu = null;
      s.paramPop = null;
      s.usageOpen = false;
      break;
    case 'move-project-group': {
      s.ctxMenu = null;
      const p = inst.data.projects.find((x) => x.id === el.dataset.id);
      if (p) {
        const curIdx = inst.data.groups.findIndex((g) => g.id === p.groupId);
        p.groupId = curIdx === -1 ? inst.data.groups[0].id : (curIdx + 1 < inst.data.groups.length ? inst.data.groups[curIdx + 1].id : null);
        showToast(inst, '项目分组已更新并同步到各端');
      }
      break;
    }
    case 'delete-session':
      s.ctxMenu = null;
      s.confirmId = el.dataset.id;
      break;
    case 'do-delete': {
      const id = s.confirmId;
      s.confirmId = null;
      inst.data.sessions = inst.data.sessions.filter((x) => x.id !== id);
      if (s.currentConvId === id) { s.currentConvId = 's-main'; s.pane = inst.s.device === 'mobile' ? 'list' : 'detail'; }
      showToast(inst, '会话已删除');
      break;
    }
    case 'open-group-modal':
      closeTransient(s);
      s.groupMode = 'create';
      s.groupName = '';
      s.groupPicked = {};
      s.groupModal = true;
      break;
    case 'group-menu': {
      s.ctxMenu = {kind: 'group', id: el.dataset.id, x: Math.max(12, (el.getBoundingClientRect().left - inst.root.getBoundingClientRect().left) - 120), y: (el.getBoundingClientRect().bottom - inst.root.getBoundingClientRect().top) + 6};
      break;
    }
    case 'rename-group': {
      s.ctxMenu = null;
      const grp = inst.data.groups.find((g) => g.id === el.dataset.id);
      if (grp) {
        closeTransient(s);
        s.groupMode = 'rename';
        s.groupName = grp.name;
        s.groupTargetId = grp.id;
        s.groupModal = true;
      }
      break;
    }
    case 'delete-group': {
      s.ctxMenu = null;
      const gid = el.dataset.id;
      inst.data.groups = inst.data.groups.filter((g) => g.id !== gid);
      inst.data.projects.forEach((p) => { if (p.groupId === gid) p.groupId = null; });
      showToast(inst, '已删除项目组，组内项目已移回未分组');
      break;
    }
    case 'move-proj-to': {
      s.ctxMenu = null;
      const pr = inst.data.projects.find((p) => p.id === el.dataset.id);
      if (pr) { pr.groupId = el.dataset.group || null; showToast(inst, '项目分组已调整'); }
      break;
    }
    case 'move-proj-down': {
      s.ctxMenu = null;
      const arr = inst.data.projects;
      const idx = arr.findIndex((p) => p.id === el.dataset.id);
      if (idx >= 0 && idx < arr.length - 1) { const [it] = arr.splice(idx, 1); arr.splice(idx + 1, 0, it); }
      break;
    }
    case 'noop-move':
      showToast(inst, '该项目已在当前分组最上方');
      break;
    case 'new-group-for-proj': {
      s.ctxMenu = null;
      closeTransient(s);
      s.groupMode = 'create';
      s.groupName = '';
      s.groupPicked = {[el.dataset.ws]: true};
      s.groupModal = true;
      break;
    }
    case 'project-full-menu': {
      s.ctxMenu = {kind: 'project-full', id: el.dataset.id, x: Math.max(12, (el.getBoundingClientRect().left - inst.root.getBoundingClientRect().left) - 90), y: (el.getBoundingClientRect().bottom - inst.root.getBoundingClientRect().top) + 6};
      break;
    }
    case 'dismiss-banner':
      s.banner = null;
      break;
    case 'toggle-group-proj': {
      const ws = el.dataset.ws;
      s.groupPicked[ws] = !s.groupPicked[ws];
      break;
    }
    case 'submit-group': {
      const name = (s.groupName || '').trim();
      if (s.groupMode === 'rename') {
        const grp = inst.data.groups.find((g) => g.id === s.groupTargetId);
        if (!name) { showToast(inst, '请输入项目组名称'); break; }
        if (grp) grp.name = name.slice(0, 60);
        s.groupModal = false;
        s.groupMode = 'create';
        showToast(inst, `已重命名为「${name.slice(0, 60)}」`);
        break;
      }
      const finalName = name || '新项目组';
      const gid = `grp-${Date.now()}`;
      inst.data.groups.push({id: gid, name: finalName});
      inst.data.projects.forEach((p) => {
        if (s.groupPicked[p.path]) p.groupId = gid;
      });
      s.groupModal = false;
      s.groupName = '';
      s.groupPicked = {};
      showToast(inst, `已创建项目组「${finalName}」`);
      break;
    }
    case 'new-session':
      closeTransient(s);
      s.newSessionOpen = true;
      break;
    case 'new-session-in-project':
      closeTransient(s);
      s.ns.workspace = el.dataset.ws || s.ns.workspace;
      s.newSessionOpen = true;
      break;
    case 'close-modal':
      s.newSessionOpen = false;
      s.agentsOpen = false;
      s.settingsOpen = false;
      s.groupModal = false;
      s.confirmId = null;
      s.nsFullscreen = false;
      s.ns.wsMenu = false;
      if (s.openMenu && s.openMenu.target === 'ns') s.openMenu = null;
      break;
    case 'toggle-fold': {
      const key = el.dataset.key;
      s.folds[key] = !inst.ctx.isOpen(key);
      break;
    }
    case 'toggle-summary':
      s.summaryExpanded = !s.summaryExpanded;
      break;
    case 'copy-id': {
      s.ctxMenu = null;
      const id = el.dataset.id || 'conv_8f3a2c91e4b7d1';
      try { navigator.clipboard && navigator.clipboard.writeText(id); } catch (_) { /* ignore */ }
      showToast(inst, `已复制会话 ID：${id.slice(0, 14)}…`);
      break;
    }
    case 'open-file':
      openFileViewerByAction(s, el);
      break;
    case 'open-terminal':
      openFileViewerByAction(s, {dataset: {kind: 'terminal', title: el.dataset.title, command: el.dataset.command, meta: el.dataset.meta}});
      break;
    case 'viewer-tab':
      if (s.viewer) { s.viewer.tab = el.dataset.tab || 'code'; s.jumpAfterRender = 'keep'; }
      break;
    case 'close-viewer':
      s.viewer = null;
      break;
    case 'ask-open':
    case 'ask-min-toggle':
      if (action === 'ask-open') { s.askVisible = true; s.askMin = false; }
      else s.askMin = !s.askMin;
      s.jumpAfterRender = 'bottom';
      break;
    case 'ask-choose': {
      const qid = el.dataset.qid;
      const opt = el.dataset.opt;
      const multi = el.dataset.multi === '1';
      const cur = s.askDraft.sel[qid] || [];
      s.askDraft.sel[qid] = multi
        ? (cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt])
        : [opt];
      s.askDraft.error = '';
      break;
    }
    case 'ask-submit': {
      if (s.askSubmitted) break;
      const missing = ASK_QUESTIONS.some((q) => !(s.askDraft.sel[q.id] || []).length && !(s.askDraft.text[q.id] || '').trim());
      if (missing) {
        s.askDraft.error = '请至少选择一个选项或填写回答后再提交';
        s.askMin = false;
        break;
      }
      s.askSubmitted = true;
      s.askDraft.error = '';
      s.jumpAfterRender = 'bottom';
      setTimeout(() => {
        if (s.askSubmitted && s.scene !== 'list') {
          s.askSubmitted = false;
          s.askVisible = false;
          s.askMin = false;
          s.runStopped = false;
          const sess = inst.data.sessions.find((x) => x.id === s.currentConvId);
          if (sess) { sess.status = 'running'; sess.running = true; sess.statusLabel = '运行中'; }
          s.jumpAfterRender = 'bottom';
          showToast(inst, '回答已下发（RespondToInteraction），会话继续执行');
          renderInstance(inst, {keepScroll: false});
        }
      }, 1800);
      break;
    }
    case 'param-pop':
      s.paramPop = s.paramPop === el.dataset.field ? null : el.dataset.field;
      s.usageOpen = false;
      break;
    case 'pick-param':
      if (el.dataset.field && el.dataset.value !== undefined) {
        s.params[el.dataset.field] = el.dataset.value;
        if (el.dataset.field === 'fast') s.params.fast = el.dataset.value;
      }
      s.paramPop = null;
      break;
    case 'set-param':
      if (el.dataset.field === 'fast') s.params.fast = el.dataset.value;
      else s.params[el.dataset.field] = el.dataset.value;
      break;
    case 'toggle-settings':
      s.settingsOpen = !s.settingsOpen;
      s.paramPop = null;
      s.usageOpen = false;
      break;
    case 'toggle-composer':
      s.composerCollapsed = !s.composerCollapsed;
      break;
    case 'toggle-usage':
      s.usageOpen = !s.usageOpen;
      s.paramPop = null;
      break;
    case 'toggle-queue':
      s.queueOpen = !s.queueOpen;
      break;
    case 'queue-remove':
      s.queue = s.queue.filter((q) => q.id !== el.dataset.id);
      break;
    case 'queue-now':
      s.queue = s.queue.filter((q) => q.id !== el.dataset.id);
      showToast(inst, '排队消息已立即下发');
      break;
    case 'queue-top': {
      const idx = s.queue.findIndex((q) => q.id === el.dataset.id);
      if (idx > 0) { const [it] = s.queue.splice(idx, 1); s.queue.unshift(it); }
      break;
    }
    case 'queue-edit': {
      const item = s.queue.find((q) => q.id === el.dataset.id);
      if (item) { s.draft = item.text; s.queue = s.queue.filter((q) => q.id !== item.id); s.focusTarget = 'composer'; }
      break;
    }
    case 'stop-run':
      s.runStopped = true;
      showToast(inst, '已发送停止指令（InterruptTurn）');
      break;
    case 'send': {
      const text = (s.draft || '').trim();
      if (!text) { showToast(inst, '请输入消息后再发送'); s.focusTarget = 'composer'; break; }
      const running = !s.runStopped && (s.currentConvId === 's-main' || ctxIsRunning(inst));
      s.draft = '';
      s.openMenu = null;
      s.fullscreenInput = false;
      if (running) {
        s.queue.push({id: `q${Date.now()}`, text});
        showToast(inst, '已加入消息队列，当前回合结束后自动发送');
      } else {
        s.sentMessages.push({id: `m${Date.now()}`, text, time: '刚刚'});
        s.runStopped = false;
        const sess = inst.data.sessions.find((x) => x.id === s.currentConvId);
        if (sess && !inst.ctx.isSubView()) { sess.status = 'running'; sess.running = true; sess.statusLabel = '运行中'; s.jumpAfterRender = 'bottom'; }
      }
      s.focusTarget = 'composer';
      break;
    }
    case 'toggle-fullscreen-input':
      s.fullscreenInput = !s.fullscreenInput;
      s.focusTarget = 'composer';
      break;
    case 'close-fullscreen-input':
      s.fullscreenInput = false;
      break;
    case 'slash-toggle':
      s.openMenu = s.openMenu && s.openMenu.type === 'slash'
        ? null
        : {type: 'slash', target: 'composer', q: ''};
      s.focusTarget = 'composer';
      break;
    case 'mention-toggle':
      s.openMenu = s.openMenu && s.openMenu.type === 'mention'
        ? null
        : {type: 'mention', target: 'composer', q: ''};
      s.focusTarget = 'composer';
      break;
    case 'menu-pick': {
      const kind = el.dataset.kind;
      const val = el.dataset.value;
      if (kind === 'mode') {
        s.params.mode = val;
        s.openMenu = null;
        s.focusTarget = s.openMenu ? s.openMenu.target : 'composer';
      } else if (kind === 'cmd') {
        insertToken(inst, val, 'cmd');
      } else {
        insertToken(inst, val, 'file');
      }
      break;
    }
    case 'jump-top': {
      const sc = inst.root.querySelector('[data-scroll]');
      if (sc) sc.scrollTo({top: 0, behavior: 'smooth'});
      break;
    }
    case 'jump-latest': {
      const sc = inst.root.querySelector('[data-scroll]');
      if (sc) sc.scrollTo({top: sc.scrollHeight, behavior: 'smooth'});
      break;
    }
    case 'ns-ws-menu':
      s.ns.wsMenu = !s.ns.wsMenu;
      break;
    case 'ns-ws-pick':
      s.ns.workspace = el.dataset.value;
      s.ns.wsMenu = false;
      break;
    case 'ns-param':
      if (el.dataset.field === 'model') s.ns.model = el.dataset.value;
      else s.ns[el.dataset.field] = el.dataset.value;
      break;
    case 'ns-fullscreen':
      s.nsFullscreen = !s.nsFullscreen;
      break;
    case 'ns-submit': {
      const promptText = (s.ns.prompt || '').trim();
      if (!promptText) { showToast(inst, '请输入提示词后再开始会话'); break; }
      let proj = inst.data.projects.find((p) => p.path === s.ns.workspace);
      if (!proj) proj = inst.data.projects[0];
      const nid = `s-custom-${Date.now()}`;
      const title = promptText.length > 18 ? `${promptText.slice(0, 18)}…` : promptText;
      inst.data.sessions.unshift({id: nid, projectId: proj.id, title, status: 'running', running: true, statusLabel: '运行中', rel: '刚刚', pinned: false});
      s.params.mode = s.ns.mode;
      s.params.model = s.ns.model;
      s.params.context = s.ns.context;
      s.params.effort = s.ns.effort;
      s.params.fast = s.ns.fast;
      s.ns.prompt = '';
      s.newSessionOpen = false;
      s.currentConvId = nid;
      s.pane = 'detail';
      s.sentMessages = [{id: 'm-init', text: promptText, time: '刚刚'}];
      s.jumpAfterRender = 'bottom';
      showToast(inst, '新会话已创建并开始执行');
      break;
    }
    default:
      break;
  }
}

function ctxIsRunning(inst) {
  const item = inst.ctx.currentItem();
  return Boolean(item && item.running);
}
