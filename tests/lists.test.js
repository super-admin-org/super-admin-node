const assert = require('node:assert/strict');
const { test } = require('node:test');
const { inflateRawSync } = require('node:zlib');

const { Admin, KnexBackend } = require('../dist');
const { writeExport } = require('../dist/export');
const { paramOf } = require('../dist/lists');
const lists = require('./lists');

async function database() {
  const knex = require('knex')({ client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
  await knex.schema.createTable('shop_categories', (t) => { t.increments('id'); t.string('name'); });
  await knex.schema.createTable('shop_tags', (t) => { t.increments('id'); t.string('name'); });
  await lists.tables(knex);
  return knex;
}

/** The files of a zip archive, read by its directory. */
function unzip(data) {
  const end = data.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  const files = {};
  let at = data.readUInt32LE(end + 16);
  for (let left = data.readUInt16LE(end + 10); left > 0; left--) {
    const [size, length, offset] = [data.readUInt32LE(at + 20), data.readUInt16LE(at + 28), data.readUInt32LE(at + 42)];
    const name = data.toString('utf8', at + 46, at + 46 + length);
    const start = offset + 30 + length;
    files[name] = inflateRawSync(data.subarray(start, start + size)).toString();
    at += 46 + length;
  }
  return files;
}

test('a workbook', () => {
  const files = unzip(writeExport('xlsx', 'A/B: [x] & a title that is much too long', [['Name', 'N'], ['<b>\x01', '12.5'], ['=1+1', '007'], ['', '-3']]));
  assert.ok(files['xl/workbook.xml'].includes('name="A B   x  &amp; a title that is much'));
  const sheet = files['xl/worksheets/sheet1.xml'];
  for (const part of ['&lt;b&gt;</t>', '<c r="B2"><v>12.5</v></c>', '<c r="B4"><v>-3</v></c>', '>=1+1</t>', '>007</t>', 'r="A1" s="1"']) {
    assert.ok(sheet.includes(part), part);
  }
  assert.ok(!sheet.includes('r="A4"'));
});

test('a CSV file runs no formula', () => {
  const text = writeExport('csv', '', [['=1', '+a', '-5', '+4.2', '@x', 'a,b', 'c"d', '\tx']]).toString();
  assert.equal(text, '\ufeff\'=1,\'+a,-5,+4.2,\'@x,"a,b","c""d",\'\tx\r\n');
});

test('wrong options of a list are refused', async () => {
  const knex = await database();
  const start = (options) => new Admin(new KnexBackend(knex), { secret: 'x'.repeat(32) }).resource('shop_tasks', {
    relations: { category_id: { table: 'shop_categories' } },
    many: { tags: { table: 'shop_tags', through: 'shop_task_tags', from: 'task_id', to: 'tag_id' } },
    ...options,
  }).ready();
  const run = () => {};
  for (const options of [
    { list: [{ name: 'id', edit: true }] }, { list: [{ name: 'hours', edit: 'switch' }] }, { list: [{ name: 'title', edit: 'order' }] },
    { list: [{ name: 'title', edit: true }], readOnly: true }, { list: [{ name: 'title', total: true }] },
    { list: [{ name: 'x', edit: ['title'] }] }, { list: [{ name: 'title', edit: true }], form: ['points'] },
    { order: 'title' }, { order: 'unknown' }, { order: 'position', readOnly: true },
    { filters: ['unknown'] }, { filters: ['tags'] }, { filters: [{ name: 'title', kind: 'min' }] }, { filters: [{ name: 'title', kind: 'in' }] },
    { filters: [{ name: 'title', kind: 'unknown' }] }, { filters: [{ name: 'title', look: 'links' }] }, { filters: ['points', 'points'] },
    { filters: [{ name: 'points', kind: 'month' }] }, { filters: [{ name: 'done', kind: 'compare' }] },
    { scopes: [{ label: 'Bad', where: [['unknown', 1]] }] }, { scopes: [{ label: 'Bad', where: [['title', '~', 1]] }] },
    { scopes: [{ label: 'One', where: [] }, { label: 'one', where: [] }] },
    { quickCreate: ['points'] }, { quickCreate: ['unknown'] },
    { actions: [{ key: 'a', label: 'A', run }, { key: 'a', label: 'B', run }] }, { actions: [{ key: 'Two Words', label: 'A', run }] },
    { actions: [{ key: 'a', label: 'A', kind: 'other', run }] },
  ]) {
    await assert.rejects(start(options), /^Error: Super Admin: /, JSON.stringify(options));
  }
  assert.ok(await start({}));
  assert.deepEqual([paramOf({ name: 'page' }), paramOf({ name: 'title', key: 'q' })], ['page_', 'q_']);
  await knex.destroy();
});

test('conditions of a source', async () => {
  const knex = await database();
  const source = await new KnexBackend(knex).source('shop_tasks', {});
  for (const [title, hours] of [['100%', null], ['a_b', 1], ['ab', 2]]) {
    await source.create({ title, hours });
  }
  const found = async (...filters) => (await source.list({ filters, sort: 'id' })).rows.map((row) => row.title).join(' ');
  assert.equal(await found(['title', 'contains', '%']), '100%');
  assert.equal(await found(['title', 'contains', '_']), 'a_b');
  assert.equal(await found(['hours', '!=', 1]), '100% ab');
  assert.equal(await found(['hours', 'not in', [1]]), '100% ab');
  assert.equal(await found(['hours', null]), '100%');
  assert.equal(await found(['hours', '!=', null]), 'a_b ab');
  assert.equal(await found(['title', ['ab', 'a_b']]), 'a_b ab');
  assert.equal(await found(['title', []]), '');
  assert.equal(await source.sum('hours', { filters: [['title', 'x']] }), null);
  assert.equal(Number(await source.sum('hours', {})), 3);
  await knex.destroy();
});
