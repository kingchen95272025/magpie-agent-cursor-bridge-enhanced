(() => {
  'use strict';

  // Live execution view for the local Grok Build (Cursor) IDE, styled after
  // Cursor's own agent transcript (file diff cards, thought rows, terminal and
  // search cards, clickable subagent cards).
  //
  // Read-only observer served by control/execution-server.js on its own local
  // port (independent from the bridge console). It polls that same-origin
  // service with the per-process token inlined into the HTML and renders what
  // bridge.db recorded. The sidebar lists only main conversations; a
  // subagent's transcript is opened by clicking its Task card (or a subagent
  // tab) inside the main conversation. Every database string is written
  // through textContent or DOM nodes — tool output can contain arbitrary
  // HTML/Markdown.
  const TOKEN = window.__BRIDGE_TOKEN__ || '';
  const TOKEN_HEADER = 'x-magpiebridge-token';
  // Served at the standalone service's root, so API paths are root-relative.
  const apiPath = (pathname) => '/' + String(pathname).replace(/^\/+/, '');
  const $ = (id) => document.getElementById(id);
  const POLL_MS = 1200;
  const HIDDEN_POLL_MS = 5000;
  const LINE_CAP = 400;
  const PROJECT_PAGE_SIZE = 5;
  const USER_CLAMP = 900;
  const CONVERSATION_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
  let composerSlash = null;
  let composerFullscreenSlash = null;
  let newSessionSlash = null;
  const FALLBACK_MODES = [
    {id: 'agent', label: 'Agent', hint: '默认执行：读写文件、运行命令'},
    {id: 'plan', label: 'Plan', hint: '只读规划：先调研并给出计划'},
    {id: 'debug', label: 'Debug', hint: '调试：结合运行轨迹系统排查问题'},
    {id: 'multitask', label: 'Multitask', hint: '多任务：并行运行并协调多个任务'},
    {id: 'ask', label: 'Ask', hint: '只读问答：解释代码与方案'}
  ];
  const COMPOSER_PARAM_FIELDS = [['composerContext', 'context'], ['composerEffort', 'reasoning'], ['composerFast', 'fast']];
  const COMPOSER_SETTINGS_PARAM_FIELDS = [['composerSettingsContext', 'context'], ['composerSettingsEffort', 'reasoning'], ['composerSettingsFast', 'fast']];
  const NEW_SESSION_PARAM_FIELDS = [['newSessionContext', 'context'], ['newSessionEffort', 'reasoning'], ['newSessionFast', 'fast']];

  // ---------- theme: ?theme=dark|light, otherwise follow the OS ----------
  function paintTheme(dark) {
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.style.colorScheme = dark ? 'dark' : 'light only';
  }

  function applyTheme() {
    const explicit = new URLSearchParams(location.search).get('theme');
    const fixed = explicit === 'dark' || explicit === 'light';
    paintTheme(fixed ? explicit === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', (event) => {
      if (fixed) return;
      paintTheme(event.matches);
    });
  }

  // ---------- formatting ----------
  const pad2 = (n) => String(n).padStart(2, '0');

  function clockText(ms) {
    if (!ms) return '—';
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '—';
    const today = new Date();
    const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
    const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
    return sameDay ? hm : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`;
  }

  function durationText(ms) {
    if (ms === null || ms === undefined) return '—';
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return '—';
    if (value < 1000) return `${Math.round(value)}ms`;
    const seconds = value / 1000;
    if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds % 60);
    if (minutes < 60) return `${minutes}m${rest ? ` ${rest}s` : ''}`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
  }

  function elapsedText(ms) {
    const seconds = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${pad2(seconds % 60)}s`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${pad2(minutes % 60)}m`;
  }

  function tokenText(n) {
    const value = Number(n) || 0;
    if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
    if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
    return String(value);
  }

  function countText(n) {
    try { return (Number(n) || 0).toLocaleString('zh-CN'); } catch { return String(Number(n) || 0); }
  }

  function relativeText(ms) {
    if (ms < 5000) return '刚刚';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds} 秒前`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    return `${Math.floor(hours / 24)} 天前`;
  }

  // ---------- DOM helpers (textContent / DOM nodes only) ----------
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function svgIcon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.4');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => {
      const node = document.createElementNS(ns, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      svg.append(node);
    };
    if (name === 'terminal') {
      add('path', {d: 'M2.5 4.5l4 3.5-4 3.5M8.2 11.5h5'});
    } else if (name === 'search') {
      add('circle', {cx: '7', cy: '7', r: '4'});
      add('path', {d: 'M10 10l3.5 3.5'});
    } else if (name === 'sparkle') {
      add('path', {d: 'M8 1.8l1.6 4.1 4.1 1.6-4.1 1.6L8 13.2l-1.6-4.1L2.3 7.5l4.1-1.6z', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'globe') {
      add('circle', {cx: '8', cy: '8', r: '5.2'});
      add('path', {d: 'M2.8 8h10.4M8 2.8c1.7 1.5 2.6 3.3 2.6 5.2s-.9 3.7-2.6 5.2M8 2.8C6.3 4.3 5.4 6.1 5.4 8s.9 3.7 2.6 5.2'});
    } else if (name === 'question') {
      add('circle', {cx: '8', cy: '8', r: '5.2'});
      add('path', {d: 'M6.2 6.3a1.9 1.9 0 1 1 2.7 1.7c-.6.3-.9.8-.9 1.4'});
      add('circle', {cx: '8', cy: '11.4', r: '.5', fill: 'currentColor', stroke: 'none'});
    } else if (name === 'chevron') {
      add('path', {d: 'M6 3.5L10.5 8 6 12.5'});
    } else if (name === 'file') {
      add('path', {d: 'M4 2.2h5l3 3v8.6H4z'});
      add('path', {d: 'M9 2.2v3h3'});
    } else if (name === 'list') {
      add('path', {d: 'M2.8 4.2l.9.9 1.6-1.8M2.8 8.2l.9.9 1.6-1.8M2.8 12.2l.9.9 1.6-1.8M8 4.3h5.2M8 8.3h5.2M8 12.3h5.2'});
    } else if (name === 'flag') {
      add('path', {d: 'M3.6 2.4v11.4M3.6 3.2h7.2l-1.6 2.6 1.6 2.6H3.6'});
    } else if (name === 'clock') {
      add('circle', {cx: '8', cy: '8', r: '5.2'});
      add('path', {d: 'M8 4.8V8l2.2 1.4'});
    } else if (name === 'database') {
      add('ellipse', {cx: '8', cy: '4', rx: '5', ry: '2'});
      add('path', {d: 'M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2'});
    } else if (name === 'monitor') {
      add('rect', {x: '2.2', y: '3', width: '11.6', height: '8', rx: '1.5'});
      add('path', {d: 'M5.5 13.5h5M8 11v2.5'});
    } else if (name === 'wrench') {
      add('path', {d: 'M10.4 2.4a3.1 3.1 0 0 0-3.9 3.9L2.9 9.9a1.5 1.5 0 0 0 2.1 2.1l3.6-3.6a3.1 3.1 0 0 0 3.9-3.9L10.7 6.3 9.7 5.3z'});
    } else if (name === 'folder') {
      add('path', {d: 'M2.2 4.4c0-.7.5-1.2 1.2-1.2h2.8l1.3 1.5h5.1c.7 0 1.2.5 1.2 1.2v5.7c0 .7-.5 1.2-1.2 1.2H3.4c-.7 0-1.2-.5-1.2-1.2z'});
    } else if (name === 'menu') {
      add('path', {d: 'M2.5 4h11M2.5 8h11M2.5 12h11'});
    } else if (name === 'close') {
      add('path', {d: 'M4 4l8 8M12 4l-8 8'});
    } else if (name === 'expand') {
      add('path', {d: 'M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9'});
    } else {
      add('circle', {cx: '8', cy: '8', r: '4.5'});
    }
    return svg;
  }

  function iconSpan(name, className = '') {
    const span = el('span', `cx-icon${className ? ` ${className}` : ''}`);
    span.append(svgIcon(name));
    return span;
  }

  function spinnerSpan() {
    const span = el('span', 'cx-spinner');
    span.setAttribute('aria-hidden', 'true');
    return span;
  }

  function splitLines(text) {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n');
    if (!normalized) return [];
    const lines = normalized.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  function firstNonEmptyLine(text) {
    for (const line of String(text || '').split(/\r?\n/)) {
      if (line.trim()) return line.trim();
    }
    return '';
  }

  function splitPath(path) {
    const raw = String(path || '').trim();
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    const name = parts.pop() || raw || '文件';
    const tail = parts.slice(-3);
    const dir = tail.length ? `${parts.length > 3 ? '…/' : ''}${tail.join('/')}` : '';
    return {name, dir, full: raw};
  }

  function shortPathText(path) {
    const {name, dir} = splitPath(path);
    if (!dir) return name;
    return `${dir}/${name}`;
  }

  function fileBadge(path) {
    const ext = (/\.([A-Za-z0-9]+)$/.exec(String(path || ''))?.[1] || '').toLowerCase();
    const badge = el('span', 'cx-ext', (ext || 'file').slice(0, 4).toUpperCase());
    badge.dataset.ext = ext || 'file';
    return badge;
  }

  // ---------- safe Markdown rendering (DOM nodes only) ----------
  function appendInline(parent, text) {
    const source = String(text ?? '');
    const pattern = /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(source))) {
      if (match.index > last) parent.append(document.createTextNode(source.slice(last, match.index)));
      if (match[2] !== undefined) {
        parent.append(el('code', 'cx-md-code', match[2].replace(/^ | $/g, '')));
      } else if (match[3] !== undefined) {
        const strong = document.createElement('strong');
        appendInline(strong, match[3]);
        parent.append(strong);
      } else if (match[4] !== undefined) {
        const link = document.createElement('a');
        link.href = match[5];
        link.target = '_blank';
        link.rel = 'noreferrer';
        link.className = 'cx-md-link';
        link.textContent = match[4];
        parent.append(link);
      }
      last = pattern.lastIndex;
    }
    if (last < source.length) parent.append(document.createTextNode(source.slice(last)));
  }

  function splitTableRow(line) {
    let text = String(line).trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|')) text = text.slice(0, -1);
    return text.split('|').map((cell) => cell.trim());
  }

  function renderMarkdown(text) {
    const fragment = document.createDocumentFragment();
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i += 1; continue; }
      if (/^\s*```/.test(line)) {
        const buffer = [];
        i += 1;
        while (i < lines.length && !/^\s*```/.test(lines[i])) { buffer.push(lines[i]); i += 1; }
        if (i < lines.length) i += 1;
        const pre = el('pre', 'cx-md-pre');
        pre.append(el('code', '', buffer.join('\n')));
        fragment.append(pre);
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
        const header = splitTableRow(line);
        const aligns = splitTableRow(lines[i + 1]).map((cell) => (/:\s*$/.test(cell) ? 'right' : (/^:/.test(cell) ? 'left' : '')));
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { rows.push(splitTableRow(lines[i])); i += 1; }
        const wrap = el('div', 'cx-md-table-wrap');
        const table = el('table', 'cx-md-table');
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        header.forEach((cell, index) => {
          const th = document.createElement('th');
          if (aligns[index]) th.style.textAlign = aligns[index];
          appendInline(th, cell);
          headRow.append(th);
        });
        thead.append(headRow);
        table.append(thead);
        if (rows.length) {
          const tbody = document.createElement('tbody');
          for (const row of rows) {
            const tr = document.createElement('tr');
            header.forEach((_, index) => {
              const td = document.createElement('td');
              if (aligns[index]) td.style.textAlign = aligns[index];
              appendInline(td, row[index] || '');
              tr.append(td);
            });
            tbody.append(tr);
          }
          table.append(tbody);
        }
        wrap.append(table);
        fragment.append(wrap);
        continue;
      }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) {
        const node = document.createElement(`h${Math.min(heading[1].length + 1, 5)}`);
        node.className = 'cx-md-h';
        appendInline(node, heading[2]);
        fragment.append(node);
        i += 1;
        continue;
      }
      if (/^\s*([-*_])\s*\1\s*\1[\s-]*$/.test(line) && line.trim().length >= 3) {
        fragment.append(el('hr', 'cx-md-hr'));
        i += 1;
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        const buffer = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buffer.push(lines[i].replace(/^\s*>\s?/, '')); i += 1; }
        const quote = el('blockquote', 'cx-md-quote');
        const para = el('p', 'cx-md-p');
        appendInline(para, buffer.join('\n'));
        quote.append(para);
        fragment.append(quote);
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const list = document.createElement('ul');
        list.className = 'cx-md-list';
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const parts = [lines[i].replace(/^\s*[-*+]\s+/, '')];
          i += 1;
          while (i < lines.length && lines[i].trim() && /^\s{2,}/.test(lines[i])
            && !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i]) && !/^\s*```/.test(lines[i])) {
            parts.push(lines[i].trim());
            i += 1;
          }
          const li = document.createElement('li');
          appendInline(li, parts.join(' '));
          list.append(li);
        }
        fragment.append(list);
        continue;
      }
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const list = document.createElement('ol');
        list.className = 'cx-md-list';
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          const parts = [lines[i].replace(/^\s*\d+[.)]\s+/, '')];
          i += 1;
          while (i < lines.length && lines[i].trim() && /^\s{2,}/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])) {
            parts.push(lines[i].trim());
            i += 1;
          }
          const li = document.createElement('li');
          appendInline(li, parts.join(' '));
          list.append(li);
        }
        fragment.append(list);
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim()
        && !/^\s*(```|#{1,4}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])
        && !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]))) {
        para.push(lines[i]);
        i += 1;
      }
      if (!para.length) { para.push(lines[i]); i += 1; }
      const p = el('p', 'cx-md-p');
      appendInline(p, para.join('\n'));
      fragment.append(p);
    }
    return fragment;
  }

  // ---------- page state ----------
  const state = {
    follow: true,
    conversation: '',
    pane: 'detail',
    detailScroll: 0,
    sidebarVisible: true,
    selected: '',
    selectedMain: undefined,
    etag: '',
    data: null,
    sessionsKey: '',
    activeKey: '',
    projectExtra: new Map(),
    collapsedProjects: new Set(),
    sessionListVersion: 0,
    folds: new Map(),
    seen: new Set(),
    moreOpen: new Set(),
    clockOffset: 0,
    loading: false,
    queued: false,
    pollTimer: null,
    firstRender: true,
    focusReturn: null,
    optionsCache: new Map(),
    askDrafts: new Map(),
    answeredInteractions: new Set(),
    answeredCalls: new Set(),
    answering: '',
    composerSending: false,
    interrupting: false,
    composerNote: '',
    composerNoteKind: 'info',
    newSessionOpen: false,
    newSessionSending: false,
    newSessionMode: 'agent',
    newSessionWorkspace: '',
    newSessionModel: '',
    newSessionParameters: {},
    newSessionOptions: null,
    composerConversation: '',
    composerOptions: null,
    composerMode: 'agent',
    composerModel: '',
    composerParameters: {},
    pendingConversation: '',
    pendingStarted: 0,
    fullscreenMode: 'composer',
    error: '',
    tokenStale: false
  };

  // ---------- fetching / polling ----------
  async function fetchState() {
    const params = new URLSearchParams();
    if (!state.follow && state.conversation) params.set('conversation', state.conversation);
    if (state.etag) params.set('etag', state.etag);
    const query = params.toString();
    const response = await fetch(apiPath('api/execution/state') + (query ? `?${query}` : ''), {
      headers: {[TOKEN_HEADER]: TOKEN, 'content-type': 'application/json'},
      cache: 'no-store'
    });
    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    if (response.status === 403) {
      const error = new Error('控制口令已过期：请返回控制台后重新进入');
      error.stale = true;
      throw error;
    }
    if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
    return data;
  }

  async function poll() {
    clearTimeout(state.pollTimer);
    if (state.loading) { state.queued = true; return; }
    state.loading = true;
    try {
      const data = await fetchState();
      state.clockOffset = (Number(data.now) || Date.now()) - Date.now();
      state.error = '';
      state.tokenStale = false;
      if (data.unchanged) {
        if (data.etag) state.etag = data.etag;
        renderNotice(state.data);
        updateTimers();
      } else {
        state.etag = data.etag || '';
        state.data = data;
        render(data);
      }
    } catch (error) {
      state.error = String(error?.message || error);
      state.tokenStale = Boolean(error?.stale);
      renderNotice(state.data);
      updateLiveHeader();
    } finally {
      state.loading = false;
      if (state.queued) {
        state.queued = false;
        state.pollTimer = setTimeout(poll, 30);
      } else {
        state.pollTimer = setTimeout(poll, document.hidden ? HIDDEN_POLL_MS : POLL_MS);
      }
    }
  }

  function pollSoon() {
    if (state.loading) { state.queued = true; return; }
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(poll, 0);
  }

  function isMobileView() {
    try { return window.matchMedia('(max-width: 860px)').matches; } catch { return false; }
  }

  function updateCloseListButton() {
    const button = $('closeList');
    if (button) {
      const visible = isMobileView() && state.pane === 'list' && Boolean(state.conversation);
      button.hidden = !visible;
      if (visible) {
        const title = state.data?.trace?.conversation?.title || '';
        button.title = title ? `关闭侧栏并返回会话：${title}` : '关闭侧栏并返回刚才查看的会话';
      }
    }
    const toggle = $('sidebarToggle');
    if (toggle) {
      const label = isMobileView() ? '打开项目与会话列表' : (state.sidebarVisible ? '隐藏项目会话栏' : '显示项目会话栏');
      toggle.title = label;
      toggle.setAttribute('aria-label', label);
    }
  }

  function applyPane() {
    const app = $('app');
    if (app) app.dataset.pane = state.pane;
    updateCloseListButton();
  }

  function showList() {
    // Remember where the reader was in the detail page so "返回会话" restores it.
    if (state.pane === 'detail') {
      try { state.detailScroll = window.scrollY || document.documentElement.scrollTop || 0; } catch { state.detailScroll = 0; }
    }
    state.pane = 'list';
    applyPane();
    syncUrl();
    try { window.scrollTo({top: 0, behavior: 'auto'}); } catch { window.scrollTo(0, 0); }
    scheduleJump();
  }

  function resumeDetail() {
    const conversationId = state.conversation || state.data?.selected || '';
    if (!conversationId) return;
    state.conversation = conversationId;
    state.pane = 'detail';
    applyPane();
    syncUrl();
    const top = Number(state.detailScroll) || 0;
    requestAnimationFrame(() => {
      try { window.scrollTo({top, behavior: 'auto'}); } catch { window.scrollTo(0, top); }
      scheduleJump();
    });
    pollSoon();
  }

  function navigateTo(conversationId, focus = null) {
    if (!conversationId) return;
    const current = state.data?.selected;
    const enteringDetail = state.pane !== 'detail';
    if (conversationId === current && !state.follow && !enteringDetail) return;
    state.follow = false;
    state.conversation = conversationId;
    state.etag = '';
    state.firstRender = true;
    state.detailScroll = 0;
    state.focusReturn = focus && (focus.taskCallId || focus.subagentId)
      ? {
          conversationId,
          taskCallId: String(focus.taskCallId || ''),
          subagentId: String(focus.subagentId || '')
        }
      : null;
    state.pane = 'detail';
    applyPane();
    const follow = $('followToggle');
    if (follow) follow.checked = false;
    syncUrl();
    pollSoon();
    if (isMobileView()) {
      try { window.scrollTo({top: 0, behavior: 'auto'}); } catch { window.scrollTo(0, 0); }
    }
  }

  // From a subagent, returning to its main conversation should land on the
  // Task card that opened this subagent instead of the top/bottom of the trace.
  function returnToMain(nav) {
    const parent = nav?.parent;
    if (!parent?.conversationId) return;
    const subagentId = nav.currentId || state.data?.trace?.conversation?.id || state.conversation;
    navigateTo(parent.conversationId, {
      taskCallId: parent.taskCallId || '',
      subagentId
    });
  }

  function syncUrl() {
    try {
      const url = new URL(location.href);
      // On phones the list is the primary page; a conversation id is only kept
      // in the URL while its detail page is open.
      if (state.pane === 'detail' && !state.follow && state.conversation) url.searchParams.set('conversation', state.conversation);
      else url.searchParams.delete('conversation');
      history.replaceState(history.state, '', url.href);
    } catch { /* history is optional */ }
  }

  function initLocationState() {
    try {
      const value = new URLSearchParams(location.search).get('conversation');
      if (value && CONVERSATION_ID.test(value)) {
        state.follow = false;
        state.conversation = value;
        state.pane = 'detail';
      } else {
        state.pane = isMobileView() ? 'list' : 'detail';
      }
    } catch { /* keep defaults */ }
    applyPane();
  }

  const SIDEBAR_STORAGE = 'bridge-execution-sidebar';

  function applySidebar() {
    const app = $('app');
    if (app) app.dataset.sidebar = state.sidebarVisible ? 'shown' : 'hidden';
    updateCloseListButton();
  }

  function initSidebar() {
    try {
      const saved = localStorage.getItem(SIDEBAR_STORAGE);
      if (saved === '0') state.sidebarVisible = false;
    } catch { /* storage is optional */ }
    const button = $('sidebarToggle');
    if (button && !button.firstChild) button.append(svgIcon('menu'));
    const close = $('closeList');
    if (close && !close.firstChild) close.append(svgIcon('close'));
    const modalClose = $('newSessionClose');
    if (modalClose && !modalClose.firstChild) modalClose.append(svgIcon('close'));
    const composerSettingsClose = $('composerSettingsClose');
    if (composerSettingsClose && !composerSettingsClose.firstChild) composerSettingsClose.append(svgIcon('close'));
    const composerExpand = $('composerExpand');
    if (composerExpand && !composerExpand.firstChild) composerExpand.append(svgIcon('expand'));
    const promptExpand = $('newSessionPromptExpand');
    if (promptExpand && !promptExpand.firstChild) promptExpand.append(svgIcon('expand'));
    const composerFullscreenClose = $('composerFullscreenClose');
    if (composerFullscreenClose && !composerFullscreenClose.firstChild) composerFullscreenClose.append(svgIcon('close'));
    applySidebar();
  }

  function handleSidebarToggle() {
    if (isMobileView()) {
      if (state.pane === 'list') resumeDetail();
      else showList();
      return;
    }
    toggleSidebar();
  }

  function toggleSidebar() {
    state.sidebarVisible = !state.sidebarVisible;
    try { localStorage.setItem(SIDEBAR_STORAGE, state.sidebarVisible ? '1' : '0'); } catch { /* ignore */ }
    applySidebar();
    scheduleJump();
  }

  // ---------- control API: options / slash menu / composer / new session ----------
  async function apiJson(pathname, {method = 'GET', body} = {}) {
    const response = await fetch(apiPath(pathname), {
      method,
      headers: {[TOKEN_HEADER]: TOKEN, 'content-type': 'application/json'},
      cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    if (response.status === 403) {
      const error = new Error('控制口令已过期：请重新加载页面');
      error.stale = true;
      throw error;
    }
    if (!response.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
    return data;
  }

  async function loadOptions({conversation = '', workspace = '', force = false} = {}) {
    const key = `${conversation}|${workspace}`;
    const cached = state.optionsCache.get(key);
    if (!force && cached && Date.now() - cached.at < 30000) return cached.data;
    const params = new URLSearchParams();
    if (conversation) params.set('conversation', conversation);
    if (workspace) params.set('workspace', workspace);
    const query = params.toString();
    const data = await apiJson(`api/execution/options${query ? `?${query}` : ''}`);
    state.optionsCache.set(key, {at: Date.now(), data});
    return data;
  }

  function shortWorkspaceName(value) {
    const parts = String(value || '').split(/[\\/]+/).filter(Boolean);
    return parts.slice(-2).join('/') || String(value || '');
  }

  function workspaceBaseName(value) {
    const parts = String(value || '').split(/[\\/]+/).filter(Boolean);
    return parts.at(-1) || String(value || '');
  }

  // ---------- model + context / effort / fast parameters ----------
  function parameterOptionLabel(paramId, option) {
    if (paramId === 'fast') return option.value === 'true' ? '开启' : '关闭';
    if (paramId === 'reasoning') {
      const labels = {low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max'};
      return labels[option.value] || option.label || option.value;
    }
    return option.label || option.value;
  }

  function fillParameterSelect(select, model, paramId, value) {
    if (!select) return '';
    select.textContent = '';
    const definition = (model?.parameters || []).find((item) => item.id === paramId);
    const options = definition?.options || [];
    if (!options.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '—';
      select.append(option);
      select.disabled = true;
      return '';
    }
    select.disabled = false;
    for (const option of options) {
      const node = document.createElement('option');
      node.value = option.value;
      node.textContent = parameterOptionLabel(paramId, option);
      node.title = option.value;
      select.append(node);
    }
    const wanted = String(value ?? '');
    const fallback = (model.defaults || []).find((item) => item.id === paramId)?.value || options[0].value;
    const chosen = options.some((option) => option.value === wanted) ? wanted : fallback;
    select.value = chosen;
    return chosen;
  }

  function parameterMap(list) {
    const map = {};
    for (const item of Array.isArray(list) ? list : []) {
      if (item && item.id !== undefined && item.id !== null) map[String(item.id)] = String(item.value ?? '');
    }
    return map;
  }

  function normalizeParameterValues(model, values) {
    const out = {};
    for (const definition of model?.parameters || []) {
      const options = definition.options || [];
      if (!options.length) continue;
      const given = String(values?.[definition.id] ?? '');
      const fallback = (model.defaults || []).find((item) => item.id === definition.id)?.value || options[0].value;
      out[definition.id] = options.some((option) => option.value === given) ? given : fallback;
    }
    return out;
  }

  function buildModelParameters(model, values) {
    const result = [];
    for (const definition of model?.parameters || []) {
      const options = definition.options || [];
      if (!options.length) continue;
      const value = String(values?.[definition.id] ?? '');
      if (options.some((option) => option.value === value)) result.push({id: definition.id, value});
    }
    if (result.length) return result;
    return (model?.defaults || []).map((item) => ({id: item.id, value: item.value}));
  }

  function parseContextTokens(value) {
    const match = /^(\d+(?:\.\d+)?)\s*([kmg])?$/i.exec(String(value ?? '').trim());
    if (!match) return 0;
    const base = Number(match[1]);
    const unit = String(match[2] || '').toLowerCase();
    const multiplier = unit === 'g' ? 1e9 : unit === 'm' ? 1e6 : unit === 'k' ? 1e3 : 1;
    return Math.round(base * multiplier);
  }

  function lastContextTokens(trace) {
    const rounds = (trace?.steps || []).filter((step) => step.kind === 'round' && step.llm);
    for (let index = rounds.length - 1; index >= 0; index -= 1) {
      const value = Number(rounds[index].llm.inputTokens);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return 0;
  }

  function modelForSession(options, session, trace) {
    const models = options?.models || [];
    if (session?.modelId) {
      const found = models.find((model) => model.id === session.modelId);
      if (found) return found;
    }
    const rounds = (trace?.steps || []).filter((step) => step.kind === 'round' && step.llm?.model);
    const traced = rounds.length ? rounds[rounds.length - 1].llm.model : (trace?.conversation?.models?.at(-1) || '');
    if (traced) {
      const found = models.find((model) => model.name === traced || model.id === traced);
      if (found) return found;
    }
    return models.find((model) => model.id === options?.defaultModelId) || models[0] || null;
  }

  function slashTokenAt(input) {
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const match = /(^|\s)\/([^\s/]*)$/.exec(before);
    if (!match) return null;
    const query = match[2];
    return {start: pos - query.length - 1, end: pos, query};
  }

  function slashEntriesFromOptions(options, query, includeModes) {
    const q = String(query || '').toLowerCase();
    const matches = (...values) => !q || values.some((value) => String(value || '').toLowerCase().includes(q));
    const groups = [];
    if (includeModes) {
      const modes = (options?.modes?.length ? options.modes : FALLBACK_MODES)
        .filter((mode) => matches(mode.id, mode.label, mode.hint));
      if (modes.length) {
        groups.push({
          title: '运行模式',
          items: modes.slice(0, 12).map((mode) => ({
            kind: 'mode', name: mode.id, display: `/${mode.id}`, desc: mode.hint || '', tag: '模式', mode: mode.id
          }))
        });
      }
    }
    const commands = (options?.commands || []).filter((command) => matches(command.name, command.description));
    if (commands.length) {
      groups.push({
        title: '命令',
        items: commands.slice(0, 20).map((command) => ({
          kind: 'command', name: command.name, display: `/${command.name}`,
          desc: command.description || '自定义命令', tag: command.sourceLabel || '命令'
        }))
      });
    }
    const skills = (options?.skills || []).filter((skill) => matches(skill.name, skill.description));
    if (skills.length) {
      groups.push({
        title: '技能',
        items: skills.slice(0, 30).map((skill) => ({
          kind: 'skill', name: skill.name, display: `/${skill.name}`,
          desc: skill.description || '技能', tag: skill.sourceLabel || '技能'
        }))
      });
    }
    return groups;
  }

  function setupSlashMenu({input, menu, includeModes = false, optionsFor, onMode = null}) {
    let groups = [];
    let flat = [];
    let active = 0;
    let token = null;
    let seq = 0;
    const close = () => {
      seq += 1;
      token = null;
      groups = [];
      flat = [];
      active = 0;
      menu.hidden = true;
      menu.textContent = '';
    };
    const choose = (entry) => {
      if (!token || !entry) return;
      const value = input.value;
      const before = value.slice(0, token.start);
      const after = value.slice(token.end);
      if (entry.kind === 'mode') {
        input.value = before + after;
        input.setSelectionRange(before.length, before.length);
        close();
        onMode?.(entry.mode);
        input.dispatchEvent(new Event('input', {bubbles: true}));
        input.focus();
        return;
      }
      const insert = `/${entry.name} `;
      input.value = before + insert + after;
      const pos = before.length + insert.length;
      input.setSelectionRange(pos, pos);
      close();
      input.dispatchEvent(new Event('input', {bubbles: true}));
      input.focus();
    };
    const setActive = (index) => {
      if (!flat.length) return;
      active = (index + flat.length) % flat.length;
      for (const button of menu.querySelectorAll('.cx-slash-item')) {
        button.dataset.active = Number(button.dataset.index) === active ? '1' : '0';
      }
      const current = menu.querySelector(`.cx-slash-item[data-index="${active}"]`);
      try { current?.scrollIntoView({block: 'nearest'}); } catch { /* optional */ }
    };
    const render = (options, query) => {
      menu.textContent = '';
      groups = slashEntriesFromOptions(options, query, includeModes);
      flat = groups.flatMap((group) => group.items);
      active = 0;
      if (!flat.length) {
        menu.hidden = false;
        menu.append(el('div', 'cx-slash-empty', query ? `没有匹配「/${query}」的命令或技能` : '暂无可用的命令或技能'));
        return;
      }
      let index = 0;
      for (const group of groups) {
        menu.append(el('div', 'cx-slash-head', group.title));
        for (const entry of group.items) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'cx-slash-item';
          button.dataset.index = String(index);
          button.dataset.kind = entry.kind;
          button.dataset.active = index === 0 ? '1' : '0';
          button.append(el('span', 'cx-slash-name', entry.display));
          if (entry.desc) button.append(el('span', 'cx-slash-desc', entry.desc));
          if (entry.tag) button.append(el('span', 'cx-slash-tag', entry.tag));
          button.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            choose(entry);
          });
          menu.append(button);
          index += 1;
        }
      }
      menu.hidden = false;
    };
    const update = async () => {
      const next = slashTokenAt(input);
      if (!next) { close(); return; }
      token = next;
      const mySeq = ++seq;
      if (menu.hidden) {
        menu.hidden = false;
        menu.textContent = '';
        menu.append(el('div', 'cx-slash-empty', '加载命令与技能…'));
      }
      let options;
      try {
        options = await optionsFor();
      } catch (error) {
        if (mySeq !== seq) return;
        menu.textContent = '';
        menu.append(el('div', 'cx-slash-empty', `读取命令与技能失败：${error?.message || error}`));
        flat = [];
        groups = [];
        token = null;
        return;
      }
      if (mySeq !== seq) return;
      const current = slashTokenAt(input);
      if (!current) { close(); return; }
      token = current;
      render(options, current.query);
    };
    const handleKey = (event) => {
      if (menu.hidden || !flat.length) return false;
      if (event.key === 'ArrowDown') { event.preventDefault(); setActive(active + 1); return true; }
      if (event.key === 'ArrowUp') { event.preventDefault(); setActive(active - 1); return true; }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        if (flat[active]) choose(flat[active]);
        return true;
      }
      if (event.key === 'Escape') { event.preventDefault(); close(); return true; }
      return false;
    };
    input.addEventListener('input', () => { update(); });
    input.addEventListener('blur', () => {
      setTimeout(() => { if (document.activeElement !== input) close(); }, 120);
    });
    return {update, close, handleKey};
  }

  // ---------- custom select picker (replaces native popups on mobile) ----------
  const selectPicker = {
    layer: null,
    pop: null,
    title: null,
    list: null,
    trigger: null,
    select: null,
    items: [],
    active: 0
  };

  function ensureSelectPickerLayer() {
    if (selectPicker.layer) return selectPicker.layer;
    const layer = el('div', 'cx-picker-layer');
    layer.hidden = true;
    const backdrop = el('div', 'cx-picker-backdrop');
    const pop = el('div', 'cx-picker-pop');
    pop.setAttribute('role', 'listbox');
    const head = el('div', 'cx-picker-head');
    const title = el('span', 'cx-picker-title', '选择');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'cx-picker-close';
    close.setAttribute('aria-label', '关闭选择');
    close.append(svgIcon('close'));
    head.append(title, close);
    const list = el('div', 'cx-picker-list');
    pop.append(head, list);
    layer.append(backdrop, pop);
    document.body.append(layer);
    backdrop.addEventListener('click', () => closeSelectPicker());
    close.addEventListener('click', () => closeSelectPicker({restoreFocus: true}));
    pop.addEventListener('keydown', handlePickerKeydown);
    window.addEventListener('resize', () => closeSelectPicker());
    selectPicker.layer = layer;
    selectPicker.pop = pop;
    selectPicker.title = title;
    selectPicker.list = list;
    return layer;
  }

  function selectLabelText(select) {
    const field = select.closest('.cx-field, .cx-tool');
    const label = field?.querySelector('.cx-field-label, :scope > span:first-child');
    return label?.textContent?.trim() || select.getAttribute('aria-label') || '选择';
  }

  function syncSelectTrigger(select) {
    const trigger = select?.__cxPickerTrigger;
    if (!trigger) return;
    const option = select.options[select.selectedIndex] || null;
    const label = trigger.querySelector('.cx-picker-label');
    const text = option ? option.textContent.trim() : '';
    if (label) label.textContent = text || '—';
    trigger.disabled = Boolean(select.disabled);
    trigger.title = option?.title || option?.textContent || '';
    trigger.setAttribute('aria-label', `${selectLabelText(select)}：${text || '—'}`);
  }

  function setPickerActive(index) {
    if (!selectPicker.items.length) return;
    selectPicker.active = (index + selectPicker.items.length) % selectPicker.items.length;
    selectPicker.items.forEach((button, position) => {
      button.dataset.active = position === selectPicker.active ? '1' : '0';
    });
    const active = selectPicker.items[selectPicker.active];
    try {
      active?.focus({preventScroll: true});
      active?.scrollIntoView({block: 'nearest'});
    } catch { /* optional */ }
  }

  function positionSelectPicker() {
    if (!selectPicker.pop || !selectPicker.trigger) return;
    if (isMobileView()) {
      selectPicker.pop.style.removeProperty('left');
      selectPicker.pop.style.removeProperty('top');
      selectPicker.pop.style.removeProperty('width');
      return;
    }
    const rect = selectPicker.trigger.getBoundingClientRect();
    const width = Math.max(rect.width, 190);
    const left = Math.min(window.innerWidth - width - 8, Math.max(8, rect.left));
    selectPicker.pop.style.width = `${width}px`;
    selectPicker.pop.style.left = `${left}px`;
    selectPicker.pop.style.removeProperty('top');
    const height = selectPicker.pop.offsetHeight;
    const below = window.innerHeight - rect.bottom - 6;
    const above = rect.top - 6;
    const top = below >= height || below >= above
      ? Math.min(window.innerHeight - height - 8, rect.bottom + 6)
      : Math.max(8, rect.top - height - 6);
    selectPicker.pop.style.top = `${Math.max(8, top)}px`;
  }

  function closeSelectPicker({restoreFocus = false} = {}) {
    if (!selectPicker.layer || selectPicker.layer.hidden) return;
    const trigger = selectPicker.trigger;
    selectPicker.layer.hidden = true;
    selectPicker.list.textContent = '';
    selectPicker.items = [];
    selectPicker.trigger = null;
    selectPicker.select = null;
    document.body.classList.remove('cx-picker-open');
    if (trigger) {
      trigger.setAttribute('aria-expanded', '0');
      if (restoreFocus) {
        try { trigger.focus({preventScroll: true}); } catch { /* optional */ }
      }
    }
  }

  function choosePicker(index) {
    const select = selectPicker.select;
    const trigger = selectPicker.trigger;
    const option = select?.options[index];
    if (!select || !option || option.disabled) return;
    const changed = select.selectedIndex !== index || select.value !== option.value;
    select.value = option.value;
    syncSelectTrigger(select);
    closeSelectPicker({restoreFocus: true});
    if (changed) select.dispatchEvent(new Event('change', {bubbles: true}));
    else trigger?.focus({preventScroll: true});
  }

  function handlePickerKeydown(event) {
    if (!selectPicker.items.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setPickerActive(selectPicker.active + 1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setPickerActive(selectPicker.active - 1);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setPickerActive(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      setPickerActive(selectPicker.items.length - 1);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const button = selectPicker.items[selectPicker.active];
      if (button) choosePicker(Number(button.dataset.index));
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeSelectPicker({restoreFocus: true});
      return;
    }
    if (event.key === 'Tab') closeSelectPicker();
  }

  function openSelectPicker(select) {
    const trigger = select?.__cxPickerTrigger;
    if (!select || !trigger || select.disabled) return;
    ensureSelectPickerLayer();
    const reopen = !selectPicker.layer.hidden && selectPicker.select === select;
    closeSelectPicker();
    if (reopen) return;
    const options = [...select.options];
    if (!options.length) return;
    selectPicker.select = select;
    selectPicker.trigger = trigger;
    selectPicker.title.textContent = selectLabelText(select);
    selectPicker.list.textContent = '';
    selectPicker.items = [];
    options.forEach((option, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-picker-item';
      button.dataset.index = String(index);
      button.dataset.selected = option.selected ? '1' : '0';
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', option.selected ? 'true' : 'false');
      if (option.disabled) button.disabled = true;
      const text = el('span', 'cx-picker-item-text');
      const labelText = option.textContent.trim() || '—';
      text.append(el('span', 'cx-picker-item-label', labelText));
      const description = option.title && option.title !== labelText && option.title !== option.value ? option.title : '';
      if (description) text.append(el('span', 'cx-picker-item-desc', description));
      const check = el('span', 'cx-picker-check', option.selected ? '✓' : '');
      button.append(text, check);
      button.addEventListener('click', () => choosePicker(index));
      selectPicker.list.append(button);
      selectPicker.items.push(button);
    });
    if (!selectPicker.items.length) {
      selectPicker.list.append(el('div', 'cx-picker-empty', '暂无可选项'));
    }
    selectPicker.layer.hidden = false;
    document.body.classList.add('cx-picker-open');
    trigger.setAttribute('aria-expanded', '1');
    positionSelectPicker();
    let selectedPosition = selectPicker.items.findIndex((button) => button.dataset.selected === '1');
    if (selectedPosition < 0 || selectPicker.items[selectedPosition]?.disabled) {
      selectedPosition = selectPicker.items.findIndex((button) => !button.disabled);
    }
    requestAnimationFrame(() => setPickerActive(Math.max(0, selectedPosition)));
  }

  function setupSelectPickers() {
    for (const select of document.querySelectorAll('select.cx-select, select.cx-tool-select')) {
      if (select.__cxPickerTrigger) continue;
      const inline = select.classList.contains('cx-tool-select');
      const wrapper = el('div', inline ? 'cx-picker cx-picker-inline' : 'cx-picker cx-picker-block');
      select.parentNode?.insertBefore(wrapper, select);
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = inline ? 'cx-picker-trigger cx-tool-picker' : 'cx-picker-trigger';
      trigger.setAttribute('aria-haspopup', 'listbox');
      trigger.setAttribute('aria-expanded', '0');
      const label = el('span', 'cx-picker-label', '');
      const caret = el('span', 'cx-picker-caret');
      caret.append(svgIcon('chevron'));
      trigger.append(label, caret);
      select.classList.add('cx-picker-native');
      select.setAttribute('aria-hidden', 'true');
      select.tabIndex = -1;
      wrapper.append(select, trigger);
      select.__cxPickerTrigger = trigger;
      trigger.addEventListener('click', () => openSelectPicker(select));
      trigger.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          openSelectPicker(select);
        }
      });
      try {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
        if (descriptor?.get && descriptor?.set) {
          Object.defineProperty(select, 'value', {
            configurable: true,
            get() { return descriptor.get.call(this); },
            set(next) {
              descriptor.set.call(this, next);
              syncSelectTrigger(this);
            }
          });
        }
      } catch { /* MutationObserver still keeps the label in sync */ }
      select.addEventListener('change', () => syncSelectTrigger(select));
      const observer = new MutationObserver(() => syncSelectTrigger(select));
      observer.observe(select, {childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled']});
      syncSelectTrigger(select);
      queueMicrotask(() => syncSelectTrigger(select));
    }
  }

  function slashNamesFromText(text, options) {
    const skillNames = new Set((options?.skills || []).map((skill) => skill.name));
    const commandNames = new Set((options?.commands || []).map((command) => command.name));
    const skills = new Set();
    const commands = new Set();
    const re = /(^|\s)\/([^\s/]+)(?=\s|$)/g;
    let match;
    while ((match = re.exec(String(text || '')))) {
      const name = match[2];
      if (skillNames.has(name)) skills.add(name);
      else if (commandNames.has(name)) commands.add(name);
    }
    return {skills: [...skills], commands: [...commands]};
  }

  function composerContext() {
    const trace = state.data?.trace;
    if (!trace || !trace.conversation) return null;
    const nav = trace.navigation || {};
    const subagent = nav.mode === 'subagent' || Boolean(trace.conversation.subagent);
    return {
      trace,
      subagent,
      conversationId: trace.conversation.id || state.data?.selected || '',
      workspace: trace.conversation.workspace || ''
    };
  }

  function traceIsRunning(trace) {
    if (!trace) return false;
    if (trace.conversation?.status === 'running') return true;
    return Boolean(trace.live && trace.live.state && trace.live.state !== 'idle');
  }

  function loadConversationMode(conversationId) {
    try {
      const map = JSON.parse(localStorage.getItem('bridge-execution-conversation-modes') || '{}');
      const saved = map && typeof map === 'object' ? map[conversationId] : '';
      return FALLBACK_MODES.some((mode) => mode.id === saved) ? saved : 'agent';
    } catch { return 'agent'; }
  }

  function saveConversationMode(conversationId, mode) {
    if (!conversationId) return;
    try {
      const current = JSON.parse(localStorage.getItem('bridge-execution-conversation-modes') || '{}');
      const map = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
      map[conversationId] = mode;
      localStorage.setItem('bridge-execution-conversation-modes', JSON.stringify(map));
    } catch { /* storage is optional */ }
  }

  function populateComposerModes(modes) {
    const select = $('composerMode');
    if (!select) return;
    const list = modes?.length ? modes : FALLBACK_MODES;
    if (!list.some((mode) => mode.id === state.composerMode)) state.composerMode = 'agent';
    select.textContent = '';
    for (const mode of list) {
      const option = document.createElement('option');
      option.value = mode.id;
      option.textContent = mode.label;
      option.title = mode.hint || '';
      select.append(option);
    }
    select.value = state.composerMode;
  }

  function composerUsageInfo(trace = null) {
    const contextTrace = trace || state.data?.trace;
    if (!contextTrace) return {hasTrace: false, used: 0, limit: 0, pct: 0, label: '', level: ''};
    const used = lastContextTokens(contextTrace);
    const limit = parseContextTokens(state.composerParameters.context || '');
    const label = $('composerContext')?.selectedOptions?.[0]?.textContent?.trim() || (limit ? tokenText(limit) : '');
    const pct = limit ? (used / limit) * 100 : 0;
    return {hasTrace: true, used, limit, pct, label, level: pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : ''};
  }

  function contextPctText(pct) {
    if (!Number.isFinite(pct) || pct <= 0) return '0%';
    if (pct < 1) return `${pct.toFixed(pct < 0.1 ? 2 : 1)}%`;
    if (pct < 10) return `${pct.toFixed(1)}%`;
    return `${Math.round(pct)}%`;
  }

  function composerUsageSummary(trace = null) {
    const info = composerUsageInfo(trace);
    if (!info.hasTrace) return '上下文 —';
    if (!info.limit) return info.used ? `上下文 ${tokenText(info.used)}` : '上下文 —';
    return `上下文 ${tokenText(info.used)} / ${info.label} · ${contextPctText(info.pct)}`;
  }

  function renderContextRing(button, info) {
    if (!button) return;
    button.textContent = '';
    const hasData = Boolean(info.hasTrace && info.limit);
    const pct = hasData ? info.pct : 0;
    const clamped = Math.max(0, Math.min(100, pct));
    button.dataset.level = info.level || '';
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 32 32');
    svg.setAttribute('aria-hidden', 'true');
    const radius = 13;
    const circumference = 2 * Math.PI * radius;
    const track = document.createElementNS(ns, 'circle');
    track.setAttribute('class', 'cx-context-ring-track');
    track.setAttribute('cx', '16');
    track.setAttribute('cy', '16');
    track.setAttribute('r', String(radius));
    const arc = document.createElementNS(ns, 'circle');
    arc.setAttribute('class', 'cx-context-ring-arc');
    arc.setAttribute('cx', '16');
    arc.setAttribute('cy', '16');
    arc.setAttribute('r', String(radius));
    arc.setAttribute('stroke-dasharray', circumference.toFixed(2));
    arc.setAttribute('stroke-dashoffset', (circumference * (1 - clamped / 100)).toFixed(2));
    if (!hasData) arc.style.opacity = '0';
    svg.append(track, arc);
    button.append(svg);
    const ringPct = !hasData ? '—' : pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
    button.append(el('span', 'cx-context-ring-text', ringPct));
    button.setAttribute('aria-label', hasData ? `上下文占用 ${contextPctText(pct)}，点击查看详情` : '上下文占用，点击查看详情');
  }

  function updateContextPopover(info) {
    const used = $('composerUsageUsed');
    const limit = $('composerUsageLimit');
    const pct = $('composerUsagePct');
    if (used) used.textContent = info.hasTrace ? `${countText(info.used)} tokens` : '—';
    if (limit) limit.textContent = info.limit ? `${info.label || tokenText(info.limit)} · ${countText(info.limit)} tokens` : '—';
    if (pct) pct.textContent = info.hasTrace && info.limit ? contextPctText(info.pct) : '—';
  }

  function updateComposerUsage(trace = null) {
    const info = composerUsageInfo(trace);
    const ring = $('composerUsage');
    if (ring) {
      renderContextRing(ring, info);
      ring.title = '点击查看上下文详情';
    }
    updateContextPopover(info);
    const settingsUsage = $('composerSettingsUsage');
    if (settingsUsage) settingsUsage.textContent = composerUsageSummary(trace);
    updateMobileComposerSummary();
    updateFullscreenMeta();
  }

  function updateMobileComposerSummary() {
    const button = $('composerSettingsOpen');
    if (!button) return;
    button.textContent = '';
    const modeLabel = FALLBACK_MODES.find((mode) => mode.id === state.composerMode)?.label || state.composerMode || 'Agent';
    const selectedText = (id, fallback) => {
      const select = $(id);
      const text = select?.selectedOptions?.[0]?.textContent?.trim();
      return text || fallback || '—';
    };
    const model = selectedText('composerModel', state.composerModel);
    const context = selectedText('composerContext', state.composerParameters.context);
    const effort = selectedText('composerEffort', state.composerParameters.reasoning);
    const fastText = selectedText('composerFast', state.composerParameters.fast === 'true' ? '开启' : state.composerParameters.fast === 'false' ? '关闭' : '');
    const fast = fastText === '关闭' ? 'Fast 关' : fastText === '开启' ? 'Fast 开' : (fastText || 'Fast —');
    const parts = [modeLabel, model, context, effort, fast];
    for (const text of parts) button.append(el('span', 'cx-summary-pill', text));
    const chevron = el('span', 'cx-composer-summary-chevron');
    chevron.append(svgIcon('chevron'));
    button.append(chevron);
    button.title = `调整运行模式、模型与参数（${parts.join(' · ')}）`;
  }

  function renderComposerSettings() {
    const modal = $('composerSettingsModal');
    if (!modal || modal.hidden) return;
    const options = state.composerOptions;
    const modes = options?.modes?.length ? options.modes : FALLBACK_MODES;
    if (!modes.some((mode) => mode.id === state.composerMode)) state.composerMode = 'agent';
    const modeBox = $('composerSettingsModes');
    modeBox.textContent = '';
    for (const mode of modes) {
      const button = el('button', 'cx-mode-pick', mode.label);
      button.type = 'button';
      button.dataset.mode = mode.id;
      button.dataset.active = state.composerMode === mode.id ? '1' : '0';
      button.title = mode.hint || '';
      button.addEventListener('click', () => {
        state.composerMode = mode.id;
        for (const child of modeBox.children) child.dataset.active = child.dataset.mode === mode.id ? '1' : '0';
        const select = $('composerMode');
        if (select) select.value = mode.id;
        saveConversationMode(state.composerConversation, state.composerMode);
        updateComposerUsage();
      });
      modeBox.append(button);
    }
    const modelSelect = $('composerSettingsModel');
    modelSelect.textContent = '';
    const models = options?.models || [];
    if (!models.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = options?.error || '未读取到可用模型';
      modelSelect.append(option);
      modelSelect.disabled = true;
    } else {
      modelSelect.disabled = false;
      for (const model of models) {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = model.name;
        option.title = model.tagline ? `${model.name} · ${model.tagline}` : model.name;
        modelSelect.append(option);
      }
      modelSelect.value = state.composerModel;
    }
    const model = models.find((item) => item.id === state.composerModel) || null;
    for (const [fieldId, paramId] of COMPOSER_SETTINGS_PARAM_FIELDS) {
      fillParameterSelect($(fieldId), model, paramId, state.composerParameters[paramId]);
    }
    const usage = $('composerSettingsUsage');
    if (usage) usage.textContent = composerUsageSummary();
  }

  function openComposerSettings() {
    const modal = $('composerSettingsModal');
    if (!modal) return;
    closeSelectPicker();
    modal.hidden = false;
    renderComposerSettings();
  }

  function closeComposerSettings() {
    closeSelectPicker();
    const modal = $('composerSettingsModal');
    if (modal) modal.hidden = true;
    updateComposerUsage();
  }

  function fullscreenSource() {
    return state.fullscreenMode === 'newSession' ? $('newSessionPrompt') : $('composerInput');
  }

  function updateFullscreenMeta() {
    const meta = $('composerFullscreenMeta');
    if (!meta) return;
    const selectedText = (id, fallback) => {
      const select = $(id);
      const text = select?.selectedOptions?.[0]?.textContent?.trim();
      return text || fallback || '—';
    };
    const fastLabel = (value) => {
      const text = selectedText(value.id, value.fallback);
      return text === '关闭' ? '关' : text === '开启' ? '开' : (text || '—');
    };
    if (state.fullscreenMode === 'newSession') {
      const modeLabel = FALLBACK_MODES.find((mode) => mode.id === state.newSessionMode)?.label || state.newSessionMode || 'Agent';
      const workspace = ($('newSessionWorkspace')?.value || state.newSessionWorkspace || '').trim();
      const workspaceLabel = workspace ? shortWorkspaceName(workspace) : '未选择工作区';
      const model = selectedText('newSessionModel', state.newSessionModel);
      const context = selectedText('newSessionContext', state.newSessionParameters.context);
      const effort = selectedText('newSessionEffort', state.newSessionParameters.reasoning);
      const fast = fastLabel({
        id: 'newSessionFast',
        fallback: state.newSessionParameters.fast === 'true' ? '开启' : state.newSessionParameters.fast === 'false' ? '关闭' : ''
      });
      meta.textContent = `${workspaceLabel} · ${modeLabel} · ${model} · 上下文 ${context} · 推理 ${effort} · Fast ${fast}`;
      return;
    }
    const modeLabel = FALLBACK_MODES.find((mode) => mode.id === state.composerMode)?.label || state.composerMode || 'Agent';
    const model = selectedText('composerModel', state.composerModel);
    const context = selectedText('composerContext', state.composerParameters.context);
    const effort = selectedText('composerEffort', state.composerParameters.reasoning);
    const fast = fastLabel({
      id: 'composerFast',
      fallback: state.composerParameters.fast === 'true' ? '开启' : state.composerParameters.fast === 'false' ? '关闭' : ''
    });
    meta.textContent = `${modeLabel} · ${model} · 上下文 ${context} · 推理 ${effort} · Fast ${fast}`;
  }

  function updateFullscreenAction() {
    const button = $('composerFullscreenSend');
    if (!button) return;
    if (state.fullscreenMode === 'newSession') {
      button.textContent = state.newSessionSending ? '创建中…' : '开始会话';
      button.disabled = state.newSessionSending;
    } else {
      button.textContent = '发送';
      button.disabled = state.composerSending;
    }
  }

  function openFullscreen(mode) {
    if (mode === 'newSession') {
      if (!state.newSessionOpen) return;
    } else {
      const context = composerContext();
      if (!context || context.subagent || state.pendingConversation) return;
    }
    const overlay = $('composerFullscreen');
    const input = $('composerFullscreenInput');
    if (!overlay || !input) return;
    closeSelectPicker();
    state.fullscreenMode = mode;
    const source = fullscreenSource();
    const pop = $('composerUsagePop');
    if (pop) pop.hidden = true;
    composerSlash?.close();
    newSessionSlash?.close();
    input.value = source?.value || '';
    const title = $('composerFullscreenTitle');
    if (title) title.textContent = mode === 'newSession' ? '全屏输入提示词' : '全屏输入';
    input.placeholder = mode === 'newSession' ? '输入提示词；/ 选择命令或技能' : '输入消息；/ 选择命令或技能';
    input.title = mode === 'newSession' ? 'Ctrl/⌘ + Enter 开始会话，Esc 退出全屏' : 'Ctrl/⌘ + Enter 发送，Esc 退出全屏';
    const note = $('composerFullscreenNote');
    if (note) {
      note.hidden = true;
      note.textContent = '';
    }
    updateFullscreenMeta();
    updateFullscreenAction();
    overlay.hidden = false;
    document.body.classList.add('cx-fullscreen-open');
    composerFullscreenSlash?.close();
    setTimeout(() => input.focus(), 30);
  }

  function openFullscreenInput() {
    openFullscreen('composer');
  }

  function openNewSessionFullscreen() {
    openFullscreen('newSession');
  }

  function closeFullscreenInput({sync = true} = {}) {
    const overlay = $('composerFullscreen');
    if (!overlay || overlay.hidden) return;
    if (sync) {
      const input = $('composerFullscreenInput');
      const source = fullscreenSource();
      if (input && source) {
        source.value = input.value;
        if (state.fullscreenMode === 'composer') syncComposerHeight();
      }
    }
    composerFullscreenSlash?.close();
    overlay.hidden = true;
    document.body.classList.remove('cx-fullscreen-open');
  }

  async function sendFullscreenMessage() {
    if (state.fullscreenMode === 'newSession') {
      if (state.newSessionSending) return;
      const input = $('composerFullscreenInput');
      const source = $('newSessionPrompt');
      if (!input || !source) return;
      if (!input.value.trim()) {
        input.focus();
        return;
      }
      source.value = input.value;
      const note = $('composerFullscreenNote');
      if (note) {
        note.hidden = true;
        note.textContent = '';
      }
      newSessionSlash?.close();
      const created = await submitNewSession();
      if (created) return;
      const error = $('newSessionError');
      if (error && !error.hidden && error.textContent && note) {
        note.hidden = false;
        note.textContent = error.textContent;
      }
      updateFullscreenAction();
      return;
    }
    if (state.composerSending) return;
    const fullscreenInput = $('composerFullscreenInput');
    const source = $('composerInput');
    if (!fullscreenInput || !source) return;
    if (!fullscreenInput.value.trim()) {
      fullscreenInput.focus();
      return;
    }
    source.value = fullscreenInput.value;
    syncComposerHeight();
    const note = $('composerFullscreenNote');
    if (note) {
      note.hidden = true;
      note.textContent = '';
    }
    await sendComposerMessage({fromFullscreen: true});
  }

  function applyComposerModel(model, values) {
    const normalized = normalizeParameterValues(model, values);
    const next = {};
    for (const [fieldId, paramId] of COMPOSER_PARAM_FIELDS) {
      const select = $(fieldId);
      const chosen = fillParameterSelect(select, model, paramId, normalized[paramId]);
      if (chosen) next[paramId] = chosen;
    }
    state.composerParameters = next;
    updateComposerUsage();
  }

  function readComposerParameterValues() {
    const values = {};
    for (const [fieldId, paramId] of COMPOSER_PARAM_FIELDS) {
      const value = $(fieldId)?.value;
      if (value !== undefined) values[paramId] = value;
    }
    return values;
  }

  async function loadComposerOptions(conversationId, workspace) {
    let options;
    try {
      options = await loadOptions({conversation: conversationId, workspace});
    } catch (error) {
      if (state.composerConversation !== conversationId) return;
      state.composerOptions = {available: false, models: [], modes: FALLBACK_MODES, error: String(error?.message || error)};
      populateComposerModes(FALLBACK_MODES);
      const modelSelect = $('composerModel');
      if (modelSelect) {
        modelSelect.textContent = '';
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '读取模型失败';
        modelSelect.append(option);
        modelSelect.disabled = true;
      }
      state.composerModel = '';
      applyComposerModel(null, {});
      return;
    }
    if (state.composerConversation !== conversationId) return;
    state.composerOptions = options;
    if (options.session?.mode && FALLBACK_MODES.some((mode) => mode.id === options.session.mode)) {
      state.composerMode = options.session.mode;
      saveConversationMode(conversationId, state.composerMode);
    }
    populateComposerModes(options.modes?.length ? options.modes : FALLBACK_MODES);
    const context = composerContext();
    const trace = context?.conversationId === conversationId ? context.trace : state.data?.trace;
    const models = options.models || [];
    const modelSelect = $('composerModel');
    if (modelSelect) {
      modelSelect.textContent = '';
      if (!models.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = options.error || '未读取到模型';
        modelSelect.append(option);
        modelSelect.disabled = true;
        state.composerModel = '';
        applyComposerModel(null, {});
      } else {
        modelSelect.disabled = false;
        for (const model of models) {
          const option = document.createElement('option');
          option.value = model.id;
          option.textContent = model.name;
          option.title = model.tagline ? `${model.name} · ${model.tagline}` : model.name;
          modelSelect.append(option);
        }
        const chosen = modelForSession(options, options.session || null, trace);
        state.composerModel = chosen?.id || '';
        modelSelect.value = state.composerModel;
        let values = parameterMap(chosen?.defaults || []);
        if (chosen && options.session?.modelId === chosen.id && Array.isArray(options.session.parameters)) {
          values = parameterMap(options.session.parameters);
        }
        applyComposerModel(chosen, values);
      }
    }
    updateComposerUsage(trace);
    renderComposerSettings();
  }

  function ensureComposerControls(context) {
    if (state.composerConversation !== context.conversationId) {
      state.composerConversation = context.conversationId;
      state.composerOptions = null;
      state.composerModel = '';
      state.composerParameters = {};
      state.composerMode = loadConversationMode(context.conversationId);
      populateComposerModes(FALLBACK_MODES);
      const modelSelect = $('composerModel');
      if (modelSelect) {
        modelSelect.textContent = '';
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '读取模型…';
        modelSelect.append(option);
        modelSelect.disabled = true;
      }
      for (const [fieldId] of COMPOSER_PARAM_FIELDS) {
        const select = $(fieldId);
        if (!select) continue;
        select.textContent = '';
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '—';
        select.append(option);
        select.disabled = true;
      }
      loadComposerOptions(context.conversationId, context.workspace);
    }
  }

  function setComposerNote(text, kind = 'info') {
    state.composerNote = String(text || '');
    state.composerNoteKind = kind;
    updateComposer();
  }

  function syncComposerHeight() {
    const input = $('composerInput');
    if (!input) return;
    input.style.height = 'auto';
    const max = isMobileView() ? 108 : 132;
    input.style.height = `${Math.min(Math.max(input.scrollHeight, 24), max)}px`;
  }

  function updateComposer() {
    const box = $('composer');
    if (!box) return;
    const context = state.pendingConversation ? null : composerContext();
    const visible = Boolean(context && !context.subagent);
    box.hidden = !visible;
    if (!visible) {
      composerSlash?.close();
      closeComposerSettings();
      closeFullscreenInput({sync: false});
      const pop = $('composerUsagePop');
      if (pop) pop.hidden = true;
      return;
    }
    ensureComposerControls(context);
    const running = traceIsRunning(context.trace);
    const stop = $('composerStop');
    if (stop) {
      stop.hidden = !running;
      stop.disabled = state.interrupting;
      stop.textContent = state.interrupting ? '停止中…' : '■ 停止';
    }
    const send = $('composerSend');
    if (send) send.disabled = state.composerSending;
    updateFullscreenAction();
    const note = $('composerNote');
    if (note) {
      note.hidden = !state.composerNote;
      note.textContent = state.composerNote;
      note.dataset.kind = state.composerNoteKind || '';
    }
    updateComposerUsage(context.trace);
  }

  async function sendComposerMessage({fromFullscreen = false} = {}) {
    if (state.composerSending) return;
    const context = composerContext();
    if (!context || context.subagent || state.pendingConversation) return;
    const input = $('composerInput');
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    state.composerSending = true;
    state.composerNote = '';
    updateComposer();
    try {
      let options = state.composerOptions;
      if (!options) {
        try { options = await loadOptions({conversation: context.conversationId, workspace: context.workspace}); } catch { options = null; }
      }
      const names = slashNamesFromText(text, options);
      const models = options?.models || [];
      const model = models.find((item) => item.id === state.composerModel)
        || modelForSession(options || {models: []}, options?.session || null, context.trace);
      const parameterValues = readComposerParameterValues();
      const parameters = model ? buildModelParameters(model, parameterValues) : [];
      const body = {
        conversation: context.conversationId,
        text,
        workspace: context.workspace,
        mode: state.composerMode,
        ...names
      };
      if (model) {
        body.modelId = model.id;
        body.parameters = parameters;
      }
      const result = await apiJson('api/execution/message', {method: 'POST', body});
      saveConversationMode(context.conversationId, state.composerMode);
      input.value = '';
      syncComposerHeight();
      composerSlash?.close();
      if (fromFullscreen) {
        const fullInput = $('composerFullscreenInput');
        if (fullInput) fullInput.value = '';
        closeFullscreenInput({sync: false});
      }
      const queued = /QUEUE/i.test(String(result.deliveredAs || ''));
      setComposerNote(queued ? '已发送；当前回合仍在运行，消息已排队' : '已发送');
      pollSoon();
      requestAnimationFrame(() => { scrollToLatest(false); scheduleJump(); });
    } catch (error) {
      if (fromFullscreen) {
        const note = $('composerFullscreenNote');
        if (note) {
          note.hidden = false;
          note.textContent = String(error?.message || error);
        }
      } else {
        setComposerNote(String(error?.message || error), 'error');
      }
    } finally {
      state.composerSending = false;
      updateComposer();
    }
  }

  async function stopConversation() {
    if (state.interrupting) return;
    const context = composerContext();
    if (!context) return;
    state.interrupting = true;
    updateComposer();
    try {
      const result = await apiJson('api/execution/interrupt', {
        method: 'POST',
        body: {conversation: context.conversationId}
      });
      if (result.interrupted) setComposerNote('已请求停止当前回合');
      else setComposerNote(result.reason === 'not_running' ? '当前没有运行中的回合' : '未能停止当前回合', 'error');
      pollSoon();
    } catch (error) {
      setComposerNote(String(error?.message || error), 'error');
    } finally {
      state.interrupting = false;
      updateComposer();
    }
  }

  function workspaceChoices() {
    const list = [];
    const seen = new Set();
    const projects = state.data?.projects || [];
    const current = state.data?.trace?.conversation?.workspace || '';
    const add = (workspace, label) => {
      const value = String(workspace || '').trim();
      if (!value || seen.has(value)) return;
      seen.add(value);
      list.push({workspace: value, label: label || shortWorkspaceName(value)});
    };
    if (current) add(current, projects.find((project) => project.path === current)?.name);
    for (const project of projects) if (project.path) add(project.path, project.name);
    return list;
  }

  function renderNewSessionModes(modes) {
    const box = $('newSessionModes');
    if (!box) return;
    const list = modes?.length ? modes : FALLBACK_MODES;
    if (!list.some((mode) => mode.id === state.newSessionMode)) state.newSessionMode = list[0].id;
    box.textContent = '';
    for (const mode of list) {
      const button = el('button', 'cx-mode-pick', mode.label);
      button.type = 'button';
      button.dataset.mode = mode.id;
      button.dataset.active = state.newSessionMode === mode.id ? '1' : '0';
      button.title = mode.hint || '';
      button.addEventListener('click', () => {
        state.newSessionMode = mode.id;
        for (const child of box.children) child.dataset.active = child.dataset.mode === mode.id ? '1' : '0';
        saveNewSessionPrefs();
        updateFullscreenMeta();
      });
      box.append(button);
    }
  }

  function updateNewSessionWorkspaceHint() {
    const hint = $('newSessionWorkspacePath');
    if (!hint) return;
    const value = state.newSessionWorkspace.trim();
    const known = value && workspaceChoices().some((item) => item.workspace === value);
    hint.textContent = value && !known ? '自定义工作区路径（需为已存在的绝对路径）' : '';
    hint.hidden = !hint.textContent;
  }

  function renderWorkspaceMenu(useQuery = true) {
    const menu = $('newSessionWorkspaceMenu');
    if (!menu) return;
    const choices = workspaceChoices();
    const query = useQuery ? state.newSessionWorkspace.trim().toLowerCase() : '';
    const filtered = choices.filter((item) => !query
      || item.workspace.toLowerCase().includes(query)
      || item.label.toLowerCase().includes(query));
    menu.textContent = '';
    if (!filtered.length) {
      menu.append(el('div', 'cx-workspace-empty', choices.length
        ? '没有匹配的已有工作区，可直接输入绝对路径'
        : '暂无已有工作区，请输入绝对路径'));
      return;
    }
    for (const item of filtered) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cx-workspace-item';
      button.append(
        el('span', 'cx-workspace-name', workspaceBaseName(item.workspace) || item.label),
        el('span', 'cx-workspace-path', item.workspace)
      );
      button.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        chooseWorkspace(item.workspace);
      });
      menu.append(button);
    }
  }

  function openWorkspaceMenu(useQuery = false) {
    const menu = $('newSessionWorkspaceMenu');
    if (!menu) return;
    renderWorkspaceMenu(useQuery);
    menu.hidden = false;
  }

  function closeWorkspaceMenu() {
    const menu = $('newSessionWorkspaceMenu');
    if (menu) menu.hidden = true;
  }

  function chooseWorkspace(workspace) {
    const input = $('newSessionWorkspace');
    state.newSessionWorkspace = String(workspace || '').trim();
    if (input) input.value = state.newSessionWorkspace;
    updateNewSessionWorkspaceHint();
    closeWorkspaceMenu();
    state.newSessionOptions = null;
    newSessionSlash?.close();
    saveNewSessionPrefs();
    updateFullscreenMeta();
    refreshNewSessionOptions();
  }

  function fillNewSessionWorkspaces() {
    const input = $('newSessionWorkspace');
    if (!input) return;
    const choices = workspaceChoices();
    if (!state.newSessionWorkspace.trim()) state.newSessionWorkspace = choices[0]?.workspace || '';
    input.value = state.newSessionWorkspace;
    updateNewSessionWorkspaceHint();
    closeWorkspaceMenu();
  }

  function applyNewSessionModelParams(options, values = null) {
    const model = (options?.models || []).find((item) => item.id === state.newSessionModel) || null;
    const source = values || state.newSessionParameters || {};
    const normalized = model ? normalizeParameterValues(model, source) : {};
    const next = {};
    for (const [fieldId, paramId] of NEW_SESSION_PARAM_FIELDS) {
      const chosen = fillParameterSelect($(fieldId), model, paramId, normalized[paramId]);
      if (chosen) next[paramId] = chosen;
    }
    state.newSessionParameters = next;
  }

  function fillNewSessionModels(options) {
    const select = $('newSessionModel');
    if (!select) return;
    select.textContent = '';
    const models = options?.models || [];
    if (!models.length) {
      const option = el('option', '', options?.error || '未读取到可用模型');
      option.value = '';
      option.disabled = true;
      select.append(option);
      select.disabled = true;
      state.newSessionModel = '';
      applyNewSessionModelParams(options);
      return;
    }
    select.disabled = false;
    for (const model of models) {
      const option = el('option', '', model.name);
      option.value = model.id;
      option.title = model.tagline ? `${model.name} · ${model.tagline}` : model.name;
      select.append(option);
    }
    const preferred = models.find((model) => model.id === state.newSessionModel)
      || models.find((model) => model.id === options.defaultModelId)
      || models[0];
    state.newSessionModel = preferred.id;
    select.value = preferred.id;
    applyNewSessionModelParams(options);
  }

  function saveNewSessionPrefs() {
    try {
      localStorage.setItem('bridge-execution-new-session', JSON.stringify({
        mode: state.newSessionMode,
        model: state.newSessionModel,
        workspace: state.newSessionWorkspace,
        parameters: state.newSessionParameters || {}
      }));
    } catch { /* storage is optional */ }
  }

  function loadNewSessionPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem('bridge-execution-new-session') || '{}');
      if (saved && typeof saved === 'object') {
        if (FALLBACK_MODES.some((mode) => mode.id === saved.mode)) state.newSessionMode = saved.mode;
        if (typeof saved.model === 'string') state.newSessionModel = saved.model;
        if (typeof saved.workspace === 'string') state.newSessionWorkspace = saved.workspace;
        if (saved.parameters && typeof saved.parameters === 'object' && !Array.isArray(saved.parameters)) {
          state.newSessionParameters = {...saved.parameters};
        }
      }
    } catch { /* storage is optional */ }
  }

  function showNewSessionError(message) {
    const box = $('newSessionError');
    if (!box) return;
    box.hidden = !message;
    box.textContent = message || '';
  }

  async function refreshNewSessionOptions() {
    const workspace = $('newSessionWorkspace')?.value ?? state.newSessionWorkspace;
    state.newSessionWorkspace = workspace;
    updateNewSessionWorkspaceHint();
    showNewSessionError('');
    let options;
    try {
      options = await loadOptions({workspace});
    } catch (error) {
      options = {available: false, modes: FALLBACK_MODES, models: [], skills: [], commands: [], error: String(error?.message || error)};
    }
    if (!state.newSessionOpen) return;
    state.newSessionOptions = options;
    renderNewSessionModes(options.modes?.length ? options.modes : FALLBACK_MODES);
    fillNewSessionModels(options);
    if (!options.available && options.error) showNewSessionError(options.error);
    updateFullscreenMeta();
  }

  function openNewSession() {
    if (!state.data) return;
    state.newSessionOpen = true;
    state.newSessionSending = false;
    state.newSessionOptions = null;
    showNewSessionError('');
    const modal = $('newSessionModal');
    if (!modal) return;
    closeComposerSettings();
    closeFullscreenInput({sync: false});
    closeSelectPicker();
    state.fullscreenMode = 'composer';
    modal.hidden = false;
    fillNewSessionWorkspaces();
    renderNewSessionModes(FALLBACK_MODES);
    const modelSelect = $('newSessionModel');
    if (modelSelect) {
      modelSelect.textContent = '';
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '正在读取模型…';
      modelSelect.append(option);
      modelSelect.disabled = true;
    }
    for (const [fieldId] of NEW_SESSION_PARAM_FIELDS) {
      const select = $(fieldId);
      if (!select) continue;
      select.textContent = '';
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '—';
      select.append(option);
      select.disabled = true;
    }
    const error = $('newSessionError');
    if (error) error.hidden = true;
    const prompt = $('newSessionPrompt');
    if (prompt) prompt.value = '';
    const submit = $('newSessionSubmit');
    if (submit) {
      submit.disabled = false;
      submit.textContent = '开始会话';
    }
    newSessionSlash?.close();
    refreshNewSessionOptions();
    if (!isMobileView()) setTimeout(() => prompt?.focus(), 20);
  }

  function closeNewSession() {
    if (state.newSessionSending) return;
    state.newSessionOpen = false;
    newSessionSlash?.close();
    closeWorkspaceMenu();
    closeSelectPicker();
    const overlay = $('composerFullscreen');
    if (state.fullscreenMode === 'newSession' && overlay && !overlay.hidden) closeFullscreenInput({sync: false});
    state.fullscreenMode = 'composer';
    const modal = $('newSessionModal');
    if (modal) modal.hidden = true;
  }

  async function submitNewSession() {
    if (state.newSessionSending) return false;
    const prompt = $('newSessionPrompt');
    const overlay = $('composerFullscreen');
    const fullInput = $('composerFullscreenInput');
    if (prompt && overlay && !overlay.hidden && state.fullscreenMode === 'newSession' && fullInput) {
      prompt.value = fullInput.value;
    }
    const text = prompt?.value.trim() || '';
    const workspace = $('newSessionWorkspace')?.value || state.newSessionWorkspace;
    const modelId = $('newSessionModel')?.value || state.newSessionModel;
    if (!workspace) { showNewSessionError('请选择工作区'); return false; }
    if (!text) { showNewSessionError('请输入提示词'); return false; }
    if (!modelId) { showNewSessionError('请选择模型'); return false; }
    state.newSessionSending = true;
    showNewSessionError('');
    const submit = $('newSessionSubmit');
    if (submit) {
      submit.disabled = true;
      submit.textContent = '创建中…';
    }
    updateFullscreenAction();
    try {
      let options = state.newSessionOptions;
      if (!options) {
        try { options = await loadOptions({workspace}); } catch { options = null; }
      }
      const names = slashNamesFromText(text, options);
      const modelDef = (options?.models || []).find((item) => item.id === modelId) || null;
      const parameters = modelDef ? buildModelParameters(modelDef, state.newSessionParameters) : [];
      const result = await apiJson('api/execution/sessions/new', {
        method: 'POST',
        body: {workspace, mode: state.newSessionMode, modelId, parameters, text, ...names}
      });
      state.newSessionSending = false;
      saveNewSessionPrefs();
      saveConversationMode(result.conversationId, state.newSessionMode);
      closeNewSession();
      if (result.ready === false) openPendingConversation(result.conversationId);
      else navigateTo(result.conversationId);
      pollSoon();
      return true;
    } catch (error) {
      state.newSessionSending = false;
      if (submit) {
        submit.disabled = false;
        submit.textContent = '开始会话';
      }
      showNewSessionError(String(error?.message || error));
      updateFullscreenAction();
      return false;
    }
  }

  function openPendingConversation(conversationId) {
    if (!conversationId) return;
    state.follow = false;
    const follow = $('followToggle');
    if (follow) follow.checked = false;
    state.conversation = conversationId;
    state.etag = '';
    state.firstRender = true;
    state.detailScroll = 0;
    state.focusReturn = null;
    state.pane = 'detail';
    state.pendingConversation = conversationId;
    state.pendingStarted = Date.now();
    applyPane();
    syncUrl();
    pollSoon();
    try { window.scrollTo({top: 0, behavior: 'auto'}); } catch { window.scrollTo(0, 0); }
  }

  function renderPendingState(data) {
    if (!state.pendingConversation) return false;
    if (Date.now() - state.pendingStarted > 25000) {
      state.pendingConversation = '';
      return false;
    }
    renderNotice(data);
    renderSessions(data);
    updateCloseListButton();
    if (data.selected === state.pendingConversation) {
      state.pendingConversation = '';
      return false;
    }
    const badge = $('crumbMode');
    if (badge) badge.hidden = true;
    const switchMain = $('switchMain');
    if (switchMain) switchMain.hidden = true;
    const crumb = $('crumb');
    if (crumb) {
      crumb.textContent = '';
      crumb.append(el('span', 'cx-crumb-label', '新建会话'));
    }
    const fixed = $('fixedTitle');
    if (fixed) {
      fixed.hidden = false;
      fixed.textContent = '新建会话启动中…';
      fixed.title = '';
    }
    hideTrace();
    showEmpty('正在创建新会话并等待执行数据…');
    const liveText = $('liveText');
    if (liveText) liveText.textContent = '启动中…';
    const liveDot = $('liveDot');
    if (liveDot) liveDot.dataset.state = 'waiting';
    updateComposer();
    scheduleJump();
    return true;
  }

  // ---------- AskQuestion answer form ----------
  function pendingInteractionForCall(call) {
    if (!call?.id || call.status !== 'pending') return null;
    const list = Array.isArray(state.data?.interactions) ? state.data.interactions : [];
    return list.find((item) => item.kind === 'ask_question' && item.toolCallId && item.toolCallId === call.id) || null;
  }

  function ensureAskDraft(key, interaction) {
    let draft = state.askDrafts.get(key);
    if (!draft || draft.interactionId !== interaction.interactionId) {
      draft = {interactionId: interaction.interactionId, toolCallId: interaction.toolCallId || '', selected: new Map(), text: new Map(), error: ''};
      state.askDrafts.set(key, draft);
    }
    return draft;
  }

  function activeAskInteraction() {
    const list = Array.isArray(state.data?.interactions) ? state.data.interactions : [];
    return list.find((item) => item.kind === 'ask_question') || null;
  }

  function renderAskDock() {
    const dock = $('askDock');
    if (!dock) return;
    const context = state.pendingConversation ? null : composerContext();
    const interaction = context && !context.subagent ? activeAskInteraction() : null;
    const body = $('askDockBody');
    const foot = $('askDockFoot');
    const title = $('askDockTitle');
    const meta = $('askDockMeta');
    if (!interaction) {
      dock.hidden = true;
      dock.dataset.callId = '';
      if (body) body.textContent = '';
      if (foot) foot.textContent = '';
      return;
    }
    dock.hidden = false;
    dock.dataset.callId = interaction.interactionId;
    const firstQuestion = interaction.questions?.[0]?.prompt || '';
    if (title) title.textContent = `向用户提问${interaction.title ? ` · ${interaction.title}` : firstQuestion ? ` · ${firstQuestion}` : ''}`;
    const answered = state.answeredInteractions.has(interaction.interactionId);
    const busy = state.answering === interaction.interactionId;
    if (meta) {
      meta.textContent = answered ? '已提交' : busy ? '提交中…' : '等待回答';
      meta.dataset.state = answered || busy ? 'done' : 'waiting';
    }
    if (!body || !foot) return;
    body.textContent = '';
    foot.textContent = '';
    if (answered) {
      body.append(el('div', 'cx-empty-body', '回答已提交，等待会话继续…'));
      return;
    }
    const key = `ask-dock:${interaction.interactionId}`;
    const draft = ensureAskDraft(key, interaction);
    const refs = [];
    const errorNode = el('div', 'cx-ask-error');
    errorNode.hidden = true;
    for (const question of interaction.questions || []) {
      const wrap = el('div', 'cx-ask-q');
      wrap.append(el('div', 'cx-ask-question', question.prompt || question.id));
      const buttons = [];
      if (question.options?.length) {
        const choices = el('div', 'cx-ask-choices');
        for (const option of question.options) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'cx-ask-choice';
          button.dataset.optionId = option.id;
          button.dataset.multiple = question.allowMultiple ? '1' : '0';
          button.dataset.selected = (draft.selected.get(question.id) || []).includes(option.id) ? '1' : '0';
          if (busy) button.disabled = true;
          button.append(el('span', 'cx-ask-choice-mark', '✓'), el('span', 'cx-ask-choice-label', option.label || option.id));
          button.addEventListener('click', () => {
            if (state.answering) return;
            const current = draft.selected.get(question.id) || [];
            if (question.allowMultiple) {
              draft.selected.set(question.id, current.includes(option.id) ? current.filter((id) => id !== option.id) : [...current, option.id]);
            } else {
              draft.selected.set(question.id, [option.id]);
            }
            draft.error = '';
            errorNode.hidden = true;
            const chosen = draft.selected.get(question.id) || [];
            for (const entry of refs) {
              if (entry.questionId !== question.id) continue;
              for (const item of entry.buttons) item.dataset.selected = chosen.includes(item.dataset.optionId) ? '1' : '0';
            }
          });
          buttons.push(button);
          choices.append(button);
        }
        wrap.append(choices);
      }
      const input = document.createElement('textarea');
      input.className = 'cx-ask-other';
      input.dataset.questionId = question.id;
      input.rows = 1;
      input.placeholder = question.options?.length ? '其他 / 补充说明（可选）' : '请输入回答';
      input.value = draft.text.get(question.id) || '';
      if (busy) input.disabled = true;
      input.addEventListener('input', () => {
        draft.text.set(question.id, input.value);
        draft.error = '';
        errorNode.hidden = true;
      });
      wrap.append(input);
      refs.push({questionId: question.id, buttons, input});
      body.append(wrap);
    }
    foot.append(errorNode);
    const row = el('div', 'cx-ask-submit-row');
    const submit = el('button', 'cx-ask-submit', busy ? '提交中…' : '提交回答');
    submit.type = 'button';
    submit.disabled = busy;
    submit.addEventListener('click', () => {
      if (state.answering) return;
      const answers = [];
      for (const question of interaction.questions || []) {
        const selected = draft.selected.get(question.id) || [];
        const text = String(draft.text.get(question.id) || '').trim();
        if (!selected.length && !text) {
          draft.error = `请回答：${question.prompt || question.id}`;
          errorNode.hidden = false;
          errorNode.textContent = draft.error;
          return;
        }
        answers.push({questionId: question.id, selectedOptionIds: selected, freeformText: text});
      }
      submitAskAnswer(interaction, answers, draft, {errorNode, submit});
    });
    row.append(submit);
    foot.append(row);
  }

  async function submitAskAnswer(interaction, answers, draft, nodes) {
    if (state.answering) return;
    const conversation = state.data?.selected || state.data?.trace?.conversation?.id || state.conversation;
    state.answering = interaction.interactionId;
    draft.error = '';
    nodes.errorNode.hidden = true;
    nodes.submit.disabled = true;
    nodes.submit.textContent = '提交中…';
    const meta = $('askDockMeta');
    if (meta) {
      meta.textContent = '提交中…';
      meta.dataset.state = 'done';
    }
    try {
      await apiJson('api/execution/interactions/respond', {
        method: 'POST',
        body: {
          conversation,
          interactionId: interaction.interactionId,
          queryId: interaction.queryId,
          answers
        }
      });
      state.answeredInteractions.add(interaction.interactionId);
      if (interaction.toolCallId) state.answeredCalls.add(interaction.toolCallId);
      nodes.submit.textContent = '已提交';
      if (meta) meta.textContent = '已提交';
      pollSoon();
    } catch (error) {
      draft.error = String(error?.message || error);
      nodes.errorNode.hidden = false;
      nodes.errorNode.textContent = draft.error;
      nodes.submit.disabled = false;
      nodes.submit.textContent = '提交回答';
      if (meta) {
        meta.textContent = '等待回答';
        meta.dataset.state = 'waiting';
      }
    } finally {
      state.answering = '';
    }
  }

  // ---------- render: notice / crumb / sessions / summary ----------
  function renderNotice(data) {
    const box = $('notice');
    const parts = [];
    if (state.error) {
      parts.push({
        kind: 'error',
        text: state.tokenStale ? state.error : `读取执行过程失败：${state.error}（自动重试中）`
      });
    }
    if (data?.mode === 'lite') {
      parts.push({
        kind: 'warn',
        text: '当前为轻量模式：bridge.db 不再写入，实时视图可能停留在旧数据；切换到默认模式后可用。'
      });
    }
    if (!parts.length) {
      box.hidden = true;
      box.textContent = '';
      box.dataset.kind = '';
      return;
    }
    box.hidden = false;
    box.dataset.kind = parts[0].kind;
    box.textContent = parts.map((part) => part.text).join('  ');
  }

  function sessionDotState(session) {
    if (session.running) return 'running';
    return {completed: 'done', failed: 'error', cancelled: 'cancelled', running: 'running'}[session.status] || 'idle';
  }

  function statusLabel(status, running) {
    if (running) return '运行中';
    return {completed: '已完成', failed: '失败', cancelled: '已取消', running: '运行中'}[status] || '已结束';
  }

  function subagentDotState(sub) {
    if (sub.running) return 'running';
    return {completed: 'done', failed: 'error', cancelled: 'cancelled', running: 'running'}[sub.status] || 'idle';
  }

  function mergedProjectSessions(project, extras) {
    const seen = new Set();
    const merged = [];
    for (const session of project.sessions || []) {
      if (session?.id && !seen.has(session.id)) { seen.add(session.id); merged.push(session); }
    }
    for (const session of extras?.sessions || []) {
      if (session?.id && !seen.has(session.id)) { seen.add(session.id); merged.push(session); }
    }
    return merged;
  }

  // "加载更多": fetch the next 15 sessions for one project and append them to
  // the client-side extras kept beside the state response.
  async function loadMoreSessions(projectKey) {
    const project = (state.data?.projects || []).find((entry) => entry.key === projectKey);
    if (!project) return;
    const extras = state.projectExtra.get(projectKey) || {sessions: [], loading: false, error: '', total: 0};
    if (extras.loading) return;
    const visible = mergedProjectSessions(project, extras);
    const total = Math.max(Number(project.total) || 0, Number(extras.total) || 0, visible.length);
    if (visible.length >= total) return;
    extras.loading = true;
    extras.error = '';
    state.projectExtra.set(projectKey, extras);
    state.sessionListVersion += 1;
    renderSessions(state.data);
    try {
      const response = await fetch(apiPath(`api/execution/sessions?project=${encodeURIComponent(projectKey)}&offset=${visible.length}&limit=${PROJECT_PAGE_SIZE}`), {
        headers: {[TOKEN_HEADER]: TOKEN, 'content-type': 'application/json'},
        cache: 'no-store'
      });
      let result = null;
      try { result = await response.json(); } catch { /* handled below */ }
      if (response.status === 403) throw new Error('控制口令已过期：请重新加载页面');
      if (!response.ok || !result || result.ok === false) throw new Error(result?.error || `HTTP ${response.status}`);
      const known = new Set(visible.map((session) => session.id));
      for (const session of result.sessions || []) {
        if (session?.id && !known.has(session.id)) extras.sessions.push(session);
      }
      if (result.project?.total) extras.total = Number(result.project.total) || 0;
      extras.loading = false;
    } catch (error) {
      extras.loading = false;
      extras.error = String(error?.message || error);
    }
    state.sessionListVersion += 1;
    renderSessions(state.data);
  }

  function renderActiveSessions(data, selectedMain) {
    const active = data.active || [];
    $('activeCount').textContent = active.length ? String(active.length) : '';
    const list = $('activeList');
    const key = JSON.stringify({
      selectedMain,
      active: active.map((session) => [session.id, session.title, session.updatedAt, session.projectName, session.status])
    });
    if (key === state.activeKey) return;
    state.activeKey = key;
    list.textContent = '';
    if (!active.length) {
      list.append(el('p', 'cx-active-empty', '暂无正在工作的会话'));
      return;
    }
    const nowMs = Date.now() + state.clockOffset;
    for (const session of active) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'cx-active-item';
      item.dataset.selected = session.id === selectedMain ? '1' : '0';
      item.dataset.id = session.id;
      const top = el('span', 'cx-active-top');
      const dot = el('span', 'cx-dot');
      dot.dataset.state = 'running';
      top.append(dot, el('span', 'cx-active-name', session.title || '（无标题）'));
      const meta = el('span', 'cx-active-meta');
      meta.dataset.updated = String(session.updatedAt || 0);
      meta.dataset.label = `${session.projectName ? `${session.projectName} · ` : ''}运行中`;
      meta.textContent = `${meta.dataset.label} · ${relativeText(Math.max(0, nowMs - (session.updatedAt || 0)))}`;
      item.append(top, meta);
      item.title = `${session.title || ''}${session.projectName ? `
${session.projectName}` : ''}`;
      item.addEventListener('click', () => navigateTo(session.id));
      list.append(item);
    }
  }

  function renderSessions(data) {
    const projects = data.projects || [];
    $('sessionCount').textContent = projects.length ? String(projects.length) : '';
    $('sessionEmpty').hidden = projects.length > 0 || !data.exists;
    const nav = data.trace?.navigation;
    const selectedMain = nav?.parent?.conversationId
      || (nav ? (nav.mode === 'main' ? data.selected : '') : (data.selected || ''))
      || '';
    renderActiveSessions(data, selectedMain);
    const expanded = projects.map((project) => {
      const extras = state.projectExtra.get(project.key);
      const sessions = mergedProjectSessions(project, extras);
      const total = Math.max(Number(project.total) || 0, Number(extras?.total) || 0, sessions.length);
      return {project, extras, sessions, total};
    });
    const signature = JSON.stringify({
      selectedMain,
      version: state.sessionListVersion,
      projects: expanded.map((entry) => ({
        key: entry.project.key,
        name: entry.project.name,
        path: entry.project.path,
        total: entry.total,
        running: entry.project.running,
        sessions: entry.sessions.map((session) => [session.id, session.title, session.running, session.status, session.updatedAt]),
        loading: Boolean(entry.extras?.loading),
        error: entry.extras?.error || ''
      }))
    });
    if (signature === state.sessionsKey) return;
    state.sessionsKey = signature;
    const list = $('sessionList');
    const prevTop = list.scrollTop;
    list.textContent = '';
    const nowMs = Date.now() + state.clockOffset;
    for (const entry of expanded) {
      const {project, extras, sessions, total} = entry;
      const details = document.createElement('details');
      details.className = 'cx-project';
      details.dataset.project = project.key;
      details.open = !state.collapsedProjects.has(project.key);
      details.addEventListener('toggle', () => {
        if (details.open) state.collapsedProjects.delete(project.key);
        else state.collapsedProjects.add(project.key);
      });
      const summary = document.createElement('summary');
      const chev = el('span', 'cx-project-chevron');
      chev.append(svgIcon('chevron'));
      const folder = el('span', 'cx-project-icon');
      folder.append(svgIcon('folder'));
      summary.append(chev, folder);
      if (project.running) {
        const dot = el('span', 'cx-dot');
        dot.dataset.state = 'running';
        summary.append(dot);
      }
      const name = el('span', 'cx-project-name', project.name || '未识别项目');
      name.title = project.path || project.name || '';
      summary.append(name);
      const count = el('span', 'cx-project-count', countText(total));
      count.title = `${countText(total)} 个会话`;
      summary.append(count);
      details.append(summary);
      const box = el('div', 'cx-project-sessions');
      for (const session of sessions) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'cx-session';
        item.dataset.selected = session.id === selectedMain ? '1' : '0';
        item.dataset.id = session.id;
        const top = el('span', 'cx-session-top');
        const dot = el('span', 'cx-dot');
        dot.dataset.state = sessionDotState(session);
        top.append(dot, el('span', 'cx-session-title', session.title || '（无标题）'));
        const meta = el('span', 'cx-session-meta');
        meta.dataset.updated = String(session.updatedAt || 0);
        meta.dataset.label = statusLabel(session.status, session.running);
        meta.textContent = `${meta.dataset.label} · ${relativeText(Math.max(0, nowMs - (session.updatedAt || 0)))}`;
        item.append(top, meta);
        item.title = `${session.title || ''}\n${session.id}`;
        item.addEventListener('click', () => navigateTo(session.id));
        box.append(item);
      }
      if (extras?.loading || sessions.length < total) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'cx-more-sessions';
        if (extras?.loading) {
          more.disabled = true;
          more.append(spinnerSpan(), el('span', '', '加载中…'));
        } else {
          more.append(el('span', '', `加载更多（已显示 ${countText(sessions.length)} / 共 ${countText(total)}）`));
          more.addEventListener('click', () => loadMoreSessions(project.key));
        }
        box.append(more);
      }
      if (extras?.error) box.append(el('div', 'cx-project-error', `加载失败：${extras.error}`));
      details.append(box);
      list.append(details);
    }
    list.scrollTop = prevTop;
  }

  function statusInfo(trace) {
    const live = trace.live || {state: 'idle'};
    if (live.state === 'model') return {state: 'running', label: '思考中'};
    if (live.state === 'tool') return {state: 'waiting', label: '等待工具结果'};
    if (live.state === 'waiting') return {state: 'waiting', label: '等待客户端响应'};
    const runs = trace.conversation.runs || [];
    const last = runs[runs.length - 1];
    switch (last?.status) {
      case 'completed': return {state: 'done', label: '已完成'};
      case 'failed': return {state: 'error', label: '失败'};
      case 'cancelled': return {state: 'cancelled', label: '已取消'};
      case 'running': return {state: 'waiting', label: '运行中'};
      default: return {state: 'idle', label: '无运行'};
    }
  }

  function renderCrumb(data) {
    const crumb = $('crumb');
    const badge = $('crumbMode');
    const switchMain = $('switchMain');
    const fixedTitle = $('fixedTitle');
    crumb.textContent = '';
    const trace = data.trace;
    if (!trace) {
      if (badge) badge.hidden = true;
      if (switchMain) switchMain.hidden = true;
      if (fixedTitle) {
        fixedTitle.hidden = true;
        fixedTitle.textContent = '';
        fixedTitle.removeAttribute('title');
      }
      crumb.append(el('span', 'cx-crumb-label', '执行过程'));
      return;
    }
    const nav = trace.navigation || {mode: trace.conversation.subagent ? 'subagent' : 'main', parent: null, subagents: []};
    const subagent = nav.mode === 'subagent' || Boolean(trace.conversation.subagent);
    if (badge) {
      badge.hidden = false;
      badge.textContent = subagent ? '子代理' : '主代理';
      badge.dataset.mode = subagent ? 'subagent' : 'main';
    }
    const title = trace.conversation.title || '（无标题）';
    crumb.append(el('span', 'cx-crumb-current', title));
    // 移动端顶栏固定显示一行当前会话标题（主代理与子代理一致），
    // 滚动长会话时始终知道当前查看的会话是什么。
    if (fixedTitle) {
      fixedTitle.hidden = false;
      fixedTitle.textContent = title;
      fixedTitle.title = title;
    }
    const parent = nav.parent && nav.parent.conversationId ? nav.parent : null;
    if (switchMain) {
      switchMain.hidden = !(subagent && parent);
      switchMain.title = parent ? `切换到主代理：${parent.title || parent.conversationId}` : '';
    }
  }

  function renderSummary(trace) {
    const box = $('summary');
    const conv = trace.conversation;
    box.hidden = false;
    box.textContent = '';
    const titleNode = el('div', 'cx-summary-title', conv.title || '（无标题）');
    titleNode.title = conv.title || '';
    box.append(titleNode);
    const meta = el('div', 'cx-summary-meta');
    const info = statusInfo(trace);
    const badge = el('span', 'cx-badge', info.label);
    badge.dataset.state = info.state;
    meta.append(badge);
    if (conv.subagent) {
      const tag = el('span', 'cx-badge', '子代理');
      tag.dataset.state = 'subagent';
      meta.append(tag);
    }
    meta.append(el('span', 'cx-summary-ws', conv.workspace || '工作区未知'));
    const id = el('span', 'cx-session-id', conv.id);
    id.title = `会话 ID：${conv.id}（点击复制）`;
    id.addEventListener('click', () => { try { navigator.clipboard?.writeText(conv.id); } catch { /* clipboard optional */ } });
    meta.append(id);
    if (conv.rounds) meta.append(el('span', 'cx-mono', `${countText(conv.rounds)} 轮`));
    if (conv.runs.length > 1) meta.append(el('span', 'cx-mono', `${countText(conv.runs.length)} 次对话`));
    if (conv.models.length) meta.append(el('span', 'cx-mono', conv.models.join(' / ')));
    meta.append(el('span', 'cx-mono cx-summary-usage', `↑ ${tokenText(conv.usage.inputTokens)} ↓ ${tokenText(conv.usage.outputTokens)}${conv.usage.cacheReadTokens ? ` · 缓存 ${tokenText(conv.usage.cacheReadTokens)}` : ''}`));
    const last = el('span', 'cx-mono', '最后活动 —');
    last.id = 'lastActivity';
    meta.append(last);
    box.append(meta);
    const failure = (conv.runs || []).map((run) => run.failure).filter(Boolean).pop();
    if (failure) box.append(el('div', 'cx-summary-failure', `失败信息：${failure}`));
  }

  function renderSubagentBar(trace) {
    const bar = $('subagentBar');
    const nav = trace.navigation || {mode: trace.conversation.subagent ? 'subagent' : 'main', parent: null, subagents: []};
    const subs = nav.subagents || [];
    if (!subs.length) {
      bar.hidden = true;
      bar.textContent = '';
      return;
    }
    bar.hidden = false;
    bar.textContent = '';
    const mainActive = nav.mode !== 'subagent';
    const mainTab = document.createElement('button');
    mainTab.type = 'button';
    mainTab.className = 'cx-tab';
    mainTab.dataset.active = mainActive ? '1' : '0';
    mainTab.append(el('span', 'cx-tab-title', '主会话'));
    if (mainActive) mainTab.title = '当前：主会话';
    else if (nav.parent) {
      mainTab.title = `返回主会话：${nav.parent.title}`;
      mainTab.addEventListener('click', () => returnToMain(nav));
    }
    bar.append(mainTab);
    for (const sub of subs) {
      const active = !mainActive && sub.conversationId === nav.currentId;
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'cx-tab';
      tab.dataset.active = active ? '1' : '0';
      tab.title = `${sub.title || '子代理会话'}${sub.running ? ' · 运行中' : ''}`;
      const dot = el('span', 'cx-dot');
      dot.dataset.state = subagentDotState(sub);
      tab.append(dot, el('span', 'cx-tab-title', sub.title || '子代理会话'));
      if (!active) tab.addEventListener('click', () => navigateTo(sub.conversationId));
      bar.append(tab);
      if (active) {
        // Keep the active tab visible in the single-row strip without moving
        // the page itself (scrollIntoView would also scroll the transcript).
        requestAnimationFrame(() => {
          try { bar.scrollLeft = Math.max(0, tab.offsetLeft - bar.clientWidth / 2 + tab.offsetWidth / 2); } catch { /* ignore */ }
        });
      }
    }
  }

  function updateLiveHeader() {
    const dot = $('liveDot');
    const text = $('liveText');
    if (state.error) {
      dot.dataset.state = 'error';
      text.textContent = state.tokenStale ? state.error : `读取失败：${state.error}`;
      return;
    }
    const data = state.data;
    if (!data) { dot.dataset.state = 'idle'; text.textContent = '读取中…'; return; }
    if (!data.exists) { dot.dataset.state = 'idle'; text.textContent = '尚未生成 bridge.db'; return; }
    if (!data.trace) { dot.dataset.state = 'idle'; text.textContent = '暂无执行记录'; return; }
    const info = statusInfo(data.trace);
    dot.dataset.state = info.state;
    const live = data.trace.live;
    let label = info.label;
    if (live.state === 'model' && live.model) label += ` · ${live.model}`;
    if (live.state === 'tool' && live.names?.length) label += ` · ${live.names.join('、')}`;
    text.textContent = label;
  }

  // ---------- lazy folds ----------
  function makeFold(className, key, {open = false} = {}) {
    const details = document.createElement('details');
    details.className = className;
    details.dataset.fold = key;
    if (open) details.open = true;
    details.addEventListener('toggle', () => { if (details.open) hydrate(details); });
    return details;
  }

  function hydrate(details) {
    if (details.dataset.hydrated === '1') return;
    const builder = state.folds.get(details.dataset.fold);
    if (!builder) return;
    const body = details.querySelector('[data-body]');
    if (!body) return;
    details.dataset.hydrated = '1';
    builder(body);
  }

  function appendNote(container, text, inline = false) {
    container.append(el('div', inline ? 'cx-inline-note' : 'cx-note', text));
  }

  function prettyArgs(raw) {
    const text = String(raw || '');
    if (!text) return '';
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
  }

  function parseArgs(call) {
    try {
      const parsed = JSON.parse(call.args?.text || '');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  // Structured arguments extracted server-side (large Write/Shell payloads may
  // exceed the raw arguments cap, which would make JSON.parse fail).
  function fieldsOf(call) {
    if (call.fields) return call.fields;
    const args = parseArgs(call);
    const text = (value) => {
      const valueText = value === undefined || value === null ? '' : String(value);
      return {text: valueText, truncated: false, length: valueText.length};
    };
    const plain = (key) => (typeof args[key] === 'string' ? args[key] : '');
    return {
      path: plain('path'),
      contents: text(args.contents),
      oldString: text(args.old_string),
      newString: text(args.new_string),
      command: text(args.command),
      description: plain('description'),
      prompt: text(args.prompt),
      pattern: plain('pattern'),
      globPattern: plain('glob_pattern'),
      targetDirectory: plain('target_directory'),
      url: plain('url'),
      searchTerm: plain('search_term'),
      query: plain('query'),
      offset: Number(args.offset) > 0 ? Number(args.offset) : null,
      limit: Number(args.limit) > 0 ? Number(args.limit) : null,
      replaceAll: Boolean(args.replace_all),
      merge: Boolean(args.merge),
      questionsRaw: JSON.stringify(Array.isArray(args.questions) ? args.questions : []),
      todosRaw: JSON.stringify(Array.isArray(args.todos) ? args.todos : []),
      sql: text(args.sql),
      currentStep: plain('current_step'),
      completedSubtitle: plain('completed_subtitle'),
      finalSummary: text(args.final_summary),
      title: plain('title'),
      timezone: plain('timezone'),
      database: plain('database'),
      table: plain('table'),
      contentsLines: 0
    };
  }

  function callIsError(call) {
    return Boolean(call.result?.isError) || call.status === 'error';
  }

  function callIsPending(call) {
    return call.status === 'pending';
  }

  function toolStatusMeta(call) {
    if (callIsPending(call)) return {text: '等待结果…', state: 'waiting'};
    const error = callIsError(call);
    const bits = [error ? '失败' : '完成'];
    if (call.durationMs !== null && call.durationMs !== undefined) bits.push(durationText(call.durationMs));
    return {text: bits.join(' · '), state: error ? 'error' : ''};
  }

  function callKey(round, call) {
    return `tool:${round.id}:${call.id || call.index}`;
  }

  function cardSummary({icon, iconTone = '', chip = '', title, sub, meta, metaState = '', chevron = true}) {
    const summary = document.createElement('summary');
    if (icon) summary.append(iconSpan(icon, iconTone));
    if (chip) summary.append(el('span', 'cx-task-chip', chip));
    if (title) summary.append(el('span', 'cx-card-title', title));
    if (sub) summary.append(el('span', 'cx-card-sub', sub));
    if (meta) {
      const node = el('span', 'cx-card-meta', meta);
      if (metaState) node.dataset.state = metaState;
      summary.append(node);
    }
    if (chevron) {
      const chev = el('span', 'cx-chevron');
      chev.append(svgIcon('chevron'));
      summary.append(chev);
    }
    return summary;
  }

  function appendPre(container, text, {wrap = false, taskResult = false} = {}) {
    const pre = el('pre', taskResult ? 'cx-task-result' : `cx-pre${wrap ? ' is-wrap' : ''}`);
    pre.textContent = text;
    container.append(pre);
  }

  function appendArgsResult(container, call, {argsLabel = '参数', resultLabel = '结果'} = {}) {
    const argsText = call.args?.text || '';
    container.append(el('div', 'cx-section-label', argsLabel));
    appendPre(container, prettyArgs(argsText) || '（无参数）');
    if (call.args?.truncated) appendNote(container, `参数较长：显示前 ${countText(argsText.length)} / 共 ${countText(call.args.length)} 字符`);
    const resultText = call.result?.text || '';
    container.append(el('div', 'cx-section-label', callIsError(call) ? '结果（错误）' : resultLabel));
    if (callIsPending(call) && !resultText) {
      container.append(el('div', 'cx-empty-body', '等待客户端返回结果…'));
    } else if (callIsError(call)) {
      const err = el('pre', 'cx-error-text');
      err.textContent = resultText || '（空）';
      container.append(err);
    } else {
      appendPre(container, resultText || '（空）');
    }
    if (call.result?.truncated) appendNote(container, `结果较长：显示前 ${countText(resultText.length)} / 共 ${countText(call.result.length)} 字符`);
  }

  function appendDiffLines(container, lines, sign, startNumber = 1, cap = LINE_CAP) {
    const shown = Math.min(lines.length, cap);
    const positive = sign === '+';
    for (let i = 0; i < shown; i += 1) {
      const row = el('div', `cx-diff-row ${positive ? 'add' : 'del'}`);
      row.append(el('span', 'cx-diff-sign', sign));
      row.append(el('span', 'cx-diff-num', String(startNumber + i)));
      row.append(el('span', 'cx-diff-code', lines[i]));
      container.append(row);
    }
  }

  // Strip common prefix/suffix so a one-line replacement shows only the line
  // that actually changed (and its new file line number).
  function computeLineDiff(oldLines, newLines) {
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix
      && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix += 1;
    return {
      prefix,
      removed: oldLines.slice(prefix, oldLines.length - suffix),
      added: newLines.slice(prefix, newLines.length - suffix)
    };
  }

  // ---------- render: user / thought / round ----------
  function renderUserStep(step) {
    const card = el('article', 'cx-user');
    const head = el('div', 'cx-user-head');
    head.append(el('span', 'cx-user-role', '用户'));
    head.append(el('time', 'cx-user-time', clockText(step.at)));
    card.append(head);
    const text = step.text?.text || '';
    if (!text) {
      card.append(el('div', 'cx-user-text', '（空输入）'));
      return card;
    }
    const wrap = el('div', 'cx-user-text');
    wrap.textContent = text;
    const long = text.length > USER_CLAMP || step.text.truncated;
    if (!long) {
      card.append(wrap);
      return card;
    }
    const isOpen = state.moreOpen.has(step.id);
    if (!isOpen) wrap.classList.add('is-clamped');
    card.append(wrap);
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'cx-more';
    more.textContent = isOpen ? '收起' : `展开全部（${countText(text.length)} 字）`;
    more.addEventListener('click', () => {
      if (state.moreOpen.has(step.id)) {
        state.moreOpen.delete(step.id);
        wrap.classList.add('is-clamped');
        more.textContent = `展开全部（${countText(text.length)} 字）`;
      } else {
        state.moreOpen.add(step.id);
        wrap.classList.remove('is-clamped');
        more.textContent = '收起';
      }
    });
    card.append(more);
    if (step.text.truncated) card.append(el('div', 'cx-inline-note', `输入较长：仅保留前 ${countText(text.length)} 个字符`));
    return card;
  }

  function renderThought(round, thinking, openKeys) {
    const key = `think:${round.id}`;
    const details = makeFold('cx-thought', key, {open: openKeys.has(key)});
    const summary = document.createElement('summary');
    const icon = el('span', 'cx-thought-icon');
    icon.append(svgIcon('chevron'));
    summary.append(icon);
    summary.append(el('span', 'cx-thought-label', '思考'));
    const bits = [];
    const ttft = round.llm?.ttftMs;
    if (ttft !== null && ttft !== undefined) bits.push(durationText(ttft));
    bits.push(`${countText(round.thinking.length || thinking.length)} 字`);
    summary.append(el('span', 'cx-thought-meta', bits.join(' · ')));
    details.append(summary);
    const body = el('div', 'cx-thought-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      container.textContent = thinking;
      if (round.thinking.truncated) container.append(el('div', 'cx-inline-note', `思考内容较长：显示前 ${countText(thinking.length)} / 共 ${countText(round.thinking.length)} 字符`));
    });
    return details;
  }

  function renderRoundStep(round, openKeys) {
    const wrap = el('article', 'cx-round');
    wrap.dataset.round = round.id;
    const head = el('div', 'cx-round-head');
    head.append(el('span', 'cx-round-index', `第 ${Number(round.index) + 1} 轮`));
    const llm = round.llm;
    if (llm?.model) head.append(el('span', 'cx-model-chip', llm.model));
    const meta = [];
    if (llm) {
      if (llm.durationMs !== null && llm.durationMs !== undefined) meta.push(`耗时 ${durationText(llm.durationMs)}`);
      if (llm.inputTokens || llm.outputTokens) meta.push(`↑ ${tokenText(llm.inputTokens)} ↓ ${tokenText(llm.outputTokens)}`);
    }
    if (meta.length) head.append(el('span', '', meta.join(' · ')));
    const failed = llm?.status === 'error' || llm?.status === 'cancelled';
    if (round.status === 'pending' || failed) {
      const chip = el('span', 'cx-round-status', round.status === 'pending' ? '等待工具结果' : '模型错误');
      chip.dataset.state = round.status === 'pending' ? 'waiting' : 'error';
      head.append(chip);
    }
    wrap.append(head);
    if (llm?.error) wrap.append(el('div', 'cx-round-error', `模型调用错误：${llm.error}`));

    const thinking = round.thinking?.text || '';
    if (thinking) wrap.append(renderThought(round, thinking, openKeys));

    const text = round.text?.text || '';
    if (text) {
      const box = el('div', 'cx-assistant');
      const md = el('div', 'cx-md');
      md.append(renderMarkdown(text));
      box.append(md);
      if (round.text.truncated) box.append(el('div', 'cx-inline-note', `正文较长：显示前 ${countText(text.length)} / 共 ${countText(round.text.length)} 字符`));
      wrap.append(box);
    }

    for (const call of round.calls || []) wrap.append(renderToolCall(round, call, openKeys));
    if (!thinking && !text && !(round.calls || []).length) wrap.append(el('div', 'cx-inline-note', '本轮没有思考、正文或工具调用。'));
    return wrap;
  }

  // ---------- render: tool cards (Cursor style) ----------
  function fileSummary({path, stats = [], meta, metaState = ''}) {
    const summary = document.createElement('summary');
    const {name, dir, full} = splitPath(path);
    summary.title = full;
    summary.append(fileBadge(path), el('span', 'cx-file-name', name), el('span', 'cx-file-path', dir));
    for (const stat of stats) summary.append(el('span', `cx-file-stat ${stat.cls || ''}`.trim(), stat.text));
    if (meta) {
      const node = el('span', 'cx-card-meta', meta);
      if (metaState) node.dataset.state = metaState;
      summary.append(node);
    }
    const chev = el('span', 'cx-chevron');
    chev.append(svgIcon('chevron'));
    summary.append(chev);
    return summary;
  }

  function renderWriteCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const path = args.path || '';
    const contents = args.contents;
    const lines = splitLines(contents.text);
    const totalLines = Math.max(lines.length, Number(args.contentsLines) || 0);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-file', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(fileSummary({
      path,
      stats: [{cls: 'add', text: `+${countText(totalLines)}`}],
      meta: pending ? '写入中…' : (error ? '写入失败' : (call.durationMs !== null && call.durationMs !== undefined ? durationText(call.durationMs) : '')),
      metaState: pending ? 'waiting' : (error ? 'error' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (!lines.length) container.append(el('div', 'cx-empty-body', pending ? '等待写入…' : '（空文件）'));
      else {
        const diff = el('div', 'cx-diff');
        appendDiffLines(diff, lines, '+', 1);
        container.append(diff);
        if (totalLines > LINE_CAP) appendNote(container, `仅预览前 ${countText(LINE_CAP)} 行，共 ${countText(totalLines)} 行`);
      }
      if (contents.truncated) appendNote(container, `文件内容较长：仅显示前 ${countText(contents.text.length)} / 共 ${countText(contents.length)} 字符（共 ${countText(totalLines)} 行）`);
      if (error && call.result?.text) {
        container.append(el('div', 'cx-section-label', '错误'));
        const err = el('pre', 'cx-error-text');
        err.textContent = call.result.text;
        container.append(err);
      }
    });
    return details;
  }

  function renderReplaceCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const path = args.path || '';
    const oldLines = splitLines(args.oldString.text);
    const newLines = splitLines(args.newString.text);
    const diff = computeLineDiff(oldLines, newLines);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-file cx-replace', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const stats = [];
    if (diff.added.length) stats.push({cls: 'add', text: `+${countText(diff.added.length)}`});
    if (diff.removed.length) stats.push({cls: 'del', text: `-${countText(diff.removed.length)}`});
    stats.push({cls: 'muted', text: args.replaceAll ? '全部替换' : '替换'});
    details.append(fileSummary({
      path,
      stats,
      meta: pending ? '替换中…' : (error ? '替换失败' : (call.durationMs !== null && call.durationMs !== undefined ? durationText(call.durationMs) : '')),
      metaState: pending ? 'waiting' : (error ? 'error' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (!diff.added.length && !diff.removed.length) {
        container.append(el('div', 'cx-empty-body', '（替换前后完全一致）'));
      } else {
        const box = el('div', 'cx-diff');
        if (diff.removed.length) appendDiffLines(box, diff.removed, '-', diff.prefix + 1);
        if (diff.added.length) appendDiffLines(box, diff.added, '+', diff.prefix + 1);
        container.append(box);
        const notes = [];
        if (diff.prefix > 0) notes.push(`第 ${diff.prefix + 1} 行起变更`);
        if (args.replaceAll) notes.push('replace_all：全部匹配位置替换');
        if (notes.length) appendNote(container, notes.join(' · '));
      }
      if (args.oldString.truncated || args.newString.truncated) {
        appendNote(container, `替换文本较长：旧 ${countText(args.oldString.text.length)}/${countText(args.oldString.length)} 字符，新 ${countText(args.newString.text.length)}/${countText(args.newString.length)} 字符`);
      }
      if (error && call.result?.text) {
        container.append(el('div', 'cx-section-label', '错误'));
        const err = el('pre', 'cx-error-text');
        err.textContent = call.result.text;
        container.append(err);
      }
    });
    return details;
  }

  function renderDeleteCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const path = args.path || '';
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-file cx-delete', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(fileSummary({
      path,
      stats: [{cls: 'del', text: '删除'}],
      meta: pending ? '删除中…' : (error ? '删除失败' : (call.durationMs !== null && call.durationMs !== undefined ? durationText(call.durationMs) : '')),
      metaState: pending ? 'waiting' : (error ? 'error' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      const resultText = call.result?.text || '';
      if (pending && !resultText) container.append(el('div', 'cx-empty-body', '等待删除结果…'));
      else appendPre(container, resultText || '（空）');
      if (call.result?.truncated) appendNote(container, `结果较长：显示前 ${countText(resultText.length)} / 共 ${countText(call.result.length)} 字符`);
    });
    return details;
  }

  function renderReadCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const path = args.path || '';
    const text = call.result?.text || '';
    const lines = splitLines(text);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-file cx-read', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const offset = args.offset > 0 ? args.offset : 0;
    const limit = args.limit > 0 ? args.limit : 0;
    const hints = [];
    if (pending) hints.push('读取中…');
    else if (error) hints.push('读取失败');
    else {
      if (offset || limit) {
        const start = offset || 1;
        hints.push(limit ? `${countText(start)}–${countText(start + Math.max(lines.length, 1) - 1)} 行` : `第 ${countText(start)} 行起 · ${countText(lines.length)} 行`);
      } else {
        hints.push(`${countText(lines.length)} 行`);
      }
      if (call.durationMs !== null && call.durationMs !== undefined) hints.push(durationText(call.durationMs));
    }
    details.append(fileSummary({
      path,
      stats: [{cls: 'muted', text: hints.join(' · ')}]
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (error && text) {
        const err = el('pre', 'cx-error-text');
        err.textContent = text;
        container.append(err);
        return;
      }
      if (!lines.length) {
        container.append(el('div', 'cx-empty-body', pending ? '等待读取结果…' : '（空文件）'));
        return;
      }
      const box = el('div', 'cx-code-body');
      const shown = Math.min(lines.length, LINE_CAP);
      const startLine = offset > 0 ? offset : 1;
      for (let i = 0; i < shown; i += 1) {
        const row = el('div', 'cx-code-line');
        row.append(el('span', 'cx-code-num', String(startLine + i)));
        row.append(el('span', 'cx-code-text', lines[i]));
        box.append(row);
      }
      container.append(box);
      if (lines.length > LINE_CAP) appendNote(container, `仅预览前 ${countText(LINE_CAP)} 行，共 ${countText(lines.length)} 行`);
      if (call.result?.truncated) appendNote(container, `内容较长：显示前 ${countText(text.length)} / 共 ${countText(call.result.length)} 字符`);
    });
    return details;
  }

  function renderShellCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const commandField = args.command;
    const command = commandField.text;
    const description = String(args.description ?? '').trim();
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-shell', key, {open: openKeys.has(key) || (firstTime && (pending || error))});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    details.append(cardSummary({
      icon: 'terminal',
      title: description || firstNonEmptyLine(command) || '命令',
      sub: description ? firstNonEmptyLine(command) : '',
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (command) {
        const cmd = el('div', 'cx-shell-cmd');
        cmd.textContent = command;
        container.append(cmd);
      }
      const resultText = call.result?.text || '';
      if (pending && !resultText) container.append(el('div', 'cx-empty-body', '等待命令输出…'));
      else if (error) {
        const err = el('pre', 'cx-error-text');
        err.textContent = resultText || '（无输出）';
        container.append(err);
      } else {
        appendPre(container, resultText || '（无输出）');
      }
      if (commandField.truncated) appendNote(container, `命令较长：显示前 ${countText(command.length)} / 共 ${countText(commandField.length)} 字符`);
      if (call.result?.truncated) appendNote(container, `输出较长：显示前 ${countText(resultText.length)} / 共 ${countText(call.result.length)} 字符`);
    });
    return details;
  }

  function renderSearchCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    let icon = 'search';
    let title = call.summary || call.name || '搜索';
    let sub = '';
    if (call.name === 'Grep') {
      title = `Grep ${args.pattern ? `“${String(args.pattern)}”` : ''}`.trim();
      sub = shortPathText(args.path || '');
    } else if (call.name === 'Glob') {
      title = `Glob ${String(args.globPattern || args.pattern || '')}`.trim();
      sub = shortPathText(args.targetDirectory || args.path || '');
    } else if (call.name === 'WebSearch') {
      title = `搜索 ${String(args.searchTerm || args.query || '')}`.trim();
    } else if (call.name === 'WebFetch') {
      icon = 'globe';
      title = '抓取网页';
      sub = String(args.url || '');
    }
    const lines = splitLines(call.result?.text || '');
    const status = toolStatusMeta(call);
    const meta = pending ? status.text
      : error ? status.text
        : `${countText(lines.length)} 行${call.durationMs !== null && call.durationMs !== undefined ? ` · ${durationText(call.durationMs)}` : ''}`;
    const details = makeFold('cx-card cx-search', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({icon, title, sub, meta, metaState: pending ? 'waiting' : (error ? 'error' : '')}));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => appendArgsResult(container, call));
    return details;
  }

  function taskDetailBuilder(call, promptField) {
    const pending = callIsPending(call);
    const error = callIsError(call);
    return (container) => {
      container.append(el('div', 'cx-section-label', '提示词（prompt）'));
      appendPre(container, promptField.text || '（无）', {wrap: true});
      if (promptField.truncated) appendNote(container, `提示词较长：显示前 ${countText(promptField.text.length)} / 共 ${countText(promptField.length)} 字符`);
      const resultText = call.result?.text || '';
      container.append(el('div', 'cx-section-label', error ? '结果（错误）' : '结果'));
      if (pending && !resultText) container.append(el('div', 'cx-empty-body', '等待子代理完成…'));
      else if (error) {
        const err = el('pre', 'cx-error-text');
        err.textContent = resultText || '（空）';
        container.append(err);
      } else appendPre(container, resultText || '（空）', {taskResult: true});
      if (call.result?.truncated) appendNote(container, `结果较长：显示前 ${countText(resultText.length)} / 共 ${countText(call.result.length)} 字符`);
    };
  }

  function renderTaskCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const description = String(args.description || '').trim() || '子代理任务';
    const promptField = args.prompt;
    const prompt = promptField.text;
    const sub = call.subagent || null;
    const pending = callIsPending(call);
    const error = callIsError(call);
    const cancelled = !sub && /cancelled/i.test(call.result?.text || '');
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const builder = taskDetailBuilder(call, promptField);

    if (sub) {
      const card = el('div', 'cx-task');
      card.dataset.state = sub.running ? 'running' : (error ? 'error' : (pending ? 'waiting' : 'done'));
      if (call.id) card.dataset.taskCallId = String(call.id);
      if (sub.conversationId) card.dataset.subagentId = String(sub.conversationId);
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'cx-task-main';
      main.title = `打开子代理会话：${sub.title || description}`;
      main.append(iconSpan('sparkle', 'cx-task-icon'));
      main.append(el('span', 'cx-task-chip', '子代理'));
      main.append(el('span', 'cx-task-title', sub.title || description));
      const meta = el('span', 'cx-task-meta');
      if (sub.running) meta.append(spinnerSpan());
      meta.append(el('span', '', sub.running ? '子代理运行中' : pending ? '等待子代理' : error ? '失败' : '已完成'));
      if (sub.durationMs !== null && sub.durationMs !== undefined) meta.append(el('span', '', durationText(sub.durationMs)));
      main.append(meta);
      main.append(el('span', 'cx-task-go', '查看子代理 →'));
      main.addEventListener('click', () => navigateTo(sub.conversationId));
      card.append(main);
      const details = makeFold('cx-task-more', key, {open: openKeys.has(key) || (firstTime && error)});
      const summary = document.createElement('summary');
      const chev = el('span', 'cx-chevron');
      chev.append(svgIcon('chevron'));
      summary.append(chev, el('span', '', '任务详情（提示词与结果）'));
      details.append(summary);
      const body = el('div', 'cx-task-more-body');
      body.dataset.body = '';
      details.append(body);
      state.folds.set(key, builder);
      card.append(details);
      return card;
    }

    const card = makeFold('cx-card cx-task-card', key, {open: openKeys.has(key) || (firstTime && (pending || error))});
    if (pending) card.dataset.state = 'pending';
    else if (error) card.dataset.state = 'error';
    card.append(cardSummary({
      icon: 'sparkle',
      chip: '子代理',
      title: description,
      meta: pending ? '等待子代理' : cancelled ? '已取消' : error ? '失败' : '已完成',
      metaState: pending ? 'waiting' : (error ? 'error' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    card.append(body);
    state.folds.set(key, builder);
    return card;
  }

  function renderAskCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    let questions = [];
    try { const parsed = JSON.parse(args.questionsRaw || '[]'); if (Array.isArray(parsed)) questions = parsed; } catch { questions = []; }
    if (!questions.length) {
      const fallback = parseArgs(call);
      if (Array.isArray(fallback.questions)) questions = fallback.questions;
    }
    const questionText = (question) => String(question?.prompt || question?.question || question?.title || question?.id || '');
    const formTitle = String(args.title || '').trim();
    const firstQuestion = formTitle || questionText(questions[0]) || '提问';
    const pending = callIsPending(call);
    const error = callIsError(call);
    const interaction = pendingInteractionForCall(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    if (!pending) {
      if (call.id) state.answeredCalls.delete(call.id);
      const existingDraftKey = [...state.askDrafts.entries()].find(([, draft]) => draft.toolCallId === call.id);
      if (existingDraftKey) state.askDrafts.delete(existingDraftKey[0]);
    }
    const details = makeFold('cx-card cx-ask', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    const answerStatus = interaction
      ? (state.answering === interaction.interactionId ? '提交中…'
        : state.answeredInteractions.has(interaction.interactionId) ? '已提交' : '等待回答')
      : status.text;
    details.append(cardSummary({
      icon: 'question',
      title: `向用户提问 · ${firstQuestion}`,
      meta: answerStatus,
      metaState: interaction ? 'waiting' : status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (!questions.length) appendPre(container, prettyArgs(call.args?.text || ''));
      for (const question of questions) {
        const wrap = el('div', 'cx-ask-q');
        wrap.append(el('div', 'cx-ask-question', questionText(question)));
        const options = Array.isArray(question?.options) ? question.options : [];
        if (options.length) {
          const row = el('div', 'cx-ask-options');
          for (const option of options) row.append(el('span', 'cx-ask-option', String(option?.label || option?.id || option || '')));
          wrap.append(row);
        }
        container.append(wrap);
      }
      const resultText = call.result?.text || '';
      container.append(el('div', 'cx-section-label', '回答'));
      if (pending && !resultText) {
        const hint = call.id && state.answeredCalls.has(call.id)
          ? '回答已提交，等待会话继续…'
          : interaction ? '请在输入框上方的提问面板中作答' : '等待用户回答…';
        container.append(el('div', 'cx-empty-body', hint));
        return;
      }
      if (!resultText) {
        container.append(el('div', 'cx-empty-body', '（空）'));
        return;
      }
      // Map `question_id: option_id` answers back to their prompt and label.
      const answerLines = resultText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const mapped = answerLines.map((line) => {
        const at = line.indexOf(':');
        if (at <= 0) return null;
        const id = line.slice(0, at).trim();
        const value = line.slice(at + 1).trim();
        const question = questions.find((item) => String(item?.id || '') === id);
        if (!question) return null;
        const options = Array.isArray(question.options) ? question.options : [];
        const labelFor = (candidate) => {
          const option = options.find((item) => String(item?.id || '') === candidate || String(item?.label || '') === candidate);
          return String(option?.label || candidate);
        };
        const answer = value.split(/,\s*/).filter(Boolean).map(labelFor).join(', ') || value;
        return {question: questionText(question), answer, id, value};
      });
      if (mapped.length && mapped.every(Boolean)) {
        const box = el('div', 'cx-ask-answers');
        for (const item of mapped) {
          const row = el('div', 'cx-ask-answer');
          row.append(el('span', 'cx-ask-answer-q', `${item.question} →`));
          row.append(el('span', 'cx-ask-answer-a', item.answer));
          box.append(row);
        }
        container.append(box);
      } else {
        appendPre(container, resultText, {wrap: true});
      }
    });
    return details;
  }

  function renderGenericCall(round, call, openKeys) {
    const key = callKey(round, call);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    details.append(cardSummary({
      icon: 'wrench',
      title: call.name || '工具',
      sub: call.summary || '',
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => appendArgsResult(container, call));
    return details;
  }

  // ---------- render: extra tool adapters ----------
  // Many Cursor tools return JSON row arrays (MySQL MCP lists and queries).
  // Render those as a scrollable table instead of a raw JSON wall.
  function appendJsonRows(container, text, {rowCap = 200, colCap = 12} = {}) {
    let parsed = null;
    try { parsed = JSON.parse(String(text || '')); } catch { return false; }
    if (!Array.isArray(parsed) || !parsed.length) return false;
    if (!parsed.every((row) => row && typeof row === 'object' && !Array.isArray(row))) return false;
    const keys = [];
    for (const row of parsed.slice(0, 20)) {
      for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key);
    }
    if (!keys.length) return false;
    const cols = keys.slice(0, colCap);
    const rows = parsed.slice(0, rowCap);
    const wrap = el('div', 'cx-md-table-wrap cx-json-table');
    const table = el('table', 'cx-md-table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const key of cols) headRow.append(el('th', '', key));
    thead.append(headRow);
    table.append(thead);
    const tbody = document.createElement('tbody');
    for (const row of rows) {
      const tr = document.createElement('tr');
      for (const key of cols) {
        const value = row[key];
        let cellText = value === null || value === undefined ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
        if (cellText.length > 240) cellText = `${cellText.slice(0, 240)}…`;
        tr.append(el('td', '', cellText));
      }
      tbody.append(tr);
    }
    table.append(tbody);
    wrap.append(table);
    container.append(wrap);
    if (parsed.length > rows.length) appendNote(container, `共 ${countText(parsed.length)} 行，仅显示前 ${countText(rows.length)} 行`);
    if (keys.length > cols.length) appendNote(container, `共 ${countText(keys.length)} 列，仅显示前 ${countText(cols.length)} 列`);
    return true;
  }

  function appendResultBlock(container, call, {emptyText = '（空）'} = {}) {
    const resultText = call.result?.text || '';
    if (callIsPending(call) && !resultText) {
      container.append(el('div', 'cx-empty-body', emptyText));
      return;
    }
    if (callIsError(call)) {
      const err = el('pre', 'cx-error-text');
      err.textContent = resultText || '（空）';
      container.append(err);
      return;
    }
    if (!resultText) {
      container.append(el('div', 'cx-empty-body', '（空）'));
      return;
    }
    if (appendJsonRows(container, resultText)) return;
    const pre = el('pre', 'cx-pre');
    pre.textContent = resultText;
    container.append(pre);
  }

  function renderTodoCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    let todos = [];
    try {
      const parsed = JSON.parse(args.todosRaw || '[]');
      if (Array.isArray(parsed)) todos = parsed;
    } catch { todos = []; }
    if (!todos.length) {
      const fallback = parseArgs(call);
      if (Array.isArray(fallback.todos)) todos = fallback.todos;
    }
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const completed = todos.filter((item) => item?.status === 'completed').length;
    const active = todos.filter((item) => item?.status === 'in_progress').length;
    const waiting = todos.filter((item) => item?.status && item.status !== 'completed' && item.status !== 'in_progress').length;
    const metaBits = [`${countText(todos.length)} 项`];
    if (completed) metaBits.push(`${countText(completed)} 完成`);
    if (active) metaBits.push(`${countText(active)} 进行中`);
    if (waiting) metaBits.push(`${countText(waiting)} 待办`);
    const details = makeFold('cx-card cx-todo', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    details.append(cardSummary({
      icon: 'list',
      title: '待办清单',
      meta: error ? status.text : metaBits.join(' · '),
      metaState: error ? 'error' : (pending ? 'waiting' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (error && call.result?.text) {
        const err = el('pre', 'cx-error-text');
        err.textContent = call.result.text;
        container.append(err);
        return;
      }
      if (!todos.length) {
        container.append(el('div', 'cx-empty-body', pending ? '等待待办更新…' : '（空待办）'));
        return;
      }
      const list = el('ul', 'cx-todo-list');
      for (const item of todos) {
        const statusValue = String(item?.status || 'pending');
        const row = el('li', 'cx-todo-item');
        row.dataset.status = statusValue;
        const mark = el('span', 'cx-todo-mark', statusValue === 'completed' ? '✓' : statusValue === 'in_progress' ? '◐' : '○');
        row.append(mark, el('span', 'cx-todo-text', String(item?.content || item?.title || '')));
        list.append(row);
      }
      container.append(list);
      if (args.merge) appendNote(container, 'merge：合并更新现有清单');
    });
    return details;
  }

  function renderStepCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const summary = args.finalSummary;
    const status = toolStatusMeta(call);
    const details = makeFold('cx-card cx-step', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({
      icon: 'flag',
      title: args.currentStep || '更新当前步骤',
      sub: args.completedSubtitle ? `已完成：${args.completedSubtitle}` : '',
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (error && call.result?.text && !summary.text) {
        const err = el('pre', 'cx-error-text');
        err.textContent = call.result.text;
        container.append(err);
        return;
      }
      if (args.completedSubtitle) {
        container.append(el('div', 'cx-section-label', '已完成'));
        container.append(el('div', 'cx-plain-text', args.completedSubtitle));
      }
      if (summary.text) {
        container.append(el('div', 'cx-section-label', '总结'));
        const md = el('div', 'cx-md cx-plain-md');
        md.append(renderMarkdown(summary.text));
        container.append(md);
        if (summary.truncated) appendNote(container, `总结较长：显示前 ${countText(summary.text.length)} / 共 ${countText(summary.length)} 字符`);
      }
      if (!args.currentStep && !args.completedSubtitle && !summary.text) appendArgsResult(container, call);
    });
    return details;
  }

  function renderDatetimeCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = fieldsOf(call);
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const resultText = call.result?.text || '';
    const stamp = /is:\s*(.+)$/m.exec(resultText)?.[1]?.trim() || '';
    const shortStamp = stamp ? stamp.replace('T', ' ').split('.')[0].slice(0, 19) : '';
    const status = toolStatusMeta(call);
    const details = makeFold('cx-card cx-datetime', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({
      icon: 'clock',
      title: '当前时间',
      sub: args.timezone ? `时区 ${args.timezone}` : '本地时间',
      meta: pending ? status.text : (error ? status.text : (shortStamp || status.text)),
      metaState: pending ? 'waiting' : (error ? 'error' : '')
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (error) {
        const err = el('pre', 'cx-error-text');
        err.textContent = resultText || '（空）';
        container.append(err);
        return;
      }
      if (!resultText) {
        container.append(el('div', 'cx-empty-body', pending ? '等待时间结果…' : '（空）'));
        return;
      }
      const pre = el('pre', 'cx-pre is-wrap');
      pre.textContent = resultText;
      container.append(pre);
    });
    return details;
  }

  function renderComputerCall(round, call, openKeys) {
    const key = callKey(round, call);
    const args = parseArgs(call);
    const scope = args?.target && typeof args.target === 'object' ? String(args.target.scope || '') : '';
    const tool = String(call.name || '').split('-').pop();
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const status = toolStatusMeta(call);
    const details = makeFold('cx-card cx-computer', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({
      icon: 'monitor',
      title: tool.includes('screenshot') ? '电脑截图' : '电脑控制',
      sub: scope ? `目标 ${scope}` : '',
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => appendArgsResult(container, call));
    return details;
  }

  function renderMcpCall(round, call, openKeys) {
    const key = callKey(round, call);
    const fields = fieldsOf(call);
    const name = String(call.name || '');
    const tool = name.split('-').pop();
    const pending = callIsPending(call);
    const error = callIsError(call);
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const toolTitles = {
      list_databases: '数据库列表',
      list_tables: '数据表列表',
      execute_query: '执行 SQL 查询',
      describe_table: '表结构',
      list_columns: '字段列表'
    };
    const sqlText = fields.sql.text || fields.query || '';
    let sub = '';
    if (tool === 'execute_query') {
      sub = sqlText;
    } else {
      const project = /^project-\d+-([^-]+)/.exec(name)?.[1] || '';
      sub = project && !/^_+$/.test(project) ? project : '';
    }
    const status = toolStatusMeta(call);
    const details = makeFold('cx-card cx-mcp', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    details.append(cardSummary({
      icon: 'database',
      title: `MySQL · ${toolTitles[tool] || tool || '查询'}`,
      sub,
      meta: status.text,
      metaState: status.state
    }));
    const body = el('div', 'cx-card-body');
    body.dataset.body = '';
    details.append(body);
    state.folds.set(key, (container) => {
      if (sqlText) {
        container.append(el('div', 'cx-section-label', 'SQL'));
        const sqlPre = el('pre', 'cx-pre is-wrap');
        sqlPre.textContent = sqlText;
        container.append(sqlPre);
      }
      container.append(el('div', 'cx-section-label', error ? '结果（错误）' : '结果'));
      appendResultBlock(container, call, {emptyText: '等待查询结果…'});
      if (call.result?.truncated) appendNote(container, `结果较长：显示前 ${countText((call.result.text || '').length)} / 共 ${countText(call.result.length)} 字符`);
      if (fields.sql.truncated) appendNote(container, 'SQL 较长：仅显示前 4,000 字符');
    });
    return details;
  }

  function renderToolCall(round, call, openKeys) {
    switch (call.name) {
      case 'Write': return renderWriteCall(round, call, openKeys);
      case 'StrReplace': return renderReplaceCall(round, call, openKeys);
      case 'Delete': return renderDeleteCall(round, call, openKeys);
      case 'Read': return renderReadCall(round, call, openKeys);
      case 'Shell': return renderShellCall(round, call, openKeys);
      case 'Grep':
      case 'Glob':
      case 'WebSearch':
      case 'WebFetch': return renderSearchCall(round, call, openKeys);
      case 'Task': return renderTaskCall(round, call, openKeys);
      case 'AskQuestion': return renderAskCall(round, call, openKeys);
      case 'TodoWrite': return renderTodoCall(round, call, openKeys);
      case 'UpdateCurrentStep': return renderStepCall(round, call, openKeys);
      default: {
        const lower = String(call.name || '').toLowerCase();
        if (lower.includes('datetime')) return renderDatetimeCall(round, call, openKeys);
        if (lower.includes('computer') || lower.includes('screenshot')) return renderComputerCall(round, call, openKeys);
        if (lower.includes('mysql') || lower.includes('sql') || lower.includes('database')) return renderMcpCall(round, call, openKeys);
        return renderGenericCall(round, call, openKeys);
      }
    }
  }

  // ---------- render: live / timeline / page ----------
  // ---------- scrolling: inner pane on desktop, page on narrow screens ----------
  let jumpFrame = 0;

  function scrollView() {
    const node = $('scroll');
    if (node && node.scrollHeight > node.clientHeight + 8) {
      return {
        top: () => node.scrollTop,
        height: () => node.clientHeight,
        full: () => node.scrollHeight,
        setTop: (value) => { node.scrollTop = value; },
        to: (value, smooth) => {
          if (smooth && typeof node.scrollTo === 'function') node.scrollTo({top: value, behavior: 'smooth'});
          else node.scrollTop = value;
        }
      };
    }
    return {
      top: () => window.scrollY || document.documentElement.scrollTop || 0,
      height: () => window.innerHeight || document.documentElement.clientHeight,
      full: () => document.documentElement.scrollHeight,
      setTop: (value) => { try { window.scrollTo(0, value); } catch { /* ignore */ } },
      to: (value, smooth) => {
        try { window.scrollTo({top: value, behavior: smooth ? 'smooth' : 'auto'}); }
        catch { window.scrollTo(0, value); }
      }
    };
  }

  function isNearBottom(margin = 160) {
    const view = scrollView();
    return view.top() + view.height() >= view.full() - margin;
  }

  function scrollToLatest(smooth = false) {
    const view = scrollView();
    const distance = view.full() - (view.top() + view.height());
    // A 7000px smooth scroll takes a noticeable while on phones and leaves the
    // pill visible mid-flight; only ease short hops.
    view.to(view.full(), smooth && distance < 2400);
  }

  function scrollToTop(smooth = false) {
    const view = scrollView();
    const distance = view.top();
    view.to(0, smooth && distance < 2400);
  }

  function findTaskCard(focus) {
    const cards = document.querySelectorAll('#timeline .cx-task');
    if (focus.taskCallId) {
      for (const card of cards) if (card.dataset.taskCallId === focus.taskCallId) return card;
    }
    if (focus.subagentId) {
      for (const card of cards) if (card.dataset.subagentId === focus.subagentId) return card;
    }
    return null;
  }

  function scrollToTaskCard(card) {
    const scroller = $('scroll');
    const rect = card.getBoundingClientRect();
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 8) {
      const box = scroller.getBoundingClientRect();
      const target = scroller.scrollTop + rect.top - box.top - 12;
      scroller.scrollTop = Math.max(0, target);
      return;
    }
    const topbar = document.querySelector('.cx-topbar');
    const headerBottom = topbar ? Math.max(0, topbar.getBoundingClientRect().bottom) : 0;
    const target = (window.scrollY || document.documentElement.scrollTop || 0) + rect.top - headerBottom - 12;
    try { window.scrollTo({top: Math.max(0, target), behavior: 'auto'}); } catch { window.scrollTo(0, Math.max(0, target)); }
  }

  function markTaskCardLocated(card) {
    if (!card) return;
    clearTimeout(card._locateTimer);
    card.classList.remove('is-located');
    void card.offsetWidth;
    card.classList.add('is-located');
    card._locateTimer = setTimeout(() => card.classList.remove('is-located'), 1500);
  }

  // Floating shortcuts on the detail page: "回到顶部" when scrolled down and
  // "回到最新" when away from the bottom (carries the live state on phones).
  function updateJump() {
    const topButton = $('jumpTop');
    const latestButton = $('jumpLatest');
    if (!topButton || !latestButton) return;
    const trace = state.data?.trace;
    const listPage = isMobileView() && state.pane === 'list';
    if (!trace || listPage) {
      topButton.hidden = true;
      latestButton.hidden = true;
      return;
    }
    const view = scrollView();
    const nearTop = view.top() <= 140;
    const nearBottom = view.top() + view.height() >= view.full() - 160;
    topButton.hidden = nearTop;
    if (nearBottom) {
      latestButton.hidden = true;
      return;
    }
    latestButton.hidden = false;
    latestButton.textContent = '';
    const live = trace.live;
    if (live && live.state !== 'idle') {
      latestButton.append(spinnerSpan());
      const label = live.state === 'model' ? '思考中' : live.state === 'tool' ? '等待工具' : '执行中';
      latestButton.append(el('span', '', `${label} · 回到最新`));
    } else {
      latestButton.append(el('span', '', '↓ 回到最新'));
    }
  }

  function scheduleJump() {
    if (jumpFrame) return;
    jumpFrame = requestAnimationFrame(() => { jumpFrame = 0; updateJump(); });
  }

  function renderLive(live) {
    const card = el('div', 'cx-live-card');
    card.append(spinnerSpan());
    let label = '运行中…';
    if (live.state === 'model') label = `思考中…${live.model ? ` · ${live.model}` : ''}`;
    else if (live.state === 'tool') label = `等待工具结果…${live.names?.length ? ` · ${live.names.join('、')}` : ''}`;
    else if (live.state === 'waiting') label = '等待客户端响应…';
    card.append(el('span', 'cx-live-label', label));
    const sub = el('span', 'cx-live-sub');
    sub.append(document.createTextNode('已 '));
    const elapsed = el('span', '', '0s');
    elapsed.id = 'liveElapsed';
    sub.append(elapsed);
    sub.append(document.createTextNode(` · 开始于 ${clockText(live.startedAt)}${live.state === 'tool' ? ' · 可能正在执行长命令或等待审批' : ''}`));
    card.append(sub);
    return card;
  }

  function renderTimeline(trace) {
    const timeline = $('timeline');
    const openKeys = new Set([...timeline.querySelectorAll('details[data-fold][open]')].map((node) => node.dataset.fold));
    state.folds.clear();
    const fragment = document.createDocumentFragment();
    for (const step of trace.steps || []) {
      if (step.kind === 'user') fragment.append(renderUserStep(step));
      else fragment.append(renderRoundStep(step, openKeys));
    }
    if (trace.live && trace.live.state !== 'idle') fragment.append(renderLive(trace.live));
    timeline.textContent = '';
    timeline.append(fragment);
    for (const details of timeline.querySelectorAll('details[data-fold][open]')) hydrate(details);
  }

  function showEmpty(message) {
    const box = $('empty');
    box.hidden = false;
    box.textContent = message;
  }

  function hideTrace() {
    $('summary').hidden = true;
    $('summary').textContent = '';
    $('subagentBar').hidden = true;
    $('subagentBar').textContent = '';
    const timeline = $('timeline');
    timeline.textContent = '';
    state.folds.clear();
    for (const id of ['jumpTop', 'jumpLatest']) {
      const button = $(id);
      if (button) button.hidden = true;
    }
  }

  function render(data) {
    if (renderPendingState(data)) return;
    renderNotice(data);
    renderSessions(data);
    updateCloseListButton();
    const activeInteractionIds = new Set((Array.isArray(data.interactions) ? data.interactions : []).map((item) => item.interactionId));
    for (const id of state.answeredInteractions) {
      if (!activeInteractionIds.has(id)) state.answeredInteractions.delete(id);
    }
    const selected = data.selected || '';
    if (selected !== state.selected) {
      // A different conversation re-applies default folds and user clamps.
      state.selected = selected;
      state.seen.clear();
      state.folds.clear();
    }
    renderCrumb(data);
    const trace = data.trace;
    if (!data.exists) {
      hideTrace();
      showEmpty('尚未生成 bridge.db：轻量模式不落盘，或桥接刚刚启动还没有写过会话。切回默认模式并在 Grok Build（Cursor）中发起对话后，这里会出现实时执行过程。');
      updateLiveHeader();
      updateComposer();
      scheduleJump();
      return;
    }
    if (!trace) {
      hideTrace();
      showEmpty('尚无执行记录：在 Grok Build（Cursor）中发起一次对话，执行过程会自动出现在这里。');
      updateLiveHeader();
      updateComposer();
      scheduleJump();
      return;
    }
    $('empty').hidden = true;
    renderSummary(trace);
    renderSubagentBar(trace);
    const hiddenDetail = isMobileView() && state.pane === 'list';
    const focus = state.focusReturn && selected === state.focusReturn.conversationId && !hiddenDetail
      ? state.focusReturn
      : null;
    const nearBottom = !hiddenDetail && !focus && (state.firstRender || isNearBottom(160));
    const view = scrollView();
    const prevTop = view.top();
    // Typing in an AskQuestion freeform box must survive transcript re-renders
    // triggered by polls; capture the field and restore focus/caret below.
    let askFocus = null;
    const activeNode = document.activeElement;
    if (activeNode && activeNode.closest) {
      const askForm = activeNode.closest('.cx-ask-form, #askDock');
      if (askForm && activeNode.classList.contains('cx-ask-other')) {
        askFocus = {
          callId: askForm.dataset.callId || '',
          questionId: activeNode.dataset.questionId || '',
          start: activeNode.selectionStart,
          end: activeNode.selectionEnd
        };
      }
    }
    renderAskDock();
    renderTimeline(trace);
    if (askFocus) {
      const formNode = [...document.querySelectorAll('.cx-ask-form, #askDock')].find((node) => (node.dataset.callId || '') === askFocus.callId);
      const field = formNode
        ? [...formNode.querySelectorAll('.cx-ask-other')].find((node) => (node.dataset.questionId || '') === askFocus.questionId)
        : null;
      if (field) {
        try {
          field.focus({preventScroll: true});
          if (Number.isInteger(askFocus.start) && Number.isInteger(askFocus.end)) field.setSelectionRange(askFocus.start, askFocus.end);
        } catch { /* focus is best effort */ }
      }
    }
    if (focus) {
      state.focusReturn = null;
      const card = findTaskCard(focus);
      requestAnimationFrame(() => {
        if (card) {
          scrollToTaskCard(card);
          markTaskCardLocated(card);
        } else {
          scrollToLatest(false);
        }
        updateJump();
      });
    } else if (nearBottom) {
      requestAnimationFrame(() => { scrollToLatest(false); updateJump(); });
    } else if (!hiddenDetail) {
      view.setTop(prevTop);
    }
    state.firstRender = false;
    updateLiveHeader();
    updateTimers();
    updateComposer();
    scheduleJump();
  }

  function updateTimers() {
    const nowMs = Date.now() + state.clockOffset;
    const trace = state.data?.trace;
    if (trace?.live && trace.live.state !== 'idle') {
      const elapsed = $('liveElapsed');
      if (elapsed) elapsed.textContent = elapsedText(nowMs - trace.live.startedAt);
    }
    const last = $('lastActivity');
    if (last && trace) {
      const at = trace.conversation.lastActivityAt || trace.conversation.updatedAt;
      last.textContent = at ? `最后活动 ${relativeText(Math.max(0, nowMs - at))}` : '最后活动 —';
    }
    for (const meta of document.querySelectorAll('.cx-session-meta[data-updated], .cx-active-meta[data-updated]')) {
      const updated = Number(meta.dataset.updated) || 0;
      meta.textContent = `${meta.dataset.label || ''} · ${relativeText(Math.max(0, nowMs - updated))}`;
    }
  }

  // ---------- wiring ----------
  function wire() {
    setupSelectPickers();
    const follow = $('followToggle');
    follow.checked = state.follow;
    follow.addEventListener('change', () => {
      state.follow = follow.checked;
      if (state.follow) {
        state.conversation = '';
        state.firstRender = true;
      } else {
        state.conversation = state.data?.selected || state.conversation || '';
      }
      state.etag = '';
      syncUrl();
      updateCloseListButton();
      pollSoon();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') pollSoon();
    });
    const scroll = $('scroll');
    scroll.addEventListener('scroll', scheduleJump, {passive: true});
    window.addEventListener('scroll', scheduleJump, {passive: true});
    $('jumpLatest').addEventListener('click', () => {
      scrollToLatest(true);
      scheduleJump();
      setTimeout(scheduleJump, 380);
    });
    $('jumpTop').addEventListener('click', () => {
      scrollToTop(true);
      scheduleJump();
      setTimeout(scheduleJump, 380);
    });
    $('closeList').addEventListener('click', resumeDetail);
    $('switchMain').addEventListener('click', () => {
      const nav = state.data?.trace?.navigation;
      if (nav?.parent?.conversationId) returnToMain(nav);
    });
    $('sidebarToggle').addEventListener('click', handleSidebarToggle);

    composerSlash = setupSlashMenu({
      input: $('composerInput'),
      menu: $('composerSlash'),
      includeModes: true,
      onMode: (modeId) => {
        state.composerMode = modeId;
        const select = $('composerMode');
        if (select) select.value = modeId;
        saveConversationMode(state.composerConversation, modeId);
        updateComposerUsage();
      },
      optionsFor: () => {
        const context = composerContext();
        return loadOptions({conversation: context?.conversationId || '', workspace: context?.workspace || ''});
      }
    });
    composerFullscreenSlash = setupSlashMenu({
      input: $('composerFullscreenInput'),
      menu: $('composerFullscreenSlash'),
      includeModes: true,
      onMode: (modeId) => {
        if (state.fullscreenMode === 'newSession') {
          state.newSessionMode = modeId;
          renderNewSessionModes(state.newSessionOptions?.modes?.length ? state.newSessionOptions.modes : FALLBACK_MODES);
          saveNewSessionPrefs();
          updateFullscreenMeta();
          return;
        }
        state.composerMode = modeId;
        const select = $('composerMode');
        if (select) select.value = modeId;
        saveConversationMode(state.composerConversation, modeId);
        updateComposerUsage();
        renderComposerSettings();
      },
      optionsFor: () => {
        if (state.fullscreenMode === 'newSession') {
          return loadOptions({workspace: $('newSessionWorkspace')?.value || state.newSessionWorkspace});
        }
        const context = composerContext();
        return loadOptions({conversation: context?.conversationId || '', workspace: context?.workspace || ''});
      }
    });
    newSessionSlash = setupSlashMenu({
      input: $('newSessionPrompt'),
      menu: $('newSessionSlash'),
      includeModes: true,
      onMode: (modeId) => {
        state.newSessionMode = modeId;
        renderNewSessionModes(state.newSessionOptions?.modes?.length ? state.newSessionOptions.modes : FALLBACK_MODES);
        saveNewSessionPrefs();
        updateFullscreenMeta();
      },
      optionsFor: () => loadOptions({workspace: $('newSessionWorkspace')?.value || state.newSessionWorkspace})
    });

    $('newSessionOpen').addEventListener('click', openNewSession);
    $('newSessionClose').addEventListener('click', closeNewSession);
    $('newSessionCancel').addEventListener('click', closeNewSession);
    $('newSessionBackdrop').addEventListener('click', closeNewSession);
    $('newSessionSubmit').addEventListener('click', submitNewSession);
    $('newSessionPromptExpand').addEventListener('click', openNewSessionFullscreen);
    loadNewSessionPrefs();
    const workspaceInput = $('newSessionWorkspace');
    const workspacePicker = workspaceInput?.closest('.cx-workspace-picker');
    workspaceInput.addEventListener('focus', () => openWorkspaceMenu(false));
    workspaceInput.addEventListener('click', () => openWorkspaceMenu(false));
    workspaceInput.addEventListener('input', () => {
      state.newSessionWorkspace = workspaceInput.value.trim();
      updateNewSessionWorkspaceHint();
      updateFullscreenMeta();
      openWorkspaceMenu(true);
    });
    workspaceInput.addEventListener('blur', () => {
      setTimeout(() => {
        if (!workspacePicker || !workspacePicker.contains(document.activeElement)) closeWorkspaceMenu();
      }, 130);
    });
    workspaceInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); closeWorkspaceMenu(); }
    });
    workspaceInput.addEventListener('change', () => {
      state.newSessionWorkspace = workspaceInput.value.trim();
      state.newSessionOptions = null;
      newSessionSlash?.close();
      saveNewSessionPrefs();
      updateFullscreenMeta();
      refreshNewSessionOptions();
    });
    $('newSessionWorkspaceToggle')?.addEventListener('mousedown', (event) => event.preventDefault());
    $('newSessionWorkspaceToggle')?.addEventListener('click', () => {
      const menu = $('newSessionWorkspaceMenu');
      if (menu && !menu.hidden) { closeWorkspaceMenu(); return; }
      workspaceInput.focus();
      openWorkspaceMenu(false);
    });
    $('newSessionModel').addEventListener('change', () => {
      state.newSessionModel = $('newSessionModel').value;
      applyNewSessionModelParams(state.newSessionOptions || {models: []}, state.newSessionParameters);
      saveNewSessionPrefs();
      updateFullscreenMeta();
    });
    for (const [fieldId, paramId] of NEW_SESSION_PARAM_FIELDS) {
      $(fieldId)?.addEventListener('change', () => {
        state.newSessionParameters = {...state.newSessionParameters, [paramId]: $(fieldId).value};
        saveNewSessionPrefs();
        updateFullscreenMeta();
      });
    }
    $('composerMode').addEventListener('change', () => {
      state.composerMode = $('composerMode').value;
      saveConversationMode(state.composerConversation, state.composerMode);
      updateComposerUsage();
      renderComposerSettings();
    });
    $('composerModel').addEventListener('change', () => {
      const modelId = $('composerModel').value;
      state.composerModel = modelId;
      const model = (state.composerOptions?.models || []).find((item) => item.id === modelId) || null;
      if (model) applyComposerModel(model, state.composerParameters);
    });
    for (const [fieldId, paramId] of COMPOSER_PARAM_FIELDS) {
      $(fieldId)?.addEventListener('change', () => {
        state.composerParameters = {...state.composerParameters, [paramId]: $(fieldId).value};
        updateComposerUsage();
        renderComposerSettings();
      });
    }
    $('composerSettingsOpen').addEventListener('click', openComposerSettings);
    $('composerSettingsClose').addEventListener('click', closeComposerSettings);
    $('composerSettingsDone').addEventListener('click', closeComposerSettings);
    $('composerSettingsBackdrop').addEventListener('click', closeComposerSettings);
    $('composerSettingsModal').addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeComposerSettings();
    });
    $('composerSettingsModel').addEventListener('change', () => {
      state.composerModel = $('composerSettingsModel').value;
      const composerModelSelect = $('composerModel');
      if (composerModelSelect && [...composerModelSelect.options].some((option) => option.value === state.composerModel)) {
        composerModelSelect.value = state.composerModel;
      }
      const model = (state.composerOptions?.models || []).find((item) => item.id === state.composerModel) || null;
      if (model) applyComposerModel(model, state.composerParameters);
      renderComposerSettings();
    });
    for (const [fieldId, paramId] of COMPOSER_SETTINGS_PARAM_FIELDS) {
      $(fieldId)?.addEventListener('change', () => {
        const value = $(fieldId).value;
        state.composerParameters = {...state.composerParameters, [paramId]: value};
        const targetId = paramId === 'context' ? 'composerContext' : paramId === 'reasoning' ? 'composerEffort' : 'composerFast';
        const target = $(targetId);
        if (target && [...target.options].some((option) => option.value === value)) target.value = value;
        updateComposerUsage();
        const usage = $('composerSettingsUsage');
        if (usage) usage.textContent = composerUsageSummary();
      });
    }
    $('composerUsage').addEventListener('click', (event) => {
      event.stopPropagation();
      const pop = $('composerUsagePop');
      if (!pop) return;
      const show = pop.hidden;
      pop.hidden = !show;
      if (show) updateComposerUsage();
    });
    document.addEventListener('click', (event) => {
      const pop = $('composerUsagePop');
      if (!pop || pop.hidden) return;
      const ring = $('composerUsage');
      if (pop.contains(event.target) || ring?.contains(event.target)) return;
      pop.hidden = true;
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const pop = $('composerUsagePop');
      if (pop && !pop.hidden) pop.hidden = true;
    });
    $('newSessionModal').addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') closeNewSession();
    });
    $('newSessionPrompt').addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (newSessionSlash?.handleKey(event)) return;
      if (event.key === 'Escape') { event.preventDefault(); closeNewSession(); return; }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        submitNewSession();
      }
    });

    const composerInput = $('composerInput');
    composerInput.addEventListener('input', () => {
      if (state.composerNote) {
        state.composerNote = '';
        updateComposer();
      }
      syncComposerHeight();
    });
    composerInput.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (composerSlash?.handleKey(event)) return;
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendComposerMessage();
      }
    });
    $('composerSend').addEventListener('click', () => sendComposerMessage());
    $('composerStop').addEventListener('click', stopConversation);
    $('composerExpand').addEventListener('click', openFullscreenInput);
    $('composerFullscreenClose').addEventListener('click', () => closeFullscreenInput());
    const fullscreenInput = $('composerFullscreenInput');
    fullscreenInput.addEventListener('input', () => {
      const note = $('composerFullscreenNote');
      if (note) {
        note.hidden = true;
        note.textContent = '';
      }
      if (state.fullscreenMode === 'newSession') {
        const source = $('newSessionPrompt');
        if (source) source.value = fullscreenInput.value;
      }
    });
    fullscreenInput.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (composerFullscreenSlash?.handleKey(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeFullscreenInput();
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        sendFullscreenMessage();
      }
    });
    $('composerFullscreenSend').addEventListener('click', sendFullscreenMessage);
    syncComposerHeight();
    updateComposer();

    setInterval(updateTimers, 250);
    addEventListener('resize', scheduleJump);
  }

  initSidebar();
  initLocationState();
  applyTheme();
  wire();
  renderNotice(null);
  poll();
})();
