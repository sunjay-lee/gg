// 工作区来自宿主绑定，任务标识来自执行器。只把本任务的 work 子目录交给命令。
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
const storage = new AsyncLocalStorage();
const marker = 'gg task cache v1\n';
function directory(path, create) {
  if (create) {
    try { mkdirSync(path,{mode:0o700}); } catch(e) { if(e.code!=='EEXIST') throw e; }
  }
  const st=lstatSync(path);
  if (!st.isDirectory() || st.uid!==process.getuid() || (st.mode & 0o022) || realpathSync(path)!==path) throw Error('缓存目录身份异常');
  return path;
}
export function projectCache(root, create=true) {
  if(realpathSync(root)!==root) throw Error('工程目录已变化');
  const path=join(root,'.gg_team');
  let fresh=false;
  if(create) try {mkdirSync(path,{mode:0o700});fresh=true;} catch(e){if(e.code!=='EEXIST') throw e;}
  directory(path,false);
  const label=join(path,'.gg-owner');
  if(fresh){
    writeFileSync(label,marker,{flag:'wx',mode:0o600});
    writeFileSync(join(path,'.gitignore'),'*\n',{flag:'wx',mode:0o600});
  }
  const stamp=lstatSync(label);
  if(!stamp.isFile() || stamp.size!==Buffer.byteLength(marker) || readFileSync(label,'utf8')!==marker) throw Error('同名目录未登记为 gg 缓存');
  return path;
}
function pathFor({project,role,id},create){
  if(!/^[a-z][a-z0-9_-]{0,31}$/.test(role)||!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) throw Error('任务身份无效');
  const parent=directory(join(projectCache(project,create),role),create);
  return directory(join(parent,id),create);
}
export function removeTaskCache(job){
  try {
    const dir=pathFor(job,false);
    for(const name of ['work','draft']){
      const work=join(dir,name);
      try{
        if(lstatSync(work).isDirectory())rmSync(work,{recursive:true});
        else throw Error('缓存目录已变化');
      }catch(e){if(e.code!=='ENOENT')throw e;}
    }
    try{rmdirSync(dir);}catch(e){if(e.code!=='ENOTEMPTY')throw e;}
  } catch(e){if(e.code!=='ENOENT')throw e;}
}
export const withWorkspace=(job,run)=>storage.run(job,run);
export function taskScratch(root){
  const job=storage.getStore();
  if(!job||job.project!==root)return;
  try {
    return directory(join(pathFor(job,true),'work'),true);
  } catch {return;} // 只读工程仍能使用命令的临时 /tmp。
}

export function scratchMounts(root){
  const path=taskScratch(root);
  return path ? ['--bind',path,'/scratch','--setenv','GG_SCRATCH','/scratch'] : [];
}
