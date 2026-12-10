import {sanitize} from './runtime.mjs';

// 游标引用持久轮次及消息片段，避免续问追加时基于数组尾部的分页偏移漂移。
export function historyPage(job,before){
  if(before!==undefined && (typeof before!=='string'||!/^\d{1,16}:\d{1,4}:\d{1,5}$/.test(before)))throw Error('无效分页位置');
  const dialogue=job.retainedDialogue, rows=[];
  let lost=!dialogue || !!(dialogue.truncated||dialogue.omittedTurns||dialogue.legacyHistoryMissing);
  let sequence=0;
  const turns=dialogue?.version===1 && Array.isArray(dialogue.turns)?dialogue.turns:[];
  if(dialogue?.version!==1 || !Array.isArray(dialogue.turns))lost=true;
  for(const turn of turns){
    if(!Number.isSafeInteger(turn.sequence)||turn.sequence<=sequence||turn.goal?.type!=='goal'||
      typeof turn.goal.text!=='string'||turn.assistantReply?.type!=='assistant_reply'||!Array.isArray(turn.assistantReply.items)){
      lost=true;continue;
    }
    sequence=turn.sequence;
    let index=0;
    function add(who,value){
      const ordinal=index++;
      if(typeof value!=='string'){lost=true;return;}
      if(!value)return;
      const text=sanitize(value.replace(/-----BEGIN [^-]*PRIVATE KEY-----/gi,'[redacted]'));
      for(let pos=0,part=0;pos<text.length;part++){
        let end=Math.min(pos+1536,text.length);
        if(end<text.length && /[\uD800-\uDBFF]/.test(text[end-1]))end--;
        rows.push({key:[turn.sequence,ordinal,part].join(':'),who,text:text.slice(pos,end)});
        pos=end;
      }
    }
    const goal=turn.goal?.text??'',items=turn.assistantReply?.items??[],separator='\nSupervisor update:\n';
    const cuts=turn.goalCuts;
    const valid=Array.isArray(cuts)&&cuts.length&&cuts.every((c,i)=>Array.isArray(c)&&Number.isSafeInteger(c[0])&&Number.isSafeInteger(c[1])&&c[0]>=(i?cuts[i-1][0]+separator.length:0)&&goal.startsWith(separator,c[0])&&c[1]>=(i?cuts[i-1][1]:0)&&c[1]<=items.length);
    if(valid)add('supervisor',goal.slice(0,cuts[0][0]));
    else for(const part of goal.split(separator))add('supervisor',part);
    // 主管插话可能发生在两次工具调用之间，此时还没有正式答复。
    const events=Array.isArray(turn.activity)?turn.activity:[];
    lost ||= !!turn.activityTruncated;
    function showActivity(after){
      for(const event of events){
        if((valid?event.after:0)!==after||typeof event.text!=='string')continue;
        if(event.kind==='note'){
          if(!items.some(item=>item.text===event.text))add('expert',event.text);
        }else{
          const time=Number.isFinite(event.at)?new Date(event.at).toTimeString().slice(0,8)+'  ':'';
          add('activity',time+event.text+(event.count>1?' × '+event.count:''));
        }
      }
    }
    showActivity(0);
    for(let i=0;i<=items.length;i++){
      if(valid)cuts.forEach(([offset,after],j)=>{
        if(after!==i)return;
        add('supervisor',goal.slice(offset+separator.length,cuts[j+1]?.[0]));
        showActivity(j+1);
      });
      if(i<items.length)add('expert',items[i].text);
    }
    if(turn.preview && turn.status!=='completed')add(turn.status==='running'?'preview':'partial',turn.preview);
    if(turn.status==='failed'||turn.status==='cancelled')add('status',turn.status==='failed'?'失败':'已取消');
    if(turn.status==='running'&&!items.length&&!turn.preview&&!events.length)add('status','生成中 · 暂无输出');
    lost ||= !!(turn.goal?.truncated||turn.assistantReply?.truncated||items.some(item=>item.truncated));
  }
  const end=before===undefined?rows.length:rows.findIndex(row=>row.key===before);
  if(end<0)throw Error('分页位置已变化');
  let start=end,size=0;
  while(start>0){
    const cost=Buffer.byteLength(JSON.stringify(rows[start-1]))+1;
    if(start<end && size+cost>12000)break;
    size+=cost;start--;
  }
  return {job:job.id,revision:job.updatedAt,rows:rows.slice(start,end),previous:rows[start-1]?.key??null,lost};
}
