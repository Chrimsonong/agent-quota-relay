import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exe=process.argv[2];
const root=mkdtempSync(join(tmpdir(),'relay-cli-'));
const state=join(root,'state');
const cwd=join(root,'workspace');
const registry=join(root,'registry.json');
const fixture=join(root,'fixture.mjs');
const definition=join(root,'agent.json');
const request=join(root,'request.json');
const env={...process.env,AGENT_BRIDGE_HOME:state,AGENT_BRIDGE_HOST:'codex',AGENT_BRIDGE_REGISTRY:registry,FAKE_APIKEY:'fixture-secret',FAKE_CLIENT_SECRET:'fixture-secret',FAKE_PUBLIC:'visible'};
function call(args,code=0){
 const result=spawnSync(exe,args,{env,encoding:'utf8',timeout:30000});
 assert.equal(result.status,code,result.stderr+'\n'+result.stdout);
 return JSON.parse(result.stdout);
}
try{
 mkdirSync(cwd);
 writeFileSync(fixture,`
if(process.argv.includes('--version')) { console.log('7.8.9'); process.exit(0); }
process.stdin.resume();
process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',ok:!process.env.FAKE_APIKEY&&!process.env.FAKE_CLIENT_SECRET&&process.env.FAKE_PUBLIC==='visible',text:'environment isolated'})));
`);
 writeFileSync(definition,JSON.stringify({id:'fixture',transport:'cli',command:[process.execPath,fixture],stdin:'prompt',models:{read:['test'],write:['test'],smoke:['test']}}));
 call(['agents','add','--file',definition,'--json']);
 assert.ok(call(['agents','list','--json']).agents.some(a=>a.id==='fixture'));
 const tested=call(['agents','test','fixture','--json']);
 assert.equal(tested.version,'7.8.9');
 assert.equal(tested.ready,true);
 call(['config','set-order','fixture','--mode','read']);
 assert.equal(call(['config','get']).routing.read[0],'fixture');
 call(['controllers','add','--id','sandbox','--bridge-home',join(root,'controller')]);
 assert.equal(call(['registry','status']).controllers.sandbox.id,'sandbox');
 writeFileSync(request,JSON.stringify({task:'测试',cwd,mode:'read',adapter:'fixture',timeoutSec:10,readRoots:[]}));
 const run=call(['run','--request-file',request,'--json']);
 assert.equal(run.status,'succeeded',JSON.stringify(run));
 assert.equal(run.result.text,'environment isolated');
 assert.equal(call(['report',run.id,'--json']).id,run.id);
 assert.equal(call(['run-status','--id',run.id]).status,'succeeded');
 call(['controllers','remove','sandbox']);
 call(['agents','remove','fixture']);
 const after=call(['registry','status']);
 assert.equal(after.agents.fixture,undefined);
 assert.equal(after.controllers.sandbox,undefined);
 assert.ok(!readFileSync(join(state,'runs',run.id,'run.json'),'utf8').includes('fixture-secret'));
 console.log('PASS native CLI registration, static version probe, config, request-file, credential filtering and report');
}finally{rmSync(root,{recursive:true,force:true,maxRetries:3});}
