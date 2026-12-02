const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set(['hosts', 'dashboard', 'run', 'run-cancel', 'probe', 'reward', 'console', 'hide', 'quit']);

contextBridge.exposeInMainWorld('bridge', {
  invoke(channel, payload) {
    if (!CHANNELS.has(channel)) return Promise.resolve({ ok: false, error: { code: 'INVALID', message: '未知的通道。', retryable: false } });
    return ipcRenderer.invoke(channel, payload);
  },
  onConnection(callback) {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('bridge:connection', listener);
    return () => ipcRenderer.removeListener('bridge:connection', listener);
  },
  onHostsRefresh(callback) {
    const listener = () => callback();
    ipcRenderer.on('bridge:hosts-refresh', listener);
    return () => ipcRenderer.removeListener('bridge:hosts-refresh', listener);
  },
});
