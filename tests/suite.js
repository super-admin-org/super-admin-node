// The same tests for every framework. Each framework has its own file, which starts a server for an Admin.
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { afterEach, beforeEach, test } = require('node:test');
const knexOf = require('knex');

const { Admin, Invalid, KnexBackend, LocalStorage, createUser, install, resetPassword } = require('../dist');
const { MASK } = require('../dist/admin');
const account = require('./account');
const forms = require('./forms');
const lists = require('./lists');
const more = require('./more');
const pages = require('./pages');
const tools = require('./tools');
const tracking = require('./tracking');

require('../dist/security').COST.n = 16; // The real cost would make the tests minutes slower.

const PASSWORD = 'correct horse';
const TABLES = ['shop_notes', 'shop_shelves', 'shop_task_tags', 'shop_tasks', 'shop_events', 'shop_comments', 'shop_post_tags', 'shop_posts', 'shop_tags', 'shop_categories', 'admin_role_menu', 'admin_user_permissions',
  'admin_role_permissions', 'admin_role_users', 'admin_config', 'admin_change_history', 'admin_settings', 'admin_operation_log', 'admin_menu', 'admin_users', 'admin_roles', 'admin_permissions'];

function connect() {
  const { SA_TEST_CLIENT: client, SA_TEST_URL: connection } = process.env;
  return knexOf(client ? { client, connection, pool: { min: 0, max: 5 } } : { client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
}

async function shop(knex) {
  for (const table of TABLES) {
    await knex.schema.dropTableIfExists(table);
  }
  await knex.schema.createTable('shop_categories', (t) => { t.increments('id'); t.string('name', 50).notNullable().unique(); });
  await knex.schema.createTable('shop_tags', (t) => { t.increments('id'); t.string('name', 50).notNullable(); });
  await knex.schema.createTable('shop_posts', (t) => {
    t.increments('id');
    t.string('title', 100).notNullable();
    t.string('slug', 100).notNullable().unique();
    t.text('body');
    t.string('status', 10).notNullable().defaultTo('draft');
    t.decimal('price', 8, 2);
    t.boolean('featured').notNullable().defaultTo(false);
    t.datetime('published_at', { useTz: false });
    t.date('due_on');
    t.integer('category_id').unsigned().notNullable().references('id').inTable('shop_categories');
  });
  await knex.schema.createTable('shop_post_tags', (t) => {
    t.integer('post_id').unsigned().notNullable();
    t.integer('tag_id').unsigned().notNullable();
    t.primary(['post_id', 'tag_id']);
  });
  await forms.tables(knex);
  await lists.tables(knex);
  await pages.tables(knex);
  await tracking.tables(knex);
}

class Page {
  constructor(status, text, headers) {
    Object.assign(this, { status, text, headers });
  }

  get words() {
    const plain = { lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' };
    return this.text.replace(/<[^>]+>/g, ' ').replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => plain[name]).replace(/\s+/g, ' ');
  }
}

/** Keeps the cookies, and sends the token of the last page. */
class Browser {
  constructor(send, admin, knex) {
    Object.assign(this, { send, admin, knex, cookie: '', token: '', referer: '' });
  }

  async request(method, path, body, type = 'application/x-www-form-urlencoded', more = {}) {
    const headers = { cookie: this.cookie, ...(body && { 'content-type': type }), ...(this.referer && { referer: this.referer }), ...more };
    const answer = await this.send('/admin' + path, { method, headers, body: Buffer.isBuffer(body) ? body : body?.toString(), redirect: 'manual' });
    const [cookie] = answer.headers.getSetCookie();
    if (cookie) {
      this.cookie = cookie.split(';')[0];
    }
    const page = new Page(answer.status, await answer.text(), answer.headers);
    this.token = page.text.match(/name="_token" value="([^"]+)"/)?.[1] ?? this.token;
    return page;
  }

  get(path) {
    return this.request('GET', path);
  }

  post(path, data = {}, method = '') {
    const body = new URLSearchParams({ _token: this.token, ...(method && { _method: method }) });
    for (const [name, value] of Object.entries(data)) {
      [value].flat().forEach((one) => body.append(name, one));
    }
    return this.request('POST', path, body);
  }

  /** What the script of the list sends. */
  async fetch(path, data, token = this.token) {
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(data)) {
      [value].flat().forEach((one) => body.append(name, one));
    }
    const headers = { 'x-csrf-token': token, accept: 'application/json' };
    const page = await this.request('PUT', path, body, undefined, headers);
    assert.equal(page.headers.get('content-type'), 'application/json', page.text);
    page.data = JSON.parse(page.text);
    return page;
  }

  /** `files` are triples of field, file name and content. */
  upload(path, files, data = {}, method = '') {
    const parts = [];
    for (const [name, value] of Object.entries({ _token: this.token, ...(method && { _method: method }), ...data })) {
      [value].flat().forEach((one) => parts.push(Buffer.from(`--sep\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${one}\r\n`)));
    }
    for (const [name, filename, content] of files) {
      parts.push(Buffer.from(`--sep\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: a/b\r\n\r\n`), Buffer.from(content), Buffer.from('\r\n'));
    }
    return this.request('POST', path, Buffer.concat([...parts, Buffer.from('--sep--\r\n')]), 'multipart/form-data; boundary=sep');
  }

  async login(username = 'admin', password = PASSWORD) {
    await this.get('/auth/login');
    const page = await this.post('/auth/login', { username, password });
    if (page.status === 303) {
      await this.get('/');
    }
    return page;
  }

  async source(slug) {
    return (await this.admin.ready()).get(slug).source;
  }

  async make(slug, data) {
    const page = await this.post('/' + slug, data);
    assert.equal(page.status, 303, page.words);
    return (await (await this.source(slug)).list({ sort: 'id', descending: true })).rows[0].id;
  }
}

/** `start(admin)` gives `send(path, options)` like fetch, and `stop()`. */
module.exports = function suite(name, start) {
  let knex, browser, stop;

  beforeEach(async () => {
    knex = connect();
    await shop(knex);
    const admin = new Admin(new KnexBackend(knex), { secret: 'a-secret-for-the-tests-only-0123456789', title: 'Shop', storage: new LocalStorage(mkdtempSync(join(tmpdir(), 'sa-'))), maxBody: 4 * 1024 * 1024 });
    admin.resource('shop_categories', { slug: 'categories', title: 'Categories', search: ['name'] });
    admin.resource('shop_posts', {
      slug: 'posts',
      title: 'Posts',
      relations: { category_id: { table: 'shop_categories' } },
      many: { tags: { table: 'shop_tags', through: 'shop_post_tags', from: 'post_id', to: 'tag_id' } },
      list: ['id', 'title', 'status', 'category_id', 'tags', 'featured'],
      form: ['title', 'slug', 'body', { name: 'status', options: [['draft', 'Draft'], ['live', 'Live']] }, 'price', 'featured', 'published_at', 'due_on', 'category_id', 'tags', forms.comments],
      search: ['title', 'body'],
      filters: ['status', 'category_id', 'featured'],
    });
    admin.resource('shop_events', { slug: 'events', title: 'Events', kinds: forms.KINDS, form: forms.eventForm, list: ['id', 'name', 'cover', 'guide', 'words', 'days'] });
    lists.add(admin);
    pages.add(admin);
    tracking.add(admin);
    tools.add(admin);
    more.add(admin);
    await install(admin, { password: PASSWORD });
    const server = await start(admin);
    stop = server.stop;
    browser = new Browser(server.send, admin, knex);
  });

  afterEach(async () => {
    await stop?.();
    await knex.destroy();
  });

  const it = (title, run) => test(`${name}: ${title}`, (t) => run(browser, t));

  it('the login', async (b) => {
    let page = await b.get('/posts');
    assert.deepEqual([page.status, page.headers.get('location')], [303, '/admin/auth/login']);
    assert.equal((await b.login('admin', 'wrong')).status, 422);
    assert.equal((await b.login('nobody')).status, 422);
    page = await b.login();
    assert.deepEqual([page.status, page.headers.get('location')], [303, '/admin']);
    page = await b.get('/');
    assert.equal(page.status, 200);
    assert.match(page.words, /Dashboard.*Posts/);
    assert.equal((await b.post('/auth/logout')).status, 303);
    assert.equal((await b.get('/')).status, 303);
  });

  it('failed logins are limited', async (b) => {
    for (let i = 0; i < 5; i++) {
      assert.equal((await b.login('admin', 'wrong')).status, 422);
    }
    assert.equal((await b.login()).status, 429);
  });

  it('a form needs the token', async (b) => {
    await b.login();
    b.token = 'other';
    assert.equal((await b.post('/categories', { name: 'News' })).status, 419);
    assert.equal(await (await b.source('categories')).count(), 0);
  });

  it('a body over the limit is refused', async (b) => {
    await b.login();
    const page = await b.post('/categories', { name: 'x'.repeat(5 * 1024 * 1024) }).catch(() => ({ status: 413 }));
    assert.equal(page.status, 413);
  });

  it('rows are created, shown, changed and deleted', async (b) => {
    await b.login();
    const [news, sport] = [await b.make('categories', { name: 'News' }), await b.make('categories', { name: 'Sport' })];
    const sent = { title: '<b>One</b>', slug: 'one', body: 'Text', status: 'live', price: '12.50', featured: '1',
      published_at: '2026-12-24T10:30', due_on: '2026-12-31', category_id: news };
    const post = await b.make('posts', sent);
    const listed = await b.get('/posts');
    assert.ok(listed.text.includes('&lt;b&gt;One&lt;/b&gt;') && !listed.text.includes('<b>One</b>'));
    assert.match(listed.words, /Live News/);

    assert.match((await b.get(`/posts/${post}`)).words, /12\.50? .*2026-12-24 10:30:00 .*2026-12-31/);
    const form = await b.get(`/posts/${post}/edit`);
    for (const part of ['value="2026-12-24T10:30:00"', 'value="2026-12-31"', `value="${news}" selected`, ' checked']) {
      assert.ok(form.text.includes(part), part);
    }
    const page = await b.post(`/posts/${post}`, { title: 'Two', slug: 'one', body: '', status: 'draft', price: '', category_id: sport }, 'PUT');
    assert.equal(page.status, 303, page.words);
    const row = await (await b.source('posts')).get(post);
    assert.deepEqual([row.title, row.status, row.price, row.featured, row.category_id, row.published_at], ['Two', 'draft', null, false, sport, null]);

    const categories = await b.source('categories');
    assert.equal((await b.post(`/categories/${sport}`, {}, 'DELETE')).status, 303);
    assert.ok(await categories.get(sport), 'a post still needs it');
    assert.match((await b.get('/categories')).words, /The database refused this/);
    assert.equal((await b.post(`/posts/${post}`, {}, 'DELETE')).status, 303);
    assert.equal((await b.post(`/categories/${sport}`, {}, 'DELETE')).status, 303);
    assert.equal(await categories.get(sport), null);
  });

  it('a new form starts with the defaults', async (b) => {
    await b.login();
    const form = (await b.get('/posts/create')).text;
    assert.ok(form.includes('value="draft" selected') && !/name="featured"[^>]* checked/.test(form));
    assert.match((await b.get('/auth/menu/create')).text, /name="is_visible"[^>]* checked/);
    assert.doesNotMatch((await b.get('/auth/users/create')).words, /keep the password/);
  });

  it('many rows are linked', async (b) => {
    await b.login();
    await b.knex('shop_tags').insert([{ id: 1, name: 'Red' }, { id: 2, name: 'Blue' }]);
    const source = await b.source('posts');
    const news = await b.make('categories', { name: 'News' });
    const base = { title: 'One', slug: 'one', status: 'draft', category_id: news };
    const post = await b.make('posts', { ...base, tags: [1, 2] });
    assert.deepEqual((await source.get(post)).tags, [1, 2]);
    assert.match((await b.get('/posts')).words, /Red, Blue/);
    assert.equal((await b.post(`/posts/${post}`, { ...base, tags: 999 }, 'PUT')).status, 422);
    assert.equal((await b.post(`/posts/${post}`, { ...base, tags: 2 }, 'PUT')).status, 303);
    assert.deepEqual((await source.get(post)).tags, [2]);
    assert.equal((await b.post(`/posts/${post}`, {}, 'DELETE')).status, 303);
    assert.equal((await b.knex('shop_post_tags')).length, 0);
  });

  it('a form with errors is shown again', async (b) => {
    await b.login();
    const page = await b.post('/posts', { title: 'Kept', slug: 'x'.repeat(101), status: 'other', price: 'abc', category_id: 999, published_at: 'soon', due_on: '2026-02-30' });
    assert.equal(page.status, 422);
    for (const message of ['Use at most 100 characters.', 'Choose from the list.', 'Enter a number.', 'Enter a date and time.', 'Enter a date.']) {
      assert.ok(page.words.includes(message), message);
    }
    assert.ok(page.text.includes('value="Kept"') && page.text.includes('value="abc"'));
    await b.make('categories', { name: 'News' });
    assert.equal((await b.post('/categories', { name: 'News' })).status, 422);
    assert.equal((await b.post('/categories', { name: ' ' })).status, 422);
    assert.equal(await (await b.source('categories')).count(), 1);
  });

  it('the list searches, filters, sorts and pages', async (b) => {
    await b.login();
    const source = await b.source('categories');
    const names = Array.from({ length: 25 }, (_, n) => `Name ${String(n).padStart(2, '0')}`);
    const ids = [];
    for (const name of names) {
      ids.push(await source.create({ name }));
    }
    const other = await source.create({ name: '100%' });
    const page = await b.get('/categories?sort=name&per_page=10&page=2');
    assert.deepEqual([...page.text.matchAll(/<td>(Name \d\d)<\/td>/g)].map((m) => m[1]), names.slice(9, 19));
    assert.match(page.words, /\(26\)/);
    assert.match((await b.get('/categories?page=999&sort=name')).text, /Name 24/);
    assert.match((await b.get('/categories?q=name+07')).words, /\(1\)/);
    assert.match((await b.get('/categories?q=%25')).words, /\(1\)/, 'a % is text, not a wildcard');
    assert.equal((await b.get('/categories?sort=nothing&per_page=7&page=-1')).status, 200);
    assert.equal((await b.get('/categories?sort=constructor')).status, 200);

    const posts = await b.source('posts');
    for (const [n, [status, category_id]] of [['draft', ids[0]], ['live', ids[0]], ['live', other]].entries()) {
      await posts.create({ title: `Post ${n}`, slug: `post-${n}`, status, category_id, featured: n === 2 });
    }
    assert.match((await b.get('/posts?status=live')).words, /\(2\)/);
    assert.match((await b.get(`/posts?status=live&category_id=${other}`)).words, /\(1\)/);
    assert.match((await b.get('/posts?featured=1')).words, /\(1\)/);
  });

  it('missing pages and odd IDs', async (b) => {
    await b.login();
    for (const path of ['/nothing', '/posts/999', '/posts/abc', '/posts/' + '9'.repeat(23), '/posts/99999999999', '/posts/1/other', '/auth/logs/create', '/posts/%00', '/posts/%E0%A4']) {
      const { status } = await b.get(path);
      assert.ok(status === 404 || (path.endsWith('%A4') && status === 400), `${path}: ${status}`);
    }
  });

  it('permissions limit pages, buttons and menu', async (b) => {
    const { backend } = b.admin;
    const [roles, users, menu] = [await backend.system('roles'), await backend.system('users'), await backend.system('menu')];
    const read = await (await backend.system('permissions')).create({ name: 'Read', slug: 'read', http_method: '', http_path: 'GET:/categories*\r\n/' });
    const role = await roles.create({ name: 'Reader', slug: 'reader', permissions: [read] });
    await users.update(await createUser(b.admin, 'rima', PASSWORD), { roles: [role] });
    const category = await (await b.source('categories')).create({ name: 'News' });
    await menu.update((await menu.find('title', 'Posts')).id, { roles: [(await roles.find('slug', 'administrator')).id] });
    await b.login('rima');
    const page = await b.get('/categories');
    assert.equal(page.status, 200);
    assert.match(page.words, /News/);
    assert.ok(!page.text.includes('/categories/create') && !page.text.includes('value="DELETE"'));
    assert.doesNotMatch(page.words, /Posts/, 'the menu item belongs to another role');
    assert.equal((await b.get('/posts')).status, 403);
    assert.equal((await b.get('/auth/users')).status, 403);
    assert.equal((await b.post(`/categories/${category}`, {}, 'DELETE')).status, 403);
    assert.equal((await b.post('/categories', { name: 'Other' })).status, 403);
  });

  it('the users page', async (b) => {
    await b.login();
    const users = await b.admin.backend.system('users');
    const role = (await (await b.admin.backend.system('roles')).find('slug', 'administrator')).id;
    assert.equal((await b.post('/auth/users', { username: 'rima', name: 'Rima' })).status, 422, 'a new account needs a password');
    assert.equal((await b.post('/auth/users', { username: 'rima', name: 'Rima', password: PASSWORD })).status, 303);
    const [rima, me] = [await users.find('username', 'rima'), await users.find('username', 'admin')];
    assert.ok(rima.password.startsWith('scrypt$'));
    for (const path of ['/auth/users', `/auth/users/${rima.id}`, `/auth/users/${rima.id}/edit`]) {
      assert.ok(!(await b.get(path)).text.includes('scrypt$'), path);
    }
    assert.equal((await b.post(`/auth/users/${me.id}`, { username: 'admin', name: 'A' }, 'PUT')).status, 422, 'the last administrator');
    assert.equal((await b.post(`/auth/users/${rima.id}`, { username: 'rima', name: 'R', password: '', roles: role }, 'PUT')).status, 303);
    assert.equal((await users.get(rima.id)).password, rima.password);
    await b.post(`/auth/users/${me.id}`, {}, 'DELETE');
    assert.match((await b.get('/auth/users')).words, /can't delete your own account/);
    assert.ok(await users.get(me.id));
  });

  it('a new password ends other sessions', async (b) => {
    await b.login();
    assert.equal((await b.post('/auth/setting', { name: 'Boss', password: 'new one' }, 'PUT')).status, 422);
    assert.equal((await b.post('/auth/setting', { name: 'Boss', password: 'new one', current_password: PASSWORD }, 'PUT')).status, 303);
    assert.match((await b.get('/')).words, /Boss/, 'this session goes on');
    await resetPassword(b.admin, 'admin', 'another');
    assert.equal((await b.get('/')).status, 303);
    assert.equal((await b.login('admin', 'another')).status, 303);
  });

  it('the log masks passwords', async (b) => {
    await b.login();
    await b.post('/auth/users', { username: 'rima', name: 'Rima', password: 'hunter2' });
    const { rows } = await (await b.admin.backend.system('operation_log')).list({});
    assert.ok(rows.some((row) => row.input.includes(MASK)));
    assert.ok(!rows.some((row) => /hunter2|_token/.test(row.input)));
    assert.match((await b.get('/auth/logs')).words, /auth\/users/);
  });

  it('hooks change and refuse, and a failed save leaves nothing', async (b) => {
    await b.login();
    const resource = (await b.admin.ready()).get('categories');
    resource.saving = async (values) => {
      if (values.name === 'Bad') {
        await b.admin.backend.query('shop_tags').insert({ name: 'left over' });
        throw new Invalid({ name: 'Not this one.' });
      }
      return { ...values, name: values.name.toUpperCase() };
    };
    resource.deleting = () => {
      throw new Invalid('Categories stay.');
    };
    const page = await b.post('/categories', { name: 'Bad' });
    assert.equal(page.status, 422);
    assert.match(page.words, /Not this one\./);
    assert.equal((await b.knex('shop_tags')).length, 0);
    const news = await b.make('categories', { name: 'news' });
    assert.equal((await resource.source.get(news)).name, 'NEWS');
    await b.post(`/categories/${news}`, {}, 'DELETE');
    assert.match((await b.get('/categories')).words, /Categories stay\./);
  });

  it('the menu page refuses loops and scripts', async (b) => {
    await b.login();
    const menu = await b.admin.backend.system('menu');
    const [admin, users] = [await menu.find('title', 'Admin'), await menu.find('title', 'Users')];
    const sent = { title: 'Admin', icon: 'icon-server', order: 2, is_visible: 1 };
    assert.equal((await b.post(`/auth/menu/${admin.id}`, { ...sent, parent_id: users.id }, 'PUT')).status, 422);
    assert.equal((await b.post(`/auth/menu/${admin.id}`, { ...sent, uri: 'javascript:alert(1)' }, 'PUT')).status, 422);
    assert.equal((await b.post(`/auth/menu/${admin.id}`, sent, 'PUT')).status, 303);
  });

  it('assets and headers', async (b) => {
    let page = await b.get('/auth/login');
    assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(page.headers.getSetCookie()[0], /HttpOnly/);
    page = await b.get('/_assets/super-admin.css');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/css/);
    assert.equal((await b.get('/_assets/..%2f..%2fpackage.json')).status, 404);
  });

  forms.tests(it, PASSWORD);
  lists.tests(it, PASSWORD);
  pages.tests(it, PASSWORD);
  account.tests(it, PASSWORD);
  tracking.tests(it, PASSWORD);
  tools.tests(it);
  more.tests(it, PASSWORD);

  it('install can run again, and the application keeps its own pages', async (b) => {
    assert.deepEqual(await install(b.admin, { password: 'other' }), []);
    const answer = await b.send('/', {});
    assert.ok(name === 'fetch' ? answer.status === 404 : (await answer.text()) === 'the application');
  });
};

module.exports.listen = async (server) => {
  // Not port 0: some systems then give a low port, and fetch refuses a few of those.
  const attempt = () => new Promise((done, failed) => {
    server.once('error', failed);
    server.listen(20_000 + Math.floor(Math.random() * 20_000), '127.0.0.1', () => { server.off('error', failed); done(); });
  });
  await attempt().catch(attempt).catch(attempt);
  const { port } = server.address();
  return {
    send: (path, options) => fetch(`http://127.0.0.1:${port}${path}`, options),
    stop: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }),
  };
};
