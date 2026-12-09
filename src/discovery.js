const dgram = require('node:dgram');
const net = require('node:net');
const os = require('node:os');

const DISCOVERY_PORT = 45822;
const DISCOVERY_PROBE = 'HCC_REMOTE_DISCOVER_V1';
const DISCOVERY_RESPONSE = 'HCC_REMOTE_MASTER_V1';

function isPrivateIPv4(address) {
  if (typeof address !== 'string' || net.isIP(address) !== 4) return false;
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  return octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168);
}

function ipv4ToNumber(address) {
  return address.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}

function numberToIPv4(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

function getBroadcastAddresses(interfaces = os.networkInterfaces()) {
  const addresses = new Set();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if ((entry.family !== 'IPv4' && entry.family !== 4) || entry.internal ||
        !isPrivateIPv4(entry.address) || net.isIP(entry.netmask) !== 4) continue;
      const mask = ipv4ToNumber(entry.netmask);
      const broadcast = ((ipv4ToNumber(entry.address) & mask) | (~mask >>> 0)) >>> 0;
      const address = numberToIPv4(broadcast);
      if (address !== entry.address) addresses.add(address);
    }
  }
  return [...addresses];
}

function createMasterDiscoveryResponder({
  address,
  httpPort,
  name = os.hostname(),
  discoveryPort = DISCOVERY_PORT,
  bindAddress = '0.0.0.0',
  onError = () => {}
}) {
  let socket;
  let started = false;
  let startPromise;

  function handleMessage(message, remote) {
    if (message.toString() !== DISCOVERY_PROBE) return;
    if (!isPrivateIPv4(remote.address) && !remote.address.startsWith('127.')) return;
    const response = Buffer.from(JSON.stringify({
      type: DISCOVERY_RESPONSE,
      version: 1,
      name: String(name).slice(0, 64),
      address,
      port: httpPort
    }));
    socket.send(response, remote.port, remote.address, (error) => {
      if (error) onError(error);
    });
  }

  function start() {
    if (startPromise) return startPromise;
    if (started) return Promise.resolve(socket.address().port);
    socket = dgram.createSocket('udp4');
    socket.on('message', handleMessage);
    socket.on('error', (error) => {
      if (!started) return;
      onError(error);
    });
    startPromise = new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.once('listening', () => {
        started = true;
        socket.removeListener('error', reject);
        resolve(socket.address().port);
      });
      socket.bind(discoveryPort, bindAddress);
    });
    return startPromise;
  }

  function stop() {
    if (!socket) return Promise.resolve();
    const current = socket;
    socket = undefined;
    started = false;
    startPromise = undefined;
    return new Promise((resolve) => {
      current.once('close', resolve);
      try {
        current.close();
      } catch {
        resolve();
      }
    });
  }

  return { start, stop };
}

function discoverMasters({
  onMasters,
  onError = () => {},
  discoveryPort = DISCOVERY_PORT,
  intervalMs = 2000,
  targets
}) {
  const socket = dgram.createSocket('udp4');
  const masters = new Map();
  let timer;
  let stopped = false;
  let ready = false;

  function publish() {
    const now = Date.now();
    for (const [key, master] of masters) {
      if (now - master.lastSeen > 10000) masters.delete(key);
    }
    onMasters([...masters.values()]
      .map(({ lastSeen, ...master }) => master)
      .sort((a, b) => a.name.localeCompare(b.name) || a.address.localeCompare(b.address)));
  }

  function handleMessage(raw) {
    if (raw.length > 1024) return;
    let response;
    try {
      response = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!response || response.type !== DISCOVERY_RESPONSE || response.version !== 1 ||
      typeof response.name !== 'string' || typeof response.address !== 'string' ||
      net.isIP(response.address) !== 4 || !isPrivateIPv4(response.address) ||
      !Number.isInteger(response.port) || response.port < 1 || response.port > 65535) return;
    const master = {
      name: response.name.slice(0, 64) || 'HCC Remote master',
      address: response.address,
      port: response.port,
      lastSeen: Date.now()
    };
    masters.set(`${master.address}:${master.port}`, master);
    publish();
  }

  function probe() {
    const destinations = targets || getBroadcastAddresses();
    if (!destinations.length) {
      publish();
      return;
    }
    for (const destination of destinations) {
      socket.send(DISCOVERY_PROBE, discoveryPort, destination, (error) => {
        if (error && !stopped) onError(error);
      });
    }
    publish();
  }

  socket.on('message', handleMessage);
  socket.on('error', (error) => {
    if (ready && !stopped) onError(error);
  });

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, () => {
      ready = true;
      socket.setBroadcast(true);
      probe();
      timer = setInterval(probe, intervalMs);
      resolve(() => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        socket.close();
      });
    });
  });
}

module.exports = {
  DISCOVERY_PORT,
  createMasterDiscoveryResponder,
  discoverMasters,
  getBroadcastAddresses,
  isPrivateIPv4
};
