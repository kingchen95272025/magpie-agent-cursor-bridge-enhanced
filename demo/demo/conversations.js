// ---------------------------------------------------------------------------
// 远程控制 · 在线演示 —— 会话时间线（trace）与实时交互数据
// ---------------------------------------------------------------------------
// 构造规则参考 control/execution.js 的真实输出结构（steps 只有 user / round 两种 kind，
// call 的 name 决定工具卡渲染器）。数据全部虚构，用于展示所有卡片类型与业务场景。
// ---------------------------------------------------------------------------
(function () {
  'use strict';

  const D = window.__DEMO__;
  const W = D.WORKSPACES;
  const NOW = D.NOW;
  const ago = D.helpers.ago;
  const agoH = D.helpers.agoH;

  const emptyText = () => ({text: '', truncated: false, length: 0});
  const tf = (text) => {
    const value = String(text ?? '');
    return {text: value, truncated: false, length: value.length};
  };

  const MODEL_SONNET = {model: 'Claude Sonnet 5.6', modelId: 'claude-sonnet-5-6'};
  const MODEL_OPUS = {model: 'Claude Opus 5.6', modelId: 'claude-opus-5-6'};
  const MODEL_GEMINI = {model: 'Gemini 3 Pro', modelId: 'gemini-3-pro'};

  let hashSeed = 0;
  function hash16() {
    hashSeed += 1;
    return ('0000000000000000' + (hashSeed * 2654435761).toString(16)).slice(-16);
  }

  // ---- 字段与预览模板 ------------------------------------------------------
  function baseFields(overrides) {
    return Object.assign({
      path: '',
      contents: emptyText(),
      oldString: emptyText(),
      newString: emptyText(),
      command: emptyText(),
      description: '',
      prompt: emptyText(),
      pattern: '',
      globPattern: '',
      targetDirectory: '',
      url: '',
      searchTerm: '',
      query: '',
      offset: null,
      limit: null,
      replaceAll: false,
      merge: false,
      questionsRaw: '',
      todosRaw: '',
      sql: emptyText(),
      currentStep: '',
      completedSubtitle: '',
      finalSummary: emptyText(),
      title: '',
      timezone: '',
      database: '',
      table: '',
      contentsLines: 0
    }, overrides || {});
  }

  function basePreview(overrides) {
    return Object.assign({
      commandHead: '',
      queryHead: '',
      sqlHead: '',
      firstQuestion: '',
      resultLines: 0,
      resultHead: '',
      resultCancelled: false,
      todos: {total: 0, completed: 0, active: 0, waiting: 0},
      targetScope: '',
      datetimeStamp: '',
      finalSummaryLength: 0,
      finalSummaryTruncated: false
    }, overrides || {});
  }

  function buildFieldMeta(fields) {
    const meta = {};
    const names = ['path', 'contents', 'oldString', 'newString', 'command', 'description', 'prompt',
      'pattern', 'globPattern', 'targetDirectory', 'url', 'searchTerm', 'query', 'questionsRaw',
      'todosRaw', 'sql', 'currentStep', 'completedSubtitle', 'finalSummary', 'title', 'timezone',
      'database', 'table'];
    for (const name of names) {
      const value = fields[name];
      if (typeof value === 'string') {
        meta[name] = {length: value.length, truncated: false, deferred: false};
      } else if (value && typeof value === 'object') {
        meta[name] = {length: value.length || 0, truncated: false, deferred: false};
      }
    }
    return meta;
  }

  function mkCall(roundId, index, opts) {
    const resultText = opts.resultText || '';
    const fields = baseFields(opts.fields);
    return {
      index,
      id: opts.id || ('call-' + roundId + '-' + index),
      name: opts.name,
      summary: opts.summary || '',
      status: opts.status || (opts.resultIsError ? 'error' : 'completed'),
      completedAt: opts.completedAt ?? null,
      durationMs: opts.durationMs ?? 900,
      args: {text: opts.argsText || '', length: (opts.argsText || '').length, truncated: false, deferred: false},
      result: {text: resultText, length: resultText.length, truncated: false, isError: !!opts.resultIsError, deferred: false},
      fields,
      fieldMeta: buildFieldMeta(fields),
      preview: basePreview(opts.preview),
      change: opts.change || null,
      subagent: opts.subagent || null,
      detailKey: 'call:' + encodeURIComponent(roundId) + ':' + index,
      detailHash: hash16()
    };
  }

  function mkRound(id, index, opts) {
    const runId = opts.runId || id.split(':')[0];
    const thinkingText = opts.thinking || '';
    const textText = opts.text || '';
    const model = opts.model || MODEL_SONNET;
    const llm = opts.llm === null ? null : Object.assign({
      callId: 'llm-' + id,
      model: model.model,
      modelId: model.modelId,
      status: opts.status === 'pending' ? 'running' : 'completed',
      durationMs: 4200,
      ttftMs: 480,
      inputTokens: 12000,
      outputTokens: 800,
      cacheReadTokens: 9000,
      reasoningTokens: 120,
      finishReason: 'stop',
      error: ''
    }, opts.llm || {});
    return {
      kind: 'round',
      id,
      runId,
      turnId: opts.turnId || '',
      index,
      at: opts.at,
      updatedAt: opts.updatedAt ?? (opts.at + (opts.elapsedMs || 8000)),
      status: opts.status || 'completed',
      modelCallId: llm ? llm.callId : '',
      llm,
      thinking: thinkingText ? tf(thinkingText) : (opts.thinkingDeferred ? {text: '', truncated: false, length: opts.thinkingDeferred, deferred: true} : emptyText()),
      text: textText ? tf(textText) : emptyText(),
      calls: opts.calls || [],
      detailKey: 'round:' + encodeURIComponent(id),
      detailHash: hash16()
    };
  }

  function mkUser(id, at, text, opts) {
    return {
      kind: 'user',
      id,
      at,
      turnId: (opts && opts.turnId) || '',
      userMessageId: (opts && opts.userMessageId) || '',
      text: tf(text),
      checkpointIndex: (opts && opts.checkpointIndex) || 1,
      ...(opts && opts.images ? {images: opts.images} : {})
    };
  }

  function mkConversation(props) {
    return Object.assign({
      id: '',
      title: '',
      workspace: '',
      subagent: false,
      activeRunId: null,
      status: 'completed',
      updatedAt: NOW,
      lastActivityAt: NOW,
      startedAt: NOW,
      durationMs: 0,
      completedDurationMs: 0,
      runningSince: null,
      contextTokens: 0,
      contextWindowTokens: 200000,
      reasoningEffort: 'high',
      reasoningEfforts: ['high'],
      fast: false,
      rounds: 0,
      models: [],
      usage: {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0},
      runs: []
    }, props);
  }

  function windowFor(steps, extra) {
    const rounds = steps.filter((step) => step.kind === 'round').length;
    return Object.assign({
      hasMore: false,
      oldestCursor: null,
      loadedSteps: steps.length,
      totalSteps: steps.length,
      totalRounds: rounds,
      minRounds: 24,
      maxSteps: 240,
      cursorMissed: false
    }, extra || {});
  }

  function register(id, data) {
    D.conversations[id] = Object.assign({
      revision: 'rev-' + id + '-1',
      liveState: {interactions: [], queue: {turns: [], queueRevision: 0}},
      trace: {
        navigation: {mode: 'main', currentId: id, parent: null, subagents: []},
        live: {state: 'idle'},
        steps: [],
        window: null
      }
    }, data);
    if (!D.conversations[id].trace.window) {
      D.conversations[id].trace.window = windowFor(D.conversations[id].trace.steps);
    }
    if (!D.conversations[id].trace.navigation) {
      D.conversations[id].trace.navigation = {mode: 'main', currentId: id, parent: null, subagents: []};
    }
    if (!D.conversations[id].trace.live) {
      D.conversations[id].trace.live = {state: 'idle'};
    }
    return D.conversations[id];
  }

  // 源码文本（从 data.js 的演示工作区文件拿）
  const NE = W.nebula;
  const F = D.files;
  const orderTableBefore = F[NE]['src/pages/orders/OrderTable.tsx'];
  const orderTableAfter = [
    "import {useEffect, useMemo, useRef, useState} from 'react';",
    "import {useQuery} from '@tanstack/react-query';",
    "import {useVirtualizer} from '@tanstack/react-virtual';",
    "import {fetchOrders} from '../../api/orders';",
    "import {formatAmount} from '../../utils/format';",
    '',
    'export interface OrderTableProps {',
    '  status?: string;',
    '  keyword?: string;',
    '  pageSize?: number;',
    '}',
    '',
    'export function OrderTable({status, keyword, pageSize = 20}: OrderTableProps) {',
    '  const [page, setPage] = useState(1);',
    '  const [debouncedKeyword, setDebouncedKeyword] = useState(keyword ?? "");',
    '',
    '  // 筛选输入 300ms 防抖，避免每次按键都触发全量请求',
    '  useEffect(() => {',
    '    const timer = setTimeout(() => setDebouncedKeyword(keyword ?? ""), 300);',
    '    return () => clearTimeout(timer);',
    '  }, [keyword]);',
    '',
    '  const query = useQuery({',
    "    queryKey: ['orders', status, debouncedKeyword, page, pageSize],",
    '    queryFn: () => fetchOrders({status, keyword: debouncedKeyword, page, pageSize}),',
    '    keepPreviousData: true',
    '  });',
    '',
    '  const rows = useMemo(() => query.data?.list ?? [], [query.data]);',
    '',
    '  // 大列表启用虚拟滚动，只渲染可视区域的行',
    '  const scrollRef = useRef<HTMLDivElement>(null);',
    '  const virtualizer = useVirtualizer({',
    '    count: rows.length,',
    '    getScrollElement: () => scrollRef.current,',
    '    estimateSize: () => 44,',
    '    overscan: 6',
    '  });',
    '',
    '  if (query.isLoading) return <div className="order-table-loading">加载中…</div>;',
    '  if (query.isError) return <div className="order-table-error">订单加载失败</div>;',
    '',
    '  return (',
    '    <div className="order-table" ref={scrollRef}>',
    '      <table>',
    '        <thead>',
    '          <tr>',
    '            <th>订单号</th>',
    '            <th>买家</th>',
    '            <th>金额</th>',
    '            <th>状态</th>',
    '            <th>创建时间</th>',
    '          </tr>',
    '        </thead>',
    '      </table>',
    '      <div style={{height: virtualizer.getTotalSize(), position: "relative"}}>',
    '        {virtualizer.getVirtualItems().map((item) => {',
    '          const row = rows[item.index];',
    '          return (',
    '            <tr key={row.id} style={{transform: `translateY(${item.start}px)`, position: "absolute"}}>',
    '              <td>{row.orderNo}</td>',
    '              <td>{row.buyerName}</td>',
    '              <td>{formatAmount(row.amountCents)}</td>',
    '              <td>{row.statusLabel}</td>',
    '              <td>{row.createdAt}</td>',
    '            </tr>',
    '          );',
    '        })}',
    '      </div>',
    '      <div className="order-pager">',
    '        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>',
    '        <span>第 {page} 页</span>',
    '        <button onClick={() => setPage(page + 1)}>下一页</button>',
    '      </div>',
    '    </div>',
    '  );',
    '}',
    ''
  ].join('\n');

  const orderTestContent = [
    "import {render, screen} from '@testing-library/react';",
    "import {QueryClient, QueryClientProvider} from '@tanstack/react-query';",
    "import {describe, expect, it, vi} from 'vitest';",
    "import {OrderTable} from './OrderTable';",
    "import * as api from '../../api/orders';",
    '',
    "vi.mock('../../api/orders', () => ({fetchOrders: vi.fn()}));",
    '',
    'function renderTable() {',
    '  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});',
    '  return render(',
    '    <QueryClientProvider client={client}>',
    '      <OrderTable status="paid" keyword="星云" />',
    '    </QueryClientProvider>',
    '  );',
    '}',
    '',
    "describe('OrderTable', () => {",
    "  it('渲染表头与首行订单', async () => {",
    '    vi.mocked(api.fetchOrders).mockResolvedValue({',
    "      list: [{id: '1', orderNo: 'SO202612300001', buyerName: '演示买家', amountCents: 29900, statusLabel: '已支付', createdAt: '2026-12-30 09:12'}],",
    '      total: 1, page: 1, pageSize: 20',
    '    });',
    '    renderTable();',
    "    expect(await screen.findByText('SO202612300001')).toBeTruthy();",
    "    expect(screen.getByText('299.00')).toBeTruthy();",
    '  });',
    '',
    "  it('筛选输入经过防抖后才发起请求', async () => {",
    '    vi.useFakeTimers();',
    '    vi.mocked(api.fetchOrders).mockResolvedValue({list: [], total: 0, page: 1, pageSize: 20});',
    '    renderTable();',
    '    vi.advanceTimersByTime(350);',
    '    expect(api.fetchOrders).toHaveBeenCalled();',
    '    vi.useRealTimers();',
    '  });',
    '});',
    ''
  ].join('\n');

  const todoItems = [
    {content: '定位订单列表卡顿原因', status: 'completed'},
    {content: '筛选输入加入 300ms 防抖', status: 'completed'},
    {content: '为订单表格启用虚拟滚动', status: 'in_progress'},
    {content: '补齐单元测试并运行', status: 'pending'}
  ];

  // =========================================================================
  // 1) demo-nebula-running —— 订单列表分页查询优化（运行中，主展示会话）
  // =========================================================================
  (function buildRunning() {
    const id = 'demo-nebula-running';
    const startedAt = ago(1);
    const steps = [
      mkUser(`runtime:cursor:user:11111111-1111-4111-8111-111111111111:7a8b9c0d`, startedAt,
        '订单列表在 500 条以上翻页很卡，帮我定位原因并优化，顺便把单元测试补齐。',
        {turnId: 'turn-nebula-1', userMessageId: '11111111-1111-4111-8111-111111111111', checkpointIndex: 1}),

      mkRound('run-nebula-1:0', 0, {
        at: startedAt + 1500, turnId: 'turn-nebula-1', elapsedMs: 7200,
        thinking: '让我先看看订单列表页的实现和数据请求逻辑。\n\n先确认三点：\n1. 筛选条件变化时是否会立即重新请求（有没有防抖）\n2. 表格一次渲染多少行（有没有虚拟滚动）\n3. 接口分页参数怎么传\n\n先读 OrderTable.tsx，再搜一下 fetchOrders 的引用。',
        text: '先看一下订单列表页的实现和接口封装。',
        llm: {durationMs: 6200, ttftMs: 480, inputTokens: 12400, outputTokens: 980, cacheReadTokens: 9200, reasoningTokens: 260},
        calls: [
          mkCall('run-nebula-1:0', 0, {
            id: 'call-read-1', name: 'Read', summary: 'src/pages/orders/OrderTable.tsx',
            durationMs: 240,
            fields: {path: 'src/pages/orders/OrderTable.tsx', offset: 1, limit: 120},
            resultText: orderTableBefore,
            preview: {resultLines: orderTableBefore.split('\n').length}
          }),
          mkCall('run-nebula-1:0', 1, {
            id: 'call-grep-1', name: 'Grep', summary: 'Grep “useOrders|fetchOrders”',
            durationMs: 180,
            fields: {pattern: 'useOrders|fetchOrders', path: 'src'},
            argsText: JSON.stringify({pattern: 'useOrders|fetchOrders', path: 'src'}),
            resultText: 'src/pages/orders/OrderTable.tsx:3: import {fetchOrders} from \'../../api/orders\';\nsrc/pages/orders/OrderTable.tsx:19: queryFn: () => fetchOrders({status, keyword, page, pageSize}),\nsrc/api/orders.ts:18: export async function fetchOrders(query: OrderQuery): Promise<OrderPage> {',
            preview: {resultLines: 3}
          })
        ]
      }),

      mkRound('run-nebula-1:1', 1, {
        at: startedAt + 9000, turnId: 'turn-nebula-1', elapsedMs: 4200,
        thinking: '两个瓶颈很明确：\n\n1. 筛选输入每次变化都会立刻触发新的请求（queryKey 里直接是 keyword），500 条以上时列表抖动明显；\n2. 表格一次性渲染所有行，没有启用虚拟滚动。\n\n先建一个待办清单，再动手改 OrderTable.tsx。',
        llm: {durationMs: 3100, ttftMs: 360, inputTokens: 16800, outputTokens: 540, cacheReadTokens: 12400, reasoningTokens: 140},
        calls: [
          mkCall('run-nebula-1:1', 0, {
            id: 'call-todo-1', name: 'TodoWrite', summary: '待办清单（4 项）',
            durationMs: 90,
            fields: {todosRaw: JSON.stringify(todoItems), merge: false},
            argsText: JSON.stringify({merge: false, todos: todoItems}, null, 2),
            resultText: '已更新待办清单（4 项）',
            preview: {todos: {total: 4, completed: 1, active: 1, waiting: 2}}
          })
        ]
      }),

      mkRound('run-nebula-1:2', 2, {
        at: startedAt + 13500, turnId: 'turn-nebula-1', elapsedMs: 9000,
        thinking: '开始改 OrderTable.tsx：\n- 引入 useRef 与 @tanstack/react-virtual\n- 新增 debouncedKeyword 状态，300ms 防抖\n- 用 virtualizer 只渲染可视区域的行\n\n改完直接跑一遍订单模块的单元测试。',
        llm: {durationMs: 6800, ttftMs: 520, inputTokens: 21400, outputTokens: 1180, cacheReadTokens: 16800, reasoningTokens: 320},
        text: '两个瓶颈都定位到了：筛选变化立即重新请求，加上表格未启用虚拟滚动。已改为 300ms 防抖并接入虚拟列表，先跑一遍测试。',
        calls: [
          mkCall('run-nebula-1:2', 0, {
            id: 'call-edit-1', name: 'StrReplace', summary: 'src/pages/orders/OrderTable.tsx',
            durationMs: 620,
            fields: {
              path: 'src/pages/orders/OrderTable.tsx',
              oldString: tf("import {useMemo, useState} from 'react';\nimport {useQuery} from '@tanstack/react-query';"),
              newString: tf("import {useEffect, useMemo, useRef, useState} from 'react';\nimport {useQuery} from '@tanstack/react-query';\nimport {useVirtualizer} from '@tanstack/react-virtual';"),
              replaceAll: false
            },
            resultText: 'The file has been updated.',
            change: {
              kind: 'StrReplace', path: 'src/pages/orders/OrderTable.tsx',
              knownBefore: true, fullKnown: true, beforeTruncated: false, afterTruncated: false,
              added: 42, removed: 6, replaceAll: false,
              before: orderTableBefore, after: orderTableAfter,
              oldText: "import {useMemo, useState} from 'react';", newText: "import {useEffect, useMemo, useRef, useState} from 'react';"
            }
          }),
          mkCall('run-nebula-1:2', 1, {
            id: 'call-shell-1', name: 'Shell', summary: '运行订单列表单元测试',
            durationMs: 2600,
            fields: {command: tf('pnpm vitest run src/pages/orders --reporter=dot'), description: '运行订单列表单元测试'},
            resultText: ' RUN  v2.1.8 /demo/workspace/nebula-shop\n\n ✓ src/pages/orders/OrderTable.test.tsx (2 tests) 46ms\n\n Test Files  1 passed (1)\n      Tests  2 passed (2)\n   Duration  1.42s',
            preview: {commandHead: 'pnpm vitest run src/pages/orders --reporter=dot', resultLines: 8}
          })
        ]
      }),

      mkRound('run-nebula-1:3', 3, {
        at: startedAt + 22500, turnId: 'turn-nebula-1', elapsedMs: 8000,
        thinking: '测试通过。再把新增的单元测试写全：\n- 渲染表头与首行订单\n- 验证筛选防抖\n\n另外让子代理确认 @tanstack/react-virtual 与 React 18.3.1 的兼容性，以及固定行高的注意事项。',
        llm: {durationMs: 5400, ttftMs: 420, inputTokens: 24800, outputTokens: 1460, cacheReadTokens: 18600, reasoningTokens: 280},
        calls: [
          mkCall('run-nebula-1:3', 0, {
            id: 'call-write-1', name: 'Write', summary: 'src/pages/orders/OrderTable.test.tsx',
            durationMs: 380,
            fields: {
              path: 'src/pages/orders/OrderTable.test.tsx',
              contents: tf(orderTestContent),
              contentsLines: orderTestContent.split('\n').length
            },
            resultText: 'The file has been created.',
            change: {
              kind: 'Write', path: 'src/pages/orders/OrderTable.test.tsx',
              knownBefore: false, fullKnown: true, beforeTruncated: false, afterTruncated: false,
              added: orderTestContent.split('\n').length, removed: 0, replaceAll: false,
              before: null, after: orderTestContent, oldText: '', newText: orderTestContent
            }
          }),
          mkCall('run-nebula-1:3', 1, {
            id: 'call-task-1', name: 'Task', summary: '排查虚拟滚动库兼容性',
            durationMs: 4200,
            fields: {
              description: '排查虚拟滚动库兼容性',
              prompt: tf('确认 @tanstack/react-virtual 与当前 React 18.3.1 是否兼容，并给出在订单表格中使用的注意事项。')
            },
            resultText: 'Subagent ID: demo-nebula-sub-code\n结论：@tanstack/react-virtual@3.11 的 peer 依赖为 react >= 16.8，与 React 18.3.1 兼容；每行需固定高度（estimateSize），滚动容器需设置 overflow: auto。',
            subagent: {
              conversationId: 'demo-nebula-sub-code', title: '排查虚拟滚动库兼容性',
              running: false, status: 'completed', durationMs: 4200
            },
            preview: {resultLines: 2}
          })
        ]
      }),

      mkRound('run-nebula-1:4', 4, {
        at: startedAt + 30500, turnId: 'turn-nebula-1', status: 'pending', elapsedMs: 1200,
        thinkingDeferred: 540,
        llm: {callId: 'llm-nebula-5', status: 'running', durationMs: 0, ttftMs: 0, inputTokens: 31200, outputTokens: 0, cacheReadTokens: 24000, reasoningTokens: 0, finishReason: ''},
        calls: []
      })
    ];

    register(id, {
      projectKey: NE,
      trace: {
        conversation: mkConversation({
          id, title: '订单列表分页查询优化', workspace: NE,
          activeRunId: 'run-nebula-1', status: 'running',
          updatedAt: NOW, lastActivityAt: NOW, startedAt,
          durationMs: NOW - startedAt, completedDurationMs: 0, runningSince: startedAt,
          contextTokens: 48231, contextWindowTokens: 200000,
          reasoningEffort: 'high', reasoningEfforts: ['high'], fast: false,
          rounds: 5, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 96120, outputTokens: 5120, cacheReadTokens: 72000, reasoningTokens: 1500},
          runs: [{id: 'run-nebula-1', cursorRequestId: 'turn-nebula-1', status: 'running', createdAt: startedAt, updatedAt: NOW, failure: ''}]
        }),
        navigation: {
          mode: 'main', currentId: id, parent: null,
          subagents: [{
            conversationId: 'demo-nebula-sub-code', title: '排查虚拟滚动库兼容性',
            description: '排查虚拟滚动库兼容性', running: false, status: 'completed',
            taskCallId: 'call-task-1', updatedAt: startedAt + 27000
          }]
        },
        live: {state: 'model', model: 'Claude Sonnet 5.6', startedAt: NOW - 1500, callId: 'llm-nebula-5', runId: 'run-nebula-1'},
        steps,
        window: windowFor(steps)
      }
    });
  })();

  // =========================================================================
  // 2) demo-nebula-ask —— 支付回调超时排查（等待回答 AskQuestion）
  // =========================================================================
  (function buildAsk() {
    const id = 'demo-nebula-ask';
    const startedAt = ago(3);
    const questions = [
      {id: 'q1', prompt: '优先排查哪一侧？', allowMultiple: false, options: [
        {id: 'gateway', label: '支付网关侧'},
        {id: 'callback', label: '回调处理逻辑'},
        {id: 'db', label: '数据库锁与事务'}
      ]},
      {id: 'q2', prompt: '排查手段（可多选）', allowMultiple: true, options: [
        {id: 'log', label: '加调试日志'},
        {id: 'timeout', label: '调整超时参数'},
        {id: 'replay', label: '重放回调请求'}
      ]},
      {id: 'q3', prompt: '补充说明（选填）'}
    ];
    const steps = [
      mkUser('runtime:cursor:user:22222222-2222-4222-8222-222222222222:8b9c0d1e', startedAt,
        '支付回调偶尔 30 秒超时，帮我查一下是网关侧的问题还是我们处理逻辑的问题。',
        {turnId: 'turn-ask-1', userMessageId: '22222222-2222-4222-8222-222222222222', checkpointIndex: 1}),
      mkRound('run-ask-1:0', 0, {
        at: startedAt + 1600, turnId: 'turn-ask-1',
        thinking: '先看回调处理函数的实现，确认是否有明显的慢操作（比如同步查库、外部请求）。',
        text: '先读一下回调处理逻辑。',
        calls: [
          mkCall('run-ask-1:0', 0, {
            id: 'call-ask-read-1', name: 'Read', summary: 'src/api/payments/callback.ts',
            fields: {path: 'src/api/payments/callback.ts', offset: 1, limit: 60},
            resultText: F[NE]['src/api/payments/callback.ts'],
            preview: {resultLines: F[NE]['src/api/payments/callback.ts'].split('\n').length}
          })
        ]
      }),
      mkRound('run-ask-1:1', 1, {
        at: startedAt + 7000, turnId: 'turn-ask-1',
        thinking: '回调处理本身很快（只有验签 + 返回），那超时可能出现在外部依赖。看下日志里 30 秒超时的分布。',
        text: '回调处理本身没有慢操作，看一下超时日志的分布。',
        calls: [
          mkCall('run-ask-1:1', 0, {
            id: 'call-ask-shell-1', name: 'Shell', summary: '统计超时日志',
            fields: {command: tf('grep -c "callback timeout" logs/pay.log; tail -n 3 logs/pay.log'), description: '统计超时日志'},
            resultText: '17\n2026-12-30 10:02:11 [warn] callback timeout order=SO202612300091 elapsed=30021ms\n2026-12-30 10:02:14 [warn] callback timeout order=SO202612300107 elapsed=30018ms\n2026-12-30 10:02:19 [warn] callback timeout order=SO202612300122 elapsed=30024ms',
            preview: {commandHead: 'grep -c "callback timeout" logs/pay.log; tail -n 3 logs/pay.log', resultLines: 4}
          })
        ]
      }),
      mkRound('run-ask-1:2', 2, {
        at: startedAt + 13000, turnId: 'turn-ask-1', status: 'pending',
        thinking: '超时都集中在 10:00 之后，单看日志无法区分是网关侧还是我们这边。需要问一下你希望优先排查的方向，以及是否允许我加日志。',
        llm: {durationMs: 1900, ttftMs: 300, inputTokens: 15200, outputTokens: 640, cacheReadTokens: 9800},
        calls: [
          mkCall('run-ask-1:2', 0, {
            id: 'call-ask-1', name: 'AskQuestion', status: 'pending', summary: '排查方向确认',
            fields: {title: '排查方向确认', questionsRaw: JSON.stringify(questions)},
            argsText: JSON.stringify({questions}, null, 2),
            preview: {firstQuestion: '优先排查哪一侧？'}
          })
        ]
      })
    ];
    register(id, {
      projectKey: NE,
      trace: {
        conversation: mkConversation({
          id, title: '支付回调超时排查', workspace: NE,
          activeRunId: 'run-ask-1', status: 'running',
          updatedAt: NOW - 15000, lastActivityAt: NOW - 15000, startedAt,
          durationMs: NOW - startedAt, completedDurationMs: 0, runningSince: startedAt,
          contextTokens: 25400, contextWindowTokens: 200000,
          rounds: 3, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 28400, outputTokens: 1920, cacheReadTokens: 18600, reasoningTokens: 420},
          runs: [{id: 'run-ask-1', cursorRequestId: 'turn-ask-1', status: 'running', createdAt: startedAt, updatedAt: NOW - 15000, failure: ''}]
        }),
        live: {state: 'waiting', startedAt: NOW - 15000, runId: 'run-ask-1', roundId: 'run-ask-1:2'},
        steps,
        window: windowFor(steps)
      },
      liveState: {
        interactions: [{
          interactionId: 'turn-ask-1:ask:1',
          turnId: 'turn-ask-1',
          queryId: 1,
          toolCallId: 'call-ask-1',
          kind: 'ask_question',
          title: '排查方向确认',
          questions
        }],
        queue: {turns: [], queueRevision: 0}
      }
    });
  })();

  // =========================================================================
  // 3) demo-nebula-approval —— 批量导入脚本上线前检查（等待工具授权）
  // =========================================================================
  (function buildApproval() {
    const id = 'demo-nebula-approval';
    const startedAt = ago(6);
    const steps = [
      mkUser('runtime:cursor:user:33333333-3333-4333-8333-333333333333:9c0d1e2f', startedAt,
        '检查批量导入脚本，旧版 legacy-import.js 已经没用了，确认没问题的话删掉；顺便用新版脚本跑一次 dry-run。',
        {turnId: 'turn-approval-1', userMessageId: '33333333-3333-4333-8333-333333333333', checkpointIndex: 1}),
      mkRound('run-approval-1:0', 0, {
        at: startedAt + 1400, turnId: 'turn-approval-1',
        thinking: '先读两个脚本，确认 legacy-import.js 是否还被引用（至少 grep 一下引用），再看新版 import-csv.js 的 dry-run 是否安全。',
        text: '先确认旧脚本是否还有引用。',
        calls: [
          mkCall('run-approval-1:0', 0, {
            id: 'call-ap-read-1', name: 'Read', summary: 'scripts/legacy-import.js',
            fields: {path: 'scripts/legacy-import.js', offset: 1, limit: 40},
            resultText: F[NE]['scripts/legacy-import.js'],
            preview: {resultLines: F[NE]['scripts/legacy-import.js'].split('\n').length}
          }),
          mkCall('run-approval-1:0', 1, {
            id: 'call-ap-grep-1', name: 'Grep', summary: 'Grep “legacy-import”',
            fields: {pattern: 'legacy-import', path: '.'},
            resultText: 'package.json:14: "import:legacy": "node scripts/legacy-import.js",\nscripts/legacy-import.js:2: // 旧版导入脚本（已被 scripts/import-csv.js 取代）',
            preview: {resultLines: 2}
          })
        ]
      }),
      mkRound('run-approval-1:1', 1, {
        at: startedAt + 8000, turnId: 'turn-approval-1', status: 'pending',
        thinking: '旧脚本只剩 package.json 里的一个脚本别名还在引用，删掉 scripts/legacy-import.js 是安全的。\n\ndry-run 只是读取 CSV 并打印行数，不会写入数据库，也可以执行。\n\n删除文件与执行命令都需要你授权。',
        text: '旧脚本已确认无有效引用，可以删除；新脚本 dry-run 只读不写。接下来需要你授权两个操作。',
        llm: {durationMs: 2400, ttftMs: 340, inputTokens: 17800, outputTokens: 720, cacheReadTokens: 12400},
        calls: [
          mkCall('run-approval-1:1', 0, {
            id: 'call-del-1', name: 'Delete', status: 'pending', summary: 'scripts/legacy-import.js',
            fields: {path: 'scripts/legacy-import.js'},
            argsText: JSON.stringify({path: 'scripts/legacy-import.js'}),
            resultText: ''
          }),
          mkCall('run-approval-1:1', 1, {
            id: 'call-shell-dry', name: 'Shell', status: 'pending', summary: '预演导入（不写库）',
            fields: {command: tf('node scripts/import-csv.js --dry-run data/import.csv'), description: '预演导入（不写库）'},
            resultText: '',
            preview: {commandHead: 'node scripts/import-csv.js --dry-run data/import.csv'}
          })
        ]
      })
    ];
    register(id, {
      projectKey: NE,
      trace: {
        conversation: mkConversation({
          id, title: '批量导入脚本上线前检查', workspace: NE,
          activeRunId: 'run-approval-1', status: 'running',
          updatedAt: NOW - 30000, lastActivityAt: NOW - 30000, startedAt,
          durationMs: NOW - startedAt, runningSince: startedAt,
          contextTokens: 19800, contextWindowTokens: 200000,
          rounds: 2, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 31200, outputTokens: 1480, cacheReadTokens: 21600, reasoningTokens: 260},
          runs: [{id: 'run-approval-1', cursorRequestId: 'turn-approval-1', status: 'running', createdAt: startedAt, updatedAt: NOW - 30000, failure: ''}]
        }),
        live: {state: 'tool', names: ['Delete', 'Shell'], startedAt: NOW - 30000, roundId: 'run-approval-1:1', runId: 'run-approval-1'},
        steps,
        window: windowFor(steps)
      },
      liveState: {
        interactions: [
          {
            interactionId: 'turn-approval-1:approval:1',
            turnId: 'turn-approval-1',
            kind: 'exec_approval',
            toolCallId: 'call-del-1',
            operation: 'delete',
            path: 'scripts/legacy-import.js',
            reason: '旧版导入脚本已被 CSV 导入流程取代，删除它避免误用'
          },
          {
            interactionId: 'turn-approval-1:approval:2',
            turnId: 'turn-approval-1',
            kind: 'exec_approval',
            toolCallId: 'call-shell-dry',
            operation: 'shell',
            command: 'node scripts/import-csv.js --dry-run data/import.csv',
            workingDirectory: NE,
            reason: '只读预演，不会写入数据库'
          }
        ],
        queue: {turns: [], queueRevision: 0}
      }
    });
  })();

  // =========================================================================
  // 4) demo-nebula-queue —— 短信通知模板改造（运行中 + 消息队列 + 待办）
  // =========================================================================
  (function buildQueue() {
    const id = 'demo-nebula-queue';
    const startedAt = ago(9);
    const smsTodos = [
      {content: '梳理现有短信模板变量', status: 'completed'},
      {content: '迁移到新变量格式', status: 'completed'},
      {content: '更新模板单元测试', status: 'in_progress'},
      {content: '补充文档说明', status: 'pending'}
    ];
    const steps = [
      mkUser('runtime:cursor:user:44444444-4444-4444-8444-444444444444:a0b1c2d3', startedAt,
        '把短信通知模板迁移到新的变量格式（{{code}} → {code}），并补上测试。',
        {turnId: 'turn-queue-1', userMessageId: '44444444-4444-4444-8444-444444444444', checkpointIndex: 1}),
      mkRound('run-queue-1:0', 0, {
        at: startedAt + 1500, turnId: 'turn-queue-1',
        thinking: '先读模板文件和发送逻辑，确认变量占位符的格式与调用处。',
        text: '先看模板与发送逻辑。',
        calls: [
          mkCall('run-queue-1:0', 0, {
            id: 'call-q-read-1', name: 'Read', summary: 'src/services/sms/templates.ts',
            fields: {path: 'src/services/sms/templates.ts', offset: 1, limit: 80},
            resultText: "export const SMS_TEMPLATES = {\n  orderPaid: '【星云商城】订单 {{orderNo}} 已支付，金额 {{amount}} 元。',\n  orderShipped: '【星云商城】订单 {{orderNo}} 已发货，物流单号 {{trackingNo}}。',\n  verifyCode: '【星云商城】验证码 {{code}}，5 分钟内有效。'\n} as const;",
            preview: {resultLines: 5}
          })
        ]
      }),
      mkRound('run-queue-1:1', 1, {
        at: startedAt + 8000, turnId: 'turn-queue-1', status: 'pending',
        thinking: '模板变量从双花括号改为单花括号；批量替换时注意不要误伤其他双花括号的用法。\n\n先更新待办清单，然后逐个模板替换，最后跑测试。',
        text: '已确认只有这三个短信模板使用双花括号变量。开始迁移。',
        calls: [
          mkCall('run-queue-1:1', 0, {
            id: 'call-q-todo-1', name: 'TodoWrite', summary: '待办清单（4 项）',
            fields: {todosRaw: JSON.stringify(smsTodos), merge: false},
            preview: {todos: {total: 4, completed: 2, active: 1, waiting: 1}}
          }),
          mkCall('run-queue-1:1', 1, {
            id: 'call-q-edit-1', name: 'StrReplace', status: 'pending', summary: 'src/services/sms/templates.ts',
            fields: {
              path: 'src/services/sms/templates.ts',
              oldString: tf("orderPaid: '【星云商城】订单 {{orderNo}} 已支付，金额 {{amount}} 元。',"),
              newString: tf("orderPaid: '【星云商城】订单 {orderNo} 已支付，金额 {amount} 元。',")
            }
          })
        ]
      })
    ];
    register(id, {
      projectKey: NE,
      trace: {
        conversation: mkConversation({
          id, title: '短信通知模板改造', workspace: NE,
          activeRunId: 'run-queue-1', status: 'running',
          updatedAt: NOW - 40000, lastActivityAt: NOW - 40000, startedAt,
          durationMs: NOW - startedAt, runningSince: startedAt,
          contextTokens: 16400, contextWindowTokens: 200000,
          rounds: 2, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 22400, outputTokens: 1120, cacheReadTokens: 12400, reasoningTokens: 180},
          runs: [{id: 'run-queue-1', cursorRequestId: 'turn-queue-1', status: 'running', createdAt: startedAt, updatedAt: NOW - 40000, failure: ''}]
        }),
        live: {state: 'tool', names: ['StrReplace'], startedAt: NOW - 40000, roundId: 'run-queue-1:1', runId: 'run-queue-1'},
        steps,
        window: windowFor(steps)
      },
      liveState: {
        interactions: [],
        queue: {
          turns: [
            {turnId: 'turn-q-1', kind: 'user_message', text: '记得同步更新测试快照文件', messageId: 'm-q-1', mode: 'agent', held: false},
            {turnId: 'turn-q-2', kind: 'user_message', text: '另外把 README 里的模板变量说明补上，顺便贴一下新模板示例', messageId: 'm-q-2', mode: 'agent', held: false, attachmentCount: 1}
          ],
          queueRevision: 3
        }
      }
    });
  })();

  // =========================================================================
  // 5) demo-nebula-multilang —— 多语言文案整理（已完成 + 子代理）
  // =========================================================================
  (function buildMultilang() {
    const id = 'demo-nebula-multilang';
    const startedAt = ago(42);
    const steps = [
      mkUser('runtime:cursor:user:55555555-5555-4555-8555-555555555555:b1c2d3e4', startedAt,
        '把订单模块里写死的中文文案整理到文案表，并让子代理扫描一下还有哪些漏掉的。',
        {turnId: 'turn-i18n-1', userMessageId: '55555555-5555-4555-8555-555555555555', checkpointIndex: 1}),
      mkRound('run-i18n-1:0', 0, {
        at: startedAt + 1400, turnId: 'turn-i18n-1',
        thinking: '先把订单模块的文案抽到 src/i18n/orders.ts，然后让子代理扫描全仓库剩余的硬编码中文。',
        text: '先整理订单模块的文案，同时让子代理扫描剩余硬编码。',
        calls: [
          mkCall('run-i18n-1:0', 0, {
            id: 'call-i18n-read-1', name: 'Read', summary: 'src/pages/orders/OrderTable.tsx',
            fields: {path: 'src/pages/orders/OrderTable.tsx', offset: 1, limit: 60},
            resultText: orderTableBefore,
            preview: {resultLines: orderTableBefore.split('\n').length}
          }),
          mkCall('run-i18n-1:0', 1, {
            id: 'call-task-i18n', name: 'Task', summary: '扫描未国际化文案',
            fields: {
              description: '扫描未国际化文案',
              prompt: tf('扫描 src 目录下未国际化的中文文案，输出文件与行号，并忽略注释。')
            },
            resultText: 'Subagent ID: demo-nebula-sub-i18n\n共扫描到 12 处未国际化文案，分布在 5 个文件。',
            subagent: {
              conversationId: 'demo-nebula-sub-i18n', title: '扫描未国际化文案',
              running: false, status: 'completed', durationMs: 3800
            },
            preview: {resultLines: 2}
          })
        ]
      }),
      mkRound('run-i18n-1:1', 1, {
        at: startedAt + 9500, turnId: 'turn-i18n-1',
        thinking: '按子代理的结果更新订单模块的文案引用，并补上文案表。',
        text: '已完成订单模块文案抽取，子代理扫描到 12 处待处理文案，已列出清单供后续跟进。',
        calls: [
          mkCall('run-i18n-1:1', 0, {
            id: 'call-i18n-write-1', name: 'Write', summary: 'src/i18n/orders.ts',
            fields: {
              path: 'src/i18n/orders.ts',
              contents: tf("export const ordersText = {\n  loading: '加载中…',\n  loadFailed: '订单加载失败',\n  orderNo: '订单号',\n  buyer: '买家',\n  amount: '金额',\n  status: '状态',\n  createdAt: '创建时间',\n  prevPage: '上一页',\n  nextPage: '下一页'\n} as const;"),
              contentsLines: 11
            },
            resultText: 'The file has been created.',
            change: {
              kind: 'Write', path: 'src/i18n/orders.ts', knownBefore: false, fullKnown: true,
              beforeTruncated: false, afterTruncated: false, added: 11, removed: 0, replaceAll: false,
              before: null, after: "export const ordersText = {\n  loading: '加载中…',\n  loadFailed: '订单加载失败',\n  orderNo: '订单号',\n  buyer: '买家',\n  amount: '金额',\n  status: '状态',\n  createdAt: '创建时间',\n  prevPage: '上一页',\n  nextPage: '下一页'\n} as const;",
              oldText: '', newText: "export const ordersText = { ... } as const;"
            }
          }),
          mkCall('run-i18n-1:1', 1, {
            id: 'call-i18n-shell-1', name: 'Shell', summary: '类型检查',
            fields: {command: tf('pnpm tsc --noEmit'), description: '类型检查'},
            resultText: '> tsc --noEmit\n✓ 0 errors',
            preview: {commandHead: 'pnpm tsc --noEmit', resultLines: 2}
          })
        ]
      })
    ];
    register(id, {
      projectKey: NE,
      trace: {
        conversation: mkConversation({
          id, title: '多语言文案整理', workspace: NE,
          activeRunId: null, status: 'completed',
          updatedAt: ago(40), lastActivityAt: ago(40), startedAt,
          durationMs: 40000, completedDurationMs: 40000, runningSince: null,
          contextTokens: 28600, contextWindowTokens: 200000,
          rounds: 2, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 41200, outputTokens: 2360, cacheReadTokens: 26800, reasoningTokens: 320},
          runs: [{id: 'run-i18n-1', cursorRequestId: 'turn-i18n-1', status: 'completed', createdAt: startedAt, updatedAt: ago(40), failure: ''}]
        }),
        navigation: {
          mode: 'main', currentId: id, parent: null,
          subagents: [{
            conversationId: 'demo-nebula-sub-i18n', title: '扫描未国际化文案',
            description: '扫描未国际化文案', running: false, status: 'completed',
            taskCallId: 'call-task-i18n', updatedAt: startedAt + 6000
          }]
        },
        live: {state: 'idle'},
        steps,
        window: windowFor(steps)
      }
    });
  })();

  // =========================================================================
  // 6) demo-nebula-image —— 商品详情页截图还原（用户消息带图片）
  // =========================================================================
  (function buildImage() {
    const id = 'demo-nebula-image';
    const startedAt = ago(80);
    const steps = [
      mkUser('runtime:cursor:user:66666666-6666-4666-8666-666666666666:c2d3e4f5', startedAt,
        '按这张截图调整一下商品详情页的布局，价格和描述放到标题下面。',
        {
          turnId: 'turn-image-1', userMessageId: '66666666-6666-4666-8666-666666666666', checkpointIndex: 1,
          images: [{index: 0, mimeType: 'image/png'}]
        }),
      mkRound('run-image-1:0', 0, {
        at: startedAt + 1600, turnId: 'turn-image-1',
        thinking: '截图里标题在上，价格与描述紧跟在下面。Read 当前的 Detail.tsx，把按行堆叠的布局改掉。',
        text: '已按截图把价格和描述移到标题下方，并统一了间距。',
        calls: [
          mkCall('run-image-1:0', 0, {
            id: 'call-img-read-1', name: 'Read', summary: 'src/pages/product/Detail.tsx',
            fields: {path: 'src/pages/product/Detail.tsx', offset: 1, limit: 40},
            resultText: F[NE]['src/pages/product/Detail.tsx'],
            preview: {resultLines: F[NE]['src/pages/product/Detail.tsx'].split('\n').length}
          }),
          mkCall('run-image-1:0', 1, {
            id: 'call-img-edit-1', name: 'StrReplace', summary: 'src/pages/product/Detail.tsx',
            fields: {
              path: 'src/pages/product/Detail.tsx',
              oldString: tf("      <h1>{query.data.name}</h1>\n      <p className=\"price\">{query.data.price}</p>\n      <p className=\"desc\">{query.data.description}</p>"),
              newString: tf("      <h1>{query.data.name}</h1>\n      <div className=\"product-meta\">\n        <p className=\"price\">{query.data.price}</p>\n        <p className=\"desc\">{query.data.description}</p>\n      </div>")
            },
            resultText: 'The file has been updated.',
            change: {
              kind: 'StrReplace', path: 'src/pages/product/Detail.tsx',
              knownBefore: true, fullKnown: false, beforeTruncated: false, afterTruncated: false,
              added: 4, removed: 2, replaceAll: false,
              before: null, after: null,
              oldText: '      <h1>{query.data.name}</h1>\n      <p className="price">{query.data.price}</p>\n      <p className="desc">{query.data.description}</p>',
              newText: '      <h1>{query.data.name}</h1>\n      <div className="product-meta">\n        <p className="price">{query.data.price}</p>\n        <p className="desc">{query.data.description}</p>\n      </div>'
            }
          })
        ]
      })
    ];
    register(id, {
      projectKey: NE,
      trace: {
        conversation: mkConversation({
          id, title: '商品详情页截图还原', workspace: NE,
          activeRunId: null, status: 'completed',
          updatedAt: ago(78), lastActivityAt: ago(78), startedAt,
          durationMs: 22000, completedDurationMs: 22000, runningSince: null,
          contextTokens: 13200, contextWindowTokens: 200000,
          rounds: 1, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 8900, outputTokens: 640, cacheReadTokens: 4200, reasoningTokens: 120},
          runs: [{id: 'run-image-1', cursorRequestId: 'turn-image-1', status: 'completed', createdAt: startedAt, updatedAt: ago(78), failure: ''}]
        }),
        live: {state: 'idle'},
        steps,
        window: windowFor(steps)
      }
    });
  })();

  // =========================================================================
  // 7) demo-nebula-failed —— 库存同步定时任务（失败场景）
  // =========================================================================
  (function buildFailed() {
    const id = 'demo-nebula-failed';
    const startedAt = agoH(2.2);
    const steps = [
      mkUser('runtime:cursor:user:77777777-7777-4777-8777-777777777777:d3e4f5a6', startedAt,
        '把库存同步定时任务改成增量拉取，别每次都全量。',
        {turnId: 'turn-failed-1', userMessageId: '77777777-7777-4777-8777-777777777777', checkpointIndex: 1}),
      mkRound('run-failed-1:0', 0, {
        at: startedAt + 1500, turnId: 'turn-failed-1',
        thinking: '先看库存同步脚本，然后调用上游接口验证增量参数。',
        text: '先读现有同步脚本，再试一下增量接口。',
        calls: [
          mkCall('run-failed-1:0', 0, {
            id: 'call-fail-read-1', name: 'Read', summary: 'scripts/sync-stock.js',
            fields: {path: 'scripts/sync-stock.js', offset: 1, limit: 60},
            resultText: "#!/usr/bin/env node\n// 库存同步任务：全量拉取（演示）\nconst res = await fetch(process.env.STOCK_API + '/stock/all');\nconst items = await res.json();\nawait writeStock(items);\n",
            preview: {resultLines: 5}
          }),
          mkCall('run-failed-1:0', 1, {
            id: 'call-fail-shell-1', name: 'Shell', summary: '试跑增量接口', status: 'error', resultIsError: true,
            fields: {command: tf("curl -s -o /dev/null -w '%{http_code}' \"$STOCK_API/stock?since=2026-12-30T00:00:00Z\""), description: '试跑增量接口'},
            resultText: 'HTTP 429 Too Many Requests\n{\"error\":\"rate_limited\",\"retry_after\":60}',
            preview: {commandHead: "curl -s -o /dev/null -w '%{http_code}' \"$STOCK_API/stock?since=2026-12-30T00:00:00Z\"", resultLines: 2}
          })
        ]
      }),
      mkRound('run-failed-1:1', 1, {
        at: startedAt + 9000, turnId: 'turn-failed-1',
        llm: {status: 'error', error: 'upstream request failed after 3 retries', durationMs: 12000, ttftMs: 0, inputTokens: 9400, outputTokens: 0, cacheReadTokens: 3200, reasoningTokens: 0, finishReason: ''},
        thinking: '上游返回 429 限流，重试三次仍然失败，这轮无法继续。',
        text: ''
      })
    ];
    register(id, {
      projectKey: NE,
      trace: {
        conversation: mkConversation({
          id, title: '库存同步定时任务', workspace: NE,
          activeRunId: null, status: 'failed',
          updatedAt: startedAt + 21000, lastActivityAt: startedAt + 21000, startedAt,
          durationMs: 21000, completedDurationMs: 21000, runningSince: null,
          contextTokens: 11400, contextWindowTokens: 200000,
          rounds: 2, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 9400, outputTokens: 210, cacheReadTokens: 3200, reasoningTokens: 60},
          runs: [{
            id: 'run-failed-1', cursorRequestId: 'turn-failed-1', status: 'failed',
            createdAt: startedAt, updatedAt: startedAt + 21000,
            failure: 'rate_limited: 库存接口返回 429（重试 3 次后放弃）'
          }]
        }),
        live: {state: 'idle'},
        steps,
        window: windowFor(steps)
      }
    });
  })();

  // =========================================================================
  // 8) demo-blog-pr —— 博客暗色模式配色调整（工作区 / Git / PR 演示）
  // =========================================================================
  (function buildBlogPr() {
    const id = 'demo-blog-pr';
    const startedAt = ago(18);
    const BL = W.blog;
    const themeBefore = F[BL]['src/theme.css'].replace('--accent: #3b82f6;', '--accent: #2563eb;');
    const themeAfter = F[BL]['src/theme.css'];
    const darkAfter = F[BL]['src/theme-dark.css'];
    const steps = [
      mkUser('runtime:cursor:user:88888888-8888-4888-8888-888888888888:e4f5a6b7', startedAt,
        '把博客暗色模式的配色调整一下，正文和背景的对比度不够，顺便把构建跑一遍。',
        {turnId: 'turn-blogpr-1', userMessageId: '88888888-8888-4888-8888-888888888888', checkpointIndex: 1}),
      mkRound('run-blogpr-1:0', 0, {
        at: startedAt + 1400, turnId: 'turn-blogpr-1',
        thinking: '先找到所有主题相关的样式文件。',
        text: '先找一下主题样式文件。',
        calls: [
          mkCall('run-blogpr-1:0', 0, {
            id: 'call-bp-glob-1', name: 'Glob', summary: 'Glob **/*.css',
            fields: {pattern: '**/*.css', globPattern: '**/*.css', targetDirectory: 'src'},
            resultText: 'src/theme.css\nsrc/theme-dark.css',
            preview: {resultLines: 2}
          }),
          mkCall('run-blogpr-1:0', 1, {
            id: 'call-bp-read-1', name: 'Read', summary: 'src/theme.css',
            fields: {path: 'src/theme.css', offset: 1, limit: 40},
            resultText: themeBefore,
            preview: {resultLines: themeBefore.split('\n').length}
          })
        ]
      }),
      mkRound('run-blogpr-1:1', 1, {
        at: startedAt + 8200, turnId: 'turn-blogpr-1',
        thinking: '正文 --fg 用 #e6e8eb 对 #0f1115 的对比度约为 15:1，没问题；但 --muted 和 --accent 在深色背景上偏低。查一下 WCAG 的 AA 对比度要求，再调亮 --accent 和 --muted。',
        text: '查一下 AA 对比度标准，然后调整深色主题的两个颜色变量。',
        calls: [
          mkCall('run-blogpr-1:1', 0, {
            id: 'call-bp-search-1', name: 'WebSearch', summary: '搜索 WCAG 对比度标准',
            fields: {searchTerm: 'WCAG 2.1 对比度 AA 标准'},
            resultText: '1. WCAG 2.1 · Contrast (Minimum) · AA 级正文对比度至少 4.5:1\n2. 大号文本至少 3:1\n3. 深色模式同样适用',
            preview: {resultLines: 3}
          }),
          mkCall('run-blogpr-1:1', 1, {
            id: 'call-bp-fetch-1', name: 'WebFetch', summary: '抓取 WCAG 规范',
            fields: {url: 'https://www.w3.org/WAI/WCAG21/Understanding/contrast-minimum.html'},
            resultText: 'Contrast (Minimum): Understanding WCAG 2.1 Success Criterion 1.4.3 … 4.5:1 for normal text, 3:1 for large text.',
            preview: {resultLines: 1}
          })
        ]
      }),
      mkRound('run-blogpr-1:2', 2, {
        at: startedAt + 15000, turnId: 'turn-blogpr-1',
        thinking: '把 --muted 从 #9aa3af 调到 #aab2be（在 #0f1115 上约 5.9:1），--accent 从 #7aa2f7 调到 #8ab4ff（约 6.7:1）。',
        text: '已调整深色主题的次要文字与强调色，并同步更新浅色主题的强调色。接下来跑构建验证。',
        calls: [
          mkCall('run-blogpr-1:2', 0, {
            id: 'call-bp-edit-1', name: 'StrReplace', summary: 'src/theme-dark.css',
            fields: {
              path: 'src/theme-dark.css',
              oldString: tf('  --muted: #9aa3af;\n  --accent: #7aa2f7;'),
              newString: tf('  --muted: #aab2be;\n  --accent: #8ab4ff;')
            },
            resultText: 'The file has been updated.',
            change: {
              kind: 'StrReplace', path: 'src/theme-dark.css',
              knownBefore: true, fullKnown: true, beforeTruncated: false, afterTruncated: false,
              added: 2, removed: 2, replaceAll: false,
              before: darkAfter.replace('--muted: #aab2be;', '--muted: #9aa3af;').replace('--accent: #8ab4ff;', '--accent: #7aa2f7;'),
              after: darkAfter,
              oldText: '  --muted: #9aa3af;\n  --accent: #7aa2f7;',
              newText: '  --muted: #aab2be;\n  --accent: #8ab4ff;'
            }
          }),
          mkCall('run-blogpr-1:2', 1, {
            id: 'call-bp-edit-2', name: 'StrReplace', summary: 'src/theme.css',
            fields: {
              path: 'src/theme.css',
              oldString: tf('  --accent: #2563eb;'),
              newString: tf('  --accent: #3b82f6;')
            },
            resultText: 'The file has been updated.',
            change: {
              kind: 'StrReplace', path: 'src/theme.css',
              knownBefore: true, fullKnown: true, beforeTruncated: false, afterTruncated: false,
              added: 1, removed: 1, replaceAll: false,
              before: themeBefore, after: themeAfter,
              oldText: '  --accent: #2563eb;', newText: '  --accent: #3b82f6;'
            }
          })
        ]
      }),
      mkRound('run-blogpr-1:3', 3, {
        at: startedAt + 22000, turnId: 'turn-blogpr-1',
        thinking: '构建通过。把这一轮的工作总结更新到当前步骤里。',
        text: '配色调整完成，构建通过。\n\n**改动摘要**\n- 深色模式：`--muted` 调亮到 `#aab2be`，`--accent` 调亮到 `#8ab4ff`\n- 浅色模式：`--accent` 统一为 `#3b82f6`\n- `npm run build` 通过，产物无警告',
        calls: [
          mkCall('run-blogpr-1:3', 0, {
            id: 'call-bp-step-1', name: 'UpdateCurrentStep', summary: '更新当前步骤',
            fields: {
              currentStep: '调整深色模式配色',
              completedSubtitle: '深色 / 浅色主题配色已更新',
              finalSummary: tf('已按 WCAG AA 对比度要求调整深色模式配色，构建通过。')
            },
            resultText: '步骤已更新',
            preview: {finalSummaryLength: 30}
          }),
          mkCall('run-blogpr-1:3', 1, {
            id: 'call-bp-shell-1', name: 'Shell', summary: '构建博客',
            fields: {command: tf('npm run build'), description: '构建博客'},
            resultText: '> wenji-blog@1.4.0 build\n> vite build\n\nvite v5.4.11 building for production...\n✓ 42 modules transformed.\ndist/index.html                  1.24 kB │ gzip:  0.61 kB\ndist/assets/index-8f3a2c.css     6.18 kB │ gzip:  1.72 kB\ndist/assets/index-2b7d4e.js     38.42 kB │ gzip: 13.06 kB\n✓ built in 1.82s',
            preview: {commandHead: 'npm run build', resultLines: 9}
          })
        ]
      })
    ];
    register(id, {
      projectKey: BL,
      trace: {
        conversation: mkConversation({
          id, title: '博客暗色模式配色调整', workspace: BL,
          activeRunId: null, status: 'completed',
          updatedAt: ago(16), lastActivityAt: ago(16), startedAt,
          durationMs: 32000, completedDurationMs: 32000, runningSince: null,
          contextTokens: 21800, contextWindowTokens: 200000,
          rounds: 4, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 36400, outputTokens: 2140, cacheReadTokens: 24800, reasoningTokens: 380},
          runs: [{id: 'run-blogpr-1', cursorRequestId: 'turn-blogpr-1', status: 'completed', createdAt: startedAt, updatedAt: ago(16), failure: ''}]
        }),
        live: {state: 'idle'},
        steps,
        window: windowFor(steps)
      }
    });
  })();

  // =========================================================================
  // 9) demo-blog-toc —— 文章目录生成脚本（长会话：演示「加载更早」分页）
  // =========================================================================
  (function buildBlogToc() {
    const id = 'demo-blog-toc';
    const startedAt = agoH(5);
    const BL = W.blog;
    const steps = [];
    steps.push(mkUser('runtime:cursor:user:99999999-9999-4999-8999-999999999999:f5a6b7c8', startedAt,
      '给文章目录生成脚本加上缓存和跳过逻辑，顺便把最近 12 篇文章都跑一遍。',
      {turnId: 'turn-toc-1', userMessageId: '99999999-9999-4999-8999-999999999999', checkpointIndex: 1}));

    const posts = [
      'hello-world.md', 'vite-notes.md', 'css-grid.md', 'typescript-tips.md', 'reading-2026.md', 'deploy-notes.md',
      'svg-basics.md', 'dark-mode.md', 'rss-guide.md', 'image-lazy.md', 'site-map.md', 'year-review.md'
    ];

    for (let i = 0; i < 12; i += 1) {
      const at = startedAt + 1500 + i * 3200;
      const calls = [];
      if (i === 0) {
        calls.push(mkCall('run-toc-1:0', 0, {
          id: 'call-toc-read-1', name: 'Read', summary: 'scripts/gen-toc.mjs',
          fields: {path: 'scripts/gen-toc.mjs', offset: 1, limit: 60},
          resultText: F[BL]['scripts/gen-toc.mjs'],
          preview: {resultLines: F[BL]['scripts/gen-toc.mjs'].split('\n').length}
        }));
      } else if (i === 1) {
        calls.push(mkCall('run-toc-1:1', 0, {
          id: 'call-toc-glob-1', name: 'Glob', summary: 'Glob content/posts/*.md',
          fields: {pattern: 'content/posts/*.md', globPattern: 'content/posts/*.md', targetDirectory: ''},
          resultText: posts.map((name) => 'content/posts/' + name).join('\n'),
          preview: {resultLines: posts.length}
        }));
      } else {
        calls.push(mkCall(`run-toc-1:${i}`, 0, {
          id: `call-toc-read-${i}`, name: 'Read',
          summary: 'content/posts/' + posts[i % posts.length],
          fields: {path: 'content/posts/' + posts[i % posts.length], offset: 1, limit: 30},
          resultText: `# ${posts[i % posts.length].replace(/\.md$/, '')}\n\n## 小节一\n\n这里是演示文章内容。\n\n## 小节二\n\n目录生成脚本会提取这些标题。\n`,
          preview: {resultLines: 8}
        }));
      }
      steps.push(mkRound(`run-toc-1:${i}`, i, {
        at, turnId: 'turn-toc-1',
        thinking: i === 0
          ? '先读 gen-toc.mjs，看一下现在的扫描逻辑。'
          : (i === 1 ? '把所有文章列出来，逐个确认标题结构。' : `处理第 ${i - 1} 篇文章的目录。`),
        text: i === 11 ? '全部处理完成：12 篇文章的目录已生成，缓存与跳过逻辑已生效。' : '',
        llm: {durationMs: 1800 + (i * 137) % 1400, ttftMs: 280 + (i * 53) % 220, inputTokens: 6000 + i * 900, outputTokens: 220 + (i * 41) % 200, cacheReadTokens: 4000 + i * 500, reasoningTokens: 60 + (i * 13) % 80},
        calls
      }));
    }

    register(id, {
      projectKey: BL,
      trace: {
        conversation: mkConversation({
          id, title: '文章目录生成脚本', workspace: BL,
          activeRunId: null, status: 'completed',
          updatedAt: agoH(2), lastActivityAt: agoH(2), startedAt,
          durationMs: 42000, completedDurationMs: 42000, runningSince: null,
          contextTokens: 34200, contextWindowTokens: 200000,
          rounds: 12, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 112400, outputTokens: 6420, cacheReadTokens: 72400, reasoningTokens: 980},
          runs: [{id: 'run-toc-1', cursorRequestId: 'turn-toc-1', status: 'completed', createdAt: startedAt, updatedAt: agoH(2), failure: ''}]
        }),
        live: {state: 'idle'},
        steps,
        // 初始窗口只给最后 5 条，模拟「加载更早」分页（mock.js 的 trace 处理会按 cursor 切片）
        window: windowFor(steps, {
          hasMore: true,
          oldestCursor: 'c-' + (steps.length - 5),
          loadedSteps: 5
        })
      },
      // 供 mock.js 做分页：全量 steps 保留在 trace.steps，返回时按窗口裁剪
      longPaged: true
    });
  })();

  // =========================================================================
  // 10) blog 历史会话（演示历史列表 / 加载更多）—— 简短生成
  // =========================================================================
  (function buildBlogHistory() {
    const BL = W.blog;
    const defs = [
      {id: 'demo-blog-h1', title: '旧文章迁移到新目录结构', text: '把旧文章迁移到 content/posts，并修好图片路径。', reply: '已完成迁移：13 篇文章移到 `content/posts/`，图片引用改为相对路径。', minAgo: 26 * 60},
      {id: 'demo-blog-h2', title: 'RSS 订阅输出修复', text: 'RSS 订阅输出里文章链接全是空，修复一下。', reply: '已在生成脚本里补上 baseUrl，RSS 输出包含完整链接。', minAgo: 50 * 60},
      {id: 'demo-blog-h3', title: '首页加载速度优化', text: '首页打开太慢，帮我看看能优化什么。', reply: '首屏只加载最近 5 篇文章并启用图片懒加载，体积从 420KB 降到 96KB。', minAgo: 74 * 60},
      {id: 'demo-blog-h4', title: '图片懒加载与占位色', text: '给文章里的图片加上懒加载和占位色。', reply: '已为文章图片加上 `loading="lazy"` 与占位色，避免加载时抖动。', minAgo: 98 * 60},
      {id: 'demo-blog-h5', title: '评论区样式整理', text: '评论区样式太乱，整理一下。', reply: '（会话已取消）', minAgo: 122 * 60, cancelled: true},
      {id: 'demo-blog-h6', title: '站点地图生成', text: '加一个站点地图生成脚本。', reply: '已新增 `scripts/site-map.mjs`，构建后生成 sitemap.xml。', minAgo: 146 * 60}
    ];
    for (const def of defs) {
      const startedAt = ago(def.minAgo);
      const steps = [
        mkUser(`runtime:cursor:user:${def.id}-user:${def.id}`, startedAt, def.text,
          {turnId: 'turn-' + def.id, userMessageId: def.id + '-msg', checkpointIndex: 1}),
        mkRound('run-' + def.id + ':0', 0, {
          at: startedAt + 1200, turnId: 'turn-' + def.id,
          thinking: '查看相关文件并完成修改。',
          text: def.reply,
          calls: []
        })
      ];
      register(def.id, {
        projectKey: BL,
        trace: {
          conversation: mkConversation({
            id: def.id, title: def.title, workspace: BL,
            activeRunId: null, status: def.cancelled ? 'cancelled' : 'completed',
            updatedAt: startedAt + 8000, lastActivityAt: startedAt + 8000, startedAt,
            durationMs: 8000, completedDurationMs: 8000, runningSince: null,
            contextTokens: 8200, contextWindowTokens: 200000,
            rounds: 1, models: ['Claude Sonnet 5.6'],
            usage: {inputTokens: 7200, outputTokens: 380, cacheReadTokens: 3600, reasoningTokens: 80},
            runs: [{id: 'run-' + def.id, cursorRequestId: 'turn-' + def.id, status: def.cancelled ? 'cancelled' : 'completed', createdAt: startedAt, updatedAt: startedAt + 8000, failure: ''}]
          }),
          live: {state: 'idle'},
          steps,
          window: windowFor(steps)
        }
      });
    }
  })();

  // =========================================================================
  // 11) demo-board-report —— 月度报表导出功能（含 MySQL MCP 工具卡）
  // =========================================================================
  (function buildBoardReport() {
    const id = 'demo-board-report';
    const BD = W.board;
    const startedAt = ago(70);
    const sql = F[BD]['src/queries/monthly.sql'];
    const sqlRows = JSON.stringify([
      {month: '2026-09', orders: 9821, gmv: '921430.00'},
      {month: '2026-10', orders: 11240, gmv: '1086300.00'},
      {month: '2026-11', orders: 12840, gmv: '1284300.00'}
    ]);
    const steps = [
      mkUser('runtime:cursor:user:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:0a1b2c3d', startedAt,
        '做一个月度报表导出功能，数据直接从订单表按月份聚合，导出成 CSV。',
        {turnId: 'turn-report-1', userMessageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', checkpointIndex: 1}),
      mkRound('run-report-1:0', 0, {
        at: startedAt + 1400, turnId: 'turn-report-1',
        thinking: '先看下现有报表导出代码和数据库表结构。',
        text: '先看报表导出与数据库表结构。',
        calls: [
          mkCall('run-report-1:0', 0, {
            id: 'call-rep-read-1', name: 'Read', summary: 'src/report/export.ts',
            fields: {path: 'src/report/export.ts', offset: 1, limit: 40},
            resultText: F[BD]['src/report/export.ts'],
            preview: {resultLines: F[BD]['src/report/export.ts'].split('\n').length}
          }),
          mkCall('run-report-1:0', 1, {
            id: 'call-rep-mysql-1', name: 'mcp__mysql__list_tables', summary: '数据库表列表',
            fields: {query: tf('SHOW TABLES')},
            resultText: JSON.stringify([{Tables_in_nebula_shop: 'orders'}, {Tables_in_nebula_shop: 'order_items'}, {Tables_in_nebula_shop: 'users'}]),
            preview: {resultLines: 3}
          })
        ]
      }),
      mkRound('run-report-1:1', 1, {
        at: startedAt + 8200, turnId: 'turn-report-1',
        thinking: 'orders 表有 created_at、amount_cents 字段。执行按月聚合查询确认数据结构。',
        text: '确认 orders 表结构后，按月聚合得到三行数据。',
        calls: [
          mkCall('run-report-1:1', 0, {
            id: 'call-rep-mysql-2', name: 'mcp__mysql__execute_query', summary: '月度聚合查询',
            fields: {sql: tf("SELECT DATE_FORMAT(created_at, '%Y-%m') AS month, COUNT(*) AS orders, SUM(amount_cents) / 100 AS gmv FROM orders GROUP BY month ORDER BY month;")},
            resultText: sqlRows,
            preview: {sqlHead: "SELECT DATE_FORMAT(created_at, '%Y-%m') AS month, ...", resultLines: 3}
          })
        ]
      }),
      mkRound('run-report-1:2', 2, {
        at: startedAt + 15000, turnId: 'turn-report-1',
        thinking: '新增 monthly.sql 查询文件与 export.ts 的 CSV 导出实现。',
        text: '已新增月度查询 SQL 与 CSV 导出实现，并补了单测。',
        calls: [
          mkCall('run-report-1:2', 0, {
            id: 'call-rep-write-1', name: 'Write', summary: 'src/queries/monthly.sql',
            fields: {path: 'src/queries/monthly.sql', contents: tf(sql), contentsLines: sql.split('\n').length},
            resultText: 'The file has been created.',
            change: {
              kind: 'Write', path: 'src/queries/monthly.sql', knownBefore: false, fullKnown: true,
              beforeTruncated: false, afterTruncated: false, added: sql.split('\n').length, removed: 0, replaceAll: false,
              before: null, after: sql, oldText: '', newText: sql
            }
          }),
          mkCall('run-report-1:2', 1, {
            id: 'call-rep-shell-1', name: 'Shell', summary: '运行报表单元测试',
            fields: {command: tf('pnpm vitest run src/report'), description: '运行报表单元测试'},
            resultText: ' ✓ src/report/export.test.ts (3 tests) 21ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)',
            preview: {commandHead: 'pnpm vitest run src/report', resultLines: 4}
          })
        ]
      })
    ];
    register(id, {
      projectKey: BD,
      trace: {
        conversation: mkConversation({
          id, title: '月度报表导出功能', workspace: BD,
          activeRunId: null, status: 'completed',
          updatedAt: ago(66), lastActivityAt: ago(66), startedAt,
          durationMs: 26000, completedDurationMs: 26000, runningSince: null,
          contextTokens: 18400, contextWindowTokens: 200000,
          rounds: 3, models: ['Gemini 3 Pro'],
          usage: {inputTokens: 28600, outputTokens: 1840, cacheReadTokens: 19200, reasoningTokens: 240},
          runs: [{id: 'run-report-1', cursorRequestId: 'turn-report-1', status: 'completed', createdAt: startedAt, updatedAt: ago(66), failure: ''}]
        }),
        live: {state: 'idle'},
        steps,
        window: windowFor(steps)
      }
    });
  })();

  // =========================================================================
  // 12) demo-board-chart —— 自然语言查询助手（简短完成）
  // =========================================================================
  (function buildBoardChart() {
    const id = 'demo-board-chart';
    const BD = W.board;
    const startedAt = agoH(6);
    const steps = [
      mkUser('runtime:cursor:user:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:1b2c3d4e', startedAt,
        '看板现在支持哪些图表类型？自然语言查询怎么接入？',
        {turnId: 'turn-chart-1', userMessageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', checkpointIndex: 1}),
      mkRound('run-chart-1:0', 0, {
        at: startedAt + 1200, turnId: 'turn-chart-1',
        thinking: '读一下看板的图表注册表，确认支持的图表类型，再回答接入方式。',
        text: '目前看板内置 5 种图表类型：**折线图、柱状图、饼图、指标卡、明细表**。\n\n自然语言查询的接入方式：\n1. 前端把问题发给查询服务\n2. 服务端把问题转成 SQL（示例见 `src/queries/monthly.sql`）\n3. 执行后把结果映射成图表配置',
        calls: [
          mkCall('run-chart-1:0', 0, {
            id: 'call-chart-grep-1', name: 'Grep', summary: 'Grep “chartType”',
            fields: {pattern: 'chartType', path: 'src'},
            resultText: 'src/charts/registry.ts:7: export const CHART_TYPES = ["line", "bar", "pie", "stat", "table"];',
            preview: {resultLines: 1}
          })
        ]
      })
    ];
    register(id, {
      projectKey: BD,
      trace: {
        conversation: mkConversation({
          id, title: '自然语言查询助手', workspace: BD,
          activeRunId: null, status: 'completed',
          updatedAt: agoH(5.8), lastActivityAt: agoH(5.8), startedAt,
          durationMs: 9000, completedDurationMs: 9000, runningSince: null,
          contextTokens: 7600, contextWindowTokens: 200000,
          rounds: 1, models: ['Gemini 3 Pro'],
          usage: {inputTokens: 8400, outputTokens: 520, cacheReadTokens: 4200, reasoningTokens: 90},
          runs: [{id: 'run-chart-1', cursorRequestId: 'turn-chart-1', status: 'completed', createdAt: startedAt, updatedAt: agoH(5.8), failure: ''}]
        }),
        live: {state: 'idle'},
        steps,
        window: windowFor(steps)
      }
    });
  })();

  // =========================================================================
  // 13) demo-board-h1 —— 图表主题色统一（历史会话）
  // =========================================================================
  (function buildBoardHistory() {
    const BD = W.board;
    const startedAt = agoH(30);
    const steps = [
      mkUser('runtime:cursor:user:cccccccc-cccc-4ccc-8ccc-cccccccccccc:2c3d4e5f', startedAt,
        '把看板所有图表的主题色统一成一套色板。',
        {turnId: 'turn-boardh-1', userMessageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', checkpointIndex: 1}),
      mkRound('run-boardh-1:0', 0, {
        at: startedAt + 1200, turnId: 'turn-boardh-1',
        thinking: '查找图表配色定义并替换为统一色板。',
        text: '已把折线图、柱状图、饼图的配色统一为同一套色板（见 `src/theme/palette.ts`）。',
        calls: []
      })
    ];
    register('demo-board-h1', {
      projectKey: BD,
      trace: {
        conversation: mkConversation({
          id: 'demo-board-h1', title: '图表主题色统一', workspace: BD,
          activeRunId: null, status: 'completed',
          updatedAt: startedAt + 7000, lastActivityAt: startedAt + 7000, startedAt,
          durationMs: 7000, completedDurationMs: 7000, runningSince: null,
          contextTokens: 6800, contextWindowTokens: 200000,
          rounds: 1, models: ['Gemini 3 Pro'],
          usage: {inputTokens: 5600, outputTokens: 280, cacheReadTokens: 2400, reasoningTokens: 40},
          runs: [{id: 'run-boardh-1', cursorRequestId: 'turn-boardh-1', status: 'completed', createdAt: startedAt, updatedAt: startedAt + 7000, failure: ''}]
        }),
        live: {state: 'idle'},
        steps,
        window: windowFor(steps)
      }
    });
  })();

  // =========================================================================
  // 14) 子代理会话（不出现在侧栏列表）
  // =========================================================================
  (function buildSubagents() {
    // ---- 子代理：排查虚拟滚动库兼容性 ----
    const subId = 'demo-nebula-sub-code';
    const subStart = ago(0.9);
    const subSteps = [
      mkUser('runtime:cursor:user:dddddddd-dddd-4ddd-8ddd-dddddddddddd:3d4e5f6a', subStart,
        '确认 @tanstack/react-virtual 与当前 React 18.3.1 是否兼容，并给出在订单表格中使用的注意事项。',
        {turnId: 'turn-sub-code', userMessageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', checkpointIndex: 1}),
      mkRound('run-sub-code:0', 0, {
        at: subStart + 900, turnId: 'turn-sub-code',
        thinking: '先读 package.json 看当前依赖版本，再用 npm 查询 peer 依赖。',
        text: '先看依赖版本和 peerDependencies。',
        calls: [
          mkCall('run-sub-code:0', 0, {
            id: 'call-sub-read-1', name: 'Read', summary: 'package.json',
            fields: {path: 'package.json', offset: 1, limit: 40},
            resultText: F[NE]['package.json'],
            preview: {resultLines: F[NE]['package.json'].split('\n').length}
          }),
          mkCall('run-sub-code:0', 1, {
            id: 'call-sub-shell-1', name: 'Shell', summary: '查询 peerDependencies',
            fields: {command: tf('npm view @tanstack/react-virtual@3.11.0 peerDependencies'), description: '查询 peerDependencies'},
            resultText: '{ "@types/react": "^17.0.0 || ^18.0.0", "react": "^17.0.0 || ^18.0.0" }',
            preview: {commandHead: 'npm view @tanstack/react-virtual@3.11.0 peerDependencies', resultLines: 3}
          })
        ]
      }),
      mkRound('run-sub-code:1', 1, {
        at: subStart + 5200, turnId: 'turn-sub-code',
        thinking: 'peer 依赖要求 react ^17 || ^18，当前 18.3.1 完全兼容。注意事项：固定行高 + 滚动容器。',
        text: '结论：**兼容**。\n\n- `@tanstack/react-virtual@3.11.0` 的 peer 依赖为 `react ^17.0.0 || ^18.0.0`，当前 `react@18.3.1` 满足\n- 使用注意：每行需固定高度（`estimateSize`），滚动容器需设置 `overflow: auto` 并提供 `getScrollElement`\n- 建议 `overscan: 6`，避免快速滚动时白屏'
      })
    ];
    register(subId, {
      projectKey: NE,
      subagent: true,
      trace: {
        conversation: mkConversation({
          id: subId, title: '排查虚拟滚动库兼容性', workspace: NE, subagent: true,
          activeRunId: null, status: 'completed',
          updatedAt: subStart + 12000, lastActivityAt: subStart + 12000, startedAt: subStart,
          durationMs: 12000, completedDurationMs: 12000, runningSince: null,
          contextTokens: 9800, contextWindowTokens: 200000,
          rounds: 2, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 12400, outputTokens: 760, cacheReadTokens: 6200, reasoningTokens: 120},
          runs: [{id: 'run-sub-code', cursorRequestId: 'turn-sub-code', status: 'completed', createdAt: subStart, updatedAt: subStart + 12000, failure: ''}]
        }),
        navigation: {
          mode: 'subagent', currentId: subId,
          parent: {
            conversationId: 'demo-nebula-running', title: '订单列表分页查询优化',
            taskCallId: 'call-task-1', roundId: 'run-nebula-1:3',
            description: '排查虚拟滚动库兼容性'
          },
          subagents: [{
            conversationId: 'demo-nebula-sub-code', title: '排查虚拟滚动库兼容性',
            description: '排查虚拟滚动库兼容性', running: false, status: 'completed',
            taskCallId: 'call-task-1', updatedAt: subStart + 12000
          }]
        },
        live: {state: 'idle'},
        steps: subSteps,
        window: windowFor(subSteps)
      }
    });

    // ---- 子代理：扫描未国际化文案 ----
    const sub2 = 'demo-nebula-sub-i18n';
    const sub2Start = ago(41);
    const sub2Steps = [
      mkUser('runtime:cursor:user:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee:4e5f6a7b', sub2Start,
        '扫描 src 目录下未国际化的中文文案，输出文件与行号，并忽略注释。',
        {turnId: 'turn-sub-i18n', userMessageId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', checkpointIndex: 1}),
      mkRound('run-sub-i18n:0', 0, {
        at: sub2Start + 800, turnId: 'turn-sub-i18n',
        thinking: '搜索 src 下的中文字符，并过滤掉注释行。',
        text: '开始扫描。',
        calls: [
          mkCall('run-sub-i18n:0', 0, {
            id: 'call-sub2-grep-1', name: 'Grep', summary: 'Grep “订单|商品|支付”',
            fields: {pattern: '订单|商品|支付|买家|金额', path: 'src'},
            resultText: 'src/pages/orders/OrderTable.tsx:13: 加载中…\nsrc/pages/orders/OrderTable.tsx:14: 订单加载失败\nsrc/pages/orders/OrderTable.tsx:96: 订单号\nsrc/pages/product/Detail.tsx:8: 商品不存在\nsrc/pages/product/Detail.tsx:12: 加载中…',
            preview: {resultLines: 5}
          })
        ]
      }),
      mkRound('run-sub-i18n:1', 1, {
        at: sub2Start + 4200, turnId: 'turn-sub-i18n',
        thinking: '整理扫描结果并输出清单。',
        text: '共扫描到 **12 处未国际化文案**，分布在 5 个文件：\n\n- `src/pages/orders/OrderTable.tsx`（4 处）\n- `src/pages/product/Detail.tsx`（2 处）\n- `src/api/orders.ts`（1 处）\n- `src/utils/format.ts`（2 处）\n- `src/pages/orders/OrderTable.test.tsx`（3 处，仅测试断言）'
      })
    ];
    register(sub2, {
      projectKey: NE,
      subagent: true,
      trace: {
        conversation: mkConversation({
          id: sub2, title: '扫描未国际化文案', workspace: NE, subagent: true,
          activeRunId: null, status: 'completed',
          updatedAt: sub2Start + 9500, lastActivityAt: sub2Start + 9500, startedAt: sub2Start,
          durationMs: 9500, completedDurationMs: 9500, runningSince: null,
          contextTokens: 8200, contextWindowTokens: 200000,
          rounds: 2, models: ['Claude Sonnet 5.6'],
          usage: {inputTokens: 9800, outputTokens: 540, cacheReadTokens: 4200, reasoningTokens: 80},
          runs: [{id: 'run-sub-i18n', cursorRequestId: 'turn-sub-i18n', status: 'completed', createdAt: sub2Start, updatedAt: sub2Start + 9500, failure: ''}]
        }),
        navigation: {
          mode: 'subagent', currentId: sub2,
          parent: {
            conversationId: 'demo-nebula-multilang', title: '多语言文案整理',
            taskCallId: 'call-task-i18n', roundId: 'run-i18n-1:0',
            description: '扫描未国际化文案'
          },
          subagents: [{
            conversationId: sub2, title: '扫描未国际化文案',
            description: '扫描未国际化文案', running: false, status: 'completed',
            taskCallId: 'call-task-i18n', updatedAt: sub2Start + 9500
          }]
        },
        live: {state: 'idle'},
        steps: sub2Steps,
        window: windowFor(sub2Steps)
      }
    });
  })();

  // conversations.js 完成后给每个会话生成一个稳定的 revision 起始值
  for (const id of Object.keys(D.conversations)) {
    if (!D.conversations[id].revision) D.conversations[id].revision = 'rev-' + id + '-1';
  }
})();
