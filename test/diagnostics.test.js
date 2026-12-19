import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {tailFile, redact, classify, extractAssociations} from '../control/diagnostics.js';

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-diagnostics-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
};

test('tailFile returns the last lines and reports truncation', (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'engine.log');
  fs.writeFileSync(file, Array.from({length: 10}, (_, index) => `line-${index}`).join('\n') + '\n');
  const tail = tailFile(file, {lines: 3});
  assert.equal(tail.exists, true);
  assert.equal(tail.truncated, true);
  assert.equal(tail.lines, 3);
  assert.deepEqual(tail.text.split('\n'), ['line-7', 'line-8', 'line-9']);
  const missing = tailFile(path.join(dir, 'missing.log'));
  assert.equal(missing.exists, false);
  assert.equal(missing.text, '');
});

test('redact hides bearer tokens, api keys and JSON secrets', () => {
  const text = [
    'Authorization: Bearer abcdefghijklmnop',
    '{"key":"fake-secret","model":"m"}',
    'api_key=fake-secret'
  ].join('\n');
  const out = redact(text);
  assert.doesNotMatch(out, /abcdefghijklmnop|fake-secret/);
  assert.match(out, /Authorization: Bearer \[redacted\]/);
  assert.match(out, /"key":"\[redacted\]"/);
  assert.match(out, /"model":"m"/);
  assert.match(out, /api_key=\[redacted\]/);
});

test('redact hides prefixed and quoted secret keys', () => {
  const text = [
    '{"x-api-key":"api-value-1"}',
    '{"gateway_key":"{{SECRET_mbtvpl66}}"}',
    '{"x-auth-token":"auth-value-3"}',
    '{"access_token":"access-value-4"}',
    '{"apiKey":"camel-value-5"}',
    '{"client-secret":"secret-value-6"}',
    '{"password":"password-value-7"}',
    '{"x-api-key" : "spaced-value-8"}',
    'x-api-key=equal-value-9',
    'x-api-key: "{{SECRET_wjilpw7n}}"',
    'gateway_key: colon-value-10',
    'x-auth-token=token-value-11',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    '{"authorization":"Basic {{SECRET_kfzxm2df}}"}'
  ].join('\n');
  const out = redact(text);
  for (const secret of [
    'api-value-1', '{{SECRET_mbtvpl66}}', 'auth-value-3', 'access-value-4',
    'camel-value-5', 'secret-value-6', 'password-value-7', 'spaced-value-8',
    'equal-value-9', '{{SECRET_wjilpw7n}}', 'token-value-11', 'dXNlcjpwYXNzd29yZA==',
    '{{SECRET_kfzxm2df}}'
  ]) {
    assert.ok(!out.includes(secret), `${secret} must be redacted`);
  }
  assert.match(out, /"x-api-key":"\[redacted\]"/);
  assert.match(out, /"gateway_key":"\[redacted\]"/);
  assert.match(out, /"x-auth-token":"\[redacted\]"/);
  assert.match(out, /"access_token":"\[redacted\]"/);
  assert.match(out, /"apiKey":"\[redacted\]"/);
  assert.match(out, /"client-secret":"\[redacted\]"/);
  assert.match(out, /"x-api-key" : "\[redacted\]"/);
  assert.match(out, /x-api-key=\[redacted\]/);
  assert.match(out, /gateway_key=\[redacted\]/);
  assert.match(out, /x-auth-token=\[redacted\]/);
  assert.match(out, /Authorization: Basic \[redacted\]/);
});

test('redact follows URL query strings behind a non-secret key', () => {
  const secret = '{{SECRET_qzv8mw4p}}';
  const text = [
    `GET https://gateway/v1/chat?api_key=${secret}`,
    `https://h/v1?token=${secret}`,
    `path=/v1?token=${secret}`,
    `{"endpoint":"https://h/v1?x-auth-token=${secret}"}`,
    `https://h/v1?gateway_key=${secret}`
  ].join('\n');
  const out = redact(text);
  assert.ok(!out.includes(secret), 'the query value must be redacted');
  assert.match(out, /api_key=\[redacted\]/);
  assert.match(out, /\?token=\[redacted\]/);
  assert.match(out, /x-auth-token=\[redacted\]/);
  assert.match(out, /gateway_key=\[redacted\]/);
  // The surrounding URL and JSON shape stay readable.
  assert.match(out, /GET https:\/\/gateway\/v1\/chat\?/);
  assert.match(out, /"endpoint":"https:\/\/h\/v1\?/);
});

test('redact matches concatenated access-token spellings', () => {
  const secret = '{{SECRET_acct0ken}}';
  const out = redact([`accesstoken=${secret}`, `{"accesstoken":"${secret}"}`, `ACCESSTOKEN=${secret}`].join('\n'));
  assert.ok(!out.includes(secret));
  assert.match(out, /accesstoken=\[redacted\]/);
  assert.match(out, /"accesstoken":"\[redacted\]"/);
});

test('redact leaves non-secret names that merely contain a secret segment', () => {
  assert.equal(redact('api: v2'), 'api: v2');
  assert.equal(redact('{"apiBaseUrl":"https://h/v1"}'), '{"apiBaseUrl":"https://h/v1"}');
  assert.equal(redact('{"token_count":"12"}'), '{"token_count":"12"}');
});

test('redact leaves ordinary words that contain key or token intact', () => {
  const text = '{"monkey":"banana","hockey":"puck","keyboard":"qwerty","tokenizer":"words"}';
  assert.equal(redact(text), text);
  assert.equal(redact('monkey=banana hockey: puck'), 'monkey=banana hockey: puck');
});

test('redact keeps the existing bearer and sk- rules', () => {
  const out = redact([
    'Authorization: Bearer abcdefghijklmnop',
    'Bearer abc.DEF-123456',
    'sk-live-abcdef123456'
  ].join('\n'));
  assert.match(out, /Authorization: Bearer \[redacted\]/);
  assert.match(out, /Bearer \[redacted\]/);
  assert.match(out, /sk-\[redacted\]/);
  assert.doesNotMatch(out, /abcdefghijklmnop|abc\.DEF-123456|sk-live-abcdef123456/);
});

test('classify maps known failures to actionable hints', () => {
  const hints = classify('bridge requires an already trusted CA\nEADDRINUSE\nBidiAppend contains no AgentClientMessage');
  assert.deepEqual(hints.map((hint) => hint.id), ['certificate', 'port', 'protocol']);
  assert.match(hints[0].hint, /setup/);
  assert.deepEqual(classify('all good'), []);
});

test('classify recognises a route wait timeout from the engine log', () => {
  const hints = classify('WARN no append registered a route before the wait timeout; ending RunSSE with not_found request_id="req-1" timeout_ms=20000');
  assert.deepEqual(hints.map((hint) => hint.id), ['route-timeout']);
  assert.match(hints[0].hint, /20 秒/);
});

test('extractAssociations summarises engine request, conversation and tool-call ids', () => {
  const log = [
    '2026-12-19T03:37:44.946740Z  INFO cursor_server::api::cursor::handlers: bidi append received request_id=4d25a379-137a-44e1-ba08-0478a48a3f4b conversation_id=74719174-27f0-41ab-a5f0-108d3bda6c02 action=user_message',
    '2026-12-19T03:37:44.950000Z  INFO cursor_server::api::cursor::handlers: routing Cursor Run to BYOK provider request_id=4d25a379-137a-44e1-ba08-0478a48a3f4b model_id=cf89d39b98c199df',
    '2026-12-19T03:37:45.000000Z  INFO run{run_id=4d25a379-137a-44e1-ba08-0478a48a3f4b:320ebe36 conversation_id=74719174-27f0-41ab-a5f0-108d3bda6c02}: cursor_server::run::tool_round: tool result committed call_id="call_00_abc123"',
    '2026-12-19T03:37:52.253915Z  INFO run{run_id=4d25a379-137a-44e1-ba08-0478a48a3f4b:320ebe36 conversation_id=74719174-27f0-41ab-a5f0-108d3bda6c02}: cursor_server::run::engine: Run ended outcome=Completed usage=Some(Usage { input_tokens: Some(1) })',
    '2026-12-19T03:37:53.000000Z  INFO cursor_server::api::cursor::handlers: routing Cursor Run to Cursor upstream request_id=4d25a379-137a-44e1-ba08-0478a48a3f4b model_id=official-hash',
    '2026-12-19T03:42:00.000000Z  WARN cursor_server::api::cursor::handlers: no append registered a route before the wait timeout; ending RunSSE with not_found request_id=deadbeef-0000-4000-8000-000000000001 timeout_ms=20000'
  ].join('\n');
  const result = extractAssociations(log);
  assert.equal(result.requests.length, 2);
  const first = result.requests.find((entry) => entry.requestId === '4d25a379-137a-44e1-ba08-0478a48a3f4b');
  assert.equal(first.conversationId, '74719174-27f0-41ab-a5f0-108d3bda6c02');
  assert.equal(first.modelId, 'official-hash');
  assert.equal(first.route, 'cursor_official');
  assert.deepEqual(first.actions, ['user_message']);
  assert.deepEqual(first.toolCallIds, ['call_00_abc123']);
  assert.equal(first.outcome, 'Completed');
  assert.equal(first.routeTimeouts, 0);
  const second = result.requests.find((entry) => entry.requestId === 'deadbeef-0000-4000-8000-000000000001');
  assert.equal(second.conversationId, null);
  assert.equal(second.routeTimeouts, 1);
  assert.equal(second.outcome, null);
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.toolCalls[0], {
    toolCallId: 'call_00_abc123',
    requestId: '4d25a379-137a-44e1-ba08-0478a48a3f4b',
    conversationId: '74719174-27f0-41ab-a5f0-108d3bda6c02',
    agentId: null,
    lastSeen: '2026-12-19T03:37:45.000000Z'
  });
  // The summary only carries identifiers and outcomes, never message content.
  assert.doesNotMatch(JSON.stringify(result), /Usage|input_tokens/);
});
