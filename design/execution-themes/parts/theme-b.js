/* ==========================================================================
 * 方案 B · 精密工坊（Precision Ops）—— 三栏仪器驾驶舱
 * 纯函数视图：所有辅助函数显式接收 ctx，不缓存模块级 _ctx，不修改 s。
 * ========================================================================== */
(function () {
  'use strict';

  const MONO_FIELDS = ['mode', 'model', 'context', 'effort', 'fast'];

  function dot(state, extra) {
    return `<span class="b-dot${extra ? ' ' + extra : ''}" data-state="${state || 'idle'}"></span>`;
  }

  function chev(ctx, open) {
    return `<span class="b-chev${open ? ' is-open' : ''}">${ctx.icon('chevron', 13)}</span>`;
  }

  function bTag(text, tone, cls) {
    return `<span class="b-tag${cls ? ' ' + cls : ''}"${tone ? ` data-tone="${tone}"` : ''}>${text}</span>`;
  }

  function statePill(label, state) {
    return `<span class="b-spill" data-state="${state || 'done'}">${dot(state)}<span>${label}</span></span>`;
  }

  function shortStatus(item, s, ctx) {
    if (item.id === s.currentConvId && !ctx.isSubView() && s.runStopped) return {state: 'error', label: '已停止'};
    if (item.status === 'waiting') return {state: 'waiting', label: '待回答'};
    if (item.running || item.status === 'running') return {state: 'running', label: '运行中'};
    if (item.status === 'error' || item.status === 'failed') return {state: 'error', label: '失败'};
    if (item.status === 'cancelled') return {state: 'error', label: '已取消'};
    return {state: 'done', label: item.statusLabel || '已完成'};
  }

  function matchesQuery(sess, proj, s) {
    const q = (s.search || '').trim().toLowerCase();
    if (s.statusFilter === 'running' && !(sess.running || sess.status === 'running')) return false;
    if (s.statusFilter === 'waiting' && sess.status !== 'waiting') return false;
    if (q) {
      const hay = `${sess.title} ${proj ? proj.name : ''} ${proj ? proj.short : ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function kvRow(ctx, k, v, extraCls) {
    return `<div class="b-kv${extraCls ? ' ' + extraCls : ''}"><span class="b-kv-k">${ctx.esc(k)}</span><span class="b-kv-dots"></span><span class="b-kv-v">${v}</span></div>`;
  }

  function todoMark(ctx, status) {
    if (status === 'completed') return `<span class="b-td-mark is-done">${ctx.icon('check', 11)}</span>`;
    if (status === 'in_progress') return `<span class="b-td-mark is-prog"><i></i></span>`;
    return `<span class="b-td-mark is-pend"></span>`;
  }

  function todoListInner(ctx, todos, compact) {
    const list = todos || [];
    const done = list.filter((t) => t.status === 'completed').length;
    const pct = list.length ? Math.round((done / list.length) * 100) : 0;
    return `<div class="b-td-prog-row"><div class="b-td-track"><div class="b-td-fill" style="width:${pct}%"></div></div><span class="b-mono b-td-pct">${done}/${list.length}</span></div>
      <div class="b-td-list">${list.map((t, i) => `<div class="b-td-item" data-st="${ctx.esc(t.status)}">
        <span class="b-td-idx">${String(i + 1).padStart(2, '0')}</span>
        ${todoMark(ctx, t.status)}
        <span class="b-td-text">${ctx.esc(t.text)}</span>
      </div>`).join('')}</div>${compact ? '' : `<div class="b-td-legend b-mono">COMPLETED ${done} · ACTIVE ${list.filter((t) => t.status === 'in_progress').length} · QUEUED ${list.filter((t) => t.status === 'pending').length}</div>`}`;
  }

  function usageColorVar(level) {
    return level === 'bad' ? 'var(--b-err)' : (level === 'warn' ? 'var(--b-wait)' : 'var(--b-fg-2)');
  }

  function usageGauge(ctx, u) {
    return `<div class="b-gauge-head">
        <span class="b-gauge-num" data-level="${ctx.esc(u.level)}">${ctx.esc(u.pctText)}</span>
        <span class="b-gauge-frac b-mono">${ctx.esc(u.used)} <em>/</em> ${ctx.esc(u.limit)}</span>
      </div>
      <div class="b-gauge-track" data-level="${ctx.esc(u.level)}">
        <div class="b-gauge-fill" style="width:${Math.min(100, u.pctNum)}%;background:${usageColorVar(u.level)}"></div>
        <i class="b-gauge-tick" style="left:25%"></i><i class="b-gauge-tick" style="left:50%"></i><i class="b-gauge-tick" style="left:70%"></i><i class="b-gauge-tick" style="left:90%"></i>
      </div>
      <div class="b-gauge-scale b-mono"><span>0</span><span>25</span><span>50</span><span>70</span><span>90</span><span>100%</span></div>`;
  }

  function usageDetailRows(ctx, u) {
    return `<div class="b-usage-detail">
      ${kvRow(ctx, '最近请求输入', `<span class="b-mono">${ctx.esc(u.used)}</span>`)}
      ${kvRow(ctx, '上下文窗口', `<span class="b-mono">${ctx.esc(u.limit)}</span>`)}
      ${kvRow(ctx, '占用比例', `<span class="b-mono">${ctx.esc(u.pctText)}</span>`)}
      <div class="b-usage-hint">${ctx.esc(u.hint)}</div>
    </div>`;
  }

  /* ---------------- 会话行 / 子代理树 / 会话列表 slot ---------------- */

  function desktopSessRow(sess, s, ctx) {
    const on = s.pane === 'detail' && s.currentConvId === sess.id;
    const st = shortStatus(sess, s, ctx);
    const meta = st.state === 'waiting'
      ? `<span class="b-mini-tag" data-tone="warn">待回答</span>`
      : `<span class="b-sess-rel b-mono">${ctx.esc(sess.rel || '')}</span>`;
    return `<div class="b-sess-row${on ? ' is-on' : ''}">
      <button type="button" class="b-sess-main" data-action="open-session" data-id="${ctx.esc(sess.id)}" title="${ctx.esc(sess.title)}">
        ${dot(st.state)}
        <span class="b-sess-title">${ctx.esc(sess.title)}</span>
        ${meta}
      </button>
      <button type="button" class="b-sess-more" data-action="session-menu" data-id="${ctx.esc(sess.id)}" aria-label="会话操作">${ctx.icon('more', 14)}</button>
    </div>`;
  }

  function subsTreeBlock(sess, s, ctx) {
    if (!sess.subagents || !sess.subagents.length) return '';
    const subs = sess.subagents.map((id) => ctx.data.subagents[id]).filter(Boolean);
    if (!subs.length) return '';
    const key = `subs:${sess.id}`;
    const hasCur = subs.some((x) => x.id === s.currentConvId);
    const open = key in s.folds ? Boolean(s.folds[key]) : hasCur;
    const runN = subs.filter((x) => x.running).length;
    return `<div class="b-sub-tree">
      <button type="button" class="b-tree-h" data-action="toggle-subs" data-id="${ctx.esc(sess.id)}">
        ${chev(ctx, open)}<span class="b-tree-label">子代理树</span><span class="b-mono b-tree-meta">${subs.length}${runN ? ` · ${runN} 运行` : ''}</span>
      </button>
      ${open ? `<div class="b-sub-items">${subs.map((sub) => {
        const on = s.pane === 'detail' && s.currentConvId === sub.id;
        const st = sub.running ? 'running' : dotStateSafe(ctx, sub);
        return `<button type="button" class="b-sub-item${on ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(sub.id)}">
          ${dot(st, sub.running ? 'is-sub-blue' : '')}<span class="b-sub-item-title">${ctx.esc(sub.title)}</span><span class="b-mono b-sub-dur">${ctx.esc(sub.duration || '')}</span>
        </button>`;
      }).join('')}</div>` : ''}
    </div>`;
  }

  function dotStateSafe(ctx, x) {
    const d = ctx.dotState(x);
    return d === 'done' ? 'done' : d;
  }

  function projectBlock(proj, s, ctx, isMobile) {
    const all = ctx.data.sessions.filter((x) => x.projectId === proj.id);
    const shown = all.filter((x) => matchesQuery(x, proj, s));
    const open = !proj.collapsed;
    const moreOpen = Boolean(s.folds[`more:${proj.id}`]);
    const filtering = Boolean((s.search || '').trim()) || s.statusFilter !== 'all';
    const limit = filtering || moreOpen ? shown.length : Math.min(5, shown.length);
    const visible = shown.slice(0, limit);

    const head = `<div class="b-proj-row">
      <button type="button" class="b-proj-main" data-action="toggle-project" data-id="${ctx.esc(proj.id)}" title="${ctx.esc(proj.path)}">
        ${chev(ctx, open)}
        <span class="b-proj-ic">${ctx.icon('folder', 14)}</span>
        <span class="b-proj-name">${ctx.esc(proj.name)}</span>
        ${proj.pinned ? `<span class="b-proj-pin">${ctx.icon('pin', 11)}</span>` : ''}
        <span class="b-mono b-proj-cnt">${all.length}</span>
      </button>
      <button type="button" class="b-row-ico" data-action="new-session-in-project" data-ws="${ctx.esc(proj.path)}" title="在此项目新建会话" aria-label="在此项目新建会话">${ctx.icon('plus', 14)}</button>
      <button type="button" class="b-row-ico" data-action="project-menu" data-id="${ctx.esc(proj.id)}" title="项目菜单" aria-label="项目菜单">${ctx.icon('more', 14)}</button>
    </div>`;

    if (!open) return `<div class="b-proj-block${isMobile ? ' b-m-proj-card' : ''}">${head}</div>`;

    if (isMobile) {
      const body = visible.length
        ? visible.map((x) => mobileSessCard(x, s, ctx)).join('')
        : `<div class="b-empty-line">当前筛选下暂无匹配会话</div>`;
      return `<div class="b-proj-block b-m-proj-card">${head}<div class="b-m-proj-sessions">${body}</div>
        ${limit < shown.length ? `<button type="button" class="b-load-more" data-action="load-more" data-id="${ctx.esc(proj.id)}">加载更多（剩余 ${shown.length - limit} 个会话）</button>` : ''}
      </div>`;
    }

    const body = visible.length
      ? visible.map((x) => desktopSessRow(x, s, ctx) + subsTreeBlock(x, s, ctx)).join('')
      : `<div class="b-empty-line">当前筛选下暂无会话</div>`;
    return `<div class="b-proj-block">${head}<div class="b-proj-children">${body}
      ${limit < shown.length ? `<button type="button" class="b-load-more" data-action="load-more" data-id="${ctx.esc(proj.id)}">加载更多（剩余 ${shown.length - limit}）</button>` : ''}
    </div></div>`;
  }

  function mobileSessCard(sess, s, ctx) {
    const on = s.pane === 'detail' && s.currentConvId === sess.id;
    const st = shortStatus(sess, s, ctx);
    const bg = on ? 'var(--b-row-on)' : 'var(--b-surface)';
    const subInfo = sess.subagents && sess.subagents.length ? ` · SUB ${sess.subagents.length}` : '';
    return `<div class="b-sess swipe-wrap">
      <div class="swipe-actions"><button type="button" class="b-sw-pin" data-action="pin-session" data-id="${ctx.esc(sess.id)}">钉住</button><button type="button" class="b-sw-del" data-action="delete-session" data-id="${ctx.esc(sess.id)}">删除</button></div>
      <div class="swipe-track"><div class="b-sess-solid${on ? ' is-on' : ''}" style="background:${bg}">
        <button type="button" class="b-m-sess-main" data-action="open-session" data-id="${ctx.esc(sess.id)}">
          ${dot(st.state)}
          <span class="b-m-sess-copy">
            <span class="b-m-sess-title">${ctx.esc(sess.title)}</span>
            <span class="b-m-sess-meta"><span class="b-m-sess-st" data-state="${st.state}">${ctx.esc(st.label)}</span> · ${ctx.esc(sess.rel || '刚刚')}${subInfo}</span>
          </span>
          ${sess.pinned ? `<span class="b-pin-ic">${ctx.icon('pin', 12)}</span>` : ''}
        </button>
        <button type="button" class="b-m-sess-more" data-action="session-menu" data-id="${ctx.esc(sess.id)}" aria-label="会话操作">${ctx.icon('more', 16)}</button>
      </div></div>
    </div>`;
  }

  function renderSessionList(s, ctx) {
    const isMobile = s.device === 'mobile';
    const groups = ctx.data.groups || [];
    const projects = ctx.data.projects || [];
    const sortedProjects = [...projects].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
    const q = (s.search || '').trim().toLowerCase();

    const projMatches = (p) => {
      if (!q) return true;
      if (p.name.toLowerCase().includes(q) || (p.short || '').toLowerCase().includes(q)) return true;
      return ctx.data.sessions.some((x) => x.projectId === p.id && matchesQuery(x, p, s));
    };

    const renderGroups = () => {
      let html = '';
      const used = new Set();
      for (const g of groups) {
        const inGroup = sortedProjects.filter((p) => p.groupId === g.id);
        if (!inGroup.length) continue;
        inGroup.forEach((p) => used.add(p.id));
        const visibleProjs = inGroup.filter(projMatches);
        const gOpen = !s.folds[`group:${g.id}`];
        const inner = visibleProjs.length
          ? visibleProjs.map((p) => projectBlock(p, s, ctx, isMobile)).join('')
          : `<div class="b-empty-line">无匹配项目组内会话</div>`;
        html += `<div class="b-group-block">
          <button type="button" class="b-group-h" data-action="toggle-group" data-id="${ctx.esc(g.id)}">
            ${chev(ctx, gOpen)}<span class="b-group-title">${ctx.esc(g.name)}</span><span class="b-mono b-group-cnt">${inGroup.length} 项目</span>
          </button>
          ${gOpen ? `<div class="b-group-body">${inner}</div>` : ''}
        </div>`;
      }
      const ungrouped = sortedProjects.filter((p) => !used.has(p.id) && (!p.groupId || !groups.some((g) => g.id === p.groupId)));
      if (ungrouped.length) {
        const ugVisible = ungrouped.filter(projMatches);
        if (ugVisible.length) {
          html += `<div class="b-group-block"><div class="b-group-h is-static"><span class="b-group-title">未分组项目</span><span class="b-mono b-group-cnt">${ungrouped.length} 项目</span></div>
            <div class="b-group-body">${ugVisible.map((p) => projectBlock(p, s, ctx, isMobile)).join('')}</div></div>`;
        }
      }
      return html;
    };

    if (isMobile) {
      const runningN = ctx.data.sessions.filter((x) => x.running).length;
      const waitN = ctx.data.sessions.filter((x) => x.status === 'waiting').length;
      const subN = Object.keys(ctx.data.subagents || {}).length;
      return `<div class="b-m-slot">
        <div class="b-m-tele">
          <div class="b-m-tele-cell"><span class="b-m-tele-k">RUNNING</span><span class="b-m-tele-v" style="color:var(--b-run)">${String(runningN).padStart(2, '0')}</span></div>
          <div class="b-m-tele-cell"><span class="b-m-tele-k">WAITING</span><span class="b-m-tele-v" style="color:${waitN ? 'var(--b-wait)' : 'inherit'}">${String(waitN).padStart(2, '0')}</span></div>
          <div class="b-m-tele-cell"><span class="b-m-tele-k">AGENTS</span><span class="b-m-tele-v">${String(subN).padStart(2, '0')}</span></div>
          <div class="b-m-tele-cell"><span class="b-m-tele-k">PROJECTS</span><span class="b-m-tele-v">${String(projects.length).padStart(2, '0')}</span></div>
        </div>
        <div class="b-m-list-head"><span class="b-mono">GROUPED MATRIX · 项目信号矩阵</span><span class="b-m-swipe-hint">左滑会话可钉住 / 删除</span></div>
        ${renderGroups() || `<div class="b-empty-box">没有匹配的会话或项目</div>`}
      </div>`;
    }

    const activeAll = ctx.data.sessions.filter((x) => x.running || x.status === 'waiting');
    const activeShown = activeAll.filter((x) => matchesQuery(x, ctx.data.projects.find((p) => p.id === x.projectId), s));
    const pinnedAll = ctx.data.sessions.filter((x) => x.pinned);
    const pinnedShown = pinnedAll.filter((x) => matchesQuery(x, ctx.data.projects.find((p) => p.id === x.projectId), s));
    const pKey = 'pinned-tree:global';
    const pOpen = Boolean(s.folds[pKey]);

    return `<div class="b-d-slot">
      <div class="b-sec-h">
        <span class="b-sec-title">活跃信号 <span class="b-mono b-sec-n">${activeAll.length}</span></span>
        <button type="button" class="b-link-btn" data-action="toggle-follow">${s.followActive ? '● 跟随中' : '○ 跟随关'}</button>
      </div>
      <div class="b-sec-body">
        ${activeShown.length ? activeShown.map((x) => desktopSessRow(x, s, ctx)).join('') : `<div class="b-empty-line">无匹配活跃信号</div>`}
      </div>
      <div class="b-pinned-wrap">
        <button type="button" class="b-tree-h b-pin-tree-h" data-action="toggle-pinned" data-id="global">
          ${chev(ctx, pOpen)}<span class="b-tree-label">钉住的会话</span><span class="b-mono b-tree-meta">${pinnedAll.length}</span>
        </button>
        ${pOpen ? `<div class="b-pin-items">${pinnedShown.length ? pinnedShown.map((x) => desktopSessRow(x, s, ctx)).join('') : `<div class="b-empty-line">无钉住会话</div>`}</div>` : ''}
      </div>
      <div class="b-sec-h">
        <span class="b-sec-title">项目与会话</span>
        <button type="button" class="b-link-btn" data-action="collapse-all">${s.allCollapsed ? '全部展开' : '全部收起'}</button>
      </div>
      ${renderGroups()}
    </div>`;
  }

  /* ---------------- HUD 与摘要规格条 ---------------- */

  function renderHud(s, ctx) {
    const sum = ctx.summary();
    const subs = ctx.subagentsOfMain();
    if (s.device === 'mobile') {
      return `<header class="b-m-hud">
        <button type="button" class="b-m-back" data-action="go-list" aria-label="返回会话列表">${ctx.icon('back', 20)}</button>
        <div class="b-m-hud-copy">
          <div class="b-m-hud-title">${ctx.esc(sum.title)}</div>
          <div class="b-m-hud-sub b-mono">${dot(sum.statusState)}<span>${ctx.esc(sum.statusLabel)} · ${ctx.esc(ctx.paramLabel('model'))}</span></div>
        </div>
        ${sum.isSub ? `<button type="button" class="b-m-main-btn" data-action="go-main" title="返回主会话">${ctx.icon('back', 12)}<span>主代理</span></button>` : ''}
        <button type="button" class="b-m-console-btn" data-action="toggle-agents" aria-label="打开代理编队与控制台">
          <span>控制台</span><span class="b-m-console-n b-mono">${subs.length + 1}</span>
        </button>
        <button type="button" class="b-m-hud-ico" data-action="toggle-settings" aria-label="会话设置">${ctx.icon('sliders', 17)}</button>
      </header>`;
    }

    const liveText = s.pane === 'list' ? 'LAN LINK · 正常' : (sum.statusState === 'running' ? 'LIVE · 实时链路' : (sum.statusState === 'waiting' ? 'WAIT · 待回答' : 'LINK · 在线'));
    return `<header class="b-hud">
      <button type="button" class="b-icon-sq ${s.sidebarOpen ? 'is-on' : ''}" data-action="toggle-sidebar" title="${s.sidebarOpen ? '隐藏信号矩阵侧栏' : '显示信号矩阵侧栏'}" aria-label="切换左侧栏">${ctx.icon('panel', 15)}</button>
      <div class="b-crumb">
        <div class="b-crumb-line">
          <span class="b-crumb-ws b-mono">${ctx.esc(sum.shortWs)}</span>
          <span class="b-crumb-sep">/</span>
          <span class="b-crumb-title">${ctx.esc(s.pane === 'list' ? '信号矩阵总览' : sum.title)}</span>
          ${s.pane === 'detail' ? bTag(sum.modeBadge, sum.isSub ? 'sub' : 'accent') : bTag('OVERVIEW', 'muted')}
        </div>
        <div class="b-crumb-sub b-mono">${ctx.esc(ctx.BRAND_SUB)} · 演示数据</div>
      </div>
      <div class="b-hud-right">
        ${s.pane === 'detail' && sum.isSub ? `<button type="button" class="b-btn b-btn-sm" data-action="go-main">${ctx.icon('back', 13)}<span>主代理</span></button>` : ''}
        <span class="b-live-tag b-mono">${dot(sum.statusState)}<span>${liveText}</span></span>
        <button type="button" class="b-btn b-btn-sm${s.rightPanelOpen ? ' is-on' : ''}" data-action="toggle-right-panel" title="开关右侧态势面板">${ctx.icon('panel', 14)}<span>面板</span></button>
        <button type="button" class="b-icon-sq" data-action="toggle-settings" title="会话设置" aria-label="会话设置">${ctx.icon('sliders', 15)}</button>
        <button type="button" class="b-icon-sq" data-action="toggle-theme" title="切换明暗主题" aria-label="切换主题">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 15)}</button>
      </div>
    </header>`;
  }

  function statsCells(ctx, stats) {
    return stats.map((st) => `<div class="b-spec-cell"><span class="b-spec-k">${ctx.esc(st.label)}</span><span class="b-spec-v b-mono">${ctx.esc(st.value)}</span></div>`).join('');
  }

  function renderSummaryStrip(s, ctx) {
    const sum = ctx.summary();
    const fastText = s.params.fast === 'on' ? '开' : '关';
    if (s.device === 'mobile') {
      return `<section class="b-spec b-spec-m">
        <button type="button" class="b-spec-m-btn" data-action="toggle-summary">
          ${dot(sum.statusState)}
          <span class="b-spec-m-ws b-mono">${ctx.esc(sum.shortWs)}</span>
          <span class="b-spec-m-mid b-mono">${ctx.esc(sum.roundsText)} · ${ctx.esc(ctx.paramLabel('model'))}</span>
          <span class="b-spec-m-st" data-state="${sum.statusState}">${ctx.esc(sum.statusLabel)}</span>
          ${chev(ctx, s.summaryExpanded)}
        </button>
        ${s.summaryExpanded ? `<div class="b-spec-m-more">
          <div class="b-spec-grid">${statsCells(ctx, sum.stats)}</div>
          <div class="b-spec-m-foot"><span class="b-mono b-spec-m-wsfull">${ctx.esc(sum.workspace)}</span><button type="button" class="b-btn b-btn-xs" data-action="copy-id" data-id="${ctx.esc(sum.id)}">复制 ID</button></div>
        </div>` : ''}
      </section>`;
    }

    return `<section class="b-spec">
      <div class="b-spec-top">
        ${dot(sum.statusState)}
        <span class="b-spec-title">${ctx.esc(sum.title)}</span>
        ${statePill(sum.statusLabel, sum.statusState)}
        ${bTag(sum.modeBadge, sum.isSub ? 'sub' : 'muted')}
        <span class="b-flex-sp"></span>
        <button type="button" class="b-spec-id b-mono" data-action="copy-id" data-id="${ctx.esc(sum.id)}" title="复制会话 ID">${ctx.icon('link', 12)}<span>${ctx.esc(sum.id)}</span></button>
        <button type="button" class="b-btn b-btn-xs" data-action="toggle-summary">${s.summaryExpanded ? '收起指标' : '5 项指标'}</button>
      </div>
      <div class="b-spec-meta b-mono">
        <span class="b-spec-ws" title="${ctx.esc(sum.workspace)}">${ctx.esc(sum.workspace)}</span>
        <span class="b-spec-sep">/</span><span>${ctx.esc(sum.roundsText)} · ${ctx.esc(sum.runsText)}</span>
        <span class="b-spec-sep">/</span><span>${ctx.esc(sum.usageText)}</span>
        <span class="b-spec-sep">/</span><span>${ctx.esc(ctx.paramLabel('model'))} · ${ctx.esc(ctx.paramLabel('effort'))} · Fast ${fastText}</span>
      </div>
      ${s.summaryExpanded ? `<div class="b-spec-grid">${statsCells(ctx, sum.stats)}</div>` : ''}
    </section>`;
  }

  function renderMobileAgentStrip(s, ctx) {
    const subs = ctx.subagentsOfMain();
    const main = ctx.mainConv();
    const mainOn = !ctx.isSubView();
    return `<div class="b-m-agents" role="navigation" aria-label="代理快速切换">
      <button type="button" class="b-m-ag-chip${mainOn ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(main.id)}">
        ${bTag('MAIN', 'muted', 'b-tag-xs')}<span class="b-m-ag-t">主会话</span>
      </button>
      ${subs.map((sub) => `<button type="button" class="b-m-ag-chip b-m-ag-sub${sub.active ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(sub.id)}">
        ${dot(sub.dot, sub.running ? 'is-sub-blue' : '')}<span class="b-m-ag-t">${ctx.esc(sub.title)}</span><span class="b-mono b-m-ag-d">${ctx.esc(sub.duration)}</span>
      </button>`).join('')}
    </div>`;
  }

  /* ---------------- 时间线与仪器模块卡 ---------------- */

  function openBtnHtml(ctx, item, cls, withLabel) {
    const lbl = withLabel ? '<span>全屏查看</span>' : '';
    if (item.toolType === 'shell') {
      return `<button type="button" class="${cls}" data-action="open-terminal" data-title="${ctx.esc(item.title)}" data-command="${ctx.esc(item.command || '')}" data-meta="${ctx.esc(item.meta || '')}" title="全屏终端" aria-label="全屏终端">${ctx.icon('expand', 13)}${lbl}</button>`;
    }
    if (item.path && (item.toolType === 'read' || item.toolType === 'write' || item.toolType === 'replace')) {
      return `<button type="button" class="${cls}" data-action="open-file" data-kind="${item.canDiff ? 'diff' : 'code'}" data-path="${ctx.esc(item.path)}" data-title="${ctx.esc(item.title)}" data-line="${ctx.esc(item.line || '')}" data-meta="${ctx.esc(item.meta || '')}" title="全屏查看" aria-label="全屏查看">${ctx.icon('expand', 13)}${lbl}</button>`;
    }
    return '';
  }

  function renderCall(item, s, ctx) {
    if (item.toolType === 'task') {
      const st = item.running && !s.runStopped ? 'running' : 'done';
      const summary = item.result || item.prompt || '';
      return `<section class="b-task" data-open="${item.open ? '1' : '0'}">
        <div class="b-task-head">
          <span class="b-tag" data-tone="sub">AGENT</span><span class="b-task-kind">子代理</span>
          <span class="b-flex-sp"></span>
          <span class="b-task-dur b-mono">${ctx.esc(item.duration || '')}</span>
          ${statePill(item.running && !s.runStopped ? '运行中' : (item.meta || '已完成'), st)}
        </div>
        <div class="b-task-title">${ctx.esc(item.title)}</div>
        ${summary ? `<div class="b-task-sum">${item.result ? '' : `<span class="b-task-sum-k b-mono">PROMPT · </span>`}${ctx.esc(summary)}</div>` : ''}
        <div class="b-task-acts">
          <button type="button" class="b-task-go" data-action="open-session" data-id="${ctx.esc(item.subagentId)}"><span>查看子代理</span>${ctx.icon('arrow-right', 14)}</button>
          <button type="button" class="b-btn b-btn-sm" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}">${item.open ? '收起详情' : '任务详情'}</button>
        </div>
        ${item.open ? `<div class="b-task-detail">
          <div class="b-task-sec"><div class="b-sec-mini b-mono">PROMPT · 任务提示词</div><div class="b-task-sec-t">${ctx.esc(item.prompt || '')}</div></div>
          <div class="b-task-sec"><div class="b-sec-mini b-mono">RESULT · 返回结果</div><div class="b-task-sec-t${item.result ? '' : ' is-muted'}">${item.result ? ctx.esc(item.result) : '子代理正在执行中，点击「查看子代理」进入其独立轨迹实时跟踪。'}</div></div>
        </div>` : ''}
      </section>`;
    }

    const badgeMap = {read: 'READ', replace: 'DIFF', write: 'WRITE', shell: 'SH', todo: 'TODO', ask: 'ASK', search: 'FIND'};
    const badge = badgeMap[item.toolType] || item.badge || 'TOOL';
    let title = item.title || '';
    let subLine = '';
    if (item.toolType === 'read' || item.toolType === 'write' || item.toolType === 'replace') {
      subLine = (item.dir || '') + (item.title || '') || item.path || '';
    } else if (item.toolType === 'shell') {
      subLine = item.command || item.sub || '';
    } else if (item.toolType === 'search') {
      subLine = item.sub ? `${item.sub} · ${item.path || ''}` : (item.path || '');
    } else if (item.toolType === 'ask') {
      subLine = `${(item.questions || []).length || 2} 项决策待确认 · AskQuestion`;
    } else if (item.sub) {
      subLine = item.sub;
    }

    let sideMeta = '';
    let mobileMeta = '';
    if (item.toolType === 'write' || item.toolType === 'replace') {
      sideMeta = `<span class="b-diff-num b-mono"><b class="add-t">+${item.add || 0}</b><b class="del-t">−${item.del || 0}</b></span>`;
    } else if (item.toolType === 'todo' && item.todos) {
      const dn = item.todos.filter((t) => t.status === 'completed').length;
      sideMeta = `<span class="b-side-meta b-mono">${dn}/${item.todos.length} 完成</span>`;
    } else if (item.toolType === 'shell') {
      const live = item.pending && !s.runStopped;
      sideMeta = `<span class="b-side-state b-mono b-hide-m" data-state="${live ? 'running' : (s.runStopped ? 'error' : 'done')}">${dot(live ? 'running' : (s.runStopped ? 'error' : 'done'))}<span>${ctx.esc(item.meta || (live ? '运行中' : '已完成'))}</span></span><span class="b-side-state b-mono b-only-m" data-state="${live ? 'running' : 'done'}">${dot(live ? 'running' : 'done')}</span>`;
    } else if (item.toolType === 'ask') {
      sideMeta = `<span class="b-mini-tag" data-tone="${item.metaState === 'ok' ? 'ok' : 'warn'}">${ctx.esc(item.meta || '待回答')}</span>`;
    } else if (item.meta) {
      mobileMeta = item.toolType === 'read' && item.line ? `:${item.line}` : item.meta.split(' ')[0];
      sideMeta = `<span class="b-side-meta b-mono b-hide-m">${ctx.esc(item.meta)}</span><span class="b-side-meta b-mono b-only-m">${ctx.esc(mobileMeta)}</span>`;
    }

    const headFull = openBtnHtml(ctx, item, 'b-icon-sq b-head-full', false);
    let body = '';
    if (item.open) {
      const innerOpenBtn = openBtnHtml(ctx, item, 'b-btn b-btn-xs', true);
      const openBar = innerOpenBtn
        ? `<div class="b-mod-openbar"><span class="b-mono b-mod-openbar-p">${ctx.esc(item.path || item.command || '')}</span>${innerOpenBtn}</div>`
        : '';
      if (item.toolType === 'shell') {
        const live = item.pending && !s.runStopped;
        body = `${openBar}<div class="b-term-wrap">
          <div class="b-term-top b-mono"><span>TERM · STDOUT/STDERR</span><span>UTF-8 · zsh</span></div>
          <div class="b-term-screen">${ctx.termHtml(item.command, item.output)}</div>
          <div class="b-term-foot${live ? '' : ' is-done'}">${live ? `<span class="b-dot" data-state="running"></span><span class="b-mono">RUNNING · 正在读取输出</span>` : `<span class="b-mono">EXIT · ${ctx.esc(s.runStopped && item.pending ? '已取消' : (item.meta || '已完成'))}</span>`}</div>
        </div>`;
      } else if (item.toolType === 'write' || item.toolType === 'replace') {
        body = `${openBar}<div class="b-diff-box">
          <div class="b-code-top b-mono"><span>DIFF · ${ctx.esc((item.dir || '') + (item.title || ''))}</span><span><b class="add-t">+${item.add || 0}</b> <b class="del-t">−${item.del || 0}</b></span></div>
          <div class="b-code-scroll">${ctx.diffHtml(item.diff || [])}</div>
        </div>`;
      } else if (item.toolType === 'read') {
        body = `${openBar}<div class="b-code-box">
          <div class="b-code-top b-mono"><span>SOURCE · 只读快照</span><span>${ctx.esc(item.meta || '')}</span></div>
          <div class="b-code-scroll">${ctx.codeHtml(item.codeLines || [], item.startLine || 1, item.line || 0)}</div>
        </div>`;
      } else if (item.toolType === 'todo') {
        body = `<div class="b-todo-box">${todoListInner(ctx, item.todos, true)}</div>`;
      } else if (item.toolType === 'search') {
        body = `<div class="b-match-list">${(item.matches || []).map((m) => {
          const parts = String(m).split(':');
          const p = parts[0];
          const ln = parts.slice(1).join(':');
          return `<button type="button" class="b-match-row" data-action="open-file" data-kind="code" data-path="${ctx.esc(p)}" data-line="${ctx.esc(ln)}" data-title="${ctx.esc(p.split('/').pop())}">
            <span class="b-mono b-match-p">${ctx.esc(p)}</span><span class="b-mono b-match-l">:${ctx.esc(ln)}</span><span class="b-match-arr">${ctx.icon('arrow-right', 13)}</span>
          </button>`;
        }).join('')}</div>`;
      } else if (item.toolType === 'ask') {
        const qs = item.questions || ctx.ASK_QUESTIONS;
        body = `<div class="b-ask-tl">
          ${qs.map((q, qi) => `<div class="b-ask-tl-q">
            <div class="b-ask-tl-qt"><span class="b-mono b-ask-tl-qn">${String(qi + 1).padStart(2, '0')}</span><span>${ctx.esc(q.prompt)}</span></div>
            <div class="b-ask-tl-opts">${(q.options || []).map((o, oi) => `<span class="b-ask-tl-opt"><b class="b-mono">${String.fromCharCode(65 + oi)}</b> ${ctx.esc(o.label)}</span>`).join('')}</div>
          </div>`).join('')}
          <div class="b-ask-tl-foot"><span class="b-mono">${item.pendingAsk ? 'STATUS: AWAITING USER INPUT' : 'STATUS: ANSWERED'}</span>${item.pendingAsk ? `<button type="button" class="b-btn b-btn-sm b-btn-primary" data-action="ask-open">前往作答</button>` : bTag('已提交', 'ok')}</div>
        </div>`;
      }
    }

    return `<section class="b-mod" data-tool="${ctx.esc(item.toolType)}" data-open="${item.open ? '1' : '0'}">
      <div class="b-mod-head">
        <button type="button" class="b-mod-main" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}">
          <span class="b-tag b-mod-tag" data-tool="${ctx.esc(item.toolType)}">${badge}</span>
          <span class="b-mod-copy">
            <span class="b-mod-title">${ctx.esc(title)}</span>
            ${subLine ? `<span class="b-mod-sub b-mono" title="${ctx.esc(subLine)}">${ctx.esc(subLine)}</span>` : ''}
          </span>
        </button>
        <div class="b-mod-side">
          ${sideMeta}
          ${headFull}
          <button type="button" class="b-icon-sq b-chev-btn" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}" aria-label="${item.open ? '收起模块' : '展开模块'}">${chev(ctx, item.open)}</button>
        </div>
      </div>
      ${body ? `<div class="b-mod-body">${body}</div>` : ''}
    </section>`;
  }

  function renderFlow(s, ctx) {
    const flow = ctx.flow();
    let html = '';
    for (const item of flow) {
      if (item.type === 'user') {
        html += `<article class="b-user">
          <div class="b-user-h b-mono"><span>${item.role === '任务提示词' ? 'PROMPT · 任务提示词' : 'USER'}${item.time ? ` · ${ctx.esc(item.time)}` : ''}</span><span class="b-user-tag">${item.role === '任务提示词' ? 'TASK INPUT' : 'OPERATOR'}</span></div>
          <div class="b-user-t">${ctx.esc(item.text)}</div>
        </article>`;
      } else if (item.type === 'round-head') {
        const active = item.status === '运行中' || item.status === '正在执行';
        html += `<div class="b-round">
          <span class="b-round-tag">${ctx.esc(item.label || `第 ${item.round} 轮`)}</span>
          <span class="b-round-model b-mono">${ctx.esc(item.model || '')}</span>
          <span class="b-round-meta b-mono">${ctx.esc(item.meta || '')}</span>
          ${item.status ? `<span class="b-round-st" data-state="${active ? 'running' : 'error'}">${ctx.esc(item.status)}</span>` : ''}
          <span class="b-round-line"></span>
        </div>`;
      } else if (item.type === 'thought') {
        html += `<div class="b-thought${item.open ? ' is-open' : ''}">
          <button type="button" class="b-thought-h" data-action="toggle-fold" data-key="${ctx.esc(item.foldKey)}">
            ${ctx.icon('sparkle', 13)}<span class="b-thought-l">思考</span><span class="b-mono b-thought-m">${ctx.esc(item.meta || '')}</span><span class="b-flex-sp"></span><span class="b-mono b-thought-tag">THINK</span>${chev(ctx, item.open)}
          </button>
          ${item.open ? `<div class="b-thought-b">${ctx.esc(item.text)}</div>` : ''}
        </div>`;
      } else if (item.type === 'assistant') {
        html += `<div class="b-md b-assistant">${ctx.md(item.text)}</div>`;
      } else if (item.type === 'call') {
        html += renderCall(item, s, ctx);
      }
    }
    if (!s.runStopped && ctx.currentItem().running && !s.askVisible) {
      html += `<div class="b-live-foot b-mono">${dot('running', 'breath')}<span>LIVE STREAM · 实时读取 bridge.db 与 Cursor Agent Host 事件</span></div>`;
    }
    return html;
  }

  /* ---------------- 态势面板与复用面板块 ---------------- */

  function panelHead(idx, title, en, rightHtml) {
    return `<div class="b-pc-h"><span class="b-pc-idx b-mono">${idx}</span><span class="b-pc-title">${title}</span><span class="b-pc-en b-mono">${en}</span>${rightHtml || ''}</div>`;
  }

  function sessionPanelBody(s, ctx) {
    const sum = ctx.summary();
    return `<div class="b-pc-status-row">${statePill(sum.statusLabel, sum.statusState)}${bTag(sum.modeBadge, sum.isSub ? 'sub' : 'muted')}${bTag(ctx.paramLabel('mode'), 'accent')}</div>
      <div class="b-kv-list">
        ${sum.stats.map((st) => kvRow(ctx, st.label, `<span class="b-mono">${ctx.esc(st.value)}</span>`)).join('')}
        ${kvRow(ctx, '轮次 / 对话', `<span class="b-mono">${ctx.esc(sum.roundsText)} · ${ctx.esc(sum.runsText)}</span>`)}
        ${kvRow(ctx, '模型', `<span class="b-mono">${ctx.esc(sum.model)}</span>`)}
      </div>
      <div class="b-pc-ws b-mono" title="${ctx.esc(sum.workspace)}">${ctx.esc(sum.workspace)}</div>
      <div class="b-pc-id-row"><span class="b-mono b-pc-id" title="${ctx.esc(sum.id)}">${ctx.esc(sum.id)}</span><button type="button" class="b-btn b-btn-xs" data-action="copy-id" data-id="${ctx.esc(sum.id)}">复制 ID</button></div>
      <div class="b-pc-tok b-mono">${ctx.esc(sum.usageText)}</div>`;
  }

  function usagePanelBody(s, ctx) {
    const u = ctx.usage();
    return `${usageGauge(ctx, u)}
      <button type="button" class="b-btn b-btn-xs b-full-w b-mt8" data-action="toggle-usage">${s.usageOpen ? '收起占用说明' : '展开占用详情'}</button>
      ${s.usageOpen ? usageDetailRows(ctx, u) : ''}`;
  }

  function agentsRosterInner(s, ctx, roomy) {
    const main = ctx.mainConv();
    const subs = ctx.subagentsOfMain();
    const mainOn = !ctx.isSubView();
    const mainSt = shortStatus(main, s, ctx);
    return `<div class="b-roster${roomy ? ' is-roomy' : ''}">
      <button type="button" class="b-ros-row${mainOn ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(main.id)}">
        ${dot(mainSt.state)}
        <span class="b-ros-copy"><span class="b-ros-title">主会话 · 主代理</span><span class="b-ros-sub">${ctx.esc(main.title)}</span></span>
        <span class="b-mono b-ros-meta">${mainOn ? '当前' : (mainSt.state === 'running' ? 'RUN' : 'MAIN')}</span>
        ${mainOn ? ctx.icon('check', 14, 'b-ros-check') : ''}
      </button>
      ${subs.map((sub, i) => {
        const st = sub.running ? 'running' : sub.dot;
        return `<button type="button" class="b-ros-row${sub.active ? ' is-on' : ''}" data-action="open-session" data-id="${ctx.esc(sub.id)}">
          ${dot(st, sub.running ? 'is-sub-blue' : '')}
          <span class="b-ros-copy"><span class="b-ros-title">${ctx.esc(sub.title)}</span><span class="b-ros-sub b-mono">SUB-${String(i + 1).padStart(2, '0')} · ${ctx.esc(sub.statusLabel || (sub.running ? '运行中' : '已完成'))} · ${ctx.esc(sub.duration || '')}</span></span>
          <span class="b-mono b-ros-meta">${ctx.esc(sub.duration || '')}</span>
          ${sub.active ? ctx.icon('check', 14, 'b-ros-check') : ''}
        </button>`;
      }).join('')}
    </div>`;
  }

  function renderRightPanel(s, ctx) {
    const subs = ctx.subagentsOfMain();
    const runSubs = subs.filter((x) => x.running).length;
    return `<aside class="b-right" aria-label="态势面板">
      <div class="b-right-bar">
        <span class="b-mono b-right-bar-en">TELEMETRY</span>
        <span class="b-right-bar-title">常驻态势</span>
        <span class="b-flex-sp"></span>
        <button type="button" class="b-icon-sq" data-action="toggle-right-panel" title="收起态势面板" aria-label="收起态势面板">${ctx.icon('close', 14)}</button>
      </div>
      <div class="b-right-scroll" data-scroll>
        <section class="b-pc">
          ${panelHead('01', '会话概览', 'SESSION', `<button type="button" class="b-icon-sq b-pc-mini-btn" data-action="toggle-settings" title="会话设置">${ctx.icon('sliders', 13)}</button>`)}
          <div class="b-pc-b">${sessionPanelBody(s, ctx)}</div>
        </section>
        <section class="b-pc${s.usageOpen ? ' is-hi' : ''}">
          ${panelHead('02', '上下文占用', 'CONTEXT', bTag(ctx.usage().level === 'ok' ? 'NORMAL' : (ctx.usage().level === 'warn' ? 'WARN' : 'HIGH'), ctx.usage().level === 'ok' ? 'muted' : (ctx.usage().level === 'warn' ? 'warn' : 'err')))}
          <div class="b-pc-b">${usagePanelBody(s, ctx)}</div>
        </section>
        <section class="b-pc">
          ${panelHead('03', '代理编队', 'AGENTS', `<span class="b-mono b-pc-cnt">${runSubs} 运行 / ${subs.length + 1} 成员</span>`)}
          <div class="b-pc-b b-pc-b-flush">${agentsRosterInner(s, ctx, false)}</div>
        </section>
        <section class="b-pc">
          ${panelHead('04', '实时待办', 'TODO', `<span class="b-mono b-pc-cnt">${ctx.todos().filter((t) => t.status === 'completed').length}/${ctx.todos().length}</span>`)}
          <div class="b-pc-b">${todoListInner(ctx, ctx.todos(), false)}</div>
        </section>
      </div>
    </aside>`;
  }

  /* ---------------- 桌面信号矩阵总览 ---------------- */

  function renderOverview(s, ctx) {
    const sessions = ctx.data.sessions;
    const running = sessions.filter((x) => x.running);
    const waiting = sessions.filter((x) => x.status === 'waiting');
    const done = sessions.filter((x) => !x.running && x.status !== 'waiting');
    const activeList = sessions.filter((x) => x.running || x.status === 'waiting');
    const subCount = Object.keys(ctx.data.subagents || {}).length;
    const total = Math.max(1, sessions.length);

    return `<div class="b-stream b-ov-scroll" data-scroll data-main-scroll><div class="b-ov">
      <section class="b-ov-banner">
        <div class="b-ov-banner-l">
          <div class="b-mono b-ov-en">SIGNAL MATRIX · BRIDGE.DB MIRROR</div>
          <h2 class="b-ov-title">会话与项目信号总览</h2>
          <div class="b-ov-desc">Grok Build（Cursor）· Magpie Bridge 局域网远程控制 · 以下为演示数据</div>
        </div>
        <div class="b-ov-banner-r">
          <button type="button" class="b-btn" data-action="open-group-modal">${ctx.icon('layers', 14)}<span>新建项目组</span></button>
          <button type="button" class="b-btn b-btn-primary" data-action="new-session">${ctx.icon('plus', 14)}<span>新建会话</span></button>
        </div>
      </section>

      <section class="b-ov-dist">
        <div class="b-ov-dist-top"><span class="b-mono">SIGNAL DISTRIBUTION · 状态分布</span><span class="b-mono">共 ${sessions.length} 个主会话</span></div>
        <div class="b-ov-dist-bar">
          <div class="b-ov-seg" data-seg="running" style="flex:${running.length}" title="运行中 ${running.length}"></div>
          <div class="b-ov-seg" data-seg="waiting" style="flex:${waiting.length}" title="待回答 ${waiting.length}"></div>
          <div class="b-ov-seg" data-seg="done" style="flex:${done.length}" title="已完成 ${done.length}"></div>
        </div>
        <div class="b-ov-legend b-mono">
          <span>${dot('running')}运行中 ${running.length}</span>
          <span>${dot('waiting')}待回答 ${waiting.length}</span>
          <span>${dot('done')}已完成 ${done.length}</span>
          <span class="b-flex-sp"></span>
          <span>占比 RUN ${Math.round((running.length / total) * 100)}% · WAIT ${Math.round((waiting.length / total) * 100)}%</span>
        </div>
      </section>

      <div class="b-ov-kpis">
        <div class="b-ov-kpi"><span class="b-mono b-ov-kpi-k">RUNNING · 运行中</span><span class="b-ov-kpi-v b-mono" style="color:var(--b-run)">${String(running.length).padStart(2, '0')}</span></div>
        <div class="b-ov-kpi"><span class="b-mono b-ov-kpi-k">WAITING · 待回答</span><span class="b-ov-kpi-v b-mono" style="color:var(--b-wait)">${String(waiting.length).padStart(2, '0')}</span></div>
        <div class="b-ov-kpi"><span class="b-mono b-ov-kpi-k">SUBAGENTS · 子代理</span><span class="b-ov-kpi-v b-mono" style="color:var(--b-sub)">${String(subCount).padStart(2, '0')}</span></div>
        <div class="b-ov-kpi"><span class="b-mono b-ov-kpi-k">PROJECTS · 接入项目</span><span class="b-ov-kpi-v b-mono">${String(ctx.data.projects.length).padStart(2, '0')}</span></div>
      </div>

      <div class="b-ov-sec-h"><span class="b-ov-sec-t">活跃与待回答会话</span><span class="b-mono b-ov-sec-m">${activeList.length} SIGNALS</span></div>
      <div class="b-ov-grid">
        ${activeList.map((r) => {
          const proj = ctx.data.projects.find((p) => p.id === r.projectId) || ctx.data.projects[0];
          const st = shortStatus(r, s, ctx);
          return `<div class="b-ov-card">
            <div class="b-ov-card-top">${dot(st.state)}<span class="b-ov-card-title">${ctx.esc(r.title)}</span>${statePill(st.label, st.state)}</div>
            <div class="b-ov-card-meta b-mono">${ctx.esc(proj.short)} · ${ctx.esc(r.rel || '刚刚')}</div>
            <div class="b-ov-card-foot">
              <button type="button" class="b-btn b-btn-sm${st.state === 'waiting' ? ' b-btn-primary' : ''}" data-action="open-session" data-id="${ctx.esc(r.id)}"><span>${st.state === 'waiting' ? '前往作答' : '进入会话'}</span>${ctx.icon('arrow-right', 13)}</button>
              <button type="button" class="b-btn b-btn-sm" data-action="new-session-in-project" data-ws="${ctx.esc(proj.path)}">同项目新建</button>
            </div>
          </div>`;
        }).join('') || `<div class="b-empty-box">当前没有运行中或待回答的会话</div>`}
      </div>

      <div class="b-ov-sec-h"><span class="b-ov-sec-t">项目矩阵</span><span class="b-mono b-ov-sec-m">${ctx.data.projects.length} PROJECTS</span></div>
      <div class="b-ov-grid">
        ${ctx.data.projects.map((p) => {
          const list = sessions.filter((x) => x.projectId === p.id);
          return `<div class="b-ov-card">
            <div class="b-ov-card-top">${ctx.icon('folder', 15)}<span class="b-ov-card-title" title="${ctx.esc(p.name)}">${ctx.esc(p.name)}</span><span class="b-mono b-ov-card-n">${list.length}</span>
              <button type="button" class="b-icon-sq" data-action="new-session-in-project" data-ws="${ctx.esc(p.path)}" title="在此项目新建会话">${ctx.icon('plus', 14)}</button>
              <button type="button" class="b-icon-sq" data-action="project-menu" data-id="${ctx.esc(p.id)}" title="项目菜单">${ctx.icon('more', 14)}</button>
            </div>
            <div class="b-ov-card-meta b-mono" title="${ctx.esc(p.path)}">${ctx.esc(p.path)}</div>
            <div class="b-ov-mini">${list.slice(0, 4).map((x) => `<button type="button" class="b-ov-mini-row" data-action="open-session" data-id="${ctx.esc(x.id)}">
              ${dot(ctx.dotState(x))}<span class="b-ov-mini-t">${ctx.esc(x.title)}</span><span class="b-mono b-ov-mini-r">${ctx.esc(x.rel || '')}</span>
            </button>`).join('')}</div>
          </div>`;
        }).join('')}
      </div>
    </div></div>`;
  }

  /* ---------------- 底部停靠区：队列 / Ask / Composer ---------------- */

  function renderUsageBtn(ctx) {
    const u = ctx.usage();
    const r = 18.4;
    const c = 2 * Math.PI * r;
    const dash = (u.pctNum / 100) * c;
    return `<button type="button" class="b-usage-btn b-ring-44" data-action="toggle-usage" title="上下文占用 ${u.pctText}（点击查看详情）" aria-label="上下文占用 ${u.pctText}">
      <svg width="44" height="44" viewBox="0 0 44 44" fill="none" aria-hidden="true">
        <circle cx="22" cy="22" r="${r}" stroke="var(--b-line-strong)" stroke-width="3.2"/>
        <circle cx="22" cy="22" r="${r}" stroke="${usageColorVar(u.level)}" stroke-width="3.2" stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 22 22)"/>
      </svg>
      <span class="b-mono b-ring-center">${Math.round(u.pctNum)}</span>
    </button>`;
  }

  function renderAskPanel(s, ctx) {
    if (!s.askVisible) return '';
    if (s.askMin) {
      return `<button type="button" class="b-ask-min" data-action="ask-min-toggle">
        ${dot('waiting')}<span class="b-ask-min-l">向用户提问 · 等待你的回答</span><span class="b-mono b-ask-min-m">ASK · 点击展开</span>${ctx.icon('chevron-up', 14)}
      </button>`;
    }
    const questions = ctx.ASK_QUESTIONS;
    const d = s.askDraft;
    return `<section class="b-ask-dock" aria-label="向用户提问">
      <div class="b-ask-h">
        ${bTag('ASK', 'warn')}
        <span class="b-ask-title">向用户提问</span>
        <span class="b-ask-sub b-mono">${s.askSubmitted ? 'SUBMITTED' : 'AWAITING INPUT'}</span>
        <span class="b-flex-sp"></span>
        <button type="button" class="b-btn b-btn-xs b-ask-min-btn" data-action="ask-min-toggle">${ctx.icon('chevron-down', 12)}<span>收起</span></button>
      </div>
      <div class="b-ask-b">
        ${questions.map((q, qi) => `<div class="b-ask-q">
          <div class="b-ask-q-h">
            <span class="b-mono b-ask-q-no">${String(qi + 1).padStart(2, '0')}<em>/${String(questions.length).padStart(2, '0')}</em></span>
            <span class="b-ask-q-p">${ctx.esc(q.prompt)}</span>
          </div>
          <div class="b-ask-opts">
            ${q.options.map((opt, oi) => {
              const sel = (d.sel[q.id] || []).includes(opt.id);
              return `<button type="button" class="b-ask-opt${sel ? ' is-sel' : ''}" data-selected="${sel ? '1' : '0'}" data-action="ask-choose" data-qid="${q.id}" data-opt="${opt.id}" data-multi="${q.allowMultiple ? '1' : '0'}">
                <span class="b-ask-shape ${q.allowMultiple ? 'is-multi' : 'is-single'}${sel ? ' is-on' : ''}">${q.allowMultiple ? (sel ? ctx.icon('check', 11) : '') : '<i></i>'}</span>
                <span class="b-mono b-ask-letter">${String.fromCharCode(65 + oi)}</span>
                <span class="b-ask-opt-c"><span class="b-ask-opt-l">${ctx.esc(opt.label)}</span>${opt.desc ? `<span class="b-ask-opt-d">${ctx.esc(opt.desc)}</span>` : ''}</span>
              </button>`;
            }).join('')}
          </div>
          <textarea class="b-ask-ta" rows="1" data-ask-text="${ctx.esc(q.id)}" placeholder="补充说明（可选）" ${s.askSubmitted ? 'disabled' : ''}>${ctx.esc(d.text[q.id] || '')}</textarea>
        </div>`).join('')}
      </div>
      <div class="b-ask-f">
        <div class="b-ask-f-meta">
          <span class="ask-err" style="display:${d.error ? 'block' : 'none'}">${ctx.esc(d.error || '')}</span>
          ${d.error ? '' : `<span class="b-mono b-ask-f-tip">${s.askSubmitted ? 'RESPONDING · 回答已下发，会话即将继续…' : '支持单选 / 多选与补充输入'}</span>`}
        </div>
        <button type="button" class="b-btn b-btn-primary b-ask-submit" data-action="ask-submit" ${s.askSubmitted ? 'disabled' : ''}>${s.askSubmitted ? '已提交 · 下发中' : '提交回答'}</button>
      </div>
    </section>`;
  }

  function renderQueue(s, ctx) {
    if (!s.queue.length) return '';
    const panel = s.queueOpen ? `<div class="b-q-panel">
      ${s.queue.map((q, i) => `<div class="b-q-row">
        <span class="b-mono b-q-idx">${String(i + 1).padStart(2, '0')}</span>
        <span class="b-q-text" title="${ctx.esc(q.text)}">${ctx.esc(q.text)}</span>
        <div class="b-q-acts">
          <button type="button" class="b-q-btn" data-action="queue-edit" data-id="${ctx.esc(q.id)}">编辑</button>
          <button type="button" class="b-q-btn" data-action="queue-top" data-id="${ctx.esc(q.id)}">置顶</button>
          <button type="button" class="b-q-btn" data-action="queue-now" data-id="${ctx.esc(q.id)}">立即发</button>
          <button type="button" class="b-q-btn is-del" data-action="queue-remove" data-id="${ctx.esc(q.id)}" aria-label="移除排队消息">${ctx.icon('close', 12)}</button>
        </div>
      </div>`).join('')}
    </div>` : '';
    return `${panel}<button type="button" class="b-q-bar" data-action="toggle-queue">
      ${bTag('QUEUE', 'muted')}<span class="b-q-bar-l">消息队列 · ${s.queue.length} 条待发送</span>
      <span class="b-flex-sp"></span><span class="b-mono b-q-bar-m">${s.queueOpen ? '收起队列' : '编辑 / 排序 / 立即发送'}</span>${chev(ctx, s.queueOpen)}
    </button>`;
  }

  function renderDesktopParamPop(s, ctx) {
    if (!s.paramPop || s.device === 'mobile') return '';
    const field = s.paramPop;
    const meta = ctx.PARAM_META[field];
    return `<div class="b-param-pop" role="menu">
      <div class="b-param-pop-h"><span class="b-mono">PARAM</span><span>选择${ctx.esc(meta.label)}</span></div>
      ${(ctx.PARAM_OPTIONS[field] || []).map((opt) => {
        const on = s.params[field] === opt.value;
        return `<button type="button" class="b-param-opt${on ? ' is-on' : ''}" data-action="pick-param" data-field="${field}" data-value="${ctx.esc(opt.value)}">
          <span class="b-param-opt-c"><span class="b-param-opt-l">${ctx.esc(opt.label)}</span>${opt.hint ? `<span class="b-param-opt-h">${ctx.esc(opt.hint)}</span>` : ''}</span>
          ${on ? ctx.icon('check', 14) : ''}
        </button>`;
      }).join('')}
    </div>`;
  }

  function renderComposerBox(s, ctx) {
    const u = ctx.usage();
    const isRunning = !s.runStopped && ctx.currentItem().running;
    if (s.composerCollapsed) {
      return `<button type="button" class="b-comp-collapsed" data-action="toggle-composer">
        ${ctx.icon('chevron-up', 14)}<span>展开指令输入台</span>
        <span class="b-mono b-comp-collapsed-m">${ctx.esc(ctx.paramLabel('mode'))} · ${ctx.esc(ctx.paramLabel('model'))} · CTX ${u.pctText}</span>
      </button>`;
    }
    return `<div class="b-composer">
      <div class="b-p-row">
        <div class="b-p-caps">
          ${MONO_FIELDS.map((f) => `<button type="button" class="b-p-cap${s.paramPop === f ? ' is-open' : ''}" data-action="param-pop" data-field="${f}">
            <span class="b-p-k">${ctx.PARAM_META[f].label}</span><span class="b-p-v b-mono">${ctx.esc(ctx.paramLabel(f))}</span>
          </button>`).join('')}
        </div>
        <div class="b-p-side">
          <button type="button" class="b-icon-sq b-slash-btn b-mono" data-action="slash-toggle" title="命令与技能（/）" aria-label="命令与技能">/</button>
          <button type="button" class="b-icon-sq" data-action="toggle-settings" title="会话设置" aria-label="会话设置">${ctx.icon('sliders', 14)}</button>
          <button type="button" class="b-icon-sq" data-action="toggle-composer" title="收起输入框" aria-label="收起输入框">${ctx.icon('chevron-down', 14)}</button>
        </div>
      </div>
      <div class="b-c-row">
        <button type="button" class="b-c-plus" data-action="mention-toggle" title="引用工作区文件（@）" aria-label="引用文件">${ctx.icon('plus', 17)}</button>
        <div class="b-c-field">
          <textarea class="b-c-input" data-role="composer-input" rows="1" placeholder="输入消息…">${ctx.esc(s.draft)}</textarea>
          <button type="button" class="b-inline-expand" data-action="toggle-fullscreen-input" title="全屏输入" aria-label="全屏输入">${ctx.icon('expand', 13)}</button>
        </div>
        <div class="b-ring-slot">${renderUsageBtn(ctx)}</div>
        ${isRunning && !(s.draft || '').trim()
          ? `<button type="button" class="b-send-btn is-stop" data-action="stop-run" title="停止当前执行（InterruptTurn）" aria-label="停止当前执行">${ctx.icon('stop', 14)}</button>`
          : `<button type="button" class="b-send-btn" data-action="send" title="发送消息" aria-label="发送消息">${ctx.icon('up', 18)}</button>`}
      </div>
      ${renderDesktopParamPop(s, ctx)}
      <div data-slot="menus-composer"></div>
    </div>`;
  }

  function renderDock(s, ctx) {
    if (s.pane !== 'detail') return '';
    const isMobile = s.device === 'mobile';
    const askExpanded = s.askVisible && !s.askMin;
    if (isMobile && askExpanded) {
      return `<div class="b-dock b-dock-m b-dock-ask">${renderAskPanel(s, ctx)}</div>`;
    }
    const usageInline = s.usageOpen
      ? `<div class="b-usage-inline"><div class="b-usage-inline-top"><span class="b-mono b-usage-inline-t">CONTEXT USAGE · 上下文占用</span><button type="button" class="b-btn b-btn-xs" data-action="toggle-usage">收起</button></div>${usageGauge(ctx, ctx.usage())}${usageDetailRows(ctx, ctx.usage())}</div>`
      : '';
    return `<div class="b-dock${isMobile ? ' b-dock-m' : ''}">
      ${s.askVisible ? renderAskPanel(s, ctx) : ''}
      ${!askExpanded ? renderQueue(s, ctx) : ''}
      ${usageInline}
      ${renderComposerBox(s, ctx)}
    </div>`;
  }

  function renderJumps(s, ctx) {
    if (s.askVisible && !s.askMin) return '';
    if (s.device === 'mobile') {
      return `<div class="b-jumps b-jumps-m"><button type="button" class="b-jump-btn b-jump-round" data-action="jump-latest" title="回到最新" aria-label="回到最新">${ctx.icon('down', 14)}</button></div>`;
    }
    return `<div class="b-jumps">
      <button type="button" class="b-jump-btn" data-action="jump-top" title="回到顶部" aria-label="回到顶部">${ctx.icon('up', 15)}</button>
      <button type="button" class="b-jump-btn" data-action="jump-latest" title="回到最新" aria-label="回到最新">${ctx.icon('down', 15)}</button>
    </div>`;
  }

  /* ---------------- 弹层：Dialog / Bottom Sheet / 查看器 / 全屏 ---------------- */

  function modalShell(s, ctx, opts) {
    return `<div class="b-mask${opts.hi ? ' b-mask-hi' : ''}" data-action="${opts.maskAction || 'close-modal'}"></div>
      <div class="b-modal-layer${opts.hi ? ' b-layer-hi' : ''}">
        <section class="b-modal${opts.sm ? ' sm' : ''}" role="dialog" aria-modal="true" aria-label="${ctx.esc(opts.title)}">
          <div class="b-grab"></div>
          <div class="b-modal-h">
            <span class="b-mono b-modal-en">${ctx.esc(opts.en || 'DIALOG')}</span>
            <span class="b-modal-title">${ctx.esc(opts.title)}</span>
            <span class="b-flex-sp"></span>
            <button type="button" class="b-icon-sq b-modal-close" data-action="close-modal" aria-label="关闭弹窗">${ctx.icon('close', 16)}</button>
          </div>
          <div class="b-modal-b">${opts.body}</div>
          ${opts.foot ? `<div class="b-modal-f">${opts.foot}</div>` : ''}
        </section>
      </div>`;
  }

  function segGroup(ctx, opts, cur, action, field, mono) {
    return `<div class="b-mini-seg">${opts.map((o) => `<button type="button" class="b-seg-btn${cur === o.value ? ' is-on' : ''}${mono ? ' b-mono' : ''}" data-action="${action}" data-field="${field}" data-value="${ctx.esc(o.value)}">${ctx.esc(o.label)}</button>`).join('')}</div>`;
  }

  function renderNewSession(s, ctx) {
    const ns = s.ns;
    const body = `
      <div class="b-field">
        <div class="b-field-l"><span>工作区</span><span class="b-field-hint">支持已有项目或直接输入路径</span></div>
        <div class="b-ws-input-row">
          <input type="text" class="b-text-in b-mono" data-role="ns-workspace" value="${ctx.esc(ns.workspace)}" placeholder="输入或选择工作区路径" autocomplete="off">
          <button type="button" class="b-btn b-ws-toggle" data-action="ns-ws-menu" aria-label="展开工作区候选">${ctx.icon(ns.wsMenu ? 'chevron-up' : 'chevron-down', 15)}</button>
        </div>
        ${ns.wsMenu ? `<div class="b-ws-menu">${ctx.WORKSPACES.map((w) => `<button type="button" class="b-ws-item${ns.workspace === w.path ? ' is-on' : ''}" data-action="ns-ws-pick" data-value="${ctx.esc(w.path)}"><strong>${ctx.esc(w.label)}</strong><span class="b-mono">${ctx.esc(w.path)}</span></button>`).join('')}</div>` : ''}
      </div>
      <div class="b-field">
        <div class="b-field-l"><span>运行模式</span><span class="b-mono b-field-en">MODE</span></div>
        <div class="b-modes-grid">${ctx.MODES.map((m, i) => `<button type="button" class="b-mode-card${ns.mode === m.id ? ' is-on' : ''}" data-action="ns-param" data-field="mode" data-value="${m.id}">
          <span class="b-mode-top"><span class="b-mono b-mode-id">M${i + 1}</span><strong>${m.label}</strong><span class="b-flex-sp"></span>${ns.mode === m.id ? ctx.icon('check', 13) : ''}</span>
          <span class="b-mode-h">${ctx.esc(m.hint)}</span>
        </button>`).join('')}</div>
      </div>
      <div class="b-field">
        <div class="b-field-l"><span>模型</span><span class="b-mono b-field-en">MODEL</span></div>
        ${segGroup(ctx, ctx.PARAM_OPTIONS.model, ns.model, 'ns-param', 'model', true)}
      </div>
      <div class="b-ns-grid3">
        <div class="b-field"><div class="b-field-l"><span>上下文窗口</span></div>${segGroup(ctx, ctx.PARAM_OPTIONS.context, ns.context, 'ns-param', 'context', true)}</div>
        <div class="b-field"><div class="b-field-l"><span>推理深度</span></div>${segGroup(ctx, ctx.PARAM_OPTIONS.effort, ns.effort, 'ns-param', 'effort', false)}</div>
        <div class="b-field"><div class="b-field-l"><span>Fast</span></div>${segGroup(ctx, ctx.PARAM_OPTIONS.fast, ns.fast, 'ns-param', 'fast', false)}</div>
      </div>
      <div class="b-field">
        <div class="b-field-l"><span>提示词</span><button type="button" class="b-btn b-btn-xs" data-action="ns-fullscreen">${ctx.icon('expand', 12)}<span>全屏编辑</span></button></div>
        ${s.nsFullscreen
          ? `<div class="b-ns-fs-hint">正在全屏编辑提示词，完成后自动同步到此处。</div>`
          : `<div class="b-prompt-wrap"><textarea class="b-prompt-ta" data-role="ns-prompt" rows="3" placeholder="输入提示词；/ 选择命令或技能，@ 引用文件或文件夹">${ctx.esc(ns.prompt)}</textarea><div data-slot="menus-ns"></div></div>`}
        <div class="b-field-tip">提示：支持 / 切换模式与调用技能，@ 引用当前工作区文件（路径经工作区安全校验）。</div>
      </div>`;
    const foot = `<span class="b-modal-foot-note b-mono">VIA CURSOR AGENT HOST</span><button type="button" class="b-btn" data-action="close-modal">取消</button><button type="button" class="b-btn b-btn-primary" data-action="ns-submit">开始会话</button>`;
    return modalShell(s, ctx, {title: '新建会话', en: 'NEW SESSION', body, foot});
  }

  function renderSettings(s, ctx) {
    const modeOpts = ctx.MODES.map((m) => ({value: m.id, label: m.label}));
    const curMode = ctx.MODES.find((m) => m.id === s.params.mode);
    const body = `
      <div class="b-field">
        <div class="b-field-l"><span>运行模式</span></div>
        ${segGroup(ctx, modeOpts, s.params.mode, 'set-param', 'mode', false)}
        <div class="b-field-tip">${ctx.esc(curMode ? curMode.hint : '')}</div>
      </div>
      <div class="b-field"><div class="b-field-l"><span>模型</span></div>${segGroup(ctx, ctx.PARAM_OPTIONS.model, s.params.model, 'set-param', 'model', true)}</div>
      <div class="b-field"><div class="b-field-l"><span>上下文窗口</span></div>${segGroup(ctx, ctx.PARAM_OPTIONS.context, s.params.context, 'set-param', 'context', true)}</div>
      <div class="b-field"><div class="b-field-l"><span>推理深度</span></div>${segGroup(ctx, ctx.PARAM_OPTIONS.effort, s.params.effort, 'set-param', 'effort', false)}</div>
      <div class="b-field"><div class="b-field-l"><span>Fast 模式</span></div>${segGroup(ctx, ctx.PARAM_OPTIONS.fast, s.params.fast, 'set-param', 'fast', false)}</div>
      <div class="b-field">
        <div class="b-field-l"><span>当前上下文占用</span><span class="b-mono" style="color:var(--b-accent)">${ctx.usage().pctText}</span></div>
        ${usageGauge(ctx, ctx.usage())}
        <div class="b-field-tip">${ctx.esc(ctx.usage().hint)}</div>
      </div>
      <div class="b-beta-box">
        <div class="b-beta-box-h b-mono">BETA &amp; PRIVACY · 测试版与合规说明</div>
        <p>${ctx.esc(ctx.BETA_NOTE)}</p>
        <p>${ctx.esc(ctx.BETA_NOTE_2)}</p>
        <p>${ctx.esc(ctx.BETA_NOTE_3)}</p>
      </div>`;
    const foot = `<span class="b-modal-foot-note b-mono">参数已开启多端同步</span><button type="button" class="b-btn b-btn-primary" data-action="close-modal">完成</button>`;
    return modalShell(s, ctx, {title: '会话设置', en: 'CONFIG', body, foot, sm: true, hi: true});
  }

  function renderGroupModal(s, ctx) {
    const body = `
      <div class="b-field">
        <div class="b-field-l"><span>项目组名称</span></div>
        <input type="text" class="b-text-in" data-role="group-name" placeholder="例如：核心链路 / 发布专项" value="${ctx.esc(s.groupName)}" autocomplete="off">
      </div>
      <div class="b-field">
        <div class="b-field-l"><span>包含项目</span><span class="b-field-hint">可多选</span></div>
        <div class="b-pick-list">${ctx.data.projects.map((p) => {
          const on = Boolean(s.groupPicked[p.path]);
          return `<button type="button" class="b-pick-row${on ? ' is-on' : ''}" data-action="toggle-group-proj" data-ws="${ctx.esc(p.path)}">
            <span class="b-sq-check${on ? ' is-on' : ''}">${on ? ctx.icon('check', 12) : ''}</span>
            <span class="b-pick-copy"><strong>${ctx.esc(p.name)}</strong><span class="b-mono">${ctx.esc(p.path)}</span></span>
          </button>`;
        }).join('')}</div>
      </div>`;
    const foot = `<button type="button" class="b-btn" data-action="close-modal">取消</button><button type="button" class="b-btn b-btn-primary" data-action="submit-group">创建项目组</button>`;
    return modalShell(s, ctx, {title: '新建项目组', en: 'GROUP', body, foot, sm: true});
  }

  function renderConfirm(s, ctx) {
    const sess = ctx.data.sessions.find((x) => x.id === s.confirmId);
    const running = Boolean(sess && sess.running);
    const body = `<div class="b-confirm-box">
      <p class="b-confirm-main">确定删除会话「<strong>${ctx.esc(sess ? sess.title : '该会话')}</strong>」吗？</p>
      <p class="b-confirm-sub">${running ? '该会话正在运行中，请先停止会话后再删除。' : '将同时清理本地会话记录与执行轨迹，此操作不可撤销。'}</p>
    </div>`;
    const foot = `<button type="button" class="b-btn" data-action="close-modal">取消</button><button type="button" class="b-btn b-btn-danger" data-action="do-delete" ${running ? 'disabled' : ''}>确认删除</button>`;
    return modalShell(s, ctx, {title: '删除确认', en: 'CONFIRM', body, foot, sm: true});
  }

  function renderViewer(s, ctx) {
    const v = ctx.viewerData();
    if (!v) return '';
    const isCodeLike = v.isTerminal || v.tab === 'diff' || v.tab === 'code';
    return `<div class="b-viewer" role="dialog" aria-modal="true" aria-label="文件与终端查看器">
      <header class="b-viewer-h">
        <div class="b-viewer-h-row">
          ${s.device === 'mobile' ? `<button type="button" class="b-m-back" data-action="close-viewer" aria-label="返回">${ctx.icon('back', 20)}</button>` : ''}
          ${bTag(v.badge, v.isTerminal ? 'warn' : 'accent', 'b-v-badge')}
          <div class="b-viewer-titles">
            <div class="b-viewer-title">${ctx.esc(v.title)}</div>
            <div class="b-viewer-meta b-mono">${ctx.esc(v.path ? v.path + ' · ' : '')}${ctx.esc(v.meta)}</div>
          </div>
          <span class="b-flex-sp"></span>
          ${s.device !== 'mobile' ? `<button type="button" class="b-btn b-btn-sm" data-action="close-viewer">${ctx.icon('close', 13)}<span>关闭 Esc</span></button>` : ''}
        </div>
        ${v.tabs.length ? `<div class="b-viewer-tabs" role="tablist">${v.tabs.map((t) => `<button type="button" class="b-v-tab${v.tab === t.id ? ' is-on' : ''}" data-action="viewer-tab" data-tab="${t.id}" role="tab">${ctx.esc(t.label)}</button>`).join('')}</div>` : ''}
      </header>
      <div class="b-viewer-b${v.isTerminal ? ' is-term' : ''}" data-viewer-body>
        ${isCodeLike ? `<div class="b-viewer-code${v.isTerminal ? ' is-term' : ''}">${v.bodyHtml}</div>` : `<div class="b-md b-md-doc">${v.bodyHtml}</div>`}
      </div>
      <footer class="b-viewer-f b-mono"><span>${ctx.esc(v.foot || v.meta || '')}</span><span class="b-hide-m">仅限当前工作区 · Esc 关闭</span></footer>
    </div>`;
  }

  function renderFullInput(s, ctx, isNs) {
    const text = isNs ? (s.ns.prompt || '') : (s.draft || '');
    return `<div class="b-full" role="dialog" aria-modal="true" aria-label="全屏输入">
      <header class="b-full-h">
        <button type="button" class="b-m-back" data-action="${isNs ? 'ns-fullscreen' : 'close-fullscreen-input'}" aria-label="退出全屏">${ctx.icon('back', 19)}</button>
        ${bTag('COMPOSE', 'accent')}
        <span class="b-full-title">${isNs ? '全屏提示词编辑' : '全屏指令输入'}</span>
        <span class="b-flex-sp"></span>
        <span class="b-mono b-full-cnt">${text.length} 字</span>
      </header>
      <div class="b-full-b">
        <div class="b-full-ta-wrap">
          <textarea class="b-full-ta" data-role="${isNs ? 'ns-prompt' : 'composer-input'}"${isNs ? '' : ' data-fullscreen="1"'} placeholder="输入消息；/ 选择命令或技能，@ 引用文件或文件夹">${ctx.esc(text)}</textarea>
          <div data-slot="${isNs ? 'menus-ns' : 'menus-composer'}"></div>
        </div>
      </div>
      <div class="b-full-f">
        <span class="b-mono b-full-f-meta">${ctx.esc(ctx.paramLabel('mode'))} · ${ctx.esc(ctx.paramLabel('model'))} · ${s.device === 'mobile' ? '点击下方按钮' : '⌘/Ctrl + Enter 发送 · Esc 退出'}</span>
        <button type="button" class="b-btn b-btn-primary" data-action="${isNs ? 'ns-fullscreen' : 'send'}">${isNs ? '完成编辑' : '发送'}</button>
      </div>
    </div>`;
  }

  function renderAgentsConsole(s, ctx) {
    if (!s.agentsOpen) return '';
    const bodyInner = `
      <section class="b-pc">
        ${panelHead('01', '代理编队', 'AGENTS', `<span class="b-mono b-pc-cnt">${ctx.subagentsOfMain().length + 1} 成员</span>`)}
        <div class="b-pc-b b-pc-b-flush">${agentsRosterInner(s, ctx, true)}</div>
      </section>
      <section class="b-pc">
        ${panelHead('02', '会话概览', 'SESSION')}
        <div class="b-pc-b">${sessionPanelBody(s, ctx)}</div>
      </section>
      <section class="b-pc">
        ${panelHead('03', '上下文占用', 'CONTEXT')}
        <div class="b-pc-b">${usagePanelBody(s, ctx)}</div>
      </section>
      <section class="b-pc">
        ${panelHead('04', '实时待办', 'TODO')}
        <div class="b-pc-b">${todoListInner(ctx, ctx.todos(), true)}</div>
      </section>`;

    if (s.device !== 'mobile') {
      return `<div class="b-ag-mask" data-action="toggle-agents"></div>
        <aside class="b-ag-float">
          <div class="b-pc-h"><span class="b-pc-idx b-mono">NAV</span><span class="b-pc-title">代理编队导航</span><span class="b-flex-sp"></span><button type="button" class="b-icon-sq" data-action="toggle-agents" aria-label="关闭">${ctx.icon('close', 14)}</button></div>
          <div class="b-pc-b b-pc-b-flush">${agentsRosterInner(s, ctx, true)}</div>
        </aside>`;
    }

    return `<div class="b-mask b-mask-ag" data-action="toggle-agents"></div>
      <div class="b-sheet-layer">
        <section class="b-sheet" role="dialog" aria-modal="true" aria-label="代理编队与态势控制台">
          <div class="b-grab"></div>
          <div class="b-modal-h">
            <span class="b-mono b-modal-en">CONSOLE</span>
            <span class="b-modal-title">控制台 · 编队与态势</span>
            <span class="b-flex-sp"></span>
            <button type="button" class="b-icon-sq b-modal-close" data-action="toggle-agents" aria-label="关闭控制台">${ctx.icon('close', 16)}</button>
          </div>
          <div class="b-sheet-b">
            ${bodyInner}
            <button type="button" class="b-btn b-full-w b-sheet-set-btn" data-action="toggle-settings">${ctx.icon('sliders', 14)}<span>会话参数与 Beta 合规说明</span></button>
          </div>
        </section>
      </div>`;
  }

  function renderMobileParamSheet(s, ctx) {
    if (!s.paramPop || s.device !== 'mobile') return '';
    const field = s.paramPop;
    const meta = ctx.PARAM_META[field];
    return `<div class="b-mask b-mask-param" data-action="close-menus"></div>
      <div class="b-sheet-layer b-layer-param">
        <section class="b-sheet" role="dialog" aria-modal="true" aria-label="选择${ctx.esc(meta.label)}">
          <div class="b-grab"></div>
          <div class="b-modal-h">
            <span class="b-mono b-modal-en">PARAM</span>
            <span class="b-modal-title">${ctx.esc(meta.label)}</span>
            <span class="b-flex-sp"></span>
            <button type="button" class="b-icon-sq b-modal-close" data-action="close-menus" aria-label="关闭">${ctx.icon('close', 16)}</button>
          </div>
          <div class="b-sheet-b">
            <div class="b-pick-list">${(ctx.PARAM_OPTIONS[field] || []).map((opt) => {
              const on = s.params[field] === opt.value;
              return `<button type="button" class="b-pick-row b-param-pick-row${on ? ' is-on' : ''}" data-action="pick-param" data-field="${field}" data-value="${ctx.esc(opt.value)}">
                <span class="b-pick-copy"><strong class="b-mono">${ctx.esc(opt.label)}</strong>${opt.hint ? `<span>${ctx.esc(opt.hint)}</span>` : ''}</span>
                ${on ? ctx.icon('check', 16, 'b-pick-check') : ''}
              </button>`;
            }).join('')}</div>
          </div>
        </section>
      </div>`;
  }

  function renderOverlays(s, ctx) {
    let html = '';
    if (s.paramPop && s.device !== 'mobile') html += `<div class="b-pop-backdrop" data-action="close-menus"></div>`;
    if (s.agentsOpen) html += renderAgentsConsole(s, ctx);
    if (s.newSessionOpen) html += renderNewSession(s, ctx);
    if (s.groupModal) html += renderGroupModal(s, ctx);
    if (s.confirmId) html += renderConfirm(s, ctx);
    if (s.settingsOpen) html += renderSettings(s, ctx);
    if (s.paramPop && s.device === 'mobile') html += renderMobileParamSheet(s, ctx);
    if (s.viewer) html += renderViewer(s, ctx);
    if (s.fullscreenInput) html += renderFullInput(s, ctx, false);
    if (s.nsFullscreen) html += renderFullInput(s, ctx, true);
    return html;
  }

  /* ---------------- 一级手机列表与主骨架 ---------------- */

  function renderMobileListPage(s, ctx) {
    const allN = ctx.data.sessions.length;
    const runN = ctx.data.sessions.filter((x) => x.running).length;
    const waitN = ctx.data.sessions.filter((x) => x.status === 'waiting').length;
    const seg = [['all', '全部', allN], ['running', '运行中', runN], ['waiting', '待回答', waitN]];
    return `<div class="b-m-list">
      <header class="b-m-list-h">
        <div class="b-m-list-titlerow">
          <div class="b-m-brand"><span class="b-m-brand-t">远程控制</span><span class="b-beta-tag b-mono">BETA</span></div>
          <span class="b-flex-sp"></span>
          <span class="b-m-lan b-mono">${dot('running')}LAN LINK OK</span>
          <button type="button" class="b-m-hud-ico" data-action="toggle-theme" aria-label="切换明暗主题">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 18)}</button>
        </div>
        <div class="b-m-subline">Grok Build（Cursor）· Magpie Bridge</div>
        <div class="b-m-searchrow">
          <div class="b-search b-search-m">${ctx.icon('search', 15)}<input type="text" class="b-search-in" data-role="search" placeholder="搜索会话、项目…" value="${ctx.esc(s.search)}"></div>
          <button type="button" class="b-m-sq-btn" data-action="open-group-modal" title="新建项目组" aria-label="新建项目组">${ctx.icon('layers', 17)}</button>
        </div>
        <div class="b-m-seg">
          ${seg.map(([v, l, n]) => `<button type="button" class="b-m-seg-btn${s.statusFilter === v ? ' is-on' : ''}" data-action="set-filter" data-value="${v}"><span>${l}</span><span class="b-mono b-m-seg-n">${n}</span></button>`).join('')}
        </div>
      </header>
      <div class="b-m-list-scroll" data-scroll>
        <div data-slot="session-list">${renderSessionList(s, ctx)}</div>
        <div class="b-m-compliance">
          <span>${ctx.esc(ctx.BETA_NOTE_2)}</span>
          <button type="button" class="b-link-btn" data-action="toggle-settings">查看完整 Beta 与合规说明 →</button>
        </div>
      </div>
      <div class="b-m-list-bar">
        <button type="button" class="b-m-bar-grp" data-action="open-group-modal">${ctx.icon('layers', 15)}<span>新建项目组</span></button>
        <button type="button" class="b-m-bar-new" data-action="new-session">${ctx.icon('plus', 16)}<span>新建会话</span></button>
      </div>
    </div>`;
  }

  function renderDesktopLeft(s, ctx) {
    const allN = ctx.data.sessions.length;
    const runN = ctx.data.sessions.filter((x) => x.running).length;
    const waitN = ctx.data.sessions.filter((x) => x.status === 'waiting').length;
    const seg = [['all', '全部', allN], ['running', '运行中', runN], ['waiting', '待回答', waitN]];
    return `<aside class="b-left${s.sidebarOpen ? '' : ' is-hidden'}" aria-label="会话信号矩阵">
      <div class="b-left-top">
        <div class="b-brand-top">
          <div class="b-brand-t"><span>远程控制</span>${bTag('BETA', 'accent', 'b-beta-tag')}</div>
          <button type="button" class="b-icon-sq" data-action="toggle-theme" title="切换明暗主题" aria-label="切换主题">${ctx.icon(s.theme === 'dark' ? 'sun' : 'moon', 15)}</button>
        </div>
        <div class="b-brand-sub">Grok Build（Cursor）· Magpie Bridge</div>
        <div class="b-search">${ctx.icon('search', 14)}<input type="text" class="b-search-in" data-role="search" placeholder="搜索会话或项目…" value="${ctx.esc(s.search)}"></div>
        <div class="b-side-cta">
          <button type="button" class="b-btn b-btn-primary b-side-new" data-action="new-session">${ctx.icon('plus', 14)}<span>新建</span></button>
          <button type="button" class="b-btn b-side-grp" data-action="open-group-modal">${ctx.icon('layers', 14)}<span>项目组</span></button>
        </div>
        <div class="b-filter-seg">
          ${seg.map(([v, l, n]) => `<button type="button" class="b-seg-tab${s.statusFilter === v ? ' is-on' : ''}" data-action="set-filter" data-value="${v}"><span>${l}</span><span class="b-mono b-seg-tab-n">${n}</span></button>`).join('')}
        </div>
      </div>
      <div class="b-left-scroll" data-scroll>
        <div data-slot="session-list">${renderSessionList(s, ctx)}</div>
      </div>
      <div class="b-left-foot">
        <div class="b-left-foot-l">
          <span class="b-mono b-left-foot-t">${dot('running')}BRIDGE.DB · LAN OK</span>
          <span class="b-left-foot-cn">只读 bridge.db · 局域网正常</span>
        </div>
        <button type="button" class="b-btn b-btn-xs${s.pane === 'list' ? ' is-on' : ''}" data-action="go-list">${s.pane === 'list' ? '总览中' : '总览'}</button>
      </div>
    </aside>`;
  }

  function renderDesktopShell(s, ctx) {
    const centerBody = s.pane === 'list'
      ? renderOverview(s, ctx)
      : `<div class="b-stream-wrap"><div class="b-stream" data-scroll data-main-scroll><div class="b-stream-in">${renderSummaryStrip(s, ctx)}${renderFlow(s, ctx)}</div></div>${renderJumps(s, ctx)}</div>${renderDock(s, ctx)}`;
    return `<div class="b-workspace">
      <section class="b-center">${renderHud(s, ctx)}${centerBody}</section>
      ${renderDesktopLeft(s, ctx)}
      ${s.rightPanelOpen ? renderRightPanel(s, ctx) : ''}
    </div>
    <footer class="b-statusbar b-mono">
      <span class="b-statusbar-l">MAGPIE BRIDGE · CURSOR AGENT HOST · READ bridge.db</span>
      <span class="b-statusbar-r" title="${ctx.esc(ctx.BETA_NOTE + ' ' + ctx.BETA_NOTE_3)}">${ctx.esc(ctx.BETA_NOTE)} ${ctx.esc(ctx.BETA_NOTE_3)}</span>
    </footer>`;
  }

  function renderApp(s, ctx) {
    if (s.device === 'mobile') {
      if (s.pane === 'list') return renderMobileListPage(s, ctx) + renderOverlays(s, ctx);
      return `${renderHud(s, ctx)}
        ${renderMobileAgentStrip(s, ctx)}
        <div class="b-stream-wrap">
          <div class="b-stream b-stream-m" data-scroll data-main-scroll><div class="b-stream-in">${renderSummaryStrip(s, ctx)}${renderFlow(s, ctx)}</div></div>
          ${renderJumps(s, ctx)}
        </div>
        ${renderDock(s, ctx)}
        ${renderOverlays(s, ctx)}`;
    }
    return renderDesktopShell(s, ctx) + renderOverlays(s, ctx);
  }

  window.THEME_CFG = {
    meta: {
      name: '方案 B · 精密工坊',
      tagline: 'Precision Ops —— 石墨冷灰三栏仪器驾驶舱，琥珀信号与常驻态势控制',
      desc: '以石墨冷灰色阶、1px 精密细线与暗色微内顶高光构建设备级质感；大量等宽 mono 元标签、LED 信号灯与方形 mono 类型徽标取代彩色圆角图标块。桌面为三栏驾驶舱（280px 信号矩阵 + 执行流仪器列 + 312px 常驻态势面板），手机将编队、概览、上下文与待办收进统一的「控制台」Bottom Sheet，并彻底解决底部面板叠罗汉与触控热区过小问题。',
      swatches: [
        {label: '画布冷灰 / 石墨底', light: '#EEF0F3', dark: '#121418'},
        {label: '仪器面 / 深仪器面', light: '#FFFFFF', dark: '#1A1D23'},
        {label: '抬升面 / 高阶面', light: '#F5F6F8', dark: '#232730'},
        {label: '琥珀主信号', light: '#B45309', dark: '#E8A33D'},
        {label: '运行信号绿', light: '#15803D', dark: '#34C38F'},
        {label: '子代理仪器蓝', light: '#2563EB', dark: '#6BA3FF'}
      ],
      highlights: [
        '桌面三栏驾驶舱：左 280px 会话信号矩阵（大触控状态分段筛选 + 项目/钉住/子代理折叠树）+ 中栏执行流仪器列 + 右 312px 常驻态势面板（会话规格、上下文仪表、一键切换编队、实时待办四卡常驻）。',
        '仪器模块卡语言：锐利 10px 圆角 + 1px 细线 + 暗色 inset 微内高光；用 [SH]/DIFF/READ/TODO/AGENT mono 徽标与 6px LED 状态灯替代彩色图标方块，卡头主按钮与右侧操作按钮严格做兄弟节点不嵌套。',
        '轮次仪器分隔行与 mono 元标签：第 N 轮 + 模型 + 耗时/token 用等宽数字与通栏细线拉通；Shell 配独立深色荧光终端屏与 RUNNING 状态行，Diff 配行号列与淡绿/淡红精密网格。',
        '手机「控制台」Bottom Sheet 大一统：顶部 HUD 一个按钮同时集成主/子代理编队切换、会话概览 5 项指标、上下文仪表与实时待办，替代四处割裂的子代理入口；详情另有 40px 高编队快捷 chips 横滑条。',
        '消灭底部 60dvh 留白黑洞：Ask 面板在手机展开时独占底部停靠位（限高 46% 视口高、内部滚动 + 固定琥珀提交大按钮），收起后变为一条琥珀信号条；消息队列默认折叠一行，跳转按钮锚定时间线容器右下角不硬编码偏移。',
        '移动触控与安全合规：会话卡真实左滑露出 68px 钉住/删除大按钮，返回/发送/停止 ≥44px，所有手机输入框 16px 防 iOS 缩放；所有 Sheet/菜单均为 absolute 容器内定位并兼容灵动岛与底部安全区。'
      ],
      tokens: [
        ['--b-bg / --b-surface / --b-elev', '浅 #EEF0F3 / #FFFFFF / #F5F6F8 · 暗 #121418 / #1A1D23 / #232730'],
        ['--b-line', '细线 #D8DCE3（浅）/ #2B303B（暗），分层不靠投影'],
        ['--b-accent / --b-accent-solid', '浅文字 #9A4A06 · 实心 #B45309 白字；暗 #E8A33D 配 #1A1408 深墨字'],
        ['--b-run / --b-wait / --b-sub', '运行绿 / 等待琥珀 / 子代理仪器蓝（仅状态灯与状态徽标）'],
        ['圆角语言', '仪器卡 10px · 小控件 6–8px · 手机 Sheet 顶角 14px（拒绝大圆角）'],
        ['等宽字体栈', 'ui-monospace, SFMono-Regular, Menlo, monospace（11px · tabular-nums）'],
        ['触控尺寸', '手机返回/发送/停止 ≥44px · 会话行 ≥56px · 选项行 ≥48px · 输入 16px']
      ]
    },
    renderApp,
    renderSessionList
  };
})();
