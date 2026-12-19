import{spawnSync}from'node:child_process';
import assert from 'node:assert/strict';
import{mkdtempSync,writeFileSync,readFileSync,mkdirSync,rmSync}from'node:fs';
import{tmpdir}from'node:os';
import{join}from'node:path';
import{createHash}from'node:crypto';
const home=mkdtempSync(join(tmpdir(),'aqr-验收-'));
const exe=process.argv[2];
assert.ok(exe,'Pass the path to agent-bridge.exe');
function invoke(input){
 const r=spawnSync(exe,['mcp'],{encoding:'utf8',input,timeout:10000,env:{...process.env,AGENT_BRIDGE_HOME:home,AGENT_BRIDGE_HOST:'opencode',AGENT_BRIDGE_REGISTRY:join(home,'registry.json')}});
 assert.equal(r.status,0,r.stderr);
 return r.stdout.trim().split('\n').map(s=>JSON.parse(s));
}
try{
const messages=[{method:'initialize',id:'中文'},{method:'notifications/initialized'},{method:'tools/list',id:2}];
const raw={version:2,custom:'保留',preferences:{lowQuotaStages:true},adapters:{qoder:{enabled:false},codebuddy:{enabled:false},copilot:{enabled:false},trae:{enabled:false}}};
const cfg=join(home,'config.json');
writeFileSync(cfg,JSON.stringify(raw));
const revision=createHash('sha256').update(JSON.stringify(raw)).digest('hex');
mkdirSync(join(home,'runs','run-01'),{recursive:true});
writeFileSync(join(home,'runs','run-01','run.json'),JSON.stringify({id:'run-01',status:'succeeded',result:{text:'已通过'}}));
for(const [name,args] of [['agents',{}],['status',{}],['config',{action:'set_order',mode:'read',order:['trae'],revision}],['config',{action:'get'}],['config',{action:'set_order',mode:'read',order:['copilot'],revision}],['report',{run_id:'run-01'}],['report',{run_id:'../outside'}]]){
 messages.push({id:messages.length,method:'tools/call',params:{name:'bridge_'+name,arguments:args}});
}
const output=invoke(messages.map((m,i)=>{const body=JSON.stringify({...m,jsonrpc:'2.0'});return i%2?body+'\n':'Content-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body}).join(''));
assert.equal(output.length,9);
assert.equal(output[0].id,'中文');
const result=i=>JSON.parse(output[i].result.content[0].text);
assert.equal(result(2).agents.length,5);
const runTool=output[1].result.tools.find(t=>t.name==='bridge_run');
assert.equal(runTool.inputSchema.properties.auto_fallback.type,'boolean');
assert.equal(runTool.inputSchema.properties.max_auto_fallbacks.type,'number');
assert.equal(result(3).adapters.find(a=>a.id==='opencode').ready,false);
assert.equal(result(4).ok,true);
assert.equal(result(5).routing.read[0],'trae');
assert.equal(output[6].result.isError,true);
assert.equal(result(7).report,'已通过');
assert.equal(output[8].result.isError,true);
assert.equal(JSON.parse(readFileSync(cfg)).custom,'保留');
mkdirSync(join(home,'runs','run-02'));
const active=join(home,'runs','run-02','run.json');
writeFileSync(active,JSON.stringify({id:'run-02',controlVersion:1,status:'running'}));
const req=(id,name,args={})=>JSON.stringify({jsonrpc:'2.0',method:'tools/call',id,params:{name:'bridge_'+name,arguments:{run_id:'run-02',...args}}})+'\n';
const responses=invoke(req(10,'wait',{wait_seconds:1})+req(11,'cancel')+req(12,'cancel'));
assert.equal(responses[0].id,11);
const payload=responses.map(r=>JSON.parse(r.result.content[0].text));
assert.equal(payload[0].requested,true);
assert.equal(payload[0].requestedAt,payload[1].requestedAt);
assert.equal(payload[2].stop.state,'requested');
assert.equal(payload[2].status,'running');
writeFileSync(active,JSON.stringify({id:'run-02',controlVersion:1,status:'cancelled'}));
assert.equal(JSON.parse(invoke(req(13,'cancel'))[0].result.content[0].text).requested,false);
console.log('PASS concurrent wait/cancel, idempotent marker, terminal state');
console.log('PASS MCP frames, notification, hosts, JS revision, conflict, reports, traversal. Listed tools:',output[1].result.tools.map(t=>t.name));
}finally{rmSync(home,{recursive:true,force:true})}
