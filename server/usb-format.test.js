import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateUsbVolumeLabel } from './usb-format.js';

test('USB volume labels accept the default label for each filesystem', () => {
  for (const format of ['ntfs', 'ext4', 'exfat']) {
    assert.equal(validateUsbVolumeLabel(format, 'Backup-Manager'), 'Backup-Manager');
  }
});

test('USB volume labels enforce filesystem limits and reject empty or padded labels', () => {
  assert.throws(() => validateUsbVolumeLabel('ext4', 'я'.repeat(9)), { status: 400 });
  assert.throws(() => validateUsbVolumeLabel('exfat', 'x'.repeat(16)), { status: 400 });
  assert.throws(() => validateUsbVolumeLabel('ntfs', 'x'.repeat(129)), { status: 400 });
  assert.throws(() => validateUsbVolumeLabel('ntfs', '  '), { status: 400 });
  assert.throws(() => validateUsbVolumeLabel('ntfs', 'volume\nname'), { status: 400 });
});
