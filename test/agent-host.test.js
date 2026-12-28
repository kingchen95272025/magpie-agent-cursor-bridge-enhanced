import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import {createAgentHostControl, AGENT_MODES, agentHostWindowsPipe, agentHostSocketCandidates, windowsAgentHostPipeCandidates, findAgentHostSocket} from '../control/agent-host.js';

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
        status: 'AGENT_HOST_SESSION_STATUS_RUNNING',
        runningTurnId: 'turn-9',
        requestedModel: {modelId: 'm-follow', parameters: [{id: 'context', value: '1m'}]}
      }]
    }),
    InterruptTurn: ({stream}) => respondJson(stream, {interrupted: true}),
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
  assert.equal(found.interactions.length, 1);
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
