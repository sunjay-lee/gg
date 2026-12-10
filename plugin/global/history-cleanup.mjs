import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { removeEngineeringCache } from '../../backend/engineering-cache.mjs';
import { removeTaskCache } from '../mcp/project-scratch.mjs';
import { homedir,tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const terminal = new Set(['completed','failed','cancelled']);
const scopeOf = id => createHash('sha256').update('agent-team/conversation/v1\0').update(id).digest('hex');
function readJob(directory,name) {
  const fd = openSync(join(directory,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > 8*1024*1024) throw Error('记录无法核实');
    const job = JSON.parse(readFileSync(fd,'utf8'));
    if (job.id+'.json' !== name || typeof job.project !== 'string') throw Error('记录身份不完整');
    return {job,bytes:st.size};
  } finally {closeSync(fd);}
}
export function scopedHistoryJob(directory,id,root,owner){
  if(!uuid.test(id)||!uuid.test(owner))throw Error('无效任务');
  const {job}=readJob(directory,id+'.json');
  if(job.project!==root||job.conversationScope!==scopeOf(owner))throw Error('任务归属不符');
  return job;
}
function pending(directory,job) {
  const file = join(directory,'fixer-candidates.sqlite');
  if (!existsSync(file)) return Boolean(job.candidate);
  const db = new DatabaseSync(file,{readOnly:true});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fixer_reviews'").get()) return Boolean(job.candidate);
    return Boolean(db.prepare("SELECT 1 FROM fixer_reviews r JOIN tasks t ON t.id=r.task WHERE r.job=? AND t.project=? AND t.approval='pending' AND r.current=1").get(job.id,job.project));
  } finally {db.close();}
}
function jobFiles(directory) {
  return readdirSync(directory).filter(n=>n.endsWith('.json') && uuid.test(n.slice(0,-5)));
}
function desktopIndex(desktopDirectory) {
  let complete=true;
  // 桌面会话文件可证明存在。缺失没有删除语义，CLI 也可能使用独立的数据目录。
  const present = new Set();
  try {
    for (const entry of readdirSync(desktopDirectory,{withFileTypes:true})) {
      const id=entry.name.slice(0,-3);
      if (entry.isFile() && entry.name.endsWith('.db') && uuid.test(id)) present.add(scopeOf(id));
    }
  } catch {complete=false;}
  // 桌面还保留摘要索引。有些可重新打开的对话只有摘要，没有本地正文库。
  const summaries=join(dirname(desktopDirectory),'conversation_summaries.db');
  let catalog;
  try {
    if (lstatSync(summaries).isFile()) {
      catalog=new DatabaseSync(summaries,{readOnly:true});
      for (const {conversation_id:id} of catalog.prepare('SELECT conversation_id FROM conversation_summaries').iterate()) {
        if (typeof id==='string' && uuid.test(id)) present.add(scopeOf(id));
      }
    }
    else complete=false;
  } catch {complete=false;} finally {catalog?.close();}
  return {present,complete};
}
export function globalHistoryScan(directory,desktopDirectory) {
  const {present}=desktopIndex(desktopDirectory);
  let retained=0,unknown=0;
  for (const name of jobFiles(directory)) {
    try {
      if (present.has(readJob(directory,name).job.conversationScope)) {retained++;continue;}
    } catch {}
    unknown++;
  }
  return {retained,unknown,confirmedDeleted:0};
}

function existingLocalProject(path){
  try{return realpathSync(path)===path && lstatSync(path).isDirectory() && [homedir(),tmpdir()].some(base=>path.startsWith(base+'/'));}
  catch{return false;}
}
function missingLocalProject(path){
  if(normalize(path)!==path || ![homedir(),tmpdir()].some(base=>path.startsWith(base+'/')))return false;
  try {lstatSync(path);return false;} catch(e){if(e.code!=='ENOENT')return false;}
  // 路径中的符号链接、无权限的父目录和离线卷不能作为工程已移除的依据。
  let parent=dirname(path);
  while(parent!=='/'){
    try{return lstatSync(parent).isDirectory() && realpathSync(parent)===parent;}
    catch(e){if(e.code!=='ENOENT')return false;}
    parent=dirname(parent);
  }
  return false;
}
function candidate(directory,job){
  if(!pending(directory,job))return null;
  const db=new DatabaseSync(join(directory,'fixer-candidates.sqlite'),{readOnly:true});
  try{
    const row=db.prepare("SELECT t.id,t.checkpoint_commit AS sha FROM fixer_reviews r JOIN tasks t ON t.id=r.task WHERE r.job=? AND t.project=? AND r.current=1 AND t.status='completed' AND t.approval='pending' AND r.commit_oid=t.checkpoint_commit").get(job.id,job.project);
    if(!row || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.sha))throw Error('候选身份未核实');
    return row;
  }finally{db.close();}
}
function rejectCandidate(directory,job,row){
  const db=new DatabaseSync(join(directory,'fixer-candidates.sqlite'));
  try{
    if(db.prepare("UPDATE tasks SET approval='rejected', updated_at=? WHERE id=? AND project=? AND checkpoint_commit=? AND approval='pending' AND status='completed' AND EXISTS(SELECT 1 FROM fixer_reviews WHERE task=tasks.id AND job=? AND current=1 AND commit_oid=?)")
      .run(new Date().toISOString(),row.id,job.project,row.sha,job.id,row.sha).changes!==1) throw Error('候选已变更');
  }finally{db.close();}
}
export function createHistoryCleanup(directory) {
  const plans=new Map();
  function preview({root,conversationId}, {desktop,includeCandidates=false,includeUnmatched=false}={}){
    if(!uuid.test(conversationId))throw Error('无有效对话');
    const scope=scopeOf(conversationId), rows=[], index=desktop && desktopIndex(desktop);
    let skipped=0,retained=0,unknown=0,candidates=0;
    for(const name of jobFiles(directory)){
      try{
        const {job}=readJob(directory,name);
        if(index){
          if(job.conversationScope===scope || index.present.has(job.conversationScope)){retained++;continue;}
          if(!index.complete || !/^[a-f0-9]{64}$/.test(job.conversationScope) || !(missingLocalProject(job.project) || includeUnmatched && existingLocalProject(job.project))){unknown++;continue;}
        }else if(job.project!==root || job.conversationScope!==scope)continue;
        if(!terminal.has(job.status)||!job.updatedAt||existsSync(join(directory,job.id+'.lock'))){skipped++;continue;}
        if(!includeCandidates && pending(directory,job)){skipped++;continue;}
        const checkpoint=includeCandidates?candidate(directory,job):null;
        rows.push({id:job.id,project:job.project,scope:job.conversationScope,updatedAt:job.updatedAt,turn:job.retainedDialogue?.turns?.at(-1)?.sequence,checkpoint});
        if(checkpoint)candidates++;
      }catch{skipped++;}
    }
    for(const [key,plan] of plans)if(plan.expires<Date.now() || plan.scope===scope && plan.desktop===desktop)plans.delete(key);
    if(plans.size>=128)throw Error('预览过多');
    const token=randomUUID();
    if(rows.length)plans.set(token,{rows,scope,root,desktop,includeUnmatched,expires:Date.now()+300000});
    return {count:rows.length,skipped,...(includeCandidates?{candidates}:{}),...(index?{retained,unknown,indexReady:index.complete}:{}),...(rows.length?{token}:{})};
  }
  return {preview,confirm({root,conversationId},token,onRemoved,{desktop,cache=false}={}){
    const plan=plans.get(token);
    if(!plan || plan.expires<Date.now() || plan.scope!==scopeOf(conversationId) || plan.root!==root || plan.desktop!==desktop)throw Error('请重新预览');
    plans.delete(token);
    const index=desktop && desktopIndex(desktop);
    let removed=0,skipped=0;
    for(const row of plan.rows){
      const lock=join(directory,row.id+'.lock');
      let owned=false;
      try{
        closeSync(openSync(lock,'wx',0o600));owned=true;
        const file=row.id+'.json',{job}=readJob(directory,file);
        if(!terminal.has(job.status)||job.project!==row.project||job.conversationScope!==row.scope||job.updatedAt!==row.updatedAt||
           job.retainedDialogue?.turns?.at(-1)?.sequence!==row.turn || index && (!index.complete||index.present.has(row.scope)||!(missingLocalProject(job.project)||plan.includeUnmatched && existingLocalProject(job.project))))throw Error('记录已变化');
        const checkpoint=candidate(directory,job);
        if(checkpoint?.id!==row.checkpoint?.id||checkpoint?.sha!==row.checkpoint?.sha)throw Error('候选已变化');
        const parent=join(directory,'explorer-threads');
        if(existsSync(parent) && (realpathSync(parent)!==parent||!lstatSync(parent).isDirectory()))throw Error('线程目录异常');
        if(checkpoint)rejectCandidate(directory,job,checkpoint);
        if(cache && (job.engineering||job.engineeringReview))removeEngineeringCache(directory,job);
        if(cache && !missingLocalProject(job.project))removeTaskCache(job);
        if(existsSync(parent))rmSync(join(parent,row.id),{recursive:true,force:true});
        rmSync(join(directory,row.id+'.checks'),{recursive:true,force:true});
        unlinkSync(join(directory,file));removed++;onRemoved?.(row.id);
      }catch{skipped++;}
      finally{if(owned)unlinkSync(lock);}
    }
    return {removed,skipped};
  }};
}
