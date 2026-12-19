async function nativeRequest(channel,payload) {
  const response=await window.__TAURI__.core.invoke('relay',{channel,payload});
  if(!response.ok) throw Object.assign(new Error(response.error.message),{
    code:response.error.code,status:response.error.code==='CONFLICT'?409:400
  });
  return response.data;
}
async function api(route,{method='GET',body={}}={}) {
  if(!route) return nativeRequest('hosts',{});
  const [hostId,resource,id,operation]=route.slice(1).split('/').map(decodeURIComponent);
  switch(resource) {
    case undefined: return nativeRequest('dashboard',{hostId});
    case 'settings': return nativeRequest('settings',{hostId,...body});
    case 'runs': return nativeRequest(operation==='cancel'?'run-cancel':'run',{hostId,runId:id});
    case 'rewards': return (await nativeRequest('reward',{hostId,action:id,...body})).rewards;
    case 'probe': return nativeRequest('probe',{hostId,adapterId:body.adapter});
    default: throw new Error('未知操作');
  }
}
async function registryApi(route,{method='GET',body={}}={}){
  const [kind,id]=route.slice(1).split('/').map(decodeURIComponent);
  return nativeRequest('registry',{kind,id,method,...body});
}
