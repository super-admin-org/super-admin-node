const assert = require('node:assert/strict');
const { test } = require('node:test');

const { Admin, KnexBackend, html, widgets: w } = require('../dist');
const pages = require('./pages');

const count = (text, part) => String(text).split(part).length - 1;

test('the widgets', () => {
  const tabs = String(w.tabs([{ title: 'One', content: '1' }, { title: 'Two', content: ['2', '3'], active: true }, { title: 'Away', url: '/x?a=1&b=2' }]));
  assert.deepEqual([...tabs.matchAll(/aria-selected="(\w+)"/g)].map((m) => m[1]), ['false', 'true']);
  assert.ok(tabs.includes('href="/x?a=1&amp;b=2"'));
  const ids = [...tabs.matchAll(/aria-controls="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every((id) => tabs.includes(`id="${id}"`)));
  assert.match(String(w.box({ title: 'Folds', content: 'x', footer: 'end', collapsed: true })), /<details class="[^"]*">/);
  assert.equal(count(w.box({ content: 'x', collapsible: true }), '<details'), 0);
  assert.match(String(w.alert({ text: '<a>', style: 'danger', dismissible: true })), /glass-alert-danger[^]*&lt;a&gt;[^]*Dismiss/);
  assert.match(String(w.callout({ text: 'a', style: 'warning' })), /callout-warning/);
  const pictures = w.carousel({ slides: [{ image: '/a.png', caption: 'A' }, { image: '/b.png' }], title: 'Shots', height: 120 });
  assert.deepEqual([count(pictures, '<figure'), count(pictures, ' hidden'), count(pictures, 'height: 120px')], [2, 1, 2]);
  assert.match(String(w.carousel({ slides: [] })), /No pictures yet\./);
  assert.equal(count(w.collapse([{ title: 'A', content: '1', active: true }, { title: 'B' }]), '<details'), 2);
  assert.match(String(w.table({ headers: ['a', 'b', 'c'], rows: [] })), /colspan="3"/);
  assert.match(String(w.table({ rows: [], empty: 'None here.' })), /None here\./);
  assert.equal(String(w.row()), '');
  assert.equal(count(w.stack('a', null), '<div'), 2);
  assert.match(String(w.box({ content: html('<u>x</u>') })), /<u>x<\/u>/);
  for (const wrong of [() => w.alert({ style: 'pink' }), () => w.infoBox({ title: 'a', value: 1, color: 'pink' }), () => w.span(13, 'a')]) {
    assert.throws(wrong, /Super Admin/);
  }
});

test('a wrong tree is refused', async (t) => {
  const knex = require('knex')({ client: 'better-sqlite3', connection: ':memory:', useNullAsDefault: true });
  t.after(() => knex.destroy());
  await pages.tables(knex);
  const start = (options) => new Admin(new KnexBackend(knex), { secret: 'x'.repeat(32) }).resource('shop_shelves', { kinds: { lit: 'boolean' }, tree: {}, ...options }).ready();
  for (const options of [
    {}, { order: 'position', tree: { parent: 'nothing' } }, { order: 'position', tree: { title: 'nothing' } },
    { order: 'position', tree: { switch: 'name' } }, { order: 'position', tree: { parent: 'lit' } },
    { order: 'position', form: ['name', { name: 'parent_id', kind: 'radio' }] },
  ]) {
    await assert.rejects(start(options), /the tree of/);
  }
  assert.ok((await start({ order: 'position', readOnly: true })).get('shop_shelves').tree);
});
