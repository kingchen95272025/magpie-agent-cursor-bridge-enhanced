import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import {createAgentHostControl, createAgentHostKeepalive, openAgentHostSurfaceKeepalive, spawnAgentHostDaemon, compareAgentHostBuilds, planAgentHostDaemonReconcile, reconcileAgentHostDaemonBuild, readCursorAppBuild, readAgentHostDaemonBuild, buildAgentHostDaemonIdentity, agentHostDaemonIdentityForSpawn, rememberAgentHostDaemonIdentity, AGENT_MODES, agentHostWindowsPipe, agentHostSocketCandidates, windowsAgentHostPipeCandidates, findAgentHostSocket, normalizeInteractions} from '../control/agent-host.js';

const SKIP = process.platform === 'win32' ? 'Agent Host Unix socket tests run on POSIX only' : false;
const WIN_SKIP = process.platform === 'win32' ? false : 'Agent Host Windows named-pipe tests run on Windows only';

function frame(value, flags = 0) {
  const payload = Buffer.from(JSON.stringify(value));
  const head = Buffer.alloc(5);
  head.writeUInt8(flags, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function respondJson(stream, value) {
  stream.respond({':status': 200, 'content-type': 'application/json'});
  stream.end(JSON.stringify(value));
}

function startFakeDaemon(t, handlers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-'));
  const socket = path.join(dir, 'daemon.sock');
  const calls = [];
  const sessions = new Set();
  const server = http2.createServer();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  server.on('stream', (stream, headers) => {
    const method = String(headers[':path'] || '').split('/').pop();
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      const raw = Buffer.concat(chunks);
      const streaming = /connect\+json/.test(String(headers['content-type'] || ''));
      let body = {};
      try {
        if (streaming) {
          const length = raw.readUInt32BE(1);
          body = JSON.parse(raw.subarray(5, 5 + length).toString('utf8'));
        } else {
          body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        }
      } catch { /* keep empty */ }
      calls.push({method, body, headers});
      const handler = handlers[method];
      if (!handler) {
        stream.respond({':status': 404, 'content-type': 'application/json'});
        stream.end(JSON.stringify({code: 'unimplemented', message: `${method} not stubbed`}));
        return;
      }
      handler({body, stream, headers, method});
    });
  });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    for (const session of sessions) {
      try { session.destroy(); } catch { /* ignore */ }
    }
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return {ready, socket, calls, dir};
}

// Creates the two build records the daemon version reconcile reads: the
// daemon's daemon.json next to its socket and the app's product.json.
function writeAgentHostBuilds(base, {daemon = null, app = null} = {}) {
  const daemonRoot = path.join(base, 'daemon');
  fs.mkdirSync(daemonRoot, {recursive: true});
  const daemonFile = path.join(daemonRoot, 'daemon.json');
  if (daemon) fs.writeFileSync(daemonFile, JSON.stringify(daemon), 'utf8');
  const appRoot = path.join(base, 'Cursor.app');
  const productDir = path.join(appRoot, 'Contents', 'Resources', 'app');
  fs.mkdirSync(productDir, {recursive: true});
  const productFile = path.join(productDir, 'product.json');
  if (app) fs.writeFileSync(productFile, JSON.stringify(app), 'utf8');
  return {daemonRoot, daemonFile, sessionSocket: path.join(daemonRoot, 'daemon.sock'), appRoot, productFile};
}

function writeSkill(home, workspace, name, content) {
  const dir = path.join(workspace || home, '.cursor', 'skills', name);
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function writeCommand(root, name, content) {
  const dir = path.join(root, '.cursor', 'commands');
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

async function waitFor(check, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) return null;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

test('agent host options expose five modes, models, skills and workspace/user commands', {skip: SKIP}, async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-ws-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const fooSkill = writeSkill(home, '', 'foo', '# Foo skill\nFOO BODY');
  const barSkill = writeSkill(home, workspace, 'bar', 'BAR BODY');
  writeCommand(home, 'hello', '---\ndescription: Home hello\n---\nHOME HELLO');
  writeCommand(workspace, 'hello', '---\ndescription: Workspace hello\n---\nWORKSPACE HELLO');
  writeCommand(workspace, 'deploy', 'Deploy the app');

  const daemon = startFakeDaemon(t, {
    ListModels: ({stream}) => respondJson(stream, {
      models: [
        {
          modelId: 'm1', displayName: 'Model One',
          parameters: [
            {id: 'context', displayName: 'Context', options: [{value: '200k', displayName: '200K'}, {value: '1m', displayName: '1M'}]},
            {id: 'reasoning', displayName: 'Effort', isCycleable: true, options: [{value: 'high', displayName: 'High'}, {value: 'max', displayName: 'Max'}]},
            {id: 'fast', displayName: 'Fast', isBoolean: true, options: [{value: 'false', displayName: 'false'}, {value: 'true', displayName: 'Fast', increasesModelCost: true}]}
          ],
          variants: [
            {parameters: [{id: 'context', value: '1m'}, {id: 'reasoning', value: 'max'}, {id: 'fast', value: 'true'}], isDefaultNonMax: true},
            {parameters: [{id: 'context', value: '200k'}, {id: 'reasoning', value: 'high'}, {id: 'fast', value: 'false'}], isDefaultMax: true}
          ]
        },
        {modelId: 'm2', displayName: 'Model Two', variants: []}
      ]
    }),
    ListSessions: ({stream}) => respondJson(stream, {
      sessions: [{sessionId: 'sess-1', status: 'AGENT_HOST_SESSION_STATUS_IDLE', requestedModel: {modelId: 'm1', parameters: [{id: 'context', value: '200k'}]}}]
    }),
    AttachSession: ({stream}) => {
      stream.respond({':status': 200, 'content-type': 'application/connect+json'});
      stream.write(frame({eventId: 1, conversationState: {mode: 'AGENT_MODE_MULTITASK'}}));
      stream.write(frame({}, 0x02));
      stream.end();
    },
    ListSkills: ({stream}) => respondJson(stream, {
      skills: [
        {qualifiedName: 'user:foo', source: 'AGENT_HOST_SKILL_SOURCE_USER', skill: {fullPath: fooSkill, description: 'Foo desc'}},
        {qualifiedName: 'ws:bar', source: 'AGENT_HOST_SKILL_SOURCE_WORKSPACE', skill: {fullPath: barSkill, description: 'Bar desc'}},
        {qualifiedName: 'builtin:disabled', source: 'AGENT_HOST_SKILL_SOURCE_BUILT_IN', skill: {fullPath: '/x/SKILL.md', description: 'Disabled', disableUserInvocation: true}}
      ],
      workspacePaths: [workspace]
    })
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}});
  // The daemon socket under the test home is not used; point the control at
  // the fake socket explicitly.
  const explicit = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => explicit.close());
  assert.equal(control.available(), false);
  const options = await explicit.options({workspace});
  assert.equal(options.available, true);
  assert.deepEqual(options.modes.map((mode) => mode.id), AGENT_MODES.map((mode) => mode.id));
  assert.deepEqual(options.modes.map((mode) => mode.id), ['agent', 'plan', 'debug', 'multitask', 'ask']);
  assert.equal(options.models.length, 2);
  assert.equal(options.models[0].id, 'm1');
  assert.equal(options.models[0].name, 'Model One');
  assert.deepEqual(options.models[0].defaults, [{id: 'context', value: '1m'}, {id: 'reasoning', value: 'max'}, {id: 'fast', value: 'true'}]);
  assert.deepEqual(options.models[0].parameters.map((parameter) => parameter.id), ['context', 'reasoning', 'fast']);
  assert.equal(options.models[0].parameters[0].name, 'Context');
  assert.deepEqual(options.models[0].parameters[2].options, [
    {value: 'false', label: 'false', increasesCost: false},
    {value: 'true', label: 'Fast', increasesCost: true}
  ]);
  assert.equal(options.models[0].variants.length, 2);
  assert.deepEqual(options.models[1].defaults, []);
  assert.deepEqual(options.skills.map((skill) => skill.name), ['bar', 'foo']);
  assert.equal(options.skills.find((skill) => skill.name === 'bar').sourceLabel, '工作区');
  assert.equal(options.skills.find((skill) => skill.name === 'foo').sourceLabel, '用户');
  assert.deepEqual(options.commands.map((command) => command.name), ['deploy', 'hello']);
  assert.equal(options.commands.find((command) => command.name === 'hello').description, 'Workspace hello');
  assert.equal(options.commands.find((command) => command.name === 'deploy').sourceLabel, '工作区');
  const skillCalls = daemon.calls.filter((call) => call.method === 'ListSkills');
  assert.ok(skillCalls.every((call) => call.body.workspacePaths?.[0] === workspace && call.body.sessionId === undefined));

  const withSession = await explicit.options({conversation: 'sess-1', workspace});
  assert.deepEqual(withSession.session, {
    modelId: 'm1',
    parameters: [{id: 'context', value: '200k'}],
    runningTurnId: '',
    mode: 'multitask'
  });
  const afterSession = daemon.calls.filter((call) => call.method === 'ListSkills').at(-1);
  assert.equal(afterSession.body.sessionId, 'sess-1');
  assert.equal(afterSession.body.workspacePaths, undefined);

  // 技能预览：按名称经 ListSkills 定位 fullPath 读取正文；禁用/未知技能与空名称报错
  const fooPreview = await explicit.skillContent({workspace, name: 'foo'});
  assert.equal(fooPreview.name, 'foo');
  assert.equal(fooPreview.description, 'Foo desc');
  assert.match(fooPreview.content, /FOO BODY/);
  const barPreview = await explicit.skillContent({conversation: 'sess-1', workspace, name: 'bar'});
  assert.match(barPreview.content, /BAR BODY/);
  const previewCalls = daemon.calls.filter((call) => call.method === 'ListSkills');
  assert.equal(previewCalls.at(-1).body.sessionId, 'sess-1');
  await assert.rejects(() => explicit.skillContent({workspace, name: 'disabled'}), /未找到技能/);
  await assert.rejects(() => explicit.skillContent({workspace, name: 'nope'}), /未找到技能/);
  await assert.rejects(() => explicit.skillContent({workspace, name: ''}), /缺少技能名称/);
});

test('agent host control creates sessions, sends modes/attachments, interrupts and answers questions', {skip: SKIP}, async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-ws-'));
  t.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const skillFile = writeSkill(home, '', 'foo', '# Foo skill\nDo the foo');
  writeCommand(workspace, 'deploy', 'Deploy steps');

  const daemon = startFakeDaemon(t, {
    CreateSession: ({stream}) => respondJson(stream, {}),
    ListSkills: ({stream}) => respondJson(stream, {
      skills: [{qualifiedName: 'user:foo', source: 'AGENT_HOST_SKILL_SOURCE_USER', skill: {fullPath: skillFile, description: 'Foo desc'}}]
    }),
    SendAction: ({body, stream}) => respondJson(stream, body?.replaceQueuedTurnId ? {turnId: 'turn-now', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED'} : {turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'}),
    ListSessions: ({stream}) => respondJson(stream, {
      sessions: [{
        sessionId: 's2',
        title: '旧标题',
        status: 'AGENT_HOST_SESSION_STATUS_RUNNING',
        runningTurnId: 'turn-9',
        requestedModel: {modelId: 'm-follow', parameters: [{id: 'context', value: '1m'}]}
      }]
    }),
    InterruptTurn: ({stream}) => respondJson(stream, {interrupted: true}),
    SetSessionTitle: ({stream}) => respondJson(stream, {}),
    RespondToInteraction: ({stream}) => respondJson(stream, {status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED'}),
    ListQueuedTurns: ({stream}) => respondJson(stream, {
      turns: [{
        turnId: 'queued-1',
        action: {userMessageAction: {userMessage: {text: 'queued text', messageId: 'msg-1', mode: 'AGENT_MODE_AGENT'}}}
      }],
      queueRevision: 4
    }),
    EditQueuedTurn: ({stream}) => respondJson(stream, {edited: true}),
    CancelQueuedTurn: ({stream}) => respondJson(stream, {cancelled: true}),
    ReorderQueuedTurns: ({stream}) => respondJson(stream, {}),
    DeleteSessions: ({stream, body}) => respondJson(stream, {
      results: (body?.sessionIds || []).map((sessionId) => ({sessionId, error: sessionId === 'bad' ? 'boom' : ''}))
    })
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());

  const created = await control.createSession({workspace});
  assert.match(created.sessionId, /^[0-9a-f-]{36}$/);
  const createCall = daemon.calls.find((call) => call.method === 'CreateSession');
  assert.deepEqual(createCall.body, {sessionId: created.sessionId, sessionOptions: {workspacePaths: [workspace]}});

  const sent = await control.sendUserMessage({
    sessionId: created.sessionId,
    text: 'do it',
    mode: 'multitask',
    modelId: 'm1',
    parameters: [{id: 'context', value: '1m'}],
    skills: ['foo'],
    commands: ['deploy'],
    workspace
  });
  assert.deepEqual(sent, {turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'});
  const actionCall = daemon.calls.find((call) => call.method === 'SendAction');
  assert.equal(actionCall.body.sessionId, created.sessionId);
  const message = actionCall.body.action.userMessageAction.userMessage;
  assert.equal(message.text, 'do it');
  assert.equal(message.mode, 7);
  assert.match(message.messageId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(actionCall.body.requestedModel, {modelId: 'm1', parameters: [{id: 'context', value: '1m'}]});
  assert.deepEqual(message.selectedContext.selectedSkills, [{fullPath: skillFile, content: '# Foo skill\nDo the foo', description: 'Foo desc'}]);
  assert.deepEqual(message.selectedContext.cursorCommands, [{name: 'deploy', content: 'Deploy steps'}]);

  // Follow-ups reuse the session's requested model from ListSessions.
  await control.sendUserMessage({sessionId: 's2', text: 'follow up'});
  const followCall = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  assert.equal(followCall.body.action.userMessageAction.userMessage.mode, undefined);
  assert.deepEqual(followCall.body.requestedModel, {modelId: 'm-follow', parameters: [{id: 'context', value: '1m'}]});

  const interrupted = await control.interruptTurn({sessionId: 's2'});
  assert.deepEqual(interrupted, {interrupted: true, turnId: 'turn-9'});
  const interruptCall = daemon.calls.find((call) => call.method === 'InterruptTurn');
  assert.equal(interruptCall.body.sessionId, 's2');
  assert.equal(interruptCall.body.turnId, 'turn-9');
  assert.equal(interruptCall.body.initiatedBy, 1);

  const answered = await control.respondAskQuestion({
    sessionId: 's2',
    interactionId: 'turn-9:1',
    queryId: 1,
    answers: [{questionId: 'q1', selectedOptionIds: ['a', 'b'], freeformText: 'extra'}]
  });
  assert.deepEqual(answered, {status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED'});
  const respondCall = daemon.calls.find((call) => call.method === 'RespondToInteraction');
  assert.deepEqual(respondCall.body, {
    sessionId: 's2',
    interactionId: 'turn-9:1',
    interactionResponse: {
      id: 1,
      askQuestionInteractionResponse: {
        result: {success: {answers: [{questionId: 'q1', selectedOptionIds: ['a', 'b'], freeformText: 'extra'}]}}
      }
    }
  });

  // 工具授权（Delete 等）：RespondToInteraction 的 execApproval oneof，不含 queryId
  const approved = await control.respondExecApproval({
    sessionId: 's2',
    interactionId: 'turn-9:subagent:child-1:call_task:0:scope:1',
    approved: true
  });
  assert.deepEqual(approved, {status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED'});
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'RespondToInteraction').at(-1).body, {
    sessionId: 's2',
    interactionId: 'turn-9:subagent:child-1:call_task:0:scope:1',
    execApproval: {approved: true, answeredByThePerson: true}
  });
  const denied = await control.respondExecApproval({
    sessionId: 's2',
    interactionId: 'turn-9:host:scope:2',
    approved: false,
    reason: '用户拒绝'
  });
  assert.deepEqual(denied, {status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED'});
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'RespondToInteraction').at(-1).body, {
    sessionId: 's2',
    interactionId: 'turn-9:host:scope:2',
    execApproval: {approved: false, answeredByThePerson: true, reason: '用户拒绝'}
  });
  // 未给 reason 的拒绝也要带默认原因：空 reason 会让工具结果为空错误，模型可能误称「已删除」
  const deniedWithoutReason = await control.respondExecApproval({
    sessionId: 's2',
    interactionId: 'turn-9:host:scope:3',
    approved: false
  });
  assert.deepEqual(deniedWithoutReason, {status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED'});
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'RespondToInteraction').at(-1).body, {
    sessionId: 's2',
    interactionId: 'turn-9:host:scope:3',
    execApproval: {approved: false, answeredByThePerson: true, reason: 'User rejected the operation'}
  });
  await assert.rejects(
    () => control.respondExecApproval({sessionId: 's2', interactionId: '  ', approved: true}),
    /授权请求已失效/
  );

  const queued = await control.listQueuedTurns({sessionId: 's2'});
  assert.deepEqual(queued, {
    turns: [{turnId: 'queued-1', kind: 'user_message', text: 'queued text', messageId: 'msg-1', mode: 'AGENT_MODE_AGENT', held: false}],
    queueRevision: 4
  });
  assert.equal((await control.editQueuedTurn({sessionId: 's2', turnId: 'queued-1', text: 'edited text'})).edited, true);
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'EditQueuedTurn').at(-1).body, {
    sessionId: 's2', turnId: 'queued-1', userMessage: {text: 'edited text'}
  });
  assert.equal((await control.cancelQueuedTurn({sessionId: 's2', turnId: 'queued-1'})).cancelled, true);
  const cancelCall = daemon.calls.filter((call) => call.method === 'CancelQueuedTurn').at(-1);
  assert.equal(cancelCall.body.sessionId, 's2');
  assert.equal(cancelCall.body.turnId, 'queued-1');
  assert.equal(cancelCall.body.initiatedBy, 1);
  assert.deepEqual(await control.reorderQueuedTurns({sessionId: 's2', turnIds: ['queued-2', 'queued-1']}), {ok: true});
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'ReorderQueuedTurns').at(-1).body, {
    sessionId: 's2', turnIds: ['queued-2', 'queued-1']
  });
  const sentNow = await control.sendQueuedTurnNow({sessionId: 's2', turnId: 'queued-1'});
  assert.deepEqual(sentNow, {turnId: 'turn-now', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED'});
  const nowCall = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  assert.equal(nowCall.body.sessionId, 's2');
  assert.equal(nowCall.body.delivery, 'AGENT_HOST_SEND_DELIVERY_NOW');
  assert.equal(nowCall.body.replaceQueuedTurnId, 'queued-1');
  assert.equal(nowCall.body.action.userMessageAction.userMessage.text, 'queued text');
  assert.equal(nowCall.body.action.userMessageAction.userMessage.messageId, 'msg-1');
  const deleted = await control.deleteSessions({sessionIds: ['s2', 'bad', 's2']});
  assert.deepEqual(deleted.results, [{sessionId: 's2', error: ''}, {sessionId: 'bad', error: 'boom'}]);
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'DeleteSessions').at(-1).body, {sessionIds: ['s2', 'bad']});

  // 会话标题：读 ListSessions 的 title；设置/清除都走 SetSessionTitle，清除显式发空串。
  assert.deepEqual(await control.sessionTitle({sessionId: 's2'}), {title: '旧标题'});
  await assert.rejects(() => control.sessionTitle({sessionId: 'missing'}), /Agent host session not found: missing/);
  assert.deepEqual(await control.setSessionTitle({sessionId: 's2', title: '  新标题  '}), {title: '新标题'});
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'SetSessionTitle').at(-1).body, {sessionId: 's2', title: '新标题'});
  assert.deepEqual(await control.setSessionTitle({sessionId: 's2', title: '   '}), {title: ''});
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'SetSessionTitle').at(-1).body, {sessionId: 's2', title: ''});
  await assert.rejects(() => control.setSessionTitle({sessionId: '  ', title: 'x'}), /会话 ID 无效/);
});

test('agent host interruptTurn does not fall back to another session turn id', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const daemon = startFakeDaemon(t, {
    ListSessions: ({stream}) => respondJson(stream, {
      sessions: [{sessionId: 'other', status: 'AGENT_HOST_SESSION_STATUS_RUNNING', runningTurnId: 'turn-other'}]
    }),
    InterruptTurn: ({stream}) => respondJson(stream, {interrupted: true})
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const result = await control.interruptTurn({sessionId: 's2'});
  assert.deepEqual(result, {interrupted: false, reason: 'not_running'});
  assert.equal(daemon.calls.filter((call) => call.method === 'InterruptTurn').length, 0);
});

test('agent host interruptTurn retries on a transient connection failure and reports still_running', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  let interrupts = 0;
  const daemon = startFakeDaemon(t, {
    ListSessions: ({stream}) => respondJson(stream, {
      sessions: [{sessionId: 's2', status: 'AGENT_HOST_SESSION_STATUS_RUNNING', runningTurnId: 'turn-9'}]
    }),
    InterruptTurn: ({stream}) => {
      interrupts += 1;
      if (interrupts === 1) {
        stream.session?.destroy();
        return;
      }
      respondJson(stream, {interrupted: true});
    }
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const result = await control.interruptTurn({sessionId: 's2'});
  assert.deepEqual(result, {interrupted: true, turnId: 'turn-9'});
  assert.equal(interrupts, 2);

  const stubborn = startFakeDaemon(t, {
    ListSessions: ({stream}) => respondJson(stream, {
      sessions: [{sessionId: 's9', status: 'AGENT_HOST_SESSION_STATUS_RUNNING', runningTurnId: 'turn-stuck'}]
    }),
    InterruptTurn: ({stream}) => respondJson(stream, {interrupted: false})
  });
  await stubborn.ready;
  const control2 = createAgentHostControl({home, environment: {}, socketPath: stubborn.socket});
  t.after(() => control2.close());
  const stuck = await control2.interruptTurn({sessionId: 's9'});
  assert.deepEqual(stuck, {interrupted: false, reason: 'still_running', turnId: 'turn-stuck'});
  assert.equal(stubborn.calls.filter((call) => call.method === 'InterruptTurn').length, 1);
});

test('agent host interruptTurn retries once with a refreshed running turn id', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  let lookups = 0;
  const daemon = startFakeDaemon(t, {
    ListSessions: ({stream}) => {
      lookups += 1;
      respondJson(stream, {
        sessions: [{sessionId: 's3', status: 'AGENT_HOST_SESSION_STATUS_RUNNING', runningTurnId: lookups === 1 ? 'turn-old' : 'turn-new'}]
      });
    },
    InterruptTurn: ({body, stream}) => respondJson(stream, {interrupted: body.turnId === 'turn-new'})
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const result = await control.interruptTurn({sessionId: 's3'});
  assert.deepEqual(result, {interrupted: true, turnId: 'turn-new'});
  assert.deepEqual(daemon.calls.filter((call) => call.method === 'InterruptTurn').map((call) => call.body.turnId), ['turn-old', 'turn-new']);
});

test('agent host sessionState reads running turn, title, requested model and workspace', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const daemon = startFakeDaemon(t, {
    ListSessions: ({body, stream}) => respondJson(stream, {
      sessions: body.sessionId === 's2' ? [{
        sessionId: 's2',
        status: 'AGENT_HOST_SESSION_STATUS_RUNNING',
        runningTurnId: 'turn-9',
        title: '会话标题',
        requestedModel: {modelId: 'm-follow', parameters: [{id: 'context', value: '1m'}]},
        forkedFromSessionId: 'parent-1',
        workspace: {workspacePaths: ['/Users/demo/project']}
      }] : [{sessionId: 'other'}]
    })
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const state = await control.sessionState({sessionId: 's2'});
  assert.deepEqual(state, {
    found: true,
    sessionId: 's2',
    runningTurnId: 'turn-9',
    status: 'AGENT_HOST_SESSION_STATUS_RUNNING',
    title: '会话标题',
    requestedModel: {modelId: 'm-follow', parameters: [{id: 'context', value: '1m'}]},
    forkedFromSessionId: 'parent-1',
    workspace: '/Users/demo/project'
  });
  assert.deepEqual(daemon.calls.at(-1).body, {allWorkspaces: true, sessionId: 's2'});
  const missing = await control.sessionState({sessionId: 's-missing'});
  assert.deepEqual(missing, {found: false, sessionId: 's-missing', runningTurnId: '', title: '', requestedModel: null, forkedFromSessionId: '', workspace: ''});
});

test('agent host conversationStateBeforeTurn captures the state at the requested checkpoint', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const stateA = {mode: 'AGENT_MODE_AGENT', turns: [{id: 't1'}]};
  const stateB = {mode: 'AGENT_MODE_AGENT', turns: [{id: 't1'}, {id: 't2'}]};
  const stateC = {mode: 'AGENT_MODE_AGENT', turns: [{id: 't1'}, {id: 't2'}, {id: 't3'}]};
  const daemon = startFakeDaemon(t, {
    AttachSession: ({stream}) => {
      stream.respond({':status': 200, 'content-type': 'application/connect+json'});
      stream.write(frame({eventId: 1, conversationState: stateA}));
      stream.write(frame({eventId: 2, turnStarted: {turnId: 'turn-1'}}));
      stream.write(frame({eventId: 3, conversationState: stateB}));
      stream.write(frame({eventId: 4, turnStarted: {turnId: 'turn-2'}}));
      stream.write(frame({eventId: 5, conversationState: stateC}));
      stream.write(frame({eventId: 6, turnStarted: {turnId: 'turn-3'}}));
      stream.write(frame({}, 0x02));
      stream.end();
    }
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const beforeTurn2 = await control.conversationStateBeforeTurn({sessionId: 's2', turnId: 'turn-2'});
  assert.deepEqual(beforeTurn2, {baseHistory: stateB});
  const attach = daemon.calls.find((call) => call.method === 'AttachSession');
  assert.equal(attach.body.sessionId, 's2');
  assert.equal(attach.body.lastEventId, '0');
  assert.equal(attach.body.includeSavedConversationState, true);
  const beforeTurn1 = await control.conversationStateBeforeTurn({sessionId: 's2', turnId: 'turn-1'});
  assert.deepEqual(beforeTurn1, {baseHistory: stateA});
  const missing = await control.conversationStateBeforeTurn({sessionId: 's2', turnId: 'turn-404'});
  assert.equal(missing, null);
});

test('agent host editUserMessage sends truncated baseHistory with the original message id', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  let runningTurnId = '';
  const daemon = startFakeDaemon(t, {
    ListSessions: ({stream}) => respondJson(stream, {
      sessions: [{
        sessionId: 's2',
        status: runningTurnId ? 'AGENT_HOST_SESSION_STATUS_RUNNING' : 'AGENT_HOST_SESSION_STATUS_IDLE',
        runningTurnId,
        requestedModel: {modelId: 'm-follow', parameters: [{id: 'context', value: '1m'}]}
      }]
    }),
    SendAction: ({stream}) => respondJson(stream, {turnId: 'turn-edit', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'})
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const baseHistory = {mode: 'AGENT_MODE_PLAN', turns: [{id: 't1'}]};
  const result = await control.editUserMessage({
    sessionId: 's2',
    text: '  改后的输入  ',
    messageId: 'msg-original',
    baseHistory,
    restoreFileCheckpoints: true
  });
  assert.deepEqual(result, {turnId: 'turn-edit', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE', messageId: 'msg-original'});
  const action = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  assert.equal(action.body.sessionId, 's2');
  assert.deepEqual(action.body.action.userMessageAction.userMessage, {text: '改后的输入', messageId: 'msg-original', mode: 3});
  assert.deepEqual(action.body.baseHistory, baseHistory);
  assert.deepEqual(action.body.requestedModel, {modelId: 'm-follow', parameters: [{id: 'context', value: '1m'}]});
  assert.equal(action.body.restoreFileCheckpoints, true);

  await assert.rejects(() => control.editUserMessage({sessionId: 's2', text: 'x', baseHistory: null}), /缺少该消息的检查点状态/);
  runningTurnId = 'turn-running';
  const before = daemon.calls.filter((call) => call.method === 'SendAction').length;
  await assert.rejects(
    () => control.editUserMessage({sessionId: 's2', text: 'x', messageId: 'msg-original', baseHistory}),
    (error) => error.code === 'SESSION_RUNNING' && /正在运行/.test(error.message)
  );
  assert.equal(daemon.calls.filter((call) => call.method === 'SendAction').length, before);
});

test('agent host forkSession creates a fork through the requested turn without retrying', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const daemon = startFakeDaemon(t, {
    ForkSession: ({body, stream}) => respondJson(stream, {
      sessionId: body.forkSessionId,
      copied: {messages: 3, replayableUpdates: 2},
      seedTurnCount: 2
    })
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const forked = await control.forkSession({sessionId: 's2', throughTurnId: 'turn-2', title: '分支会话'});
  assert.match(forked.sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(forked.copied, {messages: 3, replayableUpdates: 2});
  assert.equal(forked.seedTurnCount, 2);
  const call = daemon.calls.filter((item) => item.method === 'ForkSession').at(-1);
  assert.equal(call.body.sessionId, 's2');
  assert.equal(call.body.throughTurnId, 'turn-2');
  assert.equal(call.body.title, '分支会话');
  assert.equal(call.body.forkSessionId, forked.sessionId);
  // 不指定回合时复制整个会话：请求里不出现 throughTurnId（daemon 克隆当前状态）。
  const copiedAll = await control.forkSession({sessionId: 's2'});
  assert.match(copiedAll.sessionId, /^[0-9a-f-]{36}$/);
  const allCall = daemon.calls.filter((item) => item.method === 'ForkSession').at(-1);
  assert.equal(allCall.body.sessionId, 's2');
  assert.equal(Object.hasOwn(allCall.body, 'throughTurnId'), false);
  assert.notEqual(allCall.body.forkSessionId, call.body.forkSessionId);
});

test('agent host sessionMessages reads fork history blobs from conversation state', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const blobIds = [Buffer.from('blob-1').toString('base64'), Buffer.from('blob-2').toString('base64')];
  const blobs = new Map([
    [blobIds[0], {role: 'user', id: 'u1', content: [{type: 'text', text: '你好'}]}],
    [blobIds[1], {role: 'assistant', id: '1', content: [{type: 'text', text: '回答'}]}]
  ]);
  const daemon = startFakeDaemon(t, {
    AttachSession: ({body, stream}) => {
      assert.equal(body.sessionId, 'fork-1');
      stream.respond({':status': 200, 'content-type': 'application/connect+json'});
      stream.write(frame({conversationState: {rootPromptMessagesJson: blobIds}}));
      stream.write(frame({}, 0x02));
      stream.end();
    },
    GetSessionBlobs: ({body, stream}) => {
      respondJson(stream, {
        blobs: (body.blobIds || []).map((id) => ({
          blobId: id,
          data: Buffer.from(JSON.stringify(blobs.get(id))).toString('base64')
        }))
      });
    }
  });
  await daemon.ready;
  const control = createAgentHostControl({home, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const result = await control.sessionMessages({sessionId: 'fork-1'});
  assert.equal(result.messages.length, 2);
  assert.deepEqual(result.messages.map((message) => message.role), ['user', 'assistant']);
  assert.equal(result.messages[1].content[0].text, '回答');
  const call = daemon.calls.find((item) => item.method === 'GetSessionBlobs');
  assert.equal(call.body.sessionId, 'fork-1');
  assert.deepEqual(call.body.blobIds, blobIds);
});

test('agent host interactions watcher parses pending AskQuestion snapshots', {skip: SKIP}, async (t) => {
  const daemon = startFakeDaemon(t, {
    WatchSessionInteractions: ({stream}) => {
      stream.respond({':status': 200, 'content-type': 'application/connect+json'});
      stream.write(frame({
        snapshot: {
          interactions: [{
            interactionId: 'turn-1:7',
            turnId: 'turn-1',
            interactionQuery: {
              id: 7,
              askQuestionInteractionQuery: {
                toolCallId: 'call_ask',
                args: {
                  title: '偏好',
                  questions: [{
                    id: 'q1', prompt: '选一个', allowMultiple: true,
                    options: [{id: 'a', label: '甲'}, {id: 'b', label: '乙'}]
                  }]
                }
              }
            }
          }, {interactionId: 'approval-1', turnId: 'turn-1', execApproval: {toolCallId: 'call_shell'}}]
        }
      }));
      stream.write(frame({}, 0x02));
      stream.end();
    }
  });
  await daemon.ready;
  const control = createAgentHostControl({home: daemon.dir, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());
  const initial = control.interactionsFor('sess-watch');
  assert.deepEqual(initial.interactions, []);
  const found = await waitFor(() => {
    const view = control.interactionsFor('sess-watch');
    return view.interactions.length ? view : null;
  });
  assert.ok(found, 'watcher should deliver the snapshot');
  assert.equal(found.interactions.length, 2);
  assert.deepEqual(found.interactions[0], {
    interactionId: 'turn-1:7',
    turnId: 'turn-1',
    queryId: 7,
    toolCallId: 'call_ask',
    kind: 'ask_question',
    title: '偏好',
    questions: [{
      id: 'q1', prompt: '选一个', allowMultiple: true,
      options: [{id: 'a', label: '甲'}, {id: 'b', label: '乙'}]
    }]
  });
  assert.deepEqual(found.interactions[1], {
    interactionId: 'approval-1',
    turnId: 'turn-1',
    kind: 'exec_approval',
    toolCallId: 'call_shell',
    operation: ''
  });
});

test('normalizeInteractions parses exec approvals (delete / shell / write / read / mcp) and subagent bubbles', () => {
  const normalized = normalizeInteractions([
    {
      interactionId: 'turn-1:host:scope:1',
      turnId: 'turn-1',
      execApproval: {
        toolCallId: 'call_del',
        operation: {type: 'AGENT_HOST_APPROVAL_OPERATION_TYPE_DELETE', delete: {path: '/repo/tmp.txt'}}
      }
    },
    {
      interactionId: 'turn-1:host:scope:2',
      turnId: 'turn-1',
      execApproval: {
        toolCallId: 'call_shell',
        offeredAllowlistEntries: ['rm echo'],
        operation: {
          type: 'AGENT_HOST_APPROVAL_OPERATION_TYPE_SHELL',
          shell: {command: 'ls -la', workingDirectory: '/repo', reason: '需要列出目录'}
        }
      }
    },
    {
      interactionId: 'turn-1:subagent:child-9:call_task:0:scope:3',
      turnId: 'turn-1',
      execApproval: {
        toolCallId: 'call_child_del',
        operation: {type: 4, delete: {path: '/repo/child.txt'}}
      }
    },
    {
      interactionId: 'turn-1:subagent-surfaced:child-8:call_task2:0:scope:4',
      turnId: 'turn-1',
      execApproval: {
        toolCallId: 'call_child_write',
        operation: {
          type: 'AGENT_HOST_APPROVAL_OPERATION_TYPE_WRITE',
          write: {path: '/repo/new.txt', reason: '写入新文件', isNewFile: true, diffString: 'x'.repeat(5000)}
        }
      }
    },
    {
      interactionId: 'turn-1:host:scope:5',
      turnId: 'turn-1',
      execApproval: {
        toolCallId: 'call_read',
        operation: {type: 'AGENT_HOST_APPROVAL_OPERATION_TYPE_READ', read: {path: '/etc/hosts', reason: '读取外部文件'}}
      }
    },
    {
      interactionId: 'turn-1:host:scope:6',
      turnId: 'turn-1',
      execApproval: {
        toolCallId: 'call_mcp',
        operation: {
          type: 'AGENT_HOST_APPROVAL_OPERATION_TYPE_MCP',
          mcp: {name: 'mysql', toolName: 'query', toolTitle: '执行 SQL'}
        }
      }
    }
  ]);
  assert.equal(normalized.length, 6);
  assert.deepEqual(normalized[0], {
    interactionId: 'turn-1:host:scope:1',
    turnId: 'turn-1',
    kind: 'exec_approval',
    toolCallId: 'call_del',
    operation: 'delete',
    path: '/repo/tmp.txt'
  });
  assert.deepEqual(normalized[1], {
    interactionId: 'turn-1:host:scope:2',
    turnId: 'turn-1',
    kind: 'exec_approval',
    toolCallId: 'call_shell',
    operation: 'shell',
    command: 'ls -la',
    workingDirectory: '/repo',
    reason: '需要列出目录',
    allowlistEntries: ['rm echo']
  });
  assert.deepEqual(normalized[2], {
    interactionId: 'turn-1:subagent:child-9:call_task:0:scope:3',
    turnId: 'turn-1',
    kind: 'exec_approval',
    toolCallId: 'call_child_del',
    operation: 'delete',
    path: '/repo/child.txt',
    subagent: {childSessionId: 'child-9', parentToolCallId: 'call_task', surfaced: false}
  });
  assert.equal(normalized[3].operation, 'write');
  assert.equal(normalized[3].path, '/repo/new.txt');
  assert.equal(normalized[3].isNewFile, true);
  assert.equal(normalized[3].diffString, undefined);
  assert.deepEqual(normalized[3].subagent, {childSessionId: 'child-8', parentToolCallId: 'call_task2', surfaced: true});
  assert.equal(normalized[4].operation, 'read');
  assert.equal(normalized[4].path, '/etc/hosts');
  assert.equal(normalized[4].reason, '读取外部文件');
  assert.equal(normalized[5].operation, 'mcp');
  assert.equal(normalized[5].toolName, 'query');
  assert.equal(normalized[5].toolTitle, '执行 SQL');
  assert.equal(normalized[5].subagent, undefined);
});

test('agent host watcher failures are reported without crashing and logs are deduplicated', {skip: SKIP}, async (t) => {
  const logs = [];
  const daemon = startFakeDaemon(t, {
    WatchSessionInteractions: ({stream}) => {
      stream.respond({':status': 500, 'content-type': 'application/json'});
      stream.end(JSON.stringify({code: 'internal', message: 'boom'}));
    }
  });
  await daemon.ready;
  const control = createAgentHostControl({
    home: daemon.dir,
    environment: {},
    socketPath: daemon.socket,
    log: (line) => logs.push(line)
  });
  t.after(() => control.close());
  control.interactionsFor('sess-fail');
  const failed = await waitFor(() => {
    const view = control.interactionsFor('sess-fail');
    return view.error ? view : null;
  });
  assert.ok(failed, 'watcher failure should surface an error');
  assert.match(failed.error, /WatchSessionInteractions|Agent Host/i);
  const failedLogs = logs.filter((line) => /interactions watch failed/.test(line));
  assert.equal(failedLogs.length, 1);
  // Repeated calls inside the backoff window must neither throw nor re-log.
  for (let i = 0; i < 5; i += 1) control.interactionsFor('sess-fail');
  assert.equal(logs.filter((line) => /interactions watch failed/.test(line)).length, 1);
});

test('agent host subscribe fans out snapshots, isolates listener errors and closes on delete', {skip: SKIP}, async (t) => {
  let watchStream = null;
  const askInteraction = {
    interactionId: 'turn-1:7',
    turnId: 'turn-1',
    interactionQuery: {
      id: 7,
      askQuestionInteractionQuery: {
        toolCallId: 'call_ask',
        args: {
          title: '偏好',
          questions: [{id: 'q1', prompt: '选一个', allowMultiple: false, options: [{id: 'a', label: '甲'}]}]
        }
      }
    }
  };
  const daemon = startFakeDaemon(t, {
    WatchSessionInteractions: ({stream}) => {
      watchStream = stream;
      stream.respond({':status': 200, 'content-type': 'application/connect+json'});
      stream.write(frame({snapshot: {interactions: []}}));
    },
    DeleteSessions: ({stream, body}) => respondJson(stream, {
      results: (body?.sessionIds || []).map((sessionId) => ({sessionId, error: ''}))
    })
  });
  await daemon.ready;
  const control = createAgentHostControl({home: daemon.dir, environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());

  const eventsA = [];
  const eventsB = [];
  const unsubscribeA = control.subscribe('sess-sub', (snapshot) => eventsA.push(snapshot));
  const unsubscribeB = control.subscribe('sess-sub', (snapshot) => eventsB.push(snapshot));
  assert.equal(eventsA.length, 1, 'subscribe calls back immediately with the current snapshot');
  assert.equal(eventsB.length, 1);
  assert.equal(eventsA[0].closed, false);
  assert.deepEqual(eventsA[0].interactions, []);
  assert.ok(await waitFor(() => Boolean(watchStream)));

  watchStream.write(frame({snapshot: {interactions: [askInteraction]}}));
  const seenA = await waitFor(() => eventsA.find((snapshot) => snapshot.interactions.length === 1));
  const seenB = await waitFor(() => eventsB.find((snapshot) => snapshot.interactions.length === 1));
  assert.ok(seenA, 'first subscriber receives the update');
  assert.ok(seenB, 'second subscriber receives the update');
  assert.equal(seenA.interactions[0].interactionId, 'turn-1:7');

  // A throwing listener must not break delivery to the other subscribers.
  const unsubscribeBad = control.subscribe('sess-sub', () => { throw new Error('listener boom'); });
  watchStream.write(frame({snapshot: {interactions: []}}));
  assert.ok(await waitFor(() => eventsA.some((snapshot) => snapshot.interactions.length === 0)), 'other listeners still receive snapshots');

  unsubscribeA();
  unsubscribeA();
  unsubscribeB();
  unsubscribeBad();
  const before = eventsA.length;
  watchStream.write(frame({snapshot: {interactions: [askInteraction]}}));
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(eventsA.length, before, 'unsubscribed listeners stop receiving snapshots');

  const eventsC = [];
  const unsubscribeC = control.subscribe('sess-sub', (snapshot) => eventsC.push(snapshot));
  const deleted = await control.deleteSessions({sessionIds: ['sess-sub']});
  assert.deepEqual(deleted.results, [{sessionId: 'sess-sub', error: ''}]);
  const closed = await waitFor(() => eventsC.find((snapshot) => snapshot.closed === true));
  assert.ok(closed, 'deleteSessions notifies subscribers that the watcher closed');
  unsubscribeC();

  // Without a daemon socket, subscribe keeps the entry and reports an error instead of throwing.
  const missing = createAgentHostControl({
    home: daemon.dir,
    environment: {},
    socketPath: path.join(daemon.dir, 'missing-daemon.sock')
  });
  const missingEvents = [];
  const unsubscribeMissing = missing.subscribe('sess-missing', (snapshot) => missingEvents.push(snapshot));
  assert.equal(missingEvents.length, 1);
  assert.equal(missingEvents[0].closed, true);
  assert.match(missingEvents[0].error, /Agent Host/i);
  unsubscribeMissing();
  missing.close();
});

test('windows agent host pipe names follow Cursor daemon derivation', () => {
  assert.equal(
    agentHostWindowsPipe('C:\\Users\\admin\\.grok\\agent-host-daemon', {userName: 'admin'}),
    '\\\\.\\pipe\\grok-build-desktop-admin-fc566230fcfb'
  );
  // Cursor hashes the lowercased, normalized root: casing, separators and the
  // \\?\ device prefix must not change the pipe name.
  assert.equal(
    agentHostWindowsPipe('c:/users/ADMIN/.grok/agent-host-daemon/', {userName: 'admin'}),
    '\\\\.\\pipe\\grok-build-desktop-admin-fc566230fcfb'
  );
  assert.equal(
    agentHostWindowsPipe('\\\\?\\C:\\Users\\admin\\.grok\\agent-host-daemon', {userName: 'admin'}),
    '\\\\.\\pipe\\grok-build-desktop-admin-fc566230fcfb'
  );
  assert.equal(
    agentHostWindowsPipe('C:\\Users\\admin\\.molten-glass', {userName: 'admin', pipePrefix: 'molten-glass'}),
    '\\\\.\\pipe\\molten-glass-admin-2f346b2697c1'
  );
  assert.equal(
    agentHostWindowsPipe('C:\\Users\\admin\\.grok\\agent-host-daemon', {userName: 'a b'}),
    '\\\\.\\pipe\\grok-build-desktop-a_b-fc566230fcfb'
  );
  assert.equal(
    agentHostWindowsPipe('C:\\Users\\admin\\.grok\\agent-host-daemon', {userName: ''}),
    '\\\\.\\pipe\\grok-build-desktop-user-fc566230fcfb'
  );
  const candidates = agentHostSocketCandidates({home: 'C:\\Users\\admin', environment: {}, platform: 'win32', userName: 'admin'});
  assert.equal(candidates[0], '\\\\.\\pipe\\grok-build-desktop-admin-fc566230fcfb');
  assert.ok(candidates.includes('\\\\.\\pipe\\molten-glass-admin-2f346b2697c1'));
  const custom = agentHostSocketCandidates({
    home: 'C:\\Users\\admin',
    environment: {MOLTEN_GLASS_DAEMON_DIR: 'D:\\Grok\\daemon'},
    platform: 'win32',
    userName: 'admin'
  });
  assert.equal(custom[0], '\\\\.\\pipe\\grok-build-desktop-admin-113285bfdd2f');
  assert.ok(custom.includes('\\\\.\\pipe\\molten-glass-admin-113285bfdd2f'));
});

test('windows agent host pipe enumeration skips grep/unrelated pipes and ranks the current user first', () => {
  assert.deepEqual(
    windowsAgentHostPipeCandidates([
      'grok-build-desktop-admin-fc566230fcfb-grep',
      'molten-glass-admin-2f346b2697c1',
      'grok-build-desktop-other-aaaaaaaaaaaa',
      'grok-build-desktop-admin-bbbbbbbbbbbb',
      'ssh-agent',
      'grok-build-desktop-admin-notahash'
    ], {userName: 'admin'}),
    [
      '\\\\.\\pipe\\grok-build-desktop-admin-bbbbbbbbbbbb',
      '\\\\.\\pipe\\grok-build-desktop-other-aaaaaaaaaaaa',
      '\\\\.\\pipe\\molten-glass-admin-2f346b2697c1'
    ]
  );
});

test('agent host discovers the daemon pipe on Windows and drives RPC over it', {skip: WIN_SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-pipe-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const userName = os.userInfo().username;
  const root = path.win32.join(home, '.grok', 'agent-host-daemon');
  const pipe = agentHostWindowsPipe(root, {userName});
  const calls = [];
  const sessions = new Set();
  const server = http2.createServer();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  server.on('stream', (stream, headers) => {
    const method = String(headers[':path'] || '').split('/').pop();
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { /* keep empty */ }
      calls.push({method, body});
      if (method === 'ListModels') return respondJson(stream, {models: [{modelId: 'win-model', displayName: 'Windows Model'}]});
      if (method === 'CreateSession') return respondJson(stream, {});
      if (method === 'SendAction') return respondJson(stream, {turnId: 'turn-win', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'});
      respondJson(stream, {});
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    for (const session of sessions) {
      try { session.destroy(); } catch { /* ignore */ }
    }
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const control = createAgentHostControl({home, environment: {}, platform: 'win32', userName});
  t.after(() => control.close());
  assert.equal(findAgentHostSocket({home, environment: {}, platform: 'win32', userName}), pipe);
  assert.equal(findAgentHostSocket({home: path.join(home, 'missing'), environment: {}, socketPath: pipe, platform: 'win32', userName}), pipe);
  assert.equal(control.available(), true);
  const options = await control.options({});
  assert.equal(options.available, true);
  assert.equal(options.error, '');
  assert.deepEqual(options.models.map((model) => model.id), ['win-model']);
  const created = await control.createSession({workspace: home});
  assert.match(created.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(created.socket, pipe);
  const sent = await control.sendUserMessage({sessionId: created.sessionId, text: 'hello', modelId: 'win-model', parameters: [], workspace: home});
  assert.deepEqual(sent, {turnId: 'turn-win', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'});
  assert.deepEqual(calls.map((call) => call.method), ['ListModels', 'CreateSession', 'SendAction']);
});

test('agent host sends selected images and files, and preserves queue attachments on edit and send-now', {skip: SKIP}, async (t) => {
  const imageData = Buffer.from([1, 2, 3, 4]).toString('base64');
  const queuedContext = {
    selectedImages: [{uuid: 'img-1', mimeType: 'image/png', data: imageData, dimension: {width: 800, height: 600}}]
  };
  const daemon = startFakeDaemon(t, {
    SendAction: ({stream, body}) => respondJson(stream, body?.replaceQueuedTurnId
      ? {turnId: 'turn-now', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED'}
      : {turnId: 'turn-img', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_SENT'}),
    ListQueuedTurns: ({stream}) => respondJson(stream, {
      turns: [{
        turnId: 'queued-img',
        action: {userMessageAction: {userMessage: {text: '排队带图', messageId: 'msg-img', selectedContext: queuedContext}}}
      }],
      queueRevision: 2
    }),
    EditQueuedTurn: ({stream}) => respondJson(stream, {edited: true})
  });
  await daemon.ready;
  const control = createAgentHostControl({home: os.tmpdir(), environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());

  const sent = await control.sendUserMessage({
    sessionId: 'sess-img',
    text: '',
    images: [{mimeType: 'image/png', data: imageData, width: 800, height: 600, name: 'shot.png'}],
    files: [{path: '/tmp/note.md', content: '# note'}],
    extraContext: ['[上传文件] data.pdf\n本地路径：/tmp/data.pdf']
  });
  assert.deepEqual(sent, {turnId: 'turn-img', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_SENT'});
  const action = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  const message = action.body.action.userMessageAction.userMessage;
  assert.equal(message.text, '');
  assert.equal(message.selectedContext.selectedImages.length, 1);
  assert.equal(message.selectedContext.selectedImages[0].mimeType, 'image/png');
  assert.equal(message.selectedContext.selectedImages[0].data, imageData);
  assert.deepEqual(message.selectedContext.selectedImages[0].dimension, {width: 800, height: 600});
  assert.equal(message.selectedContext.selectedImages[0].path, 'shot.png');
  assert.match(message.selectedContext.selectedImages[0].uuid, /^[0-9a-f-]{36}$/);
  assert.deepEqual(message.selectedContext.files, [{path: '/tmp/note.md', content: '# note'}]);
  assert.deepEqual(message.selectedContext.extraContext, ['[上传文件] data.pdf\n本地路径：/tmp/data.pdf']);

  await assert.rejects(() => control.sendUserMessage({sessionId: 'sess-img', text: ''}), /消息内容不能为空/);

  const summary = await control.listQueuedTurns({sessionId: 'sess-img'});
  assert.deepEqual(summary.turns, [{
    turnId: 'queued-img', kind: 'user_message', text: '排队带图', messageId: 'msg-img', mode: '', held: false, attachmentCount: 1
  }]);
  const withContext = await control.listQueuedTurns({sessionId: 'sess-img', includeContext: true});
  assert.deepEqual(withContext.turns[0].selectedContext, queuedContext);

  await control.editQueuedTurn({sessionId: 'sess-img', turnId: 'queued-img', text: '修改后', selectedContext: queuedContext});
  const edit = daemon.calls.filter((call) => call.method === 'EditQueuedTurn').at(-1);
  assert.equal(edit.body.userMessage.text, '修改后');
  assert.deepEqual(edit.body.userMessage.selectedContext, queuedContext);

  await control.sendQueuedTurnNow({sessionId: 'sess-img', turnId: 'queued-img'});
  const resend = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  assert.equal(resend.body.replaceQueuedTurnId, 'queued-img');
  assert.deepEqual(resend.body.action.userMessageAction.userMessage.selectedContext, queuedContext);
});

test('agent host writes bot context as a single subagentSystemReminder string and keeps existing fields', {skip: SKIP}, async (t) => {
  const botContext = '<system_reminder>\n## SOUL.md\n你是 Bot「值班」\n\n## 本次唤醒\n手动\n</system_reminder>';
  const daemon = startFakeDaemon(t, {
    SendAction: ({stream, body}) => respondJson(stream, body?.replaceQueuedTurnId
      ? {turnId: 'turn-now', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED'}
      : {turnId: 'turn-bot', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'}),
    ListSessions: ({stream}) => respondJson(stream, {
      sessions: [{sessionId: 's-bot', requestedModel: {modelId: 'm-bot', parameters: []}}]
    }),
    ListQueuedTurns: ({stream}) => respondJson(stream, {
      turns: [{
        turnId: 'queued-bot',
        action: {userMessageAction: {userMessage: {text: 'queued bot text', messageId: 'msg-bot'}}}
      }],
      queueRevision: 1
    }),
    EditQueuedTurn: ({stream}) => respondJson(stream, {edited: true})
  });
  await daemon.ready;
  const control = createAgentHostControl({home: os.tmpdir(), environment: {}, socketPath: daemon.socket});
  t.after(() => control.close());

  // 带 botContext：单字符串原样写入 subagentSystemReminder，语音/extraContext 等既有字段不受影响
  const sent = await control.sendUserMessage({
    sessionId: 's-bot',
    text: 'hello bot',
    voiceCall: true,
    extraContext: ['[上传文件] data.pdf\n本地路径：/tmp/data.pdf'],
    botContext
  });
  assert.deepEqual(sent, {turnId: 'turn-bot', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'});
  const action = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  const message = action.body.action.userMessageAction.userMessage;
  assert.equal(message.subagentSystemReminder, botContext);
  assert.equal(typeof message.subagentSystemReminder, 'string');
  assert.equal(message.text, 'hello bot');
  assert.equal(message.sentByVoiceCall, true);
  assert.deepEqual(message.selectedContext.extraContext, ['[上传文件] data.pdf\n本地路径：/tmp/data.pdf']);
  // 除 subagentSystemReminder 外不多写任何字段
  assert.deepEqual(Object.keys(message).sort(), ['messageId', 'selectedContext', 'sentByVoiceCall', 'subagentSystemReminder', 'text']);

  // 空串 / 空白 / 非字符串：载荷不含 subagentSystemReminder
  for (const empty of ['', '   \n\t ', null, undefined]) {
    await control.sendUserMessage({sessionId: 's-bot', text: 'no bot', botContext: empty});
    const payload = daemon.calls.filter((call) => call.method === 'SendAction').at(-1).body.action.userMessageAction.userMessage;
    assert.equal(Object.hasOwn(payload, 'subagentSystemReminder'), false);
    assert.deepEqual(Object.keys(payload).sort(), ['messageId', 'text']);
  }

  // 排队消息立即发送：传入的 botContext 同样写入 userMessage；不传/空白不写
  await control.sendQueuedTurnNow({sessionId: 's-bot', turnId: 'queued-bot', botContext});
  const nowCall = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  assert.equal(nowCall.body.delivery, 'AGENT_HOST_SEND_DELIVERY_NOW');
  assert.equal(nowCall.body.action.userMessageAction.userMessage.subagentSystemReminder, botContext);
  assert.equal(typeof nowCall.body.action.userMessageAction.userMessage.subagentSystemReminder, 'string');
  assert.equal(nowCall.body.action.userMessageAction.userMessage.text, 'queued bot text');
  await control.sendQueuedTurnNow({sessionId: 's-bot', turnId: 'queued-bot'});
  const nowPlain = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  assert.equal(Object.hasOwn(nowPlain.body.action.userMessageAction.userMessage, 'subagentSystemReminder'), false);
  await control.sendQueuedTurnNow({sessionId: 's-bot', turnId: 'queued-bot', botContext: '  '});
  const nowBlank = daemon.calls.filter((call) => call.method === 'SendAction').at(-1);
  assert.equal(Object.hasOwn(nowBlank.body.action.userMessageAction.userMessage, 'subagentSystemReminder'), false);

  // 编辑排队消息不写 subagentSystemReminder（发送时由 sendQueuedTurnNow 补）
  await control.editQueuedTurn({sessionId: 's-bot', turnId: 'queued-bot', text: 'edited'});
  const edit = daemon.calls.filter((call) => call.method === 'EditQueuedTurn').at(-1);
  assert.deepEqual(edit.body.userMessage, {text: 'edited'});
  assert.equal(Object.hasOwn(edit.body.userMessage, 'subagentSystemReminder'), false);
});

function startFakeSurfaceDaemon(t, {heartbeat = true} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-surface-'));
  const socket = path.join(dir, 'daemon.sock');
  const calls = [];
  const channels = [];
  const sessions = new Set();
  const server = http2.createServer();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  server.on('stream', (stream, headers) => {
    const method = String(headers[':path'] || '').split('/').pop();
    if (method === 'OpenAgentHostSurfaceChannel') {
      let buffer = Buffer.alloc(0);
      let opened = false;
      stream.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 5) {
          const flags = buffer.readUInt8(0);
          const length = buffer.readUInt32BE(1);
          if (buffer.length < 5 + length) break;
          const payload = buffer.subarray(5, 5 + length).toString('utf8');
          buffer = buffer.subarray(5 + length);
          if (flags & 0x02) continue;
          let body = {};
          try { body = JSON.parse(payload || '{}'); } catch { /* keep empty */ }
          calls.push({method, body, headers});
          if (!opened) {
            opened = true;
            channels.push({stream, body});
            stream.respond({':status': 200, 'content-type': 'application/connect+json'});
            if (heartbeat) stream.write(frame({heartbeat: {epochMs: '1'}}));
          }
        }
      });
      stream.on('error', () => {});
      return;
    }
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      const raw = Buffer.concat(chunks);
      let body = {};
      try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { /* keep empty */ }
      calls.push({method, body, headers});
      if (method === 'RespondAgentHostSurfaceCallback') {
        respondJson(stream, {accepted: true});
      } else {
        stream.respond({':status': 404, 'content-type': 'application/json'});
        stream.end(JSON.stringify({code: 'unimplemented', message: `${method} not stubbed`}));
      }
    });
  });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    for (const session of sessions) {
      try { session.destroy(); } catch { /* ignore */ }
    }
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return {ready, socket, calls, channels, dir};
}

test('agent host surface keepalive holds the channel, answers callbacks and times out without heartbeats', {skip: SKIP}, async (t) => {
  const daemon = startFakeSurfaceDaemon(t);
  await daemon.ready;
  const ready = [];
  const errors = [];
  const ends = [];
  const handle = openAgentHostSurfaceKeepalive(daemon.socket, {
    clientInstanceId: 'magpie-execution-keepalive-test',
    onReady: () => ready.push(Date.now()),
    onError: (error) => errors.push(error),
    onEnd: () => ends.push(Date.now())
  });
  t.after(() => handle.close());
  await waitFor(() => ready.length > 0);
  const initial = daemon.calls.find((call) => call.method === 'OpenAgentHostSurfaceChannel');
  assert.ok(initial, 'surface channel was not opened');
  assert.deepEqual(initial.body, {
    clientInstanceId: 'magpie-execution-keepalive-test',
    handledKinds: ['magpie-keepalive'],
    hookSteps: []
  });

  daemon.channels[0].stream.write(frame({
    invocation: {
      callbackId: 'cb-keepalive-1',
      targetClientInstanceId: 'magpie-execution-keepalive-test',
      agentHostAgentStore: {skillRoots: {}}
    }
  }));
  const answered = await waitFor(() => daemon.calls.find((call) => call.method === 'RespondAgentHostSurfaceCallback'));
  assert.ok(answered, 'unexpected invocation was not answered');
  assert.equal(answered.body.callbackId, 'cb-keepalive-1');
  assert.equal(answered.body.clientInstanceId, 'magpie-execution-keepalive-test');
  assert.equal(answered.body.error.code, 'UNIMPLEMENTED_KIND');
  assert.match(answered.body.error.message, /keepalive/);

  handle.close();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(errors.length, 0);
  assert.equal(ends.length, 0);

  const silent = startFakeSurfaceDaemon(t, {heartbeat: false});
  await silent.ready;
  const timeoutErrors = [];
  const silentHandle = openAgentHostSurfaceKeepalive(silent.socket, {
    clientInstanceId: 'magpie-execution-keepalive-timeout',
    heartbeatTimeoutMs: 60,
    onError: (error) => timeoutErrors.push(error)
  });
  t.after(() => silentHandle.close());
  await waitFor(() => timeoutErrors.length > 0, 1500);
  assert.equal(timeoutErrors.length, 1);
  assert.match(timeoutErrors[0].message, /心跳超时/);
});

test('agent host keepalive wakes the daemon, holds a client channel and reconnects after drops', {skip: SKIP}, async (t) => {
  let currentSocket = '';
  let spawnCalls = 0;
  let openCalls = 0;
  const closed = [];
  const handles = [];
  const logs = [];
  const guard = createAgentHostKeepalive({
    home: os.tmpdir(),
    root: '',
    environment: {},
    platform: 'darwin',
    log: (line) => logs.push(line),
    resolveSocket: () => currentSocket,
    spawnDaemon: () => {
      spawnCalls += 1;
      currentSocket = '/tmp/fake-agent-host.sock';
      return {ok: true, pid: 4321};
    },
    openChannel: (sock, options) => {
      openCalls += 1;
      assert.equal(sock, '/tmp/fake-agent-host.sock');
      assert.match(options.clientInstanceId, /^magpie-execution-keepalive-/);
      const handle = {
        closed: false,
        ready() { options.onReady(); },
        fail(message) { options.onError(new Error(message)); },
        close() { handle.closed = true; closed.push(openCalls); }
      };
      handles.push(handle);
      setTimeout(() => handle.ready(), 0);
      return handle;
    },
    retryMs: [10, 20],
    wakePollMs: 5,
    wakeWaitMs: 100,
    wakeCooldownMs: 1000
  });
  t.after(() => guard.stop());
  guard.start();
  await waitFor(() => guard.status().state === 'connected' && openCalls === 1);
  assert.equal(spawnCalls, 1);
  assert.equal(guard.status().socket, '/tmp/fake-agent-host.sock');
  assert.ok(logs.some((line) => /keepalive connected/.test(line)));

  handles[0].fail('daemon went away');
  await waitFor(() => openCalls === 2 && guard.status().state === 'connected');
  assert.equal(spawnCalls, 1);
  assert.equal(handles[0].closed, true);
  assert.ok(logs.some((line) => /keepalive disconnected/.test(line)));

  guard.stop();
  assert.equal(guard.status().state, 'stopped');
  assert.equal(handles[1].closed, true);
  handles[1].fail('late error after stop');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(guard.status().state, 'stopped');
});

test('agent host keepalive throttles unavailable daemon wake attempts', {skip: SKIP}, async (t) => {
  let spawnCalls = 0;
  let openCalls = 0;
  const logs = [];
  const guard = createAgentHostKeepalive({
    home: os.tmpdir(),
    root: '',
    environment: {},
    platform: 'darwin',
    log: (line) => logs.push(line),
    resolveSocket: () => '',
    spawnDaemon: () => {
      spawnCalls += 1;
      return {ok: false, reason: 'cursor-bundle-not-found'};
    },
    openChannel: () => {
      openCalls += 1;
      throw new Error('must not open without a socket');
    },
    retryMs: [10],
    wakeUnavailableMs: 1000,
    wakeCooldownMs: 20
  });
  t.after(() => guard.stop());
  guard.start();
  await waitFor(() => spawnCalls === 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(spawnCalls, 1);
  assert.equal(openCalls, 0);
  assert.equal(guard.status().state, 'waiting');
  assert.ok(logs.some((line) => /暂不可用（cursor-bundle-not-found）/.test(line)));
  guard.stop();
});

test('agent host build comparison follows Cursor commit, version and build date rules', () => {
  const real = '7dd8d6c50e5b31703f6680c0f888041fe403ee92';
  const app = {version: '3.37.9', commit: real, commitLastCharacter: '0', date: '2026-12-30T18:43:50.055Z'};
  assert.equal(compareAgentHostBuilds({cursorVersion: '3.36.17', commit: real}, app), 'same');
  // product.json keeps only commit with its last character rewritten to
  // commitLastCharacter; the daemon reports the real commit.
  const rewritten = {version: '3.37.9', commit: `${real.slice(0, -1)}0`, commitLastCharacter: '0', date: app.date};
  assert.equal(compareAgentHostBuilds({cursorVersion: '3.37.9', commit: real}, rewritten), 'same');
  assert.equal(compareAgentHostBuilds({cursorVersion: '3.36.17', commit: 'be9b735cfbfa6dbd3e7a13d4dc8ec8b7f98e3d6e'}, app), 'older');
  assert.equal(compareAgentHostBuilds({cursorVersion: '3.38.0', commit: 'ffff'}, app), 'newer');
  // Same version, different build cut: fall back to the build date.
  assert.equal(compareAgentHostBuilds({cursorVersion: '3.37.9', commit: 'aaaa', buildDate: '2026-12-30T18:27:40.000Z'}, app), 'older');
  assert.equal(compareAgentHostBuilds({cursorVersion: '3.37.9', commit: 'aaaa', buildDate: '2026-12-30T19:00:00.000Z'}, app), 'newer');
  assert.equal(compareAgentHostBuilds({cursorVersion: '3.37.9', commit: 'aaaa'}, app), 'unknown');
  assert.equal(compareAgentHostBuilds(null, app), 'unknown');
  assert.equal(compareAgentHostBuilds({cursorVersion: '3.37.9'}, {}), 'unknown');
});

test('agent host build readers accept the macOS product.json layout and daemon.json', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-build-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'be9b735cfbfa6dbd3e7a13d4dc8ec8b7f98e3d6e', buildDate: '2026-12-30T01:37:23.000Z', hostname: 'host.local', built: true},
    app: {version: '3.37.9', commit: '7dd8d6c50e5b31703f6680c0f888041fe403ee90', realCommit: '7dd8d6c50e5b31703f6680c0f888041fe403ee92', commitLastCharacter: '0', date: '2026-12-30T18:43:50.055Z'}
  });
  const app = readCursorAppBuild(files.appRoot);
  assert.equal(app.version, '3.37.9');
  assert.equal(app.commit, '7dd8d6c50e5b31703f6680c0f888041fe403ee92');
  const daemon = readAgentHostDaemonBuild(files.daemonRoot);
  assert.equal(daemon.pid, 4242);
  assert.equal(daemon.cursorVersion, '3.36.17');
  assert.equal(readCursorAppBuild(path.join(base, 'missing')), null);
  fs.writeFileSync(files.daemonFile, JSON.stringify({pid: 1, built: true}), 'utf8');
  assert.equal(readAgentHostDaemonBuild(files.daemonRoot), null);
});

test('agent host daemon reconcile plan only selects a strictly older daemon process', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-plan-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  let cases = 0;
  const write = (daemon, app) => writeAgentHostBuilds(fs.mkdtempSync(path.join(base, `case-${cases += 1}-`)), {daemon, app});
  const app = {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'};
  const older = {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', hostname: 'host.local', built: true};
  const options = (files, extra = {}) => ({
    home: base,
    environment: {},
    platform: 'darwin',
    appPath: files.appRoot,
    socketPath: files.sessionSocket,
    daemonPids: () => [4242],
    hostname: 'host.local',
    ...extra
  });
  const same = write({...older, cursorVersion: '3.37.9', commit: 'bbbb2222'}, app);
  assert.equal(planAgentHostDaemonReconcile(options(same)).action, 'none');
  const stale = write(older, app);
  const plan = planAgentHostDaemonReconcile(options(stale));
  assert.equal(plan.action, 'replace');
  assert.equal(plan.pid, 4242);
  assert.equal(plan.daemon.cursorVersion, '3.36.17');
  assert.equal(plan.daemonRoot, stale.daemonRoot);
  assert.equal(planAgentHostDaemonReconcile(options(stale, {daemonPids: () => [9999]})).reason, 'daemon-pid-not-running');
  assert.equal(planAgentHostDaemonReconcile(options(stale, {environment: {MOLTEN_GLASS_DAEMON_DIR: base}})).reason, 'custom-daemon-dir');
  assert.equal(planAgentHostDaemonReconcile(options(stale, {environment: {CURSOR_BRIDGE_AGENT_HOST_SOCKET: stale.sessionSocket}})).reason, 'custom-daemon-dir');
  assert.equal(planAgentHostDaemonReconcile(options(stale, {platform: 'win32'})).reason, 'unsupported-platform');
  assert.equal(planAgentHostDaemonReconcile(options(stale, {appPath: path.join(base, 'missing-app')})).reason, 'app-build-unreadable');
  assert.equal(planAgentHostDaemonReconcile(options(stale, {hostname: 'another-host'})).reason, 'other-host');
  assert.equal(planAgentHostDaemonReconcile(options(stale, {socketPath: ''})).reason, 'no-socket');
  const newer = write({...older, cursorVersion: '3.38.0', commit: 'cccc3333'}, app);
  assert.equal(planAgentHostDaemonReconcile(options(newer)).action, 'none');
});

test('agent host daemon reconcile stops an idle older daemon and starts the current app build', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-reconcile-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', hostname: 'host.local', built: true},
    app: {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'}
  });
  const rpcCalls = [];
  const spawnCalls = [];
  const events = [];
  let alive = true;
  const result = await reconcileAgentHostDaemonBuild({
    home: base,
    environment: {},
    platform: 'darwin',
    socketPath: files.sessionSocket,
    appPath: files.appRoot,
    daemonPids: () => [4242],
    hostname: 'host.local',
    rpc: async (sock, method, body, options) => {
      events.push('rpc');
      rpcCalls.push({sock, method, body, options});
      alive = false; // the daemon exits right after accepting the stop
      return {shutdownScheduled: true};
    },
    isAlive: () => alive,
    spawnDaemon: (options) => { spawnCalls.push(options); return {ok: true, pid: 5555}; },
    terminate: () => { throw new Error('must not signal an idle daemon'); },
    onShutdownAccepted: () => events.push('accepted'),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    stopWaitMs: 50,
    pollMs: 5
  });
  assert.equal(result.action, 'replaced');
  assert.equal(result.pid, 5555);
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].sock, files.sessionSocket);
  assert.equal(rpcCalls[0].method, 'ShutdownDaemon');
  assert.equal(rpcCalls[0].body.onlyIfIdle, true);
  assert.equal(rpcCalls[0].body.onlyIfNoRunningWork, true);
  assert.equal('onlyIfNoOtherClient' in rpcCalls[0].body, false);
  assert.equal(rpcCalls[0].body.requesterClientInstanceId, undefined);
  assert.match(rpcCalls[0].body.reason, /replace stale daemon/);
  assert.deepEqual(events, ['rpc', 'accepted']);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].socketPath, files.sessionSocket);
});

test('agent host daemon reconcile keeps the daemon when it refuses because work is running', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-reconcile-busy-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', built: true},
    app: {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'}
  });
  let spawnCalls = 0;
  let accepted = 0;
  const result = await reconcileAgentHostDaemonBuild({
    home: base,
    environment: {},
    platform: 'darwin',
    socketPath: files.sessionSocket,
    appPath: files.appRoot,
    daemonPids: () => [4242],
    hostname: 'host.local',
    rpc: async () => {
      throw Object.assign(new Error('ShutdownDaemon(only_if_idle=true) refused: running_session_count=1'), {rpcCode: 'failed_precondition'});
    },
    isAlive: () => true,
    spawnDaemon: () => { spawnCalls += 1; return {ok: true, pid: 5555}; },
    terminate: () => { throw new Error('must not signal a busy daemon'); },
    onShutdownAccepted: () => { accepted += 1; },
    sleep: async () => {}
  });
  assert.equal(result.action, 'waiting');
  assert.match(result.reason, /refused/);
  assert.equal(spawnCalls, 0);
  assert.equal(accepted, 0);
});

test('agent host daemon reconcile signals a daemon that ignores an accepted stop', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-reconcile-sigterm-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', built: true},
    app: {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'}
  });
  let clock = 0;
  let alive = true;
  const signals = [];
  const result = await reconcileAgentHostDaemonBuild({
    home: base,
    environment: {},
    platform: 'darwin',
    socketPath: files.sessionSocket,
    appPath: files.appRoot,
    daemonPids: () => [4242],
    hostname: 'host.local',
    rpc: async () => ({shutdownScheduled: true}),
    isAlive: () => alive,
    terminate: (pid, signal) => { signals.push(`${pid}:${signal}`); alive = false; },
    spawnDaemon: () => ({ok: true, pid: 777}),
    log: () => {},
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    stopWaitMs: 30,
    stopSignalMs: 30,
    pollMs: 10
  });
  assert.equal(result.action, 'replaced');
  assert.equal(result.pid, 777);
  assert.deepEqual(signals, ['4242:SIGTERM']);
});

test('agent host daemon reconcile gives up when the daemon never exits', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-reconcile-timeout-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', built: true},
    app: {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'}
  });
  let clock = 0;
  const signals = [];
  const result = await reconcileAgentHostDaemonBuild({
    home: base,
    environment: {},
    platform: 'darwin',
    socketPath: files.sessionSocket,
    appPath: files.appRoot,
    daemonPids: () => [4242],
    hostname: 'host.local',
    rpc: async () => ({shutdownScheduled: true}),
    isAlive: () => true,
    terminate: (pid, signal) => { signals.push(`${pid}:${signal}`); },
    spawnDaemon: () => { throw new Error('must not spawn while the old daemon is alive'); },
    log: () => {},
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    stopWaitMs: 30,
    stopSignalMs: 30,
    pollMs: 10
  });
  assert.equal(result.action, 'waiting');
  assert.equal(result.reason, 'stop-timeout');
  assert.deepEqual(signals, ['4242:SIGTERM']);
});

test('agent host daemon reconcile adopts a newer daemon that another client already started', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-reconcile-adopt-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const app = {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'};
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', built: true},
    app
  });
  const result = await reconcileAgentHostDaemonBuild({
    home: base,
    environment: {},
    platform: 'darwin',
    socketPath: files.sessionSocket,
    appPath: files.appRoot,
    daemonPids: () => [4242],
    hostname: 'host.local',
    rpc: async () => {
      fs.writeFileSync(files.daemonFile, JSON.stringify({pid: 8888, cursorVersion: '3.37.9', commit: 'bbbb2222', built: true}), 'utf8');
      return {shutdownScheduled: true};
    },
    isAlive: () => false,
    spawnDaemon: () => { throw new Error('must not spawn when a matching daemon already answers'); },
    terminate: () => { throw new Error('must not signal an already exited daemon'); },
    sleep: async () => {}
  });
  assert.equal(result.action, 'replaced');
  assert.equal(result.reason, 'started-by-app');
  assert.equal(result.pid, 8888);
});

test('agent host daemon reconcile reports a spawn failure without crashing', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-reconcile-spawn-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', built: true},
    app: {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'}
  });
  const result = await reconcileAgentHostDaemonBuild({
    home: base,
    environment: {},
    platform: 'darwin',
    socketPath: files.sessionSocket,
    appPath: files.appRoot,
    daemonPids: () => [4242],
    hostname: 'host.local',
    rpc: async () => ({shutdownScheduled: true}),
    isAlive: () => false,
    spawnDaemon: () => ({ok: false, reason: 'cursor-bundle-not-found'}),
    terminate: () => {},
    sleep: async () => {}
  });
  assert.equal(result.action, 'failed');
  assert.equal(result.reason, 'cursor-bundle-not-found');
});

test('agent host keepalive leaves a matching daemon build alone', {skip: SKIP}, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-keepalive-build-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.37.9', commit: 'bbbb2222', built: true},
    app: {version: '3.37.9', realCommit: 'bbbb2222'}
  });
  let reconcileCalls = 0;
  let openCalls = 0;
  const handles = [];
  const guard = createAgentHostKeepalive({
    home: base,
    root: '',
    environment: {},
    platform: 'darwin',
    appPath: files.appRoot,
    resolveSocket: () => files.sessionSocket,
    daemonPids: () => [4242],
    reconcileDaemon: async () => { reconcileCalls += 1; return {action: 'waiting', reason: 'should not run'}; },
    openChannel: (sock, options) => {
      openCalls += 1;
      const handle = {
        closed: false,
        ready() { options.onReady(); },
        fail(message) { options.onError(new Error(message)); },
        close() { handle.closed = true; }
      };
      handles.push(handle);
      setTimeout(() => handle.ready(), 0);
      return handle;
    },
    retryMs: [10],
    wakePollMs: 5,
    wakeWaitMs: 50
  });
  t.after(() => guard.stop());
  guard.start();
  await waitFor(() => guard.status().state === 'connected');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(reconcileCalls, 0);
  assert.equal(openCalls, 1);
  assert.equal(handles[0].closed, false);
});

test('agent host keepalive reconciles an older daemon build and reconnects to the restarted one', {skip: SKIP}, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-keepalive-build-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', built: true},
    app: {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'}
  });
  const reconcileCalls = [];
  const handles = [];
  const logs = [];
  let openCalls = 0;
  const guard = createAgentHostKeepalive({
    home: base,
    root: '',
    environment: {},
    platform: 'darwin',
    appPath: files.appRoot,
    resolveSocket: () => files.sessionSocket,
    daemonPids: () => [4242],
    log: (line) => logs.push(line),
    reconcileDaemon: async (options) => {
      reconcileCalls.push(options);
      options.onShutdownAccepted?.();
      return {action: 'replaced', pid: 5555, from: options.plan.daemon, to: options.plan.app};
    },
    openChannel: (sock, options) => {
      openCalls += 1;
      const handle = {
        closed: false,
        ready() { options.onReady(); },
        fail(message) { options.onError(new Error(message)); },
        close() { handle.closed = true; }
      };
      handles.push(handle);
      setTimeout(() => handle.ready(), 0);
      return handle;
    },
    retryMs: [10],
    wakePollMs: 5,
    wakeWaitMs: 200
  });
  t.after(() => guard.stop());
  guard.start();
  await waitFor(() => reconcileCalls.length === 1 && openCalls === 2 && guard.status().state === 'connected');
  assert.equal(handles[0].closed, true, 'the keepalive channel is released before the daemon stops');
  assert.equal(handles[1].closed, false);
  assert.equal(reconcileCalls[0].plan.daemon.cursorVersion, '3.36.17');
  assert.equal(reconcileCalls[0].plan.app.version, '3.37.9');
  assert.ok(logs.some((line) => /已按新版应用重建/.test(line)));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(reconcileCalls.length, 1, 'version checks are throttled after reconciling');
});

test('agent host keepalive keeps its channel when the daemon refuses the version replace', {skip: SKIP}, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-keepalive-build-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const files = writeAgentHostBuilds(base, {
    daemon: {pid: 4242, cursorVersion: '3.36.17', commit: 'aaaa1111', buildDate: '2026-12-30T01:37:23.000Z', built: true},
    app: {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'}
  });
  const reconcileCalls = [];
  const handles = [];
  const logs = [];
  let openCalls = 0;
  const guard = createAgentHostKeepalive({
    home: base,
    root: '',
    environment: {},
    platform: 'darwin',
    appPath: files.appRoot,
    resolveSocket: () => files.sessionSocket,
    daemonPids: () => [4242],
    log: (line) => logs.push(line),
    reconcileDaemon: async (options) => {
      reconcileCalls.push(options);
      return {action: 'waiting', reason: 'ShutdownDaemon(only_if_idle=true) refused'};
    },
    openChannel: (sock, options) => {
      openCalls += 1;
      const handle = {
        closed: false,
        ready() { options.onReady(); },
        fail(message) { options.onError(new Error(message)); },
        close() { handle.closed = true; }
      };
      handles.push(handle);
      setTimeout(() => handle.ready(), 0);
      return handle;
    },
    retryMs: [10],
    wakePollMs: 5,
    wakeWaitMs: 50
  });
  t.after(() => guard.stop());
  guard.start();
  await waitFor(() => reconcileCalls.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(handles[0].closed, false, 'a refused replace must not drop the keepalive channel');
  assert.equal(openCalls, 1);
  assert.equal(guard.status().state, 'connected');
  assert.ok(logs.some((line) => /暂不可替换/.test(line)));
});

test('agent host daemon identity matches the Cursor app molten-glass contract', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-identity-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const real = '7dd8d6c50e5b31703f6680c0f888041fe403ee92';
  const files = writeAgentHostBuilds(base, {app: {version: '3.37.9', realCommit: real, date: '2026-12-30T18:43:50.055Z'}});
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const rg = path.join(files.appRoot, 'Contents', 'Resources', 'app', 'node_modules', '@cursor', `ripgrep-darwin-${arch}`, 'bin', 'rg');
  const helper = path.join(files.appRoot, 'Contents', 'Resources', 'app', 'resources', 'helpers', 'cursorsandbox');
  for (const file of [rg, helper]) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, 'x');
  }
  const identity = buildAgentHostDaemonIdentity({
    appPath: files.appRoot,
    home: base,
    environment: {},
    platform: 'darwin',
    sandboxHelper: helper,
    httpCompatibility: 'http2'
  });
  assert.equal(identity,
    `molten-glass:3.37.9:${real}:rg`
    + ':--conversation-state-layout:linear:--detached:--end-command-groups-at-exit:on:--canvas-kit:cursor-pages'
    + ':--turn-mode-read-only:on:--trusted-workspaces:on:--third-party-extensibility:off:--sandbox-helper:--metrics'
    + `:--sandbox-helper:${fs.realpathSync(helper)}`);
  // HTTP/1.1 compatibility comes from the two Cursor settings keys.
  const settingsDir = path.join(base, 'Library', 'Application Support', 'Cursor', 'User');
  fs.mkdirSync(settingsDir, {recursive: true});
  fs.writeFileSync(path.join(settingsDir, 'settings.json'), JSON.stringify({'cursor.general.disableHttp2': true}), 'utf8');
  const http11 = buildAgentHostDaemonIdentity({
    appPath: files.appRoot, home: base, environment: {}, platform: 'darwin', sandboxHelper: helper
  });
  assert.match(http11, /--third-party-extensibility:off:--http-compatibility:http1\.1:--sandbox-helper:--metrics/);
  // No ripgrep bundle -> no :rg suffix on the bundle key.
  fs.rmSync(rg);
  const noRg = buildAgentHostDaemonIdentity({
    appPath: files.appRoot, home: base, environment: {}, platform: 'darwin', sandboxHelper: helper, httpCompatibility: 'http2'
  });
  assert.ok(noRg.startsWith(`molten-glass:3.37.9:${real}:--conversation-state-layout:linear:--detached:`));
  // No sandbox helper -> neither the contract flag nor the launcher extra.
  const bare = buildAgentHostDaemonIdentity({
    appPath: files.appRoot, home: base, environment: {}, platform: 'darwin', httpCompatibility: 'http2'
  });
  assert.ok(bare.endsWith(':--third-party-extensibility:off:--metrics'));
  assert.equal(bare.includes('--sandbox-helper'), false);
});

test('agent host daemon identity cache is reused only for the same app build', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-identity-cache-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const root = path.join(base, 'root');
  const files = writeAgentHostBuilds(base, {app: {version: '3.37.9', realCommit: 'bbbb2222', date: '2026-12-30T18:43:50.055Z'}});
  fs.mkdirSync(path.join(root, 'data'), {recursive: true});
  const cached = 'molten-glass:3.37.9:bbbb2222:rg:--from-app';
  const cacheFile = path.join(root, 'data', 'agent-host-daemon-identity.json');
  fs.writeFileSync(cacheFile, JSON.stringify({version: '3.37.9', commit: 'bbbb2222', identity: cached}), 'utf8');
  assert.equal(agentHostDaemonIdentityForSpawn({home: base, root, environment: {}, platform: 'darwin', appPath: files.appRoot}), cached);
  fs.writeFileSync(cacheFile, JSON.stringify({version: '3.36.17', commit: 'aaaa1111', identity: cached}), 'utf8');
  const rebuilt = agentHostDaemonIdentityForSpawn({home: base, root, environment: {}, platform: 'darwin', appPath: files.appRoot});
  assert.match(rebuilt, /^molten-glass:3\.37\.9:bbbb2222:--conversation-state-layout:linear:--detached:/);
});

test('agent host identity remembers what the Cursor app gave its own daemon', {skip: SKIP}, async (t) => {
  const daemon = startFakeDaemon(t, {
    GetDaemonInfo: ({stream}) => respondJson(stream, {buildIdentity: 'molten-glass:3.37.9:bbbb2222:rg:--contract'})
  });
  await daemon.ready;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-identity-remember-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const appBuild = {version: '3.37.9', commit: 'bbbb2222'};
  const saved = await rememberAgentHostDaemonIdentity({root, socketPath: daemon.socket, appBuild});
  assert.equal(saved, 'molten-glass:3.37.9:bbbb2222:rg:--contract');
  const data = JSON.parse(fs.readFileSync(path.join(root, 'data', 'agent-host-daemon-identity.json'), 'utf8'));
  assert.equal(data.identity, saved);
  assert.equal(data.version, '3.37.9');
  assert.equal(data.commit, 'bbbb2222');
  // A daemon the bridge itself started carries no app identity: nothing is cached.
  const other = startFakeDaemon(t, {
    GetDaemonInfo: ({stream}) => respondJson(stream, {buildIdentity: '1.0.0+start:4242'})
  });
  await other.ready;
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-identity-remember2-'));
  t.after(() => fs.rmSync(root2, {recursive: true, force: true}));
  assert.equal(await rememberAgentHostDaemonIdentity({root: root2, socketPath: other.socket, appBuild}), '');
  assert.equal(fs.existsSync(path.join(root2, 'data', 'agent-host-daemon-identity.json')), false);
});

test('agent host daemon spawn injects the identity the Cursor app accepts', {skip: SKIP}, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-spawn-identity-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const home = path.join(base, 'home');
  const app = path.join(base, 'Cursor.app');
  const resApp = path.join(app, 'Contents', 'Resources', 'app');
  const nodePath = path.join(resApp, 'resources', 'helpers', 'node');
  const daemonScript = path.join(resApp, 'extensions', 'cursor-agent-host', 'dist', 'agent-host-daemon', 'dist', 'bin', 'daemon.cjs');
  const sandboxHelper = path.join(resApp, 'resources', 'helpers', 'cursorsandbox');
  for (const file of [nodePath, daemonScript, sandboxHelper]) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, 'x');
  }
  fs.writeFileSync(path.join(resApp, 'product.json'), JSON.stringify({
    version: '3.37.9',
    realCommit: '7dd8d6c50e5b31703f6680c0f888041fe403ee92'
  }), 'utf8');
  let captured = null;
  const result = spawnAgentHostDaemon({
    home,
    root: '',
    environment: {PATH: '/usr/bin'},
    platform: 'darwin',
    appPath: app,
    spawnImpl: (command, args, options) => {
      captured = {command, args, options};
      return {pid: 4243, on() {}, unref() {}};
    }
  });
  assert.equal(result.ok, true);
  const identity = captured.options.env.AGENT_HOST_DAEMON_BUILD_IDENTITY;
  assert.match(identity, /^molten-glass:3\.37\.9:7dd8d6c50e5b31703f6680c0f888041fe403ee92:--conversation-state-layout:linear:--detached:/);
  assert.match(identity, /--sandbox-helper:--metrics:--sandbox-helper:/);
});

test('agent host daemon spawn builds a detached Cursor launch with the bridge proxy environment', {skip: SKIP}, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-spawn-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const home = path.join(base, 'home');
  const root = path.join(base, 'bridge');
  const app = path.join(base, 'FakeCursor.app');
  const resApp = path.join(app, 'Contents', 'Resources', 'app');
  const nodePath = path.join(resApp, 'resources', 'helpers', 'node');
  const daemonScript = path.join(resApp, 'extensions', 'cursor-agent-host', 'dist', 'agent-host-daemon', 'dist', 'bin', 'daemon.cjs');
  const sandboxHelper = path.join(resApp, 'resources', 'helpers', 'cursorsandbox');
  for (const file of [nodePath, daemonScript, sandboxHelper]) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, 'x');
  }
  fs.mkdirSync(path.join(root, 'data', 'ca'), {recursive: true});
  fs.writeFileSync(path.join(root, 'data', 'ca', 'ca.crt'), 'CA');
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'connected', proxy: 'http://127.0.0.1:58160'}));
  let captured = null;
  const spawnImpl = (command, args, options) => {
    captured = {command, args, options};
    return {pid: 4242, on() {}, unref() {}};
  };
  const result = spawnAgentHostDaemon({
    home,
    root,
    environment: {PATH: '/usr/bin'},
    platform: 'darwin',
    appPath: app,
    spawnImpl
  });
  assert.equal(result.ok, true);
  assert.equal(result.pid, 4242);
  assert.equal(captured.command, nodePath);
  const daemonRoot = path.join(home, '.grok', 'agent-host-daemon');
  assert.equal(result.daemonRoot, daemonRoot);
  const argAfter = (flag) => captured.args[captured.args.indexOf(flag) + 1];
  assert.ok(captured.args.includes('--detached'));
  assert.equal(argAfter('--listen'), `unix://${path.join(daemonRoot, 'daemon.sock')}`);
  assert.equal(argAfter('--blobs-dir'), daemonRoot);
  assert.equal(argAfter('--agents-dir'), daemonRoot);
  assert.equal(argAfter('--third-party-extensibility'), 'off');
  assert.equal(argAfter('--sandbox-helper'), sandboxHelper);
  assert.ok(captured.args.includes('--metrics'));
  assert.ok(captured.args.includes('--process-metrics'));
  assert.ok(captured.args.includes('--link-shared-payment-token-log-redaction'));
  assert.equal(captured.options.detached, true);
  assert.equal(captured.options.cwd, path.join(daemonRoot, 'daemon-cwd'));
  assert.equal(captured.options.env.HOME, home);
  assert.equal(captured.options.env.HTTPS_PROXY, 'http://127.0.0.1:58160');
  assert.equal(captured.options.env.https_proxy, 'http://127.0.0.1:58160');
  assert.equal(captured.options.env.NODE_USE_ENV_PROXY, '1');
  assert.equal(captured.options.env.NODE_EXTRA_CA_CERTS, path.join(root, 'data', 'ca', 'ca.crt'));
  assert.equal(captured.options.env.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.equal(captured.options.env.NODE_COMPILE_CACHE, path.join(daemonRoot, 'node-compile-cache'));
  assert.equal(captured.options.stdio[0], 'ignore');
  assert.equal(typeof captured.options.stdio[1], 'number');
  assert.equal(captured.options.stdio[1], captured.options.stdio[2]);
  assert.ok(fs.existsSync(path.join(daemonRoot, 'daemon.log')));
});

test('agent host daemon spawn ignores a disconnected lastProxy', {skip: SKIP}, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-spawn-off-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const home = path.join(base, 'home');
  const root = path.join(base, 'bridge');
  const app = path.join(base, 'FakeCursor.app');
  const resApp = path.join(app, 'Contents', 'Resources', 'app');
  const nodePath = path.join(resApp, 'resources', 'helpers', 'node');
  const daemonScript = path.join(resApp, 'extensions', 'cursor-agent-host', 'dist', 'agent-host-daemon', 'dist', 'bin', 'daemon.cjs');
  for (const file of [nodePath, daemonScript]) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, 'x');
  }
  // status.json keeps lastProxy after a disconnect for port reuse; it must
  // not be injected into a daemon spawned while disconnected (issue #52).
  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({state: 'disconnected', lastProxy: 'http://127.0.0.1:58160'}));
  let captured = null;
  const spawnImpl = (command, args, options) => {
    captured = {options};
    return {pid: 4242, on() {}, unref() {}};
  };
  const result = spawnAgentHostDaemon({home, root, environment: {PATH: '/usr/bin'}, platform: 'darwin', appPath: app, spawnImpl});
  assert.equal(result.ok, true);
  assert.equal(captured.options.env.HTTPS_PROXY, undefined);
  assert.equal(captured.options.env.https_proxy, undefined);
  assert.equal(captured.options.env.NODE_USE_ENV_PROXY, undefined);
});

test('agent host daemon spawn refuses unsupported platforms and custom daemon roots', () => {
  assert.deepEqual(
    spawnAgentHostDaemon({platform: 'win32', environment: {}}),
    {ok: false, reason: 'unsupported-platform'}
  );
  assert.deepEqual(
    spawnAgentHostDaemon({platform: 'darwin', environment: {CURSOR_BRIDGE_AGENT_HOST_SOCKET: '/tmp/custom.sock'}}),
    {ok: false, reason: 'custom-daemon-dir'}
  );
  assert.deepEqual(
    spawnAgentHostDaemon({platform: 'darwin', environment: {MOLTEN_GLASS_DAEMON_DIR: '/tmp/custom'}}),
    {ok: false, reason: 'custom-daemon-dir'}
  );
});

function makeAuthTestJwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({alg: 'HS256', typ: 'JWT'})}.${encode(payload)}.signature`;
}

test('agent host repairs a daemon that started without auth by pushing the local Cursor credential', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const token = makeAuthTestJwt({sub: 'user-1', iat: 1790000000, exp: 1890000000});
  let authed = false;
  const daemon = startFakeDaemon(t, {
    ListModels: ({stream}) => {
      if (!authed) return respondJson(stream, {code: 'failed_precondition', message: 'listing models needs an access token'});
      respondJson(stream, {models: [{modelId: 'm1', displayName: 'Model One', variants: []}]});
    },
    UpdateDaemonAuth: ({body, stream}) => {
      if (body?.accessToken === token) {
        authed = true;
        return respondJson(stream, {accepted: true, privacyMode: 'PRIVACY_MODE_NO_TRAINING'});
      }
      respondJson(stream, {accepted: false, rejectionReason: 'access token rejected'});
    }
  });
  await daemon.ready;
  const logs = [];
  const control = createAgentHostControl({
    home,
    environment: {},
    socketPath: daemon.socket,
    readAuthToken: async () => ({token, expMs: 1890000000 * 1000}),
    log: (line) => logs.push(String(line))
  });
  t.after(() => control.close());

  const options = await control.options({});
  assert.equal(options.error, '');
  assert.deepEqual(options.models.map((model) => model.id), ['m1']);
  const methods = daemon.calls.map((call) => call.method);
  assert.deepEqual(methods.slice(0, 3), ['ListModels', 'UpdateDaemonAuth', 'ListModels']);
  const push = daemon.calls.find((call) => call.method === 'UpdateDaemonAuth').body;
  assert.equal(push.accessToken, token);
  assert.equal(push.clientInstanceId, 'magpie-cursor-bridge-auth-repair');
  assert.equal(push.issuedAtMs, String(1790000000 * 1000));
  assert.equal(push.expiresAtMs, String(1890000000 * 1000));
  assert.equal(push.signedOut, false);
  assert.ok(logs.some((line) => line.includes('auth repaired')));
});

test('agent host auth repair reads the local credential once per cooldown when none is available', {skip: SKIP}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-home-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const daemon = startFakeDaemon(t, {
    ListModels: ({stream}) => respondJson(stream, {code: 'failed_precondition', message: 'listing models needs an access token'})
  });
  await daemon.ready;
  let reads = 0;
  const logs = [];
  const control = createAgentHostControl({
    home,
    environment: {},
    socketPath: daemon.socket,
    readAuthToken: async () => { reads += 1; throw new Error('no credential'); },
    log: (line) => logs.push(String(line))
  });
  t.after(() => control.close());

  const first = await control.options({});
  assert.match(first.error, /listing models needs an access token/);
  const second = await control.options({});
  assert.match(second.error, /listing models needs an access token/);
  assert.equal(reads, 1);
  assert.equal(daemon.calls.filter((call) => call.method === 'UpdateDaemonAuth').length, 0);
  assert.ok(logs.some((line) => line.includes('auth repair failed')));
});
