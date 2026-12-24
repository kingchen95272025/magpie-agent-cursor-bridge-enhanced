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
    const firstTime = !state.seen.has(key);
    state.seen.add(key);
    const details = makeFold('cx-card cx-ask', key, {open: openKeys.has(key) || (firstTime && error)});
    if (pending) details.dataset.state = 'pending';
    else if (error) details.dataset.state = 'error';
    const status = toolStatusMeta(call);
    details.append(cardSummary({icon: 'question', title: `向用户提问 · ${firstQuestion}`, meta: status.text, metaState: status.state}));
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
        container.append(el('div', 'cx-empty-body', '等待用户回答…'));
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
        const option = (Array.isArray(question.options) ? question.options : []).find((item) => String(item?.id || '') === value || String(item?.label || '') === value);
        return {question: questionText(question), answer: String(option?.label || value), id, value};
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
    renderNotice(data);
    renderSessions(data);
    updateCloseListButton();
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
      scheduleJump();
      return;
    }
    if (!trace) {
      hideTrace();
      showEmpty('尚无执行记录：在 Grok Build（Cursor）中发起一次对话，执行过程会自动出现在这里。');
      updateLiveHeader();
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
    renderTimeline(trace);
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
