# Super Admin for Node.js

An admin panel for Express, NestJS, Koa, Fastify, plain `http` and every framework on the Fetch API, such as Hono: lists, forms and detail pages for your tables, with its own login, users, roles, permissions, menu, operation log and change history.

It is the Node.js edition of [Super Admin](https://super-admin.org/). Its API may change until 1.0. It needs Node.js 22 or newer.

**[Documentation](https://super-admin.org/node/)** · [বাংলা ডকুমেন্টেশন](https://super-admin.org/bn/node/) · [User manual](https://super-admin.org/node/manual/) · [Changelog](CHANGELOG.md)

## Install

```bash
npm install @super-admin-org/super-admin knex pg   # or mysql2, better-sqlite3, tedious
```

```js
// admin.js
const knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL });
const { Admin, KnexBackend } = require('@super-admin-org/super-admin');

const admin = new Admin(new KnexBackend(knex), { secret: process.env.ADMIN_SECRET, title: 'My shop' });

admin.resource('products', {
  relations: { category_id: { table: 'categories', label: 'name' } },
  list: ['id', 'name', 'category_id', 'price'],
  search: ['name'],
  filters: ['category_id'],
});

module.exports = { admin };
```

`ADMIN_SECRET` is a random text of at least 32 characters that stays the same.

```bash
npx super-admin install ./admin.js
```

This creates the panel's tables (`admin_*`), the menu and the user `admin`, and prints its password. Set `SUPER_ADMIN_PASSWORD` to choose the password. Run it again after you add a resource, to put it in the menu. The other commands are:

| Command | Does |
|---|---|
| `menu` | Adds a menu item for each page that has none |
| `create-user`, `reset-password`, `reset-two-factor` | Care for one account |
| `permissions [--resources products,orders]` | Adds permissions to list, view, create, edit and delete, such as `products.edit`, for each resource, and one for each page |
| `template [name] [--reset]` | Lists the [templates](#templates), or switches to one |
| `hierarchy`, `history` | See [User hierarchy](#user-hierarchy) and [Change history](#change-history) |
| `redact-log [--dry-run]` | Masks secrets in old entries of the operation log, such as after you add a word to `sensitive` |
| `export-seed seed.json [--users]`, `import-seed seed.json [--force]` | Copy the menu, roles and permissions to another database. See below |
| [`schedule`](#scheduling), [`make`](#generator) | See there |

The file of your Admin comes first: `npx super-admin export-seed ./admin.js seed.json`. `import-seed` replaces the menu. It adds the roles and permissions of the file, and updates those with the same slug. `--users` adds the accounts with the hashes of their passwords, so keep that file private. The Python and the Node edition read each other's files.

To upgrade from 0.1, run `install` again.

## Add it to your framework

| Framework | Code |
|---|---|
| Express | `app.use('/admin', admin.express())` |
| NestJS on Express | `app.use('/admin', admin.express())` in `main.ts`, before `app.listen()` |
| NestJS on Fastify | `await app.register(admin.fastify(), { prefix: '/admin' })` |
| Koa | `app.use(admin.koa('/admin'))` |
| Fastify | `app.register(admin.fastify(), { prefix: '/admin' })` |
| `http.createServer` | `const panel = admin.node('/admin')`, then `panel(request, response, next)` |
| Hono, and others on the Fetch API | `const panel = admin.fetch('/admin')`, then `app.all('/admin/*', (c) => panel(c.req.raw))` |

Behind a proxy that ends HTTPS, pass `secureCookie: true`, and let your framework trust the proxy, so that the login limit sees each visitor's address. The Fetch API gives no address, so there the limit counts per username only.

## Your ORM

The panel reads and writes your tables through [Knex](https://knexjs.org/). It works beside Prisma, TypeORM, Sequelize or Drizzle, because it uses the same database. Their hooks, validation and soft deletes don't run for changes made in the panel: put such rules in `saving` and `deleting`.

## Options of a resource

| Option | Meaning |
|---|---|
| `slug`, `title`, `icon` | The path of its pages, its name, and its menu icon |
| `list`, `show`, `form` | The fields of each page. A name, or an object: `{ name, label, display }` for `list` and `show`: see [Lists](#lists). For `form` see [Forms](#forms) |
| `search`, `filters`, `sort`, `perPage` | The text fields to search, the [filters](#filters-and-scopes), the first order (`'-id'` is descending), and the page size |
| `relations` | Columns that point at one row of another table: `{ category_id: { table, label, key } }` |
| `many` | Rows of another table through a table between them: `{ tags: { table, label, through, from, to } }` |
| `kinds` | Replaces the type of a column, such as `{ contact: 'email' }`. MariaDB and SQL Server need `'json'` for columns that hold JSON |
| `readOnly`, `canCreate` | Takes the forms away |
| `panels` | What stands below the detail page. See [Related rows](#related-rows) |
| `saving(values, row)`, `saved(id, values)`, `deleting(row)`, `deleted(row)` | Run in the transaction. `saving` may return other values. Each may throw `new Invalid({ field: 'message' })` |
| `owner`, `locked`, `history` | See [User hierarchy](#user-hierarchy) and [Change history](#change-history) |

`display` gets the row, and may return a promise. Its text is escaped; `html(...)` returns HTML, and `admin.escape(...)` escapes what users wrote.

Fields named like a secret (`password`, `token`, `api_key` and so on) are left out unless you name them.

## Lists

```js
admin.resource('products', {
  list: ['id', { name: 'name', edit: true }, { name: 'price', edit: true, total: true }, { name: 'flags', edit: ['featured', 'in_stock'] }],
  filters: ['price', { name: 'status', look: 'links' }, { name: 'name', kind: 'compare', look: 'heading' }, { name: 'created_at', kind: 'month' }],
  scopes: [{ label: 'Live', where: [['status', '=', 'live']] }],
  actions: [{
    key: 'publish',
    label: 'Publish',
    kind: 'batch',
    confirm: 'Publish these products?',
    async run(rows) {
      await backend.query('products').whereIn('id', rows.map((row) => row.id)).update({ status: 'live' });
      return `Published ${rows.length} products.`;
    },
  }],
  order: 'position',
  quickCreate: ['name', 'price'],
});
```

| Option | Meaning |
|---|---|
| `edit` of a column | Changes the value in the list: `true`, or `text`, `textarea`, `switch`, `select`, `radio`, `checkboxes` or `order` (arrows). A list of boolean fields shows a switch for each. The input of the form checks the value, so the form must have the field, outside of `when` |
| `total`, `hidden` and `help` of a column | The sum of all rows below the list; a column that shows after it is chosen in the columns menu; a hint in the heading |
| `order` | A whole number field that keeps the order of the rows. The admin drags them. A new row goes last |
| `quickCreate` | Fields of the form for new rows above the list. Every required field must be among them |
| `batchEdit` | Opens the forms of the selected rows one after another |
| `exports`, `exportLimit` | CSV and Excel files of all rows, the page or the selected rows, with the list's filters. On by default, for at most 100,000 rows |
| `header`, `footer` | Functions that get the rows of the page and return what stands above and below them |
| `fixHeader`, `fixColumns: [1, 1]`, `doubleClick`, `hotkeys` | A heading and columns that stay in view; a double click opens the row; the keys s, f, c, r and the arrows |

A change in the list runs `saving` and `saved` with the values of the whole row, and writes only what changed.

### Looks

`show` gives a column one of the ready-made looks, or several, one after another:

```js
const { cells } = require('@super-admin-org/super-admin');

admin.resource('orders', {
  list: [
    { name: 'status', show: cells.badge({ paid: 'success', late: 'danger' }) },
    { name: 'progress', show: cells.progress(100) },
    { name: 'note', show: [cells.limit(40), cells.copy()] },
    { name: 'customer_id', label: 'Customer', show: cells.modal('Customer', (row) => customerCard(row.customer_id)) },
  ],
});
```

| Look | Shows |
|---|---|
| `badge(colors)` | A badge, or one for each value of a list. The colors are primary, success, info, warning, danger and default |
| `progress(max = 100)` | A bar |
| `copy(text)`, `qrcode()` | A button beside the value that copies it, or shows it as a QR code |
| `secret()` | Dots, until the admin clicks them. The value is in the page all the same |
| `expand(content, label)`, `modal(title, content, label)` | A button that opens what `content(row)` returns, below the value or in a dialog: a widget, a list, text or HTML, or a promise of one |
| `link(url, { newTab })` | A link to what `url(row)` returns |
| `limit(characters)`, `prefix(text)`, `suffix(text)`, `date(options, language)`, `size()`, `using({ value: text })` | Other text: cut off, with something before or after it, a date as `Intl.DateTimeFormat` writes it, bytes as MB, or a name for each value |
| `image()`, `carousel()`, `download()` | Uploads or URLs |
| `json()`, `table()` | A JSON value |

They work with `display` and `edit`, and on the detail page. Exports have the text without the look. A look of your own is a function that gets a `cells.Shown` and changes its `text` or `html`.

### Filters and scopes

A field name is the filter that suits its type: a choice, a text to contain, or a range. `{ name, kind }` chooses another: `equal`, `not_equal`, `in`, `not_in`, `contains`, `starts`, `ends`, `min`, `max`, `between`, `day`, `month`, `year`, or `compare`, where the admin chooses how to compare. `look: 'heading'` puts it in the heading of the column and `look: 'links'` shows the options above the list. Give a second filter of the same field a `key`. `where` gets the value and returns conditions of its own.

A condition is `[field, operator, value]`, with `=`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`, `contains`, `starts` or `ends`. A scope is a tab with such conditions, or with a function that returns them.

### Actions

`run(rows, values)` gets the rows and the values of the action's form, in a transaction. It returns a message or `{ url, message }`, and throws `Invalid` to refuse, which undoes its changes. `kind` is `row` (a button in each row, and on the detail page with `detail: true`), `batch` (for the selected rows, at most 1000) or `grid` (above the list, without rows).

The panel's own changes run in a transaction, and so do actions and the hooks `saving`, `saved`, `deleting` and `deleted`. In them, use `backend.query('products')`, where `backend` is your `KnexBackend`, and not `knex('products')`: that would take another connection, outside of the transaction, which on SQLite waits forever.

Permissions go by method and path below the panel's address:

| Path | Allows |
|---|---|
| `POST /products/actions/publish` | One action |
| `PUT /products/*` | Changing rows, in the form or the list |
| `PUT /products` | Dragging rows |
| `DELETE /products` | Deleting the selected rows |
| `GET /products` | The list, and its exports |

## Related rows

```js
const { many, one, widgets: w } = require('@super-admin-org/super-admin');

admin.resource('posts', {
  relations: { category_id: { table: 'categories' } },
  many: { tags: { table: 'tags', through: 'post_tags', from: 'post_id', to: 'tag_id' } },
  panels: [
    one('category_id', { list: ['name'] }),
    many('comments', { key: 'post_id', list: ['author', 'body'], sort: '-id', perPage: 10 }),
    many('tags', { list: ['name'] }),
    (row) => (row.hidden ? w.alert({ text: 'This post is hidden.' }) : null),
  ],
});
```

These stand below the detail page: the row that a column of `relations` points at, tables of the rows of another table that point here through `key` or of a field of `many`, and widgets of your own. A table has its own order and pages. When the other table is a resource too, its rows link to their pages, and an `owner` limits which rows show. Otherwise, everyone who may open the page sees them. `relations`, `many` and `kinds` of a panel describe the other table, as for a resource; without them, those of its resource count.

## Trees

```js
admin.resource('categories', { order: 'position', tree: { maxDepth: 3 } });
```

`tree` shows the rows as a tree in place of the list, for a table whose rows stand below each other. The admin drags a row to another place, or below another row, and saves the order. Deleting a row deletes those below it too, with the `deleting` and `deleted` hooks. The options of the list don't apply. The panel's own menu page is such a tree.

| Option | Meaning |
|---|---|
| `order` of the resource | Required: the whole number column that keeps the order |
| `parent` | The column with the ID of the row above, `parent_id` by default: a nullable one, or a whole number that is 0 at the top |
| `title` | The column that names a row. Default: `title` or `name` |
| `branch(row)` | What the tree shows for a row, in place of its title |
| `maxDepth` | The most levels |
| `switch` | A boolean field of the form, which gets a switch in each row |
| `form` | Shows the form for a new row beside the tree |

In the form, the parent field is a select without the row itself and those below it. Saving the order needs the permission `PUT /categories`, and a switch needs `PUT /categories/*`. Saving the order writes the changed numbers and parents without `saving` and `saved`. A tree shows at most 5000 rows.

## Pages and widgets

```js
const { widgets: w } = require('@super-admin-org/super-admin');

admin.dashboard(async (visit) => w.row(
  w.infoBox({ title: 'Orders', value: await countOrders(), icon: 'icon-list', url: visit.url('/orders') }),
  w.span(8, w.box({ title: 'News', content: ['Two new suppliers.', w.table({ headers: ['Name', 'City'], rows: [['Ada', 'Paris']] })] })),
));

admin.page('reports/sales', 'Sales', async (visit) => html(await renderSales(visit.arg('month'))), { icon: 'icon-chart-bar' });
```

`admin.dashboard` replaces the dashboard, `admin.page(slug, title, content)` adds a page, and `admin.navbar({ left, right })` puts widgets in the top bar. Their functions get a `Visit`, with `user`, `query`, `arg(name)`, `url(path)` and `may(method, path)`, and return a widget, a list, text or `html(...)`, or a promise of one. Text is escaped. A page needs the permission `GET /reports/sales`; run `menu` or `install` to put it in the menu. Pages only answer to GET.

| Widget | Shows |
|---|---|
| `row(...)`, `span(width, content)`, `stack(...)` | Widgets beside each other, where a span takes 1 to 12 twelfths, or below each other |
| `box({ title, content, footer })` | A card. `collapsible: true` folds it by its title |
| `infoBox({ title, value })` | One number, with `icon`, `color`, `url` and `link` |
| `table({ headers, rows })` | A table |
| `tabs([{ title, content }])`, `collapse([{ title, content }])` | One part at a time |
| `alert({ text, title })`, `callout({ text, title })` | A message, with the `style` info, success, warning or danger |
| `carousel({ slides: [{ image, caption }] })` | Pictures, one at a time |

Widgets work in `display`, `header`, `footer` and `branch` too.

### Form pages

```js
admin.form('tools/import', 'Import prices', [{ name: 'file', kind: 'file', accept: ['csv'], required: true }], async (visit, values) => {
  return `Imported ${await readPrices(values.file.data)} prices.`;
}, { submit: 'Import' });

admin.steps('signup', 'New customer', [
  { key: 'company', title: 'Company', items: [{ name: 'name', required: true }] },
  { key: 'person', title: 'Contact', items: [{ name: 'email', kind: 'email', required: true }] },
], async (visit, values) => {
  const id = await createCustomer(values.company.name, values.person.email);
  return { url: visit.url(`/customers/${id}`), message: 'Created.' };
});
```

The items are those of a [form](#forms), without `hasMany`. The function runs in a transaction, returns a message or `{ url, message }`, and throws `new Invalid({ file: 'message' })` to refuse; in steps, the name is `company.name`. `fill(visit)` returns the first values, and `confirm` is a question to answer first. A form in steps has no uploads. It stores nothing until the last step: the page carries the values, encrypted, for at most a day. Opening a page needs the permission `GET /tools/import`, and sending it `POST /tools/import`.

## Forms

```js
const { fieldset, hasMany, row, rows, tab, when } = require('@super-admin-org/super-admin');

admin.resource('products', {
  form: [
    tab('Product',
      row('name', 'category_id'),
      { name: 'price', prepend: '$', min: 0 },
      { name: 'sale_from', label: 'On sale', end: 'sale_until' },
      { name: 'sold_as', kind: 'radio', options: [['item', 'A parcel'], ['file', 'A download']] },
      when('sold_as', 'file', { name: 'download', kind: 'file', accept: ['pdf', 'zip'], required: true }),
    ),
    tab('Pictures', { name: 'photo', kind: 'image' }, { name: 'gallery', kind: 'images' }),
    tab('Reviews', hasMany('reviews', 'product_id', ['author', 'stars'])),
  ],
});
```

| Part | Meaning |
|---|---|
| `tab(label, ...)`, `row(...)`, `fieldset(label, [...], { collapsed })` | Tabs, fields beside each other, and fields that fold away. They can hold each other |
| `when(name, value, ...)` | Fields for one value of another field. While hidden, they are neither checked nor saved |
| `hasMany(table, foreignKey, [...], options)` | A table with the rows of another table that belong to this one, saved together with it. `options` takes `label`, `name`, `relations` and `kinds` |
| `embeds(name, [...])`, `rows(name, [...])` | The keys of a JSON object, and a JSON list of objects |
| `divider(label)`, `htmlBlock(html)` | A line, and HTML that isn't escaped |

### Inputs

The field's type chooses the input. `kind` replaces it:

| Kinds | For |
|---|---|
| `text`, `textarea`, `password`, `email`, `url`, `ip`, `phone`, `color`, `icon`, `hidden` | Text |
| `number`, `slider`, `year` | Numbers, with `min`, `max` and `step` |
| `date`, `datetime-local`, `time`, `month` | Dates and times |
| `checkbox`, `switch` | Yes or no |
| `select`, `radio`, `timezone` | One of the `options`; `look` shows a radio as `buttons` or `cards` |
| `multiselect`, `checkboxes`, `listbox` | Several: a many-to-many field, or a JSON list with `options` |
| `tags`, `list`, `keyvalue` | A JSON list of texts, or a JSON object |
| `file`, `image` | One upload. The field holds its path |
| `files`, `images` | Several uploads, in a JSON list |
| `display` | Shows the value without an input |

More options of an input: `help`, `required`, `placeholder`, `prepend`, `append`, `end` (a second field, which makes a range), and `check`, a function that gets the value and returns a message when it is wrong.

### Uploads

```js
const { Admin, LocalStorage } = require('@super-admin-org/super-admin');

const admin = new Admin(backend, { secret, storage: new LocalStorage('uploads') });
```

Without a public address (`new LocalStorage(folder, 'https://...')`), the panel sends the files itself, to signed-in admins only. Every admin who has a file's address can open it, whatever their permissions. For S3 and the like, write a `Storage` with `save`, `read`, `delete` and `url`.

Files get random names. A picture must be a real JPEG, PNG, GIF, BMP or WebP. Types that a browser could run, such as HTML and SVG, are refused unless `accept` names them. `accept` limits the types and `maxSize` the bytes of one file; the admin's `maxBody` limits the whole request, 20 MB by default. A replaced or removed file is deleted, and so are the files of a deleted row: see [Change history](#change-history).

The panel reads uploads itself. A multipart parser such as multer must not run before it: put it on your own routes only.

### Pictures of users

With a storage, the page Users and User setting have a field for a picture, which shows in the top bar.

## Panel settings

These options of `Admin` are defaults. An admin with the permission for `/auth/panel` changes them on the page Panel settings, and those choices are kept in the table `admin_settings`. The page can also hide the manuals of single pages.

| Option | Default | Meaning |
|---|---|---|
| `title` | `Super Admin` | The panel's name |
| `twoFactor` | `optional` | `off`, `optional` or `required` |
| `operationLog` | `changes` | The requests the operation log keeps: `all`, `changes` or `off` |
| `manual` | `show` | `show` or `hide` every user manual |
| `manualLanguage` | `english` | `english`, `bangla` or `both` |
| `manualSuperAdmin` | `show` | `show` or `hide` the manuals of the panel's own pages |
| `manualProject` | `hide` | `show` or `hide` the manuals of your resources and pages |
| `template` | `tailwind-light` | The look of the panel. An admin changes it on the page Templates |

## Two-factor login

Each admin turns it on under their name in the top bar: scan the QR code with an authenticator app, type a code, and save the eight recovery codes. The login then asks for a code after the password. With `twoFactor: 'required'`, or that choice in the Panel settings, nobody can use the panel before they set it up.

Someone who lost the phone and the recovery codes needs another admin, who presses Reset two-factor in the list of users, or the command `npx super-admin reset-two-factor ./admin.js <username>`.

The secrets are encrypted with a key made from `ADMIN_SECRET`. When that changes, everyone has to log in again, and accounts with two-factor login can't confirm a code until it is reset for them. `twoFactorIssuer` is the panel's name in the authenticator app, by default its title. Wrong codes and logins are counted in each process.

## User hierarchy

The users stand in a tree: each has a parent, and a new one stands below the user who creates it. What a user has flows up to those above, never down:

- **Permissions**: a parent also has the permissions of the users below. The Administrator role never flows up.
- **Rows**: a parent also reaches the rows of the users below, in a resource with an `owner`.
- **Users page**: users who aren't administrators see only themselves and the users below them.

A role has a level. Nobody changes a user above their own level or a role at or above it, and nobody gives a role or permission that they may not give. Administrators have no such limits. When a user is deleted, those below move one level up.

Administrators switch each part on or off in the Hierarchy settings above the list of users, and in the form of a single user. The options `hierarchy`, `inheritPermissions`, `inheritRows` and `limitUsers` of `Admin` are the defaults, all `true`. The command `hierarchy` shows the switches, and `--enable off` and the like change them.

### Rows with an owner

```js
admin.resource('orders', { owner: 'admin_user_id' });
```

`owner` is a whole number field with the ID of an admin. A new row belongs to the admin who creates it. The list, search, totals, exports, forms, actions and deletes then reach only the admin's own rows and those of the users below. Administrators reach every row. Put the field in the form to let admins give a row to someone they reach. In your own pages, `await visit.source('orders')` gives the same rows.

`locked` is a function that gets a row and returns why nobody may change or delete it, or nothing.

## Change history

The page Change history shows the old and new values of what admins changed in the panel: rows, their files, links and rows of other tables, users, roles, permissions, the menu and the settings. Only administrators open it. They can put back one change, or everything that one request changed. When a value changed again later, the page shows it and asks first. A rollback is a change too, so it can be undone.

Passwords, tokens and other secrets are never stored, so a rollback can't put them back. A deleted user comes back with a random password. `sensitive: ['iban']` names more words that make a field secret, here and in the operation log.

Deleted uploads move to the folder `admin-trash` of the storage. When its files have a public address, they are really deleted, unless you pass a private storage as `trash`.

Not in the history: what your code changes without the panel's sources, and rows that the database deletes itself, such as with `ON DELETE CASCADE`. In an action, write through a source to keep the change: `(await admin.ready()).get('products').source.update(id, {...})`. For a table without a resource, call `admin.track('table')` and use `await admin.backend.source('table')`.

`history: false` of a resource leaves it out, and of `Admin` switches the history off. It is kept forever, unless you run the command `history --prune 365`, which deletes what is older than that many days, with its files in the trash.

## User manual

Under each page stands a box that explains it: what the page is for, which pages to fill in first, and its steps, which a button marks on the page itself. The panel's own pages have a manual in English and Bangla. Your resources get a general one when `manualProject` is `show`; write your own for a page like this:

```js
admin.manual('products', {
  english: 'The products of the shop.',
  bangla: 'দোকানের পণ্য।',
  needs: [{ page: 'categories', english: 'Every product belongs to a category.', bangla: 'প্রতিটি পণ্য একটি ক্যাটাগরিতে থাকে।' }],
  steps: [{ target: '[data-grid-create]', english: 'Press New to add a product.', bangla: 'পণ্য যোগ করতে New চাপুন।' }],
});
```

The page is its path, such as `products`. A resource also has `products/form` and `products/show`, and the first page is `dashboard`. A step's target is a CSS selector, which you may leave out. `docs` links to a longer manual, and `title` names it in the Panel settings.

## Templates

An admin chooses the look of the whole panel on the page Templates: Tailwind Light or Bootstrap Classic. Add your own with `admin.template('dark-blue', 'looks/dark-blue')`. Its folder has a `template.json`, and may have an `assets` folder and views with the names of the panel's own, such as `login.html`, which replace them:

```json
{
  "label": "Dark blue",
  "description": "Our colors.",
  "extends": "bootstrap-classic",
  "css": ["dark-blue.css"],
  "js": [],
  "swatches": { "sidebar": "#0b2545", "header": "#ffffff", "background": "#eef4ed", "primary": "#134074" }
}
```

Everything is optional. `css` and `js` are files of the folder `assets`, or URLs. `extends` starts from another template, which must be added first. The views use Nunjucks, and may change between versions until 1.0.

## Helpers

```js
const { Helpers } = require('@super-admin-org/super-admin');

const helpers = new Helpers({ routes: () => app, scaffold: 'admin', migrations: 'migrations' });

helpers.command('import-prices', 'Reads the prices of the supplier', async (run) => {
  run.write(`Reading ${run.args[0]}`);
});

admin.extend(helpers);
```

Tools for developers, in the menu item Helpers. Run `menu` or `install` after you add an extension, for its menu items and permissions.

**Whoever has the permission `ext.helpers` runs any SQL and any command, and so can do everything in the panel and its database.** Give it only to developers, and think twice before you install the helpers in production.

| Page | Shows |
|---|---|
| Database terminal | The result of an SQL statement, at most 1000 rows. `databases: { archive: knex }` adds Knex instances. What it changes isn't in the change history |
| Commands | The panel's commands and yours. They can't ask questions |
| Routes | The routes of the application: what `routes` returns |
| Scaffold | Writes resources, and migrations of new tables with them. Only with `scaffold`, the folder that the files go to |

`timeout` is the most seconds that a statement or a command may take, 60 by default. The panel stops waiting for a command of yours, but can't stop it, nor a statement on SQLite.

`routes` returns an Express application, a router of Koa, or a list of `{ method, path, name, handler }`. In NestJS on Express, return `app.getHttpAdapter().getInstance()`. In Fastify, collect the routes in a list with the hook `onRoute`. Express 5 doesn't keep the path of a router, so its routes show as `/…/path`.

### Generator

The page Scaffold and the command `make` write the resource of a table, as a start that you change:

```bash
npx super-admin make ./admin.js products --folder admin
```

`--preview` shows the code and writes nothing, and `--replace` replaces a file that exists. Load the folder once, before the application serves the panel:

```js
await admin.load('admin');
```

It takes `category_id` for a relation when there is a table `categories`, or one whose name ends in `_categories`: check these. With `migrations`, the page writes Knex migrations of new tables too. The scaffold writes code into the project, so set `scaffold` only on a developer's computer.

## Log viewer

```js
const { LogFile, LogViewer } = require('@super-admin-org/super-admin');

const log = new LogFile('logs');
log.info('Started');
log.error('The order failed', error);

admin.extend(new LogViewer('logs'));
```

The page Log viewer shows the files of a folder whose names end in `.log`, or in the ending of a rotation such as `.log.1`: their entries, by level or with a text, and a summary of the errors, with their cause and how to solve them. It reads the formats of pino, winston, JSON lines and Python's loggers. Files can be downloaded, emptied and deleted. Secrets such as `password=...` are hidden on the page, but not in a download.

`new LogFile(folder, { name: 'app', keep: 14 })` writes a file a day and keeps those of 14 days. It is a stream too, for `pino({}, log)` and winston's Stream transport. `new LogViewer('logs').suggest(pattern, { title, cause, steps, commands })` adds advice for errors of your own application.

## Scheduling

```js
const { Scheduling } = require('@super-admin-org/super-admin');

const scheduling = new Scheduling({ timezone: 'Asia/Dhaka' });

scheduling.task('Delete old carts', '0 3 * * *', async (run) => {
  run.write(`Deleted ${await deleteCarts()} carts.`);
});

admin.extend(scheduling);
```

The page Scheduling lists the tasks with their next and last runs, output and errors. The tasks run in a process of their own, or in the application after `scheduling.start()`:

```bash
npx super-admin schedule ./admin.js --work
```

Several processes may do this: each run is claimed in the database, so it happens once. A task doesn't start while it still runs. Runs that were due while no process worked are not made up for. When a process is killed during a run, the task starts again only after its `timeout`, an hour by default. `schedule` lists the tasks, and `schedule --run "Delete old carts"` runs one now. `allowRun: true` adds a button for that to the page.

## Config

```js
const { Config } = require('@super-admin-org/super-admin');

const config = new Config();
admin.extend(config);

await config.get('site.title', 'My site');
```

The page Config has settings of your application: a name, a text and a description. `config.get(name, fallback)` and `config.all()` read the database each time, so a change works at once. A value whose name looks like a secret, such as `mail.password`, shows only in the form and is stored as plain text. Give the permission `ext.config` with that in mind.

## Extensions of your own

An extension is an object with a method `register(admin)`, which `admin.extend` calls. In it, use what you use elsewhere, such as `admin.resource` and `admin.page`. `admin.guard(slug, { name, slug, paths })` gives such a page a permission. The properties `title` and `description` show on the page Extensions, where an admin imports the menu items and permissions that are missing.

## Develop

`npm test` runs every framework against SQLite. `SA_TEST_CLIENT` and `SA_TEST_URL` choose another database, whose tables the tests drop; run one file at a time there. `npm run sync-views` copies the templates and assets from the [Python edition](https://github.com/super-admin-org/super-admin-python), where they are edited.

MIT license. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for Font Awesome and SortableJS.
