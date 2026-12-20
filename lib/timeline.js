import fs from 'node:fs';
import path from 'node:path';
import {atomic} from './settings.js';
import {redact} from '../control/diagnostics.js';

// A bounded transition log for diagnosing reconnect and restart behaviour
// (issue #38). supervisor.log carries no timestamps on launchd/systemd, so the
// supervisor records its own state transitions here on every signature change
// (never on the two-second poll), the Remote-SSH manager reports tunnel and
// sync events, and the diagnostics bundle exposes the list alongside the raw
// log tails.
export const TIMELINE_FILE = 'timeline.json';
export const TIMELINE_LIMIT = 200;
const FIELD_LIMIT = 240;

function cleanEvent(event) {
  const clean = {};
  for (const [key, value] of Object.entries(event || {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'number' || typeof value === 'boolean') {
      clean[key] = value;
      continue;
    }
    if (typeof value === 'string') {
      // Values come from status fields and error messages; keep them short and
      // pass them through the same redaction the log tails use.
      clean[key] = redact(value).slice(0, FIELD_LIMIT);
    }
  }
  return clean;
}

export function readTimeline(root, {limit = TIMELINE_LIMIT} = {}) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, TIMELINE_FILE), 'utf8'));
    const events = Array.isArray(data?.events)
      ? data.events.filter((entry) => entry && typeof entry === 'object')
      : [];
    return {
      version: 1,
      updated: typeof data?.updated === 'string' ? data.updated : null,
      events: events.slice(-limit)
    };
  } catch {
    return {version: 1, updated: null, events: []};
  }
}

export function recordTimeline(root, event, {limit = TIMELINE_LIMIT} = {}) {
  const clean = cleanEvent(event);
  if (!clean.type) return null;
  const at = typeof clean.at === 'string' ? clean.at : new Date().toISOString();
  const entry = {at, ...clean};
  try {
    const current = readTimeline(root, {limit});
    current.events.push(entry);
    const events = current.events.slice(-limit);
    atomic(path.join(root, TIMELINE_FILE), `${JSON.stringify({version: 1, updated: at, events}, null, 2)}\n`);
  } catch {
    // Diagnostics history must never take the bridge down.
  }
  return entry;
}

// Lite mode keeps no diagnostics on disk; every supervisor call site goes
// through this guard so the silence rule lives in one place.
export function recordTimelineForMode(root, event, mode, options) {
  if (mode === 'lite') return null;
  return recordTimeline(root, event, options);
}
