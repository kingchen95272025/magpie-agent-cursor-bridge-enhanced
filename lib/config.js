import fs from 'node:fs';
import path from 'node:path';
import {version} from '../version.js';

// Magpie writes this fixed key for its cursor-bridge agent. The bridge only
// needs it to stand up in standby before Magpie has wired the agent (no
// provider models yet); generation still requires the real connection.
export const MAGPIE_AGENT_KEY = 'magpie-cursor-bridge';

export function validate(c) {
  if (!c || c.enabled !== true || typeof c.key !== 'string' || !c.key || typeof c.gateway !== 'string') return null;
  const url=new URL(c.gateway);
  if (url.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) throw new Error('Magpie gateway must be a local HTTP address');
  const models=Array.isArray(c.models)?c.models:[];
  const ids=new Set();
  for (const m of models) {
    if (!m || typeof m.id!=='string' || !m.id.trim() || ids.has(m.id)) throw new Error('invalid or duplicate model id');
    ids.add(m.id);
  }
  // An empty catalogue is the standby state before any provider model exists;
  // once a model is selected it must still come from the catalogue.
  const model=typeof c.model==='string'?c.model:'';
  if (model && !ids.has(model)) throw new Error('selected model missing from catalogue');
  return c;
}
// Connection shape used when Magpie has no provider models yet: the engine can
// start and hold the proxy ready, then hot-load models once Magpie connects.
export function standbyConnection(gateway) {
  return {enabled:true, gateway, key: MAGPIE_AGENT_KEY, model:'', models:[]};
}
// Turn the raw connection file into what the supervisor should see. A missing
// or partial file while Magpie has no provider models becomes a standby
// connection; an explicit disable and a stale selection while models exist
// keep their previous meaning.
export function resolveConnection(raw, {gateway=null, empty=false}={}) {
  let parsed=null;
  try { parsed=JSON.parse(raw); } catch { /* partial or missing file */ }
  if (parsed && typeof parsed==='object' && !Array.isArray(parsed)) {
    if (parsed.enabled===false) return raw;
    if (parsed.enabled===true && typeof parsed.gateway==='string' && parsed.gateway && typeof parsed.key==='string' && parsed.key) {
      if (!parsed.model || !empty) return raw;
      // Magpie has no provider models at all, so the stale selection can no
      // longer be validated; stay in standby on the same gateway and key.
      return JSON.stringify({...standbyConnection(parsed.gateway), key: parsed.key});
    }
  }
  if (!empty || !gateway) return raw;
  return JSON.stringify(standbyConnection(gateway));
}
// A selected model can disappear from the catalogue while conversation history
// still mentions it (provider model removed, renamed, or a stale selection left
// over from an older catalogue). Failing validation would stop the engine and
// restore the proxy, taking official models and every other Magpie model down
// with it (issue #62 C2). Instead the supervisor degrades to the same
// connection without a selection, keeps the catalogue and surfaces a warning
// that asks the user to choose again in Magpie -> Agents.
export function resolveStaleSelection(raw) {
  let parsed=null;
  try { parsed=JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) return null;
  if (parsed.enabled!==true || typeof parsed.gateway!=='string' || !parsed.gateway || typeof parsed.key!=='string' || !parsed.key) return null;
  if (typeof parsed.model!=='string' || !parsed.model) return null;
  const models=Array.isArray(parsed.models)?parsed.models:[];
  if (!models.length) return null;
  const ids=new Set(models.map((model)=>(model&&typeof model.id==='string'?model.id:'')));
  if (ids.has(parsed.model)) return null;
  return {text: JSON.stringify({...parsed, model: ''}), model: parsed.model};
}
// Magpie can leave a connection.json at more than one candidate path on
// Windows/Linux (the agent sandbox writes one, an older install another). Pick
// the newest candidate that still parses as a JSON object so a half-written or
// stale file never shadows the live connection (issue #52).
export function chooseConnection(candidates, {readFile = fs.readFileSync, stat = fs.statSync} = {}) {
  let chosen = null;
  for (const [index, candidate] of [...(candidates || [])].entries()) {
    let text;
    try { text = readFile(candidate, 'utf8'); } catch { continue; }
    let data;
    try { data = JSON.parse(text); } catch { continue; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    let mtime = 0;
    try { const value = Number(stat(candidate)?.mtimeMs); if (Number.isFinite(value)) mtime = value; } catch { /* missing stat */ }
    if (!chosen || mtime > chosen.mtime) chosen = {text, data, mtime};
  }
  return chosen ? {text: chosen.text, data: chosen.data} : null;
}

export function chooseConnectionText(candidates, options) {
  return chooseConnection(candidates, options)?.text ?? '{}';
}

// Magpie publishes its local gateway address in gateway.json inside its config
// directory. Like the console, only the port is taken from it and the probe
// always targets loopback, matching validate().
export function magpieGatewayBase(configDir) {
  try {
    const info=JSON.parse(fs.readFileSync(path.join(configDir,'gateway.json'),'utf8'));
    const addr=typeof info?.addr==='string'?info.addr.trim():'';
    const port=/:(\d+)$/.exec(addr)?.[1];
    return port&&Number(port)>0&&Number(port)<=65535?`http://127.0.0.1:${port}`:null;
  } catch { return null; }
}
export async function gatewayModels(c) {
  const response=await fetch(c.gateway.replace(/\/$/,'')+'/models',{headers:{Authorization:`Bearer ${c.key}`,'User-Agent':`cursor-magpie-bridge/${version}`},signal:AbortSignal.timeout(5000),redirect:'error'});
  if (!response.ok) throw new Error(`Magpie gateway HTTP ${response.status}`);
  const body=await response.json();
  if (!Array.isArray(body.data)) throw new Error('invalid Magpie model response');
  const known=new Map((Array.isArray(c.models)?c.models:[]).map(m=>[m.id,m]));
  // The live catalogue wins over the copy recorded in connection.json: a model
  // renamed in Magpie must reach the Cursor menu without reconnecting. Prefer
  // `magpie_label` ("model · provider") so the provider stays visible when
  // same-named models come from different providers (issue #54); the recorded
  // name is only a fallback for gateways that omit both.
  const models=body.data.map(m=>({id:m.id,name:m.magpie_label||m.name||known.get(m.id)?.name||m.id,context:m.context_window||known.get(m.id)?.context||null}));
  return validate({...c,models});
}
