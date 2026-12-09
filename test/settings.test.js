import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {applyProxy,restoreProxy,document} from '../lib/settings.js';
const setup=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cursor-bridge-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return [path.join(dir,'settings.json'),path.join(dir,'undo.json')];};
test('connect/disconnect restores typed settings, noProxy and comments',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{\n // my settings\n "http.noProxy": ["localhost"],\n "http.proxySupport":"override",\n "editor.fontSize":16,\n}\n');
 const original=document(s).data;
 applyProxy(s,j,'http://127.0.0.1:1234');assert.equal(document(s).data['http.proxy'],'http://127.0.0.1:1234');
 applyProxy(s,j,'http://127.0.0.1:4567');
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,original);assert.match(fs.readFileSync(s,'utf8'),/my settings/);
});
test('disconnect preserves user edits made while connected',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data=document(s).data;data['http.proxy']='http://localhost:8888';data['editor.fontSize']=20;fs.writeFileSync(s,JSON.stringify(data));
 assert.deepEqual(restoreProxy(j),['http.proxy']);assert.deepEqual(document(s).data,{'editor.fontSize':20,'http.proxy':'http://localhost:8888'});
});
test('unrelated settings edited while connected survive the next supervisor round',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data=document(s).data;data['editor.fontSize']=20;fs.writeFileSync(s,JSON.stringify(data));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(JSON.parse(JSON.parse(fs.readFileSync(j,'utf8')).originalText),{'editor.fontSize':20});
 applyProxy(s,j,'http://127.0.0.1:1234');assert.deepEqual(JSON.parse(JSON.parse(fs.readFileSync(j,'utf8')).originalText),{'editor.fontSize':20});
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,{'editor.fontSize':20});assert.ok(!fs.existsSync(j));
});
test('unrelated edits survive an engine restart on a new proxy port',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16,"editor.wordWrap":"off"}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data=document(s).data;data['editor.fontSize']=20;fs.writeFileSync(s,JSON.stringify(data));
 // supervisor re-applies the ready proxy on every engine start; a new port
 // rewrites the managed values in the same round as the pending edit.
 applyProxy(s,j,'http://127.0.0.1:4567');applyProxy(s,j,'http://127.0.0.1:4567');
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,{'editor.fontSize':20,'editor.wordWrap':'off'});assert.ok(!fs.existsSync(j));
});
test('connected mode keeps user direct routes but drops bridge-breaking bypasses',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"http.noProxy":["*.internal.example","*","*.cursor.sh","api2.cursor.sh","<local>"]}');
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(document(s).data['http.noProxy'],['*.internal.example','<local>']);
 assert.deepEqual(restoreProxy(j),[]);
 assert.deepEqual(document(s).data['http.noProxy'],['*.internal.example','*','*.cursor.sh','api2.cursor.sh','<local>']);
});
test('a journal from before the Kerberos fix restores the user value immediately',t=>{
 const [s,j]=setup(t);
 const original={'http.proxySupport':'override','http.noProxy':['localhost'],'editor.fontSize':16};
 const applied={...original,'http.proxy':'http://127.0.0.1:1234','http.proxyKerberosServicePrincipal':'http://127.0.0.1:1234','http.proxySupport':'on','cursor.general.disableHttp2':true,'http.experimental.systemCertificatesV2':true,'http.noProxy':[]};
 fs.writeFileSync(s,JSON.stringify(applied));
 const journal={settings:s,entries:{
  'http.proxy':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
  'http.proxyKerberosServicePrincipal':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
  'http.proxySupport':{before:{exists:true,value:'override'},applied:{exists:true,value:'on'}},
  'cursor.general.disableHttp2':{before:{exists:false},applied:{exists:true,value:true}},
  'http.experimental.systemCertificatesV2':{before:{exists:false},applied:{exists:true,value:true}},
  'http.noProxy':{before:{exists:true,value:['localhost']},applied:{exists:true,value:[]}}
 },originalText:JSON.stringify(original),appliedText:JSON.stringify(applied)};
 fs.writeFileSync(j,JSON.stringify(journal));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.ok(!('http.proxyKerberosServicePrincipal' in document(s).data));
 assert.deepEqual(document(s).data['http.noProxy'],['localhost']);
 assert.ok(!('http.proxyKerberosServicePrincipal' in JSON.parse(fs.readFileSync(j,'utf8')).entries));
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,original);assert.ok(!fs.existsSync(j));
});
test('an externally edited Kerberos value survives the upgrade',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data=document(s).data;data['http.proxyKerberosServicePrincipal']='HTTP/proxy.example.com';fs.writeFileSync(s,JSON.stringify(data));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.equal(document(s).data['http.proxyKerberosServicePrincipal'],'HTTP/proxy.example.com');
 assert.ok(!('http.proxyKerberosServicePrincipal' in JSON.parse(fs.readFileSync(j,'utf8')).entries));
 assert.deepEqual(restoreProxy(j),[]);
 assert.equal(document(s).data['http.proxyKerberosServicePrincipal'],'HTTP/proxy.example.com');
});
test('the Kerberos migration keeps unrelated edits made while connected',t=>{
 const [s,j]=setup(t);
 const original={'http.proxySupport':'override','editor.fontSize':16};
 const applied={...original,'http.proxy':'http://127.0.0.1:1234','http.proxyKerberosServicePrincipal':'http://127.0.0.1:1234','http.proxySupport':'on','cursor.general.disableHttp2':true,'http.experimental.systemCertificatesV2':true,'http.noProxy':[]};
 fs.writeFileSync(s,JSON.stringify(applied));
 fs.writeFileSync(j,JSON.stringify({settings:s,entries:{
  'http.proxy':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
  'http.proxyKerberosServicePrincipal':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:1234'}},
  'http.proxySupport':{before:{exists:true,value:'override'},applied:{exists:true,value:'on'}},
  'cursor.general.disableHttp2':{before:{exists:false},applied:{exists:true,value:true}},
  'http.experimental.systemCertificatesV2':{before:{exists:false},applied:{exists:true,value:true}},
  'http.noProxy':{before:{exists:false},applied:{exists:true,value:[]}}
 },originalText:JSON.stringify(original),appliedText:JSON.stringify(applied)}));
 const edited={...document(s).data,'editor.fontSize':20};fs.writeFileSync(s,JSON.stringify(edited));
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(restoreProxy(j),[]);
 assert.deepEqual(document(s).data,{'http.proxySupport':'override','editor.fontSize':20});
});
test('reformatted managed values do not mask unrelated edits',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16,"http.noProxy":["localhost"]}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data={...document(s).data,'editor.fontSize':20};
 fs.writeFileSync(s,JSON.stringify(data).replace('"http.noProxy":["localhost"]','"http.noProxy":[ "localhost" ]'));
 // jsonc modify reflows "[ ]" to "[]", so this round rewrites the file even
 // though the managed value is semantically unchanged.
 applyProxy(s,j,'http://127.0.0.1:1234');
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,{'editor.fontSize':20,'http.noProxy':['localhost']});assert.ok(!fs.existsSync(j));
});
test('a journal left by an older bridge does not roll back edits on restore',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16}');applyProxy(s,j,'http://127.0.0.1:1234');
 const journal=JSON.parse(fs.readFileSync(j,'utf8'));
 const data=document(s).data;data['editor.fontSize']=20;fs.writeFileSync(s,JSON.stringify(data));
 // 0.2.53 refreshed appliedText without rebasing originalText; the first
 // restore after an upgrade must still keep the edit, not write back the
 // stale pre-takeover snapshot.
 journal.appliedText=fs.readFileSync(s,'utf8');fs.writeFileSync(j,JSON.stringify(journal));
 assert.deepEqual(restoreProxy(j),[]);assert.deepEqual(document(s).data,{'editor.fontSize':20});assert.ok(!fs.existsSync(j));
});
test('external proxy change is not silently overwritten',t=>{
 const [s,j]=setup(t);applyProxy(s,j,'http://127.0.0.1:1234');const data=document(s).data;data['http.proxy']='http://localhost:8888';fs.writeFileSync(s,JSON.stringify(data));
 assert.throws(()=>applyProxy(s,j,'http://127.0.0.1:1234'),/externally/);assert.equal(document(s).data['http.proxy'],'http://localhost:8888');
});
test('external proxy change names the key and both values',t=>{
 const [s,j]=setup(t);applyProxy(s,j,'http://127.0.0.1:1234');const data=document(s).data;data['http.noProxy']=['127.0.0.1'];fs.writeFileSync(s,JSON.stringify(data));
 assert.throws(()=>applyProxy(s,j,'http://127.0.0.1:1234'),(error)=>{
  assert.match(error.message,/http\.noProxy/);
  assert.match(error.message,/127\.0\.0\.1/);
  return true;
 });
});
test('malformed settings stay intact and retain crash recovery journal',t=>{
 const [s,j]=setup(t);applyProxy(s,j,'http://127.0.0.1:1234');fs.writeFileSync(s,'{"broken"');
 assert.throws(()=>restoreProxy(j),/invalid/);assert.ok(fs.existsSync(j));assert.equal(fs.readFileSync(s,'utf8'),'{"broken"');
});
test('recovery is idempotent',t=>{const [s,j]=setup(t);applyProxy(s,j,'http://127.0.0.1:1234');restoreProxy(j);assert.deepEqual(restoreProxy(j),[]);});
