// 只有宿主钩子签发、原生审批通过后的调用才能访问工作区外的数据。
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open,readFile,lstat,link,rename,unlink,writeFile,mkdtemp,rmdir } from 'node:fs/promises';
import { dirname,basename,join,isAbsolute,resolve } from 'node:path';
import { allowedProjectPath,bytesAt } from './explorer-project.mjs';
import { workspaceIssue } from './workspace-policy.mjs';
import { withWorkspaceLock } from './workspace-lock.mjs';
const digest = data => createHash('sha256').update(data).digest('hex');
const dataFile = path => allowedProjectPath(path) && /\.(?:csv|tsv|json|txt|md)$/i.test(path);
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const str={type:'string'};
export const externalTool={
  name:'team_external',description:'Request native permission for one external data file for an existing job. read: send exact data to the same job with team_continue. create/replace: export a completed direct job artifact. Stop on denial.',
  inputSchema:{type:'object',required:['job_id','turn','operation','path','reason'],additionalProperties:false,
    properties:{job_id:str,turn:{type:'integer',minimum:1},operation:{enum:['read','create','replace']},path:str,reason:str,source:str,proof:str,stamp:str}},
};
export function externalArgs(raw,stamped=false) {
  if (!raw || Object.keys(raw).some(k=>!['job_id','turn','operation','path','reason','source','toolSummary',...(stamped?['proof','stamp']:[])].includes(k))) throw Error('Invalid external file arguments');
  const {toolSummary,...args}=raw;
  if (args.operation === 'read' && args.source !== undefined) throw Error('读取无需 source；请移除该字段。');
  if (['create','replace'].includes(args.operation) && (typeof args.source !== 'string' || args.source.includes('/') || !dataFile(args.source))) throw Error('导出需要 source，填写本轮交付的工作区文件名。');
  if (!uuid.test(args.job_id) || !Number.isSafeInteger(args.turn) || args.turn<1 ||
      !['read','create','replace'].includes(args.operation) || typeof args.path!=='string' ||
      (/[()*?,\[\]{}]/.test(args.path)) || !isAbsolute(args.path) || resolve(args.path)!==args.path || !dataFile(args.path.slice(1)) ||
      typeof args.reason!=='string' || !args.reason.trim() || args.reason.length>240 || /[\p{C}]/u.test(args.reason+args.path) ||
      (stamped && (typeof args.stamp!=='string'||typeof args.proof!=='string'))) throw Error('需要普通数据文件的规范绝对路径、原任务及用途。');
  return args;
}
async function pinnedDirectory(path) {
  const flags=constants.O_DIRECTORY|constants.O_NOFOLLOW;
  let handle=await open('/',flags);
  try {
    for (const part of path.split('/').filter(Boolean)) {
      const child=await open('/proc/self/fd/'+handle.fd+'/'+part,flags);
      await handle.close();handle=child;
    }
    return handle;
  } catch(error) {await handle.close();throw error;}
}
const fingerprint=s=>[s.dev,s.ino,s.size,s.mtimeNs].map(String);
async function inspect({stateDir,root,conversationId},args,parent) {
  const dir=dirname(args.path);
  if (args.path.startsWith(root+'/') || workspaceIssue(dir,stateDir)) throw Error('目标须是工作区外、属于当前用户的普通数据目录。');
  const job=JSON.parse(await readFile(join(stateDir,args.job_id+'.json'),'utf8'));
  const scope=digest('agent-team/conversation/v1\0'+conversationId);
  if(job.id!==args.job_id || job.project!==root || job.conversationScope!==scope || job.retainedDialogue?.turns?.at(-1)?.sequence!==args.turn) throw Error('原任务或轮次已变化。');
  const stat=await parent.stat({bigint:true});
  const target='/proc/self/fd/'+parent.fd+'/'+basename(args.path);
  let existing;
  try {existing=await lstat(target,{bigint:true});}catch(error){if(error.code!=='ENOENT')throw error;}
  if (existing && (!existing.isFile() || existing.nlink!==1n || existing.uid!==BigInt(process.getuid()))) throw Error('拒绝链接或非本人普通文件。');
  if ((args.operation==='create')===!!existing) throw Error('目标状态与申请的新建或覆盖方式不符。');
  let sha=null;
  if(args.operation!=='read'){
    sha=job.artifacts?.find(a=>a.path===args.source)?.sha256;
    if(job.status!=='completed'||job.delivery!=='direct'||!sha) throw Error('只能导出原任务本轮实际生成的文件。');
  }
  const identity=existing && fingerprint(existing);
  return {target,identity,sha,proof:digest(JSON.stringify([String(stat.dev),String(stat.ino),identity,sha]))};
}
async function atTarget(scope,args,action) {
  const parent=await pinnedDirectory(dirname(args.path));
  try {return await action(await inspect(scope,args,parent),parent);}finally{await parent.close();}
}
export const prepareExternal=(scope,args)=>atTarget(scope,args,info=>info.proof);
export async function performExternal(scope,args){
  const perform=()=>atTarget(scope,args,async(info,parent)=>{
    if(info.proof!==args.proof)throw Error('等待授权期间目标或原任务已改变。');
    if(args.operation==='read'){
      const handle=await open(info.target,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try {
        const s=await handle.stat({bigint:true});
        if(!s.isFile()||s.nlink!==1n||JSON.stringify(fingerprint(s))!==JSON.stringify(info.identity)||s.size>48000n)throw Error('目标已改变或过大。');
        const buffer=Buffer.alloc(Number(s.size)+1);let count=0;
        while(count<buffer.length){const r=await handle.read(buffer,count,buffer.length-count,null);if(!r.bytesRead)break;count+=r.bytesRead;}
        const bytes=buffer.subarray(0,count),text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
        if(BigInt(count)!==s.size||text.includes('\0')||text.length>12000 || JSON.stringify(fingerprint(await handle.stat({bigint:true})))!==JSON.stringify(info.identity))throw Error('数据变化或超出完整回传上限，请将原件复制到工作区。');
        return {job_id:args.job_id,turn:args.turn,path:args.path,sha256:digest(bytes),text};
      } finally {await handle.close();}
    }
    const bytes=await bytesAt(scope.root,args.source);
    if(!bytes||digest(bytes)!==info.sha)throw Error('工作区产物与获准版本不同。');
    const prefix='/proc/self/fd/'+parent.fd+'/';
    const temporary=prefix+'.gg-export-'+randomUUID();
    await writeFile(temporary,bytes,{flag:'wx',mode:0o600});
    try {
      if(args.operation==='create')await link(temporary,info.target);
      else {
        const backup=await mkdtemp(prefix+'.gg-original-'),saved=join(backup,'original');
        try{
          await rename(info.target,saved);
          try{
            if(JSON.stringify(fingerprint(await lstat(saved,{bigint:true})))!==JSON.stringify(info.identity))throw Error('目标已改变。');
            await link(temporary,info.target);
          } catch(error) {
            try {await link(saved,info.target);}catch {throw Error('外部目标被其他进程更改，原件保存在 '+join(dirname(args.path),basename(backup),'original'));}
            await unlink(saved);throw error;
          }
          await unlink(saved);
        } finally {try{await rmdir(backup);}catch(error){if(error.code!=='ENOTEMPTY')throw error;}}
      }
      return {job_id:args.job_id,path:args.path,sha256:info.sha,operation:args.operation};
    } finally {await unlink(temporary);}
  });
  return args.operation==='read'?perform():withWorkspaceLock(dirname(args.path),perform);
}
