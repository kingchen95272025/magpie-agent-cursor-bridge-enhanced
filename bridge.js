#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,execFileSync} from 'node:child_process';
import {atomic,applyProxy,adoptExternalProtocol,restoreProxy} from './lib/settings.js';
import {gatewayModels,resolveConnection,magpieGatewayBase,chooseConnectionText} from './lib/config.js';
import {read as readBridgeSettings,patch as patchBridgeSettings,applyModelPreferences} from './lib/bridge-settings.js';
import platform from './lib/platform.js';
import {createSupervisor} from './lib/supervisor.js';
import {acquireSupervisorLock} from './lib/supervisor-lock.js';
import {pruneDatabase} from './control/database.js';
import {buildRunReport} from './control/run-report.js';
import {runRetentionWorker} from './lib/retention.js';
import {pruneCapacity,capacitySummaryLine} from './lib/capacity.js';
import {writeAgentEnv,removeAgentEnv,installEnvHook,reconcileDaemonProtocol,reapStaleAgentHostDaemon} from './lib/cursor-agent.js';
import {createAgentsWindowProxyRepair} from './lib/agents-window-repair.js';
import {withLoopbackNoProxy} from './lib/engine-env.js';
import {syncGrokConfig} from './lib/grok-cli.js';
import {createWindowsLaunchSync} from './lib/windows-launch.js';
import {reconcileOrca} from './lib/orca.js';
import {createRemoteSshManager} from './lib/remote-ssh.js';
import {createExecutionServiceManager} from './lib/execution-service.js';
import {createExecutionTunnelManager} from './lib/execution-tunnel.js';
import {createHtmlPreviewTunnelManager} from './lib/html-preview-tunnel.js';
import {recordTimelineForMode} from './lib/timeline.js';
import {version} from './version.js';

const packageDir=path.dirname(fileURLToPath(import.meta.url));
const root=process.env.CURSOR_BRIDGE_ROOT||platform.current.paths().config;
const settings=process.env.CURSOR_BRIDGE_SETTINGS||platform.current.cursorSettings();
const file=name=>path.join(root,name);
let lastStatus='';
// Set as soon as a termination signal arrives, before the loop drains and the
// engine is torn down. Every later status publish must also honour it so a
// still-running start() cannot re-write the injected files after the signal.
let stopping=false;
// Lite mode keeps no timeline or mirrored console files; the engine itself
// only emits error-level lines, which still go to engine.log via
// onEngineStderr. Updated from readSettings on every supervisor pass (and
// once at startup) so timeline/console writers can skip disk work in lite.
let activeRunMode='default';
// Last proxy address seen while connected. Persisted into status.json even
// when the supervisor stops/disconnects so the next lite-mode engine reuses
// the same port; Cursor and the grok-agents daemon keep that proxy until the
// client restarts, and a changed port makes their requests miss the bridge.
let lastProxy='';
// cursor-agent cannot read Cursor's settings.json, so its injection point is a
// sourced environment file. Keeping it in lockstep with status.json means the
// port is always current and a stopped/error bridge never leaves the CLI
// pointing at a dead proxy.
let windowsLaunchSync=null;
function syncAgentEnv(extra) {
  const proxy=typeof extra.proxy==='string'&&extra.proxy?extra.proxy:null;
  const active=!stopping&&!!proxy;
  if(!active) {
    removeAgentEnv(root);
  } else {
    const caPath=file('data/ca/ca.crt');
    writeAgentEnv(root,{proxy,caPath:fs.existsSync(caPath)?caPath:null});
  }
  if(platform.IS_WIN) {
    // Take over the Start Menu shortcuts only while a bridge proxy is live;
    // restore the official shortcuts on disconnect/stop so removing the plugin
    // from Magpie or a dead agent-env.cmd cannot leave Cursor launching through
    // the bridge launcher (issue #52).
    windowsLaunchSync??=createWindowsLaunchSync({
      root,
      home:homeDir(),
      log:(...values)=>console.log(...values),
      warn:(...values)=>console.error(...values)
    });
    windowsLaunchSync(active);
  }
}
// Cursor's Agent Host daemon keeps the bridge proxy it was spawned with in
// its own process environment; after the plugin is disabled or removed it
// still dials the dead bridge port, serves its cached Magpie model list and
// makes official models fail (issue #52). While disconnected after a live
// connection, end the stale daemon every 5 s until the old Cursor exits
// (Windows) or the daemon no longer carries the bridge proxy (POSIX).
let everLive=false;
let disconnectedSince=0;
let lastOldCursorSeenAt=0;
let lastDaemonReapAt=0;
const DAEMON_REAP_INTERVAL_MS=5000;
// A bridge restart/upgrade stops the engine for a few seconds; the daemon
// keeping its bridge proxy is wanted there. Only a disconnect that lasts
// (plugin disabled/removed, stopped) reaps the daemon.
const DAEMON_REAP_GRACE_MS=20000;
function reapAgentHostDaemon() {
  if(!everLive||!disconnectedSince) return;
  // Isolated roots (tests, portable copies) must never touch the real
  // machine's Cursor daemon.
  if(homeDir()!==os.homedir()) return;
  const now=Date.now();
  if(now-lastDaemonReapAt<DAEMON_REAP_INTERVAL_MS) return;
  lastDaemonReapAt=now;
  let result;
  try {
    result=reapStaleAgentHostDaemon({
      home:homeDir(),
      environment:process.env,
      plat:platform.platform,
      proxy:lastProxy,
      disconnectedAt:disconnectedSince,
      oldCursorSeenAt:lastOldCursorSeenAt,
      graceMs:DAEMON_REAP_GRACE_MS
    });
  } catch(error) {
    // Cleanup must never disturb the supervisor loop.
    console.error(`[bridge] stale grok-agents cleanup skipped: ${error?.message||error}`);
    return;
  }
  if(result?.oldCursorSeenAt&&result.oldCursorSeenAt!==lastOldCursorSeenAt) {
    lastOldCursorSeenAt=result.oldCursorSeenAt;
    try { atomic(file('daemon-reap.json'),JSON.stringify({oldCursorSeenAt:lastOldCursorSeenAt},null,2)); } catch { /* best effort */ }
  }
  if(result?.killed?.length) console.log(`[bridge] ended stale grok-agents daemon after disconnect (pid=${result.killed.join(',')})`);
}

// `magpie plugin update` replaces the plugin without running setup, so an
// upgraded install can reach the new supervisor with the 0.2.46 Agents Window
// block still missing from the user's shell rc. Re-assert it on every start:
// installEnvHook replaces its own marked block and leaves an identical file
// untouched, so this is safe to run unconditionally.
function ensureAgentsWindowHook() {
  try {
    // Windows has no shell rc hook: its Start Menu launcher is reconciled with
    // the live connection by syncAgentEnv() instead of unconditionally at
    // startup, so a disconnected supervisor restores the official shortcuts.
    if(platform.IS_WIN) return;
    // CURSOR_BRIDGE_HOME must reach the hook too: a supervisor started
    // against an isolated home (tests, portable copies) otherwise rewrites
    // the real user's shell rc to source the foreign root's agent-env.
    const result=installEnvHook({root, home:homeDir()});
    if(result.changed) console.log(`agents-window environment hook installed: ${result.path}`);
    else if(result.reason==='corrupt') console.error(`agents-window environment hook skipped: ${result.path} has a corrupt bridge marker block`);
  } catch(error) {
    // A missing rc file or an unsupported shell must never stop the bridge.
    console.error(`agents-window environment hook skipped: ${error.message}`);
  }
}
// Grok's TUI ignores the bridge proxy for model discovery: once config.toml
// defines [model.*] tables it stops fetching the remote catalogue. The Magpie
// models therefore enter through a marked block in ~/.grok/config.toml, kept
// in step with connection.json here. A missing Magpie connection removes the
// block so grok falls back to its official menu.
function syncGrokCli(state) {
  // Only a live connection may inject models; paused/error/stopped must put
  // the official grok menu back so a dead gateway cannot trap the CLI. The
  // saved intent wins over both: a user who switched the takeover off must
  // stay off after a reconnect or a supervisor restart.
  let connection=null;
  if(!stopping&&state==='connected') {
    try {connection=JSON.parse(connectionText());} catch { /* no live connection */ }
  }
  const home=process.env.CURSOR_BRIDGE_HOME||os.homedir();
  const saved=readBridgeSettings(root);
  let result;
  try {result=syncGrokConfig({home,connection,takeover:saved.grokTakeover,preferences:saved});} catch(error) {result={ok:false,reason:'error',error:String(error?.message||error)};}
  if(result.changed) console.log(`grok models injected: ${result.path} (${result.models} models)`);
  else if(result.removed) console.log(`grok models restored: ${result.path}`);
  else if(!result.ok&&result.reason!=='not-installed') console.error(`grok models sync skipped: ${result.error||result.reason}`);
}
const status=(state,extra={})=>{
  if(typeof extra.proxy==='string'&&extra.proxy) lastProxy=extra.proxy;
  const live=state==='connected'||state==='standby';
  if(live) {
    everLive=true;
    disconnectedSince=0;
  } else if(everLive&&!disconnectedSince) {
    disconnectedSince=Date.now();
  }
  // Published so a supervisor restarted while disconnected still knows when
  // the connection went away (see seedDisconnectState).
  if(everLive&&!live&&disconnectedSince) extra={...extra,disconnectedAt:new Date(disconnectedSince).toISOString()};
  const signature=JSON.stringify({version,state,...extra,lastProxy});
  if(signature!==lastStatus){
    const updated=new Date().toISOString();
    atomic(file('status.json'),JSON.stringify({version,state,...extra,lastProxy,updated},null,2));
    lastStatus=signature;
    // Record only real transitions (the signature dedupes the two-second poll):
    // this is the timeline diagnostics use to explain engine restarts and
    // disconnects that have no timestamp in supervisor.log (issue #38).
    recordTimelineForMode(root,{type:'status',at:updated,state,mode:extra.mode,engineMode:extra.engineMode,engineOfficialModels:extra.engineOfficialModels,model:extra.model,models:extra.models,proxy:extra.proxy,backend:extra.backend,pid:extra.pid,reason:extra.reason,warning:extra.warning},activeRunMode);
    syncAgentEnv(extra);syncGrokCli(state);
  }
  if(everLive&&!live) reapAgentHostDaemon();
};
// Seeded in supervise() before the loop starts: a previous supervisor that
// was connected (or already disconnected at a recorded time) means Cursor's
// Agent Host daemon may still hold the bridge proxy from that connection.
function seedDisconnectState() {
  try {
    const previous=JSON.parse(fs.readFileSync(file('status.json'),'utf8'));
    if(previous?.state==='connected'||previous?.state==='standby') {
      everLive=true;
    } else {
      const at=Date.parse(previous?.disconnectedAt||'');
      if(Number.isFinite(at)) { everLive=true; disconnectedSince=at; }
    }
  } catch { /* first run */ }
  try {
    const saved=JSON.parse(fs.readFileSync(file('daemon-reap.json'),'utf8'));
    const seen=Number(saved?.oldCursorSeenAt);
    if(Number.isFinite(seen)&&seen>0) lastOldCursorSeenAt=seen;
  } catch { /* first run */ }
}
// On Windows Magpie's agent sandbox writes connection.json to its own
// fallback path (see connectionFilesFor); accept the first file that exists.
// A rooted install (tests, portable copies) must not fall back to the real
// profile, so its own connection.json is tried first.
const connectionFiles=process.env.CURSOR_BRIDGE_ROOT
  ?[file('connection.json'),...platform.current.connectionFiles()]
  :platform.current.connectionFiles();
function connectionText() {
  // Both Windows candidates can exist at once (the Magpie sandbox writes the
  // ~/.config fallback while older installs used %APPDATA%). Pick the newest
  // file that still parses instead of the first readable one, so a stale or
  // half-written connection never keeps the bridge alive after a disconnect
  // (issue #52).
  return chooseConnectionText(connectionFiles);
}
const MAGPIE_FALLBACK_GATEWAY='http://127.0.0.1:3425';
const homeDir=()=>process.env.CURSOR_BRIDGE_HOME||os.homedir();
// Cached "Magpie has no provider models yet" probe. A fresh install has no
// connection.json and no catalogue; that is the standby state where the engine
// still starts and waits for models, instead of treating the bridge as
// disconnected. A failed probe keeps the last answer so a transient outage
// does not flip a disconnected bridge into standby.
let catalogueProbe={at:0,value:null};
async function magpieHasNoModels() {
  const now=Date.now();
  if(catalogueProbe.value!==null&&now-catalogueProbe.at<5000) return catalogueProbe.value;
  const base=magpieGatewayBase(platform.current.magpieConfigDir(homeDir()));
  if(!base) return catalogueProbe.value??false;
  try {
    const response=await fetch(`${base}/v1/models`,{signal:AbortSignal.timeout(3000),redirect:'error'});
    if(!response.ok) throw new Error(`HTTP ${response.status}`);
    const body=await response.json();
    if(!Array.isArray(body?.data)) throw new Error('invalid model response');
    catalogueProbe={at:now,value:body.data.length===0};
    return catalogueProbe.value;
  } catch {
    // Cache the fallback briefly with the others so an unreachable gateway is
    // not probed on every two-second loop.
    catalogueProbe={at:now,value:catalogueProbe.value??false};
    return catalogueProbe.value;
  }
}
function magpieGatewayV1() {
  const base=magpieGatewayBase(platform.current.magpieConfigDir(homeDir()))||MAGPIE_FALLBACK_GATEWAY;
  return `${base}/v1`;
}
async function readConnection() {
  return resolveConnection(connectionText(), {
    gateway: magpieGatewayV1(),
    empty: await magpieHasNoModels()
  });
}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
// On Windows both launch paths (Startup VBS and the detached spawn from setup)
// discard stdio, so the supervisor.log / supervisor-error.log the console reads
// would stay empty exactly when a user needs them. Mirror console output into
// those files there; launchd and systemd already capture stdout/stderr.
function mirrorConsoleToFiles() {
  const limit=4*1024*1024;
  const open=(name)=>{
    let fd=null;
    return (text)=>{
      // Lite mode writes nothing to disk; the fd is opened lazily so no log
      // file is created (or rotated) while lite is active.
      if(activeRunMode==='lite') return;
      try {
        if(fd===null) {
          const target=file(name);
          try {if(fs.statSync(target).size>limit) fs.renameSync(target,`${target}.1`);} catch { /* first run */ }
          fd=fs.openSync(target,'a',0o600);
        }
        fs.writeSync(fd,text);
      } catch { /* logging must never take the supervisor down */ }
    };
  };
  const out=open('supervisor.log');
  const err=open('supervisor-error.log');
  const format=(values)=>values.map((value)=>typeof value==='string'?value:(value instanceof Error?value.stack:String(value))).join(' ');
  for(const method of ['log','info','debug']) {
    const original=console[method].bind(console);
    console[method]=(...values)=>{out(`${new Date().toISOString()} ${format(values)}\n`);original(...values);};
  }
  for(const method of ['warn','error']) {
    const original=console[method].bind(console);
    console[method]=(...values)=>{err(`${new Date().toISOString()} ${format(values)}\n`);original(...values);};
  }
}
// The Orca reconcile runs every 30 seconds and usually has nothing to do.
// Log only when its outcome changes, so a pending retry while Orca stays open
// does not fill supervisor.log.
let lastOrcaLog='';
function applyOrcaTakeover(takeover) {
  let result;
  const home=process.env.CURSOR_BRIDGE_HOME||os.homedir();
  try { result=reconcileOrca({root,home,takeover}); }
  catch(error) { result={ok:false,reason:'error',error:String(error?.message||error)}; }
  const signature=JSON.stringify({takeover,ok:result.ok,changed:!!result.changed,pending:result.pending||'',reason:result.reason||''});
  if(signature===lastOrcaLog) return;
  lastOrcaLog=signature;
  if(result.reason==='missing') return;
  if(result.reason==='wrapper-missing') { console.error('orca cursor override skipped: cursor-agent wrapper is not installed'); return; }
  if(result.reason==='foreign-override') { console.error('orca cursor override skipped: a custom cursor command is configured'); return; }
  if(result.reason==='error') { console.error(`orca cursor override failed: ${result.error}`); return; }
  if(result.pending==='running') { console.log(`orca cursor override ${takeover==='on'?'install':'removal'} deferred until Orca exits`); return; }
  if(result.changed) console.log(`orca cursor override ${takeover==='on'?'installed':'removed'}: ${result.path}`);
}
// Native diagnostics stay local: 0600 file next to the other bridge state,
// rotated at the size the control panel configured (default 4 MiB). Writes go
// through a descriptor so rotation happens while the supervisor runs; a stream
// created once would let engine.log grow without bound until the next restart.
let engineLogFd=null;
let engineLogSize=0;
let engineLogLimit=0;
function openEngineLog() {
  if(engineLogFd!==null) return engineLogFd;
  const log=file('engine.log');
  if(!engineLogLimit) engineLogLimit=readBridgeSettings(root).logLimitMB*1024*1024;
  try {engineLogSize=fs.statSync(log).size;} catch {engineLogSize=0;}
  if(engineLogSize>engineLogLimit) {
    try {fs.renameSync(log,file('engine.log.1'));} catch {}
    engineLogSize=0;
  }
  engineLogFd=fs.openSync(log,'a',0o600);
  return engineLogFd;
}
function appendEngineLog(chunk) {
  try {
    const fd=openEngineLog();
    fs.writeSync(fd,chunk);
    engineLogSize+=chunk.length;
    if(engineLogSize>engineLogLimit) {
      try {fs.closeSync(fd);} catch {}
      engineLogFd=null;
      try {fs.renameSync(file('engine.log'),file('engine.log.1'));} catch {}
      engineLogSize=0;
    }
  } catch { /* logging must never take the supervisor down */ }
}
// A reused pid must not look like a live supervisor: match the command line too.
// "unknown" means the pid exists but its command line could not be inspected; a
// transient probe failure must not be mistaken for a dead owner and reclaimed.
function isLiveSupervisor(pid) {
  if(!Number.isInteger(pid)||pid<=0||pid===process.pid) return false;
  try {process.kill(pid,0);} catch(error) {
    // ESRCH: the pid no longer exists. Anything else (EPERM) means the process
    // is there but cannot be signalled; let the command-line probe decide.
    if(error?.code==='ESRCH') return false;
  }
  try {
    const probe=platform.current.processCommand(pid);
    if(!probe) return 'unknown';
    const line=execFileSync(probe.command,probe.args,{encoding:'utf8',stdio:['ignore','pipe','ignore'],windowsHide:true}).trim();
    return line.includes('bridge.js')&&line.includes('supervise');
  } catch {return 'unknown';}
}
const command=process.argv[2]||'status';
if(command==='status') {
  console.log(fs.existsSync(file('status.json'))?fs.readFileSync(file('status.json'),'utf8'):'未安装或尚未运行');
} else if(command==='restore') {
  console.log(JSON.stringify({preservedExternalChanges:restoreProxy(file('settings-journal.json'))}));
} else if(command==='retain') {
  // Internal: the supervisor runs automatic retention here, in a separate
  // runtime process, so a synchronous prune can never block its event loop.
  const target=process.argv[3]||root;
  const tracesDays=Number(process.argv[4])||0;
  const sessionsDays=Number(process.argv[5])||0;
  const softLimitMB=Number(process.argv[6])||0;
  const result=await pruneDatabase(path.join(target,'data/bridge.db'),{tracesDays,sessionsDays,softLimitMB,check:false});
  try {
    let targetSettings={};
    try {targetSettings=readBridgeSettings(target);} catch { /* defaults */ }
    result.capacity=pruneCapacity({root:target,settings:targetSettings});
  } catch(error) {
    result.capacityError=String(error?.message||error);
  }
  process.stdout.write(JSON.stringify(result));
} else if(command==='run-report') {
  // Per-Run diagnostics export (issue #62): prints one redacted JSON document
  // for a Run id. Reads the engine backend from status.json unless overridden.
  const args=process.argv.slice(3);
  const runId=args.find(arg=>!arg.startsWith('--'))||'';
  const option=name=>{
    const hit=args.find(arg=>arg.startsWith(`--${name}=`));
    return hit?hit.slice(name.length+3):null;
  };
  if(!runId) {
    console.error('usage: node bridge.js run-report <run_id> [--backend=URL] [--out=file]');
    process.exitCode=1;
  } else {
    try {
      const report=await buildRunReport({root,repoRoot:packageDir,runId,backend:option('backend')});
      const text=JSON.stringify(report,null,2)+'\n';
      const out=option('out');
      if(out) { fs.writeFileSync(out,text); console.log(out); }
      else process.stdout.write(text);
    } catch(error) {
      console.error(`run report failed: ${error?.message||error}`);
      process.exitCode=1;
    }
  }
} else if(command==='supervise') {
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  if(!platform.IS_WIN) process.umask(0o077);
  try {activeRunMode=readBridgeSettings(root).runMode;} catch { /* keep the default */ }
  seedDisconnectState();
  // Apply file-level capacity budgets (logs, diagnostics, temp dumps) before
  // serving; the periodic retention worker keeps them bounded afterwards.
  try {
    const capacity=pruneCapacity({root,settings:readBridgeSettings(root)});
    const line=capacitySummaryLine(capacity);
    if(line) console.log(`[bridge] ${line}`);
  } catch { /* capacity cleanup must never block startup */ }
  if(platform.IS_WIN) mirrorConsoleToFiles();
  ensureAgentsWindowHook();
  const lock=file('supervisor.lock');
  // mkdir is the atomic claim; the helper writes our pid right after it, waits
  // out a lock that is still initializing, and reclaims only a dead owner.
  const lockHandle=await acquireSupervisorLock(lock,{isLive:isLiveSupervisor});
  let ending=false;
  // Lite mode starts from an empty in-memory database, so the proxy port cannot
  // be read back from SQLite. Carry the last port across restarts: Cursor does
  // not re-read http.proxy until it restarts.
  let preferredProxyPort='';
  try {
    const last=JSON.parse(fs.readFileSync(file('status.json'),'utf8'));
    const previous=typeof last.proxy==='string'&&last.proxy?last.proxy:(typeof last.lastProxy==='string'?last.lastProxy:'');
    if(previous) {
      lastProxy=previous;
      const url=new URL(previous);
      if(url.port) preferredProxyPort=url.port;
    }
  } catch {}
  const remoteSsh=createRemoteSshManager({
    root,
    home:homeDir(),
    plat:platform.platform,
    environment:process.env,
    log:message=>console.log(`[bridge] ${message}`),
    errorLog:message=>console.error(`[bridge] ${message}`),
    recordEvent:event=>recordTimelineForMode(root,{type:'remote-ssh',...event},activeRunMode),
    manageExit:true
  });
  // 实时执行独立服务（control/execution-server.js）由监管器托管：用户点启动
  // 写入 bridge-settings 的 executionService=on 后，下面 reconcile 会按需拉起、
  // 崩溃自动重启、端口变化重启，桥接停止时一并停止。
  const executionService=createExecutionServiceManager({
    root,
    home:homeDir(),
    scriptPath:path.join(packageDir,'control','execution-server.js'),
    log:message=>console.log(`[bridge] ${message}`),
    errorLog:message=>console.error(`[bridge] ${message}`),
    manageExit:true
  });
  // Cloudflare tunnel for the execution service (quick / fixed domain):
  // spawned from executionTunnel=on, stopped when the intent turns off, when
  // access control is not armed, or when the bridge itself stops.
  const executionTunnel=createExecutionTunnelManager({
    root,
    home:homeDir(),
    log:message=>console.log(`[bridge] ${message}`),
    errorLog:message=>console.error(`[bridge] ${message}`),
    manageExit:true
  });
  // Second named Cloudflare tunnel that publishes the remote HTML preview
  // service on its own fixed domain (htmlPreviewTunnel=on + token file). Kept
  // independent from the execution tunnel (its own state/log/token files and
  // no executionRemoteUrl backfill), stopped with the bridge like the others.
  const htmlPreviewTunnel=createHtmlPreviewTunnelManager({
    root,
    home:homeDir(),
    log:message=>console.log(`[bridge] ${message}`),
    errorLog:message=>console.error(`[bridge] ${message}`),
    manageExit:true
  });
  // A grok-agents daemon launched without the bridge proxy talks to Cursor's
  // upstream directly and every BYOK model fails. Repair on an idle client
  // (no active generation) by relaunching Grok Build with the proxy env.
  const agentsWindowRepair=createAgentsWindowProxyRepair({
    root,
    home:homeDir(),
    environment:process.env,
    plat:platform.platform,
    log:message=>console.log(`[bridge] ${message}`),
    warn:message=>console.error(`[bridge] ${message}`)
  });
  const supervisor=createSupervisor({
    initialProxyPort:preferredProxyPort,
    readSettings:()=>{
      const settings=readBridgeSettings(root);
      activeRunMode=settings.runMode;
      return settings;
    },
    readConnection,
    // gatewayModels returns the whole connection object; only its models array
    // takes the display-name and order overrides. With an empty catalogue
    // (standby without provider models) the engine starts without contacting
    // the gateway and hot-loads models as soon as Magpie connects them.
    fetchCatalogue:async(connection,config)=>{
      const agentReview={mode:config.agentReview?.mode||'official',model:config.agentReview?.model||'',budget:config.agentReview?.budget||'standard',instructions:config.agentReview?.instructions||''};
      const autoReview={
        mode:config.autoReview?.mode||'official',
        model:config.autoReview?.model||'',
        officialTimeoutSeconds:config.autoReview?.officialTimeoutSeconds??15,
        magpieTimeoutSeconds:config.autoReview?.magpieTimeoutSeconds??15,
        retryOnce:config.autoReview?.retryOnce??true,
        backup:{enabled:Boolean(config.autoReview?.backup?.enabled),model:config.autoReview?.backup?.model||''},
        plainApprovalOnFailure:Boolean(config.autoReview?.plainApprovalOnFailure)
      };
      if(!connection.models.length) return {...connection,agentReview,autoReview};
      const catalogue=await gatewayModels(connection);
      return {...catalogue,agentReview,autoReview,models:applyModelPreferences(catalogue.models,{modelNames:config.modelNames,modelOrder:config.modelOrder,modelHidden:config.modelHidden,modelEndpoints:config.modelEndpoints,modelPresets:config.modelPresets,keep:connection.model})};
    },
    writeEffective:text=>atomic(file('effective.json'),text),
    // status.json always advertises the configured mode, so the control panel
    // can tell "saved but not yet applied" apart from the running engine's mode.
    publish:(state,extra)=>status(state,extra),
    // Both directions adapt without restarting Grok Build: console changes
    // write the Cursor keys, while a change made inside Grok Build's own
    // "HTTP Compatibility Mode" is adopted here instead of pausing the proxy.
    // The grok-agents daemon reads its protocol only at spawn, so it is
    // reloaded whenever the effective setting moves ahead of its log.
    applyProxy:proxy=>{
      const journal=file('settings-journal.json');
      const configured=readBridgeSettings(root).httpProtocol||'auto';
      const adopted=adoptExternalProtocol(settings,journal,configured);
      if(adopted&&adopted!==configured) {
        patchBridgeSettings(root,current=>({...current,httpProtocol:adopted}));
        console.log(`[bridge] adopted Grok Build HTTP protocol: ${adopted}`);
        recordTimelineForMode(root,{type:'protocol',httpProtocol:adopted},activeRunMode);
      }
      const result=applyProxy(settings,journal,proxy,adopted||configured);
      try {
        const synced=reconcileDaemonProtocol({home:process.env.CURSOR_BRIDGE_HOME||os.homedir(),environment:process.env,plat:platform.platform,settingsFile:settings});
        if(synced.restarted) console.log(`[bridge] reloaded grok-agents for HTTP protocol ${synced.from} -> ${synced.to}`);
      } catch(error) {
        console.error(`[bridge] grok-agents protocol reload skipped: ${error.message}`);
      }
      return result;
    },
    restoreProxy:()=>{
      const skipped=restoreProxy(file('settings-journal.json'));
      if(Array.isArray(skipped)&&skipped.length) console.warn(`[bridge] Cursor proxy restore skipped externally changed keys: ${skipped.join(', ')}`);
      return skipped;
    },
    // Automatic retention runs online: it batches deletes and never stops the
    // engine or vacuums. It runs in a worker process because Bun's SQLite is
    // synchronous and blocking this loop also stops draining the engine's log
    // pipe. The result is kept for the console.
    pruneDatabase:({tracesDays,sessionsDays,softLimitMB})=>runRetentionWorker({
      runtime:process.execPath,
      bridge:path.join(packageDir,'bridge.js'),
      root,
      tracesDays,
      sessionsDays,
      softLimitMB
    }),
    onPrune:result=>{
      atomic(file('retention.json'),JSON.stringify(result,null,2));
      const line=capacitySummaryLine(result?.capacity);
      if(line) console.log(`[bridge] ${line}`);
    },
    reconcileOrca:({takeover})=>applyOrcaTakeover(takeover),
    reconcileRemoteSsh:state=>remoteSsh.reconcile(state),
    reconcileAgentsWindow:({proxy,backend})=>agentsWindowRepair.tick({proxy,backend}),
    // The execution service and its tunnel follow the connection: while the
    // bridge is disconnected (plugin disabled/removed, stopped) they are
    // stopped so they cannot keep Cursor's Agent Host daemon alive with the
    // dead bridge proxy in its environment (issue #52). The saved
    // executionService/executionTunnel intent stays on and they come back
    // when the connection returns.
    reconcileExecutionService:state=>executionService.reconcile(state.settings,{active:state.active}),
    reconcileExecutionTunnel:state=>{
      executionTunnel.reconcile(state.settings,{active:state.active});
      return htmlPreviewTunnel.reconcile(state.settings,{active:state.active});
    },
    // The engine stays in follow-client mode so switching protocols never
    // restarts it; explicit choices are enforced through Cursor's settings
    // keys (and the relaunched daemon), not through GetServerConfig.
    spawnEngine:({mode,subagentMode,showOfficialModels,preferredProxyPort:port})=>spawn(platform.enginePathFor(packageDir),[file('effective.json')],{
      env:withLoopbackNoProxy({...process.env,CURSOR_BYOK_DATA_DIR:file('data'),CURSOR_BRIDGE_RUN_MODE:mode,CURSOR_BRIDGE_SUBAGENT_MODE:subagentMode,CURSOR_BRIDGE_OFFICIAL_MODELS:showOfficialModels?'1':'0',CURSOR_BRIDGE_HTTP_PROTOCOL:'auto',...(port?{CURSOR_BRIDGE_PROXY_PORT:port}:{})}),stdio:['pipe','pipe','pipe'],windowsHide:true
    }),
    // Native diagnostics can contain request information; keep them in a private local file.
    // Lite mode's engine emits only error-level lines, so engine.log stays
    // empty during normal forwarding but still captures failures.
    onEngineStderr:appendEngineLog,
    wait,
    isEnding:()=>ending
  });
  for(const signal of ['SIGTERM','SIGINT']) process.on(signal,()=>{
    if(ending) return;
    ending=true;
    // Detach the injected files the moment the signal arrives instead of
    // waiting for the finally block: tearing the engine down can take up to
    // engineStopTimeoutMs (12s), longer than the console's stop grace window,
    // and a SIGKILL in that window would leave the Agents Window hook pointing
    // at a dead proxy port (issue #37). The removal is synchronous and every
    // later publish skips re-writing while stopping.
    stopping=true;
    recordTimelineForMode(root,{type:'signal',signal},activeRunMode);
    try { removeAgentEnv(root); } catch { /* best effort before shutdown */ }
    try { syncGrokCli('stopped'); } catch { /* best effort before shutdown */ }
  });
  try {
    await supervisor.run();
  } finally {
    await executionService.shutdown();
    await executionTunnel.shutdown();
    await htmlPreviewTunnel.shutdown();
    remoteSsh.shutdown();
    lockHandle.release();
  }
} else {throw new Error('usage: node bridge.js status|supervise|restore|retain|run-report');}
