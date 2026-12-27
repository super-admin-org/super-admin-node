// The extensions in every framework: helpers, scaffold, log viewer and scheduling.
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { Admin, Helpers, LogViewer, Scheduling, createUser, updateMenu } = require('../dist');
const { LIMITS } = require('../dist/helpers');
const { collect } = require('../dist/manuals');
const { MASK } = require('../dist/sensitive');

const LOGS = mkdtempSync(join(tmpdir(), 'sa-logs-'));
const CODE = mkdtempSync(join(tmpdir(), 'sa-code-'));
const PASSWORD = 'correct horse';

function add(admin) {
  const helpers = new Helpers({
    scaffold: join(CODE, 'admin'), migrations: join(CODE, 'migrations'), timeout: 20,
    routes: () => [{ method: ['GET', 'HEAD'], url: '/a' }, { method: 'POST', path: '/b', name: 'make', handler: function store() {} }],
  });
  helpers.command('greet', 'says hello', (run) => {
    run.write(`Hello ${run.args.join(' ')}`);
    return 'Bye';
  });
  helpers.command('break', 'always fails', async (run) => {
    run.write('Before');
    throw new RangeError('It broke');
  });
  helpers.command('wait', 'takes long', () => new Promise((done) => setTimeout(done, 1500).unref()));
  const logs = new LogViewer(LOGS).suggest('the kettle is dry', { title: 'Dry kettle', cause: 'Nobody filled the kettle.', steps: ['Fill it.'], commands: ['fill --kettle'] });
  const scheduling = new Scheduling({ timezone: 'Asia/Dhaka', allowRun: true });
  scheduling.task('Count the posts', '0 3 * * *', (run) => {
    run.write('Counting <b>posts</b>');
    return 3;
  });
  scheduling.task('Fail at noon', '0 12 * * 1-5', async () => {
    throw new Error('No noon today');
  });
  admin.extend(helpers, logs, scheduling);
  admin.helpers = helpers;
}

const LOG = `2026-12-27 09:00:00,123 [INFO] shop: Started
2026-12-27 09:00:01,000 [ERROR] shop: Order 17 failed
TypeError: bad card
    at pay (/app/node_modules/lib/x.js:3:9)
    at order (/app/shop/orders.js:12:5)
2026-12-27 09:00:02,000 [ERROR] shop: Order 18 failed
TypeError: bad card
    at pay (/app/node_modules/lib/x.js:3:9)
    at order (/app/shop/orders.js:12:5)
{"level":40,"time":1798362003000,"msg":"the kettle is dry","token":"abc123","user":{"name":"ann"}}
2026-12-27 09:00:04 INFO password=hunter2 for <b>ann</b>
`;
const writeLog = (name = 'app.log', text = LOG) => writeFileSync(join(LOGS, name), text);

function tests(it) {
  const tool = (title, run) => it(`tools: ${title}`, async (b) => {
    for (const folder of [LOGS, CODE]) {
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder);
    }
    await b.login();
    await run(b);
  });
  const limited = async (b, ...slugs) => {
    const { backend } = b.admin;
    const permissions = await backend.system('permissions');
    const ids = await Promise.all(['dashboard', ...slugs].map(async (slug) => (await permissions.find('slug', slug)).id));
    await (await backend.system('users')).update(await createUser(b.admin, 'ann', PASSWORD), { permissions: ids });
    await b.post('/auth/logout');
    await b.login('ann');
  };

  tool('they are in the menu with their permissions', async (b) => {
    const menu = await b.admin.backend.system('menu');
    const group = (await menu.find('title', 'Helpers')).id;
    for (const [uri, permission, parent] of [['helpers/database', 'ext.helpers', group], ['logs', 'ext.log-viewer', 0], ['scheduling', 'ext.scheduling', 0]]) {
      const row = await menu.find('uri', uri);
      assert.deepEqual([row.permission, row.parent_id], [permission, parent]);
    }
    assert.deepEqual(await updateMenu(b.admin), []);
    await limited(b, 'ext.log-viewer');
    const { words } = await b.get('/');
    assert.ok(words.includes('Log viewer') && !words.includes('Database terminal') && !words.includes('Scheduling'));
    assert.equal((await b.get('/logs')).status, 200);
    assert.equal((await b.get('/helpers/database')).status, 403);
    assert.equal((await b.post('/helpers/commands', { command: 'greet' })).status, 403);
    assert.equal((await b.post('/scheduling/run', { task: 'x' })).status, 403);
  });

  tool('a tool without a page is not found', async (b) => {
    for (const path of ['/helpers', '/helpers/database/more', '/logs/no.log', '/scheduling/run', '/logs/..%2f..%2fetc%2fpasswd']) {
      assert.equal((await b.get(path)).status, 404, path);
    }
    assert.throws(() => b.admin.extend(new Scheduling()), /taken/);
    assert.notEqual(b.admin.scheduling.tasks.size, 0);
    assert.ok((await b.get('/helpers/database')).words.includes('Run SQL on a database'));
    assert.ok((await collect(b.admin)).has('helpers/scaffold'));
  });

  const query = (b, sql, connection = 'default') => b.post('/helpers/database', { connection, sql });

  tool('the terminal shows and changes rows', async (b) => {
    let page = await query(b, "select 1 as one, null as nil, '<b>%s ?</b>' as words;");
    assert.ok(page.words.includes('one nil words 1 NULL <b>%s ?</b> 1 row ('), page.words);
    assert.ok(!page.text.includes('<b>%s'));
    assert.ok((await query(b, 'select username from admin_users where 1 = 2')).words.includes('No rows'));
    page = await query(b, 'select username, id from admin_users \\G');
    assert.ok(page.words.includes('1. row') && page.words.includes('username: admin'));
    page = await query(b, "update admin_users set name = 'Ada' where username = 'admin' and password <> 'hunter2'");
    assert.ok(page.words.includes('Done, 1 row changed'), page.words);
    assert.equal((await (await b.admin.backend.system('users')).find('username', 'admin')).name, 'Ada');
    await query(b, "update admin_users set name = 'x' where password = 'hunter2'");
    const { rows } = await (await b.admin.backend.system('operation_log')).list({ sort: 'id', descending: true });
    assert.ok(!rows[0].input.includes('hunter2') && rows[0].input.includes(MASK));
  });

  tool('the terminal shows what is wrong, and its limits', async (b) => {
    assert.ok((await query(b, ' ')).words.includes('Type a statement'));
    assert.ok((await query(b, 'select 1', 'constructor')).words.includes('Choose a connection'));
    const page = await query(b, 'select * from no_such_table');
    assert.ok(page.status === 200 && page.text.split('data-sql-result')[1].includes('no_such_table'));
    LIMITS.rows = 3;
    try {
      const { words } = await query(b, [0, 1, 2, 3, 4].map((n) => `select ${n} as n`).join(' union all '));
      assert.ok(words.includes('3 rows (') && words.includes('the page shows the first 3'), words);
    } finally {
      LIMITS.rows = 1000;
    }
    const slow = {
      pg: 'select pg_sleep(5)',
      mysql2: 'select count(*) from information_schema.columns a, information_schema.columns b, information_schema.columns c',
    }[process.env.SA_TEST_CLIENT];
    if (slow) {
      b.admin.helpers.timeout = 0.3;
      const begun = Date.now();
      assert.ok((await query(b, slow)).text.split('data-sql-result')[1].includes('role="alert"'));
      assert.ok(Date.now() - begun < 4000);
    }
    assert.ok((await query(b, 'select 1')).words.includes('1 row ('));
  });

  tool('commands run', async (b) => {
    const run = async (command) => {
      const page = await b.post('/helpers/commands', { command });
      assert.equal(page.status, 200);
      return page.words.split('in a terminal.')[1].split('All commands')[0];
    };
    let words = await run("greet 'big world' <b>");
    assert.ok(words.includes('Done') && words.includes('Hello big world <b> Bye'), words);
    words = await run('break');
    assert.ok(words.includes('Failed, exit code 1') && words.includes('Before') && words.includes('RangeError: It broke'), words);
    for (const [command, said] of [
      ['nothing', 'There is no command nothing'], [' ', 'Type a command'], ["greet 'a", "A quote isn't closed"], ['menu', 'Every page is in the menu.'],
      ['history --prune 3', '--force'], ['history --prune 3 --force', 'Deleted 0 history entries.'], ['schedule', 'Count the posts'],
      ['menu --help', 'menu: add a menu item'], ['menu --what', "Unknown option '--what'"], ['menu more', 'doesn\'t take "more"'],
      ['install', 'There is no command install here'], ['schedule --work', "This command doesn't end"],
    ]) {
      words = await run(command);
      assert.ok(words.includes(said), `${command}: ${words}`);
    }
    b.admin.helpers.timeout = 0.1;
    assert.ok((await run('wait')).includes('still runs after 0.1 seconds'));
    assert.ok((await b.get('/helpers/commands?command=greet')).text.includes('value="greet"'));
  });

  tool('routes are listed', async (b) => {
    assert.ok((await b.get('/helpers/routes')).words.includes('GET /a POST /b make store'));
    assert.ok((await b.get('/helpers/routes?path=nothing-like-this')).words.includes('No routes match'));
    const page = await b.get('/helpers/routes?method=GET&sort=-path');
    assert.ok(page.text.includes('sort=path') && !page.text.includes('POST</span>'));
  });

  tool('the scaffold writes a resource', async (b) => {
    const page = await b.get('/helpers/scaffold');
    assert.ok(page.text.includes('<option>shop_comments</option>') && !page.text.includes('<option>shop_posts</option>') && !page.text.includes('<option>admin_'));
    const send = (data) => b.post('/helpers/scaffold', { what: 'model', model: 'shop_comments', ...data });
    let answer = await send({ do: 'preview' });
    assert.ok(answer.words.includes('nothing is written yet') && answer.words.includes("admin.resource('shop_comments'"));
    assert.deepEqual(readdirSync(CODE), []);
    answer = await send({ do: 'write' });
    assert.ok(answer.words.includes('Next steps') && answer.words.includes('await admin.load('));
    answer = await send({ do: 'write' });
    assert.ok(answer.status === 422 && answer.words.includes('exists already'));
    assert.equal((await send({ do: 'write', replace: '1' })).status, 200);
    assert.equal((await send({ do: 'write', model: '../x' })).status, 422);
    const other = new Admin(b.admin.backend, { secret: 'x'.repeat(40) });
    await other.load(join(CODE, 'admin'));
    const made = (await other.ready()).get('shop-comments');
    assert.equal(made.source.fields.post_id.kind, 'relation');
  });

  tool('the scaffold makes a table', async (b) => {
    const fields = 'title string unique\nbody text?\nprice decimal?\nstatus choice:draft,live\ncategory_id relation:shop_categories\nsize integer index\n'
      + 'on_sale boolean\nsold_at datetime?\nemail email?\nextra json?\nphoto image?';
    const page = await b.post('/helpers/scaffold', { what: 'new', name: 'blog_posts', fields, stamps: '1', do: 'write' });
    assert.ok(page.status === 200 && page.words.includes("inTable('shop_categories')") && page.words.includes("slug: 'blog-posts'"), page.words);
    for (const [name, text, error] of [
      ['BlogPosts', 'title string', 'name of a table'], ['shop_posts', 'title string', 'already'], ['news', '', 'at least one field'],
      ['news', 'title strin', 'has the type strin'], ['news', 'Title string', "can't be the name"], ['news', 'a string\na text', 'taken'],
      ['news', 'x_id relation:nope', 'no table nope'], ['news', 'state choice', 'needs its choices'], ['news', 'a" string', "isn't a field"],
      ['news', 'size integer:4', 'Only choice and relation'],
    ]) {
      const answer = await b.post('/helpers/scaffold', { what: 'new', name, fields: text, do: 'write' });
      assert.ok(answer.status === 422 && answer.words.includes(error), `${name} ${text}`);
    }
    const files = readdirSync(join(CODE, 'migrations'));
    assert.equal(files.length, 1);
    const { up, down } = require(join(CODE, 'migrations', files[0]));
    await b.knex.schema.dropTableIfExists('blog_posts');
    await up(b.knex);
    try {
      const { LocalStorage } = require('../dist');
      const other = new Admin(b.admin.backend, { secret: 'x'.repeat(40), storage: new LocalStorage(CODE) });
      await other.load(join(CODE, 'admin'));
      const { source, form } = (await other.ready()).get('blog-posts');
      const category = await (await b.source('categories')).create({ name: 'News' });
      const row = await source.get(await source.create({ title: 'A', status: 'live', category_id: category, size: 2, on_sale: true, extra: { a: 1 } }));
      assert.deepEqual([row.title, row.status, row.on_sale, row.extra, Boolean(row.created_at)], ['A', 'live', true, { a: 1 }, true]);
      assert.deepEqual(form.uploads.length, 1);
    } finally {
      await down(b.knex);
    }
  });

  tool('the log viewer shows entries and a summary', async (b) => {
    assert.ok((await b.get('/logs')).words.includes('No log files yet'));
    writeLog();
    writeLog('notes.txt');
    const page = await b.get('/logs');
    for (const hidden of ['notes.txt', 'hunter2', 'abc123', '<b>ann']) {
      assert.ok(!page.text.includes(hidden), hidden);
    }
    for (const shown of ['all 5', 'error 2', 'warning 1', '3 errors and warnings in 2 different issues', '/app/shop/orders.js:12', 'Dry kettle', 'fill --kettle', 'TypeError: bad card']) {
      assert.ok(page.words.includes(shown), shown);
    }
    const count = async (path) => (await b.get(path)).text.split('data-log-entry').length - 1;
    assert.deepEqual([await count('/logs/app.log?level=warning'), await count('/logs/app.log?q=order+18'), await count('/logs/app.log?q=zzz')], [1, 1, 0]);
    assert.equal((await b.get('/logs/app.log?before=x')).status, 404);
  });

  tool('older entries have pages', async (b) => {
    writeLog('app.log', Array.from({ length: 120 }, (_, n) => `2026-12-27 09:00:00 [INFO] a: entry ${n} é\n`).join(''));
    const seen = [];
    for (let path = '/logs/app.log'; path;) {
      const { text } = await b.get(path);
      seen.push(...[...text.split('id="entries"')[1].matchAll(/entry (\d+) é<\/span>/g)].map((found) => Number(found[1])));
      path = /href="\/admin(\/logs\/app\.log\?before=\d+)"/.exec(text)?.[1];
    }
    assert.deepEqual(seen, Array.from({ length: 120 }, (_, n) => 119 - n));
  });

  tool('logs are downloaded, emptied and deleted', async (b) => {
    writeLog();
    writeLog('app-2020-01-01.log');
    const page = await b.get('/logs/app.log/download');
    assert.equal(page.text, LOG);
    assert.ok(page.headers.get('content-disposition').includes('app.log'));
    assert.ok((await b.get('/logs/app.log')).text.includes('Empty this file?') && (await b.get('/logs/app-2020-01-01.log')).text.includes('Delete this file?'));
    assert.equal((await b.post('/logs/app.log', {}, 'DELETE')).status, 303);
    assert.equal((await b.post('/logs/app-2020-01-01.log', {}, 'DELETE')).status, 303);
    assert.deepEqual(readdirSync(LOGS).map((name) => [name, statSync(join(LOGS, name)).size]), [['app.log', 0]]);
    assert.ok(!existsSync(join(LOGS, 'app-2020-01-01.log')) && readFileSync(join(LOGS, 'app.log'), 'utf8') === '');
  });

  tool('the scheduling page runs a task', async (b) => {
    const { scheduling } = b.admin;
    const errors = console.error;
    console.error = () => {};
    try {
      let page = await b.get('/scheduling');
      for (const part of ['Every day at 03:00', 'Not yet', 'Times are in Asia/Dhaka']) {
        assert.ok(page.words.includes(part), part);
      }
      const [count, fail] = scheduling.tasks.keys();
      assert.equal((await b.post('/scheduling/run', { task: count })).status, 303);
      await scheduling.wait();
      page = await b.get('/scheduling');
      for (const part of ['Started Count the posts', 'OK', 'by admin', 'Counting <b>posts</b> 3']) {
        assert.ok(page.words.includes(part), part);
      }
      assert.ok(!page.text.includes('<b>posts'));
      await b.post('/scheduling/run', { task: fail });
      await scheduling.wait();
      page = await b.get('/scheduling');
      assert.ok(page.words.includes('Failed') && page.words.includes('Error: No noon today'));
      assert.equal((await b.post('/scheduling/run', { task: 'none' })).status, 404);
      await limited(b, 'ext.scheduling');
      assert.equal((await b.get('/scheduling')).status, 200);
    } finally {
      console.error = errors;
    }
  });

  tool('a due run is claimed once', async (b) => {
    const { scheduling } = b.admin;
    const [key] = scheduling.tasks.keys();
    const value = async () => (await (await b.admin.backend.system('settings')).find('key', `scheduling.${key}`))?.value;
    const tick = async (time) => {
      await scheduling.tick(new Date(time));
      await scheduling.wait();
    };
    await tick('2026-12-27T20:59:00Z');
    assert.equal(await value(), undefined);
    await tick('2026-12-27T21:00:00Z'); // 03:00 in Dhaka.
    const first = await value();
    await tick('2026-12-27T21:00:00Z'); // As another server does.
    assert.equal(await value(), first);
    const { output, by, due } = JSON.parse(first);
    assert.deepEqual([output, by, due], ['Counting <b>posts</b>\n3', null, '2026-12-27T21:00:00Z']);
    await tick('2026-12-28T21:00:00Z');
    assert.notEqual(await value(), first);
  });

  tool('a running task does not start again', async (b) => {
    const { scheduling } = b.admin;
    const [task] = scheduling.tasks.values();
    const settings = await b.admin.backend.system('settings');
    const note = await scheduling.claim(task, 'ann');
    assert.ok(note && (await scheduling.claim(task, 'bob')) === null);
    await assert.rejects(scheduling.run('count the posts'), /running already/);
    assert.ok((await b.get('/scheduling')).words.includes('Running'));
    const row = await settings.find('key', `scheduling.${task.key}`);
    await settings.swap(row.id, 'value', row.value, JSON.stringify({ ...JSON.parse(note), started: '2020-01-01T00:00:00Z' }));
    assert.ok((await b.get('/scheduling')).words.includes('Not finished')); // Its process has died.
    assert.equal((await scheduling.run('count the posts')).failed, false);
  });
}

module.exports = { add, tests };
