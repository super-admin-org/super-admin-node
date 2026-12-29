const assert = require('node:assert/strict');
const { test } = require('node:test');
const knexOf = require('knex');

const { Admin, KnexBackend, cells, install } = require('../dist');
const { Shown, applyLooks } = require('../dist/cells');
const { installed } = require('../dist/tools');

const show = async (look, value) => String(await applyLooks([look].flat(), new Shown({}, value, String(value ?? ''), String)));

test('wrong looks', () => {
  assert.throws(() => cells.badge({ a: 'pink' }), /a badge can't be pink/);
  assert.throws(() => cells.progress(0), /above 0/);
});

test('dates, sizes and numbers that are text', async () => {
  assert.equal(await show(cells.date({ dateStyle: 'short' }), '2026-12-05'), '05/12/2026');
  assert.equal(await show(cells.date({ timeStyle: 'short' }), '2026-12-05 09:30:00'), '09:30');
  assert.equal(await show(cells.date({ timeStyle: 'short' }), '17:05:00'), '17:05');
  assert.equal(await show(cells.date(), 'soon'), 'soon');
  assert.equal(await show(cells.date(), null), '');
  assert.equal(await show(cells.size(), '1048576'), '1 MB');
  assert.match(await show(cells.progress(10), '2.50'), /width: 25\.0%/);
  assert.equal(await show(cells.limit(3), 'a<b>c'), 'a&#60;b…');
  assert.equal(await show(cells.using({ 1: 'Yes!' }, 'No!'), true), 'Yes!');
});

test('the names of extensions', () => {
  class ShopTools { register() {} }
  const admin = new Admin(null, { secret: 'x'.repeat(40) });
  const made = [new ShopTools(), new ShopTools()].map((one) => { const found = installed(admin, one); admin.extensions.push(found); return found; });
  assert.deepEqual(made.map(({ name, title }) => [name, title]), [['shop-tools', 'Shop Tools'], ['shop-tools-2', 'Shop Tools']]);
  assert.throws(() => admin.guard('nothing', {}), /no resource or page "nothing"/);
});

test('an older database gets the new columns', async () => {
  const knex = knexOf({ client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
  try {
    const backend = new KnexBackend(knex);
    await backend.createTables();
    await knex.schema.alterTable('admin_users', (table) => { table.dropColumn('avatar'); });
    await knex.schema.dropTable('admin_config');
    assert.equal((await backend.system('users')).fields.avatar, undefined);
    const admin = new Admin(backend, { secret: 'x'.repeat(40) });
    await install(admin, { password: 'a long password' });
    assert.equal((await (await backend.system('users')).find('username', 'admin')).avatar, null);
  } finally {
    await knex.destroy();
  }
});
