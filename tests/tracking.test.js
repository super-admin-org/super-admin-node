const assert = require('node:assert/strict');
const { test } = require('node:test');

const { Mask, MASK } = require('../dist/sensitive');

test('secrets are masked everywhere', () => {
  const mask = new Mask(['iban']);
  assert.deepEqual([mask.clean('password', 'x'), mask.clean('Customer_IBAN', 5)], [MASK, MASK]);
  assert.deepEqual([mask.clean('password', ''), mask.clean('has_password', true)], ['', true]);
  assert.deepEqual(mask.clean('extra', { a: [{ api_token: 'x', b: 1 }] }), { a: [{ api_token: MASK, b: 1 }] });
  assert.deepEqual(mask.clean('', { name: 'smtp_password', value: 'x' }), { name: 'smtp_password', value: MASK });
  assert.equal(mask.clean('note', '{"token": "x"}'), `{"token":"${MASK}"}`);
  for (const same of ['{"title": "password tips"}', '{broken', '[1, 2]', 'password']) {
    assert.equal(mask.clean('note', same), same);
  }
});
