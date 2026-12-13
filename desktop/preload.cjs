// The API keys window's bridge to the app: read the saved keys, save new ones. Nothing else is exposed.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('agentgres', {
  getKeys: () => ipcRenderer.invoke('keys:get'),
  saveKeys: (values) => ipcRenderer.invoke('keys:save', values),
});
