'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {newer,createUpdates}=require('../../dist/desktop/updates.cjs');
const {makeNativeClipboard}=require('../../dist/transport/native.cjs');
const {mcpTimeout}=require('../../dist/mcp/mcp-link.cjs');
const token=['github','pat','x'.repeat(48)].join('_');
const login={seq:10,action:'updateLogin',text:token};
const check={seq:11,action:'updates'};
const logout={seq:12,action:'updateLogout'};
const release=(tag,extra={})=>Response.json({draft:false,prerelease:false,tag_name:tag,...extra});

test('three-part tags compare numerically, excluding unstable and malformed tags',()=>{
  assert.equal(newer('v1.10.0','1.2.0'),true);
  assert.equal(newer('1.2.1','1.2.0'),true);
  assert.equal(newer('1.2.0','1.2.0'),false);
  assert.equal(newer('1.10.0','2.1.0'),false);
  for(const name of ['v1.00.1','1.2','1.2.3-beta','https://invalid','v2.1.0\n',5])assert.throws(()=>newer(name,'1.2.0'));
});
test('release check is opt-in and talks only to the fixed API without a request body',async()=>{
  const seen=[];
  const update=createUpdates('1.2.0',{request:async (url,options)=>{
    seen.push({url,options});
    return release('v1.3.0',{html_url:'https://example.invalid/',body:token});
  }});
  assert.equal((await update(check)).update.status,'signed-out');
  assert.equal((await update({...login,text:'not a token'})).update.status,'unauthorized');
  assert.equal(seen.length,0);
  const info=await update(login);
  assert.equal(info.update.status,'available');
  assert.equal(info.update.latest,'1.3.0');
  assert.equal(info.seq,10);
  assert(!JSON.stringify(info).includes(token));
  assert(!JSON.stringify(info).includes('example.invalid'));
  assert.equal(seen[0].url,'https://api.github.com/repos/LittleBuster/buffer512/releases/latest');
  const opt=seen[0].options;
  assert.equal(opt.method,'GET');assert.equal(opt.body,undefined);
  assert.equal(opt.redirect,'error');assert.equal(opt.headers.Authorization,'Bearer '+token);
  await update({...check,action:'updateState'});
  await update(logout);
  assert.equal((await update(check)).update.authorized,false);
  assert.equal(seen.length,1);
});
test('unpublished, offline, unauthorized, malformed and rate limited releases',async()=>{
  for (const [factory,state] of [
    [()=>release('v1.2.0'),'current'],[()=>release('v1.0.0'),'current'],
    [()=>release('v1.2.1',{draft:true}),'error'],[()=>release('v2.0.0',{prerelease:true}),'error'],
    [()=>release('bad'),'error'],[()=>new Response('',{status:401}),'unauthorized'],
    [()=>new Response('',{status:403}),'unauthorized'],[()=>new Response('',{status:404}),'unauthorized'],
    [url=>url.includes('?')?Response.json([]):new Response('',{status:404}),'empty'],
    [()=>new Response('',{status:403,headers:{'x-ratelimit-remaining':'0'}}),'error'],
    [()=>{throw Error('offline '+token)},'offline']
  ]) {
    const update=createUpdates('1.2.0',{request:factory});
    const result=await update(login);
    assert.equal(result.update.status,state);
    assert(!JSON.stringify(result).includes(token));
  }
});
test('sign out aborts pending lookup and parallel checks share a single request',async()=>{
  let n=0;
  const update=createUpdates('1.2.0',{request:(_url,{signal})=>{
    n++;return new Promise((_res,reject)=>signal.addEventListener('abort',()=>reject(Error())));
  }});
  const first=update(login), next=update(check);
  assert.equal((await update({action:'updateState'})).update.status,'checking');
  await update(logout);
  for(const response of await Promise.all([first,next]))assert.equal(response.update.status,'signed-out');
  assert.equal(n,1);
});
test('native clipboard correlates replies, rejects oversize UTF-8, and times out',async()=>{
  const sent=[];
  const cb=makeNativeClipboard(msg=>sent.push(msg),'linux',50);
  const a=cb.read(3),b=cb.read(4);
  cb.respond({id:2,ok:true,text:'КЯ'});
  cb.respond({id:1,ok:true,text:'КЯ'});
  assert.equal(await a,'');assert.equal(await b,'КЯ');
  const write=cb.write('данные');
  assert.equal(sent[2].text,'данные');
  cb.respond({id:3,ok:true});
  await write;
  await assert.rejects(cb.read(1024),/не ответил/);
  cb.respond({id:4,ok:true,text:'old'});
});

test('MCP gives clipboard bridge 20 seconds total, retries at 3 and 6 seconds and never duplicates writes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sent=[],events=[],signal=new AbortController().signal;
  const cb=makeNativeClipboard(msg=>sent.push(msg),'linux');
  const delayed=op=>{events.push(op)};
  const read=cb.read(512,signal,delayed,mcpTimeout);
  const write=cb.write('frame',signal,delayed,mcpTimeout);
  t.mock.timers.tick(3000);
  assert.deepEqual(events,['read','write']);
  assert.equal(sent.length,3);
  t.mock.timers.tick(3000);
  assert.deepEqual(sent.map(x=>x.clipboard),['read','write','read','read']);
  t.mock.timers.tick(13999);
  cb.respond({id:4,ok:true,text:'late'});
  assert.equal(await read,'late');
  t.mock.timers.tick(1);
  await assert.rejects(write,e=>e.code==='ETIMEDOUT'&&/за 20 с/.test(e.message));
  assert.equal(sent.length,4);
});

test('clipboard bridge transfer reads bound outstanding requests, discard late replies and release slots',async()=>{
  const sent=[],controller=new AbortController();
  const cb=makeNativeClipboard(msg=>sent.push(msg),'linux',10);
  await assert.rejects(cb.read(512,controller.signal),/при чтении/);
  assert.deepEqual(sent.map(x=>x.id),[1,2,3]);
  await assert.rejects(cb.read(512,controller.signal),/предыдущие запросы/);
  assert.equal(sent.length,3);
  cb.respond({id:1,ok:true,text:'expired'});
  const next=cb.read(512,controller.signal);
  cb.respond({id:2,ok:true,text:'stale'});
  cb.respond({id:3,ok:true,text:'old'});
  cb.respond({id:4,ok:true,text:'fresh'});
  assert.equal(await next,'fresh');
});

test('clipboard bridge wait aborts promptly, never retries denial or emits a timed-out write twice',async()=>{
  const sent=[],controller=new AbortController();
  const cb=makeNativeClipboard(msg=>sent.push(msg),'wayland',10);
  const reading=cb.read(512,controller.signal);
  controller.abort();
  await assert.rejects(reading,{name:'AbortError'});
  cb.respond({id:1,ok:true,text:'old'});
  const signal=new AbortController().signal;
  const denied=cb.read(512,signal);
  cb.respond({id:2,ok:false});
  await assert.rejects(denied,/Нет доступа/);
  await assert.rejects(cb.write('sample',signal),/при записи/);
  assert.deepEqual(sent.map(x=>x.clipboard),['read','read','write']);
  cb.respond({id:3,ok:true});
});
