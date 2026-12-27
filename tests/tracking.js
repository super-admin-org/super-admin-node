// The user hierarchy, rows with an owner, and the change history with its rollback, tested in every framework.
const assert = require('node:assert/strict');

const { Invalid, install } = require('../dist');
const { hierarchyCommand, historyCommand } = require('../dist/commands');
const { pruneHistory } = require('../dist/history');
const { MASK } = require('../dist/sensitive');
const { PNG } = require('./forms');

const HIERARCHY = '/auth/users/hierarchy';

exports.tables = (knex) =>
  knex.schema.createTable('shop_notes', (t) => {
    t.increments('id');
    t.string('title', 50).notNullable();
    t.string('api_token', 50);
    t.decimal('price', 8, 2);
    t.datetime('made_at', { useTz: false });
    t.json('extra');
    t.integer('parent_id');
    t.integer('position').notNullable().defaultTo(0);
    t.integer('admin_user_id');
  });

exports.add = (admin) => {
  admin.resource('shop_notes', {
    slug: 'notes', title: 'Notes', owner: 'admin_user_id', list: ['id', 'title', 'price', 'admin_user_id'], kinds: { extra: 'json' },
    form: ['title', { name: 'api_token', kind: 'password', required: false }, 'price', 'made_at', { name: 'extra', kind: 'keyvalue' }, 'admin_user_id'],
    filters: ['admin_user_id'], search: ['title'],
    saved(pk, values) {
      if (values.title === 'fails late') {
        throw new Invalid('Too late.');
      }
    },
    actions: [{
      key: 'rename', label: 'Rename', kind: 'batch', form: [{ name: 'title', required: true }],
      async run(rows, { title }) {
        for (const row of rows) {
          await (await admin.ready()).get('notes').source.update(row.id, { title });
          await (await admin.backend.source('shop_tags')).create({ name: 'By the action' });
        }
      },
    }],
    locked: (row) => (row.title === 'finished' ? 'This one is finished.' : null),
  });
  admin.resource('shop_notes', {
    slug: 'outline', title: 'Outline', owner: 'admin_user_id', order: 'position', tree: { title: 'title' }, form: ['title', 'parent_id', 'position'],
  });
};

const rows = async (b, name) => (await (await b.admin.backend.system(name)).list({ sort: 'id', perPage: 1000 })).rows;

async function find(b, name, column, value) {
  const source = await b.admin.backend.system(name);
  return source.get((await source.find(column, value)).id);
}

const user = (b, username) => find(b, 'users', 'username', username);
const idOf = async (b, username) => (await user(b, username)).id;

/** The whole form of an account. */
async function userRow(b, username, changes = {}) {
  const { name, parent_id, roles, permissions } = await user(b, username);
  return { username, name, password: '', parent_id: parent_id ?? '', roles, permissions, ...changes };
}

/** The newest change of a table. */
async function change(b, table, action = '') {
  return (await rows(b, 'history')).filter((one) => one.subject_type === table && ['', one.action].includes(action)).at(-1);
}

const kept = (one, which = 'new_values') => JSON.parse(one[which]);

async function undo(b, one, scope = 'entry', data = {}) {
  await b.get(`/auth/history/${one.id}`);
  return b.post(`/auth/history/${one.id}/rollback`, { scope, ...data });
}

async function undone(b, one, scope = 'entry', data = {}) {
  let page = await undo(b, one, scope, data);
  assert.equal(page.status, 303, page.words);
  page = await b.get(`/auth/history/${one.id}`);
  assert.match(page.text, /Rolled back\./);
  return page;
}

exports.tests = (it, PASSWORD) => {
  /** root (admin) > lead > worker, and other beside lead. */
  async function company(root) {
    await root.login();
    const [permissions, roles] = [await root.admin.backend.system('permissions'), await root.admin.backend.system('roles')];
    const permission = (slug, http_path) => permissions.create({ name: slug, slug, http_method: '', http_path });
    const notes = await permission('notes', '/notes*\n/outline*');
    const people = await permission('people', '/auth/users*\n/auth/roles*\n/auth/permissions*');
    const logs = await permission('logs', '/auth/logs*');
    const leads = await roles.create({ name: 'Leads', slug: 'leads', level: 50, permissions: [notes, people] });
    const workers = await roles.create({ name: 'Workers', slug: 'workers', level: 10, permissions: [notes, logs] });
    const browser = async (name) => {
      const one = new root.constructor(root.send, root.admin, root.knex);
      assert.equal((await one.login(name)).status, 303);
      return one;
    };
    const add = async (username, parent_id, role) => {
      const page = await root.post('/auth/users', { username, name: username.toUpperCase(), password: PASSWORD, parent_id, roles: role });
      assert.equal(page.status, 303, page.words);
      return browser(username);
    };
    const lead = await add('lead', 1, leads);
    const worker = await add('worker', await idOf(root, 'lead'), workers);
    const other = await add('other', 1, workers);
    const ids = {};
    for (const name of ['admin', 'lead', 'worker', 'other']) {
      ids[name] = await idOf(root, name);
    }
    return { root, lead, worker, other, leads, workers, browser, ids };
  }

  async function note(b, title) {
    await b.get('/notes/create');
    assert.equal((await b.post('/notes', { title })).status, 303);
    return (await b.source('notes')).find('title', title);
  }

  // The user hierarchy

  it('permissions flow up', async (b) => {
    const { root, lead, worker, ids } = await company(b);
    assert.equal((await lead.get('/auth/logs')).status, 200);
    assert.match((await lead.get('/notes')).text, /Operation log/);
    assert.equal((await worker.get('/auth/users')).status, 403);
    const path = `/auth/users/${ids.lead}`;
    const page = await root.get(path + '/edit');
    assert.ok(page.text.includes('Inherited permissions') && page.words.includes('logs (WORKER)') && page.text.includes('Default (on)'));
    assert.ok((await root.get(path)).words.includes('logs (WORKER)'));

    // The account's own switch wins.
    assert.equal((await root.post(path, await userRow(root, 'lead', { inherit_permissions: '0' }), 'PUT')).status, 303);
    assert.equal((await user(root, 'lead')).inherit_permissions, false);
    assert.equal((await lead.get('/auth/logs')).status, 403);
    assert.match((await root.get(path + '/edit')).text, /<option value="0" selected/);
    assert.equal((await root.post(path, await userRow(root, 'lead', { inherit_permissions: '' }), 'PUT')).status, 303);
    assert.equal((await user(root, 'lead')).inherit_permissions, null);

    // The Administrator role never flows up.
    const role = (await find(root, 'roles', 'slug', 'administrator')).id;
    await root.post('/auth/users', { username: 'boss', name: 'Boss', password: PASSWORD, parent_id: ids.lead, roles: role });
    assert.equal((await lead.get('/auth/panel')).status, 403);
  });

  it('rows belong to their owner', async (b) => {
    const { root, lead, worker, other, workers, ids } = await company(b);
    const [mine, works, others] = [await note(lead, 'Leads'), await note(worker, 'Works'), await note(other, 'Others')];
    assert.deepEqual([mine, works, others].map((one) => one.admin_user_id), [ids.lead, ids.worker, ids.other]);
    const seen = async (one) => {
      const { text } = await one.get('/notes');
      return ['Leads', 'Works', 'Others'].filter((title) => text.includes(title));
    };
    assert.deepEqual([await seen(root), await seen(lead), await seen(worker), await seen(other)], [['Leads', 'Works', 'Others'], ['Leads', 'Works'], ['Works'], ['Others']]);
    const listed = (await lead.get('/notes')).words;
    assert.ok(listed.includes('WORKER') && listed.includes('(2)'));
    const file = (await lead.get('/notes?export=all')).text;
    assert.ok(file.includes('Works') && !file.includes('Others'));
    assert.ok(!(await lead.get(`/notes?admin_user_id=${ids.lead}`)).text.includes('Works'));

    const path = `/notes/${others.id}`;
    for (const page of [
      await lead.get(path), await lead.get(path + '/edit'), await lead.post(path, { title: 'Hacked' }, 'PUT'), await lead.post(path, {}, 'DELETE'),
      await lead.fetch(path, { _inline: 'title', _cell: 1, title: 'Hacked' }),
    ]) {
      assert.equal(page.status, 404);
    }
    assert.equal((await lead.post('/notes', { ids: others.id }, 'DELETE')).status, 303);
    assert.equal((await lead.post('/notes/actions/rename', { ids: others.id, 'rename.title': 'Hacked' })).status, 303);
    assert.deepEqual(await seen(root), ['Leads', 'Works', 'Others']);

    // Nobody gives a row to an account they don't reach.
    const form = (await lead.get(`/notes/${mine.id}/edit`)).text;
    assert.ok(form.includes('>WORKER</option>') && !form.includes('>OTHER</option>'));
    assert.equal((await lead.post(`/notes/${mine.id}`, { title: 'Leads', admin_user_id: ids.other }, 'PUT')).status, 422);
    assert.equal((await lead.post(`/notes/${mine.id}`, { title: 'Leads', admin_user_id: ids.worker }, 'PUT')).status, 303);
    assert.deepEqual(await seen(worker), ['Leads', 'Works']);

    // The dashboard counts what the admin reaches.
    const home = await (await root.admin.backend.system('permissions')).create({ name: 'Home', slug: 'home', http_method: 'GET', http_path: '/' });
    const { permissions } = await find(root, 'roles', 'slug', 'workers');
    await (await root.admin.backend.system('roles')).update(workers, { permissions: [...permissions, home] });
    assert.match((await other.get('/')).words, /\b1 Notes|Notes 1\b/);

    // Without the hierarchy, everyone reaches every row.
    await root.get('/auth/users');
    await root.post(HIERARCHY, { enable: 0, permissions: 1, rows: 1, users: 1 }, 'PUT');
    assert.deepEqual(await seen(other), ['Leads', 'Works', 'Others']);
  });

  it('a tree of rows with owners', async (b) => {
    const { root, lead, other } = await company(b);
    const source = await root.source('notes');
    const [top, child] = [await note(other, 'Top'), await note(lead, 'Below')];
    await source.update(child.id, { parent_id: top.id });
    const { text } = await lead.get('/outline');
    assert.ok(text.includes('Below') && !text.includes('>Top<'));
    // Saving the order leaves the parent that doesn't show.
    assert.equal((await lead.post('/outline', { _order: JSON.stringify([{ id: child.id }]) }, 'PUT')).status, 303);
    assert.equal((await source.get(child.id)).parent_id, top.id);
    await other.get('/outline');
    await other.post(`/outline/${top.id}`, {}, 'DELETE');
    assert.match((await other.get('/outline')).words, /Rows of other admins stand below this one/);
    assert.ok((await source.get(top.id)) && (await source.get(child.id)));
  });

  it('admins manage only those below', async (b) => {
    const { root, lead, leads, workers, ids } = await company(b);
    const [roles, users] = [await root.admin.backend.system('roles'), await root.admin.backend.system('users')];
    let { text } = await lead.get('/auth/users');
    assert.ok(text.includes('WORKER') && !text.includes('OTHER') && !text.includes('data-manual="hierarchy"'));
    ({ text } = await root.get('/auth/users'));
    assert.ok(text.includes('data-manual="hierarchy"') && text.includes('User tree'));
    for (const name of ['admin', 'other']) {
      assert.equal((await lead.get(`/auth/users/${ids[name]}/edit`)).status, 404);
      assert.equal((await lead.post(`/auth/users/${ids[name]}`, {}, 'DELETE')).status, 404);
    }
    const administrator = (await find(root, 'roles', 'slug', 'administrator')).id;
    const path = `/auth/users/${ids.worker}`;
    ({ text } = await lead.get(path + '/edit'));
    assert.ok(text.includes('Leads') && !text.includes('Administrator') && !text.includes('inherit_rows'));
    let page = await lead.post(path, await userRow(root, 'worker', { roles: administrator }), 'PUT');
    assert.ok(page.status === 422 && page.text.includes('roles below your level'));
    page = await lead.post(path, await userRow(root, 'worker', { permissions: 1 }), 'PUT');
    assert.ok(page.status === 422 && page.text.includes('permissions you have yourself'));
    assert.equal((await lead.post(path, await userRow(root, 'worker', { parent_id: ids.other }), 'PUT')).status, 422);
    assert.equal((await lead.post(path, await userRow(root, 'worker', { name: 'Renamed' }), 'PUT')).status, 303);
    assert.equal((await user(root, 'worker')).name, 'Renamed');

    // A link that the admin may not give stays.
    const peers = await roles.create({ name: 'Peers', slug: 'peers', level: 50 });
    await users.update(ids.worker, { roles: [workers, peers] });
    assert.equal((await lead.post(path, await userRow(root, 'worker', { roles: [] }), 'PUT')).status, 303);
    assert.deepEqual((await user(root, 'worker')).roles, [peers]);
    await users.update(ids.worker, { roles: [workers] });

    // Nobody changes their own rank.
    page = await lead.post(`/auth/users/${ids.lead}`, await userRow(root, 'lead', { roles: [leads, workers] }), 'PUT');
    assert.ok(page.status === 422 && page.words.includes('your own roles'));
    assert.equal((await lead.post(`/auth/users/${ids.lead}`, await userRow(root, 'lead', { roles: [] }), 'PUT')).status, 303);
    assert.deepEqual((await user(root, 'lead')).roles, [leads]);

    // A new account stands below the one who creates it.
    assert.equal((await lead.post('/auth/users', { username: 'fresh', name: 'Fresh', password: PASSWORD, roles: workers })).status, 303);
    assert.equal((await user(root, 'fresh')).parent_id, ids.lead);
    assert.equal((await lead.post('/auth/users', { username: 'sly', name: 'Sly', password: PASSWORD, parent_id: ids.admin })).status, 422);

    // Roles: only those below the own level.
    for (const data of [{ slug: 'boss', name: 'Boss', level: 50 }, { slug: 'administrator', name: 'Boss', level: 1 }]) {
      page = await lead.post('/auth/roles', data);
      assert.ok(page.status === 422 && page.text.includes('below your own level'), page.words);
    }
    assert.equal((await lead.post('/auth/roles', { slug: 'junior', name: 'Junior', level: 49 })).status, 303);
    assert.equal((await lead.get(`/auth/roles/${leads}/edit`)).status, 403);
    assert.equal((await lead.post(`/auth/roles/${leads}`, { slug: 'leads', name: 'Leads', level: 1 }, 'PUT')).status, 403);
    await lead.post('/auth/roles', { ids: administrator }, 'DELETE');
    assert.ok(await find(root, 'roles', 'slug', 'administrator'));
    assert.equal((await root.post('/auth/roles', { slug: 'big', name: 'Big', level: 1_000_001 })).status, 422);

    // Permissions: not those of their own, which would widen them.
    const own = (await find(root, 'permissions', 'slug', 'notes')).id;
    assert.equal((await lead.post(`/auth/permissions/${own}`, { slug: 'notes', name: 'Notes', http_path: '*' }, 'PUT')).status, 403);

    // Someone of a higher level is out of reach, even below.
    await roles.update(workers, { level: 60 });
    assert.equal((await lead.get(path + '/edit')).status, 403);
    assert.equal((await lead.post('/auth/users/actions/reset-two-factor', { ids: ids.worker })).status, 303);
    assert.match((await lead.get('/auth/users')).words, /only change the users below you/);
  });

  it('the tree of users', async (b) => {
    const { root, leads, browser, ids } = await company(b);
    assert.deepEqual([(await user(root, 'admin')).parent_id, ids.admin], [null, 1]);

    // Nobody can stand below themselves.
    assert.equal((await root.post(`/auth/users/${ids.lead}`, await userRow(root, 'lead', { parent_id: ids.worker }), 'PUT')).status, 422);
    await root.post(`/auth/users/${ids.admin}`, await userRow(root, 'admin', { parent_id: ids.lead }), 'PUT');
    assert.equal((await user(root, 'admin')).parent_id, null);

    // The accounts below a deleted one move up, and come back with it.
    await root.post(`/auth/users/${ids.lead}`, {}, 'DELETE');
    assert.equal((await user(root, 'worker')).parent_id, ids.admin);
    assert.match((await undone(root, await change(root, 'admin_users', 'deleted'), 'batch')).text, /random password/);
    const lead = await user(root, 'lead');
    assert.deepEqual([(await user(root, 'worker')).parent_id, lead.roles, lead.parent_id], [ids.lead, [leads], ids.admin]);

    // The top user stays.
    const role = (await find(root, 'roles', 'slug', 'administrator')).id;
    await root.post('/auth/users', { username: 'boss', name: 'Boss', password: PASSWORD, roles: role });
    assert.equal((await user(root, 'boss')).parent_id, ids.admin);
    const boss = await browser('boss');
    await boss.post(`/auth/users/${ids.admin}`, {}, 'DELETE');
    assert.match((await boss.get('/auth/users')).words, /top of the tree/);
  });

  it('the hierarchy switches', async (b) => {
    const { root, lead, ids } = await company(b);
    const data = { enable: '1', permissions: '0', rows: '1', users: '0' };
    assert.equal((await lead.post(HIERARCHY, data, 'PUT')).status, 403);
    await root.post(HIERARCHY, { ...data, enable: '2' }, 'PUT');
    assert.match((await root.get('/auth/users')).words, /Choose On or Off/);
    await root.post(HIERARCHY, data, 'PUT');
    assert.match((await root.get('/auth/users')).words, /Hierarchy settings saved\./);
    const stored = Object.fromEntries((await rows(root, 'settings')).map(({ key, value }) => [key, value]));
    assert.deepEqual([stored['hierarchy.enable'], stored['hierarchy.permissions']], ['1', '0']);
    assert.equal((await lead.get('/auth/logs')).status, 403);
    assert.match((await lead.get('/auth/users')).text, /OTHER/, 'without the limit, all users show');
    assert.equal((await lead.get(`/auth/users/${ids.admin}/edit`)).status, 403);
    assert.deepEqual(await hierarchyCommand(root.admin, { permissions: 'on' }), [
      'User hierarchy: on', 'Inherit permissions: on', 'Inherit list rows: on', 'Limit users page: off', 'Top user: admin', 'Users: 4',
    ]);
    assert.equal((await lead.get('/auth/logs')).status, 200);
    await hierarchyCommand(root.admin, { enable: 'off' });
    assert.equal((await lead.get('/auth/logs')).status, 403);
    assert.equal((await lead.get(`/auth/users/${ids.admin}/edit`)).status, 200);
    await assert.rejects(hierarchyCommand(root.admin, { enable: 'maybe' }), /on or off/);
  });

  // The change history

  it('changes are kept and rolled back', async (b) => {
    const source = await b.source('notes');
    await b.login();
    const sent = {
      title: 'Launch', price: '19.95', made_at: '2026-12-01T10:30', api_token: 'hush-hush', 'extra._keys': ['a', 'pin_token'], extra: ['1', 'hush-hush'],
    };
    assert.equal((await b.post('/notes', sent)).status, 303);
    const first = await source.find('title', 'Launch');
    const pk = first.id;
    const created = await change(b, 'shop_notes', 'created');
    assert.deepEqual([created.subject_id, created.old_values, created.user_name, created.path], [String(pk), null, 'admin', 'POST admin/notes']);
    const { price, made_at, api_token, extra } = kept(created);
    assert.deepEqual([price, made_at, api_token, extra], ['19.95', '2026-12-01T10:30:00', MASK, { a: '1', pin_token: MASK }]);
    assert.ok(!JSON.stringify([await rows(b, 'history'), await rows(b, 'operation_log')]).includes('hush-hush'));

    const changed = { ...sent, title: 'Renamed', price: '9', api_token: '', admin_user_id: 1 };
    assert.equal((await b.post(`/notes/${pk}`, changed, 'PUT')).status, 303);
    const updated = await change(b, 'shop_notes', 'updated');
    assert.deepEqual(kept(updated, 'old_values'), { title: 'Launch', price: '19.95' });
    assert.equal(kept(updated).title, 'Renamed');
    let page = await b.get('/auth/history');
    assert.ok(page.text.includes(`Notes #${pk}`) && page.text.includes('title, price') && !page.text.includes('icon-trash'));
    page = await b.get('/auth/history?action=created&subject_type=shop_notes');
    assert.ok(page.text.includes('Notes #') && !page.text.includes('title, price'));
    page = await b.get(`/auth/history/${updated.id}`);
    assert.ok(['Launch', 'Renamed', 'PUT admin/notes'].every((text) => page.text.includes(text)));

    await undone(b, updated);
    let row = await source.get(pk);
    assert.deepEqual([row.title, Number(row.price), row.api_token], ['Launch', 19.95, 'hush-hush']);
    const back = await change(b, 'shop_notes', 'updated');
    assert.equal(back.rollback_of, updated.id);
    assert.match((await b.get('/auth/history')).text, /Rollback of #/);
    page = await undo(b, updated);
    assert.ok(page.status === 422 && page.text.includes('already rolled back'));
    await undone(b, back); // The rollback can be undone too.
    assert.equal((await source.get(pk)).title, 'Renamed');

    await b.post(`/notes/${pk}`, {}, 'DELETE');
    page = await undone(b, await change(b, 'shop_notes', 'deleted'));
    row = await source.get(pk);
    assert.deepEqual([row.title, row.made_at, row.admin_user_id, row.api_token], ['Renamed', first.made_at, first.admin_user_id, null]);
    assert.match(page.words, /is a secret and was never stored/);

    // Undoing the creation deletes the row; its values changed since.
    page = await undo(b, created);
    assert.ok(page.status === 200 && page.text.includes('changed again later') && page.text.includes(`Notes #${pk}: title`));
    assert.ok(await source.get(pk));
    assert.equal((await undo(b, created, 'entry', { confirmed: 1 })).status, 303);
    assert.equal(await source.get(pk), null);
  });

  it('a rollback asks before it overwrites', async (b) => {
    const source = await b.source('notes');
    await b.login();
    const pk = await b.make('notes', { title: 'First', price: 1 });
    let second;
    for (const title of ['Second', 'Third']) {
      await b.post(`/notes/${pk}`, { title, price: 2, admin_user_id: 1 }, 'PUT');
      second ??= await change(b, 'shop_notes', 'updated');
    }
    let page = await undo(b, second);
    assert.ok(page.text.includes('data-history-conflicts') && page.text.includes(`Notes #${pk}: title`) && !page.text.includes(': price'));
    assert.equal((await source.get(pk)).title, 'Third');
    await undone(b, second, 'entry', { confirmed: 1 });
    const row = await source.get(pk);
    assert.deepEqual([row.title, Number(row.price)], ['First', 1]);
    await source.delete(pk);
    page = await undo(b, await change(b, 'shop_notes', 'updated'), 'entry', { confirmed: 1 });
    assert.ok(page.status === 422 && page.text.includes('Nothing was rolled back.') && page.text.includes('no longer exists'));
    assert.equal((await undo(b, second, 'all')).status, 422);
    assert.equal((await b.get('/auth/history/999999')).status, 404);
    assert.equal((await b.get('/auth/history/x')).status, 404);
  });

  it('what fails is not kept', async (b) => {
    await b.login();
    const before = (await rows(b, 'history')).length;
    assert.equal((await b.post('/notes', { title: 'fails late' })).status, 422);
    assert.equal((await rows(b, 'history')).length, before);
    const ids = await b.make('notes', { title: 'Plain' });
    await b.post('/notes/actions/rename', { ids, 'rename.title': 'By hand' });
    assert.deepEqual(kept(await change(b, 'shop_notes')), { title: 'By hand' });
    assert.equal(await change(b, 'shop_tags'), undefined, 'not tracked');
    b.admin.track('shop_tags', { title: 'Tag' });
    await b.post('/notes/actions/rename', { ids, 'rename.title': 'Again' });
    assert.equal(kept(await change(b, 'shop_tags')).name, 'By the action');
    assert.match((await b.get('/auth/history')).text, /Tag #/);
  });

  it('locked rows', async (b) => {
    const source = await b.source('notes');
    await b.login();
    const pk = await b.make('notes', { title: 'finished' });
    const { text } = await b.get('/notes');
    assert.ok(!text.includes(`/notes/${pk}/edit`) && text.includes('title="View"'));
    assert.ok(!(await b.get(`/notes/${pk}`)).text.includes(`/notes/${pk}/edit`));
    for (const page of [await b.get(`/notes/${pk}/edit`), await b.post(`/notes/${pk}`, { title: 'x' }, 'PUT'), await b.post(`/notes/${pk}`, {}, 'DELETE')]) {
      assert.ok(page.status === 403 && page.text.includes('This one is finished.'));
    }
    await b.post('/notes', { ids: pk }, 'DELETE');
    assert.match((await b.get('/notes')).text, /This one is finished\./);
    assert.ok(await source.get(pk));
  });

  it('users and roles come back', async (b) => {
    const { root, lead, leads, workers, browser } = await company(b);
    const worker = await user(root, 'worker');
    const text = JSON.stringify(await rows(root, 'history'));
    assert.ok(!text.includes(PASSWORD) && !text.includes('scrypt'));

    // A deleted role takes the links of its users along, and brings them back.
    await root.post(`/auth/roles/${workers}`, {}, 'DELETE');
    assert.deepEqual((await user(root, 'worker')).roles, []);
    const deleted = await change(root, 'admin_roles', 'deleted');
    assert.match((await root.get(`/auth/history/${deleted.id}`)).text, /Changed in the same request/);
    await undone(root, deleted, 'batch');
    assert.deepEqual([(await user(root, 'worker')).roles, (await user(root, 'other')).roles], [[workers], [workers]]);
    assert.equal((await find(root, 'roles', 'slug', 'workers')).permissions.length, 2);

    // A deleted user has a random password.
    await root.post(`/auth/users/${worker.id}`, {}, 'DELETE');
    assert.match((await undone(root, await change(root, 'admin_users', 'deleted'))).text, /random password/);
    const again = await user(root, 'worker');
    assert.deepEqual([again.id, again.roles, again.created_at], [worker.id, worker.roles, worker.created_at]);
    assert.notEqual(again.password, worker.password);

    // A password isn't put back.
    await root.post(`/auth/users/${worker.id}`, await userRow(root, 'worker', { password: PASSWORD, name: 'New' }), 'PUT');
    assert.match((await undone(root, await change(root, 'admin_users', 'updated'))).words, /keeps its current value/);
    assert.equal((await user(root, 'worker')).name, 'WORKER');
    await browser('worker');

    // Only administrators see the history, whatever their permissions are.
    await (await root.admin.backend.system('roles')).update(leads, { permissions: [1] });
    const menu = await lead.get('/auth/menu');
    assert.ok(menu.status === 200 && !menu.text.split('<main')[0].includes('Change history'));
    for (const page of [await lead.get('/auth/history'), await lead.get(`/auth/history/${deleted.id}`), await undo(lead, deleted), await lead.get('/auth/history?export=all')]) {
      assert.equal(page.status, 403);
    }
  });

  it('a rollback keeps an administrator', async (b) => {
    const { root, leads, browser, ids } = await company(b);
    const role = (await find(root, 'roles', 'slug', 'administrator')).id;
    await root.post('/auth/users', { username: 'boss', name: 'Boss', password: PASSWORD, roles: role });
    const created = await change(root, 'admin_users', 'created');
    const boss = await browser('boss');
    const page = await undo(boss, created, 'batch', { confirmed: 1 });
    assert.ok(page.status === 422 && page.words.includes('your own account'));
    await boss.post('/auth/users/1', await userRow(root, 'admin', { roles: leads }), 'PUT');
    const lost = await change(root, 'admin_users', 'updated');
    // Undoing the last administrator's role is refused.
    await undone(boss, lost);
    await boss.post(`/auth/users/${ids.other}`, await userRow(root, 'other', { roles: role }), 'PUT');
    await undone(root, created, 'batch', { confirmed: 1 });
    assert.ok(!(await rows(root, 'users')).some((one) => one.username === 'boss'));
  });

  it('deleted files come back', async (b) => {
    const { storage } = b.admin;
    const source = await b.source('events');
    await b.login();
    const sent = { name: 'Fair', place: 'online', link: 'https://a.example', 'address.zip': '1' };
    let page = await b.upload('/events', [['cover', 'a.png', PNG]], sent);
    assert.equal(page.status, 303, page.words);
    const { id, cover } = await source.find('name', 'Fair');
    page = await b.upload(`/events/${id}`, [['cover', 'b.png', Buffer.concat([PNG, Buffer.from('2')])]], { ...sent, name: 'Fair 2' }, 'PUT');
    assert.equal(page.status, 303, page.words);
    const newer = (await source.get(id)).cover;
    assert.ok((await storage.read(cover)) === null && (await storage.read(newer)));
    const trashed = kept(await change(b, 'file', 'file'), 'old_values');
    assert.equal(trashed.path, cover);
    for (const path of ['', 'x%2f..%2f', 'x/%2e%2e/']) {
      assert.equal((await b.get('/_files/' + path + trashed.trash_path)).status, 404);
    }

    // Rolling back only the row brings its own file back too, and the newer file goes to the trash.
    await undone(b, await change(b, 'shop_events', 'updated'));
    assert.equal((await source.get(id)).cover, cover);
    assert.deepEqual(await storage.read(cover), PNG);
    assert.equal(await storage.read(newer), null);
    await b.post(`/events/${id}`, {}, 'DELETE');
    assert.equal(await storage.read(cover), null);
    await undone(b, await change(b, 'shop_events', 'deleted'));
    assert.equal((await source.get(id)).cover, cover);
    assert.deepEqual(await storage.read(cover), PNG);

    assert.equal((await historyCommand(b.admin))[0], 'Recording: on');
    assert.deepEqual(await historyCommand(b.admin, '1'), ['Deleted 0 history entries.']);
    assert.deepEqual(await historyCommand(b.admin, '1', async () => false), ['Nothing was deleted.']);
    await assert.rejects(historyCommand(b.admin, '-1'), /number of days/);
    const all = await rows(b, 'history');
    assert.equal(await pruneHistory(b.admin, -1), all.length);
    assert.equal((await rows(b, 'history')).length, 0);
    for (const one of all.filter(({ action }) => action === 'file')) {
      assert.equal(await storage.read(kept(one, 'old_values').trash_path), null);
    }
  });

  it('the rows of a form are rolled back', async (b) => {
    await b.login();
    const posts = await b.source('posts');
    const comments = (await b.admin.ready()).get('posts').form.nested.get('comments').form.source;
    const all = async () => (await comments.list({ sort: 'id' })).rows;
    const form = { title: 'One', slug: 'one', status: 'draft', category_id: await b.make('categories', { name: 'News' }) };
    const pk = await b.make('posts', { ...form, 'comments._key': ['', ''], 'comments.author': ['Ann', 'Bob'], 'comments.approved': ['1', '0'] });
    const had = (await all()).map(({ id }) => id);
    await b.post(`/posts/${pk}`, {
      ...form, title: 'Two', 'comments._had': had, 'comments._key': had[0], 'comments.author': 'Cid', 'comments.approved': '1',
    }, 'PUT');
    assert.deepEqual((await all()).map(({ author }) => author), ['Cid']);
    await undone(b, await change(b, comments.table, 'deleted'), 'batch');
    assert.deepEqual((await all()).map(({ id, author, approved }) => [id, author, approved]), [[had[0], 'Ann', true], [had[1], 'Bob', false]]);
    assert.equal((await posts.get(pk)).title, 'One');
  });

  it('the history can be off', async (b) => {
    await b.login();
    b.admin.keepsHistory = false;
    await b.make('notes', { title: 'Quiet' });
    b.admin.keepsHistory = true;
    (await b.admin.ready()).get('categories').history = false;
    await b.make('categories', { name: 'Quiet' });
    assert.equal((await rows(b, 'history')).length, 0);
    assert.equal((await b.get('/auth/history')).status, 200);
  });

  it('the menu has the history', async (b) => {
    assert.equal((await rows(b, 'menu')).filter(({ uri }) => uri === 'auth/history').length, 1);
    assert.deepEqual(await install(b.admin), []);
  });
};
