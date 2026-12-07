const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const selfsigned = require('selfsigned');
const { WebSocket, WebSocketServer } = require('ws');
const { hashPassword, verifyPassword, sha256, verifySha256 } = require('./security');
const { readJson, writeJson } = require('./store');

const PORT = 45821;
const MAX_BODY_BYTES = 16 * 1024;
const PAIRING_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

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

function createMasterServer({ dataPath, certificatePath, keyPath, host = '127.0.0.1', onDevicesChanged = () => {} }) {
  const database = readJson(dataPath, { admin: null, devices: [], pairingCodes: [] });
  database.devices = Array.isArray(database.devices) ? database.devices : [];
  database.pairingCodes = Array.isArray(database.pairingCodes) ? database.pairingCodes : [];
  const sessions = new Map();
  const onlineDevices = new Map();
  const failureWindows = new Map();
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
    const expiresAt = sessions.get(token);
    if (!token || !expiresAt || expiresAt <= Date.now()) {
      sessions.delete(token);
      return false;
    }
    return true;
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
        for (const [session, expiresAt] of sessions) {
          if (expiresAt <= Date.now()) sessions.delete(session);
        }
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, Date.now() + SESSION_TTL_MS);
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
    websocketServer = new WebSocketServer({ noServer: true, maxPayload: 2048 });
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
      const timeout = setTimeout(() => socket.close(4001, 'Authentication required'), 5000);
      socket.on('message', (raw) => {
        if (authenticated) return;
        try {
          const message = JSON.parse(raw.toString());
          if (message.type !== 'authenticate' || typeof message.deviceId !== 'string' || typeof message.token !== 'string') {
            socket.close(4002, 'Invalid authentication message');
            return;
          }
          const device = database.devices.find((entry) => entry.id === message.deviceId);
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
