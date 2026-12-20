import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readTimeline, recordTimeline, recordTimelineForMode, TIMELINE_FILE, TIMELINE_LIMIT} from '../lib/timeline.js';

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-timeline-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
};

test('recordTimeline keeps a bounded, redacted transition list', (t) => {
  const root = temp(t);
  assert.deepEqual(readTimeline(root), {version: 1, updated: null, events: []});

  recordTimeline(root, {type: 'status', at: '2026-12-19T05:00:00.000Z', state: 'connected', pid: 42, proxy: 'http://127.0.0.1:58160'});
  recordTimeline(root, {type: 'signal', at: '2026-12-19T05:01:00.000Z', signal: 'SIGTERM'});
  recordTimeline(root, {
    type: 'remote-ssh', at: '2026-12-19T05:02:00.000Z', event: 'tunnel-failed', host: 'gpu',
    error: 'Authorization: Bearer abcdefghijklmnop'
  });

  const timeline = readTimeline(root);
  assert.equal(timeline.updated, '2026-12-19T05:02:00.000Z');
  assert.equal(timeline.events.length, 3);
  assert.deepEqual(timeline.events[0], {
    at: '2026-12-19T05:00:00.000Z', type: 'status', state: 'connected', pid: 42, proxy: 'http://127.0.0.1:58160'
  });
  assert.equal(timeline.events[1].type, 'signal');
  assert.equal(timeline.events[1].signal, 'SIGTERM');
  assert.match(timeline.events[2].error, /\[redacted\]/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, TIMELINE_FILE), 'utf8'), /abcdefghijklmnop/);

  // Events without a type are ignored; the list stays capped.
  assert.equal(recordTimeline(root, {state: 'connected'}), null);
  for (let index = 0; index < TIMELINE_LIMIT + 5; index += 1) {
    recordTimeline(root, {type: 'status', state: 'connected', models: index});
  }
  const capped = readTimeline(root);
  assert.equal(capped.events.length, TIMELINE_LIMIT);
  assert.equal(capped.events.at(-1).models, TIMELINE_LIMIT + 4);
  assert.equal(capped.events[0].models, 5);
});

test('recordTimeline tolerates a corrupt timeline file', (t) => {
  const root = temp(t);
  fs.writeFileSync(path.join(root, TIMELINE_FILE), '{not json');
  const entry = recordTimeline(root, {type: 'status', state: 'connected', at: '2026-12-19T05:00:00.000Z'});
  assert.equal(entry.type, 'status');
  const timeline = readTimeline(root);
  assert.equal(timeline.events.length, 1);
  assert.equal(timeline.events[0].state, 'connected');
});

test('recordTimelineForMode writes nothing in lite mode', (t) => {
  const root = temp(t);
  assert.equal(recordTimelineForMode(root, {type: 'status', state: 'connected'}, 'lite'), null);
  assert.equal(fs.existsSync(path.join(root, TIMELINE_FILE)), false);
  const entry = recordTimelineForMode(root, {type: 'status', state: 'connected'}, 'default');
  assert.equal(entry.type, 'status');
  assert.equal(readTimeline(root).events.length, 1);
});
