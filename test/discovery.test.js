const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createMasterDiscoveryResponder,
  discoverMasters,
  getBroadcastAddresses,
  isPrivateIPv4
} = require('../src/discovery');

test('LAN discovery targets only private IPv4 subnet broadcasts', () => {
  assert.equal(isPrivateIPv4('10.2.3.4'), true);
  assert.equal(isPrivateIPv4('172.31.0.2'), true);
  assert.equal(isPrivateIPv4('172.32.0.2'), false);
  assert.equal(isPrivateIPv4('192.168.10.8'), true);
  assert.equal(isPrivateIPv4('8.8.8.8'), false);
  assert.deepEqual(getBroadcastAddresses({
    lab: [
      { address: '192.168.10.14', netmask: '255.255.255.0', family: 'IPv4', internal: false },
      { address: '10.20.1.8', netmask: '255.255.0.0', family: 'IPv4', internal: false },
      { address: '8.8.8.8', netmask: '255.255.255.0', family: 'IPv4', internal: false },
      { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }
    ]
  }), ['192.168.10.255', '10.20.255.255']);
});

test('LAN discovery finds a master and returns only its connection address', async () => {
  const responder = createMasterDiscoveryResponder({
    address: '192.168.10.20',
    httpPort: 45821,
    name: 'Lab Master',
    discoveryPort: 0,
    bindAddress: '127.0.0.1'
  });
  let stopDiscovery;
  try {
    const port = await responder.start();
    const found = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Master was not discovered')), 1500);
      discoverMasters({
        discoveryPort: port,
        intervalMs: 50,
        targets: ['127.0.0.1'],
        onMasters: (masters) => {
          if (masters.length) {
            clearTimeout(timeout);
            resolve(masters);
          }
        },
        onError: reject
      }).then((stop) => { stopDiscovery = stop; }, reject);
    });

    assert.deepEqual(await found, [{
      name: 'Lab Master',
      address: '192.168.10.20',
      port: 45821
    }]);
  } finally {
    if (stopDiscovery) stopDiscovery();
    await responder.stop();
  }
});
