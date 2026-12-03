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
test('reformatted managed values do not mask unrelated edits',t=>{
 const [s,j]=setup(t);fs.writeFileSync(s,'{"editor.fontSize":16,"http.noProxy":["localhost"]}');applyProxy(s,j,'http://127.0.0.1:1234');
 const data={...document(s).data,'editor.fontSize':20};
 fs.writeFileSync(s,JSON.stringify(data).replace('"http.noProxy":[]','"http.noProxy":[ ]'));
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
