import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ensureEngine} from '../../lib/engine-assets.js';

// Downloads, verifies and unpacks the pinned engine asset for the current
// platform (issue #62 nightly). Prints the executable path to stdout; all
// progress logs go to stderr so the workflow can capture the path.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const integrity = JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8'));
const targetRoot = process.argv[2] || path.join(os.tmpdir(), 'cursor-bridge-nightly-engine');
const result = await ensureEngine({
  source: repoRoot,
  p: {target: targetRoot},
  integrity,
  log: (message) => console.error(message),
  localOnly: process.env.CURSOR_BRIDGE_NIGHTLY_LOCAL_ONLY === '1'
});
console.log(result.path);
