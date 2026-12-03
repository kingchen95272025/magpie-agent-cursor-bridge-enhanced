import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// The control panel's Bun fallback used to run bun:sqlite inside the host
// process. Every statement there is synchronous, so a multi-GB statistics
// query blocked the event loop that also serves the panel and drains the
// engine's log pipe. runSqlite() now spawns this single-use worker with the
// same runtime: one JSON request on stdin, one result on stdout, then exit.
// Keeping the process boundary here also keeps the host free of a long-lived
// SQLite handle, which is the same rule the sqlite3 CLI path follows.

export function parseWorkerRequest(text) {
  let value;
  try {
    value = JSON.parse(text || '');
  } catch {
    throw new Error('worker 请求不是合法 JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('worker 请求必须是 JSON 对象');
  }
  if (typeof value.dbPath !== 'string' || !value.dbPath) {
    throw new Error('worker 请求缺少 dbPath');
  }
  if (typeof value.sql !== 'string') {
    throw new Error('worker 请求缺少 sql');
  }
  return {
    dbPath: value.dbPath,
    sql: value.sql,
    readonly: value.readonly === true,
    json: value.json === true,
    busyTimeout: Math.max(0, Math.floor(Number(value.busyTimeout) || 0)),
    queryOnly: value.queryOnly === true
  };
}

export function executeWorkerRequest(request, Database) {
  const database = new Database(request.dbPath, {readonly: request.readonly, create: !request.readonly});
  try {
    if (request.busyTimeout) database.exec(`PRAGMA busy_timeout = ${request.busyTimeout}`);
    if (request.queryOnly) database.exec('PRAGMA query_only = ON');
    // Generated scripts never embed ';' in a literal: split them and collect
    // the rows of the report SELECT that closes a cleanup script.
    const statements = String(request.sql).split(';').map((part) => part.trim()).filter(Boolean);
    let rows = [];
    for (const statement of statements) {
      if (/^(SELECT|WITH|PRAGMA)\b/i.test(statement)) {
        const result = database.query(statement).all();
        if (/^(SELECT|WITH)\b/i.test(statement)) rows = result;
      } else {
        database.exec(statement);
      }
    }
    return request.json ? JSON.stringify(rows) : '';
  } finally {
    try { database.close(); } catch { /* already closed */ }
  }
}

async function main() {
  const request = parseWorkerRequest(fs.readFileSync(0, 'utf8'));
  let Database;
  try {
    ({Database} = await import('bun:sqlite'));
  } catch (error) {
    throw new Error(`bun:sqlite 不可用：${error?.message || error}`);
  }
  const output = executeWorkerRequest(request, Database);
  if (output) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
}

// Importing this module (tests) must not start the worker. Bun and Node both
// set argv[1] to the executed script, so compare that with this file.
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && entry === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(String(error?.message || error));
    process.exitCode = 1;
  });
}
