// The panel of the examples. In your own project, require '@super-admin-org/super-admin'.
const knexOf = require('knex');
const { Admin, Helpers, KnexBackend, LocalStorage, LogViewer, Scheduling, fieldset, hasMany, html, row, rows, tab, when, widgets: w } = require('..');

const knex = knexOf({ client: 'better-sqlite3', connection: { filename: process.env.DEMO_DB ?? 'demo.sqlite3' }, useNullAsDefault: true });
const backend = new KnexBackend(knex);
const admin = new Admin(backend, {
  secret: process.env.ADMIN_SECRET ?? 'only-for-this-example-change-it-in-yours',
  title: 'Demo shop',
  storage: new LocalStorage('demo_uploads'),
  manualProject: 'show',
});

admin.resource('categories', {
  icon: 'icon-list',
  relations: { parent_id: { table: 'categories' } },
  kinds: { shown: 'boolean' },
  order: 'position',
  tree: { maxDepth: 3, switch: 'shown' },
});
admin.resource('products', {
  relations: { category_id: { table: 'categories' } },
  list: [
    'id', { name: 'photo', hidden: true }, { name: 'name', edit: true, display: (row) => html(`<strong>${admin.escape(row.name)}</strong>`) },
    { name: 'category_id', edit: true }, { name: 'price', edit: true, total: true }, { name: 'status', edit: 'radio' }, { name: 'in_stock', edit: true },
    { name: 'labels', hidden: true }, { name: 'sale_from', edit: true, hidden: true },
  ],
  form: [
    tab('Product',
      row('name', 'category_id'),
      row(
        { name: 'price', prepend: '$', min: 0 },
        { name: 'status', kind: 'radio', look: 'buttons', options: [['draft', 'Draft'], ['live', 'Live']] },
        { name: 'in_stock', kind: 'switch' },
      ),
      { name: 'sale_from', label: 'On sale', end: 'sale_until' },
      { name: 'sold_as', kind: 'radio', look: 'cards', options: [['item', 'A parcel'], ['file', 'A download']] },
      when('sold_as', 'item', { name: 'weight', kind: 'slider', min: 0, max: 5000, step: 50, help: 'In grams' }),
      when('sold_as', 'file', { name: 'download', kind: 'file', accept: ['pdf', 'zip'], required: true }),
      'description',
    ),
    tab('Pictures', { name: 'photo', kind: 'image' }, { name: 'gallery', kind: 'images' }, { name: 'color', kind: 'color' }),
    tab('More',
      { name: 'labels', kind: 'tags', options: [['new', 'New'], ['sale', 'Sale']] },
      fieldset('Details', [{ name: 'details', kind: 'keyvalue' }], { collapsed: true }),
      rows('sizes', [{ name: 'size', required: true }, { name: 'stock', kind: 'number' }, { name: 'active', kind: 'checkbox' }]),
    ),
    tab('Reviews', hasMany('reviews', 'product_id', ['author', { name: 'stars', min: 1, max: 5 }, 'shown'])),
  ],
  search: ['name', 'description'],
  filters: [{ name: 'name', look: 'heading' }, { name: 'category_id', look: 'links' }, 'price', 'status', 'sale_from'],
  scopes: [{ label: 'Live', where: [['status', '=', 'live']] }, { label: 'Sold out', where: [['in_stock', false]] }],
  actions: [
    { key: 'publish', label: 'Publish', kind: 'batch', confirm: 'Publish these products?', run: (rows) => update(rows, { status: 'live' }) },
    { key: 'reprice', label: 'Change the price', icon: 'icon-calculator', detail: true, form: [{ name: 'price', kind: 'number', required: true, min: 0 }], run: update },
  ],
  order: 'position',
  quickCreate: ['name', 'category_id', 'price'],
  batchEdit: true,
  hotkeys: true,
});

admin.resource('tasks', {
  icon: 'icon-check',
  owner: 'admin_user_id', // The admin it belongs to. The admins above that one see it too.
  list: ['id', 'title', 'due_on', 'done', 'admin_user_id'],
  form: ['title', 'due_on', 'done', { name: 'admin_user_id', label: 'For' }],
  filters: ['admin_user_id'],
});

async function update(rows, values) {
  const products = (await admin.ready()).get('products').source; // Its changes are in the change history.
  for (const { id } of rows) {
    await products.update(id, values);
  }
  return `Changed ${rows.length} products.`;
}

const countOf = async (query) => Number((await query.count({ n: '*' }))[0].n);

admin.dashboard(async (visit) => {
  const dearest = await knex('products').where({ status: 'live' }).orderBy('price', 'desc').limit(5);
  return [
    w.row(
      w.infoBox({ title: 'Products', value: await countOf(knex('products')), icon: 'icon-table', url: visit.url('/products') }),
      w.infoBox({ title: 'Sold out', value: await countOf(knex('products').where({ in_stock: false })), icon: 'icon-ban', color: 'danger' }),
      w.infoBox({ title: 'Categories', value: await countOf(knex('categories')), icon: 'icon-list', color: 'success' }),
    ),
    w.row(
      w.span(8, w.box({ title: 'Dearest products', content: w.table({ headers: ['Name', 'Price'], rows: dearest.map(({ name, price }) => [name, price]) }) })),
      w.span(4, w.callout({ title: 'Tip', text: 'Drag the categories to put them in order.' })),
    ),
  ];
});

admin.page('stock', 'Stock', async (visit) => {
  const names = async (in_stock) => {
    const rows = await knex('products').where({ in_stock }).orderBy('name').limit(10);
    return w.table({ headers: ['Name', 'Status'], rows: rows.map(({ name, status }) => [name, status]) });
  };
  return w.tabs([
    { title: 'In stock', content: await names(true) },
    { title: 'Sold out', content: await names(false) },
    { title: 'All products', url: visit.url('/products') },
  ]);
}, { icon: 'icon-chart-bar' });

admin.manual('stock', {
  english: 'Shows which products can be sold now.',
  bangla: 'এখন কোন পণ্য বিক্রি করা যাবে তা দেখায়।',
  needs: [{ page: 'products', english: 'Only products that are there show here.', bangla: 'শুধু যোগ করা পণ্য এখানে দেখা যায়।' }],
  steps: [{ target: '.glass-tab', english: 'Choose a tab to see the products in stock or sold out.', bangla: 'স্টকে থাকা বা শেষ হওয়া পণ্য দেখতে একটি ট্যাব বাছুন।' }],
});

// Tools for developers. DEMO_SCAFFOLD is a folder for the code that the scaffold writes.
const { DEMO_SCAFFOLD: scaffold } = process.env;
const site = { app: null };
const helpers = new Helpers({ scaffold, migrations: scaffold && `${scaffold}/migrations`, routes: () => site.app });
helpers.command('discount', 'Shows the prices with a discount of so many percent', async (run) => {
  const percent = Number(run.args[0] ?? 10);
  for (const { name, price } of await knex('products').orderBy('id').limit(5)) {
    run.write(`${name}: ${(price * (1 - percent / 100)).toFixed(2)}`);
  }
});

const scheduling = new Scheduling({ allowRun: true });
scheduling.task('Count what is sold out', '*/5 * * * *', async (run) => {
  run.write(`${await countOf(knex('products').where({ in_stock: false }))} products are sold out.`);
});

admin.extend(helpers, new LogViewer('demo_logs'), scheduling);

/** The application's own tables. */
async function migrate() {
  if (await knex.schema.hasTable('categories')) {
    return;
  }
  await knex.schema.createTable('categories', (t) => {
    t.increments('id');
    t.string('name', 50).notNullable().unique();
    t.integer('parent_id').references('id').inTable('categories');
    t.integer('position').notNullable().defaultTo(0);
    t.boolean('shown').notNullable().defaultTo(true);
  });
  await knex.schema.createTable('products', (t) => {
    t.increments('id');
    t.string('name', 100).notNullable();
    t.integer('category_id').notNullable().references('id').inTable('categories');
    t.decimal('price', 8, 2).notNullable();
    t.string('status', 10).notNullable().defaultTo('draft');
    t.boolean('in_stock').notNullable().defaultTo(true);
    t.text('description');
    t.string('photo', 200);
    t.json('gallery');
    t.string('color', 20);
    t.json('labels');
    t.string('sold_as', 10).notNullable().defaultTo('item');
    t.string('download', 200);
    t.integer('weight');
    t.date('sale_from');
    t.date('sale_until');
    t.json('details');
    t.json('sizes');
    t.integer('position').notNullable().defaultTo(0);
  });
  await knex.schema.createTable('reviews', (t) => {
    t.increments('id');
    t.integer('product_id').notNullable().references('id').inTable('products');
    t.string('author', 50).notNullable();
    t.integer('stars').notNullable().defaultTo(5);
    t.boolean('shown').notNullable().defaultTo(true);
  });
  await knex.schema.createTable('tasks', (t) => {
    t.increments('id');
    t.string('title', 100).notNullable();
    t.date('due_on');
    t.boolean('done').notNullable().defaultTo(false);
    t.integer('admin_user_id');
  });
  await knex('categories').insert([{ name: 'Books', position: 1 }, { name: 'Games', position: 2 }]);
  await knex('categories').insert({ name: 'Novels', position: 3, parent_id: 1 });
  await knex('products').insert(
    Array.from({ length: 45 }, (_, n) => ({ name: `Product ${n + 1}`, category_id: (n % 2) + 1, price: (n + 1) * 1.5, status: n % 3 ? 'live' : 'draft', position: n + 1 })),
  );
}

module.exports = { admin, migrate, scheduling, site };
