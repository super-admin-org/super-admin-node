// Copies the page templates, looks, manuals and assets, which the Python and Node editions share, from the Python edition.
const { cpSync, existsSync, rmSync } = require('node:fs');
const { join } = require('node:path');

const from = process.argv[2] ?? join(__dirname, '../../super-admin-python/src/super_admin');
if (!existsSync(join(from, 'templates'))) {
  throw new Error(`There are no templates in ${from}.`);
}
for (const folder of ['templates', 'static', 'looks', 'manuals.json', 'solutions.json']) {
  const to = join(__dirname, '../resources', folder);
  rmSync(to, { recursive: true, force: true });
  cpSync(join(from, folder), to, { recursive: true });
}
