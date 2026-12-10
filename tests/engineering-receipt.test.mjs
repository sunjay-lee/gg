import test from 'node:test';
import {existsSync,rmSync,mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import {receipt} from '../plugin/global/runtime.mjs';
// 仅替换账号上游，真实 App Server、工具、持久化和中继均保留。
for(const gitRoot of [false,true])test('in place Git='+gitRoot,{
  skip:!existsSync('/usr/lib/chatgpt/resources/codex'),timeout:30000
},async t=>{
const base=mkdtempSync('/tmp/gg-flow-');
t.after(()=>rmSync(base,{recursive:true,force:true}));
const root=base+'/source',state=base+'/state';
mkdirSync(root);mkdirSync(state,{mode:0o700});writeFileSync(root+'/guide.md','Check 25.');writeFileSync(root+'/v','25');
if(gitRoot){
 const git=(...args)=>execFileSync('git',args,{cwd:root});
 git('init','-q');git('add','v');git('-c','user.name=test','-c','user.email=test@example.org','commit','-qm','baseline');
}
const {presetStore}=await import('../plugin/mcp/presets.mjs');presetStore(root,state).save({preset:'test',bindings:Object.fromEntries(['fixer','reviewer','oracle','explorer','designer'].map(r=>[r,r==='reviewer'?{provider:'disabled'}:{provider:'codex',model:'gpt-5.4'}]))});
const mock=`
let n=0;
export function createSiwcSessionController(){return {status:()=>({activeId:'tester'}),async explorerResponse(reg,{model,request,onPreview}){
  const msg=(text)=>({type:'message',id:'msg_'+n,role:'assistant',content:[{type:'output_text',text}]});
  n++;
  if(n===1||n===3)return {output:[{type:'function_call',name:'edit_file',call_id:'call_'+n,arguments:JSON.stringify({path:'v',oldText:n===1?'25':'26',newText:n===1?'26':'27'})}]};
  if(n===2||n===4)return {output:[{type:'function_call',name:'run_build_or_test',call_id:'call_'+n,arguments:JSON.stringify({verifies:'check updated v',command:'test "$PWD" = "$GG_PROJECT" && grep 2 v'})}]};
  const item=msg('updated');
  return {output:[item],data:[{type:'response.output_item.done',item},{type:'response.completed',response:{id:'resp_'+n,status:'completed',model,output:[item]}}].map(e=>'data: '+JSON.stringify(e)+'\\n\\n').join('')};
}}}`;
writeFileSync(base+'/inject.mjs',`import {registerHooks} from 'node:module';registerHooks({load(url,c,next){return url.endsWith('/backend/siwc-session-controller.mjs')?{format:'module',shortCircuit:true,source:${JSON.stringify(mock)}}:next(url,c)}})`);
const child=spawn(process.execPath,['--import',base+'/inject.mjs','plugin/mcp/server.mjs'],{env:{HOME:base,PATH:process.env.PATH,AGENT_TEAM_SIWC_STATE_DIR:state,AGENT_TEAM_STATE_DIR:state,AGENT_TEAM_CONVERSATION_ID:'test031',AGENT_TEAM_PROJECT_ROOT:root,AGENT_TEAM_CODEX_MODEL:'gpt-5.4',AGENT_TEAM_EXPLORER_APP:'1',GG_CURRENT_WORKSPACE:'1',GG_HOST_COMMANDS:'1'},stdio:['pipe','pipe','inherit']});
const reader=createInterface({input:child.stdout})[Symbol.asyncIterator]();let counter=0;
async function call(name,args){
child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:++counter,params:{name,arguments:args}})+'\n');
const msg=JSON.parse((await reader.next()).value);
if(!msg.result?.structuredContent)throw Error(JSON.stringify(msg).slice(0,300));
return msg.result.structuredContent;}
async function wait(job){for(let i=0;i<150&&job.status==='running';i++){await new Promise(r=>setTimeout(r,110));job=await call('team_status',{job_id:job.id})}return job}
try{
if(gitRoot)for(const delivery of ['candidate','draft']){
  const denied=await call('team_run',{role:'fixer',goal:'preview only',delivery});
  assert.equal(denied.dispatch,'configuration_required');
  assert.equal(readFileSync(root+'/v','utf8'),'25');
}
const started=await call('team_run',{...(gitRoot?{role:'fixer'}:{role:'designer',implementation:true}),goal:'check v'});
assert.equal(started.status,'running');
const delayed=await call('team_continue',{job_id:started.id,role:started.role,amend:true,goal:'change scope',replace_files:[]});
assert.equal(delayed.dispatch,'update_deferred');
assert.equal(delayed.started,false);
const a=await wait(started);
assert.equal(a.inPlace,true,JSON.stringify(a).slice(-500));
assert.equal(a.status,'completed',JSON.stringify(a).slice(-800));
assert.equal(a.deliveryEvidence.verified,true);
assert.equal(readFileSync(root+'/v','utf8'),'27');
const r=receipt({structuredContent:a},'team_status').structuredContent;
assert.equal(r.deliveryState,'in_place');assert.equal(r.verificationStatus,'passed');
assert.equal(r.candidate,undefined);
assert.deepEqual(r.currentAssistantMessages,['updated']);
assert.equal(r.verification.length,2);
const check=await call('team_status',{job_id:a.id,evidence_id:r.evidenceId});
const row=receipt({structuredContent:check},'team_status').structuredContent.verification[0];
assert.equal(row.actor,a.role);assert.equal(row.turn,1);assert.equal(row.verifies,'check updated v');
assert.equal(row.source.version,2);assert.equal(row.stdout,'27\n');
const prior=await call('team_status',{job_id:a.id,evidence_id:row.previousEvidenceId});
assert.equal(prior.archivedCheck.source.version,1);
assert.equal(prior.archivedCheck.stdout,'26\n');
}finally{child.stdin.end();child.kill()}
});

import {engineeringTurn} from '../backend/engineering-agent.mjs';
test('an interrupted implementation drains its current tool before the next request',{
  skip:!existsSync('/usr/lib/chatgpt/resources/codex'),timeout:15000
},async t=>{
  const directory=mkdtempSync('/tmp/gg-interrupt-');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const abort=new AbortController();
  let finished=false;
  const controller={async explorerResponse(){
    return {output:[{type:'function_call',name:'edit_file',call_id:'call_a',arguments:'{}'}]};
  }};
  const lookup=async(_call,signal)=>{
    abort.abort();
    await new Promise(resolve=>setTimeout(resolve,150));
    finished=signal.aborted;
    return {};
  };
  await assert.rejects(engineeringTurn({job:{role:'fixer',project:directory},controller,registration:'tester',model:'gpt-5.4',directory,
    tools:[{name:'edit_file'}],lookup,instructions:'test',goal:'test',signal:abort.signal}));
  assert.equal(finished,true);
});
