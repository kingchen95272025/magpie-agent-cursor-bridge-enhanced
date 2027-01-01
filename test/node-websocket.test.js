import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {createNodeWebSocket} from '../lib/node-websocket.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const acceptFor = (key) => crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');

function encodeServerFrame(opcode, payload, {fin = true} = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const head = Buffer.from([(fin ? 0x80 : 0) | opcode]);
  let size;
  if (data.length < 126) {
    size = Buffer.from([data.length]);
  } else if (data.length < 65536) {
    size = Buffer.alloc(3);
    size[0] = 126;
    size.writeUInt16BE(data.length, 1);
  } else {
    size = Buffer.alloc(9);
    size[0] = 127;
    size.writeBigUInt64BE(BigInt(data.length), 1);
  }
  return Buffer.concat([head, size, data]);
}

async function startWsServer(t, {status = 101, badAccept = false} = {}) {
  const state = {requests: [], frames: [], sockets: []};
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    state.requests.push({url: req.url, headers: req.headers});
    state.sockets.push(socket);
    if (status !== 101) {
      socket.write(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\n\r\n`);
      socket.end();
      return;
    }
    const accept = badAccept ? 'invalid-accept' : acceptFor(req.headers['sec-websocket-key']);
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const first = buffer[0];
        const second = buffer[1];
        const opcode = first & 0x0f;
        const fin = (first & 0x80) !== 0;
        const masked = (second & 0x80) !== 0;
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        let mask = null;
        if (masked) {
          if (buffer.length < offset + 4) return;
          mask = buffer.subarray(offset, offset + 4);
          offset += 4;
        }
        if (buffer.length < offset + length) return;
        let raw = buffer.subarray(offset, offset + length);
        if (mask) {
          const out = Buffer.allocUnsafe(length);
          for (let index = 0; index < length; index += 1) out[index] = raw[index] ^ mask[index & 3];
          raw = out;
        }
        buffer = buffer.subarray(offset + length);
        state.frames.push({opcode, fin, masked, raw, payload: raw.toString('utf8')});
        if (opcode === 0x8) socket.write(encodeServerFrame(0x8, raw));
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.port = server.address().port;
  t.after(() => {
    for (const socket of state.sockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    server.close();
  });
  return state;
}

async function startConnectProxy(t) {
  const state = {targets: []};
  const server = http.createServer((req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    state.targets.push(req.url);
    const [host, rawPort] = String(req.url || '').split(':');
    const upstream = net.connect(Number(rawPort), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.port = server.address().port;
  t.after(() => server.close());
  return state;
}

function nextEvent(ws, type, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待 ${type} 事件超时`)), timeoutMs);
    ws.addEventListener(type, (event) => {
      clearTimeout(timer);
      resolve(event);
    }, {once: true});
  });
}

function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value = false;
      try { value = predicate(); } catch { value = false; }
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error('waitFor 超时')); return; }
      setTimeout(tick, 15);
    };
    tick();
  });
}

test('node websocket connects, exchanges text frames, reassembles fragments, answers ping and closes cleanly', async (t) => {
  const server = await startWsServer(t);
  const ws = createNodeWebSocket(`ws://127.0.0.1:${server.port}/v1/realtime?model=grok-voice-3.0`, {
    protocols: ['xai-client-secret.cs_test'],
    headers: {Host: 'api.x.ai'},
  });
  await nextEvent(ws, 'open');
  assert.equal(ws.readyState, 1);
  const request = server.requests[0];
  assert.equal(request.url, '/v1/realtime?model=grok-voice-3.0');
  assert.equal(request.headers.host, 'api.x.ai');
  assert.equal(request.headers.upgrade, 'websocket');
  assert.equal(request.headers['sec-websocket-version'], '13');
  assert.equal(request.headers['sec-websocket-protocol'], 'xai-client-secret.cs_test');
  assert.match(request.headers['sec-websocket-key'], /^[A-Za-z0-9+/]{22}==$/);

  ws.send(JSON.stringify({type: 'session.update', session: {voice: 'ara'}}));
  await waitFor(() => server.frames.some((frame) => frame.opcode === 0x1));
  const sent = server.frames.find((frame) => frame.opcode === 0x1);
  assert.equal(sent.masked, true, 'client frames must be masked per RFC 6455');
  assert.equal(JSON.parse(sent.payload).session.voice, 'ara');

  const single = nextEvent(ws, 'message');
  server.sockets[0].write(encodeServerFrame(0x1, JSON.stringify({type: 'response.audio.delta', delta: 'AA=='})));
  const first = await single;
  assert.equal(typeof first.data, 'string');
  assert.equal(JSON.parse(first.data).delta, 'AA==');

  const fragmented = nextEvent(ws, 'message');
  server.sockets[0].write(encodeServerFrame(0x1, '{"type":"delta",', {fin: false}));
  server.sockets[0].write(encodeServerFrame(0x0, '"value":1}', {fin: true}));
  const second = await fragmented;
  assert.equal(second.data, '{"type":"delta","value":1}');

  server.sockets[0].write(encodeServerFrame(0x9, 'hb'));
  await waitFor(() => server.frames.some((frame) => frame.opcode === 0xa && frame.payload === 'hb'));

  const closedEvent = nextEvent(ws, 'close');
  ws.close();
  const closed = await closedEvent;
  assert.equal(closed.code, 1000);
  assert.equal(closed.wasClean, true);
  assert.equal(ws.readyState, 3);
  await waitFor(() => server.frames.some((frame) => frame.opcode === 0x8));
});

test('node websocket surfaces handshake failures as error events', async (t) => {
  const rejected = await startWsServer(t, {status: 401});
  const ws1 = createNodeWebSocket(`ws://127.0.0.1:${rejected.port}/realtime`);
  const error1 = await nextEvent(ws1, 'error');
  assert.match(error1.message, /WebSocket 握手失败 HTTP 401/);
  assert.equal(ws1.readyState, 3);

  const badAccept = await startWsServer(t, {badAccept: true});
  const ws2 = createNodeWebSocket(`ws://127.0.0.1:${badAccept.port}/realtime`);
  const error2 = await nextEvent(ws2, 'error');
  assert.match(error2.message, /Sec-WebSocket-Accept/);
});

test('node websocket tunnels through an HTTP CONNECT proxy', async (t) => {
  const server = await startWsServer(t);
  const proxy = await startConnectProxy(t);
  const ws = createNodeWebSocket(`ws://127.0.0.1:${server.port}/rt?model=m`, {
    proxy: `http://127.0.0.1:${proxy.port}`,
    protocols: ['xai-client-secret.cs_test'],
    headers: {Host: 'api.x.ai'},
  });
  await nextEvent(ws, 'open');
  assert.deepEqual(proxy.targets, [`127.0.0.1:${server.port}`]);
  ws.send('{"type":"ping"}');
  await waitFor(() => server.frames.some((frame) => frame.opcode === 0x1 && frame.payload.includes('ping')));
  const incoming = nextEvent(ws, 'message');
  server.sockets[0].write(encodeServerFrame(0x1, '{"type":"pong"}'));
  assert.equal((await incoming).data, '{"type":"pong"}');
  const closedEvent = nextEvent(ws, 'close');
  ws.close();
  const closed = await closedEvent;
  assert.equal(closed.wasClean, true);
});

test('node websocket reports unreachable proxies without hanging', async (t) => {
  const closedPort = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
  const ws = createNodeWebSocket('ws://127.0.0.1:9/realtime', {proxy: `http://127.0.0.1:${closedPort}`});
  const error = await nextEvent(ws, 'error', 3000);
  assert.ok(error.message.length > 0);
  assert.equal(ws.readyState, 3);

  const invalid = createNodeWebSocket('ws://127.0.0.1:9/realtime', {proxy: 'not a url'});
  const invalidError = await nextEvent(invalid, 'error', 3000);
  assert.match(invalidError.message, /代理|Invalid/);
});

test('voice relay uses the bundled Node websocket client instead of undici on non-Bun runtimes', () => {
  const source = fs.readFileSync(new URL('../control/execution-voice.js', import.meta.url), 'utf8');
  assert.match(source, /import \{createNodeWebSocket\} from '\.\.\/lib\/node-websocket\.js'/);
  assert.match(source, /if \(process\.versions\?\.bun && typeof Ctor === 'function'\)/);
  assert.match(source, /return createNodeWebSocket\(url, options\)/);
  // Node 的全局 WebSocket 忽略 proxy 选项：正常路径不能再退回裸 new WebSocket(url, options)
  assert.match(source, /const isBun = |process\.versions\?\.bun/);
  assert.equal(process.versions.bun, undefined, '测试运行在 Node 上，应走到 createNodeWebSocket 分支');
});
