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
