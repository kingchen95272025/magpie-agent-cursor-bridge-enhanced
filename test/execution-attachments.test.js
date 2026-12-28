import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {createExecutionServer} from '../control/execution-server.js';
import {readExecutionTrace, readMessageImage} from '../control/execution.js';
import {
  createUploadStore,
  cursorProjectSlug,
  cursorProjectUploadsDir,
  sniffImageMime,
  sanitizeAttachmentName,
  readUploadBody,
  IMAGE_TTL_MS,
  FILE_TTL_MS
} from '../control/execution-uploads.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platform.current.sqlite3();
const SKIP = SQLITE ? false : '需要 sqlite3 可执行文件';
const EXECUTION_SERVER_SOURCE = fs.readFileSync(path.join(repoRoot, 'control/execution-server.js'), 'utf8');
const TOKEN_HEADER = /const TOKEN_HEADER = '([^']+)'/.exec(EXECUTION_SERVER_SOURCE)[1];

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('attachment-png-payload')
]);
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('attachment-jpeg-payload')
]);

function sql(dbPath, statement) {
  return execFileSync(SQLITE, [dbPath], {input: statement, encoding: 'utf8'});
}

function S(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function fakeRequest(buffer) {
  const req = new EventEmitter();
  req.headers = {'content-length': String(buffer.length)};
  req.resume = () => {};
  process.nextTick(() => {
    req.emit('data', buffer);
    req.emit('end');
  });
  return req;
}

function seedDatabase(dbPath) {
  const schema = `
CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, active_run_id TEXT, updated_at_ms INTEGER NOT NULL);
CREATE TABLE messages(conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, origin TEXT NOT NULL, payload_json TEXT NOT NULL, runtime_event_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY(conversation_id, message_id));
CREATE TABLE runs(run_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, failure_category TEXT, failure_summary TEXT);
CREATE TABLE tool_rounds(round_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, assistant_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE tool_round_calls(round_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, arguments_json TEXT NOT NULL, status TEXT NOT NULL, result_content TEXT, result_is_error INTEGER, completed_at_ms INTEGER, PRIMARY KEY(round_id, call_index));
CREATE TABLE llm_calls(call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT NOT NULL, model_id TEXT, display_name TEXT, status TEXT NOT NULL, duration_ms INTEGER, ttft_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, reasoning_tokens INTEGER, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, finish_reason TEXT, error_kind TEXT, error_message TEXT, reasoning_effort TEXT, fast INTEGER);
CREATE TABLE model_configs(model_hash TEXT, model_id TEXT, display_name TEXT, context_window_tokens INTEGER, preset_context TEXT, preset_effort TEXT, preset_fast TEXT);
`;
  const promptPayload = JSON.stringify({
    message_id: 'p-0', role: 'user', origin: 'prompt',
    content: {kind: 'parts', parts: [{type: 'text', text: '<user_info>\nWorkspace Path: /Users/demo/project\n</user_info>'}]}
  });
  const userPayload = JSON.stringify({
    message_id: 'runtime:cursor:user:seed:hash=', role: 'user', origin: 'runtime',
    content: {kind: 'parts', parts: [{type: 'text', text: '<user_query>历史问题</user_query>'}]}
  });
  sql(dbPath, `${schema}
INSERT INTO conversations VALUES ('conv-1', NULL, 1700000000000);
INSERT INTO runs VALUES ('run-1', 'conv-1', 'completed', 1700000000000, 1700000001000, NULL, NULL);
INSERT INTO messages VALUES ('conv-1', 'p-0', 'user', 'prompt', ${S(promptPayload)}, NULL, 1700000000000);
INSERT INTO messages VALUES ('conv-1', 'runtime:cursor:user:seed:hash=', 'user', 'runtime', ${S(userPayload)}, NULL, 1700000000010);
`);
}

function fakeRoot(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-attachments-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const env = {};
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) env[key] = process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  const root = platform.pathsFor(home).config;
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, {recursive: true});
  return {home, root, dataDir, dbPath: path.join(dataDir, 'bridge.db')};
}

function request(port, {method = 'GET', pathname = '/', headers = {}, body = null, chunked = false} = {}) {
  return new Promise((resolve, reject) => {
    const buffer = body === null || body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: {
        ...(buffer && !chunked ? {'content-length': buffer.length} : {}),
        ...headers
      },
      timeout: 15000
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString('utf8')); } catch { /* binary */ }
        resolve({status: res.statusCode, headers: res.headers, body: raw, text: raw.toString('utf8'), json});
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (buffer) req.write(buffer);
    req.end();
  });
}

function fakeAgentHost() {
  const calls = {sendUserMessage: [], editQueuedTurn: [], sendQueuedTurnNow: [], listQueuedTurns: []};
  let sendResult = {turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_SENT', messageId: 'msg-1'};
  return {
    calls,
    setSendResult(result) { sendResult = result; },
    available: () => true,
    models: async () => ({models: [], defaultModelId: ''}),
    options: async () => ({available: true, modes: [], models: [], skills: [], commands: []}),
    createSession: async ({workspace}) => ({sessionId: 'new-conv', socket: '/tmp/fake', workspace}),
    sendUserMessage: async (args) => {
      calls.sendUserMessage.push(args);
      return {...sendResult};
    },
    listQueuedTurns: async (args) => {
      calls.listQueuedTurns.push(args);
      return {turns: [], queueRevision: 1};
    },
    editQueuedTurn: async (args) => {
      calls.editQueuedTurn.push(args);
      return {edited: true};
    },
    sendQueuedTurnNow: async (args) => {
      calls.sendQueuedTurnNow.push(args);
      return {turnId: 'turn-now', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_NOW', messageId: 'msg-now'};
    },
    interruptTurn: async () => ({interrupted: true}),
    noteSessionChanged: () => {},
    interactionsFor: () => ({interactions: [], version: 0, error: ''}),
    close: () => {}
  };
}

async function startServer(t, options = {}) {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  fs.writeFileSync(path.join(layout.root, 'status.json'), JSON.stringify({version: '9.9.9', state: 'connected', mode: 'default'}));
  const previousHome = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = layout.home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previousHome;
  });
  const agentHost = options.agentHost || fakeAgentHost();
  const server = await createExecutionServer({
    port: 0,
    host: '127.0.0.1',
    home: layout.home,
    agentHost,
    log: () => {}
  });
  t.after(async () => {
    server.server.closeAllConnections?.();
    await new Promise((resolve) => server.server.close(resolve));
  });
  return {...layout, ...server, agentHost};
}

async function upload(port, token, {kind = 'image', name = 'photo.png', width = 0, height = 0, body, contentType = 'application/octet-stream', chunked = false} = {}) {
  const params = new URLSearchParams({kind, name});
  if (width) params.set('width', String(width));
  if (height) params.set('height', String(height));
  return request(port, {
    method: 'POST',
    pathname: `/api/execution/attachments?${params.toString()}`,
    headers: {[TOKEN_HEADER]: token, 'content-type': contentType},
    body,
    chunked
  });
}

test('upload store sniffs image types, sanitizes names and caps oversized bodies', async () => {
  assert.equal(sniffImageMime(PNG_BYTES), 'image/png');
  assert.equal(sniffImageMime(JPEG_BYTES), 'image/jpeg');
  assert.equal(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), '');
  assert.equal(sanitizeAttachmentName('  ../../evil/需求 文档.pdf  ', '文件'), '需求 文档.pdf');
  assert.equal(sanitizeAttachmentName('', '图片'), '图片');
  await assert.rejects(() => readUploadBody(fakeRequest(Buffer.alloc(16)), 8), /文件过大/);
});

test('upload store cleanup expires unsent images, sent images and files on ttl', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-upload-store-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-upload-ws-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-upload-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  let clock = 1000;
  const store = createUploadStore({dir, homeDir: home, now: () => clock});
  const image = await store.saveFromRequest(fakeRequest(PNG_BYTES), {kind: 'image', name: 'a.png', width: 800, height: 600});
  const file = await store.saveFromRequest(fakeRequest(Buffer.from('hello')), {kind: 'file', name: 'note.txt'});
  assert.equal(store.readMeta(image.id).mime, 'image/png');
  assert.equal(store.readMeta(file.id).name, 'note.txt');
  const placed = store.placeInWorkspace(file.id, workspace);
  const expectedDir = cursorProjectUploadsDir(workspace, home);
  assert.ok(expectedDir.startsWith(path.join(home, '.cursor', 'projects', cursorProjectSlug(workspace), 'magpie-uploads')));
  assert.ok(placed.startsWith(expectedDir));
  assert.ok(fs.existsSync(placed));
  assert.equal(fs.existsSync(path.join(workspace, '.magpie-uploads')), false);
  assert.equal(store.placeInWorkspace(file.id, workspace), placed);
  store.markSent([image.id], {conversation: 'conv-1', messageId: 'm1', turnId: 't1', queued: false});
  store.markSent([file.id], {conversation: 'conv-1', messageId: 'm2', turnId: 't2', queued: false});
  // Unsent file still there while the sent image ages past IMAGE_TTL.
  clock += IMAGE_TTL_MS + 1;
  store.cleanup();
  assert.equal(store.readMeta(image.id), null);
  assert.ok(store.readMeta(file.id));
  assert.ok(fs.existsSync(placed));
  clock += FILE_TTL_MS;
  store.cleanup();
  assert.equal(store.readMeta(file.id), null);
  assert.equal(fs.existsSync(placed), false);
});

test('cursor project slug matches Cursor naming and migrates legacy placements', async (t) => {
  assert.equal(cursorProjectSlug('/Users/demo/Code/hard-erp/erp.api.backed.domain'), 'Users-demo-Code-hard-erp-erp-api-backed-domain');
  assert.equal(cursorProjectSlug('/Users/demo/.cache/magpie-verify'), 'Users-demo-cache-magpie-verify');
  assert.equal(cursorProjectSlug('C:\\Users\\demo\\proj_1'), 'C-Users-demo-proj-1');
  assert.equal(cursorProjectSlug('---'), '');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-upload-migrate-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-upload-home2-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-upload-ws2-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const store = createUploadStore({dir, homeDir: home, now: () => 1000});
  const file = await store.saveFromRequest(fakeRequest(Buffer.from('legacy')), {kind: 'file', name: 'old.txt'});
  const legacyDir = path.join(workspace, '.magpie-uploads');
  fs.mkdirSync(legacyDir, {recursive: true});
  const legacyPath = path.join(legacyDir, `${file.id}__old.txt`);
  fs.writeFileSync(legacyPath, 'legacy');
  const meta = store.readMeta(file.id);
  fs.writeFileSync(path.join(dir, `${file.id}.json`), JSON.stringify({...meta, placedPath: legacyPath, placedAt: 1000}));
  const placed = store.placeInWorkspace(file.id, workspace);
  assert.ok(placed.startsWith(cursorProjectUploadsDir(workspace, home)));
  assert.ok(fs.existsSync(placed));
  assert.equal(fs.existsSync(legacyPath), false);
});

test('attachments upload, fetch, delete and reject invalid payloads', {skip: SKIP}, async (t) => {
  const app = await startServer(t);
  const missingAuth = await request(app.port, {method: 'POST', pathname: '/api/execution/attachments?kind=image&name=a.png', body: PNG_BYTES});
  assert.equal(missingAuth.status, 403);

  const uploaded = await upload(app.port, app.token, {kind: 'image', name: 'mood board.png', width: 1200, height: 900, body: PNG_BYTES});
  assert.equal(uploaded.status, 200);
  assert.equal(uploaded.json.ok, true);
  const meta = uploaded.json.attachment;
  assert.equal(meta.kind, 'image');
  assert.equal(meta.mime, 'image/png');
  assert.equal(meta.width, 1200);
  assert.equal(meta.height, 900);
  assert.equal(meta.size, PNG_BYTES.length);
  assert.match(meta.id, /^[a-f0-9]{24}$/);

  const fetched = await request(app.port, {
    method: 'GET',
    pathname: `/api/execution/attachments/${meta.id}`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers['content-type'], 'image/png');
  assert.equal(fetched.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(fetched.body, PNG_BYTES);

  const deleted = await request(app.port, {
    method: 'DELETE',
    pathname: `/api/execution/attachments/${meta.id}`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(deleted.status, 200);
  const afterDelete = await request(app.port, {
    method: 'GET',
    pathname: `/api/execution/attachments/${meta.id}`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(afterDelete.status, 404);

  const fakeImage = await upload(app.port, app.token, {kind: 'image', name: 'fake.png', body: Buffer.from('<html>not an image</html>')});
  assert.equal(fakeImage.status, 400);
  assert.match(fakeImage.json.error, /图片格式不支持/);

  const oversized = await upload(app.port, app.token, {
    kind: 'image',
    name: 'huge.png',
    body: Buffer.concat([PNG_BYTES, Buffer.alloc(8 * 1024 * 1024 + 8)]),
    chunked: true
  });
  assert.equal(oversized.status, 413);
  assert.match(oversized.json.error, /文件过大/);
});

test('sending a message forwards images, inline text files and path notes to Agent Host', {skip: SKIP}, async (t) => {
  const app = await startServer(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-ws-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const image = await upload(app.port, app.token, {kind: 'image', name: '截图.png', width: 1000, height: 800, body: PNG_BYTES});
  const textFile = await upload(app.port, app.token, {kind: 'file', name: '需求.md', body: Buffer.from('# 需求\nhello\n')});
  const binaryFile = await upload(app.port, app.token, {kind: 'file', name: '报告.pdf', body: Buffer.from('%PDF-1.4 binary')});
  assert.equal(image.status, 200);
  assert.equal(textFile.status, 200);
  assert.equal(binaryFile.status, 200);

  const sent = await request(app.port, {
    method: 'POST',
    pathname: '/api/execution/message',
    headers: {[TOKEN_HEADER]: app.token, 'content-type': 'application/json'},
    body: JSON.stringify({
      conversation: 'conv-1',
      workspace,
      text: '看看这张图和文件',
      attachments: [image.json.attachment.id, textFile.json.attachment.id, binaryFile.json.attachment.id]
    })
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.ok, true);
  assert.equal(app.agentHost.calls.sendUserMessage.length, 1);
  const args = app.agentHost.calls.sendUserMessage[0];
  assert.equal(args.sessionId, 'conv-1');
  assert.match(args.text, /^看看这张图和文件/);
  assert.match(args.text, /\[附件\] 需求\.md、报告\.pdf/);
  assert.ok(!args.text.includes('本地路径：'));
  // Uploaded files are placed under Cursor's per-project data folder
  // (~/.cursor/projects/<slug(workspace)>/magpie-uploads), not inside the repo.
  const placedDir = path.join(app.home, '.cursor', 'projects', cursorProjectSlug(workspace), 'magpie-uploads');
  assert.equal(fs.existsSync(path.join(workspace, '.magpie-uploads')), false);
  const placedFiles = fs.readdirSync(placedDir).sort();
  assert.equal(placedFiles.length, 2);
  assert.ok(placedFiles.some((name) => name.startsWith(`${binaryFile.json.attachment.id}__`) && name.endsWith('报告.pdf')));
  assert.ok(args.extraContext.some((item) => item.includes('[上传文件] 需求.md') && item.includes(placedDir)));
  assert.ok(args.extraContext.some((item) => item.includes('[上传文件] 报告.pdf') && item.includes(placedDir)));
  assert.equal(args.images.length, 1);
  assert.equal(args.images[0].mimeType, 'image/png');
  assert.equal(args.images[0].width, 1000);
  assert.equal(args.images[0].height, 800);
  assert.equal(args.images[0].data, PNG_BYTES.toString('base64'));
  assert.equal(args.files.length, 1);
  assert.match(args.files[0].content, /# 需求/);
  assert.ok(args.files[0].path.startsWith(placedDir));
  assert.ok(fs.existsSync(args.files[0].path));

  const fileFetch = await request(app.port, {
    method: 'GET',
    pathname: `/api/execution/attachments/${binaryFile.json.attachment.id}`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(fileFetch.status, 200);
  assert.match(fileFetch.headers['content-disposition'], /^attachment;/);
  assert.equal(fileFetch.headers['content-type'], 'application/octet-stream');

  const alreadySentDelete = await request(app.port, {
    method: 'DELETE',
    pathname: `/api/execution/attachments/${binaryFile.json.attachment.id}`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(alreadySentDelete.status, 409);

  // Empty text is rejected without attachments but accepted with an image.
  const empty = await request(app.port, {
    method: 'POST',
    pathname: '/api/execution/message',
    headers: {[TOKEN_HEADER]: app.token, 'content-type': 'application/json'},
    body: JSON.stringify({conversation: 'conv-1', text: ''})
  });
  assert.equal(empty.status, 400);

  const imageOnly = await upload(app.port, app.token, {kind: 'image', name: 'only.png', body: PNG_BYTES});
  const sentImageOnly = await request(app.port, {
    method: 'POST',
    pathname: '/api/execution/message',
    headers: {[TOKEN_HEADER]: app.token, 'content-type': 'application/json'},
    body: JSON.stringify({conversation: 'conv-1', text: '', attachments: [imageOnly.json.attachment.id]})
  });
  assert.equal(sentImageOnly.status, 200);
  assert.equal(app.agentHost.calls.sendUserMessage[1].text, '');
  assert.equal(app.agentHost.calls.sendUserMessage[1].images.length, 1);
});

test('trace exposes image metadata and message-image serves bytes with etag', {skip: SKIP}, async (t) => {
  const app = await startServer(t);
  const runtimeId = 'runtime:cursor:user:with-image:hash=';
  const payload = JSON.stringify({
    message_id: runtimeId,
    role: 'user',
    origin: 'runtime',
    content: {
      kind: 'parts',
      parts: [
        {type: 'text', text: '<user_query>这张图是什么</user_query>'},
        {type: 'image', mime_type: 'image/png', data: PNG_BYTES.toString('base64')},
        {type: 'image', mime_type: 'image/jpeg', data: JPEG_BYTES.toString('base64')}
      ]
    }
  });
  sql(app.dbPath, `INSERT INTO messages VALUES ('conv-1', ${S(runtimeId)}, 'user', 'runtime', ${S(payload)}, NULL, 1700000000100);`);

  const trace = await readExecutionTrace(app.dbPath, {conversationId: 'conv-1'});
  const step = trace.steps.find((item) => item.kind === 'user' && item.id === runtimeId);
  assert.ok(step, 'user step missing');
  assert.deepEqual(step.images, [
    {index: 0, mimeType: 'image/png'},
    {index: 1, mimeType: 'image/jpeg'}
  ]);
  assert.equal(step.text.text, '这张图是什么');
  // Steps without images must not grow an images field.
  const plain = trace.steps.find((item) => item.kind === 'user' && item.id === 'runtime:cursor:user:seed:hash=');
  assert.equal(plain.images, undefined);

  const fetched = await request(app.port, {
    method: 'GET',
    pathname: `/api/execution/message-image?conversation=conv-1&message=${encodeURIComponent(runtimeId)}&index=0`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers['content-type'], 'image/png');
  assert.deepEqual(fetched.body, PNG_BYTES);
  assert.ok(fetched.headers.etag);
  const second = await request(app.port, {
    method: 'GET',
    pathname: `/api/execution/message-image?conversation=conv-1&message=${encodeURIComponent(runtimeId)}&index=1`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(second.status, 200);
  assert.equal(second.headers['content-type'], 'image/jpeg');
  assert.deepEqual(second.body, JPEG_BYTES);
  const notModified = await request(app.port, {
    method: 'GET',
    pathname: `/api/execution/message-image?conversation=conv-1&message=${encodeURIComponent(runtimeId)}&index=0`,
    headers: {[TOKEN_HEADER]: app.token, 'if-none-match': fetched.headers.etag}
  });
  assert.equal(notModified.status, 304);
  const outOfRange = await request(app.port, {
    method: 'GET',
    pathname: `/api/execution/message-image?conversation=conv-1&message=${encodeURIComponent(runtimeId)}&index=5`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(outOfRange.status, 404);
  const badIndex = await request(app.port, {
    method: 'GET',
    pathname: `/api/execution/message-image?conversation=conv-1&message=${encodeURIComponent(runtimeId)}&index=-1`,
    headers: {[TOKEN_HEADER]: app.token}
  });
  assert.equal(badIndex.status, 400);
  const missing = await readMessageImage(app.dbPath, {conversationId: 'conv-1', messageId: 'nope', index: 0});
  assert.equal(missing, null);
});

test('queued turns keep attachments through edit and send-now', {skip: SKIP}, async (t) => {
  const app = await startServer(t);
  app.agentHost.setSendResult({turnId: 'qt-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE', messageId: 'msg-q1'});
  const image = await upload(app.port, app.token, {kind: 'image', name: 'queued.png', width: 640, height: 480, body: PNG_BYTES});
  const sent = await request(app.port, {
    method: 'POST',
    pathname: '/api/execution/message',
    headers: {[TOKEN_HEADER]: app.token, 'content-type': 'application/json'},
    body: JSON.stringify({conversation: 'conv-1', text: '排队带图', attachments: [image.json.attachment.id]})
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.turnId, 'qt-1');

  const edited = await request(app.port, {
    method: 'POST',
    pathname: '/api/execution/queue/edit',
    headers: {[TOKEN_HEADER]: app.token, 'content-type': 'application/json'},
    body: JSON.stringify({conversation: 'conv-1', turnId: 'qt-1', text: '改一下'})
  });
  assert.equal(edited.status, 200);
  assert.equal(app.agentHost.calls.editQueuedTurn.length, 1);
  const editArgs = app.agentHost.calls.editQueuedTurn[0];
  assert.equal(editArgs.text, '改一下');
  assert.equal(editArgs.selectedContext.selectedImages.length, 1);
  assert.equal(editArgs.selectedContext.selectedImages[0].data, PNG_BYTES.toString('base64'));
  assert.equal(editArgs.selectedContext.selectedImages[0].mimeType, 'image/png');

  const sendNow = await request(app.port, {
    method: 'POST',
    pathname: '/api/execution/queue/send-now',
    headers: {[TOKEN_HEADER]: app.token, 'content-type': 'application/json'},
    body: JSON.stringify({conversation: 'conv-1', turnId: 'qt-1'})
  });
  assert.equal(sendNow.status, 200);
  assert.equal(app.agentHost.calls.sendQueuedTurnNow.length, 1);
  assert.equal(app.agentHost.calls.sendQueuedTurnNow[0].selectedContext.selectedImages.length, 1);

  const after = await upload(app.port, app.token, {kind: 'image', name: 'plain.png', body: PNG_BYTES});
  const sentPlain = await request(app.port, {
    method: 'POST',
    pathname: '/api/execution/message',
    headers: {[TOKEN_HEADER]: app.token, 'content-type': 'application/json'},
    body: JSON.stringify({conversation: 'conv-1', text: '纯文本', attachments: [after.json.attachment.id]})
  });
  assert.equal(sentPlain.status, 200);
});

test('execution server runs the Agent Host keepalive guard and stops it on close', {skip: SKIP}, async (t) => {
  const layout = fakeRoot(t);
  seedDatabase(layout.dbPath);
  fs.writeFileSync(path.join(layout.root, 'status.json'), JSON.stringify({version: '9.9.9', state: 'connected', mode: 'default'}));
  let opened = 0;
  let closed = 0;
  const server = await createExecutionServer({
    port: 0,
    host: '127.0.0.1',
    home: layout.home,
    agentHost: fakeAgentHost(),
    log: () => {},
    agentHostKeepalive: {
      resolveSocket: () => '/tmp/magpie-keepalive-fake.sock',
      spawnDaemon: () => ({ok: true, pid: 1}),
      openChannel: (sock, options) => {
        opened += 1;
        setTimeout(() => options.onReady(), 0);
        return {close() { closed += 1; }};
      },
      retryMs: [5]
    }
  });
  t.after(async () => {
    if (!server.server.listening) return;
    server.server.closeAllConnections?.();
    await new Promise((resolve) => server.server.close(resolve));
  });
  for (let i = 0; i < 100 && opened === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(opened, 1);
  server.server.closeAllConnections?.();
  await new Promise((resolve) => server.server.close(resolve));
  assert.equal(closed, 1);
});

test('execution page ships attachment UI hooks and blob image CSP', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/execution.html'), 'utf8');
  const script = fs.readFileSync(path.join(repoRoot, 'control/execution-ui.js'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'control/execution.css'), 'utf8');
  for (const id of ['composerAttachments', 'composerImageInput', 'composerFileInput', 'composerCameraInput', 'attachSheet', 'attachPlanRow', 'imageViewer', 'composerFullscreenAttachments', 'composerFullscreenAttach', 'pwaOpenModal', 'pwaOpenBrowser', 'pwaOpenCopy', 'pwaNativeCamera', 'pwaNativeImage', 'pwaNativeFile']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /id="composerCameraInput"[^>]*accept="image\/\*"[^>]*capture="environment"/);
  for (const action of ['camera', 'image', 'file', 'mention', 'skill', 'command']) {
    assert.ok(html.includes(`data-attach-action="${action}"`), `missing attach action ${action}`);
  }
  // The three picker rows host the real file input as a transparent overlay
  // (direct native activation works on iOS Safari / Android / Xiaomi / desktop).
  for (const [action, inputId] of [['camera', 'composerCameraInput'], ['image', 'composerImageInput'], ['file', 'composerFileInput']]) {
    assert.match(html, new RegExp(`<label[^>]*data-attach-action="${action}"[\\s\\S]*?id="${inputId}"[^\\s>]*class="[^"]*cx-attach-file-overlay|id="${inputId}"[^>]*cx-attach-file-overlay`));
    assert.ok(html.includes(`id="${inputId}"`));
  }
  for (const token of ['compressImageFile', 'renderUserStep(step, conversationId', 'annotateStepImages', 'openImageViewer', 'toggleAttachmentMode', 'openSlashPicker', 'setComposerPlanMode', 'slashEntriesFromOptions(options, query, includeModes, kindFilter)', 'isXiaomiPwaShell', 'probeBrokenPicker', 'pwaBrowserIntentUrl', 'openPickerInput', 'scheduleComposerOptionsRetry', 'scheduleNewSessionOptionsRetry']) {
    assert.ok(script.includes(token), `execution-ui.js missing ${token}`);
  }
  assert.match(script, /if \(data\?\.available && !data\?\.error\) state\.optionsCache\.set/);
  assert.match(script, /loadComposerOptions\(context\.conversationId, context\.workspace, \{force: true\}\)/);
  for (const cls of ['.cx-attachments', '.cx-attachment', '.cx-user-images', '.cx-image-viewer', '.cx-attach-sheet', '.cx-switch', '.cx-attach-file-overlay']) {
    assert.ok(css.includes(cls), `execution.css missing ${cls}`);
  }
  assert.match(EXECUTION_SERVER_SOURCE, /img-src 'self' data: blob:/);
});
