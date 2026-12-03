import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {acquireSupervisorLock,releaseSupervisorLock} from '../lib/supervisor-lock.js';

function tempLock(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'supervisor-lock-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return path.join(root,'supervisor.lock');
}

test('acquire creates the lock directory with the pid and release removes it',async(t)=>{
  const lock=tempLock(t);
  const handle=await acquireSupervisorLock(lock,{pid:111});
  assert.equal(fs.readFileSync(path.join(lock,'pid'),'utf8'),'111');
  assert.equal(handle.release(),true);
  assert.equal(fs.existsSync(lock),false);
});

test('a live owner is never reclaimed',async(t)=>{
  const lock=tempLock(t);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock,'pid'),'222');
  await assert.rejects(
    acquireSupervisorLock(lock,{pid:111,isLive:(owner)=>owner===222,initGraceMs:0}),
    /already running/
  );
  assert.equal(fs.readFileSync(path.join(lock,'pid'),'utf8'),'222');
});

test('a confirmed dead owner is reclaimed and replaced',async(t)=>{
  const lock=tempLock(t);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock,'pid'),'222');
  const handle=await acquireSupervisorLock(lock,{pid:111,isLive:()=>false});
  assert.equal(fs.readFileSync(path.join(lock,'pid'),'utf8'),'111');
  handle.release();
});

test('a lock without a readable pid is retried through the initialization grace',async(t)=>{
  const lock=tempLock(t);
  fs.mkdirSync(lock);
  let waits=0;
  await assert.rejects(acquireSupervisorLock(lock,{
    pid:111,
    isLive:(owner)=>owner===222,
    initGraceMs:200,
    retryDelayMs:10,
    now:()=>1000,
    wait:async()=>{waits+=1;fs.writeFileSync(path.join(lock,'pid'),'222');}
  }),/already running/);
  assert.equal(waits,1,'the missing pid is not treated as stale on the first read');
});

test('an ownerless lock older than the grace is reclaimed',async(t)=>{
  const lock=tempLock(t);
  fs.mkdirSync(lock);
  let clock=1000;
  const handle=await acquireSupervisorLock(lock,{
    pid:111,
    initGraceMs:200,
    retryDelayMs:10,
    now:()=>clock,
    wait:async()=>{clock+=100;}
  });
  assert.equal(fs.readFileSync(path.join(lock,'pid'),'utf8'),'111');
  handle.release();
});

test('release leaves a lock owned by another process alone',async(t)=>{
  const lock=tempLock(t);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock,'pid'),'222');
  assert.equal(releaseSupervisorLock(lock,111),false);
  assert.equal(fs.readFileSync(path.join(lock,'pid'),'utf8'),'222');
  assert.equal(releaseSupervisorLock(lock,222),true,'the owner can still release it');
  assert.equal(fs.existsSync(lock),false);
});

test('release never removes a lock whose pid cannot be read',async(t)=>{
  const lock=tempLock(t);
  fs.mkdirSync(lock);
  assert.equal(releaseSupervisorLock(lock,111),false);
  assert.equal(fs.existsSync(lock),true);
});

test('concurrent reclaimers of one stale lock leave exactly one owner',async(t)=>{
  // Both contenders read the same dead owner (or the same ownerless lock)
  // before either reclaims. Without an atomic claim the second one deletes the
  // first one's fresh lock and both return a handle.
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'supervisor-lock-race-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  for(const seeded of ['222',null]){
    for(let round=0;round<10;round+=1){
      const lock=path.join(base,`lock-${seeded||'empty'}-${round}`);
      fs.mkdirSync(lock);
      if(seeded) fs.writeFileSync(path.join(lock,'pid'),seeded);
      const live=new Set([111,112]);
      const results=await Promise.allSettled([
        acquireSupervisorLock(lock,{pid:111,isLive:(owner)=>live.has(owner),initGraceMs:0}),
        acquireSupervisorLock(lock,{pid:112,isLive:(owner)=>live.has(owner),initGraceMs:0})
      ]);
      const owners=results.filter((result)=>result.status==='fulfilled');
      assert.equal(owners.length,1,`${seeded?'dead-pid':'ownerless'} round ${round}: exactly one contender owns the lock`);
      const stored=Number(fs.readFileSync(path.join(lock,'pid'),'utf8'));
      assert.ok(live.has(stored),`${seeded?'dead-pid':'ownerless'} round ${round}: the stored pid belongs to the winner`);
      assert.equal(owners[0].value.release(),true);
    }
  }
});

test('an owner whose command line cannot be inspected is not reclaimed',async(t)=>{
  const lock=tempLock(t);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock,'pid'),'222');
  await assert.rejects(
    acquireSupervisorLock(lock,{pid:111,isLive:()=> 'unknown',initGraceMs:0}),
    /cannot be verified/
  );
  assert.equal(fs.readFileSync(path.join(lock,'pid'),'utf8'),'222');
  assert.equal(fs.existsSync(lock),true);
});
