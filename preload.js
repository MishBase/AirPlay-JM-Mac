const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('airplay', {
  invoke: (route, body = {}) => ipcRenderer.invoke('airplay:request', route, body),
});
