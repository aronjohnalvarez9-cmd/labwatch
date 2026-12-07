const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const os = require('node:os');
const path = require('node:path');
const { createMasterServer } = require('./master-server');
const { enroll, connect, pinnedRequest } = require('./device-client');
const { readJson, writeJson } = require('./store');

let mainWindow;
let masterServer;
let stopDeviceConnection;
const statePath = path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  return readJson(statePath, { role: null, autoStart: true });
}

function saveSettings(settings) {
  writeJson(statePath, settings);
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function setAutoStart(enabled) {
  const settings = loadSettings();
  settings.autoStart = Boolean(enabled);
  saveSettings(settings);
  app.setLoginItemSettings({ openAtLogin: settings.autoStart });
  return settings.autoStart;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 760,
    minHeight: 600,
    title: 'HCC Remote',
    backgroundColor: '#f4f6fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

function getMasterPaths() {
  const root = app.getPath('userData');
  return {
    dataPath: path.join(root, 'master.json'),
    certificatePath: path.join(root, 'master-cert.pem'),
    keyPath: path.join(root, 'master-key.pem')
  };
}

function getLanAddress() {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    const address = entries.find((entry) => {
      if (entry.family !== 'IPv4' || entry.internal) return false;
      return /^10\./.test(entry.address) ||
        /^192\.168\./.test(entry.address) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(entry.address);
    });
    if (address) return address.address;
  }
  throw new Error('No private LAN IPv4 address was found. Connect this computer to the lab network and restart HCC Remote.');
}

function startMaster() {
  if (!masterServer) {
    masterServer = createMasterServer({
      ...getMasterPaths(),
      host: getLanAddress(),
      onDevicesChanged: (devices) => send('devices-changed', devices)
    });
  }
  return masterServer.start();
}

function masterEndpoint(server, route) {
  return `https://${server.address}:${server.port}${route}`;
}

function decryptDeviceSettings(settings) {
  if (!settings.deviceSecret) return null;
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable on this computer.');
  const secret = JSON.parse(safeStorage.decryptString(Buffer.from(settings.deviceSecret, 'base64')));
  return { ...settings.device, ...secret };
}

ipcMain.handle('get-state', async () => {
  const settings = loadSettings();
  if (settings.role === 'master') {
    const master = await startMaster();
    return {
      role: 'master',
      configured: masterServer.isConfigured(),
      hasRecoveryCode: masterServer.hasRecoveryCode(),
      port: master.port,
      fingerprint: master.fingerprint,
      address: master.address,
      autoStart: settings.autoStart !== false
    };
  }
  if (settings.role === 'slave') {
    const device = decryptDeviceSettings(settings);
    return {
      role: 'slave',
      configured: Boolean(device),
      name: settings.device && settings.device.name,
      address: settings.device && settings.device.address,
      autoStart: settings.autoStart !== false
    };
  }
  return { role: null, configured: false, autoStart: settings.autoStart !== false };
});

ipcMain.handle('setup-master', async (_event, input) => {
  const server = await startMaster();
  const response = await pinnedRequest(
    masterEndpoint(server, '/api/setup'),
    server.fingerprint,
    'POST',
    input
  );
  const settings = loadSettings();
  settings.role = 'master';
  saveSettings(settings);
  setAutoStart(true);
  return response;
});

ipcMain.handle('login-master', async (_event, input) => {
  const server = await startMaster();
  return pinnedRequest(masterEndpoint(server, '/api/login'), server.fingerprint, 'POST', input);
});

ipcMain.handle('recover-master', async (_event, input) => {
  const server = await startMaster();
  return pinnedRequest(masterEndpoint(server, '/api/recover'), server.fingerprint, 'POST', input);
});

ipcMain.handle('generate-recovery-code', async (_event, token) => {
  const server = await startMaster();
  return pinnedRequest(masterEndpoint(server, '/api/recovery-codes'), server.fingerprint, 'POST', {}, token);
});

ipcMain.handle('master-devices', async (_event, token) => {
  const server = await startMaster();
  const response = await pinnedRequest(masterEndpoint(server, '/api/devices'), server.fingerprint, 'GET', undefined, token);
  return response.devices;
});

ipcMain.handle('create-pairing-code', async (_event, token) => {
  const server = await startMaster();
  return pinnedRequest(masterEndpoint(server, '/api/pairing-codes'), server.fingerprint, 'POST', {}, token);
});

ipcMain.handle('send-announcement', async (_event, input) => {
  const server = await startMaster();
  return pinnedRequest(
    masterEndpoint(server, '/api/announcements'),
    server.fingerprint,
    'POST',
    { message: input.message },
    input.token
  );
});

ipcMain.handle('setup-slave', async (_event, input) => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable. Check your operating system account settings.');
  const device = await enroll({
    address: input.address,
    fingerprint: input.fingerprint,
    code: input.code,
    name: input.name || os.hostname(),
    platform: `${process.platform} ${os.release()}`
  });
  const settings = loadSettings();
  settings.role = 'slave';
  settings.device = { name: input.name || os.hostname(), address: device.address };
  settings.deviceSecret = safeStorage.encryptString(JSON.stringify(device)).toString('base64');
  saveSettings(settings);
  setAutoStart(true);
  startDevice(device);
  return { name: settings.device.name, address: device.address };
});

ipcMain.handle('set-auto-start', (_event, enabled) => setAutoStart(enabled));

function startDevice(device) {
  if (stopDeviceConnection) stopDeviceConnection();
  stopDeviceConnection = connect({
    ...device,
    onStatus: (status) => send('connection-status', status),
    onAnnouncement: (announcement) => send('announcement', announcement)
  });
}

function openConfiguredRole() {
  const settings = loadSettings();
  if (settings.role === 'master') startMaster().catch((error) => send('app-error', error.message));
  if (settings.role === 'slave') {
    try {
      const device = decryptDeviceSettings(settings);
      if (device) startDevice(device);
    } catch (error) {
      send('app-error', error.message);
    }
  }
}

app.whenReady().then(() => {
  createWindow();
  openConfiguredRole();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (stopDeviceConnection) stopDeviceConnection();
  if (masterServer) masterServer.stop().catch((error) => console.error('Master server shutdown failed:', error));
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
