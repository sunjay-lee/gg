import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readModelCatalog } from '../plugin/global/model-catalog.mjs';

test('live paginated discovery is fresh per connection, policy is separate, failures never fabricate models', async t => {
  const root=mkdtempSync(join(tmpdir(), 'model-catalog-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const script=join(root,'server.mjs'), bin=join(root,'codex'), account=join(root,'account'), calls=join(root,'calls');
  writeFileSync(bin,`#!/bin/sh\nexec '${process.execPath}' '${script}'\n`,{mode:0o700});
  writeFileSync(script,`
import {createInterface} from 'node:readline';
import {readFileSync,appendFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);appendFileSync(${JSON.stringify(calls)},m.method+'\\n');
 if(m.method==='initialize')console.log(JSON.stringify({id:m.id,result:{}}));
 if(m.method==='model/list'){
  if(m.params.includeHidden!==true)throw Error('Every page must request hidden models');
  const a=readFileSync(${JSON.stringify(account)},'utf8');
  if(a==='timeout')return;
  if(a==='error'){console.log(JSON.stringify({id:m.id,error:{code:-1,message:'SECRET_DIAGNOSTIC'}}));return;}
  if(a==='unknown'){console.log(JSON.stringify({id:m.id,result:{models:[]}}));return;}
  const row=(model,hidden=false)=>({id:model,model,displayName:'Label '+model,hidden,secret:'SECRET_FIELD'});
  const data=m.params.cursor?[row(a+'-second'),row(a+'-hidden',true),row('no-model')]:[row(a+'-first')];
  console.log(JSON.stringify({id:m.id,result:{data,nextCursor:m.params.cursor?null:'page2'}}));
 }
});`);
  const context={codexBin:bin,codexHome:root,root,model:'accountA-first',timeoutMs:500};
  writeFileSync(account,'accountA');
  const a=await readModelCatalog(context);
  assert.equal(a.status,'ready');
  assert.deepEqual(a.models.map(m=>m.id),['accountA-first','accountA-second','accountA-hidden']);
  assert.deepEqual(a.models.map(m=>m.selectable),[true,false,false]);
  assert.deepEqual(a.models.map(m=>m.hidden),[false,false,true]);
  assert.ok(!JSON.stringify(a).includes('SECRET'));
  writeFileSync(account,'accountB');
  const b=await readModelCatalog(context);
  assert.deepEqual(b.models.map(m=>m.id),['accountB-first','accountB-second','accountB-hidden']);
  assert.ok(b.models.every(m=>!m.selectable));
  const dynamic=await readModelCatalog({...context,model:undefined});
  assert.equal(dynamic.status,'ready');
  assert.deepEqual(dynamic.models.map(m=>m.selectable),[true,true,false]);
  for(const mode of ['unknown','error','timeout']){
    writeFileSync(account,mode);
    const result=await readModelCatalog(context);
    assert.equal(result.status,'unavailable');assert.deepEqual(result.models,[]);
    assert.ok(!JSON.stringify(result).includes('SECRET'));
  }
  assert.ok(readFileSync(calls,'utf8').trim().split('\n').every(m=>['initialize','initialized','model/list'].includes(m)));
});
