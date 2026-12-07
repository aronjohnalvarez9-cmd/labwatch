const sections = ['welcome', 'master-setup', 'recovery-setup', 'master-login', 'master-recovery', 'slave-setup', 'master-dashboard', 'slave-dashboard'];
const $ = (id) => document.getElementById(id);
let state;
let masterToken;
let toastTimer;

function show(section) {
  for (const id of sections) $(id).classList.toggle('hidden', id !== section);
}

function toast(message, error = false) {
  const element = $('toast');
  element.textContent = message;
  element.classList.toggle('error', error);
  element.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.add('hidden'), 4500);
}

function formValues(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function setBusy(form, busy) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = busy;
  button.textContent = busy ? 'Please wait…' : button.dataset.label;
}

function rememberButtonLabels() {
  document.querySelectorAll('form button[type="submit"]').forEach((button) => {
    button.dataset.label = button.textContent;
  });
}

function formatSeen(value) {
  if (!value) return 'Not connected yet';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return 'Seen just now';
  if (seconds < 3600) return `Seen ${Math.floor(seconds / 60)} min ago`;
  return `Seen ${Math.floor(seconds / 3600)} hr ago`;
}

function renderDevices(devices) {
  $('device-count').textContent = `${devices.length} ${devices.length === 1 ? 'computer' : 'computers'}`;
  const list = $('device-list');
  list.replaceChildren();
  if (!devices.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No computers enrolled yet. Generate a pairing code to get started.';
    list.append(empty);
    return;
  }
  for (const device of devices) {
    const row = document.createElement('div');
    row.className = 'device-row';
    const icon = document.createElement('div');
    icon.className = 'device-icon';
    icon.textContent = '▣';
    const info = document.createElement('div');
    info.className = 'device-info';
    const name = document.createElement('strong');
    name.textContent = device.name;
    const platform = document.createElement('small');
    platform.textContent = `${device.platform} · ${formatSeen(device.lastSeen)}`;
    info.append(name, platform);
    const status = document.createElement('div');
    status.className = 'device-state';
    const dot = document.createElement('span');
    dot.className = `dot${device.online ? ' online' : ''}`;
    status.append(dot, document.createTextNode(device.online ? 'Online' : 'Offline'));
    row.append(icon, info, status);
    list.append(row);
  }
}

async function refreshDevices() {
  try {
    renderDevices(await window.hcc.getDevices(masterToken));
  } catch (error) {
    toast(error.message, true);
  }
}

function setRoleBadge(role) {
  $('role-badge').textContent = role ? role.toUpperCase() : 'SETUP';
}

function updateRecoveryStatus() {
  $('recovery-status').textContent = state.hasRecoveryCode
    ? 'A recovery code is configured. You can generate a replacement while signed in.'
    : 'No recovery code is configured. Generate one now and save it somewhere safe.';
  $('generate-recovery-code').textContent = state.hasRecoveryCode
    ? 'Generate new recovery code'
    : 'Generate recovery code';
}

async function copyRecoveryCode(elementId) {
  try {
    await navigator.clipboard.writeText($(elementId).textContent);
    toast('Recovery code copied.');
  } catch {
    toast('Copy the recovery code manually and store it somewhere safe.', true);
  }
}

rememberButtonLabels();

for (const button of document.querySelectorAll('[data-back]')) {
  button.addEventListener('click', () => show('welcome'));
}

$('choose-master').addEventListener('click', () => show('master-setup'));
$('choose-slave').addEventListener('click', () => show('slave-setup'));

$('master-setup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  setBusy(form, true);
  try {
    const result = await window.hcc.setupMaster(formValues(form));
    const next = await window.hcc.getState();
    state = next;
    $('setup-recovery-code').textContent = result.recoveryCode;
    setRoleBadge('MASTER');
    $('master-address').textContent = `${next.address}:${next.port}`;
    $('master-fingerprint').textContent = next.fingerprint;
    $('master-startup').checked = next.autoStart;
    $('master-login-form').querySelector('[name="username"]').value = form.elements.username.value;
    show('recovery-setup');
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(form, false);
  }
});

$('copy-setup-recovery-code').addEventListener('click', () => copyRecoveryCode('setup-recovery-code'));
$('confirm-recovery-code').addEventListener('click', () => {
  $('setup-recovery-code').textContent = '';
  show('master-login');
  toast('Recovery code saved. Sign in to continue.');
});
$('open-recovery').addEventListener('click', () => {
  $('master-recovery-form').querySelector('[name="username"]').value =
    $('master-login-form').querySelector('[name="username"]').value;
  show('master-recovery');
});
$('back-to-login').addEventListener('click', () => show('master-login'));

$('master-recovery-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = formValues(form);
  if (values.newPassword !== values.confirmPassword) {
    toast('The new passwords do not match.', true);
    return;
  }
  setBusy(form, true);
  try {
    await window.hcc.recoverMaster({
      username: values.username,
      recoveryCode: values.recoveryCode,
      newPassword: values.newPassword
    });
    $('master-login-form').querySelector('[name="username"]').value = values.username;
    form.reset();
    show('master-login');
    toast('Password reset. Your recovery code has been used; sign in with your new password.');
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(form, false);
  }
});

$('master-login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  setBusy(form, true);
  try {
    const result = await window.hcc.loginMaster(formValues(form));
    masterToken = result.token;
    $('master-address').textContent = `${state.address}:${state.port}`;
    $('master-fingerprint').textContent = state.fingerprint;
    $('master-startup').checked = state.autoStart;
    updateRecoveryStatus();
    show('master-dashboard');
    await refreshDevices();
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(form, false);
  }
});

$('generate-recovery-code').addEventListener('click', async () => {
  try {
    const result = await window.hcc.generateRecoveryCode(masterToken);
    $('dashboard-recovery-code-value').textContent = result.recoveryCode;
    $('dashboard-recovery-code').classList.remove('hidden');
    state.hasRecoveryCode = true;
    updateRecoveryStatus();
  } catch (error) {
    toast(error.message, true);
  }
});
$('confirm-dashboard-recovery-code').addEventListener('click', () => {
  $('dashboard-recovery-code-value').textContent = '';
  $('dashboard-recovery-code').classList.add('hidden');
});
$('dashboard-recovery-code').querySelector('code').addEventListener('click', () => copyRecoveryCode('dashboard-recovery-code-value'));

$('slave-setup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  setBusy(form, true);
  try {
    const result = await window.hcc.setupSlave(formValues(form));
    state = { ...state, role: 'slave', name: result.name, address: result.address, autoStart: true };
    $('slave-name').textContent = result.name;
    $('slave-startup').checked = true;
    $('slave-connection').querySelector('span:last-child').textContent = 'Connecting to master…';
    show('slave-dashboard');
    setRoleBadge('SLAVE');
    toast('This computer is enrolled and will reconnect automatically.');
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(form, false);
  }
});

$('generate-code').addEventListener('click', async () => {
  try {
    const result = await window.hcc.createPairingCode(masterToken);
    const output = $('pairing-result');
    output.replaceChildren();
    const code = document.createElement('strong');
    code.textContent = result.code.match(/.{1,5}/g).join(' ');
    const expiry = document.createElement('small');
    expiry.textContent = `Single-use · expires in 5 minutes`;
    output.append(code, expiry);
    output.classList.remove('hidden');
    await refreshDevices();
  } catch (error) {
    toast(error.message, true);
  }
});

$('announcement-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const message = $('announcement-message').value.trim();
  if (!message) return;
  try {
    const result = await window.hcc.sendAnnouncement({ token: masterToken, message });
    $('announcement-result').textContent = `Sent to ${result.delivered} connected ${result.delivered === 1 ? 'computer' : 'computers'}.`;
    form.reset();
  } catch (error) {
    toast(error.message, true);
  }
});

$('refresh-devices').addEventListener('click', refreshDevices);
$('copy-fingerprint').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('master-fingerprint').textContent);
    toast('SHA-256 fingerprint copied. Paste this value into the lab computer setup.');
  } catch {
    toast('Select and copy the SHA-256 fingerprint shown above.', true);
  }
});
$('copy-connection').addEventListener('click', async () => {
  const details = `Master address: ${$('master-address').textContent}\nSHA-256 fingerprint: ${$('master-fingerprint').textContent}`;
  try {
    await navigator.clipboard.writeText(details);
    toast('Connection details copied.');
  } catch {
    toast(details);
  }
});

$('master-startup').addEventListener('change', async (event) => {
  try {
    await window.hcc.setAutoStart(event.target.checked);
    toast(event.target.checked ? 'HCC Remote will open when you sign in.' : 'Automatic startup is off.');
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(error.message, true);
  }
});

$('slave-startup').addEventListener('change', async (event) => {
  try {
    await window.hcc.setAutoStart(event.target.checked);
    toast(event.target.checked ? 'HCC Remote will open when you sign in.' : 'Automatic startup is off.');
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(error.message, true);
  }
});

window.hcc.onDevicesChanged(renderDevices);
window.hcc.onConnectionStatus((status) => {
  if (!state || state.role !== 'slave') return;
  const element = $('slave-connection');
  element.classList.toggle('connected', status.connected);
  const label = element.querySelector('span:last-child');
  label.textContent = status.connected ? `Connected to ${state.address}` : status.error || `Reconnecting to ${state.address}…`;
});
window.hcc.onAnnouncement((announcement) => {
  const display = $('announcement-display');
  display.replaceChildren();
  const heading = document.createElement('strong');
  heading.textContent = 'ANNOUNCEMENT FROM YOUR LAB';
  const message = document.createElement('span');
  message.textContent = announcement.message;
  display.append(heading, message);
  display.classList.remove('hidden');
});
window.hcc.onError((message) => toast(message, true));

window.hcc.getState().then(async (result) => {
  state = result;
  if (!state.role) {
    setRoleBadge(null);
    show('welcome');
    return;
  }
  if (state.role === 'master') {
    setRoleBadge('MASTER');
    $('master-address').textContent = `${state.address}:${state.port}`;
    $('master-fingerprint').textContent = state.fingerprint;
    $('master-startup').checked = state.autoStart;
    if (!state.configured) {
      show('master-setup');
    } else {
      $('master-login-form').querySelector('[name="username"]').value = '';
      show('master-login');
    }
    return;
  }
  if (state.role === 'slave' && state.configured) {
    setRoleBadge('SLAVE');
    $('slave-name').textContent = state.name;
    $('slave-startup').checked = state.autoStart;
    show('slave-dashboard');
  } else {
    show('welcome');
  }
}).catch((error) => {
  show('welcome');
  toast(error.message, true);
});

setInterval(() => {
  if (masterToken && state && state.role === 'master' && !$('master-dashboard').classList.contains('hidden')) refreshDevices();
}, 15000);
