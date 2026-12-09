const https = require('node:https');
const WebSocket = require('ws');
const { sameFingerprint } = require('./security');

function normalizeBaseUrl(address) {
  const input = address.includes('://') ? address : `https://${address}`;
  const parsed = new URL(input);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Enter a master hostname or IP address, not a URL path.');
  }
  parsed.port = parsed.port || '45821';
  return parsed;
}

function pinnedRequest(url, fingerprint, method, body, token) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    let pinError;
    const request = https.request(url, {
      method,
      agent: false,
      rejectUnauthorized: false,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {})
      }
    }, (response) => {
      let responseBody = '';
      response.on('data', (chunk) => { responseBody += chunk; });
      response.on('end', () => {
        let result;
        try {
          result = JSON.parse(responseBody);
        } catch {
          reject(new Error('Master returned an invalid response.'));
          return;
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(result.error || `Master returned HTTP ${response.statusCode}.`));
          return;
        }
        resolve(result);
      });
    });
    request.on('socket', (socket) => {
      socket.once('secureConnect', () => {
        const actual = socket.getPeerCertificate().fingerprint256;
        if (!sameFingerprint(actual, fingerprint)) {
          pinError = new Error('Master certificate fingerprint does not match. Copy the SHA-256 fingerprint from the master and verify the master address with the lab administrator.');
          request.destroy();
          return;
        }
        if (payload) request.end(payload);
        else request.end();
      });
    });
    request.on('error', (error) => reject(pinError || error));
  });
}

async function enroll({ address, fingerprint, code, name, platform }) {
  const base = normalizeBaseUrl(address);
  const response = await pinnedRequest(new URL('/api/enroll', base), fingerprint, 'POST', {
    code: code.replace(/\s/g, ''),
    name,
    platform
  });
  return {
    address: base.host,
    fingerprint,
    deviceId: response.deviceId,
    token: response.deviceToken
  };
}

function connect({
  address,
  fingerprint,
  deviceId,
  token,
  onStatus,
  onAnnouncement,
  onRemoteSessionRequest = () => {},
  onRemoteSessionEnded = () => {},
  onRemoteControl = () => {},
  onDeviceAction = () => {}
}) {
  let stopped = false;
  let socket;
  let retryTimer;
  let attempt = 0;

  function open() {
    if (stopped) return;
    let url;
    try {
      url = normalizeBaseUrl(address);
      url.protocol = 'wss:';
      url.pathname = '/live';
    } catch (error) {
      onStatus({ connected: false, error: error.message });
      return;
    }
    socket = new WebSocket(url, { rejectUnauthorized: false, maxPayload: 2048 });
    socket.once('open', () => {
      const actual = socket._socket.getPeerCertificate().fingerprint256;
      if (!sameFingerprint(actual, fingerprint)) {
        socket.close();
        onStatus({ connected: false, error: 'Master certificate fingerprint does not match. Verify the master address and SHA-256 fingerprint with the lab administrator.' });
        return;
      }
      attempt = 0;
      socket.send(JSON.stringify({ type: 'authenticate', deviceId, token }));
      onStatus({ connected: true });
    });
    socket.on('message', (raw) => {
      try {
        const message = JSON.parse(raw.toString());
        if (message.type === 'announcement' && typeof message.message === 'string') onAnnouncement(message);
        if (message.type === 'remote-session-request' && typeof message.sessionId === 'string') onRemoteSessionRequest(message);
        if (message.type === 'remote-session-ended' && typeof message.sessionId === 'string') onRemoteSessionEnded(message);
        if (message.type === 'remote-control' && typeof message.sessionId === 'string') onRemoteControl(message);
        if (message.type === 'device-action' && typeof message.requestId === 'string') onDeviceAction(message);
      } catch {
        onStatus({ connected: false, error: 'Received an invalid message from master.' });
      }
    });
    socket.on('error', () => {});
    socket.once('close', (code) => {
      onStatus({ connected: false, error: code === 4003 ? 'This computer is no longer enrolled. Ask the administrator for a new code.' : null });
      onRemoteSessionEnded({ sessionId: null, reason: 'Connection to master was lost.' });
      if (!stopped && code !== 4003) {
        const delay = Math.min(1000 * (2 ** attempt), 30000);
        attempt = Math.min(attempt + 1, 5);
        retryTimer = setTimeout(open, delay);
      }
    });
  }

  open();
  return {
    sendMessage(message) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    sendFrame(frame) {
      if (!socket || socket.readyState !== WebSocket.OPEN || !Buffer.isBuffer(frame) ||
        socket.bufferedAmount > 1024 * 1024) return false;
      socket.send(frame);
      return true;
    },
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Client stopped');
    }
  };
}

module.exports = { enroll, connect, normalizeBaseUrl, pinnedRequest };
