import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readAccountStatus, accountStatusTool, accountCommands } from '../plugin/global/account-status.mjs';
import { cleanHistoryArgs } from '../plugin/global/runtime.mjs';
import { stageGlobal } from '../scripts/stage-global.mjs';

test('initialized read-only account transport sanitizes logged-in, signed-out, unsupported and offline states', async t => {
  const root = mkdtempSync(join(tmpdir(), 'account-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'server.mjs'), bin = join(root, 'codex');
  const state = join(root, 'state'), calls = join(root, 'calls');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`, { mode: 0o700 });
  writeFileSync(script, `
import {createInterface} from 'node:readline';
import {readFileSync,appendFileSync} from 'node:fs';
let initialized=false;
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);appendFileSync(${JSON.stringify(calls)},JSON.stringify(m)+'\\n');
 if(m.method==='initialize')console.log(JSON.stringify({id:m.id,result:{}}));
 else if(m.method==='initialized')initialized=true;
 else if(m.method==='account/read'){
  if(!initialized||m.params.refreshToken!==false)process.exit(2);
  const mode=readFileSync(${JSON.stringify(state)},'utf8');
  if(mode==='timeout')return;
  if(mode==='error'){console.error('SECRET_EMAIL_TOKEN');console.log(JSON.stringify({id:m.id,error:{message:'SECRET'}}));return;}
  if(mode==='malformed'){console.log(JSON.stringify({id:m.id,result:{account:{type:'chatgpt'}}}));return;}
  const account=mode==='signedOut'?null:{type:mode,email:'SECRET',accessToken:'SECRET',id:'SECRET',planType:'SECRET'};
  console.log(JSON.stringify({id:m.id,result:{requiresOpenaiAuth:true,account}}));
 }else process.exit(3);
});`);
  const context = { codexBin: bin, codexHome: root, root, timeoutMs: 500 };
  for (const [mode, expected] of [
    ['chatgpt', 'chatgpt'], ['signedOut', 'signedOut'], ['apiKey', 'apiKey'],
    ['amazonBedrock', 'unsupported'], ['error', 'unknown'], ['timeout', 'unknown'], ['malformed', 'unknown'],
  ]) {
    writeFileSync(state, mode);
    assert.deepEqual(await readAccountStatus(context), { account: expected });
  }
  assert.deepEqual(await readAccountStatus({ ...context, codexBin: join(root, 'absent') }), { account: 'unknown' });
  const methods = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line).method);
  assert.ok(methods.every(method => ['initialize', 'initialized', 'account/read'].includes(method)));
});

test('copyable account commands pin trusted paths and safely quote shell metacharacters; never execute automatically', t => {
  const root = mkdtempSync(join(tmpdir(), 'account-command-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "codex ' ;$(touch UNEXPECTED)");
  const home = join(root, "home ' $` ; spaces");
  const output = join(root, 'invocations');
  writeFileSync(bin, `#!/bin/sh\n/usr/bin/printf '%s\\n' "$HOME" "$CODEX_HOME" "$#" "$1" >> '${output}'\n`, { mode: 0o700 });
  const commands = accountCommands({ codexBin: bin, codexHome: home, key: 'SECRET_NOT_INCLUDED' });
  assert.equal(existsSync(output), false);
  assert.deepEqual(Object.keys(commands), ['login', 'logout']);
  assert.ok(!JSON.stringify(commands).includes('SECRET'));
  // Synthetic executable only: no real login or logout is invoked.
  for (const action of ['login', 'logout']) {
    execFileSync('/bin/sh', ['-c', commands[action]], { cwd: root, env: { PATH: '/usr/bin:/bin' } });
  }
  assert.deepEqual(readFileSync(output, 'utf8').trimEnd().split('\n'),
    [home, home, '1', 'login', home, home, '1', 'logout']);
  assert.equal(existsSync(join(root, 'UNEXPECTED')), false);
  assert.throws(() => accountCommands({ codexBin: 'codex', codexHome: home }));
  assert.throws(() => accountCommands({ codexBin: bin, codexHome: '/bad\npath' }));
});

test('app metadata grants no login authority; packaging includes adapter and read-only account module', async t => {
  assert.deepEqual(accountStatusTool._meta.ui.visibility, ['app']);
  assert.deepEqual(cleanHistoryArgs({}), {});
  assert.throws(() => cleanHistoryArgs({ userGesture: true }));
  assert.throws(() => cleanHistoryArgs({ type: 'chatgpt', token: 'fake' }));
  const root = mkdtempSync(join(tmpdir(), 'account-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'installed');
  stageGlobal(dest, join(root, 'config.json'), dest, undefined, { experimentalTeamHistory: true });
  const installed = await import(pathToFileURL(join(dest, 'plugin/global/account-status.mjs')));
  assert.equal(installed.accountStatusTool.name, 'team_account_status_read');
  const cli = readFileSync(join(dest, 'plugin/global/cli.mjs'), 'utf8');
  assert.match(cli, /'gg\/accountStatus': account/);
  assert.doesNotMatch(cli, /team_account_login|userGesture/);
});
