import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { installGlobal, globalLayout } from '../scripts/install-global.mjs';
import { readConfig } from '../plugin/global/runtime.mjs';
import { issueConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';

test('full background and control queues preserve status, cancellation and task results', {timeout:30000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gg-undo-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const home = join(dir,'home'), root = join(dir,'repo');
  mkdirSync(home);
  const git = (...args) => execFileSync('git',['-C',root,...args]);
  execFileSync('git',['init','-q',root]);
  writeFileSync(join(root,'answer.txt'),'original');
  git('add','answer.txt');
  git('-c','user.name=Test','-c','user.email=test@local.invalid','commit','-qm','baseline');
  const dest = installGlobal({home, projects:[root], experimentalTeamHistory:true, pluginAccount:true});
  const configPath = join(globalLayout(home).privateDir,'config.json');
  const config = readConfig(configPath);
  const owners = ['one','two','three','four'];
  for (const conversationId of owners) {
    const scope = createHash('sha256').update('agent-team/conversation/v1\0'+conversationId).digest('hex');
    const disabled = {provider:'disabled'};
    presetStore(root,config.stateDir,scope).save({preset:'test',bindings:{explorer:disabled, oracle:disabled,
      designer:{provider:'codex',model:'writer'},fixer:{provider:'codex',model:'writer'}, reviewer:{provider:'codex',model:'reviewer'}}});
  }
  const trace = join(config.stateDir,'lifecycle-probe.jsonl');
  writeFileSync(trace,'',{mode:0o600});
  const gate = join(dir,'finish');
  // 只替换模型传输，候选生成、独立审查、签名、两层 stdio 和任务记录均走安装包。
  writeFileSync(join(dest,'backend/siwc-session-controller.mjs'),`
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    export function createSiwcSessionController(){return {
      status(){return {activeId:'account'}},close(){},
      async catalog(){
        while(!existsSync(${JSON.stringify(gate+'.catalog')})) await delay(10);
        return {status:'ready',models:[]};
      },
      async run(model,input,{signal}={}){
        if(existsSync(${JSON.stringify(gate)}+'.pause-'+model)){
          writeFileSync(${JSON.stringify(gate)}+'.entered-'+model,'');
          while(!signal.aborted) await delay(10);
          signal.throwIfAborted();
        }
        while(!existsSync(${JSON.stringify(gate)})) await delay(10);
        const reply = model==='writer' ? [{path:'answer.txt',content:'revised'}] : {verdict:'accept',findings:[]};
        return {status:'completed',registrationId:'account',reportedModel:model,answer:JSON.stringify(reply)};
      }
    }}`);
  const child = spawn(process.execPath,[join(dest,'plugin/global/cli.mjs'),'mcp','--config',configPath],{stdio:['pipe','pipe','inherit']});
  const exit = new Promise(resolve => child.once('exit',resolve));
  t.after(async () => { child.stdin.end(); await exit; });
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const send = message => child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
  const next = async () => JSON.parse((await lines.next()).value);
  const call = (id,name,args,conversationId = owners[0]) => {
    const context = {workspacePaths:[root],conversationId,toolName:config.dispatchConfig.toolNames[name],args};
    const token = issueConversationToolDispatch(config.dispatchConfig,context);
    const stamp = Buffer.from(JSON.stringify({root,conversationId,token})).toString('base64url');
    send({id,method:'tools/call',params:{name,arguments:{...args,stamp}}});
  };
  call(1,'team_run',{title:'Candidate',goal:'Update answer',role:'fixer',files:['answer.txt']});
  const job = (await next()).result.structuredContent;
  assert.equal(job.status,'running');
  const wait = id => call(id,'team_explorer_wait',{job_id:job.id,turn:1});
  const cancel = requestId => send({method:'notifications/cancelled',params:{requestId}});
  for (const id of [2,3,4,5]) wait(id);
  cancel('2'); // 字符串与数值是两个请求。
  wait(6);
  const full = await next();
  assert.equal(full.id,6);
  assert.equal(full.result.structuredContent.dispatch,'request_capacity');
  cancel(2);
  cancel(2);
  wait(7);
  call(8,'team_status',{job_id:job.id});
  const running = await next();
  assert.equal(running.id,8);
  assert.equal(running.result.structuredContent.status,'running');
  const expectedJobs = new Map([3,4,5,82].map(id => [id,job.id]));
  for (const [i,owner] of owners.entries()) {
    if (i === 0) continue;
    call(10+i,'team_run',{title:'Candidate',goal:'Update answer',role:'fixer',files:['answer.txt']},owner);
    const runningJob = (await next()).result.structuredContent;
    assert.equal(runningJob.status,'running');
    for (let j=0;j<4;j++) {
      const requestId = 20+4*i+j;
      expectedJobs.set(requestId,runningJob.id);
      call(requestId,'team_explorer_wait',{job_id:runningJob.id,turn:1},owner);
    }
  }
  wait(50);
  assert.equal((await next()).error.code,-32000);
  send({id:51,method:'ping'});
  assert.deepEqual((await next()).result,{});
  call(52,'team_status',{job_id:job.id});
  assert.equal((await next()).result.structuredContent.status,'running');
  for (let i=0;i<16;i++) send({id:60+i,method:'tools/call',params:{name:'team_model_catalog_read',arguments:{}}});
  send({id:80,method:'ping'});
  assert.equal((await next()).error.code,-32000);
  // 队列满时显式取消仍到达轮次校验。错误轮次不能终止原任务。
  call(81,'team_explorer_cancel',{job_id:job.id,turn:2});
  const refused = await next();
  assert.equal(refused.id,81);
  assert.equal(refused.error.code,-32602);
  cancel(7);
  wait(82);
  writeFileSync(gate+'.catalog','');
  const catalogs = new Set();
  for (let i=0;i<16;i++) {
    const reply = await next();
    assert.equal(reply.result._meta['gg/modelCatalog'].status,'ready');
    catalogs.add(reply.id);
  }
  assert.equal(catalogs.size,16);
  writeFileSync(gate,'');
  const delivered = new Set();
  for (let i=0;i<16;i++) {
    const reply = await next();
    delivered.add(reply.id);
    assert.equal(reply.result.structuredContent.id,expectedJobs.get(reply.id));
    assert.equal(reply.result.structuredContent.status,'completed');
    assert.ok(reply.result.structuredContent.candidate.commit);
  }
  assert.deepEqual(delivered,new Set(expectedJobs.keys()));
  send({id:9,method:'ping'});
  assert.equal((await next()).id,9);
  let requestId=110;
  const perform=async(name,args)=>{
    const id=requestId++;call(id,name,args);
    const response=await next();assert.equal(response.id,id);return response.result.structuredContent;
  };
  const completed=await perform('team_explorer_cancel',{job_id:job.id,turn:1});
  assert.equal(completed.status,'completed');
  for (const [role,pause,extra] of [
    ['fixer','writer',{}], ['designer','reviewer',{implementation:true}],
    ['reviewer','reviewer',{candidate:{fixer_job_id:job.id,commit:completed.candidate.commit}}]
  ]) {
    writeFileSync(gate+'.pause-'+pause,'');
    const running=await perform('team_run',{role,title:'Cancel check',goal:'Check cancellation',
      ...(role==='reviewer'?{}:{files:['answer.txt']}),...extra});
    assert.equal(running.status,'running');
    const deadline=Date.now()+3500;
    while (!existsSync(gate+'.entered-'+pause) && Date.now()<deadline) await new Promise(r=>setTimeout(r,10));
    assert.ok(existsSync(gate+'.entered-'+pause));
    const cancelled=await perform('team_explorer_cancel',{job_id:running.id,turn:1});
    assert.equal(cancelled.status,'cancelled');
    const stored=JSON.parse(readFileSync(join(config.stateDir,running.id+'.json'),'utf8'));
    assert.equal(stored.status,'cancelled');
    assert.equal(existsSync(join(config.stateDir,running.id+'.lock')),false);
    if(role==='designer'){
      assert.ok(stored.candidate.commit);
      assert.equal(git('rev-parse','refs/gg/candidate-checkpoints/'+stored.candidate.id).toString().trim(),stored.candidate.commit);
    } else assert.equal(stored.candidate,undefined);
    rmSync(gate+'.pause-'+pause);rmSync(gate+'.entered-'+pause);
  }
  const events = readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(e=>e.event==='wait-detached').length,2);
});
