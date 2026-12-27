// A tree and pages of widgets, tested in every framework.
const assert = require('node:assert/strict');

const { Invalid, createUser, html, widgets: w } = require('../dist');

exports.tables = (knex) => knex.schema.createTable('shop_shelves', (t) => {
  t.increments('id');
  t.string('name', 50).notNullable();
  t.integer('parent_id').unsigned().references('id').inTable('shop_shelves');
  t.integer('position').notNullable().defaultTo(0);
  t.boolean('lit').notNullable().defaultTo(true);
});

exports.add = (admin) => {
  admin.resource('shop_shelves', {
    slug: 'shelves',
    title: 'Shelves',
    kinds: { lit: 'boolean' },
    relations: { parent_id: { table: 'shop_shelves' } },
    order: 'position',
    form: ['name', 'parent_id', 'position', 'lit'],
    tree: { maxDepth: 3, switch: 'lit', branch: (row) => row.name + ' <shelf>' },
    saving(values) {
      if (values.name === 'Fixed' && !values.lit) {
        throw new Invalid({ lit: 'This one stays lit.' });
      }
    },
    deleting(row) {
      if (row.name === 'Nailed') {
        throw new Invalid('This shelf is nailed.');
      }
    },
  });
  admin.page('stock/report', 'Report', async (visit) => [
    `For <${visit.user.name}> in ${visit.arg('month', 'any month')}`,
    w.row(w.infoBox({ title: 'Shelves', value: 7, icon: 'icon-list', color: 'danger', url: visit.url('/shelves') }), w.span(8, w.box({ title: '<Box>', content: 'Text' }))),
    visit.may('GET', '/shelves') && w.table({ headers: ['Name', 'On'], rows: [['<b>', true], [html('<u>line</u>'), null]] }),
  ], { icon: 'icon-list' });
};

/** Makes shelves from names such as "A" and "A/B", and returns their IDs by name. */
async function grow(b, ...lines) {
  const [source, ids] = [await b.source('shelves'), {}];
  for (const [n, line] of lines.entries()) {
    const [name, above] = line.split('/').reverse();
    ids[name] = await source.create({ name, parent_id: ids[above] ?? null, position: n + 1 });
  }
  return ids;
}

/** The names of the rows in order, each below its parent. */
async function shape(b) {
  const resource = (await b.admin.ready()).get('shelves');
  const names = (nodes) => nodes.map(({ row, children }) => (children.length > 0 ? { [row.name]: names(children) } : row.name));
  return names(resource.tree.nest(await resource.rows()));
}

const placesOf = (places) => places.map((one) => (Array.isArray(one) ? { id: String(one[0]), children: placesOf(one.slice(1)) } : { id: String(one) }));
const order = (...places) => ({ _order: JSON.stringify(placesOf(places)) });

exports.tests = (it, PASSWORD) => {
  it('the tree shows and moves rows', async (b) => {
    await b.login();
    assert.match((await b.get('/shelves')).words, /No rows yet\./);
    const ids = await grow(b, 'A', 'A/B', 'C', 'B/D');
    const page = await b.get('/shelves');
    assert.match(page.text, /A (&lt;|&#60;)shelf/);
    assert.deepEqual([...page.text.matchAll(/data-id="(\d+)"/g)].map((m) => Number(m[1])), [...'ABDC'].map((name) => ids[name]));
    for (const part of ['data-menu-save', '/shelves/create', 'super-admin-tree.js']) {
      assert.ok(page.text.includes(part), part);
    }

    const [A, B, C, D] = [...'ABCD'].map((name) => ids[name]);
    assert.equal((await b.post('/shelves', order(C, [B, A], D), 'PUT')).status, 303);
    assert.match((await b.get('/shelves')).words, /The order is saved\./);
    const moved = ['C', { B: ['A'] }, 'D'];
    assert.deepEqual(await shape(b), moved);
    const rows = await (await b.admin.ready()).get('shelves').rows();
    assert.deepEqual(rows.map((row) => row.position), [1, 2, 3, 4]);
    assert.equal(rows[1].parent_id, null);

    for (const [sent, message] of [
      [{ _order: 'nonsense' }, "isn't valid"], [{ _order: '{}' }, "isn't valid"], [{ _order: '['.repeat(50_000) }, "isn't valid"],
      [{ _order: '[1]' }, 'have changed'], [order(A, B, C), 'have changed'], [order(A, A, B, C, D), 'have changed'],
      [order(A, B, C, D, 99999), 'have changed'], [order([A, [B, [C, D]]]), 'at most 3 levels'],
    ]) {
      assert.equal((await b.post('/shelves', sent, 'PUT')).status, 303);
      assert.ok((await b.get('/shelves')).words.includes(message), sent._order.slice(0, 50));
      assert.deepEqual(await shape(b), moved);
    }
  });

  it('the form offers parents that fit', async (b) => {
    await b.login();
    const ids = await grow(b, 'A', 'A/B', 'B/C', 'D', 'D/E');
    const offered = async (path) => {
      const [select] = (await b.get(path)).text.match(/<select[^>]*name="parent_id"[^]*?<\/select>/);
      return [/value="(\d*)"/g, /value="(\d*)" selected/g].map((pattern) => [...select.matchAll(pattern)].map((m) => m[1]));
    };
    const [a, d] = [String(ids.A), String(ids.D)];
    assert.deepEqual(await offered('/shelves/create'), [['', a, String(ids.B), d, String(ids.E)], ['']], 'C is on the last level');
    assert.ok(!(await b.get('/shelves/create')).text.includes('name="position"'), 'a new row goes last');
    assert.deepEqual(await offered(`/shelves/${ids.B}/edit`), [['', a, d], [a]]);
    assert.deepEqual(await offered(`/shelves/${ids.A}/edit`), [[''], ['']]);

    const sent = { name: 'New', lit: 1, position: 1 };
    assert.equal((await b.post('/shelves', { ...sent, parent_id: ids.C })).status, 422, 'too deep');
    assert.equal((await b.post('/shelves', { ...sent, parent_id: ids.E })).status, 303);
    const source = await b.source('shelves');
    const { parent_id, position } = await source.find('name', 'New');
    assert.deepEqual([parent_id, position], [ids.E, 6]);
    for (const parent of [ids.A, ids.C, 99999, 'x']) {
      const page = await b.post(`/shelves/${ids.A}`, { name: 'A', position: 1, parent_id: parent }, 'PUT');
      assert.equal(page.status, 422);
      assert.match(page.words, /Choose from the list\./);
    }
    assert.equal((await b.post(`/shelves/${ids.B}`, { name: 'B', position: 2, parent_id: '' }, 'PUT')).status, 303);
    assert.equal((await source.get(ids.B)).parent_id, null);
  });

  it('deleting a row deletes those below', async (b) => {
    await b.login();
    const ids = await grow(b, 'A', 'A/B', 'B/C', 'D', 'D/Nailed');
    await b.post(`/shelves/${ids.A}`, {}, 'DELETE');
    assert.match((await b.get('/shelves')).words, /Deleted 3 rows\./);
    await b.post(`/shelves/${ids.D}`, {}, 'DELETE');
    assert.match((await b.get('/shelves')).words, /This shelf is nailed\./);
    assert.deepEqual(await shape(b), [{ D: ['Nailed'] }]);
  });

  it('rows in a circle still show', async (b) => {
    await b.login();
    const ids = await grow(b, 'A', 'A/B', 'C');
    await (await b.source('shelves')).update(ids.A, { parent_id: ids.B });
    assert.deepEqual(await shape(b), ['C', { A: ['B'] }]);
    assert.equal((await b.get('/shelves')).status, 200);
    assert.equal((await b.get(`/shelves/${ids.A}/edit`)).status, 200);
    assert.equal((await b.post('/shelves', order(ids.A, ids.B, ids.C), 'PUT')).status, 303);
    assert.deepEqual(await shape(b), ['A', 'B', 'C']);
  });

  it('the switch of a row', async (b) => {
    await b.login();
    const ids = await grow(b, 'A', 'Fixed');
    const source = await b.source('shelves');
    await b.get('/shelves');
    let page = await b.fetch(`/shelves/${ids.A}/switch`, { visible: 0 });
    assert.deepEqual([page.status, page.data.visible, page.data.message], [200, false, 'A: Lit is off.']);
    assert.match(page.data.menu, /Dashboard/);
    assert.equal((await source.get(ids.A)).lit, false);
    assert.equal((await b.fetch(`/shelves/${ids.A}/switch`, { visible: 1 })).data.visible, true);
    assert.equal((await source.get(ids.A)).lit, true);
    page = await b.fetch(`/shelves/${ids.Fixed}/switch`, { visible: 0 });
    assert.deepEqual([page.status, page.data.message], [422, 'This one stays lit.']);
    assert.equal((await b.post(`/shelves/${ids.A}/switch`, { visible: 0 }, 'PUT')).status, 303, 'without the script');
    assert.match((await b.get('/shelves')).words, /A: Lit is off\./);
    assert.equal((await b.get(`/shelves/${ids.A}/switch`)).status, 404);
  });

  it('permissions limit the tree', async (b) => {
    const ids = await grow(b, 'A');
    const { backend } = b.admin;
    const look = await (await backend.system('permissions')).create({ name: 'Look', slug: 'look', http_method: 'GET', http_path: '/shelves*' });
    await (await backend.system('users')).update(await createUser(b.admin, 'rima', PASSWORD), { permissions: [look] });
    await b.login('rima');
    const page = await b.get('/shelves');
    assert.equal(page.status, 200);
    assert.match(page.text, /dd-fixed/);
    for (const part of ['data-menu-save', 'data-menu-visibility', 'value="DELETE"', '/edit', '/create']) {
      assert.ok(!page.text.includes(part), part);
    }
    assert.equal((await b.post('/shelves', order(ids.A), 'PUT')).status, 403);
    assert.equal((await b.get('/stock/report')).status, 403);
  });

  it('the menu is a tree', async (b) => {
    await b.login();
    const menu = await b.admin.backend.system('menu');
    let page = await b.get('/auth/menu');
    assert.match(page.text, /name="parent_id"[^]*data-icon-picker/);
    const group = await menu.find('title', 'Admin');
    const sent = { title: 'Docs', icon: 'icon-list', uri: 'https://example.com', is_visible: 1, permission: '' };
    assert.equal((await b.post('/auth/menu', { ...sent, parent_id: group.id })).status, 303);
    const docs = await menu.find('title', 'Docs');
    const all = await (await b.admin.system()).get('auth/menu').rows();
    assert.deepEqual([docs.parent_id, docs.order], [group.id, Math.max(...all.map((row) => row.order))]);
    assert.equal((await b.post('/auth/menu', { ...sent, permission: 'nothing', parent_id: 0 })).status, 422);
    assert.equal((await b.post('/auth/menu', { ...sent, parent_id: 99999 })).status, 422);

    await b.get('/auth/menu');
    page = await b.fetch(`/auth/menu/${docs.id}/switch`, { visible: 0 });
    assert.equal(page.data.message, 'Docs is hidden from the menu.');
    assert.ok(!page.data.menu.includes('https://example.com'));
    page = await b.fetch(`/auth/menu/${group.id}/switch`, { visible: 0 });
    assert.match(page.data.message, /Nothing in the menu leads to this page now: its address is \/admin\/auth\/menu\./);
    assert.ok(!page.data.menu.includes('Users'));
    assert.equal((await b.get('/auth/menu')).status, 200);
    await b.post(`/auth/menu/${group.id}`, {}, 'DELETE');
    assert.equal(await menu.find('title', 'Users'), null);
    assert.ok(await menu.find('title', 'Dashboard'));
  });

  it('own pages', async (b) => {
    await b.login();
    const page = await b.get('/stock/report?month=may');
    assert.equal(page.status, 200);
    for (const part of ['For &lt;', '&lt;Box&gt;', '<u>line</u>', '&lt;b&gt;', '<td>Yes</td>', 'in may', 'href="/admin/shelves"', 'lg:col-span-8', 'lg:col-span-4']) {
      assert.ok(page.text.includes(part) || page.text.replaceAll('&#60;', '&lt;').replaceAll('&#62;', '&gt;').includes(part), part);
    }
    assert.match((await b.get('/')).words, /Report/, 'it is in the menu');
    assert.equal((await b.post('/stock/report')).status, 404);
    assert.equal((await b.get('/stock/report/x')).status, 404);
    for (const slug of ['shelves', 'stock/report', 'auth/x', 'A b']) {
      assert.throws(() => b.admin.page(slug, 'Again', () => ''), /Super Admin/);
    }
  });

  it('the dashboard and the top bar', async (b, t) => {
    await b.login();
    t.mock.method(console, 'error', () => undefined);
    b.admin.dashboard(() => w.box({ title: 'Hello', content: html('<em>you</em>') }));
    b.admin.navbar({ left: () => ['left', html('<i>mark</i>')], right: () => { throw new Error('no'); } });
    const page = await b.get('/');
    assert.equal(page.status, 200);
    assert.match(page.text, /left<i>mark<\/i>[^]*<em>you<\/em>/);
    await b.post('/auth/logout');
    assert.ok(!(await b.get('/auth/login')).text.includes('<i>mark</i>'));
  });
};
