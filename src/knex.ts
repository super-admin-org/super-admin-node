/**
 * Tables read and written through Knex. It works beside any ORM (Prisma, TypeORM, Sequelize, Drizzle),
 * because it uses the database and not the ORM's models.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Knex } from 'knex';

import { Invalid, MAX_CHOICES, Source } from './source';
import type { Backend, Field, Id, Kind, Many, Operator, Query, Relation, Row, SourceOptions, SystemTable } from './source';

const REFUSED = 'The database refused this: a value is already in use, or other rows need this row.';

/** Now, in UTC, as the panel's tables hold it in every edition. */
const now = (): string => new Date().toISOString().slice(0, 19).replace('T', ' ');

function kindOf(type: string): Kind {
  const kinds: [RegExp, Kind][] = [
    [/^(bool|boolean|bit|tinyint)/, 'boolean'],
    [/^(small|medium|big)?int|serial/, 'integer'],
    [/numeric|decimal|number|float|real|double|money/, 'decimal'],
    [/timestamp|datetime/, 'datetime'],
    [/^date/, 'date'],
    [/^time/, 'time'],
    [/json/, 'json'],
    [/text|clob/, 'text'],
  ];
  return kinds.find(([pattern]) => pattern.test(type.toLowerCase()))?.[1] ?? 'string';
}

/** A column's default as a form shows it. Defaults that the database works out, such as now(), are left to it. */
function defaultOf(value: unknown, kind: Kind): string | boolean | undefined {
  if (value === null || value === undefined || value === 'NULL' || !['string', 'integer', 'decimal', 'boolean'].includes(kind)) {
    return undefined;
  }
  const raw = String(value).replace(/^\(+(.*?)\)+$/, '$1');
  const quoted = /^b?'(.*)'(::[\w ]+)?$/s.exec(raw);
  const text = quoted ? (quoted[1] as string).replaceAll("''", "'") : raw;
  if (kind === 'boolean') {
    return ['1', 'true', 't'].includes(text.toLowerCase());
  }
  if (kind !== 'string') {
    return /^-?\d+(\.\d+)?$/.test(text) ? text : undefined;
  }
  return quoted || !/[():]/.test(text) ? text : undefined;
}

const two = (number: number): string => String(number).padStart(2, '0');

/** Drivers give dates as Date objects in local time. The panel shows and sends them as text. */
function dateText(value: unknown, kind: Kind): unknown {
  const date = typeof value === 'number' ? new Date(value) : value;
  if (!(date instanceof Date)) {
    return typeof value === 'string' && kind === 'datetime' ? value.replace('T', ' ').replace(/\.\d+Z?$/, '') : value;
  }
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return kind === 'date' ? day : `${day} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

/** Whether the database refused the data, as opposed to being broken or out of reach. */
function isRefusal(error: unknown): boolean {
  const { code, errno, number } = error as { code?: string; errno?: number; number?: number };
  const text = String(code ?? '');
  return (
    text.startsWith('SQLITE_CONSTRAINT') || // SQLite
    /^2[23]\d\w{2}$/.test(text) || // PostgreSQL
    [1048, 1062, 1264, 1366, 1406, 1451, 1452, 3819].includes(errno ?? 0) || // MySQL
    [515, 547, 2601, 2627, 8152].includes(number ?? 0) // SQL Server
  );
}

const LIKE = "lower(??) like lower(?) escape '!'";

function pattern(op: 'contains' | 'starts' | 'ends', value: unknown): string {
  const text = String(value).replace(/[!%_[]/g, '!$&');
  return (op === 'starts' ? '' : '%') + text + (op === 'ends' ? '' : '%');
}

class KnexSource extends Source {
  readonly pk: string;
  readonly fields: Record<string, Field> = {};
  private readonly relations: Record<string, Relation>;
  private readonly many: Record<string, Many>;

  constructor(
    private readonly backend: KnexBackend,
    readonly table: string,
    columns: Record<string, Knex.ColumnInfo>,
    options: SourceOptions,
  ) {
    super();
    this.pk = options.pk ?? 'id';
    this.relations = options.relations ?? {};
    this.many = options.many ?? {};
    if (!columns[this.pk]) {
      throw new Error(`Super Admin: the table "${table}" doesn't exist or has no column "${this.pk}".`);
    }
    for (const [name, info] of Object.entries(columns)) {
      const kind = options.kinds?.[name] ?? (this.relations[name] ? 'relation' : kindOf(info.type));
      const maxLength = Number(info.maxLength);
      this.fields[name] = {
        name,
        kind,
        nullable: info.nullable,
        hasDefault: info.defaultValue !== null && info.defaultValue !== undefined && info.defaultValue !== 'NULL',
        maxLength: maxLength > 0 && ['string', 'text', 'email', 'url'].includes(kind) ? maxLength : undefined,
        default: defaultOf(info.defaultValue, kind),
        editable: name !== this.pk && !['created_at', 'updated_at', 'createdAt', 'updatedAt'].includes(name),
      };
    }
    for (const name of Object.keys(this.relations)) {
      if (!this.fields[name]) {
        throw new Error(`Super Admin: the table "${table}" has no column "${name}" for the relation.`);
      }
    }
    for (const name of Object.keys(this.many)) {
      this.fields[name] = { name, kind: 'many', nullable: true, hasDefault: false, editable: true };
    }
  }

  private get rows(): Knex.QueryBuilder {
    return this.backend.query(this.table);
  }

  private out(row: Row): Row {
    const result: Row = {};
    for (const { name, kind } of Object.values(this.fields)) {
      let value: unknown = row[name];
      if (kind === 'many') {
        continue;
      }
      if (value !== null && value !== undefined) {
        if (kind === 'boolean') {
          value = Buffer.isBuffer(value) ? value[0] === 1 : Boolean(Number(value));
        } else if (kind === 'datetime' || kind === 'date') {
          value = dateText(value, kind);
        } else if (kind === 'json' && typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch {
            // The driver parsed it already: it is a JSON text.
          }
        }
      }
      result[name] = value ?? null;
    }
    return result;
  }

  private in(values: Row): Row {
    return Object.fromEntries(
      Object.entries(values)
        .filter(([name]) => !this.many[name])
        .map(([name, value]) => [name, this.fields[name]?.kind === 'json' && value !== null ? JSON.stringify(value) : value]),
    );
  }

  private stamp(names: string[]): Row {
    return Object.fromEntries(names.filter((name) => this.fields[name]?.kind === 'datetime').map((name) => [name, now()]));
  }

  private filtered(query: Query): Knex.QueryBuilder {
    const found = this.rows;
    if (query.search && query.searchFields?.length) {
      const fields = query.searchFields;
      void found.where((group) => {
        for (const name of fields) {
          void group.orWhereRaw(LIKE, [name, pattern('contains', query.search)]);
        }
      });
    }
    for (const filter of query.filters ?? []) {
      const [name, op, value] = filter.length === 3 ? filter : ([filter[0], Array.isArray(filter[1]) ? 'in' : '=', filter[1]] as const);
      this.condition(found, name, op, value);
    }
    return found;
  }

  private condition(found: Knex.QueryBuilder, name: string, op: Operator, value: unknown): void {
    if (op === 'in' && name === this.pk && this.fields[name]?.kind === 'integer') {
      value = (value as unknown[]).filter((one) => /^-?\d{1,15}$/.test(String(one))); // The IDs may come from a form.
    }
    if (op === 'contains' || op === 'starts' || op === 'ends') {
      void found.whereRaw(LIKE, [name, pattern(op, value)]);
    } else if (op === 'in') {
      void found.whereIn(name, value as string[]);
    } else if (op === 'not in') {
      void found.where((group) => void group.whereNotIn(name, value as string[]).orWhereNull(name));
    } else if (op === '!=' && value !== null) {
      void found.where((group) => void group.whereNot(name, value as string).orWhereNull(name));
    } else if (value === null) {
      void (op === '!=' ? found.whereNotNull(name) : found.whereNull(name));
    } else {
      void found.where(name, op, value as string);
    }
  }

  private async reading<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (isRefusal(error)) {
        throw new Invalid("The database can't compare with this value.");
      }
      throw error;
    }
  }

  sum(name: string, query: Query): Promise<number | string | null> {
    return this.reading(async () => {
      const [found] = (await this.filtered(query).sum({ total: name })) as { total: number | string | null }[];
      return found?.total ?? null;
    });
  }

  list(query: Query): Promise<{ rows: Row[]; total: number }> {
    return this.reading(() => this.page(query));
  }

  private async page(query: Query): Promise<{ rows: Row[]; total: number }> {
    const found = this.filtered(query);
    const [counted] = query.counted === false ? [] : ((await found.clone().count({ total: '*' })) as { total: number | string }[]);
    const sort = query.sort || this.pk;
    void found.orderBy(sort, query.descending ? 'desc' : 'asc');
    if (sort !== this.pk) {
      void found.orderBy(this.pk);
    }
    const perPage = query.perPage ?? 20;
    const rows = (await found.select(`${this.table}.*`).limit(perPage).offset(((query.page ?? 1) - 1) * perPage)) as Row[];
    return { rows: rows.map((row) => this.out(row)), total: Number(counted?.total ?? 0) };
  }

  async values(...names: string[]): Promise<Row[]> {
    return ((await this.rows.select(names).orderBy(this.pk)) as Row[]).map((row) => {
      const all = this.out(row);
      return Object.fromEntries(names.map((name) => [name, all[name]]));
    });
  }

  override async count(): Promise<number> {
    const [counted] = (await this.rows.count({ total: '*' })) as { total: number | string }[];
    return Number(counted?.total ?? 0);
  }

  async get(pk: Id): Promise<Row | null> {
    const kind = this.fields[this.pk]?.kind;
    if (kind === 'integer' && !/^-?\d{1,15}$/.test(String(pk))) {
      return null;
    }
    let row: Row | undefined;
    try {
      row = (await this.rows.where(this.pk, pk).first()) as Row | undefined;
    } catch (error) {
      if (isRefusal(error)) {
        return null; // The text can't be an ID of this column's type.
      }
      throw error;
    }
    if (!row) {
      return null;
    }
    const result = this.out(row);
    for (const name of Object.keys(this.many)) {
      result[name] = (await this.related(name, [result[this.pk] as Id])).get(String(result[this.pk])) ?? [];
    }
    return result;
  }

  private async write<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(work);
    } catch (error) {
      if (isRefusal(error)) {
        throw new Invalid(REFUSED);
      }
      throw error;
    }
  }

  private async link(pk: Id, values: Row): Promise<void> {
    for (const [name, { through, from, to }] of Object.entries(this.many)) {
      const ids = values[name] as Id[] | undefined;
      if (!ids) {
        continue;
      }
      await this.backend.query(through).where(from, pk).delete();
      if (ids.length > 0) {
        await this.backend.query(through).insert(ids.map((id) => ({ [from]: pk, [to]: id })));
      }
    }
  }

  createRow(values: Row): Promise<Id> {
    return this.write(async () => {
      const row = { ...this.stamp(['created_at', 'updated_at', 'createdAt', 'updatedAt']), ...this.in(values) };
      const insert = this.rows.insert(row);
      const [made] = (await (this.backend.returnsIds ? insert.returning(this.pk) : insert)) as (Id | Row)[];
      const pk = (values[this.pk] ?? (typeof made === 'object' ? made[this.pk] : made)) as Id;
      await this.link(pk, values);
      return pk;
    });
  }

  updateRow(pk: Id, values: Row): Promise<void> {
    return this.write(async () => {
      const row = { ...this.stamp(['updated_at', 'updatedAt']), ...this.in(values) };
      if (Object.keys(row).length > 0) {
        await this.rows.where(this.pk, pk).update(row);
      }
      await this.link(pk, values);
    });
  }

  async swapRow(pk: Id, name: string, old: unknown, value: unknown): Promise<boolean> {
    const found = this.rows.where(this.pk, pk);
    this.condition(found, name, '=', old);
    return (await found.update({ [name]: value })) === 1;
  }

  deleteRow(pk: Id): Promise<void> {
    return this.write(async () => {
      for (const { through, from } of Object.values(this.many)) {
        await this.backend.query(through).where(from, pk).delete();
      }
      await this.rows.where(this.pk, pk).delete();
    });
  }

  async purge(ids: Id[]): Promise<void> {
    await this.rows.whereIn(this.pk, ids).delete();
  }

  private pointed(name: string): Required<Relation> {
    const { table, label = 'name', key = 'id' } = (this.relations[name] ?? this.many[name]) as Relation;
    return { table, label, key };
  }

  async choices(name: string): Promise<[Id, string][]> {
    const { table, label, key } = this.pointed(name);
    const rows = (await this.backend.query(table).select({ key, label }).orderBy(label).limit(MAX_CHOICES)) as Row[];
    return rows.map((row) => [row.key as Id, String(row.label)]);
  }

  async labels(name: string, ids: Id[]): Promise<[Id, string][]> {
    const { table, label, key } = this.pointed(name);
    const columns = await this.backend.columns(table);
    const wanted = kindOf(columns[key]?.type ?? '') === 'integer' ? ids.filter((id) => /^-?\d{1,9}$/.test(String(id))) : ids;
    if (wanted.length === 0) {
      return [];
    }
    try {
      const rows = (await this.backend.query(table).select({ key, label }).whereIn(key, wanted).orderBy(label)) as Row[];
      return rows.map((row) => [row.key as Id, String(row.label)]);
    } catch (error) {
      if (isRefusal(error)) {
        return [];
      }
      throw error;
    }
  }

  async related(name: string, ids: Id[]): Promise<Map<string, Id[]>> {
    const { through, from, to } = this.many[name] as Many;
    const found = new Map<string, Id[]>();
    if (ids.length === 0) {
      return found;
    }
    const pairs = (await this.backend.query(through).select({ from, to }).whereIn(from, ids).orderBy(to)) as Row[];
    for (const pair of pairs) {
      const key = String(pair.from);
      found.set(key, [...(found.get(key) ?? []), pair.to as Id]);
    }
    return found;
  }
}

const roleMany = (through: string, from: string): Many => ({ table: 'admin_roles', through, from, to: 'role_id' });
const permissionMany = (through: string, from: string): Many => ({ table: 'admin_permissions', through, from, to: 'permission_id' });

const SYSTEM: Record<SystemTable, [string, SourceOptions]> = {
  users: [
    'admin_users',
    { many: { roles: roleMany('admin_role_users', 'user_id'), permissions: permissionMany('admin_user_permissions', 'user_id') } },
  ],
  roles: ['admin_roles', { many: { permissions: permissionMany('admin_role_permissions', 'role_id') } }],
  permissions: ['admin_permissions', {}],
  menu: ['admin_menu', { many: { roles: roleMany('admin_role_menu', 'menu_id') } }],
  operation_log: ['admin_operation_log', {}],
  settings: ['admin_settings', {}],
  history: ['admin_change_history', {}],
  config: ['admin_config', {}],
};

export class KnexBackend implements Backend {
  /** Whether an insert can return the new ID. MySQL gives it without being asked. */
  readonly returnsIds: boolean;
  private readonly open = new AsyncLocalStorage<Knex.Transaction>();
  private readonly known = new Map<string, Promise<Record<string, Knex.ColumnInfo>>>();
  private readonly own = new Map<string, Promise<Source>>();

  constructor(readonly knex: Knex) {
    this.returnsIds = !/mysql|maria/.test(String(knex.client.config.client?.name ?? knex.client.config.client));
  }

  /** A query on the table, in the open transaction when there is one. */
  query(table: string): Knex.QueryBuilder {
    return (this.open.getStore() ?? this.knex)(table);
  }

  columns(table: string): Promise<Record<string, Knex.ColumnInfo>> {
    let found = this.known.get(table);
    if (!found) {
      found = this.read(table).catch((error: unknown) => {
        this.known.delete(table);
        throw error;
      });
      this.known.set(table, found);
    }
    return found;
  }

  private async read(table: string): Promise<Record<string, Knex.ColumnInfo>> {
    const info = (await this.query(table).columnInfo()) as unknown as Record<string, Knex.ColumnInfo>;
    if (this.returnsIds || Object.keys(info).length === 0) {
      return info;
    }
    // MySQL gives the columns in any order. Lists and forms want the table's.
    const [columns] = (await (this.open.getStore() ?? this.knex).raw('show columns from ??', [table])) as [{ Field: string }[]];
    return Object.fromEntries(columns.map(({ Field }) => [Field, info[Field] as Knex.ColumnInfo]));
  }

  async source(table: string, options: SourceOptions = {}): Promise<Source> {
    return new KnexSource(this, table, await this.columns(table), options);
  }

  system(name: SystemTable): Promise<Source> {
    let source = this.own.get(name);
    if (!source) {
      const [table, options] = SYSTEM[name];
      source = this.source(table, options).catch((error: unknown) => {
        this.own.delete(name);
        this.known.delete(table);
        throw error;
      });
      this.own.set(name, source);
    }
    return source;
  }

  transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.open.getStore() ? work() : this.knex.transaction((transaction) => this.open.run(transaction, work));
  }

  now(): string {
    return now();
  }

  databases(): Record<string, Knex> {
    return { default: this.knex };
  }

  async tables(): Promise<string[]> {
    const { dialect } = this.knex.client as { dialect: string };
    const schema = { postgresql: 'current_schema()', mysql: 'database()', mssql: 'schema_name()' }[dialect];
    const found = schema
      ? this.knex('information_schema.tables').select({ name: 'table_name' }).where('table_type', 'BASE TABLE').whereRaw(`table_schema = ${schema}`)
      : this.knex('sqlite_master').select('name').where('type', 'table').whereNot('name', 'like', 'sqlite_%');
    const own = Object.values(SYSTEM).flatMap(([table, { many = {} }]) => [table, ...Object.values(many).map(({ through }) => through)]);
    return ((await found) as { name: string }[]).map(({ name }) => name).filter((name) => !own.includes(name) && !/^knex_migrations/.test(name)).sort();
  }

  async createTables(): Promise<void> {
    const make = async (table: string, define: (table: Knex.CreateTableBuilder) => void): Promise<void> => {
      if (!(await this.knex.schema.hasTable(table))) {
        await this.knex.schema.createTable(table, define);
      }
    };
    const times = (table: Knex.CreateTableBuilder): void => {
      table.datetime('created_at', { useTz: false }).nullable();
      table.datetime('updated_at', { useTz: false }).nullable();
    };
    const pivot = (name: string, first: [string, string], second: [string, string]): Promise<void> =>
      make(name, (table) => {
        for (const [column, target] of [first, second]) {
          table.integer(column).unsigned().notNullable().references('id').inTable(target).onDelete('CASCADE');
        }
        table.primary([first[0], second[0]]);
      });

    await make('admin_permissions', (table) => {
      table.increments('id');
      table.string('name', 50).notNullable().unique();
      table.string('slug', 50).notNullable().unique();
      table.string('http_method');
      table.text('http_path');
      times(table);
    });
    await make('admin_roles', (table) => {
      table.increments('id');
      table.string('name', 50).notNullable().unique();
      table.string('slug', 50).notNullable().unique();
      table.integer('level').notNullable().defaultTo(0);
      times(table);
    });
    await make('admin_users', (table) => {
      table.increments('id');
      table.string('username', 190).notNullable().unique();
      table.string('password').notNullable();
      table.string('name').notNullable();
      table.string('avatar');
      table.text('two_factor_secret');
      table.text('two_factor_recovery_codes');
      table.datetime('two_factor_confirmed_at', { useTz: false }).nullable();
      table.integer('two_factor_step'); // The time step of the last code, so that each works once.
      table.integer('parent_id').index(); // The user above this one.
      table.boolean('inherit_permissions'); // Empty for the panel's setting, as in the next two.
      table.boolean('inherit_rows');
      table.boolean('limit_users');
      times(table);
    });
    await make('admin_menu', (table) => {
      table.increments('id');
      table.integer('parent_id').notNullable().defaultTo(0);
      table.integer('order').notNullable().defaultTo(0);
      table.string('title', 50).notNullable();
      table.string('icon', 50).notNullable();
      table.string('uri');
      table.string('permission');
      table.boolean('is_visible').notNullable().defaultTo(true);
      times(table);
    });
    await make('admin_operation_log', (table) => {
      table.increments('id');
      table.integer('user_id').notNullable().index();
      table.string('path').notNullable();
      table.string('method', 10).notNullable();
      table.string('ip').notNullable();
      table.text('input').notNullable();
      times(table);
    });
    await make('admin_settings', (table) => {
      table.increments('id');
      table.string('key', 190).notNullable().unique();
      table.text('value');
      times(table);
    });
    await make('admin_config', (table) => {
      table.increments('id');
      table.string('name', 190).notNullable().unique();
      table.text('value');
      table.text('description');
      times(table);
    });
    await make('admin_change_history', (table) => {
      table.bigIncrements('id');
      table.string('batch', 36).notNullable().index();
      table.bigInteger('user_id').index();
      table.string('user_name');
      table.string('ip', 45);
      table.string('path');
      table.string('action', 20).notNullable();
      table.string('subject_type', 190).notNullable();
      table.string('subject_id', 190);
      table.string('relation', 100);
      table.text('old_values', 'longtext');
      table.text('new_values', 'longtext');
      table.bigInteger('rollback_of');
      table.datetime('rolled_back_at', { useTz: false }).nullable();
      table.datetime('created_at', { useTz: false }).nullable().index();
      table.index(['subject_type', 'subject_id'], 'admin_change_history_subject_index');
    });
    const [roles, users, permissions]: [string, string][] = [
      ['role_id', 'admin_roles'],
      ['user_id', 'admin_users'],
      ['permission_id', 'admin_permissions'],
    ];
    await pivot('admin_role_users', roles!, users!);
    await pivot('admin_role_permissions', roles!, permissions!);
    await pivot('admin_user_permissions', users!, permissions!);
    await pivot('admin_role_menu', roles!, ['menu_id', 'admin_menu']);
    if (!(await this.knex.schema.hasColumn('admin_users', 'avatar'))) { // A table of version 0.1.
      await this.knex.schema.alterTable('admin_users', (table) => void table.string('avatar'));
      this.known.delete('admin_users');
      this.own.delete('users');
    }
  }
}
