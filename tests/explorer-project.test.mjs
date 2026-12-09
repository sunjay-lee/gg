import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, link, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectProject } from '../backend/explorer-project.mjs';

test('Explorer discovers live Git worktree text and confines file reads', async t => {
  const base = await mkdtemp(join(tmpdir(),'explorer-project-'));
  t.after(() => rm(base,{recursive:true,force:true}));
  const root = join(base,'project');
  await mkdir(root);
  execFileSync('git',['init','-q',root]);
  const run = (name,args) => inspectProject(root,{name,arguments:JSON.stringify(args)});
  await writeFile(join(root,'tracked'),'old');
  execFileSync('git',['-C',root,'add','tracked']);
  await writeFile(join(root,'tracked'),'new');
  await writeFile(join(root,'.gitignore'),'ignored');
  for (const name of ['ignored','.hidden','api-token','newfile']) await writeFile(join(root,name),'literal.*');
  await writeFile(join(base,'outside'),'private');
  await symlink(join(base,'outside'),join(root,'shortcut'));
  await link(join(base,'outside'),join(root,'alias'));
  assert.deepEqual((await run('read_file',{path:'tracked'})).lines,[[1,'new']]);
  assert.deepEqual((await run('search_text',{query:'.*'})).matches,[{path:'newfile',hits:[[1,'literal.*']]}]);
  for (const path of ['../outside','ignored','.hidden','api-token','alias','shortcut'])
    assert.ok((await run('read_file',{path})).error,path);
  await writeFile(join(root,'newfile'),'a'.repeat(800)+'end');
  assert.deepEqual((await run('read_file',{path:'newfile'})).clipped,[{line:1,nextColumn:800}]);
  assert.deepEqual((await run('read_file',{path:'newfile',column:800})).lines,[[1,'end']]);
});

test('Python verification uses exact scoped input, reports exit status and cannot change the worktree', async t => {
  const root = await mkdtemp(join(tmpdir(),'gg-verification-test-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  execFileSync('git',['init','-q',root]);
  await mkdir(join(root,'data'));
  const bytes = '1\r\n2\r\n';
  await writeFile(join(root,'data/rows'),bytes);
  await writeFile(join(root,'other'),'unselected');
  const verify = (files,code) => inspectProject(root,{name:'verify_python',arguments:JSON.stringify({files,code})});
  const result = await verify(['data/rows'],[
    "from pathlib import Path",
    "p = Path('data/rows')",
    "assert not Path('other').exists() and not Path('/thread').exists()",
    "print(sum(map(int,p.read_bytes().splitlines())))",
    "p.write_text('changed')",
  ].join('\n'));
  assert.equal(result.status,'failed');
  assert.equal(result.exitCode,1);
  assert.equal(result.stdout.trim(),'3');
  assert.match(result.stderr,/Read-only file system/);
  const {createHash} = await import('node:crypto');
  assert.equal(result.inputs[0].sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal((await verify(['../outside'],'pass')).tool,undefined);
  assert.equal((await verify(['data/rows'],'print(42)')).exitCode,0);
});

test('project config and local relative links are visible while credentials and escapes stay blocked',async t=>{
  const root=await mkdtemp(join(tmpdir(),'gg-local-link-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const name of ['.clang-format','tokenizer.py','password_validator.go','.env','secret.key'])
    await writeFile(join(root,name),'sample');
  await symlink('tokenizer.py',join(root,'token-source'));
  await symlink('.env',join(root,'indirect'));
  const read=path=>inspectProject(root,{name:'read_file',arguments:JSON.stringify({path})},undefined);
  const prior=process.env.GG_CURRENT_WORKSPACE;
  process.env.GG_CURRENT_WORKSPACE='1';
  try{
    for(const name of ['.clang-format','tokenizer.py','password_validator.go','token-source'])
      assert.equal((await read(name)).lines[0][1],'sample');
    for(const name of ['.env','secret.key','indirect'])assert.ok((await read(name)).error);
  }finally{if(prior===undefined)delete process.env.GG_CURRENT_WORKSPACE;else process.env.GG_CURRENT_WORKSPACE=prior;}
});
