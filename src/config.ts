/** Settings of the application that admins change on the page Config. */
import type { Admin } from './admin';
import * as cells from './cells';
import { MASK } from './sensitive';
import type { Row, Source } from './source';
import type { Extension } from './tools';

/**
 * `const config = new Config()`, `admin.extend(config)`, and then `await config.get('site.title', 'My site')` in the application.
 * Each call reads the database, so a change works at once, in every process.
 */
export class Config implements Extension {
  readonly title = 'Config';
  readonly description = 'Settings of the application, which admins change here and the code reads.';
  private admin?: Admin;

  private async source(): Promise<Source> {
    if (!this.admin) {
      throw new Error('Super Admin: call admin.extend(config) first.');
    }
    return this.admin.backend.system('config');
  }

  /** The value of a setting, or `fallback` when there is none. A setting without a value gives an empty text. */
  get(name: string, fallback: string): Promise<string>;
  get(name: string): Promise<string | undefined>;
  async get(name: string, fallback?: string): Promise<string | undefined> {
    const row = await (await this.source()).find('name', name);
    return row ? String(row.value ?? '') : fallback;
  }

  /** Every setting by its name. */
  async all(): Promise<Record<string, string>> {
    const { rows } = await (await this.source()).list({ sort: 'name', perPage: 100_000, counted: false });
    return Object.fromEntries(rows.map((row) => [row.name as string, String(row.value ?? '')]));
  }

  register(admin: Admin): void {
    /** Lists, detail pages and exports leave secrets out. The form has them. */
    const value = (row: Row): string => (row.value && admin.mask.namesSecret(row) ? MASK : String(row.value ?? ''));
    admin.resource('admin_config', {
      slug: 'config',
      title: 'Config',
      icon: 'icon-toggle-on',
      sort: 'name',
      list: [
        'id',
        { name: 'name', show: cells.copy((row) => `config.get('${row.name}')`), help: 'The button copies the code to read it' },
        { name: 'value', display: value, show: cells.limit(80) },
        { name: 'description', show: cells.limit(80) },
        'updated_at',
      ],
      show: ['id', 'name', { name: 'value', display: value }, 'description', 'created_at', 'updated_at'],
      form: [
        { name: 'name', required: true, help: 'Use dots for groups, such as site.title.' },
        { name: 'value', kind: 'textarea' },
        { name: 'description', kind: 'textarea', help: 'What the setting is for.' },
      ],
      search: ['name', 'description'],
      filters: ['name', 'value'],
    });
    admin.guard('config', { name: 'Admin Config', slug: 'ext.config', paths: '/config\r\n/config/*' });
    this.admin = admin;
  }
}
