/** The change history: the old and new values of every row that admins change in the panel, and putting the old ones back. */
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { Admin, Context } from './admin';
import { isLink, Refused } from './files';
import type { Storage } from './files';
import { parse } from './forms';
import type { Form } from './forms';
import { INVALID_PARENT, UserTree } from './hierarchy';
import { PanelResponse, Stop } from './http';
import { escape, html } from './markup';
import { Resource } from './resource';
import { hashPassword } from './security';
import { isMasked, MASK } from './sensitive';
import { headline, Invalid, Limited } from './source';
import type { Backend, Choice, Id, Kind, Recording, Row, Source, SystemTable } from './source';
import { administrators, PLACED } from './system';

const LABELS: Record<string, string> = { created: 'Created', updated: 'Changed', deleted: 'Deleted', file: 'File deleted' };
const COLORS: Record<string, string> = { created: 'success', updated: 'info', deleted: 'danger', file: 'warning' };
/** Fields that change by themselves, or that mean nothing without a secret. */
const NEVER = ['updated_at', 'updatedAt', 'remember_token', 'two_factor_confirmed_at', 'two_factor_step'];
/** The folder of the deleted uploads in the trash. */
export const TRASH = 'admin-trash/';
const SYSTEM: [SystemTable, string][] = [
  ['users', 'User'], ['roles', 'Role'], ['permissions', 'Permission'], ['menu', 'Menu item'], ['settings', 'Panel setting'],
];

/** A table whose changes the history keeps. */
interface Tracked {
  source: Source;
  title: string;
  /** Fields with a password input. */
  secrets: Set<string>;
  resource?: Resource;
  /** The slug of the panel's own page for the table. */
  page: string;
}
type Tables = Map<string, Tracked>;

/** By table: the panel's own, those of the resources and of the rows in their forms, and those of `admin.track`. */
export async function trackedTables(admin: Admin): Promise<Tables> {
  const found: Tables = new Map();
  for (const [name, title] of SYSTEM) {
    const source = await admin.backend.system(name);
    const page = `auth/${name}`;
    const resource = name === 'users' && admin.storage ? await PLACED[page]?.(admin.backend, undefined, true) : undefined; // For the avatars.
    found.set(source.table, { source, title, secrets: new Set(name === 'users' ? ['password'] : []), resource, page });
  }
  const add = (source: Source, title: string, form?: Form, resource?: Resource): void => {
    const one = found.get(source.table) ?? { source, title, secrets: new Set<string>(), page: '' };
    found.set(source.table, one);
    one.resource ??= resource;
    if (!one.page && Object.keys(source.fields).length > Object.keys(one.source.fields).length) {
      one.source = source; // The one that knows more of the table's links.
    }
    form?.inputs.filter((input) => form.kind(input) === 'password').forEach((input) => one.secrets.add(input.name));
  };
  for (const resource of (await admin.ready()).values()) {
    if (!resource.history) {
      continue;
    }
    add(resource.source, resource.title, resource.form, resource);
    for (const { item, form } of resource.form.nested.values()) {
      if (item.node === 'hasMany') {
        const source = form.source as Source;
        add(source, item.label ?? headline(source.table), form);
      }
    }
  }
  for (const [table, { title, ...options }] of admin.moreTracked) {
    add(await admin.backend.source(table, options), title ?? headline(table));
  }
  return found;
}

/** The value as JSON holds it, in the same form in every edition. One that JSON can't hold counts as a secret. */
function encode(value: unknown, kind?: Kind): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (Buffer.isBuffer(value) || typeof value === 'function' || typeof value === 'symbol') {
    return MASK;
  }
  if (value instanceof Date) {
    return value.toISOString().slice(0, 19);
  }
  if (typeof value === 'bigint' || kind === 'decimal') {
    return String(value);
  }
  if (kind === 'datetime' && typeof value === 'string') {
    return value.replace(' ', 'T');
  }
  if (kind === 'integer' && typeof value === 'string' && Number.isSafeInteger(Number(value))) {
    return Number(value);
  }
  return value;
}

/** The kept values as the source takes them. Fields that the table no longer has are left out. */
async function decode(source: Source, values: Row): Promise<Row> {
  const found: Row = {};
  for (const [name, value] of Object.entries(values)) {
    const kind = Object.hasOwn(source.fields, name) ? source.fields[name]?.kind : undefined;
    if (!kind) {
      continue;
    }
    try {
      if (kind === 'many') {
        found[name] = (await source.labels(name, (value ?? []) as Id[])).map(([pk]) => pk); // Without rows that are gone.
      } else if (value !== null && ['integer', 'decimal', 'date', 'datetime', 'time'].includes(kind)) {
        const text = ['datetime', 'time'].includes(kind) ? String(value).replace(/(\.\d+)?(Z|[+-]\d\d:\d\d)?$/, '') : String(value);
        found[name] = parse(kind, text);
      } else {
        found[name] = value;
      }
    } catch (error) {
      throw error instanceof Refused ? new Invalid(`The old value of "${name}" no longer fits its field.`) : error;
    }
  }
  return found;
}

const usual = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([name]) => !NEVER.includes(name)));

const innermost = (source: Source): Source => (source instanceof Limited ? innermost(source.inner) : source);

function valuesOf(text: unknown): Row {
  try {
    const found = JSON.parse((text as string | null) ?? '{}') as unknown;
    return found && typeof found === 'object' && !Array.isArray(found) ? (found as Row) : {};
  } catch {
    return {};
  }
}

/** Writes what one request changes to the history, in the same transaction: a change that can't be kept isn't saved. */
export class Recorder implements Recording {
  readonly keepsFiles: boolean;
  rollbackOf: Id | null = null;
  private readonly batch = randomUUID();
  private readonly backend: Backend;

  private constructor(
    private readonly admin: Admin,
    private readonly ctx: Context,
    readonly log: Source,
    readonly tables: Tables,
  ) {
    this.backend = admin.backend;
    this.keepsFiles = admin.trash !== undefined;
  }

  static async of(admin: Admin, ctx: Context): Promise<Recorder> {
    return new Recorder(admin, ctx, await admin.backend.system('history'), await trackedTables(admin));
  }

  /** The values as JSON, without secrets. `row` is the whole row. */
  private kept(source: Source, values: Row, row: Row): string {
    const { mask } = this.admin;
    const secrets = this.tables.get(source.table)?.secrets;
    const kept = Object.entries(values).map(([name, value]) => {
      const there = value !== null && value !== undefined && value !== '';
      const hide = there && (secrets?.has(name) || (name === 'value' && mask.namesSecret(row)));
      return [name, hide ? MASK : mask.clean(name, encode(value, source.fields[name]?.kind))];
    });
    return JSON.stringify(Object.fromEntries(kept));
  }

  private async write(action: string, table: string, pk: Id, old: string | null, now: string | null): Promise<void> {
    const { request, user } = this.ctx;
    await this.log.createRow({
      batch: this.batch,
      user_id: user?.id ?? null,
      user_name: user?.name.slice(0, 255) ?? null,
      ip: request.ip.slice(0, 45),
      path: `${request.method} ${(request.base + request.path).replace(/^\/+|\/+$/g, '')}`.slice(0, 255),
      action,
      subject_type: table.slice(0, 190),
      subject_id: String(pk).slice(0, 190),
      old_values: old,
      new_values: now,
      rollback_of: this.rollbackOf,
    });
  }

  async create(given: Source, values: Row): Promise<Id> {
    const source = innermost(given);
    if (!this.tables.has(source.table)) {
      return source.createRow(values);
    }
    return this.backend.transaction(async () => {
      const pk = await source.createRow(values);
      await this.added(source, pk);
      return pk;
    });
  }

  restore(source: Source, values: Row): Promise<void> {
    return this.backend.transaction(async () => {
      await source.restoreRow(values);
      await this.added(source, values[source.pk] as Id);
    });
  }

  private async added(source: Source, pk: Id): Promise<void> {
    const row = (await source.get(pk)) ?? {};
    await this.write('created', source.table, pk, null, this.kept(source, usual(row), row));
  }

  async update(given: Source, pk: Id, values: Row): Promise<void> {
    const source = innermost(given);
    if (!this.tables.has(source.table)) {
      return source.updateRow(pk, values);
    }
    return this.backend.transaction(async () => {
      const before = await source.get(pk);
      await source.updateRow(pk, values);
      const after = await source.get(pk);
      if (before && after) {
        await this.changed(source, pk, before, after, Object.keys(values));
      }
    });
  }

  private async changed(source: Source, pk: Id, before: Row, after: Row, names: string[]): Promise<void> {
    const changed = names.filter((name) => !NEVER.includes(name) && !isDeepStrictEqual(before[name], after[name]));
    if (changed.length > 0) {
      const [old, now] = [before, after].map((row) => this.kept(source, Object.fromEntries(changed.map((name) => [name, row[name]])), row));
      await this.write('updated', source.table, pk, old as string, now as string);
    }
  }

  async swap(given: Source, pk: Id, name: string, old: unknown, value: unknown): Promise<boolean> {
    const source = innermost(given);
    return this.backend.transaction(async () => {
      const done = await source.swapRow(pk, name, old, value);
      if (done && this.tables.has(source.table)) {
        await this.changed(source, pk, { [name]: old }, { [name]: value }, [name]);
      }
      return done;
    });
  }

  async delete(given: Source, pk: Id): Promise<void> {
    const source = innermost(given);
    if (!this.tables.has(source.table)) {
      return source.deleteRow(pk);
    }
    return this.backend.transaction(async () => {
      const row = await source.get(pk);
      await source.deleteRow(pk);
      if (row) {
        await this.write('deleted', source.table, pk, this.kept(source, usual(row), row), null);
      }
    });
  }

  /** Moves a deleted upload to the trash, so that a rollback can put it back. */
  async trash(storage: Storage, path: string): Promise<void> {
    const data = await storage.read(path);
    if (data) {
      const kept = await (this.admin.trash as Storage).save(`${TRASH}${randomBytes(16).toString('hex')}-${path.split('/').at(-1)}`, data);
      await this.write('file', 'file', path, JSON.stringify({ path, trash_path: kept }), null);
    }
    await storage.delete(path);
  }
}

// Rolling back

const number = (text: string): string | null => {
  const [, sign, whole, digits = ''] = /^(-?)0*(\d+)(?:\.(\d*))?$/.exec(text) ?? [];
  return whole === undefined ? null : `${sign}${whole}.${digits.replace(/0+$/, '')}`;
};
const moment = (text: string): number => (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(text) ? Date.parse(text.replace(' ', 'T')) : NaN);

/** Whether a field still has the value that the history kept. A database may drop the fraction of a second, or add zeros. */
function same(now: unknown, then: unknown): boolean {
  if (isDeepStrictEqual(now, then)) {
    return true;
  }
  if (Array.isArray(now) && Array.isArray(then)) {
    return isDeepStrictEqual(now.map(String).sort(), then.map(String).sort());
  }
  if ([now, then].some((one) => one === null || typeof one === 'boolean' || typeof one === 'object')) {
    return false;
  }
  const [left, right] = [String(now), String(then)];
  return left === right || Math.abs(moment(left) - moment(right)) < 1000 || (number(left) !== null && number(left) === number(right));
}

/** Puts the old values of some changes back: all of them, or none. */
class Rollback {
  /** What couldn't be put back, such as a password. */
  readonly notes: string[] = [];
  private readonly changes: Row[];
  private readonly unused: string[] = [];

  constructor(
    private readonly admin: Admin,
    private readonly ctx: Context,
    private readonly recorder: Recorder,
    changes: Row[],
  ) {
    this.changes = [...changes].sort((a, b) => Number(b.id) - Number(a.id));
  }

  private table(change: Row): Tracked {
    const found = this.recorder.tables.get(change.subject_type as string);
    if (!found) {
      throw new Invalid(`The panel doesn't keep changes of "${change.subject_type}" now.`);
    }
    return found;
  }

  /** What changed again after the changes, which a rollback would overwrite. */
  async conflicts(): Promise<string[]> {
    const found: string[] = [];
    /** The rows and fields that a newer change of the same rollback puts back first. */
    const seen = new Set<string>();
    for (const change of this.changes) {
      const key = (...more: string[]): string => JSON.stringify([change.subject_type, change.subject_id, ...more]);
      if (change.action === 'deleted') {
        seen.add(key());
      }
      if (change.action === 'file' || seen.has(key())) {
        continue;
      }
      const { source } = this.table(change);
      const label = titleOf(this.recorder.tables, change);
      const now = await source.get(change.subject_id as Id);
      if (!now) {
        found.push(`${label} no longer exists.`);
        seen.add(key());
        continue;
      }
      for (const [name, value] of Object.entries(valuesOf(change.new_values))) {
        const known = Object.hasOwn(now, name) && !NEVER.includes(name) && !isMasked(value);
        if (known && !seen.has(key(name)) && !same(encode(now[name], source.fields[name]?.kind), value)) {
          found.push(`${label}: ${name}`);
        }
        seen.add(key(name));
      }
    }
    return found;
  }

  async run(): Promise<void> {
    const { recorder } = this;
    const { backend, storage, trash } = this.admin;
    const put: string[] = [];
    try {
      await backend.transaction(async () => {
        for (const change of this.changes) {
          // Of two rollbacks at the same time, one stops here.
          if (!(await recorder.log.swapRow(change.id as Id, 'rolled_back_at', null, backend.now()))) {
            throw new Invalid('This was already rolled back.');
          }
          recorder.rollbackOf = change.id as Id;
          await (change.action === 'file' ? this.putFile(change, put) : this.putRow(change));
        }
        if ((await administrators(backend)).length === 0) {
          throw new Invalid('No administrator would be left.');
        }
      });
    } catch (error) {
      for (const path of put) {
        await storage?.delete(path);
      }
      throw error;
    } finally {
      recorder.rollbackOf = null;
    }
    for (const path of new Set(this.unused)) {
      if (storage && trash && !put.includes(path) && !isLink(path)) {
        try {
          await recorder.trash(storage, path);
        } catch (error) {
          console.warn(`Super Admin: the file ${path} wasn't moved to the trash.`, error);
        }
      }
    }
  }

  private async putFile(change: Row, put: string[]): Promise<void> {
    const kept = valuesOf(change.old_values);
    const { storage, trash } = this.admin;
    const path = String(kept.path);
    const data = await trash?.read(String(kept.trash_path));
    if (!storage || !data) {
      throw new Invalid(`The deleted file ${path} is no longer in the trash.`);
    }
    if (await storage.read(path)) {
      throw new Invalid(`Another file is now at ${path}.`);
    }
    const saved = await storage.save(path, data);
    put.push(saved);
    if (saved !== path) {
      throw new Invalid(`The storage can't put a file back at ${path}.`);
    }
  }

  private async putRow(change: Row): Promise<void> {
    const { backend } = this.admin;
    const table = this.table(change);
    const { source } = table;
    const label = titleOf(this.recorder.tables, change);
    const [old, made] = [valuesOf(change.old_values), valuesOf(change.new_values)];
    const users = table.page === 'auth/users';
    const now = await source.get(change.subject_id as Id);
    if (change.action === 'deleted') {
      if (now) {
        throw new Invalid(`${label} already exists again.`);
      }
      for (const name of Object.keys(old).filter((one) => isMasked(old[one]))) {
        delete old[name];
        if (users && name === 'password') {
          old[name] = await hashPassword(randomBytes(32).toString('base64url'));
          this.notes.push(`${label} has a random password now. Set a new one before the user logs in.`);
        } else {
          this.notes.push(`${label}: "${name}" is a secret and was never stored, so it is empty now.`);
        }
      }
      this.checkFiles(table, label, old);
      await this.recorder.restore(source, await decode(source, old));
    } else if (!now) {
      throw new Invalid(`${label} no longer exists.`);
    } else if (change.action === 'created') {
      if (users && change.subject_id === String(this.ctx.user?.id)) {
        throw new Invalid("You can't roll back the creation of your own account.");
      }
      await (await PLACED[table.page]?.(backend, await this.ctx.hierarchy()))?.deleting?.(now);
      await source.delete(now[source.pk] as Id);
      await this.forget(table, now, {});
    } else if (change.action === 'updated') {
      for (const name of Object.keys(old).filter((one) => isMasked(old[one]) || isMasked(made[one]))) {
        delete old[name];
        this.notes.push(`${label}: "${name}" is a secret and was never stored, so it keeps its current value.`);
      }
      this.checkFiles(table, label, old);
      if (Object.keys(old).length > 0) {
        await source.update(now[source.pk] as Id, await decode(source, old));
      }
      await this.forget(table, now, old);
    } else {
      throw new Invalid(`The panel can't roll back a change of the kind "${change.action}".`);
    }
    if (users && Object.hasOwn(old, 'parent_id') && !(await UserTree.read(backend)).fits((now ?? old).id as Id)) {
      throw new Invalid(INVALID_PARENT);
    }
  }

  /** Remembers the files that the row had and nothing needs now. */
  private async forget({ resource }: Tracked, before: Row, after: Row): Promise<void> {
    if (resource) {
      const none = Object.fromEntries(resource.form.uploads.map(({ name }) => [name, null]));
      this.unused.push(...(await resource.unused(before, Object.keys(after).length > 0 ? after : none)));
    }
  }

  private checkFiles({ resource }: Tracked, label: string, values: Row): void {
    if (!this.admin.trash && resource?.form.uploads.some(({ name }) => [values[name]].flat().some(Boolean))) {
      this.notes.push(`${label}: this panel has no trash, so a file that was deleted is gone.`);
    }
  }
}

// The pages

/** Names the row of a change, such as `Posts #3`. */
function titleOf(tables: Tables, change: Row): string {
  if (change.action === 'file') {
    return String(valuesOf(change.old_values).path ?? change.subject_id);
  }
  return `${tables.get(change.subject_type as string)?.title ?? change.subject_type} #${change.subject_id}`;
}

const labelOf = (change: Row): string => LABELS[change.action as string] ?? String(change.action);

function textOf(value: unknown): string {
  if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) {
    return '—';
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** The values before and after, for the page of a change. */
async function rowsOf(change: Row, source: Source | undefined): Promise<Row[]> {
  if (change.action === 'file') {
    return [{ field: 'file', old: titleOf(new Map(), change), new: '—' }];
  }
  const [old, now] = [valuesOf(change.old_values), valuesOf(change.new_values)];
  const shown = async (values: Row, name: string): Promise<string> => {
    const value: unknown = values[name];
    if (Array.isArray(value) && value.length > 0 && source?.fields[name]?.kind === 'many') {
      const known = new Map((await source.labels(name, value as Id[])).map(([pk, label]) => [String(pk), label]));
      return value.map((pk) => known.get(String(pk)) ?? `#${pk}`).join(', ');
    }
    return textOf(value);
  };
  const rows: Row[] = [];
  for (const name of Object.keys({ ...old, ...now })) {
    rows.push({ field: name, old: await shown(old, name), new: await shown(now, name) });
  }
  return rows;
}

/** The list of the changes. */
export async function historyResource(admin: Admin): Promise<Resource> {
  const tables = await trackedTables(admin);
  const fields = (row: Row): string => {
    const names = row.action === 'updated' ? Object.keys(valuesOf(row.new_values)).join(', ') : ''; // Others have every field.
    return names.length <= 60 ? names : names.slice(0, 59) + '…';
  };
  return new Resource(await admin.backend.system('history'), 'auth/history', {
    title: 'Change history',
    readOnly: true,
    list: [
      'id',
      { name: 'created_at', label: 'When' },
      { name: 'user_name', label: 'Who' },
      {
        name: 'action',
        label: 'Change',
        display: (row) => html(`<span class="badge bg-${COLORS[row.action as string] ?? 'primary'}">${escape(labelOf(row))}</span>`),
      },
      { name: 'record', label: 'Record', display: (row) => titleOf(tables, row) },
      { name: 'fields', label: 'Changed fields', display: fields },
      { name: 'ip', label: 'IP' },
      { name: 'state', label: 'State', display: (row) => (row.rolled_back_at ? 'Rolled back' : row.rollback_of ? `Rollback of #${row.rollback_of}` : '') },
    ],
    show: ['id'],
    search: ['user_name', 'subject_id', 'ip'],
    filters: [
      { name: 'user_name', label: 'Who' },
      { name: 'action', kind: 'equal', label: 'Change', options: Object.entries(LABELS) },
      { name: 'subject_type', kind: 'equal', label: 'Model', options: [...tables].map(([table, { title }]): Choice => [table, title]) },
      { name: 'subject_id', kind: 'equal', label: 'Record ID' },
      { name: 'created_at', label: 'When' },
    ],
  });
}

/** One change, and its rollback. */
export async function historyPage(admin: Admin, ctx: Context, pk: string, rest: string[]): Promise<PanelResponse> {
  const { request } = ctx;
  const history = await admin.backend.system('history');
  const change = await history.get(pk);
  if (!change) {
    throw new Stop(404, 'Change not found', 'It may have been deleted.');
  }
  if (rest.length === 0 && request.method === 'GET') {
    return show(admin, ctx, change);
  }
  if (rest.length !== 1 || rest[0] !== 'rollback' || request.method !== 'POST') {
    throw new Stop(404, 'Page not found', 'The panel has no page with this address.');
  }
  const scope = request.value('scope');
  if (scope !== 'entry' && scope !== 'batch') {
    return show(admin, ctx, change, { error: 'Choose what to roll back.' });
  }
  const open = (await batchOf(history, change)).filter((one) => !one.rolled_back_at);
  const changes = scope === 'batch' ? open : change.rolled_back_at ? [] : [change, ...filesOf(change, open)];
  if (changes.length === 0) {
    return show(admin, ctx, change, { error: 'This was already rolled back.' });
  }
  const rollback = new Rollback(admin, ctx, ctx.recorder ?? (await Recorder.of(admin, ctx)), changes);
  try {
    const conflicts = request.value('confirmed') === '1' ? [] : await rollback.conflicts();
    if (conflicts.length > 0) {
      return show(admin, ctx, change, { conflicts, scope });
    }
    await rollback.run();
  } catch (error) {
    if (!(error instanceof Invalid)) {
      throw error;
    }
    return show(admin, ctx, change, { error: `Nothing was rolled back. ${error.message}` });
  }
  ctx.session.notice = ['Rolled back.', ...rollback.notes].join(' ').slice(0, 500);
  ctx.dirty = true;
  return PanelResponse.redirect(request.url(`/auth/history/${change.id}`));
}

/** The changes of the same request, oldest first. */
async function batchOf(history: Source, change: Row): Promise<Row[]> {
  return (await history.list({ filters: [['batch', change.batch]], sort: 'id', perPage: 10_000, counted: false })).rows;
}

/** The uploads that the same request deleted and that the change names, so that rolling back a row brings its files back too. */
function filesOf(change: Row, open: Row[]): Row[] {
  const texts = (value: unknown): unknown[] => (value && typeof value === 'object' ? Object.values(value).flatMap(texts) : [value]);
  const old = texts(valuesOf(change.old_values));
  return open.filter((one) => one.action === 'file' && one.id !== change.id && old.includes(titleOf(new Map(), one)));
}

async function show(admin: Admin, ctx: Context, change: Row, more: { error?: string; conflicts?: string[]; scope?: string } = {}): Promise<PanelResponse> {
  const { error = '', conflicts = [], scope = '' } = more;
  const [tables, address] = [await trackedTables(admin), ctx.request.url('/auth/history')];
  const batch = await batchOf(await admin.backend.system('history'), change);
  const page = {
    title: `${labelOf(change)}: ${titleOf(tables, change)}`,
    error,
    back: address,
    action: `${address}/${change.id}/rollback`,
    when: change.created_at ?? '',
    who: change.user_name || '—',
    ip: change.ip,
    path: change.path,
    rolled_back: change.rolled_back_at ?? '',
    rollback_of: change.rollback_of ?? '',
    undone: `${address}/${change.rollback_of}`,
    rows: await rowsOf(change, tables.get(change.subject_type as string)?.source),
    batch: batch.map((one) => ({ name: `${labelOf(one)}: ${titleOf(tables, one)}`, url: `${address}/${one.id}`, current: one.id === change.id })),
    all: batch.some((one) => !one.rolled_back_at),
    conflicts,
    scope,
  };
  return admin.render(ctx, 'history.html', page, error ? 422 : 200, 'auth/history/show');
}

// The command

/** Deletes the changes older than this many days, with their files in the trash. Those can't be rolled back any more. */
export async function pruneHistory(admin: Admin, days: number): Promise<number> {
  const history = await admin.backend.system('history');
  const before = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  for (let count = 0; ; ) {
    const { rows } = await history.list({ filters: [['created_at', '<', before]], sort: 'id', perPage: 500, counted: false });
    if (rows.length === 0) {
      return count;
    }
    for (const row of rows) {
      const path = row.action === 'file' ? valuesOf(row.old_values).trash_path : undefined;
      try {
        await (path && admin.trash?.delete(String(path)));
      } catch (error) {
        console.warn(`Super Admin: the file ${path} stays in the trash.`, error);
      }
    }
    await history.purge(rows.map((row) => row.id as Id));
    count += rows.length;
  }
}
