import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createPinnedLookup,
  isWebhookAddressAllowed,
  sendWebhookRequest,
  validateWebhookUrl,
} from './webhook.js';

test('Webhook address policy allows public addresses and gates RFC1918 and ULA ranges', () => {
  assert.equal(isWebhookAddressAllowed('8.8.8.8', 4), true);
  assert.equal(isWebhookAddressAllowed('2001:4860:4860::8888', 6), true);
  assert.equal(isWebhookAddressAllowed('10.20.30.40', 4), false);
  assert.equal(isWebhookAddressAllowed('10.20.30.40', 4, true), true);
  assert.equal(isWebhookAddressAllowed('fd12:3456::1', 6), false);
  assert.equal(isWebhookAddressAllowed('fd12:3456::1', 6, true), true);
  assert.equal(isWebhookAddressAllowed('127.0.0.1', 4, true), false);
  assert.equal(isWebhookAddressAllowed('169.254.169.254', 4, true), false);
  assert.equal(isWebhookAddressAllowed('::1', 6, true), false);
  assert.equal(isWebhookAddressAllowed('fe80::1', 6, true), false);
  assert.equal(isWebhookAddressAllowed('::ffff:10.20.30.40', 6, true), false);
  assert.equal(isWebhookAddressAllowed('3fff::1', 6, true), false);
});

test('Webhook URL rejects credentials and non-HTTP schemes', () => {
  assert.throws(() => validateWebhookUrl('ftp://hooks.example/'), /HTTP\(S\)-адресом/);
  assert.throws(() => validateWebhookUrl('https://user:password@hooks.example/'), /без учётных данных/);
  assert.throws(() => validateWebhookUrl('http://127.0.0.1/', true), /запрещённой или недоверенной сети/);
  assert.doesNotThrow(() => validateWebhookUrl('http://192.168.1.10/hook', true));
});

test('Webhook rejects a public hostname that resolves to private space by default', async () => {
  let requestCount = 0;
  await assert.rejects(sendWebhookRequest({
    url: 'https://hooks.example/notify',
    payload: { message: 'test' },
    allowPrivateNetwork: false,
  }, {
    resolveHost: async () => [{ address: '10.1.2.3', family: 4 }],
    request: async () => {
      requestCount += 1;
      return { statusCode: 200 };
    },
  }), /Имя Webhook разрешилось в запрещённый или недоверенный IP-адрес/);
  assert.equal(requestCount, 0);
});

test('Webhook pins explicitly allowed private DNS results to the connection', async () => {
  const resolvedAddress = { address: '192.168.1.20', family: 4 };
  let requestOptions;
  await sendWebhookRequest({
    url: 'https://monitor.internal/notify',
    payload: { message: 'test' },
    secret: 'webhook-secret',
    allowPrivateNetwork: true,
  }, {
    resolveHost: async () => [resolvedAddress],
    request: async (url, headers, body, addresses) => {
      requestOptions = { url, headers, body, addresses };
      return { statusCode: 200 };
    },
  });
  assert.deepEqual(requestOptions.addresses, [resolvedAddress]);
  assert.equal(requestOptions.headers['X-Backup-Manager-Secret'], 'webhook-secret');
});

test('Webhook revalidates private redirect destinations before following them', async () => {
  let requestCount = 0;
  await assert.rejects(sendWebhookRequest({
    url: 'https://hooks.example/notify',
    payload: { message: 'test' },
  }, {
    resolveHost: async () => [{ address: '8.8.8.8', family: 4 }],
    request: async () => {
      requestCount += 1;
      return { statusCode: 307, location: 'http://10.1.2.3/internal' };
    },
  }), /Адрес перенаправления Webhook запрещён/);
  assert.equal(requestCount, 1);
});

test('Webhook re-resolves the same host after redirects to prevent DNS rebinding', async () => {
  const resolvedAddresses = [
    [{ address: '8.8.8.8', family: 4 }],
    [{ address: '10.1.2.3', family: 4 }],
  ];
  let resolutionCount = 0;
  let requestCount = 0;
  await assert.rejects(sendWebhookRequest({
    url: 'https://hooks.example/notify',
    payload: { message: 'test' },
  }, {
    resolveHost: async () => resolvedAddresses[resolutionCount++],
    request: async () => {
      requestCount += 1;
      return { statusCode: 307, location: '/next' };
    },
  }), /Имя Webhook разрешилось в запрещённый или недоверенный IP-адрес/);
  assert.equal(resolutionCount, 2);
  assert.equal(requestCount, 1);
});

test('Webhook does not follow method-changing redirects or HTTPS downgrades', async () => {
  let requestCount = 0;
  const request = async () => {
    requestCount += 1;
    return { statusCode: 302, location: 'https://other.example/notify' };
  };
  await assert.rejects(sendWebhookRequest({
    url: 'https://hooks.example/notify',
    payload: { message: 'test' },
  }, {
    resolveHost: async () => [{ address: '8.8.8.8', family: 4 }],
    request,
  }), /HTTP 302/);
  assert.equal(requestCount, 1);

  await assert.rejects(sendWebhookRequest({
    url: 'https://hooks.example/notify',
    payload: { message: 'test' },
  }, {
    resolveHost: async () => [{ address: '8.8.8.8', family: 4 }],
    request: async () => ({ statusCode: 307, location: 'http://hooks.example/notify' }),
  }), /не может перенаправлять с HTTPS на HTTP/);
});

test('Webhook follows validated cross-origin redirects without forwarding the secret', async () => {
  const resolvedHosts = [];
  const requests = [];
  await sendWebhookRequest({
    url: 'http://monitor.internal/start',
    payload: { message: 'test' },
    secret: 'webhook-secret',
    allowPrivateNetwork: true,
  }, {
    resolveHost: async hostname => {
      resolvedHosts.push(hostname);
      return [{ address: hostname === 'monitor.internal' ? '10.1.2.3' : '192.168.1.30', family: 4 }];
    },
    request: async (url, headers) => {
      requests.push({ url: url.href, headers: { ...headers } });
      return requests.length === 1
        ? { statusCode: 307, location: 'https://alerts.internal/hook' }
        : { statusCode: 200 };
    },
  });
  assert.deepEqual(resolvedHosts, ['monitor.internal', 'alerts.internal']);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].headers['X-Backup-Manager-Secret'], 'webhook-secret');
  assert.equal('X-Backup-Manager-Secret' in requests[1].headers, false);
});

test('pinned DNS lookup returns only the previously validated addresses', () => {
  const addresses = [
    { address: '192.168.1.20', family: 4 },
    { address: 'fd12:3456::1', family: 6 },
  ];
  const lookup = createPinnedLookup(addresses);
  let allResult;
  let firstResult;
  let familyResult;
  lookup('attacker-controlled.example', { all: true }, (...args) => { allResult = args; });
  lookup('attacker-controlled.example', {}, (...args) => { firstResult = args; });
  lookup('attacker-controlled.example', { family: 6 }, (...args) => { familyResult = args; });

  assert.deepEqual(allResult, [null, addresses]);
  assert.deepEqual(firstResult, [null, '192.168.1.20', 4]);
  assert.deepEqual(familyResult, [null, 'fd12:3456::1', 6]);
});
