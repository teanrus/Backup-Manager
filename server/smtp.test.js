import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSmtpTransporter } from './smtp.js';

test('SMTP is disabled without importing Nodemailer on Node.js below 20', async () => {
  let importAttempted = false;
  const result = await loadSmtpTransporter('18.19.1', async () => {
    importAttempted = true;
    throw new Error('Nodemailer should not be imported.');
  });

  assert.equal(importAttempted, false);
  assert.equal(result.transporter, null);
  assert.match(result.unavailableReason, /требуется Node\.js 20 или новее/);
});

test('SMTP is disabled when optional Nodemailer is missing', async () => {
  const missingModule = Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' });
  const result = await loadSmtpTransporter('20.0.0', async () => {
    throw missingModule;
  });

  assert.equal(result.transporter, null);
  assert.match(result.unavailableReason, /Nodemailer не установлен/);
});

test('SMTP loads Nodemailer when supported', async () => {
  const transporter = { sendMail() {} };
  const result = await loadSmtpTransporter('20.0.0', async () => ({ default: transporter }));

  assert.equal(result.transporter, transporter);
  assert.equal(result.unavailableReason, '');
});
