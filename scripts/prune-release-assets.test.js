import assert from 'node:assert/strict';
import test from 'node:test';

import { getReleaseAssetsToPrune } from './prune-release-assets.js';

test('keeps the five newest package versions and their checksum sidecars', () => {
  const existingAssets = [
    'backup-manager_3.2.4-0_all.deb',
    'backup-manager_3.2.4-0_all.deb.sha256',
    'backup-manager-3.2.4-0.noarch.rpm',
    'backup-manager-3.2.4-0.noarch.rpm.sha256',
    'backup-manager_3.2.4-1_all.deb',
    'backup-manager_3.2.4-3_all.deb',
    'backup-manager_3.2.4-8_all.deb',
    'backup-manager_3.3.0-3_all.deb',
    'backup-manager_3.3.0-10_all.deb',
    'SHA256SUMS',
  ];
  const currentAssets = [
    'backup-manager_3.4.2-3_all.deb',
    'backup-manager-3.4.2-3.noarch.rpm',
  ];

  assert.deepEqual(
    getReleaseAssetsToPrune(existingAssets, currentAssets),
    [
      'backup-manager_3.2.4-0_all.deb',
      'backup-manager_3.2.4-0_all.deb.sha256',
      'backup-manager-3.2.4-0.noarch.rpm',
      'backup-manager-3.2.4-0.noarch.rpm.sha256',
      'backup-manager_3.2.4-1_all.deb',
    ],
  );
});

test('compares application and package release numbers numerically', () => {
  const existingAssets = [
    'backup-manager_3.9.0-9_all.deb',
    'backup-manager_3.10.0-1_all.deb',
    'backup-manager_3.10.0-9_all.deb',
  ];

  assert.deepEqual(
    getReleaseAssetsToPrune(existingAssets, ['backup-manager_3.10.0-10_all.deb']),
    [],
  );
});

test('leaves unrecognized assets untouched', () => {
  const existingAssets = ['legacy-package.rpm', 'SHA256SUMS.minisig'];

  assert.deepEqual(getReleaseAssetsToPrune(existingAssets, []), []);
});

test('checksum sidecars do not make a missing package version count toward retention', () => {
  const existingAssets = [
    'backup-manager_3.4.0-1_all.deb',
    'backup-manager_3.4.0-2_all.deb',
    'backup-manager_3.4.0-3_all.deb',
    'backup-manager_3.4.0-4_all.deb',
    'backup-manager_3.4.0-5_all.deb',
    'backup-manager_3.9.0-1_all.deb.sha256',
  ];

  assert.deepEqual(
    getReleaseAssetsToPrune(existingAssets, []),
    ['backup-manager_3.9.0-1_all.deb.sha256'],
  );
});
