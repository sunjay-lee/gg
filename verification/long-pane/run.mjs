// Opt-in real-time acceptance: isolated package, deterministic sampling job, real Chromium pane.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createServer} from 'node:http';
import {installGlobal} from '../../scripts/install-global.mjs';

const temp=fs.mkdtempSync(join(tmpdir(),'gg-long-pane-'));
const project=join(temp,'project'),home=join(temp,'home');
fs.mkdirSync(home); execFileSync('git',['init','-q',project]);
const pkg=installGlobal({home,projects:[project],experimentalTeamHistory:true,pluginAccount:true});
const config=join(home,'.config/agent-team-global/config.json');
const {stateDir}=JSON.parse(fs.readFileSync(config));
const child=spawn(process.execPath,[join(pkg,'plugin/global/cli.mjs'),'mcp','--config',config],{stdio:['pipe','pipe','inherit']});
const hooks=JSON.parse(fs.readFileSync(join(pkg,'hooks.json')))['agent-team-global'];
const sessions={A:randomUUID(),B:randomUUID()},ids={A:randomUUID(),B:randomUUID()};
let seq = 0;
const pending = new Map();
createInterface({input:child.stdout}).on('line', line => {
  const message = JSON.parse(line);
  const waiter = pending.get(message.id);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  pending.delete(message.id);
  waiter.resolve(message);
});
child.once('exit', () => {
  for (const waiter of pending.values()) {
    clearTimeout(waiter.timer);
    waiter.reject(Error('MCP exited with a pending call'));
  }
  pending.clear();
});
function request(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Error('MCP reply timed out: ' + method));
    }, 10000);
    pending.set(id, {resolve, reject, timer});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n');
  });
}
function call(side,name,args){
  return request('tools/call',{name,arguments:args,_meta:{conversationId:sessions[side]}});
}
async function signedHistory(side){
  const args={for_planning:true};
  const hook={hookEventName:'PreToolUse',conversationId:sessions[side],workspacePaths:[project],
    toolCall:{name:'mcp_agent-team-global_team_team_history',args}};
  const {overwrite}=JSON.parse(execFileSync('/bin/sh',['-c',hooks.PreToolUse[0].hooks[0].command],{input:JSON.stringify(hook)}));
  const {result}=await call(side,'team_history',{...args,...overwrite});
  assert.ok(result._meta['gg/activityLease']);return result;
}
function record(side,count,done){
  const id=ids[side],status=done?'completed':'running';
  const summary=side==='A'?'samples='+count+'; sum='+count*(count+1)/2:'B-only receipt';
  const row={id,role:'explorer',status,title:side+' audit',goal:side+' sampling',project,updatedAt:new Date().toISOString(),
    conversationScope:createHash('sha256').update('agent-team/conversation/v1\0'+sessions[side]).digest('hex'),
    retainedDialogue:{version:1,turns:[{sequence:1,status,goal:{type:'goal',text:side+' sampling'},
      assistantReply:{type:'assistant_reply',items:[{id:'sample',text:summary}]}}]}};
  const file=join(stateDir,id+'.json');fs.writeFileSync(file+'.tmp',JSON.stringify(row),{mode:0o600});fs.renameSync(file+'.tmp',file);
}
const route='/'+randomUUID(),start=performance.now();let chrome,sampler,watchdog,completeAt;
let finish,fail;const finished=new Promise((resolve,reject)=>{finish=resolve;fail=reject});
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://localhost');
    if(!url.pathname.startsWith(route+'/')){res.writeHead(404).end();return}
    const tail=url.pathname.slice(route.length+1);
    if(['host','history','pane'].includes(tail))console.log('loading',tail);
    if(tail==='host'){res.setHeader('Content-Type','text/html');res.end(fs.readFileSync(new URL('./host.html',import.meta.url)));return}
    if(tail==='pane'){res.setHeader('Content-Type','text/html');res.end(fs.readFileSync(join(pkg,'plugin/global/ui/team-history.html')));return}
    if(tail==='info'){res.end(JSON.stringify({ids}));return}
    if(tail==='report'){
      const event=url.searchParams.get('event');console.log(Math.round(performance.now()-start),event);
      if(event==='completed'){assert.ok(completeAt && completeAt-start>300000);console.log('completion to visible frame (ms)',Math.round(performance.now()-completeAt));finish()}
      if(event.startsWith('FAIL'))fail(Error(event));res.end();return;
    }
    const side=url.searchParams.get('side');assert.ok(Object.hasOwn(sessions,side));
    if(tail==='history'){res.end(JSON.stringify(await signedHistory(side)));return}
    assert.equal(tail,'rpc');let body='';for await(const part of req)body+=part;
    const m=JSON.parse(body),reply=await call(side,m.params.name,m.params.arguments);
    res.end(JSON.stringify({...reply,id:m.id,jsonrpc:'2.0'}));
  }catch(error){res.writeHead(500).end();fail(error)}
});
try{
  record('A',0,false);record('B',0,true);
  let count=0;sampler=setInterval(()=>{count++;record('A',count,count===11);if(count===11){completeAt=performance.now();clearInterval(sampler)}},30000);
  await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok)});
  chrome=spawn(process.env.GG_CHROME||'google-chrome',['--headless','--no-proxy-server','--disable-background-networking','--disable-extensions',
    '--user-data-dir='+join(temp,'chrome'),'http://127.0.0.1:'+server.address().port+route+'/host'],{stdio:'ignore'});
  chrome.on('error',fail);chrome.once('exit',()=>fail(Error('Chromium exited before acceptance')));
  watchdog=setTimeout(()=>fail(Error('browser acceptance timeout')),365000);
  await finished;
}finally{
  clearInterval(sampler);clearTimeout(watchdog);chrome?.kill();child.stdin.end();server.close();server.closeAllConnections();
  if(chrome?.pid && chrome.exitCode===null && chrome.signalCode===null)await new Promise(r=>chrome.once('exit',r));
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
