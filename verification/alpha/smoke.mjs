// 从源码或解压包运行。账号登录属于桌面验收，冒烟测试只使用临时用户目录。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globalLayout,installGlobal } from '../../scripts/install-global.mjs';
import { upgradeGlobal } from '../../scripts/upgrade-global.mjs';
import { uninstallGlobal } from '../../scripts/uninstall-global.mjs';

const [agy, codex] = process.argv.slice(2);
if (!agy || !codex) throw Error('Usage: node verification/alpha/smoke.mjs /absolute/path/to/agy /absolute/path/to/codex');
const dir = mkdtempSync(join(tmpdir(),'team-alpha-'));
try {
  const home=join(dir,'home'), project=join(dir,'project');
  mkdirSync(home,{mode:0o700});
  execFileSync('git',['init','--quiet',project]);
  cpSync(fileURLToPath(new URL('../schedule/',import.meta.url)), project,{recursive:true});
  const dest=installGlobal({home,projects:[project],appServerBin:codex,experimentalTeamHistory:true,pluginAccount:true});
  const {privateDir}=globalLayout(home);
  const config=join(privateDir,'config.json'), original=readFileSync(config);
  const state=JSON.parse(original);
  assert.ok(existsSync(state.appServerBin));
  const marker=join(state.stateDir,'upgrade-smoke.txt');
  writeFileSync(marker,'retained',{mode:0o600});
  const validate=()=>execFileSync(agy,['plugin','validate',dest,'--strict'],{stdio:'pipe'});
  validate();
  const call=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})+'\n';
  const msg=execFileSync(process.execPath,[join(dest,'plugin/global/cli.mjs'),'mcp','--config',config],{input:call,encoding:'utf8',timeout:20000});
  const tools=JSON.parse(msg.trim()).result.tools.map(tool=>tool.name);
  assert.ok(tools.includes('team_run') && tools.includes('team_explorer_wait'));
  assert.throws(()=>upgradeGlobal(home,'/nonexistent/agy'));
  validate();
  const backup=upgradeGlobal(home,agy);
  assert.ok(existsSync(join(backup,'plugin.json')));
  assert.deepEqual(readFileSync(config),original);
  assert.equal(readFileSync(marker,'utf8'),'retained');
  validate();
  const quarantine=uninstallGlobal(home);
  assert.ok(!existsSync(dest) && existsSync(join(quarantine,'private','config.json')));
  console.log('PASS fresh install, strict host validation, MCP discovery, rejected upgrade, state-preserving upgrade and uninstall');
} finally { rmSync(dir,{recursive:true,force:true}); }
