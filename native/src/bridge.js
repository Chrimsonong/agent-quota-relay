'use strict';
window.bridge = Object.freeze({
  invoke(channel, payload = {}) {
    return window.__TAURI__.core.invoke('relay', {channel, payload});
  }
});
