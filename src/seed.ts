/**
 * Copies the panel's menu, roles and permissions, and maybe its accounts, to another database, through a JSON file.
 *
 * Rows are matched by their slug or username, and not by their ID, so the file fits a database that has rows already. The Python
 * and the Node edition read each other's files.
 */
import { readFile, writeFile } from 'node:fs/promises';

import type { Admin } from './admin';
import { SWITCHES } from './hierarchy';
import type { Id, Row, Source } from './source';

const FORMAT = 'super-admin-seed';
const PERMISSION = ['slug', 'name', 'http_method', 'http_path'];
const ROLE = ['slug', 'name', 'level'];
const ITEM = ['title', 'icon', 'uri', 'permission', 'is_visible'];
const USER = ['username', 'name', 'password', ...SWITCHES.flatMap(({ column }) => column ?? [])];

class Damaged extends Error {}

const rowsOf = async (source: Source, sort = 'id'): Promise<Row[]> => (await source.list({ sort, perPage: 100_000, counted: false })).rows;

/** These fields of the row. */
function pick(row: Row, names: string[]): Row {
  return Object.fromEntries(names.map((name) => {
    if (!row || !Object.hasOwn(row, name)) {
      throw new Damaged(`a row has no "${name}"`);
    }
    return [name, row[name]];
  }));
}

const listOf = (row: Row, name: string): Row[] => {
  const value: unknown = pick(row, [name])[name];
  if (!Array.isArray(value)) {
    throw new Damaged(`"${name}" isn't a list`);
  }
  return value as Row[];
};

/** The IDs of the rows with these slugs. */
const idsOf = (row: Row, name: string, known: Map<string, Id>): Id[] =>
  listOf(row, name).map((slug) => {
    const id = known.get(String(slug));
    if (id === undefined) {
      throw new Damaged(`"${String(slug)}" isn't in the file`);
    }
    return id;
  });

/** Gives the slugs of the rows that a row is linked to. */
async function linked(source: Source, name: string, rows: Row[], slugs: Map<string, string>): Promise<(row: Row) => string[]> {
  const found = await source.related(name, rows.map((row) => row.id as Id));
  return (row) => (found.get(String(row.id)) ?? []).flatMap((id) => slugs.get(String(id)) ?? []).sort();
}

/** Writes the file. `users` adds the accounts, with the hashes of their passwords and without their two-factor login. */
export async function exportSeed(admin: Admin, path: string, users = false): Promise<string[]> {
  const { backend } = admin;
  const sources = { permissions: await backend.system('permissions'), roles: await backend.system('roles'), menu: await backend.system('menu') };
  const [permissions, roles, menu] = [await rowsOf(sources.permissions), await rowsOf(sources.roles), await rowsOf(sources.menu, 'order')];
  const [permissionSlugs, roleSlugs] = [permissions, roles].map((rows) => new Map(rows.map((row) => [String(row.id), row.slug as string]))) as [Map<string, string>, Map<string, string>];
  const given = await linked(sources.roles, 'permissions', roles, permissionSlugs);
  const seen = await linked(sources.menu, 'roles', menu, roleSlugs);
  const level = (parent: Id, above: Id[]): Row[] =>
    menu
      .filter((row) => row.parent_id === parent && !above.includes(row.id as Id))
      .map((row) => ({ ...pick(row, ITEM), roles: seen(row), children: level(row.id as Id, [...above, row.id as Id]) }));

  const data: Row = {
    format: FORMAT,
    version: 1,
    permissions: permissions.map((row) => pick(row, PERMISSION)),
    roles: roles.map((row) => ({ ...pick(row, ROLE), permissions: given(row) })),
    menu: level(0, []),
  };
  let done = `${permissions.length} permissions, ${roles.length} roles and ${menu.length} menu items`;
  if (users) {
    const source = await backend.system('users');
    const accounts = await rowsOf(source);
    const names = new Map(accounts.map((row) => [String(row.id), row.username as string]));
    const [held, own] = [await linked(source, 'roles', accounts, roleSlugs), await linked(source, 'permissions', accounts, permissionSlugs)];
    data.users = accounts.map((row) => ({
      ...pick(row, USER), parent: names.get(String(row.parent_id)) ?? null, roles: held(row), permissions: own(row),
    }));
    done += `, and ${accounts.length} accounts with the hashes of their passwords. Keep the file private`;
  }
  await writeFile(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 }); // Only the owner may read it.
  return [`Wrote ${path}: ${done}.`];
}

export async function readSeed(path: string): Promise<Row> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw (error as { code?: string }).code === 'ENOENT' ? new Error(`There is no file ${path}.`) : error;
  }
  let data: Row | null;
  try {
    data = JSON.parse(text) as Row | null;
  } catch {
    throw new Error(`${path} isn't valid JSON.`);
  }
  if (data?.format !== FORMAT || data.version !== 1) {
    throw new Error(`${path} wasn't written by export-seed.`);
  }
  return data;
}

/** Creates the row, or updates the one with the same slug or username. Returns its ID. */
async function save(source: Source, key: string, values: Row): Promise<Id> {
  const row = await source.find(key, values[key]);
  if (!row) {
    return source.create(values);
  }
  await source.update(row.id as Id, values);
  return row.id as Id;
}

/** Puts the rows of a file into the database: all of them, or none when something is wrong. */
export async function restoreSeed(admin: Admin, data: Row): Promise<string[]> {
  const { backend } = admin;
  const [permissions, roles, menu, users] = [
    await backend.system('permissions'), await backend.system('roles'), await backend.system('menu'), await backend.system('users'),
  ];
  try {
    return await backend.transaction(async () => {
      const permissionIds = new Map<string, Id>();
      for (const one of listOf(data, 'permissions')) {
        const values = pick(one, PERMISSION);
        permissionIds.set(values.slug as string, await save(permissions, 'slug', values));
      }
      const roleIds = new Map<string, Id>();
      for (const one of listOf(data, 'roles')) {
        const values = { ...pick(one, ROLE), permissions: idsOf(one, 'permissions', permissionIds) };
        roleIds.set(one.slug as string, await save(roles, 'slug', values));
      }
      for (const row of await rowsOf(menu)) {
        await menu.delete(row.id as Id);
      }
      const added = await addMenu(menu, listOf(data, 'menu'), roleIds, 0, 0);
      let done = `${permissionIds.size} permissions, ${roleIds.size} roles and ${added} menu items`;
      if (data.users !== undefined) {
        const ids = new Map<string, Id>();
        for (const one of listOf(data, 'users')) {
          const values = { ...pick(one, USER), roles: idsOf(one, 'roles', roleIds), permissions: idsOf(one, 'permissions', permissionIds) };
          ids.set(one.username as string, await save(users, 'username', values));
        }
        for (const one of listOf(data, 'users')) {
          await users.update(ids.get(one.username as string) as Id, { parent_id: ids.get(pick(one, ['parent']).parent as string) ?? null });
        }
        done += `, and ${ids.size} accounts`;
      }
      return [`Restored ${done}.`];
    });
  } catch (error) {
    throw error instanceof Damaged ? new Error(`The file is damaged: ${error.message}. Nothing was changed.`) : error;
  }
}

/** Returns the order of the last item. */
async function addMenu(menu: Source, items: Row[], roles: Map<string, Id>, parent: Id, last: number): Promise<number> {
  for (const one of items) {
    last++;
    const id = await menu.create({ ...pick(one, ITEM), parent_id: parent, order: last, roles: idsOf(one, 'roles', roles) });
    last = await addMenu(menu, listOf(one, 'children'), roles, id, last);
  }
  return last;
}
