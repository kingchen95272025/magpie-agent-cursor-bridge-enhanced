// ---------------------------------------------------------------------------
// 远程控制 · 在线演示 —— 演示数据世界（骨架）
// ---------------------------------------------------------------------------
// 这里定义「演示主机」上的项目、工作区文件、Git 状态、模型选项与设置；
// 会话时间线（trace）在 conversations.js 中构建；所有 HTTP 行为由 mock.js 模拟。
// 所有数据均为虚构演示数据，不含任何真实用户信息。
// ---------------------------------------------------------------------------
(function () {
  'use strict';

  const NOW = Date.now();
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const ago = (minutes) => NOW - Math.round(minutes * MIN);
  const agoH = (hours) => NOW - Math.round(hours * HOUR);

  const emptyTextField = () => ({text: '', truncated: false, length: 0});
  const tf = (text) => {
    const value = String(text ?? '');
    return {text: value, truncated: false, length: value.length};
  };

  const WORKSPACES = {
    nebula: '/demo/workspace/nebula-shop',
    blog: '/demo/workspace/blog',
    board: '/demo/workspace/data-board'
  };

  const HOST = {name: '演示主机', system: 'demo-studio.local', custom: true};

  // -------------------------------------------------------------------------
  // 项目
  // -------------------------------------------------------------------------
  const projects = [
    {key: WORKSPACES.nebula, name: 'nebula-shop', path: WORKSPACES.nebula, note: '星云商城 · 管理后台'},
    {key: WORKSPACES.blog, name: 'blog', path: WORKSPACES.blog, note: '个人博客'},
    {key: WORKSPACES.board, name: 'data-board', path: WORKSPACES.board, note: '数据看板'}
  ];

  // -------------------------------------------------------------------------
  // 会话（overview 列表的元数据；时间线的详细内容在 conversations.js）
  // -------------------------------------------------------------------------
  const sessions = [
    {id: 'demo-nebula-running', projectKey: WORKSPACES.nebula, title: '订单列表分页查询优化', status: 'running', running: true, updatedAt: ago(1)},
    {id: 'demo-nebula-ask', projectKey: WORKSPACES.nebula, title: '支付回调超时排查', status: 'running', running: true, updatedAt: ago(3)},
    {id: 'demo-nebula-approval', projectKey: WORKSPACES.nebula, title: '批量导入脚本上线前检查', status: 'running', running: true, updatedAt: ago(6)},
    {id: 'demo-nebula-queue', projectKey: WORKSPACES.nebula, title: '短信通知模板改造', status: 'running', running: true, updatedAt: ago(9)},
    {id: 'demo-nebula-multilang', projectKey: WORKSPACES.nebula, title: '多语言文案整理', status: 'completed', running: false, updatedAt: ago(42)},
    {id: 'demo-nebula-image', projectKey: WORKSPACES.nebula, title: '商品详情页截图还原', status: 'completed', running: false, updatedAt: ago(80)},
    {id: 'demo-nebula-failed', projectKey: WORKSPACES.nebula, title: '库存同步定时任务', status: 'failed', running: false, updatedAt: agoH(2.2)},

    {id: 'demo-blog-pr', projectKey: WORKSPACES.blog, title: '博客暗色模式配色调整', status: 'completed', running: false, updatedAt: ago(18)},
    {id: 'demo-blog-toc', projectKey: WORKSPACES.blog, title: '文章目录生成脚本', status: 'completed', running: false, updatedAt: agoH(5)},
    {id: 'demo-blog-h1', projectKey: WORKSPACES.blog, title: '旧文章迁移到新目录结构', status: 'completed', running: false, updatedAt: agoH(26)},
    {id: 'demo-blog-h2', projectKey: WORKSPACES.blog, title: 'RSS 订阅输出修复', status: 'completed', running: false, updatedAt: agoH(50)},
    {id: 'demo-blog-h3', projectKey: WORKSPACES.blog, title: '首页加载速度优化', status: 'completed', running: false, updatedAt: agoH(74)},
    {id: 'demo-blog-h4', projectKey: WORKSPACES.blog, title: '图片懒加载与占位色', status: 'completed', running: false, updatedAt: agoH(98)},
    {id: 'demo-blog-h5', projectKey: WORKSPACES.blog, title: '评论区样式整理', status: 'cancelled', running: false, updatedAt: agoH(122)},
    {id: 'demo-blog-h6', projectKey: WORKSPACES.blog, title: '站点地图生成', status: 'completed', running: false, updatedAt: agoH(146)},

    {id: 'demo-board-report', projectKey: WORKSPACES.board, title: '月度报表导出功能', status: 'completed', running: false, updatedAt: ago(70)},
    {id: 'demo-board-chart', projectKey: WORKSPACES.board, title: '自然语言查询助手', status: 'completed', running: false, updatedAt: agoH(6)},
    {id: 'demo-board-h1', projectKey: WORKSPACES.board, title: '图表主题色统一', status: 'completed', running: false, updatedAt: agoH(30)}
  ];

  // 子代理会话（不单独出现在侧栏会话列表中，由父会话的 navigation.subagents 关联）
  const subagentSessions = [
    {id: 'demo-nebula-sub-code', parentId: 'demo-nebula-running', title: '排查虚拟滚动库兼容性', status: 'completed'},
    {id: 'demo-nebula-sub-i18n', parentId: 'demo-nebula-multilang', title: '扫描未国际化文案', status: 'completed'}
  ];

  // -------------------------------------------------------------------------
  // 工作区文件（供文件预览 / 文件树 / @ 引用 / diff 使用）
  // -------------------------------------------------------------------------
  const files = {
    [WORKSPACES.nebula]: {
      'package.json': JSON.stringify({
        name: 'nebula-shop-admin',
        version: '2.8.0',
        private: true,
        scripts: {dev: 'vite', build: 'tsc -b && vite build', lint: 'eslint . --max-warnings=0', test: 'vitest run'},
        dependencies: {
          '@tanstack/react-query': '^5.62.0',
          '@tanstack/react-virtual': '^3.11.0',
          react: '^18.3.1',
          'react-dom': '^18.3.1',
          'react-router-dom': '^6.28.0'
        }
      }, null, 2) + '\n',
      'README.md': [
        '# 星云商城 · 管理后台',
        '',
        '面向运营团队的商品、订单与营销管理后台。',
        '',
        '## 本地开发',
        '',
        '```bash',
        'pnpm install',
        'pnpm dev        # 启动开发服务器',
        'pnpm test       # 运行单元测试',
        'pnpm build      # 产物构建',
        '```',
        '',
        '## 目录结构',
        '',
        '- `src/pages` : 页面级组件（订单 / 商品 / 营销）',
        '- `src/api` : 请求封装与接口类型',
        '- `src/utils` : 通用工具',
        '- `scripts` : 数据导入与维护脚本',
        '',
        '> 演示数据：本仓库内容为虚构示例。'
      ].join('\n') + '\n',
      'src/pages/orders/OrderTable.tsx': [
        "import {useMemo, useState} from 'react';",
        "import {useQuery} from '@tanstack/react-query';",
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
        '',
        '  // 每次筛选条件变化都会重新请求第一页；未做防抖与虚拟滚动',
        '  const query = useQuery({',
        "    queryKey: ['orders', status, keyword, page, pageSize],",
        '    queryFn: () => fetchOrders({status, keyword, page, pageSize}),',
        '    keepPreviousData: true',
        '  });',
        '',
        '  const rows = useMemo(() => query.data?.list ?? [], [query.data]);',
        '',
        '  if (query.isLoading) return <div className="order-table-loading">加载中…</div>;',
        '  if (query.isError) return <div className="order-table-error">订单加载失败</div>;',
        '',
        '  return (',
        '    <div className="order-table">',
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
        '        <tbody>',
        '          {rows.map((row) => (',
        '            <tr key={row.id}>',
        '              <td>{row.orderNo}</td>',
        '              <td>{row.buyerName}</td>',
        '              <td>{formatAmount(row.amountCents)}</td>',
        '              <td>{row.statusLabel}</td>',
        '              <td>{row.createdAt}</td>',
        '            </tr>',
        '          ))}',
        '        </tbody>',
        '      </table>',
        '      <div className="order-pager">',
        '        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>',
        '        <span>第 {page} 页</span>',
        '        <button onClick={() => setPage(page + 1)}>下一页</button>',
        '      </div>',
        '    </div>',
        '  );',
        '}',
        ''
      ].join('\n'),
      'src/pages/orders/OrderTable.test.tsx': [
        "import {render, screen} from '@testing-library/react';",
        "import {describe, expect, it, vi} from 'vitest';",
        "import {OrderTable} from './OrderTable';",
        '',
        "vi.mock('../../api/orders', () => ({",
        '  fetchOrders: vi.fn()',
        '}));',
        '',
        "describe('OrderTable', () => {",
        "  it('renders first page of orders', async () => {",
        '    // 演示数据：个位数订单，断言表头与首行',
        '    render(<OrderTable />);',
        "    expect(await screen.findByText('订单号')).toBeTruthy();",
        '  });',
        '});',
        ''
      ].join('\n'),
      'src/api/orders.ts': [
        'export interface OrderRow {',
        '  id: string;',
        '  orderNo: string;',
        '  buyerName: string;',
        '  amountCents: number;',
        '  statusLabel: string;',
        '  createdAt: string;',
        '}',
        '',
        'export interface OrderQuery {',
        '  status?: string;',
        '  keyword?: string;',
        '  page?: number;',
        '  pageSize?: number;',
        '}',
        '',
        'export interface OrderPage {',
        '  list: OrderRow[];',
        '  total: number;',
        '  page: number;',
        '  pageSize: number;',
        '}',
        '',
        'export async function fetchOrders(query: OrderQuery): Promise<OrderPage> {',
        '  const params = new URLSearchParams();',
        '  if (query.status) params.set("status", query.status);',
        '  if (query.keyword) params.set("keyword", query.keyword);',
        '  params.set("page", String(query.page ?? 1));',
        '  params.set("pageSize", String(query.pageSize ?? 20));',
        '  const response = await fetch(`/api/orders?${params.toString()}`);',
        '  if (!response.ok) throw new Error(`orders request failed: ${response.status}`);',
        '  return response.json();',
        '}',
        ''
      ].join('\n'),
      'src/api/payments/callback.ts': [
        "import {verifySignature} from '../crypto';",
        '',
        'export async function handlePaymentCallback(payload: unknown, signature: string) {',
        '  if (!verifySignature(payload, signature)) {',
        "    return {code: 'SIGN_INVALID', ok: false};",
        '  }',
        '  // TODO: 幂等键与重试队列（演示占位）',
        "  return {code: 'OK', ok: true};",
        '}',
        ''
      ].join('\n'),
      'src/pages/product/Detail.tsx': [
        "import {useQuery} from '@tanstack/react-query';",
        "import {fetchProduct} from '../../api/products';",
        '',
        'export function ProductDetail({productId}: {productId: string}) {',
        '  const query = useQuery([\'product\', productId], () => fetchProduct(productId));',
        '  if (query.isLoading) return <div>加载中…</div>;',
        '  if (!query.data) return <div>商品不存在</div>;',
        '  return (',
        '    <section className="product-detail">',
        '      <h1>{query.data.name}</h1>',
        '      <p className="price">{query.data.price}</p>',
        '      <p className="desc">{query.data.description}</p>',
        '    </section>',
        '  );',
        '}',
        ''
      ].join('\n'),
      'src/utils/format.ts': [
        'export function formatAmount(cents: number): string {',
        '  return (cents / 100).toFixed(2);',
        '}',
        '',
        'export function formatPercent(value: number): string {',
        '  return `${(value * 100).toFixed(1)}%`;',
        '}',
        ''
      ].join('\n'),
      'scripts/import-csv.js': [
        '#!/usr/bin/env node',
        '// CSV 批量导入（支持 --dry-run 预演）',
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        '',
        'const args = process.argv.slice(2);',
        "const dryRun = args.includes('--dry-run');",
        "const input = args.find((arg) => !arg.startsWith('--')) || 'data/import.csv';",
        '',
        'if (!fs.existsSync(input)) {',
        '  console.error(`输入文件不存在：${input}`);',
        '  process.exit(1);',
        '}',
        '',
        "const rows = fs.readFileSync(input, 'utf8').trim().split('\\n');",
        'console.log(`共 ${rows.length} 行${dryRun ? "（预演模式，不写入数据库）" : ""}`);',
        '',
        'if (!dryRun) {',
        '  console.log(`写入 ${path.basename(input)} 完成`);',
        '}',
        ''
      ].join('\n'),
      'scripts/legacy-import.js': [
        '#!/usr/bin/env node',
        '// 旧版导入脚本（已被 scripts/import-csv.js 取代）',
        "import {Database} from './shared/database.js';",
        '',
        'const db = new Database();',
        'await db.connect();',
        'await db.importLegacyCsv(process.argv[2]);',
        'await db.close();',
        ''
      ].join('\n'),
      'docs/architecture.md': [
        '# 架构说明',
        '',
        '## 页面层',
        '',
        '- `pages/orders`：订单列表与详情',
        '- `pages/product`：商品管理',
        '',
        '## 数据层',
        '',
        '- `api/*` 统一使用 `fetch` 封装',
        '- 列表请求统一带 `page` / `pageSize`',
        '',
        '## 性能约定',
        '',
        '- 大列表启用虚拟滚动（`@tanstack/react-virtual`）',
        '- 筛选输入统一 300ms 防抖',
        ''
      ].join('\n')
    },
    [WORKSPACES.blog]: {
      'package.json': JSON.stringify({
        name: 'wenji-blog',
        version: '1.4.0',
        private: true,
        scripts: {dev: 'vite', build: 'vite build', preview: 'vite preview'}
      }, null, 2) + '\n',
      'README.md': [
        '# 文记 · 个人博客',
        '',
        '一个轻量静态博客，支持 Markdown 文章与浅色 / 深色两套主题。',
        '',
        '- 主题配色集中定义在 `src/theme.css` 与 `src/theme-dark.css`',
        '- 文章位于 `content/posts/`',
        ''
      ].join('\n') + '\n',
      'src/theme.css': [
        ':root {',
        '  --bg: #f7f7f5;',
        '  --fg: #1f2328;',
        '  --muted: #6b7280;',
        '  --accent: #3b82f6;',
        '  --border: #e5e7eb;',
        '  --code-bg: #f1f5f9;',
        '}',
        '',
        'body {',
        '  background: var(--bg);',
        '  color: var(--fg);',
        '  font-family: "PingFang SC", system-ui, sans-serif;',
        '  line-height: 1.75;',
        '}',
        '',
        'a { color: var(--accent); }',
        ''
      ].join('\n'),
      'src/theme-dark.css': [
        '[data-theme="dark"] {',
        '  --bg: #0f1115;',
        '  --fg: #e6e8eb;',
        '  --muted: #9aa3af;',
        '  --accent: #7aa2f7;',
        '  --border: #262a33;',
        '  --code-bg: #161a22;',
        '}',
        ''
      ].join('\n'),
      'scripts/gen-toc.mjs': [
        '#!/usr/bin/env node',
        '// 扫描 content/posts/*.md，为每篇文章生成目录（toc.json）',
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        '',
        "const dir = 'content/posts';",
        "const out = [];",
        "for (const name of fs.readdirSync(dir)) {",
        "  if (!name.endsWith('.md')) continue;",
        "  const text = fs.readFileSync(path.join(dir, name), 'utf8');",
        '  const headings = text',
        "    .split('\\n')",
        "    .filter((line) => /^#{2,3}\\s/.test(line))",
        "    .map((line) => line.replace(/^#{2,3}\\s+/, '').trim());",
        '  out.push({file: name, headings});',
        '}',
        "fs.writeFileSync('content/toc.json', JSON.stringify(out, null, 2));",
        'console.log(`已生成 ${out.length} 篇文章的目录`);',
        ''
      ].join('\n'),
      'content/posts/hello-world.md': [
        '# 你好，世界',
        '',
        '## 为什么写博客',
        '',
        '记录学习过程，也整理自己的思路。',
        '',
        '## 最近在做',
        '',
        '- 整理旧文章目录',
        '- 调整深色模式配色',
        ''
      ].join('\n')
    },
    [WORKSPACES.board]: {
      'package.json': JSON.stringify({
        name: 'data-board',
        version: '0.9.2',
        private: true,
        scripts: {dev: 'vite', build: 'vite build', test: 'vitest run'}
      }, null, 2) + '\n',
      'README.md': '# 数据看板\n\n面向运营的指标看板，支持月度报表导出。\n',
      'src/report/export.ts': [
        'export interface MonthlyRow {',
        '  month: string;',
        '  orders: number;',
        '  gmvCents: number;',
        '}',
        '',
        'export function toCsv(rows: MonthlyRow[]): string {',
        "  const header = ['month', 'orders', 'gmv'];",
        '  const lines = rows.map((r) => [r.month, r.orders, (r.gmvCents / 100).toFixed(2)].join(","));',
        '  return [header.join(","), ...lines].join("\\n");',
        '}',
        ''
      ].join('\n'),
      'src/queries/monthly.sql': [
        '-- 月度经营概览（演示 SQL）',
        'SELECT',
        '  DATE_FORMAT(o.created_at, "%Y-%m") AS month,',
        '  COUNT(*) AS orders,',
        '  SUM(o.amount_cents) AS gmv_cents',
        'FROM orders o',
        'WHERE o.created_at >= ?',
        'GROUP BY month',
        'ORDER BY month;',
        ''
      ].join('\n')
    }
  };

  // -------------------------------------------------------------------------
  // Git 状态（每个工作区一份；静态演示仓库）
  // -------------------------------------------------------------------------
  const ORDER_TABLE_AFTER = [
    "import {useEffect, useMemo, useState} from 'react';",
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
    '  // 大列表启用虚拟滚动，只渲染可视区域的 20 行',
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

  const ORDER_TABLE_BEFORE = files[WORKSPACES.nebula]['src/pages/orders/OrderTable.tsx'];

  const git = {
    [WORKSPACES.nebula]: {
      root: WORKSPACES.nebula,
      repo: {
        root: WORKSPACES.nebula,
        branch: 'feature/order-perf',
        detached: false,
        unborn: false,
        head: '7c4a91e',
        upstream: 'origin/feature/order-perf',
        ahead: 2,
        behind: 0,
        unpublished: false,
        state: 'ahead'
      },
      operation: {kind: '', conflicts: 0},
      files: {
        unstaged: [
          {path: 'src/pages/orders/OrderTable.tsx', status: 'M', additions: 42, deletions: 6, binary: false, untracked: false},
          {path: 'src/pages/orders/OrderTable.test.tsx', status: 'U', additions: 96, deletions: 0, binary: false, untracked: true, untrackedDir: false},
          {path: 'scripts/import-csv.js', status: 'M', additions: 18, deletions: 2, binary: false, untracked: false}
        ],
        staged: [
          {path: 'src/api/orders.ts', status: 'M', additions: 12, deletions: 3, binary: false}
        ],
        conflicted: []
      },
      totals: {unstaged: 3, staged: 1, conflicted: 0, additions: 168, deletions: 11},
      truncated: false,
      diffs: {
        'src/pages/orders/OrderTable.tsx': {scope: 'unstaged', before: ORDER_TABLE_BEFORE, after: ORDER_TABLE_AFTER, note: ''},
        'src/pages/orders/OrderTable.test.tsx': {scope: 'untracked', before: '', after: files[WORKSPACES.nebula]['src/pages/orders/OrderTable.test.tsx'], note: ''},
        'scripts/import-csv.js': {
          scope: 'unstaged',
          before: files[WORKSPACES.nebula]['scripts/import-csv.js'].replace("const dryRun = args.includes('--dry-run');", 'const dryRun = false;'),
          after: files[WORKSPACES.nebula]['scripts/import-csv.js'],
          note: ''
        },
        'src/api/orders.ts': {
          scope: 'staged',
          before: files[WORKSPACES.nebula]['src/api/orders.ts'].replace('params.set("pageSize", String(query.pageSize ?? 20));', 'params.set("pageSize", "100");'),
          after: files[WORKSPACES.nebula]['src/api/orders.ts'],
          note: ''
        }
      },
      log: [
        {sha: '7c4a91e9d3b2a1c4e5f60718293a4b5c6d7e8f90', short: '7c4a91e', author: 'demo-builder', date: Math.floor(agoH(0.4) / 1000), subject: 'feat: 订单列表增加虚拟滚动与防抖筛选', isHead: true},
        {sha: 'c2b8d3f4e5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0', short: 'c2b8d3f', author: 'demo-builder', date: Math.floor(agoH(0.9) / 1000), subject: 'feat: 拆分订单查询参数构造', isHead: false},
        {sha: '91ab0c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b', short: '91ab0c2', author: 'demo-builder', date: Math.floor(agoH(26) / 1000), subject: 'chore: 升级依赖并锁定 React 18.3.1', isHead: false},
        {sha: '4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e', short: '4d5e6f7', author: 'demo-builder', date: Math.floor(agoH(50) / 1000), subject: 'fix: 修复导出按钮的权限判断', isHead: false},
        {sha: '0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b', short: '0a1b2c3', author: 'demo-builder', date: Math.floor(agoH(74) / 1000), subject: 'docs: 补充接口错误码说明', isHead: false}
      ],
      ahead: 2,
      branches: [
        {name: 'feature/order-perf', current: true, upstream: 'origin/feature/order-perf', occupiedBy: ''},
        {name: 'main', current: false, upstream: 'origin/main', occupiedBy: ''},
        {name: 'feature/i18n', current: false, upstream: 'origin/feature/i18n', occupiedBy: ''},
        {name: 'fix/export-permission', current: false, upstream: '', occupiedBy: ''}
      ],
      pr: {
        available: true,
        reason: '',
        message: '',
        pr: {
          number: 128,
          title: '优化订单列表分页性能（虚拟滚动 + 防抖查询）',
          state: 'OPEN',
          url: 'https://github.com/demo-nebula/nebula-shop/pull/128',
          headRefName: 'feature/order-perf',
          baseRefName: 'main',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: 'REVIEW_REQUIRED',
          updatedAt: '2026-12-30T08:20:00Z',
          checks: {
            state: 'passing',
            failing: [],
            pending: [],
            passed: [
              {name: 'build (ubuntu-latest)', workflow: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', url: 'https://github.com/demo-nebula/nebula-shop/actions/runs/1001'},
              {name: 'test (ubuntu-latest)', workflow: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', url: 'https://github.com/demo-nebula/nebula-shop/actions/runs/1001'},
              {name: 'test (macos-latest)', workflow: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', url: 'https://github.com/demo-nebula/nebula-shop/actions/runs/1001'}
            ],
            neutral: []
          }
        }
      },
      branchCompare: {
        status: 'ready',
        baseRef: 'origin/main',
        commitsAhead: 2,
        files: [
          {path: 'src/pages/orders/OrderTable.tsx', status: 'M', additions: 42, deletions: 6, binary: false},
          {path: 'src/api/orders.ts', status: 'M', additions: 12, deletions: 3, binary: false},
          {path: 'src/pages/orders/OrderTable.test.tsx', status: 'A', additions: 96, deletions: 0, binary: false}
        ],
        total: 3
      }
    },
    [WORKSPACES.blog]: {
      root: WORKSPACES.blog,
      repo: {
        root: WORKSPACES.blog,
        branch: 'main',
        detached: false,
        unborn: false,
        head: 'b1c2d3e',
        upstream: 'origin/main',
        ahead: 0,
        behind: 0,
        unpublished: false,
        state: 'uptodate'
      },
      operation: {kind: '', conflicts: 0},
      files: {
        unstaged: [
          {path: 'src/theme.css', status: 'M', additions: 22, deletions: 8, binary: false, untracked: false}
        ],
        staged: [],
        conflicted: []
      },
      totals: {unstaged: 1, staged: 0, conflicted: 0, additions: 22, deletions: 8},
      truncated: false,
      diffs: {
        'src/theme.css': {
          scope: 'unstaged',
          before: files[WORKSPACES.blog]['src/theme.css'].replace('--accent: #3b82f6;', '--accent: #2563eb;'),
          after: files[WORKSPACES.blog]['src/theme.css'],
          note: ''
        }
      },
      log: [
        {sha: 'b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0', short: 'b1c2d3e', author: 'demo-writer', date: Math.floor(agoH(30) / 1000), subject: 'feat: 新增深色主题配色变量', isHead: true},
        {sha: 'a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0', short: 'a9b8c7d', author: 'demo-writer', date: Math.floor(agoH(54) / 1000), subject: 'chore: 整理文章目录', isHead: false},
        {sha: 'f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d', short: 'f0e1d2c', author: 'demo-writer', date: Math.floor(agoH(80) / 1000), subject: 'fix: 修正 RSS 输出路径', isHead: false}
      ],
      ahead: 0,
      branches: [
        {name: 'main', current: true, upstream: 'origin/main', occupiedBy: ''},
        {name: 'draft/tech-review', current: false, upstream: '', occupiedBy: ''}
      ],
      pr: {available: true, reason: '', message: '', pr: null},
      branchCompare: {status: 'ready', baseRef: 'origin/main', commitsAhead: 0, files: [], total: 0}
    },
    [WORKSPACES.board]: {
      root: WORKSPACES.board,
      repo: {
        root: WORKSPACES.board,
        branch: 'main',
        detached: false,
        unborn: false,
        head: 'd4e5f6a',
        upstream: 'origin/main',
        ahead: 1,
        behind: 0,
        unpublished: false,
        state: 'ahead'
      },
      operation: {kind: '', conflicts: 0},
      files: {unstaged: [], staged: [], conflicted: []},
      totals: {unstaged: 0, staged: 0, conflicted: 0, additions: 0, deletions: 0},
      truncated: false,
      diffs: {},
      log: [
        {sha: 'd4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3', short: 'd4e5f6a', author: 'demo-dev', date: Math.floor(agoH(3) / 1000), subject: 'feat: 月度报表支持 CSV 导出', isHead: true},
        {sha: 'e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', short: 'e7f8a9b', author: 'demo-dev', date: Math.floor(agoH(28) / 1000), subject: 'chore: 增加月度查询 SQL', isHead: false},
        {sha: 'a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1', short: 'a2b3c4d', author: 'demo-dev', date: Math.floor(agoH(52) / 1000), subject: 'fix: 修复看板筛选后图表不刷新', isHead: false}
      ],
      ahead: 1,
      branches: [
        {name: 'main', current: true, upstream: 'origin/main', occupiedBy: ''}
      ],
      pr: {
        available: true,
        reason: '',
        message: '',
        pr: {
          number: 42,
          title: '月度报表导出功能',
          state: 'OPEN',
          url: 'https://github.com/demo-board/data-board/pull/42',
          headRefName: 'main',
          baseRefName: 'main',
          isDraft: true,
          mergeable: 'UNKNOWN',
          reviewDecision: '',
          updatedAt: '2026-12-30T02:10:00Z',
          checks: {
            state: 'pending',
            failing: [],
            pending: [
              {name: 'test (ubuntu-latest)', workflow: 'CI', status: 'IN_PROGRESS', conclusion: '', url: 'https://github.com/demo-board/data-board/actions/runs/2001'}
            ],
            passed: [
              {name: 'build (ubuntu-latest)', workflow: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', url: 'https://github.com/demo-board/data-board/actions/runs/2001'}
            ],
            neutral: []
          }
        }
      },
      branchCompare: {
        status: 'ready',
        baseRef: 'origin/main',
        commitsAhead: 1,
        files: [
          {path: 'src/report/export.ts', status: 'M', additions: 34, deletions: 5, binary: false},
          {path: 'src/queries/monthly.sql', status: 'A', additions: 10, deletions: 0, binary: false}
        ],
        total: 2
      }
    }
  };

  // -------------------------------------------------------------------------
  // 模型 / 运行模式 / 技能 / 命令（/api/execution/options）
  // -------------------------------------------------------------------------
  const PARAM_CONTEXT = {
    id: 'context', name: '上下文', cycleable: true, boolean: false,
    options: [{value: '200k', label: '200K'}, {value: '1m', label: '1M'}]
  };
  const PARAM_REASONING = {
    id: 'reasoning', name: '推理深度', cycleable: false, boolean: false,
    options: [
      {value: 'low', label: 'Low'}, {value: 'medium', label: 'Medium'}, {value: 'high', label: 'High'},
      {value: 'xhigh', label: 'Extra High'}, {value: 'max', label: 'Max'}
    ]
  };
  const PARAM_FAST = {
    id: 'fast', name: 'Fast', cycleable: false, boolean: true,
    options: [{value: 'false', label: '关闭'}, {value: 'true', label: '开启'}]
  };

  const options = {
    available: true,
    error: '',
    modes: [
      {id: 'agent', label: 'Agent', hint: '默认执行：读写文件、运行命令'},
      {id: 'plan', label: 'Plan', hint: '只读规划：先调研并给出计划'},
      {id: 'debug', label: 'Debug', hint: '调试：结合运行轨迹系统排查问题'},
      {id: 'multitask', label: 'Multitask', hint: '多任务：并行运行并协调多个任务'},
      {id: 'ask', label: 'Ask', hint: '只读问答：解释代码与方案'}
    ],
    defaultModelId: 'claude-sonnet-5-6',
    models: [
      {
        id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', tagline: '均衡的日常编码首选', maxModeOnly: false,
        parameters: [PARAM_CONTEXT, PARAM_REASONING, PARAM_FAST],
        defaults: [{id: 'context', value: '200k'}, {id: 'reasoning', value: 'high'}, {id: 'fast', value: 'false'}],
        variants: []
      },
      {
        id: 'claude-opus-5-6', name: 'Claude Opus 5.6', tagline: '复杂任务与长链推理', maxModeOnly: false,
        parameters: [PARAM_CONTEXT, PARAM_REASONING, PARAM_FAST],
        defaults: [{id: 'context', value: '1m'}, {id: 'reasoning', value: 'xhigh'}, {id: 'fast', value: 'false'}],
        variants: []
      },
      {
        id: 'claude-fable-5-2', name: 'Claude Fable 5.2', tagline: '写作、创意与长文整理', maxModeOnly: false,
        parameters: [PARAM_CONTEXT, PARAM_REASONING, PARAM_FAST],
        defaults: [{id: 'context', value: '200k'}, {id: 'reasoning', value: 'medium'}, {id: 'fast', value: 'false'}],
        variants: []
      },
      {
        id: 'gpt-5-2-codex', name: 'GPT-5.2-Codex', tagline: '代码专用模型', maxModeOnly: false,
        parameters: [PARAM_CONTEXT, PARAM_REASONING, PARAM_FAST],
        defaults: [{id: 'context', value: '200k'}, {id: 'reasoning', value: 'high'}, {id: 'fast', value: 'false'}],
        variants: []
      },
      {
        id: 'gemini-3-pro', name: 'Gemini 3 Pro', tagline: '超大上下文与多模态', maxModeOnly: false,
        parameters: [PARAM_CONTEXT, PARAM_REASONING, PARAM_FAST],
        defaults: [{id: 'context', value: '1m'}, {id: 'reasoning', value: 'high'}, {id: 'fast', value: 'false'}],
        variants: []
      }
    ],
    skills: [
      {name: 'release-notes', qualifiedName: 'workspace:release-notes', description: '按提交记录整理发布说明', source: 'workspace', sourceLabel: '工作区'},
      {name: 'create-skill', qualifiedName: 'user:create-skill', description: '引导创建一个新的 Agent Skill', source: 'user', sourceLabel: '用户'},
      {name: 'web-design', qualifiedName: 'plugin:web-design', description: '网页视觉与交互设计规范', source: 'plugin', sourceLabel: '插件'}
    ],
    commands: [
      {name: 'fix', description: '定位并修复当前报错', scope: 'workspace', sourceLabel: '工作区'},
      {name: 'review', description: '对当前改动做一次代码审查', scope: 'workspace', sourceLabel: '工作区'},
      {name: 'release', description: '按流程提交、打标签并发布', scope: 'user', sourceLabel: '用户'}
    ]
  };

  // -------------------------------------------------------------------------
  // 服务端同步的设置（初始值；PUT 由 mock 处理）
  // -------------------------------------------------------------------------
  const settings = {
    version: 3,
    updatedAt: ago(12),
    values: {
      layout: {
        version: 1,
        groups: [{id: 'grp-core', name: '核心产品'}],
        assignments: {
          [WORKSPACES.nebula]: 'grp-core',
          [WORKSPACES.board]: 'grp-core'
        },
        pinned: [WORKSPACES.nebula],
        orders: {},
        pinnedSessions: {
          'demo-blog-pr': {
            id: 'demo-blog-pr',
            projectKey: WORKSPACES.blog,
            projectName: 'blog',
            title: '博客暗色模式配色调整',
            updatedAt: ago(18),
            status: 'completed',
            running: false
          }
        },
        sessionNames: {},
        sessionOriginalTitles: {},
        expandedPinnedSessions: [],
        expandedSessionSubagents: [],
        collapsedProjects: [],
        collapsedGroups: []
      },
      theme: 'light',
      conversationDensity: 'balanced',
      voiceButtons: {input: true, chat: true},
      sidebarWidth: 294,
      sidebar: true
    }
  };

  // -------------------------------------------------------------------------
  // 导出世界骨架
  // -------------------------------------------------------------------------
  window.__DEMO__ = {
    NOW,
    WORKSPACES,
    HOST,
    projects,
    sessions,
    subagentSessions,
    files,
    git,
    options,
    settings,
    voice: {available: true, voiceChat: true, voiceId: 'ara'},
    conversations: {},           // conversations.js 填充
    // 运行期状态（mock.js 使用）
    runtime: {
      revision: new Map(),        // conversationId -> number
      running: new Map(),         // conversationId -> {timers:[], runId, step}
      queueRevisions: new Map(),
      authed: null,               // 由 mock 的登录逻辑维护
      attachmentSeq: 0
    },
    helpers: {
      ago,
      agoH,
      tf,
      emptyTextField,
      sessionById(id) {
        return sessions.find((item) => item.id === id) || null;
      },
      projectByKey(key) {
        return projects.find((item) => item.key === key) || null;
      },
      conversationWorkspace(id) {
        const conv = window.__DEMO__.conversations[id];
        return (conv && conv.trace && conv.trace.conversation && conv.trace.conversation.workspace) || '';
      },
      projectKeyOfSession(id) {
        const conv = window.__DEMO__.conversations[id];
        if (conv && conv.projectKey) return conv.projectKey;
        const session = this.sessionById(id);
        return session ? session.projectKey : '';
      }
    }
  };
})();
