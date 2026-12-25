/* ==========================================================================
 * C 全页面设计全集：场景目录、预设状态、特殊渲染器与画廊控制器
 * 与 core-data / core-helpers / core-actions / core-mount 在同一个 IIFE 中执行。
 * ========================================================================== */
function bootCompleteGallery(CFG) {
  ACTIVE_CFG = CFG;
  function sec(text) { return {type: 'section-label', id: `sec-${text}`, text}; }

  function qrSvgHtml(text) {
    try {
      const qr = window.CxQr.encode(text);
      const quiet = 4;
      const dim = qr.size + quiet * 2;
      let d = '';
      for (let y = 0; y < qr.size; y++) {
        for (let x = 0; x < qr.size; x++) {
          if (qr.modules[y][x]) d += `M${x + quiet} ${y + quiet}h1v1h-1z`;
        }
      }
      return `<svg class="cc-qr-svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="局域网访问二维码"><rect width="${dim}" height="${dim}" fill="#ffffff"/><path d="${d}" fill="#111827"/></svg>`;
    } catch (e) {
      return `<div class="cc-qr-svg" style="display:flex;align-items:center;justify-content:center;font-size:11px;color:#888">二维码不可用</div>`;
    }
  }

  const CATALOG = [
    {
      group: '控制台入口与配置', items: [
        {
          key: 'console-topbar', title: '控制台页头入口按钮', type: 'console', mode: 'topbar', device: 'desktop',
          desc: '所属页面：控制台（ui.html）。页头「远程控制 · Beta」按钮的位置与反馈：未启动服务时点击会自动拉起桥接托管服务并打开页面。'
        },
        {
          key: 'console-card-on', title: '配置卡 · 服务运行中（含扫码）', type: 'console', mode: 'card', service: 'running', device: 'desktop',
          desc: '「远程控制（Beta）」配置卡展开态：端口内联编辑（含 ? 提示气泡）、服务状态卡、本机/局域网链接复制、真实可扫二维码、启停/重启/刷新、公网预留链接与保存。所有按钮均可点击模拟。'
        },
        {
          key: 'console-card-off', title: '配置卡 · 未运行与异常托管态', type: 'console', mode: 'card', service: 'off', device: 'desktop',
          desc: '通过下方状态胶囊切换「未运行 / 启动中 / 停止中 / 外部启动托管 / 桥接后台未运行 / 自动重试」六种服务状态，观察状态卡文案与按钮禁用规则的变化。'
        },
        {
          key: 'console-card-validate', title: '配置卡 · 校验错误与保存反馈', type: 'console', mode: 'card', service: 'running', device: 'desktop',
          presetConsole: {port: '70000', remoteUrl: 'ftp://invalid.example', demoValidate: true},
          desc: '端口超出 1024–65535、公网链接非 http(s) 开头时的行内红字错误提示；可点击「保存」或修正内容体验即时校验与「保存成功，端口需重启生效」反馈。'
        }
      ]
    },
    {
      group: '一级页 · 项目与会话', items: [
        {key: 'list-mobile', title: '移动端一级页 · 标准列表', type: 'app', device: 'mobile', scene: 'list',
         desc: 'C 手机端一级页：大标题与连接状态、搜索胶囊、状态筛选胶囊、横滑「正在工作」卡、项目分组手风琴、底部 Tab 栏。支持搜索、左滑与全部按钮。'},
        {key: 'list-desktop', title: '桌面侧栏与项目总览', type: 'app', device: 'desktop', scene: 'list',
         desc: '桌面端侧栏（活跃会话卡、筛选胶囊、跟随活跃、项目组/钉住树/子代理树、加载更多）与右侧「项目与会话总览」仪表盘页。'},
        {
          key: 'menu-project', title: '项目菜单（完整 9 项 + 分组子列表）', type: 'app', device: 'mobile', scene: 'list',
          preset: (inst) => {
            const p = inst.data.projects[0];
            inst.s.ctxMenu = {kind: 'project-full', id: p.id, x: 20, y: 420};
          },
          desc: '按真实 buildProjectMenuItems 还原：钉住到顶部 / 上移（首项禁用）/ 下移 / 移动到项目组（勾选当前组、可切换组、移出项目组）/ 新建项目组…。手机端为底部 Action Sheet，点任意项立即生效。'
        },
        {
          key: 'menu-project-desk', title: '项目菜单 · 桌面锚定浮层', type: 'app', device: 'desktop', scene: 'list',
          preset: (inst) => {
            const p = inst.data.projects[1];
            inst.s.ctxMenu = {kind: 'project-full', id: p.id, x: 300, y: 430};
          },
          desc: '桌面端项目菜单的锚定 Popover 样式（1px 细边、柔和投影、分隔线与小标题分组），交互与手机 Action Sheet 完全一致。'
        },
        {
          key: 'menu-group', title: '项目组菜单（重命名 / 删除）', type: 'app', device: 'mobile', scene: 'list',
          preset: (inst) => {
            const g = inst.data.groups[0];
            inst.s.ctxMenu = {kind: 'group', id: g.id, x: 20, y: 500};
          },
          desc: '项目组菜单真实只有两项：「重命名项目组」（打开重命名弹窗）与「删除项目组（项目移出）」（不弹确认框，直接解绑并 Toast 提示项目已回到未分组）。都可以直接点试！'
        },
        {key: 'modal-group-create', title: '新建项目组弹窗', type: 'app', device: 'mobile', scene: 'running',
         preset: (inst) => { inst.s.groupMode = 'create'; inst.s.groupModal = true; inst.s.groupName = '效能工具'; inst.s.groupPicked = {[inst.data.projects[2].path]: true}; },
         desc: '顶部抓手 + 项目组名称输入 + 项目多选勾选卡（16px 输入字号）+ 固定底部「取消 / 创建项目组」大按钮，提交后真实创建分组并归入勾选项目。'},
        {key: 'modal-group-rename', title: '重命名项目组弹窗', type: 'app', device: 'mobile', scene: 'running',
         preset: (inst) => { const g = inst.data.groups[0]; inst.s.groupMode = 'rename'; inst.s.groupTargetId = g.id; inst.s.groupName = g.name; inst.s.groupModal = true; },
         desc: '还原真实 openProjectGroupModal(mode="rename")：标题为「重命名项目组」、隐藏项目勾选区、底部按钮文案为「保存」，修改名称后真实生效。'},
        {
          key: 'list-filter', title: '列表筛选 · 待我回答', type: 'app', device: 'mobile', scene: 'list',
          preset: (inst) => { inst.s.statusFilter = 'waiting'; },
          desc: '状态筛选选中「待我回答」时，只展示等待 AskQuestion 回答的会话卡片，底部 Tab「待处理」同步高亮并带数量角标。'
        },
        {
          key: 'list-empty', title: '一级页空态 · 暂无会话', type: 'app', device: 'mobile', scene: 'list',
          preset: (inst) => { inst.data.sessions = []; inst.s.pane = 'list'; },
          desc: '当没有任何会话记录时的列表空态（「暂无会话」纸卡 + 新建会话引导）。'
        }
      ]
    },
    {
      group: '详情页 · 通知 / 连接 / 空态', items: [
        {key: 'detail-running', title: '详情 · 运行中标准态（定稿 C）', type: 'app', device: 'mobile', scene: 'running',
         desc: '已确认的主界面：顶栏 + 大胶囊子代理切换条 + 概览折叠行 + Todo / Shell 工具卡 + 底部参数行与输入岛。'},
        {
          key: 'banner-lite', title: '提示条 · 轻量模式（琥珀警告）', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.banner = {kind: 'warn', text: '当前为轻量模式：bridge.db 不再写入，实时视图可能停留在旧数据；切换到默认模式后可用。'}; },
          desc: '还原 renderNotice 的 lite 模式分支文案。采用悬浮圆角提示条置于顶栏下方，可点 × 收起（不遮挡时间线）。'
        },
        {
          key: 'banner-offline', title: '提示条 · 读取失败自动重试', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.banner = {kind: 'error', text: '读取执行过程失败：network timeout（自动重试中）'}; inst.s.liveState = 'error'; },
          desc: '轮询 /api/execution/state 失败时顶部出现红色错误提示条（自动重试中），内容保持可读不清空。'
        },
        {
          key: 'banner-token', title: '提示条 · 控制口令已过期', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.banner = {kind: 'error', text: '控制口令已过期：请返回控制台后重新进入', actionLabel: '返回控制台'}; },
          desc: '接口返回 403 时的口令失效态（tokenStale）：不再自动重试，显示明确的「返回控制台」引导按钮（真实文案：控制口令已过期：请返回控制台后重新进入）。'
        },
        {
          key: 'empty-loading', title: '空态 · 新会话等待数据（骨架屏）', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.emptyState = 'loading'; },
          desc: 'POST /sessions/new 成功后等待首个 trace 返回时（真实文案「正在创建新会话并等待执行数据…」），用骨架脉冲卡替代空白，降低等待焦虑。'
        },
        {
          key: 'empty-nodb', title: '空态 · 尚未生成 bridge.db', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.emptyState = 'nodb'; },
          desc: '完整保留真实原文说明轻量模式不落盘或桥接刚启动无会话，并提供「返回会话列表」按钮。'
        },
        {
          key: 'empty-norecords', title: '空态 · 尚无执行记录', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.emptyState = 'norecords'; },
          desc: 'bridge.db 存在但还没有对话时的引导空态（真实原文 + 「新建会话」主按钮直达创建弹窗）。'
        },
        {
          key: 'detail-subagent', title: '子代理会话详情（@ 禁用规则）', type: 'app', device: 'mobile',
          preset: (inst) => { applySceneTo(inst.s, 'running'); openSessionById(inst, 'sub-2'); inst.s.hideComposer = true; },
          desc: '进入运行中的子代理「底部弹层交互实现」：显示「子代理」徽标与「主代理 →」返回钮，并遵循真实产品规则隐藏底部输入区（context.subagent 时不渲染 composer，子代理轨迹只读，需回主会话发指令）。'
        }
      ]
    },
    {
      group: '工具卡片全图鉴（14 类）', items: [
        {
          key: 'tools-file', title: '文件类卡 · Read / Write / Diff / Delete', type: 'app', device: 'desktop', scene: 'running',
          preset: (inst) => {
            const diffNew = [
              {t: '+', n: '1', s: '/** 移动端通用底部弹层容器 */'},
              {t: '+', n: '2', s: '.c-sheet {'},
              {t: '+', n: '3', s: '  position: absolute; left: 0; right: 0; bottom: 0;'},
              {t: '+', n: '4', s: '  border-radius: 24px 24px 0 0;'},
              {t: '+', n: '5', s: '  max-height: calc(var(--vp-h, 844px) * 0.88);'},
              {t: '+', n: '6', s: '  padding-bottom: var(--pv-safe-bottom, 0px);'},
              {t: '+', n: '7', s: '}'}
            ];
            inst.s.customFlow = [
              sec('Read · 代码读取（默认折叠，此处展开演示行号与语法高亮）'),
              {type: 'call', id: 'g-r1', foldKey: 'g-r1', toolType: 'read', icon: 'file', title: 'execution.css', dir: 'control/', path: 'control/execution.css', badge: 'CSS', ext: 'css', meta: '已读取 22 行 · :913', metaState: 'ok', codeLines: CODE_CSS_LINES, startLine: 913, open: true},
              sec('Read · Markdown 文件（展开默认预览渲染）'),
              {type: 'call', id: 'g-r2', foldKey: 'g-r2', toolType: 'read', icon: 'file', title: 'console.md', dir: 'docs/', path: 'docs/console.md', badge: 'MD', ext: 'md', meta: '已读取 8 行 · 预览', metaState: 'ok', mdText: MD_SAMPLE, open: true},
              sec('Write · 新建文件（+7 纯新增 diff 与空文件两种状态）'),
              {type: 'call', id: 'g-w1', foldKey: 'g-w1', toolType: 'write', icon: 'file', title: 'sheet.css', dir: 'ui/mobile/', path: 'ui/mobile/sheet.css', badge: 'CSS', ext: 'css', meta: '+7', metaState: 'ok', add: 7, del: 0, canDiff: true, diff: diffNew, open: true},
              {type: 'call', id: 'g-w2', foldKey: 'g-w2', toolType: 'write', icon: 'file', title: 'empty-notes.txt', dir: 'docs/', path: 'docs/empty-notes.txt', badge: 'TXT', ext: 'txt', meta: '空文件', metaState: 'muted', diff: [], open: true},
              sec('StrReplace · 行级差异对比（+11 −5）'),
              {type: 'call', id: 'g-sr', foldKey: 'g-sr', toolType: 'replace', icon: 'file', title: 'execution.css', dir: 'control/', path: 'control/execution.css', badge: 'CSS', ext: 'css', meta: '+11 −5', metaState: 'ok', add: 11, del: 5, canDiff: true, diff: DIFF_CSS, open: true},
              sec('Delete · 删除文件（已完成 / 删除失败错误态）'),
              {type: 'call', id: 'g-d1', foldKey: 'g-d1', toolType: 'delete', icon: 'trash', title: 'legacy-select.js', dir: 'control/', path: 'control/legacy-select.js', badge: 'JS', ext: 'js', meta: '0.2s', metaState: 'muted', resultText: '已删除 control/legacy-select.js', open: true},
              {type: 'call', id: 'g-d2', foldKey: 'g-d2', toolType: 'delete', icon: 'trash', title: 'bridge.db', dir: '', path: 'bridge.db', badge: 'DB', ext: 'db', meta: '删除失败', metaState: 'err', error: true, errorText: 'Error: EBUSY: resource busy or locked, unlink \'bridge.db\'（文件被占用，无法删除）', open: true}
            ];
          },
          desc: '集中展示所有文件类工具卡的视觉与展开状态：代码行号高亮、Markdown 预览、纯新增 diff、空文件提示、StrReplace 差异、Delete 徽标与失败红框错误信息。每张卡都可独立折叠或点「全屏」进查看器。'
        },
        {
          key: 'tools-shell', title: '命令与搜索卡 · 运行 / 成功 / 失败 / 空输出', type: 'app', device: 'desktop', scene: 'running',
          preset: (inst) => {
            inst.s.customFlow = [
              sec('Shell · 运行中（实时读取输出）'),
              {type: 'call', id: 'g-sh1', foldKey: 'g-sh1', toolType: 'shell', icon: 'terminal', title: '运行执行页样式与交互回归测试', sub: 'node --test test/execution.test.js', command: 'node --test test/execution.test.js', output: SHELL_OUT_LIVE, pending: true, meta: '运行中 · 4.2s', metaState: 'run', open: true},
              sec('Shell · 执行完成（折叠摘要，点击展开）'),
              {type: 'call', id: 'g-sh2', foldKey: 'g-sh2', toolType: 'shell', icon: 'terminal', title: '执行样式回归测试', sub: 'node --test test/execution.test.js', command: 'node --test test/execution.test.js', output: SHELL_OUT_OK, pending: false, meta: '已完成 · 3.8s', metaState: 'ok', open: false},
              sec('Shell · 命令失败（红色错误输出与全屏终端）'),
              {type: 'call', id: 'g-sh3', foldKey: 'g-sh3', toolType: 'shell', icon: 'terminal', title: '端口占用检查与启动服务', sub: 'node control/execution-server.js --port 3590', command: 'node control/execution-server.js --port 3590', output: [{cls: 'dim', text: '[execution-server] starting on 0.0.0.0:3590…'}, {cls: 'err', text: 'Error: listen EADDRINUSE: address already in use 0.0.0.0:3590'}, {cls: 'err', text: '    at Server.setupListenHandle [as _listen2] (node:net:1908:16)'}], pending: false, meta: '失败 · exit 1', metaState: 'err', error: true, open: true},
              sec('Shell · 无输出状态（命令成功但标准输出为空）'),
              {type: 'call', id: 'g-sh4', foldKey: 'g-sh4', toolType: 'shell', icon: 'terminal', title: '清理临时构建目录', sub: 'rm -rf .tmp/cache', command: 'rm -rf .tmp/cache', output: [], pending: false, meta: '已完成 · 0.1s', metaState: 'ok', open: true},
              sec('Search（Grep / Glob）· 匹配结果列表'),
              {type: 'call', id: 'g-se1', foldKey: 'g-se1', toolType: 'search', icon: 'search', title: '代码搜索', sub: 'cx-ask-dock', path: 'control/', meta: '3 处匹配', metaState: 'ok', matches: ['control/execution.css:588', 'control/execution-ui.js:3613', 'test/execution.test.js:2058'], open: true},
              sec('WebSearch / WebFetch · 等待客户端返回结果'),
              {type: 'call', id: 'g-se2', foldKey: 'g-se2', toolType: 'search', icon: 'globe', title: 'WebFetch · 查询官方文档更新', sub: 'https://developer.mozilla.org/...', meta: '等待返回', metaState: 'wait', pending: true, matches: [], open: true}
            ];
          },
          desc: '命令卡片覆盖运行中、完成折叠、失败 exit 1（红字输出 + 全屏终端）、无输出提示；搜索卡覆盖 Grep/Glob 匹配列表跳转与 WebSearch/WebFetch 等待返回态。'
        },
        {
          key: 'tools-task', title: '子代理与待办协作卡', type: 'app', device: 'desktop', scene: 'running',
          preset: (inst) => {
            inst.s.folds['task-detail:sub-2'] = true;
            inst.s.customFlow = [
              sec('Task 子代理卡 · 运行中（展开「任务详情」查看提示词）'),
              {type: 'call', id: 'g-tk1', foldKey: 'task-detail:sub-2', toolType: 'task', icon: 'sparkle', chip: '子代理', title: '底部弹层交互实现', subagentId: 'sub-2', running: true, meta: '子代理运行中', metaState: 'run', duration: '1m 12s', prompt: inst.data.subagents['sub-2'].prompt, result: '', open: true},
              sec('Task 子代理卡 · 已完成（提示词与结果摘要）'),
              {type: 'call', id: 'g-tk2', foldKey: 'g-tk2', toolType: 'task', icon: 'sparkle', chip: '子代理', title: '移动端样式断点调研', subagentId: 'sub-1', running: false, meta: '已完成', metaState: 'ok', duration: '48s', prompt: inst.data.subagents['sub-1'].prompt, result: inst.data.subagents['sub-1'].result, open: false},
              sec('Todo 待办清单 · 进行中（40%）与全部完成（100%）'),
              {type: 'call', id: 'g-td1', foldKey: 'g-td1', toolType: 'todo', icon: 'list', title: '待办清单', meta: '5 项 · 2 完成 · 1 进行中 · 2 待办', metaState: '', todos: TODOS_SAMPLE, open: true},
              {type: 'call', id: 'g-td2', foldKey: 'g-td2', toolType: 'todo', icon: 'list', title: '待办清单（全部完成）', meta: '5 项 · 5 完成', metaState: 'ok', todos: TODOS_SAMPLE.map((t) => ({...t, status: 'completed'})), open: true}
            ];
          },
          desc: '子代理卡保留「子代理」专属紫罗兰点缀与醒目的「查看子代理 →」入口（点击可真实进入子代理会话）；Todo 卡展示细进度轨与三态勾选样式。'
        },
        {
          key: 'tools-mcp', title: '扩展工具卡 · MCP / 电脑 / 步骤 / 时间 / 通用', type: 'app', device: 'desktop', scene: 'running',
          preset: (inst) => {
            inst.s.customFlow = [
              sec('MCP 数据库工具卡（MySQL · 执行 SQL 查询）'),
              {type: 'call', id: 'g-mc1', foldKey: 'g-mc1', toolType: 'mcp', icon: 'database', title: 'MySQL · 执行 SQL 查询', sub: 'SELECT id, title, status FROM conversations WHERE status = \'running\' LIMIT 5;', meta: '5 行结果 · 0.04s', metaState: 'ok', bodyText: '{\n  "columns": ["id", "title", "status"],\n  "rows": [\n    ["conv_8f3a", "远程控制卡片化改版", "running"],\n    ["conv_2b71", "引擎 ring 替换体积优化", "running"]\n  ],\n  "rowCount": 5, "durationMs": 38\n}', open: true},
              sec('Computer Use · 电脑截图 / 电脑控制'),
              {type: 'call', id: 'g-cp1', foldKey: 'g-cp1', toolType: 'computer', icon: 'monitor', title: '电脑截图', sub: '目标 desktop:0', meta: '已完成 · 1.1s', metaState: 'ok', bodyText: '工具结果：screenshot captured (1440×900, scale 2)\n（结果内容以执行端返回文本或图片摘要呈现）', open: true},
              sec('UpdateCurrentStep · 当前执行步骤卡'),
              {type: 'call', id: 'g-st1', foldKey: 'g-st1', toolType: 'step', icon: 'flag', title: '实现移动端 Bottom Sheet 通用容器', sub: '已完成：现状移动端冲突梳理', meta: '已完成', metaState: 'ok', bodyText: '当前步骤：实现移动端 Bottom Sheet 通用容器\n已完成：现状移动端冲突梳理\n最终摘要（finalSummary）：5 项移动端冲突已收敛为统一弹层组件。', open: true},
              sec('当前时间工具卡（时区标签 + 时间戳 meta）'),
              {type: 'call', id: 'g-dt1', foldKey: 'g-dt1', toolType: 'datetime', icon: 'clock', title: '当前时间', sub: '时区 Asia/Shanghai', meta: '2026-12-25 14:40:12', metaState: '', bodyText: 'timezone: Asia/Shanghai\nis: 2026-12-25T14:40:12+08:00', open: true},
              sec('Generic 通用工具卡（未知/自定义工具兜底渲染）'),
              {type: 'call', id: 'g-gn1', foldKey: 'g-gn1', toolType: 'generic', icon: 'wrench', title: 'github-list_issues', sub: 'repo: owner/magpie-bridge, state: open', meta: '已完成 · 0.6s', metaState: 'ok', bodyText: '参数：\n{\n  "repo": "owner/magpie-bridge",\n  "state": "open"\n}\n\n返回：\n[\n  { "number": 59, "title": "Stop 后编辑重发异常", "state": "open" }\n]', open: true}
            ];
          },
          desc: '补齐 renderToolCall 里剩余的全部分支：MCP（MySQL/数据库识别）、Computer Use（截图/控制）、UpdateCurrentStep（步骤与已完成副标题）、datetime（当前时间与时区）、Generic 兜底参数/结果展示。'
        }
      ]
    }
  ];

  CATALOG.push(
    {
      group: '提问 AskQuestion 全状态', items: [
        {
          key: 'ask-active', title: '待回答完整面板（单选 + 多选 + 补充）', type: 'app', device: 'mobile', scene: 'ask',
          desc: '提问面板展开态：选项整卡可点（右侧勾选圆环/方块区分单多选）、补充输入框、底部固定「提交回答」。点「收起」可最小化为琥珀胶囊。点下方「变体平铺」一次看 4 种状态。'
        },
        {
          key: 'ask-minimized', title: '最小化为待回答琥珀胶囊', type: 'app', device: 'mobile', scene: 'ask',
          preset: (inst) => { inst.s.askMin = true; inst.s.jumpAfterRender = 'bottom'; },
          desc: '提问面板最小化为 46px 琥珀色胶囊，时间线完全露出可自由上下滚动，点击胶囊随时恢复作答。'
        },
        {
          key: 'ask-submitted', title: '已提交 · 等待会话继续', type: 'app', device: 'mobile', scene: 'ask',
          preset: (inst) => { inst.s.askSubmitted = true; inst.s.jumpAfterRender = 'bottom'; },
          desc: '点「提交回答」下发后的瞬时反馈态（RespondToInteraction 已发送）：顶部 spinner + 状态文字「回答已提交，等待会话继续…」、底部提示同步变更、提交按钮禁用显示「已提交」，防止重复点击。'
        },
        {
          key: 'ask-invalid', title: '未作答校验提示态', type: 'app', device: 'mobile', scene: 'ask',
          preset: (inst) => { inst.s.askDraft.sel = {q1: [], q2: []}; inst.s.askDraft.error = '请至少选择一个选项或填写回答后再提交'; },
          desc: '未选择任何选项且补充输入为空时点提交：底部栏显示红字错误提示（左侧），提交按钮保持可点。'
        }
      ]
    },
    {
      group: '输入区 Composer 全交互', items: [
        {
          key: 'comp-mode-pop', title: '参数浮层 · 运行模式选择', type: 'app', device: 'desktop', scene: 'running',
          preset: (inst) => { inst.s.paramPop = 'mode'; },
          desc: '点击底部「模式 Agent」胶囊弹出的自定义选项卡：5 个运行模式带中文说明与当前勾选。手机端自动变为底部选项弹层（大触控项 ≥50px）。'
        },
        {
          key: 'comp-model-pop', title: '参数浮层 · 手机模型选择 Sheet', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.paramPop = 'model'; },
          desc: '手机上点击「模型 grok-4」胶囊，弹出底部大列表弹层（带抓手与关闭钮），点选即生效并收起。'
        },
        {
          key: 'comp-usage-open', title: '上下文圆环详情 · 含高占用预警', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.usageOpen = true; },
          desc: '点击输入框旁 44px 圆环展开上下文占用详情（底部卡片：大字百分比 + 进度条 + 三项明细）。点下方「切换至 84% 高占用」可预览 ≥70% 琥珀预警色！'
        },
        {
          key: 'comp-queue-open', title: '消息队列 · 展开编辑与排序', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => {
            inst.s.queue = [
              {id: 'q1', text: '补充：桌面端保留侧栏宽度拖动，双击恢复默认宽度。'},
              {id: 'q2', text: '测试一下 390px 宽度下 Write diff 长行的横向滚动是否顺滑。'},
              {id: 'q3', text: '最后帮我跑一遍完整的端到端回归测试并汇报结果。'}
            ];
            inst.s.queueOpen = true;
          },
          desc: '默认收起为一条轻量胶囊避免遮挡，展开后每条排队消息提供「编辑（放回输入框）/ 置顶 / 立即发 / 删除」操作，全部真实可用。'
        },
        {
          key: 'comp-slash', title: '/ 命令、技能与模式菜单', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.openMenu = {type: 'slash', target: 'composer', q: '', start: null, end: null}; inst.s.focusTarget = 'composer'; },
          desc: '输入框输入 / 或点击菜单触发的浮层：上方列出 Agent / Plan / Ask 模式切换，下方列出 /compact、/review 等技能与命令。可直接点击任一项目体验插入或切换。'
        },
        {
          key: 'comp-mention', title: '@ 文件与文件夹引用菜单', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.openMenu = {type: 'mention', target: 'composer', q: 'exec', start: null, end: null}; inst.s.focusTarget = 'composer'; },
          desc: '工作区文件引用菜单（演示预填过滤词 exec）：点击任意文件将 @路径 插入输入框并保持光标在末尾；子代理会话中此入口禁用（见「子代理会话详情」）。'
        },
        {
          key: 'comp-collapsed', title: '输入框折叠为底部胶囊条', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => { inst.s.composerCollapsed = true; },
          desc: '点击输入框收起按钮后，整个输入区折叠为底部一枚「输入消息…」胶囊条（草稿保留在 state 中不丢失），点击胶囊立即恢复展开。'
        },
        {
          key: 'comp-fullscreen', title: '全屏输入编辑页', type: 'app', device: 'mobile', scene: 'running',
          preset: (inst) => {
            inst.s.draft = '请基于当前卡片化方案继续补齐平板横屏断点（768px–1024px），并检查 diff 长行在窄屏下的横向滚动体验。\n\n参考 control/execution.css 与 control/execution.html';
            inst.s.fullscreenInput = true;
          },
          desc: '点击输入框右下透明全屏图标打开：与输入框草稿双向同步，支持 / 与 @ 菜单、Ctrl/⌘ + Enter 发送、Esc 退出。'
        }
      ]
    },
    {
      group: '弹层与对话框全集', items: [
        {key: 'modal-new', title: '新建会话弹层（默认态）', type: 'app', device: 'mobile', scene: 'new',
         desc: '完整新建会话表单：工作区输入与下拉、5 种运行模式卡片网格、模型、上下文、推理深度、Fast、提示词（支持 / 与 @ 和全屏编辑）、底部取消/开始会话。'},
        {key: 'modal-new-ws', title: '新建会话 · 展开工作区下拉', type: 'app', device: 'mobile', scene: 'new',
         preset: (inst) => { inst.s.ns.wsMenu = true; },
         desc: '工作区下拉菜单展开态：显示已有项目名称与完整路径两行卡片，点击直接填入工作区；也可直接在输入框输入自定义路径。'},
        {key: 'modal-new-plan', title: '新建会话 · Plan 模式选中', type: 'app', device: 'desktop', scene: 'new',
         preset: (inst) => { inst.s.ns.mode = 'plan'; inst.s.ns.prompt = '调研当前远程控制页面的样式结构，只输出卡片化改造计划，不要修改任何文件。'; },
         desc: '桌面端居中 Dialog 形态：展示选中 Plan 模式（淡蓝底与钴蓝描边）、预填只读规划提示词后的完整视觉。'},
        {key: 'modal-ns-fullscreen', title: '新建会话提示词全屏编辑', type: 'app', device: 'mobile', scene: 'new',
         preset: (inst) => { inst.s.ns.prompt = '请优化远程控制页的会话列表卡片，要求：\n1. 整卡可点，行高不小于 56px\n2. 钉住和删除收进左滑与 ⋯ 菜单\n\n@control/execution.html'; inst.s.nsFullscreen = true; },
         desc: '从新建会话弹窗点「全屏输入」进入的大号提示词编辑器（与弹窗内 prompt 实时共享同一草稿），底部「完成编辑」返回弹窗。'},
        {key: 'modal-settings', title: '会话设置弹层（含 Beta 说明）', type: 'app', device: 'mobile', scene: 'settings',
         desc: '运行模式、模型、上下文、推理深度、Fast 的即时选择（点击直接更新参数不关弹窗）+ 上下文占用进度 + 完整三行 Beta 与隐私说明 + 底部「完成」大按钮。'},
        {key: 'modal-delete', title: '删除会话二次确认（已完成会话）', type: 'app', device: 'mobile', scene: 'running',
         preset: (inst) => { inst.s.confirmId = 's-blob'; },
         desc: '严格还原真实原文：标题「删除会话」、正文「确定删除这个会话吗？删除后无法恢复。」、独立详情卡（会话标题 + mono 会话 ID）、底部「取消 / 确认删除」。'},
        {key: 'modal-delete-running', title: '删除会话拦截态（运行中禁删）', type: 'app', device: 'mobile', scene: 'running',
         preset: (inst) => { inst.s.confirmId = 's-main'; },
         desc: '运行中的会话点击删除时：正文下方红字提示「该会话正在运行中，无法删除；请先停止会话后再试。」，「确认删除」按钮禁用。'}
      ]
    },
    {
      group: '全屏文件查看器（全模式与异常）', items: [
        {key: 'viewer-diff', title: '变更 Diff 查看（变更 / 源码 / 预览 tab）', type: 'app', device: 'mobile', scene: 'viewer-diff',
         desc: '文件查看器全屏覆盖：左上角返回 + CSS 扩展名徽章 + 文件名与变更统计、下方「预览 / 源码 / 变更」分段标签、行级 diff 增删配色与行号、底部行数统计。'},
        {key: 'viewer-code', title: '代码源码视图 + 行号锚点定位', type: 'app', device: 'mobile',
         preset: (inst) => {
           inst.s.viewer = {kind: 'file', title: 'execution-ui.js', path: 'control/execution-ui.js', badge: 'JS', ext: 'js', tab: 'code', line: 6468, meta: '第 6468 行 · 6840 行'};
         },
         desc: '点击正文中带行号的文件引用（如 execution-ui.js:6468）打开的代码查看器：自动高亮目标行并居中滚动到该行，顶部 tab 标签为「代码 / 预览」（非 Markdown 文件真实标签名）。'},
        {key: 'viewer-md', title: 'Markdown 文件预览（预览 / 源码）', type: 'app', device: 'mobile', scene: 'viewer-md',
         desc: 'Markdown 文档查看器：默认「预览」渲染标题与列表排版，也可切到「源码」查看原始文本。'},
        {key: 'viewer-term', title: '全屏终端（命令与输出高亮）', type: 'app', device: 'mobile', scene: 'viewer-term',
         desc: 'Shell 卡片点「全屏」打开的终端查看器：深色墨底、$ 命令提示符高亮、输出语义色（ok 绿 / warn 黄 / err 红 / 路径）与底部换行提示。'},
        {
          key: 'viewer-loading', title: '文件读取中（加载骨架态）', type: 'app', device: 'mobile',
          preset: (inst) => { inst.s.viewer = {kind: 'file', title: 'execution.css', path: 'control/execution.css', badge: 'CSS', ext: 'css', loading: true, meta: '读取中…'}; },
          desc: '正在请求 /api/execution/file 时的加载反馈（真实文案「正在读取文件…」+ spinner 与骨架条，底部仅保留「Esc 关闭」）。点击「变体平铺」并排查看全部异常态。'
        },
        {
          key: 'viewer-409', title: '409 多个同名文件冲突', type: 'app', device: 'mobile',
          preset: (inst) => { inst.s.viewer = {kind: 'file', title: 'execution.test.js', path: 'execution.test.js', badge: 'JS', ext: 'js', errorText: '无法预览文件：工作区内存在多个同名文件，请使用完整路径：execution.test.js', meta: ''}; },
          desc: '服务端 409 原文经前端包装后的完整展示：「无法预览文件：工作区内存在多个同名文件，请使用完整路径：execution.test.js」，下方附排查建议，底部提示 Esc 关闭。'
        },
        {
          key: 'viewer-415', title: '415 二进制文件不支持预览', type: 'app', device: 'mobile',
          preset: (inst) => { inst.s.viewer = {kind: 'file', title: 'bridge.db', path: 'bridge.db', badge: 'DB', ext: 'db', errorText: '无法预览文件：暂不支持预览二进制文件', meta: ''}; },
          desc: '服务端 415 原文「无法预览文件：暂不支持预览二进制文件」，使用红色错误图标与说明卡居中展示，不产生空白白屏。'
        },
        {
          key: 'viewer-truncated', title: '大文件截断提示（超 1.5MB）', type: 'app', device: 'mobile',
          preset: (inst) => {
            inst.s.viewer = {kind: 'file', title: 'execution-ui.js', path: 'control/execution-ui.js', badge: 'JS', ext: 'js', tab: 'code', meta: '48,000 行', truncatedNote: true, truncatedChars: '48,000', bytesText: '1,728,214'};
          },
          desc: '超过 1.5MB 文件被服务端截断时：顶部琥珀色提示条 + 元信息标注「已截断」+ 底部显示真实 sourceNote 格式（文件较大：仅显示前 X 字符（共 Y 字节））。'
        }
      ]
    },
    {
      group: '设计 Token 与组件规范', items: [
        {key: 'spec-colors', title: '色彩 Token 与 --cx-* 变量映射', type: 'spec', device: 'desktop',
         desc: '阶段二改造 execution.css 的直接依据：C 方案浅色与暗黑双套色值、用途说明、与现有 --cx-* / 语义变量的映射对照表。顶部切换明/暗可同步查看页面预览效果。'},
        {key: 'spec-typography', title: '字体、字号与行高阶梯', type: 'spec', device: 'desktop',
         desc: '无衬线字体栈、等宽字体使用场景、7 级字号阶梯（含移动端输入框强制 16px 防 iOS 缩放规范）、字重与行高参数。'},
        {key: 'spec-radius-shadow', title: '圆角与阴影层级规范', type: 'spec', device: 'desktop',
         desc: '8 级圆角阶梯与四层阴影（卡片 / 悬停 / 悬浮 Dock / 弹层）实样对比，以及暗色主题「内高光代替深投影」的处理原则。'},
        {key: 'spec-buttons', title: '按钮与交互控件状态矩阵', type: 'spec', device: 'desktop',
         desc: '主按钮、默认按钮、危险按钮、柔和危险、文字链、图标按钮、胶囊 chip、分段 tab、输入框 focus 环、加载 spinner 的全状态实样（可直接鼠标悬停/点击体验）。'},
        {key: 'spec-touch', title: '间距、触控与手机人机交互规范', type: 'spec', device: 'desktop',
         desc: '8px 间距网格、≥44px 触控热区图解、Bottom Sheet 高度上限与内滚、左滑手势（68px×2）与 ⋯ 保底、Ask 最小化、输入框零滚动条等落地规则清单。'},
        {key: 'spec-cards', title: '卡片解剖与状态规范', type: 'spec', device: 'desktop',
         desc: 'C 风格工具卡的头部结构解剖说明，以及普通 / 运行中 / 失败错误 / 选中四种卡片状态的并排实样对比（含桌面与手机尺寸）。'}
      ]
    }
  );

  // 为关键状态组提供「变体平铺」一键对比配置
  const TILE_SETS = {
    'ask-active': [
      {label: '① 完整作答面板', device: 'mobile', preset: (i) => applySceneTo(i.s, 'ask')},
      {label: '② 最小化琥珀胶囊', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'ask'); i.s.askMin = true; }},
      {label: '③ 已提交等待继续', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'ask'); i.s.askSubmitted = true; }},
      {label: '④ 未选校验错误', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'ask'); i.s.askDraft.sel = {q1: [], q2: []}; i.s.askDraft.error = '请至少选择一个选项或填写回答后再提交'; }}
    ],
    'banner-lite': [
      {label: '轻量模式警告（warn）', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.banner = {kind: 'warn', text: '当前为轻量模式：bridge.db 不再写入，实时视图可能停留在旧数据；切换到默认模式后可用。'}; }},
      {label: '读取失败重试（error）', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.banner = {kind: 'error', text: '读取执行过程失败：network timeout（自动重试中）'}; }},
      {label: '口令过期带操作钮', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.banner = {kind: 'error', text: '控制口令已过期：请返回控制台后重新进入', actionLabel: '返回控制台'}; }}
    ],
    'empty-loading': [
      {label: '加载骨架屏', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.emptyState = 'loading'; }},
      {label: '尚未生成 bridge.db', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.emptyState = 'nodb'; }},
      {label: '尚无执行记录', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.emptyState = 'norecords'; }},
      {label: '列表暂无会话', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'list'); i.data.sessions = []; }}
    ],
    'viewer-loading': [
      {label: '① 加载中骨架态', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.viewer = {kind: 'file', title: 'execution.css', path: 'control/execution.css', badge: 'CSS', ext: 'css', loading: true, meta: '读取中…'}; }},
      {label: '② 409 同名文件冲突', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.viewer = {kind: 'file', title: 'execution.test.js', path: 'execution.test.js', badge: 'JS', ext: 'js', errorText: '无法预览文件：工作区内存在多个同名文件，请使用完整路径：execution.test.js', meta: ''}; }},
      {label: '③ 415 二进制不支持', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.viewer = {kind: 'file', title: 'bridge.db', path: 'bridge.db', badge: 'DB', ext: 'db', errorText: '无法预览文件：暂不支持预览二进制文件', meta: ''}; }},
      {label: '④ 1.5MB 截断提示', device: 'mobile', preset: (i) => { applySceneTo(i.s, 'running'); i.s.viewer = {kind: 'file', title: 'execution-ui.js', path: 'control/execution-ui.js', badge: 'JS', ext: 'js', tab: 'code', meta: '48,000 行', truncatedNote: true, truncatedChars: '48,000', bytesText: '1,728,214'}; }}
    ]
  };

  // 每个 Composer 条目的副工具条快捷胶囊（chips）
  const EXTRA_CHIPS = {
    'console-card-off': [
      {label: '未运行', key: 'off'}, {label: '启动中…', key: 'starting'}, {label: '停止中…', key: 'stopping'},
      {label: '外部托管', key: 'external'}, {label: '桥接后台未运行', key: 'no-supervisor'}, {label: '自动重试中', key: 'retry'}
    ]
  };

  // 关联同组平铺对比
  TILE_SETS['viewer-409'] = TILE_SETS['viewer-loading'];
  TILE_SETS['viewer-415'] = TILE_SETS['viewer-loading'];
  TILE_SETS['viewer-truncated'] = TILE_SETS['viewer-loading'];
  TILE_SETS['banner-offline'] = TILE_SETS['banner-lite'];
  TILE_SETS['banner-token'] = TILE_SETS['banner-lite'];
  TILE_SETS['empty-nodb'] = TILE_SETS['empty-loading'];
  TILE_SETS['empty-norecords'] = TILE_SETS['empty-loading'];
  TILE_SETS['ask-minimized'] = TILE_SETS['ask-active'];
  TILE_SETS['ask-submitted'] = TILE_SETS['ask-active'];
  TILE_SETS['ask-invalid'] = TILE_SETS['ask-active'];

  // ---------------- 控制台配置卡渲染器（所属：控制台 ui.html） ----------------
  const PORT_TIP = '独立执行服务（control/execution-server.js，Beta 测试）默认监听 0.0.0.0（仅局域网访问），默认端口 3590；本机可打开 http://127.0.0.1:该端口/，同局域网设备打开 http://<本机局域网IP>:该端口/。页头「远程控制」按钮在未配置公网远程控制链接时打开本机地址。端口范围 1024–65535。保存后需重启执行服务（或按其默认端口启动）才会在新端口监听。';
  const REMOTE_TIP = '预留的公网远程访问/控制地址（http:// 或 https:// 开头）。本期仅实现局域网远程控制（用于测试），公网远程控制将在后续版本实现；当前仅保存该地址并在配置后让页头「远程控制」按钮优先打开它，尚不提供公网访问与控制能力。留空则打开本机 http://127.0.0.1:<服务端口>/。';

  function consoleStatusInfo(ccSt) {
    const port = Number(ccSt.port) || 3590;
    const map = {
      running: {title: '运行中', meta: `由桥接后台托管 · PID 48210 · 监听 0.0.0.0:${port}`, dot: 'running', hint: '服务运行正常，局域网设备可直接访问或扫码连接。', startDis: true, stopDis: false, restartDis: false, showUrl: true},
      off: {title: '未运行', meta: `端口 ${port} 当前无监听 · 桥接后台托管就绪`, dot: 'idle', hint: '点击「启动服务」后，同一局域网的手机/电脑即可访问。', startDis: false, stopDis: true, restartDis: false, showUrl: false},
      starting: {title: '启动中…', meta: '桥接后台正在拉起远程控制服务，请稍候…', dot: 'waiting', spin: true, hint: '正在等待 /healthz 就绪。', startDis: true, stopDis: true, restartDis: true, showUrl: false},
      stopping: {title: '停止中…', meta: '正在通知桥接后台停止托管子进程…', dot: 'waiting', spin: true, hint: '正在停止监听，请稍候。', startDis: true, stopDis: true, restartDis: true, showUrl: false},
      external: {title: '运行中（外部托管）', meta: `检测到外部启动的监听进程 · PID 51904 · 端口 ${port}`, dot: 'running', hint: '检测到外部启动的远程控制服务：可点「停止服务」结束，或点「重启服务」切换为桥接后台托管。', startDis: true, stopDis: false, restartDis: false, showUrl: true},
      'no-supervisor': {title: '桥接后台未运行', meta: `持久意图已记录（executionService），当前无法拉起子进程`, dot: 'waiting', hint: '桥接后台未运行：请先在控制台顶部点「启动」恢复桥接后台，之后由桥接后台托管远程控制服务。', startDis: true, stopDis: false, restartDis: false, showUrl: false},
      retry: {title: '启动受阻 · 自动重试中', meta: `桥接后台正在自动重试（已重启 2 次）`, dot: 'error', hint: '桥接后台正在自动重试：Error: listen EADDRINUSE: address already in use 0.0.0.0:' + port, startDis: true, stopDis: false, restartDis: true, showUrl: false}
    };
    return map[ccSt.service] || map.running;
  }

  function renderConsoleHtml(item, theme, ccSt) {
    const headBar = `<div class="cc-top-preview">
      <div class="cc-top-preview-bar">
        <div>
          <div class="cc-console-title">Grok Build（Cursor）桥接控制台</div>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">控制台设置页 · 模拟上下文（本卡片属于控制台 ui.html，不在远程控制独立页内）</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <button type="button" class="c-btn" style="height:36px">启动桥接后台</button>
          <button type="button" class="cc-ghost-pill" data-cc="open-remote" title="在浏览器打开远程控制页（Beta：本期仅实现局域网远程控制，用于测试；公网远程控制将在后续版本实现）">
            <span>远程控制</span><span style="font-size:10px;padding:1px 5px;border-radius:5px;background:var(--accent-soft-2);color:var(--accent)">Beta</span>
          </button>
        </div>
      </div>
    </div>`;

    let cfgCard = '';
    if (item.mode === 'card') {
      const st = consoleStatusInfo(ccSt);
      const portNum = Number(ccSt.port) || 3590;
      const localUrl = `http://127.0.0.1:${portNum}/`;
      const lanUrl = `http://192.168.24.167:${portNum}/`;
      const remoteLabel = ccSt.remoteUrl ? '公网链接已预留' : '';
      cfgCard = `<section class="cc-cfg-card" aria-label="远程控制配置卡">
        <div class="cc-cfg-head">
          <button type="button" class="cc-cfg-title" style="border:0;background:none;cursor:pointer;text-align:left;padding:0" data-cc="toggle-card">
            <span>远程控制</span>
            <span class="c-pill" data-tone="warn">Beta</span>
            <span class="cc-cfg-hint">仅局域网远程控制测试 · 公网后续版本实现</span>
            <span style="display:inline-flex;transform:rotate(${ccSt.cardOpen ? 90 : 0}deg);transition:transform .15s">${icon('chevron', 14)}</span>
          </button>
          <div class="cc-port-inline">
            <label class="execution-port-label" for="ccPortInput">端口</label>
            <input id="ccPortInput" class="cc-port-input" type="number" min="1024" max="65535" inputmode="numeric" data-cc-port value="${esc(ccSt.port)}">
            <button type="button" class="cc-tip-q" data-cc="tip" aria-label="端口说明">?</button>
            ${remoteLabel ? `<span class="c-pill" data-tone="accent">${remoteLabel}</span>` : ''}
            <div class="cc-tip-pop" data-cc-tipbox style="display:${ccSt.showTip ? 'block' : 'none'}">${esc(PORT_TIP)}</div>
          </div>
        </div>
        ${ccSt.cardOpen ? `<div class="cc-cfg-body">
          ${ccSt.toast ? `<div class="cc-toast-inline">${icon('check', 14)}<span>${esc(ccSt.toast)}</span></div>` : ''}
          <p class="cc-cfg-intro"><strong style="color:var(--fg)">Beta 测试版</strong>：本期仅实现局域网远程控制，用于测试；公网远程控制将在后续版本实现。远程控制页是独立的本机服务（不在控制台内展示），默认监听 0.0.0.0，同一局域网的手机/电脑可通过本机局域网 IP 或扫码访问（页面含控制口令，请仅在可信局域网使用）；页头「远程控制」按钮会在浏览器打开本机地址（未启动时会自动启动）。服务由桥接后台托管，可在下方启动、停止或重启；修改端口保存后需重启服务才会在新端口监听。</p>
          <div class="cc-status-panel" data-state="${esc(ccSt.service)}">
            <div class="cc-status-top">
              ${st.spin ? '<span class="spin" style="color:var(--accent)"></span>' : `<span class="c-dot" data-state="${st.dot}"></span>`}
              <div class="cc-status-main">
                <div class="cc-status-title">${esc(st.title)}</div>
                <div class="cc-status-meta">${esc(st.meta)}</div>
              </div>
              <button type="button" class="c-btn sm" data-cc="qr-toggle">${ccSt.showQr ? '隐藏二维码' : '显示二维码'}</button>
            </div>
            <div style="font-size:12px;color:${ccSt.service === 'retry' ? 'var(--err)' : 'var(--fg-2)'};margin-top:9px;line-height:1.55">${esc(st.hint)}</div>
            ${st.showUrl ? `<div class="cc-url-grid">
              <div class="cc-url-lines">
                <div class="cc-url-line"><span class="cc-url-label">本机</span><code class="cc-url-val">${esc(localUrl)}</code><button type="button" class="c-btn sm" data-cc="copy" data-url="${esc(localUrl)}">复制</button></div>
                <div class="cc-url-line"><span class="cc-url-label">局域网</span><code class="cc-url-val">${esc(lanUrl)}</code><button type="button" class="c-btn sm" data-cc="copy" data-url="${esc(lanUrl)}">复制</button></div>
              </div>
              ${ccSt.showQr ? `<div class="cc-qr-box">${qrSvgHtml(lanUrl)}<span class="cc-qr-cap">手机扫码访问</span></div>` : ''}
            </div>` : ''}
          </div>
          <div class="cc-act-row">
            <button type="button" class="c-btn primary" data-cc="start" ${st.startDis ? 'disabled style="opacity:.45;cursor:not-allowed"' : ''}>启动服务</button>
            <button type="button" class="c-btn danger-soft" data-cc="stop" ${st.stopDis ? 'disabled style="opacity:.45;cursor:not-allowed"' : ''}>停止服务</button>
            <button type="button" class="c-btn" data-cc="restart" ${st.restartDis ? 'disabled style="opacity:.45;cursor:not-allowed"' : ''}>重启服务</button>
            <button type="button" class="c-btn" data-cc="refresh" style="border-color:transparent;background:transparent;color:var(--accent)">刷新状态</button>
          </div>
          <div class="cc-sub-group">
            <div class="cc-sub-head"><span>公网远程控制</span><span>后续版本 · 本期未启用</span></div>
            <div style="display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--fg-2);margin-bottom:8px">
              <span>公网远程控制链接</span><span class="cc-tip-q" style="position:relative" data-cc="remote-tip">?</span>
            </div>
            <div class="cc-tip-pop" data-cc-rtipbox style="position:relative;display:${ccSt.showRemoteTip ? 'block' : 'none'};width:100%;margin-bottom:8px;box-shadow:none;border:1px solid var(--line)">${esc(REMOTE_TIP)}</div>
            <input class="cc-field-input" data-cc-remote placeholder="https://…（预留，后续版本接入）" value="${esc(ccSt.remoteUrl)}" autocomplete="off">
            <div class="cc-field-err" data-cc-rerr style="display:${ccSt.remoteErr ? 'block' : 'none'}">${esc(ccSt.remoteErr)}</div>
            <div class="cc-port-err cc-field-err" data-cc-perr style="display:${ccSt.portErr ? 'block' : 'none'}">${esc(ccSt.portErr)}</div>
            <div class="cc-foot-row">
              <span class="cc-foot-hint">预留的公网远程控制链接（后续版本接入）：填写后页头按钮优先打开该链接，留空则打开本机服务地址。保存即时生效，不需要重启桥接。</span>
              <button type="button" class="c-btn primary" data-cc="save">保存</button>
            </div>
          </div>
        </div>` : ''}
      </section>`;
    }

    const explain = `<div class="c-card" style="margin-top:14px;padding:14px 16px;font-size:12.5px;line-height:1.7;color:var(--fg-2)">
      <strong style="color:var(--fg)">交互说明</strong>：${item.mode === 'topbar'
        ? '点击右上「远程控制 Beta」按钮可模拟「未运行时先自动启动 → 再打开本机地址」的完整链路反馈（若上方保存过公网链接，则模拟优先打开该链接）。'
        : '可点击「启动 / 停止 / 重启 / 刷新」模拟服务托管状态流转；修改端口或公网链接后点「保存」查看校验与提示；二维码由项目真实 qr.js 编码生成，手机可直接扫描（扫码访问的是模拟局域网地址演示）'}
    </div>`;

    return `<div class="app-viewport cc-doc" data-theme="${theme}"><div class="cc-console-bg"><div class="cc-console-wrap">${headBar}${cfgCard}${explain}</div></div></div>`;
  }

  // ---------------- Token 规范页渲染器 ----------------
  function specShell(title, lead, inner, theme) {
    return `<div class="app-viewport cc-doc" data-theme="${theme}"><div class="sp-wrap"><div class="sp-inner">
      <h1 class="sp-h1">${esc(title)}</h1><p class="sp-lead">${esc(lead)}</p>${inner}
    </div></div></div>`;
  }

  function renderSpecHtml(key, theme) {
    if (key === 'spec-colors') {
      const rows = [
        ['--bg', '#F1F4F9', '#101217', '页面画布底色（大留白底）', '--cx-bg / --bg'],
        ['--surface', '#FFFFFF', '#191C24', '一级浮卡、侧栏卡、工具卡表面', '--cx-card / --card'],
        ['--surface-2', '#F4F6FB', '#21252F', '次级内嵌面（参数胶囊、输入框底、统计格）', '--card-2 / --cx-accent-wash 替代'],
        ['--surface-3', '#EAEEF7', '#2A303D', '悬停 / 按下态抬升面、进度轨底', '--card-2（加深 hover）'],
        ['--fg', '#172033', '#EEF1F8', '主标题与正文主文字', '--cx-fg / --fg'],
        ['--fg-2', '#495569', '#B4BCCD', '次级正文、工具副标题、按钮默认字色', '--fg-2（新增）'],
        ['--muted', '#7C879C', '#7F889B', '元信息、时间、placeholder、说明文字', '--cx-muted / --muted'],
        ['--line', 'rgba(23,32,51,.075)', 'rgba(255,255,255,.07)', '卡片 1px 细边、内部分隔线', '--cx-line / --line'],
        ['--accent', '#2B5BFF', '#89A8FF', '品牌强调（文字、选中图标、进度弧）', '--cx-accent / --accent'],
        ['--accent-solid', '#2B5BFF', '#4B77FF', '实心主按钮底色（配白字 #FFF）', '--accent-solid（新增）'],
        ['--accent-soft', 'rgba(43,91,255,.09)', 'rgba(123,159,255,.13)', '选中态胶囊底色（不用来铺满大面积背景）', '--cx-accent-wash'],
        ['--accent-line', 'rgba(43,91,255,.28)', 'rgba(137,168,255,.32)', '选中态描边与 focus 环', '--cx-accent-line'],
        ['--ok', '#14966B', '#43C392', '运行中信号绿、完成勾选', '--green / --green-ink'],
        ['--warn', '#BD740E', '#E8B458', '待回答 / 琥珀预警（占用 ≥70%）', '--amber'],
        ['--err', '#D54444', '#F07878', '失败 / 删除 / 高占用预警（≥90%）', '--red / --red-ink'],
        ['--sub', '#6A58D6', '#AC9DFF', '子代理专属点缀色（仅徽标与小图标块）', '--sub / --cx-task-ink']
      ];
      return specShell('色彩 Token 与 --cx-* 映射', '全部颜色定义在 [data-theme="light"] / [data-theme="dark"] 变量块中；暗色使用中性深石墨，不靠蓝色霓虹发光营造科技感。', `
        <div class="sp-sec-t">基础与语义色对照表</div>
        <table class="sp-table"><thead><tr><th>变量</th><th>浅色 / 暗黑值</th><th>用途</th><th>落地时替换现有变量</th></tr></thead><tbody>
        ${rows.map(([k, l, d, use, old]) => `<tr>
          <td><span class="sp-k">${k}</span></td>
          <td><div style="display:flex;align-items:center;gap:6px"><span style="width:22px;height:22px;border-radius:6px;background:${l};border:1px solid rgba(0,0,0,.1);display:inline-block"></span><span class="sp-mono" style="font-size:11px">${l}</span></div>
              <div style="display:flex;align-items:center;gap:6px;margin-top:5px"><span style="width:22px;height:22px;border-radius:6px;background:${d};border:1px solid rgba(0,0,0,.15);display:inline-block"></span><span class="sp-mono" style="font-size:11px">${d}</span></div></td>
          <td>${esc(use)}</td><td class="sp-mono" style="font-size:11.5px;color:var(--muted)">${esc(old)}</td>
        </tr>`).join('')}
        </tbody></table>
        <div class="sp-sec-t">状态胶囊与终端配色实样</div>
        <div class="sp-card"><div class="sp-row">
          <span class="c-pill" data-tone="ok">运行中</span><span class="c-pill" data-tone="warn">待回答 / 琥珀预警</span><span class="c-pill" data-tone="err">失败 / 删除</span><span class="c-pill" data-tone="sub">子代理</span><span class="c-pill" data-tone="accent">主品牌选中</span><span class="c-pill" data-tone="muted">已完成 / 中性</span>
        </div>
        <div style="margin-top:14px;background:var(--term-bg);color:var(--term-fg);border-radius:12px;padding:12px 14px;font-family:ui-monospace,Menlo,monospace;font-size:12px">
          <div><span style="color:#7EE2B8">$</span> node --test test/execution.test.js</div>
          <div style="color:#6EE7B7;margin-top:4px">ok 1 - 全部用例通过（--term-ok）</div>
          <div style="color:#FCD34D;margin-top:2px"># warn 示例（--term-warn）</div>
          <div style="color:#FCA5A5;margin-top:2px">Error 示例（--term-err）</div>
        </div></div>
      `, theme);
    }

    if (key === 'spec-typography') {
      const fonts = [
        ['无衬线 UI 字体栈', '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif', '全部界面标题、正文、按钮与菜单'],
        ['等宽字体栈', 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', '代码、终端、diff、文件路径、命令行'],
        ['等宽数字', 'font-variant-numeric: tabular-nums', '所有统计数字、百分比、耗时与 token 数（滚动刷新不抖动）']
      ];
      const scales = [
        ['手机一级页大标题', '26px', '800', '1.2', '仅手机一级页「远程控制」大标题（桌面刊头用 17px）'],
        ['区块大标题 / Hero 标题', '17–24px', '700–800', '1.3', '会话摘要标题 17px、桌面总览大标题 24px'],
        ['卡片标题 / 面板标题', '13.5–15px', '600–700', '1.4', '工具卡标题 13.5px、弹层标题 16px'],
        ['正文与 Markdown', '14px（手机 14.5px）', '400', '1.7–1.75', '助手正文、用户消息文字'],
        ['按钮与胶囊标签', '12–13px', '600', '1.3', '参数胶囊 12px、主按钮 13–14px'],
        ['元信息 / 副路径', '11–12px', '400–500', '1.45', '时间、耗时、次级路径（代码用等宽）'],
        ['代码与终端', '12px', '400', '1.65', '所有 pre / code / diff（横向滚动不折行）'],
        ['手机输入框（强约束）', '16px', '400', '1.4', '所有手机 input / textarea 必须 ≥16px，防 iOS 聚焦自动缩放页面']
      ];
      return specShell('字体与字号阶梯', 'C 方案统一使用现代无衬线系统栈（保持干净通透的 Bento 气质），不混用衬线字体；代码与元数据用等宽字体区分信息性质。', `
        <div class="sp-sec-t">字体栈约定</div>
        <table class="sp-table"><thead><tr><th>类别</th><th>CSS 值</th><th>适用范围</th></tr></thead><tbody>
        ${fonts.map(([a, b, c]) => `<tr><td style="font-weight:600">${esc(a)}</td><td class="sp-mono" style="font-size:11px">${esc(b)}</td><td>${esc(c)}</td></tr>`).join('')}
        </tbody></table>
        <div class="sp-sec-t">字号阶梯实样</div>
        <table class="sp-table"><thead><tr><th>角色</th><th>实样预览</th><th>字号 / 字重 / 行高</th><th>用途</th></tr></thead><tbody>
        ${scales.map(([role, fs, fw, lh, use]) => `<tr>
          <td style="font-weight:600;font-size:12px">${esc(role)}</td>
          <td><span style="font-size:${fs.split('（')[0].split('–')[0]};font-weight:${fw};line-height:${lh};color:var(--fg)">远程控制 Aa 16.8%</span></td>
          <td class="sp-mono" style="font-size:11px">${esc(fs)} · ${fw} · ${lh}</td>
          <td style="font-size:12px;color:var(--fg-2)">${esc(use)}</td>
        </tr>`).join('')}
        </tbody></table>
      `, theme);
    }

    if (key === 'spec-radius-shadow') {
      const radii = [[8, '小徽标 / 代码 chip'], [10, '小按钮 / 内嵌标签'], [12, '参数控件 / 内嵌纸槽'], [14, '选项卡 / 小浮层'], [16, '手机工具卡'], [18, '标准 Bento 工具卡'], [20, '摘要 Hero / 桌面容器'], [22, '悬浮 Composer / 侧栏大卡'], [999, '胶囊按钮 / 状态 pill']];
      const shadows = [
        ['--sh-card', 'var(--sh-card)', '默认卡片阴影', '极浅贴地投影，让卡片从画布上「浮起一层」'],
        ['--sh-hover', 'var(--sh-hover)', '悬停 / 次浮起阴影', '鼠标悬停卡片或次级浮层，阴影范围扩大'],
        ['--sh-dock', 'var(--sh-dock)', '悬浮输入岛阴影', '底部 Composer 专用，使其清晰浮于滚动内容上方'],
        ['--sh-pop', 'var(--sh-pop)', '弹层 / 菜单阴影', 'Popover、上下文菜单、Bottom Sheet 最高层级阴影']
      ];
      return specShell('圆角与阴影层级', '圆角传递「亲和与触屏友好」的信号；阴影建立严格的层级秩序。暗黑模式下阴影减弱，改用 1px 内高光（inset 0 1px 0 rgba(255,255,255,.035)）勾勒边缘。', `
        <div class="sp-sec-t">圆角阶梯实样</div>
        <div class="sp-grid">${radii.map(([r, use]) => `<div class="sp-card"><div class="sp-radius-demo" style="border-radius:${r}px">${r === 999 ? 'pill 999' : r + 'px'}</div><div class="sp-v">${esc(use)}</div></div>`).join('')}</div>
        <div class="sp-sec-t">阴影层级实样（点击切换顶部明/暗主题对比效果）</div>
        <div class="sp-grid">${shadows.map(([k, v, name, desc]) => `<div class="sp-card" style="box-shadow:${v};padding:22px 18px"><span class="sp-k">${k}</span><div class="sp-v" style="font-size:14px;margin-top:6px">${esc(name)}</div><div class="sp-m">${esc(desc)}</div></div>`).join('')}</div>
      `, theme);
    }

    if (key === 'spec-buttons') {
      return specShell('按钮与交互控件状态矩阵', '以下全部直接渲染线上要使用的真实类名（theme-c.css），鼠标悬停与点击即可体验过渡反馈。', `
        <div class="sp-sec-t">主按钮家族（高度 40px / 小按钮 32px / 手机底部大按钮 44–48px）</div>
        <div class="sp-card">
          <div class="sp-row">
            <button type="button" class="c-btn primary">主按钮 primary</button>
            <button type="button" class="c-btn">默认按钮</button>
            <button type="button" class="c-btn danger-soft">危险柔和 danger-soft</button>
            <button type="button" class="c-btn danger">危险实心 danger</button>
            <button type="button" class="c-btn primary" disabled style="opacity:.45;cursor:not-allowed">禁用态 disabled</button>
          </div>
          <div class="sp-row" style="margin-top:12px">
            <button type="button" class="c-btn sm primary">小主按钮 sm</button>
            <button type="button" class="c-btn sm">小按钮 sm</button>
            <button type="button" class="c-link-btn">文字链接按钮 →</button>
            <button type="button" class="c-icon-btn">${icon('sliders', 17)}</button>
            <span class="spin" style="color:var(--accent)"></span><span style="font-size:12px;color:var(--muted)">加载 spinner</span>
          </div>
        </div>
        <div class="sp-sec-t">胶囊、芯片与选择状态</div>
        <div class="sp-card">
          <div class="sp-row">
            <span class="c-chip on">选中 chip</span><span class="c-chip">普通 chip</span>
            <span class="c-tool-pill"><span class="k">模式</span><span>Agent</span></span>
            <span class="c-tool-pill open"><span class="k">模型</span><span>grok-4（展开中）</span></span>
            <span class="c-pill" data-tone="accent">accent 徽标</span><span class="c-pill" data-tone="sub">子代理徽标</span>
          </div>
          <div style="margin-top:14px;max-width:320px">
            <div style="font-size:12px;color:var(--muted);margin-bottom:6px">搜索输入框（focus-visible 光圈示意）</div>
            <input class="c-search-input" style="position:static;padding-left:12px;border-color:var(--accent-line);box-shadow:0 0 0 3px var(--accent-soft);background:var(--surface)" value="focus 聚焦光圈 3px">
          </div>
        </div>
      `, theme);
    }

    if (key === 'spec-touch') {
      const rows = [
        ['触控热区下限', '≥ 44×44px', '返回、发送/停止、Tab、菜单主项（≥52px）', '替代现有 28px 钉住/删除小图标'],
        ['列表行高度', '≥ 56px', '会话卡与设置选项行，标题单行/两行清晰呼吸', '行内不再并排 3~4 个图标'],
        ['手机输入字号', '16px', '所有 input / textarea 在手机断点下强制 16px', '防止 iOS Safari 聚焦自动放大页面'],
        ['输入框滚动条', '隐藏（scrollbar-width:none）', 'textarea 自动撑高至 160px，内部 overflow:hidden', '消除占位提示折行产生的丑陋竖滚动条'],
        ['上下文圆环', '44×44px 输入框旁', '与右侧主按钮严格等大，点击弹详情卡', '不占工具条空间，与发送/停止钮同排'],
        ['左滑手势 + ⋯ 双通道', '左滑露出 68px×2 大按钮', '同时保留右侧 ⋯ 菜单（手机底部 Action Sheet）', '手势高效但不隐藏可发现性'],
        ['Bottom Sheet', 'max-height ≤88% 容器高', '顶部抓手 + 内部滚动 + 底部固定按钮 + 安全区', '所有高度用 --vp-h 计算，禁用 dvh 防嵌套错位'],
        ['Ask 提问面板', '可最小化为 46px 琥珀胶囊', '面板限高约 44% 屏高并内部滚动，支持收起', '消灭底部 60dvh + 312px 死留白'],
        ['安全区适配', '--pv-safe-top / --pv-safe-bottom', '兼容 env(safe-area-inset-*) 与灵动岛/ Home 条', '底部按钮不被 Home Indicator 遮挡'],
        ['减少动态效果', 'prefers-reduced-motion: reduce', '关闭 pulse 呼吸与 spin 旋转动画（保留静态图标）', '照顾前庭敏感用户']
      ];
      return specShell('间距、触控与手机人机交互规范', '设计哲学：拇指优先（核心操作在屏幕下半部）、目标够大（不靠瞄准）、状态可见（操作必有即时反馈）、绝不遮挡内容。', `
        <div class="sp-card" style="margin-bottom:16px;display:flex;align-items:center;gap:18px;flex-wrap:wrap">
          <div class="sp-touch-box">44px</div>
          <div style="flex:1;min-width:200px"><strong style="font-size:13.5px">44×44px 最小触控热区示意</strong><div class="sp-m">虚线框为实际可点击热区（44px），内部图形可以保持 14–20px 的精致尺寸，视觉轻盈但手指好按。</div></div>
        </div>
        <table class="sp-table"><thead><tr><th>规范项</th><th>设计值</th><th>落地规则</th><th>解决的现状痛点</th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td style="font-weight:700">${esc(r[0])}</td><td class="sp-mono" style="color:var(--accent)">${esc(r[1])}</td><td>${esc(r[2])}</td><td style="color:var(--fg-2)">${esc(r[3])}</td></tr>`).join('')}
        </tbody></table>
      `, theme);
    }

    // spec-cards
    const demoBase = (extra) => ({type: 'call', id: extra.key, foldKey: extra.key, toolType: 'shell', icon: 'terminal', title: extra.title, sub: 'node --test test/execution.test.js', command: 'node --test test/execution.test.js', output: extra.output || SHELL_OUT_LIVE, pending: extra.pending, meta: extra.meta, metaState: extra.metaState, error: extra.error, errorText: extra.errorText, open: true});
    return specShell('卡片解剖与状态规范', 'C 工具卡遵循固定的「头部三栏网格 + 展开体独立区域」契约，避免旧版在手机上 summary 强制换行碎裂的问题。', `
      <div class="sp-sec-t">标准卡片解剖（示意一张运行中的 Shell 卡）</div>
      <div class="c-card">
        <div class="c-card-head">
          <div class="c-card-main"><span class="c-ic-box" data-tone="term">${icon('terminal', 17)}</span><span class="c-card-titles"><span class="c-card-title">① 主标题（13.5px 粗体，单行省略）</span><span class="c-card-sub">② 次级元信息（等宽 11.5px：路径或命令，独立成行不抢主标题宽度）</span></span></div>
          <span class="c-pill" data-tone="accent">③ 状态胶囊</span>
          <div class="c-card-actions"><span class="c-btn sm">④ 全屏钮</span><span class="c-icon-btn">⑤ ›</span></div>
        </div>
        <div class="c-card-body"><div style="padding:12px 14px;color:var(--fg-2);font-size:12.5px">⑥ 展开体：与卡头以 1px 分隔线区分，内部放终端窗 / diff 区 / 代码区 / 选项面板。</div></div>
      </div>
      <div class="sp-sec-t">四种卡片状态实样（展开预览）</div>
      <div style="display:flex;flex-direction:column;gap:14px">
        <div class="c-card"><div class="c-card-head"><div class="c-card-main"><span class="c-ic-box" data-tone="term">${icon('terminal', 17)}</span><span class="c-card-titles"><span class="c-card-title">状态 A · 默认完成态</span><span class="c-card-sub">已完成 · 3.8s · 干净白卡（深灰暗卡）+ 细边</span></span></div><span class="c-pill" data-tone="ok">已完成</span></div></div>
        <div class="c-card"><div class="c-card-head"><div class="c-card-main"><span class="c-ic-box" data-tone="term">${icon('terminal', 17)}</span><span class="c-card-titles"><span class="c-card-title">状态 B · 运行中 pending</span><span class="c-card-sub">状态胶囊为 accent 蓝 + 内容区底部带 spinner 行</span></span></div><span class="c-pill" data-tone="accent"><span class="spin" style="width:10px;height:10px"></span> 运行中</span></div></div>
        <div class="c-card" style="border-color:var(--err)"><div class="c-card-head"><div class="c-card-main"><span class="c-ic-box" data-tone="warn">${icon('info', 17)}</span><span class="c-card-titles"><span class="c-card-title">状态 C · 失败错误态</span><span class="c-card-sub">卡片边框与状态徽标变红（--err），默认展开错误信息</span></span></div><span class="c-pill" data-tone="err">失败</span></div><div class="c-card-body" style="padding:12px 14px"><div class="c-err-box">Error: 命令退出码 1，进程异常终止</div></div></div>
        <div class="c-card" style="border-color:var(--accent-line);box-shadow:0 0 0 3px var(--accent-soft)"><div class="c-card-head"><div class="c-card-main"><span class="c-ic-box">${icon('check', 17)}</span><span class="c-card-titles"><span class="c-card-title">状态 D · 选中 / 定位高亮态</span><span class="c-card-sub">accent 细边 + 外圈 3px accent-soft 光圈（用于从 Task 卡定位或深链跳转）</span></span></div><span class="c-pill" data-tone="accent">当前定位</span></div></div>
      </div>
    `, theme);
  }

  // ---------------- 画廊控制器 ----------------
  const params = new URLSearchParams(location.search);
  if (params.get('bare') === '1') document.body.classList.add('cc-bare');

  function findEntry(key) {
    for (const g of CATALOG) {
      const it = g.items.find((x) => x.key === key);
      if (it) return {group: g.group, item: it};
    }
    return null;
  }

  function makeCcState(item) {
    return {
      service: item.service || 'running',
      port: (item.presetConsole && item.presetConsole.port) || '3590',
      remoteUrl: (item.presetConsole && item.presetConsole.remoteUrl) || '',
      showTip: false, showRemoteTip: false, showQr: true, cardOpen: true,
      toast: item.presetConsole && item.presetConsole.demoValidate ? '' : '',
      portErr: item.presetConsole && item.presetConsole.demoValidate ? '端口范围需为 1024–65535（当前输入 70000 超出上限）' : '',
      remoteErr: item.presetConsole && item.presetConsole.demoValidate ? '公网远程控制链接需为 http:// 或 https:// 开头的地址（≤500 字符）' : ''
    };
  }

  const g = {
    key: params.get('item') || 'home',
    theme: params.get('theme') === 'dark' ? 'dark' : 'light',
    deviceOverride: params.get('device') || '',
    viewMode: 'single',
    search: '',
    ccSt: null
  };
  if (!findEntry(g.key) && g.key !== 'home') g.key = 'home';
  {
    const found = findEntry(g.key);
    if (found && found.item.type === 'console') g.ccSt = makeCcState(found.item);
  }

  const shellEl = document.getElementById('ccRoot');
  shellEl.innerHTML = `<div class="cc-shell">
    <aside class="cc-side" id="ccSide">
      <div class="cc-side-head">
        <div class="cc-side-title">方案 C · 全页面设计全集</div>
        <div class="cc-side-sub">通透浮岛 Soft Bento · 覆盖页面、弹层、状态、工具卡与 Token 规范</div>
      </div>
      <div class="cc-side-search"><input type="text" id="ccSearch" placeholder="搜索页面或状态…（如 409 / 左滑 / 队列）" autocomplete="off"></div>
      <nav class="cc-nav" id="ccNav"></nav>
    </aside>
    <section class="cc-main">
      <header class="cc-topbar" id="ccTopbar"></header>
      <div class="cc-subbar" id="ccSubbar"></div>
      <div class="cc-canvas" id="ccCanvas"></div>
    </section>
  </div>`;

  function renderNav() {
    const q = g.search.trim().toLowerCase();
    let html = `<button type="button" class="cc-nav-item ${g.key === 'home' ? 'on' : ''}" data-nav="home"><span class="cc-nav-idx">★</span><span>全集导览首页（全景地图）</span></button>`;
    let shownIdx = 0;
    CATALOG.forEach((grp, gi) => {
      const items = grp.items.filter((it) => !q || it.title.toLowerCase().includes(q) || it.desc.toLowerCase().includes(q) || it.key.toLowerCase().includes(q));
      if (!items.length) return;
      html += `<div class="cc-nav-group"><div class="cc-nav-g-title"><span>${gi + 1}. ${esc(grp.group)}</span><span>${items.length}</span></div>`;
      items.forEach((it) => {
        const idx = grp.items.indexOf(it) + 1;
        html += `<button type="button" class="cc-nav-item ${g.key === it.key ? 'on' : ''}" data-nav="${esc(it.key)}"><span class="cc-nav-idx">${gi + 1}.${idx}</span><span>${esc(it.title)}</span></button>`;
      });
      html += '</div>';
    });
    if (!html.includes('cc-nav-group')) html += `<div style="padding:20px;text-align:center;color:#8A94A8;font-size:12px">没有匹配的页面或状态</div>`;
    document.getElementById('ccNav').innerHTML = html;
  }

  function renderTopAndSub(entry) {
    const tb = document.getElementById('ccTopbar');
    const sb = document.getElementById('ccSubbar');
    const canvas = document.getElementById('ccCanvas');
    canvas.classList.toggle('dark-stage', g.theme === 'dark');
    if (!entry) {
      tb.innerHTML = `<div class="cc-tb-row">
        <div><div class="cc-tb-title">方案 C · 全页面设计全集导览</div><div class="cc-tb-desc">基于你已选定的「通透浮岛」风格，把远程控制端与控制台入口的所有页面、弹窗、菜单、工具卡、异常/空态和 Token 规范全部画齐。点击左侧目录或下方模块卡片进入任意一页，均可直接点击交互。</div></div>
        <div class="cc-ctrls">
          <span class="cc-seg"><button type="button" data-gt="light" class="${g.theme === 'light' ? 'on' : ''}">明亮</button><button type="button" data-gt="dark" class="${g.theme === 'dark' ? 'on' : ''}">暗黑</button></span>
        </div>
      </div>`;
      sb.className = 'cc-subbar';
      sb.innerHTML = '';
      return;
    }
    const {group, item} = entry;
    const dev = g.deviceOverride || item.device || 'desktop';
    const tiles = TILE_SETS[item.key];
    tb.innerHTML = `<div class="cc-tb-row">
      <div style="flex:1;min-width:260px">
        <div class="cc-tb-title"><span>${esc(item.title)}</span><span class="cc-cat-tag">${esc(group)}</span></div>
        <div class="cc-tb-desc">${esc(item.desc)}</div>
      </div>
      <div class="cc-ctrls">
        <span class="cc-seg"><button type="button" data-gt="light" class="${g.theme === 'light' ? 'on' : ''}">明亮</button><button type="button" data-gt="dark" class="${g.theme === 'dark' ? 'on' : ''}">暗黑</button></span>
        ${item.type === 'app' || item.type === 'console' ? `<span class="cc-seg"><button type="button" data-gd="desktop" class="${dev === 'desktop' ? 'on' : ''}">${item.type === 'console' ? '宽屏桌面' : '桌面'}</button><button type="button" data-gd="mobile" class="${dev === 'mobile' ? 'on' : ''}">${item.type === 'console' ? '窄屏手机宽' : '手机 390'}</button></span>` : ''}
        <button type="button" class="cc-btn" data-ccg="bare" title="隐藏左侧目录，在新窗口单独查看这一页">单独打开 ↗</button>
        <button type="button" class="cc-btn" data-ccg="menu" style="display:none" id="ccMenuBtn">目录</button>
      </div>
    </div>`;

    let subHtml = `<button type="button" class="cc-btn" data-ccg="reset">重置当前状态</button>`;
    if (tiles) {
      subHtml += `<span class="cc-seg" style="margin-left:8px"><button type="button" data-ccg="view-single" class="${g.viewMode === 'single' ? 'on' : ''}">单页查看</button><button type="button" data-ccg="view-tiles" class="${g.viewMode === 'tiles' ? 'on' : ''}">变体平铺对比（${tiles.length} 屏）</button></span>`;
    }
    if (item.key === 'console-card-off') {
      subHtml += `<span class="cc-sub-label" style="margin-left:10px">模拟服务状态：</span>` + EXTRA_CHIPS['console-card-off'].map((c) => `<button type="button" class="cc-btn ${g.ccSt && g.ccSt.service === c.key ? 'on' : ''}" data-ccg-svc="${c.key}">${esc(c.label)}</button>`).join('');
    }
    if (item.key === 'comp-usage-open') {
      const inst = window.__ccInstances && window.__ccInstances[0];
      const curCtx = inst && inst.s.params.context === '200K';
      subHtml += `<button type="button" class="cc-btn" data-ccg="usage-warn" style="margin-left:10px">${curCtx ? '恢复 1M 窗口（16.8%）' : '模拟 200K 窗口（84% 琥珀预警）'}</button>`;
    }
    sb.className = 'cc-subbar show';
    sb.innerHTML = subHtml;
    // 移动端显示目录按钮
    if (window.innerWidth <= 860) document.getElementById('ccMenuBtn').style.display = '';
  }

  function guideHtml() {
    return `<div class="sp-wrap" style="background:#EEF1F7;min-height:100%"><div class="sp-inner">
      <h1 class="sp-h1" style="color:#172033">方案 C「通透浮岛」· 全页面设计全集</h1>
      <p class="sp-lead" style="color:#4B566C">共 9 大模块、58 个独立页面与状态条目（另含一键变体平铺对比）。所有页面均已统一落实你确认的规则：无字母方块 Logo、上下文圆环在输入框旁且 44×44 等大、输入框内嵌透明全屏钮、输入框零滚动条、停止红底白方块。点击任意条目即可进入可交互预览。</p>
      <div class="sp-grid" style="grid-template-columns:repeat(auto-fill,minmax(310px,1fr))">
        ${CATALOG.map((grp, gi) => `<div class="sp-card" style="background:#fff">
          <div style="font-size:14px;font-weight:800;color:#172033;margin-bottom:4px">${gi + 1}. ${esc(grp.group)}</div>
          <div style="font-size:11.5px;color:#7A869C;margin-bottom:10px">包含 ${grp.items.length} 个条目 · 支持明暗 / 桌面手机切换</div>
          <div style="display:flex;flex-direction:column;gap:4px">
            ${grp.items.map((it) => `<button type="button" data-go="${esc(it.key)}" style="text-align:left;border:0;background:#F5F7FB;border-radius:8px;padding:7px 10px;font-size:12px;color:#2A354B;cursor:pointer;font-weight:500">${esc(it.title)}</button>`).join('')}
          </div>
        </div>`).join('')}
      </div>
    </div></div>`;
  }

  function mountStage() {
    destroyInstances();
    window.__ccInstances = [];
    const canvas = document.getElementById('ccCanvas');
    const entry = findEntry(g.key);

    if (!entry) {
      canvas.innerHTML = guideHtml();
      return;
    }
    const {item} = entry;

    if (item.type === 'app') {
      const tiles = TILE_SETS[item.key];
      if (g.viewMode === 'tiles' && tiles) {
        canvas.innerHTML = `<div class="cc-tile-grid">${tiles.map((t) => phoneShellHtml(t.label)).join('')}</div>`;
        canvas.querySelectorAll('.app-viewport').forEach((vp, i) => {
          const t = tiles[i];
          const inst = createInstance(vp, {theme: g.theme, device: t.device || 'mobile', scene: 'running'}, CFG);
          applySceneTo(inst.s, 'running');
          inst.s.theme = g.theme;
          t.preset(inst);
          renderInstance(inst, {keepScroll: false});
          window.__ccInstances.push(inst);
        });
        return;
      }

      const dev = g.deviceOverride || item.device || 'mobile';
      if (dev === 'mobile') canvas.innerHTML = phoneShellHtml('手机端视口（可直接点击交互）');
      else canvas.innerHTML = `<div class="cc-desk-frame"><div class="app-viewport"></div></div>`;
      const vp = canvas.querySelector('.app-viewport');
      const inst = createInstance(vp, {theme: g.theme, device: dev, scene: item.scene || 'running'}, CFG);
      applySceneTo(inst.s, item.scene || 'running');
      inst.s.theme = g.theme;
      if (item.preset) item.preset(inst);
      renderInstance(inst, {keepScroll: false});
      window.__ccInstances = [inst];
      return;
    }

    const narrow = item.type === 'console' && (g.deviceOverride || item.device || 'desktop') === 'mobile';
    canvas.innerHTML = `<div class="cc-desk-frame" data-cc-doc-wrap style="${narrow ? 'max-width:430px;height:calc(100dvh - 150px)' : ''}"></div>`;
    const box = canvas.querySelector('[data-cc-doc-wrap]');
    box.innerHTML = item.type === 'console' ? renderConsoleHtml(item, g.theme, g.ccSt) : renderSpecHtml(item.key, g.theme);
  }

  function refreshAll() {
    renderNav();
    renderTopAndSub(findEntry(g.key));
    mountStage();
  }

  function goKey(key) {
    g.key = key;
    g.viewMode = 'single';
    g.deviceOverride = '';
    const found = findEntry(key);
    g.ccSt = found && found.item.type === 'console' ? makeCcState(found.item) : null;
    document.getElementById('ccSide').classList.remove('open');
    try { history.replaceState(null, '', `${location.pathname}?item=${encodeURIComponent(key)}&theme=${g.theme}`); } catch (_) { /* ignore */ }
    refreshAll();
    document.getElementById('ccCanvas').scrollTop = 0;
  }

  // 事件：一次性绑定在 shell 根节点上
  let svcTimer = null;
  shellEl.addEventListener('click', (e) => {
    const navBtn = e.target.closest('[data-nav]');
    if (navBtn) { goKey(navBtn.dataset.nav); return; }
    const goBtn = e.target.closest('[data-go]');
    if (goBtn) { goKey(goBtn.dataset.go); return; }

    const gt = e.target.closest('[data-gt]');
    if (gt) {
      g.theme = gt.dataset.gt;
      try { history.replaceState(null, '', `${location.pathname}?item=${encodeURIComponent(g.key)}&theme=${g.theme}`); } catch (_) { /* ignore */ }
      const entry = findEntry(g.key);
      if (entry && entry.item.type === 'app' && g.viewMode !== 'tiles') {
        renderTopAndSub(entry);
        document.getElementById('ccCanvas').classList.toggle('dark-stage', g.theme === 'dark');
        (window.__ccInstances || []).forEach((inst) => { inst.s.theme = g.theme; renderInstance(inst, {keepScroll: true}); });
      } else {
        refreshAll();
      }
      return;
    }
    const gd = e.target.closest('[data-gd]');
    if (gd) {
      g.deviceOverride = gd.dataset.gd;
      g.viewMode = 'single';
      renderTopAndSub(findEntry(g.key));
      mountStage();
      return;
    }
    const cg = e.target.closest('[data-ccg]');
    if (cg) {
      const act = cg.dataset.ccg;
      if (act === 'reset') {
        const f = findEntry(g.key);
        if (f && f.item.type === 'console') g.ccSt = makeCcState(f.item);
        refreshAll();
      } else if (act === 'view-single') {
        g.viewMode = 'single'; renderTopAndSub(findEntry(g.key)); mountStage();
      } else if (act === 'view-tiles') {
        g.viewMode = 'tiles'; renderTopAndSub(findEntry(g.key)); mountStage();
      } else if (act === 'menu') {
        document.getElementById('ccSide').classList.toggle('open');
      } else if (act === 'bare') {
        const url = `${location.pathname}?item=${encodeURIComponent(g.key)}&theme=${g.theme}&bare=1${g.deviceOverride ? `&device=${g.deviceOverride}` : ''}`;
        window.open(url, '_blank', 'noopener');
      } else if (act === 'usage-warn') {
        const inst = (window.__ccInstances || [])[0];
        if (inst) {
          inst.s.params.context = inst.s.params.context === '200K' ? '1M' : '200K';
          renderInstance(inst, {keepScroll: true});
          renderTopAndSub(findEntry(g.key));
        }
      }
      return;
    }

    const svc = e.target.closest('[data-ccg-svc]');
    if (svc) {
      if (!g.ccSt) return;
      g.ccSt.service = svc.dataset.ccgSvc;
      g.ccSt.toast = '';
      renderTopAndSub(findEntry(g.key));
      mountStage();
      return;
    }

    // 控制台配置卡模拟交互
    const cb = e.target.closest('[data-cc]');
    if (cb && g.ccSt) {
      const act = cb.dataset.cc;
      const entry = findEntry(g.key);
      const redraw = () => {
        const box = document.querySelector('[data-cc-doc-wrap]');
        if (box && entry) box.innerHTML = renderConsoleHtml(entry.item, g.theme, g.ccSt);
      };
      if (act === 'tip') {
        g.ccSt.showTip = !g.ccSt.showTip;
        const tipBox = document.querySelector('[data-cc-tipbox]');
        if (tipBox) tipBox.style.display = g.ccSt.showTip ? 'block' : 'none';
      } else if (act === 'remote-tip') {
        g.ccSt.showRemoteTip = !g.ccSt.showRemoteTip;
        const tipBox = document.querySelector('[data-cc-rtipbox]');
        if (tipBox) tipBox.style.display = g.ccSt.showRemoteTip ? 'block' : 'none';
      } else if (act === 'toggle-card') {
        g.ccSt.cardOpen = !g.ccSt.cardOpen; redraw();
      } else if (act === 'qr-toggle') {
        g.ccSt.showQr = !g.ccSt.showQr; redraw();
      } else if (act === 'copy') {
        const u = cb.dataset.url || '';
        try { navigator.clipboard && navigator.clipboard.writeText(u); } catch (_) { /* ignore */ }
        g.ccSt.toast = `已复制地址：${u}`; redraw();
      } else if (act === 'save') {
        const p = Number(g.ccSt.port);
        g.ccSt.portErr = (!Number.isFinite(p) || p < 1024 || p > 65535 || !Number.isInteger(p)) ? `端口范围需为 1024–65535（当前：${g.ccSt.port || '空'}）` : '';
        const r = (g.ccSt.remoteUrl || '').trim();
        g.ccSt.remoteErr = r && !/^https?:\/\//i.test(r) ? '公网远程控制链接需为 http:// 或 https:// 开头的地址（≤500 字符）' : (r.length > 500 ? '公网远程控制链接需为 http:// 或 https:// 开头的地址（≤500 字符）' : '');
        if (g.ccSt.portErr || g.ccSt.remoteErr) {
          g.ccSt.toast = ''; redraw();
        } else {
          g.ccSt.toast = g.ccSt.port !== String(p) ? '设置已保存' : '设置已保存（公网链接即时生效；若修改了端口，需重启远程控制服务才会在新端口监听）';
          if (g.ccSt.port !== String(p)) g.ccSt.toast = `设置已保存：端口已改为 ${p}（需重启服务后在新端口监听）`;
          redraw();
        }
      } else if (act === 'start' || act === 'restart') {
        clearTimeout(svcTimer);
        g.ccSt.service = 'starting'; g.ccSt.toast = '';
        redraw();
        svcTimer = setTimeout(() => { g.ccSt.service = 'running'; g.ccSt.toast = '远程控制服务已启动（由桥接后台托管）'; redraw(); }, 1200);
      } else if (act === 'stop') {
        clearTimeout(svcTimer);
        g.ccSt.service = 'stopping'; g.ccSt.toast = '';
        redraw();
        svcTimer = setTimeout(() => { g.ccSt.service = 'off'; g.ccSt.toast = '远程控制服务已停止'; redraw(); }, 900);
      } else if (act === 'refresh') {
        g.ccSt.toast = '已刷新服务运行状态'; redraw();
      } else if (act === 'open-remote') {
        const target = (g.ccSt.remoteUrl || '').trim() || `http://127.0.0.1:${Number(g.ccSt.port) || 3590}/`;
        g.ccSt.toast = `正在拉起服务并准备打开：${target}（原型演示，不实际跳转）`; redraw();
      }
    }
  });

  shellEl.addEventListener('input', (e) => {
    if (e.target.id === 'ccSearch') {
      g.search = e.target.value;
      renderNav();
      return;
    }
    if (e.target.hasAttribute('data-cc-port') && g.ccSt) {
      g.ccSt.port = e.target.value;
      g.ccSt.portErr = '';
      const pe = document.querySelector('[data-cc-perr]');
      if (pe) pe.style.display = 'none';
    } else if (e.target.hasAttribute('data-cc-remote') && g.ccSt) {
      g.ccSt.remoteUrl = e.target.value;
      g.ccSt.remoteErr = '';
      const re = document.querySelector('[data-cc-rerr]');
      if (re) re.style.display = 'none';
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const side = document.getElementById('ccSide');
      if (side && side.classList.contains('open')) side.classList.remove('open');
    }
  });

  refreshAll();
  window.__ccGallery = {state: g, catalog: CATALOG, goKey, findEntry, mountStage, renderTopAndSub};
}
