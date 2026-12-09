const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const selfsigned = require('selfsigned');
const { WebSocket, WebSocketServer } = require('ws');
const { hashPassword, verifyPassword, sha256, verifySha256 } = require('./security');
const { isValidRemoteControl } = require('./remote-control');
const { readJson, writeJson } = require('./store');

const PORT = 45821;
const MAX_BODY_BYTES = 16 * 1024;
const PAIRING_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const REMOTE_APPROVAL_TTL_MS = 60 * 1000;
const MAX_REMOTE_FRAME_BYTES = 512 * 1024;
const MAX_REMOTE_LOG_ENTRIES = 200;
const MAX_DEVICE_ACTION_LOG_ENTRIES = 100;
const DEVICE_ACTION_TIMEOUT_MS = 60 * 1000;

function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function isLocalMaster(address, host) {
  const normalized = address.replace(/^::ffff:/, '');
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.') || normalized === host;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body is too large'), { status: 413 }));
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    request.on('error', reject);
  });
}

function createMasterServer({
  dataPath,
  certificatePath,
  keyPath,
  host = '127.0.0.1',
  onDevicesChanged = () => {},
  onDeviceActionResult = () => {}
}) {
  const database = readJson(dataPath, { admin: null, devices: [], pairingCodes: [] });
  database.devices = Array.isArray(database.devices) ? database.devices : [];
  database.pairingCodes = Array.isArray(database.pairingCodes) ? database.pairingCodes : [];
  database.remoteSessionLog = Array.isArray(database.remoteSessionLog) ? database.remoteSessionLog : [];
  database.deviceActionLog = Array.isArray(database.deviceActionLog) ? database.deviceActionLog : [];
  const sessions = new Map();
  const onlineDevices = new Map();
  const failureWindows = new Map();
  const deviceActionTimers = new Map();
  let remoteSession;
  let fingerprint;
  let server;
  let websocketServer;
  let heartbeatInterval;

  function persist() {
    writeJson(dataPath, database);
  }

  function rateLimited(ip) {
    const now = Date.now();
    const current = failureWindows.get(ip);
    if (!current || now - current.since > 10 * 60 * 1000) {
      failureWindows.set(ip, { since: now, failures: 0 });
      return false;
    }
    return current.failures >= 5;
  }

  function recordFailure(ip) {
    const current = failureWindows.get(ip);
    if (current) current.failures += 1;
    else failureWindows.set(ip, { since: Date.now(), failures: 1 });
  }

  function getAdminSession(request) {
    const token = (request.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const session = sessions.get(token);
    if (!token || !session || session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return null;
    }
    return session;
  }

  function logRemoteSession(event, session) {
    database.remoteSessionLog.push({
      at: new Date().toISOString(),
      event,
      sessionId: session.id,
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      username: session.username
    });
    database.remoteSessionLog = database.remoteSessionLog.slice(-MAX_REMOTE_LOG_ENTRIES);
    persist();
  }

  function publicRemoteSession(session) {
    if (!session) return null;
    return {
      id: session.id,
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      status: session.status,
      requestedAt: session.requestedAt,
      acceptedAt: session.acceptedAt || null,
      endedAt: session.endedAt || null,
      reason: session.reason || null
    };
  }

  function endRemoteSession(status, reason, notifyDevice = true) {
    if (!remoteSession || !['pending', 'active'].includes(remoteSession.status)) return;
    clearTimeout(remoteSession.approvalTimer);
    remoteSession.status = status;
    remoteSession.reason = reason;
    remoteSession.endedAt = new Date().toISOString();
    remoteSession.frame = null;
    if (notifyDevice) {
      const socket = onlineDevices.get(remoteSession.deviceId);
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'remote-session-ended', sessionId: remoteSession.id }));
      }
    }
    logRemoteSession(status, remoteSession);
  }

  function publicDevices() {
    return database.devices.map(({ id, name, platform, createdAt, lastSeen }) => ({
      id,
      name,
      platform,
      createdAt,
      lastSeen,
      online: onlineDevices.has(id)
    })).sort((a, b) => a.name.localeCompare(b.name));
  }

  function publicDeviceAction(action) {
    return {
      requestId: action.requestId,
      deviceId: action.deviceId,
      deviceName: action.deviceName,
      username: action.username,
      action: action.action,
      status: action.status,
      message: action.message || null,
      requestedAt: action.requestedAt,
      completedAt: action.completedAt || null
    };
  }

  function logDeviceAction(action) {
    database.deviceActionLog.push(action);
    database.deviceActionLog = database.deviceActionLog.slice(-MAX_DEVICE_ACTION_LOG_ENTRIES);
    persist();
  }

  function finishDeviceAction(requestId, device, actionName, status, message) {
    const action = database.deviceActionLog.find((entry) => entry.requestId === requestId);
    if (!action || action.status !== 'pending' || action.deviceId !== device.id ||
      action.action !== actionName) return;
    clearTimeout(deviceActionTimers.get(requestId));
    deviceActionTimers.delete(requestId);
    action.status = status;
    action.message = typeof message === 'string' ? message.slice(0, 240) : null;
    action.completedAt = new Date().toISOString();
    persist();
    onDeviceActionResult(publicDeviceAction(action));
  }

  async function handleRequest(request, response) {
    const url = new URL(request.url, 'https://localhost');
    const ip = request.socket.remoteAddress || 'unknown';
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return sendJson(response, 200, { ok: true, service: 'HCC Remote' });
      }

      if (request.method === 'POST' && url.pathname === '/api/setup') {
        if (!isLocalMaster(ip, host)) return sendJson(response, 403, { error: 'Create the master account on the master computer.' });
        if (database.admin) return sendJson(response, 409, { error: 'Master account is already configured.' });
        const body = await readBody(request);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username) || password.length < 12 || password.length > 200) {
          return sendJson(response, 400, { error: 'Use a 3–32 character username and a 12–200 character password.' });
        }
        const recoveryCode = crypto.randomBytes(16).toString('hex').toUpperCase();
        database.admin = { username, ...hashPassword(password), recoveryHash: sha256(recoveryCode) };
        persist();
        return sendJson(response, 201, { ok: true, recoveryCode });
      }

      if (request.method === 'POST' && url.pathname === '/api/login') {
        if (rateLimited(ip)) return sendJson(response, 429, { error: 'Too many attempts. Try again in 10 minutes.' });
        const body = await readBody(request);
        const password = typeof body.password === 'string' && body.password.length <= 200 ? body.password : '';
        if (!database.admin || body.username !== database.admin.username || !verifyPassword(password, database.admin)) {
          recordFailure(ip);
          return sendJson(response, 401, { error: 'Incorrect username or password.' });
        }
        failureWindows.delete(ip);
        for (const [session, value] of sessions) {
          if (value.expiresAt <= Date.now()) sessions.delete(session);
        }
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS, username: database.admin.username });
        return sendJson(response, 200, { token, username: database.admin.username });
      }

      if (request.method === 'POST' && url.pathname === '/api/recover') {
        if (rateLimited(ip)) return sendJson(response, 429, { error: 'Too many recovery attempts. Try again in 10 minutes.' });
        const body = await readBody(request);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const recoveryCode = typeof body.recoveryCode === 'string'
          ? body.recoveryCode.replace(/[\s-]/g, '').toUpperCase()
          : '';
        const password = typeof body.newPassword === 'string' ? body.newPassword : '';
        if (password.length < 12 || password.length > 200) {
          return sendJson(response, 400, { error: 'New password must be 12–200 characters.' });
        }
        if (!database.admin ||
          username !== database.admin.username ||
          !verifySha256(recoveryCode, database.admin.recoveryHash)) {
          recordFailure(ip);
          return sendJson(response, 401, { error: 'Username or recovery code is invalid.' });
        }
        database.admin = {
          username: database.admin.username,
          ...hashPassword(password),
          recoveryHash: null
        };
        sessions.clear();
        failureWindows.delete(ip);
        persist();
        return sendJson(response, 200, { ok: true });
      }

      if (request.method === 'POST' && url.pathname === '/api/recovery-codes') {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        const recoveryCode = crypto.randomBytes(16).toString('hex').toUpperCase();
        database.admin.recoveryHash = sha256(recoveryCode);
        persist();
        return sendJson(response, 201, { recoveryCode });
      }

      if (request.method === 'POST' && url.pathname === '/api/enroll') {
        if (rateLimited(ip)) return sendJson(response, 429, { error: 'Too many pairing attempts. Try again in 10 minutes.' });
        const body = await readBody(request);
        const now = Date.now();
        database.pairingCodes = database.pairingCodes.filter((entry) => entry.expiresAt > now);
        const code = String(body.code || '').replace(/\s/g, '').toUpperCase();
        const pairingIndex = database.pairingCodes.findIndex((entry) => entry.hash === sha256(code));
        if (pairingIndex === -1) {
          recordFailure(ip);
          return sendJson(response, 401, { error: 'Pairing code is invalid or expired.' });
        }
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const platform = typeof body.platform === 'string' ? body.platform.slice(0, 40) : 'Unknown';
        if (!/^[\p{L}\p{N} ._-]{1,48}$/u.test(name)) {
          return sendJson(response, 400, { error: 'Computer name must be 1–48 letters, numbers, spaces, dots, underscores, or hyphens.' });
        }
        database.pairingCodes.splice(pairingIndex, 1);
        const deviceToken = crypto.randomBytes(32).toString('hex');
        const device = {
          id: crypto.randomUUID(),
          name,
          platform,
          createdAt: new Date().toISOString(),
          lastSeen: null,
          tokenHash: sha256(deviceToken)
        };
        failureWindows.delete(ip);
        database.devices.push(device);
        persist();
        onDevicesChanged(publicDevices());
        return sendJson(response, 201, { deviceId: device.id, deviceToken });
      }

      if (request.method === 'GET' && url.pathname === '/api/devices') {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        return sendJson(response, 200, { devices: publicDevices() });
      }

      const deviceActionMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})\/actions$/i);
      if (deviceActionMatch && request.method === 'POST') {
        const admin = getAdminSession(request);
        if (!admin) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || !['lock-screen', 'power-off'].includes(body.action)) {
          return sendJson(response, 400, { error: 'Choose a supported action: lock screen or power off.' });
        }
        const device = database.devices.find((entry) => entry.id === deviceActionMatch[1]);
        const socket = device && onlineDevices.get(device.id);
        if (!device || !socket || socket.readyState !== WebSocket.OPEN) {
          return sendJson(response, 409, { error: 'This lab computer is offline.' });
        }
        if (!/^(win32|darwin)\b/i.test(device.platform)) {
          return sendJson(response, 400, { error: 'Lock and power-off actions are supported on Windows and macOS lab computers only.' });
        }
        if (remoteSession && remoteSession.deviceId === device.id &&
          ['pending', 'active'].includes(remoteSession.status)) {
          return sendJson(response, 409, { error: 'End the attended screen session before sending a computer action.' });
        }
        if (database.deviceActionLog.some((entry) => entry.deviceId === device.id && entry.status === 'pending')) {
          return sendJson(response, 409, { error: 'A computer action is already waiting for this lab PC.' });
        }
        const action = {
          requestId: crypto.randomUUID(),
          deviceId: device.id,
          deviceName: device.name,
          username: admin.username,
          action: body.action,
          status: 'pending',
          requestedAt: new Date().toISOString()
        };
        logDeviceAction(action);
        const timer = setTimeout(() => {
          finishDeviceAction(action.requestId, device, action.action, 'unconfirmed', 'The lab PC did not confirm the action.');
        }, DEVICE_ACTION_TIMEOUT_MS);
        deviceActionTimers.set(action.requestId, timer);
        try {
          socket.send(JSON.stringify({
            type: 'device-action',
            requestId: action.requestId,
            action: action.action
          }), (error) => {
            if (error) finishDeviceAction(action.requestId, device, action.action, 'failed', 'Could not deliver the action to the lab PC.');
          });
        } catch {
          finishDeviceAction(action.requestId, device, action.action, 'failed', 'Could not deliver the action to the lab PC.');
          return sendJson(response, 409, { error: 'Could not deliver the action to the lab PC.' });
        }
        return sendJson(response, 202, { action: publicDeviceAction(action) });
      }

      if (request.method === 'GET' && url.pathname === '/api/device-actions') {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        return sendJson(response, 200, {
          actions: database.deviceActionLog.slice(-30).reverse().map(publicDeviceAction)
        });
      }

      if (request.method === 'POST' && url.pathname === '/api/remote-sessions') {
        const admin = getAdminSession(request);
        if (!admin) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        const body = await readBody(request);
        const device = database.devices.find((entry) => entry.id === body.deviceId);
        const socket = device && onlineDevices.get(device.id);
        if (!device || !socket || socket.readyState !== WebSocket.OPEN) {
          return sendJson(response, 409, { error: 'This lab computer is offline.' });
        }
        if (remoteSession && ['pending', 'active'].includes(remoteSession.status)) {
          return sendJson(response, 409, { error: 'Another remote session is already pending or active.' });
        }
        remoteSession = {
          id: crypto.randomUUID(),
          deviceId: device.id,
          deviceName: device.name,
          username: admin.username,
          status: 'pending',
          requestedAt: new Date().toISOString(),
          frame: null,
          lastFrameAt: 0,
          controlTimes: []
        };
        logRemoteSession('requested', remoteSession);
        const sessionId = remoteSession.id;
        remoteSession.approvalTimer = setTimeout(() => {
          endRemoteSession('expired', 'Local approval timed out.');
        }, REMOTE_APPROVAL_TTL_MS);
        try {
          socket.send(JSON.stringify({
            type: 'remote-session-request',
            sessionId: remoteSession.id,
            masterUsername: admin.username
          }), (error) => {
            if (error && remoteSession && remoteSession.id === sessionId) {
              endRemoteSession('disconnected', 'The lab computer disconnected.', false);
            }
          });
        } catch {
          endRemoteSession('disconnected', 'The lab computer disconnected.', false);
          return sendJson(response, 409, { error: 'The lab computer disconnected.' });
        }
        return sendJson(response, 201, { session: publicRemoteSession(remoteSession) });
      }

      if (request.method === 'GET' && url.pathname === '/api/remote-sessions') {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        return sendJson(response, 200, { session: publicRemoteSession(remoteSession) });
      }

      if (request.method === 'GET' && url.pathname === '/api/remote-session-log') {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        return sendJson(response, 200, { entries: database.remoteSessionLog.slice(-50).reverse() });
      }

      const remoteFrameMatch = url.pathname.match(/^\/api\/remote-sessions\/([0-9a-f-]{36})\/frame$/i);
      if (request.method === 'GET' && remoteFrameMatch) {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        const current = remoteSession;
        if (!current || current.id !== remoteFrameMatch[1] || current.status !== 'active') {
          return sendJson(response, 409, { error: 'No active remote session.' });
        }
        if (!current.frame || Date.now() - Date.parse(current.frameAt) > 3000) {
          return sendJson(response, 200, { frame: null });
        }
        return sendJson(response, 200, {
          frame: current.frame.toString('base64'),
          capturedAt: current.frameAt
        });
      }

      const remoteSessionMatch = url.pathname.match(/^\/api\/remote-sessions\/([0-9a-f-]{36})\/(stop|control)$/i);
      if (remoteSessionMatch && request.method === 'POST') {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        const current = remoteSession;
        if (!current || current.id !== remoteSessionMatch[1]) {
          return sendJson(response, 404, { error: 'Remote session not found.' });
        }
        if (remoteSessionMatch[2] === 'stop') {
          endRemoteSession('ended', 'Master ended the session.');
          return sendJson(response, 200, { session: publicRemoteSession(current) });
        }
        const input = await readBody(request);
        if (current.status !== 'active' || !isValidRemoteControl(input)) {
          return sendJson(response, 400, { error: 'Remote control input is invalid or the session is not active.' });
        }
        const now = Date.now();
        current.controlTimes = current.controlTimes.filter((at) => now - at < 1000);
        if (current.controlTimes.length >= 30) {
          return sendJson(response, 429, { error: 'Remote control is being sent too quickly. Try again.' });
        }
        current.controlTimes.push(now);
        const socket = onlineDevices.get(current.deviceId);
        if (!socket || socket.readyState !== WebSocket.OPEN) {
          endRemoteSession('disconnected', 'The lab computer disconnected.', false);
          return sendJson(response, 409, { error: 'The lab computer disconnected.' });
        }
        socket.send(JSON.stringify({
          type: 'remote-control',
          sessionId: current.id,
          input
        }));
        return sendJson(response, 200, { ok: true });
      }

      if (request.method === 'POST' && url.pathname === '/api/pairing-codes') {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        const code = crypto.randomBytes(5).toString('hex').toUpperCase();
        const expiresAt = Date.now() + PAIRING_TTL_MS;
        database.pairingCodes = database.pairingCodes.filter((entry) => entry.expiresAt > Date.now());
        database.pairingCodes.push({ hash: sha256(code), expiresAt });
        persist();
        return sendJson(response, 201, { code, expiresAt });
      }

      if (request.method === 'POST' && url.pathname === '/api/announcements') {
        if (!getAdminSession(request)) return sendJson(response, 401, { error: 'Sign in again to continue.' });
        const body = await readBody(request);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        if (!message || message.length > 500) return sendJson(response, 400, { error: 'Announcement must contain 1–500 characters.' });
        let delivered = 0;
        for (const socket of onlineDevices.values()) {
            if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'announcement', message, sentAt: new Date().toISOString() }));
            delivered += 1;
          }
        }
        return sendJson(response, 200, { delivered });
      }

      return sendJson(response, 404, { error: 'Not found.' });
    } catch (error) {
      if (!response.headersSent && !response.destroyed) {
        sendJson(response, error.status || 500, { error: error.status ? error.message : 'The master server could not complete the request.' });
      }
    }
  }

  async function start() {
    if (server) return { address: host, port: PORT, fingerprint };
    if (!fs.existsSync(certificatePath) || !fs.existsSync(keyPath)) {
      const generated = await selfsigned.generate([{ name: 'commonName', value: os.hostname() }], {
        keySize: 2048,
        algorithm: 'sha256',
        days: 3650,
        extensions: [
          { name: 'basicConstraints', cA: true },
          { name: 'keyUsage', keyCertSign: true, digitalSignature: true, keyEncipherment: true },
          { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 2, value: os.hostname() }] }
        ]
      });
      fs.mkdirSync(require('node:path').dirname(certificatePath), { recursive: true });
      fs.writeFileSync(certificatePath, generated.cert, { mode: 0o600 });
      fs.writeFileSync(keyPath, generated.private, { mode: 0o600 });
    }
    const certificate = new crypto.X509Certificate(fs.readFileSync(certificatePath));
    fingerprint = certificate.fingerprint256;
    server = https.createServer({
      cert: fs.readFileSync(certificatePath),
      key: fs.readFileSync(keyPath),
      minVersion: 'TLSv1.2'
    }, handleRequest);
    websocketServer = new WebSocketServer({ noServer: true, maxPayload: MAX_REMOTE_FRAME_BYTES });
    server.on('upgrade', (request, socket, head) => {
      if (request.url !== '/live') {
        socket.destroy();
        return;
      }
      websocketServer.handleUpgrade(request, socket, head, (websocket) => {
        websocketServer.emit('connection', websocket);
      });
    });
    websocketServer.on('connection', (socket) => {
      let authenticated = false;
      let device;
      const timeout = setTimeout(() => socket.close(4001, 'Authentication required'), 5000);
      socket.on('message', (raw, isBinary) => {
        if (authenticated) {
          if (isBinary) {
            if (!remoteSession || remoteSession.deviceId !== device.id ||
              remoteSession.status !== 'active' || raw.length > MAX_REMOTE_FRAME_BYTES ||
              Date.now() - remoteSession.lastFrameAt < 400 ||
              raw.length < 4 || raw[0] !== 0xff || raw[1] !== 0xd8 ||
              raw[raw.length - 2] !== 0xff || raw[raw.length - 1] !== 0xd9) return;
            remoteSession.frame = Buffer.from(raw);
            remoteSession.frameAt = new Date().toISOString();
            remoteSession.lastFrameAt = Date.now();
            return;
          }
          if (raw.length > 2048) return;
          let message;
          try {
            message = JSON.parse(raw.toString());
          } catch {
            return;
          }
          if (message.type === 'device-action-result' &&
            typeof message.requestId === 'string' &&
            ['lock-screen', 'power-off'].includes(message.action) &&
            ['succeeded', 'failed'].includes(message.status)) {
            finishDeviceAction(
              message.requestId,
              device,
              message.action,
              message.status,
              message.message
            );
            return;
          }
          if (!remoteSession || message.sessionId !== remoteSession.id ||
            remoteSession.deviceId !== device.id) return;
          if (message.type === 'remote-session-accepted' && remoteSession.status === 'pending') {
            clearTimeout(remoteSession.approvalTimer);
            remoteSession.status = 'active';
            remoteSession.acceptedAt = new Date().toISOString();
            logRemoteSession('accepted', remoteSession);
          } else if (message.type === 'remote-session-denied' && remoteSession.status === 'pending') {
            clearTimeout(remoteSession.approvalTimer);
            remoteSession.status = 'denied';
            remoteSession.reason = 'The lab user declined the session.';
            remoteSession.endedAt = new Date().toISOString();
            logRemoteSession('denied', remoteSession);
          } else if (message.type === 'remote-session-ended' && remoteSession.status === 'active') {
            endRemoteSession('ended', 'Stopped by the lab user.', false);
          }
          return;
        }
        if (isBinary) {
          socket.close(4002, 'Authentication required');
          return;
        }
        try {
          const message = JSON.parse(raw.toString());
          if (message.type !== 'authenticate' || typeof message.deviceId !== 'string' || typeof message.token !== 'string') {
            socket.close(4002, 'Invalid authentication message');
            return;
          }
          device = database.devices.find((entry) => entry.id === message.deviceId);
          if (!device || sha256(message.token) !== device.tokenHash) {
            socket.close(4003, 'Authentication failed');
            return;
          }
          authenticated = true;
          clearTimeout(timeout);
          socket.isAlive = true;
          onlineDevices.set(device.id, socket);
          device.lastSeen = new Date().toISOString();
          persist();
          onDevicesChanged(publicDevices());
          socket.on('pong', () => {
            socket.isAlive = true;
            device.lastSeen = new Date().toISOString();
          });
          socket.on('close', () => {
            if (onlineDevices.get(device.id) === socket) {
              onlineDevices.delete(device.id);
              for (const action of database.deviceActionLog) {
                if (action.deviceId === device.id && action.status === 'pending') {
                  finishDeviceAction(
                    action.requestId,
                    device,
                    action.action,
                    'unconfirmed',
                    'The lab PC disconnected before confirming the action.'
                  );
                }
              }
              if (remoteSession && remoteSession.deviceId === device.id) {
                endRemoteSession('disconnected', 'The lab computer disconnected.', false);
              }
              onDevicesChanged(publicDevices());
            }
          });
        } catch {
          socket.close(4002, 'Invalid authentication message');
        }
      });
    });
    heartbeatInterval = setInterval(() => {
      for (const socket of onlineDevices.values()) {
        if (!socket.isAlive) {
          socket.terminate();
          continue;
        }
        socket.isAlive = false;
        socket.ping();
      }
    }, 20000);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    return { address: host, port: PORT, fingerprint };
  }

  async function stop() {
    if (!server) return;
    clearInterval(heartbeatInterval);
    let hasPendingActions = false;
    for (const action of database.deviceActionLog) {
      if (action.status !== 'pending') continue;
      clearTimeout(deviceActionTimers.get(action.requestId));
      deviceActionTimers.delete(action.requestId);
      action.status = 'unconfirmed';
      action.message = 'Master server stopped before the lab PC confirmed the action.';
      action.completedAt = new Date().toISOString();
      hasPendingActions = true;
    }
    if (hasPendingActions) persist();
    for (const timer of deviceActionTimers.values()) clearTimeout(timer);
    deviceActionTimers.clear();
    endRemoteSession('ended', 'Master server stopped.');
    for (const socket of onlineDevices.values()) socket.close(1001, 'Master shutting down');
    onlineDevices.clear();
    await new Promise((resolve, reject) => {
      websocketServer.close();
      server.close((error) => error ? reject(error) : resolve());
    });
    server = undefined;
    websocketServer = undefined;
  }

  return {
    start,
    stop,
    getDevices: publicDevices,
    isConfigured: () => Boolean(database.admin),
    hasRecoveryCode: () => Boolean(database.admin && database.admin.recoveryHash),
    getFingerprint: () => fingerprint,
    getPort: () => PORT
  };
}

module.exports = { createMasterServer, PORT, PAIRING_TTL_MS };
