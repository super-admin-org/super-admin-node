// Ready-made looks, related rows, form pages, avatars, the page Extensions, Config, and the commands for them, in every framework.
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { Admin, Config, Invalid, cells, createUser, embeds, many, one, when, widgets: w } = require('../dist');
const { runCommand } = require('../dist/commands');
const { STEPS } = require('../dist/formpages');
const { collect, panelsOwn } = require('../dist/manuals');
const { KINDS, PNG } = require('./forms');

const TAGS = { table: 'shop_tags', through: 'shop_task_tags', from: 'task_id', to: 'tag_id' };

exports.add = (admin) => {
  admin.config = new Config();
  admin.extend(admin.config);
  admin.resource('shop_tasks', {
    slug: 'looks',
    title: 'Looks',
    many: { tags: TAGS },
    list: [
      'id',
      { name: 'title', show: [cells.limit(10), cells.copy()] },
      { name: 'status', show: cells.badge({ open: 'success', busy: 'warning' }) },
      { name: 'points', show: cells.progress(50) },
      { name: 'hours', show: [cells.prefix('~'), cells.suffix(' h')] },
      { name: 'note', show: cells.secret() },
      { name: 'due', show: cells.date({ day: '2-digit', month: '2-digit', year: 'numeric' }) },
      { name: 'tags', show: cells.badge() },
      { name: 'done', show: cells.using({ true: 'Finished', false: 'To do' }) },
      { name: 'more', display: () => '', show: cells.expand((row) => `More <of> ${row.title}`, 'Open') },
      { name: 'card', display: (row) => row.title, show: cells.modal('The card', async (row) => w.box({ title: 'Box', content: row.title })) },
      { name: 'code', display: async (row) => `task-${row.id}`, show: cells.qrcode() },
      { name: 'site', display: () => 'Site', show: cells.link((row) => row.note) },
    ],
  });
  admin.resource('shop_events', {
    slug: 'gallery',
    title: 'Gallery',
    readOnly: true,
    kinds: KINDS,
    list: [
      'id', { name: 'cover', show: cells.image() }, { name: 'guide', show: cells.download() }, { name: 'gallery', show: cells.carousel() },
      { name: 'words', show: cells.table() }, { name: 'extra', show: cells.table() }, { name: 'address', show: cells.json() },
      { name: 'seats', show: cells.size() },
    ],
  });
  admin.resource('shop_posts', {
    slug: 'stories',
    title: 'Stories',
    relations: { category_id: { table: 'shop_categories' } },
    many: { tags: { table: 'shop_tags', through: 'shop_post_tags', from: 'post_id', to: 'tag_id' } },
    panels: [
      one('category_id', { list: ['name'], title: 'Its category' }),
      many('shop_comments', { key: 'post_id', list: ['author', 'approved'], perPage: 2 }),
      many('tags', { list: ['name'], sort: 'name' }),
      async (row) => (row.featured ? w.alert({ text: `About <${row.title}>` }) : null),
    ],
  });

  admin.sent = [];
  admin.form('tools/import', 'Import', [
    { name: 'url', kind: 'url', required: true }, { name: 'mode', kind: 'radio', options: [['all', 'All'], ['new', 'New']] },
    when('mode', 'new', { name: 'since', kind: 'date', end: 'until' }), embeds('extra', ['key']), { name: 'pin', kind: 'password' },
  ], (_visit, values) => {
    if (values.url.endsWith('/bad')) {
      throw new Invalid({ url: 'Nothing is there.' });
    }
    if (values.url.endsWith('/worse')) {
      throw new Invalid('The import failed.');
    }
    admin.sent.push(values);
    return `Imported ${values.url}.`;
  }, { fill: (visit) => ({ mode: 'all', extra: { key: visit.user.username } }), confirm: 'Start the import?' });

  admin.steps('signup', 'Sign up', [
    { key: 'company', title: 'Company', items: [{ name: 'name', required: true }, { name: 'tags', kind: 'tags' }], description: 'Who are you?' },
    { key: 'person', title: 'Person', items: [{ name: 'email', kind: 'email', required: true }, { name: 'pin', kind: 'password' }] },
    { key: 'plan', title: 'Plan', items: [{ name: 'size', kind: 'select', options: [[1, 'Small'], [2, 'Large']], required: true }] },
  ], async (visit, values) => {
    if (values.company.name === 'Taken') {
      throw new Invalid({ 'company.name': 'This name is taken.' });
    }
    admin.sent.push(values);
    return { url: visit.url('/looks'), message: 'Welcome.' };
  });
};

const system = (b, name) => b.admin.backend.system(name);
const all = async (b, name) => (await (await system(b, name)).list({ sort: 'id', perPage: 1000 })).rows;
const named = async (b, name, field, value) => (await system(b, name)).find(field, value);
const idOf = async (b, table) => (await b.knex(table).max({ id: 'id' }))[0].id;
const insert = async (b, table, row) => {
  await b.knex(table).insert(row);
  return idOf(b, table);
};
const run = async (b, line, yes = false) => (await runCommand(b.admin, line[0], line.slice(1), { ask: async () => yes })).join('\n');
const has = (text, ...parts) => parts.forEach((part) => assert.ok(text.includes(part), `${part}\n\nisn't in\n\n${text}`));
const lacks = (text, ...parts) => parts.forEach((part) => assert.ok(!text.includes(part), `${part} is in ${text}`));

async function story(b, values = {}) {
  const known = await b.knex('shop_categories').where('name', 'Books').first();
  const category_id = known?.id ?? (await insert(b, 'shop_categories', { name: 'Books' }));
  return insert(b, 'shop_posts', { title: 'A', slug: 'a', category_id, ...values });
}

exports.tests = (it, PASSWORD) => {
  const more = (title, work) => it(`more: ${title}`, async (b) => {
    assert.equal((await b.login()).status, 303);
    await work(b);
  });

  // Looks

  more('looks in a list', async (b) => {
    const tag = await insert(b, 'shop_tags', { name: '<Red>' });
    const id = await insert(b, 'shop_tasks', {
      title: 'A title that is <long>', status: 'busy', points: 20, hours: 2.5, note: 'https://example.com/', due: '2026-12-05', done: true,
    });
    await b.knex('shop_task_tags').insert({ task_id: id, tag_id: tag });
    const { status, text, words } = await b.get('/looks');
    assert.equal(status, 200, words);
    has(text, 'A title th… ', 'data-cell-copy="A title that is &lt;long&gt;"', 'aria-valuenow="40.0"', 'width: 40.0%', 'data-cell-secret',
      '<span hidden>https://example.com/</span>', '05/12/2026', 'Finished', 'data-cell-expand', 'More &lt;of&gt; A title', '</i> Open</button>',
      'The card', 'data-cell-modal', '<svg', `task-${id}`, '<a href="https://example.com/" class="text-primary-600 hover:underline">Site</a>');
    assert.match(text, /<span class="glass-badge-warning[^"]*">busy<\/span>/);
    assert.match(text, /~<\/span>2\.50?<span class="text-gray-500"> h<\/span>/);
    assert.match(text, /<span class="glass-badge-primary[^"]*">&lt;Red&gt;<\/span>/);
    assert.equal((await b.get(`/looks/${id}`)).status, 200);
  });

  more('looks in an export', async (b) => {
    await insert(b, 'shop_tasks', { title: 'A title that is long', points: 20, note: 'secret', hours: 2, due: '2026-12-05' });
    const { text } = await b.get('/looks?export=all&format=csv');
    has(text, 'A title that is long', '05/12/2026', 'secret', 'To do', ',Site');
    lacks(text, 'glass-badge', '<');
  });

  more("a link can't run a script", async (b) => {
    await insert(b, 'shop_tasks', { title: 'One', note: ' JavaScript:alert(1)' });
    lacks((await b.get('/looks')).text, 'href=" JavaScript');
  });

  more('looks of files and objects', async (b) => {
    const objects = { gallery: ['events/b.png', 'javascript:alert(1)'], words: ['x', '<y>'], extra: { size: 3, deep: { a: [1] } }, address: { city: 'Dhaka' } };
    const id = await insert(b, 'shop_events', {
      name: 'E', cover: 'events/a.png', guide: 'events/guide.pdf', seats: 1536,
      ...Object.fromEntries(Object.entries(objects).map(([name, value]) => [name, JSON.stringify(value)])),
    });
    const { text } = await b.get('/gallery');
    assert.match(text, /<img src="[^"]*events\/a\.png" alt="a\.png"/);
    assert.match(text, /<a href="[^"]*events\/guide\.pdf"[^>]* download>/);
    assert.equal(text.split('events/b.png').length, 3);
    lacks(text, 'javascript:alert');
    has(text, '<td>&lt;y&gt;</td>', '<th>Key</th>', '1.5 KB', '<pre class="cell-code">{\n  &quot;city&quot;: &quot;Dhaka&quot;\n}</pre>');
    assert.equal((await b.get(`/gallery/${id}`)).status, 200);
  });

  // Related rows

  more('related rows', async (b) => {
    const [mine, other] = [await story(b, { title: 'Mine', featured: true }), await story(b, { slug: 'b' })];
    for (const author of ['Ann', 'Bob', '<Cid>']) {
      await b.knex('shop_comments').insert({ post_id: mine, author });
    }
    await b.knex('shop_comments').insert({ post_id: other, author: 'Zed' });
    let page = await b.get(`/stories/${mine}`);
    assert.equal(page.status, 200, page.words);
    has(page.words, 'Its category', 'Books', 'About <Mine>', '(3)', '<Cid>', 'Bob', 'No rows yet.'); // No tags.
    lacks(page.words, 'Ann', 'Zed');
    const [, second] = /href="([^"]*shop_comments\.page=2[^"]*#related-shop_comments)"/.exec(page.text);
    has((await b.get(second.replace('/admin', '').split('#')[0].replaceAll('&amp;', '&'))).words, 'Ann');
    page = await b.get(`/stories/${mine}?shop_comments.sort=author&other=1`);
    has(page.words, 'Ann');
    has(page.text, 'shop_comments.sort=-author', 'other=1');
    lacks((await b.get(`/stories/${other}`)).words, 'About');
  });

  more('related rows link to their pages', async (b) => {
    const id = await story(b);
    for (const name of ['Red', 'Blue']) {
      await b.knex('shop_post_tags').insert({ post_id: id, tag_id: await insert(b, 'shop_tags', { name }) });
    }
    const page = await b.get(`/stories/${id}`);
    has(page.words, 'Tags (2) Name');
    assert.match(page.words, /Tags \(2\) Name (Actions )?Blue (View )?Red/);
    has(page.text, `href="/admin/categories/${await idOf(b, 'shop_categories')}"`);
  });

  more('wrong panels', async (b) => {
    const start = (panels) => new Admin(b.admin.backend, { secret: 'x'.repeat(40) }).resource('shop_posts', {
      relations: { category_id: { table: 'shop_categories' } },
      many: { tags: { table: 'shop_tags', through: 'shop_post_tags', from: 'post_id', to: 'tag_id' } },
      panels,
    }).ready();
    await assert.rejects(start([one('title')]), /needs a field in relations/);
    await assert.rejects(start([many('title')]), /needs a field in many/);
    await assert.rejects(start([many('shop_comments', { key: 'nope' })]), /"nope" doesn't exist/);
    await assert.rejects(start([many('tags'), many('tags')]), /twice/);
    await assert.rejects(start(['tags']), /Use one, many/);
  });

  // Form pages

  more('a form page', async (b) => {
    let page = await b.get('/tools/import');
    assert.equal(page.status, 200, page.words);
    has(page.text, 'data-confirm="Start the import?"', 'value="admin"');
    assert.equal((await b.post('/tools/import', { url: '', mode: 'all' })).status, 422);
    page = await b.post('/tools/import', { url: 'https://example.com/bad', mode: 'all', pin: '1234' });
    assert.equal(page.status, 422);
    has(page.words, 'Nothing is there.');
    lacks(page.text, '1234');
    page = await b.post('/tools/import', { url: 'https://example.com/worse', mode: 'all' });
    has(page.text, 'role="alert">The import failed.');
    page = await b.post('/tools/import', { url: 'https://example.com/x', mode: 'new', since: '2026-12-02', until: '2026-12-01' });
    has(page.words, 'The end must not be before the start.');
    page = await b.post('/tools/import', { url: 'https://example.com/x', mode: 'new', since: '2026-12-01', until: '', 'extra.key': 'k' });
    assert.deepEqual([page.status, page.headers.get('location')], [303, '/admin/tools/import']);
    assert.deepEqual([b.admin.sent[0].since, b.admin.sent[0].extra], ['2026-12-01', { key: 'k' }]);
    has((await b.get('/tools/import')).words, 'Imported https://example.com/x.');
    lacks((await all(b, 'operation_log')).find((row) => row.input.includes('/bad')).input, '1234');
    assert.equal((await b.post('/tools/import', {}, 'DELETE')).status, 404);
  });

  const stateOf = (page) => /name="_state" value="([^"]+)"/.exec(page.text)[1];
  const next = (b, page, data, _go = 'next') => b.post('/signup', { _state: stateOf(page), _go, ...data });

  more('a form in steps', async (b) => {
    let page = await b.get('/signup');
    has(page.words, 'Who are you?', 'Next');
    has(page.text, 'aria-current="step"');
    page = await next(b, page, { name: '' });
    assert.equal(page.status, 422);
    has(page.words, 'This field is required.');
    page = await next(b, page, { name: 'Acme', tags: ['a', 'b'] });
    assert.equal(page.status, 200);
    has(page.text, 'name="email"');
    lacks(page.text, 'Acme');
    page = await next(b, page, { email: 'wrong', pin: '77' }, '0');
    has(page.text, 'value="Acme"');
    page = await next(b, page, { name: 'Acme', tags: ['a', 'b'] }, '2'); // Straight to the last step, over the wrong email.
    has(page.text, 'name="size"');
    has(page.words, 'Finish');
    page = await next(b, page, { size: '2' });
    assert.equal(page.status, 422);
    has(page.text, 'name="email"');
    has(page.words, 'email address');
    page = await next(b, page, { email: 'a@example.com', pin: '77' });
    page = await next(b, page, { size: '2' });
    assert.deepEqual([page.status, page.headers.get('location')], [303, '/admin/looks']);
    const sent = { company: { name: 'Acme', tags: ['a', 'b'] }, person: { email: 'a@example.com', pin: '77' }, plan: { size: 2 } };
    assert.deepEqual(JSON.parse(JSON.stringify(b.admin.sent)), [sent]);
    (await all(b, 'operation_log')).forEach(({ input }) => lacks(input, '"77"', '_state'));
  });

  more('steps that are refused', async (b) => {
    const first = await b.get('/signup');
    const broken = { text: first.text.replace(/(name="_state" value="[^"]+)..."/, '$1abc"') };
    assert.equal((await next(b, broken, { name: 'A' })).status, 303);
    has((await b.get('/signup')).words, 'Start again.');
    let page = await next(b, first, { name: 'Taken' });
    page = await next(b, page, { email: 'a@example.com' });
    page = await next(b, page, { size: '1' });
    assert.equal(page.status, 422);
    has(page.words, 'This name is taken.');
    has(page.text, 'value="Taken"');
    STEPS.lasts = -1;
    try {
      assert.equal((await next(b, first, { name: 'A' })).status, 303);
    } finally {
      STEPS.lasts = 24 * 3600;
    }
  });

  more('wrong form pages', async (b) => {
    assert.throws(() => b.admin.steps('empty', 'Empty', [], () => ''), /needs steps/);
    assert.throws(() => b.admin.steps('files', 'Files', [{ key: 'a', title: 'A', items: [{ name: 'f', kind: 'file' }] }], () => ''), /file fields/);
    assert.throws(() => b.admin.form('signup', 'Again', ['a'], () => ''), /is taken/);
  });

  // Avatars

  more('an avatar', async (b) => {
    const mine = () => named(b, 'users', 'username', 'admin');
    let page = await b.get('/auth/setting');
    has(page.text, 'name="avatar"', 'enctype="multipart/form-data"');
    assert.equal((await b.upload('/auth/setting', [['avatar', 'me.txt', 'no picture']], { name: 'Ada' }, 'PUT')).status, 422);
    assert.equal((await b.upload('/auth/setting', [['avatar', 'me.png', PNG]], { name: 'Ada' }, 'PUT')).status, 303);
    const { avatar, name } = await mine();
    assert.ok(avatar.startsWith('avatars/') && name === 'Ada');
    page = await b.get('/');
    const [, picture] = /<img src="([^"]+)" alt="" class="h-8 w-8/.exec(page.text);
    assert.equal((await b.get('/auth/users')).text.split(picture).length, 3);
    // It stays when the form is sent without a picture, and goes when the admin removes it.
    assert.equal((await b.post('/auth/setting', { name: 'Ada' }, 'PUT')).status, 303);
    assert.equal((await mine()).avatar, avatar);
    await b.post('/auth/setting', { name: 'Ada', 'avatar._remove': avatar }, 'PUT');
    assert.ok(!(await mine()).avatar);
    lacks((await b.get('/')).text, 'h-8 w-8 rounded-full');
  });

  more('the password still needs the current one', async (b) => {
    const page = await b.upload('/auth/setting', [['avatar', 'me.png', PNG]], { name: 'Ada', password: 'another long one', current_password: 'wrong' }, 'PUT');
    assert.equal(page.status, 422);
    has(page.words, 'Enter your current password');
    assert.ok(!(await named(b, 'users', 'username', 'admin')).avatar);
  });

  // Extensions and Config

  more('the page Extensions', async (b) => {
    let page = await b.get('/auth/extensions');
    has(page.words, 'Config', 'Log viewer');
    lacks(page.words, 'Not imported');
    await (await system(b, 'menu')).delete((await named(b, 'menu', 'uri', 'config')).id);
    await (await system(b, 'permissions')).delete((await named(b, 'permissions', 'slug', 'ext.config')).id);
    page = await b.get('/auth/extensions');
    has(page.words, 'Not imported', 'Missing: 2');
    assert.equal((await b.post('/auth/extensions/config')).status, 303);
    assert.equal((await named(b, 'menu', 'uri', 'config')).permission, 'ext.config');
    assert.ok((await named(b, 'permissions', 'slug', 'ext.config')).http_path.startsWith('/config'));
    has((await b.get('/auth/extensions')).words, 'Imported Config.');
    assert.equal((await b.post('/auth/extensions/nothing')).status, 404);
    assert.equal((await b.get('/auth/extensions/config')).status, 404);
  });

  more('Config', async (b) => {
    const { config } = b.admin;
    assert.deepEqual([await config.get('site.title'), await config.get('site.title', 'Usual')], [undefined, 'Usual']);
    assert.equal((await b.post('/config', { name: 'site.title', value: 'My <shop>', description: '' })).status, 303);
    assert.equal((await b.post('/config', { name: 'mail.password', value: 'hunter22' })).status, 303);
    assert.equal(await config.get('site.title'), 'My <shop>');
    assert.deepEqual(await config.all(), { 'mail.password': 'hunter22', 'site.title': 'My <shop>' });
    const page = await b.get('/config');
    lacks(page.text, 'hunter22');
    has(page.text, 'data-cell-copy');
    has(page.words, 'Settings of the application');
    lacks((await b.get('/config?export=all&format=csv')).text, 'hunter22');
    const { id } = await named(b, 'config', 'name', 'mail.password');
    lacks((await b.get(`/config/${id}`)).text, 'hunter22');
    has((await b.get(`/config/${id}/edit`)).text, 'hunter22');
    for (const table of ['operation_log', 'history']) {
      lacks(JSON.stringify(await all(b, table)), 'hunter22');
    }
    assert.equal((await b.post('/config', { name: 'site.title', value: 'Twice' })).status, 422);
    assert.equal((await b.post(`/config/${id}`, { name: 'mail.password', value: '' }, 'PUT')).status, 303);
    assert.equal(await config.get('mail.password', 'Usual'), '');
  });

  more('Config needs its permission', async (b) => {
    const eve = await createUser(b.admin, 'eve', PASSWORD);
    const give = async (slug) => (await system(b, 'users')).update(eve, { permissions: [(await named(b, 'permissions', 'slug', slug)).id] });
    await give('dashboard');
    await b.post('/auth/logout');
    await b.login('eve');
    assert.equal((await b.get('/config')).status, 403);
    lacks((await b.get('/')).text, '/admin/config');
    await give('ext.config');
    assert.deepEqual([(await b.get('/config')).status, (await b.get('/config/create')).status], [200, 200]);
  });

  more('manuals of the new pages', async (b) => {
    const found = await collect(b.admin);
    assert.ok(['config', 'config/form', 'auth/extensions'].every((page) => found.has(page)) && panelsOwn(b.admin, 'config/form'));
  });

  // Commands

  more('the command permissions', async (b) => {
    const done = await run(b, ['permissions', '--resources', 'gallery,signup']);
    has(done, 'Gallery: list', 'Sign up');
    lacks(done, 'create');
    has(await run(b, ['permissions', '--resources', 'gallery']), 'exists already');
    await run(b, ['permissions']);
    const found = new Map((await all(b, 'permissions')).map((row) => [row.slug, row]));
    assert.deepEqual([found.get('posts.edit').http_method, found.get('posts.delete').http_path], ['PUT', '/posts\r\n/posts/*']);
    assert.ok(!found.has('config.list'));
    await assert.rejects(run(b, ['permissions', '--resources', 'nothing']), /no resource or page "nothing"/);
  });

  more('the command template', async (b) => {
    const listed = await run(b, ['template']);
    const names = listed.split('\n').map((line) => line.split(':')[0]);
    assert.ok(listed.split('(active)').length === 2 && names.length > 1);
    await run(b, ['template', names.at(-1)]);
    assert.ok((await run(b, ['template'])).split('\n').find((line) => line.includes('(active)')).startsWith(names.at(-1) + ':'));
    await run(b, ['template', '--reset']);
    assert.equal(await run(b, ['template']), listed);
    await assert.rejects(run(b, ['template', 'nothing']), /There is no template/);
  });

  more('the command redact-log', async (b) => {
    const log = await system(b, 'operation_log');
    const old = [];
    for (const row of [
      { input: '{"password": "abc", "name": "Ada"}' }, { path: '/auth/two-factor/confirm', input: '{"code": "123456"}' },
      { input: '{"password": "abc", "na' }, { input: '{"name": "Ada"}' },
    ]) {
      old.push(await log.create({ user_id: 1, path: '/x', method: 'POST', ip: '::1', ...row }));
    }
    const input = async (n) => (await log.get(old[n])).input;
    has(await run(b, ['redact-log', '--dry-run']), '3 entries');
    has(await input(0), 'abc');
    assert.equal(await run(b, ['redact-log']), 'Masked 3 entries of the operation log.');
    lacks(await input(0), 'abc');
    has(await input(0), 'Ada');
    lacks(await input(1), '123456');
    lacks(await input(2), 'abc');
    has(await run(b, ['redact-log', '--dry-run']), '0 entries');
  });

  more('the commands export-seed and import-seed', async (b) => {
    const path = join(mkdtempSync(join(tmpdir(), 'sa-seed-')), 'seed.json');
    const read = () => JSON.parse(readFileSync(path, 'utf8'));
    const [roles, menu, users] = [await system(b, 'roles'), await system(b, 'menu'), await system(b, 'users')];
    const role = await roles.create({ slug: 'editor', name: 'Editor', level: 5, permissions: [(await named(b, 'permissions', 'slug', 'dashboard')).id] });
    await menu.update((await menu.find('uri', 'posts')).id, { roles: [role] });
    const id = await createUser(b.admin, 'eve', PASSWORD);
    await users.update(id, { roles: [role] });
    has(await run(b, ['export-seed', path]), '2 roles');
    assert.equal(read().users, undefined);
    has(await run(b, ['export-seed', path, '--users']), 'Keep the file private');
    const data = read();
    assert.ok(data.users[1].parent === 'admin' && !('two_factor_secret' in data.users[1]));
    const count = await menu.count();
    await roles.update(role, { name: 'Changed', permissions: [] });
    await menu.delete((await menu.find('uri', 'tasks')).id);
    await users.delete(id);
    assert.equal(await run(b, ['import-seed', path]), 'Nothing was changed.');
    has(await run(b, ['import-seed', path], true), '2 accounts');
    assert.equal(await menu.count(), count);
    assert.deepEqual((await menu.get((await menu.find('uri', 'posts')).id)).roles, [role]);
    const again = await roles.get(role);
    assert.deepEqual([again.name, again.permissions.length], ['Editor', 1]);
    const eve = await users.get((await users.find('username', 'eve')).id);
    assert.deepEqual([eve.roles, eve.parent_id], [[role], (await users.find('username', 'admin')).id]);
    assert.equal(await run(b, ['menu']), 'Every page is in the menu.');
    delete data.menu[0].title;
    writeFileSync(path, JSON.stringify(data));
    await assert.rejects(run(b, ['import-seed', path, '--force']), /damaged/);
    assert.equal(await menu.count(), count);
    writeFileSync(path, '{}');
    await assert.rejects(run(b, ['import-seed', path, '--force']), /wasn't written by export-seed/);
  });
};
