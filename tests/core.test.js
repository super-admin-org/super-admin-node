const assert = require('node:assert/strict');
const { test } = require('node:test');

const { Admin, KnexBackend, LocalStorage, hasMany, html, rows, when } = require('../dist');
const { parseMultipart } = require('../dist/files');
const { allows } = require('../dist/permissions');
const { Signer, hashPassword, newSession, verifyPassword } = require('../dist/security');

// The same cases as in the Go edition: what the PHP edition's Permission::shouldPassThrough returns.
const CASES = [
  ['', '*', 'DELETE', '/auth/users/3', true],
  ['', '*', 'GET', '/', true],
  ['GET', '/', 'GET', '/', true],
  ['GET', '/', 'GET', '/posts', false],
  ['GET', '/', 'POST', '/', false],
  ['GET,PUT', '/auth/setting', 'PUT', '/auth/setting', true],
  ['GET,PUT', '/auth/setting', 'DELETE', '/auth/setting', false],
  ['', '/posts', 'GET', '/posts/3/edit', false],
  ['', '/posts*', 'GET', '/posts', true],
  ['', '/posts*', 'PUT', '/posts/3', true],
  ['', '/posts/*', 'GET', '/posts', false],
  ['', '/posts/*/edit', 'GET', '/posts/3/edit', true],
  ['', '/auth/roles\r\n/auth/menu', 'GET', '/auth/menu', true],
  ['', '/auth/roles\n/auth/menu', 'GET', '/auth/menu', true],
  ['', 'GET:/posts*', 'GET', '/posts', true],
  ['', 'GET:/posts*', 'POST', '/posts', false],
  ['DELETE', 'GET,POST:/posts*', 'DELETE', '/posts/3', false],
  ['get', '/posts*', 'GET', '/posts', true],
  ['', '/a.b', 'GET', '/axb', false],
  ['', 'posts', 'GET', '/posts', false],
  ['', '/posts/', 'GET', '/posts', true],
  ['', '', 'DELETE', '/posts/3', true],
  ['GET', '', 'GET', '/posts', false],
  ['GET', '', 'GET', '/', true],
];

test('permissions match like the PHP edition', () => {
  for (const [httpMethod, httpPath, method, path, wanted] of CASES) {
    assert.equal(allows({ slug: 'x', httpMethod, httpPath }, method, path), wanted, `${httpMethod} ${httpPath} for ${method} ${path}`);
  }
});

test('passwords', async () => {
  const stored = await hashPassword('পাসওয়ার্ড');
  assert.ok(await verifyPassword('পাসওয়ার্ড', stored));
  for (const broken of [stored, '', 'plain', 'scrypt$1$2$3$4', 'md5$1$1$1$a$b', 'scrypt$x$8$5$a$b']) {
    assert.equal(await verifyPassword('other', broken), false);
  }
  // Written by the Python edition.
  assert.ok(await verifyPassword('shared', 'scrypt$16384$8$5$S-9-JZDbsFJ6fil4fwOEDQ$yz5LP5VZhbFn2qmEyzf2FoMKwpBV4lI6sjS7Qi0YPRA'));
});

test("a session cookie can't be changed, and ends", (t) => {
  const signer = new Signer('x'.repeat(32));
  const cookie = signer.dump(newSession({ user: '1' }));
  assert.equal(signer.load(cookie).user, '1');
  for (const broken of ['a' + cookie, cookie.slice(0, -2), '', '.', 'x.y']) {
    assert.equal(signer.load(broken), null);
  }
  assert.equal(new Signer('y'.repeat(32)).load(cookie), null);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 7201 * 1000 });
  assert.equal(signer.load(cookie), null);
  assert.throws(() => new Signer('short'));
});

test('mistakes in a resource are named', async (t) => {
  const knex = require('knex')({ client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
  t.after(() => knex.destroy());
  await knex.schema.createTable('posts', (t) => { t.increments('id'); t.string('title'); t.string('api_token'); });
  const admin = () => new Admin(new KnexBackend(knex), { secret: 'x'.repeat(32) });
  await assert.rejects(admin().resource('posts', { list: ['titel'] }).ready(), /posts has no field "titel"/);
  await assert.rejects(admin().resource('nothing').ready(), /"nothing" doesn't exist/);
  assert.throws(() => admin().resource('posts', { slug: 'auth/x' }), /uses the path/);
  assert.throws(() => admin().resource('posts').resource('posts'), /slug "[^"]*" is taken/);
  const posts = (await admin().resource('posts').ready()).get('posts');
  assert.deepEqual(posts.columns.map((c) => c.name), ['id', 'title'], 'a secret is not shown unless it is named');
  assert.equal(String(html('<b>x</b>')), '<b>x</b>');
});

test('mistakes in a form are found at the start', async (t) => {
  const knex = require('knex')({ client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
  t.after(() => knex.destroy());
  await knex.schema.createTable('posts', (t) => { t.increments('id'); t.string('title'); t.string('status'); });
  await knex.schema.createTable('comments', (t) => { t.increments('id'); t.integer('post_id'); t.string('author'); });
  const start = (form) => new Admin(new KnexBackend(knex), { secret: 'x'.repeat(32) }).resource('posts', { form }).ready();
  for (const wrong of [
    ['nothing'], ['title', 'title'], [{ name: 'title', kind: 'odd' }], [{ name: 'title', kind: 'tags' }], [when('status', 'live', 'title')],
    [{ name: 'title', end: 'status' }], [rows('title', ['a'])], [hasMany('comments', 'nothing')], [hasMany('comments', 'post_id', undefined, { name: 'title' })],
  ]) {
    await assert.rejects(start(wrong), /^Error: Super Admin/);
  }
  await assert.rejects(start([{ name: 'title', kind: 'image' }]), /needs a storage/);
  assert.ok(await start(['title', { name: 'status', kind: 'timezone' }, hasMany('comments', 'post_id')]));
});

test('multipart bodies', () => {
  const kind = 'multipart/form-data; boundary="a b"';
  const body = Buffer.concat([
    Buffer.from('--a b\r\ncontent-disposition: form-data; name="x"\r\n\r\n1\r\n2\r\n--a b\r\nContent-Disposition: form-data; name="f"; filename="C:\\d\\e.txt"\r\n\r\n'),
    Buffer.from([0, 255]),
    Buffer.from('\r\n--a b--\r\n'),
  ]);
  const { fields, files } = parseMultipart(body, kind, 10);
  assert.deepEqual(fields, [['x', '1\r\n2']]);
  assert.deepEqual([files[0][0], files[0][1].name, [...files[0][1].data]], ['f', 'e.txt', [0, 255]]);
  for (const broken of ['', '--a b', '--a b\r\nnothing']) {
    assert.ok(parseMultipart(Buffer.from(broken), kind, 10));
  }
  assert.equal(parseMultipart(Buffer.from('\r\n--a b'.repeat(20)), kind, 10), null);
});

test('a public folder has addresses', async () => {
  const { mkdtempSync, existsSync } = require('node:fs');
  const folder = mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'sa-'));
  const storage = new LocalStorage(folder, 'https://cdn.test/up/');
  await storage.save('a/b.png', Buffer.from('x'));
  assert.equal(storage.url('a/b.png'), 'https://cdn.test/up/a/b.png');
  assert.equal(String(await storage.read('a/b.png')), 'x');
  await storage.delete('../' + folder.split(/[\\/]/).at(-1));
  assert.ok(existsSync(folder));
  await assert.rejects(storage.save('../x', Buffer.from('x')));
});
