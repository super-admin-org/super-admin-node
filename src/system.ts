/** The panel's own pages: users, roles, permissions, menu and the operation log; and the rows a new panel starts with. */
import { randomBytes } from 'node:crypto';

import { isProtected, OFF } from './account';
import type { Tool } from './tools';
import type { Admin } from './admin';
import { image } from './cells';
import { htmlBlock } from './forms';
import type { Input } from './forms';
import { keepLinks, keyOf, moveUp, SWITCHES, UserTree } from './hierarchy';
import type { Hierarchy } from './hierarchy';
import { escape, html } from './markup';
import { ADMINISTRATOR } from './permissions';
import { Resource } from './resource';
import type { Column, ResourceOptions } from './resource';
import { hashPassword } from './security';
import { Invalid, Limited } from './source';
import type { Backend, Choice, Id, Row, Source } from './source';

const METHODS = ['GET', 'POST', 'PUT', 'DELETE'];
const KEEP = 'Leave it empty to keep the password.';

const PERMISSIONS: [name: string, slug: string, method: string, path: string][] = [
  ['All permission', '*', '', '*'],
  ['Dashboard', 'dashboard', 'GET', '/'],
  ['Login', 'auth.login', '', '/auth/login\r\n/auth/logout'],
  ['User setting', 'auth.setting', 'GET,PUT', '/auth/setting'],
  ['Auth management', 'auth.management', '', '/auth/roles*\r\n/auth/permissions*\r\n/auth/menu*\r\n/auth/logs*\r\n/auth/templates*'],
];
const MENU: [title: string, icon: string, uri: string][] = [
  ['Users', 'icon-users', 'auth/users'],
  ['Roles', 'icon-user', 'auth/roles'],
  ['Permission', 'icon-ban', 'auth/permissions'],
  ['Menu', 'icon-bars', 'auth/menu'],
  ['Operation log', 'icon-history', 'auth/logs'],
  ['Change history', 'icon-undo', 'auth/history'],
  ['Templates', 'icon-paint-brush', 'auth/templates'],
  ['Panel settings', 'icon-cog', 'auth/panel'],
  ['Extensions', 'icon-cubes', 'auth/extensions'],
];

const allOf = async (source: Source): Promise<Row[]> => (await source.list({ sort: 'id', perPage: 100_000, counted: false })).rows;

/** The IDs of the accounts with the Administrator role. */
export async function administrators(backend: Backend): Promise<Id[]> {
  const users = await backend.system('users');
  const role = await (await backend.system('roles')).find('slug', ADMINISTRATOR);
  if (!role) {
    return [];
  }
  const ids = (await users.values('id')).map((user) => user.id as Id);
  const held = await users.related('roles', ids);
  return ids.filter((id) => held.get(String(id))?.includes(role.id as Id));
}

const isLast = async (backend: Backend, row: Row): Promise<boolean> => {
  const found = await administrators(backend);
  return found.length === 1 && found[0] === row.id;
};

/** Takes a row that is about to be deleted out of the links of others, so that the change history has them. */
async function unlink(source: Source, name: string, gone: Id): Promise<void> {
  for (const { id } of await source.values('id')) {
    const ids = (await source.related(name, [id as Id])).get(String(id)) ?? [];
    if (ids.includes(gone)) {
      await source.update(id as Id, { [name]: ids.filter((one) => one !== gone) });
    }
  }
}

/** Offers only the roles and permissions that the admin may give, and returns the check of what was sent. */
async function offer(page: Resource, h: Hierarchy | undefined, names: ('roles' | 'permissions')[]): Promise<(values: Row, row: Row | null) => Row> {
  if (!h?.restricts) {
    return (values) => values;
  }
  const given = (await allOf(await h.backend.system('roles'))).filter((row) => h.mayGiveRole(row)).map((row) => row.id as Id);
  const tests = {
    roles: [(id: Id) => given.includes(id), 'You may only give roles below your level, or roles you have yourself.'],
    permissions: [(id: Id) => h.mayGivePermission(id), 'You may only give permissions you have yourself.'],
  } as const;
  names.forEach((name) => page.form.offers.set(name, tests[name][0]));
  return (values, row) => {
    const himself = names.includes('roles') && row?.id === h.actor.id;
    const checked = { ...values };
    for (const name of names) {
      const [mayGive, refused] = tests[name];
      const why = himself ? `You can't change your own ${name}.` : refused;
      checked[name] = keepLinks(values[name] as Id[], (row?.[name] ?? []) as Id[], (one) => !himself && mayGive(one), name, why);
    }
    return checked;
  };
}

const AVATAR: Input = { name: 'avatar', kind: 'image', folder: 'avatars', required: false, maxSize: 2 * 1024 * 1024 };

/** `h` is what the signed-in admin may do, and `pictures` whether the panel can store avatars. */
async function usersPage(backend: Backend, h?: Hierarchy, pictures = false): Promise<Resource> {
  const [users, roles] = [await backend.system('users'), await backend.system('roles')];
  const [ids, manages, tree] = [(await h?.manageable()) ?? null, await h?.manager(), await h?.tree()];

  const inherited = async (row: Row | null): Promise<string> => {
    if (!row || !h?.allows('permissions', row)) {
      return '';
    }
    const { permissions } = await h.inherited(row.id as Id);
    const known = (await allOf(await backend.system('permissions'))).filter(({ id }) => permissions.has(id as Id));
    const lines = known.map(({ id, name }) => `${name} (${permissions.get(id as Id)?.join(', ')})`);
    const shown = (lines.length > 0 ? lines : ['None']).map((line) => `<p class="text-xs text-gray-500 mt-1">${escape(line)}</p>`);
    return `<div data-inherited><p class="text-sm font-medium text-gray-700">Inherited permissions</p>${shown.join('')}</div>`;
  };
  const parent: Column = { name: 'parent_id', label: 'Parent', display: (row) => tree?.names.get(row.parent_id as Id) };
  const switches = h?.enabled && h.actor.isAdministrator ? SWITCHES.filter((one) => one.column) : [];

  const avatar: Column[] = pictures ? [{ name: 'avatar', show: image() }] : [];

  const page = new Resource(ids ? new Limited(users, 'id', ids) : users, 'auth/users', {
    title: 'Users',
    list: [
      'id', ...avatar, 'username', 'name', parent, 'roles', { name: 'two_factor_confirmed_at', label: 'Two-factor', display: twoFactorBadge }, 'created_at',
    ],
    form: [
      'username',
      'name',
      ...(pictures ? [AVATAR] : []),
      { name: 'password', kind: 'password', help: KEEP },
      'roles',
      'permissions',
      {
        name: 'parent_id',
        label: 'Parent',
        kind: 'select',
        required: false,
        help: 'The user above this one. Permissions and rows flow up to the parent, never down.',
      },
      ...switches.map(({ column, label, help }) => ({ name: column as string, label, help, kind: 'select', required: false })),
      htmlBlock(inherited),
    ],
    show: [
      'id', ...avatar, 'username', 'name', parent, 'roles', 'permissions',
      { name: 'inherited', label: 'Inherited permissions', display: async (row) => html(await inherited(row)) },
      'created_at', 'updated_at',
    ],
    search: ['username', 'name'],
    async saving(sent, row) {
      const values = check(sent, row);
      const role = await roles.find('slug', ADMINISTRATOR);
      if (row && role && !(values.roles as Id[]).includes(role.id as Id) && (await isLast(backend, row))) {
        throw new Invalid({ roles: 'This is the last administrator.' });
      }
      values.parent_id ??= row ? row.parent_id : ((await h?.usualParent()) ?? null);
      return values.password === undefined ? values : { ...values, password: await hashPassword(values.password as string) };
    },
    async deleting(row) {
      if (await isLast(backend, row)) {
        throw new Invalid("You can't delete the last administrator.");
      }
      if (h?.enabled && row.id === tree?.root) {
        throw new Invalid("The user at the top of the tree can't be deleted.");
      }
      await moveUp(backend, row);
    },
    locked: (row) => (!manages || manages(row.id as Id) ? null : 'You may only change the users below you, up to your own level.'),
    actions: [
      {
        key: 'reset-two-factor',
        label: 'Reset two-factor',
        icon: 'icon-shield-alt',
        detail: true,
        confirm: "Turn off this user's two-factor login? The next login asks only for the password.",
        async run([row]) {
          if (!row?.two_factor_secret) {
            throw new Invalid(`${row?.name} doesn't use two-factor login.`);
          }
          await users.update(row.id as Id, OFF);
          return `Two-factor login of ${row.name} is off.`;
        },
      },
    ],
  });
  const check = await offer(page, h, ['roles', 'permissions']);
  page.form.dynamic.set('parent_id', async (row) => (await h?.possibleParents(row)) ?? []);
  for (const { name, column } of switches) {
    const usual = h?.settings.get(keyOf(name)) === '1' ? 'on' : 'off';
    page.form.dynamic.set(column as string, async () => [['', `Default (${usual})`], [true, 'On'], [false, 'Off']]);
  }
  page.form.starts.set('parent_id', (await h?.usualParent()) ?? undefined);
  return page;
}

async function rolesPage(backend: Backend, h?: Hierarchy): Promise<Resource> {
  const refused = 'You may only create and change roles below your own level.';
  const level: Column = { name: 'level', display: (row) => (row.slug === ADMINISTRATOR ? 'Highest' : row.level) };
  const page = new Resource(await backend.system('roles'), 'auth/roles', {
    title: 'Roles',
    list: ['id', 'slug', 'name', level, 'permissions', 'created_at'],
    form: [
      'slug',
      'name',
      {
        name: 'level',
        kind: 'number',
        min: 0,
        max: 1_000_000,
        help:
          'A higher number ranks higher. Nobody creates or changes users and roles above their own level. ' +
          'The Administrator role is always the highest.',
      },
      'permissions',
    ],
    show: ['id', 'slug', 'name', level, 'permissions', 'created_at', 'updated_at'],
    search: ['slug', 'name'],
    saving(values, row) {
      if (row?.slug === ADMINISTRATOR && values.slug !== ADMINISTRATOR) {
        throw new Invalid({ slug: 'The panel needs this slug.' });
      }
      if (h && !h.canManageRole(values.slug as string, Number(values.level ?? row?.level ?? 0))) {
        throw new Invalid({ [values.slug === ADMINISTRATOR ? 'slug' : 'level']: refused });
      }
      return check(values, row);
    },
    async deleting(row) {
      if (row.slug === ADMINISTRATOR) {
        throw new Invalid("You can't delete the Administrator role.");
      }
      await unlink(await backend.system('users'), 'roles', row.id as Id);
      await unlink(await backend.system('menu'), 'roles', row.id as Id);
    },
    locked: (row) => (!h || h.canManageRole(row.slug as string, Number(row.level ?? 0)) ? null : refused),
  });
  const check = await offer(page, h, ['permissions']);
  return page;
}

async function permissionsPage(backend: Backend, h?: Hierarchy): Promise<Resource> {
  return new Resource(await backend.system('permissions'), 'auth/permissions', {
    title: 'Permission',
    list: ['id', 'slug', 'name', { name: 'http_method', label: 'HTTP method' }, { name: 'http_path', label: 'HTTP path' }],
    form: [
      'slug',
      'name',
      { name: 'http_method', label: 'HTTP method', help: 'GET, POST, PUT or DELETE, with commas between them. Empty allows every method.' },
      {
        name: 'http_path',
        label: 'HTTP path',
        help: "One path per line, below the panel's address, such as /posts*. A line may start with its own methods: GET:/posts*",
      },
    ],
    search: ['slug', 'name'],
    saving(values) {
      const methods = ((values.http_method as string) ?? '').split(',').map((one) => one.trim().toUpperCase()).filter(Boolean);
      if (methods.some((one) => ![...METHODS, 'PATCH', 'OPTIONS', 'HEAD'].includes(one))) {
        throw new Invalid({ http_method: `Use ${METHODS.join(', ')}, with commas between them.` });
      }
      if (methods.length === 0 && !values.http_path) {
        throw new Invalid({ http_path: 'Enter a path. Without one the permission would allow everything.' });
      }
      return { ...values, http_method: methods.join(',') };
    },
    async deleting(row) {
      await unlink(await backend.system('roles'), 'permissions', row.id as Id);
      await unlink(await backend.system('users'), 'permissions', row.id as Id);
    },
    locked: (row) => (h?.restricts && h.mayGivePermission(row.id as Id) ? 'You may not change a permission that you have yourself.' : null),
  });
}

/** The pages that depend on the place of the signed-in admin in the user hierarchy. */
export const PLACED: Record<string, (backend: Backend, h?: Hierarchy, pictures?: boolean) => Promise<Resource>> = {
  'auth/users': usersPage,
  'auth/roles': rolesPage,
  'auth/permissions': permissionsPage,
};

export async function systemResources(backend: Backend, pictures = false): Promise<Map<string, Resource>> {
  const pages: Resource[] = [];
  for (const page of Object.values(PLACED)) {
    pages.push(await page(backend, undefined, pictures));
  }
  pages.push(
    new Resource(await backend.system('menu'), 'auth/menu', {
      title: 'Menu',
      order: 'order',
      tree: { title: 'title', branch: menuBranch, switch: 'is_visible', form: true },
      form: [
        { name: 'parent_id', label: 'Parent', required: false },
        'title',
        { name: 'icon', kind: 'icon' },
        { name: 'uri', label: 'URI', help: 'A path of the panel, such as posts, or a full URL.' },
        { name: 'order', help: 'Items stand from the lowest number to the highest.' },
        { name: 'roles', help: 'Everyone sees the item when none is chosen.' },
        { name: 'permission', help: 'Only admins with this permission see the item.' },
        { name: 'is_visible', label: 'Show in the menu' },
      ],
      saving(values) {
        const uri = (values.uri as string) ?? '';
        if (uri.includes(':') && !/^https?:\/\//.test(uri)) {
          throw new Invalid({ uri: 'Use a path of the panel, or a URL that starts with http:// or https://.' });
        }
      },
    }),
    new Resource(await backend.system('operation_log'), 'auth/logs', {
      title: 'Operation log',
      readOnly: true,
      list: ['id', 'user_id', 'method', 'path', 'ip', 'created_at'],
      show: ['id', 'user_id', 'method', 'path', 'ip', 'input', 'created_at'],
      search: ['path', 'ip'],
    }),
  );
  const found = new Map(pages.map((page) => [page.slug, page]));
  /** The permissions by slug, with the item's own, which may be deleted. */
  found.get('auth/menu')!.form.dynamic.set('permission', async (row) => {
    const { rows } = await (await backend.system('permissions')).list({ sort: 'id', perPage: 10_000, counted: false });
    const known: Choice[] = [['', 'None'], ...rows.map((one): Choice => [one.slug as string, one.name as string])];
    const own = (row?.permission as string | null) ?? '';
    return known.some(([slug]) => slug === own) ? known : [...known, [own, own]];
  });
  return found;
}

const twoFactorBadge = (row: Row): unknown => (isProtected(row) ? html('<span class="badge bg-success">On</span>') : '');

function menuBranch({ icon, title, uri }: Row): unknown {
  const link = uri ? ` <span class="text-xs text-gray-500">${escape(uri)}</span>` : '';
  return html(`<i class="${escape(icon)}" aria-hidden="true"></i> <strong>${escape(title)}</strong>${link}`);
}

export function settingResource(users: Source, saving: ResourceOptions['saving'], pictures = false): Resource {
  return new Resource(users, 'auth/setting', {
    list: ['id'],
    saving,
    form: ['name', ...(pictures ? [AVATAR] : []), { name: 'password', label: 'New password', kind: 'password', help: KEEP }],
  });
}

/** Creates the tables and the first rows, and adds missing menu items. It can run again. Returns what it did. */
export async function install(admin: Admin, options: { username?: string; password?: string } = {}): Promise<string[]> {
  const { backend } = admin;
  const { username = 'admin', password = '' } = options;
  await backend.createTables();
  await admin.ready(); // Reads the tables' columns before the transaction starts.
  await admin.system();
  return backend.transaction(async () => {
    const done: string[] = [];
    const [permissions, roles, users] = [await backend.system('permissions'), await backend.system('roles'), await backend.system('users')];
    if ((await permissions.count()) === 0) {
      for (const [name, slug, http_method, http_path] of PERMISSIONS) {
        await permissions.create({ name, slug, http_method, http_path });
      }
      done.push(`Created ${PERMISSIONS.length} permissions.`);
    }
    if ((await roles.count()) === 0) {
      const all = await permissions.find('slug', '*');
      await roles.create({ name: 'Administrator', slug: ADMINISTRATOR, permissions: all ? [all.id] : [] });
      done.push('Created the Administrator role.');
    }
    if ((await users.count()) === 0) {
      const made = password || randomBytes(12).toString('base64url');
      await createUser(admin, username, made, true);
      done.push(`Created the user ${username} with the password ${password ? 'you gave' : made}.`);
    }
    return [...done, ...(await updateMenu(admin))];
  });
}

/** What the menu has for a page. */
export interface MenuItem {
  slug: string;
  title: string;
  icon: string;
  permission?: Tool['permission'];
  group?: Tool['group'];
}

const trimmed = (uri: unknown): string => ((uri as string | null) ?? '').replace(/^\/+|\/+$/g, '');

/** The menu items of the resources, pages and tools, or of those with these slugs. */
export async function itemsOf(admin: Admin, slugs?: string[]): Promise<MenuItem[]> {
  const pages = [...(await admin.ready()).values(), ...admin.pages.values()];
  const found: MenuItem[] = [
    ...pages.map(({ slug, title, icon }) => ({ slug, title, icon, permission: admin.guards.get(slug) })), ...admin.tools.values(),
  ];
  return slugs ? found.filter(({ slug }) => slugs.includes(slug)) : found;
}

/** Those that the menu doesn't have, and the slugs of the permissions that don't exist. */
export async function missingItems(admin: Admin, items: MenuItem[]): Promise<{ items: MenuItem[]; permissions: Set<string> }> {
  const known = (await allOf(await admin.backend.system('menu'))).map((row) => trimmed(row.uri));
  const permissions = (await allOf(await admin.backend.system('permissions'))).map((row) => row.slug as string);
  return {
    items: items.filter(({ slug }) => !known.includes(slug)),
    permissions: new Set(items.flatMap(({ permission }) => (permission && !permissions.includes(permission.slug) ? permission.slug : []))),
  };
}

/** The menu while items are added at its end. */
class Menu {
  readonly known: Set<string>;
  private readonly groups: Map<string, Id>;
  private last: number;

  private constructor(
    private readonly source: Source,
    readonly rows: Row[],
  ) {
    this.known = new Set(rows.map((row) => trimmed(row.uri)));
    this.groups = new Map(rows.filter((row) => !row.parent_id && !row.uri).map((row) => [row.title as string, row.id as Id]));
    this.last = Math.max(0, ...rows.map((row) => row.order as number));
  }

  static async read(admin: Admin): Promise<Menu> {
    const source = await admin.backend.system('menu');
    return new Menu(source, (await source.list({ sort: 'order', perPage: 10_000, counted: false })).rows);
  }

  add(title: string, icon: string, uri: string, parent: Id = 0, permission: string | null = null): Promise<Id> {
    return this.source.create({ parent_id: parent, order: ++this.last, title: title.slice(0, 50), icon, uri, permission, is_visible: true });
  }

  async group({ title, icon }: NonNullable<Tool['group']>): Promise<Id> {
    const id = this.groups.get(title) ?? (await this.add(title, icon, ''));
    this.groups.set(title, id);
    return id;
  }
}

/** Adds the menu items and permissions that are missing. Returns what it did. */
export async function addItems(admin: Admin, items: MenuItem[]): Promise<string[]> {
  const menu = await Menu.read(admin);
  const done: string[] = [];
  for (const { slug, title, icon, permission, group } of items) {
    if (permission) {
      await addPermission(admin, permission, done);
    }
    if (!menu.known.has(slug)) {
      await menu.add(title, icon, slug, group ? await menu.group(group) : 0, permission?.slug ?? null);
      done.push(`Added ${title} to the menu.`);
    }
  }
  return done;
}

/** Adds a menu item for each resource and page that has none, the panel's own pages included. */
export async function updateMenu(admin: Admin): Promise<string[]> {
  const menu = await Menu.read(admin);
  const done: string[] = [];
  if (menu.rows.length === 0) {
    await menu.add('Dashboard', 'icon-chart-bar', '/');
    const parent = await menu.add('Admin', 'icon-server', '');
    for (const [title, icon, uri] of MENU) {
      await menu.add(title, icon, uri, parent);
    }
    done.push('Created the menu.');
  } else {
    const parent = (menu.rows.find((row) => row.uri === 'auth/users')?.parent_id ?? 0) as Id;
    for (const [title, icon, uri] of MENU.filter(([, , uri]) => !menu.known.has(uri))) {
      await menu.add(title, icon, uri, parent);
      done.push(`Added ${title} to the menu.`);
    }
  }
  return [...done, ...(await addItems(admin, await itemsOf(admin)))];
}

export async function addPermission(admin: Admin, { name, slug, paths }: Tool['permission'], done: string[], method = ''): Promise<void> {
  const permissions = await admin.backend.system('permissions');
  if (!(await permissions.find('slug', slug))) {
    const free = (await permissions.find('name', name)) ? slug : name;
    await permissions.create({ name: free, slug, http_method: method, http_path: paths });
    done.push(`Added the permission ${free}.`);
  }
}

export async function createUser(admin: Admin, username: string, password: string, administrator = false): Promise<Id> {
  const [users, roles] = [await admin.backend.system('users'), await admin.backend.system('roles')];
  if (await users.find('username', username)) {
    throw new Error(`The user ${username} already exists.`);
  }
  const role = administrator ? await roles.find('slug', ADMINISTRATOR) : null;
  const { root } = await UserTree.read(admin.backend);
  return users.create({ username, name: username, password: await hashPassword(password), roles: role ? [role.id] : [], parent_id: root });
}

async function userNamed(admin: Admin, username: string): Promise<[Source, Row]> {
  const users = await admin.backend.system('users');
  const row = await users.find('username', username);
  if (!row) {
    throw new Error(`There is no user ${username}.`);
  }
  return [users, row];
}

export async function resetPassword(admin: Admin, username: string, password: string): Promise<void> {
  const [users, row] = await userNamed(admin, username);
  await users.update(row.id as Id, { password: await hashPassword(password) });
}

/** For someone who lost the phone and the recovery codes. */
export async function resetTwoFactor(admin: Admin, username: string): Promise<void> {
  const [users, row] = await userNamed(admin, username);
  await users.update(row.id as Id, OFF);
}
