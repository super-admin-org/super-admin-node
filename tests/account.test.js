const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const { Admin } = require('../dist');
const { matrix } = require('../dist/qrcode');
const { Signer } = require('../dist/security');
const { codeAt, currentStep, match, newSecret, setupLink } = require('../dist/twofactor');
const { writeLook } = require('./account');

const admin = (options) => new Admin(null, { secret: 's'.repeat(32), ...options });

test('codes are those of RFC 6238', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  for (const [seconds, expected] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']]) {
    assert.equal(codeAt(secret, Math.floor(seconds / 30)), expected);
  }
});

test('a code is accepted one step around now', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const [secret, now] = [newSecret(), currentStep()];
  assert.match(secret, /^[A-Z2-7]{32}$/);
  for (const ahead of [-1, 0, 1]) {
    assert.equal(match(secret, codeAt(secret, now + ahead)), now + ahead);
  }
  for (const wrong of [codeAt(secret, now + 9), '', '12345', 'ab٣']) {
    assert.equal(match(secret, wrong), null);
  }
  const code = codeAt(secret, now);
  assert.equal(match(secret, ` ${code.slice(0, 3)} ${code.slice(3)} `), now);
});

test('QR codes are those of the other editions', () => {
  const link = setupLink('Super Admin', 'admin', 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP');
  assert.equal(link, 'otpauth://totp/Super%20Admin:admin?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Super%20Admin&algorithm=SHA1&digits=6&period=30');
  for (const [text, size, digest] of [
    ['A', 21, '2092585037e9da5651bc5530c31a5a1faebf5717f680e96bd47ad1394a60eeed'],
    [link, 49, '6362ce2f9ca158b1f7df89292371c3df4aec2efcd28b87184a97a55c778c6a95'],
    ['long text 0123456789 '.repeat(40), 109, '2d72519d8ad8d2c66fb3c06c1b31ffddbe9d7720c8baabd9c64e99d4c0a9508e'],
  ]) {
    const rows = matrix(text);
    assert.equal(rows.length, size);
    assert.equal(createHash('sha256').update(rows.flat().map(Number).join('')).digest('hex'), digest);
  }
  assert.throws(() => matrix('x'.repeat(3000)), /too long/);
});

test('encrypted texts can only be read with the secret', () => {
  const signer = new Signer('a-secret-for-the-tests-only-0123456789');
  const text = 'JBSWY3DP'.repeat(9);
  const sealed = signer.encrypt(text);
  assert.ok(signer.decrypt(sealed) === text && !sealed.includes('JBSW') && sealed !== signer.encrypt(text));
  const [, body, tag] = sealed.split('.');
  const other = (part) => (part[0] === 'A' ? 'B' : 'A') + part.slice(1);
  for (const wrong of ['', 'v1', 'v1.x.y', `v2.${body}.${tag}`, `v1.${other(body)}.${tag}`, `v1.${body}.${other(tag)}`]) {
    assert.equal(signer.decrypt(wrong), '');
  }
  assert.equal(new Signer('another-secret-for-the-tests-0123456789').decrypt(sealed), '');
  // Made by the Python edition: both can share one database.
  assert.equal(signer.decrypt('v1.GdNJn_phU05Fw6HvfT3PTV7KmfdjlRRAbam779jITajDC74JnCWuTKqvGYaE6uN_Ext7GPCASHjJiRL1Ujqnq6SaLL8BXU_bCjEwJU9rgvxZ-P1Ti9HP0g.HEvl7U7zyJeYC3j_aSFr1B3_4TL6ebq75JUcN5dR_Kc'), text);
  assert.equal(signer.digest('k7q2x-m4dzp'), '2d0c1cd492db63db89dd7302e086d812e46cb54f4ec367c2ea873226aecc11f6');
  assert.deepEqual([signer.mark('hash'), signer.mark('hash', 'sealed')], ['9p-uaOLM_OudLXNWvopIbb', '5sHtpb_JXMHqqwNh_8cknL']);
});

test('wrong options are refused', () => {
  for (const wrong of [{ twoFactor: 'maybe' }, { operationLog: '' }, { manualLanguage: 'french' }, { manualProject: true }]) {
    assert.throws(() => admin(wrong), new RegExp(Object.keys(wrong)[0]));
  }
});

test('wrong manuals are refused', () => {
  for (const [page, manual] of [
    ['/posts', { english: 'Text' }], ['', { english: 'Text' }], ['posts', {}], ['posts', { english: 'Text', steps: ['Press New.'] }],
    ['posts', { english: 'Text', steps: [{ target: 'a' }] }], ['posts', { english: 'Text', needs: [{ english: 'No page' }] }],
  ]) {
    assert.throws(() => admin().manual(page, manual), /Super Admin/);
  }
});

test('wrong templates are refused', () => {
  for (const [name, about, words] of [
    ['Dark', {}, /lowercase/],
    ['tailwind-light', {}, /already/],
    ['dark', { css: ['none.css'] }, /none\.css/],
    ['dark', { css: ['../template.json'] }, /template\.json/],
    ['dark', { swatches: { primary: 'red' } }, /a color/],
    ['dark', { extends: 'nothing' }, /extends/],
  ]) {
    assert.throws(() => admin().template(name, writeLook(about)), words);
  }
  assert.throws(() => admin().template('empty', mkdtempSync(join(tmpdir(), 'sa-look-'))), /can't be read/);
});
