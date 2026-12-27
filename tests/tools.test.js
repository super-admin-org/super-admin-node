const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const { Helpers, LogFile, LogViewer, Scheduling } = require('../dist');
const { Cron } = require('../dist/cron');
const { splitWords } = require('../dist/helpers');
const { SIZES, entries, readBack } = require('../dist/logs');
const { parseFields, plural } = require('../dist/make');
const { routesOf } = require('../dist/routes');
const { hiddenIn, Mask, MASK } = require('../dist/sensitive');

const folder = () => mkdtempSync(join(tmpdir(), 'sa-tools-'));

test('words of a command', () => {
  assert.deepEqual(splitWords("a 'b c' \"d 'e\" f\\g '' h'i'"), ['a', 'b c', "d 'e", 'f\\g', '', 'hi']);
});

test('the routes of Express', () => {
  const express = require('express');
  const [app, router] = [express(), express.Router()];
  router.get('/one', function one() {});
  app.use('/api', router);
  app.route('/two').get(() => {}).post(function two() {});
  app.all('/three', function three() {});
  const found = routesOf(app).map(({ methods, path, handler }) => [methods.join(), path, handler]);
  assert.deepEqual(found, [['GET', '/…/one', 'one'], ['GET,POST', '/two', 'two'], ['', '/three', 'three']]);
  assert.deepEqual(routesOf(express()), []);
  assert.deepEqual(routesOf({ stack: [{ methods: ['HEAD', 'GET'], path: '/k', name: 'k', stack: [function k() {}] }] }), [{ methods: ['GET'], path: '/k', name: 'k', handler: 'k' }]);
  assert.throws(() => routesOf({}), /routes of Helpers/);
});

test('plurals and fields', () => {
  assert.deepEqual(['post', 'category', 'box', 'day', 'bus'].map(plural), ['posts', 'categories', 'boxes', 'days', 'buses']);
  const [one, two] = parseFields('a: string?\nkind choice:x-y,z', false);
  assert.ok(one.nullable);
  assert.deepEqual(two.options, ['x-y', 'z']);
});

test('reading across blocks', async () => {
  const path = join(folder(), 'a.log');
  writeFileSync(path, Array.from({ length: 30 }, (_, n) => `2026-12-27 09:00:00 [ERROR] é number ${n}\n  more of ${n}\n`).join(''));
  const [found, { chunk }] = [[], SIZES];
  SIZES.chunk = 64;
  try {
    for (let before = -1; before;) {
      const part = await readBack(path, before, new Mask(), '', '', 7);
      found.push(...part.entries);
      before = part.next;
    }
  } finally {
    SIZES.chunk = chunk;
  }
  const wanted = Array.from({ length: 30 }, (_, n) => 29 - n);
  assert.deepEqual(found.map(({ message }) => message), wanted.map((n) => `é number ${n}`));
  assert.deepEqual(found.map(({ more }) => more), wanted.map((n) => `  more of ${n}`));
});

test('formats of logs', () => {
  const text = [
    'INFO:     127.0.0.1:5000 - "GET / HTTP/1.1" 200 OK', '[2026-12-27 09:00:00 +0000] [12] [WARNING] Worker slow',
    '2026-12-27T09:00:00.000Z error: from winston', 'TypeError: x is not a function', '    at run (/app/a.js:3:4)',
    '{"levelname": "ERROR", "message": "json", "exc_info": "Traceback"}',
  ];
  assert.deepEqual(entries(text, new Mask()).map(({ level, message }) => [level, message]), [
    ['info', '127.0.0.1:5000 - "GET / HTTP/1.1" 200 OK'], ['warning', 'Worker slow'], ['error', 'from winston'], ['error', 'json'],
  ]);
  const crash = ['Traceback (most recent call last):', '  File "a.py", line 1, in b', 'ValueError: bad'];
  assert.deepEqual(entries(crash, new Mask()).map(({ level, message }) => [level, message]), [['error', 'ValueError: bad']]);
  assert.equal(hiddenIn('postgresql://me:pw@host/db'), `postgresql://me:${MASK}@host/db`);
});

test('the solutions are complete', () => {
  const rules = JSON.parse(readFileSync(join(__dirname, '../resources/solutions.json'), 'utf8'));
  assert.ok(rules.length > 50 && rules.every((one) => one.title && one.cause && one.steps.length && new RegExp(one.match, 'is')));
});

test('log files are written by day', () => {
  const path = folder();
  for (let day = 1; day < 6; day++) {
    writeFileSync(join(path, `app-2020-01-0${day}.log`), 'old');
  }
  writeFileSync(join(path, 'other.log'), 'not ours');
  const log = new LogFile(path, { keep: 3 });
  log.error('It failed é', new TypeError('bad'));
  log.warn('Careful');
  log.write('{"level":30,"msg":"from pino"}\n');
  const names = readdirSync(path);
  const [today] = names.filter((name) => /^app-20(?!20)/.test(name));
  assert.deepEqual(names.sort(), [today, 'app-2020-01-05.log', 'app-2020-01-04.log', 'other.log'].sort());
  const found = entries(readFileSync(join(path, today), 'utf8').split('\n'), new Mask());
  assert.deepEqual(found.map(({ level, message }) => [level, message]), [['error', 'app: It failed é'], ['warning', 'app: Careful'], ['info', 'from pino']]);
  assert.match(found[0].more, /^TypeError: bad\n\s+at /);
});

test('schedules', () => {
  const at = new Date('2026-12-27T10:30:30Z');
  for (const [text, zone, wanted] of [
    ['* * * * *', 'UTC', '2026-12-27T10:31'], ['0 3 * * *', 'Asia/Dhaka', '2026-12-27T21:00'], ['*/15 9-17 * * mon-fri', 'UTC', '2026-12-28T09:00'],
    ['0 0 29 2 *', 'UTC', '2028-02-29T00:00'], ['0 0 1 * 1', 'UTC', '2026-12-28T00:00'], ['@monthly', 'UTC', '2027-01-01T00:00'],
    ['0 0 * * 7', 'UTC', '2027-01-03T00:00'],
  ]) {
    assert.equal(new Cron(text).next(at, zone).toISOString().slice(0, 16), wanted, text);
  }
  assert.equal(new Cron('0 0 30 2 *').next(at, 'UTC'), null);
  // The clock goes forward: 02:30 is missing on this day. It goes back: 01:30 comes twice, and runs once.
  const next = (text, from) => new Cron(text).next(new Date(from), 'America/New_York').toISOString().slice(0, 16);
  assert.equal(next('30 2 * * *', '2026-03-08T05:00Z'), '2026-03-09T06:30');
  assert.equal(next('30 1 * * *', '2026-11-01T04:00Z'), '2026-11-01T05:30');
  assert.equal(next('30 1 * * *', '2026-11-01T05:30Z'), '2026-11-02T06:30');
  assert.ok(new Cron('0 3 * * *').matches(new Date('2026-12-27T21:00Z'), 'Asia/Dhaka'));
  for (const wrong of ['* * * *', '60 * * * *', '5-1 * * * *', '*/0 * * * *', 'x * * * *', '@often']) {
    assert.throws(() => new Cron(wrong), /Super Admin/, wrong);
  }
});

test('schedules in words', () => {
  for (const [text, words] of [
    ['0 3 * * *', 'Every day at 03:00'], ['*/5 * * * *', 'Every 5 minutes'], ['0 9,17 * * 1-5', 'On weekdays at 09:00 and 17:00'],
    ['15 * * * *', 'Every hour at minute 15'], ['0 0 1 1 *', 'On day 1 of January at 00:00'], ['0 0 1-7 * 1', ''],
  ]) {
    assert.equal(new Cron(text).words(), words);
  }
});

test('extensions say what is wrong, and a schedule starts and stops', async () => {
  assert.throws(() => new Scheduling({ timezone: 'Moon/Base' }), /no time zone/);
  const scheduling = new Scheduling().task('A', '@daily', () => {});
  for (const [title, timeout] of [['a', 5], [' ', 5], ['B', 0]]) {
    assert.throws(() => scheduling.task(title, '@daily', () => {}, { timeout }), /Super Admin/);
  }
  assert.throws(() => scheduling.start(), /extend/);
  assert.throws(() => new Helpers().command('two words', '', () => {}), /command/);
  assert.deepEqual(await new LogViewer('no such folder').files(), []);
  scheduling.admin = { backend: { system: async () => ({}) } };
  scheduling.start();
  const { loop } = scheduling;
  scheduling.start();
  assert.equal(scheduling.loop, loop);
  scheduling.stop();
  await loop;
});

for (const type of ['commonjs', 'module']) {
  test(`the commands in a ${type} project`, () => {
    const path = folder();
    const dist = JSON.stringify(join(__dirname, '../dist/index.js').replaceAll('\\', '/'));
    const knex = JSON.stringify(require.resolve('knex').replaceAll('\\', '/'));
    writeFileSync(join(path, 'package.json'), JSON.stringify({ type }));
    writeFileSync(join(path, 'admin.cjs'), `
      const { Admin, KnexBackend, Scheduling } = require(${dist});
      const knex = require(${knex})({ client: 'better-sqlite3', connection: { filename: 'db.sqlite3' }, useNullAsDefault: true });
      const admin = new Admin(new KnexBackend(knex), { secret: 'x'.repeat(40) });
      admin.extend(new Scheduling().task('Say hi', '@daily', (run) => run.write('hi')));
      module.exports = { admin, knex };`);
    const node = (...args) => execFileSync(process.execPath, args, { cwd: path, encoding: 'utf8', env: { ...process.env, SUPER_ADMIN_PASSWORD: 'secret' } });
    const cli = (command, ...args) => node(join(__dirname, '../dist/cli.js'), command, 'admin.cjs', ...args);
    node('-e', "require('./admin.cjs').knex.schema.createTable('news', (t) => { t.increments('id'); t.string('title'); }).then(() => process.exit())");
    assert.match(cli('install'), /Added Scheduling to the menu/);
    assert.match(cli('schedule'), /Say hi/);
    assert.match(cli('schedule', '--run', 'say hi'), /hi\nFinished in/);
    assert.match(cli('make', 'news', '--folder', 'pages'), /Wrote pages\/news\.js/);
    assert.ok(readFileSync(join(path, 'pages/news.js'), 'utf8').includes(type === 'module' ? 'export default (admin)' : 'module.exports = (admin)'));
    mkdirSync(join(path, 'none'));
    const shown = node('-e', "const { admin } = require('./admin.cjs'); admin.load('pages').then(() => admin.ready()).then((all) => { console.log([...all.keys()]); process.exit(); })");
    assert.match(shown, /news/);
    assert.throws(() => cli('make', 'nothing', '--folder', 'pages'), /There is no table nothing/);
  });
}
