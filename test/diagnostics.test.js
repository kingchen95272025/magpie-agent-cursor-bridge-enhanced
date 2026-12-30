import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {tailFile, redact, classify, extractAssociations, diagnoseInjection} from '../control/diagnostics.js';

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

test('classify recognises a database migrated by a newer engine', () => {
  const hints = classify('ERROR database migration stage failed error=migration 12 was previously applied but is missing in the resolved migrations\nError: Migration(VersionMissing(12))');
  assert.ok(hints.some((hint) => hint.id === 'engine-schema-newer'));
  assert.match(hints.find((hint) => hint.id === 'engine-schema-newer').hint, /升级到最新版插件/);
});

test('classify recognises a route wait timeout from the engine log', () => {
  const hints = classify('WARN no append registered a route before the wait timeout; ending RunSSE with not_found request_id="req-1" timeout_ms=20000');
  assert.deepEqual(hints.map((hint) => hint.id), ['route-timeout']);
  assert.match(hints[0].hint, /20 秒/);
});

test('classify points a stale selected model to the Magpie model picker', () => {
  const hints = classify('WARN selected model missing from catalogue: group/opus; reselect the model in Magpie → Agents (other models and official models remain available)');
  assert.deepEqual(hints.map((hint) => hint.id), ['model-selection']);
  assert.match(hints[0].label, /选中模型/);
  assert.match(hints[0].hint, /Magpie → Agents 重新选择/);
  assert.match(hints[0].hint, /其他模型与官方模型仍可用/);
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

test('extractAssociations tracks HTTP/2 RunRequest actions, model contexts and cancel routing', () => {
  const log = [
    '2026-12-20T12:00:00.000000Z  INFO cursor_server::local_app::agent_stream: agent run stream message received request_id=req-b message_type="run_request" action="inject_context" conversation_id="conv-1" injection_id="inj-1" expected_run_id="old-run" user_message_id="msg-1" request_run_id="old-run" pending_tool_calls=1 turns=2 root_messages=6',
    '2026-12-20T12:00:00.010000Z  INFO cursor_server::cursor::compile::run: classified Cursor RunRequest action conversation_id=conv-1 request_id=req-b action="inject_context" starts_turn=true compacting=false background_completion=false pending_tool_calls=1 resume_with_pending_tools=false',
    '2026-12-20T12:00:00.020000Z  INFO run{run_id=req-b:12345678 conversation_id=conv-1}: cursor_server::run::engine: model context prepared provider_call_index=1 checkpoint_id=2 messages=4 user_messages=2 assistant_messages=1 tool_messages=1 tail_message_ids=["runtime:inject-context:inj-1", "request-context:inject-context:inj-1"] trailing_user_message=true continue_tail=false',
    '2026-12-20T12:00:00.030000Z  INFO cursor_server::cursor::conversation::runtime: cancel action received request_id="req-b" origin_request_id="" conversation_id="conv-1" conversation_source="request_alias"',
    '2026-12-20T12:00:00.031000Z  INFO cursor_server::cursor::conversation::runtime: forwarding conversation action to active run transport request_id="req-b" active_request_id="req-a" conversation_id=conv-1',
    '2026-12-20T12:00:00.032000Z  INFO cursor_server::cursor::conversation::runtime: cancel action received request_id="req-a" origin_request_id="req-b" conversation_id="conv-1" conversation_source="transport"',
    '2026-12-20T12:00:00.033000Z  INFO cursor_server::cursor::conversation::runtime: cancelling active run on cancel action request_id="req-a" origin_request_id="req-b" conversation_id="conv-1" run_id=req-a:abcdef01',
    '2026-12-20T12:00:00.034000Z  INFO run{run_id=req-a:abcdef01 conversation_id=conv-1}: cursor_server::run::engine: Run ended outcome=Cancelled usage=None',
    '2026-12-20T12:00:00.040000Z  WARN cursor_server::cursor::conversation::runtime: cancel action dropped: no conversation binding request_id="mystery" origin_request_id=""'
  ].join('\n');
  const result = extractAssociations(log);
  const b = result.requests.find((r) => r.requestId === 'req-b');
  assert.deepEqual(b.actions, ['inject_context']);
  assert.equal(b.pendingToolCalls, 1);
  assert.equal(b.resumedPendingTools, false);
  assert.deepEqual(b.injectionIds, ['inj-1']);
  assert.equal(b.modelContexts, 1);
  assert.equal(b.trailingUserMessage, true);
  assert.equal(b.continueTail, false);
  assert.equal(b.cancelReceived, 1);
  assert.equal(b.cancelForwardedTo, 'req-a');
  const a = result.requests.find((r) => r.requestId === 'req-a');
  assert.equal(a.cancelApplied, true);
  assert.equal(a.outcome, 'Cancelled');
  const mystery = result.requests.find((r) => r.requestId === 'mystery');
  assert.equal(mystery.cancelDropped, true);
  const hints = classify('WARN cancel action dropped: no conversation binding request_id="mystery"\nunsupported Cursor RunRequest action: ShellCommandAction');
  assert.deepEqual(hints.map((hint) => hint.id), ['cancel-unbound', 'unsupported-action']);
});

test('extractAssociations tracks interrupted tool resolutions and pending-round settlement', () => {
  const log = [
    '2026-12-21T01:00:00.000000Z  INFO cursor_server::local_app::agent_stream: agent run stream message received request_id="req-stop" message_type="run_request" action="cancel" conversation_id="conv-1" injection_id="" expected_run_id="" user_message_id="" interrupted_resolutions=1 resolution_tool_call_ids="call-1" pending_tool_calls=1 turns=3 root_messages=8',
    '2026-12-21T01:00:00.010000Z  INFO cursor_server::cursor::conversation::runtime: cancel action received request_id="req-stop" origin_request_id="" conversation_id="conv-1" conversation_source="request_alias" interrupted_resolutions=1 resolution_tool_call_ids="call-1"',
    '2026-12-21T01:00:00.020000Z  INFO run{run_id=req-stop:11111111 conversation_id=conv-1}: cursor_server::run::tool_round: pending tool call settled as interrupted round_id="req-stop:11111111:round:0" call_id="call-1" resolved_by_client=true settled=true',
    '2026-12-21T01:00:00.030000Z  INFO cursor_server::cursor::compile::run: skipping replay of pending tool round; settling as interrupted conversation_id=conv-1 request_id=req-resume calls=1 tool_call_ids="call-1" stored_records=1 unsafe_tools="Shell" using_store_head=true',
    '2026-12-21T01:00:00.040000Z  INFO run{run_id=req-resume:22222222 conversation_id=conv-1}: cursor_server::run::tool_round: tool round still waiting for client tool results round_id="req-resume:22222222:round:resume" elapsed_ms=30000 remaining=1 completed=0 pending_call_ids="call-1"',
    '2026-12-21T01:00:00.050000Z  WARN run{run_id=req-resume:22222222 conversation_id=conv-1}: cursor_server::run::tool_round: resumed tool round timed out waiting for client results; settling as interrupted round_id="req-resume:22222222:round:resume" timeout_ms=120000 remaining=1 completed=0 tool_call_ids="call-1"',
    '2026-12-21T01:00:00.060000Z  INFO cursor_server::cursor::conversation::runtime: retargeting context injection to active conversation run request_id="req-follow" injection_id="inj-9" from_expected_run_id="old-run" to_active_run_id="req-active"',
    '2026-12-21T01:00:00.070000Z  WARN cursor_server::cursor::conversation::runtime: user message action dropped: no active run or conversation template can consume it request_id="req-orphan" origin_request_id="" conversation_id="" user_message_id="msg-x" allow_start=true',
    '2026-12-21T01:00:00.080000Z  INFO cursor_server::cursor::conversation::runtime: starting new generation for queued context injection request_id="req-follow" origin_request_id="" conversation_id="conv-1" injection_id="inj-9"'
  ].join('\n');
  const result = extractAssociations(log);
  const stop = result.requests.find((r) => r.requestId === 'req-stop');
  assert.equal(stop.interruptedResolutions, 1);
  assert.deepEqual(stop.resolutionToolCallIds, ['call-1']);
  assert.equal(stop.pendingSettled, 1);
  assert.equal(stop.clientResolvedTools, 1);
  const resume = result.requests.find((r) => r.requestId === 'req-resume');
  assert.equal(resume.replaySkipped, true);
  assert.equal(resume.usingStoreHead, true);
  assert.equal(resume.toolWaitLogs, 1);
  assert.equal(resume.resumeTimedOut, true);
  const follow = result.requests.find((r) => r.requestId === 'req-follow');
  assert.equal(follow.injectionsRetargeted, 1);
  assert.equal(follow.newGenerations, 1);
  assert.deepEqual(follow.injectionIds, ['inj-9']);
  const orphan = result.requests.find((r) => r.requestId === 'req-orphan');
  assert.equal(orphan.userMessagesDropped, 1);
  const hints = classify([
    'WARN context injection rejected request_id="req-x" injection_id="inj-1"',
    'WARN user message action dropped: no active run or conversation template can consume it',
    'INFO skipping replay of pending tool round; settling as interrupted',
    'INFO tool round still waiting for client tool results elapsed_ms=30000'
  ].join('\n'));
  assert.deepEqual(hints.map((hint) => hint.id), ['injection-rejected', 'user-message-dropped', 'resume-settled', 'tool-wait']);
});

test('extractAssociations tracks generation invalidation and consumed stale completions', () => {
  const log = [
    '2026-12-21T10:00:00.000000Z  INFO cursor_server::local_app::agent_stream: agent run stream opened request_id=gate-b conversation_hint="" has_parent_request_id=false has_parent_tool_call_id=false has_root_parent_request_id=false',
    '2026-12-21T10:00:00.001000Z  INFO cursor_server::cursor::conversation::registry: generation invalidated for background completions run_id=req-a:abcdef01 reason=cancel_action conversation_id=gate-conv request_id=req-a',
    '2026-12-21T10:00:00.002000Z  INFO cursor_server::cursor::conversation::registry: background completion item verdict request_id=gate-b conversation_id=gate-conv tool_call_id=call-1 reason=1 verdict=stale origin_conversation_id=gate-conv origin_run_id=req-a:abcdef01 origin_run_status=cancelled origin_cursor_request_id=req-a origin_created_at_ms=100',
    '2026-12-21T10:00:00.003000Z  INFO cursor_server::cursor::conversation::registry: background completion evaluated request_id=gate-b conversation_id=gate-conv batch_size=1 valid=0 stale=1 duplicate=0 unknown_origin=0 progress_only=0 executable=false',
    '2026-12-21T10:00:00.004000Z  INFO cursor_server::cursor::conversation::runtime: background completion consumed without execution request_id=gate-b conversation_id=gate-conv stale=1 duplicate=0 progress_only=0 unknown_origin=0',
    '2026-12-21T10:00:00.005000Z  INFO cursor_server::local_app::agent_stream: agent run stream closed request_id=gate-b reason=end_stream frames=1'
  ].join('\n');
  const result = extractAssociations(log);
  const stale = result.requests.find((entry) => entry.requestId === 'gate-b');
  assert.equal(stale.completionVerdicts, 1);
  assert.equal(stale.completionsEvaluated, 1);
  assert.equal(stale.staleCompletionsConsumed, 1);
  assert.equal(stale.streamsOpened, 1);
  assert.equal(stale.streamsClosed, 1);
  const origin = result.requests.find((entry) => entry.requestId === 'req-a');
  assert.equal(origin.generationsInvalidated, 1);
  const hints = classify('INFO background completion consumed without execution request_id=gate-b');
  assert.deepEqual(hints.map((hint) => hint.id), ['stale-completion']);
  // Duplicate completions end the stream the same way (empty turnEnded), so the
  // same hint applies to the duplicate-only log line from issue #45.
  const duplicateHints = classify('INFO background completion consumed; finishing stream without execution request_id=gate-c conversation_id="gate-conv" only_duplicate=true');
  assert.deepEqual(duplicateHints.map((hint) => hint.id), ['stale-completion']);
});

test('classify recognises a slow or unavailable official model catalogue', () => {
  for (const line of [
    'WARN Cursor catalog upstream timed out',
    'WARN Cursor catalog upstream unavailable',
    'WARN Cursor catalog merge failed'
  ]) {
    assert.ok(classify(line).some((hint) => hint.id === 'catalog-upstream'), line);
  }
});

test('diagnoseInjection reports stale proxy, env, launcher and journal leftovers only when disconnected', () => {
  const none = diagnoseInjection({connected: true, cursorProxy: 'http://127.0.0.1:58160', journalExists: true, agentEnvExists: true, launchEntryInstalled: true});
  assert.deepEqual(none, []);
  const stale = diagnoseInjection({
    connected: false,
    cursorProxy: 'http://127.0.0.1:58160',
    journalExists: true,
    agentEnvExists: true,
    launchEntryInstalled: true
  });
  assert.deepEqual(stale.map((hint) => hint.id), [
    'stale-cursor-proxy', 'stale-agent-env', 'stale-windows-launch', 'pending-proxy-journal'
  ]);
  // A remote proxy address or an empty settings value is not a bridge leftover.
  assert.deepEqual(diagnoseInjection({connected: false, cursorProxy: 'http://10.0.0.2:8080'}), []);
  assert.deepEqual(diagnoseInjection({connected: false, cursorProxy: null}), []);
});

test('diagnoseInjection flags a running Agent Host daemon only when disconnected', () => {
  const daemon = {count: 1, pids: [96150], usesBridgeProxy: true, proxy: 'http://127.0.0.1:58160'};
  assert.deepEqual(diagnoseInjection({connected: true, agentHostDaemon: daemon}), []);
  const stale = diagnoseInjection({connected: false, agentHostDaemon: daemon});
  assert.deepEqual(stale.map((hint) => hint.id), ['stale-agent-daemon']);
  assert.match(stale[0].hint, /127\.0\.0\.1:58160/);
  assert.match(stale[0].hint, /96150/);
  // Windows cannot read the daemon environment: still warn while it runs.
  const unknown = diagnoseInjection({connected: false, agentHostDaemon: {count: 1, pids: [12], usesBridgeProxy: null, proxy: ''}});
  assert.deepEqual(unknown.map((hint) => hint.id), ['stale-agent-daemon']);
  assert.doesNotMatch(unknown[0].hint, /桥接代理/);
  assert.match(unknown[0].hint, /12/);
  assert.deepEqual(diagnoseInjection({connected: false, agentHostDaemon: {count: 0, pids: []}}), []);
});
