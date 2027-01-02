import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ARCHIVE_TOPIC_NAME,
  BotMemoryError,
  HISTORY_LIMIT_DEFAULT,
  HISTORY_LIMIT_MAX,
  MEMORY_CHAR_LIMIT,
  MEMORY_ENTRY_TEXT_MAX,
  MEMORY_HEADER,
  MEMORY_HISTORY_DAYS,
  MEMORY_HISTORY_MAX,
  MEMORY_LINE_LIMIT,
  SECRET_PLACEHOLDER,
  TOPIC_FILE_LIMIT,
  TOPIC_FILE_MAX,
  VERSION_CACHE_LIMIT,
  addEntry,
  appendHistory,
  applyMemoryChange,
  archiveEntries,
  deleteEntry,
  diffLines,
  dynamicFence,
  editEntry,
  entryId,
  forgetBotCache,
  formatEntry,
  insertEntry,
  listTopics,
  normalizeFactText,
  normalizeMemory,
  parseMemory,
  pruneHistory,
  putMemory,
  readHistory,
  readMemory,
  readTopic,
  redactLine,
  redactSecretLines,
  rememberVersion,
  scanSecretLine,
  sha16,
  syncExternalMemory,
  undoHistoryEntry,
  validDateString,
  versionByHash,
  writeMemoryAtomic,
  writeTopic
} from '../control/bot-memory.js';

const DESC = 'One line per fact, newest first. Longer notes go in memory/<topic>.md.';

// Windows 不支持 POSIX 权限位（0600/0700），文件模式断言只在类 Unix 平台执行。
function assertMode(target, expected) {
  if (process.platform === 'win32') return;
  assert.equal(fs.statSync(target).mode & 0o777, expected, `mode of ${target}`);
}

const SAMPLE_MEMORY = [
  '# Memory',
  '',
  DESC,
  '',
  '- 2026-12-31：magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。 · from: 会话 · #72 根因分析',
  '- 2026-12-28：发布前必须先在 darwin-arm64 本机实测通过，再构建其余平台。 · from: 手动添加',
  '- 2026-12-20：owner 决定：issue 值班只做只读分析，评论需批准。',
  '- 2026-11-30：历史无来源条目示例。',
  ''
].join('\n');

function makeBot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-memory-'));
  t.after(() => {
    forgetBotCache(dir);
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return dir;
}

function memPath(dir) {
  return path.join(dir, 'MEMORY.md');
}

function historyPath(dir) {
  return path.join(dir, 'memory-history.json');
}

function readMemFile(dir) {
  return fs.readFileSync(memPath(dir), 'utf8');
}

function readHistFile(dir) {
  return JSON.parse(fs.readFileSync(historyPath(dir), 'utf8'));
}

function expectError(fn, status, code) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof BotMemoryError, `expected BotMemoryError, got ${caught}`);
  assert.equal(caught.status, status, `status for ${caught.code || caught.message}`);
  assert.equal(caught.code, code, `code (status ${caught.status})`);
  return caught;
}

async function expectErrorAsync(fn, status, code) {
  let caught = null;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof BotMemoryError, `expected BotMemoryError, got ${caught}`);
  assert.equal(caught.status, status);
  assert.equal(caught.code, code);
  return caught;
}

function memoryWithFacts(count, text = 'x') {
  const lines = [MEMORY_HEADER.trimEnd(), ''];
  for (let i = 0; i < count; i++) {
    const day = String((i % 28) + 1).padStart(2, '0');
    lines.push(`- 2026-01-${day}：${text} ${i}`);
  }
  return `${lines.join('\n')}\n`;
}

// 构造规范化后恰好 target 字符的单事实 MEMORY（规范形 = 头行 + 空行 + 事实行 + 换行）。
function memoryWithChars(target) {
  const prefix = '- 2026-01-01：';
  const pad = target - MEMORY_HEADER.length - 1 - prefix.length - 1;
  assert.ok(pad > 0, 'target too small');
  return `${MEMORY_HEADER}\n${prefix}${'x'.repeat(pad)}\n`;
}

// ---------------------------------------------------------------------------
// 常量 / 基础函数
// ---------------------------------------------------------------------------

test('constants match the design numbers and fixed header', () => {
  assert.equal(MEMORY_LINE_LIMIT, 200);
  assert.equal(MEMORY_CHAR_LIMIT, 16000);
  assert.equal(MEMORY_ENTRY_TEXT_MAX, 500);
  assert.equal(TOPIC_FILE_MAX, 16000);
  assert.equal(TOPIC_FILE_LIMIT, 50);
  assert.equal(MEMORY_HISTORY_DAYS, 90);
  assert.equal(MEMORY_HISTORY_MAX, 1000);
  assert.equal(VERSION_CACHE_LIMIT, 16);
  assert.equal(ARCHIVE_TOPIC_NAME, 'archive.md');
  assert.equal(SECRET_PLACEHOLDER, '[line left out: it looked like it held a secret]');
  assert.equal(MEMORY_HEADER, `# Memory\n\n${DESC}\n`);
  assert.equal(HISTORY_LIMIT_DEFAULT, 30);
  assert.equal(HISTORY_LIMIT_MAX, 100);
});

test('sha16 returns the first 16 hex chars of sha256', () => {
  assert.equal(sha16('abc'), 'ba7816bf8f01cfea');
  assert.equal(sha16(''), 'e3b0c44298fc1c14');
  assert.equal(sha16('你好'), sha16(Buffer.from('你好', 'utf8').toString('utf8')));
  assert.notEqual(sha16('a'), sha16('b'));
});

// ---------------------------------------------------------------------------
// 动态围栏
// ---------------------------------------------------------------------------

test('dynamicFence grows past the longest run of > lines', () => {
  assert.deepEqual(dynamicFence('plain text'), {open: '<<<', close: '>>>', length: 3});
  assert.deepEqual(dynamicFence('a\n>>>\nb'), {open: '<<<<', close: '>>>>', length: 4});
  assert.deepEqual(dynamicFence('>>>>'), {open: '<<<<<', close: '>>>>>', length: 5});
  assert.equal(dynamicFence(Array(10).fill('>').join('\n')).length, 11);
  // 单行 `> > >`：行首连续 `>` 为 1 → 长度 3（按行首计数，测试固定此语义）
  assert.equal(dynamicFence('> > >').length, 3);
  // 3 行都以 `>` 开头（每行 1 个）→ 3 + 1 = 4
  assert.equal(dynamicFence('> a\n> b\n> c').length, 4);
  // 2 行 `>>`：2 + 2 + 1 = 5
  assert.equal(dynamicFence('>>\n>>').length, 3);
  // 行首空白也计数（保守，防止缩进绕过）
  assert.equal(dynamicFence('  >>>').length, 4);
});

test('dynamicFence escape attempts never close the fence early', () => {
  const contents = [
    '>>>',
    '>>>>',
    '> > >',
    Array(10).fill('>').join('\n'),
    '>>>\n>>>>\n>>>',
    Array(5).fill('>>>').join('\n'),
    'prefix >>> suffix',
    '> a\n>> b\n>>> c',
    'a\n\n>>>>>>>>>>\n\nb'
  ];
  for (const content of contents) {
    const {open, close} = dynamicFence(content);
    const lines = [`${open}`, ...content.split('\n'), `${close}`];
    const closingIndexes = [];
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].startsWith(close)) closingIndexes.push(i);
    }
    assert.deepEqual(closingIndexes, [lines.length - 1], `unique closing for ${JSON.stringify(content)}`);
    assert.equal(close.length, open.length);
    assert.equal(close, '>'.repeat(open.length));
  }
});

// ---------------------------------------------------------------------------
// 文本归一化 / formatEntry
// ---------------------------------------------------------------------------

test('normalizeFactText strips date/source, folds whitespace and only lowercases ASCII', () => {
  assert.equal(normalizeFactText('2026-12-31：Hello  World'), 'hello world');
  assert.equal(normalizeFactText('2026-12-31: Foo\tBar'), 'foo bar');
  assert.equal(normalizeFactText('2026-12-31 Foo\u3000Bar'), 'foo bar');
  assert.equal(normalizeFactText('Foo\n Bar'), 'foo bar');
  assert.equal(normalizeFactText('Foo Bar · from: AI 整理'), 'foo bar');
  assert.equal(normalizeFactText('  ABC 你好  '), 'abc 你好');
  assert.equal(normalizeFactText('ÄÖÜ'), 'ÄÖÜ');
  // 非法日期不剥前缀
  assert.equal(normalizeFactText('2026-13-45：bad'), '2026-13-45：bad');
  // 全半角标点不转换
  assert.notEqual(normalizeFactText('a：b'), normalizeFactText('a:b'));
});

test('formatEntry formats canonical fact lines and sanitizes text/source', () => {
  assert.equal(formatEntry({date: '2026-12-31', text: '事实', source: '手动添加'}), '- 2026-12-31：事实 · from: 手动添加');
  assert.equal(formatEntry({date: '2026-12-31', text: '事实'}), '- 2026-12-31：事实');
  assert.equal(formatEntry({date: '2026-12-31', text: 'a\nb\tc'}), '- 2026-12-31：a b c');
  assert.equal(formatEntry({date: '2026-12-31', text: 'x\u0007y'}), '- 2026-12-31：xy');
  assert.equal(formatEntry({text: '无日期'}), '- 无日期');
  assert.equal(formatEntry({date: '2026-13-01', text: '坏日期'}), '- 坏日期');
  assert.equal(formatEntry({date: '2026-12-31', text: 'x', source: '  来源  '}), '- 2026-12-31：x · from: 来源');
  const long = formatEntry({date: '2026-12-31', text: 'a'.repeat(MEMORY_ENTRY_TEXT_MAX + 50)});
  assert.equal(long, `- 2026-12-31：${'a'.repeat(MEMORY_ENTRY_TEXT_MAX)}`);
  assert.equal(
    formatEntry({date: '2026-12-31', text: 'x', source: 's'.repeat(80)}),
    `- 2026-12-31：x · from: ${'s'.repeat(60)}`
  );
  // 来源里的 ` · from: ` 会被中性化，避免再次被拆成来源后缀
  assert.equal(formatEntry({date: '2026-12-31', text: 'x', source: 'AI · from: 整理'}), '- 2026-12-31：x · from: AI · 整理');
  // 正文含 ` · from: ` 且无来源时转义，避免被解析成来源
  const escaped = formatEntry({date: '2026-12-31', text: 'a · from: b'});
  assert.equal(escaped, '- 2026-12-31：a · from : b');
  const roundTrip = parseMemory(`${escaped}\n`).entries[0];
  assert.equal(roundTrip.source, '');
  assert.equal(roundTrip.text, 'a · from : b');
});

// ---------------------------------------------------------------------------
// parseMemory
// ---------------------------------------------------------------------------

test('parseMemory parses the design sample file with exact dates/text/source/line', () => {
  const parsed = parseMemory(SAMPLE_MEMORY);
  assert.equal(parsed.entries.length, 4);
  assert.deepEqual(
    parsed.entries.map(({date, text, source, line}) => ({date, text, source, line})),
    [
      {date: '2026-12-31', text: 'magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。', source: '会话 · #72 根因分析', line: 5},
      {date: '2026-12-28', text: '发布前必须先在 darwin-arm64 本机实测通过，再构建其余平台。', source: '手动添加', line: 6},
      {date: '2026-12-20', text: 'owner 决定：issue 值班只做只读分析，评论需批准。', source: '', line: 7},
      {date: '2026-11-30', text: '历史无来源条目示例。', source: '', line: 8}
    ]
  );
  for (const entry of parsed.entries) {
    assert.match(entry.id, /^e-[0-9a-f]{12}$/);
    assert.equal(entry.undated, undefined);
  }
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(parsed.stats, {lines: 4, chars: SAMPLE_MEMORY.length});
});

test('parseMemory accepts full-width, half-width, dash and space date separators', () => {
  const raw = [
    '# Memory',
    '',
    DESC,
    '',
    '- 2026-12-31 半角空格分隔的日期',
    '- 2026-12-31:半角冒号',
    '- 2026-12-31-短横分隔',
    '- 2026-12-31 – en dash',
    '- 2026-12-31 — em dash',
    '* 2026-12-01：星号标记',
    '  - 2026-12-01：前导空白',
    ''
  ].join('\n');
  const parsed = parseMemory(raw);
  assert.deepEqual(parsed.entries.map((entry) => entry.date), [
    '2026-12-31', '2026-12-31', '2026-12-31', '2026-12-31', '2026-12-31', '2026-12-01', '2026-12-01'
  ]);
  assert.deepEqual(parsed.entries.map((entry) => entry.text), [
    '半角空格分隔的日期', '半角冒号', '短横分隔', 'en dash', 'em dash', '星号标记', '前导空白'
  ]);
  assert.deepEqual(parsed.warnings, []);
});

test('parseMemory splits the source on the last " · from: " only', () => {
  const raw = [
    '- 2026-12-31：话题 A · from: 会话 · #72 根因分析',
    '- 2026-12-31：a · from: b · from: c',
    '- 2026-12-20：owner 决定：issue 值班只做只读分析，评论需批准。',
    ''
  ].join('\n');
  const entries = parseMemory(raw).entries;
  assert.equal(entries[0].text, '话题 A');
  assert.equal(entries[0].source, '会话 · #72 根因分析');
  assert.equal(entries[1].text, 'a · from: b');
  assert.equal(entries[1].source, 'c');
  assert.equal(entries[2].text, 'owner 决定：issue 值班只做只读分析，评论需批准。');
  assert.equal(entries[2].source, '');
});

test('parseMemory only treats list lines outside fences as facts', () => {
  const raw = [
    '# Memory',
    '',
    DESC,
    '',
    '普通段落文字（非列表）',
    '# 小标题',
    '## 二级标题',
    '| a | b |',
    '|---|---|',
    '<!-- 注释 -->',
    '---',
    '***',
    '___',
    '```',
    '- 2026-01-01：围栏里的列表行不算事实',
    '```',
    '~~~',
    '- 2026-01-02：tilde 围栏里的列表行也不算',
    '~~~',
    '+ 2026-01-03：加号不是列表',
    '- 2026-01-04：真正的事实',
    ''
  ].join('\n');
  const parsed = parseMemory(raw);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].date, '2026-01-04');
  assert.equal(parsed.entries[0].text, '真正的事实');
  assert.equal(parsed.entries[0].line, 21);
});

test('parseMemory ignores everything after an unclosed code fence', () => {
  const raw = [
    '# Memory',
    '',
    DESC,
    '',
    '```js',
    '- 2026-01-01：围栏内',
    '- 2026-01-02：仍未闭合',
    ''
  ].join('\n');
  assert.deepEqual(parseMemory(raw).entries, []);
});

test('parseMemory marks undated/invalid-date list lines as facts with warnings', () => {
  const raw = [
    '- 无日期的一条事实',
    '- 2026-13-45：日期非法',
    '- 2024-02-29：闰日合法',
    '- 2023-02-29：非闰年非法',
    '- 2026-00-10：月份非法',
    ''
  ].join('\n');
  const parsed = parseMemory(raw);
  assert.equal(parsed.entries.length, 5);
  assert.equal(parsed.entries[0].date, '');
  assert.equal(parsed.entries[0].text, '无日期的一条事实');
  assert.equal(parsed.entries[0].undated, true);
  assert.equal(parsed.entries[1].date, '');
  assert.equal(parsed.entries[1].text, '2026-13-45：日期非法');
  assert.equal(parsed.entries[1].undated, true);
  assert.equal(parsed.entries[2].date, '2024-02-29');
  assert.equal(parsed.entries[2].undated, undefined);
  assert.equal(parsed.entries[3].date, '');
  assert.equal(parsed.entries[3].text, '2023-02-29：非闰年非法');
  assert.equal(parsed.entries[4].date, '');
  assert.equal(parsed.entries[4].text, '2026-00-10：月份非法');
  assert.deepEqual(
    parsed.warnings.map(({line, code}) => ({line, code})),
    [
      {line: 1, code: 'undated_line'},
      {line: 2, code: 'invalid_date'},
      {line: 4, code: 'invalid_date'},
      {line: 5, code: 'invalid_date'}
    ]
  );
});

test('parseMemory keeps duplicate lines and suffixes their ids', () => {
  const line = '- 2026-12-31：重复事实';
  const raw = `${line}\n${line}\n${line}\n`;
  const parsed = parseMemory(raw);
  assert.equal(parsed.entries.length, 3);
  const base = entryId(line);
  assert.deepEqual(parsed.entries.map((entry) => entry.id), [base, `${base}-2`, `${base}-3`]);
  assert.deepEqual(parsed.entries.map((entry) => entry.line), [1, 2, 3]);
  // canonicalLine = 整行 trimEnd()（行尾空白不参与，前导空白保留）
  assert.equal(entryId(`${line}   `), entryId(line));
  assert.notEqual(entryId(`  ${line}`), entryId(line));
  assert.match(base, /^e-[0-9a-f]{12}$/);
});

test('parseMemory of header-only or empty input returns no facts', () => {
  assert.deepEqual(parseMemory(MEMORY_HEADER).entries, []);
  assert.deepEqual(parseMemory('').entries, []);
  assert.equal(parseMemory('').stats.chars, 0);
});

// ---------------------------------------------------------------------------
// normalizeMemory
// ---------------------------------------------------------------------------

test('normalizeMemory prepends the fixed header when missing', () => {
  const res = normalizeMemory('- 2026-12-31：a\n');
  assert.equal(res.text, `# Memory\n\n${DESC}\n\n- 2026-12-31：a\n`);
  assert.equal(res.changed, true);
  assert.equal(res.entries.length, 1);
  assert.equal(res.entries[0].line, 5);
  assert.deepEqual(res.warnings, []);
  // 空输入 → 纯头行
  const empty = normalizeMemory('');
  assert.equal(empty.text, MEMORY_HEADER);
  assert.equal(empty.changed, true);
  assert.deepEqual(empty.entries, []);
  // 已是规范文件 → unchanged 幂等
  const again = normalizeMemory(empty.text);
  assert.equal(again.changed, false);
  assert.equal(again.text, MEMORY_HEADER);
});

test('normalizeMemory canonicalizes markers, dates, sources and whitespace', () => {
  const input = [
    '# Memory',
    '',
    DESC,
    '',
    '* 2026-12-31:星号半角',
    '  - 2026-12-30   多空格日期   · from:  会话',
    '- 2026-12-29： 正文带前导空格  ',
    ''
  ].join('\n');
  const res = normalizeMemory(input);
  assert.equal(
    res.text,
    [
      '# Memory',
      '',
      DESC,
      '',
      '- 2026-12-31：星号半角',
      '- 2026-12-30：多空格日期 · from: 会话',
      '- 2026-12-29：正文带前导空格',
      ''
    ].join('\n')
  );
  assert.equal(res.changed, true);
  assert.deepEqual(res.warnings, []);
  const second = normalizeMemory(res.text);
  assert.equal(second.changed, false);
  assert.equal(second.text, res.text);
});

test('normalizeMemory preserves non-list lines, reports non_list_line, and ignores fences as facts', () => {
  const input = [
    '# Memory',
    '',
    DESC,
    '',
    '# 额外标题',
    '| a | b |',
    '<!-- note -->',
    '---',
    '```',
    '- 2026-01-01：围栏内',
    '```',
    '- 2026-01-02：真实',
    ''
  ].join('\n');
  const res = normalizeMemory(input);
  assert.equal(res.entries.length, 1);
  assert.equal(res.entries[0].text, '真实');
  assert.ok(res.text.includes('# 额外标题'));
  assert.ok(res.text.includes('| a | b |'));
  assert.ok(res.text.includes('<!-- note -->'));
  assert.ok(res.text.includes('---'));
  assert.ok(res.text.includes('```\n- 2026-01-01：围栏内\n```'));
  assert.deepEqual(
    res.warnings.filter((item) => item.code === 'non_list_line').map((item) => item.line),
    [5, 6, 7, 8, 9, 10, 11]
  );
  // 幂等
  const again = normalizeMemory(res.text);
  assert.equal(again.changed, false);
});

test('normalizeMemory removes duplicate facts keeping the first (newest)', () => {
  const input = [
    '# Memory',
    '',
    DESC,
    '',
    '- 2026-01-02：Same Fact',
    '- 2026-01-01：same   fact',
    '- 2026-01-03：other',
    ''
  ].join('\n');
  const res = normalizeMemory(input);
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0].text, 'Same Fact');
  assert.equal(res.entries[1].text, 'other');
  assert.ok(!res.text.includes('same   fact'));
  assert.deepEqual(res.warnings, [
    {line: 6, code: 'duplicate_line_removed', message: '重复的条目已移除（保留第一条）'}
  ]);
});

test('normalizeMemory redacts secret lines, keeps the date prefix and drops the source', () => {
  const github = `ghp_${'A'.repeat(20)}`;
  const input = [
    '# Memory',
    '',
    DESC,
    '',
    `- 2026-12-31：my token ${github} · from: 手动添加`,
    '- 2026-12-30：safe fact',
    '- 2026-12-29：password: 123456',
    '- token secret here password: abcdef',
    '<!-- password: abcdef -->',
    ''
  ].join('\n');
  const res = normalizeMemory(input);
  const lines = res.text.split('\n');
  assert.equal(lines[4], `- 2026-12-31：${SECRET_PLACEHOLDER}`);
  assert.equal(lines[5], '- 2026-12-30：safe fact');
  assert.equal(lines[6], `- 2026-12-29：${SECRET_PLACEHOLDER}`);
  assert.equal(lines[7], `- ${SECRET_PLACEHOLDER}`);
  assert.equal(lines[8], SECRET_PLACEHOLDER);
  assert.equal(res.text.includes(github), false);
  assert.equal(res.entries.length, 4);
  assert.equal(res.entries[0].text, SECRET_PLACEHOLDER);
  assert.equal(res.entries[0].source, '');
  assert.equal(res.entries[3].date, '');
  assert.deepEqual(
    res.warnings.map((item) => `${item.line}:${item.code}`),
    ['5:secret_redacted', '7:secret_redacted', '8:secret_redacted', '9:non_list_line', '9:secret_redacted']
  );
});

test('normalizeMemory keeps undated/invalid-date lines untouched and reports warnings', () => {
  const res = normalizeMemory('- 无日期的事实\n* 2026-13-45：非法日期\n');
  assert.equal(res.text, `# Memory\n\n${DESC}\n\n- 无日期的事实\n* 2026-13-45：非法日期\n`);
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0].undated, true);
  assert.equal(res.entries[1].text, '2026-13-45：非法日期');
  assert.deepEqual(
    res.warnings.map(({line, code}) => ({line, code})),
    [{line: 1, code: 'undated_line'}, {line: 2, code: 'invalid_date'}]
  );
});

// ---------------------------------------------------------------------------
// insertEntry / diffLines
// ---------------------------------------------------------------------------

test('insertEntry prepends before the first list line and handles header-only files', () => {
  const header = ['# Memory', '', DESC];
  assert.deepEqual(
    insertEntry([...header, '', '- 2026-01-01：b'], '- 2026-01-02：a'),
    [...header, '', '- 2026-01-02：a', '- 2026-01-01：b']
  );
  assert.deepEqual(insertEntry(header, '- 2026-01-02：a'), [...header, '', '- 2026-01-02：a']);
  assert.deepEqual(insertEntry([], '- 2026-01-02：a'), ['- 2026-01-02：a']);
  // 围栏内的列表行不算第一条列表行
  assert.deepEqual(
    insertEntry([...header, '', '```', '- not a fact', '```', '- 2026-01-01：b'], '- 2026-01-02：a'),
    [...header, '', '```', '- not a fact', '```', '- 2026-01-02：a', '- 2026-01-01：b']
  );
  // 不修改入参
  const original = [...header, '', '- 2026-01-01：b'];
  insertEntry(original, '- 2026-01-02：a');
  assert.deepEqual(original, [...header, '', '- 2026-01-01：b']);
});

test('diffLines reports added/removed with nearest non-empty anchors', () => {
  const base = ['# Memory', '', DESC, '', '- 2026-01-01：a', '- 2026-01-02：b', ''].join('\n');
  assert.deepEqual(diffLines(base, base), {added: [], removed: []});

  const addedTop = ['# Memory', '', DESC, '', '- 2026-01-03：c', '- 2026-01-01：a', '- 2026-01-02：b', ''].join('\n');
  assert.deepEqual(diffLines(base, addedTop), {
    added: [{line: '- 2026-01-03：c', after: DESC}],
    removed: []
  });

  const removedLast = ['# Memory', '', DESC, '', '- 2026-01-01：a', ''].join('\n');
  assert.deepEqual(diffLines(base, removedLast), {
    added: [],
    removed: [{line: '- 2026-01-02：b', after: '- 2026-01-01：a'}]
  });

  const removedTop = ['# Memory', '', DESC, '', '- 2026-01-02：b', ''].join('\n');
  assert.deepEqual(diffLines(base, removedTop), {
    added: [],
    removed: [{line: '- 2026-01-01：a', after: DESC}]
  });

  const replaced = ['# Memory', '', DESC, '', '- 2026-01-01：A', '- 2026-01-02：b', ''].join('\n');
  assert.deepEqual(diffLines(base, replaced), {
    added: [{line: '- 2026-01-01：A', after: DESC}],
    removed: [{line: '- 2026-01-01：a', after: DESC}]
  });

  const twoAdded = [
    '# Memory', '', DESC, '',
    '- 2026-01-04：d',
    '- 2026-01-03：c',
    '- 2026-01-01：a',
    '- 2026-01-02：b',
    ''
  ].join('\n');
  assert.deepEqual(diffLines(base, twoAdded), {
    added: [
      {line: '- 2026-01-04：d', after: DESC},
      {line: '- 2026-01-03：c', after: '- 2026-01-04：d'}
    ],
    removed: []
  });

  // 空文件 → 首行锚点为空串
  assert.deepEqual(diffLines('', '- 2026-01-01：a\n'), {
    added: [{line: '- 2026-01-01：a', after: ''}],
    removed: []
  });

  // 空行（布局分隔）不进入变更记录：头行 → 头行 + 首条事实，只记录事实行
  assert.deepEqual(diffLines(MEMORY_HEADER, `${MEMORY_HEADER}\n- 2026-01-01：first\n`), {
    added: [{line: '- 2026-01-01：first', after: DESC}],
    removed: []
  });
  // 删除最后一条事实同理
  assert.deepEqual(diffLines(`${MEMORY_HEADER}\n- 2026-01-01：first\n`, MEMORY_HEADER), {
    added: [],
    removed: [{line: '- 2026-01-01：first', after: DESC}]
  });
});

// ---------------------------------------------------------------------------
// 密钥扫描
// ---------------------------------------------------------------------------

test('scanSecretLine covers the four secret families and ignores look-alikes', () => {
  const positives = [
    'password: abcdef',
    'DB_PASSWORD = abcdef',
    'passwd: abcdef',
    'pwd: abcdef',
    'api_key: abcdef',
    'API-KEY=abcdef',
    'access_key: abcdef',
    'private_key: abcdef',
    'credentials: abcdef',
    'authorization: Bearer abcdef',
    'token：abcdef',
    `sk-${'a'.repeat(12)}`,
    `sk-ant-${'a'.repeat(12)}`,
    `xoxb-${'1'.repeat(12)}`,
    `ghp_${'A'.repeat(20)}`,
    `github_pat_${'A'.repeat(20)}`,
    `AKIA${'ABCDEFGHIJKLMNOP'}`,
    `AIza${'a'.repeat(24)}`,
    `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}`,
    '-----BEGIN RSA PRIVATE KEY-----',
    '-----BEGIN PRIVATE KEY-----',
    `postgres://user:${'p'.repeat(10)}@db.example.com/x`,
    'https://example.com/cb?token=abc123',
    'https://example.com/cb&access_token=zzz',
    'https://example.com/cb?signature=sig1',
    `- 2026-12-31：token=${'a'.repeat(10)}`
  ];
  for (const line of positives) {
    assert.equal(scanSecretLine(line), true, `should flag: ${line}`);
  }
  const negatives = [
    '令牌读取方式：通过 API 获取',
    'token 只在内存里使用',
    'password: 12345',
    'https://example.com/path',
    'https://example.com:8080/path',
    'https://example.com/?token=',
    '-----BEGIN CERTIFICATE-----',
    '- 2026-12-31：发布前必须先在 darwin-arm64 本机实测通过。',
    SECRET_PLACEHOLDER,
    `- 2026-12-31：${SECRET_PLACEHOLDER} · moved`
  ];
  for (const line of negatives) {
    assert.equal(scanSecretLine(line), false, `should not flag: ${line}`);
  }
});

test('redactSecretLines replaces only secret lines and preserves layout', () => {
  const input = [
    '# Memory',
    '',
    DESC,
    '',
    '- 2026-12-31：password: abcdef · from: 手动添加',
    '- 2026-12-30：正常行',
    '<!-- token=abcdef -->',
    ''
  ].join('\n');
  const out = redactSecretLines(input);
  const lines = out.split('\n');
  assert.equal(lines.length, 8);
  assert.equal(lines[4], `- 2026-12-31：${SECRET_PLACEHOLDER}`);
  assert.equal(lines[5], '- 2026-12-30：正常行');
  assert.equal(lines[6], SECRET_PLACEHOLDER);
  assert.equal(out.endsWith('\n'), true);
  assert.equal(redactSecretLines(out), out);
  assert.equal(redactLine('- 2026-12-31：safe'), '- 2026-12-31：safe');
});

test('validDateString validates calendar dates including leap years', () => {
  assert.equal(validDateString('2024-02-29'), true);
  assert.equal(validDateString('2023-02-29'), false);
  assert.equal(validDateString('2026-13-01'), false);
  assert.equal(validDateString('2026-00-10'), false);
  assert.equal(validDateString('2026-04-31'), false);
  assert.equal(validDateString('2026-12-31'), true);
  assert.equal(validDateString('2026-1-1'), false);
  assert.equal(validDateString(''), false);
});

// ---------------------------------------------------------------------------
// MEMORY.md 读写
// ---------------------------------------------------------------------------

test('readMemory on a missing MEMORY.md returns the fixed header without side effects', (t) => {
  const dir = makeBot(t);
  const info = readMemory(dir);
  assert.equal(info.ok, true);
  assert.equal(info.exists, false);
  assert.equal(info.memory, MEMORY_HEADER);
  assert.equal(info.memoryHash, sha16(MEMORY_HEADER));
  assert.equal(info.hash, info.memoryHash);
  assert.equal(info.updatedAt, null);
  assert.deepEqual(info.entries, []);
  assert.deepEqual(info.stats, {lines: 0, chars: MEMORY_HEADER.length, lineLimit: 200, charLimit: 16000});
  assert.equal(fs.existsSync(historyPath(dir)), false);
});

test('writeMemoryAtomic writes 0600 files atomically and updates the in-process baseline', (t) => {
  const dir = makeBot(t);
  const text = `${MEMORY_HEADER}\n- 2026-12-31：hello\n`;
  const result = writeMemoryAtomic(dir, text);
  assert.equal(result.ok, true);
  assert.equal(result.memory, text);
  assert.equal(result.memoryHash, sha16(text));
  assert.equal(readMemFile(dir), text);
  assertMode(memPath(dir), 0o600);
  assert.equal(fs.readdirSync(dir).some((name) => name.includes('.tmp.')), false);
  const info = readMemory(dir);
  assert.equal(info.memoryHash, sha16(text));
  assert.equal(info.entries.length, 1);
  assert.equal(fs.existsSync(historyPath(dir)), false);
});

test('applyMemoryChange skips on null and merges extra fields from object results', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const skipped = applyMemoryChange(dir, () => null, {by: {kind: 'manual'}, now});
  assert.equal(skipped.ok, true);
  assert.equal(skipped.changed, false);
  assert.equal(skipped.memory, SAMPLE_MEMORY);
  assert.equal(skipped.history, undefined);
  assert.equal(fs.existsSync(historyPath(dir)), false);
  const custom = applyMemoryChange(
    dir,
    () => ({memory: `${SAMPLE_MEMORY}- 2026-12-31：custom\n`, custom: 42}),
    {by: {kind: 'tidy-up'}, now}
  );
  assert.equal(custom.ok, true);
  assert.equal(custom.changed, true);
  assert.equal(custom.custom, 42);
  assert.equal(readHistFile(dir).entries.at(-1).by.kind, 'tidy-up');
});

test('addEntry prepends before the first list line, writes history and returns the entry', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const result = addEntry(dir, {
    text: 'PR 合并后要等 CI 三平台全绿才算发布完成。',
    date: '2026-12-31',
    source: '手动添加',
    actor: 'owner',
    now
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.entry.date, '2026-12-31');
  assert.equal(result.entry.text, 'PR 合并后要等 CI 三平台全绿才算发布完成。');
  assert.equal(result.entry.source, '手动添加');
  assert.equal(result.entry.line, 5);
  assert.match(result.entry.id, /^e-[0-9a-f]{12}$/);
  const lines = readMemFile(dir).split('\n');
  assert.equal(lines[4], '- 2026-12-31：PR 合并后要等 CI 三平台全绿才算发布完成。 · from: 手动添加');
  assert.equal(lines[5], '- 2026-12-31：magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。 · from: 会话 · #72 根因分析');
  assert.equal(lines.length, SAMPLE_MEMORY.split('\n').length + 1);
  assert.equal(result.memory, readMemFile(dir));
  assert.equal(result.hash, sha16(readMemFile(dir)));
  assert.equal(result.memoryHash, result.hash);
  const history = readHistFile(dir);
  assert.equal(history.version, 1);
  assert.equal(history.entries.length, 1);
  const record = history.entries[0];
  assert.match(record.id, /^h-\d+-[0-9a-f]{4}$/);
  assert.deepEqual(record.by, {kind: 'manual', actor: 'owner'});
  assert.equal(record.undoable, true);
  assert.deepEqual(record.change.added, [{line: lines[4], after: DESC}]);
  assert.deepEqual(record.change.removed, []);
});

test('addEntry creates the file and header when MEMORY.md is missing, and defaults date to today', (t) => {
  const dir = makeBot(t);
  const now = new Date(2026, 11, 31, 23, 30, 0).getTime();
  const result = addEntry(dir, {text: '第一条事实', now});
  assert.equal(result.entry.date, '2026-12-31');
  assert.equal(readMemFile(dir), `${MEMORY_HEADER}\n- 2026-12-31：第一条事实\n`);
  assert.equal(result.entry.line, 5);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.history.change.added[0].after, DESC);
  assertMode(memPath(dir), 0o600);
});

test('addEntry records AI adoptions with by.kind "ai" and manual actors in by.actor', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  const ai = addEntry(dir, {text: 'AI 建议采纳的事实', source: 'AI 整理', actor: 'ai', now});
  assert.equal(ai.entry.source, 'AI 整理');
  let record = readHistFile(dir).entries.at(-1);
  assert.deepEqual(record.by, {kind: 'ai', source: 'AI 整理'});
  const aiNoSource = addEntry(dir, {text: 'AI 无来源的事实', actor: 'ai', now});
  assert.equal(aiNoSource.entry.source, '');
  record = readHistFile(dir).entries.at(-1);
  assert.deepEqual(record.by, {kind: 'ai', source: 'AI 整理'});
  const manual = addEntry(dir, {text: '手动无 actor 的事实', now});
  record = readHistFile(dir).entries.at(-1);
  assert.deepEqual(record.by, {kind: 'manual'});
  assert.equal(manual.entry.source, '');
});

test('addEntry rejects normalized duplicates with memory_duplicate and leaves files untouched', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  addEntry(dir, {text: 'Alpha  Fact', date: '2026-12-31', now});
  const beforeMem = readMemFile(dir);
  const beforeHistory = readHistFile(dir).entries.length;
  const error = expectError(
    () => addEntry(dir, {text: 'alpha fact', date: '2026-12-30', now}),
    409,
    'memory_duplicate'
  );
  assert.equal(error.duplicate, true);
  assert.equal(error.entry.text, 'Alpha  Fact');
  assert.equal(readMemFile(dir), beforeMem);
  assert.equal(readHistFile(dir).entries.length, beforeHistory);
  // 换了空白/大小写但仍然重复
  expectError(() => addEntry(dir, {text: 'ALPHA\tFACT', date: '2026-12-31', now}), 409, 'memory_duplicate');
});

test('addEntry validates text and date', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  expectError(() => addEntry(dir, {text: ''}), 400, 'invalid_request');
  expectError(() => addEntry(dir, {text: '   '}), 400, 'invalid_request');
  expectError(() => addEntry(dir, {text: 123}), 400, 'invalid_request');
  expectError(() => addEntry(dir, {}), 400, 'invalid_request');
  expectError(() => addEntry(dir, {text: 'x'.repeat(MEMORY_ENTRY_TEXT_MAX + 1)}), 400, 'invalid_request');
  expectError(() => addEntry(dir, {text: 'ok', date: '2026-02-30'}), 400, 'invalid_request');
  expectError(() => addEntry(dir, {text: 'ok', date: '2026/01/01'}), 400, 'invalid_request');
  assert.equal(fs.existsSync(memPath(dir)), false);
  const boundary = addEntry(dir, {text: 'x'.repeat(MEMORY_ENTRY_TEXT_MAX), date: '2026-12-31', now});
  assert.equal(boundary.entry.text.length, MEMORY_ENTRY_TEXT_MAX);
  const folded = addEntry(dir, {text: 'line1\nline2\tline3\u0007', date: '2026-12-31', now});
  assert.equal(folded.entry.text, 'line1 line2 line3');
});

test('addEntry redacts secrets: placeholder stored, source dropped, history not undoable', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  const secret = `sk-${'A'.repeat(24)}`;
  const result = addEntry(dir, {
    text: `保存令牌 ${secret}`,
    date: '2026-12-31',
    source: '手动添加',
    now
  });
  assert.equal(result.entry.text, SECRET_PLACEHOLDER);
  assert.equal(result.entry.source, '');
  assert.equal(result.entry.date, '2026-12-31');
  assert.equal(readMemFile(dir).includes(secret), false);
  assert.equal(readMemFile(dir), `${MEMORY_HEADER}\n- 2026-12-31：${SECRET_PLACEHOLDER}\n`);
  assert.equal(result.history.undoable, false);
  assert.ok(result.warnings.some((item) => item.code === 'secret_redacted'));
  assert.equal(JSON.stringify(readHistFile(dir)).includes(secret), false);
});

// ---------------------------------------------------------------------------
// editEntry / deleteEntry
// ---------------------------------------------------------------------------

test('editEntry replaces only the text, keeps date/source and records removed+added', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const target = readMemory(dir).entries[1]; // L6
  const edited = editEntry(dir, target.id, {text: '新正文', actor: 'owner', now});
  assert.equal(edited.ok, true);
  assert.equal(edited.changed, true);
  assert.equal(edited.entry.date, '2026-12-28');
  assert.equal(edited.entry.source, '手动添加');
  assert.equal(edited.entry.text, '新正文');
  assert.equal(edited.entry.line, 6);
  const lines = readMemFile(dir).split('\n');
  assert.equal(lines[5], '- 2026-12-28：新正文 · from: 手动添加');
  const record = readHistFile(dir).entries.at(-1);
  assert.deepEqual(record.by, {kind: 'manual', actor: 'owner'});
  assert.equal(record.undoable, true);
  assert.deepEqual(record.change.removed, [{
    line: '- 2026-12-28：发布前必须先在 darwin-arm64 本机实测通过，再构建其余平台。 · from: 手动添加',
    after: '- 2026-12-31：magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。 · from: 会话 · #72 根因分析'
  }]);
  assert.deepEqual(record.change.added, [{
    line: '- 2026-12-28：新正文 · from: 手动添加',
    after: '- 2026-12-31：magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。 · from: 会话 · #72 根因分析'
  }]);
});

test('editEntry keeps undated entries undated and handles unchanged text as no-op', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), `${MEMORY_HEADER}\n- 无日期条目\n`);
  const target = readMemory(dir).entries[0];
  const edited = editEntry(dir, target.id, {text: '仍无日期', now});
  assert.equal(edited.entry.date, '');
  assert.equal(edited.entry.undated, true);
  assert.equal(readMemFile(dir), `${MEMORY_HEADER}\n- 仍无日期\n`);
  const histBefore = readHistFile(dir).entries.length;
  const same = editEntry(dir, edited.entry.id, {text: '仍无日期', now});
  assert.equal(same.changed, false);
  assert.equal(same.entry.text, '仍无日期');
  assert.equal(readHistFile(dir).entries.length, histBefore);
});

test('editEntry errors: not found, duplicate, conflict, invalid text, secret redaction', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const entries = readMemory(dir).entries;
  expectError(() => editEntry(dir, 'e-000000000000', {text: 'x', now}), 404, 'memory_entry_not_found');
  expectError(() => editEntry(dir, 'not-an-id', {text: 'x', now}), 404, 'memory_entry_not_found');
  // 与其他条目重复
  expectError(() => editEntry(dir, entries[0].id, {text: entries[1].text, now}), 409, 'memory_duplicate');
  // 文本非法
  expectError(() => editEntry(dir, entries[0].id, {text: '', now}), 400, 'invalid_request');
  expectError(() => editEntry(dir, entries[0].id, {text: 'x'.repeat(501), now}), 400, 'invalid_request');
  // expectedHash 不符
  const conflict = expectError(
    () => editEntry(dir, entries[0].id, {text: '新文本', expectedHash: 'ffffffffffffffff', now}),
    409,
    'memory_conflict'
  );
  assert.equal(conflict.currentHash, sha16(SAMPLE_MEMORY));
  // expectedHash 正确时成功
  const ok = editEntry(dir, entries[0].id, {text: '新文本', expectedHash: sha16(SAMPLE_MEMORY), now});
  assert.equal(ok.ok, true);
  // 改成疑似密钥 → 占位符 + 不可撤销
  const secretEdit = editEntry(dir, ok.entry.id, {text: 'token=abcdefghij', now});
  assert.equal(secretEdit.entry.text, SECRET_PLACEHOLDER);
  assert.equal(secretEdit.history.undoable, false);
  assert.equal(readMemFile(dir).includes('abcdefghij'), false);
});

test('deleteEntry removes the line, records removed with anchor, and errors on missing/conflict', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const target = readMemory(dir).entries[1]; // L6
  expectError(() => deleteEntry(dir, 'e-000000000000', {now}), 404, 'memory_entry_not_found');
  expectError(
    () => deleteEntry(dir, target.id, {expectedHash: 'ffffffffffffffff', now}),
    409,
    'memory_conflict'
  );
  const result = deleteEntry(dir, target.id, {actor: 'owner', now});
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.entries.length, 3);
  assert.equal(readMemFile(dir).includes('发布前必须先在 darwin-arm64'), false);
  const record = readHistFile(dir).entries.at(-1);
  assert.deepEqual(record.by, {kind: 'manual', actor: 'owner'});
  assert.equal(record.undoable, true);
  assert.deepEqual(record.change.added, []);
  assert.deepEqual(record.change.removed, [{
    line: '- 2026-12-28：发布前必须先在 darwin-arm64 本机实测通过，再构建其余平台。 · from: 手动添加',
    after: '- 2026-12-31：magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。 · from: 会话 · #72 根因分析'
  }]);
});

// ---------------------------------------------------------------------------
// archiveEntries
// ---------------------------------------------------------------------------

test('archiveEntries moves lines to memory/archive.md with a " · moved" suffix', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const entries = readMemory(dir).entries;
  const result = archiveEntries(dir, [entries[2].id, entries[0].id], {actor: 'owner', now});
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.archived, 2);
  const archivePath = path.join(dir, 'memory', 'archive.md');
  const archive = fs.readFileSync(archivePath, 'utf8');
  assert.equal(
    archive,
    [
      '# Archive',
      '',
      '- 2026-12-31：magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。 · from: 会话 · #72 根因分析 · moved',
      '- 2026-12-20：owner 决定：issue 值班只做只读分析，评论需批准。 · moved',
      ''
    ].join('\n')
  );
  assert.equal(result.archiveBytes, Buffer.byteLength(archive, 'utf8'));
  assertMode(archivePath, 0o600);
  assertMode(path.join(dir, 'memory'), 0o700);
  const remaining = readMemory(dir).entries.map((entry) => entry.text);
  assert.deepEqual(remaining, [
    '发布前必须先在 darwin-arm64 本机实测通过，再构建其余平台。',
    '历史无来源条目示例。'
  ]);
  const record = readHistFile(dir).entries.at(-1);
  assert.deepEqual(record.by, {kind: 'archive', actor: 'owner'});
  assert.equal(record.undoable, true);
  assert.equal(record.change.added.length, 0);
  assert.deepEqual(record.change.removed, [
    {
      line: '- 2026-12-31：magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。 · from: 会话 · #72 根因分析',
      after: DESC
    },
    {
      line: '- 2026-12-20：owner 决定：issue 值班只做只读分析，评论需批准。',
      after: '- 2026-12-28：发布前必须先在 darwin-arm64 本机实测通过，再构建其余平台。 · from: 手动添加'
    }
  ]);
});

test('archiveEntries is atomic when any id is missing and validates the batch', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const entries = readMemory(dir).entries;
  expectError(() => archiveEntries(dir, [], {now}), 400, 'invalid_request');
  expectError(() => archiveEntries(dir, 'nope', {now}), 400, 'invalid_request');
  expectError(() => archiveEntries(dir, [123], {now}), 400, 'invalid_request');
  expectError(() => archiveEntries(dir, [''], {now}), 400, 'invalid_request');
  expectError(
    () => archiveEntries(dir, Array.from({length: 51}, (_, i) => `e-${String(i).padStart(12, '0')}`), {now}),
    400,
    'invalid_request'
  );
  const error = expectError(
    () => archiveEntries(dir, [entries[0].id, 'e-000000000000'], {now}),
    404,
    'memory_entry_not_found'
  );
  assert.equal(error.entryId, 'e-000000000000');
  assert.equal(readMemFile(dir), SAMPLE_MEMORY);
  assert.equal(fs.existsSync(path.join(dir, 'memory', 'archive.md')), false);
  assert.equal(fs.existsSync(historyPath(dir)), false);
});

test('archiveEntries appends to an existing archive.md and redacts secret lines', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.mkdirSync(path.join(dir, 'memory'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'memory', 'archive.md'), '# Archive\n\n- 旧归档行 · moved\n');
  const secretKey = `AKIA${'ABCDEFGHIJKLMNOP'}`;
  const raw = `${MEMORY_HEADER}\n- 2026-12-31：正常事实\n- 2026-12-30：key ${secretKey}\n`;
  fs.writeFileSync(memPath(dir), raw);
  readMemory(dir); // 建基线
  const entries = readMemory(dir).entries;
  const secretEntry = entries.find((entry) => entry.text.includes('key'));
  const result = archiveEntries(dir, [secretEntry.id], {now});
  assert.equal(result.ok, true);
  const archive = fs.readFileSync(path.join(dir, 'memory', 'archive.md'), 'utf8');
  assert.equal(archive, `# Archive\n\n- 旧归档行 · moved\n- 2026-12-30：[line left out: it looked like it held a secret] · moved\n`);
  assert.equal(archive.includes(secretKey), false);
  const record = readHistFile(dir).entries.at(-1);
  assert.deepEqual(record.by, {kind: 'archive'});
  assert.equal(record.undoable, false);
  assert.equal(JSON.stringify(record).includes(secretKey), false);
});

// ---------------------------------------------------------------------------
// putMemory
// ---------------------------------------------------------------------------

test('putMemory normalizes, dedupes, redacts, reports warnings, and writes diff history', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  const input = [
    '# Memory',
    '',
    DESC,
    '',
    '* 2026-12-31:星号',
    '- 2026-12-30 无冒号空格',
    '- 2026-12-29：重复',
    '- 2026-12-28：重复',
    '- 无日期行',
    ''
  ].join('\n');
  const result = putMemory(dir, {memory: input, actor: 'owner', now});
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(
    result.memory,
    [
      '# Memory',
      '',
      DESC,
      '',
      '- 2026-12-31：星号',
      '- 2026-12-30：无冒号空格',
      '- 2026-12-29：重复',
      '- 无日期行',
      ''
    ].join('\n')
  );
  assert.equal(readMemFile(dir), result.memory);
  assert.equal(result.hash, sha16(result.memory));
  assert.equal(result.memoryHash, result.hash);
  assert.deepEqual(result.entries.map((entry) => entry.text), ['星号', '无冒号空格', '重复', '无日期行']);
  assert.deepEqual(
    result.warnings.map((item) => `${item.line}:${item.code}`),
    ['8:duplicate_line_removed', '9:undated_line']
  );
  const record = readHistFile(dir).entries.at(-1);
  assert.deepEqual(record.by, {kind: 'manual', actor: 'owner'});
  assert.equal(record.undoable, true);
  assert.deepEqual(record.change.removed, []);
  assert.deepEqual(record.change.added, [
    {line: '- 2026-12-31：星号', after: DESC},
    {line: '- 2026-12-30：无冒号空格', after: '- 2026-12-31：星号'},
    {line: '- 2026-12-29：重复', after: '- 2026-12-30：无冒号空格'},
    {line: '- 无日期行', after: '- 2026-12-29：重复'}
  ]);
});

test('putMemory respects expectedHash, and identical content is a no-op without history', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const currentHash = readMemory(dir).memoryHash;
  expectError(() => putMemory(dir, {memory: SAMPLE_MEMORY, expectedHash: 'ffffffffffffffff', now}), 409, 'memory_conflict');
  expectError(() => putMemory(dir, {memory: 123, now}), 400, 'invalid_request');
  const same = putMemory(dir, {memory: SAMPLE_MEMORY, expectedHash: currentHash, now});
  assert.equal(same.ok, true);
  assert.equal(same.changed, false);
  assert.equal(same.memory, SAMPLE_MEMORY);
  assert.equal(same.hash, currentHash);
  assert.equal(fs.existsSync(historyPath(dir)), false);
  const changed = putMemory(dir, {
    memory: `${SAMPLE_MEMORY}- 2026-12-31：新增行\n`,
    expectedHash: currentHash,
    now
  });
  assert.equal(changed.changed, true);
  assert.equal(changed.hash, sha16(readMemFile(dir)));
  assert.deepEqual(changed.history.change.added, [{line: '- 2026-12-31：新增行', after: '- 2026-11-30：历史无来源条目示例。'}]);
  assert.deepEqual(changed.history.change.removed, []);
});

test('memory limits: 200 facts / 16000 chars allowed, 201 / 16001 rejected with memory_full', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  const res200 = putMemory(dir, {memory: memoryWithFacts(200), now});
  assert.equal(res200.ok, true);
  assert.equal(res200.stats.lines, 200);
  assert.equal(res200.stats.lineLimit, 200);
  expectError(() => addEntry(dir, {text: '第 201 条', date: '2026-12-31', now}), 409, 'memory_full');
  expectError(() => putMemory(dir, {memory: memoryWithFacts(201), now}), 409, 'memory_full');

  const dir2 = makeBot(t);
  const exact = putMemory(dir2, {memory: memoryWithChars(MEMORY_CHAR_LIMIT), now});
  assert.equal(exact.ok, true);
  assert.equal(exact.memory.length, MEMORY_CHAR_LIMIT);
  assert.equal(exact.stats.chars, MEMORY_CHAR_LIMIT);
  expectError(() => putMemory(dir2, {memory: memoryWithChars(MEMORY_CHAR_LIMIT + 1), now}), 409, 'memory_full');
  expectError(() => addEntry(dir2, {text: 'x'.repeat(10), date: '2026-12-31', now}), 409, 'memory_full');
});

test('putMemory redacts secret lines; history never stores secret lines removed from the file', (t) => {
  const now = Date.now();
  const secretKey = `AKIA${'ABCDEFGHIJKLMNOP'}`;
  // 场景 A：PUT 同时移除含密钥旧行并写入新的含密钥行 → 两边都脱敏、不可撤销
  const dir = makeBot(t);
  fs.writeFileSync(memPath(dir), `${MEMORY_HEADER}\n- 2026-12-31：正常事实\n- 2026-12-30：key ${secretKey}\n`);
  readMemory(dir); // 建基线
  const res = putMemory(dir, {
    memory: `${MEMORY_HEADER}\n- 2026-12-31：正常事实\n- 2026-12-30：新密码 password: abcdef\n`,
    now
  });
  assert.equal(res.ok, true);
  assert.equal(res.memory.includes(secretKey), false);
  assert.ok(res.memory.includes(`- 2026-12-30：${SECRET_PLACEHOLDER}`));
  assert.ok(res.warnings.some((item) => item.code === 'secret_redacted'));
  let record = readHistFile(dir).entries.at(-1);
  assert.equal(record.undoable, false);
  assert.equal(JSON.stringify(record).includes(secretKey), false);
  assert.ok(record.change.removed.some((item) => item.line === `- 2026-12-30：${SECRET_PLACEHOLDER}`));

  // 场景 B：PUT 删除文件里的原始含密钥行 → 历史 removed 脱敏且不可撤销
  const dir2 = makeBot(t);
  fs.writeFileSync(memPath(dir2), `${MEMORY_HEADER}\n- 2026-12-31：正常事实\n- 2026-12-30：key ${secretKey}\n`);
  readMemory(dir2); // 建基线
  const removed = putMemory(dir2, {memory: `${MEMORY_HEADER}\n- 2026-12-31：正常事实\n`, now});
  assert.equal(removed.ok, true);
  record = readHistFile(dir2).entries.at(-1);
  assert.equal(record.undoable, false);
  assert.equal(JSON.stringify(record).includes(secretKey), false);
  assert.deepEqual(record.change.removed, [{
    line: `- 2026-12-30：${SECRET_PLACEHOLDER}`,
    after: '- 2026-12-31：正常事实'
  }]);
});

// ---------------------------------------------------------------------------
// 主题文件
// ---------------------------------------------------------------------------

test('writeTopic/readTopic/listTopics manage topic files with normalized content', (t) => {
  const dir = makeBot(t);
  const res = writeTopic(dir, 'Issues.md', '# Issues\n- item  \n\n\n');
  assert.equal(res.ok, true);
  assert.equal(res.name, 'issues.md');
  assert.equal(res.bytes, Buffer.byteLength('# Issues\n- item'));
  assert.equal(typeof res.updatedAt, 'number');
  const read = readTopic(dir, 'issues.md');
  assert.equal(read.ok, true);
  assert.equal(read.name, 'issues.md');
  assert.equal(read.content, '# Issues\n- item');
  assert.equal(read.bytes, res.bytes);
  assert.equal(typeof read.updatedAt, 'number');
  // 大小写不敏感查找
  assert.equal(readTopic(dir, 'ISSUES.md').content, '# Issues\n- item');
  assertMode(path.join(dir, 'memory', 'issues.md'), 0o600);
  assertMode(path.join(dir, 'memory'), 0o700);
  // CRLF 规范化
  writeTopic(dir, 'crlf.md', '# W\r\n- a\r\n');
  assert.equal(readTopic(dir, 'crlf.md').content, '# W\n- a');
  // 空内容允许
  writeTopic(dir, 'empty.md', '   \n');
  assert.equal(readTopic(dir, 'empty.md').content, '');
});

test('topic names are validated and archive.md is reserved for writes but readable', (t) => {
  const dir = makeBot(t);
  const badNames = ['../evil.md', 'a/b.md', 'a_b.md', 'x.txt', '-lead.md', '.md', '', 'bad name.md', 'Bad_Name.md'];
  for (const name of badNames) {
    expectError(() => writeTopic(dir, name, '# x'), 400, 'invalid_topic_name');
    expectError(() => readTopic(dir, name), 400, 'invalid_topic_name');
  }
  expectError(() => writeTopic(dir, 'archive.md', '# Archive'), 400, 'invalid_topic_name');
  expectError(() => writeTopic(dir, 'ARCHIVE.MD', '# Archive'), 400, 'invalid_topic_name');
  expectError(() => writeTopic(dir, 'x.md', 123), 400, 'invalid_request');
  expectError(() => readTopic(dir, 'missing.md'), 404, 'topic_not_found');
  // archive.md 可读
  fs.mkdirSync(path.join(dir, 'memory'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'memory', 'archive.md'), '# Archive\n\n- a · moved\n');
  assert.equal(readTopic(dir, 'archive.md').content, '# Archive\n\n- a · moved\n');
  // 非法名文件不进入列表
  fs.writeFileSync(path.join(dir, 'memory', 'Bad.md'), '# bad');
  fs.writeFileSync(path.join(dir, 'memory', 'notes.txt'), '# txt');
  assert.equal(listTopics(dir).some((item) => item.name === 'bad.md' || item.name === 'Bad.md'), false);
});

test('listTopics sorts topics, marks archive.md last, and excludes it from the 50-file quota', (t) => {
  const dir = makeBot(t);
  writeTopic(dir, 'zeta.md', '# Z');
  writeTopic(dir, 'alpha.md', '# A');
  writeTopic(dir, 'mid.md', '# M');
  fs.writeFileSync(path.join(dir, 'memory', 'archive.md'), '# Archive\n');
  const list = listTopics(dir);
  assert.deepEqual(list.map((item) => item.name), ['alpha.md', 'mid.md', 'zeta.md', 'archive.md']);
  assert.equal(list.at(-1).isArchive, true);
  assert.equal(list[0].isArchive, undefined);
  assert.equal(list[0].bytes, Buffer.byteLength('# A'));
  assert.equal(typeof list[0].updatedAt, 'number');
  assert.equal(listTopics(makeBot(t)).length, 0);

  const dir2 = makeBot(t);
  for (let i = 0; i < TOPIC_FILE_LIMIT; i++) writeTopic(dir2, `topic-${i}.md`, `# T${i}`);
  expectError(() => writeTopic(dir2, 'topic-50.md', '# extra'), 409, 'memory_topic_limit');
  // 覆盖已有主题不受数量限制
  assert.equal(writeTopic(dir2, 'topic-0.md', '# T0 updated').ok, true);
  // archive.md 不计入 50 个配额
  fs.writeFileSync(path.join(dir2, 'memory', 'archive.md'), '# Archive\n');
  expectError(() => writeTopic(dir2, 'topic-51.md', '# extra'), 409, 'memory_topic_limit');
  assert.equal(listTopics(dir2).filter((item) => !item.isArchive).length, TOPIC_FILE_LIMIT);
  // 删掉一个后可新增
  fs.unlinkSync(path.join(dir2, 'memory', 'topic-49.md'));
  assert.equal(writeTopic(dir2, 'topic-51.md', '# extra').ok, true);
});

test('writeTopic enforces the 16000-char limit and rejects secret content without writing', (t) => {
  const dir = makeBot(t);
  assert.equal(writeTopic(dir, 'max.md', 'a'.repeat(TOPIC_FILE_MAX)).ok, true);
  expectError(() => writeTopic(dir, 'over.md', 'a'.repeat(TOPIC_FILE_MAX + 1)), 409, 'memory_topic_full');
  assert.equal(fs.existsSync(path.join(dir, 'memory', 'over.md')), false);
  const secrets = [
    `ghp_${'A'.repeat(20)}`,
    `AKIA${'ABCDEFGHIJKLMNOP'}`,
    '-----BEGIN PRIVATE KEY-----',
    `https://user:${'p'.repeat(10)}@example.com/x`,
    'https://example.com/cb?token=abc123',
    'password: abcdef'
  ];
  for (let i = 0; i < secrets.length; i++) {
    const name = `secret-${i}.md`;
    const error = expectError(() => writeTopic(dir, name, `# Notes\n${secrets[i]}\n`), 409, 'memory_secret_detected');
    assert.equal(error.line, 2);
    assert.equal(fs.existsSync(path.join(dir, 'memory', name)), false);
  }
  assert.equal(writeTopic(dir, 'safe.md', '# Notes\n令牌读取方式：通过 API 获取').ok, true);
});

// ---------------------------------------------------------------------------
// 历史读取 / 清理
// ---------------------------------------------------------------------------

test('appendHistory builds records and readHistory pages newest-first with undoableCount', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  const e1 = appendHistory(dir, {
    at: now - 3000,
    by: {kind: 'manual', actor: 'owner'},
    change: {added: [{line: '- a', after: 'x'}], removed: []},
    undoable: true
  }, {now});
  assert.match(e1.id, /^h-\d+-[0-9a-f]{4}$/);
  assert.deepEqual(e1.by, {kind: 'manual', actor: 'owner'});
  assert.deepEqual(e1.change, {added: [{line: '- a', after: 'x'}], removed: []});
  const e2 = appendHistory(dir, {
    at: now - 2000,
    by: {kind: 'ai', source: 'AI 整理'},
    change: {added: [{line: '- b'}], removed: []},
    undoable: true
  }, {now});
  const e3 = appendHistory(dir, {
    at: now - 1000,
    by: {kind: 'manual'},
    change: {added: [], removed: [{line: '- c', after: ''}]},
    undoable: false
  }, {now});
  const all = readHistory(dir, {});
  assert.equal(all.ok, true);
  assert.deepEqual(all.entries.map((entry) => entry.id), [e3.id, e2.id, e1.id]);
  assert.equal(all.undoableCount, 2);
  assert.equal(all.total, 3);
  assert.deepEqual(all.entries[1].by, {kind: 'ai', source: 'AI 整理'});
  assert.deepEqual(all.entries[1].change.added, [{line: '- b', after: ''}]);
  const page1 = readHistory(dir, {limit: 2});
  assert.deepEqual(page1.entries.map((entry) => entry.id), [e3.id, e2.id]);
  const page2 = readHistory(dir, {before: e2.id});
  assert.deepEqual(page2.entries.map((entry) => entry.id), [e1.id]);
  assert.equal(page2.undoableCount, 2);
  expectError(() => readHistory(dir, {before: 'h-1-dead'}), 404, 'history_not_found');
  // 返回的是副本，篡改不影响文件
  all.entries[0].by.kind = 'file';
  assert.equal(readHistFile(dir).entries[2].by.kind, 'manual');
});

test('readHistory clamps limit to 1..100 and defaults to 30', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  for (let i = 0; i < 35; i++) {
    appendHistory(dir, {
      at: now - 100000 + i,
      by: {kind: 'manual'},
      change: {added: [{line: `- line ${i}`}], removed: []},
      undoable: true
    }, {now});
  }
  assert.equal(readHistory(dir, {}).entries.length, 30);
  assert.equal(readHistory(dir, {limit: 2}).entries.length, 2);
  assert.equal(readHistory(dir, {limit: 500}).entries.length, 35);
  assert.equal(readHistory(dir, {limit: '3'}).entries.length, 3);
  // 缺少 history 文件时返回空
  assert.deepEqual(readHistory(makeBot(t), {}), {ok: true, entries: [], undoableCount: 0, total: 0});
});

test('pruneHistory removes entries older than 90 days and caps at the newest 1000', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(historyPath(dir), JSON.stringify({
    version: 1,
    entries: [
      {id: 'h-old-0001', at: now - (MEMORY_HISTORY_DAYS + 1) * 86400000, by: {kind: 'manual'}, change: {added: [], removed: []}, undoable: true},
      {id: 'h-new-0001', at: now - (MEMORY_HISTORY_DAYS - 1) * 86400000, by: {kind: 'manual'}, change: {added: [], removed: []}, undoable: true}
    ]
  }));
  assert.deepEqual(pruneHistory(dir, now), {ok: true, removed: 1, remaining: 1});
  assert.deepEqual(readHistFile(dir).entries.map((entry) => entry.id), ['h-new-0001']);
  // 再次清理无变化
  assert.deepEqual(pruneHistory(dir, now), {ok: true, removed: 0, remaining: 1});

  const dir2 = makeBot(t);
  const entries = Array.from({length: 1005}, (_, i) => ({
    id: `h-${String(i).padStart(4, '0')}-0000`,
    at: now - 100000 + i,
    by: {kind: 'manual'},
    change: {added: [], removed: []},
    undoable: false
  }));
  fs.writeFileSync(historyPath(dir2), JSON.stringify({version: 1, entries}));
  const capped = pruneHistory(dir2, now);
  assert.deepEqual(capped, {ok: true, removed: 5, remaining: 1000});
  const kept = readHistFile(dir2).entries;
  assert.equal(kept.length, MEMORY_HISTORY_MAX);
  assert.equal(kept[0].id, 'h-0005-0000');
  assert.equal(kept.at(-1).id, 'h-1004-0000');
});

test('appendHistory prunes expired entries on write and corrupt history files degrade to empty', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(historyPath(dir), JSON.stringify({
    version: 1,
    entries: [{id: 'h-old-0001', at: now - (MEMORY_HISTORY_DAYS + 1) * 86400000, by: {kind: 'manual'}, change: {added: [], removed: []}, undoable: true}]
  }));
  appendHistory(dir, {at: now, by: {kind: 'manual'}, change: {added: [], removed: []}, undoable: true}, {now});
  const entries = readHistFile(dir).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].at, now);

  const dir2 = makeBot(t);
  fs.writeFileSync(historyPath(dir2), '{not json');
  assert.deepEqual(readHistory(dir2, {}), {ok: true, entries: [], undoableCount: 0, total: 0});
  const record = appendHistory(dir2, {at: now, by: {kind: 'manual'}, change: {}, undoable: true}, {now});
  assert.equal(readHistFile(dir2).entries.length, 1);
  assert.equal(readHistFile(dir2).entries[0].id, record.id);
});

// ---------------------------------------------------------------------------
// 撤销
// ---------------------------------------------------------------------------

test('undoHistoryEntry undoes an add, writes a reverse entry and cannot be undone twice', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const added = addEntry(dir, {text: '要撤销的一条', date: '2026-12-31', source: '手动添加', now});
  const undone = undoHistoryEntry(dir, added.history.id, {now});
  assert.equal(undone.ok, true);
  assert.equal(undone.entryId, added.history.id);
  assert.equal(undone.memory, SAMPLE_MEMORY);
  assert.equal(readMemFile(dir), SAMPLE_MEMORY);
  assert.equal(undone.hash, sha16(SAMPLE_MEMORY));
  const entries = readHistFile(dir).entries;
  assert.equal(entries.length, 2);
  const reverse = entries[1];
  assert.deepEqual(reverse.by, {kind: 'undo', of: added.history.id});
  assert.equal(reverse.undoable, false);
  assert.deepEqual(reverse.change, {added: [], removed: added.history.change.added});
  assert.equal(undone.historyEntry.id, reverse.id);
  // 已撤销 → 再次撤销 409
  const again = expectError(() => undoHistoryEntry(dir, added.history.id, {now}), 409, 'undo_not_possible');
  assert.equal(again.reason, 'already_undone');
  // 撤销记录本身不可撤销
  const undoRecord = expectError(() => undoHistoryEntry(dir, reverse.id, {now}), 409, 'undo_not_possible');
  assert.equal(undoRecord.reason, 'undo_entry');
  // 不存在 → 404
  expectError(() => undoHistoryEntry(dir, 'h-1-dead', {now}), 404, 'history_not_found');
});

test('undoHistoryEntry of a first add restores the header-only file', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  const added = addEntry(dir, {text: '第一条', date: '2026-12-31', now});
  assert.equal(readMemFile(dir), `${MEMORY_HEADER}\n- 2026-12-31：第一条\n`);
  assert.deepEqual(added.history.change.added, [{line: '- 2026-12-31：第一条', after: DESC}]);
  const undone = undoHistoryEntry(dir, added.history.id, {now});
  assert.equal(undone.ok, true);
  assert.equal(readMemFile(dir), MEMORY_HEADER);
});

test('undoHistoryEntry of a delete restores the exact original bytes', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const target = readMemory(dir).entries[1]; // L6
  const deleted = deleteEntry(dir, target.id, {actor: 'owner', now});
  assert.equal(deleted.changed, true);
  assert.equal(readMemory(dir).entries.length, 3);
  const undone = undoHistoryEntry(dir, deleted.history.id, {now});
  assert.equal(undone.ok, true);
  assert.equal(readMemFile(dir), SAMPLE_MEMORY);
  assert.equal(readHistFile(dir).entries.at(-1).by.of, deleted.history.id);
});

test('undoHistoryEntry of an edit restores the old line in place', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const target = readMemory(dir).entries[1];
  const edited = editEntry(dir, target.id, {text: '临时改一下', now});
  assert.notEqual(readMemFile(dir), SAMPLE_MEMORY);
  const undone = undoHistoryEntry(dir, edited.history.id, {now});
  assert.equal(undone.ok, true);
  assert.equal(readMemFile(dir), SAMPLE_MEMORY);
});

test('undoHistoryEntry of an archive restores MEMORY.md and keeps the archive copy', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const entries = readMemory(dir).entries;
  const archived = archiveEntries(dir, [entries[0].id, entries[2].id], {now});
  assert.equal(archived.archived, 2);
  const archiveBefore = fs.readFileSync(path.join(dir, 'memory', 'archive.md'), 'utf8');
  const undone = undoHistoryEntry(dir, archived.history.id, {now});
  assert.equal(undone.ok, true);
  assert.equal(readMemFile(dir), SAMPLE_MEMORY);
  assert.equal(fs.readFileSync(path.join(dir, 'memory', 'archive.md'), 'utf8'), archiveBefore);
});

test('undoHistoryEntry restores contiguous removed lines (archived neighbours) exactly', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const entries = readMemory(dir).entries;
  const archived = archiveEntries(dir, [entries[1].id, entries[2].id], {now});
  const removed = archived.history.change.removed;
  assert.equal(removed.length, 2);
  assert.equal(removed[1].after, removed[0].line); // 连续被移除行以前一被移除行为锚点
  const undone = undoHistoryEntry(dir, archived.history.id, {now});
  assert.equal(undone.ok, true);
  assert.equal(readMemFile(dir), SAMPLE_MEMORY);
});

test('undoHistoryEntry inserts restored lines with an empty anchor before the first list line', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), `# Memory\n\n${DESC}\n\n- 2026-12-30：已有\n`);
  const record = appendHistory(dir, {
    at: now,
    by: {kind: 'manual'},
    change: {added: [], removed: [{line: '- 2026-12-31：将恢复', after: ''}]},
    undoable: true
  }, {now});
  const undone = undoHistoryEntry(dir, record.id, {now});
  assert.equal(undone.ok, true);
  assert.equal(readMemFile(dir), `# Memory\n\n${DESC}\n\n- 2026-12-31：将恢复\n- 2026-12-30：已有\n`);
});

test('undoHistoryEntry rejects stale targets with undo_stale', (t) => {
  const now = Date.now();
  // (a) added 行之后被改掉
  const dir = makeBot(t);
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const added = addEntry(dir, {text: '临时事实', date: '2026-12-31', now});
  editEntry(dir, added.entry.id, {text: '改过的内容', now});
  expectError(() => undoHistoryEntry(dir, added.history.id, {now}), 409, 'undo_stale');

  // (b) added 的锚点缺失
  const dir2 = makeBot(t);
  fs.writeFileSync(memPath(dir2), SAMPLE_MEMORY);
  const record2 = appendHistory(dir2, {
    at: now,
    by: {kind: 'manual'},
    change: {
      added: [{
        line: '- 2026-12-31：magpie issue #72 根因是会话状态缓存未清理，修复见 PR #88。 · from: 会话 · #72 根因分析',
        after: '不存在的锚点行'
      }],
      removed: []
    },
    undoable: true
  }, {now});
  expectError(() => undoHistoryEntry(dir2, record2.id, {now}), 409, 'undo_stale');

  // (c) removed 行又重新出现在当前文件
  const dir3 = makeBot(t);
  fs.writeFileSync(memPath(dir3), SAMPLE_MEMORY);
  const record3 = appendHistory(dir3, {
    at: now,
    by: {kind: 'manual'},
    change: {
      added: [],
      removed: [{
        line: '- 2026-12-20：owner 决定：issue 值班只做只读分析，评论需批准。',
        after: '- 2026-12-28：发布前必须先在 darwin-arm64 本机实测通过，再构建其余平台。 · from: 手动添加'
      }]
    },
    undoable: true
  }, {now});
  expectError(() => undoHistoryEntry(dir3, record3.id, {now}), 409, 'undo_stale');

  // (d) removed 的锚点缺失
  const dir4 = makeBot(t);
  fs.writeFileSync(memPath(dir4), SAMPLE_MEMORY);
  const record4 = appendHistory(dir4, {
    at: now,
    by: {kind: 'manual'},
    change: {added: [], removed: [{line: '- 2020-01-01：已不存在的行', after: '已不存在的锚点'}]},
    undoable: true
  }, {now});
  expectError(() => undoHistoryEntry(dir4, record4.id, {now}), 409, 'undo_stale');
});

test('undoHistoryEntry handles tidy-up entries and reports undo_superseded when superseded', (t) => {
  const now = Date.now();
  // 有效的 tidy-up 撤销：还原旧行、移除新增行，只回滚 MEMORY.md
  const dir = makeBot(t);
  const current = [
    '# Memory', '', DESC, '',
    '- 2026-12-31：整理新增',
    '- 2026-12-30：旧事实',
    ''
  ].join('\n');
  fs.writeFileSync(memPath(dir), current);
  const tidy = appendHistory(dir, {
    at: now,
    by: {kind: 'tidy-up'},
    change: {
      added: [{line: '- 2026-12-31：整理新增', after: DESC}],
      removed: [{line: '- 2026-12-29：待退役', after: '- 2026-12-30：旧事实'}]
    },
    undoable: true
  }, {now});
  const undone = undoHistoryEntry(dir, tidy.id, {now});
  assert.equal(undone.ok, true);
  assert.equal(readMemFile(dir), ['# Memory', '', DESC, '', '- 2026-12-30：旧事实', '- 2026-12-29：待退役', ''].join('\n'));

  // 整理后又有变更 → undo_superseded
  const dir2 = makeBot(t);
  fs.writeFileSync(memPath(dir2), SAMPLE_MEMORY);
  const superseded = appendHistory(dir2, {
    at: now,
    by: {kind: 'tidy-up'},
    change: {added: [{line: '- 2026-12-31：整理新增', after: DESC}], removed: []},
    undoable: true
  }, {now});
  expectError(() => undoHistoryEntry(dir2, superseded.id, {now}), 409, 'undo_superseded');
});

test('undoHistoryEntry refuses secret entries with undo_not_possible', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  const added = addEntry(dir, {text: 'password: abcdef', date: '2026-12-31', now});
  assert.equal(added.history.undoable, false);
  const error = expectError(() => undoHistoryEntry(dir, added.history.id, {now}), 409, 'undo_not_possible');
  assert.equal(error.reason, 'secret');
  assert.match(error.message, /密钥/);
  assert.equal(readMemFile(dir).includes('password: abcdef'), false);
});

// ---------------------------------------------------------------------------
// 外部手改检测
// ---------------------------------------------------------------------------

test('syncExternalMemory records one by:{kind:file} history per external change without rewriting', (t) => {
  const dir = makeBot(t);
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const first = readMemory(dir);
  assert.equal(readMemory(dir).memoryHash, first.memoryHash);
  assert.equal(fs.existsSync(historyPath(dir)), false);

  const externallyEdited = `${SAMPLE_MEMORY}- 2026-12-31：外部手写的事实\n`;
  fs.writeFileSync(memPath(dir), externallyEdited);
  const second = readMemory(dir);
  assert.equal(second.memory, externallyEdited);
  assert.equal(second.exists, true);
  assert.equal(readMemFile(dir), externallyEdited); // 不回填、不改写
  let history = readHistFile(dir).entries;
  assert.equal(history.length, 1);
  assert.equal(history[0].by.kind, 'file');
  assert.equal(history[0].undoable, true);
  assert.deepEqual(history[0].change.added, [
    {line: '- 2026-12-31：外部手写的事实', after: '- 2026-11-30：历史无来源条目示例。'}
  ]);
  assert.deepEqual(history[0].change.removed, []);

  // 同一 hash 只记一次
  readMemory(dir);
  readMemory(dir);
  assert.equal(readHistFile(dir).entries.length, 1);

  // 再次外部修改 → 第二条 file
  fs.writeFileSync(memPath(dir), externallyEdited.replace('- 2026-11-30：历史无来源条目示例。\n', ''));
  const third = readMemory(dir);
  assert.equal(third.memory.includes('- 2026-11-30'), false);
  history = readHistFile(dir).entries;
  assert.equal(history.length, 2);
  assert.equal(history[1].by.kind, 'file');
  assert.deepEqual(history[1].change.removed, [
    {line: '- 2026-11-30：历史无来源条目示例。', after: '- 2026-12-20：owner 决定：issue 值班只做只读分析，评论需批准。'}
  ]);

  // sync 本身可直接调用：无变化时返回 recorded:false
  const synced = syncExternalMemory(dir);
  assert.equal(synced.changed, false);
  assert.equal(synced.recorded, false);
});

test('a server write syncs external edits first and keeps both history entries', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  readMemory(dir); // 建立基线
  fs.writeFileSync(memPath(dir), `${SAMPLE_MEMORY}- 2026-12-31：外部新增\n`);
  const added = addEntry(dir, {text: '服务端新增', date: '2026-12-31', now});
  assert.equal(added.ok, true);
  assert.deepEqual(readHistFile(dir).entries.map((entry) => entry.by.kind), ['file', 'manual']);
  const mem = readMemFile(dir);
  assert.ok(mem.includes('- 2026-12-31：服务端新增'));
  assert.ok(mem.includes('- 2026-12-31：外部新增'));
  // 服务端写入后，再读不再产生 file 历史
  readMemory(dir);
  assert.equal(readHistFile(dir).entries.length, 2);
});

test('external changes containing secrets are recorded redacted and not undoable', (t) => {
  const dir = makeBot(t);
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  readMemory(dir);
  const secretLine = `- 2026-12-31：my password: password`;
  fs.writeFileSync(memPath(dir), `${SAMPLE_MEMORY}${secretLine}\n`);
  readMemory(dir);
  const record = readHistFile(dir).entries[0];
  assert.equal(record.by.kind, 'file');
  assert.equal(record.undoable, false);
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes('my password'), false);
  assert.ok(serialized.includes(SECRET_PLACEHOLDER));
  // 文件本身不回填（保持外部修改的原样）
  assert.ok(readMemFile(dir).includes('my password'));
});

test('writeMemoryAtomic updates the baseline so server writes never look like external edits', (t) => {
  const dir = makeBot(t);
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  readMemory(dir);
  const next = `${SAMPLE_MEMORY}- 2026-12-31：服务端直写\n`;
  writeMemoryAtomic(dir, next);
  const info = readMemory(dir);
  assert.equal(info.memory, next);
  assert.equal(fs.existsSync(historyPath(dir)), false);
});

test('a "restart" (forgotten cache) re-baselines without recording an external change', (t) => {
  const dir = makeBot(t);
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  readMemory(dir);
  fs.writeFileSync(memPath(dir), `${SAMPLE_MEMORY}- 2026-12-31：重启期间的外部手改\n`);
  forgetBotCache(dir); // 模拟进程重启：进程内基线丢失
  const info = readMemory(dir);
  assert.ok(info.memory.includes('重启期间的外部手改'));
  assert.equal(fs.existsSync(historyPath(dir)), false);
  // 之后的外部修改仍会被发现
  fs.writeFileSync(memPath(dir), `${info.memory}- 2026-12-31：重启后的外部手改\n`);
  readMemory(dir);
  const entries = readHistFile(dir).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].by.kind, 'file');
});

// ---------------------------------------------------------------------------
// 版本缓存
// ---------------------------------------------------------------------------

test('rememberVersion/versionByHash keep an LRU of 16 versions per bot', (t) => {
  const dir = makeBot(t);
  for (let i = 0; i < VERSION_CACHE_LIMIT + 1; i++) rememberVersion(dir, `version-${i}`);
  assert.equal(versionByHash(dir, sha16('version-0')), null);
  assert.equal(versionByHash(dir, sha16('version-16')), 'version-16');
  // 访问当下最旧的 version-1，刷新其新鲜度
  assert.equal(versionByHash(dir, sha16('version-1')), 'version-1');
  rememberVersion(dir, 'version-17');
  assert.equal(versionByHash(dir, sha16('version-2')), null);
  assert.equal(versionByHash(dir, sha16('version-1')), 'version-1');
  // 每个 bot 独立
  const dir2 = makeBot(t);
  assert.equal(versionByHash(dir2, sha16('version-1')), null);
  rememberVersion(dir2, 'other');
  assert.equal(versionByHash(dir2, sha16('other')), 'other');
  // 可显式传入 hash
  rememberVersion(dir2, 'payload', 'customhash0000000');
  assert.equal(versionByHash(dir2, 'customhash0000000'), 'payload');
  forgetBotCache(dir2);
  assert.equal(versionByHash(dir2, 'customhash0000000'), null);
});

test('applyMemoryChange remembers both the previous and the new MEMORY version', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const oldHash = sha16(SAMPLE_MEMORY);
  const added = addEntry(dir, {text: '版本缓存测试', date: '2026-12-31', now});
  assert.equal(versionByHash(dir, oldHash), SAMPLE_MEMORY);
  assert.equal(versionByHash(dir, added.hash), readMemFile(dir));
});

// ---------------------------------------------------------------------------
// 并发 / 冲突
// ---------------------------------------------------------------------------

test('expectedHash optimistic locking reports memory_conflict with currentHash', (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  fs.writeFileSync(memPath(dir), SAMPLE_MEMORY);
  const initialHash = readMemory(dir).memoryHash;
  const first = putMemory(dir, {
    memory: `${SAMPLE_MEMORY}- 2026-12-31：第一次保存\n`,
    expectedHash: initialHash,
    now
  });
  assert.equal(first.ok, true);
  const conflict = expectError(
    () => putMemory(dir, {
      memory: `${SAMPLE_MEMORY}- 2026-12-31：第二次保存\n`,
      expectedHash: initialHash,
      now
    }),
    409,
    'memory_conflict'
  );
  assert.equal(conflict.currentHash, sha16(readMemFile(dir)));
  assert.equal(conflict.currentHash, first.hash);
  const second = putMemory(dir, {
    memory: `${SAMPLE_MEMORY}- 2026-12-31：第二次保存\n`,
    expectedHash: first.hash,
    now
  });
  assert.equal(second.ok, true);
  assert.equal(second.hash, sha16(readMemFile(dir)));
});

test('concurrent writes are serialized and keep memory and history consistent', async (t) => {
  const dir = makeBot(t);
  const now = Date.now();
  const results = await Promise.all([
    Promise.resolve().then(() => addEntry(dir, {text: '并发一', date: '2026-12-30', now})),
    Promise.resolve().then(() => addEntry(dir, {text: '并发二', date: '2026-12-31', now}))
  ]);
  assert.equal(results.length, 2);
  const entries = readMemory(dir).entries;
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((entry) => entry.text).sort(), ['并发一', '并发二']);
  const history = readHistFile(dir).entries;
  assert.equal(history.length, 2);
  assert.equal(history.every((entry) => entry.by.kind === 'manual' && entry.change.added.length === 1), true);
  // 同一 expectedHash 并发保存：先到者成功、后到者 409
  const hash = readMemory(dir).memoryHash;
  const both = await Promise.allSettled([
    Promise.resolve().then(() => putMemory(dir, {memory: `${readMemFile(dir)}- 2026-12-31：A\n`, expectedHash: hash, now})),
    Promise.resolve().then(() => putMemory(dir, {memory: `${readMemFile(dir)}- 2026-12-31：B\n`, expectedHash: hash, now}))
  ]);
  const fulfilled = both.filter((item) => item.status === 'fulfilled');
  const rejected = both.filter((item) => item.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'memory_conflict');
  assert.equal(rejected[0].reason.status, 409);
  await expectErrorAsync(
    () => Promise.resolve().then(() => putMemory(dir, {memory: 'x', expectedHash: 'badbadbadbadbad0', now})),
    409,
    'memory_conflict'
  );
});


