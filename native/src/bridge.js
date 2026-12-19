'use strict';
window.bridge = Object.freeze({
  invoke(channel, payload = {}) {
    return window.__TAURI__.core.invoke('relay', {channel, payload});
  }
});

document.addEventListener('DOMContentLoaded', () => {
  const bar = document.querySelector('.panel .bar');
  bar?.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    window.bridge.invoke('drag-panel').catch(() => {});
  });
});
