'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createHash}=require('node:crypto');
const {projectIdentity}=require('../../dist/edits/project-change.cjs');
const {createIndex}=require('../../dist/project/project-index.cjs');
const {validateIndex}=require('../../dist/project/index-tools.cjs');
const {operationError}=require('../../dist/mcp/session-operations.cjs');

async function setup(t){
  const home=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'b512-search-')));
  const root=join(home,'project');
  let index;
  t.after(async()=>{await index?.close();await fs.rm(home,{recursive:true,force:true})});
  await fs.mkdir(join(root,'src'),{recursive:true});
  for(const [name,text] of Object.entries({
    'src/a.c':'😀 Flash1 FLASH2\r\nFlash2\r\n// flash3\r\n',
    'src/b.H':'Flash2\n',
    'src/ignored.txt':'Flash1\n',
    'src/secret.c':'Flash1\n',
    'else.c':'Flash2\n',
    'long.txt':'a'.repeat(30000)+'!\n',
  }))await fs.writeFile(join(root,name),text);
  await fs.symlink(join(root,'else.c'),join(root,'src','link.c'));
  index=createIndex(root,{rootId:await projectIdentity(root),home});
  return {query:index.query,root};
}

test('one normalized source snapshot serves ordered, overlapping ranges with the same SHA',async t=>{
  const {query,root}=await setup(t);
  const path='src/a.c',ranges=[{start_line:2,end_line:3},{start_line:1,end_line:2}];
  const result=await query('read_ranges',{path,ranges});
  assert.equal(result.lines,3);
  assert.equal(result.sha256,createHash('sha256').update('😀 Flash1 FLASH2\nFlash2\n// flash3\n').digest('hex'));
  assert.deepEqual(result.ranges,[
    {start:2,end:3,text:'Flash2\n// flash3'},
    {start:1,end:2,text:'😀 Flash1 FLASH2\nFlash2'}
  ]);
  await fs.writeFile(join(root,path),'edited\n');
  const edited=await query('read_ranges',{path,ranges});
  assert.match(edited.error,/конец файла/);
  assert.notEqual(edited.sha256,result.sha256);
  assert.equal(edited.ranges,undefined);
  assert.match((await query('read_ranges',{path:'long.txt',ranges:[{start_line:1,end_line:1}]})).error,/меньше строк/);
  await assert.rejects(query('read_ranges',{path:'src/link.c',ranges}));
});

test('Unicode regex search filters directories, file lists and extensions, paginating matching lines once',async t=>{
  const {query}=await setup(t);
  const args={pattern:'\\bFlash[12]\\b',paths:['src','src/a.c'],extensions:['.C','h'],limit:2};
  const first=await query('search_regex',args);
  assert.deepEqual(first.items,[
    {path:'src/a.c',line:1,column:4,text:'😀 Flash1 FLASH2'},
    {path:'src/a.c',line:2,column:1,text:'Flash2'}
  ]);
  assert.equal(first.nextOffset,2);
  const last=await query('search_regex',{...args,offset:first.nextOffset});
  assert.deepEqual(last.items,[{path:'src/b.H',line:1,column:1,text:'Flash2'}]);
  assert.equal(last.nextOffset,undefined);
  const options={path:'src/a.c',pattern:'FLASH\\d',case_sensitive:false};
  assert.deepEqual((await query('search_regex',options)).items.map(item=>item.line),[1,2,3]);
  assert.deepEqual((await query('search_regex',{...options,case_sensitive:true})).items.map(item=>item.line),[1]);
  assert.deepEqual((await query('search_regex',{pattern:'^Flash',path:'src/link.c'})).items,[]);
});

test('an unreadable indexed file makes both searches partial without hiding later matches',async t=>{
  const {query,root}=await setup(t);
  await query('project_summary',{});
  await fs.writeFile(join(root,'src/a.c'),Buffer.from([0xff,0xff]));
  for(const [name,args] of [['search_regex',{pattern:'Flash2'}],['search_code',{query:'Flash2'}]]){
    const result=await query(name,{...args,path:'src'});
    assert.equal(result.partial,true);
    assert.equal(result.skipped,1);
    assert.match(result.hint,/прочитать/);
    assert.deepEqual(result.items.map(x=>x.path),['src/b.H']);
    assert.ok(!JSON.stringify(result).includes(root));
    const valid=await query(name,{...args,path:'src/b.H'});
    assert.equal(valid.partial,undefined);
    assert.equal(valid.skipped,undefined);
  }
});

test('a single runaway match times out outside the index and the next request still succeeds',{timeout:10000},async t=>{
  const {query}=await setup(t);
  await assert.rejects(query('search_regex',{pattern:'^(a+)+$',path:'long.txt'}),
    e=>/время поиска/.test(operationError('search_regex',e)));
  const result=await query('search_regex',{pattern:'!$',path:'long.txt'});
  assert.equal(result.items[0].column,30001);
});

test('range and pattern validation rejects invalid options without copying the pattern into activity',()=>{
  const path='src/a.c',range={start_line:1,end_line:2},pattern='Flash';
  assert.doesNotMatch(validateIndex('search_regex',{pattern,path}),/Flash/);
  for(const bad of [{pattern:'['},{pattern:''},{pattern,paths:[path],path},{pattern,paths:['../src']},
    {pattern,case_sensitive:0},{pattern,extensions:['.c','.c']},{pattern,extensions:['**']},{pattern,path:'.git'}])
    assert.throws(()=>validateIndex('search_regex',bad));
  for(const ranges of [[],[{}],[{...range,extra:1}],[{...range,end_line:0}],[{...range,end_line:1.5}],
    [range,{start_line:1,end_line:299}],Array(33).fill(range)])
    assert.throws(()=>validateIndex('read_ranges',{path,ranges}));
});
