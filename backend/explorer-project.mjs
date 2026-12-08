// Git 只负责枚举工作树路径；读取使用逐级固定的目录描述符，避免链接跨出工程。
import { execFile } from 'node:child_process';
import { constants as fs } from 'node:fs';
import { open, mkdtemp, mkdir, writeFile, rm, opendir, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const maxFile = 2 * 1024 * 1024;
export function allowedProjectPath(path) {
  return typeof path === 'string' && path.length <= 4096 && !/[\\\p{Cc}]/u.test(path)
    && path.split('/').every(part => part && !part.startsWith('.') && !['node_modules','vendor','__pycache__','venv'].includes(part))
    && !/secret|credential|token|password|api[_-]?key|(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\.)|\.pem$|\.key$/i.test(path);
}
export async function bytesAt(root,path) {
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
    if (!info.isFile() || info.nlink !== 1 || info.size > maxFile) return null;
    const data = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < data.length) {
      const {bytesRead} = await handle.read(data,count,data.length-count,null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count > info.size || data.subarray(0,count).includes(0)) return null;
    const bytes = data.subarray(0,count);
    new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    return bytes;
  } finally { await handle.close(); }
}
async function textAt(root,path) {
  const bytes = await bytesAt(root,path);
  return bytes && bytes.toString('utf8').split(/\r?\n/);
}

// 核验进程只看到专家本次选中的输入，不继承中继票据、用户 HOME 或宿主网络。
export async function verifyPython(args, paths, readInput, signal) {
  const {files, code} = args;
  if (!Array.isArray(files) || files.length > 32 || Buffer.byteLength(JSON.stringify(files)) > 8192 || new Set(files).size !== files.length ||
      !files.every(file => paths.includes(file)) || typeof code !== 'string' ||
      !code.length || Buffer.byteLength(code) > 16384 || code.includes('\0')) {
    return {error:'Select up to 32 distinct project text files and supply Python code up to 16 KiB.'};
  }
  const workspace = await mkdtemp(join(tmpdir(),'gg-verify-'));
  const inputs = [];
  try {
    let total = 0;
    for (const file of files) {
      signal?.throwIfAborted();
      const bytes = await readInput(file);
      if (!bytes || (total += bytes.length) > 8 * 1024 * 1024) return {error:'Input unavailable or exceeds 8 MiB.'};
      const dest = join(workspace,file);
      await mkdir(dirname(dest),{recursive:true});
      await writeFile(dest,bytes,{flag:'wx',mode:0o400});
      inputs.push({path:file,sha256:createHash('sha256').update(bytes).digest('hex')});
    }
    const started = performance.now();
    const argv = ['--die-with-parent','--unshare-all','--new-session','--clearenv',
      '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--ro-bind',workspace,'/work','--chdir','/work','--remount-ro','/',
      '/usr/bin/prlimit','--cpu=15','--as=536870912','--nproc=16','--nofile=64','--core=0','--',
      '/usr/bin/python3','-IB','-c',code];
    let status = 'completed', exitCode = 0, stdout, stderr, outputLimitExceeded = false;
    try {
      ({stdout,stderr} = await runFile('/usr/bin/bwrap',argv,{signal,timeout:20000,killSignal:'SIGKILL',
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
  tool('project_command','Run offline sh, Node, Python or Git diff on read-only project text. /work is worktree or HEAD; /base holds the same selected paths from HEAD, /index from Git staging (stage 0). Use git diff --no-index /base /work (exit 1 means differences), $GG_REVISION for commit. /tmp is writable. Select files for large projects. For missing dependencies or outside access report action, reason and impact to the supervisor.',{command:string,files:{type:'array',items:string},view:{enum:['worktree','head'],type:'string'}},['command']),
  tool('verify_python','Run Python 3 without external network access. Selected project text files keep their relative paths in a read-only working directory. Project dependencies, other runtimes and browsers may be unavailable. Print evidence to stdout and inspect the exit status.',{files:{type:'array',items:string},code:string},['files','code']),
  tool('list_directory','List children of a project directory. Start at ".". Use returned offset for another page.',{path:string,offset:integer}),
  tool('search_text','Find literal text in project files under an optional directory. Results have paths and line numbers. Continue with nextFile.',{query:string,path:string,offset:integer},['query']),
  tool('read_file','Read numbered lines of a project text file, starting at line 1 by default. Continue with nextLine. For a clipped line, pass that line and its nextColumn (zero based).',{path:string,column:integer,line:{type:'integer',minimum:1}},['path']),
];
export async function projectPaths(root,signal) {
  if (process.env.GG_CURRENT_WORKSPACE !== '1' || (await import('./workspace-policy.mjs')).workspaceKind(root)==='git_root') {
    const {stdout} = await runFile('/usr/bin/git',['--no-optional-locks','-c','core.fsmonitor=false','ls-files','--cached','--others','--exclude-standard','-z'],
      {cwd:root,signal,maxBuffer:32*1024*1024,env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});
    return {truncated:false, paths:[...new Set(stdout.split('\0').filter(allowedProjectPath))].sort()};
  }
  const paths=[];
  let visited=0, truncated=false;
  async function walk(handle,prefix,depth) {
    const dir = await opendir('/proc/self/fd/'+handle.fd);
    for await (const entry of dir) {
      signal?.throwIfAborted();
      if (++visited>10000) {truncated=true;break;}
      const path=prefix+entry.name;
      if(!allowedProjectPath(path)) continue;
      if(entry.isFile()) paths.push(path);
      if(entry.isDirectory()) {
        if(depth>=16){truncated=true;continue;}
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
export async function inspectProject(root,call,signal) {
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
    const {paths,truncated} = await projectPaths(root,signal);
    if (call.name === 'verify_python') return await verifyPython(args,paths,file => bytesAt(root,file),signal);
    if (call.name === 'read_file') {
      if (process.env.GG_CURRENT_WORKSPACE==='1' && await hasLink(root,path))
        return {error:'workspace_symlink_rejected: request the real data file through the supervisor if external access is needed.'};
      if (!paths.includes(path)) throw Error();
      const lines = await textAt(root,path);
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
      const lines=await textAt(root,scoped[i]).catch(()=>null);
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
