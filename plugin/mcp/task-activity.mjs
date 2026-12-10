// 活动只属于当前异步执行链。模型文本和命令输出不进入提醒回执。
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const activity = new AsyncLocalStorage();
export const withActivity = (report, run) => activity.run(report, run);
export const reportActivity = summary => activity.getStore()?.(summary);
export function waitMinutes(directory) {
  try {
    const {minutes} = JSON.parse(readFileSync(join(directory,'wait-settings.json'),'utf8'));
    if (valid(minutes)) return minutes;
  } catch {}
  return 5;
}
const valid = n => Number.isInteger(n) && n >= 1 && n <= 1440;
export function setWaitMinutes(directory, minutes) {
  if (!valid(minutes)) throw Error('提醒时间须为 1 至 1440 分钟');
  const target = join(directory,'wait-settings.json'), temp = target + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify({minutes}), {flag:'wx',mode:0o600});
  renameSync(temp,target);
}

export async function waitForActivity(worker, signal, interval, now = Date.now) {
  const started = now();
  const previousReminder=worker.reminderSequence ?? 0;
  const baseline=previousReminder ? started : (worker.lastProgressAt ?? started);
  const subscription = new AbortController();
  const stop = () => subscription.abort(signal.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort',stop,{once:true});
  let timer;
  try {
    return await new Promise((resolve,reject) => {
      const events = worker.waitEvents;
      const finish = result => resolve({result});
      const failed = error => reject(error);
      const abort = () => reject(subscription.signal.reason);
      const cleanup = () => {
        clearTimeout(timer);
        events.off('finished',finish);
        events.off('failed',failed);
        subscription.signal.removeEventListener('abort',abort);
      };
      subscription.signal.addEventListener('abort',abort,{once:true});
      subscription.signal.addEventListener('abort',cleanup,{once:true});
      events.once('finished',finish);
      events.once('failed',failed);
      function check() {
        const progressAt=worker.lastProgressAt ?? baseline;
        if ((worker.reminderSequence ?? 0)>previousReminder && progressAt<=worker.remindedAt) {
          timer=setTimeout(check,interval);
          return;
        }
        const remaining = Math.max(baseline,progressAt) + interval - now();
        if (remaining > 0) timer = setTimeout(check,remaining);
        else {
          worker.remindedAt=now();
          worker.reminderSequence=(worker.reminderSequence ?? 0)+1;
          resolve({silentSeconds:Math.floor((now()-progressAt)/1000),
            lastProgressSummary:worker.lastProgressSummary ?? '等待专家返回'});
        }
      }
      check();
    });
  } finally {
    signal?.removeEventListener('abort',stop);
    subscription.abort();
  }
}

// 事件仅绑定本次运行对象。同一任务续问会创建新对象，旧回调不能写进新轮次。
const observers = new WeakMap();
export function observeTask(job, save, archiveCheck) {
  observers.set(job, event => {
    if(job.status!=='running')return;
    if(event.kind==='check'){archiveCheck?.(job,event.result);return;}
    const dialogue=job.retainedDialogue, turn=dialogue.turns.at(-1);
    const entries=turn.activity??=[];
    const row={...event,at:Date.now(),after:turn.goalCuts?.length??0};
    const last=entries.at(-1);
    if(row.kind==='tool' && last?.kind==='tool' && last.text===row.text &&
       !row.evidenceId && !last.evidenceId && last.after===row.after){
      row.count=(last.count??1)+1;
      entries.pop();
    }
    entries.push(row);
    // 侧栏只保留紧凑时间线，独立凭证仍能按 ID 回查。
    let bytes=Buffer.byteLength(JSON.stringify(entries));
    while(bytes>24576 && entries.length>1){
      bytes-=Buffer.byteLength(JSON.stringify(entries.shift()))+1;
      turn.activityTruncated=true;
    }
    save(job);
  });
}
export function taskEvent(job,event){observers.get(job)?.(event);}
const labels={list_directory:'查看目录',search_text:'搜索工程',read_file:'读取',read_diff:'查看差异',
  read_log:'查看日志',edit_file:'修改草稿',create_file:'新建草稿',delete_file:'从草稿删除',
  rename_file:'重命名草稿',project_command:'运行工程命令',verify_python:'Python 验证',
  run_build_or_test:'构建或测试',command_input:'检查运行状态',request_access:'请求外部资料'};
export function recordTool(job,call,result,review=false){
  const name=call.name;
  if(['run_build_or_test','command_input'].includes(name)&&result?.log&&['completed','failed'].includes(result.status)){
    const check={...result,tool:'run_build_or_test',inputs:[],actor:review?'reviewer':job.role};
    taskEvent(job,{kind:'check',result:check});
    result.evidenceId=check.evidenceId;
  }
  let location='';
  if(['list_directory','read_file','edit_file','create_file','delete_file','rename_file'].includes(name)){
    try{
      const path=JSON.parse(call.arguments).path;
      if(typeof path==='string'&&!path.startsWith('/')&&!path.includes('..'))
        location=' '+path.replace(/[\p{Cc}\p{Cf}]/gu,'').slice(0,140);
    }catch{}
  }
  const reasons={missing:'路径不存在',not_directory:'目录不可用或经过链接',restricted:'路径受限',
    unsupported:'不支持的文件类型、链接或大小',permission:'权限不足',invalid:'参数无效',
    not_in_version:'当前版本不包含此文件',no_git:'需要 Git 仓库',preparation:'输入或环境准备失败',
    original_changed:'原件已变化',not_in_original:'原件中不存在',scope_expansion_denied:'超出写入范围'};
  const missing=/^command_not_found: ([\w.+-]+)$/.exec(result?.warning??'');
  let state='';
  if(result?.status==='not_started'||result?.error&&!Number.isInteger(result.exitCode)){
    const reason=reasons[result.reason]??reasons[result.error]??'操作未完成';
    state=' · '+(result.status==='not_started'?'未执行，':'')+reason;
  }else if(Number.isInteger(result?.exitCode)){
    state=' · '+(result.exitCode!==0?'失败，':'')+'退出码 '+result.exitCode;
    if(missing)state+='，未找到 '+missing[1];
    else if(result.stderr?.trim()&&result.exitCode===0)state+='，有错误流输出';
  }else if(result?.status==='failed')state=' · 执行失败';
  else if(result?.status==='running')state=' · 运行中';
  else if(name==='search_text'&&result?.matches?.length===0)state=result.nextFile==null?' · 未匹配':' · 本页未匹配';
  else if(name==='list_directory'&&result?.entries?.length===0)state=' · 无可见条目';
  if(result?.source?.referenceOnly)state+=' · 工作树参考';
  const label=job.inPlace?({edit_file:'修改文件',create_file:'新建文件',delete_file:'删除文件',rename_file:'重命名文件'}[name]??labels[name]):labels[name];
  taskEvent(job,{kind:'tool',text:(review?'Reviewer · ':'')+(label??'使用工程工具')+location+state,
    ...(result?.evidenceId?{evidenceId:result.evidenceId}:{})});
}
