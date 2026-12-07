const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPassword, verifyPassword, sameFingerprint } = require('../src/security');
const { normalizeBaseUrl, pinnedRequest, connect } = require('../src/device-client');
const { createMasterServer } = require('../src/master-server');

test('master password hashes verify without storing the password', () => {
  const credentials = hashPassword('a sufficiently long password');
  assert.notEqual(credentials.hash, 'a sufficiently long password');
  assert.equal(verifyPassword('a sufficiently long password', credentials), true);
  assert.equal(verifyPassword('incorrect password', credentials), false);
});

test('certificate fingerprint comparison ignores colon and letter casing', () => {
  assert.equal(sameFingerprint('AA:bb:CC', 'aabbcc'), true);
  assert.equal(sameFingerprint('AA:bb:CD', 'aabbcc'), false);
  assert.equal(sameFingerprint('', 'aabbcc'), false);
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
    keyPath: path.join(directory, 'master-key.pem')
  });
  let stopDevice;
  let resolveAnnouncement;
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
    await pinnedRequest(`${base}/api/setup`, fingerprint, 'POST', {
      username: 'lab-admin',
      password: 'a sufficiently long password'
    });
    const login = await pinnedRequest(`${base}/api/login`, fingerprint, 'POST', {
      username: 'lab-admin',
      password: 'a sufficiently long password'
    });
    const pairing = await pinnedRequest(`${base}/api/pairing-codes`, fingerprint, 'POST', {}, login.token);
    const device = await pinnedRequest(`${base}/api/enroll`, fingerprint, 'POST', {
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
      stopDevice = connect({
        address: `localhost:${port}`,
        fingerprint,
        deviceId: device.deviceId,
        token: device.deviceToken,
        onStatus: (status) => {
          if (status.connected) {
            clearTimeout(timeout);
            resolve();
          } else if (status.error) {
            clearTimeout(timeout);
            reject(new Error(status.error));
          }
        },
        onAnnouncement: resolveAnnouncement
      });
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
    assert.ok(device.deviceToken);
    await assert.rejects(
      pinnedRequest(`${base}/api/devices`, fingerprint, 'GET'),
      /Sign in again/
    );
  } finally {
    if (stopDevice) stopDevice();
    await master.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
