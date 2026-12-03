const { contextBridge, ipcRenderer } = require('electron')
function subscribe(channel, handler) {
  const listener = (_event, value) => handler(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}
contextBridge.exposeInMainWorld('shopApi', {
  restoreAuth: () => ipcRenderer.invoke('fixture:auth'),
  onAuthChanged: (handler) => subscribe('fixture:auth-changed', handler),
  getUpdateState: () => ipcRenderer.invoke('fixture:state'),
  onUpdateChanged: (handler) => subscribe('fixture:update', handler),
  checkForUpdates: () => ipcRenderer.invoke('fixture:action', 'check'),
  downloadUpdate: () => ipcRenderer.invoke('fixture:action', 'download'),
  cancelUpdateDownload: () => ipcRenderer.invoke('fixture:action', 'cancel'),
  installUpdate: () => ipcRenderer.invoke('fixture:action', 'install'),
  listStores: async () => [],
  getRuntimeStates: async () => [],
  getSettings: async () => ({
    defaultProfileRoot: '',
    chromeExecutablePath: '',
    defaultStartUrl: 'https://myseller.taobao.com/'
  }),
  detectChrome: async () => ({ path: 'chrome.exe', version: 'fixture' })
})
