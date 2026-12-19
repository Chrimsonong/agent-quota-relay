(async () => {
  const send = (channel, payload) => window.__TAURI__.core.invoke('relay', {channel,payload});
  const panel = location.pathname !== '/console.html';
  const visible = id => !!document.getElementById(id)?.getClientRects().length;
  for (let i = 0; i < 160; ++i) {
    const loaded = panel ? visible('content') && document.querySelector('#panel-write')?.innerText.includes('opencode')
      : visible('dashboard') && document.querySelector('#host-revision')?.innerText.length === 8;
    if (loaded) {
      const bad = await send('dashboard',{hostId:'../invalid'});
      const frame = await send('window-decorated', {});
      const frameOk = frame.ok && frame.data?.decorated === !panel;
      const backgroundOk = !panel || getComputedStyle(document.querySelector('.panel')).backgroundColor === 'rgb(242, 242, 247)';
      await send('smoke',{
        ok: bad.ok === false && bad.error.code === 'NOT_FOUND' && frameOk && backgroundOk,
        frameOk, backgroundOk, width: innerWidth, height: innerHeight
      });
      if(panel) document.querySelector('#console').click();
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  await send('smoke',{ok:false,boot:document.querySelector('#boot-title')?.textContent,fatal:document.querySelector('#fatal-message')?.textContent,body:document.body.innerText.slice(0,450),bridge:typeof window.bridge});
})();
