import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  connectEnvelope,
  decodeServerMessage,
  encodeBidiAppendRequest,
  encodeClientCancelMessage,
  encodeClientRunMessage,
  encodeKvSetBlobAck,
  modelHash,
  parseFields
} from './harness/connect-client.mjs';
import {
  createMockGateway,
  errorReply,
  heartbeatThenTextReply,
  midStreamDisconnectReply,
  textReply,
  usageOnlyReply
} from './harness/mock-gateway.mjs';
import {createReport} from './nightly/report.mjs';
import {prepareEngineData, resolveEngineBinary} from './harness/engine-runtime.mjs';
import {compareMetrics, summarize} from './nightly/baseline.mjs';
import {createRoundScript} from './nightly/disk-load.mjs';

test('connect client encodes a text run, cancel and KV ack fields', () => {
  const message = encodeClientRunMessage({
    conversationId: 'conv-1',
    runId: 'run-1',
    messageId: 'msg-1',
    text: 'hello',
    modelId: 'hash-1'
  });
  const top = parseFields(message);
  assert.equal(top.length, 1);
  assert.equal(top[0].field, 1);
  assert.equal(top[0].wire, 2);
  const run = Object.fromEntries(parseFields(top[0].value).map((entry) => [entry.field, entry.value]));
  assert.equal(run[5].toString(), 'conv-1');
  assert.equal(run[25].toString(), 'run-1');
  assert.equal(parseFields(run[9])[0].value.toString(), 'hash-1');
  const action = Object.fromEntries(parseFields(run[2]).map((entry) => [entry.field, entry.value]));
  const userAction = Object.fromEntries(parseFields(action[1]).map((entry) => [entry.field, entry.value]));
  const user = Object.fromEntries(parseFields(userAction[1]).map((entry) => [entry.field, entry.value]));
  assert.equal(user[1].toString(), 'hello');
  assert.equal(user[2].toString(), 'msg-1');
  assert.equal(Number(user[4]), 1);

  const cancel = parseFields(encodeClientCancelMessage());
  assert.equal(cancel[0].field, 4);
  assert.equal(parseFields(cancel[0].value)[0].field, 3);

  const ack = parseFields(encodeKvSetBlobAck(7));
  assert.equal(ack[0].field, 3);
  const kv = Object.fromEntries(parseFields(ack[0].value).map((entry) => [entry.field, entry.value]));
  assert.equal(Number(kv[1]), 7);
  assert.equal(kv[3].length, 0);

  const append = Object.fromEntries(
    parseFields(
      encodeBidiAppendRequest({requestId: 'run-1', appendSeqno: 3, dataBinary: message})
    ).map((entry) => [entry.field, entry.value])
  );
  assert.equal(parseFields(append[2])[0].value.toString(), 'run-1');
  assert.equal(Number(append[3]), 3);
  assert.deepEqual(append[4], message);

  const envelope = connectEnvelope(Buffer.from('abc'), 2);
  assert.equal(envelope[0], 2);
  assert.equal(envelope.readUInt32BE(1), 3);
  assert.equal(envelope.subarray(5).toString(), 'abc');
});

test('connect client decodes server interaction, KV and control messages', () => {
  // AgentServerMessage{interaction_update{text_delta{text: "hi"}}}
  assert.deepEqual(
    decodeServerMessage(Buffer.from([0x0a, 0x06, 0x0a, 0x04, 0x0a, 0x02, 0x68, 0x69])),
    {type: 'text', text: 'hi'}
  );
  // AgentServerMessage{interaction_update{turn_ended{}}}
  assert.deepEqual(decodeServerMessage(Buffer.from([0x0a, 0x02, 0x72, 0x00])), {type: 'turn_ended'});
  // AgentServerMessage{kv_server_message{id: 7, set_blob_args{}}}
  assert.deepEqual(decodeServerMessage(Buffer.from([0x22, 0x04, 0x08, 0x07, 0x1a, 0x00])), {
    type: 'kv',
    id: 7,
    kind: 'set'
  });
  assert.deepEqual(decodeServerMessage(Buffer.from([0x12, 0x00])), {type: 'exec'});
  assert.deepEqual(decodeServerMessage(Buffer.from([0x1a, 0x00])), {type: 'checkpoint'});
});

test('model hash matches the engine request URL and endpoint formula', () => {
  const expected = crypto
    .createHash('sha256')
    .update('http://127.0.0.1:41234/v1/responses\np/b\ntest-only\n/v1/responses')
    .digest('hex')
    .slice(0, 16);
  assert.equal(
    modelHash({gateway: 'http://127.0.0.1:41234/v1', modelId: 'p/b', apiKey: 'test-only'}),
    expected
  );
  const rootExpected = crypto
    .createHash('sha256')
    .update('http://127.0.0.1:41234/v1/responses\np/b\nkey\n/v1/responses')
    .digest('hex')
    .slice(0, 16);
  assert.equal(
    modelHash({gateway: 'http://127.0.0.1:41234', modelId: 'p/b', apiKey: 'key'}),
    rootExpected
  );
  assert.match(expected, /^[0-9a-f]{16}$/);
});

test('mock gateway streams scripted Responses events and injections', async () => {
  const gateway = await createMockGateway({models: ['group/opus']});
  try {
    gateway.pushResponse(textReply('hello', {delayMs: 20}));
    gateway.pushResponse(errorReply(429, 'rate limited'));
    gateway.pushResponse(usageOnlyReply());
    gateway.pushResponse(heartbeatThenTextReply('after-heartbeat', {heartbeatMs: 50, gapMs: 25}));
    gateway.pushResponse(midStreamDisconnectReply('partial ', {afterMs: 10}));
    const call = (body = {model: 'group/opus', stream: true}) =>
      fetch(`${gateway.url}/responses`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify(body)
      });

    const normal = await call();
    assert.equal(normal.status, 200);
    const normalBody = await normal.text();
    assert.match(normalBody, /"type":"response\.output_text\.delta"/);
    assert.match(normalBody, /data: \[DONE\]/);

    const rate = await call();
    assert.equal(rate.status, 429);
    assert.match(await rate.text(), /rate limited/);

    const usageOnly = await call();
    const usageBody = await usageOnly.text();
    assert.match(usageBody, /"type":"response\.completed"/);
    assert.doesNotMatch(usageBody, /output_text\.delta/);

    const heartbeat = await call();
    const heartbeatBody = await heartbeat.text();
    assert.match(heartbeatBody, /^: keep-alive/);
    assert.match(heartbeatBody, /"delta":"after-heartbeat"/);

    await assert.rejects(async () => {
      const disconnected = await call();
      await disconnected.text();
    });

    assert.equal(gateway.responseHits(), 5);
    const recorded = gateway.responses();
    assert.equal(recorded.length, 5);
    assert.equal(recorded[0].body.model, 'group/opus');
    assert.equal(recorded[0].url, '/v1/responses');
  } finally {
    await gateway.close();
  }
});

test('nightly report redacts secrets and writes json plus markdown', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-nightly-report-'));
  try {
    const report = createReport({meta: {pluginVersion: '0.3.32', engineVersion: '0.2.67'}});
    report.add({
      id: 'pass-case',
      title: 'Passing scenario',
      status: 'pass',
      durationMs: 12,
      samples: [{authorization: 'Bearer abcdef123456'}],
      untested: ['Windows nightly is not run']
    });
    report.add({
      id: 'fail-case',
      title: 'Failing scenario',
      status: 'fail',
      durationMs: 5,
      error: 'gateway_key=supersecretvalue failed',
      reproduction: 'node test/nightly/run-all.mjs --only=fail-case'
    });
    report.add({id: 'skip-case', title: 'Skipped scenario', status: 'skipped', error: 'no engine'});
    const written = report.write({outDir, summaryFile: ''});
    const json = JSON.parse(fs.readFileSync(written.jsonPath, 'utf8'));
    assert.deepEqual(json.summary, {total: 3, passed: 1, failed: 1, skipped: 1});
    assert.equal(json.scenarios[0].samples[0].authorization, 'Bearer [redacted]');
    assert.match(json.scenarios[1].error, /gateway_key=\[redacted\]/);
    assert.equal(json.untested.length, 1);
    const markdown = fs.readFileSync(written.mdPath, 'utf8');
    assert.match(markdown, /# Bridge nightly report/);
    assert.match(markdown, /\| pass-case \| Passing scenario \| pass \| 12 ms \| 1 \|/);
    assert.match(markdown, /## Failures/);
    assert.match(markdown, /Reproduction: `node test\/nightly\/run-all\.mjs --only=fail-case`/);
    assert.match(markdown, /## Skipped/);
    assert.match(markdown, /## Untested \/ limitations/);
  } finally {
    fs.rmSync(outDir, {recursive: true, force: true, maxRetries: 6, retryDelay: 50});
  }
});

test('prepareEngineData copies a seeded CA from the nightly environment', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-engine-ca-'));
  const previous = process.env.CURSOR_BRIDGE_NIGHTLY_CA_DIR;
  try {
    const seeded = path.join(directory, 'seeded');
    fs.mkdirSync(path.join(seeded, 'ca'), {recursive: true});
    fs.writeFileSync(path.join(seeded, 'ca', 'ca.crt'), 'SEEDED-CERT');
    fs.writeFileSync(path.join(seeded, 'ca', 'ca.key'), 'SEEDED-KEY');
    process.env.CURSOR_BRIDGE_NIGHTLY_CA_DIR = seeded;
    const dataDir = path.join(directory, 'data');
    prepareEngineData({engineBin: '/nonexistent-engine', dataDir});
    assert.equal(fs.readFileSync(path.join(dataDir, 'ca', 'ca.crt'), 'utf8'), 'SEEDED-CERT');
    assert.equal(fs.readFileSync(path.join(dataDir, 'ca', 'ca.key'), 'utf8'), 'SEEDED-KEY');
  } finally {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_NIGHTLY_CA_DIR;
    else process.env.CURSOR_BRIDGE_NIGHTLY_CA_DIR = previous;
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('engine binary resolution prefers an explicit environment override', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-engine-bin-'));
  try {
    const binary = path.join(directory, 'engine');
    fs.writeFileSync(binary, '#!/bin/sh\n');
    assert.equal(resolveEngineBinary({env: {CURSOR_BRIDGE_ENGINE_BIN: binary}}), binary);
    const fallback = resolveEngineBinary({env: {CURSOR_BRIDGE_ENGINE_BIN: path.join(directory, 'missing')}});
    assert.ok(fallback === null || typeof fallback === 'string');
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('baseline helpers summarize percentiles and compare flat metrics', () => {
  const stats = summarize([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(stats.samples, 10);
  assert.equal(stats.p50, 50);
  assert.equal(stats.p95, 100);
  assert.equal(stats.max, 100);
  assert.equal(stats.avg, 55);
  assert.deepEqual(summarize([]), {samples: 0, p50: null, p95: null, max: null, avg: null});
  const comparison = compareMetrics(
    {d4: {ttfr: {p50: 120, p95: 150}}},
    {metrics: {d4: {ttfr: {p50: 100, p95: 150}}}}
  );
  assert.equal(comparison.available, true);
  assert.deepEqual(comparison.changes, [
    {metric: 'd4.ttfr.p50', baseline: 100, current: 120, changePercent: 20}
  ]);
  assert.equal(compareMetrics({d4: {ttfr: {p50: 120}}}, null).available, false);
});

test('fixed disk load script covers small, large, restart and compaction turns', () => {
  const script = createRoundScript(3);
  assert.equal(script.length, 8);
  const kinds = script.map((step) => step.kind);
  assert.ok(kinds.includes('large'));
  assert.ok(kinds.includes('anchor'));
  assert.ok(kinds.includes('compaction'));
  assert.ok(script.some((step) => step.restart));
  assert.equal(new Set(script.map((step) => step.name)).size, script.length);
});

test('exploration action pool extends the file-level pool with process actions', async () => {
  const {explorationActions} = await import('./harness/explore-actions.mjs');
  const names = explorationActions().map((action) => action.name);
  for (const expected of [
    'set-settings',
    'read-settings',
    'record-timeline',
    'write-connection',
    'clear-connection',
    'bridge-settings-write',
    'bridge-settings-partial',
    'bridge-settings-invalid',
    'timeline-roundtrip',
    'connection-partial',
    'proxy-journal-corrupt',
    'readonly-root-roundtrip',
    'start-supervisor',
    'stop-supervisor',
    'kill-supervisor',
    'start-control',
    'stop-control',
    'control-settings-roundtrip',
    'control-diagnostics-export',
    'cleanup-preview',
    'retention-prune',
    'start-execution',
    'stop-execution'
  ]) {
    assert.ok(names.includes(expected), `missing action ${expected}`);
  }
  assert.equal(new Set(names).size, names.length, 'action names must be unique for replay');
});
