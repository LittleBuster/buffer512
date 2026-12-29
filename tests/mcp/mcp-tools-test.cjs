'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {randomBytes}=require('node:crypto');
const {changeTools,sessionChanges,validateChange}=require('../../dist/mcp/mcp-tools.cjs');
const {isChange,sendChange,createChangeGuest}=require('../../dist/mcp/mcp-change.cjs');
const {exchange}=require('../../dist/mcp/mcp-link.cjs');
const {createActivity}=require('../../dist/mcp/mcp-activity.cjs');

test('README covers every MCP tool and the reference matches each required argument',()=>{
  const {allTools}=require('../../dist/mcp/dev-tools.cjs');
  const readme=readFileSync(join(__dirname,'../..','README.md'),'utf8');
  const reference=readFileSync(join(__dirname,'../..','docs','mcp.md'),'utf8');
  const rows=[...reference.matchAll(/^\| `([a-z0-9_]+)` \| (.*?) \| /gm)];
  assert.deepEqual(rows.map(m=>m[1]).sort(),allTools.map(t=>t.name).sort());
  for(const [,name,required] of rows){
    assert.ok(readme.includes('`'+name+'`'),'README is missing '+name);
    const schema=allTools.find(t=>t.name===name).inputSchema;
    assert.deepEqual([...required.matchAll(/`([a-z0-9_]+)`/g)].map(m=>m[1]).sort(),
      [...schema.required??[]].sort(),name);
  }
});

const path='src/main.c';
const lines={path,start_line:1,end_line:2,new_text:'int marker;\n',expected_sha256:'ab'.repeat(32)};
const cases={
  copy_file:{path,new_path:'src/other.c'},
  append_file:{path,content:'// marker\n'},
  edit_lines:lines
};

test('session-only changes have strict discovery schemas and do not leak text or hashes into summaries',()=>{
  assert.equal(changeTools.length,6);
  assert.deepEqual(sessionChanges.map(t=>t.name),Object.keys(cases));
  for(const {name,inputSchema,annotations} of sessionChanges){
    const args=cases[name];
    assert.equal(isChange(name),false);
    assert.equal(annotations.readOnlyHint,false);
    assert.equal(inputSchema.additionalProperties,false);
    assert.deepEqual(inputSchema.required,Object.keys(args));
    const summary=validateChange(name,args);
    assert.ok(summary.includes(path));
    assert.doesNotMatch(summary,/marker|ababab/);
    assert.throws(()=>validateChange(name,{...args,another:true}));
    for(const key of Object.keys(args)){
      const partial={...args};
      delete partial[key];
      assert.throws(()=>validateChange(name,partial));
    }
  }
});

test('copy and append enforce relative paths, distinct names and valid UTF-8 fragments of arbitrary size',()=>{
  for(const bad of ['./a.c','/tmp/a.c','..','.buffer512-trash/a.c','a//b.c','a\\b','a:b','a/\0.c',
    'a/'.repeat(32)+'b.c','а'.repeat(128)]){
    for(const key of ['path','new_path'])
      assert.throws(()=>validateChange('copy_file',{...cases.copy_file,[key]:bad}));
  }
  assert.throws(()=>validateChange('copy_file',{path,new_path:path}));
  assert.ok(validateChange('append_file',{path,content:'ю'.repeat(106000)}));
  for(const content of ['',null,'\r\n','\u202e','\0','\ud800'])
    assert.throws(()=>validateChange('append_file',{path,content}));
  assert.ok(validateChange('create_file',{path,content:''}));
});

test('edit_lines allows deletion and insertion before line 1, but rejects empty insertion and malformed ranges',()=>{
  const check=patch=>validateChange('edit_lines',{...lines,...patch});
  assert.ok(check({new_text:''}));
  assert.ok(check({new_text:'🍏'.repeat(8193)}));
  assert.ok(check({end_line:0}));
  assert.ok(check({start_line:40,end_line:39,expected_sha256:'A1'.repeat(32)}));
  for(const patch of [{start_line:0},{start_line:4},{end_line:-1},{end_line:'2'},{end_line:1.5},
    {end_line:0,new_text:''},{end_line:10000001},{start_line:null},{start_line:NaN},
    {new_text:'\r\n'}])assert.throws(()=>check(patch));
  for(const expected_sha256 of [null,7,'','x'.repeat(64),'a'.repeat(63),'0'.repeat(65),lines.expected_sha256+'\n'])
    assert.throws(()=>check({expected_sha256}));
});

test('one-shot invitations refuse session-only tools on both sides before disk access',async t=>{
  const timing={poll:2,tick:4,retry:60,handshake:1200,watchdog:1200,wait:1800,finish:180};
  const board={backend:'mock',text:'unused',async read(){return this.text},async write(text){this.text=text}};
  let prepares=0;
  const guest=createChangeGuest(board,{timing,activity:createActivity(),prepareChange(){prepares++}});
  t.after(()=>guest.handle({action:'mcpCancel'}));
  for(const [name,args] of Object.entries(cases)){
    await assert.rejects(sendChange(board,{timing},name,args),/разовом/);
    await guest.handle({action:'mcpListenChange',text:'/fixture'});
    const id=board.text.split(' ')[2];
    const ctx={id,board,signal:AbortSignal.timeout(4000),timing,platform:'darwin'};
    const nonce=randomBytes(12).toString('base64url');
    await exchange(ctx,'W512',JSON.stringify({v:1,nonce,name,args}));
    const receipt=JSON.parse(await exchange(ctx,'R512'));
    assert.deepEqual(receipt,{v:1,nonce,status:'rejected'});
    assert.equal(prepares,0);
    await guest.handle({action:'mcpCancel'});
  }
});
