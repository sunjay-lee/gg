import {nativeCommands,hostCommand,commandWarning} from './host-command.mjs';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {join,dirname} from 'node:path';
import {mkdir,writeFile,readFile,rm,realpath,stat,lstat,open,utimes,rename,chmod} from 'node:fs/promises';
import {existsSync,createWriteStream} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import {setTimeout as sleep} from 'node:timers/promises';
import {once} from 'node:events';
import {allowedProjectPath,inspectProject,projectTools,bytesAt} from './explorer-project.mjs';
import {nodeMounts,spawnWorkspace} from './project-command.mjs';
import {reportActivity} from '../plugin/mcp/task-activity.mjs';

const exec=promisify(execFile);
const env={PATH:'/usr/bin:/bin',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
  GIT_NO_REPLACE_OBJECTS:'1',GIT_LITERAL_PATHSPECS:'1',GIT_OPTIONAL_LOCKS:'0'};
const gitFlags=['-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null'];
const string={type:'string'};
const offset={type:'integer',minimum:0};
function tool(name,description,properties,required){
  return {type:'function',name,description,parameters:{type:'object',properties,required,additionalProperties:false}};
}
// 只在当前工作副本和版本内解释失败。ID 为本次执行生成的日志 ID，不接受其他任务传来的凭证。
export function verificationFor(checks,version,commit){
  const current=checks.filter(c=>c.version===version&&c.commit===commit);
  const check=current.findLast(c=>c.status==='completed'&&c.verifies&&!c.warning&&!c.superseded);
  const unresolved=current.filter(c=>c.status!=='completed'&&!c.resolution);
  return {check,unresolved,passed:!!check&&!unresolved.length};
}
const common=[
  tool('resolve_check','Explain a failed probe or a replaced test after a later relevant success on this version. Use log IDs and explain equivalent coverage. Never dismiss an unresolved failure.',{failed:string,passed:string,reason:string},['failed','passed','reason']),
  ...projectTools.filter(t=>['list_directory','read_file','search_text'].includes(t.name)),
  tool('run_build_or_test',nativeCommands()?'Run Bash in the task source copy. Use $GG_BUILD for outputs and generators, $GG_SCRATCH for temp, $GG_PROJECT for host project dependencies. No direct writes to the user project. Use file tools to deliver changes. Set interactive true for stdin.':'Run offline sh in read-only /work. Use /build for persistent outputs and out-of-tree builds, /tmp for temporary files. Check exitCode. No .git. Node, npm and system tools available. For generators copy files to /build first. interactive=true starts a process with stdin; finish it before editing.',{command:string,interactive:{type:'boolean'},verifies:{type:'string',maxLength:512,description:'For an actual test/build state the acceptance criterion checked. Omit for discovery or setup. Verification pipelines use Bash pipefail. Only a successful check with this field can support verification.'}},['command']),
  tool('command_input','Send input to the current interactive command. Use eof to close stdin, stop to cancel, or omit text to check output.',{text:string,eof:{type:'boolean'},stop:{type:'boolean'}},[]),
  tool('read_log','Read a command log page by log ID (offset in bytes).',{log:string,offset},['log']),
  tool('read_diff','Read the cumulative diff in pages, starting at offset 0. Follow nextOffset until null.',{offset},[]),
];
export const reviewerTools=common;
// 作者可按需查阅工作树交接资料。正式审查始终只看到候选，外部资料不计入候选实测。
export const fixerTools=[...common.map(t=>!['read_file','list_directory','search_text'].includes(t.name)?t:{
  ...t,description:t.description+' Default: task copy. Use view=worktree for live reference material only.',
  parameters:{...t.parameters,properties:{...t.parameters.properties,view:{type:'string',enum:['work','worktree']}}}
}),
  tool('import_file','Import one generated UTF-8 file from $GG_BUILD into a project path. Test again after importing.',{source:string,path:string,executable:{type:'boolean'}},['source','path']),
  tool('delete_file','Delete a file in the task copy.',{path:string},['path']),
  tool('rename_file','Move a file to a new path in the task copy.',{path:string,to:string},['path','to']),
  tool('set_executable','Change the user execute bit.',{path:string,executable:{type:'boolean'}},['path','executable']),
  tool('edit_file','Replace exactly one unique oldText occurrence. Include context when ambiguous.',{path:string,oldText:string,newText:string,executable:{type:'boolean'}},['path','oldText','newText']),
  tool('create_file','Create a new text source or test file.',{path:string,content:string,executable:{type:'boolean'}},['path','content'])];

export function cacheRoot(state,root){
  return join(state,'engineering',createHash('sha256').update(root).digest('hex'));
}
export async function privateDir(dir){
  await mkdir(dir,{recursive:true,mode:0o700});
  const info=await stat(dir);
  if(await realpath(dir)!==dir || info.uid!==process.getuid() || (info.mode&0o022))throw Error('unsafe_cache');
}
const gitOptions=(root,signal)=>({cwd:root,signal,env,maxBuffer:64*1024*1024});
export async function gitText(root,args,signal){
  return (await exec('/usr/bin/git',[...gitFlags,...args],gitOptions(root,signal))).stdout;
}
export const diffArgs=(base,commit)=>['diff','--no-ext-diff','--no-textconv','--no-renames','--binary',base,commit,'--'];

// 只导出普通 Git 对象，绕开 checkout 过滤器、链接、用户索引和未提交文件。
async function exportTree(root,commit,src,signal,previous){
  const records=(await gitText(root,['ls-tree','-rz','--long',commit],signal)).split('\0');
  const paths=[],metadata=Object.create(null),batch=[],excluded=new Set();
  let size=0;
  async function flush(){
    if(!batch.length)return;
    const proc=spawn('/usr/bin/git',[...gitFlags,'cat-file','--batch'],{cwd:root,env,signal,stdio:['pipe','pipe','ignore']});
    const chunks=[];
    proc.stdout.on('data',chunk=>chunks.push(chunk));
    const done=once(proc,'close');
    proc.stdin.on('error',()=>{});
    proc.stdin.end(batch.map(entry=>entry.oid+'\n').join(''));
    if((await done)[0]!==0)throw Error('export_failed');
    const data=Buffer.concat(chunks);
    let pos=0;
    for(const {name,oid,length,mode} of batch){
      const end=data.indexOf(10,pos);
      if(data.toString('ascii',pos,end)!==oid+' blob '+length)throw Error('export_failed');
      const bytes=data.subarray(end+1,end+1+length);
      if(bytes.length!==length)throw Error('export_failed');
      pos=end+length+2;
      const path=join(src,name);
      await mkdir(dirname(path),{recursive:true});
      await writeFile(path,bytes,{mode,flag:'wx'});
      const old=previous[name];
      if(old?.oid===oid && old.mode===mode)await utimes(path,new Date(),new Date(old.time));
      metadata[name]={digest:createHash('sha256').update(bytes).digest('hex'),oid,mode,time:Math.floor((await stat(path)).mtimeMs)};
    }
    batch.length=0;size=0;
  }
  for(const entry of records){
    const m=/^(100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/.exec(entry);
    if(!m || !allowedProjectPath(m[4])){
      excluded.add(entry.slice(entry.indexOf('\t')+1));
      continue;
    }
    const length=Number(m[3]);
    if(length>64*1024*1024)throw Error('oversized_build_input');
    paths.push(m[4]);
    batch.push({name:m[4],oid:m[2],length,mode:m[1]==='100755'?0o700:0o600});
    size+=length;
    if(size>=8388608||batch.length>=512)await flush();
  }
  await flush();
  return {paths,metadata,excluded};
}

async function runCommand({root,src,build,logs,command,commit,signal,session,verifies}) {
  if(typeof command!=='string'||!command.trim()||command.includes('\0')||Buffer.byteLength(command)>8192)throw Error('invalid_command');
  const log=randomUUID();
  const file=createWriteStream(join(logs,log),{flags:'wx',mode:0o600});
  await once(file,'open');
  const started=performance.now();
  const argv=['--unshare-all','--die-with-parent','--new-session','--clearenv','--ro-bind','/usr','/usr',
    '--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--dev','/dev','--proc','/proc','--tmpfs','/tmp',...await nodeMounts(),
    ...(existsSync('/opt/ros')?['--ro-bind','/opt/ros','/opt/ros']:[]),
    '--ro-bind',src,'/work','--bind',build,'/build','--chdir','/work','--remount-ro','/',
    '--setenv','PATH','/venv/bin:/tools:/usr/bin:/bin','--setenv','HOME','/tmp','--setenv','TMPDIR','/tmp',
    '--setenv','PYTHONPYCACHEPREFIX','/build/.pycache','--setenv','GG_REVISION',commit,'--setenv','GG_BUILD','/build',
    '/usr/bin/prlimit','--nproc=512','--nofile=4096','--core=0','--',...(verifies?['/bin/bash','-o','pipefail']:['/bin/sh']),'-c',command];
  const child=nativeCommands()?hostCommand({root,cwd:src,build,command,signal,pipefail:!!verifies,interactive:!!session,extra:{GG_REVISION:commit}})
    :spawnWorkspace(root,argv,{env,signal},!!session);
  let tail='',bytes=0,last=0;
  if(session){
    session.child=child;
    session.state=()=>({status:'running',log,stdout:tail,elapsedMs:Math.round(performance.now()-started)});
    child.stdin.on('error',()=>{});
  }
  const closed=once(child,'close');
  file.on('error',()=>child.kill('SIGKILL'));
  for(const stream of [child.stdout,child.stderr]){
    const decoder=new StringDecoder();
    stream.on('data',chunk=>{
    if(Date.now()-last>=250){last=Date.now();reportActivity('编译或测试正在输出');}
    bytes+=chunk.length;
    if(bytes<=32*1024*1024 && !file.write(chunk)){
      stream.pause();file.once('drain',()=>stream.resume());
    }
    tail=(tail+decoder.write(chunk)).slice(-4096);
    });
  }
  try {
    const [exitCode,termination]=await closed;
    signal.throwIfAborted();
    if(file.errored)throw file.errored;
    return {command,commit,log,verifies,warning:commandWarning(tail,""),dependencies:child.dependencies,exitCode,termination,status:exitCode===0?'completed':'failed',
      stdout:tail,logTruncated:bytes>32*1024*1024,elapsedMs:Math.round(performance.now()-started)};
  } finally {file.end(); if(!file.closed)await once(file,'close');}
}

export async function openWorkspace({root,stateDir,jobId,commit,baseline,scope,reviewDiff,signal,direct,live}){
  const review=reviewDiff!==undefined;
  const dir=join(cacheRoot(stateDir,root),jobId);
  if(dir.startsWith(root+'/')||!/^[0-9a-f-]{36}$/.test(jobId))throw Error('unsafe_cache');
  await privateDir(dir);
  const work=review?join(dir,'review-'+randomUUID()):dir;
  const copy=join(work,'source'),src=live?root:copy,build=live?live.build:join(work,'build'),logs=join(dir,'logs');
  await privateDir(logs);
  const manifest=join(work,'manifest.json');
  let previous={};
  if(!review&&!direct&&!live){
    try {previous=JSON.parse(await readFile(manifest,'utf8'));} catch(e){if(e.code!=='ENOENT')throw e;}
    if(previous.baseline!==baseline||previous.commit!==commit){
      await rm(build,{recursive:true,force:true});previous={};
    }
  }
  if(!live){await rm(copy,{recursive:true,force:true});await privateDir(copy);}
  await privateDir(build);
  let listing;
  try {listing=live?{paths:[]}:direct?await direct.load(src):await exportTree(root,commit,src,signal,previous.files??{});}
  catch(error){
    if(!live)await rm(review?work:copy,{recursive:true,force:true});
    throw error;
  }
  const {paths,metadata,excluded}=listing;
  const edits=new Set(listing.restored),checks=[],logSources=new Map();
  let covered=0,version=edits.size?1:0,running;
  // 原生命令可写任务副本。快照中的源文件被命令改动后，不能再把检查归到旧 SHA。
  const stamps=new Map();
  async function stamp(path){
    const file=join(src,path);
    const st=await lstat(file,{bigint:true});
    if(!st.isFile()||st.nlink!==1n||await realpath(file)!==file)throw Error('unsafe_source');
    return [st.dev,st.ino,st.ctimeNs,st.size,st.mode].join('/');
  }
  // 时间戳或 inode 变化时才重新散列，允许构建工具按原内容重写普通文件。
  async function matches(path,value){
    const now=await stamp(path);
    if(now===value)return true;
    if(now.split('/').at(-1)!==value.split('/').at(-1))return false;
    const digest=createHash('sha256').update(await readFile(join(src,path))).digest('hex');
    if(metadata[path]?.digest!==digest||await stamp(path)!==now)return false;
    stamps.set(path,now);
    return true;
  }
  async function unchanged(){
    if(live)return live.unchanged();
    if(!nativeCommands())return true;
    for(const path of edits)if(!stamps.has(path)&&await lstat(join(src,path)).catch(e=>{if(e.code!=='ENOENT')throw e;}))return false;
    for(const [path,value] of stamps)if(!await matches(path,value).catch(()=>false))return false;
    return true;
  }
  if(nativeCommands())for(const path of paths)stamps.set(path,await stamp(path));
  // 命令的工作目录与用户工程分离。只说明执行起点，不能证明任意 Shell 的全部输入都来自该副本。
  function source(){
    if(live)return {view:'worktree',version,changedCount:edits.size,head:live.head};
    if(direct)return {view:edits.size?'draft':'original_copy',version,changedCount:edits.size};
    return {view:review?'candidate':edits.size?'draft':commit===baseline?'baseline':'candidate_copy',commit,version};
  }
  async function acceptedCheck(result){
    if(!await unchanged()){
      result.status='failed';
      result.error=live?'Tracked edits changed outside file tools. Inspect the live files before continuing.':'Source changed outside file tools. Repeat from the original task. Generate temporary outputs in $GG_BUILD.';
    }
    result.source=source();
    checks.push({...result,version});logSources.set(result.log,result.source);
    return result.status==='failed'?{...result,recovery:'After a relevant successful retry call resolve_check with both log IDs and the reason.'}:result;
  }
  async function stopRunning(){
    const pending=running;
    if(!pending)return;
    if(pending.child?.stopGroup)pending.child.stopGroup();else pending.child?.kill('SIGKILL');
    await pending.done;
    if(running===pending)running=undefined;
  }
  async function advance(args){
    if(!running)throw Error('no_active_command');
    const {child,done}=running;
    if(args.stop===true){if(child?.stopGroup)child.stopGroup();else child?.kill('SIGKILL');}
    else if(child?.stdin.writable){
      if(args.text!==undefined){
        if(typeof args.text!=='string'||Buffer.byteLength(args.text)>65536)throw Error('invalid_input');
        child.stdin.write(args.text);
      }
      if(args.eof===true)child.stdin.end();
    }
    const result=await Promise.race([done,sleep(500,undefined,{ref:false})]);
    if(running?.done!==done)throw Error('no_active_command');
    if(!result)return running.state?.()??{status:'running'};
    running=undefined;
    if(result.error)throw result.error;
    return acceptedCheck(result);
  }
  async function lookup(call,callSignal){
    callSignal.throwIfAborted();
    const args=JSON.parse(call.arguments);
    let name=call.name;
    const spec=(review?reviewerTools:fixerTools).find(t=>t.name===name);
    if(!spec||!args||typeof args!=='object'||Array.isArray(args)||
      Object.keys(args).some(k=>!Object.hasOwn(spec.parameters.properties,k)))throw Error('unsupported_tool');
    if(name==='read_diff'){
      const start=args.offset??0;
      if(!Number.isSafeInteger(start)||start<0)throw Error('invalid_offset');
      const diff=live?live.diff():review?reviewDiff:direct?await direct.diff(src,edits):await stagedDiff(root,src,commit,baseline,edits,metadata,callSignal);
      const text=diff.slice(start,start+12000);
      if(start<=covered)covered=Math.max(covered,start+text.length);
      return {text,nextOffset:start+text.length<diff.length?start+text.length:null};
    }
    if(name==='read_log'){
      const start=args.offset??0;
      if(!logSources.has(args.log)||!Number.isSafeInteger(start)||start<0)throw Error('invalid_log');
      const f=await open(join(logs,args.log),'r');
      try {
        const buf=Buffer.alloc(8193);
        const {bytesRead}=await f.read(buf,0,buf.length,start);
        // 多读一字节，下一页从完整字符的首字节开始。
        let end=Math.min(8192,bytesRead);
        while(end>8188 && (buf[end]&192)===128)end--;
        // 翻阅历史日志时保留执行当时的版本，避免把旧结果归给新草稿。
        return {source:logSources.get(args.log),text:buf.toString('utf8',0,end),nextOffset:end<bytesRead?start+end:null};
      }finally{await f.close();}
    }
    if(name==='command_input')return advance(args);
    if(running)throw Error('finish_command_with_command_input');
    if(name==='resolve_check'){
      const failed=checks.find(c=>c.log===args.failed&&c.version===version&&c.status==='failed');
      const passed=checks.find(c=>c.log===args.passed&&c.version===version&&c.status==='completed'&&c.verifies&&!c.warning&&!c.superseded);
      if(!failed||!passed||checks.indexOf(failed)>=checks.indexOf(passed)||failed.error||
        typeof args.reason!=='string'||!args.reason.trim()||args.reason.length>1000)throw Error('invalid_evidence');
      failed.resolution={passed:passed.log,reason:args.reason.trim()};
      return {resolved:failed.log};
    }
    if(name==='run_build_or_test'){
      if(args.verifies!==undefined&&(typeof args.verifies!=='string'||!args.verifies.trim()||args.verifies.length>512))throw Error('invalid_check');

      if(args.interactive===true){
        running={};
        running.done=runCommand({root,src,build,logs,command:args.command,verifies:args.verifies?.trim(),commit,signal:callSignal,session:running})
          .catch(error=>({error}));
        return advance({});
      }
      const check=await runCommand({root,src,build,logs,command:args.command,verifies:args.verifies?.trim(),commit,signal:callSignal});
      return acceptedCheck(check);
    }
    if(['read_file','list_directory','search_text'].includes(name)){
      const {view,...params}=args;
      const request={...call,arguments:JSON.stringify(params)};
      if(live)return inspectProject(root,request,callSignal);
      if(view==='worktree'&&!review){
        const result=await inspectProject(root,request,callSignal);
        return {...result,source:{view:'worktree',referenceOnly:true}};
      }
      if(view!==undefined&&view!=='work')throw Error('unsupported_view');
      return inspectProject(src,request,callSignal,{paths,truncated:false,limit:64*1024*1024});
    }
    if(live){
      const changed=await live.edit(name,args);
      for(const path of changed)edits.add(path);
      return {path:args.path,version:++version};
    }
    const path=args.path;
    if(!allowedProjectPath(path)||scope&&!scope.includes(path))throw Error('scope_expansion_denied');
    const fresh=p=>allowedProjectPath(p)&&(!scope||scope.includes(p))&&!paths.includes(p)&&
      ![...excluded].some(x=>x===p||x.startsWith(p+'/')||p.startsWith(x+'/'));
    if(name==='import_file'){
      const bytes=await bytesAt(build,args.source,64*1024*1024);
      if(!bytes)throw Error('invalid_generated_input');
      args.content=bytes.toString();
      name=paths.includes(path)?'overwrite':'create_file';
    }
    if(name==='create_file'?!fresh(path):!paths.includes(path))throw Error('invalid_path');
    const target=join(src,path);
    if(nativeCommands()){
      let ancestor=dirname(target);
      while(ancestor!==src && !existsSync(ancestor))ancestor=dirname(ancestor);
      if(await realpath(ancestor)!==ancestor || (paths.includes(path)&&!await matches(path,stamps.get(path))))throw Error('unsafe_source');
    }
    if(args.executable!==undefined && typeof args.executable!=='boolean')throw Error('invalid_mode');
    if(name==='delete_file'||name==='rename_file'){
      if(name==='rename_file'){
        if(!fresh(args.to))throw Error('invalid_destination');
        const dest=join(src,args.to);
        await mkdir(dirname(dest),{recursive:true});
        if(await realpath(dirname(dest))!==dirname(dest)||existsSync(dest))throw Error('invalid_destination');
        await rename(target,dest);
        paths.push(args.to);edits.add(args.to);
      }else await rm(target);
      paths.splice(paths.indexOf(path),1);
      edits.add(path);version++;
      return {path,version};
    }
    if(name==='set_executable'){
      if(typeof args.executable!=='boolean')throw Error('invalid_mode');
      await chmod(target,args.executable?0o700:0o600);
      edits.add(path);version++;
      return {path,version};
    }
    let text=args.content;
    if(name==='edit_file'){
      if(!paths.includes(path)||typeof args.oldText!=='string'||!args.oldText||typeof args.newText!=='string')throw Error('invalid_edit');
      const content=new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(await readFile(target));
      const at=content.indexOf(args.oldText);
      if(at<0||content.indexOf(args.oldText,at+1)!==-1)throw Error('context_not_unique');
      text=content.slice(0,at)+args.newText+content.slice(at+args.oldText.length);
    }
    if(typeof text!=='string'||!text.isWellFormed()||text.includes('\0'))throw Error('invalid_text');
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,text,{flag:name==='create_file'?'wx':'w',mode:0o600});
    if(args.executable!==undefined)await chmod(target,args.executable?0o700:0o600);
    if(name==='create_file')paths.push(path);
    edits.add(path);version++;
    return {path,version};
  }
  return {src,edits,checks,source,unchanged,busy:()=>!!running,freeze:id=>stagedDiff(root,src,commit,baseline,edits,metadata,signal,id),covered:()=>covered,version:()=>version,
    // 追加要求会重启生成。同一源码版本的老检查仍可追溯，但不能替新要求背书。
    async beginRequest(){
      await stopRunning();
      for(const check of checks)check.superseded=true;
    },
    async lookup(call,callSignal){
      try{
        const result=await lookup(call,callSignal);
        if(!live && nativeCommands() && result.version && result.path){
          const {path,to}=JSON.parse(call.arguments);
          for(const changed of [path,to].filter(Boolean)){
            if(!paths.includes(changed)){stamps.delete(changed);continue;}
            const value=await stamp(changed);
            const digest=createHash('sha256').update(await readFile(join(src,changed))).digest('hex');
            if(value!==await stamp(changed))throw Error('unsafe_source');
            metadata[changed]={...metadata[changed],digest};
            stamps.set(changed,value);
          }
        }
        return {...result,source:result.source??source()};
      }catch(e){
        callSignal.throwIfAborted();
        return {error:e.code??e.message.slice(0,120)};
      }
    },
    async persist(sha){
      for(const name of edits){
        const path=join(src,name);
        if(!paths.includes(name)){delete metadata[name];continue;}
        metadata[name]={oid:(await gitText(root,['hash-object','--no-filters',path],signal)).trim(),
          mode:(await stat(path)).mode&0o700,time:Math.floor((await stat(path)).mtimeMs)};
      }
      await writeFile(manifest,JSON.stringify({baseline,commit:sha,files:metadata}));
    },
    async close(){
      await stopRunning();
      // Git 已保存冻结版本。清除源码副本，保留时间戳清单和增量构建产物。
      if(!live)await rm(review?work:copy,{recursive:true,force:true});
    }
  };
}

// 仅把工具确实写过的文件放入私有索引，构建目录和用户索引均不参与。
async function stagedDiff(root,src,commit,baseline,edits,metadata,signal,id){
  const index=join(dirname(src),'index-'+randomUUID());
  const git=async args=>(await exec('/usr/bin/git',[...gitFlags,...args],{...gitOptions(root,signal),
    env:{...env,GIT_INDEX_FILE:index,GIT_AUTHOR_NAME:'gg',GIT_COMMITTER_NAME:'gg',
      GIT_AUTHOR_EMAIL:'gg@local.invalid',GIT_COMMITTER_EMAIL:'gg@local.invalid'}})).stdout;
  try {
    await git(['read-tree',commit]);
    for(const name of edits){
      if(!existsSync(join(src,name))){
        await git(['update-index','--force-remove','--',name]);continue;
      }
      const oid=(await git(['hash-object','-w','--no-filters',join(src,name)])).trim();
      const mode=(await stat(join(src,name))).mode&0o100?'100755':'100644';
      await git(['update-index','--add','--cacheinfo',mode,oid,name]);
    }
    const diff=await git(['diff','--cached','--no-ext-diff','--no-textconv','--no-renames','--binary',baseline,'--']);
    if(!id)return diff;
    if(!diff)throw Error('No changes');
    if(/^(GIT binary patch|Binary files .* differ)$/m.test(diff))throw Error('binary_diff');
    const tree=(await git(['write-tree'])).trim();
    const sha=(await git(['commit-tree',tree,'-p',baseline,'-m','gg candidate '+id])).trim();
    const changedFiles=(await git(['diff','--name-only','--no-renames','-z',baseline,sha,'--'])).split('\0').filter(Boolean);
    if(!changedFiles.every(allowedProjectPath))throw Error('scope_expansion_denied');
    await git(['update-ref','--no-deref','refs/gg/candidate-checkpoints/'+id,sha,'0'.repeat(sha.length)]);
    return {commit:sha,baseline,diff,changedFiles};
  }finally{await rm(index,{force:true});}
}
