import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {validate,gatewayModels,standbyConnection,resolveConnection,resolveStaleSelection,magpieGatewayBase,chooseConnection,chooseConnectionText,MAGPIE_AGENT_KEY} from '../lib/config.js';
import {connect,agent} from '../agent.js';
import {version} from '../version.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const manifest=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
const c={enabled:true,gateway:'http://127.0.0.1:3425/v1',key:'test-only',model:'provider/model',models:[{id:'provider/model'}]};
test('plugin is a Magpie agent and maps supplied credentials and models',()=>{assert.equal(agent.id,'cursor-bridge');const out=connect({gateway:{v1:c.gateway,key:c.key},models:c.models});assert.equal(out.key,c.key);assert.deepEqual(validate({...out,model:c.model}).models,[{id:c.model,name:c.model,context:null}]);});
test('disconnected configuration is inactive',()=>{assert.equal(validate({}),null);assert.equal(validate({...c,enabled:false}),null);});
test('refuses remote gateway and credential-bearing URL',()=>{for(const gateway of ['https://evil.example/v1','http://127.0.0.1.evil.example','http://key@127.0.0.1','file:///tmp/test'])assert.throws(()=>validate({...c,gateway}));});
test('selected model must exist and IDs must be unique',()=>{assert.throws(()=>validate({...c,model:'missing'}));assert.throws(()=>validate({...c,models:[...c.models,...c.models]}));});
test('empty catalogue is a valid standby connection',()=>{
  const standby=standbyConnection(c.gateway);
  assert.deepEqual(validate(standby),standby);
  assert.equal(standby.key,MAGPIE_AGENT_KEY);
  assert.deepEqual(standby.models,[]);
  assert.equal(standby.model,'');
  // A selection still cannot point outside an empty catalogue.
  assert.throws(()=>validate({...c,model:'missing',models:[]}));
});
test('resolveConnection stays in standby only while Magpie has no models',()=>{
  const gateway='http://127.0.0.1:3999/v1';
  assert.deepEqual(JSON.parse(resolveConnection('{}',{gateway,empty:true})),standbyConnection(gateway));
  assert.equal(resolveConnection('{}',{gateway,empty:false}),'{}');
  // A partial file from the CLI is replaced by standby when no models exist.
  assert.deepEqual(JSON.parse(resolveConnection(JSON.stringify({model:'p/m'}),{gateway,empty:true})),standbyConnection(gateway));
  // A real connection wins while Magpie still has models.
  const real=JSON.stringify(c);
  assert.equal(resolveConnection(real,{gateway,empty:false}),real);
  // With no provider models left a stale selection falls back to standby on
  // the same gateway and key instead of failing validation in a loop.
  assert.deepEqual(JSON.parse(resolveConnection(real,{gateway,empty:true})),{...standbyConnection(c.gateway),key:c.key});
  // An explicit disable is always a disconnect.
  const off=JSON.stringify({...c,enabled:false});
  assert.equal(resolveConnection(off,{gateway,empty:true}),off);
});
test('resolveStaleSelection drops only the stale selection and keeps the catalogue',()=>{
  const stale=JSON.stringify({...c,model:'removed/model',models:[{id:'provider/model'},{id:'provider/other'}]});
  const degraded=resolveStaleSelection(stale);
  assert.ok(degraded);
  assert.equal(degraded.model,'removed/model');
  assert.deepEqual(JSON.parse(degraded.text),{...c,model:'',models:[{id:'provider/model'},{id:'provider/other'}]});
  assert.doesNotThrow(()=>validate(JSON.parse(degraded.text)));
  // Nothing to degrade: a valid selection, an empty selection, an empty
  // catalogue, a disabled connection or malformed JSON.
  assert.equal(resolveStaleSelection(JSON.stringify(c)),null);
  assert.equal(resolveStaleSelection(JSON.stringify({...c,model:''})),null);
  assert.equal(resolveStaleSelection(JSON.stringify({...c,model:'missing',models:[]})),null);
  assert.equal(resolveStaleSelection(JSON.stringify({...c,enabled:false,model:'missing'})),null);
  assert.equal(resolveStaleSelection('{'),null);
});
test('magpieGatewayBase takes the port from gateway.json and probes loopback only',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cursor-bridge-gateway-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.equal(magpieGatewayBase(dir),null);
  fs.writeFileSync(path.join(dir,'gateway.json'),JSON.stringify({addr:'127.0.0.1:3425'}));
  assert.equal(magpieGatewayBase(dir),'http://127.0.0.1:3425');
  fs.writeFileSync(path.join(dir,'gateway.json'),JSON.stringify({addr:'0.0.0.0:3425'}));
  assert.equal(magpieGatewayBase(dir),'http://127.0.0.1:3425');
  fs.writeFileSync(path.join(dir,'gateway.json'),JSON.stringify({addr:'not-an-address'}));
  assert.equal(magpieGatewayBase(dir),null);
});
test('live gateway names win over the recorded connection copy',async t=>{
  let authorization='',userAgent='';
  const server=http.createServer((req,res)=>{
    authorization=req.headers.authorization||'';
    userAgent=req.headers['user-agent']||'';
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({data:[
      {id:'provider/model',name:'Fresh name',context_window:200000},
      {id:'provider/other'}
    ]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const config={...c,gateway:`http://127.0.0.1:${server.address().port}/v1`,models:[
    {id:'provider/model',name:'Old name',context:1000},
    {id:'provider/other',name:'Other old'}
  ]};
  const out=await gatewayModels(config);
  assert.equal(authorization,`Bearer ${c.key}`);
  assert.equal(userAgent,`cursor-magpie-bridge/${version}`);
  assert.deepEqual(out.models,[
    {id:'provider/model',name:'Fresh name',context:200000},
    {id:'provider/other',name:'Other old',context:null}
  ]);
});
test('live gateway magpie_label (model · provider) wins over a plain name',async t=>{
  const server=http.createServer((req,res)=>{
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({data:[
      {id:'deepseek/deepseek-v4-pro',name:'DeepSeek V4 Pro',display_name:'DeepSeek V4 Pro',magpie_label:'DeepSeek V4 Pro · 供应商A',context_window:200000},
      {id:'imported/deepseek-v4-pro',display_name:'DeepSeek V4 Pro',magpie_label:'DeepSeek V4 Pro · 供应商B'},
      {id:'provider/plain',name:'Plain'}
    ]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const config={...c,model:'deepseek/deepseek-v4-pro',gateway:`http://127.0.0.1:${server.address().port}/v1`,models:[
    {id:'deepseek/deepseek-v4-pro',name:'Old label'},
    {id:'imported/deepseek-v4-pro',name:'Old label'}
  ]};
  const out=await gatewayModels(config);
  assert.deepEqual(out.models,[
    {id:'deepseek/deepseek-v4-pro',name:'DeepSeek V4 Pro · 供应商A',context:200000},
    {id:'imported/deepseek-v4-pro',name:'DeepSeek V4 Pro · 供应商B',context:null},
    {id:'provider/plain',name:'Plain',context:null}
  ]);
});
test('manifest exposes the control host and the agent-row console page',()=>{
  assert.equal(manifest.main,'./control/host.js');
  assert.equal(manifest.magpie.page.file,'ui/console.html');
  assert.deepEqual(manifest.magpie.page.service,{port:3580,option:'controlPort'});
  assert.deepEqual(manifest.magpie.actions.map(action=>[action.id,action.menu]),[['console','agent']]);
  assert.equal(manifest.magpie.panels,undefined);
  for(const file of ['control/host.js','control/server.js','control/ui.html','ui/console.html','ui/console-page.js']) assert.ok(fs.existsSync(path.join(root,file)),file);
});

test('chooseConnection picks the newest valid candidate and skips broken files', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cursor-bridge-connection-candidates-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const stale=path.join(dir,'roaming.json');
  const fresh=path.join(dir,'legacy.json');
  const broken=path.join(dir,'broken.json');
  fs.writeFileSync(stale,JSON.stringify({...c,model:'stale'}));
  fs.writeFileSync(fresh,'{}');
  fs.writeFileSync(broken,'{');
  const old=new Date('2026-01-01T00:00:00Z');
  const recent=new Date('2026-01-02T00:00:00Z');
  const newest=new Date('2026-01-03T00:00:00Z');
  fs.utimesSync(stale,old,old);
  fs.utimesSync(fresh,recent,recent);
  fs.utimesSync(broken,newest,newest);
  // The newest file is broken: skip it rather than letting it shadow a live
  // connection. Between two valid files the newer one wins (a fresh disconnect
  // writes {} while a stale %APPDATA% copy may still say enabled).
  assert.equal(chooseConnectionText([broken,stale,fresh]),'{}');
  assert.deepEqual(chooseConnection([broken,stale,fresh])?.data,{});
  fs.rmSync(fresh);
  assert.equal(JSON.parse(chooseConnectionText([broken,stale])).model,'stale');
  assert.equal(chooseConnectionText([path.join(dir,'missing.json'),broken]),'{}');
  assert.equal(chooseConnection([path.join(dir,'missing.json'),broken]),null);
});
