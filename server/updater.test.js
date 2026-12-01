import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { comparePackageVersions, parseDebMetadata, selectReleaseAsset, verifyPackageChecksum } from './updater.js';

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
