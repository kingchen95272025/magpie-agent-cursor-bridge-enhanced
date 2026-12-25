import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import path from 'node:path';
import tls from 'node:tls';
import {createIsolatedEnvironment} from '../../harness/env.mjs';
import {createMockGateway, errorReply, textReply} from '../../harness/mock-gateway.mjs';
import {httpRequest, modelHash, startRun} from '../../harness/connect-client.mjs';
import {
  prepareEngineData,
  resolveEngineBinary,
  startEngine,
  writeConnection
} from '../../harness/engine-runtime.mjs';

// Shared helpers for the real-engine nightly scenarios: isolated engine
// process with a mock gateway, run-report lookup and MITM proxy probes.

export const untestedCommon = [
  'Real Grok Build GUI and Remote SSH on real hosts remain Tier 2 release spot checks.',
  'Windows nightly is not run (PR CI still runs the unit suites on Windows).'
];

export function availableEngine() {
  return resolveEngineBinary();
}

/**
 * Starts an isolated real engine backed by a mock Magpie gateway.
 * Returns null when no engine binary is available.
 */
export async function createRealEngine({
  models = [{id: 'group/opus', name: 'Opus', context: 200000}],
  responses = [],
  env = {},
  prefix = 'cursor-bridge-nightly-'
} = {}) {
  const engineBin = availableEngine();
  if (!engineBin) return null;
  const isolated = createIsolatedEnvironment(null, {prefix});
  const gateway = await createMockGateway({models});
  for (const spec of responses) gateway.pushResponse(spec);
  const dataDir = isolated.data;
  fs.mkdirSync(dataDir, {recursive: true});
  const connection = {
    enabled: true,
    gateway: gateway.url,
    key: 'nightly-key',
    model: models[0].id,
    models: models.map((model) => ({
      id: model.id,
      name: model.name || model.id,
      context: model.context || 200000
    }))
  };
  const connectionFile = path.join(isolated.root, 'connection.json');
  writeConnection(connectionFile, connection);
  prepareEngineData({engineBin, dataDir, env: {...process.env, ...env}});
  const start = () =>
    startEngine({engineBin, connectionFile, dataDir, env});
  let engine = start();
  let ready;
  try {
    ready = await engine.ready;
  } catch (error) {
    await engine.stop().catch(() => {});
    await gateway.close();
    isolated.cleanup();
    throw error;
  }
  const hash = modelHash({
    gateway: connection.gateway,
    modelId: models[0].id,
    apiKey: connection.key
  });
  return {
    engineBin,
    isolated,
    gateway,
    dataDir,
    connectionFile,
    connection,
    get engine() {
      return engine;
    },
    get ready() {
      return ready;
    },
    modelHash: hash,
    async restart(signal = 'SIGTERM') {
      await engine.stop(signal);
      engine = start();
      ready = await engine.ready;
      return ready;
    },
    async cleanup() {
      await engine.stop().catch(() => {});
      await gateway.close().catch(() => {});
      isolated.cleanup();
    }
  };
}

export function sqliteJson(dbPath, statement) {
  const output = execFileSync('sqlite3', ['-json', dbPath, statement], {encoding: 'utf8'});
  const trimmed = output.trim();
  return trimmed ? JSON.parse(trimmed) : [];
}

/** Finds the engine's full run id (`<client id>:<generation>`) for a run. */
export function fullRunId(dbPath, clientRunId) {
  const rows = sqliteJson(
    dbPath,
    `SELECT run_id FROM runs WHERE run_id LIKE '${clientRunId}:%' ORDER BY created_at_ms DESC LIMIT 1`
  );
  return rows[0]?.run_id || null;
}

export async function runReport(backend, dbPath, clientRunId) {
  const runId = fullRunId(dbPath, clientRunId);
  if (!runId) return {runId: null, report: null, status: 404};
  const response = await httpRequest(
    new URL(`/__byok-api__/runs/${encodeURIComponent(runId)}`, backend).toString()
  );
  if (response.status !== 200) {
    return {runId, report: null, status: response.status, body: response.body};
  }
  const payload = JSON.parse(response.body);
  return {runId, report: payload.report, status: 200};
}

export function databaseIntegrity(dbPath) {
  const quick = sqliteJson(dbPath, 'PRAGMA quick_check').map((row) => Object.values(row)[0]);
  const foreignKeys = sqliteJson(dbPath, 'PRAGMA foreign_key_check');
  return {quick, foreignKeyViolations: foreignKeys};
}

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runText(real, {runId, conversationId, text, messageId, timeoutMs = 30000}) {
  const started = Date.now();
  const outcome = await startRun({
    backend: real.ready.backend,
    modelId: real.modelHash,
    conversationId,
    runId,
    messageId: messageId || `${runId}-user`,
    text,
    timeoutMs
  });
  outcome.durationMs = Date.now() - started;
  return outcome;
}

export {errorReply, textReply, httpRequest, startRun};

// ---- MITM proxy probes (C5: actual HTTP version negotiation) -------------

function connectTunnel(proxyUrl, host, port) {
  const proxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: {host: `${host}:${port}`}
    });
    request.on('connect', (response, socket) => {
      if (response.statusCode === 200) resolve(socket);
      else reject(new Error(`proxy CONNECT failed: HTTP ${response.statusCode}`));
    });
    request.on('error', reject);
    request.end();
  });
}

function tlsOver(socket, {ca, host, alpn}) {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({socket, servername: host, ca, ALPNProtocols: alpn}, () => resolve(secure));
    secure.on('error', reject);
  });
}

/**
 * Sends a unary POST through the engine's MITM proxy to a Cursor host path.
 * `protocol: 'h2'` negotiates ALPN h2 and speaks HTTP/2 frames; `'h1'` forces
 * HTTP/1.1. Used to assert the actual negotiated HTTP versions (C5).
 */
export async function proxyProbe({proxyUrl, ca, host = 'api2.cursor.sh', probePath, protocol = 'h2', body = Buffer.alloc(0)}) {
  const socket = await connectTunnel(proxyUrl, host, 443);
  const alpn = protocol === 'h2' ? ['h2'] : ['http/1.1'];
  const secure = await tlsOver(socket, {ca, host, alpn});
  if (protocol === 'h2') {
    return new Promise((resolve, reject) => {
      const client = http2.connect(`https://${host}`, {createConnection: () => secure});
      client.on('error', reject);
      const request = client.request({
        ':method': 'POST',
        ':path': probePath,
        'content-type': 'application/proto',
        'content-length': body.length
      });
      let status = null;
      let bytes = 0;
      request.on('response', (headers) => {
        status = headers[':status'];
      });
      request.on('data', (chunk) => {
        bytes += chunk.length;
      });
      request.on('end', () => {
        client.close();
        resolve({status, bytes, alpn: secure.alpnProtocol, protocol: 'h2'});
      });
      request.on('error', reject);
      request.end(body);
    });
  }
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        createConnection: () => secure,
        host,
        path: probePath,
        method: 'POST',
        headers: {
          host,
          'content-type': 'application/proto',
          'content-length': body.length
        }
      },
      (response) => {
        let bytes = 0;
        response.on('data', (chunk) => {
          bytes += chunk.length;
        });
        response.on('end', () => {
          resolve({status: response.statusCode, bytes, alpn: secure.alpnProtocol, protocol: response.httpVersion});
        });
      }
    );
    request.on('error', reject);
    request.end(body);
  });
}

export function engineCa(real) {
  return fs.readFileSync(path.join(real.dataDir, 'ca/ca.crt'), 'utf8');
}
