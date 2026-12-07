// Linux 原子交换仅替换包目录，旧版保留在同一文件系统，私有配置和凭据不复制。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { globalLayout, configFingerprint } from './install-global.mjs';
import { inventory, receiptName, rejectSymlinks } from './project-install-layout.mjs';
import { stageGlobal } from './stage-global.mjs';

export function upgradeGlobal(home, agy) {
  const {dest, privateDir, parent} = globalLayout(home);
  rejectSymlinks(dest); rejectSymlinks(privateDir);
  const lock = join(parent,'.agent-team-upgrading');
  fs.mkdirSync(lock,{mode:0o700});
  let backup, exchanged = false;
  try {
    const receipt = JSON.parse(fs.readFileSync(join(dest,receiptName),'utf8'));
    const config = join(privateDir,'config.json');
    assert.equal(receipt.version,1);
    assert.equal(receipt.dest,dest);
    assert.equal(receipt.privateDir,privateDir);
    function originalMatches() {
      assert.deepEqual(inventory(dest),receipt.files);
      assert.equal(configFingerprint(config),receipt.config);
    }
    originalMatches();
    const settings = JSON.parse(fs.readFileSync(config,'utf8'));
    backup = fs.mkdtempSync(join(resolve(parent,'..'),'.agent-team-previous-'));
    const stage = join(backup,'package');
    stageGlobal(stage,config,dest,undefined,settings);
    const files = inventory(stage);
    fs.writeFileSync(join(stage,receiptName),JSON.stringify({...receipt,files},null,2)+'\n',{flag:'wx',mode:0o600});
    const validate = dir => execFileSync(agy,['plugin','validate',dir,'--strict'],{stdio:'pipe'});
    const swap = () => execFileSync('python3',['-c',[
      'import ctypes, os, sys',
      'lib=ctypes.CDLL(None,use_errno=True)',
      'if lib.renameat2(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),2):',
      '    raise OSError(ctypes.get_errno(), "renameat2 exchange failed")',
    ].join('\n'),stage,dest]);
    validate(stage);
    originalMatches();
    swap();
    exchanged = true;
    try { validate(dest); assert.deepEqual(inventory(dest),files); }
    catch (err) { swap(); exchanged=false; throw err; }
    return stage;
  } finally {
    if (backup && !exchanged) fs.rmSync(backup,{recursive:true,force:true});
    fs.rmdirSync(lock);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [homeFlag,home,agyFlag,agy,...rest] = process.argv.slice(2);
    if (homeFlag!=='--home' || !home || agyFlag!=='--agy' || !agy || rest.length) throw Error('Usage: --home HOME --agy AGY');
    console.log('Previous package:',upgradeGlobal(home,agy));
  } catch (error) { console.error(error.message); process.exitCode=1; }
}
