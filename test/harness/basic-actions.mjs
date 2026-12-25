import fs from 'node:fs';
import {read as readBridgeSettings} from '../../lib/bridge-settings.js';
import {recordTimeline} from '../../lib/timeline.js';
import {writeSettings} from './env.mjs';

// Sample pool for the CLI: safe settings/timeline/connection operations that
// run against an isolated environment. Later batches extend this pool with
// supervisor, console and execution-service actions (see explore-actions.mjs).
export function basicActions() {
  return [
    {
      name: 'set-settings',
      async run({env}, roll) {
        const refreshSeconds = 5 + Math.floor(roll * 60);
        const runMode = roll > 0.5 ? 'lite' : 'default';
        writeSettings(env, {refreshSeconds, runMode});
        const value = readBridgeSettings(env.root);
        return {refreshSeconds: value.refreshSeconds, runMode: value.runMode};
      }
    },
    {
      name: 'read-settings',
      async run({env}) {
        const value = readBridgeSettings(env.root);
        return {refreshSeconds: value.refreshSeconds, runMode: value.runMode};
      }
    },
    {
      name: 'record-timeline',
      async run({env}, roll) {
        const entry = recordTimeline(env.root, {
          type: 'explore',
          state: roll > 0.5 ? 'connected' : 'disconnected'
        });
        return {at: entry?.at || null};
      }
    },
    {
      name: 'write-connection',
      async run({env}, roll) {
        const enabled = roll > 0.3;
        fs.writeFileSync(
          env.connection,
          JSON.stringify({enabled, model: 'group/opus', models: [{id: 'group/opus'}]})
        );
        return {enabled};
      }
    },
    {
      name: 'clear-connection',
      async run({env}) {
        fs.writeFileSync(env.connection, '{}');
        return {cleared: true};
      }
    }
  ];
}
