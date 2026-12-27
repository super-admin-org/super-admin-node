/**
 * The user hierarchy: a tree of the accounts. Permissions and rows flow up from an account to those above it, never down, and the
 * Administrator role never flows up. The levels of the roles rank the accounts.
 */
import type { Admin, Context } from './admin';
import { PanelResponse, Stop } from './http';
import { ADMINISTRATOR } from './permissions';
import type { Permission, User } from './permissions';
import type { Settings } from './settings';
import { Invalid } from './source';
import type { Backend, Choice, Id, Row } from './source';

/** The account at the top, when it has no parent. Else the first one without a parent is. */
const ROOT = 1;
/** The most accounts in the tree on the page Users. */
const MAX_SHOWN = 500;
export const INVALID_PARENT = "This user can't be the parent: it doesn't exist or is below this user.";

export interface Switch {
  name: string;
  label: string;
  help: string;
  /** The account's own value, for a switch that has one. */
  column?: 'inherit_permissions' | 'inherit_rows' | 'limit_users';
}

export const SWITCHES: Switch[] = [
  { name: 'enable', label: 'User hierarchy', help: 'Off: the panel ignores the tree, the role levels and the switches below.' },
  {
    name: 'permissions',
    label: 'Inherit permissions',
    help: 'A parent also has the permissions of the users below. The Administrator role never flows up.',
    column: 'inherit_permissions',
  },
  {
    name: 'rows',
    label: 'Inherit list rows',
    help: 'A parent also sees the rows of the users below, on pages whose rows have an owner.',
    column: 'inherit_rows',
  },
  {
    name: 'users',
    label: 'Limit users page',
    help: 'Users who are not administrators manage only themselves and the users below them.',
    column: 'limit_users',
  },
];
/** The name of a switch in the settings. */
export const keyOf = (name: string): string => 'hierarchy.' + name;

/** The place of every account. */
export class UserTree {
  readonly names = new Map<Id, string>();
  readonly parents = new Map<Id, Id | null>();
  private readonly children = new Map<Id | null, Id[]>();

  private constructor(rows: Row[]) {
    for (const { id, parent_id: parent, name } of rows) {
      this.names.set(id as Id, name as string);
      this.parents.set(id as Id, parent as Id | null);
      this.children.set(parent as Id | null, [...(this.children.get(parent as Id | null) ?? []), id as Id]);
    }
  }

  static async read(backend: Backend): Promise<UserTree> {
    return new UserTree(await (await backend.system('users')).values('id', 'parent_id', 'name'));
  }

  /** The account at the top, or null. */
  get root(): Id | null {
    if (this.parents.has(ROOT) && !this.parents.get(ROOT)) {
      return ROOT;
    }
    return [...this.parents].find(([, parent]) => !parent)?.[0] ?? null;
  }

  /** The accounts below this one, at any depth. */
  below(pk: Id): Id[] {
    const found = new Set<Id>([pk]);
    const queue = [...(this.children.get(pk) ?? [])];
    for (const one of queue) {
      if (!found.has(one)) {
        found.add(one);
        queue.push(...(this.children.get(one) ?? []));
      }
    }
    return [...found].slice(1);
  }

  /** Whether the account's parent exists and isn't below it. */
  fits(pk: Id): boolean {
    const parent = this.parents.get(pk) ?? null;
    return parent === null || (this.parents.has(parent) && parent !== pk && !this.below(pk).includes(parent));
  }

  /** The accounts in the order of the tree. One whose parent is missing stands at the top. */
  shown(): Row[] {
    const rows = new Map<Id, Row>();
    const walk = (pk: Id, depth: number): void => {
      if (!rows.has(pk)) {
        rows.set(pk, { id: pk, name: this.names.get(pk), depth, indent: depth * 1.25 });
        this.children.get(pk)?.forEach((child) => walk(child, depth + 1));
      }
    };
    for (const [pk, parent] of this.parents) {
      if (parent === null || !this.parents.has(parent)) {
        walk(pk, 0);
      }
    }
    [...this.parents.keys()].forEach((pk) => walk(pk, 0)); // Those of a circle.
    return [...rows.values()];
  }
}

/** What the signed-in admin may do with accounts, roles, permissions and rows that have an owner. */
export class Hierarchy {
  readonly enabled: boolean;
  /** Whether the ranks and the tree limit this admin: everyone but administrators. */
  readonly restricts: boolean;
  private grown?: Promise<UserTree>;

  constructor(
    readonly backend: Backend,
    readonly settings: Settings,
    readonly actor: User,
    private readonly account: Row,
  ) {
    this.enabled = settings.get(keyOf('enable')) === '1';
    this.restricts = this.enabled && !actor.isAdministrator;
  }

  tree(): Promise<UserTree> {
    return (this.grown ??= UserTree.read(this.backend));
  }

  /** Whether a switch is on for the account of the row: its own value, or that of the panel. */
  allows(name: string, row: Row): boolean {
    const own = row[SWITCHES.find((one) => one.name === name)?.column as string] as boolean | null | undefined;
    return this.enabled && (own ?? this.settings.get(keyOf(name)) === '1');
  }

  // What flows up

  /** The IDs of the permissions of the accounts below, each with the names of those accounts, and the IDs of their roles. */
  async inherited(pk: Id): Promise<{ permissions: Map<Id, string[]>; roles: Set<Id> }> {
    const tree = await this.tree();
    const below = tree.below(pk);
    const permissions = new Map<Id, string[]>();
    if (below.length === 0) {
      return { permissions, roles: new Set() };
    }
    const [users, roles] = [await this.backend.system('users'), await this.backend.system('roles')];
    const skipped = (await roles.find('slug', ADMINISTRATOR))?.id as Id | undefined;
    const held = await users.related('roles', below);
    const rolesOf = (one: Id): Id[] => (held.get(String(one)) ?? []).filter((role) => role !== skipped);
    const flowing = new Set(below.flatMap(rolesOf));
    const [ofRole, own] = [await roles.related('permissions', [...flowing]), await users.related('permissions', below)];
    for (const one of below) {
      const all = [...(own.get(String(one)) ?? []), ...rolesOf(one).flatMap((role) => ofRole.get(String(role)) ?? [])];
      for (const permission of new Set(all)) {
        permissions.set(permission, [...(permissions.get(permission) ?? []), tree.names.get(one) as string]);
      }
    }
    return { permissions, roles: flowing };
  }

  /** Gives the signed-in admin what flows up from the accounts below. */
  async inherit(): Promise<void> {
    if (!this.restricts || !this.allows('permissions', this.account)) {
      return;
    }
    const { permissions, roles } = await this.inherited(this.actor.id);
    this.actor.inheritedRoles = roles;
    const missing = [...permissions.keys()].filter((one) => !this.actor.permissionIds.has(one));
    this.actor.permissions.push(...(await permissionsOf(this.backend, missing)));
    missing.forEach((one) => this.actor.permissionIds.add(one));
  }

  /** The accounts whose rows the admin reaches, or null for every row. */
  async owners(): Promise<Id[] | null> {
    if (!this.restricts) {
      return null;
    }
    return [this.actor.id, ...(this.allows('rows', this.account) ? (await this.tree()).below(this.actor.id) : [])];
  }

  /** The choices for the owner of a row. */
  async people(): Promise<Choice[]> {
    const tree = await this.tree();
    return byName(((await this.owners()) ?? [...tree.parents.keys()]).map((pk) => [pk, tree.names.get(pk) as string]));
  }

  // The ranks

  private async levels(tree: UserTree): Promise<(pk: Id) => number> {
    const [users, roles] = [await this.backend.system('users'), await this.backend.system('roles')];
    const { rows } = await roles.list({ perPage: 10_000, counted: false });
    const level = new Map(rows.map((row) => [row.id as Id, row.slug === ADMINISTRATOR ? Infinity : Number(row.level ?? 0)]));
    const held = await users.related('roles', [...tree.parents.keys()]);
    return (pk) => Math.max(0, ...(held.get(String(pk)) ?? []).map((one) => level.get(one) ?? 0));
  }

  /** The accounts that the admin sees on the page Users, or null for all. */
  async manageable(): Promise<Id[] | null> {
    if (!this.restricts || !this.allows('users', this.account)) {
      return null;
    }
    return [this.actor.id, ...(await this.tree()).below(this.actor.id)];
  }

  /** The test whether the admin may change an account. */
  async manager(): Promise<(pk: Id) => boolean> {
    if (!this.restricts) {
      return () => true;
    }
    const [ids, level] = [await this.manageable(), await this.levels(await this.tree())];
    return (pk) => pk === this.actor.id || (level(pk) < Infinity && level(pk) <= this.actor.level && (!ids || ids.includes(pk)));
  }

  /** A role below the admin's level. */
  canManageRole(slug: string, level: number): boolean {
    return !this.restricts || (slug !== ADMINISTRATOR && level < this.actor.level);
  }

  /** A role below the admin's level, or one of their own. */
  mayGiveRole(row: Row): boolean {
    return this.canManageRole(row.slug as string, Number(row.level ?? 0)) || this.actor.roleIds.includes(row.id as Id);
  }

  /** One that the admin has. */
  mayGivePermission(pk: Id): boolean {
    return !this.restricts || this.actor.permissionIds.has(pk);
  }

  // The place of an account

  /** Those who aren't administrators move only the accounts below them, because a parent gains the permissions of its children. */
  async possibleParents(row: Row | null): Promise<Choice[]> {
    const tree = await this.tree();
    const pk = row?.id as Id;
    if (row && (pk === tree.root || (this.restricts && !tree.below(this.actor.id).includes(pk)))) {
      const parent = row.parent_id as Id | null;
      return [[parent ?? '', (parent !== null && tree.names.get(parent)) || 'None (at the top)']];
    }
    const ids = this.restricts ? [this.actor.id, ...tree.below(this.actor.id)] : [...tree.parents.keys()];
    const hidden = row ? [pk, ...tree.below(pk)] : [];
    return byName(ids.filter((one) => !hidden.includes(one)).map((one) => [one, tree.names.get(one) as string]));
  }

  /** The parent of a new account. */
  async usualParent(): Promise<Id | null> {
    return this.restricts ? this.actor.id : (await this.tree()).root;
  }
}

export async function permissionsOf(backend: Backend, ids: Id[]): Promise<Permission[]> {
  if (ids.length === 0) {
    return [];
  }
  const { rows } = await (await backend.system('permissions')).list({ filters: [['id', ids]], perPage: 10_000, counted: false });
  return rows.map((p) => ({ slug: p.slug as string, httpMethod: (p.http_method as string) ?? '', httpPath: (p.http_path as string) ?? '' }));
}

function byName(pairs: Choice[]): Choice[] {
  const key = (pair: Choice): string => pair[1].toLowerCase();
  return pairs.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** The links to save: the chosen ones, and those that are there and that the admin may not take away. */
export function keepLinks(chosen: Id[], current: Id[], mayGive: (one: Id) => boolean, name: string, refused: string): Id[] {
  if (chosen.some((one) => !current.includes(one) && !mayGive(one))) {
    throw new Invalid({ [name]: refused });
  }
  return [...new Set([...chosen, ...current.filter((one) => !mayGive(one))])];
}

/** Puts the accounts below one that is about to be deleted one level up. */
export async function moveUp(backend: Backend, row: Row): Promise<void> {
  const [users, tree] = [await backend.system('users'), await UserTree.read(backend)];
  const parent = (row.parent_id as Id | null) || (tree.root === row.id ? null : tree.root);
  for (const [pk, above] of tree.parents) {
    if (above === row.id) {
      await users.update(pk, { parent_id: parent === pk ? null : parent });
    }
  }
}

// The settings above the list of users

/** What the template shows administrators above the list of users. */
export async function hierarchyPanel(ctx: Context): Promise<Row | null> {
  if (!ctx.user?.isAdministrator) {
    return null;
  }
  const [settings, tree] = [await ctx.settings(), await (await ctx.hierarchy()).tree()];
  const large = tree.parents.size > MAX_SHOWN;
  return {
    action: ctx.request.url('/auth/users/hierarchy'),
    users: ctx.request.url('/auth/users'),
    large,
    switches: SWITCHES.map(({ name, label, help }) => ({ name, label, help, on: settings.get(keyOf(name)) === '1' })),
    tree: large ? [] : tree.shown(),
  };
}

export async function saveHierarchy(admin: Admin, ctx: Context): Promise<PanelResponse> {
  if (!ctx.user?.isAdministrator) {
    throw new Stop(403, 'Permission denied', 'Only administrators change these settings.');
  }
  const values = SWITCHES.map(({ name }) => [keyOf(name), ctx.request.value(name)] as const);
  if (values.some(([, value]) => value !== '0' && value !== '1')) {
    ctx.session.problem = 'Choose On or Off for each setting.';
  } else {
    const settings = await ctx.settings();
    await admin.backend.transaction(async () => {
      for (const [key, value] of values) {
        await settings.save(key, value);
      }
    });
    ctx.session.notice = 'Hierarchy settings saved.';
  }
  ctx.dirty = true;
  return PanelResponse.redirect(ctx.request.url('/auth/users'));
}
