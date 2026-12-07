import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createPresetControl } from '../plugin/global/preset-control.mjs';
import { createConversationRunRouter } from '../backend/conversation-run-router.mjs';
import { issueConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';
import { requiredRoleIds } from '../plugin/mcp/roles.mjs';

test('account-catalog validates save and dispatch freshly, isolates conversations and preserves prior job continuation', async t => {
  const root=realpathSync(mkdtempSync(join(tmpdir(), 'account-model-policy-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const stateDir=join(root,'state'), ledger=join(root,'ledger'), codexHome=join(root,'home');
  for(const p of [stateDir,ledger,codexHome])mkdirSync(p,{mode:0o700});
  const account=join(root,'account'), calls=join(root,'calls'), script=join(root,'mock.mjs'), bin=join(root,'codex');
  writeFileSync(account,JSON.stringify(['default-model','model-A']));
  writeFileSync(bin,`#!/bin/sh\nexec '${process.execPath}' '${script}'\n`,{mode:0o700});
  writeFileSync(script,`
import {createInterface} from 'node:readline';import {readFileSync,appendFileSync} from 'node:fs';
const send=x=>console.log(JSON.stringify(x));
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);appendFileSync(${JSON.stringify(calls)},m.method+'\\n');
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='model/list'){
  if(m.params.includeHidden!==true)throw Error('Hidden discovery required');
  send({id:m.id,result:{data:JSON.parse(readFileSync(${JSON.stringify(account)},'utf8')).map(value=>{
   const model=typeof value==='string'?value:value.model;
   return {id:model,model,displayName:model,hidden:typeof value==='string'?false:value.hidden};
  }),nextCursor:null}});
 }
 if(m.method==='config/read')send({id:m.id,result:{config:{}}});
 if(m.method==='thread/start'||m.method==='thread/resume')send({id:m.id,result:{thread:{id:'original-thread'},model:m.params.model}});
 if(m.method==='turn/start'){send({id:m.id,result:{turn:{id:'turn'}}});send({method:'turn/completed',params:{turn:{status:'completed'}}});}
});`);
  const names=Object.fromEntries(['team_run','team_continue','team_status','team_history'].map(n=>[n,`mcp_test_${n}`]));
  const dispatchConfig={key:randomBytes(32),roots:[root],ledger,toolNames:names};
  const control=createPresetControl({roots:[root],stateDir,model:'default-model',modelPolicy:'account-catalog',codexBin:bin,codexHome});
  t.after(()=>control.close());
  const a=randomUUID(), b=randomUUID();
  for(const conversationId of [a,b])control.enroll({root,conversationId},{conversationId});
  const models=value=>Object.fromEntries(requiredRoleIds.map(id=>[id,{provider:'codex',model:value}]));
  const save=async (conversationId,value)=>{
    const meta={conversationId}, draft=control.begin({action:'edit'},meta)._meta['gg/presetEditor'];
    return control.apply({token:draft.token,action:'save',preset:'Chosen',bindings:models(value),revision:draft.revision},meta);
  };
  await save(a,'model-A');
  assert.equal(readFileSync(calls,'utf8').split('model/list').length-1,1); // whole team, one query
  writeFileSync(account,JSON.stringify(['default-model','model-B']));
  await assert.rejects(save(b,'model-A'));
  await save(b,'model-B');
  writeFileSync(account,JSON.stringify(['default-model','model-B',{model:'model-A',hidden:true}]));
  await assert.rejects(save(a,'model-A')); // present in catalog, deliberately hidden
  const router=createConversationRunRouter({dispatchConfig,stateDir,codexBin:bin,allowedCodexBins:[bin],codexHome,model:'default-model',modelPolicy:'account-catalog',waitMs:1000});
  t.after(()=>router.close());
  const dispatch=(conversationId,tool,args)=>{
    const context={workspacePaths:[root],conversationId,toolName:names[tool],args};
    const stamp=issueConversationToolDispatch(dispatchConfig,context);
    return router.dispatch({...context,args:{...args,stamp}});
  };
  const runArgs={goal:'Read only',title:'Policy test',role:'reviewer',files:[]};
  await assert.rejects(dispatch(a,'team_run',runArgs)); // hidden is not selectable
  writeFileSync(account,JSON.stringify(['default-model','model-B']));
  await assert.rejects(dispatch(a,'team_run',runArgs)); // removed after save
  const bJob=(await dispatch(b,'team_run',runArgs)).structuredContent;
  assert.equal(bJob.status,'completed');assert.equal(bJob.requestedModel,'model-B');
  writeFileSync(account,JSON.stringify(['default-model',{model:'model-B',hidden:true}]));
  const queryCount=readFileSync(calls,'utf8').split('model/list').length;
  const continued=(await dispatch(b,'team_continue',{job_id:bJob.id,role:'reviewer',goal:'Continue original model',files:[]})).structuredContent;
  assert.equal(continued.status,'completed');assert.equal(continued.requestedModel,'model-B');
  assert.equal(readFileSync(calls,'utf8').split('model/list').length,queryCount);
  assert.ok(readFileSync(calls,'utf8').includes('thread/resume'));
  const pinned=createPresetControl({roots:[root],stateDir,model:'default-model'});
  pinned.enroll({root,conversationId:a},{conversationId:a});
  const draft=pinned.begin({action:'edit'},{conversationId:a})._meta['gg/presetEditor'];
  assert.throws(()=>pinned.apply({token:draft.token,action:'save',preset:'Forbidden',bindings:models('model-B'),revision:draft.revision},{conversationId:a}),/conflicts/);
  pinned.close();
});
