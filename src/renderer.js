const sections = ['welcome', 'master-setup', 'master-login', 'slave-setup', 'master-dashboard', 'slave-dashboard'];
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
    await window.hcc.setupMaster(formValues(form));
    toast('Master account created. Sign in to continue.');
    const next = await window.hcc.getState();
    state = next;
    setRoleBadge('MASTER');
    $('master-address').textContent = `${next.address}:${next.port}`;
    $('master-fingerprint').textContent = next.fingerprint;
    $('master-startup').checked = next.autoStart;
    show('master-login');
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
    show('master-dashboard');
    await refreshDevices();
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(form, false);
  }
});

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
