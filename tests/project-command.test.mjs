import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,rm,symlink,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {projectCommand,promptWithCheck} from '../backend/project-command.mjs';
import {inspectProject} from '../backend/explorer-project.mjs';
import {runScopedSiwc} from '../plugin/mcp/siwc-run.mjs';

test('native command separates working, staged and immutable versions and isolates writes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'gg-versions-'));t.after(()=>rm(root,{force:true,recursive:true}));
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');await writeFile(join(root,'value'),'1');git('add','value');
  git('-c','user.name=test','-c','user.email=test@local','commit','-qm','old');
  const commit=git('rev-parse','HEAD');
  await writeFile(join(root,'value'),'2');git('add','value');await writeFile(join(root,'value'),'3');
  await symlink('/etc/passwd',join(root,'alias'));
  const command="node -e \"process.exit(require('fs').readFileSync('value','utf8')==='3'?0:1)\"";
  const call=async args=>inspectProject(root,{name:'project_command',arguments:JSON.stringify(args)});
  assert.equal((await call({command})).exitCode,0);
  assert.equal((await call({command,view:'head'})).exitCode,1);
  const read=await call({command:'cat /base/value /index/value /work/value && test ! -e alias && test ! -e /etc/passwd && test ! -e .git && echo ok >/tmp/scratch && ! touch /work/value'});
  assert.equal(read.exitCode,0,read.stderr);assert.equal(read.stdout,'123');
  const check=await projectCommand(root,{command},{commit});
  assert.equal(check.view,'candidate');assert.equal(check.revision,commit);assert.equal(check.exitCode,1);
  const responses=[JSON.stringify({verifyCommand:{command}}),'Pinned version failed.'];
  const reviewed=await runScopedSiwc({role:'reviewer',selectedSlug:'test',goal:'verify',snapshot:'pinned',verifyCandidate:args=>projectCommand(root,args,{commit}),controller:{run:async (_model,input)=>{
    if(responses.length===1){assert.ok(input.includes(commit));assert.match(input,/"exitCode":1/);}
    return {status:'completed',registrationId:'test',answer:responses.shift()};
  }}});
  assert.equal(reviewed.reviewCheck.exitCode,1);
  assert.equal(await readFile(join(root,'value'),'utf8'),'3');
});

test('staged new file remains available after deletion from disk',async t=>{
  const root=await mkdtemp(join(tmpdir(),'gg-index-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  execFileSync('git',['init','-q'],{cwd:root});
  await writeFile(join(root,'note'),'staged');
  execFileSync('git',['add','note'],{cwd:root});
  await rm(join(root,'note'));
  for(const files of [undefined,['note']]){
    const result=await projectCommand(root,{files,command:'test ! -e /work/note && test ! -e /base/note && cat /index/note'});
    assert.equal(result.exitCode,0);assert.equal(result.stdout,'staged');
    assert.equal(result.inputs[0].view,'index');
  }
  assert.ok((await projectCommand(root,{files:['absent'],command:'true'})).error);
});

test('abbreviated review retains valid multilingual text and receipt within byte budget',()=>{
  for(let shift=0;shift<8;shift++){
    const prompt='a'.repeat(shift)+'版本🌱a'.repeat(12000);
    const value=promptWithCheck(prompt,{status:'completed',stdout:'候选实测🌱'});
    assert.ok(Buffer.byteLength(value)<=65536);
    assert.ok(!value.includes('�'));assert.ok(value.includes('候选实测🌱'));
    const [before,after]=value.split('\n[… review input abbreviated …]\n');
    assert.ok(prompt.startsWith(before));assert.ok(prompt.endsWith(after.split('\nActual candidate execution:')[0]));
  }
});
