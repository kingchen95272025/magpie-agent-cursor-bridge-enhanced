// Minimal RFC 6455 WebSocket client for Node with optional HTTP CONNECT proxy.
//
// The published bridge runtime is plain Node (v24), whose global WebSocket is
// undici-based: it silently ignores the `proxy` option (Bun supports it) and
// Node's NODE_USE_ENV_PROXY is read only once at process start — while the OS
// proxy (Clash / Surge / ...) can be toggled at any time and is detected per
// call. The voice relay therefore speaks RFC 6455 itself over net/tls sockets
// so it can always route `wss://api.x.ai` through the proxy tunnel that was
// detected for the current call.
//
// Only what the voice relay needs is implemented (text messages, JSON payloads
// with base64 audio): handshake validation, masked client frames (text/binary/
// close/ping/pong), fragmented message reassembly, automatic pong replies and
// close handshake. Event interface mirrors the browser WebSocket subset used
// by control/execution-voice.js: readyState, addEventListener, send, close.
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import {randomBytes, createHash} from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const MAX_HANDSHAKE_BYTES = 16 * 1024;

function handshakeAccept(key) {
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

function buildClientFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeUInt32BE(Math.floor(length / 0x100000000), 2);
    header.writeUInt32BE(length >>> 0, 6);
  }
  header[0] = 0x80 | opcode;
  const mask = randomBytes(4);
  const masked = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    masked[index] = payload[index] ^ mask[index & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function parseClosePayload(payload) {
  if (!payload || payload.length < 2) return {code: 1005, reason: ''};
  return {code: payload.readUInt16BE(0), reason: payload.subarray(2).toString('utf8')};
}

// Open an HTTP CONNECT tunnel through an http(s) proxy and resolve with the raw
// socket connected to host:port. `onRequest` exposes the pending CONNECT request
// so the caller can abort it while the tunnel is still being established.
function openProxyTunnel(proxyUrl, host, port, onRequest = null) {
  return new Promise((resolve, reject) => {
    let proxy;
    try {
      proxy = new URL(proxyUrl);
    } catch {
      reject(new Error('代理地址无效'));
      return;
    }
    const secure = proxy.protocol === 'https:';
    const headers = {Host: `${host}:${port}`};
    if (proxy.username || proxy.password) {
      const user = decodeURIComponent(proxy.username || '');
      const pass = decodeURIComponent(proxy.password || '');
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    }
    const request = (secure ? https : http).request({
      host: proxy.hostname,
      port: Number(proxy.port) || (secure ? 443 : 80),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers,
      agent: false,
    });
    try { onRequest?.(request); } catch { /* ignore */ }
    request.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理连接失败 HTTP ${response.statusCode}`));
        return;
      }
      resolve(socket);
    });
    request.once('response', (response) => {
      response.resume();
      reject(new Error(`代理连接失败 HTTP ${response.statusCode}`));
    });
    request.once('error', reject);
    request.end();
  });
}

class NodeWebSocket {
  constructor(url, options = {}) {
    this.url = String(url || '');
    this.options = options;
    this.readyState = CONNECTING;
    this.listeners = new Map();
    this.socket = null;
    this.cancelTunnel = null;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.inbox = Buffer.alloc(0);
    this.handshakeDone = false;
    this.closeSent = false;
    this.errorEmitted = false;
    this.closeTimer = null;
    this.started = this.#connect().catch((error) => this.#fail(error));
  }

  addEventListener(type, listener, options = {}) {
    if (typeof listener !== 'function') return;
    const list = this.listeners.get(type) || [];
    list.push({listener, once: Boolean(options && options.once)});
    this.listeners.set(type, list);
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((entry) => entry.listener !== listener));
  }

  #emit(type, event) {
    for (const entry of [...(this.listeners.get(type) || [])]) {
      if (entry.once) this.removeEventListener(type, entry.listener);
      try {
        entry.listener(event);
      } catch { /* ignore listener errors */ }
    }
  }

  send(data) {
    if (this.readyState !== OPEN || !this.socket || this.socket.destroyed) {
      throw new Error('WebSocket 未连接');
    }
    let opcode = 0x1;
    let payload;
    if (typeof data === 'string') {
      payload = Buffer.from(data, 'utf8');
    } else if (Buffer.isBuffer(data)) {
      opcode = 0x2;
      payload = data;
    } else if (data instanceof ArrayBuffer) {
      opcode = 0x2;
      payload = Buffer.from(data);
    } else if (ArrayBuffer.isView(data)) {
      opcode = 0x2;
      payload = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    } else {
      payload = Buffer.from(String(data), 'utf8');
    }
    this.socket.write(buildClientFrame(opcode, payload));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === CLOSED) return;
    if (this.readyState === CONNECTING) {
      this.#teardown();
      this.readyState = CLOSED;
      this.#emit('close', {type: 'close', code: 1006, reason: '', wasClean: false});
      return;
    }
    if (this.readyState === CLOSING) return;
    this.readyState = CLOSING;
    this.#sendClose(code, reason);
    // Give the peer a short grace period to echo the close frame.
    this.closeTimer = setTimeout(() => this.#teardown(true), 1000);
    try { this.closeTimer.unref?.(); } catch { /* ignore */ }
  }

  #sendClose(code = 1000, reason = '') {
    if (this.closeSent) return;
    this.closeSent = true;
    try {
      const text = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
      const payload = Buffer.alloc(2 + text.length);
      payload.writeUInt16BE(Number.isInteger(code) ? code : 1000, 0);
      text.copy(payload, 2);
      this.socket?.write?.(buildClientFrame(0x8, payload));
    } catch { /* ignore */ }
  }

  #teardown(emitClose = false, info = null) {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    try { this.cancelTunnel?.(); } catch { /* ignore */ }
    this.cancelTunnel = null;
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    const wasOpen = this.readyState !== CLOSED;
    this.readyState = CLOSED;
    if (emitClose && wasOpen) {
      this.#emit('close', {
        type: 'close',
        code: Number(info?.code ?? 1000),
        reason: String(info?.reason ?? ''),
        wasClean: Boolean(info?.wasClean),
      });
    }
  }

  #fail(error) {
    if (this.readyState === CLOSED) return;
    const message = String(error?.message || error || 'websocket error');
    this.#teardown(false);
    if (!this.errorEmitted) {
      this.errorEmitted = true;
      this.#emit('error', {type: 'error', message, error});
    }
    this.#emit('close', {type: 'close', code: 1006, reason: message, wasClean: false});
  }

  async #connect() {
    const target = new URL(this.url);
    const secure = target.protocol === 'wss:';
    if (!secure && target.protocol !== 'ws:') throw new Error(`不支持的 WebSocket 协议：${target.protocol}`);
    const host = target.hostname;
    const port = Number(target.port) || (secure ? 443 : 80);
    const servername = String(this.options?.tls?.serverName || '').trim() || (net.isIP(host) ? '' : host);
    const proxyUrl = String(this.options?.proxy || '').trim();
    const protocols = Array.isArray(this.options?.protocols) ? this.options.protocols.filter(Boolean) : [];

    let socket;
    if (proxyUrl) {
      let connectRequest = null;
      const tunnelPromise = openProxyTunnel(proxyUrl, host, port, (request) => {
        connectRequest = request;
        if (this.readyState === CLOSED) request.destroy();
      });
      this.cancelTunnel = () => {
        try { connectRequest?.destroy(); } catch { /* ignore */ }
      };
      const tunnelSocket = await tunnelPromise;
      this.cancelTunnel = null;
      if (this.readyState === CLOSED) {
        try { tunnelSocket.destroy(); } catch { /* ignore */ }
        return;
      }
      socket = secure ? await this.#upgradeTls(tunnelSocket, servername) : tunnelSocket;
    } else if (secure) {
      socket = await this.#upgradeTls(null, servername, {host, port});
    } else {
      socket = await new Promise((resolve, reject) => {
        const raw = net.connect({host, port});
        raw.once('connect', () => resolve(raw));
        raw.once('error', reject);
      });
    }
    if (this.readyState === CLOSED) {
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    this.socket = socket;
    socket.setNoDelay?.(true);
    this.#startHandshake(target, socket, protocols);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (error) => this.#fail(error));
    socket.on('close', () => {
      if (this.readyState === CLOSED) return;
      const wasOpen = this.readyState === OPEN;
      this.#teardown(false);
      if (wasOpen) this.#emit('close', {type: 'close', code: 1006, reason: '', wasClean: false});
    });
  }

  #upgradeTls(existingSocket, servername, connectOptions = null) {
    return new Promise((resolve, reject) => {
      const settings = {...(connectOptions || {})};
      if (existingSocket) settings.socket = existingSocket;
      if (servername) settings.servername = servername;
      settings.ALPNProtocols = ['http/1.1'];
      const secureSocket = tls.connect(settings);
      const onError = (error) => {
        secureSocket.removeListener('secureConnect', onReady);
        reject(error);
      };
      const onReady = () => {
        secureSocket.removeListener('error', onError);
        resolve(secureSocket);
      };
      secureSocket.once('secureConnect', onReady);
      secureSocket.once('error', onError);
    });
  }

  #startHandshake(target, socket, protocols) {
    const key = randomBytes(16).toString('base64');
    this.handshakeKey = key;
    const pathname = `${target.pathname || '/'}${target.search || ''}`;
    const hostHeader = String(this.options?.headers?.Host || this.options?.headers?.host || '').trim()
      || (target.port ? `${target.hostname}:${target.port}` : target.hostname);
    const lines = [
      `GET ${pathname} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
    ];
    if (protocols.length) lines.push(`Sec-WebSocket-Protocol: ${protocols.join(', ')}`);
    lines.push('', '');
    socket.write(lines.join('\r\n'));
  }

  #onData(chunk) {
    if (this.readyState === CLOSED) return;
    this.inbox = this.inbox.length ? Buffer.concat([this.inbox, chunk]) : chunk;
    if (!this.handshakeDone) {
      const end = this.inbox.indexOf('\r\n\r\n');
      if (end < 0) {
        if (this.inbox.length > MAX_HANDSHAKE_BYTES) this.#fail(new Error('握手响应过大'));
        return;
      }
      const head = this.inbox.subarray(0, end).toString('utf8');
      this.inbox = this.inbox.subarray(end + 4);
      const failure = this.#validateHandshake(head);
      if (failure) {
        this.#fail(failure);
        return;
      }
      this.handshakeDone = true;
      this.readyState = OPEN;
      this.#emit('open', {type: 'open'});
    }
    this.#drainFrames();
  }

  #validateHandshake(head) {
    const [statusLine, ...headerLines] = head.split('\r\n');
    const status = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine || '');
    if (!status) return new Error('握手响应格式异常');
    const code = Number(status[1]);
    if (code !== 101) return new Error(`WebSocket 握手失败 HTTP ${code}`);
    const headers = {};
    for (const line of headerLines) {
      const index = line.indexOf(':');
      if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
    }
    if (String(headers.upgrade || '').toLowerCase() !== 'websocket') return new Error('握手响应缺少 Upgrade: websocket');
    if (headers['sec-websocket-accept'] !== handshakeAccept(this.handshakeKey)) {
      return new Error('握手响应 Sec-WebSocket-Accept 不匹配');
    }
    return null;
  }

  #drainFrames() {
    while (this.readyState !== CLOSED) {
      const buffer = this.inbox;
      if (buffer.length < 2) return;
      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < offset + 2) return;
        length = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buffer.length < offset + 8) return;
        const high = buffer.readUInt32BE(offset);
        const low = buffer.readUInt32BE(offset + 4);
        length = high * 0x100000000 + low;
        offset += 8;
      }
      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (length > 64 * 1024 * 1024) {
        this.#fail(new Error('WebSocket 帧过大'));
        return;
      }
      if (buffer.length < offset + length) return;
      let payload = buffer.subarray(offset, offset + length);
      if (maskKey) {
        const unmasked = Buffer.allocUnsafe(length);
        for (let index = 0; index < length; index += 1) unmasked[index] = payload[index] ^ maskKey[index & 3];
        payload = unmasked;
      }
      this.inbox = buffer.subarray(offset + length);
      this.#handleFrame(fin, opcode, payload);
    }
  }

  #handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      const info = parseClosePayload(payload);
      if (!this.closeSent) this.#sendClose(info.code === 1005 ? 1000 : info.code, '');
      this.#teardown(false);
      this.readyState = CLOSED;
      this.#emit('close', {type: 'close', code: info.code, reason: info.reason, wasClean: true});
      return;
    }
    if (opcode === 0x9) {
      try { this.socket?.write?.(buildClientFrame(0xA, payload)); } catch { /* ignore */ }
      return;
    }
    if (opcode === 0xA) return;
    if (opcode === 0x1 || opcode === 0x2) {
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
    } else if (opcode === 0x0) {
      if (!this.fragmentOpcode) return;
      this.fragments.push(payload);
    } else {
      return;
    }
    if (!fin) return;
    const isText = this.fragmentOpcode === 0x1;
    const merged = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
    this.fragmentOpcode = 0;
    this.fragments = [];
    if (this.readyState === CLOSING) return;
    if (isText) {
      this.#emit('message', {type: 'message', data: merged.toString('utf8')});
    } else {
      const copy = new Uint8Array(merged.length);
      copy.set(merged);
      this.#emit('message', {type: 'message', data: copy.buffer});
    }
  }
}

export function createNodeWebSocket(url, options = {}) {
  return new NodeWebSocket(url, options);
}

export const NODE_WEBSOCKET_READY_STATES = {CONNECTING, OPEN, CLOSING, CLOSED};
