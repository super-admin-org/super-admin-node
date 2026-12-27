// The part of the suite about forms: their inputs, uploads, and rows of other tables.
const assert = require('node:assert/strict');

const { Invalid, createUser, divider, embeds, fieldset, hasMany, htmlBlock, row, rows, tab, when } = require('../dist');

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(20)]);
exports.PNG = PNG;
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]);

exports.tables = async (knex) => {
  await knex.schema.createTable('shop_comments', (t) => {
    t.increments('id');
    t.integer('post_id').unsigned().notNullable().references('id').inTable('shop_posts');
    t.string('author', 20).notNullable();
    t.boolean('approved').notNullable().defaultTo(false);
  });
  await knex.schema.createTable('shop_events', (t) => {
    t.increments('id');
    t.string('name', 50).notNullable();
    t.string('place', 20);
    t.string('link', 200);
    t.string('color', 20);
    t.integer('seats');
    t.date('starts_on');
    t.date('ends_on');
    t.string('cover', 200);
    t.string('guide', 200);
    ['gallery', 'words', 'days', 'extra', 'address', 'steps'].forEach((name) => t.json(name));
  });
};

// MariaDB says "longtext" for a JSON column.
exports.KINDS = Object.fromEntries(['gallery', 'words', 'days', 'extra', 'address', 'steps'].map((name) => [name, 'json']));

exports.comments = hasMany('shop_comments', 'post_id', ['author', 'approved'], { name: 'comments' });

exports.eventForm = [
  tab('Main',
    row('name', { name: 'place', kind: 'radio', options: [['online', 'Online'], ['hall', 'In a hall']], look: 'cards' }),
    when('place', 'online', { name: 'link', kind: 'url', required: true }),
    when('place', 'hall', { name: 'seats', kind: 'slider', min: 10, max: 500, step: 10 }),
    { name: 'starts_on', end: 'ends_on', min: '2026-01-01' },
  ),
  tab('Files',
    { name: 'cover', kind: 'image' },
    { name: 'guide', kind: 'file', accept: ['pdf', 'txt'], maxSize: 1000 },
    { name: 'gallery', kind: 'images' },
  ),
  tab('More',
    htmlBlock('<b>Bold help</b>'),
    divider('Lists'),
    { name: 'color', kind: 'color', check: (value) => (value === '#000000' ? 'Not black.' : null) },
    { name: 'words', kind: 'tags' },
    { name: 'days', kind: 'checkboxes', options: [[1, 'Monday'], [2, 'Tuesday']] },
    fieldset('Details', [
      { name: 'extra', kind: 'keyvalue' },
      embeds('address', ['city', { name: 'zip', required: true }]),
      rows('steps', [{ name: 'title', required: true }, { name: 'minutes', kind: 'number' }, { name: 'done', kind: 'checkbox' }]),
    ], { collapsed: true }),
  ),
];

const last = async (b, slug) => {
  const source = await b.source(slug);
  return source.get((await source.list({ sort: 'id', descending: true })).rows[0].id);
};
const ZIP = { 'address.zip': '1' };

async function event(b, data = {}, files = []) {
  await b.login();
  const page = await b.upload('/events', files, { name: 'Fair', ...data });
  assert.equal(page.status, 303, page.words);
  return last(b, 'events');
}

async function refused(b, data = {}, files = []) {
  const page = await b.upload('/events', files, { name: 'Fair', ...data });
  assert.equal(page.status, 422);
  return page.words;
}

exports.tests = (it, password) => {
  it('the form has every part', async (b) => {
    await b.login();
    const { text } = await b.get('/events/create');
    for (const part of ['data-form-tabs', 'enctype="multipart/form-data"', 'novalidate', 'data-when="place" data-when-value="online" hidden',
      'type="radio" name="place" value="hall"', 'data-slider', 'id="ends_on"', '<b>Bold help</b>', 'data-tags', 'data-color',
      'name="days[]" value="1"', 'name="extra._keys"', 'name="address.city"', 'name="steps._key"', 'super-admin-form.js']) {
      assert.ok(text.includes(part), part);
    }
    assert.doesNotMatch(text, /undefined|\[object|>null</);
    for (const script of ['super-admin-form.js', 'super-admin-icon-picker.js']) {
      assert.equal((await b.get('/_assets/' + script)).status, 200);
    }
    assert.match((await b.get('/auth/menu/create')).text, /data-icon-picker/);
  });

  it('lists and objects are saved', async (b) => {
    const saved = await event(b, {
      'words[]': ['red', ' blue ', 'red', ''], 'days[]': [2, 1], 'extra._keys': ['a', '', 'b'], extra: ['1', 'lost', '2'],
      'address.city': 'Dhaka', 'address.zip': '1205', 'steps._key': ['', ''], 'steps.title': ['Cut', 'Glue'],
      'steps.minutes': ['5', '2.5'], 'steps.done': ['0', '1'], color: '#fff',
    });
    assert.deepEqual([saved.words, saved.days, saved.extra], [['red', 'blue'], [2, 1], { a: '1', b: '2' }]);
    assert.deepEqual(saved.address, { city: 'Dhaka', zip: '1205' });
    assert.deepEqual(saved.steps, [{ title: 'Cut', minutes: 5, done: false }, { title: 'Glue', minutes: 2.5, done: true }]);
    assert.match((await b.get('/events')).words, /red, blue.*Tuesday, Monday/);
    assert.match((await b.get(`/events/${saved.id}`)).words, /City: Dhaka, Zip: 1205.*Title: Glue, Minutes: 2\.5, Done: Yes/);
    const { text } = await b.get(`/events/${saved.id}/edit`);
    for (const part of ['name="steps.title" value="Glue"', 'name="address.zip" value="1205"', 'value="blue"', 'name="days[]" value="2" checked']) {
      assert.ok(text.includes(part), part);
    }
  });

  it('the same lists in an ordinary form', async (b) => {
    await b.login();
    const page = await b.post('/events', { name: 'Fair', 'words[]': ['red', 'blue'], 'days[]': 1, 'address.zip': '1', 'steps._key': ['', ''], 'steps.title': ['A', 'B'], 'steps.minutes': ['', ''], 'steps.done': ['1', '0'] });
    assert.equal(page.status, 303, page.words);
    const saved = await last(b, 'events');
    assert.deepEqual([saved.words, saved.days, saved.steps.map((one) => one.done)], [['red', 'blue'], [1], [true, false]]);
  });

  it('wrong input is refused', async (b) => {
    await b.login();
    const words = await refused(b, {
      'address.zip': '', 'steps._key': ['', ''], 'steps.title': ['Cut', ''], 'steps.minutes': ['x', '1'], 'steps.done': ['0', '0'],
      color: '#000000', 'days[]': 9, starts_on: '2026-05-02', ends_on: '2026-05-01', 'extra._keys': ['a', 'a'], extra: ['1', '2'],
    });
    for (const message of ['Not black.', 'Choose from the list.', 'The end must not be before the start.', 'Use each key once.', 'This field is required.', 'Enter a number.']) {
      assert.ok(words.includes(message), message);
    }
    assert.match(await refused(b, { starts_on: '2025-05-02', ...ZIP }), /at least 2026-01-01/);
    assert.match(await refused(b, { ...ZIP, 'steps._key': ['', ''], 'steps.title': 'one' }), /didn't arrive complete/);
    assert.equal(await (await b.source('events')).count(), 0);
  });

  it('hidden fields are neither checked nor saved', async (b) => {
    let saved = await event(b, { place: 'hall', seats: 20, link: 'not a url', ...ZIP });
    assert.deepEqual([saved.place, saved.seats, saved.link], ['hall', 20, null]);
    const base = { place: 'online', ...ZIP };
    assert.match(await refused(b, base), /This field is required\./);
    assert.match(await refused(b, { ...base, link: 'javascript:alert(1)' }), /starts with http/);
    assert.match(await refused(b, { place: 'hall', seats: 501, ...ZIP }), /at most 500/);
    saved = await event(b, { ...base, link: 'https://example.com/a', seats: 20 });
    assert.deepEqual([saved.link, saved.seats], ['https://example.com/a', null]);
  });

  it('files are stored, shown, replaced and deleted', async (b) => {
    const { storage } = b.admin;
    const saved = await event(b, ZIP, [['cover', '..\\a.exe', PNG], ['guide', 'a.pdf', '%PDF'], ['gallery', '1.gif', GIF], ['gallery', '2.png', PNG]]);
    assert.match(saved.cover, /^events\/[0-9a-f]{32}\.png$/, 'the content gives the type');
    assert.match(saved.guide, /^events\/[0-9a-f]{32}\.pdf$/);
    assert.deepEqual(saved.gallery.map((path) => path.slice(-4)), ['.gif', '.png']);
    assert.ok(PNG.equals(await storage.read(saved.cover)));

    const listed = (await b.get('/events')).text;
    assert.ok(listed.includes(`<img src="/admin/_files/${saved.cover}"`) && listed.includes(`href="/admin/_files/${saved.guide}"`));
    const page = await b.get('/_files/' + saved.cover);
    assert.deepEqual([page.status, page.headers.get('content-type')], [200, 'image/png']);
    assert.match(page.headers.get('content-security-policy'), /sandbox/);
    assert.equal((await b.get('/_files/' + saved.guide)).headers.get('content-type'), 'application/pdf');

    const one = `/events/${saved.id}`;
    assert.ok((await b.get(one + '/edit')).text.includes(`name="cover._remove[]" value="${saved.cover}"`));
    const keep = { name: 'Fair', ...ZIP };
    assert.equal((await b.upload(one, [], keep, 'PUT')).status, 303);
    let now = await last(b, 'events');
    assert.deepEqual([now.gallery, now.cover], [saved.gallery, saved.cover]);
    assert.equal((await b.upload(one, [['cover', 'b', GIF], ['gallery', '3.png', PNG]], { ...keep, 'gallery._remove[]': saved.gallery[0] }, 'PUT')).status, 303);
    now = await last(b, 'events');
    assert.ok(now.cover.endsWith('.gif') && now.gallery[0] === saved.gallery[1] && now.gallery.length === 2);
    assert.equal(await storage.read(saved.cover), null);
    assert.equal(await storage.read(saved.gallery[0]), null);
    assert.ok(await storage.read(saved.gallery[1]));
    assert.equal((await b.upload(one, [], { ...keep, 'cover._remove[]': now.cover, 'guide._remove[]': 'other' }, 'PUT')).status, 303);
    const after = await last(b, 'events');
    assert.deepEqual([after.cover, after.guide], [null, saved.guide]);
    assert.equal((await b.post(one, {}, 'DELETE')).status, 303);
    assert.equal(await storage.read(saved.guide), null);
    assert.equal(await storage.read(now.gallery[1]), null);
  });

  it('bad files are refused', async (b) => {
    await b.login();
    assert.match(await refused(b, ZIP, [['cover', 'a.png', '<script>']]), /Choose a JPEG/);
    assert.match(await refused(b, ZIP, [['guide', 'a.html', 'x']]), /of the type pdf, txt/);
    assert.match(await refused(b, ZIP, [['guide', 'a.txt', 'x'.repeat(1001)]]), /too large/);
    const { storage } = b.admin;
    const save = storage.save.bind(storage);
    const kept = [];
    storage.save = async (path, data) => {
      kept.push(await save(path, data));
      return path;
    };
    const resource = (await b.admin.ready()).get('events');
    resource.saved = () => {
      throw new Invalid('No.');
    };
    assert.match(await refused(b, ZIP, [['cover', 'a.png', PNG]]), /No\./);
    assert.equal(kept.length, 1);
    assert.equal(await storage.read(kept[0]), null, 'the file of a refused form goes away');
    assert.equal(await resource.source.count(), 0);
    const large = await b.upload('/events', [['guide', 'a.txt', Buffer.alloc(5 * 1024 * 1024)]], ZIP).catch(() => ({ status: 413 }));
    assert.equal(large.status, 413);
  });

  it('files are for admins, and stay in the folder', async (b) => {
    const { cover } = await event(b, ZIP, [['cover', 'a.png', PNG]]);
    for (const path of ['events/nothing.png', '..%2fforms.js', '%2e%2e%2f%2e%2e%2fforms.js', 'events', '..%5cforms.js', '%00']) {
      assert.equal((await b.get('/_files/' + path)).status, 404, path);
    }
    await b.post('/auth/logout');
    assert.equal((await b.get('/_files/' + cover)).status, 303);
  });

  it('rows of another table', async (b) => {
    await b.login();
    const comments = async (post) => (await b.knex('shop_comments').where('post_id', post).orderBy('id')).map((one) => ({ ...one, approved: Boolean(Number(one.approved)) }));
    const category_id = await b.make('categories', { name: 'News' });
    const post = { title: 'One', slug: 'one', status: 'draft', category_id };
    const one = await b.make('posts', { ...post, 'comments._key': ['', ''], 'comments.author': ['Rima', 'Karim'], 'comments.approved': ['0', '1'] });
    const [first, second] = await comments(one);
    assert.deepEqual([first.author, first.approved, second.author, second.approved], ['Rima', false, 'Karim', true]);
    const { text } = await b.get(`/posts/${one}/edit`);
    assert.ok(text.includes(`name="comments._had" value="${first.id}"`) && text.includes('name="comments.author" value="Karim"'));

    const change = { ...post, 'comments._had': [first.id, second.id] };
    let page = await b.post(`/posts/${one}`, { ...change, 'comments._key': [second.id, ''], 'comments.author': ['Karim B', 'New'], 'comments.approved': ['1', '0'] }, 'PUT');
    assert.equal(page.status, 303, page.words);
    let now = await comments(one);
    assert.deepEqual([now.map((c) => c.author), now[0].id], [['Karim B', 'New'], second.id]);

    // Nothing is saved when one row is wrong.
    page = await b.post(`/posts/${one}`, { ...change, title: 'Changed', 'comments._key': second.id, 'comments.author': 'x'.repeat(21), 'comments.approved': '1' }, 'PUT');
    assert.equal(page.status, 422);
    assert.match(page.words, /at most 20 characters/);
    assert.ok(page.text.includes('x'.repeat(21)));
    now = await comments(one);
    assert.deepEqual([(await last(b, 'posts')).title, now.length], ['One', 2]);

    // A row of another post can't be taken over.
    const other = await b.make('posts', { ...post, slug: 'two' });
    page = await b.post(`/posts/${other}`, { ...post, slug: 'two', 'comments._key': second.id, 'comments.author': 'Mine', 'comments.approved': '1' }, 'PUT');
    assert.equal(page.status, 422);
    assert.match(page.words, /exist any more/);
    await b.post(`/posts/${other}`, { ...post, slug: 'two', 'comments._had': second.id }, 'PUT');
    assert.equal((await comments(one)).length, 2);
  });

  it("a choice that must be made can't be emptied", async (b) => {
    await b.login();
    const post = { title: 'One', slug: 'one', category_id: await b.make('categories', { name: 'News' }) };
    const id = await b.make('posts', { ...post, status: '' });
    assert.equal((await last(b, 'posts')).status, 'draft', 'a new row gets the default');
    const [select] = /<select id="status".*?<\/select>/s.exec((await b.get(`/posts/${id}/edit`)).text);
    assert.ok(!select.includes('value=""'));
    assert.equal((await b.post(`/posts/${id}`, { ...post, status: '' }, 'PUT')).status, 422);
  });

  it('where a saved form goes', async (b) => {
    await b.login();
    const goes = async (name, _after) => (await b.post('/categories', { name, _after })).headers.get('location');
    const edit = await goes('A', 'edit');
    assert.equal(edit, `/admin/categories/${(await last(b, 'categories')).id}/edit`);
    assert.equal(await goes('B', 'create'), '/admin/categories/create');
    assert.match(await goes('C', 'view'), /^\/admin\/categories\/\d+$/);
    assert.equal(await goes('D', '//evil.test'), '/admin/categories');
    const { backend } = b.admin;
    const may = await (await backend.system('permissions')).create({ name: 'Write', slug: 'write', http_method: 'POST', http_path: '/categories' });
    await (await backend.system('users')).update(await createUser(b.admin, 'rima', password), { permissions: [may] });
    await b.post('/auth/logout');
    await b.login('rima');
    assert.equal(await goes('E', 'edit'), '/admin/categories');
  });

  it('the hooks after a change', async (b) => {
    await b.login();
    const seen = [];
    const resource = (await b.admin.ready()).get('categories');
    resource.saved = (id, values) => void seen.push([id, values.name]);
    resource.deleted = (old) => void seen.push(old.name);
    const id = await b.make('categories', { name: 'A' });
    await b.post(`/categories/${id}`, {}, 'DELETE');
    assert.deepEqual(seen, [[id, 'A'], 'A']);
  });
};
