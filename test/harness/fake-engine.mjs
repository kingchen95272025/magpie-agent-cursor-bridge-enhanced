import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';

// ChildProcess-shaped fake engine shared by the harness tests. It follows the
// contract lib/supervisor.js expects (stdout/stderr, once, kill, pid,
// exitCode/signalCode) and emits a ready line on the next tick.
export function fakeEngine({
  ready = true,
  exitEarly = false,
  stderr = '',
  proxy = 'http://127.0.0.1:58160',
  backend = 'http://127.0.0.1:53902',
  onKill
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 4242;
  child.kills = [];
  const end = () => {
    child.stdout.end();
    child.stderr.end();
  };
  child.kill = (signal) => {
    child.kills.push(signal);
    onKill?.(signal);
    if (child.exitCode !== null || child.signalCode !== null) return false;
    child.exitCode = 0;
    end();
    child.emit('exit', 0, null);
    return true;
  };
  process.nextTick(() => {
    if (exitEarly) {
      if (stderr) child.stderr.write(stderr);
      child.exitCode = 1;
      end();
      child.emit('exit', 1, null);
      return;
    }
    if (ready) {
      child.stdout.write(JSON.stringify({event: 'ready', proxy, backend}) + '\n');
    }
  });
  return child;
}
