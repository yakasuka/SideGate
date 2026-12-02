const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('proxyApi', {
  getState: () => ipcRenderer.invoke('get-state'),
  applySettings: (cfg) => ipcRenderer.invoke('apply-settings', cfg),
  setTheme: (theme) => ipcRenderer.send('set-theme', theme),
  testConnection: () => ipcRenderer.invoke('test-connection'),
  uninstall: () => ipcRenderer.invoke('uninstall'),
  minimize: () => ipcRenderer.send('window-minimize'),
  close: () => ipcRenderer.send('window-close'),
  resize: (width, height) => ipcRenderer.send('window-resize', width, height),
  onStateChanged: (callback) => {
    ipcRenderer.on('state-changed', (event, state) => callback(state));
  },
  onThemeChanged: (callback) => {
    ipcRenderer.on('theme-changed', (event, theme) => callback(theme));
  },
});
