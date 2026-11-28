import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import https from 'node:https';
import { pinnedLookup } from '../src/webhook.mjs';

test('pinned lookup returns exactly the selected address for either Node callback shape', () => {
  const resolvePinned = pinnedLookup('203.0.113.17', 4);
  resolvePinned('unused', { all: true }, (...args) =>
    assert.deepEqual(args, [null, [{ address: '203.0.113.17', family: 4 }]]));
  resolvePinned('unused', { all: false }, (...args) =>
    assert.deepEqual(args, [null, '203.0.113.17', 4]));
});

test('HTTPS AutoSelectFamily uses the pinned address; loopback fixture makes no remote call', async () => {
  let accepted = 0;
  const tcp = net.createServer(socket => { accepted++; socket.destroy(); });
  await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve));
  const port = tcp.address().port;
  function check(lookup) {
    return new Promise(resolve => {
      const request = https.request('https://fixture.invalid:' + port + '/', {
        agent: false, autoSelectFamily: true, method: 'POST', lookup,
        signal: AbortSignal.timeout(2500)
      }, () => resolve('UNEXPECTED_HTTPS_RESPONSE'));
      request.on('error', error => resolve(error.code));
      request.end();
    });
  }
  try {
    assert.equal(await check((_host, _options, cb) => cb(null, '127.0.0.1', 4)), 'ERR_INVALID_IP_ADDRESS');
    assert.equal(accepted, 0);
    assert.equal(await check(pinnedLookup('127.0.0.1', 4)), 'ECONNRESET');
    assert.equal(accepted, 1);
  } finally {
    tcp.close();
  }
});
