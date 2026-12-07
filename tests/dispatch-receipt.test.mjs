import test from 'node:test';
import assert from 'node:assert/strict';
import {receipt} from '../plugin/global/runtime.mjs';
const get=j=>receipt({structuredContent:j},'team_run').structuredContent;

test('receipts preserve the original instance for waiting, querying and native handoff',()=>{
  const id='3f7c01a1-b784-495d-8857-dffdce9bcbdb';
  assert.deepEqual(get({id,status:'running',executor:'explorer-app',retainedDialogue:{turns:[{sequence:2}]}}).nextStep,
    {action:'wait',tool:'team_explorer_wait',arguments:{job_id:id,turn:2}});
  assert.deepEqual(get({id,status:'running',waitTimedOut:true}).nextStep,{action:'query',tool:'team_status',arguments:{job_id:id}});
  const native=get({dispatch:'host_required',started:false,tool:'invoke_subagent',agent:'gg-observer-flash',task:'Inspect media'});
  assert.equal(native[native.nextStep.taskField],'Inspect media');assert.equal(native.nextStep.agent,'gg-observer-flash');
  assert.equal(get({dispatch:'configuration_required',role:'designer'}).writeLimits.maxDiffBytes,48000);
});

test('background receipts identify the exact turn for both candidate writers and independent review',()=>{
  const id='3f7c01a1-b784-495d-8857-dffdce9bcbdb';
  const base={id,executor:'siwc',retainedDialogue:{turns:[{sequence:1},{sequence:2}]}};
  for(const binding of [{role:'fixer'},{role:'designer',implementation:true},{role:'reviewer'}]){
    const result=get({...base,...binding,status:'running'});
    assert.deepEqual(result.nextStep,{action:'wait',tool:'team_explorer_wait',arguments:{job_id:id,turn:2}});
    for(const status of ['completed','failed']){
      const terminal=get({...base,...binding,status});
      assert.equal(terminal.turn,2);
      assert.equal(terminal.nextStep,undefined);
    }
  }
  assert.equal(get({...base,role:'designer',status:'running'}).nextStep,undefined);
});
