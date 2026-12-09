import {get} from 'node:https';
import {lookup} from 'node:dns/promises';
import {BlockList} from 'node:net';
import {readdir,realpath} from 'node:fs/promises';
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
  name:'team_external',description:'One native approval per job/turn and resource. https_get: exact public HTTPS URL in path. usb_inventory: path /sys/bus/usb/devices, read-only IDs and tty names. External data files: read: send exact data to the same job with team_continue. create/replace: export a completed direct job artifact. Stop on denial.',
  inputSchema:{type:'object',required:['job_id','turn','operation','path','reason'],additionalProperties:false,
    properties:{job_id:str,turn:{type:'integer',minimum:1},operation:{enum:['read','create','replace','https_get','usb_inventory']},path:str,reason:str,source:str,proof:str,stamp:str}},
};
export function externalArgs(raw,stamped=false) {
  if (!raw || Object.keys(raw).some(k=>!['job_id','turn','operation','path','reason','source','toolSummary',...(stamped?['proof','stamp']:[])].includes(k))) throw Error('Invalid external file arguments');
  const {toolSummary,...args}=raw;
  if (['read','https_get','usb_inventory'].includes(args.operation) && args.source !== undefined) throw Error('读取无需 source；请移除该字段。');
  if (['create','replace'].includes(args.operation) && (typeof args.source !== 'string' || args.source.includes('/') || !dataFile(args.source))) throw Error('导出需要 source，填写本轮交付的工作区文件名。');
  if (!uuid.test(args.job_id) || !Number.isSafeInteger(args.turn) || args.turn<1 ||
      !externalTool.inputSchema.properties.operation.enum.includes(args.operation) || typeof args.path!=='string' ||
      !validTarget(args.operation,args.path) ||
      typeof args.reason!=='string' || !args.reason.trim() || args.reason.length>240 || /[\p{C}]/u.test(args.reason+args.path) ||
      (stamped && (typeof args.stamp!=='string'||typeof args.proof!=='string'))) throw Error('需要普通数据文件的规范绝对路径、原任务及用途。');
  return args;
}
function validTarget(operation,path){
  if(operation==='usb_inventory')return path==='/sys/bus/usb/devices';
  if(operation==='https_get'){
    const u=new URL(path);
    return u.protocol==='https:' && u.href===path && !u.port && !u.username && !u.password &&
      !u.hash && !u.search && path.length<=2048 && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname);
  }
  return !/[()*?,\[\]{}]/.test(path) && isAbsolute(path) && resolve(path)===path && dataFile(path.slice(1));
}
// 审批前不解析域名。只连接审批后解析并核验的单个公网地址，不跟随重定向、不带登录态。
async function publicText(path){
  const url=new URL(path);
  const blocked=new BlockList();
  for(const range of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
    '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
    '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']){
    const [ip,bits]=range.split('/');blocked.addSubnet(ip,Number(bits));
  }
  const {address}=await lookup(url.hostname,{family:4});
  if(blocked.check(address))throw Error('仅支持公网 HTTPS 文本。');
  const res=await new Promise((ok,fail)=>get(url,{agent:false,signal:AbortSignal.timeout(30000),
    family:4,lookup:(_host,_opts,done)=>done(null,address,4)},ok).on('error',fail));
  try{
    if(res.statusCode!==200||! /^(text\/|application\/(json|xml|javascript))/i.test(res.headers['content-type']??''))throw Error('未取得可用文本，禁止自动跳转。');
    const chunks=[];let size=0;
    for await(const chunk of res){if((size+=chunk.length)>48000)throw Error('响应超出文本限制。');chunks.push(chunk);}
    return new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks));
  }finally{res.destroy();}
}
async function usbInventory(path){
  const devices=[];
  for(const name of await readdir(path)){
    if(!/^\d+-[\d.]+$/.test(name))continue;
    const node=join(path,name);
    const read=key=>readFile(join(node,key),'utf8').then(s=>s.trim()).catch(()=>'');
    const [vendor,product,bus,device]=await Promise.all(['idVendor','idProduct','busnum','devnum'].map(read));
    if(vendor&&product)devices.push({name,bus,device,vendor,product});
  }
  const tty=[];
  for(const name of await readdir('/sys/class/tty')){
    const device=await realpath(join('/sys/class/tty',name,'device')).catch(()=>'');
    if(device.includes('/usb'))tty.push({name,device});
  }
  return JSON.stringify({devices,tty});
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
async function resourceProof({stateDir,root,conversationId},args){
  const job=JSON.parse(await readFile(join(stateDir,args.job_id+'.json'),'utf8'));
  if(job.project!==root||job.id!==args.job_id||job.conversationScope!==digest('agent-team/conversation/v1\0'+conversationId)||
    job.retainedDialogue?.turns?.at(-1)?.sequence!==args.turn||job.status!=='completed')throw Error('任务身份或状态已改变。');
  return digest(JSON.stringify([job.id,args.turn,args.operation,args.path,job.updatedAt]));
}
const resource=args=>['https_get','usb_inventory'].includes(args.operation);
export const prepareExternal=(scope,args)=>resource(args)?resourceProof(scope,args):atTarget(scope,args,info=>info.proof);
export async function performExternal(scope,args){
  if(resource(args)){
    if(!validTarget(args.operation,args.path)||await resourceProof(scope,args)!==args.proof)throw Error('授权目标或任务已变化。');
    const text=await (args.operation==='https_get'?publicText:usbInventory)(args.path);
    return {job_id:args.job_id,turn:args.turn,path:args.path,text,sha256:digest(text)};
  }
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
