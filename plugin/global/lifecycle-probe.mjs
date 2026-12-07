// 验收时由本机用户创建私有日志文件。过期、写满或关闭探针均不影响工具调用。
import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
export function probeEvent(dir,event,fields) {
  let fd;
  try {
    fd=openSync(join(dir,'lifecycle-probe.jsonl'),constants.O_WRONLY|constants.O_APPEND|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=fstatSync(fd);
    if(!stat.isFile() || stat.uid!==process.getuid() || stat.nlink!==1 || (stat.mode&0o077) ||
        stat.size>=4*1024*1024 || Date.now()-stat.birthtimeMs>48*3600000)return;
    const record={time:new Date().toISOString(),pid:process.pid,event};
    for(const [name,value] of Object.entries(fields)){
      if(value===undefined || value===null)continue;
      if(['request','conversation','job'].includes(name))record[name]=fingerprint(value);
      else if(name==='metadata'){
        // 只比较宿主标识是否变动，不记录输入、工具参数或任意字段值。
        record.identifiers={};
        for(const [key,id] of Object.entries(value)){
          if(/^(?:branch|generation|message|parentMessage|turn|invocation|revision|trajectory|step|request|session|conversation)[_-]?(?:id|version|num|index)$/i.test(key) &&
              ['string','number'].includes(typeof id))record.identifiers[key]=fingerprint(id);
        }
      } else if(name==='turn' && Number.isSafeInteger(value)) record.turn=value;
      else if(name==='state' && ['running','completed','failed','cancelled'].includes(value))record.state=value;
    }
    writeSync(fd,JSON.stringify(record)+'\n');
  } catch {} finally { if(fd!==undefined)closeSync(fd); }
}
