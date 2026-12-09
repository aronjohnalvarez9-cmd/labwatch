const { execFile } = require('node:child_process');

const ACTIONS = new Set(['lock-screen', 'power-off']);

function runSystemAction(action, platform = process.platform, execute = execFile) {
  if (!ACTIONS.has(action)) return Promise.reject(new Error('System action is not supported.'));

  let command;
  let args;
  if (action === 'lock-screen' && platform === 'win32') {
    command = 'rundll32.exe';
    args = ['user32.dll,LockWorkStation'];
  } else if (action === 'lock-screen' && platform === 'darwin') {
    command = '/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession';
    args = ['-suspend'];
  } else if (action === 'power-off' && platform === 'win32') {
    command = 'shutdown.exe';
    args = ['/s', '/t', '60', '/c', 'Scheduled by HCC Remote administrator'];
  } else if (action === 'power-off' && platform === 'darwin') {
    command = '/usr/bin/osascript';
    args = ['-e', 'tell application "System Events" to shut down'];
  } else {
    return Promise.reject(new Error('This system action is supported on Windows and macOS only.'));
  }

  return new Promise((resolve, reject) => {
    execute(command, args, { windowsHide: true }, (error) => {
      if (error) {
        reject(new Error(`Could not ${action === 'power-off' ? 'schedule shutdown' : 'lock this computer'}: ${error.message}`));
        return;
      }
      resolve({ action, scheduledInSeconds: action === 'power-off' && platform === 'win32' ? 60 : null });
    });
  });
}

module.exports = { runSystemAction };
