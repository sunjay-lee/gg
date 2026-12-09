import {nativeCommands} from './host-command.mjs';
// Git 只负责枚举工作树路径；读取使用逐级固定的目录描述符，避免链接跨出工程。
import { execFile } from 'node:child_process';
import { constants as fs } from 'node:fs';
import { open, mkdtemp, mkdir, writeFile, rm, opendir, lstat, realpath, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const maxFile = 2 * 1024 * 1024;
import {allowedProjectPath} from '../plugin/mcp/roles.mjs';
export {allowedProjectPath};
export async function bytesAt(root,path,limit=maxFile,binary=false) {
  if (!allowedProjectPath(path)) throw Error('Invalid project path');
  const parts = path.split('/');
  const directory = fs.O_DIRECTORY | fs.O_NOFOLLOW;
  let handle = await open(root, directory);
  try {
    for (const [i, part] of parts.entries()) {
      const flags = i === parts.length - 1 ? fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK : directory;
      const next = await open('/proc/self/fd/' + handle.fd + '/' + part, flags);
      await handle.close(); handle = next;
    }
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) return null;
    const data = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < data.length) {
      const {bytesRead} = await handle.read(data,count,data.length-count,null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== info.size) return null;
    if(binary)return data.subarray(0,count);
    if(data.subarray(0,count).includes(0))return null;
    const bytes = data.subarray(0,count);
    new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    return bytes;
  } finally { await handle.close(); }
}
async function textAt(root,path,limit) {
  const bytes = await bytesAt(root,path,limit);
  return bytes && bytes.toString('utf8').split(/\r?\n/);
}

// 记录选中的核验输入。原生模式下命令拥有当前用户权限。
export async function verifyPython(args, paths, readInput, signal,root) {
  const {files, code} = args;
  if (!Array.isArray(files) || new Set(files).size !== files.length ||
      !files.every(file => paths.includes(file)) || typeof code !== 'string' ||
      !code.length || Buffer.byteLength(code) > 16384 || code.includes('\0')) {
    return {error:'Select distinct project text files and supply Python code up to 16 KiB.'};
  }
  const workspace = await mkdtemp(join(tmpdir(),'gg-verify-'));
  const inputs = [];
  try {

    for (const file of files) {
      signal?.throwIfAborted();
      const bytes = await readInput(file);
      if (!bytes) return {error:'Input unavailable.'};
      const dest = join(workspace,file);
      await mkdir(dirname(dest),{recursive:true});
      await writeFile(dest,bytes,{flag:'wx',mode:0o400});
      inputs.push({path:file,sha256:createHash('sha256').update(bytes).digest('hex')});
    }
    const started = performance.now();
    const argv = ['--die-with-parent','--unshare-all','--new-session','--clearenv',
      '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--dev','/dev','--proc','/proc','--tmpfs','/tmp','--ro-bind',workspace,'/work','--chdir','/work','--remount-ro','/',
      '/usr/bin/prlimit','--nproc=512','--nofile=4096','--core=0','--',
      '/usr/bin/python3','-IB','-c',code];
    let status = 'completed', exitCode = 0, stdout, stderr, outputLimitExceeded = false;
    try {
      if(root&&nativeCommands()){
        const {streamCommand}=await import('./project-command.mjs');
        const result=await streamCommand(null,null,null,null,{root,cwd:workspace,build:workspace,signal,
          command:"python3 -c '"+code.replaceAll("'","'\\''")+"'"});
        signal?.throwIfAborted();
        ({stdout,stderr,exitCode,outputTruncated:outputLimitExceeded}=result);
        if(exitCode!==0)status='failed';
      }else ({stdout,stderr} = await runFile('/usr/bin/bwrap',argv,{signal,killSignal:'SIGKILL',
        maxBuffer:16384,env:{PATH:'/usr/bin:/bin'}}));
    } catch (error) {
      signal?.throwIfAborted();
      outputLimitExceeded = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      status = 'failed'; exitCode = Number.isInteger(error.code) ? error.code : null;
      stdout = error.stdout || ''; stderr = error.stderr || String(error.code || error.signal || 'execution failed');
    }
    return {tool:'verify_python',status,exitCode,inputs,code,stdout:stdout.slice(0,16384),
      stderr:stderr.slice(0,16384), ...(outputLimitExceeded ? {outputLimitExceeded:true} : {}),elapsedMs:Math.round(performance.now()-started)};
  } finally {
    await rm(workspace,{recursive:true,force:true});
  }
}
const string = {type:'string'}, integer = {type:'integer',minimum:0};
function tool(name,description,properties,required=[]) {
  return {type:'function',name,description,parameters:{type:'object',properties,required,additionalProperties:false}};
}
export const projectTools = [
  tool('project_command',nativeCommands()?'Run a local shell check on a copy of the selected files. Read-only role. Use $GG_PROJECT for the host root, $GG_BASE and $GG_INDEX for Git comparisons, $GG_SCRATCH for temporary files. Do not change project files or access unrelated data.':'Run offline sh, Node, Python or Git diff on read-only project text. /work is worktree or HEAD; /base holds the same selected paths from HEAD, /index from Git staging (stage 0). Use git diff --no-index /base /work (exit 1 means differences), $GG_REVISION for commit. /tmp is writable. Use $GG_SCRATCH when set for fixtures and intermediate results retained across this task. Select files for large projects. For missing dependencies or outside access report action, reason and impact to the supervisor.',{command:string,files:{type:'array',items:string},view:{enum:['worktree','head'],type:'string'}},['command']),
  tool('verify_python',nativeCommands()?'Run local Python 3 on selected file copies. Report actual checks and output.':'Run Python 3 without external network access. Selected project text files keep their relative paths in a read-only working directory. Project dependencies, other runtimes and browsers may be unavailable. Print evidence to stdout and inspect the exit status.',{files:{type:'array',items:string},code:string},['files','code']),
  tool('list_directory','List children of a project directory. Start at ".". Use returned offset for another page.',{path:string,offset:integer}),
  tool('search_text','Find literal text in project files under an optional directory. Results have paths and line numbers. Continue with nextFile.',{query:string,path:string,offset:integer},['query']),
  tool('read_file','Read numbered lines of a project text file, starting at line 1 by default. Continue with nextLine. For a clipped line, pass that line and its nextColumn (zero based).',{path:string,column:integer,line:{type:'integer',minimum:1}},['path']),
];
export async function projectPaths(root,signal,plain=false) {
  if (!plain && (process.env.GG_CURRENT_WORKSPACE !== '1' || (await import('./workspace-policy.mjs')).workspaceKind(root)==='git_root')) {
    const {stdout} = await runFile('/usr/bin/git',['--no-optional-locks','-c','core.fsmonitor=false','ls-files','--cached','--others','--exclude-standard','-z'],
      {cwd:root,signal,maxBuffer:32*1024*1024,env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});
    return {truncated:false, paths:[...new Set(stdout.split('\0').filter(allowedProjectPath))].sort()};
  }
  const paths=[];
  let truncated=false;
  async function walk(handle,prefix,depth) {
    const dir = await opendir('/proc/self/fd/'+handle.fd);
    for await (const entry of dir) {
      signal?.throwIfAborted();

      const path=prefix+entry.name;
      if(!allowedProjectPath(path)) continue;
      if(entry.isFile()) paths.push(path);
      if(entry.isDirectory()) {
        if(depth>=128){truncated=true;continue;}
        const child=await open('/proc/self/fd/'+handle.fd+'/'+entry.name,fs.O_DIRECTORY|fs.O_NOFOLLOW);
        try { await walk(child,path+'/',depth+1); } finally {await child.close();}
      }
    }
  }
  const handle=await open(root,fs.O_DIRECTORY|fs.O_NOFOLLOW);
  try {await walk(handle,'',1);} finally {await handle.close();}
  return {paths:paths.sort(),truncated};
}
// 未枚举的路径只查询链接本身，不跟随到工作区之外。
async function hasLink(root,path) {
  let handle=await open(root,fs.O_DIRECTORY|fs.O_NOFOLLOW);
  try {
    const parts=path.split('/');
    for(const [i,name] of parts.entries()){
      const entry='/proc/self/fd/'+handle.fd+'/'+name;
      if((await lstat(entry)).isSymbolicLink())return true;
      if(i<parts.length-1){
        const next=await open(entry,fs.O_DIRECTORY|fs.O_NOFOLLOW);
        await handle.close();handle=next;
      }
    }
    return false;
  } finally {await handle.close();}
}
export async function inspectProject(root,call,signal,listing) {
  const spec = projectTools.find(t => t.name === call.name);
  if (!spec) throw Error('Unknown Explorer tool');
  try {
    const args = JSON.parse(call.arguments);
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k=>!Object.hasOwn(spec.parameters.properties,k)))
      throw Error();
    const path = args.path ?? '.';
    if (path !== '.' && !allowedProjectPath(path)) throw Error();
    const offset = args.offset ?? 0, line = args.line ?? 1;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(line) || line < 1) throw Error();
    if(call.name==='project_command')return (await import('./project-command.mjs')).projectCommand(root,args,{signal});
    const {paths,truncated} = listing ?? await projectPaths(root,signal);
    if (call.name === 'verify_python') return await verifyPython(args,paths,file => bytesAt(root,file),signal,root);
    if (call.name === 'read_file') {
      if (!listing && await hasLink(root,path).catch(()=>false)) {
        // 只接受指向同一工程已有普通文件的相对链接，最终仍用固定目录句柄读。
        const dest=relative(root,await realpath(join(root,path)).catch(()=>root));
        if(!allowedProjectPath(dest)||!paths.includes(dest)||isAbsolute(await readlink(join(root,path)).catch(()=>'/')))
          return {error:'workspace_symlink_rejected: request the real data file through the supervisor if external access is needed.'};
        return inspectProject(root,{name:'read_file',arguments:JSON.stringify({...args,path:dest})},signal,{paths,truncated});
      }
      if (!paths.includes(path)) throw Error();
      const lines = listing?.verifiedBytes ? listing.verifiedBytes.toString('utf8').split(/\r?\n/) : await textAt(root,path,listing?.limit);
      if (!lines) throw Error();
      const column = args.column ?? 0;
      if (!Number.isSafeInteger(column) || column < 0) throw Error();
      const clipped = [];
      const page = lines.slice(line-1, column ? line : line+39).map((s,i) => {
        if (s.length > column+800) clipped.push({line:line+i,nextColumn:column+800});
        return [line+i,s.slice(column,column+800)];
      });
      return {path,lines:page,clipped,nextLine:line+page.length<=lines.length?line+page.length:null};
    }
    const prefix = path === '.' ? '' : path+'/';
    const scoped = paths.filter(p=>p.startsWith(prefix));
    if (call.name === 'list_directory') {
      const entries=[...new Set(scoped.map(p=>p.slice(prefix.length).replace(/\/.*/,'/')))];
      return {...(truncated?{truncated:true}:{}),entries:entries.slice(offset,offset+80),nextOffset:offset+80<entries.length?offset+80:null};
    }
    if (typeof args.query!=='string' || !args.query.length || args.query.length>512) throw Error();
    const matches=[];
    let i=offset;
    for (; i<Math.min(offset+64,scoped.length); i++) {
      signal?.throwIfAborted();
      const lines=await textAt(root,scoped[i],listing?.limit).catch(()=>null);
      if (!lines) continue;
      const hits=[];
      for (let n=0;n<lines.length && hits.length<4;n++) {
        const at=lines[n].indexOf(args.query);
        if (at>=0) hits.push([n+1,lines[n].slice(Math.max(0,at-100),at+300)]);
      }
      if (hits.length) matches.push({path:scoped[i],hits});
      if (matches.length>=12) { i++; break; }
    }
    return {...(truncated?{truncated:true}:{}),matches,nextFile:i<scoped.length?i:null};
  } catch (error) {
    if (signal?.aborted) throw error;
    return {error:'Unavailable path, unsupported text file, or invalid arguments. List the parent directory or narrow the search.'};
  }
}
