const sections = ['welcome', 'master-setup', 'recovery-setup', 'master-login', 'master-recovery', 'slave-setup', 'master-dashboard', 'slave-dashboard'];
const $ = (id) => document.getElementById(id);
let state;
let masterToken;
let toastTimer;
let remoteSession;
let remotePollTimer;
let remotePollBusy = false;
let pendingPointerControl;
let pointerControlTimer;
let remoteControlErrorAt = 0;
let remoteControlQueue = Promise.resolve();
let lastRemoteFrameAt = 0;
let remoteSessionEventSeen = false;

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
  const onlineCount = devices.filter((device) => device.online).length;
  const computerLabel = devices.length === 1 ? 'computer' : 'computers';
  $('device-count').textContent = `${devices.length} ${computerLabel} · ${onlineCount} online · Screen access requires local approval`;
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
    const preview = document.createElement('div');
    const sessionActive = remoteSession && remoteSession.deviceId === device.id && remoteSession.status === 'active';
    preview.className = `monitor-preview${device.online ? '' : ' offline'}${sessionActive ? ' sharing' : ''}`;
    preview.setAttribute('aria-label', sessionActive
      ? 'Screen sharing is active with local approval'
      : device.online
        ? 'Screen is not shared; local approval is required'
        : 'Computer is offline; no screen signal');
    const previewContent = document.createElement('div');
    previewContent.className = 'monitor-preview-message';
    const previewMark = document.createElement('span');
    previewMark.className = 'monitor-preview-mark';
    previewMark.setAttribute('aria-hidden', 'true');
    previewMark.textContent = sessionActive ? '●' : device.online ? '▣' : '—';
    const previewLabel = document.createElement('strong');
    previewLabel.textContent = sessionActive ? 'Session approved' : device.online ? 'Screen not shared' : 'No signal';
    const previewHelp = document.createElement('small');
    previewHelp.textContent = sessionActive
      ? 'Live view is shown in the session panel'
      : device.online
        ? 'Request access; user approval required'
        : 'Reconnects automatically when available';
    previewContent.append(previewMark, previewLabel, previewHelp);
    preview.append(previewContent);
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
    status.classList.add(device.online ? 'online' : 'offline');
    status.append(dot, document.createTextNode(device.online ? 'Online' : 'Offline'));
    const details = document.createElement('div');
    details.className = 'monitor-device-details';
    details.append(info, status);
    row.append(preview, icon, details);
    if (device.online && masterToken) {
      const actions = document.createElement('div');
      actions.className = 'device-actions';
      const request = document.createElement('button');
      request.type = 'button';
      request.className = 'remote-request-button';
      request.textContent = 'Request screen access';
      request.disabled = remoteSession && ['pending', 'active'].includes(remoteSession.status);
      request.addEventListener('click', () => requestRemoteSession(device));
      const lock = document.createElement('button');
      lock.type = 'button';
      lock.className = 'device-action-button';
      lock.textContent = 'Lock screen';
      const supportsDeviceActions = /^(win32|darwin)\b/i.test(device.platform);
      lock.disabled = !supportsDeviceActions ||
        (remoteSession && remoteSession.deviceId === device.id &&
          ['pending', 'active'].includes(remoteSession.status));
      if (!supportsDeviceActions) {
        lock.title = 'Lock and power-off actions are supported on Windows and macOS only.';
      }
      lock.addEventListener('click', () => requestDeviceAction(device, 'lock-screen'));
      const powerOff = document.createElement('button');
      powerOff.type = 'button';
      powerOff.className = 'device-action-button power-off-button';
      powerOff.textContent = 'Power off';
      powerOff.disabled = lock.disabled;
      if (!supportsDeviceActions) powerOff.title = lock.title;
      powerOff.addEventListener('click', () => requestDeviceAction(device, 'power-off'));
      actions.append(request, lock, powerOff);
      row.append(actions);
    }
    list.append(row);
  }
}

function renderRemoteSession(session) {
  remoteSession = session;
  const panel = $('remote-session-panel');
  const status = $('remote-session-status');
  const screen = $('remote-screen');
  panel.classList.remove('hidden');
  if (!session) {
    status.textContent = 'No remote session.';
    screen.classList.add('hidden');
    return;
  }
  const labels = {
    pending: `Waiting for ${session.deviceName} to approve screen sharing…`,
    active: `Connected to ${session.deviceName}. The lab user can stop sharing at any time.`,
    denied: `${session.deviceName} declined the request.`,
    expired: 'The request expired before the lab user responded.',
    disconnected: 'The lab computer disconnected.',
    ended: session.reason || 'The session has ended.'
  };
  status.textContent = labels[session.status] || 'Remote session status unavailable.';
  $('end-remote-session').textContent = ['pending', 'active'].includes(session.status) ? 'End session' : 'Close';
  screen.classList.toggle('hidden', session.status !== 'active' || !screen.src);
  if (!['pending', 'active'].includes(session.status)) {
    screen.removeAttribute('src');
    lastRemoteFrameAt = 0;
    clearTimeout(pointerControlTimer);
    pointerControlTimer = undefined;
    pendingPointerControl = undefined;
  }
  document.querySelectorAll('.remote-request-button').forEach((button) => {
    button.disabled = ['pending', 'active'].includes(session.status);
  });
}

function showRemoteSessionRequest(request) {
  if (!request || typeof request.sessionId !== 'string') return;
  localRemoteSessionId = request.sessionId;
  $('slave-remote-requester').textContent = `HCC Remote administrator ${request.masterUsername || ''} requests an attended session`;
  $('slave-remote-request').classList.remove('hidden');
}

function renderConnectionStatus(status) {
  if (!state || state.role !== 'slave') return;
  const element = $('slave-connection');
  element.classList.toggle('connected', status.connected);
  const label = element.querySelector('span:last-child');
  label.textContent = status.connected
    ? `Connected to ${state.address}`
    : status.error || `Reconnecting to ${state.address}…`;
}

function renderRemoteSessionLog(entries) {
  const list = $('remote-session-log');
  list.replaceChildren();
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'No remote-session activity has been recorded.';
    list.append(empty);
    return;
  }
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'remote-session-log-row';
    const text = document.createElement('span');
    text.textContent = `${entry.deviceName} · ${entry.event} · ${entry.username}`;
    const time = document.createElement('time');
    time.dateTime = entry.at;
    time.textContent = new Date(entry.at).toLocaleString();
    row.append(text, time);
    list.append(row);
  }
}

function renderDeviceActionLog(entries) {
  const list = $('device-action-log');
  list.replaceChildren();
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'No lock or power-off actions have been requested.';
    list.append(empty);
    return;
  }
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'remote-session-log-row';
    const text = document.createElement('span');
    const action = entry.action === 'power-off' ? 'Power off' : 'Lock screen';
    text.textContent = `${entry.deviceName} · ${action} · ${entry.status}${entry.message ? ` · ${entry.message}` : ''}`;
    const time = document.createElement('time');
    time.dateTime = entry.completedAt || entry.requestedAt;
    time.textContent = new Date(entry.completedAt || entry.requestedAt).toLocaleString();
    row.append(text, time);
    list.append(row);
  }
}

async function refreshRemoteSessionLog() {
  try {
    const result = await window.hcc.getRemoteSessionLog(masterToken);
    renderRemoteSessionLog(result.entries);
  } catch (error) {
    toast(error.message, true);
  }
}

async function refreshDeviceActionLog() {
  try {
    const result = await window.hcc.getDeviceActionLog(masterToken);
    renderDeviceActionLog(result.actions);
  } catch (error) {
    toast(error.message, true);
  }
}

async function requestDeviceAction(device, action) {
  const label = action === 'power-off' ? 'power off' : 'lock';
  const shutdownTiming = /darwin/i.test(device.platform) ? 'when macOS accepts the request' : 'in 60 seconds';
  if (action === 'power-off' &&
    !window.confirm(`Power off ${device.name}? The computer will shut down ${shutdownTiming}. This request does not require confirmation on the lab PC.`)) return;
  if (action === 'lock-screen' &&
    !window.confirm(`Lock ${device.name}? The lab computer will need to be unlocked locally.`)) return;
  try {
    await window.hcc.requestDeviceAction({
      token: masterToken,
      deviceId: device.id,
      action
    });
    toast(`${label} request sent to ${device.name}.`);
    await refreshDeviceActionLog();
  } catch (error) {
    toast(error.message, true);
  }
}

async function pollRemoteSession() {
  if (remotePollBusy || !remoteSession || !masterToken) return;
  remotePollBusy = true;
  try {
    const result = await window.hcc.getRemoteSession(masterToken);
    if (!result.session || result.session.id !== remoteSession.id) {
      clearInterval(remotePollTimer);
      renderRemoteSession({ ...remoteSession, status: 'ended', reason: 'The session is no longer active.' });
      return;
    }
    const previousStatus = remoteSession.status;
    renderRemoteSession(result.session);
    if (result.session.status === 'active') {
      const frame = await window.hcc.getRemoteSessionFrame({
        token: masterToken,
        sessionId: remoteSession.id
      });
      if (frame.frame && frame.capturedAt) {
        const screen = $('remote-screen');
        screen.src = `data:image/jpeg;base64,${frame.frame}`;
        lastRemoteFrameAt = Date.parse(frame.capturedAt);
        screen.classList.remove('hidden');
      } else if (lastRemoteFrameAt && Date.now() - lastRemoteFrameAt > 3000) {
        $('remote-screen').removeAttribute('src');
        $('remote-screen').classList.add('hidden');
        lastRemoteFrameAt = 0;
      }
    }
    if (!['pending', 'active'].includes(result.session.status)) {
      clearInterval(remotePollTimer);
      if (previousStatus !== result.session.status) await refreshRemoteSessionLog();
    }
  } catch (error) {
    clearInterval(remotePollTimer);
    toast(error.message, true);
  } finally {
    remotePollBusy = false;
  }
}

function startRemoteSessionPolling(session) {
  clearInterval(remotePollTimer);
  $('remote-screen').removeAttribute('src');
  lastRemoteFrameAt = 0;
  renderRemoteSession(session);
  remotePollTimer = setInterval(pollRemoteSession, 500);
  pollRemoteSession();
}

async function requestRemoteSession(device) {
  try {
    const result = await window.hcc.requestRemoteSession({
      token: masterToken,
      deviceId: device.id
    });
    startRemoteSessionPolling(result.session);
    await refreshRemoteSessionLog();
  } catch (error) {
    toast(error.message, true);
  }
}

function sendRemoteControl(control) {
  if (!remoteSession || remoteSession.status !== 'active') return;
  const sessionId = remoteSession.id;
  const token = masterToken;
  remoteControlQueue = remoteControlQueue.then(async () => {
    if (!remoteSession || remoteSession.id !== sessionId || remoteSession.status !== 'active') return;
    await window.hcc.sendRemoteControl({ token, sessionId, control });
  }).catch((error) => {
    if (Date.now() - remoteControlErrorAt < 3000) return;
    remoteControlErrorAt = Date.now();
    toast(error.message, true);
  });
}

function sendRemotePointer(event) {
  const point = remoteImagePoint(event);
  if (!point) return;
  sendRemoteControl({
    type: 'pointer',
    ...point
  });
}

function queueRemotePointer(event) {
  const point = remoteImagePoint(event);
  if (!point) return;
  pendingPointerControl = { type: 'pointer', ...point };
  if (pointerControlTimer) return;
  pointerControlTimer = setTimeout(() => {
    pointerControlTimer = undefined;
    if (pendingPointerControl) sendRemoteControl(pendingPointerControl);
    pendingPointerControl = undefined;
  }, 100);
}

function remoteImagePoint(event) {
  const image = $('remote-screen');
  const bounds = image.getBoundingClientRect();
  if (!bounds.width || !bounds.height || !image.naturalWidth || !image.naturalHeight) return null;
  const scale = Math.min(bounds.width / image.naturalWidth, bounds.height / image.naturalHeight);
  const width = image.naturalWidth * scale;
  const height = image.naturalHeight * scale;
  const left = bounds.left + (bounds.width - width) / 2;
  const top = bounds.top + (bounds.height - height) / 2;
  return {
    x: Math.max(0, Math.min(1, (event.clientX - left) / width)),
    y: Math.max(0, Math.min(1, (event.clientY - top) / height))
  };
}

function flushRemotePointer() {
  if (!pendingPointerControl) return;
  clearTimeout(pointerControlTimer);
  pointerControlTimer = undefined;
  sendRemoteControl(pendingPointerControl);
  pendingPointerControl = undefined;
}

let localRemoteSessionId;
let localScreenStream;
let localCaptureTimer;
let pendingScreenStream;

function stopLocalScreenShare(notifyMaster) {
  const sessionId = localRemoteSessionId;
  localRemoteSessionId = undefined;
  clearTimeout(localCaptureTimer);
  localCaptureTimer = undefined;
  if (localScreenStream) {
    for (const track of localScreenStream.getTracks()) track.stop();
    localScreenStream = undefined;
  }
  $('slave-remote-active').classList.add('hidden');
  $('slave-remote-request').classList.add('hidden');
  if (notifyMaster && sessionId) {
    window.hcc.stopLocalRemoteSession(sessionId).catch((error) => toast(error.message, true));
  }
}

function captureLocalScreenFrame(video, canvas, context, sessionId) {
  if (!localScreenStream || localRemoteSessionId !== sessionId) return;
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    localCaptureTimer = setTimeout(
      () => captureLocalScreenFrame(video, canvas, context, sessionId),
      500
    );
    return;
  }
  const scale = Math.min(1, 960 / video.videoWidth);
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  window.hcc.sendRemoteFrame({
    sessionId,
    jpeg: canvas.toDataURL('image/jpeg', 0.55)
  });
  localCaptureTimer = setTimeout(
    () => captureLocalScreenFrame(video, canvas, context, sessionId),
    500
  );
}

async function acceptRemoteSession() {
  if (!localRemoteSessionId || localScreenStream) return;
  const sessionId = localRemoteSessionId;
  $('accept-remote-session').disabled = true;
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      throw new Error('Screen sharing is not available on this computer.');
    }
    pendingScreenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 2 },
      audio: false
    });
    if (localRemoteSessionId !== sessionId) {
      for (const track of pendingScreenStream.getTracks()) track.stop();
      pendingScreenStream = undefined;
      return;
    }
    const videoTrack = pendingScreenStream.getVideoTracks()[0];
    if (!videoTrack) throw new Error('The selected source did not provide a screen image.');
    const displaySurface = videoTrack && videoTrack.getSettings().displaySurface;
    if (displaySurface && displaySurface !== 'monitor') {
      for (const track of pendingScreenStream.getTracks()) track.stop();
      throw new Error('Choose an entire display, not a window, so remote pointer control maps correctly.');
    }
    const video = document.createElement('video');
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare the screen-sharing stream.');
    video.muted = true;
    video.srcObject = pendingScreenStream;
    await video.play();
    localScreenStream = pendingScreenStream;
    pendingScreenStream = undefined;
    for (const track of localScreenStream.getVideoTracks()) {
      track.addEventListener('ended', () => {
        if (localRemoteSessionId === sessionId) stopLocalScreenShare(true);
      }, { once: true });
    }
    await window.hcc.respondRemoteSession({ sessionId, accepted: true });
    $('slave-remote-request').classList.add('hidden');
    $('slave-remote-active').classList.remove('hidden');
    captureLocalScreenFrame(video, canvas, context, sessionId);
  } catch (error) {
    if (pendingScreenStream) {
      for (const track of pendingScreenStream.getTracks()) track.stop();
      pendingScreenStream = undefined;
    }
    stopLocalScreenShare(false);
    try {
      await window.hcc.respondRemoteSession({ sessionId, accepted: false });
    } catch (responseError) {
      toast(`Could not update the master about the declined request: ${responseError.message}`, true);
    }
    toast(`Screen sharing did not start: ${error.message}`, true);
  } finally {
    $('accept-remote-session').disabled = false;
  }
}

function renderDiscoveredMasters(masters) {
  const list = $('discovered-masters');
  list.replaceChildren();
  $('discovery-status').textContent = masters.length
    ? `Found ${masters.length} ${masters.length === 1 ? 'master' : 'masters'}. Select one to fill in its address.`
    : 'Searching your local network… no master found yet. Keep this window open or enter the address manually.';
  for (const master of masters) {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'discovered-master';
    const name = document.createElement('strong');
    name.textContent = master.name;
    const address = document.createElement('small');
    address.textContent = `${master.address}:${master.port}`;
    option.append(name, address);
    option.addEventListener('click', () => {
      $('slave-setup-form').elements.address.value = `${master.address}:${master.port}`;
      $('discovery-status').textContent = 'Address selected. Verify the SHA-256 fingerprint with your lab administrator before enrolling.';
      toast('Master address filled in. Enter its verified fingerprint and pairing code.');
    });
    list.append(option);
  }
}

async function beginMasterDiscovery() {
  $('discovery-status').textContent = 'Searching your local network…';
  $('discovered-masters').replaceChildren();
  try {
    await window.hcc.startMasterDiscovery();
  } catch (error) {
    $('discovery-status').textContent = `LAN discovery could not start: ${error.message}`;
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
  button.addEventListener('click', () => {
    window.hcc.stopMasterDiscovery();
    show('welcome');
  });
}

$('choose-master').addEventListener('click', () => show('master-setup'));
$('choose-slave').addEventListener('click', () => {
  show('slave-setup');
  beginMasterDiscovery();
});
$('rescan-masters').addEventListener('click', beginMasterDiscovery);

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
    await refreshRemoteSessionLog();
    await refreshDeviceActionLog();
    const currentSession = await window.hcc.getRemoteSession(masterToken);
    if (currentSession.session && ['pending', 'active'].includes(currentSession.session.status)) {
      startRemoteSessionPolling(currentSession.session);
    }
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
    await window.hcc.stopMasterDiscovery();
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
$('end-remote-session').addEventListener('click', async () => {
  if (!remoteSession) {
    $('remote-session-panel').classList.add('hidden');
    return;
  }
  if (!['pending', 'active'].includes(remoteSession.status)) {
    clearInterval(remotePollTimer);
    $('remote-session-panel').classList.add('hidden');
    $('remote-screen').removeAttribute('src');
    remoteSession = undefined;
    return;
  }
  try {
    await window.hcc.stopRemoteSession({ token: masterToken, sessionId: remoteSession.id });
    await pollRemoteSession();
  } catch (error) {
    toast(error.message, true);
  }
});
$('remote-screen').addEventListener('pointermove', queueRemotePointer);
$('remote-screen').addEventListener('pointerdown', (event) => {
  if (event.button < 0 || event.button > 2) return;
  event.preventDefault();
  $('remote-screen').focus();
  $('remote-screen').setPointerCapture(event.pointerId);
  flushRemotePointer();
  sendRemotePointer(event);
  sendRemoteControl({ type: 'button', button: ['left', 'middle', 'right'][event.button], down: true });
});
$('remote-screen').addEventListener('pointerup', (event) => {
  if (event.button < 0 || event.button > 2) return;
  flushRemotePointer();
  sendRemoteControl({ type: 'button', button: ['left', 'middle', 'right'][event.button], down: false });
});
$('remote-screen').addEventListener('pointercancel', (event) => {
  if (event.button < 0 || event.button > 2) return;
  flushRemotePointer();
  sendRemoteControl({ type: 'button', button: ['left', 'middle', 'right'][event.button], down: false });
});
$('remote-screen').addEventListener('contextmenu', (event) => event.preventDefault());
$('remote-screen').addEventListener('wheel', (event) => {
  event.preventDefault();
  sendRemoteControl({ type: 'scroll', deltaY: Math.sign(event.deltaY) });
}, { passive: false });
$('remote-screen').addEventListener('keydown', (event) => {
  if (['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'].includes(event.code) ||
    event.repeat || !event.code) return;
  event.preventDefault();
  sendRemoteControl({
    type: 'key',
    code: event.code,
    modifiers: [
      ...(event.shiftKey ? ['shift'] : []),
      ...(event.ctrlKey ? ['control'] : []),
      ...(event.altKey ? ['alt'] : []),
      ...(event.metaKey ? ['meta'] : [])
    ]
  });
});
window.addEventListener('blur', () => {
  for (const button of ['left', 'middle', 'right']) {
    sendRemoteControl({ type: 'button', button, down: false });
  }
});
$('accept-remote-session').addEventListener('click', acceptRemoteSession);
$('decline-remote-session').addEventListener('click', async () => {
  const sessionId = localRemoteSessionId;
  localRemoteSessionId = undefined;
  $('slave-remote-request').classList.add('hidden');
  try {
    if (sessionId) await window.hcc.respondRemoteSession({ sessionId, accepted: false });
  } catch (error) {
    toast(error.message, true);
  }
});
$('stop-local-remote-session').addEventListener('click', () => stopLocalScreenShare(true));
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
window.hcc.onDeviceActionResult((result) => {
  if (!state || state.role !== 'master') return;
  const action = result.action === 'power-off' ? 'Power off' : 'Lock screen';
  toast(`${action} on ${result.deviceName}: ${result.status}${result.message ? ` — ${result.message}` : ''}`,
    result.status !== 'succeeded');
  refreshDeviceActionLog();
  refreshDevices();
});
window.hcc.onDeviceActionNotice((notice) => {
  if (state && state.role === 'slave') toast(notice.message);
});
window.hcc.onMastersDiscovered(renderDiscoveredMasters);
window.hcc.onRemoteSessionRequest((request) => {
  if (state && state.role !== 'slave') return;
  remoteSessionEventSeen = true;
  showRemoteSessionRequest(request);
});
window.hcc.onRemoteSessionEnded((session) => {
  remoteSessionEventSeen = true;
  if (!state) {
    if (!session.sessionId || session.sessionId === localRemoteSessionId) stopLocalScreenShare(false);
    return;
  }
  if (state.role === 'slave' &&
    (!session.sessionId || session.sessionId === localRemoteSessionId)) {
    stopLocalScreenShare(false);
  }
  if (state.role === 'master' && remoteSession && session.sessionId === remoteSession.id) {
    pollRemoteSession();
  }
});
window.hcc.onDiscoveryError((message) => {
  $('discovery-status').textContent = message;
});
window.hcc.onConnectionStatus((status) => {
  renderConnectionStatus(status);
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
    renderConnectionStatus(state.connectionStatus || { connected: false });
    if (!remoteSessionEventSeen && state.pendingRemoteSession) {
      showRemoteSessionRequest(state.pendingRemoteSession);
    }
  } else {
    show('welcome');
  }
}).catch((error) => {
  show('welcome');
  toast(error.message, true);
});

setInterval(() => {
  if (masterToken && state && state.role === 'master' && !$('master-dashboard').classList.contains('hidden')) {
    refreshDevices();
    refreshDeviceActionLog();
  }
}, 15000);
