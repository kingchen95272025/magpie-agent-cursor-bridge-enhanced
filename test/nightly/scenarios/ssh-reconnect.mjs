import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {createRemoteSshManager} from '../../../lib/remote-ssh.js';
import {classify} from '../../../control/diagnostics.js';
import {createIsolatedEnvironment} from '../../harness/env.mjs';
import {
  assert,
  createRealEngine,
  databaseIntegrity,
  sleep,
  sqliteJson,
  textReply,
  untestedCommon
} from './helpers.mjs';
import {startRun} from '../../harness/connect-client.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeSpawn() {
  const calls = [];
  const children = [];
  const spawnProcess = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 5100 + children.length;
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      child.emit('exit', 0, null);
    };
    calls.push({command, args, options, child});
    children.push(child);
    return child;
  };
  return {spawnProcess, calls, children};
}

// C6 simulated: (a) an SSH tunnel drop/cancel followed by a client retry with
// the same message id does not duplicate the user message; (b) the remote SSH
// tunnel manager reconnects with bounded state/timeline and never spawns a
// second tunnel for one host; (c) diagnostics separate upstream, client and
// bridge failure classes.
export default {
  id: 'ssh-reconnect',
  title: 'SSH tunnel reconnect, retry idempotency and layered diagnostics (C6)',
  async run() {
    const samples = [];
    const untested = [...untestedCommon];
    const env = createIsolatedEnvironment(null, {prefix: 'cursor-bridge-nightly-ssh-'});
    try {
      // ---- (b) remote SSH tunnel manager lifecycle ----
      const caDir = path.join(env.root, 'data', 'ca');
      fs.mkdirSync(caDir, {recursive: true});
      fs.writeFileSync(path.join(caDir, 'ca.crt'), 'CA-CERT');
      const {spawnProcess, calls, children} = fakeSpawn();
      const timeline = [];
      let clock = 1000;
      const manager = createRemoteSshManager({
        root: env.root,
        caFile: path.join(caDir, 'ca.crt'),
        findSsh: () => '/usr/bin/ssh',
        spawnProcess,
        runSsh: async () => ({code: 0, stdout: '', stderr: ''}),
        recordEvent: (event) => timeline.push(event),
        now: () => clock,
        log: () => {}
      });
      try {
        const settings = {remoteSsh: {hosts: ['gpu'], port: 18672}};
        const proxy = 'http://127.0.0.1:18671';
        manager.reconcile({settings, proxy});
        assert(calls.length === 1, `initial tunnel spawned: ${calls.length}`);
        children[0].emit('spawn');
        await tick();
        let state = manager.readState();
        assert(state.hosts.gpu.status === 'running', `initial tunnel state: ${state.hosts.gpu.status}`);
        assert(state.hosts.gpu.synced === true, 'remote profile synced');
        const firstArgs = calls[0].args.slice(-4);

        // Simulate an SSH drop.
        children[0].stderr.write('Connection reset by peer\n');
        children[0].emit('exit', 255, null);
        await tick();
        state = manager.readState();
        assert(state.hosts.gpu.status === 'error', `dropped tunnel state: ${state.hosts.gpu.status}`);
        assert(
          timeline.some((event) => event.event === 'tunnel-failed' && event.host === 'gpu'),
          'timeline records the tunnel failure'
        );

        // A reconcile before the backoff expires must not spawn another tunnel.
        manager.reconcile({settings, proxy});
        assert(calls.length === 1, `no tunnel respawn during backoff: ${calls.length}`);
        clock += 60000;
        manager.reconcile({settings, proxy});
        assert(calls.length === 2, `tunnel reconnects after backoff: ${calls.length}`);
        assert(
          JSON.stringify(calls[1].args.slice(-4)) === JSON.stringify(firstArgs),
          'reconnected tunnel keeps the same forwarding target'
        );
        children[1].emit('spawn');
        await tick();
        state = manager.readState();
        assert(state.hosts.gpu.status === 'running', `reconnected tunnel state: ${state.hosts.gpu.status}`);
        assert(state.hosts.gpu.pid === children[1].pid, 'state reports the new tunnel pid');
        assert(
          timeline.some((event) => event.event === 'tunnel-running' && event.host === 'gpu'),
          'timeline records the reconnected tunnel'
        );

        // Extra reconciles while healthy keep exactly one tunnel process.
        manager.reconcile({settings, proxy});
        manager.reconcile({settings, proxy});
        assert(calls.length === 2, `healthy reconciles do not duplicate tunnels: ${calls.length}`);
        const liveChildren = children.filter((child) => !child.killed && child.pid === state.hosts.gpu.pid);
        assert(liveChildren.length === 1, `one live tunnel child per host: ${liveChildren.length}`);
        samples.push({
          name: 'ssh-tunnel-reconnect',
          spawns: calls.length,
          liveChildren: 1,
          timelineEvents: timeline.map((event) => event.event)
        });
      } finally {
        manager.shutdown();
        await tick();
      }

      // ---- (c) layered diagnostics ----
      const upstream = classify('Magpie gateway unavailable: connect ECONNREFUSED').map((hint) => hint.id);
      const client = classify('no append registered a route before the wait timeout').map((hint) => hint.id);
      const bridge = classify('Cursor proxy settings changed externally').map((hint) => hint.id);
      const stalled = classify('connection stalled for 45s').map((hint) => hint.id);
      assert(upstream.includes('gateway'), `upstream classification: ${upstream}`);
      assert(client.includes('route-timeout'), `client classification: ${client}`);
      assert(bridge.includes('proxy'), `bridge classification: ${bridge}`);
      assert(stalled.includes('stalled'), `stalled classification: ${stalled}`);
      const sets = [upstream, client, bridge, stalled].map((ids) => ids.join(','));
      assert(new Set(sets).size === sets.length, 'each layer classifies distinctly');
      samples.push({
        name: 'diagnostic-layers',
        upstream,
        client,
        bridge,
        stalled
      });

      // ---- (a) real engine: transport drop cancels the run, retry is idempotent ----
      const real = await createRealEngine({
        responses: [
          textReply('lost answer', {delayMs: 1200}),
          textReply('retried after reconnect', {delayMs: 30})
        ]
      });
      if (!real) {
        untested.push('Real-engine transport drop and retry skipped: no engine binary available.');
      } else {
        try {
          const uniqueText = 'unique ssh reconnect message';
          const dropped = await startRun({
            backend: real.ready.backend,
            modelId: real.modelHash,
            conversationId: 'ssh-conv',
            runId: 'ssh-run-1',
            messageId: 'ssh-user-1',
            text: uniqueText,
            timeoutMs: 15000,
            dropAfterMs: 250
          });
          assert(dropped.dropped === true, 'client stream dropped mid-run');
          await sleep(600);
          const dbPath = `${real.dataDir}/bridge.db`;
          let runs = sqliteJson(dbPath, 'SELECT run_id, status FROM runs ORDER BY created_at_ms');
          assert(runs.length === 1 && runs[0].status === 'cancelled', `drop cancels the run: ${JSON.stringify(runs)}`);

          const retried = await startRun({
            backend: real.ready.backend,
            modelId: real.modelHash,
            conversationId: 'ssh-conv',
            runId: 'ssh-run-2',
            messageId: 'ssh-user-1',
            text: uniqueText,
            timeoutMs: 15000
          });
          assert(retried.text === 'retried after reconnect', `retry text: ${JSON.stringify(retried.text)}`);
          assert(!retried.errorCode, `retry error: ${JSON.stringify(retried.error)}`);
          assert(real.gateway.responseHits() === 2, `one provider call per attempt: ${real.gateway.responseHits()}`);
          const providerRequests = real.gateway.responses();
          const retryInput = JSON.stringify(providerRequests[1]?.body?.input ?? providerRequests[1]?.body ?? {});
          assert(
            retryInput.split(uniqueText).length - 1 === 1,
            'the retried message is written exactly once to the model history'
          );
          runs = sqliteJson(dbPath, 'SELECT run_id, status FROM runs ORDER BY created_at_ms');
          assert(
            runs.some((row) => row.status === 'cancelled') && runs.some((row) => row.status === 'completed'),
            `run statuses after retry: ${JSON.stringify(runs)}`
          );
          const integrity = databaseIntegrity(dbPath);
          assert(integrity.quick[0] === 'ok', `quick_check: ${JSON.stringify(integrity.quick)}`);
          assert(integrity.foreignKeyViolations.length === 0, 'foreign keys clean after drop and retry');
          samples.push({
            name: 'transport-drop-and-retry',
            droppedText: dropped.text,
            cancelledRun: true,
            providerHits: real.gateway.responseHits(),
            messageOccurrences: 1,
            retryText: retried.text
          });
        } finally {
          await real.cleanup();
        }
      }

      return {status: 'pass', samples, untested};
    } finally {
      env.cleanup();
    }
  }
};
