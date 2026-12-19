import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const exe = process.argv[2];
const root = mkdtempSync(join(tmpdir(), 'aqr-recovery-'));
const cwd = join(root,'workspace');
const home = join(root,'state');
const registry = join(root,'registry.json');
mkdirSync(cwd);
const key = createHash('sha256').update(realpathSync.native(cwd).toLowerCase()).digest('hex');
const recovery = join(tmpdir(), `agent-bridge-write-${key}.recovery.json`);
const env = {...process.env, AGENT_BRIDGE_HOME:home, AGENT_BRIDGE_HOST:'codex', AGENT_BRIDGE_REGISTRY:registry};
const fixture = fileURLToPath(new URL('../../plugins/agent-quota-relay/tests/fixtures/stop-tree-agent.mjs',import.meta.url));
writeFileSync(registry,JSON.stringify({agents:{fixture:{transport:'cli',command:[process.execPath,fixture],stdin:'prompt',models:{read:['test'],write:['test'],smoke:['test']}}}}));
function call(name,args) {
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'bridge_'+name,arguments:args}};
  const result=spawnSync(exe,['mcp'],{env,input:JSON.stringify(request)+'\n',encoding:'utf8',timeout:20000});
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(JSON.parse(result.stdout).result.content[0].text);
}
const args={cwd,task:'fixture',adapter:'fixture',mode:'write',verify:['exit /b 0'],wait_seconds:0};
const pipe = createServer(s=>s.destroy());
let pids=[];
let worker;
try {
  await new Promise((resolve,reject)=>{
    pipe.once('error',reject);
    pipe.listen('\\\\.\\pipe\\agent-bridge-write-'+key,resolve);
  });
  const busy=call('run',{...args,wait_seconds:5});
  assert.equal(busy.status,'failed');
  assert.match(busy.error.message,/busy/i);
  await new Promise(resolve=>pipe.close(resolve));
  const task=call('run',args);
  const marker=join(cwd,'processes.json');
  for(let i=0;i<100&&!existsSync(marker);i++)await sleep(100);
  pids=JSON.parse(readFileSync(marker));
  const receipt=call('report',{run_id:task.run_id});
  worker=receipt.full.workerPid;
  assert.ok(worker>0);
  assert.ok(existsSync(recovery));
  process.kill(worker);
  worker=undefined;
  for(let i=0;i<50;i++){
    if(pids.every(pid=>{try{process.kill(pid,0);return false}catch(e){return e.code==='ESRCH'}}))break;
    await sleep(100);
  }
  for(const pid of pids)assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  pids=[];
  assert.equal(call('report',{run_id:task.run_id}).status,'interrupted');
  const refused=call('run',{...args,wait_seconds:5});
  assert.equal(refused.status,'failed');
  assert.match(refused.error.message,/recovery/i);
  assert.ok(existsSync(recovery));
  console.log('PASS old Node workspace lock, worker crash cleanup, recovery quarantine');
}finally{
  if(pipe.listening)await new Promise(resolve=>pipe.close(resolve));
  if(worker)try{process.kill(worker)}catch{}
  for(const pid of pids)try{process.kill(pid)}catch{}
  if(existsSync(recovery))rmSync(recovery);
  rmSync(root,{recursive:true,force:true,maxRetries:3});
}
