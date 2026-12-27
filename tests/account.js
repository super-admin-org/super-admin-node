// Two-factor login, Panel settings, the user manual and templates, tested in every framework.
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');

const { createUser, resetPassword, resetTwoFactor } = require('../dist');
const { codeAt, currentStep } = require('../dist/twofactor');

const [CHALLENGE, OWN, PANEL] = ['/auth/two-factor/challenge', '/auth/two-factor', '/auth/panel'];
const HOME = '/admin';

/** Writes a template to a new folder: `files` are texts by path. */
exports.writeLook = (about, files = {}) => {
  const folder = mkdtempSync(join(tmpdir(), 'sa-look-'));
  for (const [path, text] of Object.entries({ 'template.json': JSON.stringify(about), ...files })) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
};

const users = (b) => b.admin.backend.system('users');
const settings = (b) => b.admin.backend.system('settings');
const log = (b) => b.admin.backend.system('operation_log');
const account = async (b, username = 'admin') => (await users(b)).find('username', username);
const secretOf = async (b, username) => b.admin.signer.decrypt((await account(b, username)).two_factor_secret);
/** A code that works now. Each works once, so ask for the next ones with `ahead` or forget the last one. */
const code = async (b, ahead = 0, username = 'admin') => codeAt(await secretOf(b, username), currentStep() + ahead);
const target = (page) => page.headers.get('location');
const codesIn = (page) => [...page.text.matchAll(/>([a-z2-7]{5}-[a-z2-7]{5})<\/code>/g)].map((m) => m[1]);

/** Turns two-factor login on and returns the recovery codes. */
async function turnOn(b) {
  await b.get(OWN);
  assert.equal((await b.post(OWN)).status, 303);
  let page = await b.get(OWN);
  assert.ok(page.text.includes('<svg') && page.text.includes('Setup not finished'));
  page = await b.post(OWN, { code: await code(b) }, 'PUT');
  assert.ok(page.status === 200 && page.text.includes('Two-factor login is on.'), page.words);
  await (await users(b)).update((await account(b)).id, { two_factor_step: null });
  return codesIn(page);
}

const another = (b) => new b.constructor(b.send, b.admin, b.knex);

async function choose(b, values = {}) {
  await b.get(PANEL);
  const page = await b.post(PANEL, values, 'PUT');
  assert.equal(page.status, 303, page.words);
}

async function signedOut(b) {
  await b.get('/');
  await b.post('/auth/logout');
}

exports.tests = (it, PASSWORD) => {
  // Two-factor login

  it('a login asks for the code', async (b) => {
    await b.login();
    const codes = await turnOn(b);
    assert.equal(new Set(codes).size, 8);
    const row = await account(b);
    assert.ok(!JSON.stringify(row).includes(await secretOf(b)) && !row.two_factor_recovery_codes.includes(codes[0]));
    assert.equal((await b.get('/')).status, 200, 'this session stays');
    assert.ok(!(await b.get(OWN)).text.includes(codes[0]), 'they are shown once');

    await signedOut(b);
    assert.equal(target(await b.login()), HOME + CHALLENGE);
    assert.equal(target(await b.get('/')), HOME + '/auth/login', 'not signed in yet');
    assert.equal(target(await b.get(OWN)), HOME + '/auth/login');
    assert.match((await b.get(CHALLENGE)).words, /code for admin/);
    const page = await b.post(CHALLENGE, { code: '000000' });
    assert.ok(page.status === 422 && page.text.includes('The code is not valid.'));
    assert.equal(target(await b.post(CHALLENGE, { code: await code(b) })), HOME);
    assert.equal((await b.get('/')).status, 200);
    assert.equal((await b.get(CHALLENGE)).status, 303);
  });

  it('each code works once', async (b) => {
    await b.login();
    await turnOn(b);
    const used = await code(b);
    for (const [sent, status] of [[used, 303], [used, 422]]) {
      await signedOut(b);
      await b.login();
      await b.get(CHALLENGE);
      assert.equal((await b.post(CHALLENGE, { code: sent })).status, status);
    }
    assert.equal((await b.post(CHALLENGE, { code: await code(b, 1) })).status, 303);
  });

  it('a recovery code works once', async (b) => {
    await b.login();
    const codes = await turnOn(b);
    let page;
    for (const expected of [303, 422]) {
      await signedOut(b);
      await b.login();
      await b.get(CHALLENGE);
      page = await b.post(CHALLENGE, { recovery_code: ` ${codes[3].toUpperCase()} ` });
      assert.equal(page.status, expected);
      if (expected === 303) {
        assert.ok((await b.get('/')).text.includes('You signed in with a recovery code. 7 left'));
      }
    }
    assert.ok(page.text.includes('The recovery code is not valid.') && page.text.includes(' open>'));
  });

  it('wrong codes end the login', async (b) => {
    await b.login();
    await turnOn(b);
    await signedOut(b);
    await b.login();
    await b.get(CHALLENGE);
    for (let i = 0; i < 5; i++) {
      assert.equal((await b.post(CHALLENGE, { code: '000000' })).status, 422);
    }
    assert.equal(target(await b.post(CHALLENGE, { code: await code(b) })), HOME + '/auth/login');
    assert.ok((await b.get('/auth/login')).text.includes('Too many wrong codes. Try again in 15 minutes.'));
    assert.equal(target(await b.get(CHALLENGE)), HOME + '/auth/login');
  });

  it('a waiting login ends', async (b, t) => {
    await b.login();
    await turnOn(b);
    await signedOut(b);
    await b.login();
    await b.get(CHALLENGE);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 301_000 });
    assert.equal((await b.post(CHALLENGE, { code: await code(b) })).status, 303);
    assert.ok((await b.get('/auth/login')).text.includes('Your login expired. Sign in again.'));
    await b.login();
    await b.get(CHALLENGE);
    await resetPassword(b.admin, 'admin', 'another one');
    assert.equal(target(await b.post(CHALLENGE, { code: await code(b) })), HOME + '/auth/login');
  });

  it('turning it off and new codes need the password', async (b) => {
    await b.login();
    const old = await turnOn(b);
    await b.get(OWN);
    let page = await b.post(OWN + '/recovery-codes', { password: 'wrong' });
    assert.ok(page.status === 422 && page.text.includes('The password is incorrect.'));
    page = await b.post(OWN + '/recovery-codes', { password: PASSWORD });
    const made = codesIn(page);
    assert.ok(made.length === 8 && !made.some((one) => old.includes(one)) && page.text.includes('The old ones no longer work.'));
    assert.equal((await b.post(OWN, { password: 'wrong' }, 'DELETE')).status, 422);
    assert.ok((await account(b)).two_factor_secret);
    assert.equal((await b.post(OWN)).status, 303, 'starting again would drop the secret without a password');
    assert.ok((await account(b)).two_factor_confirmed_at);
    assert.equal((await b.post(OWN, { password: PASSWORD }, 'DELETE')).status, 303);
    assert.ok((await b.get(OWN)).text.includes('Two-factor login is off.'));
    assert.equal((await account(b)).two_factor_secret, null);
    await signedOut(b);
    assert.equal(target(await b.login()), HOME);
  });

  it('the password can be tried five times', async (b) => {
    await b.login();
    await turnOn(b);
    await b.get(OWN);
    for (let i = 0; i < 5; i++) {
      await b.post(OWN, { password: 'wrong' }, 'DELETE');
    }
    const page = await b.post(OWN, { password: PASSWORD }, 'DELETE');
    assert.ok(page.status === 422 && page.text.includes('Too many attempts.'));
  });

  it('a setup can be canceled', async (b) => {
    await b.login();
    await b.get(OWN);
    await b.post(OWN);
    await b.get(OWN);
    assert.equal((await b.post(OWN, { code: '000000' }, 'PUT')).status, 422);
    await signedOut(b);
    assert.equal(target(await b.login()), HOME, 'not confirmed, so not asked for');
    await b.get(OWN);
    await b.post(OWN, {}, 'DELETE');
    assert.ok((await b.get(OWN)).text.includes('Setup canceled.'));
    assert.equal((await account(b)).two_factor_secret, null);
  });

  it('the panel can require it', async (b) => {
    await b.login();
    await choose(b, { two_factor: 'required' });
    for (const path of ['/', '/posts', PANEL]) {
      assert.equal(target(await b.get(path)), HOME + OWN);
    }
    const refused = await b.fetch('/posts/1', { _inline: 'title', title: 'x' });
    assert.deepEqual([refused.status, refused.data.message], [403, 'Set up two-factor login first.']);
    assert.ok((await b.get(OWN)).text.includes('This panel requires two-factor login.'));
    await turnOn(b);
    assert.equal((await b.get('/posts')).status, 200);
    assert.ok(!(await b.get(OWN)).text.includes('icon-power-off'));
    const page = await b.post(OWN, { password: PASSWORD }, 'DELETE');
    assert.ok(page.status === 422 && page.text.includes('be turned off'));
    assert.ok((await b.get(PANEL)).text.includes('1 of 1 admins use two-factor login.'));
  });

  it('the panel can turn it off for everyone', async (b) => {
    await b.login();
    await turnOn(b);
    await choose(b, { two_factor: 'off' });
    await signedOut(b);
    assert.equal(target(await b.login()), HOME);
    assert.ok((await b.get(OWN)).text.includes('Two-factor login is off for this panel'));
  });

  it('other sessions end when it goes on', async (b) => {
    await b.login();
    const other = another(b);
    await other.login();
    assert.equal((await other.get('/')).status, 200);
    await turnOn(b);
    assert.deepEqual([(await other.get('/')).status, (await b.get('/')).status], [303, 200]);
  });

  it('an admin can reset it for someone', async (b) => {
    await createUser(b.admin, 'sam', PASSWORD);
    const other = another(b);
    await other.get('/auth/login');
    await other.post('/auth/login', { username: 'sam', password: PASSWORD });
    await other.get(OWN); // Without any permission.
    await other.post(OWN);
    await other.get(OWN);
    assert.equal((await other.post(OWN, { code: await code(b, 0, 'sam') }, 'PUT')).status, 200);
    await b.login();
    const sam = await account(b, 'sam');
    const page = await b.get('/auth/users');
    assert.equal(page.text.split('badge bg-success">On<').length, 2);
    assert.ok(!page.text.includes(sam.two_factor_secret));
    assert.ok(!(await b.get(`/auth/users/${sam.id}`)).text.includes(sam.two_factor_secret));
    assert.equal((await b.post('/auth/users/actions/reset-two-factor', { ids: sam.id })).status, 303);
    assert.equal((await account(b, 'sam')).two_factor_secret, null);
    await b.post('/auth/users/actions/reset-two-factor', { ids: sam.id });
    assert.ok((await b.get('/auth/users')).text.includes('use two-factor login.'));
  });

  it('the command resets it', async (b) => {
    await b.login();
    await turnOn(b);
    await resetTwoFactor(b.admin, 'admin');
    assert.equal(target(await b.login()), HOME);
    await assert.rejects(resetTwoFactor(b.admin, 'nobody'), /There is no user/);
  });

  it('codes and passwords are not logged', async (b) => {
    await b.login();
    await turnOn(b);
    await b.get(OWN);
    await b.post(OWN + '/recovery-codes', { password: PASSWORD });
    const { rows } = await (await log(b)).list({ perPage: 100 });
    const kept = rows.filter((row) => row.path.startsWith(OWN)).map((row) => JSON.parse(row.input));
    assert.ok(kept.length === 3 && kept.some((one) => one.code) && kept.some((one) => one.password));
    assert.ok(kept.flatMap(Object.values).every((value) => value.includes('filtered')));
  });

  // Panel settings

  it('the settings replace the options', async (b) => {
    await b.login();
    let page = await b.get(PANEL);
    assert.ok(page.text.includes('Default (optional)') && page.text.includes('0 of 1 admins use two-factor login.'));
    await choose(b, { title: ' Shop <one> ', operation_log: 'off', manual_hidden: ['dashboard', 'auth/logs'] });
    page = await b.get('/');
    assert.ok(page.text.includes('Panel settings saved.') && page.text.includes('Shop &lt;one&gt;</span>'));
    const { rows } = await (await settings(b)).list({});
    assert.deepEqual(Object.fromEntries(rows.map((row) => [row.key, row.value])), { title: 'Shop <one>', operation_log: 'off', manual_hidden: 'dashboard,auth/logs' });
    await choose(b);
    assert.equal(await (await settings(b)).count(), 0);
  });

  it('wrong settings are refused', async (b) => {
    await b.login();
    await b.get(PANEL);
    const page = await b.post(PANEL, { title: 'x'.repeat(61), two_factor: 'maybe', manual_hidden: 'nowhere' }, 'PUT');
    assert.ok(page.status === 422 && page.text.includes('Use at most 60 characters.'));
    assert.equal(page.text.split('role="alert"').length, 4);
    assert.equal(await (await settings(b)).count(), 0);
  });

  it('only admins with the permission open the settings', async (b) => {
    await createUser(b.admin, 'sam', PASSWORD);
    await b.login('sam');
    for (const path of [PANEL, '/auth/templates']) {
      assert.equal((await b.get(path)).status, 403);
    }
  });

  it('the operation log can keep every page or nothing', async (b) => {
    const kept = await log(b);
    /** How many rows a visit adds. */
    const adds = async () => {
      const before = await kept.count();
      await b.get('/posts?q=a');
      return (await kept.count()) - before;
    };
    await b.login();
    assert.equal(await adds(), 0);
    await choose(b, { operation_log: 'all' });
    assert.equal(await adds(), 1);
    const [row] = (await kept.list({ sort: 'id', descending: true })).rows;
    assert.deepEqual([row.method, row.path, JSON.parse(row.input)], ['GET', '/posts', { q: 'a' }]);
    await choose(b, { operation_log: 'off' });
    assert.equal(await adds(), 0);
  });

  // The user manual

  it("the panel's own pages have a manual", async (b) => {
    let page = await b.get('/auth/login');
    assert.ok(page.text.includes('data-manual-page="auth/login"') && !page.text.includes('auth/panel'));
    await b.login();
    for (const path of ['/', '/auth/users', '/auth/users/create', '/auth/users/1', '/auth/roles/1/edit', '/auth/menu', '/auth/logs', '/auth/setting', OWN, PANEL, '/auth/templates']) {
      page = await b.get(path);
      assert.deepEqual([page.status, page.text.split('data-manual-box').length], [200, 2], path);
    }
    page = await b.get('/auth/users');
    for (const part of ['data-manual-page="auth/users"', 'href="/admin/auth/roles">Roles</a>', 'https://super-admin.org/node/manual/users', 'Manual settings']) {
      assert.ok(page.text.includes(part), part);
    }
    for (const path of ['/posts', '/nowhere']) {
      assert.ok(!(await b.get(path)).text.includes('data-manual-box'));
    }
  });

  it('the language and the pages can be chosen', async (b) => {
    const has = async (path) => (await b.get(path)).text.includes('data-manual-box');
    await b.login();
    await choose(b, { manual_project: 'show', manual_language: 'bangla' });
    let { text } = await b.get('/posts');
    for (const part of ['lang="bn"', 'Posts-এর সারিগুলো', '/bn/node/manual/lists']) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(!text.includes('This list shows'));
    await choose(b, { manual_project: 'show', manual_language: 'both', manual_hidden: 'posts/form' });
    ({ text } = await b.get('/posts'));
    assert.ok(text.includes('Posts-এর সারিগুলো') && text.includes('This list shows the rows of Posts.'));
    assert.deepEqual([await has('/posts/create'), await has('/events/create')], [false, true]);
    await choose(b, { manual: 'hide' });
    assert.equal(await has('/auth/users'), false);
    await choose(b, { manual_super_admin: 'hide' });
    assert.equal(await has('/auth/users'), false);
  });

  it('an application writes its own manual', async (b) => {
    b.admin.manual('posts', {
      english: 'Write <posts>.',
      bangla: 'পোস্ট লিখুন।',
      steps: [{ target: '[data-grid-create]', english: 'Press New.' }, { english: 'Wait.', bangla: 'অপেক্ষা করুন।' }],
      needs: [{ page: 'categories', english: 'A post has one.' }, { page: 'nowhere', english: 'No page.' }],
      docs: 'https://example.com/posts',
    });
    await b.login();
    await choose(b, { manual_project: 'show' });
    const { text } = await b.get('/posts');
    for (const part of ['Write &lt;posts&gt;.', 'Press New.', '>Wait.</span>', 'https://example.com/posts', 'href="/admin/categories">Categories</a>', '<strong>nowhere</strong>']) {
      assert.ok(text.includes(part), part);
    }
    assert.ok((await b.get(PANEL)).text.includes('Posts: list'));
  });

  // Templates

  it('an admin switches the template', async (b) => {
    await b.login();
    let page = await b.get('/auth/templates');
    assert.ok(page.text.includes('Tailwind Light') && page.text.includes('Bootstrap Classic') && !page.text.includes('bootstrap-classic.css'));
    assert.equal((await b.post('/auth/templates', { template: 'bootstrap-classic' }, 'PUT')).status, 303);
    page = await b.get('/auth/templates');
    assert.ok(page.text.includes('Template switched to Bootstrap Classic.'));
    const [, link] = page.text.match(/href="\/admin(\/_assets\/bootstrap-classic\/bootstrap-classic\.css\?v=\w+)"/);
    const css = await b.get(link);
    assert.ok(css.status === 200 && css.headers.get('content-type').startsWith('text/css') && css.text.includes('.bc-auth'));
    await signedOut(b);
    assert.ok((await b.get('/auth/login')).text.includes('class="bc-auth"'));
    await b.login();
    page = await b.post('/auth/templates', { template: 'nothing' }, 'PUT');
    assert.ok(page.status === 422 && page.text.includes('installed.'));
    await b.get('/auth/templates');
    await b.post('/auth/templates', {}, 'DELETE');
    assert.ok((await b.get('/')).text.includes('Template reset to Tailwind Light.'));
    await signedOut(b);
    assert.ok(!(await b.get('/auth/login')).text.includes('bc-auth'));
  });

  it('an application adds a template', async (b) => {
    const { admin } = b;
    admin.template('dark-blue', exports.writeLook({ css: ['css/a.css'], js: ['https://example.com/a.js'] }, { 'assets/css/a.css': 'a {}', 'message.html': 'Mine: {{ page.title }}' }));
    admin.template('darker', exports.writeLook({ extends: 'dark-blue', css: ['b.css'] }, { 'assets/b.css': 'b {}' }));
    assert.equal(admin.looks.get('dark-blue').label, 'Dark blue');
    await b.login();
    await b.post('/auth/templates', { template: 'darker' }, 'PUT');
    const { text } = await b.get('/');
    const places = ['super-admin.css', '/_assets/dark-blue/css/a.css?v=', '/_assets/darker/b.css?v='].map((part) => text.indexOf(part));
    assert.ok(places[0] > 0 && places[0] < places[1] && places[1] < places[2]);
    assert.ok(text.includes('<script src="https://example.com/a.js" defer>'));
    assert.equal((await b.get('/nowhere')).text, 'Mine: Page not found');
    for (const path of ['darker/%2e%2e/template.json', 'darker/%2e%2e%2ftemplate.json', 'darker/css', 'darker/', 'darker/none.css', 'none/b.css', 'darker//b.css']) {
      assert.equal((await b.get('/_assets/' + path)).status, 404, path);
    }
    admin.looks.delete('dark-blue');
    admin.looks.delete('darker');
    assert.equal((await b.get('/')).status, 200, 'the chosen one is gone, so the default shows');
  });
};
