// 权限与启动桌面的用户相同。环境白名单防止把中继票据直接传给项目命令，不能限制同一用户读取文件。
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {taskScratch} from '../plugin/mcp/project-scratch.mjs';

export const nativeCommands=()=>process.env.GG_HOST_COMMANDS==='1';
export function hostEnvironment(env=process.env,additional=env.GG_HOST_ENV_KEYS){
  const keys=['HOME','PATH','USER','LOGNAME','LANG','LC_ALL','TZ','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR',
    'VIRTUAL_ENV','CONDA_PREFIX','CMAKE_PREFIX_PATH','ROS_DISTRO','ROS_VERSION','ROS_DOMAIN_ID',
    'AMENT_PREFIX_PATH','COLCON_PREFIX_PATH','CUDA_HOME','CUDA_VISIBLE_DEVICES','LD_LIBRARY_PATH',
    'HTTP_PROXY','HTTPS_PROXY','NO_PROXY','ALL_PROXY','http_proxy','https_proxy','no_proxy','all_proxy',
    'SSL_CERT_FILE','SSL_CERT_DIR','REQUESTS_CA_BUNDLE','CURL_CA_BUNDLE','NODE_EXTRA_CA_CERTS',
    'XAUTHORITY','DBUS_SESSION_BUS_ADDRESS','QT_QPA_PLATFORM','DOCKER_HOST','DOCKER_CONTEXT',
    'CMAKE_TOOLCHAIN_FILE','CMAKE_GENERATOR','CPATH','CPLUS_INCLUDE_PATH','LIBRARY_PATH','CUDA_PATH',
    'ANDROID_HOME','ANDROID_SDK_ROOT','SDKROOT','PKG_CONFIG_PATH','PYTHONPATH','JAVA_HOME','CC','CXX','CARGO_HOME','RUSTUP_HOME','GOPATH'];
  // 只在启动器读取用户指定的变量名，子进程收到过滤后的值。
  for(const key of (additional??'').split(',').map(k=>k.trim())){
    if(/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)&&!/^(GG_|AGENT_TEAM_|SIWC_|CODEX_|OPENAI_)|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|API_KEY/i.test(key))keys.push(key);
  }
  return Object.fromEntries([...new Set(keys)].filter(k=>Object.hasOwn(env,k)&&env[k]).map(k=>[k,env[k]]));
}
export function hostCommand({root,cwd,build,command,signal,interactive=false,extra={}}){
  signal?.throwIfAborted();
  const host=process.env.GG_HOST_ENV?JSON.parse(process.env.GG_HOST_ENV):process.env;
  const env=process.env.GG_HOST_ENV?hostEnvironment(host,Object.keys(host).join(',')):hostEnvironment(host);
  const scratch=taskScratch(root)??build;
  const tmp=join(scratch,'temp');
  mkdirSync(tmp,{recursive:true,mode:0o700});
  const dependencies=['.venv','venv','node_modules'].filter(d=>existsSync(join(root,d)));
  const python=dependencies.find(d=>d!=='node_modules'&&existsSync(join(root,d,'bin/python')));
  if(python)env.VIRTUAL_ENV=join(root,python);
  env.PATH=[env.VIRTUAL_ENV&&join(env.VIRTUAL_ENV,'bin'),join(root,'node_modules/.bin'),
    dirname(process.execPath),env.PATH,'/usr/bin:/bin'].filter(Boolean).join(':');
  Object.assign(env,{GG_PROJECT:root,GG_WORK:cwd,GG_BUILD:build,GG_SCRATCH:scratch,TMPDIR:tmp,
    PYTHONPYCACHEPREFIX:join(tmp,'pycache'),NODE_PATH:join(root,'node_modules'),...extra});
  const child=spawn('/bin/sh',['-c',command],{cwd,env,detached:true,stdio:[interactive?'pipe':'ignore','pipe','pipe']});
  child.dependencies=dependencies;
  const stop=()=>{
    if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}
  };
  child.stopGroup=stop;
  signal?.addEventListener('abort',stop,{once:true});
  child.once('exit',stop);
  child.once('close',()=>signal?.removeEventListener('abort',stop));
  return child;
}
