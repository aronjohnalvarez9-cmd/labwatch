const { app, BrowserWindow, ipcMain, safeStorage, screen } = require('electron');
const os = require('node:os');
const path = require('node:path');
const { createMasterServer } = require('./master-server');
const { enroll, connect, pinnedRequest } = require('./device-client');
const { createMasterDiscoveryResponder, discoverMasters } = require('./discovery');
const { applyRemoteControl, releaseRemoteButtons } = require('./remote-control');
const { runSystemAction } = require('./system-actions');
const { readJson, writeJson } = require('./store');

let mainWindow;
let masterServer;
let masterDiscovery;
let masterDiscoveryStart;
let stopDeviceConnection;
let deviceConnection;
let activeDeviceRemoteSession;
let remoteIndicatorWindow;
let stopMasterDiscovery;
let deviceConnectionStatus = { connected: false, error: null };
let discoveryGeneration = 0;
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

function closeRemoteIndicator() {
  const indicator = remoteIndicatorWindow;
  remoteIndicatorWindow = undefined;
  if (indicator && !indicator.isDestroyed()) indicator.close();
}

function showRemoteIndicator() {
  if (!activeDeviceRemoteSession || activeDeviceRemoteSession.status !== 'active') {
    closeRemoteIndicator();
    return;
  }
  const indicator = remoteIndicatorWindow;
  if (indicator && !indicator.isDestroyed()) {
    if (!indicator.webContents.isLoading()) {
      indicator.webContents.send('remote-indicator-update', {
        sessionId: activeDeviceRemoteSession.id,
        masterUsername: activeDeviceRemoteSession.masterUsername
      });
    }
    return;
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  remoteIndicatorWindow = new BrowserWindow({
    width: 430,
    height: 145,
    x: display.workArea.x + Math.max(0, display.workArea.width - 454),
    y: display.workArea.y + 24,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    title: 'HCC Remote session is active',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  const created = remoteIndicatorWindow;
  created.once('ready-to-show', () => {
    if (remoteIndicatorWindow !== created || created.isDestroyed() ||
      !activeDeviceRemoteSession || activeDeviceRemoteSession.status !== 'active') return;
    created.show();
    created.webContents.send('remote-indicator-update', {
      sessionId: activeDeviceRemoteSession.id,
      masterUsername: activeDeviceRemoteSession.masterUsername
    });
  });
  created.on('closed', () => {
    if (remoteIndicatorWindow === created) remoteIndicatorWindow = undefined;
    if (activeDeviceRemoteSession && activeDeviceRemoteSession.status === 'active') {
      stopLocalRemoteSession(activeDeviceRemoteSession.id);
    }
  });
  created.loadFile(path.join(__dirname, 'remote-indicator.html'));
}

function stopLocalRemoteSession(sessionId) {
  if (!activeDeviceRemoteSession || activeDeviceRemoteSession.id !== sessionId || !deviceConnection) {
    return { stopped: false };
  }
  deviceConnection.sendMessage({ type: 'remote-session-ended', sessionId });
  activeDeviceRemoteSession = undefined;
  releaseLocalRemoteInput();
  closeRemoteIndicator();
  send('remote-session-ended', { sessionId });
  return { stopped: true };
}

function releaseLocalRemoteInput() {
  try {
    releaseRemoteButtons();
  } catch (error) {
    send('app-error', `Could not release remote mouse input: ${error.message}`);
  }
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

async function startMaster() {
  if (!masterServer) {
    masterServer = createMasterServer({
      ...getMasterPaths(),
      host: getLanAddress(),
      onDevicesChanged: (devices) => send('devices-changed', devices),
      onDeviceActionResult: (result) => send('device-action-result', result)
    });
  }
  const server = await masterServer.start();
  if (!masterDiscovery && !masterDiscoveryStart) {
    const discovery = createMasterDiscoveryResponder({
      address: server.address,
      httpPort: server.port,
      onError: (error) => send('app-error', `Master discovery failed: ${error.message}`)
    });
    masterDiscoveryStart = discovery.start()
      .then(() => { masterDiscovery = discovery; })
      .catch(async (error) => {
        await discovery.stop();
        send('app-error', `Master is running, but LAN discovery could not start: ${error.message}`);
      })
      .finally(() => { masterDiscoveryStart = undefined; });
  }
  if (masterDiscoveryStart) await masterDiscoveryStart;
  return server;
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
      connectionStatus: deviceConnectionStatus,
      pendingRemoteSession: activeDeviceRemoteSession && activeDeviceRemoteSession.status === 'pending'
        ? {
          sessionId: activeDeviceRemoteSession.id,
          masterUsername: activeDeviceRemoteSession.masterUsername
        }
        : null,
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

ipcMain.handle('request-device-action', async (_event, input) => {
  const server = await startMaster();
  const route = `/api/devices/${encodeURIComponent(input.deviceId)}/actions`;
  return pinnedRequest(
    masterEndpoint(server, route),
    server.fingerprint,
    'POST',
    { action: input.action },
    input.token
  );
});

ipcMain.handle('get-device-action-log', async (_event, token) => {
  const server = await startMaster();
  return pinnedRequest(masterEndpoint(server, '/api/device-actions'), server.fingerprint, 'GET', undefined, token);
});

ipcMain.handle('request-remote-session', async (_event, input) => {
  const device = await startMaster();
  return pinnedRequest(
    masterEndpoint(device, '/api/remote-sessions'),
    device.fingerprint,
    'POST',
    { deviceId: input.deviceId },
    input.token
  );
});

ipcMain.handle('get-remote-session', async (_event, token) => {
  const server = await startMaster();
  return pinnedRequest(masterEndpoint(server, '/api/remote-sessions'), server.fingerprint, 'GET', undefined, token);
});

ipcMain.handle('get-remote-session-frame', async (_event, input) => {
  const server = await startMaster();
  const route = `/api/remote-sessions/${encodeURIComponent(input.sessionId)}/frame`;
  return pinnedRequest(masterEndpoint(server, route), server.fingerprint, 'GET', undefined, input.token);
});

ipcMain.handle('send-remote-control', async (_event, input) => {
  const server = await startMaster();
  const route = `/api/remote-sessions/${encodeURIComponent(input.sessionId)}/control`;
  return pinnedRequest(masterEndpoint(server, route), server.fingerprint, 'POST', input.control, input.token);
});

ipcMain.handle('stop-remote-session', async (_event, input) => {
  const server = await startMaster();
  const route = `/api/remote-sessions/${encodeURIComponent(input.sessionId)}/stop`;
  return pinnedRequest(masterEndpoint(server, route), server.fingerprint, 'POST', {}, input.token);
});

ipcMain.handle('get-remote-session-log', async (_event, token) => {
  const server = await startMaster();
  return pinnedRequest(masterEndpoint(server, '/api/remote-session-log'), server.fingerprint, 'GET', undefined, token);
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

ipcMain.handle('start-master-discovery', async () => {
  if (stopMasterDiscovery) {
    stopMasterDiscovery();
    stopMasterDiscovery = undefined;
  }
  const generation = ++discoveryGeneration;
  const pending = discoverMasters({
    onMasters: (masters) => send('masters-discovered', masters),
    onError: (error) => send('discovery-error', `LAN discovery failed: ${error.message}`)
  });
  const stop = await pending;
  if (generation !== discoveryGeneration) {
    stop();
    return { started: false };
  }
  stopMasterDiscovery = stop;
  return { started: true };
});

ipcMain.handle('stop-master-discovery', () => {
  discoveryGeneration += 1;
  if (stopMasterDiscovery) {
    stopMasterDiscovery();
    stopMasterDiscovery = undefined;
  }
  return { stopped: true };
});

ipcMain.handle('respond-remote-session', (_event, input) => {
  if (!input || typeof input.sessionId !== 'string' || typeof input.accepted !== 'boolean' ||
    !activeDeviceRemoteSession || activeDeviceRemoteSession.id !== input.sessionId ||
    activeDeviceRemoteSession.status !== 'pending' || !deviceConnection) {
    throw new Error('This remote session request is no longer available.');
  }
  if (input.accepted) {
    if (!deviceConnection.sendMessage({ type: 'remote-session-accepted', sessionId: input.sessionId })) {
      throw new Error('The connection to the master was lost. Try again when it reconnects.');
    }
    activeDeviceRemoteSession.status = 'active';
    showRemoteIndicator();
  } else {
    if (!deviceConnection.sendMessage({ type: 'remote-session-denied', sessionId: input.sessionId })) {
      throw new Error('The connection to the master was lost before your response could be sent.');
    }
    activeDeviceRemoteSession = undefined;
  }
  return { accepted: input.accepted };
});

ipcMain.handle('stop-local-remote-session', (_event, sessionId) => {
  return stopLocalRemoteSession(sessionId);
});

ipcMain.on('remote-session-frame', (_event, input) => {
  if (!input || typeof input.sessionId !== 'string' || typeof input.jpeg !== 'string' ||
    input.jpeg.length > 700000 || !activeDeviceRemoteSession ||
    activeDeviceRemoteSession.id !== input.sessionId ||
    activeDeviceRemoteSession.status !== 'active' || !deviceConnection) return;
  const match = input.jpeg.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return;
  const frame = Buffer.from(match[1], 'base64');
  if (frame.length < 4 || frame.length > 512 * 1024 ||
    frame[0] !== 0xff || frame[1] !== 0xd8 || frame[frame.length - 2] !== 0xff || frame[frame.length - 1] !== 0xd9) return;
  deviceConnection.sendFrame(frame);
});

function startDevice(device) {
  if (stopDeviceConnection) stopDeviceConnection();
  activeDeviceRemoteSession = undefined;
  deviceConnectionStatus = { connected: false, error: null };
  deviceConnection = connect({
    ...device,
    onStatus: (status) => {
      deviceConnectionStatus = status;
      send('connection-status', status);
    },
    onAnnouncement: (announcement) => send('announcement', announcement),
    onRemoteSessionRequest: (message) => {
      if (activeDeviceRemoteSession) {
        deviceConnection.sendMessage({ type: 'remote-session-denied', sessionId: message.sessionId });
        return;
      }
      activeDeviceRemoteSession = {
        id: message.sessionId,
        status: 'pending',
        masterUsername: message.masterUsername
      };
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
      send('remote-session-request', {
        sessionId: message.sessionId,
        masterUsername: message.masterUsername
      });
    },
    onRemoteSessionEnded: (message) => {
      if (!activeDeviceRemoteSession ||
        (message.sessionId && message.sessionId !== activeDeviceRemoteSession.id)) return;
      activeDeviceRemoteSession = undefined;
      releaseLocalRemoteInput();
      closeRemoteIndicator();
      send('remote-session-ended', message);
    },
    onRemoteControl: (message) => {
      if (!activeDeviceRemoteSession || activeDeviceRemoteSession.status !== 'active' ||
        message.sessionId !== activeDeviceRemoteSession.id) return;
      try {
        applyRemoteControl(message.input);
      } catch (error) {
        send('app-error', `Remote control failed: ${error.message}`);
      }
    },
    onDeviceAction: async (message) => {
      if (!/^[0-9a-f-]{36}$/i.test(message.requestId) ||
        !['lock-screen', 'power-off'].includes(message.action)) return;
      if (message.action === 'power-off') {
        send('device-action-notice', {
          action: message.action,
          message: process.platform === 'win32'
            ? 'The master scheduled this computer to shut down in 60 seconds.'
            : 'The master requested that this computer shut down.'
        });
      } else {
        send('device-action-notice', {
          action: message.action,
          message: 'The master locked this computer.'
        });
      }
      try {
        const result = await runSystemAction(message.action);
        deviceConnection.sendMessage({
          type: 'device-action-result',
          requestId: message.requestId,
          action: message.action,
          status: 'succeeded',
          message: result.scheduledInSeconds
            ? `Shutdown scheduled in ${result.scheduledInSeconds} seconds.`
            : result.action === 'power-off'
              ? 'Shutdown request sent to macOS.'
              : 'Action completed.'
        });
      } catch (error) {
        deviceConnection.sendMessage({
          type: 'device-action-result',
          requestId: message.requestId,
          action: message.action,
          status: 'failed',
          message: error.message
        });
        send('app-error', `Could not complete the master-requested action: ${error.message}`);
      }
    }
  });
  stopDeviceConnection = deviceConnection.stop;
}

function openConfiguredRole() {
  const settings = loadSettings();
  app.setLoginItemSettings({ openAtLogin: settings.autoStart !== false });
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
  if (activeDeviceRemoteSession && deviceConnection) {
    deviceConnection.sendMessage({
      type: 'remote-session-ended',
      sessionId: activeDeviceRemoteSession.id
    });
  }
  activeDeviceRemoteSession = undefined;
  releaseLocalRemoteInput();
  closeRemoteIndicator();
  if (stopDeviceConnection) stopDeviceConnection();
  discoveryGeneration += 1;
  if (stopMasterDiscovery) stopMasterDiscovery();
  if (masterDiscovery) masterDiscovery.stop().catch((error) => console.error('Master discovery shutdown failed:', error));
  if (masterServer) masterServer.stop().catch((error) => console.error('Master server shutdown failed:', error));
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
