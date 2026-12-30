import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import platform, {cursorGlobalStorageFor, cursorWorkspaceStorageFor} from '../lib/platform.js';
import {splitSqlStatements} from '../control/sqlite-worker.js';
import {encodeProtoVarint} from '../control/agent-host.js';
import {
  IDE_SYNC_FILE,
  buildIdeSessionRecords,
  buildTranscriptTurns,
  cleanTitle,
  createCursorIdeSync,
  deterministicUuid,
  extractUserQueryText,
  richTextJson,
  stateMessageRefs
} from '../control/cursor-ide-sync.js';

// Fixture rows are seeded through the sqlite3 CLI, like cursor-store.test.js;
// Windows without it skips because the Bun fallback is unreachable from the
// Node test runner.
const SQLITE = platform.current.sqlite3();
const SKIP = SQLITE ? false : '需要 sqlite3 可执行文件';

const SESSION = '44444444-4444-4444-8444-444444444444';
const NATIVE = '66666666-6666-4666-8666-666666666666';
const TEMPLATE = '55555555-5555-4555-8555-555555555555';
const WORKSPACE = 'cccccccccccccccccccccccccccccccc';
const PROJECT = '/tmp/cursor-ide-sync-project';

const HEX_USER = '11'.repeat(32);
const HEX_ASSISTANT = '22'.repeat(32);
const HEX_USER_2 = '33'.repeat(32);
const HEX_ASSISTANT_2 = '44'.repeat(32);

function sql(dbPath, statement) {
  return execFileSync(SQLITE, [dbPath], {input: statement, encoding: 'utf8'});
}

function query(dbPath, statement) {
  const out = execFileSync(SQLITE, ['-json', '-readonly', dbPath, statement], {encoding: 'utf8'}).trim();
  return out ? JSON.parse(out) : [];
}

function quote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function stateFor(hexIds) {
  const parts = [];
  for (const hex of hexIds) {
    const id = Buffer.from(hex, 'hex');
    parts.push(Buffer.concat([
      encodeProtoVarint((1 << 3) | 2),
      encodeProtoVarint(id.length),
      id
    ]));
  }
  return `~${Buffer.concat(parts).toString('base64')}`;
}

const USER_TEXT = (query) => JSON.stringify({
  role: 'user',
  content: [{text: `<user_info>\nnoise\n</user_info>\n<user_query>\n${query}\n</user_query>`}]
});

const ASSISTANT_TEXT = (reasoning, text) => JSON.stringify({
  role: 'assistant',
  content: [
    {type: 'reasoning', text: reasoning},
    {type: 'tool-call', args: {cmd: 'ls'}},
    {type: 'text', text}
  ]
});

function makeWorld(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-ide-sync-'));
  const saved = {};
  for (const key of ['XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA']) saved[key] = process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else if (process.platform !== 'darwin') {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
  }
  t.after(() => {
    fs.rmSync(home, {recursive: true, force: true});
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const globalStorage = cursorGlobalStorageFor(home);
  const workspaceStorage = cursorWorkspaceStorageFor(home);
  fs.mkdirSync(globalStorage, {recursive: true});
  fs.mkdirSync(path.join(workspaceStorage, WORKSPACE), {recursive: true});
  fs.writeFileSync(path.join(workspaceStorage, WORKSPACE, 'workspace.json'), JSON.stringify({folder: `file://${PROJECT}`}));

  const stateDb = path.join(globalStorage, 'state.vscdb');
  const root = path.join(home, 'config-root');
  fs.mkdirSync(root, {recursive: true});

  const head = {
    type: 'head',
    composerId: TEMPLATE,
    name: '模板会话',
    createdAt: 1000,
    lastUpdatedAt: 2000,
    conversationCheckpointLastUpdatedAt: 2000,
    subtitle: '旧副标题',
    workspaceIdentifier: {id: WORKSPACE, uri: {$mid: 1, fsPath: PROJECT, external: `file://${PROJECT}`, path: PROJECT, scheme: 'file'}}
  };
  const data = {
    _v: 18,
    composerId: TEMPLATE,
    name: '模板会话',
    text: '草稿',
    richText: '草稿',
    headerLog: {chunkSize: 256, chunkCount: 1, count: 3, generation: 'gen-1'},
    fullConversationHeadersOnly: [],
    conversationMap: {},
    context: {composers: []},
    status: 'completed'
  };
  const headers = [
    {bubbleId: 'h-1', type: 1, grouping: {isRenderable: true, hasText: true, isShortPlainText: true, toolDisplayComputed: true}, contentHeightHint: 42},
    {bubbleId: 'h-1/s:0', type: 2, grouping: {isRenderable: true, capabilityType: 30, hasThinking: true, thinkingDurationMs: 10, toolDisplayComputed: true}},
    {bubbleId: 'h-1/s:1', type: 2, grouping: {isRenderable: true, hasText: true, hasReplyText: true, isKeptFinalAiVisibleOutsideWorkedForGroup: true, toolDisplayComputed: true}}
  ];
  const inserts = [
    'CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, recency INTEGER, checkpointAt INTEGER, value TEXT, subagentTypeName TEXT);',
    'CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);',
    `INSERT INTO composerHeaders VALUES (${quote(TEMPLATE)}, ${quote(WORKSPACE)}, 1000, 2000, 0, 0, 2000, 2000, ${quote(JSON.stringify(head))}, '');`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`composerData:${TEMPLATE}`)}, ${quote(JSON.stringify(data))});`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`composerConvHeaders:${TEMPLATE}:000000`)}, ${quote(JSON.stringify(headers))});`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`bubbleId:${TEMPLATE}:h-1`)}, ${quote(JSON.stringify({_v: 3, type: 1, bubbleId: 'h-1', text: '模板', richText: '{}', context: {composers: []}, modelInfo: {modelName: 'm'}}))});`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`bubbleId:${TEMPLATE}:h-1/s:0`)}, ${quote(JSON.stringify({_v: 3, type: 2, bubbleId: 'h-1/s:0', thinking: {text: '模板思考'}, thinkingDurationMs: 5, thinkingStyle: 1, capabilityType: 30}))});`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`bubbleId:${TEMPLATE}:h-1/s:1`)}, ${quote(JSON.stringify({_v: 3, type: 2, bubbleId: 'h-1/s:1', text: '模板回答', thinkingStyle: 1}))});`
  ];
  sql(stateDb, inserts.join('\n'));

  // Agent Host session store: message blobs referenced by the state + prompts.
  const sessionDir = path.join(home, '.grok', 'agent-host-daemon', 'sessions', SESSION);
  fs.mkdirSync(sessionDir, {recursive: true});
  const sessionDb = path.join(sessionDir, 'session.sqlite');
  sql(sessionDb, [
    'CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);',
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`agentKv:blob:${HEX_USER}`)}, ${quote(USER_TEXT('你好呀'))});`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`agentKv:blob:${HEX_ASSISTANT}`)}, ${quote(ASSISTANT_TEXT('想想', '你好！'))});`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`agentKv:blob:${HEX_USER_2}`)}, ${quote(USER_TEXT('再来一轮'))});`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`agentKv:blob:${HEX_ASSISTANT_2}`)}, ${quote(ASSISTANT_TEXT('再想想', '收到。'))});`
  ].join('\n'));

  return {home, root, stateDb, sessionDb, stateDbPath: stateDb};
}

// ---------- pure helpers ----------

test('extractUserQueryText reads the last user_query block only', () => {
  const text = '<user_info>a</user_info>\n<user_query>\n第一问\n</user_query>\n<system_reminder>x</system_reminder>';
  assert.equal(extractUserQueryText(text), '第一问');
  assert.equal(extractUserQueryText('没有标签'), '');
  assert.equal(extractUserQueryText(''), '');
});

test('buildTranscriptTurns pairs user queries with thinking and final text', () => {
  const messages = [
    {role: 'system', content: 'system prompt'},
    {role: 'user', content: [{text: '<user_info>ctx</user_info>'}]},
    {role: 'user', content: [{text: '<user_query>第一问</user_query>'}]},
    {role: 'assistant', content: [{type: 'reasoning', text: '思考一'}, {type: 'tool-call', args: {}}]},
    {role: 'tool', content: [{type: 'tool-result', text: '结果'}]},
    {role: 'assistant', content: [{type: 'reasoning', text: '思考二'}, {type: 'text', text: '回答一'}]},
    {role: 'user', content: [{text: '<system_reminder>noise</system_reminder><user_query>第二问</user_query>'}]},
    {role: 'assistant', content: [{type: 'text', text: '回答二'}]}
  ];
  const turns = buildTranscriptTurns(messages);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0], {user: '第一问', thinking: '思考一\n\n思考二', final: '回答一'});
  assert.deepEqual(turns[1], {user: '第二问', thinking: '', final: '回答二'});
});

test('buildTranscriptTurns falls back to the title when no user_query exists', () => {
  const turns = buildTranscriptTurns([
    {role: 'assistant', content: [{type: 'text', text: '只有回答'}]}
  ], {fallbackTitle: '标题兜底'});
  assert.deepEqual(turns, [{user: '标题兜底', thinking: '', final: '只有回答'}]);
  assert.deepEqual(buildTranscriptTurns([], {}), []);
});

test('deterministicUuid is stable, uuid-shaped and differs per key', () => {
  const a = deterministicUuid(SESSION, 'human:0');
  const b = deterministicUuid(SESSION, 'human:0');
  const c = deterministicUuid(SESSION, 'human:1');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('stateMessageRefs extracts the 32-byte message blob ids from field 1', () => {
  const state = stateFor([HEX_USER, HEX_ASSISTANT]);
  assert.deepEqual(stateMessageRefs(state), [{hex: HEX_USER}, {hex: HEX_ASSISTANT}]);
  assert.deepEqual(stateMessageRefs(''), []);
  assert.deepEqual(stateMessageRefs('not-a-state'), []);
});

test('richTextJson mirrors the lexical paragraph shape', () => {
  const parsed = JSON.parse(richTextJson('第一行\n第二行'));
  assert.equal(parsed.root.type, 'root');
  assert.equal(parsed.root.children.length, 2);
  assert.equal(parsed.root.children[0].type, 'paragraph');
  assert.equal(parsed.root.children[0].children[0].text, '第一行');
  assert.equal(parsed.root.children[1].children[0].text, '第二行');
});

test('buildIdeSessionRecords writes inline headers without a headerLog', () => {
  const records = buildIdeSessionRecords({
    sessionId: SESSION,
    title: '你好呀',
    stateStr: '~AAAA',
    messages: [
      {role: 'user', content: [{text: '<user_query>你好呀</user_query>'}]},
      {role: 'assistant', content: [{type: 'reasoning', text: '想想'}, {type: 'text', text: '你好！'}]}
    ],
    createdAt: 3000,
    updatedAt: 4000,
    workspaceId: WORKSPACE,
    workspaceFolder: PROJECT,
    templates: {
      head: {type: 'head', composerId: TEMPLATE, name: 'tpl'},
      data: {_v: 18, composerId: TEMPLATE, name: 'tpl', text: 'draft', richText: 'draft'},
      human: {_v: 3, type: 1, bubbleId: 'h', text: 'tpl', richText: '{}'},
      think: {_v: 3, type: 2, bubbleId: 'th', thinking: {text: 'tpl'}},
      text: {_v: 3, type: 2, bubbleId: 'tx', text: 'tpl'}
    }
  });
  assert.ok(records);
  assert.equal(records.turns, 1);
  assert.equal(records.hasFinal, true);
  assert.equal(records.bubbles.length, 3);
  assert.equal(records.headers.length, 3);
  const data = JSON.parse(records.data);
  assert.equal(data.headerLog, undefined);
  assert.equal('headerLog' in data, false);
  assert.equal(data.fullConversationHeadersOnly.length, 3);
  assert.equal(data.conversationState, '~AAAA');
  assert.equal(data.composerId, SESSION);
  assert.equal(data.name, '你好呀');
  assert.equal(data.subtitle, '你好！');
  assert.equal(data.text, '');
  assert.equal(data.workspaceIdentifier.id, WORKSPACE);
  assert.equal(data.fullConversationHeadersOnly[0].type, 1);
  assert.equal(data.fullConversationHeadersOnly[1].grouping.hasThinking, true);
  assert.equal(data.fullConversationHeadersOnly[2].grouping.hasText, true);
  const byKey = new Map(records.bubbles.map((bubble) => [bubble.key, JSON.parse(bubble.value)]));
  const humanKey = `bubbleId:${SESSION}:${deterministicUuid(SESSION, 'human:0')}`;
  assert.equal(byKey.get(humanKey).text, '你好呀');
  const think = byKey.get(`${humanKey}/s:0`);
  assert.equal(think.thinking.text, '想想');
  const answer = byKey.get(`${humanKey}/s:1`);
  assert.equal(answer.text, '你好！');
  const head = JSON.parse(records.head);
  assert.equal(head.composerId, SESSION);
  assert.equal(head.name, '你好呀');
  assert.equal(head.workspaceIdentifier.id, WORKSPACE);
});

test('buildIdeSessionRecords returns null without templates or turns', () => {
  assert.equal(buildIdeSessionRecords({sessionId: SESSION, templates: null}), null);
  assert.equal(buildIdeSessionRecords({
    sessionId: SESSION,
    templates: {head: {}, data: {}, human: {}, text: {}},
    messages: []
  }), null);
  assert.equal(cleanTitle('  a\n b  '), 'a b');
});

test('splitSqlStatements keeps semicolons inside quoted JSON intact', () => {
  const statements = splitSqlStatements(
    "BEGIN IMMEDIATE;\nINSERT INTO t (key, value) VALUES ('k', '{\"text\":\"a;b\",\"x\":\"it''s;ok\"}');\nCOMMIT;"
  );
  assert.equal(statements.length, 3);
  assert.equal(statements[0], 'BEGIN IMMEDIATE');
  assert.match(statements[1], /a;b/);
  assert.equal(statements[2], 'COMMIT');
});

// ---------- orchestrator against a fixture store ----------

test('syncSession writes composerHeaders + inline composerData + bubbles and registers the chat', {skip: SKIP}, async (t) => {
  const world = makeWorld(t);
  const logs = [];
  const state = stateFor([HEX_USER, HEX_ASSISTANT]);
  const sync = createCursorIdeSync({
    home: world.home,
    root: world.root,
    log: (line) => logs.push(line),
    now: () => 5000,
    readState: async () => state
  });

  const result = await sync.syncSession({
    id: SESSION,
    title: '你好呀',
    workspace: PROJECT,
    createdAt: 3000,
    updatedAt: 4000
  });
  assert.equal(result.status, 'synced');
  assert.equal(result.turns, 1);
  assert.equal(result.hasFinal, true);

  const headers = query(world.stateDb, `SELECT * FROM composerHeaders WHERE composerId = '${SESSION}'`);
  assert.equal(headers.length, 1);
  assert.equal(headers[0].workspaceId, WORKSPACE);
  assert.equal(headers[0].createdAt, 3000);
  assert.equal(headers[0].lastUpdatedAt, 4000);
  assert.equal(JSON.parse(headers[0].value).name, '你好呀');

  const dataRow = query(world.stateDb, `SELECT value FROM cursorDiskKV WHERE key = 'composerData:${SESSION}'`);
  const data = JSON.parse(dataRow[0].value);
  assert.equal('headerLog' in data, false);
  assert.equal(data.fullConversationHeadersOnly.length, 3);
  assert.equal(data.conversationState, state);
  assert.equal(data.name, '你好呀');
  assert.equal(data.subtitle, '你好！');
  assert.equal(data.status, 'completed');

  const bubbles = query(world.stateDb, `SELECT key, value FROM cursorDiskKV WHERE key GLOB 'bubbleId:${SESSION}:*'`);
  assert.equal(bubbles.length, 3);
  const humanKey = `bubbleId:${SESSION}:${deterministicUuid(SESSION, 'human:0')}`;
  const human = bubbles.find((row) => row.key === humanKey);
  assert.ok(human);
  assert.equal(JSON.parse(human.value).text, '你好呀');
  assert.ok(bubbles.find((row) => row.key === `${humanKey}/s:0`));
  assert.ok(bubbles.find((row) => row.key === `${humanKey}/s:1`));

  const registry = JSON.parse(fs.readFileSync(path.join(world.root, IDE_SYNC_FILE), 'utf8'));
  assert.ok(registry.sessions[SESSION]);
  assert.equal(registry.sessions[SESSION].title, '你好呀');
  assert.equal(registry.sessions[SESSION].updatedAt, 4000);
  assert.ok(logs.some((line) => line.includes('cursor ide sync: session=')));
});

test('syncSession never touches a chat Cursor already owns', {skip: SKIP}, async (t) => {
  const world = makeWorld(t);
  sql(world.stateDb, [
    `INSERT INTO composerHeaders VALUES (${quote(NATIVE)}, ${quote(WORKSPACE)}, 1, 2, 0, 0, 2, 2, ${quote(JSON.stringify({type: 'head', composerId: NATIVE, name: '原生'}))}, '');`,
    `INSERT INTO cursorDiskKV (key, value) VALUES (${quote(`composerData:${NATIVE}`)}, ${quote(JSON.stringify({_v: 18, composerId: NATIVE, name: '原生'}))});`
  ].join('\n'));
  const sync = createCursorIdeSync({
    home: world.home,
    root: world.root,
    now: () => 5000,
    readState: async () => stateFor([HEX_USER, HEX_ASSISTANT])
  });
  const result = await sync.syncSession({id: NATIVE, title: '改名', workspace: PROJECT, updatedAt: 4000});
  assert.equal(result.skipped, 'native');
  const data = JSON.parse(query(world.stateDb, `SELECT value FROM cursorDiskKV WHERE key = 'composerData:${NATIVE}'`)[0].value);
  assert.equal(data.fullConversationHeadersOnly, undefined);
  assert.equal(data.name, '原生');
});

test('resync keeps bubble ids stable and adds the completed answer', {skip: SKIP}, async (t) => {
  const world = makeWorld(t);
  let state = stateFor([HEX_USER]);
  let clock = 5000;
  const sync = createCursorIdeSync({
    home: world.home,
    root: world.root,
    now: () => clock,
    readState: async () => state
  });

  const first = await sync.syncSession({id: SESSION, title: '你好呀', workspace: PROJECT, createdAt: 3000, updatedAt: 4000});
  assert.equal(first.status, 'synced');
  assert.equal(first.hasFinal, false);
  const before = query(world.stateDb, `SELECT key FROM cursorDiskKV WHERE key GLOB 'bubbleId:${SESSION}:*'`);
  assert.equal(before.length, 1);

  state = stateFor([HEX_USER, HEX_ASSISTANT]);
  clock = 9000;
  const second = await sync.syncSession({id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 9000}, {ignoreUpdatedAt: true});
  assert.equal(second.status, 'synced');
  assert.equal(second.hasFinal, true);
  const after = query(world.stateDb, `SELECT key FROM cursorDiskKV WHERE key GLOB 'bubbleId:${SESSION}:*' ORDER BY key`);
  assert.equal(after.length, 3);
  assert.ok(after.some((row) => row.key === before[0].key), 'the first human bubble keeps its id');

  const third = await sync.syncSession({id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 10000}, {ignoreUpdatedAt: true});
  assert.equal(third.skipped, 'same-state');

  const updated = await sync.syncSession({id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 9000});
  assert.equal(updated.skipped, 'unchanged');
});

test('sweep mirrors missing chats, skips native chats and re-syncs only changed ones', {skip: SKIP}, async (t) => {
  const world = makeWorld(t);
  sql(world.stateDb, `INSERT INTO composerHeaders VALUES (${quote(NATIVE)}, ${quote(WORKSPACE)}, 1, 2, 0, 0, 2, 2, ${quote('{"type":"head"}')}, '');`);
  let clock = 8000;
  let state = stateFor([HEX_USER, HEX_ASSISTANT]);
  const sync = createCursorIdeSync({
    home: world.home,
    root: world.root,
    now: () => clock,
    readState: async () => state
  });
  const candidates = [
    {id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 6000},
    {id: NATIVE, title: '原生', workspace: PROJECT, updatedAt: 7000}
  ];
  const first = await sync.sweep(candidates);
  assert.equal(first.synced, 1);
  assert.equal(query(world.stateDb, `SELECT COUNT(*) AS n FROM composerHeaders WHERE composerId = '${SESSION}'`)[0].n, 1);
  const nativeData = query(world.stateDb, `SELECT COUNT(*) AS n FROM cursorDiskKV WHERE key = 'composerData:${NATIVE}'`)[0].n;
  assert.equal(nativeData, 0);

  // Same candidates again: marker updatedAt (6000) covers the session, native still owned by Cursor.
  const second = await sync.sweep(candidates);
  assert.equal(second.synced, 0);

  // A newer update triggers a re-sync; the state must have grown for a rewrite.
  state = stateFor([HEX_USER, HEX_ASSISTANT, HEX_USER_2, HEX_ASSISTANT_2]);
  clock = 12000;
  const third = await sync.sweep([{id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 11000}]);
  assert.equal(third.synced, 1);
  const bubbleCount = query(world.stateDb, `SELECT COUNT(*) AS n FROM cursorDiskKV WHERE key GLOB 'bubbleId:${SESSION}:*'`)[0].n;
  assert.equal(bubbleCount, 6);
});

test('sweep cools down sessions without state instead of letting them block others', {skip: SKIP}, async (t) => {
  const world = makeWorld(t);
  const broken = '88888888-8888-4888-8888-888888888888';
  let clock = 8000;
  const sync = createCursorIdeSync({
    home: world.home,
    root: world.root,
    now: () => clock,
    readState: async (id) => (id === SESSION ? stateFor([HEX_USER, HEX_ASSISTANT]) : '')
  });
  const result = await sync.sweep([
    {id: broken, title: '无状态会话', workspace: PROJECT, updatedAt: 9999},
    {id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 6000}
  ]);
  assert.equal(result.considered, 2);
  assert.equal(result.synced, 1);
  // The broken session is in cooldown now: a second pass only sees nothing to do.
  const second = await sync.sweep([
    {id: broken, title: '无状态会话', workspace: PROJECT, updatedAt: 9999},
    {id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 6000}
  ]);
  assert.equal(second.considered, 0);
  assert.equal(query(world.stateDb, `SELECT COUNT(*) AS n FROM composerHeaders WHERE composerId = '${SESSION}'`)[0].n, 1);
});

test('renameSession updates tracked chats only, and forgetSession removes mirrored rows', {skip: SKIP}, async (t) => {
  const world = makeWorld(t);
  const sync = createCursorIdeSync({
    home: world.home,
    root: world.root,
    now: () => 5000,
    readState: async () => stateFor([HEX_USER, HEX_ASSISTANT])
  });
  await sync.syncSession({id: SESSION, title: '你好呀', workspace: PROJECT, createdAt: 3000, updatedAt: 4000});

  const renamed = await sync.renameSession(SESSION, '新的标题');
  assert.equal(renamed.renamed, true);
  const head = JSON.parse(query(world.stateDb, `SELECT value FROM composerHeaders WHERE composerId = '${SESSION}'`)[0].value);
  assert.equal(head.name, '新的标题');
  const data = JSON.parse(query(world.stateDb, `SELECT value FROM cursorDiskKV WHERE key = 'composerData:${SESSION}'`)[0].value);
  assert.equal(data.name, '新的标题');

  assert.equal((await sync.renameSession(NATIVE, '外部')).skipped, 'untracked');

  const forgotten = await sync.forgetSession(SESSION);
  assert.equal(forgotten.forgotten, true);
  assert.equal(query(world.stateDb, `SELECT COUNT(*) AS n FROM composerHeaders WHERE composerId = '${SESSION}'`)[0].n, 0);
  assert.equal(query(world.stateDb, `SELECT COUNT(*) AS n FROM cursorDiskKV WHERE key GLOB 'bubbleId:${SESSION}:*'`)[0].n, 0);
  assert.equal(query(world.stateDb, `SELECT COUNT(*) AS n FROM cursorDiskKV WHERE key = 'composerData:${SESSION}'`)[0].n, 0);
  const registry = JSON.parse(fs.readFileSync(path.join(world.root, IDE_SYNC_FILE), 'utf8'));
  assert.equal(registry.sessions[SESSION], undefined);
});

test('a mirrored chat removed from the IDE is suppressed instead of resurrected', {skip: SKIP}, async (t) => {
  const world = makeWorld(t);
  const sync = createCursorIdeSync({
    home: world.home,
    root: world.root,
    now: () => 5000,
    readState: async () => stateFor([HEX_USER, HEX_ASSISTANT])
  });
  await sync.syncSession({id: SESSION, title: '你好呀', workspace: PROJECT, createdAt: 3000, updatedAt: 4000});
  sql(world.stateDb, `DELETE FROM composerHeaders WHERE composerId = '${SESSION}';`);
  const removed = await sync.syncSession({id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 9000}, {ignoreUpdatedAt: true});
  assert.equal(removed.skipped, 'removed');
  const again = await sync.syncSession({id: SESSION, title: '你好呀', workspace: PROJECT, updatedAt: 10000}, {ignoreUpdatedAt: true});
  assert.equal(again.skipped, 'suppressed');
  assert.equal(query(world.stateDb, `SELECT COUNT(*) AS n FROM composerHeaders WHERE composerId = '${SESSION}'`)[0].n, 0);
});
