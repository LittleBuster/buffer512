'use strict';
// Exercise the Electron host and guest controllers with a simulated clipboard
// bridge. Neither child inherits credentials, user preferences or the host PATH.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createHash}=require('node:crypto');
const {createInterface}=require('node:readline');
const {spawn,execFileSync}=require('node:child_process');
const {setTimeout:pause}=require('node:timers/promises');
const script=join(__dirname,'stdio-peer.cjs');

async function main(){
  const tmp=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'b512-mcp-')));
  const project=join(tmp,'project'),board=join(tmp,'board');
  const children=[],frames=[],failure=Promise.withResolvers();
  let stopping=false,approved=false,changeDecision=false,progress=0;
  const deadline=setTimeout(()=>failure.reject(Error('MCP stdio test timed out')),100000);

  function clipboard({clipboard:op,id,text,limit}){
    if(op==='read'){
      assert.ok(limit>0 && limit<=512);
      text=fs.readFileSync(board,'utf8');
    }else{
      assert.equal(op,'write');
      assert.ok(Buffer.byteLength(text)<=512,'oversized Ubuntu packet');
      assert.ok(approved||!text.startsWith('P512 '),'response sent before approval');
      assert.ok(changeDecision||!text.startsWith('R512 '),'change status sent before local decision');
      frames.push(text);
      fs.writeFileSync(board+'.guest',text);
      fs.renameSync(board+'.guest',board);
    }
    return {clipboard:'reply',id,ok:true,text};
  }

  function launch(platform){
    const mac=platform==='darwin';
    const env={HOME:tmp,PATH:tmp,BOARD:board};
    // On Apple Silicon the Intel host can run under Rosetta, but the simulated
    // Linux peer needs the native CPU architecture for the local Git toolchain.
    const runtime=(!mac&&process.argv[2]&&process.env.CLIP512_TEST_GUEST_RUNTIME)||process.argv[2];
    if(runtime){
      env.ELECTRON_RUN_AS_NODE='1';
      env.CLIP512_TEST_ASAR=join(runtime,'../../Resources/app.asar');
    }
    const child=spawn(runtime||process.execPath,[script,platform],{
      cwd:tmp,env,stdio:['pipe','pipe','inherit']
    });
    const closed=new Promise(done=>child.once('close',code=>{
      if(!stopping)failure.reject(Error(platform+' exited early, code '+code));
      done(code);
    }));
    children.push({child,closed});
    child.on('error',failure.reject);
    child.stdin.on('error',failure.reject);
    const pending=new Map();
    let seq=0;
    function write(msg){child.stdin.write(JSON.stringify(msg)+'\n')}
    createInterface({input:child.stdout}).on('line',line=>{
      try{
        const msg=JSON.parse(line);
        if(!mac && msg.clipboard)return write(clipboard(msg));
        if(mac){
          assert.equal(msg.jsonrpc,'2.0');
          if(msg.method==='notifications/progress'){
            assert.equal(msg.params.progressToken,42);
            assert.ok(msg.params.progress>progress);
            progress=msg.params.progress;
            return;
          }
          assert.equal(msg.error,undefined);
        }
        const id=mac?msg.id:msg.seq;
        assert.ok(pending.has(id),'unexpected '+platform+' response');
        pending.get(id)(mac?msg.result:msg.mcp);
        pending.delete(id);
      }catch(e){failure.reject(e)}
    });
    return (method,params)=>{
      if(method==='notifications/initialized')return write({jsonrpc:'2.0',method});
      const id=++seq;
      return new Promise(done=>{
        pending.set(id,done);
        write(mac?{jsonrpc:'2.0',id,method,params}:{seq:id,action:method,remember:method==='mcpEnableBothGit'});
      });
    };
  }

  async function scenario(){
    fs.mkdirSync(project);
    fs.writeFileSync(board,'');
    // macOS writes and Ubuntu writes replace the same simulated clipboard atomically.
    const path='main.c',file=join(project,path);
    const lines=Array.from({length:100},(_,i)=>
      '// Строка '+i+' '+createHash('sha256').update('fixture-'+i).digest('hex'));
    const expected=lines.slice(1,99).map((line,i)=>(i+2)+': '+line).join('\n');
    fs.writeFileSync(file,lines.join('\r\n')+'\r\n');
    const mac=launch('darwin'),guest=launch('linux');
    async function waitFor(phase){
      while(!stopping){
        const state=await guest('mcpState');
        if(state.phase===phase)return state;
        assert.notEqual(state.phase,'error',state.message);
        await pause(40);
      }
    }
    const init=await mac('initialize',{protocolVersion:'2025-11-25',capabilities:{},
      clientInfo:{name:'buffer512-test',version:'1'}});
    assert.equal(init.protocolVersion,'2025-11-25');
    mac('notifications/initialized');
    const {tools}=await mac('tools/list');
    assert.deepEqual(tools.map(t=>t.name),['list_files','read_file','grep','find_symbol',
      'start_edit_session','end_edit_session','project_status','check_connection','open_project','close_project',
      'create_file','edit_file','rename_file','delete_file','create_directory','remove_directory',
      'project_summary','project_tree','file_outline','get_function','get_struct','get_callers','get_callees',
      'get_dependencies','get_references','get_changes','read_source','file_info','search_code','find_definition','read_ranges','search_regex',
      'copy_file','append_file','edit_lines',...require('../dist/git/git-tools.cjs').gitTools.map(t=>t.name),
      ...require('../dist/mcp/dev-tools.cjs').extraTools.map(t=>t.name)]);
    assert.equal(new Set(tools.map(t=>t.name)).size,110);
    assert.equal(fs.readFileSync(board,'utf8'),'');
    assert.equal((await guest('mcpListen',project)).phase,'waiting');
    const pending=mac('tools/call',{name:'read_file',arguments:{path,start_line:2,end_line:99},
      _meta:{progressToken:42}});
    const request=await waitFor('request');
    assert.ok(request.request.includes(path));
    assert.equal(request.preview,'');
    await guest('mcpPreview');
    const preview=await waitFor('preview');
    assert.equal(preview.preview,expected);
    fs.writeFileSync(file,'// changed after preview');
    approved=true;
    await guest('mcpApprove');
    const [result]=await Promise.all([pending,waitFor('done')]);
    assert.ok(!result.isError);
    assert.deepEqual(result.content,[{type:'text',text:expected}]);
    assert.ok(progress>0);
    const packets=new Set(frames.filter(s=>s.startsWith('P512 D ')));
    assert.ok(packets.size>=10);
    const invoke=async(name,args={})=>{
      const result=await mac('tools/call',{name,arguments:args});
      assert.equal(result.isError,false,result.content[0].text);
      return result.content[0].text;
    };
    assert.equal((await guest('mcpProbe')).phase,'probing');
    assert.match(await invoke('check_connection'),/Ubuntu ответила/);
    await waitFor('done');
    const before=frames.length;
    await guest('mcpPrepare',project);
    const review=await waitFor('review');
    assert.ok(review.preview.includes('changed after preview'));
    assert.equal(frames.length,before);
    fs.writeFileSync(file,'// changed after review');
    await guest('mcpShare');
    assert.match(await invoke('open_project'),/Снимок принят/);
    const received=await waitFor('done');
    assert.ok(received.log.some(x=>x.action.includes('Чтение файла')&&x.status==='done'));
    assert.equal(received.log.filter(x=>x.action.includes('Передача снимка')).length,1);
    assert.ok(!JSON.stringify(received.log).includes('changed after'));
    assert.deepEqual((await guest('mcpClearLog')).log,[]);
    const last=fs.readFileSync(board,'utf8');
    assert.match(await invoke('project_status'),/Снимок · файлов 1/);
    assert.match(await invoke('list_files'),/main\.c/);
    assert.match(await invoke('read_file',{path}),/changed after preview/);
    assert.match(await invoke('grep',{query:'preview'}),/main\.c:1/);
    assert.match(await invoke('find_symbol',{symbol:'changed'}),/main\.c:1/);
    assert.match(await invoke('close_project'),/закрыт/);
    assert.equal(fs.readFileSync(board,'utf8'),last);
    assert.ok(frames.some(s=>s.startsWith('J512 D ')));

    // Both changes use the same live pair of packaged processes but require
    // separate one-shot invitations and decisions in the GTK protocol.
    const created='example.c',target=join(project,created);
    const content='// CHANGE_FIXTURE\n'+lines.slice(0,20).join('\n')+'\n';
    assert.equal((await guest('mcpListenChange',project)).phase,'waiting');
    const create=invoke('create_file',{path:created,content});
    const creation=await waitFor('reviewChange');
    assert.ok(creation.request.includes(created));
    assert.ok(creation.preview.includes(content));
    assert.equal(fs.existsSync(target),false);
    assert.equal((await guest('mcpApprove')).phase,'reviewChange');
    assert.equal(fs.existsSync(target),false);
    changeDecision=true;
    await guest('mcpApplyChange');
    const [applied]=await Promise.all([create,waitFor('done')]);
    assert.match(applied,/применено/);
    assert.doesNotMatch(applied,/CHANGE_FIXTURE/);
    assert.equal(fs.readFileSync(target,'utf8'),content);
    changeDecision=false;
    assert.equal((await guest('mcpListenChange',project)).phase,'waiting');
    const remove=mac('tools/call',{name:'delete_file',arguments:{path:created}});
    assert.ok((await waitFor('reviewChange')).preview.includes(content));
    changeDecision=true;
    await guest('mcpDecline');
    const [denied,after]=await Promise.all([remove,waitFor('done')]);
    assert.equal(denied.isError,true);
    assert.match(denied.content[0].text,/отклонил/);
    assert.doesNotMatch(JSON.stringify([denied,after.log]),/CHANGE_FIXTURE/);
    assert.equal(after.preview,'');
    assert.equal(fs.readFileSync(target,'utf8'),content);
    assert.equal(new Set(frames.filter(s=>s.startsWith('B512 CHANGE '))).size,2);
    assert.equal(new Set(frames.filter(s=>s.startsWith('R512 S '))).size,2);

    // The local snapshot was closed above. The new function is only available
    // through the live project index on the guest, including after an edit.
    const source='int fixture_value(void) {\n'+lines.slice(0,18).join('\n')+'\n    return 17;\n}\n';
    const symbol={path,symbol:'fixture_value'};
    fs.writeFileSync(file,source);
    fs.writeFileSync(join(project,'.config'),'CONFIG_MCP_FIXTURE=y\n');
    const localGit=(...args)=>execFileSync('/usr/bin/git',args,{cwd:project,stdio:'pipe',
      env:{PATH:'/usr/bin:/bin',HOME:tmp,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LANG:'C'}});
    localGit('init','-q','-b','main');
    localGit('config','user.name','MCP fixture');
    localGit('config','user.email','mcp@example.invalid');
    localGit('add','--',path);
    localGit('commit','-qm','Initial fixture');
    changeDecision=false;
    assert.equal((await guest('mcpStartEdits',project)).phase,'pairing');
    const pairing=await invoke('start_edit_session');
    const code=pairing.match(/\b\d{8}\b/)?.[0];
    assert.ok(code,'missing session code');
    assert.ok((await waitFor('confirmEdits')).request.includes(code));
    const saved=join(tmp,'.config','clip512','mcp-folder');
    assert.ok(!fs.existsSync(saved),'No path saved before local approval');
    changeDecision=true;
    await guest('mcpEnableBothGit');
    assert.ok((await waitFor('editing')).indexStatus);
    assert.equal(fs.readFileSync(saved,'utf8'),project);
    async function indexed(name,args){
      for(let attempt=0;attempt<6;attempt++){
        const reply=await invoke(name,args);
        const json=JSON.parse(reply);
        if(json.building!==true)return reply;
        await pause(80);
      }
      assert.fail(name+' still building for the test project');
    }
    const summary=JSON.parse(await indexed('project_summary'));
    assert.equal(summary.indexStatus.phase,'ready');
    assert.equal(summary.indexStatus.functions,1);
    assert.deepEqual((await guest('mcpState')).indexStatus,summary.indexStatus);
    const first=await indexed('get_function',symbol);
    assert.match(first,/return 17;/);
    assert.equal(await indexed('get_function',symbol),first);
    assert.match(await invoke('edit_file',{path,old_text:'return 17;',new_text:'return 42;'}),/применено/);
    assert.equal(fs.readFileSync(file,'utf8'),source.replace('return 17;','return 42;'));
    const updated=await indexed('get_function',symbol);
    assert.match(updated,/return 42;/);
    assert.doesNotMatch(updated,/return 17;/);
    const json=async(name,args)=>JSON.parse(await invoke(name,args));
    const note=await json('memory_save',{topic:'decision',title:'Fixture',body:'Retain the return value',path});
    const batch=await json('batch_query',{requests:[
      {name:'memory_get',arguments:{id:note.id}},{name:'get_config'},{name:'git_tags'}
    ]});
    assert.ok(batch.results.every(r=>r.ok),JSON.stringify(batch.results.filter(r=>!r.ok)));
    assert.equal(batch.results[0].result.body,'Retain the return value');
    assert.match(JSON.stringify(batch.results[1].result),/CONFIG_MCP_FIXTURE/);
    const stats=await json('transfer_stats');
    assert.equal(stats.cacheHits,1);
    assert.equal(stats.deltas,1);
    assert.equal(stats.roundTripsSaved,2);
    assert.ok(stats.toUbuntu.bytes>0&&stats.fromUbuntu.bytes>0&&stats.estimatedPayloadBytesSaved>0);
    const {checkpoint_id}=await json('checkpoint',{paths:[path]});
    const change=await json('multi_edit',{edits:[{path,old_text:'return 42;',new_text:'return 43;'}]});
    assert.equal(change.count,1);
    assert.match(fs.readFileSync(file,'utf8'),/return 43;/);
    const previewRollback=await json('rollback',{checkpoint_id});
    assert.equal(previewRollback.dry_run,true);
    await json('rollback',{checkpoint_id,dry_run:false,expected_plan:previewRollback.plan});
    assert.equal(fs.readFileSync(file,'utf8'),source.replace('return 17;','return 42;'));
    assert.match(JSON.parse(await invoke('git_diff',{path})).text,/return 42;/);
    assert.equal(JSON.parse(await invoke('git_review')).ok,false);
    await invoke('git_stage',{paths:[path]});
    assert.match(localGit('diff','--cached').toString(),/return 42;/);
    assert.equal(JSON.parse(await invoke('git_review')).ok,true);
    const branch='fixture/topic';
    const main=await json('git_branch_info');
    assert.equal(main.branch,'main');
    assert.equal(main.head,localGit('rev-parse','HEAD').toString().trim());
    await invoke('git_branch_create',{branch,from:'main'});
    const compared=await json('git_branch_compare',{from:'main',to:branch});
    assert.equal(compared.mergeBase,main.head);
    assert.equal(compared.ahead+compared.behind,0);
    await invoke('git_branch_delete',{branch});
    assert.equal(localGit('branch','--list',branch).length,0);
    assert.match(localGit('diff','--cached').toString(),/return 42;/);
    assert.match(await invoke('end_edit_session'),/завершена/);
    await waitFor('done');
    const sent=fs.readFileSync(board+'.sent','utf8').trimEnd().split('\n');
    assert.ok(sent.some(s=>s.startsWith('Q512 D ')));
    assert.ok(new Set(sent.filter(s=>s.startsWith('W512 D '))).size>=3);
    assert.ok(sent.every(s=>Buffer.byteLength(s)<=512),'oversized Mac packet');
    stopping=true;
    for(const {child} of children)child.stdin.end();
    for(const {closed} of children)assert.equal(await closed,0);
    console.log('MCP stdio → Electron guest → approval → snapshot → index → cache/delta → batch → memory → config → checkpoint → multi-edit → rollback → Git review → branches OK,',
      Buffer.byteLength(expected),'bytes in',packets.size,'distinct data packets ≤512 bytes');
  }
  try{
    await Promise.race([scenario(),failure.promise]);
  }finally{
    stopping=true;
    clearTimeout(deadline);
    for(const {child} of children)if(child.exitCode===null)child.kill('SIGKILL');
    await Promise.all(children.map(c=>c.closed));
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1});
