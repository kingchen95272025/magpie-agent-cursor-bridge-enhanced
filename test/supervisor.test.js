import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createSupervisor, engineStartFailureMessage} from '../lib/supervisor.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CONNECTION=JSON.stringify({enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'m',models:[{id:'m'}]});
const BASE_SETTINGS={runMode:'default',subagentMode:'async',refreshSeconds:15,gatewayGraceSeconds:60,modelNames:{},modelOrder:[]};

// A ChildProcess-shaped fake: the supervisor only needs stdout/stderr, once(),
// kill(), pid and the exitCode/signalCode contract. Ready is emitted on the
// next tick so the readline interface is attached first.
function fakeEngine({ready=true,exitEarly=false,onKill,stderr='',proxy='http://127.0.0.1:58160',backend='http://127.0.0.1:53902'}) {
  const child=new EventEmitter();
  child.stdout=new PassThrough();
  child.stderr=new PassThrough();
  child.exitCode=null;
  child.signalCode=null;
  child.pid=4242;
  child.kills=[];
  const end=()=>{child.stdout.end();child.stderr.end();};
  child.kill=(signal)=>{
    child.kills.push(signal);
    onKill?.(signal);
    if(child.exitCode!==null||child.signalCode!==null) return false;
    child.exitCode=0;
    end();
    child.emit('exit',0,null);
    return true;
  };
  process.nextTick(()=>{
    if(exitEarly) {
      if(stderr) child.stderr.write(stderr);
      child.exitCode=1;
      end();
      child.emit('exit',1,null);
      return;
    }
    if(ready) child.stdout.write(JSON.stringify({event:'ready',proxy,backend})+'\n');
  });
  return child;
}

function harness(options={}) {
  const events=[];
  const state={spawns:[],effective:[],publishes:[],proxies:[],restores:0,children:[],kills:[]};
  let loopTicks=0;
  let clock=options.clock??1000;
  let settingsCalls=0;
  const supervisor=createSupervisor({
    spawnEngine:(spawn)=>{
      events.push(['spawn',spawn.mode]);
      const child=fakeEngine({
        ready:options.ready??true,
        exitEarly:options.exitEarly??false,
        stderr:options.stderr??'',
        proxy:options.proxy?.(state),
        backend:options.backend?.(state),
        onKill:(signal)=>{events.push(['kill',signal]);state.kills.push(signal);}
      });
      state.children.push(child);
      state.spawns.push(spawn);
      return child;
    },
    publish:(name,extra)=>{state.publishes.push({state:name,...extra});events.push(['publish',name]);},
    readSettings:()=>options.configure?options.configure(state,settingsCalls++):{...BASE_SETTINGS},
    readConnection:()=>options.connection?options.connection(state):CONNECTION,
    fetchCatalogue:async(connection,config)=>{
      events.push(['catalogue']);
      return options.catalogue?options.catalogue(connection,config,state):{models:[{id:'m'}]};
    },
    writeEffective:(text)=>{state.effective.push(JSON.parse(text));events.push(['effective']);},
    applyProxy:(proxy)=>{
      events.push(['apply',proxy]);
      state.proxies.push(proxy);
      if(options.applyProxy) options.applyProxy(proxy,state);
    },
    restoreProxy:()=>{events.push(['restore']);state.restores+=1;if(options.restoreProxy) options.restoreProxy(state);},
    pruneDatabase:options.pruneDatabase,
    onPrune:options.onPrune,
    reconcileOrca:options.reconcileOrca,
    orcaIntervalMs:options.orcaIntervalMs??30*1000,
    reconcileExecutionService:options.reconcileExecutionService,
    reconcileExecutionTunnel:options.reconcileExecutionTunnel,
    reconcileAgentsWindow:options.reconcileAgentsWindow,
    onEngineStderr:()=>{},
    wait:async(ms)=>{
      if(ms===1) loopTicks+=1;
      if(options.wait) await options.wait(ms,state,{advance:(delta)=>{clock+=delta;}});
      else if(ms===1) clock+=20000;
    },
    now:()=>clock,
    isEnding:()=>options.isEnding?options.isEnding(state,loopTicks):loopTicks>=(options.maxTicks??1),
    initialProxyPort:options.initialProxyPort??'',
    engineReadyTimeoutMs:50,
    engineStopTimeoutMs:10,
    connectionGraceMs:options.connectionGraceMs,
    loopIntervalMs:1,
    retentionIntervalMs:options.retentionIntervalMs??6*60*60*1000,
    retentionInitialDelayMs:options.retentionInitialDelayMs??60*1000
  });
  return {supervisor,state,events,clock:()=>clock};
}

test('a malformed settings file on startup does not crash the supervisor',async()=>{
 let restores=0;
 const h=harness({
  maxTicks:1,
  restoreProxy:()=>{restores+=1;if(restores===1) throw new Error('invalid settings JSONC');},
  connection:()=>'{}'
 });
 await h.supervisor.run();
 assert.equal(restores,3,'startup, the disconnect path and the exit path each restore');
 assert.ok(h.state.publishes.some(entry=>entry.state==='disconnected'));
 assert.ok(h.state.publishes.some(entry=>entry.state==='stopped'),'the supervisor reaches its normal exit');
});
test('a failing restore during shutdown still publishes stopped',async()=>{
 const h=harness({maxTicks:1,restoreProxy:()=>{throw new Error('invalid settings JSONC');}});
 await h.supervisor.run();
 assert.ok(h.state.publishes.some(entry=>entry.state==='stopped'));
});
test('a valid connection starts the engine and publishes the proxy',async()=>{
  const h=harness({maxTicks:1});
  await h.supervisor.run();
  assert.deepEqual(h.state.spawns,[{mode:'default',subagentMode:'async',showOfficialModels:false,preferredProxyPort:''}]);
  const connected=h.state.publishes.find(entry=>entry.state==='connected');
  assert.ok(connected);
  assert.equal(connected.mode,'default');
  assert.equal(connected.engineMode,'default');
  assert.equal(connected.proxy,'http://127.0.0.1:58160');
  assert.equal(connected.backend,'http://127.0.0.1:53902');
  assert.equal(connected.pid,4242);
  // start() writes the proxy and the loop re-applies it every pass; the real
  // applyProxy() makes the second call a no-op, so only the value matters.
  assert.deepEqual([...new Set(h.state.proxies)],['http://127.0.0.1:58160']);
  assert.deepEqual(h.state.effective,[{models:[{id:'m'}]}]);
});

test('a stale selected model keeps the engine and proxy with a reselect warning',async()=>{
  const stale=JSON.stringify({enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'removed-model',models:[{id:'m'}]});
  const h=harness({maxTicks:2,connection:()=>stale});
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the engine starts from the degraded connection');
  assert.ok(!h.state.publishes.some(entry=>entry.state==='error'),'the stale selection is not a connection error');
  const connected=h.state.publishes.filter(entry=>entry.state==='connected');
  assert.ok(connected.length>=1);
  assert.equal(connected[0].model,null,'the stale selection is dropped');
  assert.match(String(connected[0].warning||''),/selected model missing from catalogue: removed-model/);
  assert.match(String(connected[0].warning||''),/reselect/);
  assert.match(String(connected[0].warning||''),/official models remain available/);
  assert.deepEqual(h.state.effective[0],{models:[{id:'m'}]},'the catalogue is kept');

  // Once a valid model is selected again the warning clears without a restart.
  const fixed=JSON.stringify({enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'m',models:[{id:'m'}]});
  const h2=harness({
    maxTicks:3,
    connection:(state)=>state.publishes.some(entry=>entry.state==='connected')?fixed:stale,
    isEnding:(state)=>state.publishes.filter(entry=>entry.state==='connected'&&!entry.warning).length>=1
  });
  await h2.supervisor.run();
  const states=h2.state.publishes.filter(entry=>entry.state==='connected');
  assert.match(String(states[0].warning||''),/selected model missing/);
  assert.equal(states.at(-1).warning,undefined,'the warning clears after a valid selection returns');
  assert.equal(states.at(-1).model,'m');
  assert.equal(h2.state.spawns.length,1,'catalogue hot-swap instead of an engine restart');
});

test('a restarted engine publishes its new proxy and backend addresses',async()=>{
  const seen=[];
  const h=harness({
    maxTicks:5,
    proxy:(state)=>state.spawns.length?'http://127.0.0.1:58161':'http://127.0.0.1:58160',
    backend:(state)=>state.spawns.length?'http://127.0.0.1:53903':'http://127.0.0.1:53902',
    reconcileAgentsWindow:({proxy,backend})=>{seen.push(`${proxy}|${backend}`);},
    wait:async(ms,state,{advance})=>{
      advance(20000);
      if(state.children.length===1&&state.spawns.length===1&&!state.crashed){
        state.crashed=true;
        const child=state.children[0];
        child.exitCode=1;
        child.emit('exit',1,null);
      }
    },
    isEnding:(state,tick)=>tick>=3
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,2,'the crashed engine is replaced');
  const connected=h.state.publishes.filter(entry=>entry.state==='connected');
  assert.equal(connected[0].proxy,'http://127.0.0.1:58160');
  assert.equal(connected[0].backend,'http://127.0.0.1:53902');
  assert.equal(connected.at(-1).proxy,'http://127.0.0.1:58161');
  assert.equal(connected.at(-1).backend,'http://127.0.0.1:53903');
  // The Agents Window reconcile hook receives the restarted engine's new
  // addresses on the next loop pass (the crash itself reports nulls).
  assert.ok(seen.includes('http://127.0.0.1:58161|http://127.0.0.1:53903'));
  assert.deepEqual([...new Set(h.state.proxies)],['http://127.0.0.1:58160','http://127.0.0.1:58161']);
});

test('execution service reconcile runs on every loop pass with current settings',async()=>{
  const calls=[];
  const h=harness({
    maxTicks:2,
    configure:()=>({...BASE_SETTINGS,executionService:'on',executionPort:3655}),
    reconcileExecutionService:({settings,active})=>{calls.push(`${settings.executionService}:${settings.executionPort}:${active}`);}
  });
  await h.supervisor.run();
  assert.ok(calls.length>=2,'called on every loop pass');
  assert.ok(calls.every((call)=>call.startsWith('on:3655:')),'the configured settings reach the manager');
  assert.equal(calls[0],'on:3655:false','the first pass has no engine yet');
  assert.ok(calls.slice(1).every((call)=>call==='on:3655:true'),'the running engine keeps the managed service on');
  // While disconnected the service is stopped (active=false) so it cannot
  // keep Cursor's Agent Host daemon alive with the dead bridge proxy (issue #52).
  const offline=[];
  const h2=harness({
    connection:()=>'{}',
    maxTicks:1,
    configure:()=>({...BASE_SETTINGS,executionService:'on',executionPort:3655}),
    reconcileExecutionService:({settings,active})=>{offline.push(`${settings.executionService}:${active}`);}
  });
  await h2.supervisor.run();
  assert.ok(offline.includes('on:false'));
});
test('execution tunnel reconcile also follows the connection state',async()=>{
  const calls=[];
  const h=harness({
    maxTicks:2,
    configure:()=>({...BASE_SETTINGS,executionTunnel:'on'}),
    reconcileExecutionTunnel:({settings,active})=>{calls.push(`${settings.executionTunnel}:${active}`);}
  });
  await h.supervisor.run();
  assert.ok(calls.length>=2);
  assert.equal(calls[0],'on:false','no engine yet');
  assert.ok(calls.slice(1).every((call)=>call==='on:true'),'the tunnel follows a running engine');
});
test('an inactive connection never starts the engine',async()=>{
  const h=harness({connection:()=>'{}',maxTicks:1});
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,0);
  const disconnected=h.state.publishes.find(entry=>entry.state==='disconnected');
  assert.ok(disconnected);
  assert.equal(disconnected.engineMode,null);
});

const STANDBY=JSON.stringify({enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'',models:[]});

test('a standby connection with no models starts the engine and publishes standby',async()=>{
  const h=harness({
    connection:()=>STANDBY,
    maxTicks:1,
    catalogue:(connection)=>({...connection})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the engine starts before any provider model exists');
  const standby=h.state.publishes.find(entry=>entry.state==='standby');
  assert.ok(standby);
  assert.equal(standby.models,0);
  assert.equal(standby.model,null);
  assert.equal(standby.proxy,'http://127.0.0.1:58160');
  assert.equal(standby.pid,4242);
  assert.deepEqual(h.state.effective,[{enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'',models:[]}]);
  assert.equal(h.state.publishes.some(entry=>entry.state==='connected'),false);
});

test('models connecting later move standby to connected without restarting the engine',async()=>{
  let reads=0;
  const h=harness({
    connection:()=>reads++===0?STANDBY:CONNECTION,
    maxTicks:2,
    catalogue:(connection)=>({...connection})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the running standby engine is kept');
  assert.ok(h.state.publishes.some(entry=>entry.state==='standby'));
  assert.ok(h.state.publishes.some(entry=>entry.state==='connected'));
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminates the engine');
  assert.equal(h.state.effective.length,2,'the real catalogue is hot-written once');
  assert.equal(h.state.effective.at(-1).models.length,1);
});

test('a transient gateway failure keeps the engine and recovers on the next refresh',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.publishes.filter(entry=>entry.state==='connected'&&!entry.warning).length>=2,
    wait:async(ms,state,{advance})=>{advance(20000);},
    catalogue:async()=>{
      calls+=1;
      if(calls===2) throw new Error('gateway down');
      return {models:[{id:'m'}]};
    }
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the running engine is kept during the outage');
  const warning=h.state.publishes.find(entry=>entry.warning);
  assert.ok(warning);
  assert.match(warning.warning,/gateway down/);
  assert.equal(warning.models,1);
  assert.equal(h.state.publishes.filter(entry=>entry.state==='connected'&&!entry.warning).length,2,'it recovers after the gateway returns');
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
});

test('a run-mode change restarts the engine once and carries the proxy port',async()=>{
  let calls=0;
  const h=harness({
    initialProxyPort:'5555',
    isEnding:(state)=>state.spawns.length>=2,
    configure:()=>({...BASE_SETTINGS,runMode:calls++===0?'default':'lite'})
  });
  await h.supervisor.run();
  assert.deepEqual(h.state.spawns.map(entry=>[entry.mode,entry.preferredProxyPort]),[['default','5555'],['lite','58160']]);
  assert.equal(h.state.children[0].kills.length,1,'the old engine stops before the new one starts');
  assert.equal(h.state.effective.length,2);
});

test('an official-models toggle restarts the engine once',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.spawns.length>=2,
    configure:()=>({...BASE_SETTINGS,showOfficialModels:calls++===0?false:true})
  });
  await h.supervisor.run();
  assert.deepEqual(h.state.spawns.map(entry=>entry.showOfficialModels),[false,true]);
  assert.equal(h.state.children[0].kills.length,1,'the old engine stops before the new one starts');
  const connected=h.state.publishes.filter(entry=>entry.state==='connected').at(-1);
  assert.equal(connected.engineOfficialModels,true);
});

test('an Auto-Review classifier change restarts the engine once',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.spawns.length>=2,
    configure:()=>({...BASE_SETTINGS,autoReview:calls++===0?{mode:'official',model:''}:{mode:'magpie',model:'group/opus'}})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,2,'a classifier source change restarts the engine once');
  assert.equal(h.state.children[0].kills.length,1,'the old engine stops before the new one starts');
});

test('an Auto-Review timeout, retry or backup change restarts the engine once',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.spawns.length>=2,
    configure:()=>({...BASE_SETTINGS,autoReview:calls++===0
      ?{mode:'official',model:'',officialTimeoutSeconds:15,magpieTimeoutSeconds:15,retryOnce:true,backup:{enabled:false,model:''},plainApprovalOnFailure:false}
      :{mode:'official',model:'',officialTimeoutSeconds:30,magpieTimeoutSeconds:20,retryOnce:false,backup:{enabled:true,model:'group/backup'},plainApprovalOnFailure:true}})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,2,'classifier timeout and backup changes restart the engine once');
  assert.equal(h.state.children[0].kills.length,1,'the old engine stops before the new one starts');
});

test('a request protocol change needs no engine restart',async()=>{
  let calls=0;
  const h=harness({
    maxTicks:2,
    configure:()=>({...BASE_SETTINGS,httpProtocol:calls++===0?'auto':'http2'})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the engine always follows the client protocol');
  assert.ok(h.state.proxies.length>=2,'setup still applies the proxy every pass');
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
});

test('a display-name change hot-swaps the catalogue without restarting',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.effective.length>=2,
    configure:()=>{calls+=1;return {...BASE_SETTINGS,modelNames:calls===1?{}:{m:'Opus'}};},
    catalogue:async(connection,config)=>({models:[{id:'m',name:config.modelNames.m||'m'}]})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'no engine restart');
  assert.equal(h.state.effective.length,2);
  assert.equal(h.state.effective[1].models[0].name,'Opus');
});

test('switching the selected Magpie model hot-swaps the catalogue without restarting the engine',async()=>{
  let reads=0;
  const h=harness({
    isEnding:(state)=>state.effective.length>=2,
    connection:()=>{
      reads+=1;
      return JSON.stringify({
        enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',
        model:reads===1?'m1':'m2',
        models:[{id:'m1'},{id:'m2'}]
      });
    },
    catalogue:async(connection)=>({model:connection.model,models:connection.models})
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'switching selected models restarts nothing');
  assert.deepEqual(h.state.effective.map((entry)=>entry.model),['m1','m2']);
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
  assert.ok(h.state.proxies.every((proxy)=>proxy==='http://127.0.0.1:58160'),'the proxy address stays identical');
});

test('an external proxy change pauses and restores Cursor settings',async()=>{
  const h=harness({
    isEnding:(state)=>state.publishes.some(entry=>entry.state==='paused'),
    wait:async()=>{},
    applyProxy:(proxy,state)=>{
      // The first pass applies twice (start + loop); the third call is the
      // first one of the next pass, where the external change surfaces.
      if(state.proxies.length>=3) throw new Error('Cursor proxy settings changed externally');
    }
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1);
  assert.equal(h.state.publishes.some(entry=>entry.state==='error'),true);
  const paused=h.state.publishes.find(entry=>entry.state==='paused');
  assert.ok(paused);
  assert.match(paused.reason,/其他程序/);
  assert.ok(h.state.restores>=2);
});

test('a failing restore after an apply failure still pauses instead of restarting every pass',async()=>{
  const h=harness({
    maxTicks:4,
    wait:async()=>{},
    applyProxy:(proxy,state)=>{
      if(state.proxies.length>=3) throw new Error('Cursor proxy settings changed externally');
    },
    restoreProxy:()=>{throw new Error('settings and the journal are unreadable');}
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the paused state holds even when restore throws');
  assert.ok(h.state.publishes.some(entry=>entry.state==='paused'));
  assert.equal(h.state.children[0].kills.length,1,'the engine was stopped once');
});

test('a proxy write that fails while starting pauses instead of respawning every pass',async()=>{
  const h=harness({
    maxTicks:4,
    wait:async()=>{},
    applyProxy:(proxy,state)=>{
      // The first call happens inside start(), after the engine is ready.
      if(state.proxies.length===1) throw new Error('Cursor proxy settings changed externally');
    },
    restoreProxy:()=>{throw new Error('settings and the journal are unreadable');}
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the failed start is not retried while the connection is unchanged');
  assert.equal(h.state.children[0].kills.length,1,'the engine spawned for that start is stopped once');
  assert.ok(h.state.publishes.some((entry)=>entry.state==='paused'));
  assert.ok(h.state.publishes.some((entry)=>entry.state==='error'));
});

test('an engine crash is restarted in place without touching Cursor\'s proxy',async()=>{
  const h=harness({
    isEnding:(state)=>state.spawns.length>=2,
    wait:async(ms,state)=>{
      const child=state.children[0];
      if(ms===1&&child&&child.exitCode===null) {
        child.exitCode=1;
        child.stdout.end();
        child.stderr.end();
        child.emit('exit',1,null);
      }
    }
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,2);
  assert.equal(h.state.children[0].kills.length,0,'an already exited engine is not killed again');
  // Restoring and re-applying http.proxy makes Cursor rebuild every
  // transport, which cuts the conversation. The replacement engine reuses the
  // port, so the proxy is left untouched across the restart.
  const kinds=h.events.map((entry)=>entry[0]);
  const first=kinds.indexOf('spawn');
  const second=kinds.indexOf('spawn',first+1);
  assert.ok(second>first);
  assert.equal(kinds.slice(first,second).filter((kind)=>kind==='restore').length,0);
});

test('a sustained catalogue outage keeps the running engine and the proxy',async()=>{
  let calls=0;
  const h=harness({
    isEnding:(state)=>state.publishes.filter((entry)=>entry.warning).length>=5,
    wait:async(ms,state,{advance})=>{advance(20000);},
    catalogue:async()=>{
      calls+=1;
      if(calls>1) throw new Error('gateway down');
      return {models:[{id:'m'}]};
    }
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1,'the engine is never torn down');
  assert.equal(h.state.publishes.some((entry)=>entry.state==='error'),false);
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
  const warnings=h.state.publishes.filter((entry)=>entry.warning).map((entry)=>entry.warning);
  assert.equal(new Set(warnings).size,1,'the warning text is stable across polls so status.json is not rewritten');
  assert.match(warnings[0],/gateway down/);
});

test('a connection file caught mid-write does not stop the running engine',async()=>{
  let reads=0;
  const h=harness({
    maxTicks:4,
    connection:()=>{reads+=1;return reads===2?'{"enabled":true,':CONNECTION;},
    wait:async(ms,state,{advance})=>{advance(1000);}
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,1);
  assert.equal(h.state.publishes.some((entry)=>entry.state==='error'),false);
  assert.equal(h.state.publishes.some((entry)=>entry.state==='disconnected'),false);
  assert.equal(h.state.children[0].kills.length,1,'only the final shutdown terminated the engine');
});

test('an inactive connection disconnects once the grace window expires',async()=>{
  let reads=0;
  const h=harness({
    maxTicks:5,
    connectionGraceMs:2000,
    connection:()=>{reads+=1;return reads===1?CONNECTION:'{}';},
    wait:async(ms,state,{advance})=>{advance(1000);}
  });
  await h.supervisor.run();
  // One inactive poll keeps the engine; a persistent disconnect still applies.
  assert.equal(h.state.publishes.some((entry)=>entry.state==='disconnected'),true);
  assert.equal(h.state.children[0].kills.length,1);
});

test('orca takeover applies the saved setting immediately and on change',async()=>{
  const calls=[];
  let reads=0;
  const h=harness({
    maxTicks:4,
    configure:()=>({...BASE_SETTINGS,orcaTakeover:reads++<2?'on':'off'}),
    reconcileOrca:async({takeover})=>{calls.push(takeover);}
  });
  await h.supervisor.run();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.deepEqual(calls,['on','off']);
});

test('orca takeover is retried on the configured interval',async()=>{
  const calls=[];
  const h=harness({
    maxTicks:4,
    orcaIntervalMs:30000,
    reconcileOrca:async({takeover})=>{calls.push(takeover);}
  });
  await h.supervisor.run();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.deepEqual(calls,['on','on']);
});

test('stop restores Cursor settings before terminating the engine',async()=>{
  const h=harness({maxTicks:1});
  await h.supervisor.run();
  const kinds=h.events.map(entry=>entry[0]);
  const restoreIndex=kinds.lastIndexOf('restore');
  const killIndex=kinds.indexOf('kill');
  assert.ok(restoreIndex>=0&&killIndex>restoreIndex,'restore precedes kill');
  assert.deepEqual(h.state.kills,['SIGTERM']);
});

test('retention runs in the background without blocking the engine',async()=>{
  let ran=0;
  const pruned=[];
  const h=harness({
    isEnding:(state)=>ran>0&&state.publishes.some(entry=>entry.state==='connected'),
    retentionInitialDelayMs:0,
    configure:()=>({...BASE_SETTINGS,tracesRetentionDays:7,sessionsRetentionDays:0}),
    pruneDatabase:async(options)=>{ran+=1;return {at:'2026-01-01T00:00:00.000Z',calls:3,traces:2,sessions:0,tracesDays:options.tracesDays,sessionsDays:options.sessionsDays};},
    onPrune:(result)=>{pruned.push(result);}
  });
  await h.supervisor.run();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.equal(ran,1);
  assert.equal(h.state.spawns.length,1,'the engine still starts while retention runs');
  assert.equal(pruned[0].calls,3);
  assert.equal(pruned[0].tracesDays,7);
});

test('retention is skipped in lite mode',async()=>{
  let ran=0;
  const h=harness({
    isEnding:(state)=>state.publishes.some(entry=>entry.state==='connected'),
    retentionInitialDelayMs:0,
    configure:()=>({...BASE_SETTINGS,runMode:'lite',tracesRetentionDays:7,sessionsRetentionDays:0}),
    pruneDatabase:async()=>{ran+=1;return {};}
  });
  await h.supervisor.run();
  await new Promise((resolve)=>setImmediate(resolve));
  assert.equal(ran,0);
});

test('a failing retention recorder cannot surface as an unhandled rejection',async()=>{
  const rejections=[];
  const pruned=[];
  let calls=0;
  const onUnhandled=(reason)=>{rejections.push(reason);};
  process.on('unhandledRejection',onUnhandled);
  try {
    const h=harness({
      maxTicks:2,
      retentionInitialDelayMs:0,
      retentionIntervalMs:1000,
      configure:()=>({...BASE_SETTINGS,tracesRetentionDays:7,sessionsRetentionDays:0}),
      pruneDatabase:async()=>{
        calls+=1;
        if(calls===1) throw new Error('database is locked');
        return {at:'2026-01-02T00:00:00.000Z',calls:1,traces:0,sessions:0};
      },
      onPrune:(result)=>{
        pruned.push(result);
        if(result.error) throw new Error('retention.json is not writable');
      },
      // The failed prune is retried an hour later; let the pruning chain settle
      // first, then move the clock so the second run actually starts.
      wait:async(ms,state,{advance})=>{
        await new Promise((resolve)=>setImmediate(resolve));
        advance(60*60*1000);
      }
    });
    await h.supervisor.run();
    // unhandledRejection is emitted on a later turn of the event loop.
    await new Promise((resolve)=>setTimeout(resolve,50));
    assert.equal(calls,2,'the failed prune is retried and the second run succeeds');
    assert.equal(pruned.length,2);
    assert.match(pruned[0].error,/database is locked/);
    assert.equal(pruned[1].calls,1,'the successful result is still recorded');
    assert.ok(h.state.publishes.some((entry)=>entry.state==='stopped'),'the supervisor reaches its normal exit');
  } finally {
    process.off('unhandledRejection',onUnhandled);
  }
  assert.deepEqual(rejections,[],'the retention failure is contained');
});

test('an engine that exits before ready reports an error',async()=>{
  const h=harness({
    exitEarly:true,
    isEnding:(state)=>state.publishes.some(entry=>entry.state==='error')
  });
  await h.supervisor.run();
  const error=h.state.publishes.find(entry=>entry.state==='error');
  assert.ok(error);
  assert.match(error.reason,/bridge engine stopped/);
  assert.equal(h.state.spawns.length,1);
  assert.equal(h.state.children[0].kills.length,0);
});

test('a database migrated by a newer engine is reported as a downgrade failure',async()=>{
  const stderr=[
    '2026-12-22T08:11:44Z ERROR cursor_server::store::migrations: database migration stage failed stage="migration history validation" error=migration 12 was previously applied but is missing in the resolved migrations',
    'Error: Migration(VersionMissing(12))',
    ''
  ].join('\n');
  const message=engineStartFailureMessage(stderr,1,null);
  assert.match(message,/bridge engine stopped \(1\)/);
  assert.match(message,/缺少迁移 12/);
  assert.match(message,/升级到最新版插件/);
  assert.doesNotMatch(message,/certificate trust/i);
  assert.match(engineStartFailureMessage('Error: bridge requires an already trusted CA\n',1,null),/already trusted CA.*check certificate trust/);
  const h=harness({
    exitEarly:true,
    stderr,
    isEnding:(state)=>state.publishes.some(entry=>entry.state==='error')
  });
  await h.supervisor.run();
  const error=h.state.publishes.find(entry=>entry.state==='error');
  assert.ok(error);
  assert.match(error.reason,/缺少迁移 12/);
  assert.equal(h.state.spawns.length,1);
});

test('repeated engine startup failures back off instead of respawning every loop',async()=>{
  const delays=[];
  const h=harness({
    exitEarly:true,
    wait:async(ms,state,{advance})=>{delays.push(ms);advance(ms);},
    isEnding:(state)=>state.publishes.filter(entry=>entry.state==='error').length>=3
  });
  await h.supervisor.run();
  assert.equal(h.state.spawns.length,3);
  assert.deepEqual(delays,[1,2],'the retry delay grows between consecutive startup failures');
});

test('supervisor start writes the agents-window hook into CURSOR_BRIDGE_HOME, not the real home', {skip: process.platform === 'win32', timeout: 15000}, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-hook-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true, maxRetries: 6, retryDelay: 50}));
  const realHome = path.join(base, 'real-home');
  const isolatedHome = path.join(base, 'isolated-home');
  const root = path.join(base, 'root');
  for (const dir of [realHome, isolatedHome, root]) fs.mkdirSync(dir, {recursive: true});
  const realRc = path.join(realHome, '.zshrc');
  fs.writeFileSync(realRc, '# user rc sentinel\n');
  const child = spawn(process.execPath, [path.join(repoRoot, 'bridge.js'), 'supervise'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: realHome,
      CURSOR_BRIDGE_HOME: isolatedHome,
      CURSOR_BRIDGE_ROOT: root,
      CURSOR_BRIDGE_SETTINGS: path.join(base, 'settings.json'),
      SHELL: '/bin/zsh',
      ZDOTDIR: ''
    },
    stdio: 'ignore'
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const isolatedRc = path.join(isolatedHome, '.zshrc');
  let hook = '';
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      hook = fs.readFileSync(isolatedRc, 'utf8');
      if (hook.includes('cursor-bridge agents-window')) break;
    } catch {
      /* written shortly after start */
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(hook, /cursor-bridge agents-window/, 'the isolated home must receive the rc hook');
  assert.match(hook, new RegExp(path.join(root, 'agent-env').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(fs.readFileSync(realRc, 'utf8'), '# user rc sentinel\n', 'the real home rc must stay untouched');
});

test('shutdown clears the engine stop timer instead of lingering for the full grace period', {timeout: 15000}, () => {
  // A real supervisor process with a real timer: the fake engine exits as soon
  // as it is signalled, so the process must terminate far sooner than the
  // configured engineStopTimeoutMs.
  const supervisorUrl = pathToFileURL(path.join(repoRoot, 'lib/supervisor.js')).href;
  const script = `
    import {EventEmitter} from 'node:events';
    import {PassThrough} from 'node:stream';
    import {createSupervisor} from ${JSON.stringify(supervisorUrl)};
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.pid = 4242;
    child.kill = (signal) => {
      if (child.exitCode !== null) return false;
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', 0, signal);
      return true;
    };
    process.nextTick(() => child.stdout.write(JSON.stringify({event: 'ready', proxy: 'http://127.0.0.1:58160', backend: 'http://127.0.0.1:53902'}) + '\\n'));
    let ended = false;
    const supervisor = createSupervisor({
      spawnEngine: () => child,
      publish: () => {},
      readSettings: () => ({runMode: 'default', subagentMode: 'async', refreshSeconds: 15, gatewayGraceSeconds: 60, modelNames: {}, modelOrder: []}),
      readConnection: () => JSON.stringify({enabled: true, gateway: 'http://127.0.0.1:3425/v1', key: 'k', model: 'm', models: [{id: 'm'}]}),
      fetchCatalogue: async () => ({models: [{id: 'm'}]}),
      writeEffective: () => {},
      applyProxy: () => {},
      restoreProxy: () => {},
      wait: (ms) => { if (ms === 1) { ended = true; return Promise.resolve(); } return new Promise((resolve) => setTimeout(resolve, ms)); },
      now: () => Date.now(),
      isEnding: () => ended,
      engineReadyTimeoutMs: 200,
      engineStopTimeoutMs: 3000,
      loopIntervalMs: 1
    });
    const started = Date.now();
    await supervisor.run();
    process.on('exit', () => console.log('EXIT_MS=' + (Date.now() - started)));
  `;
  const started = Date.now();
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 10000
  });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0, result.stderr);
  const reported = Number(/EXIT_MS=(\d+)/.exec(result.stdout)?.[1] || 0);
  assert.ok(reported > 0, `child did not finish: ${result.stdout} ${result.stderr}`);
  assert.ok(elapsed < 2500, `supervisor process lingered ${elapsed}ms after its engine had exited (grace timer not cleared)`);
});
