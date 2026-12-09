// 只用于插件的固定订阅推理端点。保留 TLS 校验，不跟随重定向。
// 连接建立有独立期限；模型等待响应头或下一个正文片段期间由任务管理器提醒。
import { request } from 'node:https';
import { Readable } from 'node:stream';

export function inferenceFetch(url,{body,headers,method,signal},open=request) {
  if (url !== 'https://api.openai.com/v1/responses' || method!=='POST') throw Error('Unexpected inference endpoint');
  return new Promise((resolve,reject)=>{
    const req=open(url,{method,headers,signal},res=>{
      const responseHeaders=new Headers();
      for(let i=0;i<res.rawHeaders.length;i+=2)responseHeaders.append(res.rawHeaders[i],res.rawHeaders[i+1]);
      // 保持读取器的取消语义。空正文状态没有合法的 SSE。
      if ([204,205,304].includes(res.statusCode)){res.resume();resolve(new Response(null,{status:res.statusCode,headers:responseHeaders}));return;}
      resolve(new Response(Readable.toWeb(res),{status:res.statusCode,headers:responseHeaders}));
    });
    req.on('error',reject);
    req.on('socket',socket=>{
      if(!socket.connecting)return;
      const timer=setTimeout(()=>req.destroy(Error('Inference connection timed out')),30000);
      const connected=()=>{clearTimeout(timer);socket.off('secureConnect',connected);socket.off('close',connected);};
      socket.once('secureConnect',connected);socket.once('close',connected);
    });
    req.end(body);
  });
}
