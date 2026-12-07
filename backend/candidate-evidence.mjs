// 由可信本地 CLI 启动检查。版本来自独立检出的 HEAD，检查结果来自进程退出状态。
import { execFile, spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { preflightMaintenance } from './maintenance-preflight.mjs';

const exec = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
Object.assign(env, {GIT_NO_REPLACE_OBJECTS:'1', GIT_OPTIONAL_LOCKS:'0', GIT_TERMINAL_PROMPT:'0'});
async function git(cwd,...args) {
  const { stdout } = await exec('git',['-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args],{cwd,env});
  return stdout.trim();
}
async function common(cwd) {
  return realpath(await git(cwd,'rev-parse','--path-format=absolute','--git-common-dir'));
}
function hasTable(db,name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
export function evidenceFor(db,task,sha) {
  const local=hasTable(db,'candidate_checks') ? db.prepare('SELECT detail FROM candidate_checks WHERE task=? AND sha=? ORDER BY rowid').all(task,sha).map(r=>JSON.parse(r.detail)) : [];
  if (!hasTable(db,'fixer_verifications')) return local;
  const checks=db.prepare(`SELECT seq, json_extract(receipt,'$.status') AS status,
    json_extract(receipt,'$.exitCode') AS exitCode, json_extract(review,'$.verdict') AS verdict
    FROM fixer_verifications WHERE task=? AND sha=? ORDER BY seq`).all(task,sha);
  return local.concat(checks.map(check=>({executor:'candidate verifier',...check})));
}
export async function approvalEvidence(db,project,task,preview) {
  const review = hasTable(db,'fixer_reviews') ? db.prepare('SELECT verdict,current FROM fixer_reviews WHERE task=? AND commit_oid=?').get(task,preview.commit) : null;
  let preflight;
  try {
    await preflightMaintenance({project, expectedCommonGitDir:await common(project),
      expectedWorktreeGitDir:await realpath(await git(project,'rev-parse','--absolute-git-dir')),
      expectedBranchRef:await git(project,'symbolic-ref','HEAD'), expectedOld:preview.baseline,targetCommit:preview.commit});
    preflight='ready';
  } catch (error) { preflight='blocked: '+String(error.message).split('\n')[0]; }
  const checks=evidenceFor(db,task,preview.commit);
  return {commit:preview.commit,review:review??'unrecorded',checks:checks.length?checks:'not_run',preflight};
}
export async function recordCheck(db,{project,task,sha,worktree,label,skip,command}) {
  if (!label?.trim() || label.length>256 || command.length>64 || command.some(s=>s.length>2048) ||
      (skip !== undefined && (!skip.trim() || skip.length>1024)) || Boolean(skip)===Boolean(command.length))
    throw Error('Provide a check label and either a command or a skip reason');
  if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND project=? AND checkpoint_commit=? AND approval='pending'").get(task,project,sha))
    throw Error('Expected pending candidate and exact SHA');
  const info={label,executor:'local CLI',time:new Date().toISOString()};
  if (skip) Object.assign(info,{status:'skipped',reason:skip});
  else {
    const cwd=await realpath(worktree);
    async function verify() {
      if (cwd===project || await realpath(await git(cwd,'rev-parse','--show-toplevel'))!==cwd ||
          await common(project)!==await common(cwd) || await git(cwd,'rev-parse','--symbolic-full-name','HEAD')!=='HEAD' ||
          await git(cwd,'rev-parse','HEAD')!==sha || await git(cwd,'status','--porcelain','--untracked-files=all'))
        throw Error('Check requires a clean detached worktree of this repository at the candidate SHA');
    }
    await verify();
    // 检查程序可主动输出一行 GG_EVIDENCE 加测量值；普通日志只显示在本地终端。
    let summary='',tail='';
    const result=await new Promise((resolve,reject)=>{
      const child=spawn(command[0],command.slice(1),{cwd,env,stdio:['ignore','pipe','inherit']});
      child.stdout.setEncoding('utf8');
      child.stdout.on('data',chunk=>{
        process.stdout.write(chunk);
        const lines=(tail+chunk).split('\n');
        tail=lines.pop().slice(-4096);
        for(const line of lines) if(line.startsWith('GG_EVIDENCE ')) summary=line.slice(12,1036).trim();
      });
      child.once('error',reject);
      child.once('close',(code,signal)=>resolve({code,signal}));
    });
    await verify();
    Object.assign(info,{status:result.code===0?'passed':'failed',command,...result,summary:summary||('exit '+(result.code??result.signal)),worktree:cwd});
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND project=? AND checkpoint_commit=? AND approval='pending'").get(task,project,sha))
      throw Error('Candidate changed or already decided');
    db.exec('CREATE TABLE IF NOT EXISTS candidate_checks(task TEXT NOT NULL, sha TEXT NOT NULL, detail TEXT NOT NULL)');
    db.prepare('INSERT INTO candidate_checks VALUES (?,?,?)').run(task,sha,JSON.stringify(info));
    db.exec('COMMIT');
  } catch(error) { db.exec('ROLLBACK'); throw error; }
  return info;
}
