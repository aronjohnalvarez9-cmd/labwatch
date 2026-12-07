const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hcc', {
  getState: () => ipcRenderer.invoke('get-state'),
  setupMaster: (input) => ipcRenderer.invoke('setup-master', input),
  loginMaster: (input) => ipcRenderer.invoke('login-master', input),
  recoverMaster: (input) => ipcRenderer.invoke('recover-master', input),
  generateRecoveryCode: (token) => ipcRenderer.invoke('generate-recovery-code', token),
  getDevices: (token) => ipcRenderer.invoke('master-devices', token),
  createPairingCode: (token) => ipcRenderer.invoke('create-pairing-code', token),
  sendAnnouncement: (input) => ipcRenderer.invoke('send-announcement', input),
  setupSlave: (input) => ipcRenderer.invoke('setup-slave', input),
  setAutoStart: (enabled) => ipcRenderer.invoke('set-auto-start', enabled),
  onDevicesChanged: (callback) => ipcRenderer.on('devices-changed', (_event, value) => callback(value)),
  onConnectionStatus: (callback) => ipcRenderer.on('connection-status', (_event, value) => callback(value)),
  onAnnouncement: (callback) => ipcRenderer.on('announcement', (_event, value) => callback(value)),
  onError: (callback) => ipcRenderer.on('app-error', (_event, value) => callback(value))
});
