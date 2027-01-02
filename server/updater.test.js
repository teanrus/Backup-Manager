import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  comparePackageVersions,
  fetchReleaseMetadata,
  parseDebMetadata,
  parseReleaseAssetsPage,
  preparePackageUpdate,
  readUpdateStatus,
  selectReleaseAsset,
  verifyPackageChecksum,
  verifyChecksumManifestSignature,
} from './updater.js';

test('package versions compare application version and package release numerically', () => {
  assert.equal(comparePackageVersions('3.2.2-10', '3.2.2-9'), 1);
  assert.equal(comparePackageVersions('3.10.0-1', '3.9.9-99'), 1);
  assert.equal(comparePackageVersions('3.2.2-7.el9', '3.2.2-7'), 0);
});

test('update selection chooses the newest matching package asset', () => {
  const release = {
    tag_name: 'dist',
    draft: false,
    assets: [
      { name: 'backup-manager_3.2.2-6_all.deb' },
      { name: 'backup-manager_3.2.2-8_all.deb' },
      { name: 'backup-manager-3.2.2-9.noarch.rpm' },
      { name: 'SHA256SUMS' },
      { name: 'notes.txt' },
    ],
  };

  assert.deepEqual(selectReleaseAsset(release, 'deb'), {
    name: 'backup-manager_3.2.2-8_all.deb',
    version: '3.2.2-8',
  });
  assert.deepEqual(selectReleaseAsset(release, 'rpm'), {
    name: 'backup-manager-3.2.2-9.noarch.rpm',
    version: '3.2.2-9',
  });
});

test('update selection rejects wrong release tag and missing package assets', () => {
  assert.throws(() => selectReleaseAsset({ tag_name: 'v3.2.2', assets: [] }, 'deb'), /Release с тегом dist/);
  assert.throws(() => selectReleaseAsset({ tag_name: 'dist', assets: [] }, 'rpm'), /не найден пакет формата RPM/);
  assert.throws(() => selectReleaseAsset({
    tag_name: 'dist',
    assets: [{ name: 'backup-manager_3.2.2-8_all.deb' }],
  }, 'deb'), /не найден файл контрольных сумм SHA256SUMS/);
});

test('release assets fallback parses the public GitHub assets page', () => {
  const release = parseReleaseAssetsPage(`
    <a href="/teanrus/Backup-Manager/releases/download/dist/backup-manager_3.2.4-5_all.deb">package</a>
    <a href="https://github.com/teanrus/Backup-Manager/releases/download/dist/SHA256SUMS">checksums</a>
    <a href="/teanrus/Backup-Manager/archive/refs/tags/dist.zip">source</a>
  `);
  assert.deepEqual(selectReleaseAsset(release, 'deb'), {
    name: 'backup-manager_3.2.4-5_all.deb',
    version: '3.2.4-5',
  });
});

test('release metadata falls back to the public assets page after GitHub API 403', async () => {
  const requestedUrls = [];
  const release = await fetchReleaseMetadata(async url => {
    requestedUrls.push(String(url));
    if (requestedUrls.length === 1) return new Response('rate limit exceeded', { status: 403 });
    return new Response(
      '<a href="/teanrus/Backup-Manager/releases/download/dist/backup-manager_3.2.4-5_all.deb"></a>' +
      '<a href="/teanrus/Backup-Manager/releases/download/dist/SHA256SUMS"></a>',
      { status: 200 },
    );
  });
  assert.equal(requestedUrls.length, 2);
  assert.match(requestedUrls[1], /\/releases\/expanded_assets\/dist$/);
  assert.equal(selectReleaseAsset(release, 'deb').version, '3.2.4-5');
});

test('DEB metadata parsing handles the labeled output of dpkg-deb --field', () => {
  assert.deepEqual(parseDebMetadata(
    'Package: backup-manager\nVersion: 3.2.3-2\nArchitecture: all\n',
  ), {
    name: 'backup-manager',
    version: '3.2.3-2',
    architecture: 'all',
  });
});

test('downloaded package checksum must match its unique SHA256SUMS entry', () => {
  const packageBytes = Buffer.from('package content');
  const checksum = createHash('sha256').update(packageBytes).digest('hex');
  const manifest = `${checksum}  backup-manager_3.2.3-7_all.deb\n`;

  assert.doesNotThrow(() => verifyPackageChecksum(packageBytes, manifest, 'backup-manager_3.2.3-7_all.deb'));
  assert.throws(
    () => verifyPackageChecksum(Buffer.from('modified package'), manifest, 'backup-manager_3.2.3-7_all.deb'),
    /Контрольная сумма SHA-256 .* не совпадает/,
  );
  assert.throws(
    () => verifyPackageChecksum(packageBytes, manifest, 'backup-manager_3.2.3-8_all.deb'),
    /должна быть ровно одна контрольная сумма/,
  );
  assert.throws(
    () => verifyPackageChecksum(packageBytes, `${manifest}${manifest}`, 'backup-manager_3.2.3-7_all.deb'),
    /должна быть ровно одна контрольная сумма/,
  );
});

test('package update rejects a missing checksum signature', async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-signature-test-'));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('not found', { status: 404 });
  try {
    await assert.rejects(
      verifyChecksumManifestSignature(temporaryDirectory, 'checksums'),
      /Не удалось скачать подпись контрольных сумм из GitHub \(HTTP 404\)/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('package update rejects a malformed checksum signature', async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-signature-test-'));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('not a minisign signature', { status: 200 });
  try {
    await assert.rejects(
      verifyChecksumManifestSignature(temporaryDirectory, 'checksums'),
      /имеет некорректный формат/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('package update uses its bundled Minisign executable when available', async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-signature-test-'));
  const bundledMinisignPath = path.join(temporaryDirectory, 'minisign');
  const executedPath = path.join(temporaryDirectory, 'executed-path');
  const originalFetch = globalThis.fetch;
  const originalExecutedPath = process.env.MINISIGN_EXECUTED_PATH;
  const originalPublicKey = process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY;
  await writeFile(
    bundledMinisignPath,
    '#!/bin/sh\nprintf "%s" "$0" > "$MINISIGN_EXECUTED_PATH"\nexit 0\n',
  );
  await chmod(bundledMinisignPath, 0o755);
  process.env.MINISIGN_EXECUTED_PATH = executedPath;
  process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY = 'untrusted comment: test public key\nfake-key';
  globalThis.fetch = async () => new Response('untrusted comment: test signature\nfake-signature\n', { status: 200 });
  try {
    await verifyChecksumManifestSignature(temporaryDirectory, 'checksums', {
      minisignPath: bundledMinisignPath,
    });
    assert.equal(await readFile(executedPath, 'utf8'), bundledMinisignPath);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalExecutedPath === undefined) delete process.env.MINISIGN_EXECUTED_PATH;
    else process.env.MINISIGN_EXECUTED_PATH = originalExecutedPath;
    if (originalPublicKey === undefined) delete process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY;
    else process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY = originalPublicKey;
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('package update rejects a checksum signature that fails public-key verification', async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-signature-test-'));
  const binDirectory = path.join(temporaryDirectory, 'bin');
  const originalFetch = globalThis.fetch;
  const originalPath = process.env.PATH;
  const originalPublicKey = process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY;
  await mkdir(binDirectory);
  await writeFile(path.join(binDirectory, 'minisign'), '#!/bin/sh\nprintf "signature verification failed\\n" >&2\nexit 1\n');
  await chmod(path.join(binDirectory, 'minisign'), 0o755);
  process.env.PATH = `${binDirectory}${path.delimiter}${originalPath || ''}`;
  process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY = 'untrusted comment: test public key\nnot-a-public-key';
  globalThis.fetch = async () => new Response('untrusted comment: test signature\nnot-a-signature\n', { status: 200 });
  try {
    await assert.rejects(
      verifyChecksumManifestSignature(temporaryDirectory, 'checksums'),
      /Подпись файла контрольных сумм не прошла проверку: signature verification failed/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalPublicKey === undefined) delete process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY;
    else process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY = originalPublicKey;
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('package update starts only after the prepared response is handed off', async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-update-test-'));
  const binDirectory = path.join(temporaryDirectory, 'bin');
  const dataDirectory = path.join(temporaryDirectory, 'data');
  const packageBytes = Buffer.from('verified package bytes');
  const assetName = 'backup-manager_3.2.6-1_all.deb';
  const checksum = createHash('sha256').update(packageBytes).digest('hex');
  const originalFetch = globalThis.fetch;
  const originalPath = process.env.PATH;
  const originalPublicKey = process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY;
  let fetchCount = 0;
  await mkdir(binDirectory);
  await mkdir(dataDirectory);
  await writeFile(path.join(binDirectory, 'dpkg-deb'), '#!/bin/sh\nprintf "Package: backup-manager\\nVersion: 3.2.6-1\\nArchitecture: all\\n"\n');
  await writeFile(
    path.join(binDirectory, 'systemd-run'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$SYSTEMD_RUN_LOG"\n',
  );
  await writeFile(path.join(binDirectory, 'minisign'), '#!/bin/sh\nexit 0\n');
  await chmod(path.join(binDirectory, 'dpkg-deb'), 0o755);
  await chmod(path.join(binDirectory, 'systemd-run'), 0o755);
  await chmod(path.join(binDirectory, 'minisign'), 0o755);
  process.env.PATH = `${binDirectory}${path.delimiter}${originalPath}`;
  process.env.SYSTEMD_RUN_LOG = path.join(temporaryDirectory, 'systemd-run.log');
  process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY = 'untrusted comment: test public key\nfake-key';
  globalThis.fetch = async () => {
    fetchCount += 1;
    if (fetchCount === 1) return new Response(`${checksum}  ${assetName}\n`, { status: 200 });
    if (fetchCount === 2) return new Response('untrusted comment: test signature\nfake-signature\n', { status: 200 });
    return new Response(packageBytes, { status: 200 });
  };

  try {
    const prepared = await preparePackageUpdate({
      assetName,
      latestVersion: '3.2.6-1',
      format: 'deb',
      installer: 'apt-get',
    }, dataDirectory, '/usr/share/backup-manager/server/install-package-update.sh');

    assert.equal(fetchCount, 3);
    assert.equal((await readUpdateStatus(dataDirectory)).status, 'installing');
    await assert.rejects(readFile(process.env.SYSTEMD_RUN_LOG), { code: 'ENOENT' });
    await prepared.start();
    await prepared.start();
    const systemdArguments = (await readFile(process.env.SYSTEMD_RUN_LOG, 'utf8')).split('\n');
    assert.ok(systemdArguments.some(argument => argument.endsWith(assetName)));
    assert.ok(systemdArguments.includes('apt-get'));
  } finally {
    globalThis.fetch = originalFetch;
    process.env.PATH = originalPath;
    delete process.env.SYSTEMD_RUN_LOG;
    if (originalPublicKey === undefined) delete process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY;
    else process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY = originalPublicKey;
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
