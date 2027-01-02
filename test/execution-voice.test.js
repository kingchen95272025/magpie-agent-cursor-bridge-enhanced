import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import platform from '../lib/platform.js';
import {
  decryptCursorSafeStorage,
  decryptCursorWindowsSafeStorage,
  decodeJwtPayload,
  encodeConnectFrame,
  encodeEndStreamFrame,
  decodeConnectEnvelopes,
  parseDohAnswer,
  buildVoiceSessionUpdate,
  buildVoiceInstructions,
  buildSendTaskTool,
  buildVoiceTools,
  performStreamStt,
  createStreamSttSession,
  normalizeVoiceAudioFormat,
  createExecutionVoice,
  VOICE_MAX_PCM_BYTES,
  VOICE_DEFAULT_AUDIO_FORMAT
} from '../control/execution-voice.js';
import {createExecutionServer} from '../control/execution-server.js';
import {createExecutionUiSettingsStore, sanitizeExecutionUiSetting} from '../control/execution-ui-settings.js';

const EXECUTION_SERVER_SOURCE = fs.readFileSync(new URL('../control/execution-server.js', import.meta.url), 'utf8');
const TOKEN_HEADER_NAME = /const TOKEN_HEADER = '([^']+)'/.exec(EXECUTION_SERVER_SOURCE)[1];

function fakeRoot(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-voice-'));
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
  return {home, root, dataDir};
}

function makeJwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({alg: 'HS256', typ: 'JWT'})}.${encode(payload)}.signature`;
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

function encryptSafeStorage(plain, password) {
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `cursor-safe-storage:v1:${Buffer.concat([Buffer.from('v10', 'latin1'), data]).toString('base64')}`;
}

// Chromium's Windows v10 format: nonce (12) || ciphertext || GCM tag (16).
function encryptWindowsSafeStorage(plain, key) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `cursor-safe-storage:v1:${Buffer.concat([Buffer.from('v10', 'latin1'), nonce, data]).toString('base64')}`;
}

function request(port, {method = 'GET', path: pathname = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method, headers}, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: data}));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function authToken(port) {
  const response = await request(port, {method: 'POST', path: '/api/execution/auth'});
  assert.equal(response.status, 200, `auth failed: ${response.body}`);
  return JSON.parse(response.body).token;
}

function fakeHttp2(responseEnvelopes, status = 200) {
  const sessions = [];
  const connect = (origin) => {
    const client = new EventEmitter();
    client.origin = origin;
    client.closed = false;
    client.close = () => { client.closed = true; };
    client.request = (headers) => {
      const request = new EventEmitter();
      request.headers = headers;
      request.writes = [];
      request.write = (chunk) => { request.writes.push(Buffer.from(chunk)); return true; };
      request.end = () => {
        setImmediate(() => {
          request.emit('response', {':status': status});
          for (const envelope of responseEnvelopes) request.emit('data', envelope);
          request.emit('end');
        });
      };
      client.lastRequest = request;
      sessions.push({client, request});
      return request;
    };
    return client;
  };
  return {impl: {connect}, sessions};
}

class FakeSocket {
  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.readyState = 1;
    this.listeners = new Map();
    this.sent = [];
    this.closed = false;
  }
  addEventListener(type, listener) {
    const list = this.listeners.get(type) || [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  emit(type, event = {}) {
    for (const listener of [...(this.listeners.get(type) || [])]) listener(event);
  }
  send(data) {
    this.sent.push(JSON.parse(String(data)));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }
}

test('decryptCursorSafeStorage round-trips the v10 safeStorage format', () => {
  const password = 'keychain-secret';
  const plain = makeJwt({sub: 'user-1', exp: 1900000000});
  const encrypted = encryptSafeStorage(plain, password);
  assert.equal(decryptCursorSafeStorage(encrypted, password), plain);
  assert.throws(() => decryptCursorSafeStorage('plain-token', password));
  assert.throws(() => decryptCursorSafeStorage(encrypted, 'wrong-secret'));
});

test('decryptCursorWindowsSafeStorage round-trips the v10 AES-256-GCM format', () => {
  const key = crypto.randomBytes(32);
  const plain = makeJwt({sub: 'windows-user', exp: 1900000000});
  const encrypted = encryptWindowsSafeStorage(plain, key);
  assert.equal(decryptCursorWindowsSafeStorage(encrypted, key), plain);
  assert.throws(() => decryptCursorWindowsSafeStorage('plain-token', key));
  assert.throws(() => decryptCursorWindowsSafeStorage(encrypted, crypto.randomBytes(32)), 'wrong AES key fails the GCM tag');
  assert.throws(() => decryptCursorWindowsSafeStorage(encrypted, crypto.randomBytes(16)), 'a non-256-bit key is rejected');
  const tampered = Buffer.from(encrypted.slice('cursor-safe-storage:v1:'.length), 'base64');
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptCursorWindowsSafeStorage(`cursor-safe-storage:v1:${tampered.toString('base64')}`, key));
});

test('decodeJwtPayload reads exp and returns null for malformed tokens', () => {
  const payload = decodeJwtPayload(makeJwt({sub: 'u', exp: 1790000000}));
  assert.equal(payload.sub, 'u');
  assert.equal(payload.exp, 1790000000);
  assert.equal(decodeJwtPayload('not-a-jwt'), null);
  assert.equal(decodeJwtPayload('a.b'), null);
});

test('connect envelopes encode and decode Connect frames', () => {
  const frame = encodeConnectFrame({config: {language: 'zh'}});
  const end = encodeEndStreamFrame();
  const {frames, rest} = decodeConnectEnvelopes(Buffer.concat([frame, end]));
  assert.equal(rest.length, 0);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].flags, 0);
  assert.deepEqual(frames[0].value, {config: {language: 'zh'}});
  assert.equal(frames[1].flags, 2);
  assert.deepEqual(frames[1].value, {});
});

test('parseDohAnswer keeps only IPv4 A records', () => {
  const ips = parseDohAnswer({Answer: [{type: 1, data: '104.18.18.80'}, {type: 5, data: 'cname'}, {type: 1, data: '104.18.19.80'}, {type: 1, data: '104.18.18.80'}]});
  assert.deepEqual(ips, ['104.18.18.80', '104.18.19.80']);
});

test('voice session update carries 24 kHz PCM in/out and the send_task tool', () => {
  const update = buildVoiceSessionUpdate({voiceId: 'ara', instructions: 'hi', tools: [buildSendTaskTool()], language: 'zh', audioFormat: 'pcm'});
  assert.equal(update.type, 'session.update');
  assert.equal(update.session.voice, 'ara');
  assert.deepEqual(update.session.audio.input.format, {type: 'audio/pcm', rate: 24000});
  assert.deepEqual(update.session.audio.output.format, {type: 'audio/pcm', rate: 24000});
  assert.equal(update.session.audio.input.transcription.model, 'grok-transcribe');
  assert.equal(update.session.audio.input.transcription.language_hint, 'zh');
  assert.equal(update.session.tools[0].name, 'send_task');
  assert.equal(update.session.turn_detection.type, 'server_vad');
});

test('voice session update defaults to tunnel-friendly G.711 μ-law and normalizes format aliases', () => {
  assert.equal(VOICE_DEFAULT_AUDIO_FORMAT, 'pcmu');
  const update = buildVoiceSessionUpdate({voiceId: 'ara', instructions: 'hi', tools: [], language: 'zh'});
  assert.deepEqual(update.session.audio.input.format, {type: 'audio/pcmu'});
  assert.deepEqual(update.session.audio.output.format, {type: 'audio/pcmu'});
  assert.equal(update.session.audio.output.speed, 1);
  assert.equal(update.session.audio.input.transcription.model, 'grok-transcribe');
  assert.equal(normalizeVoiceAudioFormat('hd'), 'pcm');
  assert.equal(normalizeVoiceAudioFormat('24k'), 'pcm');
  assert.equal(normalizeVoiceAudioFormat('ulaw'), 'pcmu');
  assert.equal(normalizeVoiceAudioFormat('unknown'), 'pcmu');
  assert.equal(normalizeVoiceAudioFormat('unknown', 'pcm'), 'pcm');
});

test('voice instructions include session context and send_task guidance', () => {
  const text = buildVoiceInstructions({title: '修复登录', workspace: '/tmp/project'});
  assert.match(text, /修复登录/);
  assert.match(text, /\/tmp\/project/);
  assert.match(text, /send_task/);
});

test('performStreamStt writes config/audio/stop frames and returns the final text', async () => {
  const fake = fakeHttp2([
    encodeConnectFrame({text: '你好', isFinal: false, kind: 'KIND_PARTIAL'}),
    encodeConnectFrame({text: '你好，世界', isFinal: true, kind: 'KIND_FINAL'}),
    encodeEndStreamFrame()
  ]);
  const pcm = Buffer.alloc(7000, 1);
  const text = await performStreamStt({backendUrl: 'http://127.0.0.1:4321', token: 'tok', pcm, language: 'zh', http2Impl: fake.impl});
  assert.equal(text, '你好，世界');
  const sent = fake.sessions[0];
  assert.equal(sent.client.origin, 'http://127.0.0.1:4321');
  assert.equal(sent.request.headers[':path'], '/aiserver.v1.AiService/StreamStt');
  assert.equal(sent.request.headers.authorization, 'Bearer tok');
  assert.equal(sent.request.headers['content-type'], 'application/connect+json');
  const {frames} = decodeConnectEnvelopes(Buffer.concat(sent.request.writes));
  assert.deepEqual(frames[0].value, {config: {language: 'zh'}});
  const audioFrames = frames.filter((frame) => frame.value && frame.value.audio);
  assert.equal(audioFrames.length, 3);
  assert.ok(audioFrames[0].value.audio.pcm16.length > 0);
  assert.deepEqual(frames[frames.length - 2].value, {control: {type: 'TYPE_STOP'}});
  assert.equal(frames[frames.length - 1].flags, 2);
});

test('createExecutionVoice status probes the engine backend via the access token', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const calls = [];
  const voice = createExecutionVoice({
    root,
    readToken: async () => token,
    fetchImpl: async (url, options) => {
      calls.push({url: String(url), options});
      if (String(url).endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
      if (String(url).includes('/aiserver.v1.AiService/GetRealtimeVoice')) {
        assert.equal(options.headers.authorization, `Bearer ${token}`);
        return jsonResponse(200, {voiceId: 'ara', voiceChat: 'VOICE_CHAT_STATE_ON'});
      }
      throw new Error(`unexpected fetch: ${url}`);
    }
  });
  const status = await voice.status();
  assert.deepEqual(status, {ok: true, available: true, voiceChat: true, voiceId: 'ara'});
  assert.ok(calls.some((call) => call.url.includes('GetRealtimeVoice')));
});

test('createExecutionVoice decrypts Windows safeStorage via the DPAPI Local State key', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const key = crypto.randomBytes(32);
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const encrypted = encryptWindowsSafeStorage(token, key);
  const commands = [];
  const voice = createExecutionVoice({
    root,
    platformName: 'win32',
    readSqlite: async () => JSON.stringify([{value: encrypted}]),
    runCommandImpl: async (file, args, options) => {
      commands.push({file, args, options});
      return key.toString('base64');
    },
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
      if (String(url).includes('/aiserver.v1.AiService/GetRealtimeVoice')) {
        assert.equal(options.headers.authorization, `Bearer ${token}`);
        return jsonResponse(200, {voiceId: 'ara', voiceChat: 'VOICE_CHAT_STATE_ON'});
      }
      throw new Error(`unexpected fetch: ${url}`);
    }
  });
  const status = await voice.status();
  assert.deepEqual(status, {ok: true, available: true, voiceChat: true, voiceId: 'ara'});
  assert.equal(commands.length, 1, 'the DPAPI key is unwrapped once and cached');
  assert.match(commands[0].file, /powershell(\.exe)?$|pwsh(\.exe)?$/i);
  assert.ok(commands[0].args.includes('-NoProfile'));
  assert.ok(commands[0].args.some((arg) => arg.includes('Local State')), 'PowerShell reads Local State itself');
  assert.ok(commands[0].args.some((arg) => arg.includes('ProtectedData]::Unprotect')), 'unwraps os_crypt.encrypted_key with DPAPI');
  assert.ok(commands[0].options?.timeout >= 10000);
});

test('createExecutionVoice accepts an injected Windows key and reports a missing key', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const key = crypto.randomBytes(32);
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const encrypted = encryptWindowsSafeStorage(token, key);
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
    if (String(url).includes('/aiserver.v1.AiService/GetRealtimeVoice')) {
      assert.equal(options.headers.authorization, `Bearer ${token}`);
      return jsonResponse(200, {voiceId: 'ara', voiceChat: 'VOICE_CHAT_STATE_OFF'});
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const ok = createExecutionVoice({
    root,
    platformName: 'win32',
    windowsKey: key.toString('base64'),
    readSqlite: async () => JSON.stringify([{value: encrypted}]),
    fetchImpl
  });
  assert.equal((await ok.status()).available, true);

  const failed = createExecutionVoice({
    root,
    platformName: 'win32',
    readSqlite: async () => JSON.stringify([{value: encrypted}]),
    runCommandImpl: async () => { throw new Error('DPAPI unavailable'); },
    fetchImpl
  });
  const status = await failed.status();
  assert.equal(status.available, false);
  assert.equal(status.reason, 'no_keychain');
  assert.match(status.detail, /DPAPI unavailable/);
});

test('createExecutionVoice reports unsupported_platform for encrypted credentials on Linux', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const encrypted = encryptSafeStorage(makeJwt({sub: 'user', exp: 1900000000}), 'keychain-secret');
  const voice = createExecutionVoice({
    root,
    platformName: 'linux',
    readSqlite: async () => JSON.stringify([{value: encrypted}]),
    fetchImpl: async (url) => {
      if (String(url).endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
      throw new Error(`unexpected fetch: ${url}`);
    }
  });
  const status = await voice.status();
  assert.equal(status.available, false);
  assert.equal(status.reason, 'unsupported_platform');
});

test('createExecutionVoice status reports engine offline when status.json is absent', async (t) => {
  const {root} = fakeRoot(t);
  const voice = createExecutionVoice({root, readToken: async () => 'token'});
  const status = await voice.status();
  assert.equal(status.available, false);
  assert.equal(status.reason, 'engine_offline');
});

test('createStreamSttSession streams audio frames before finish and resolves the final transcript', async () => {
  const fake = fakeHttp2([
    encodeConnectFrame({text: '流式', isFinal: false, kind: 'KIND_PARTIAL'}),
    encodeConnectFrame({text: '流式输入', isFinal: true, kind: 'KIND_FINAL'}),
    encodeEndStreamFrame()
  ]);
  const partials = [];
  const session = createStreamSttSession({
    backendUrl: 'http://127.0.0.1:4321',
    token: 'tok',
    language: 'zh',
    http2Impl: fake.impl,
    onText: (text, isFinal) => partials.push({text, isFinal})
  });
  assert.equal(fake.sessions.length, 1, 'engine StreamStt request opens before any audio');
  session.write(Buffer.alloc(1000, 7));
  assert.ok(fake.sessions[0].request.writes.length >= 1, 'config frame written');
  session.write(Buffer.alloc(2500, 7));
  const framesSoFar = decodeConnectEnvelopes(Buffer.concat(fake.sessions[0].request.writes)).frames;
  assert.equal(framesSoFar[0].value.config.language, 'zh');
  assert.equal(framesSoFar.filter((frame) => frame.value && frame.value.audio).length, 1, 'first 3200-byte frame flushed while recording');
  const text = await session.finish();
  assert.equal(text, '流式输入');
  assert.equal(session.text().text, '流式输入');
  assert.equal(session.text().final, true);
  assert.deepEqual(partials.map((item) => item.isFinal), [false, true]);
  const {frames} = decodeConnectEnvelopes(Buffer.concat(fake.sessions[0].request.writes));
  assert.equal(frames.filter((frame) => frame.value && frame.value.audio).length, 2);
  assert.deepEqual(frames[frames.length - 2].value, {control: {type: 'TYPE_STOP'}});
  assert.equal(frames[frames.length - 1].flags, 2);
});

test('createStreamSttSession exposes partial transcript text while audio is still streaming', async () => {
  const impl = {
    connect: () => {
      const client = new EventEmitter();
      client.close = () => {};
      client.request = (headers) => {
        const request = new EventEmitter();
        request.headers = headers;
        request.write = (chunk) => {
          const text = String(chunk);
          if (!text.includes('"audio"')) return true;
          setImmediate(() => {
            request.emit('response', {':status': 200});
            request.emit('data', encodeConnectFrame({text: '你好', isFinal: false, kind: 'KIND_PARTIAL'}));
          });
          return true;
        };
        request.end = () => {
          setImmediate(() => {
            request.emit('data', encodeConnectFrame({text: '你好世界', isFinal: true, kind: 'KIND_FINAL'}));
            request.emit('data', encodeEndStreamFrame());
            request.emit('end');
          });
        };
        return request;
      };
      return client;
    }
  };
  const partials = [];
  const session = createStreamSttSession({
    backendUrl: 'http://127.0.0.1:4321',
    token: 'tok',
    language: 'zh',
    http2Impl: impl,
    onText: (text, isFinal) => partials.push({text, isFinal})
  });
  session.write(Buffer.alloc(4000, 1));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(session.text(), {text: '你好', final: false});
  assert.equal(partials[0].text, '你好');
  assert.equal(partials[0].isFinal, false);
  const text = await session.finish();
  assert.equal(text, '你好世界');
  assert.deepEqual(session.text(), {text: '你好世界', final: true});
  assert.equal(partials.at(-1).isFinal, true);
});

test('createStreamSttSession aborts cleanly and rejects on oversized input', async () => {
  const impl = {
    connect: () => {
      const client = new EventEmitter();
      client.close = () => {};
      client.request = (headers) => {
        const request = new EventEmitter();
        request.headers = headers;
        request.writes = [];
        request.write = (chunk) => { request.writes.push(Buffer.from(chunk)); return true; };
        request.end = () => {};
        return request;
      };
      return client;
    }
  };
  const session = createStreamSttSession({backendUrl: 'http://127.0.0.1:4321', token: 'tok', language: 'zh', http2Impl: impl});
  session.write(Buffer.alloc(VOICE_MAX_PCM_BYTES + 2, 1));
  await assert.rejects(() => session.finish(), /录音过长/);
  const other = createStreamSttSession({backendUrl: 'http://127.0.0.1:4321', token: 'tok', language: 'zh', http2Impl: impl});
  other.abort();
  await assert.rejects(() => other.finish(), /已中止/);
});

test('createExecutionVoice transcribe posts PCM through StreamStt on the engine backend', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const fake = fakeHttp2([encodeConnectFrame({text: '测试文本', isFinal: true, kind: 'KIND_FINAL'}), encodeEndStreamFrame()]);
  const voice = createExecutionVoice({root, readToken: async () => token, http2Impl: fake.impl});
  const result = await voice.transcribe({pcm: Buffer.alloc(4800, 3), language: 'zh'});
  assert.equal(result.text, '测试文本');
  assert.equal(fake.sessions.length, 1);
});

test('voice chat relay mints, connects, relays audio, runs send_task and closes', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const mintRequests = [];
  const sockets = [];
  const tasks = [];
  const voice = createExecutionVoice({
    root,
    readToken: async () => token,
    dohResolver: async () => ['104.18.18.80', '104.18.19.80'],
    proxyResolver: async () => '',
    voiceSocketFactory: (url, options) => {
      const socket = new FakeSocket(url, options);
      sockets.push(socket);
      return socket;
    },
    sendTask: async (sessionId, request) => {
      tasks.push({sessionId, request});
      return {turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'};
    },
    fetchImpl: async (url, options) => {
      const target = String(url);
      if (target.endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
      if (target.includes('/MintRealtimeVoiceSecret')) {
        mintRequests.push(JSON.parse(options.body));
        return jsonResponse(200, {
          clientSecret: 'cs_test',
          model: 'grok-voice-3.0',
          websocketUrl: 'wss://api.x.ai/v1/realtime?strip_transcript_speech_tags=true',
          voiceId: 'ara',
          idleSeconds: 120
        });
      }
      throw new Error(`unexpected fetch: ${target}`);
    }
  });
  const events = [];
  const started = await voice.callStart({sessionId: 'sess-1', language: 'zh', title: '测试会话', workspace: '/tmp/ws'});
  assert.ok(started.callId);
  assert.equal(started.voiceId, 'ara');
  assert.deepEqual(mintRequests, [{surface: 'desk', language: 'zh'}]);
  const socket = sockets[0];
  const url = new URL(socket.url);
  assert.equal(url.hostname, '104.18.18.80');
  assert.equal(url.searchParams.get('model'), 'grok-voice-3.0');
  assert.deepEqual(socket.options.protocols, ['xai-client-secret.cs_test']);
  assert.equal(socket.options.headers.Host, 'api.x.ai');
  assert.equal(socket.options.tls.serverName, 'api.x.ai');
  assert.equal(socket.sent[0].type, 'session.update');
  assert.equal(socket.sent[0].session.tools[0].name, 'send_task');
  assert.match(socket.sent[0].session.instructions, /测试会话/);
  assert.match(socket.sent[0].session.instructions, /send_task/);

  voice.callEvents(started.callId, (event) => events.push(event));
  voice.callAudio({callId: started.callId, pcmBase64: Buffer.from([1, 2, 3, 4]).toString('base64')});
  assert.deepEqual(socket.sent[socket.sent.length - 1], {type: 'input_audio_buffer.append', audio: 'AQIDBA=='});

  socket.emit('message', {data: JSON.stringify({type: 'conversation.item.input_audio_transcription.completed', transcript: '看看 git 状态', status: 'completed'})});
  socket.emit('message', {data: JSON.stringify({type: 'response.function_call_arguments.done', call_id: 'call-1', name: 'send_task', arguments: JSON.stringify({request: '看看 git 状态'})})});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(tasks, [{sessionId: 'sess-1', request: '看看 git 状态'}]);
  assert.ok(socket.sent.some((frame) => frame.type === 'conversation.item.create' && frame.item?.type === 'function_call_output'));
  assert.ok(socket.sent.some((frame) => frame.type === 'response.create'));
  assert.ok(events.some((event) => event.type === 'user-transcript' && event.final === true && event.text === '看看 git 状态'));
  assert.ok(events.some((event) => event.type === 'tool' && event.name === 'send_task'));
  assert.ok(events.some((event) => event.type === 'task-sent' && event.request === '看看 git 状态'));

  voice.callStop(started.callId);
  assert.equal(socket.closed, true);
  assert.ok(events.some((event) => event.type === 'state' && event.state === 'closed' && event.reason === 'user'));
  assert.throws(() => voice.callAudio({callId: started.callId, pcmBase64: 'AQIDBA=='}), /不存在|已结束/);
  voice.close();
});

test('voice chat relay rejects when too many calls are active', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const voice = createExecutionVoice({
    root,
    readToken: async () => token,
    maxActiveCalls: 1,
    dohResolver: async () => ['104.18.18.80'],
    proxyResolver: async () => '',
    voiceSocketFactory: (url, options) => new FakeSocket(url, options),
    fetchImpl: async (url) => {
      if (String(url).endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
      return jsonResponse(200, {clientSecret: 'cs', model: 'm', websocketUrl: 'wss://api.x.ai/v1/realtime', voiceId: 'ara', idleSeconds: 10});
    }
  });
  await voice.callStart({language: 'zh'});
  await assert.rejects(() => voice.callStart({language: 'zh'}), /语音通话过多/);
  voice.close();
});

test('voice chat relay uses the resolved proxy for the WebSocket endpoint', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const sockets = [];
  let dohCalls = 0;
  const voice = createExecutionVoice({
    root,
    readToken: async () => token,
    proxyResolver: async () => 'http://127.0.0.1:7897/',
    dohResolver: async () => { dohCalls += 1; return ['104.18.18.80']; },
    voiceSocketFactory: (url, options) => {
      const socket = new FakeSocket(url, options);
      sockets.push(socket);
      return socket;
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
      return jsonResponse(200, {clientSecret: 'cs_proxy', model: 'm', websocketUrl: 'wss://api.x.ai/v1/realtime', voiceId: 'ara', idleSeconds: 60});
    }
  });
  const started = await voice.callStart({language: 'zh'});
  assert.ok(started.callId);
  assert.equal(dohCalls, 0, 'proxy path skips DoH and lets the proxy resolve the hostname');
  const socket = sockets[0];
  const url = new URL(socket.url);
  assert.equal(url.hostname, 'api.x.ai');
  assert.equal(socket.options.proxy, 'http://127.0.0.1:7897');
  assert.deepEqual(socket.options.protocols, ['xai-client-secret.cs_proxy']);
  assert.equal(socket.options.headers.Host, 'api.x.ai');
  assert.equal(socket.options.tls.serverName, 'api.x.ai');
  voice.close();
});

test('voice chat relay reports the proxy hint when every connection attempt fails', async (t) => {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const attempts = [];
  const voice = createExecutionVoice({
    root,
    readToken: async () => token,
    proxyResolver: async () => 'http://127.0.0.1:7897',
    voiceSocketFactory: (url, options) => {
      attempts.push({url, options});
      throw new Error('connect refused');
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
      return jsonResponse(200, {clientSecret: 'cs', model: 'm', websocketUrl: 'wss://api.x.ai/v1/realtime', voiceId: 'ara', idleSeconds: 60});
    }
  });
  await assert.rejects(
    () => voice.callStart({language: 'zh'}),
    (error) => error.statusCode === 502 && error.code === 'realtime_unreachable'
      && /无法连接语音服务：connect refused/.test(error.message)
      && /127\.0\.0\.1:7897/.test(error.message)
  );
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].options.proxy, 'http://127.0.0.1:7897');
  voice.close();
});

test('voiceButtons setting normalizes to two independent booleans and defaults off', (t) => {
  assert.deepEqual(sanitizeExecutionUiSetting('voiceButtons', undefined), {input: false, chat: false});
  assert.deepEqual(sanitizeExecutionUiSetting('voiceButtons', {input: true}), {input: true, chat: false});
  assert.deepEqual(sanitizeExecutionUiSetting('voiceButtons', {chat: 'yes', extra: true}), {input: false, chat: false});
  const {root} = fakeRoot(t);
  const store = createExecutionUiSettingsStore({root});
  const saved = store.set('voiceButtons', {input: true, chat: false});
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.settings.voiceButtons, {input: true, chat: false});
  const reloaded = createExecutionUiSettingsStore({root}).snapshot();
  assert.deepEqual(reloaded.settings.voiceButtons, {input: true, chat: false});
  const cleared = store.set('voiceButtons', {input: false, chat: false});
  assert.equal(cleared.changed, true);
  assert.deepEqual(cleared.settings.voiceButtons, {input: false, chat: false});
});

test('execution server exposes voice routes behind the API token guard', async (t) => {
  const {home} = fakeRoot(t);
  const calls = {stt: [], sttStreams: [], starts: [], audio: [], configs: [], stops: [], cancels: [], subscribers: new Map()};
  const fakeVoice = {
    status: async () => ({ok: true, available: true, voiceChat: true, voiceId: 'ara'}),
    transcribe: async ({pcm, language}) => {
      calls.stt.push({length: pcm.length, language});
      return {text: '你好世界'};
    },
    transcribeOpen: async ({language}) => {
      const entry = {language, chunks: [], finished: false, aborted: false};
      calls.sttStreams.push(entry);
      return {
        write: (chunk) => { entry.chunks.push(Buffer.from(chunk)); },
        finish: async () => { entry.finished = true; return {text: '流式你好'}; },
        abort: () => { entry.aborted = true; },
        text: () => ({text: entry.chunks.length ? '流式' : '', final: false})
      };
    },
    callStart: async (options) => {
      calls.starts.push(options);
      return {callId: 'call-1', voiceId: 'ara', audioFormat: options.audioFormat || 'pcmu', expiresAt: 12345};
    },
    callAudio: (input) => {
      if (input.callId !== 'call-1') {
        const error = new Error('语音通话不存在或已结束');
        error.statusCode = 404;
        error.code = 'not_found';
        throw error;
      }
      calls.audio.push(input);
      return {ok: true};
    },
    callConfigure: (callId, options) => {
      calls.configs.push({callId, ...options});
      return {ok: true, sent: true, voiceId: options.voiceId || 'ara', speed: options.speed || 1, language: options.language || 'auto', audioFormat: options.audioFormat || 'pcmu'};
    },
    callCancelResponse: (callId) => { calls.cancels.push(callId); return {ok: true}; },
    callStop: (callId) => { calls.stops.push(callId); return {ok: true}; },
    callEvents: (callId, listener) => {
      if (callId !== 'call-1') {
        const error = new Error('语音通话不存在或已结束');
        error.statusCode = 404;
        error.code = 'not_found';
        throw error;
      }
      calls.subscribers.set(callId, listener);
      return () => calls.subscribers.delete(callId);
    },
    close: () => {}
  };
  const {server, port} = await createExecutionServer({home, port: 0, host: '127.0.0.1', log: () => {}, voice: fakeVoice});
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  const token = await authToken(port);
  const headers = {[TOKEN_HEADER_NAME]: token};

  const unauthorized = await request(port, {path: '/api/execution/voice/status'});
  assert.equal(unauthorized.status, 403);

  const status = await request(port, {path: '/api/execution/voice/status', headers});
  assert.equal(status.status, 200);
  assert.deepEqual(JSON.parse(status.body), {ok: true, available: true, voiceChat: true, voiceId: 'ara'});

  const oversizeBody = Buffer.alloc(VOICE_MAX_PCM_BYTES + 600 * 1024, 1);
  const oversize = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/stt?language=zh',
    headers: {...headers, 'content-type': 'application/octet-stream'},
    body: oversizeBody
  });
  assert.equal(oversize.status, 413);
  assert.equal(JSON.parse(oversize.body).code, 'too_large');

  const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
  const stt = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/stt?language=zh',
    headers: {...headers, 'content-type': 'application/octet-stream'},
    body: pcm
  });
  assert.equal(stt.status, 200);
  assert.deepEqual(JSON.parse(stt.body), {ok: true, text: '你好世界'});
  assert.deepEqual(calls.stt, [{length: 6, language: 'zh'}]);

  const start = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/call/start',
    headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({sessionId: 'sess-1', language: 'zh', title: '标题', workspace: '/tmp/ws', voiceId: 'rex', speed: 1.25, audioFormat: 'pcm'})
  });
  assert.equal(start.status, 200);
  assert.equal(JSON.parse(start.body).callId, 'call-1');
  assert.equal(JSON.parse(start.body).audioFormat, 'pcm');
  assert.deepEqual(calls.starts[0], {sessionId: 'sess-1', language: 'zh', speed: 1.25, voiceId: 'rex', audioFormat: 'pcm', title: '标题', workspace: '/tmp/ws'});

  const audio = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/call/audio',
    headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({callId: 'call-1', pcm16: 'AQIDBA=='})
  });
  assert.equal(audio.status, 200);
  assert.deepEqual(calls.audio[0], {callId: 'call-1', pcmBase64: 'AQIDBA=='});

  // 有序分块上传：seq 乱序到达时按序重排转发，重复 seq 幂等
  const outOfOrder = [
    {seq: 2, pcm16: Buffer.from('six').toString('base64')},
    {seq: 0, pcm16: Buffer.from('one').toString('base64')},
    {seq: 1, pcm16: Buffer.from('two').toString('base64')}
  ];
  for (const body of outOfOrder) {
    const res = await request(port, {
      method: 'POST',
      path: '/api/execution/voice/call/audio',
      headers: {...headers, 'content-type': 'application/json'},
      body: JSON.stringify({callId: 'call-1', ...body})
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).ok, true);
  }
  assert.deepEqual(calls.audio.slice(1).map((item) => item.seq), [2, 0, 1]);
  assert.deepEqual(calls.audio.slice(1).map((item) => item.pcmBase64), [
    Buffer.from('six').toString('base64'),
    Buffer.from('one').toString('base64'),
    Buffer.from('two').toString('base64')
  ]);
  assert.equal(calls.audio.length, 4);

  // 流式语音输入会话：start 开会话、audio 分块/乱序重排并回传中间文本、stop（可带尾部音频）返回最终文本
  const sttStart = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/stt/start?language=zh',
    headers: {...headers, 'content-type': 'application/json'},
    body: '{}'
  });
  assert.equal(sttStart.status, 200);
  const sttSessionId = JSON.parse(sttStart.body).sessionId;
  assert.ok(sttSessionId);
  for (const [seq, chunk] of [[1, Buffer.from([3, 4])], [0, Buffer.from([1, 2])]]) {
    const res = await request(port, {
      method: 'POST',
      path: `/api/execution/voice/stt/audio?sessionId=${encodeURIComponent(sttSessionId)}&seq=${seq}`,
      headers: {...headers, 'content-type': 'application/octet-stream'},
      body: chunk
    });
    assert.equal(res.status, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.ok, true);
    if (seq === 0) assert.equal(payload.text, '流式');
  }
  // swift stop：尾部音频（seq=2）随 stop 一起到达
  const sttStop = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/stt/stop',
    headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({sessionId: sttSessionId, seq: 2, pcm16: Buffer.from([5, 6]).toString('base64'), finalSeq: 2})
  });
  assert.equal(sttStop.status, 200);
  assert.deepEqual(JSON.parse(sttStop.body), {ok: true, text: '流式你好'});
  assert.equal(calls.sttStreams.length, 1);
  assert.equal(calls.sttStreams[0].language, 'zh');
  assert.equal(Buffer.concat(calls.sttStreams[0].chunks).toString('hex'), '010203040506');
  assert.equal(calls.sttStreams[0].finished, true);
  const sttMissing = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/stt/audio?sessionId=missing&seq=0',
    headers: {...headers, 'content-type': 'application/octet-stream'},
    body: Buffer.from([1, 2])
  });
  assert.equal(sttMissing.status, 404);

  // stop 等待在途分块补齐 finalSeq：乱序到达的 seq=1 在 stop 发出后才到，仍按序写入
  const waitStart = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/stt/start?language=zh',
    headers: {...headers, 'content-type': 'application/json'},
    body: '{}'
  });
  const waitSessionId = JSON.parse(waitStart.body).sessionId;
  await request(port, {method: 'POST', path: `/api/execution/voice/stt/audio?sessionId=${encodeURIComponent(waitSessionId)}&seq=0`, headers: {...headers, 'content-type': 'application/octet-stream'}, body: Buffer.from([9, 9])});
  await request(port, {method: 'POST', path: `/api/execution/voice/stt/audio?sessionId=${encodeURIComponent(waitSessionId)}&seq=2`, headers: {...headers, 'content-type': 'application/octet-stream'}, body: Buffer.from([7, 7])});
  const stopPromise = request(port, {
    method: 'POST',
    path: '/api/execution/voice/stt/stop',
    headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({sessionId: waitSessionId, finalSeq: 2})
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  await request(port, {method: 'POST', path: `/api/execution/voice/stt/audio?sessionId=${encodeURIComponent(waitSessionId)}&seq=1`, headers: {...headers, 'content-type': 'application/octet-stream'}, body: Buffer.from([8, 8])});
  const waitStop = await stopPromise;
  assert.equal(waitStop.status, 200);
  assert.equal(JSON.parse(waitStop.body).ok, true);
  assert.equal(calls.sttStreams.length, 2);
  assert.equal(Buffer.concat(calls.sttStreams[1].chunks).toString('hex'), '090908080707');

  const cancel = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/call/cancel-response',
    headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({callId: 'call-1'})
  });
  assert.equal(cancel.status, 200);
  assert.deepEqual(calls.cancels, ['call-1']);

  const config = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/call/config',
    headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({callId: 'call-1', voiceId: 'ara', speed: 1.5, language: 'zh', audioFormat: 'pcmu'})
  });
  assert.equal(config.status, 200);
  assert.equal(JSON.parse(config.body).ok, true);
  assert.equal(JSON.parse(config.body).audioFormat, 'pcmu');
  assert.deepEqual(calls.configs, [{callId: 'call-1', voiceId: 'ara', speed: 1.5, language: 'zh', audioFormat: 'pcmu'}]);

  const stop = await request(port, {
    method: 'POST',
    path: '/api/execution/voice/call/stop',
    headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({callId: 'call-1'})
  });
  assert.equal(stop.status, 200);
  assert.deepEqual(calls.stops, ['call-1']);

  const missingEvents = await request(port, {path: '/api/execution/voice/call/events?callId=missing', headers});
  assert.equal(missingEvents.status, 404);

  // SSE events stream forwards relay events after the initial state frame.
  const sseEvents = [];
  const sse = await new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: '/api/execution/voice/call/events?callId=call-1', method: 'GET', headers: {...headers, accept: 'text/event-stream'}}, (res) => {
      res.setEncoding('utf8');
      let buffer = '';
      let settled = false;
      res.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const line = block.split('\n').find((entry) => entry.startsWith('data:'));
          if (line) sseEvents.push(JSON.parse(line.slice(5).trim()));
          if (!settled && sseEvents.length >= 1) { settled = true; resolve({req, res}); }
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
  const listener = calls.subscribers.get('call-1');
  assert.equal(typeof listener, 'function');
  listener({type: 'user-transcript', text: '测试', final: true});
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(sseEvents[0], {type: 'state', state: 'live', callId: 'call-1'});
  assert.deepEqual(sseEvents[1], {type: 'user-transcript', text: '测试', final: true});
  sse.req.destroy();
  await new Promise((resolve) => setTimeout(resolve, 80));
  // 事件流断开（页面关闭/刷新）后服务端自动结束该通话，释放并发额度
  assert.deepEqual(calls.stops, ['call-1', 'call-1']);
});

test('home voice conversations send tasks by creating a session in the selected workspace', () => {
  const voiceSource = fs.readFileSync(new URL('../control/execution-voice.js', import.meta.url), 'utf8');
  assert.match(EXECUTION_SERVER_SOURCE, /async function voiceSendTask\(sessionId, request, workspace\)/);
  assert.match(EXECUTION_SERVER_SOURCE, /const created = await control\.createSession\(\{workspace: targetWorkspace\}\)/);
  assert.match(EXECUTION_SERVER_SOURCE, /workspace: targetWorkspace,\s*\n\s*voiceCall: true/);
  assert.match(EXECUTION_SERVER_SOURCE, /if \(createdNew\) \{\s*\n\s*const autoTitle = await setNewSessionTitle\(target, request\);\s*\n\s*ideSync\.schedule\(/);
  assert.match(voiceSource, /if \(typeof sendTask !== 'function' \|\| \(!call\.sessionId && !call\.workspace\)\)/);
  assert.match(voiceSource, /const result = await sendTask\(call\.sessionId, request, call\.workspace\)/);
  assert.match(voiceSource, /if \(!call\.sessionId && result\?\.sessionId\) call\.sessionId = String\(result\.sessionId\)/);
});

// ---------- M3: default voice tool set + work_landed progress ----------

async function startVoiceRelay(t, extra = {}, startOptions = null) {
  const {root} = fakeRoot(t);
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', backend: 'http://127.0.0.1:4321'}));
  const token = makeJwt({sub: 'user', exp: Math.floor(Date.now() / 1000) + 3600});
  const sockets = [];
  const mintRequests = [];
  const voice = createExecutionVoice({
    root,
    readToken: async () => token,
    dohResolver: async () => ['104.18.18.80'],
    proxyResolver: async () => '',
    voiceSocketFactory: (url, options) => {
      const socket = new FakeSocket(url, options);
      sockets.push(socket);
      return socket;
    },
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('/__byok-api__/account')) return jsonResponse(200, {account: {mode: 'real'}});
      if (String(url).includes('/MintRealtimeVoiceSecret')) {
        try { mintRequests.push(JSON.parse(options.body)); } catch { mintRequests.push({}); }
      }
      return jsonResponse(200, {clientSecret: 'cs', model: 'm', websocketUrl: 'wss://api.x.ai/v1/realtime', voiceId: 'ara', idleSeconds: 120});
    },
    ...extra
  });
  const events = [];
  const options = startOptions || {sessionId: 'sess-1', language: 'zh', title: '测试会话', workspace: '/tmp/ws'};
  const started = await voice.callStart(options);
  voice.callEvents(started.callId, (event) => events.push(event));
  return {voice, socket: sockets[0], started, events, mintRequests};
}

function emitVoiceTool(socket, callId, name, args = {}) {
  socket.emit('message', {data: JSON.stringify({type: 'response.function_call_arguments.done', call_id: callId, name, arguments: JSON.stringify(args)})});
}

function voiceToolOutput(socket, callId) {
  const frame = [...socket.sent].reverse().find((item) => item.type === 'conversation.item.create' && item.item?.type === 'function_call_output' && item.item?.call_id === callId);
  return frame ? JSON.parse(frame.item.output) : null;
}

function flushAsync() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

test('voice tool set mirrors the Cursor default session plan', () => {
  const tools = buildVoiceTools();
  assert.deepEqual(tools.map((tool) => tool.name), [
    'send_task', 'recall_text_messages', 'search_conversations', 'peek_changes', 'peek_runs', 'peek_agents', 'stay_silent', 'end_the_call'
  ]);
  for (const tool of tools) {
    assert.equal(tool.type, 'function');
    assert.ok(tool.description.length > 10, `${tool.name} needs a description`);
    assert.equal(tool.parameters.type, 'object');
  }
  const search = tools.find((tool) => tool.name === 'search_conversations');
  assert.deepEqual(search.parameters.required, ['query', 'if_missing']);
  assert.deepEqual(search.parameters.properties.scope.enum, ['this-chat', 'earlier', 'everything']);
  assert.deepEqual(search.parameters.properties.if_missing.enum, ['say-no-record', 'send-task']);
  assert.ok(search.parameters.properties.from && search.parameters.properties.to && search.parameters.properties.id);
  assert.ok(tools.find((tool) => tool.name === 'peek_changes').parameters.properties.file);
  assert.ok(tools.find((tool) => tool.name === 'peek_runs').parameters.properties.query);
  const instructions = buildVoiceInstructions({title: '修复登录', workspace: '/tmp/project'});
  for (const name of ['send_task', 'recall_text_messages', 'search_conversations', 'peek_changes', 'peek_runs', 'peek_agents', 'stay_silent', 'end_the_call']) {
    assert.match(instructions, new RegExp(name));
  }
});

test('voice chat dispatches read-only tools to injected handlers', async (t) => {
  const calls = [];
  const {voice, socket, events} = await startVoiceRelay(t, {
    voiceTools: {
      recallTextMessages: async (ctx) => { calls.push(['recall', ctx]); return {ok: true, messages: [{role: 'user', text: '之前的问题'}]}; },
      searchConversations: async (ctx) => { calls.push(['search', ctx]); return {ok: true, hits: [{id: 'm1', title: '会话', text: '命中'}]}; },
      peekChanges: async (ctx) => { calls.push(['changes', ctx]); return {ok: true, files: [], hunks: []}; },
      peekRuns: async (ctx) => { calls.push(['runs', ctx]); return {ok: true, runs: [], pr: null}; },
      peekAgents: async (ctx) => { calls.push(['agents', ctx]); return {ok: true, agents: [], subagents: []}; }
    }
  });
  emitVoiceTool(socket, 'call-recall', 'recall_text_messages');
  await flushAsync();
  assert.deepEqual(calls[0], ['recall', {sessionId: 'sess-1', workspace: '/tmp/ws'}]);
  assert.deepEqual(voiceToolOutput(socket, 'call-recall'), {ok: true, messages: [{role: 'user', text: '之前的问题'}]});

  emitVoiceTool(socket, 'call-search', 'search_conversations', {query: '登录 重试', scope: 'earlier', from: '2026-12-01', if_missing: 'say-no-record'});
  await flushAsync();
  assert.deepEqual(calls[1], ['search', {sessionId: 'sess-1', workspace: '/tmp/ws', query: '登录 重试', scope: 'earlier', id: '', from: '2026-12-01', to: '', ifMissing: 'say-no-record'}]);
  assert.equal(voiceToolOutput(socket, 'call-search').hits[0].id, 'm1');

  emitVoiceTool(socket, 'call-search-default', 'search_conversations', {query: '发布', if_missing: 'send-task'});
  await flushAsync();
  assert.equal(calls[2][1].scope, 'everything');

  emitVoiceTool(socket, 'call-search-empty', 'search_conversations', {query: '  ', if_missing: 'send-task'});
  await flushAsync();
  assert.deepEqual(voiceToolOutput(socket, 'call-search-empty'), {ok: false, error: 'empty_query'});
  assert.equal(calls.length, 3);

  emitVoiceTool(socket, 'call-changes', 'peek_changes', {file: 'enums.php'});
  await flushAsync();
  assert.deepEqual(calls[3], ['changes', {sessionId: 'sess-1', workspace: '/tmp/ws', file: 'enums.php'}]);

  emitVoiceTool(socket, 'call-runs', 'peek_runs', {query: 'phpunit'});
  await flushAsync();
  assert.deepEqual(calls[4], ['runs', {sessionId: 'sess-1', workspace: '/tmp/ws', query: 'phpunit'}]);

  emitVoiceTool(socket, 'call-agents', 'peek_agents');
  await flushAsync();
  assert.deepEqual(calls[5], ['agents', {sessionId: 'sess-1', workspace: '/tmp/ws'}]);

  for (const name of ['recall_text_messages', 'search_conversations', 'peek_changes', 'peek_runs', 'peek_agents']) {
    assert.ok(events.some((event) => event.type === 'tool' && event.name === name), `${name} tool event`);
  }
  assert.ok(socket.sent.filter((frame) => frame.type === 'response.create').length >= 5);
  voice.close();
});

test('voice chat stay_silent skips response.create and end_the_call hangs up', async (t) => {
  const {voice, socket, events} = await startVoiceRelay(t);
  const before = socket.sent.length;
  emitVoiceTool(socket, 'call-silent', 'stay_silent');
  await flushAsync();
  const frames = socket.sent.slice(before);
  assert.ok(frames.some((frame) => frame.type === 'conversation.item.create' && frame.item?.call_id === 'call-silent'));
  assert.equal(frames.some((frame) => frame.type === 'response.create'), false, 'stay_silent must not open a new response');
  assert.ok(events.some((event) => event.type === 'stay-silent'));
  emitVoiceTool(socket, 'call-end', 'end_the_call');
  await flushAsync();
  assert.equal(socket.closed, true);
  assert.ok(events.some((event) => event.type === 'state' && event.state === 'closed' && event.reason === 'hangup'));
  voice.close();
});

test('voice chat sends work_landed frames when a dispatched task settles', async (t) => {
  const watchArgs = [];
  let onWork = null;
  let cancelled = false;
  const {voice, socket, started, events} = await startVoiceRelay(t, {
    sendTask: async () => ({turnId: 'turn-9'}),
    watchWork: (options) => {
      watchArgs.push(options);
      onWork = options.onWork;
      return () => { cancelled = true; };
    }
  });
  emitVoiceTool(socket, 'call-task', 'send_task', {request: '查一下测试'});
  await flushAsync();
  assert.equal(watchArgs.length, 1);
  assert.equal(watchArgs[0].sessionId, 'sess-1');
  assert.equal(watchArgs[0].workspace, '/tmp/ws');
  assert.equal(watchArgs[0].request, '查一下测试');
  assert.equal(watchArgs[0].turnId, 'turn-9');
  assert.equal(typeof onWork, 'function');
  const before = socket.sent.length;
  onWork({kind: 'result', texts: ['全部测试通过，共 12 项。']});
  const frame = socket.sent.slice(before).find((item) => item.type === 'async_update.add');
  assert.ok(frame, 'async_update.add frame');
  assert.match(frame.event_id, /^work-landed-\d+-\d+$/);
  assert.equal(frame.async_update.topic, 'work_landed');
  assert.equal(frame.async_update.payload.length, 1);
  assert.deepEqual(frame.async_update.payload[0].message, {type: 'text', content: '全部测试通过，共 12 项。'});
  assert.equal(typeof frame.async_update.payload[0].timestampMs, 'number');
  assert.ok(events.some((event) => event.type === 'work-landed' && event.texts[0] === '全部测试通过，共 12 项。'));
  voice.callStop(started.callId);
  assert.equal(cancelled, true, 'stopping the call cancels the work watcher');
  voice.close();
});

test('voice chat read-only tools report unavailable without injected handlers', async (t) => {
  const {voice, socket} = await startVoiceRelay(t);
  emitVoiceTool(socket, 'call-changes', 'peek_changes');
  await flushAsync();
  assert.deepEqual(voiceToolOutput(socket, 'call-changes'), {ok: false, error: 'unavailable'});
  assert.ok(socket.sent.some((frame) => frame.type === 'response.create'));
  voice.close();
});

test('execution server wires voice tool implementations and the work watcher', () => {
  assert.match(EXECUTION_SERVER_SOURCE, /searchExecutionMessages/);
  assert.match(EXECUTION_SERVER_SOURCE, /computeDiffRows/);
  assert.match(EXECUTION_SERVER_SOURCE, /function voiceWatchWork\(/);
  assert.match(EXECUTION_SERVER_SOURCE, /const voiceTools = \{[\s\S]*?recallTextMessages: voiceRecallMessages[\s\S]*?searchConversations: voiceSearchConversations[\s\S]*?peekChanges: voicePeekChanges[\s\S]*?peekRuns: voicePeekRuns[\s\S]*?peekAgents: voicePeekAgents/);
  assert.match(EXECUTION_SERVER_SOURCE, /sendTask: voiceSendTask,\s*\n\s*voiceTools,\s*\n\s*watchWork: voiceWatchWork/);
  const voiceSource = fs.readFileSync(new URL('../control/execution-voice.js', import.meta.url), 'utf8');
  assert.match(voiceSource, /type: 'async_update\.add'/);
  assert.match(voiceSource, /topic: 'work_landed'/);
  assert.match(voiceSource, /const tools = buildVoiceTools\(\);/);
  assert.match(voiceSource, /name === 'recall_text_messages'\) runRecallTextMessages/);
  assert.match(voiceSource, /name === 'search_conversations'\) runSearchConversations/);
  assert.match(voiceSource, /name === 'peek_changes'\) runPeekChanges/);
  assert.match(voiceSource, /name === 'peek_runs'\) runPeekRuns/);
  assert.match(voiceSource, /name === 'peek_agents'\) runPeekAgents/);
  assert.match(voiceSource, /name === 'stay_silent'\) runStaySilent/);
  assert.match(voiceSource, /name === 'end_the_call'\) runEndTheCall/);
});

test('voice session update accepts custom speed and auto language', () => {
  const auto = buildVoiceSessionUpdate({voiceId: 'ara', instructions: 'x', tools: [], language: 'auto', speed: 1.5});
  assert.equal(auto.session.audio.output.speed, 1.5);
  assert.equal(auto.session.audio.input.transcription.language_hint, undefined);
  const clamped = buildVoiceSessionUpdate({voiceId: 'ara', instructions: 'x', tools: [], language: 'zh', speed: 9});
  assert.equal(clamped.session.audio.output.speed, 2);
  assert.equal(clamped.session.audio.input.transcription.language_hint, 'zh');
  const fallback = buildVoiceSessionUpdate({voiceId: 'ara', instructions: 'x', tools: [], speed: 'bad'});
  assert.equal(fallback.session.audio.output.speed, 1);
});

test('voice chat relay reorders sequenced audio chunks, ignores duplicates and skips stalled gaps', async (t) => {
  const {voice, socket, started} = await startVoiceRelay(t);
  const appendFrames = () => socket.sent.filter((frame) => frame.type === 'input_audio_buffer.append').map((frame) => frame.audio);
  const b64 = (text) => Buffer.from(text).toString('base64');
  voice.callAudio({callId: started.callId, seq: 2, pcmBase64: b64('six')});
  assert.deepEqual(appendFrames(), [], 'out-of-order chunk waits for its predecessors');
  voice.callAudio({callId: started.callId, seq: 0, pcmBase64: b64('one')});
  assert.deepEqual(appendFrames(), [b64('one')]);
  const ack = voice.callAudio({callId: started.callId, seq: 1, pcmBase64: b64('two')});
  assert.equal(ack.ack, 2);
  assert.deepEqual(appendFrames(), [b64('one'), b64('two'), b64('six')]);
  const duplicate = voice.callAudio({callId: started.callId, seq: 1, pcmBase64: b64('two')});
  assert.equal(duplicate.duplicate, true);
  assert.equal(appendFrames().length, 3, 'duplicate sequence is ignored');
  // 缺失 seq=3：等待缺口超时后跳过，seq=4 不阻塞
  voice.callAudio({callId: started.callId, seq: 4, pcmBase64: b64('ten')});
  assert.equal(appendFrames().length, 3);
  await new Promise((resolve) => setTimeout(resolve, 1700));
  assert.deepEqual(appendFrames(), [b64('one'), b64('two'), b64('six'), b64('ten')]);
  voice.close();
});

test('callStart forwards voice, speed and auto language; callConfigure updates the live session', async (t) => {
  const {voice, socket, started, mintRequests} = await startVoiceRelay(t, {}, {
    language: 'auto', voiceId: 'rex', speed: 1.25, title: '配置测试', workspace: '/tmp/ws'
  });
  assert.deepEqual(mintRequests, [{surface: 'desk'}], 'auto language is not sent to mint');
  assert.equal(started.voiceId, 'rex');
  assert.equal(started.speed, 1.25);
  assert.equal(started.language, 'auto');
  assert.equal(started.audioFormat, 'pcmu', 'defaults to the tunnel-friendly μ-law format');
  const first = socket.sent[0].session;
  assert.equal(first.voice, 'rex');
  assert.equal(first.audio.output.speed, 1.25);
  assert.equal(first.audio.input.transcription.language_hint, undefined);
  assert.deepEqual(first.audio.input.format, {type: 'audio/pcmu'});
  assert.deepEqual(first.audio.output.format, {type: 'audio/pcmu'});
  const configured = voice.callConfigure(started.callId, {voiceId: 'ara', speed: 1.5, language: 'zh', audioFormat: 'pcm'});
  assert.equal(configured.ok, true);
  assert.equal(configured.voiceId, 'ara');
  assert.equal(configured.speed, 1.5);
  assert.equal(configured.language, 'zh');
  assert.equal(configured.audioFormat, 'pcm');
  const updates = socket.sent.filter((frame) => frame.type === 'session.update');
  assert.equal(updates.length, 2);
  const second = updates[1].session;
  assert.equal(second.voice, 'ara');
  assert.equal(second.audio.output.speed, 1.5);
  assert.equal(second.audio.input.transcription.language_hint, 'zh');
  assert.deepEqual(second.audio.input.format, {type: 'audio/pcm', rate: 24000});
  assert.deepEqual(second.audio.output.format, {type: 'audio/pcm', rate: 24000});
  assert.equal(second.tools.length, 8);
  assert.match(second.instructions, /语音助手/);
  voice.close();
});

test('voice instructions mention the bound Bot and send_task target', async (t) => {
  assert.match(
    buildVoiceInstructions({title: '值班', workspace: '/tmp/ws', botName: '值班助手'}),
    /当前会话属于 Bot「值班助手」；send_task 的任务会发到该 Bot 的 Chat。/
  );
  assert.equal(buildVoiceInstructions({botName: '   '}).includes('当前会话属于 Bot'), false);
  assert.equal(buildVoiceInstructions({}).includes('当前会话属于 Bot'), false);

  const {socket} = await startVoiceRelay(t, {}, {
    sessionId: 'sess-bot', language: 'zh', title: '值班', workspace: '/tmp/ws', botName: '值班助手'
  });
  const update = socket.sent.find((item) => item.type === 'session.update');
  assert.ok(update, 'callStart 发送 session.update');
  assert.match(update.session.instructions, /当前会话属于 Bot「值班助手」；send_task 的任务会发到该 Bot 的 Chat。/);
});
