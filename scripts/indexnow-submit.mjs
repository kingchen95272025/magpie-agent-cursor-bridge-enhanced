#!/usr/bin/env node
// 主动推送收录：IndexNow（Bing / Yandex / Seznam / Naver / Yep 等参与引擎）。
// 由 .github/workflows/pages.yml 在 GitHub Pages 部署完成后调用；也可本地手动运行：
//   node scripts/indexnow-submit.mjs            # 等待 key 文件上线后提交首页 / en.html / app.html
//   node scripts/indexnow-submit.mjs --dry-run  # 只打印请求体，不校验、不发送
//   node scripts/indexnow-submit.mjs --check    # 只校验 key 文件是否已上线
//   INDEXNOW_ENDPOINT=https://www.bing.com/indexnow node scripts/indexnow-submit.mjs
// 说明与限制见 docs/geo.md「主动推送收录」。

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/';
const HOST = 'kingchen95272025.github.io';
const URLS = [`${SITE}`, `${SITE}en.html`, `${SITE}app.html`];
const ENDPOINT = process.env.INDEXNOW_ENDPOINT || 'https://api.indexnow.org/indexnow';
const WAIT_SECONDS = Number(process.env.INDEXNOW_WAIT_SECONDS ?? 90);
const args = new Set(process.argv.slice(2));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findKey() {
  const dir = path.join(repoRoot, 'demo');
  const files = fs.readdirSync(dir).filter((name) => /^[0-9a-f]{32}\.txt$/.test(name));
  if (files.length !== 1) {
    throw new Error(`expected exactly one IndexNow key file (32 hex chars + .txt) in demo/, found ${files.length}`);
  }
  const file = files[0];
  const key = fs.readFileSync(path.join(dir, file), 'utf8').trim();
  if (key !== file.replace(/\.txt$/, '')) {
    throw new Error(`IndexNow key file ${file} content does not match its filename`);
  }
  return {key, file};
}

async function keyIsLive(keyLocation, key) {
  try {
    const res = await fetch(keyLocation, {cache: 'no-store'});
    if (!res.ok) return false;
    return (await res.text()).trim() === key;
  } catch {
    return false;
  }
}

async function main() {
  const {key, file} = findKey();
  const keyLocation = `${SITE}${file}`;
  const payload = {host: HOST, key, keyLocation, urlList: URLS};
  console.log(`[indexnow] key file: ${keyLocation}`);
  console.log(`[indexnow] urls: ${URLS.join(', ')}`);
  if (args.has('--dry-run')) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (!args.has('--no-wait')) {
    const deadline = Date.now() + WAIT_SECONDS * 1000;
    let live = false;
    for (let attempt = 1; ; attempt++) {
      live = await keyIsLive(keyLocation, key);
      if (live) {
        console.log(`[indexnow] key file is live (attempt ${attempt})`);
        break;
      }
      if (Date.now() >= deadline) break;
      console.log(`[indexnow] waiting for key file to go live (attempt ${attempt})...`);
      await sleep(5000);
    }
    if (!live) {
      throw new Error(`key file not reachable at ${keyLocation} after ${WAIT_SECONDS}s; deploy the site first`);
    }
  }
  if (args.has('--check')) return;
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {'Content-Type': 'application/json; charset=utf-8'},
    body: JSON.stringify(payload)
  });
  const body = (await res.text()).trim();
  console.log(`[indexnow] ${ENDPOINT} -> HTTP ${res.status}${body ? ` ${body.slice(0, 300)}` : ''}`);
  if (res.status !== 200 && res.status !== 202) {
    throw new Error(`IndexNow submission failed with HTTP ${res.status}`);
  }
  console.log('[indexnow] submitted OK (HTTP 200/202)');
}

main().catch((err) => {
  console.error(`[indexnow] ${err.message}`);
  process.exitCode = 1;
});
