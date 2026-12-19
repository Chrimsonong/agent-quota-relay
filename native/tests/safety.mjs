import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exe=process.argv[2];
const root=mkdtempSync(join(tmpdir(),'relay-safety-'));
const home=join(root,'state'), cwd=join(root,'workspace'), registry=join(root,'registry.json');
mkdirSync(home);
mkdirSync(cwd);
const marker=join(root,'fallback-launched');
const first=join(root,'first.mjs'), second=join(root,'second.mjs'), overflow=join(root,'overflow.mjs'), badver=join(root,'bad-version.mjs');
const pre="if(process.argv.includes('--version')){console.log('1.2.3');process.exit(0)}\n";
writeFileSync(first,pre+"process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',ok:false,error:{kind:'quota',message:'quota exhausted'}})));");
writeFileSync(second,pre+`import fs from 'node:fs';process.stdin.resume();process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(marker)},'launched');console.log(JSON.stringify({type:'result',ok:true,text:'unexpected fallback'}))});`);
writeFileSync(overflow,pre+"process.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'result',ok:true,text:'looks successful'}));console.log('x'.repeat(4096))});");
writeFileSync(badver,"if(process.argv.includes('--version')){console.error('unsupported');process.exit(1)}\nprocess.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',ok:true,text:'should not launch'})));");
const agent=file=>({transport:'cli',command:[process.execPath,file],stdin:'prompt',models:{read:['test'],write:['test'],smoke:['test']}});
const acp=fileURLToPath(new URL('../../plugins/agent-quota-relay/tests/fixtures/opencode-acp-agent.mjs',import.meta.url));
writeFileSync(registry,JSON.stringify({agents:{first:agent(first),second:agent(second),overflow:agent(overflow),badver:agent(badver),missing:agent(join(root,'missing.mjs')),protocol:{transport:'acp',command:[process.execPath,acp],models:{read:['provider/model'],write:['provider/model'],smoke:['provider/model']}}}}));
writeFileSync(join(home,'config.json'),JSON.stringify({version:2,policy:{maxOutputBytes:512},adapters:Object.fromEntries(['opencode','qoder','codebuddy','copilot','trae'].map(id=>[id,{enabled:false}]))}));
const env={...process.env,AGENT_BRIDGE_HOME:home,AGENT_BRIDGE_HOST:'codex',AGENT_BRIDGE_REGISTRY:registry};
function call(name,args){
 const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'bridge_'+name,arguments:args}};
 const res=spawnSync(exe,['mcp'],{env,input:JSON.stringify(request)+'\n',encoding:'utf8',timeout:30000});
 assert.equal(res.status,0,res.stderr);
 const answer=JSON.parse(res.stdout).result;
 assert.equal(answer.isError,false,answer.content[0].text);
 return JSON.parse(answer.content[0].text);
}
try{
 const common={cwd,task:'test',mode:'read',wait_seconds:15};
 const failed=call('run',{...common,order:['first','second']});
 assert.equal(failed.status,'failed');
 assert.equal(failed.attempts.length,1);
 assert.equal(existsSync(marker),false);
 const oversized=call('run',{...common,adapter:'overflow'});
 assert.equal(oversized.status,'failed');
 assert.match(oversized.error.message,/output exceeded/i);
 const unavailable=call('run',{...common,adapter:'missing',force:true});
 assert.equal(unavailable.status,'failed');
 assert.equal(unavailable.attempts.length,0);
 const checked=call('status',{adapter:'badver'});
 assert.equal(checked.adapters.find(x=>x.id==='badver').supported,false);
 const unsupported=call('run',{...common,adapter:'badver',force:true});
 assert.equal(unsupported.status,'failed');
 assert.equal(unsupported.attempts.length,0);
 env.FAKE_ACP_PERMISSION=JSON.stringify({sessionId:'ses_fake_acp',toolCall:{kind:'read',rawInput:{path:'safe.txt'}},options:[{optionId:'once',kind:'allow_once'},{optionId:'reject',kind:'reject_once'}]});
 const live=call('status',{live:true,adapter:'protocol'});
 assert.equal(live.adapters.find(x=>x.id==='protocol').live.ok,false);
 console.log('PASS no fallback after launch, output limit, force preflight, ACP smoke denies permissions');
}finally{rmSync(root,{recursive:true,force:true,maxRetries:3});}
