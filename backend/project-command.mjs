// 版本由执行器选定。命令只能看到本次导出的工程文件，不能读取宿主 Git 配置和授权信息。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { allowedProjectPath, bytesAt, projectPaths } from './explorer-project.mjs';
import { workspaceKind } from './workspace-policy.mjs';

const run = promisify(execFile);
const env = { PATH:'/usr/bin:/bin', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
  GIT_OPTIONAL_LOCKS:'0', GIT_NO_REPLACE_OBJECTS:'1', GIT_LITERAL_PATHSPECS:'1' };
async function git(root,args,signal,limit=8*1024*1024) {
  return (await run('/usr/bin/git',['-c','core.fsmonitor=false',...args],{
    cwd:root,env,encoding:'buffer',signal,timeout:10000,maxBuffer:limit})).stdout;
}
export async function nodeMounts(){
  const mounts=['--ro-bind',process.execPath,'/tools/node'];
  // 仅映射 Node 安装自带的 npm，不继承用户 PATH、npmrc 或用户级插件。
  const npm=join(dirname(dirname(process.execPath)),'lib/node_modules/npm');
  if(await realpath(npm).catch(()=>null)===npm){
    mounts.push('--ro-bind',npm,'/runtime/npm','--symlink','/runtime/npm/bin/npm-cli.js','/tools/npm');
  }
  return mounts;
}
export async function projectCommand(root,args,{commit,signal}={}) {
  if(!args||typeof args!=='object')return {error:'Command request must be an object.'};
  const {command,files,view='worktree'}=args;
  if(typeof command!=='string'||!command.trim()||Buffer.byteLength(command)>8192||command.includes('\0')||
    !['worktree','head'].includes(view)||files!==undefined&&(!Array.isArray(files)||files.length>512||!files.every(allowedProjectPath)))
    return {error:'Supply a shell command and optional list of relative project text files.'};
  const dir=await mkdtemp(join(tmpdir(),'gg-command-'));
  try {
    const versioned=workspaceKind(root)==='git_root';
    if(commit && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))throw Error('Invalid candidate');
    if(!versioned&&(commit||view==='head'))throw Error('Open the Git root to inspect a revision.');
    let revision=commit,tree=new Map(),index=new Map();
    if(versioned){
      if(!revision) {
        const head=await git(root,['rev-parse','--verify','--quiet','HEAD^{commit}'],signal).catch(e=>{if(e.code!==1)throw e;return '';});
        revision=head.toString().trim();
      }
      if(revision){
        const entries=(await git(root,['ls-tree','-rz',revision],signal)).toString().split('\0');
        for(const entry of entries){
          const match=/^(100644|100755) blob ([0-9a-f]+)\t(.*)$/u.exec(entry);
          if(match&&allowedProjectPath(match[3]))tree.set(match[3],{oid:match[2],mode:match[1]});
        }
      }
    }
    if(versioned&&!commit&&view==='worktree'){
      for(const line of (await git(root,['ls-files','--stage','-z'],signal)).toString().split('\0')){
        const m=/^(100644|100755) ([0-9a-f]+) 0\t(.*)$/u.exec(line);
        if(m&&allowedProjectPath(m[3]))index.set(m[3],{oid:m[2],mode:m[1]});
      }
    }
    const pinned=Boolean(commit)||view==='head';
    if(pinned&&!revision)throw Error('No committed version available.');
    const work=join(dir,'work'), base=join(dir,'base');
    const staged=join(dir,'index');
    await mkdir(work);await mkdir(base);await mkdir(staged);
    const listing=pinned?{paths:[],truncated:false}:await projectPaths(root,signal);
    const names=files??[...new Set([...tree.keys(),...index.keys(),...listing.paths])];
    if(names.length>512||!files&&listing.truncated)throw Error('Select the source and test files needed for this check.');
    const current=new Set(listing.paths),inputs=[];
    let total=0;
    async function put(directory,name,bytes,mode) {
      if((total+=bytes.length)>32*1024*1024)throw Error('Select fewer files (32 MiB total).');
      await mkdir(dirname(join(directory,name)),{recursive:true});
      await writeFile(join(directory,name),bytes,{flag:'wx',mode:mode==='100755'?0o700:0o600});
    }
    for(const name of new Set(names)){
      signal?.throwIfAborted();
      let blob, headBlob, stagedBlob;
      if(tree.has(name)){
        blob=await git(root,['cat-file','blob',tree.get(name).oid],signal,2*1024*1024);
        if(blob.includes(0)) {if(files)throw Error('Unsupported binary input');continue;}
        headBlob=blob;
        await put(pinned?work:base,name,blob,tree.get(name).mode);
      }
      if(!pinned){
        if(index.has(name)){
          const item=index.get(name);
          const data=item.oid===tree.get(name)?.oid?blob:await git(root,['cat-file','blob',item.oid],signal,2*1024*1024);
          if(data&&!data.includes(0)){
            await put(staged,name,data,item.mode);
            stagedBlob=data;
          }
        }
        blob=current.has(name)?await bytesAt(root,name).catch(e=>{if(['ENOENT','ELOOP','ENOTDIR'].includes(e.code))return null;throw e;}):null;
        if(blob)await put(work,name,blob,index.get(name)?.mode);
      }
      const input=blob??stagedBlob??headBlob;
      if(!input&&files)throw Error('Selected input unavailable');
      if(input)inputs.push({path:name,...(!blob?{view:stagedBlob?'index':'head'}:{}),sha256:createHash('sha256').update(input).digest('hex')});
    }
    const argv=['--die-with-parent','--unshare-all','--new-session','--clearenv','--ro-bind','/usr','/usr',
      '--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--dev','/dev','--proc','/proc','--tmpfs','/tmp',...await nodeMounts(),
      '--ro-bind',work,'/work','--ro-bind',pinned?work:base,'/base','--ro-bind',pinned?work:staged,'/index','--chdir','/work','--remount-ro','/',
      '--setenv','PATH','/tools:/usr/bin:/bin','--setenv','HOME','/tmp','--setenv','TMPDIR','/tmp',
      '--setenv','PYTHONDONTWRITEBYTECODE','1','--setenv','GG_REVISION',revision||'',
      '/usr/bin/prlimit','--cpu=60','--nproc=64','--nofile=256','--core=0','--fsize=67108864','--','/bin/sh','-c',command];
    const started=performance.now();
    let exitCode=0,stdout='',stderr='',status='completed';
    try {({stdout,stderr}=await run('/usr/bin/bwrap',argv,{env,signal,timeout:90000,killSignal:'SIGKILL',maxBuffer:32768}));}
    catch(e){signal?.throwIfAborted();status='failed';exitCode=Number.isInteger(e.code)?e.code:null;stdout=e.stdout||'';stderr=e.stderr||String(e.code||e.signal);}
    return {tool:'project_command',view:commit?'candidate':view,revision:revision||null,command,status,exitCode,elapsedMs:Math.round(performance.now()-started),
      inputs:inputs.slice(0,64),inputCount:inputs.length,stdout:stdout.slice(0,8192),stderr:stderr.slice(0,4096),...(status==='failed'?{followup:'Report the command, missing prerequisite or failure, and impact. For host-only actions ask the supervisor and continue this task with the resulting evidence.'}:{})};
  }catch(e){signal?.throwIfAborted();return {error:e.message.startsWith('Command failed')?'Revision or runtime unavailable; select supported text inputs.':e.message.slice(0,200)};}
  finally{await rm(dir,{recursive:true,force:true});}
}

// 复核第二次推理仍受订阅入口的 64 KiB 输入上限约束；完整回执保留在任务记录中。
export function promptWithCheck(prompt,receipt){
  const summary={view:receipt.view,revision:receipt.revision,status:receipt.status,exitCode:receipt.exitCode,
    command:receipt.command?.slice(0,1024),stdout:receipt.stdout?.slice(0,2048),stderr:receipt.stderr?.slice(0,1024),error:receipt.error};
  const suffix='\nActual candidate execution: '+JSON.stringify(summary)+'\nGive the final review using this evidence.';
  if(Buffer.byteLength(prompt+suffix)<=65536)return prompt+suffix;
  const budget=65536-Buffer.byteLength(suffix)-128;
  const data=Buffer.from(prompt);
  let end=Math.floor(budget/2), start=data.length-end;
  // 截断点避开 UTF-8 续字节；两段只向内收缩，保留回执的字节预算。
  while((data[end]&0xc0)===0x80)end--;
  while((data[start]&0xc0)===0x80)start++;
  return data.subarray(0,end).toString()+'\n[… review input abbreviated …]\n'+data.subarray(start).toString()+suffix;
}
