import test from 'node:test';
import assert from 'node:assert/strict';
import {LOOPBACK_NO_PROXY,withLoopbackNoProxy} from '../lib/engine-env.js';

test('adds the loopback exceptions when the supervisor has none',()=>{
 const env=withLoopbackNoProxy({CURSOR_BRIDGE_RUN_MODE:'default'},{platform:'darwin'});
 assert.equal(env.NO_PROXY,LOOPBACK_NO_PROXY);
 assert.equal(env.no_proxy,LOOPBACK_NO_PROXY);
 assert.equal(env.CURSOR_BRIDGE_RUN_MODE,'default');
});
test('keeps the exceptions the supervisor already had',()=>{
 const env=withLoopbackNoProxy({NO_PROXY:'*.corp.example,10.0.0.0/8'},{platform:'linux'});
 assert.equal(env.NO_PROXY,'*.corp.example,10.0.0.0/8,127.0.0.1,localhost,::1');
 assert.equal(env.no_proxy,env.NO_PROXY);
});
test('reads the lowercase spelling and does not duplicate entries',()=>{
 const env=withLoopbackNoProxy({no_proxy:'LOCALHOST, 127.0.0.1'},{platform:'darwin'});
 assert.equal(env.NO_PROXY,'LOCALHOST,127.0.0.1,::1');
});
test('an empty uppercase value falls back to the lowercase spelling',()=>{
 const env=withLoopbackNoProxy({NO_PROXY:'',no_proxy:'*.corp.example'},{platform:'linux'});
 assert.equal(env.NO_PROXY,'*.corp.example,127.0.0.1,localhost,::1');
});
test('does not mutate the input environment',()=>{
 const source={NO_PROXY:'*.corp.example'};
 withLoopbackNoProxy(source,{platform:'linux'});
 assert.deepEqual(source,{NO_PROXY:'*.corp.example'});
});
test('windows gets one canonical variable',()=>{
 const env=withLoopbackNoProxy({},{platform:'win32'});
 assert.equal(env.NO_PROXY,LOOPBACK_NO_PROXY);
 assert.ok(!('no_proxy' in env));
});
