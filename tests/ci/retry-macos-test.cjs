'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {retry}=require('../../scripts/retry-macos.cjs');

const repo='owner/buffer512';
const now=Date.parse('2026-12-27T18:00:00Z');
const run={id:123,path:'.github/workflows/build.yml',head_repository:{full_name:repo},
  event:'push',head_branch:'main',head_sha:'abc',status:'completed',conclusion:'failure',
  run_attempt:2,created_at:'2026-12-27T17:26:52Z'};
const arm={id:21,name:'Build mac-arm',conclusion:'cancelled',runner_id:0,runner_name:'',steps:[]};
const intel={...arm,id:22,name:'Build mac-intel'};
const unavailable={annotation_level:'failure',
  message:'The job was not acquired by Runner of type hosted even after multiple attempts'};

function simulate({source=run,failed=[arm],annotations=[unavailable],latest=source,
                   sha=source.head_sha,prs=[],partial=false}={}){
  const posts=[];
  const jobs=[{name:'Build ubuntu',conclusion:'success'},...failed,
    {name:'Publish verified packages',conclusion:'skipped'}];
  retry(source,repo,(path,method)=>{
    if(method==='POST'){posts.push(path);return}
    if(path==='actions/runs/123/attempts/'+source.run_attempt+'/jobs?per_page=100')
      return {jobs,total_count:jobs.length+Number(partial)};
    if(/^check-runs\/(21|22)\/annotations\?per_page=100$/.test(path))return annotations;
    if(path==='commits/'+encodeURIComponent(source.head_branch))return {sha};
    if(path==='pulls?state=open&base=main&head=owner%3Adevelop')return prs;
    if(path==='actions/runs/123')return latest;
    assert.fail(path);
  },now);
  return posts;
}

test('Hosted runner shortage retries just the affected Mac or both Macs in one attempt',()=>{
  assert.deepEqual(simulate(),['actions/jobs/21/rerun']);
  assert.deepEqual(simulate({failed:[intel]}),['actions/jobs/22/rerun']);
  assert.deepEqual(simulate({failed:[arm,intel]}),['actions/runs/123/rerun-failed-jobs']);
});

test('Never retry real failures, incomplete job lists, notices or manual cancellations',()=>{
  const broken={...intel,conclusion:'failure',runner_id:12,steps:[{conclusion:'failure'}]};
  for(const failed of [[],[broken],[arm,broken],[{...arm,name:'Build windows'}],
    [{...arm,steps:[{name:'Set up job'}]}],[{...arm,runner_id:7}]])
    assert.deepEqual(simulate({failed}),[]);
  for(const annotations of [[],[{...unavailable,annotation_level:'notice'}],
    [{annotation_level:'failure',message:'The operation was canceled.'}]])
    assert.deepEqual(simulate({annotations}),[]);
  assert.deepEqual(simulate({partial:true}),[]);
  assert.deepEqual(simulate({source:{...run,conclusion:'cancelled'}}),[]);
});

test('A later attempt, changed ref, expired artifacts or a different workflow cannot be retried',()=>{
  for(const change of [{conclusion:'success'},{status:'queued'},{run_attempt:3}])
    assert.deepEqual(simulate({latest:{...run,...change}}),[]);
  for(const change of [{path:'.github/workflows/other.yml'},{head_repository:{full_name:'fork/buffer512'}},
    {run_attempt:51},{created_at:'2026-12-20T14:30:00Z'}])
    assert.deepEqual(simulate({source:{...run,...change}}),[]);
  assert.deepEqual(simulate({sha:'new-head'}),[]);
  assert.deepEqual(simulate({source:{...run,run_attempt:50}}),['actions/jobs/21/rerun']);
});

test('Only an open same-repository PR at the original commit can be retried',()=>{
  const source={...run,event:'pull_request',head_branch:'develop'};
  const pr={head:{repo:source.head_repository,sha:source.head_sha}};
  assert.deepEqual(simulate({source,prs:[pr]}),['actions/jobs/21/rerun']);
  assert.deepEqual(simulate({source,prs:[]}),[]);
  assert.deepEqual(simulate({source,prs:[{head:{...pr.head,sha:'changed'}}]}),[]);
});
