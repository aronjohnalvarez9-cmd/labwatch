const test = require('node:test');
const assert = require('node:assert/strict');
const { runSystemAction } = require('../src/system-actions');

test('system actions use fixed platform commands without a shell', async () => {
  const calls = [];
  const execute = (...args) => {
    calls.push(args);
    args[3](null);
  };

  const lock = await runSystemAction('lock-screen', 'win32', execute);
  const shutdown = await runSystemAction('power-off', 'win32', execute);

  assert.equal(lock.action, 'lock-screen');
  assert.deepEqual(calls.map((call) => call.slice(0, 3)), [
    ['rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true }],
    ['shutdown.exe', ['/s', '/t', '60', '/c', 'Scheduled by HCC Remote administrator'], { windowsHide: true }]
  ]);
  assert.equal(calls.every((call) => call.length === 4), true);
  assert.equal(shutdown.scheduledInSeconds, 60);
});

test('macOS actions also use fixed system tools', async () => {
  const calls = [];
  const execute = (...args) => {
    calls.push(args);
    args[3](null);
  };
  await runSystemAction('lock-screen', 'darwin', execute);
  await runSystemAction('power-off', 'darwin', execute);
  assert.deepEqual(calls.map((call) => call.slice(0, 3)), [
    [
      '/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession',
      ['-suspend'],
      { windowsHide: true }
    ],
    [
      '/usr/bin/osascript',
      ['-e', 'tell application "System Events" to shut down'],
      { windowsHide: true }
    ]
  ]);
});

test('system actions reject unsupported and failed operations explicitly', async () => {
  await assert.rejects(runSystemAction('run-command', 'win32'), /not supported/);
  await assert.rejects(runSystemAction('lock-screen', 'linux'), /Windows and macOS/);
  await assert.rejects(runSystemAction('power-off', 'win32', (_command, _args, _options, callback) => {
    callback(new Error('permission denied'));
  }), /Could not schedule shutdown: permission denied/);
});
