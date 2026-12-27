// The part of the suite about the list page: filters, scopes, inline editing, actions, order, quick create, batch edit and exports.
const assert = require('node:assert/strict');

const { Invalid, createUser, html } = require('../dist');
const { MASK } = require('../dist/admin');

/** What the hooks were called with. */
const seen = [];

exports.tables = async (knex) => {
  await knex.schema.createTable('shop_tasks', (t) => {
    t.increments('id');
    t.string('title', 50).notNullable();
    t.text('note');
    t.string('status', 10).notNullable().defaultTo('open');
    t.integer('points').notNullable().defaultTo(0);
    t.decimal('hours', 8, 2);
    t.boolean('done').notNullable().defaultTo(false);
    t.boolean('urgent').notNullable().defaultTo(false);
    t.date('due');
    t.datetime('made_at', { useTz: false });
    t.integer('position').notNullable().defaultTo(0);
    t.integer('category_id').unsigned().references('id').inTable('shop_categories');
  });
  await knex.schema.createTable('shop_task_tags', (t) => {
    t.integer('task_id').unsigned().notNullable();
    t.integer('tag_id').unsigned().notNullable();
    t.primary(['task_id', 'tag_id']);
  });
};

const taskOptions = (source) => ({
  slug: 'tasks',
  title: 'Tasks',
  relations: { category_id: { table: 'shop_categories' } },
  many: { tags: { table: 'shop_tags', through: 'shop_task_tags', from: 'task_id', to: 'tag_id' } },
  list: [
    'id',
    { name: 'title', edit: true, help: 'What to do' },
    { name: 'status', edit: true },
    { name: 'points', edit: true, total: true },
    { name: 'hours', total: true },
    { name: 'flags', label: 'Flags', edit: ['done', 'urgent'] },
    { name: 'position', edit: 'order' },
    { name: 'category_id', edit: 'radio' },
    { name: 'tags', edit: true },
    { name: 'due', edit: true, hidden: true },
    { name: 'note', edit: true, hidden: true },
    { name: 'size', display: (row) => (row.points > 50 ? html(`<i>${row.title.replace('<', '&lt;')}</i><br>big`) : null) },
  ],
  form: [
    'title', 'note', { name: 'status', options: [['open', 'Open'], ['busy', 'Busy'], ['closed', 'Closed']] }, 'points', 'hours', 'done', 'urgent', 'due',
    'made_at', 'position', 'category_id', 'tags',
  ],
  search: ['title', 'note'],
  filters: [
    { name: 'title', look: 'heading' }, { name: 'title', kind: 'compare', key: 'name', label: 'Name' }, 'points',
    { name: 'points', kind: 'compare', key: 'score' }, { name: 'hours', kind: 'min', help: 'At least' }, { name: 'hours', kind: 'max', key: 'most' },
    { name: 'status', kind: 'in' }, { name: 'status', look: 'links', key: 'state' }, { name: 'status', kind: 'not_in', key: 'not' },
    { name: 'category_id', kind: 'not_equal' }, 'made_at', { name: 'made_at', kind: 'month', key: 'month' }, { name: 'due', kind: 'year' },
    { name: 'due', kind: 'day', key: 'day' }, 'done',
    {
      name: 'sort',
      label: 'At least',
      where: (text) => {
        if (!/^\d+$/.test(text)) {
          throw new Error('not a number');
        }
        return [['points', '>=', Number(text)]];
      },
    },
  ],
  scopes: [{ label: 'Open ones', where: [['done', false]] }, { label: 'Big!', where: () => [['points', '>', 50]] }],
  actions: [
    {
      key: 'finish',
      label: 'Finish',
      kind: 'batch',
      confirm: 'Really?',
      async run(rows) {
        for (const row of rows) {
          await (await source()).update(row.id, { done: true });
        }
        return `Finished ${rows.length}.`;
      },
    },
    {
      key: 'rename',
      label: 'Rename',
      detail: true,
      form: [{ name: 'title', required: true }, { name: 'password', kind: 'password' }],
      async run([row], values) {
        if (values.title === 'taken') {
          throw new Invalid({ title: 'This title is taken.' });
        }
        await (await source()).update(row.id, { title: values.title });
      },
    },
    {
      key: 'half',
      label: 'Half',
      danger: true,
      async run([row]) {
        await (await source()).update(row.id, { title: 'half done' });
        throw new Invalid('The robot is out of order.');
      },
    },
    { key: 'away', label: 'Go away', kind: 'grid', run: () => ({ url: '/elsewhere', message: 'Bye.' }) },
  ],
  order: 'position',
  quickCreate: ['title', 'points'],
  batchEdit: true,
  header: (rows) => `<${rows.length}> here`,
  footer: () => html('<b>Foot</b>'),
  fixHeader: true,
  fixColumns: [1, 1],
  doubleClick: true,
  hotkeys: true,
  saving(values, row) {
    seen.push(['saving', { ...values }, row?.id]);
    if (values.points === 13) {
      throw new Invalid({ points: 'Unlucky.' });
    }
    return values.title === 'auto' ? { ...values, note: 'By the hook' } : values;
  },
  saved: (id, values) => void seen.push(['saved', { ...values }, id]),
});

exports.add = (admin) => admin.resource('shop_tasks', taskOptions(async () => (await admin.ready()).get('tasks').source));

/** Four tasks: Ant, Bee, Cat and =Dog, in this order. */
async function panel(b) {
  await b.login();
  b.news = await (await b.source('categories')).create({ name: 'News' });
  b.tags = [];
  await b.knex('shop_tags').insert([{ name: 'red' }, { name: 'blue' }]);
  b.tags = (await b.knex('shop_tags').orderBy('id')).map((tag) => tag.id);
  b.tasks = await b.source('tasks');
  b.ids = [];
  for (const [n, one] of [
    { title: 'Ant', points: 10, hours: '1.50', made_at: '2026-12-24 00:00:00', due: '2025-01-01', note: 'small' },
    { title: 'Bee', points: 60, hours: '2.25', made_at: '2026-12-24 23:59:00', status: 'busy', done: true },
    { title: 'Cat', points: 70, made_at: '2026-11-30 12:00:00', category_id: b.news, tags: b.tags },
    { title: '=Dog', points: -5, status: 'closed', due: '2026-03-01' },
  ].entries()) {
    b.ids.push(await b.tasks.create({ position: n + 1, ...one }));
  }
  seen.length = 0;
  await b.get('/tasks');
  b.row = (n) => b.tasks.get(b.ids[n]);
  b.order = async () => (await b.tasks.list({ sort: 'position' })).rows.map((one) => one.title).join(' ');
  return b;
}

const BASE = 'http://localhost/admin';

/** The titles of the rows, by the inputs that change them. */
function titles(page) {
  assert.ok([200, 422].includes(page.status), page.words);
  return [...page.text.matchAll(/<input type="text" name="title" value="([^"]*)" aria-label="New value"/g)].map((found) => found[1]).join(' ');
}

const FILTERS = [
  ['', 'Ant Bee Cat =Dog'],
  ['title=a', 'Ant Cat'],
  ['name=ee&name.op=has', 'Bee'], ['name=a&name.op=starts', 'Ant'], ['name=t&name.op=ends', 'Ant Cat'],
  ['name=Ant&name.op=eq', 'Ant'], ['name=Ant&name.op=ne', 'Bee Cat =Dog'], ['name=Ant&name.op=wrong', 'Ant'],
  ['points.from=10&points.to=60', 'Ant Bee'], ['points.from=61', 'Cat'], ['points.to=0', '=Dog'],
  ['score=60&score.op=gt', 'Cat'], ['score=60&score.op=ge', 'Bee Cat'], ['score=60&score.op=lt', 'Ant =Dog'],
  ['score=60&score.op=le', 'Ant Bee =Dog'], ['score=60&score.op=ne', 'Ant Cat =Dog'], ['score=60', 'Bee'],
  ['hours=2', 'Bee'], ['most=2', 'Ant'],
  ['status=open&status=closed', 'Ant Cat =Dog'], ['status[]=busy', 'Bee'], ['status=unknown', 'Ant Bee Cat =Dog'],
  ['state=busy', 'Bee'], ['not=busy&not=closed', 'Ant Cat'],
  ['category_id={news}', 'Ant Bee =Dog'],
  ['made_at.from=2026-12-24&made_at.to=2026-12-24', 'Ant Bee'], ['made_at.to=2026-12-23', 'Cat'],
  ['month=2026-11', 'Cat'], ['month=2026-12', 'Ant Bee'], ['due=2025', 'Ant'], ['day=2026-03-01', '=Dog'],
  ['done=1', 'Bee'], ['done=0', 'Ant Cat =Dog'],
  ['sort_=60', 'Bee Cat'],
  ['scope=open-ones', 'Ant Cat =Dog'], ['scope=big', 'Bee Cat'], ['scope=big&done=0', 'Cat'], ['scope=none', 'Ant Bee Cat =Dog'],
  ['sort=-points', 'Cat Bee Ant =Dog'], ['sort=points', '=Dog Ant Bee Cat'], ['sort=unknown', 'Ant Bee Cat =Dog'],
  ['q=small', 'Ant'], ['title=%25', ''],
];

/** Reads a CSV file without line breaks in its cells. */
function lines(page) {
  assert.equal(page.status, 200, page.text);
  return page.text.replace(/^\ufeff/, '').trimEnd().split('\r\n')
    .map((line) => [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map(([, quoted, plain]) => quoted?.replaceAll('""', '"') ?? plain));
}

exports.tests = (it, PASSWORD) => {
  it('filters, scopes and orders of a list', async (b) => {
    await panel(b);
    const wrong = {};
    for (const [query, found] of FILTERS) {
      const shown = titles(await b.get('/tasks?' + query.replace('{news}', b.news)));
      if (shown !== found) {
        wrong[query] = shown;
      }
    }
    assert.deepEqual(wrong, {});
  });

  it("a wrong filter is shown and isn't used", async (b) => {
    await panel(b);
    for (const [query, text] of [
      ['points.from=many', 'many'], ['month=2026-13', 'Enter a month'], ['due=26', 'Enter a year'], ['day=tomorrow', 'tomorrow'], ['sort_=x', 'Enter another value.'],
    ]) {
      const page = await b.get('/tasks?' + query);
      assert.ok(titles(page) === 'Ant Bee Cat =Dog' && page.text.includes(text), query);
      assert.match(page.words, /A filter wasn't used/);
    }
    for (const query of [
      'points.from=99999999999999999999999999', 'ids[]=x', 'page=99999999999', 'per_page=x', 'title=%00', 'q=%00a', 'made_at.to=9999-12-31', '__proto__=1',
    ]) {
      assert.equal((await b.get('/tasks?' + query)).status, 200, query);
    }
  });

  it('a list keeps what was chosen', async (b) => {
    await panel(b);
    const page = await b.get('/tasks?status=open&status=closed&points.from=-9&scope=open-ones&per_page=10&columns=title&columns=due&name=o&name.op=ends');
    const kept = 'scope=open-ones&per_page=10&columns=title&columns=due&name.op=ends&name=o&points.from=-9&status=open&status=closed';
    assert.ok(page.text.replaceAll('&amp;', '&').includes(`href="/admin/tasks?sort=title&${kept}"`), page.text.match(/href="[^"]*sort=title[^"]*"/)?.[0]);
    assert.equal(page.text.split('<th').length - 1, 6); // The line itself, the handle, the box to select, two columns and the actions.
    assert.ok(page.text.includes('name="columns" value="due" form="grid-form" checked'));
    assert.doesNotMatch(page.text, /value="points" form="grid-form" checked/);
  });

  it('a list has every part', async (b) => {
    await panel(b);
    let page = await b.get('/tasks');
    for (const part of [
      'data-grid-hotkeys', 'grid-fixed-header', 'data-grid-fix="1 1"', '&lt;4&gt; here', '<b>Foot</b>', 'data-sa-tooltip="What to do"',
      `data-grid-open="/admin/tasks/${b.ids[0]}/edit"`, 'data-inline-move="up"', 'data-column-filter', 'data-grid-batch-edit',
      'class="grid-selector-choice', 'Open ones', 'Quick create', 'Go away', 'data-grid-confirm="Really?"', 'data-grid-drag',
      'form="grid-order"', 'name="csrf-token"', '<i>Bee</i><br>big',
    ]) {
      assert.ok(page.text.includes(part), part);
    }
    assert.doesNotMatch(page.text, />null<|undefined|\[object/);
    const foot = (one) => one.text.split('<tfoot>')[1]?.split('</tfoot>')[0].replace(/<[^>]+>/g, ' ').trim().split(/\s+/).join(' ');
    assert.equal(foot(page), 'Total 135 3.75');
    assert.equal(foot(await b.get('/tasks?done=1')), 'Total 60 2.25');
    assert.equal(foot(await b.get('/tasks?title=zz')), undefined);
    page = await b.get('/tasks?sort=title');
    assert.ok(!page.text.includes('data-grid-row') && page.text.includes('sort=position'));
  });

  it('values are changed in the list', async (b) => {
    await panel(b);
    const change = async (cell, name, ...values) => {
      const page = await b.fetch(`/tasks/${b.ids[0]}`, { _inline: name, _cell: cell, [name]: values });
      assert.equal(page.status, 200, page.text);
      return page.data.cell;
    };
    let cell = await change(1, 'title', 'Ape <b>');
    assert.ok(cell.includes('Ape &lt;b&gt;') && cell.includes('data-inline="title"'));
    assert.ok((await change(2, 'status', 'busy')).includes('data-value="busy"'));
    await change(3, 'points', '11');
    await change(5, 'urgent', '1');
    await change(5, 'done', '1');
    await change(5, 'done', '0');
    assert.ok((await change(7, 'category_id', String(b.news))).includes('News'));
    cell = await change(8, 'tags', ...b.tags.map(String));
    assert.ok(/red, blue|blue, red/.test(cell) && cell.includes('data-inline-list'), cell);
    await change(9, 'due', '2026-05-06');
    await change(10, 'note', 'a\r\nb');
    let row = await b.row(0);
    assert.deepEqual([row.title, row.status, row.points, row.urgent, row.done], ['Ape <b>', 'busy', 11, true, false]);
    assert.deepEqual([row.category_id, row.tags, row.due, Number(row.hours), row.made_at], [b.news, b.tags, '2026-05-06', 1.5, '2026-12-24 00:00:00']);
    assert.deepEqual(row.note.split(/\s+/), ['a', 'b']);
    await change(7, 'category_id', '');
    await change(8, 'tags');
    row = await b.row(0);
    assert.deepEqual([row.category_id, row.tags], [null, []]);
  });

  it("a wrong value in the list isn't saved", async (b) => {
    await panel(b);
    const one = `/tasks/${b.ids[0]}`;
    const before = await b.row(0);
    for (const [cell, name, value] of [
      [1, 'title', ''], [1, 'title', 'x'.repeat(51)], [2, 'status', 'unknown'], [3, 'points', 'many'], [3, 'points', '13'], [4, 'hours', '3'],
      [1, 'points', '3'], [99, 'title', 'New'], [-1, 'title', 'New'], [6, 'position', '3'], [7, 'category_id', '999'], [11, 'size', '3'], [0, 'id', '3'],
    ]) {
      const page = await b.fetch(one, { _inline: name, _cell: cell, [name]: value });
      assert.ok(page.status === 422 && page.data.message, `${name} ${value}`);
    }
    const data = { _inline: 'title', _cell: 1, title: 'New' };
    assert.match((await b.fetch(one, { _inline: 'points', _cell: 3, points: '13' })).data.message, /Unlucky/);
    assert.deepEqual(await b.row(0), before);
    assert.equal((await b.fetch(one, data, 'other')).status, 419);
    assert.equal((await b.fetch('/tasks/0', data)).status, 404);
    await b.post('/auth/logout');
    await b.get('/auth/login');
    assert.equal((await b.fetch(one, data)).status, 401);
  });

  it('the hooks get the whole row when one value is changed', async (b) => {
    await panel(b);
    assert.equal((await b.fetch(`/tasks/${b.ids[0]}`, { _inline: 'title', _cell: 1, title: 'auto' })).status, 200);
    assert.equal((await b.row(0)).note, 'By the hook');
    const [[first, values, id], [second, saved, savedId]] = seen;
    assert.deepEqual([first, second, id, savedId], ['saving', 'saved', b.ids[0], b.ids[0]]);
    assert.deepEqual([values.title, values.points, values.note, saved.note], ['auto', 10, 'small', 'By the hook']);
  });

  it('rows are moved with arrows', async (b) => {
    await panel(b);
    const move = (n, way) => b.fetch(`/tasks/${b.ids[n]}`, { _inline: 'position', _cell: 6, _move: way });
    assert.deepEqual((await move(0, 'down')).data, { reload: true });
    assert.equal(await b.order(), 'Bee Ant Cat =Dog');
    await move(3, 'up');
    assert.equal((await move(1, 'up')).status, 200, 'the first row stays');
    assert.equal(await b.order(), 'Bee Ant =Dog Cat');
    assert.equal((await move(1, 'left')).status, 422);
  });

  it('rows are dragged', async (b) => {
    await panel(b);
    const ids = [2, 0, 3, 1].map((n) => String(b.ids[n]));
    const drag = (sent) => b.post('/tasks', { 'ids[]': sent }, 'PUT');
    b.referer = BASE + '/tasks?per_page=10';
    const page = await drag(ids);
    assert.deepEqual([page.status, page.headers.get('location')], [303, '/admin/tasks?per_page=10']);
    assert.equal(await b.order(), 'Cat Ant =Dog Bee');
    assert.match((await b.get('/tasks')).words, /The order is saved\./);
    await drag([ids[2], ids[1]]);
    assert.equal(await b.order(), 'Cat =Dog Ant Bee', 'a part of the list keeps its places');
    await b.get('/tasks');
    for (const wrong of [[ids[0], ids[0]], [ids[0], '999'], ['x'], []]) {
      await drag(wrong);
      assert.doesNotMatch((await b.get('/tasks')).words, /The order is saved\./, String(wrong));
    }
    for (const id of b.ids) {
      await b.tasks.update(id, { position: 5 });
    }
    await drag(ids);
    assert.equal(await b.order(), 'Cat Ant =Dog Bee', 'rows with the same number are told apart');
  });

  it('actions run', async (b) => {
    await panel(b);
    const ids = b.ids.map(String);
    b.referer = BASE + '/tasks?scope=big';
    let page = await b.post('/tasks/actions/finish', { 'ids[]': ids.slice(0, 3) });
    assert.deepEqual([page.status, page.headers.get('location')], [303, '/admin/tasks?scope=big']);
    assert.match((await b.get('/tasks')).words, /Finished 3\./);
    assert.deepEqual((await b.tasks.list({ sort: 'position' })).rows.map((one) => one.done), [true, true, true, false]);
    page = await b.post('/tasks/actions/away');
    assert.equal(page.headers.get('location'), '/elsewhere');
    assert.match((await b.get('/tasks')).words, /Bye\./);

    page = await b.post('/tasks/actions/rename', { 'ids[]': ids[0], 'rename.title': 'Asp', 'rename.password': 'hidden-1' });
    assert.ok(page.status === 303 && (await b.row(0)).title === 'Asp', page.words);
    assert.match((await b.get('/tasks')).words, /Rename: done\./);
    for (const [sent, text] of [['', 'This field is required.'], ['taken', 'This title is taken.']]) {
      page = await b.post('/tasks/actions/rename', { 'ids[]': ids[1], 'rename.title': sent, title: 'Other' });
      assert.ok(page.status === 422 && page.text.includes('data-grid-action-reopen') && page.words.includes(text), page.words);
      assert.ok(page.text.includes(`<input type="hidden" name="ids[]" value="${ids[1]}">`));
    }
    assert.equal((await b.row(1)).title, 'Bee');

    await b.post('/tasks/actions/half', { 'ids[]': ids[1] });
    assert.match((await b.get('/tasks')).words, /The robot is out of order\./);
    assert.equal((await b.row(1)).title, 'Bee', 'it was undone');
    for (const sent of [[], ['999'], ids.slice(0, 2), Array.from({ length: 1001 }, (_, n) => String(n))]) {
      const { status } = await b.post('/tasks/actions/half', { 'ids[]': sent });
      if (status === 413) {
        continue; // The application's own body parser takes at most 1000 fields.
      }
      assert.match((await b.get('/tasks')).words, /Select the rows first\.|one row at a time|at most 1000/, String(sent.length));
    }
    assert.equal((await b.post('/tasks/actions/unknown')).status, 404);
    assert.equal((await b.get('/tasks/actions/finish')).status, 404);
    const logged = (await b.knex('admin_operation_log')).map((one) => one.input).join();
    assert.ok(!logged.includes('hidden-1') && logged.includes(MASK));
  });

  it('an action on the detail page', async (b) => {
    await panel(b);
    const one = `/tasks/${b.ids[0]}`;
    const { text } = await b.get(one);
    assert.ok(text.includes('form="action-rename"') && !text.includes('action-finish') && !text.includes('action-half'));
    b.referer = BASE + one;
    const page = await b.post('/tasks/actions/rename', { 'ids[]': b.ids[0], 'rename.title': 'Asp' });
    assert.equal(page.headers.get('location'), '/admin' + one);
  });

  it('many rows are deleted, or none', async (b) => {
    await panel(b);
    const remove = (slug, ids) => b.post('/' + slug, { 'ids[]': ids }, 'DELETE');
    await remove('tasks', b.ids.slice(0, 2));
    assert.match((await b.get('/tasks')).words, /Deleted 2 rows\./);
    assert.equal(await b.order(), 'Cat =Dog');
    const categories = await b.source('categories');
    await remove('categories', [await categories.create({ name: 'Unused' }), b.news]);
    if (b.knex.client.config.client !== 'better-sqlite3') { // SQLite doesn't check foreign keys here.
      assert.equal(await categories.count(), 2, 'a task needs one of them');
    }
    await remove('tasks', []);
    assert.match((await b.get('/tasks')).words, /Select the rows first\./);
    await remove('auth/users', [(await b.knex('admin_users').first()).id]);
    assert.match((await b.get('/auth/users')).words, /your own account/);
  });

  it('quick create', async (b) => {
    await panel(b);
    assert.equal((await b.post('/tasks', { _quick: '1', title: 'Eel', points: '4' })).status, 303);
    assert.equal(await b.order(), 'Ant Bee Cat =Dog Eel', 'a new row goes last');
    let page = await b.post('/tasks', { _quick: '1', title: '', points: '4' });
    assert.ok(page.status === 422 && titles(page) === 'Ant Bee Cat =Dog Eel' && page.text.includes('aria-expanded="true"'));
    page = await b.post('/tasks', { _quick: '1', title: 'Fox', points: '13' });
    assert.ok(page.status === 422 && page.words.includes('Unlucky.') && page.text.includes('value="Fox"'));
  });

  it('several rows are edited one after another', async (b) => {
    await panel(b);
    const [first, second, third] = b.ids.map(String);
    const data = { title: 'Ape', status: 'open', points: '1', position: '1' };
    const put = (id, more = {}) => b.post(`/tasks/${id}`, { ...data, ...more }, 'PUT');
    let page = await b.get(`/tasks/${first}/edit?ids[]=${second}&ids[]=999&ids[]=${third}`);
    assert.match(page.words, /3 left/);
    page = await put(first, { title: '', '_next[]': [second, '999', third] });
    assert.ok(page.status === 422 && page.words.includes('3 left'));
    page = await put(first, { '_next[]': [second, '999', third] });
    assert.equal(decodeURIComponent(page.headers.get('location')), `/admin/tasks/${second}/edit?ids[]=999&ids[]=${third}`);
    page = await put(second, { '_next[]': ['999', third] });
    assert.equal(page.headers.get('location'), `/admin/tasks/${third}/edit`);
    assert.equal((await put(third)).headers.get('location'), '/admin/tasks');
  });

  it('exports', async (b) => {
    await panel(b);
    const csv = async (query) => lines(await b.get('/tasks?format=csv&' + query));
    const page = await b.get('/tasks?export=all&format=csv');
    assert.ok(page.headers.get('content-type').startsWith('text/csv') && page.headers.get('content-disposition').startsWith('attachment'));
    const [head, ...rows] = lines(page);
    assert.deepEqual(head.slice(0, 6), ['ID', 'Title', 'Status', 'Points', 'Hours', 'Flags']);
    assert.ok(!head.includes('Due'));
    assert.deepEqual(rows.map((one) => one[1]), ['Ant', 'Bee', 'Cat', "'=Dog"]);
    assert.deepEqual([rows[3][3], ...rows[1].slice(2, 6), rows[1].at(-1), rows[2][7], rows[0].at(-1)], ['-5', 'Busy', '60', '2.25', 'Done', 'Bee big', 'News', '']);
    assert.deepEqual(rows[2][8].split(', ').sort(), ['blue', 'red']);
    assert.deepEqual(await csv('export=all&columns=title&columns=due&sort=-points&scope=big'), [['Title', 'Due'], ['Cat', ''], ['Bee', '']]);
    assert.equal((await csv('export=all&points.from=60')).length, 3);
    assert.deepEqual(await csv(`export=selected&columns=title&ids[]=${b.ids[0]}&ids[]=${b.ids[2]}`), [['Title'], ['Ant'], ['Cat']]);
    assert.deepEqual(await csv('export=selected&columns=title'), [['Title']]);
    assert.equal((await csv('export=page&page=2')).length, 1);
    assert.equal((await b.get('/tasks?export=all&format=pdf')).status, 404);
    assert.equal((await b.get('/tasks?export=other')).status, 404);
    (await b.admin.ready()).get('tasks').exportLimit = 3;
    const refused = await b.get('/tasks?export=all&format=csv');
    assert.ok(refused.status === 422 && refused.words.includes('at most 3'));
    assert.equal((await csv('export=all&scope=big')).length, 3);
    assert.equal((await b.get('/tasks?export=all&format=xlsx&scope=big')).status, 200);
    const users = await b.get('/auth/users?export=all&format=csv');
    assert.ok(users.status === 200 && users.text.includes('admin') && !users.text.includes('scrypt'));
  });

  it('an export reads every page', async (b) => {
    await b.login();
    await b.knex.batchInsert('shop_categories', Array.from({ length: 511 }, (_, n) => ({ name: `Group ${n}` })), 100);
    const rows = lines(await b.get('/categories?export=all&format=csv'));
    assert.equal(new Set(rows.map(([id]) => id)).size, 512);
  });

  it('the list shows only what an admin may do', async (b) => {
    await panel(b);
    const permissions = await b.admin.backend.system('permissions');
    const look = await permissions.create({ name: 'Look', slug: 'look', http_method: 'GET', http_path: '/tasks*' });
    const act = await permissions.create({ name: 'Act', slug: 'act', http_method: 'POST', http_path: '/tasks/actions/finish' });
    const id = await createUser(b.admin, 'guest', PASSWORD);
    await (await b.admin.backend.system('users')).update(id, { permissions: [look, act] });
    await b.post('/auth/logout');
    await b.login('guest');
    const page = await b.get('/tasks');
    for (const part of ['data-inline', 'data-grid-row', 'Quick create', 'Rename', 'Go away', 'grid-order', 'data-grid-batch-edit', 'value="DELETE"']) {
      assert.ok(!page.text.includes(part), part);
    }
    assert.ok(['Finish', 'Export', 'Done'].every((word) => page.words.includes(word)));
    const refused = await b.fetch(`/tasks/${b.ids[0]}`, { _inline: 'title', _cell: 1, title: 'New' });
    assert.ok(refused.status === 403 && refused.data.message.includes('permission'));
    assert.equal((await b.post('/tasks', { 'ids[]': '1' }, 'PUT')).status, 403);
    assert.equal((await b.post('/tasks', {}, 'DELETE')).status, 403);
    assert.equal((await b.post('/tasks/actions/rename', { 'ids[]': '1' })).status, 403);
    assert.equal((await b.post('/tasks/actions/finish', { 'ids[]': b.ids[0] })).status, 303);
    assert.equal((await b.row(0)).done, true);
  });
};
