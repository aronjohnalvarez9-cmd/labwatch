const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPassword, verifyPassword, sha256, verifySha256, sameFingerprint } = require('../src/security');
const { normalizeBaseUrl, pinnedRequest, enroll, connect } = require('../src/device-client');
const { createMasterServer } = require('../src/master-server');

async function waitForActionStatus(base, fingerprint, token, requestId, status) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const result = await pinnedRequest(`${base}/api/device-actions`, fingerprint, 'GET', undefined, token);
    const action = result.actions.find((entry) => entry.requestId === requestId);
    if (action && action.status === status) return action;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Device action did not reach status ${status}`);
}

test('master password hashes verify without storing the password', () => {
  const credentials = hashPassword('a sufficiently long password');
  assert.notEqual(credentials.hash, 'a sufficiently long password');
  assert.equal(verifyPassword('a sufficiently long password', credentials), true);
  assert.equal(verifyPassword('incorrect password', credentials), false);
});

test('recovery code hashes are checked without timing-sensitive string comparison', () => {
  const hash = sha256('A1B2C3');
  assert.equal(verifySha256('A1B2C3', hash), true);
  assert.equal(verifySha256('A1B2C4', hash), false);
  assert.equal(verifySha256(undefined, hash), false);
  assert.equal(verifySha256('A1B2C3', 'invalid'), false);
});

test('certificate fingerprint comparison ignores colon and letter casing', () => {
  const fingerprint = Buffer.alloc(32, 0xab).toString('hex').match(/.{2}/g).join(':');
  assert.equal(sameFingerprint(fingerprint, `SHA-256 fingerprint: ${fingerprint}`), true);
  assert.equal(sameFingerprint(fingerprint, `SHA256 Fingerprint=${fingerprint.replace(/:/g, ' ')}`), true);
  assert.equal(sameFingerprint(fingerprint, `${fingerprint.slice(0, -2)}CD`), false);
  assert.equal(sameFingerprint('', fingerprint), false);
  assert.equal(sameFingerprint(fingerprint, `Master address: 192.168.1.20\nSHA-256 fingerprint: ${fingerprint}`), false);
  assert.equal(sameFingerprint(undefined, fingerprint), false);
});

test('master address accepts hostnames and IPv4 addresses but rejects URL paths', () => {
  assert.equal(normalizeBaseUrl('192.168.1.20').host, '192.168.1.20:45821');
  assert.equal(normalizeBaseUrl('https://lab-master:1234').host, 'lab-master:1234');
  assert.throws(() => normalizeBaseUrl('https://lab-master/admin'), /URL path/);
  assert.throws(() => normalizeBaseUrl('http://lab-master'), /URL path/);
});

test('master setup, enrollment, and dashboard authentication work over pinned HTTPS', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hcc-remote-test-'));
  const master = createMasterServer({
    dataPath: path.join(directory, 'master.json'),
    certificatePath: path.join(directory, 'master-cert.pem'),
    keyPath: path.join(directory, 'master-key.pem'),
    onDeviceActionResult: (result) => resolveDeviceActionResult && resolveDeviceActionResult(result)
  });
  let stopDevice;
  let deviceConnection;
  let resolveAnnouncement;
  let resolveRemoteRequest;
  let resolveRemoteControl;
  let resolveDeviceAction;
  let resolveDeviceActionResult;
  let connectionCount = 0;
  try {
    const { port, fingerprint } = await master.start();
    const repeatedStart = await master.start();
    assert.equal(repeatedStart.address, '127.0.0.1');
    assert.equal(repeatedStart.port, port);
    assert.equal(repeatedStart.fingerprint, fingerprint);
    const base = `https://${repeatedStart.address}:${repeatedStart.port}`;
    await assert.rejects(
      pinnedRequest(`${base}/api/setup`, '00:00', 'POST', { username: 'admin', password: 'a sufficiently long password' }),
      /fingerprint does not match/
    );
    await assert.rejects(
      pinnedRequest(`${base}/api/setup`, fingerprint, 'POST', { username: 'ab', password: 'short' }),
      /12–200 character password/
    );
    const setup = await pinnedRequest(`${base}/api/setup`, fingerprint, 'POST', {
      username: 'lab-admin',
      password: 'a sufficiently long password'
    });
    assert.match(setup.recoveryCode, /^[A-F0-9]{32}$/);
    const persistedAdmin = JSON.parse(fs.readFileSync(path.join(directory, 'master.json'), 'utf8')).admin;
    assert.equal(persistedAdmin.recoveryHash, sha256(setup.recoveryCode));
    assert.equal(JSON.stringify(persistedAdmin).includes(setup.recoveryCode), false);
    const login = await pinnedRequest(`${base}/api/login`, fingerprint, 'POST', {
      username: 'lab-admin',
      password: 'a sufficiently long password'
    });
    await assert.rejects(
      pinnedRequest(`${base}/api/recovery-codes`, fingerprint, 'POST', {}, 'invalid-session'),
      /Sign in again/
    );
    const rotatedRecovery = await pinnedRequest(`${base}/api/recovery-codes`, fingerprint, 'POST', {}, login.token);
    assert.notEqual(rotatedRecovery.recoveryCode, setup.recoveryCode);
    await assert.rejects(
      pinnedRequest(`${base}/api/recover`, fingerprint, 'POST', {
        username: 'lab-admin',
        recoveryCode: setup.recoveryCode,
        newPassword: 'a new sufficiently long password'
      }),
      /invalid/
    );
    const pairing = await pinnedRequest(`${base}/api/pairing-codes`, fingerprint, 'POST', {}, login.token);
    const device = await enroll({
      address: `${repeatedStart.address}:${repeatedStart.port}`,
      fingerprint: `SHA-256 fingerprint: ${fingerprint}`,
      code: pairing.code,
      name: 'Lab PC 01',
      platform: 'win32'
    });
    const announcementPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Announcement was not delivered')), 3000);
      resolveAnnouncement = (message) => {
        clearTimeout(timeout);
        resolve(message);
      };
    });
    const connectionPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Enrolled computer did not connect')), 3000);
      deviceConnection = connect({
        address: `localhost:${port}`,
        fingerprint,
        deviceId: device.deviceId,
        token: device.token,
        onStatus: (status) => {
          if (status.connected) {
            connectionCount += 1;
            if (connectionCount === 1) {
              clearTimeout(timeout);
              resolve();
            }
          } else if (status.error) {
            clearTimeout(timeout);
            reject(new Error(status.error));
          }
        },
        onAnnouncement: resolveAnnouncement,
        onRemoteSessionRequest: (message) => resolveRemoteRequest(message),
        onRemoteControl: (message) => resolveRemoteControl(message),
        onDeviceAction: (message) => resolveDeviceAction(message)
      });
      stopDevice = () => deviceConnection.stop();
    });
    await connectionPromise;
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const check = () => {
        if (master.getDevices()[0] && master.getDevices()[0].online) return resolve();
        if (Date.now() >= deadline) return reject(new Error('Enrolled computer did not connect'));
        setTimeout(check, 20);
      };
      check();
    });
    await assert.rejects(
      pinnedRequest(
        `${base}/api/devices/${device.deviceId}/actions`,
        fingerprint,
        'POST',
        { action: 'lock-screen' },
        'invalid-session'
      ),
      /Sign in again/
    );
    await assert.rejects(
      pinnedRequest(`${base}/api/device-actions`, fingerprint, 'GET', undefined, 'invalid-session'),
      /Sign in again/
    );
    await assert.rejects(
      pinnedRequest(
        `${base}/api/devices/${device.deviceId}/actions`,
        fingerprint,
        'POST',
        { action: 'arbitrary-command' },
        login.token
      ),
      /Choose a supported action/
    );
    const lockRequest = new Promise((resolve) => { resolveDeviceAction = resolve; });
    const lockResponse = await pinnedRequest(
      `${base}/api/devices/${device.deviceId}/actions`,
      fingerprint,
      'POST',
      { action: 'lock-screen' },
      login.token
    );
    assert.equal(lockResponse.action.status, 'pending');
    const lockMessage = await lockRequest;
    assert.equal(lockMessage.action, 'lock-screen');
    const lockResultPromise = new Promise((resolve) => { resolveDeviceActionResult = resolve; });
    deviceConnection.sendMessage({
      type: 'device-action-result',
      requestId: lockMessage.requestId,
      action: lockMessage.action,
      status: 'succeeded',
      message: 'Action completed.'
    });
    assert.equal((await lockResultPromise).status, 'succeeded');
    const completedLock = await waitForActionStatus(
      base,
      fingerprint,
      login.token,
      lockMessage.requestId,
      'succeeded'
    );
    assert.equal(completedLock.deviceName, 'Lab PC 01');

    const remoteRequest = new Promise((resolve) => { resolveRemoteRequest = resolve; });
    const remoteRequestResponse = await pinnedRequest(
      `${base}/api/remote-sessions`,
      fingerprint,
      'POST',
      { deviceId: device.deviceId },
      login.token
    );
    assert.equal(remoteRequestResponse.session.status, 'pending');
    const requestedSession = await remoteRequest;
    assert.equal(requestedSession.sessionId, remoteRequestResponse.session.id);
    const remoteControl = new Promise((resolve) => { resolveRemoteControl = resolve; });
    deviceConnection.sendMessage({
      type: 'remote-session-accepted',
      sessionId: requestedSession.sessionId
    });
    let activeSession;
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const check = async () => {
        try {
          const result = await pinnedRequest(`${base}/api/remote-sessions`, fingerprint, 'GET', undefined, login.token);
          if (result.session.status === 'active') {
            activeSession = result.session;
            resolve();
          } else if (Date.now() >= deadline) {
            reject(new Error('Remote session was not marked active'));
          } else {
            setTimeout(check, 30);
          }
        } catch (error) {
          reject(error);
        }
      };
      check();
    });
    deviceConnection.sendFrame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const frameResponse = await pinnedRequest(
      `${base}/api/remote-sessions/${activeSession.id}/frame`,
      fingerprint,
      'GET',
      undefined,
      login.token
    );
    assert.equal(frameResponse.frame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'));
    await assert.rejects(
      pinnedRequest(
        `${base}/api/devices/${device.deviceId}/actions`,
        fingerprint,
        'POST',
        { action: 'lock-screen' },
        login.token
      ),
      /End the attended screen session/
    );
    await pinnedRequest(
      `${base}/api/remote-sessions/${activeSession.id}/control`,
      fingerprint,
      'POST',
      { type: 'pointer', x: 0.4, y: 0.7 },
      login.token
    );
    assert.equal((await remoteControl).input.type, 'pointer');
    const stoppedSession = await pinnedRequest(
      `${base}/api/remote-sessions/${activeSession.id}/stop`,
      fingerprint,
      'POST',
      {},
      login.token
    );
    assert.equal(stoppedSession.session.status, 'ended');
    const powerOffRequest = new Promise((resolve) => { resolveDeviceAction = resolve; });
    const powerOffResponse = await pinnedRequest(
      `${base}/api/devices/${device.deviceId}/actions`,
      fingerprint,
      'POST',
      { action: 'power-off' },
      login.token
    );
    const powerOffMessage = await powerOffRequest;
    assert.equal(powerOffResponse.action.action, 'power-off');
    assert.equal(powerOffMessage.action, 'power-off');
    const powerOffResultPromise = new Promise((resolve) => { resolveDeviceActionResult = resolve; });
    deviceConnection.sendMessage({
      type: 'device-action-result',
      requestId: powerOffMessage.requestId,
      action: powerOffMessage.action,
      status: 'succeeded',
      message: 'Shutdown scheduled in 60 seconds.'
    });
    assert.equal((await powerOffResultPromise).status, 'succeeded');
    await waitForActionStatus(
      base,
      fingerprint,
      login.token,
      powerOffMessage.requestId,
      'succeeded'
    );
    const remoteSessionLog = await pinnedRequest(`${base}/api/remote-session-log`, fingerprint, 'GET', undefined, login.token);
    assert.deepEqual(remoteSessionLog.entries.map((entry) => entry.event), ['ended', 'accepted', 'requested']);
    const deviceActionLog = await pinnedRequest(`${base}/api/device-actions`, fingerprint, 'GET', undefined, login.token);
    assert.deepEqual(deviceActionLog.actions.map((entry) => entry.action), ['power-off', 'lock-screen']);
    const announcementSend = await pinnedRequest(`${base}/api/announcements`, fingerprint, 'POST', {
      message: 'Please begin class.'
    }, login.token);
    assert.equal(announcementSend.delivered, 1);
    const announcement = await announcementPromise;
    assert.equal(announcement.message, 'Please begin class.');
    const devices = await pinnedRequest(`${base}/api/devices`, fingerprint, 'GET', undefined, login.token);
    assert.equal(devices.devices.length, 1);
    assert.equal(devices.devices[0].name, 'Lab PC 01');
    assert.equal(devices.devices[0].online, true);
    await assert.rejects(
      pinnedRequest(`${base}/api/enroll`, fingerprint, 'POST', {
        code: pairing.code,
        name: 'Lab PC 02',
        platform: 'win32'
      }),
      /invalid or expired/
    );
    assert.ok(device.token);
    await assert.rejects(
      pinnedRequest(`${base}/api/devices`, fingerprint, 'GET'),
      /Sign in again/
    );
    await pinnedRequest(`${base}/api/recover`, fingerprint, 'POST', {
      username: 'lab-admin',
      recoveryCode: rotatedRecovery.recoveryCode.match(/.{1,8}/g).join('-'),
      newPassword: 'a new sufficiently long password'
    });
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'master.json'), 'utf8')).admin.recoveryHash, null);
    await assert.rejects(
      pinnedRequest(`${base}/api/recover`, fingerprint, 'POST', {
        username: 'lab-admin',
        recoveryCode: rotatedRecovery.recoveryCode,
        newPassword: 'another sufficiently long password'
      }),
      /invalid/
    );
    await assert.rejects(
      pinnedRequest(`${base}/api/login`, fingerprint, 'POST', {
        username: 'lab-admin',
        password: 'a sufficiently long password'
      }),
      /Incorrect username or password/
    );
    const recoveredLogin = await pinnedRequest(`${base}/api/login`, fingerprint, 'POST', {
      username: 'lab-admin',
      password: 'a new sufficiently long password'
    });
    await assert.rejects(
      pinnedRequest(`${base}/api/devices`, fingerprint, 'GET', undefined, login.token),
      /Sign in again/
    );
    assert.ok(recoveredLogin.token);
    await master.stop();
    await master.start();
    const reconnectDeadline = Date.now() + 5000;
    while ((!master.getDevices()[0] || !master.getDevices()[0].online) && Date.now() < reconnectDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(master.getDevices()[0].online, true, 'enrolled lab computer reconnects after master restart');
  } finally {
    if (stopDevice) stopDevice();
    await master.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('existing master accounts can create a recovery code after signing in', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hcc-remote-legacy-'));
  const dataPath = path.join(directory, 'master.json');
  fs.writeFileSync(dataPath, JSON.stringify({
    admin: { username: 'existing-admin', ...hashPassword('an existing long password') },
    devices: [],
    pairingCodes: []
  }));
  const master = createMasterServer({
    dataPath,
    certificatePath: path.join(directory, 'master-cert.pem'),
    keyPath: path.join(directory, 'master-key.pem')
  });
  try {
    const { address, port, fingerprint } = await master.start();
    const base = `https://${address}:${port}`;
    assert.equal(master.hasRecoveryCode(), false);
    const login = await pinnedRequest(`${base}/api/login`, fingerprint, 'POST', {
      username: 'existing-admin',
      password: 'an existing long password'
    });
    const { recoveryCode } = await pinnedRequest(
      `${base}/api/recovery-codes`,
      fingerprint,
      'POST',
      {},
      login.token
    );
    assert.equal(master.hasRecoveryCode(), true);
    assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(dataPath, 'utf8'))).includes(recoveryCode), false);
    await pinnedRequest(`${base}/api/recover`, fingerprint, 'POST', {
      username: 'existing-admin',
      recoveryCode,
      newPassword: 'a replacement long password'
    });
    assert.equal(master.hasRecoveryCode(), false);
    await pinnedRequest(`${base}/api/login`, fingerprint, 'POST', {
      username: 'existing-admin',
      password: 'a replacement long password'
    });
  } finally {
    await master.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
