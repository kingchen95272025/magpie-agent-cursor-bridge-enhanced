#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {read as readBridgeSettings} from '../lib/bridge-settings.js';
import {readExecutionState, readExecutionProjectSessions, executionEtag} from './execution.js';

// Standalone local HTTP service for the 执行过程（实时） page.
//
// The bridge console (control/server.js) intentionally carries no route and no
// menu entry for this view: the execution page is its own process on its own
// loopback port, so the console and the execution view can evolve (and later
// be exposed remotely) independently. It only reads bridge.db through
// control/execution.js and never writes to the database or talks to the
// engine. Run it in a browser:
//
//   node control/execution-server.js [--port 3590] [--open]
//
// The page is served at http://127.0.0.1:<port>/ with a per-process token
// inlined into the HTML (the API refuses requests without it).

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3590;
const DEFAULT_HOST = '127.0.0.1';
const TOKEN_HEADER = 'x-magpiebridge-token';
const EXECUTION_MEMO_TTL = 4000;
const ASSETS = new Map([
  ['/execution.css', {file: 'execution.css', type: 'text/css; charset=utf-8'}],
  ['/execution-ui.js', {file: 'execution-ui.js', type: 'text/javascript; charset=utf-8'}]
]);

function pageCsp() {
  return "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(JSON.stringify(body));
}

function sendText(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(body);
}

// Cheap change detector: when the page repeats its etag and bridge.db (plus
// WAL/SHM) has not been touched, the whole trace does not need to be re-read.
// A short TTL bounds any filesystem timestamp coarseness on Windows.
function executionFileSignature(files) {
  const part = (file) => {
    try {
      const info = fs.statSync(file);
      return `${info.size}:${info.mtimeMs}`;
    } catch {
      return '0';
    }
  };
  return `${part(files.database)}|${part(files.databaseWal)}|${part(files.databaseShm)}`;
}

export function createExecutionServer({port = DEFAULT_PORT, host = DEFAULT_HOST, home, log = () => {}, now = Date.now} = {}) {
  const homeDir = home || process.env.CURSOR_BRIDGE_HOME || os.homedir();
  const root = platform.current.paths(homeDir).config;
  const database = path.join(root, 'data', 'bridge.db');
  const statusFile = path.join(root, 'status.json');
  const files = {database, databaseWal: `${database}-wal`, databaseShm: `${database}-shm`};
  const token = randomBytes(32).toString('hex');
  let ownPort = port;
  let memo = null;

  const tokenMatches = (given) => {
    const got = Buffer.from(String(given || ''));
    const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const pageHtml = () => fs.readFileSync(path.join(here, 'execution.html'), 'utf8')
    .replace('__CONTROL_TOKEN__', token);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}:${ownPort}`);
      const hostHeader = String(req.headers.host || '').toLowerCase();
      if (hostHeader !== `127.0.0.1:${ownPort}` && hostHeader !== `localhost:${ownPort}`) {
        return sendText(res, 421, 'misdirected request');
      }
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== 'null' && origin !== `http://127.0.0.1:${ownPort}` && origin !== `http://localhost:${ownPort}`) {
        return sendText(res, 403, 'origin not allowed');
      }

      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, {ok: true, port: ownPort});
      }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/execution.html' || url.pathname === '/execution')) {
        const html = pageHtml();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': pageCsp()
        });
        return res.end(html);
      }

      const asset = ASSETS.get(url.pathname);
      if (req.method === 'GET' && asset) {
        return sendText(res, 200, fs.readFileSync(path.join(here, asset.file)), asset.type);
      }

      if (url.pathname.startsWith('/api/') && !tokenMatches(req.headers[TOKEN_HEADER])) {
        return sendJson(res, 403, {ok: false, error: '控制口令无效'});
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/state') {
        const conversation = String(url.searchParams.get('conversation') || '').trim();
        const etagParam = String(url.searchParams.get('etag') || '').trim();
        const stamp = now();
        const mode = readJson(statusFile)?.mode || null;
        try {
          const signature = executionFileSignature(files);
          if (etagParam && memo && memo.etag === etagParam && memo.signature === signature
            && memo.mode === mode && stamp - memo.at < EXECUTION_MEMO_TTL) {
            return sendJson(res, 200, {ok: true, unchanged: true, etag: etagParam, now: stamp, mode});
          }
          const state = await readExecutionState(database, {conversation, now: stamp});
          const etag = executionEtag({...state, mode});
          memo = {signature, etag, mode, at: stamp};
          if (etagParam && etagParam === etag) {
            return sendJson(res, 200, {ok: true, unchanged: true, etag, now: stamp, mode});
          }
          return sendJson(res, 200, {ok: true, etag, mode, ...state});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取执行过程失败：${error.message}`});
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/execution/sessions') {
        const project = String(url.searchParams.get('project') ?? '');
        const rawOffset = Number(url.searchParams.get('offset'));
        const rawLimit = Number(url.searchParams.get('limit'));
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
        try {
          const result = await readExecutionProjectSessions(database, {project, offset, limit});
          return sendJson(res, 200, {ok: true, ...result});
        } catch (error) {
          return sendJson(res, 500, {ok: false, error: `读取执行会话失败：${error.message}`});
        }
      }

      return sendText(res, 404, 'not found');
    } catch (error) {
      log(`execution request failed: ${error?.stack || error}`);
      if (!res.headersSent) sendJson(res, 500, {ok: false, error: String(error?.message || error)});
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      ownPort = server.address().port;
      const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${ownPort}/`;
      log(`execution view: ${url}`);
      resolve({server, port: ownPort, token, url, database});
    });
  });
}

function parsePort(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : NaN;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: node control/execution-server.js [--port 3590] [--open]\n  独立本机执行过程服务（只读 bridge.db）；默认 http://127.0.0.1:3590/；--open 自动打开浏览器');
    return;
  }
  const portAt = args.indexOf('--port');
  const rawPort = portAt >= 0 ? args[portAt + 1] : process.env.CURSOR_BRIDGE_EXECUTION_PORT;
  const parsed = parsePort(rawPort);
  let port = Number.isInteger(parsed) ? parsed : DEFAULT_PORT;
  if (Number.isNaN(parsed)) {
    console.error(`无效端口：${rawPort}（需为 1024–65535 的整数）`);
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(parsed)) {
    // No explicit --port/env: reuse the port saved from the console card.
    try {
      const homeDir = process.env.CURSOR_BRIDGE_HOME || os.homedir();
      const root = platform.current.paths(homeDir).config;
      const saved = Number(readBridgeSettings(root)?.executionPort);
      if (Number.isInteger(saved) && saved >= 1024 && saved <= 65535) port = saved;
    } catch { /* fall back to DEFAULT_PORT */ }
  }
  try {
    const {url} = await createExecutionServer({port, log: (line) => console.log(line)});
    console.log(`实时执行页已启动：${url}`);
    console.log('只读 bridge.db；仅监听本机回环；按 Ctrl+C 退出。');
    if (args.includes('--open')) {
      const opener = platform.current.openCommand(url);
      if (opener) execFile(opener.command, opener.args, {timeout: 10000}, () => {});
    }
  } catch (error) {
    const reason = String(error?.code || error?.message || error);
    if (reason === 'EADDRINUSE') console.error(`端口 ${port} 已被占用：请用 --port 指定其他端口，或关闭占用该端口的进程。`);
    else console.error(`启动失败：${reason}`);
    process.exitCode = 1;
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && entry === fileURLToPath(import.meta.url)) main();
