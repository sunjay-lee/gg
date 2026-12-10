import test from 'node:test';
import {existsSync,renameSync,rmSync,mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import {historyPage} from '../plugin/global/history-page.mjs';
import {receipt} from '../plugin/global/runtime.mjs';
// 仅替换账号上游，真实 App Server、工具、持久化和中继均保留。
for(const lost of [false,true])test('Explorer resumes after stream loss, missing thread='+lost,{
  skip:!existsSync('/usr/lib/chatgpt/resources/codex'),timeout:30000
},async t=>{
const base=mkdtempSync('/tmp/gg-flow-');
t.after(()=>rmSync(base,{recursive:true,force:true}));
const root=base+'/source',state=base+'/state';
mkdirSync(root);mkdirSync(state,{mode:0o700});writeFileSync(root+'/guide.md','Check 25.');writeFileSync(root+'/v','25');
const mock=`
import {appendFileSync} from 'node:fs';
let n=0;
export function createSiwcSessionController(){return {status:()=>({activeId:'tester'}),async explorerResponse(reg,{model,request,onPreview}){
  appendFileSync('${base}/calls',JSON.stringify(request.input).slice(-2400)+'\\n');
  const msg=(text)=>({type:'message',id:'msg_'+n,role:'assistant',content:[{type:'output_text',text}]});
  n++;
  if(n<=6){
    onPreview('进展'+n);
    const call={type:'function_call',name:'project_command',call_id:'call_'+n,arguments:JSON.stringify({command:'echo proof'+n+'; cat guide.md',files:['guide.md']})};
    return {output:[msg('进展'+n),call]};
  }
  if(n===7){onPreview('中断前可见片段');throw Object.assign(Error('socket reset'),{code:'ECONNRESET'})}
  const item=msg('最终结果25');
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
const a=await wait(await call('team_run',{role:'explorer',title:'试验',goal:'check v'}));

assert.equal(a.status,'failed');assert.equal(a.verificationReceipts.length,4);
const rows=historyPage(a).rows;
assert.equal(rows.filter(r=>r.who==='expert').length,6);
const notes=receipt({structuredContent:a},'team_status').structuredContent;
assert.equal(notes.recovery.partial,'中断前可见片段');
let id=a.latestEvidenceId;
for(let i=6;i>=1;i--){
const b=await call('team_status',{job_id:a.id,evidence_id:id});const x=receipt({structuredContent:b},'team_status').structuredContent.verification[0];assert.match(x.stdout,new RegExp('proof'+i));id=x.previousEvidenceId;
}
assert.equal(id,undefined);
if(lost)renameSync(state+'/explorer-threads/'+a.id,base+'/lost');
const b=await wait(await call('team_continue',{job_id:a.id,role:'explorer',goal:'Now conclude.'}));
assert.equal(b.status,'completed');assert.equal(b.threadId===a.threadId,!lost);assert.equal(!!b.retainedDialogue.turns.at(-1).rebuiltThread,lost);assert.equal(b.id,a.id);assert.equal(b.retainedDialogue.turns.length,2);
assert.equal(readFileSync(base+'/calls','utf8').trim().split('\n').length,8);
assert.equal(historyPage(b).rows.filter(r=>r.text==='最终结果25').length,1);

}finally{child.stdin.end();child.kill()}
});
