// 原地任务只记录文件工具触及的路径。Shell 在本机运行，不承诺捕获其副作用。
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,dirname,basename,resolve} from 'node:path';
import {constants} from 'node:fs';
import {open,readFile,writeFile,rename,unlink,link,mkdir,realpath,mkdtemp} from 'node:fs/promises';
import {taskScratch} from '../plugin/mcp/project-scratch.mjs';
import {allowedProjectPath,bytesAt} from './explorer-project.mjs';
import {openWorkspace,fixerTools,privateDir,verificationFor,gitText} from './engineering-workspace.mjs';
import {workspaceKind} from './workspace-policy.mjs';
import {withWorkspaceLock} from './workspace-lock.mjs';
const exec=promisify(execFile);
const hash=data=>createHash('sha256').update(data).digest('hex');
const same=(a,b)=>a?.sha256===b?.sha256&&a?.mode===b?.mode;
const describe=f=>f?{sha256:hash(f.data),mode:f.mode}:null;
const tools=fixerTools.map(t=>{
  const description={
    run_build_or_test:'Bash in the real project. Reuse its build environment. $GG_BUILD for outputs. Use file tools for tracked changes. interactive=true for stdin.',
    read_diff:'List file-tool changes this turn. Use git diff for the working tree, which may include unrelated changes.',
    rename_file:'Move a project file to a new path.',delete_file:'Delete a project file.'
  }[t.name]??t.description.split(' Default: task copy.')[0];
  return {...t,description};
});
async function current(root,path){
  if(!allowedProjectPath(path))throw Error('invalid_path');
  const file=join(root,path);
  try{
    if(await realpath(file)!==file)throw Error('unsafe_source');
    const fd=await open(file,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK);
    try{
      const s=await fd.stat();
      if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid())throw Error('unsafe_source');
      return {mode:s.mode&0o777,data:await fd.readFile()};
    }finally{await fd.close();}
  }catch(e){if(e.code==='ENOENT')return null;throw e;}
}
// 逐层打开父目录，写入前复查目标。新建用 link 防止覆盖并发创建的文件。
async function put(root,path,before,next){
  const flags=constants.O_DIRECTORY|constants.O_NOFOLLOW;
  let fd=await open(root,flags);
  try{
    for(const part of path.split('/').slice(0,-1)){
      const sub='/proc/self/fd/'+fd.fd+'/'+part;
      if(next)await mkdir(sub,{mode:0o755}).catch(e=>{if(e.code!=='EEXIST')throw e;});
      const child=await open(sub,flags);
      await fd.close();fd=child;
    }
    const dir='/proc/self/fd/'+fd.fd,target=join(dir,basename(path)),tmp=join(dir,'.gg-'+randomUUID());
    const check=async()=>{
      if(await realpath(dir)!==dirname(join(root,path))||!same(before,describe(await current(root,path))))throw Error('direct_changed');
    };
    if(!next){await check();await unlink(target);return;}
    const out=await open(tmp,'wx',0o600);
    try{
      try{await out.writeFile(next.data);await out.chmod(next.mode);}finally{await out.close();}
      await check();
      if(before)await rename(tmp,target);else await link(tmp,target);
    }finally{await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
  }finally{await fd.close();}
}
// 已暂存内容也可复用原仓库对象。逐字节身份不一致时（含换行转换）才另存原件。
async function saveOriginal(root,dir,path,file,git,signal){
  if(!file)return null;
  const before=describe(file);
  if(git){
    const line=await gitText(root,['ls-files','--stage','-z','--',path],signal);
    const oid=/^100[0-7]{3} ([a-f0-9]{40}|[a-f0-9]{64}) 0\t/.exec(line)?.[1];
    if(oid&&createHash(oid.length===40?'sha1':'sha256').update('blob '+file.data.length+'\0').update(file.data).digest('hex')===oid)
      return {...before,oid,size:file.data.length};
  }
  await writeFile(join(dir,hash(path)+'.orig'),file.data,{flag:'wx',mode:0o600});
  return before;
}
async function journal(root,backup,build,replaceFiles,signal,job){
  let dir;
  const git=workspaceKind(root)!=='plain_dir';
  const head=git?(await gitText(root,['rev-parse','--verify','--quiet','HEAD'],signal)
    .catch(e=>{if(e.code!==1)throw e;return '';})).trim()||null:null;
  const rows=new Map();
  async function change(path,file,next,rollback=false){
    const old=rows.get(path);
    if(old&&!same(old.after,describe(file)))throw Error('direct_changed');
    if(file&&!old&&replaceFiles&&!replaceFiles.includes(path))throw Error('scope_expansion_denied');
    if(!dir){
      await privateDir(backup);
      dir=await mkdtemp(join(backup,'live-'));
      job.liveBackup=dir.slice(root.length+1);
    }
    const before=old?old.before:await saveOriginal(root,dir,path,file,git,signal);
    const row={root,head,path,before,after:describe(next)};
    const record=join(dir,hash(path)+'.json');
    await writeFile(record+'.tmp',JSON.stringify(row),{mode:0o600,flag:'wx'});
    // 首次写入前保存原件。连续编辑时，失败操作不能覆盖上一次成功的恢复点。
    if(!old)await rename(record+'.tmp',record);
    try{
      if(!rollback)signal.throwIfAborted();
      await put(root,path,describe(file),next);
    }catch(error){
      if(old)await unlink(record+'.tmp');
      throw error;
    }
    if(old)await rename(record+'.tmp',record);
    rows.set(path,row);
  }
  return {head,build,rows,
    diff:()=>[...rows.values()].filter(r=>!same(r.before,r.after)).map(r=>(!r.after?'deleted':!r.before?'created':'edited')+' '+r.path).join('\n'),
    async unchanged(){
      for(const r of rows.values())if(!same(r.after,describe(await current(root,r.path))))return false;
      return true;
    },
    async edit(name,args){
      const {path,executable}=args;
      const file=await current(root,path);
      if(name==='create_file'?file:!file&&name!=='import_file')throw Error('invalid_path');
      if(executable!==undefined&&typeof executable!=='boolean')throw Error('invalid_mode');
      if(name==='rename_file'||name==='delete_file'){
        if(name==='rename_file'){
          if(await current(root,args.to))throw Error('invalid_destination');
          if(!rows.has(path)&&replaceFiles&&!replaceFiles.includes(path))throw Error('scope_expansion_denied');
          const prior=rows.get(path);
          if(prior&&!same(prior.after,describe(file)))throw Error('direct_changed');
          await change(args.to,null,file);
          try{await change(path,file,null);}
          catch(error){
            // 源文件在复制后发生变化或任务取消。仅撤销仍与本次写入一致的副本。
            // 源文件已被删除但记录落盘失败时，保留唯一剩余的目标文件。
            if(await current(root,path))await change(args.to,file,null,true);
            throw error;
          }
        }else await change(path,file,null);
        return name==='rename_file'?[path,args.to]:[path];
      }
      let text=args.content,mode=file?.mode??0o644;
      const decode=data=>new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(data);
      if(name==='edit_file'){
        const content=decode(file.data),{oldText,newText}=args;
        if(typeof oldText!=='string'||!oldText||typeof newText!=='string')throw Error('invalid_edit');
        const start=content.indexOf(oldText);
        if(start<0||content.lastIndexOf(oldText)!==start)throw Error('context_not_unique');
        text=content.slice(0,start)+newText+content.slice(start+oldText.length);
      }else if(name==='import_file'){
        const bytes=await bytesAt(build,args.source,64*1024*1024);
        if(!bytes)throw Error('invalid_generated_input');
        text=decode(bytes);
      }else if(name==='set_executable'){
        if(typeof executable!=='boolean')throw Error('invalid_mode');
      }else if(name!=='create_file')throw Error('unsupported_tool');
      if(executable!==undefined)mode=executable?mode|0o100:mode&~0o100;
      if(name!=='set_executable'&&(typeof text!=='string'||!text.isWellFormed()||text.includes('\0')))throw Error('invalid_text');
      await change(path,file,{mode,data:name==='set_executable'?file.data:Buffer.from(text)});
      return [path];
    }};
}
export async function restoreFile(root,dir,path){
  if(!allowedProjectPath(path)||await realpath(root)!==root||await realpath(dir)!==dir||
    !dir.startsWith(join(root,'.gg_team')+'/'))throw Error('invalid_path');
  return withWorkspaceLock(root,async()=>{
    const row=JSON.parse(await readFile(join(dir,hash(path)+'.json'),'utf8'));
    if(row.root!==root||row.path!==path||!Object.hasOwn(row,'after')||!Object.hasOwn(row,'before'))throw Error('invalid_record');
    const {before,after}=row;
    if(!same(after,describe(await current(root,path))))throw Error('direct_changed');
    if(same(before,after))return;
    let original=null;
    if(before){
      if(before.oid&&(!Number.isSafeInteger(before.size)||before.size<0))throw Error('invalid_record');
      if(before.oid&&!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(before.oid))throw Error('invalid_record');
      const data=before.oid?(await exec('/usr/bin/git',['--no-replace-objects','cat-file','blob',before.oid],
        {cwd:root,encoding:'buffer',maxBuffer:before.size+1})).stdout:
        await readFile(join(dir,hash(path)+'.orig'));
      if(hash(data)!==before.sha256||!Number.isInteger(before.mode)||before.mode<0||before.mode>0o777)throw Error('invalid_record');
      original={data,mode:before.mode};
    }
    await put(root,path,after,original);
  });
}
if(import.meta.main){
  const [dir,path]=process.argv.slice(2);
  if(!dir||!path)throw Error('Expected backup directory and project-relative file');
  await restoreFile(process.cwd(),resolve(dir),path);
}

export async function runInPlace(options){
  const {root,stateDir,job,signal,registration,controller,onThread,onProgress,onPreview,
    instructions,turn,replaceFiles,files,verifyFiles}=options;
  const scratch=taskScratch(root);
  if(!scratch||job.holdDraft||job.draftRetained||process.env.GG_HOST_COMMANDS!=='1')throw Error('unsafe_cache');
  const backup=join(dirname(scratch),'backup');
  const live=await journal(root,backup,join(scratch,'build'),replaceFiles,signal,job);
  const workspace=await openWorkspace({root,stateDir,jobId:job.id,commit:'worktree',signal,live});
  const model=job.requestedModel;
  try{
    const generated=await instructions.generate(async (goal,update)=>{
      await workspace.beginRequest();
      delete job.accessRequest;
      return turn({
      job,controller,registration,model,effort:job.requestedEffort,onThread,onProgress,onPreview,
      directory:join(stateDir,'explorer-threads',job.id),threadId:job.engineeringThread,
      tools,lookup:workspace.lookup,signal:AbortSignal.any([signal,update]),
      instructions:'You are '+(job.role==='designer'?'Designer implementing UI and interaction':'Fixer')+'. Work directly in the real project. Preserve existing edits and staging. Use file tools for source changes so the user can restore them. Shell runs here too, outside file tracking. Reuse existing builds, test after the last change and report actual checks and gaps. Do not stage, commit or reset unless requested.',
      goal:JSON.stringify({goal,workspaceRoot:root,source:workspace.source(),files,replaceFiles,verifyFiles})});
    });
    signal.throwIfAborted();
    const {check,passed,unresolved}=verificationFor(workspace.checks,workspace.version(),'worktree');
    const verified=passed&&!workspace.busy()&&!job.accessRequest&&await workspace.unchanged();
    const changed=[...live.rows.values()].filter(r=>!same(r.before,r.after));
    const paths=changed.map(r=>r.path);
    const artifacts=verified?changed.filter(r=>r.after).map(r=>({path:r.path,sha256:r.after.sha256,executable:!!(r.after.mode&0o100)})):undefined;
    // 命令和输出已按凭证存储。正文单独传递，避免长命令占满回复预算。
    const deliveryEvidence={state:'in_place',paths,verified,source:workspace.source(),check:verified?check.log:undefined,
      unresolved:unresolved.map(c=>c.log)};
    return {status:'completed',registrationId:registration,reportedModel:model,deliveryEvidence,artifacts,
      resolutionRequired:!verified,answer:generated.result};
  }finally{await workspace.close();}
}
