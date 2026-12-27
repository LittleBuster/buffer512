'use strict';
const {execFileSync}=require('node:child_process');
const {readFileSync}=require('node:fs');

const macJobs=new Set(['Build mac-arm','Build mac-intel']);
const day=24*60*60*1000;
const maxRetries=50; // GitHub's per-run limit. Attempt 1 is the initial run.

function eligible(run,repo,now){
  return run.path==='.github/workflows/build.yml'&&run.head_repository?.full_name===repo&&
    run.status==='completed'&&run.conclusion==='failure'&&run.run_attempt<=maxRetries&&
    Date.parse(run.created_at)>=now-6*day; // Artifacts expire after seven days.
}

function currentHead(run,repo,api){
  const ref=run.head_branch;
  if(!ref)return false;
  if(run.event==='pull_request'){
    const head=encodeURIComponent(repo.split('/')[0]+':'+ref);
    return api('pulls?state=open&base=main&head='+head).some(pr=>
      pr.head.repo?.full_name===repo&&pr.head.sha===run.head_sha);
  }
  if(run.event==='push'&&ref!=='main'&&!ref.startsWith('v'))return false;
  if(!['push','workflow_dispatch'].includes(run.event))return false;
  return api('commits/'+encodeURIComponent(ref)).sha===run.head_sha;
}

function retry(run,repo,api,now=Date.now()){
  if(!eligible(run,repo,now))return;
  const path='actions/runs/'+run.id;
  const {jobs,total_count}=api(path+'/attempts/'+run.run_attempt+'/jobs?per_page=100');
  if(jobs.length!==total_count)return;
  const failed=jobs.filter(j=>!['success','skipped'].includes(j.conclusion));
  // GitHub marks an unassigned job cancelled but the overall run failed.
  // Never retry manual cancellations, build errors or mixed failures.
  if(!failed.length||!failed.every(j=>macJobs.has(j.name)&&
    ['cancelled','failure','timed_out'].includes(j.conclusion)&&
    !j.runner_id&&!j.runner_name&&j.steps?.length===0))return;
  for(const job of failed){
    const annotations=api('check-runs/'+job.id+'/annotations?per_page=100');
    if(!annotations.some(a=>a.annotation_level==='failure'&&
      /job was not acquired by runner of type hosted/i.test(a.message)))return;
  }
  if(!currentHead(run,repo,api))return;
  // A delayed event must not retry a newer attempt or race a manual restart.
  const latest=api(path);
  if(!eligible(latest,repo,now)||latest.run_attempt!==run.run_attempt)return;
  const endpoint=failed.length===1?'actions/jobs/'+failed[0].id+'/rerun':path+'/rerun-failed-jobs';
  api(endpoint,'POST');
  console.log('Run %s, attempt %d: requeued %s',run.id,run.run_attempt+1,failed.map(j=>j.name).join(', '));
}

function main(){
  const repo=process.env.GITHUB_REPOSITORY;
  const event=JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
  function api(path,method='GET'){
    const raw=execFileSync('gh',['api','--method',method,'repos/'+repo+'/'+path],
      {encoding:'utf8',maxBuffer:8*1024*1024});
    return raw.trim()?JSON.parse(raw):null;
  }
  if(event.workflow_run)return retry(event.workflow_run,repo,api);
  if(process.env.GITHUB_EVENT_NAME!=='schedule')return;
  const now=Date.now();
  const since=encodeURIComponent('>='+new Date(now-6*day).toISOString());
  const {workflow_runs}=api('actions/workflows/build.yml/runs?status=failure&per_page=100&created='+since);
  for(const run of workflow_runs){
    // Let the completion event go first. Skip long-closed incidents.
    const age=now-Date.parse(run.updated_at);
    if(age>=5*60*1000&&age<day)retry(run,repo,api,now);
  }
}

if(require.main===module)main();
module.exports={retry};
