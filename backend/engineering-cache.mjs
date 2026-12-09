import {statSync,lstatSync,realpathSync,existsSync,rmSync,openSync,closeSync,unlinkSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {cacheRoot} from './engineering-workspace.mjs';
import {projectCache,removeTaskCache} from '../plugin/mcp/project-scratch.mjs';
import {roleIds} from '../plugin/mcp/roles.mjs';
const idPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function owned(dir){
  return existsSync(dir)&&lstatSync(dir).isDirectory()&&realpathSync(dir)===dir&&statSync(dir).uid===process.getuid();
}
export function removeEngineeringCache(state,job){
  if(!idPattern.test(job.id))return;
  const dir=join(cacheRoot(state,job.project),job.id);
  if(owned(dir))rmSync(dir,{recursive:true});
}
// 历史可以先于缓存被删除，按工程下的任务目录查找，复用派工锁。
export function clearProjectCache(state,root){
  const builds=cacheRoot(state,root),tasks=new Map();
  function collect(parent,leaf,role){
    if(!owned(parent))return;
    for(const id of readdirSync(parent)){
      if(!idPattern.test(id)||!owned(join(parent,id,leaf)))continue;
      if(!tasks.has(id))tasks.set(id,[]);
      if(role)tasks.get(id).push(role);
    }
  }
  collect(builds,'build');
  collect(builds,'logs');
  if(existsSync(join(root,'.gg_team'))){
    const scratch=projectCache(root,false);
    for(const role of roleIds){
      collect(join(scratch,role),'work',role);
      collect(join(scratch,role),'draft',role);
    }
  }
  let removed=0,skipped=0;
  for(const [id,roles] of tasks){
    const lock=join(state,id+'.lock');
    let fd;
    try{fd=openSync(lock,'wx',0o600);}
    catch(e){if(e.code!=='EEXIST')throw e;skipped++;continue;}
    try{
      for(const role of new Set(roles))removeTaskCache({project:root,role,id});
      const build=join(builds,id,'build');
      const logs=join(builds,id,'logs');
      if(owned(build))rmSync(build,{recursive:true});
      if(owned(logs))rmSync(logs,{recursive:true});
      removed++;
    }finally{closeSync(fd);unlinkSync(lock);}
  }
  return {removed,skipped};
}
