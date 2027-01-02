import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';

function makeBlockList(subnets) {
  const blockList = new BlockList();
  for (const [subnet, prefix, family] of subnets) {
    blockList.addSubnet(subnet, prefix, family);
  }
  return blockList;
}

const privateIPv4 = makeBlockList([
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
]);
const nonPublicIPv4 = makeBlockList([
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.0.2.0', 24, 'ipv4'],
  ['192.88.99.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
]);
const privateIPv6 = makeBlockList([['fc00::', 7, 'ipv6']]);
const globalIPv6 = makeBlockList([['2000::', 3, 'ipv6']]);
const specialIPv6 = makeBlockList([
  ['2001::', 23, 'ipv6'],
  ['2001:db8::', 32, 'ipv6'],
  ['2002::', 16, 'ipv6'],
  ['3fff::', 20, 'ipv6'],
]);
const ipv4MappedIPv6 = makeBlockList([['::ffff:0:0', 96, 'ipv6']]);

const redirectStatuses = new Set([307, 308]);
const maxRedirects = 5;
const maxDnsAnswers = 32;

export function isWebhookAddressAllowed(address, family, allowPrivateNetwork = false) {
  const detectedFamily = isIP(address);
  if (!detectedFamily || (family && family !== detectedFamily)) return false;
  if (detectedFamily === 4) {
    if (privateIPv4.check(address, 'ipv4')) return allowPrivateNetwork;
    return !nonPublicIPv4.check(address, 'ipv4');
  }
  if (privateIPv6.check(address, 'ipv6')) return allowPrivateNetwork;
  return globalIPv6.check(address, 'ipv6') &&
    !specialIPv6.check(address, 'ipv6') &&
    !ipv4MappedIPv6.check(address, 'ipv6');
}

export function validateWebhookUrl(value, allowPrivateNetwork = false) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Укажите корректный адрес Webhook.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.href.length > 2048) {
    throw new Error('Webhook должен быть HTTP(S)-адресом длиной не более 2048 символов без учётных данных.');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('Webhook не может обращаться к localhost или loopback-адресам.');
  }
  const family = isIP(hostname);
  if (family && !isWebhookAddressAllowed(hostname, family, allowPrivateNetwork)) {
    throw new Error('Адрес Webhook относится к запрещённой или недоверенной сети.');
  }
  return url;
}

async function resolveAndValidate(url, allowPrivateNetwork, resolveHost) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  let addresses;
  try {
    addresses = family
      ? [{ address: hostname, family }]
      : await resolveHost(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(`Не удалось разрешить адрес Webhook: ${error.message}`);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error('Имя Webhook не разрешилось ни в один IP-адрес.');
  }
  if (addresses.length > maxDnsAnswers) {
    throw new Error('DNS-имя Webhook вернуло слишком много IP-адресов.');
  }
  if (addresses.some(({ address, family: addressFamily }) =>
    !isWebhookAddressAllowed(address, addressFamily, allowPrivateNetwork))) {
    throw new Error('Имя Webhook разрешилось в запрещённый или недоверенный IP-адрес.');
  }
  return addresses;
}

export function createPinnedLookup(addresses) {
  return (_hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const matchingAddresses = options?.family
      ? addresses.filter(address => address.family === options.family)
      : addresses;
    if (matchingAddresses.length === 0) {
      callback(new Error('Для Webhook не найден проверенный адрес требуемого семейства IP.'));
      return;
    }
    if (options?.all) {
      callback(null, matchingAddresses);
    } else {
      callback(null, matchingAddresses[0].address, matchingAddresses[0].family);
    }
  };
}

function requestWebhook(url, headers, body, addresses, signal) {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const outgoing = request(url, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': Buffer.byteLength(body),
      },
      lookup: createPinnedLookup(addresses),
      signal,
    }, response => {
      response.once('error', reject);
      response.resume();
      resolve({
        statusCode: response.statusCode ?? 0,
        location: response.headers.location,
      });
    });
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

export async function sendWebhookRequest({
  url: urlValue,
  payload,
  secret,
  allowPrivateNetwork = false,
}, {
  resolveHost = dnsLookup,
  request = requestWebhook,
} = {}) {
  let currentUrl = validateWebhookUrl(urlValue, allowPrivateNetwork);
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'Backup-Manager',
  };
  if (secret) headers['X-Backup-Manager-Secret'] = secret;
  const signal = AbortSignal.timeout(10_000);
  let secretMayBeForwarded = true;

  for (let redirectCount = 0; ; redirectCount += 1) {
    const addresses = await resolveAndValidate(currentUrl, allowPrivateNetwork, resolveHost);
    const response = await request(
      currentUrl,
      secretMayBeForwarded ? headers : Object.fromEntries(
        Object.entries(headers).filter(([name]) => name !== 'X-Backup-Manager-Secret'),
      ),
      body,
      addresses,
      signal,
    );
    if (response.statusCode >= 200 && response.statusCode < 300) return;
    if (!redirectStatuses.has(response.statusCode)) {
      throw new Error(`Webhook вернул HTTP ${response.statusCode}. Поддерживаются только проверенные перенаправления 307/308.`);
    }
    if (redirectCount >= maxRedirects) {
      throw new Error('Webhook превысил допустимое число перенаправлений.');
    }
    if (typeof response.location !== 'string' || response.location.length > 2048) {
      throw new Error('Webhook вернул некорректный адрес перенаправления.');
    }

    let redirectedUrl;
    try {
      redirectedUrl = validateWebhookUrl(new URL(response.location, currentUrl).href, allowPrivateNetwork);
    } catch (error) {
      throw new Error(`Адрес перенаправления Webhook запрещён: ${error.message}`);
    }
    if (currentUrl.protocol === 'https:' && redirectedUrl.protocol !== 'https:') {
      throw new Error('Webhook не может перенаправлять с HTTPS на HTTP.');
    }
    if (redirectedUrl.origin !== currentUrl.origin) secretMayBeForwarded = false;
    currentUrl = redirectedUrl;
  }
}
