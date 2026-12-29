/** What the panel needs from a database library. A backend implements Backend and extends Source. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Knex } from 'knex';

import type { Storage } from './files';

export const MAX_CHOICES = 1000;

export type Id = number | string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export type Choice = [value: Id | boolean, label: string];

/** Refuses a form. `errors` maps field names to messages; `_form` is the form as a whole. */
export class Invalid extends Error {
  readonly errors: Record<string, string>;

  constructor(errors: Record<string, string> | string) {
    const all = typeof errors === 'string' ? { _form: errors } : errors;
    super(Object.values(all).join('; '));
    this.errors = all;
  }
}

export type Kind =
  | 'string'
  | 'text'
  | 'integer'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'time'
  | 'email'
  | 'url'
  | 'json'
  /** A number in JSON. */
  | 'number'
  /** The path of an upload. */
  | 'file'
  | 'image'
  /** One row of another table. */
  | 'relation'
  /** Rows of another table. */
  | 'many';

export interface Field {
  name: string;
  kind: Kind;
  nullable: boolean;
  hasDefault: boolean;
  maxLength?: number;
  editable: boolean;
  /** What a new form starts with. */
  default?: string | boolean;
}

export const OPERATORS = ['=', '!=', '<', '<=', '>', '>=', 'in', 'not in', 'contains', 'starts', 'ends'] as const;
export type Operator = (typeof OPERATORS)[number];
/** A field and its value, where a list holds the values the field may have, or a field, an operator and a value. */
export type Condition = [name: string, value: unknown] | [name: string, operator: Operator, value: unknown];

export interface Query {
  search?: string;
  searchFields?: string[];
  /** All must hold. `!=` and `not in` find empty fields too. `contains`, `starts` and `ends` ignore case. */
  filters?: Condition[];
  sort?: string;
  descending?: boolean;
  page?: number;
  perPage?: number;
  /** Whether the number of rows is needed. Default: true. */
  counted?: boolean;
}

/** Reads and writes the rows of one table. In a row, a relation holds an ID and a `many` field a list of IDs. */
/** Writes what one request changes to the change history. */
export interface Recording {
  /** Whether deleted uploads go to the trash. */
  readonly keepsFiles: boolean;
  create(source: Source, values: Row): Promise<Id>;
  update(source: Source, pk: Id, values: Row): Promise<void>;
  swap(source: Source, pk: Id, name: string, old: unknown, value: unknown): Promise<boolean>;
  delete(source: Source, pk: Id): Promise<void>;
  trash(storage: Storage, path: string): Promise<void>;
}

/** The recorder of the request that runs now, if there is one. */
export const recording = new AsyncLocalStorage<Recording>();

/** The rows of a table. */
export abstract class Source {
  abstract readonly table: string;
  abstract readonly pk: string;
  abstract readonly fields: Record<string, Field>;

  /**
   * The rows of one page, without `many` fields, and the number of rows on all pages, or 0 when it isn't counted.
   * Throws Invalid when a filter's value doesn't fit its field.
   */
  abstract list(query: Query): Promise<{ rows: Row[]; total: number }>;
  /** The sum of a number field over the rows of all pages, or null when there are none. */
  abstract sum(name: string, query: Query): Promise<number | string | null>;
  /** One row with its `many` fields, or null, also when `pk` can't be an ID. */
  abstract get(pk: Id): Promise<Row | null>;
  /** These fields of every row, in the order of the IDs. */
  abstract values(...names: string[]): Promise<Row[]>;

  // A request's changes go through its recorder, which writes them to the change history. Backends have the methods with "Row".

  /** Returns the new ID. Throws Invalid when the database refuses the row. */
  create(values: Row): Promise<Id> {
    return recording.getStore()?.create(this, values) ?? this.createRow(values);
  }

  update(pk: Id, values: Row): Promise<void> {
    return recording.getStore()?.update(this, pk, values) ?? this.updateRow(pk, values);
  }

  /** Changes one value if it is still `old`, in one statement: of two requests at the same time, one gets true. */
  swap(pk: Id, name: string, old: unknown, value: unknown): Promise<boolean> {
    return recording.getStore()?.swap(this, pk, name, old, value) ?? this.swapRow(pk, name, old, value);
  }

  delete(pk: Id): Promise<void> {
    return recording.getStore()?.delete(this, pk) ?? this.deleteRow(pk);
  }

  abstract createRow(values: Row): Promise<Id>;
  abstract updateRow(pk: Id, values: Row): Promise<void>;
  abstract swapRow(pk: Id, name: string, old: unknown, value: unknown): Promise<boolean>;
  abstract deleteRow(pk: Id): Promise<void>;

  /** Inserts a deleted row again, with its ID and the time it was created. */
  async restoreRow(values: Row): Promise<void> {
    await this.createRow(values);
  }

  /** Deletes rows of a log in one statement. The change history doesn't keep this. */
  abstract purge(ids: Id[]): Promise<void>;
  /** At most MAX_CHOICES rows a relation can point at. */
  abstract choices(name: string): Promise<[Id, string][]>;
  /** The labels of these related rows. IDs that don't exist are left out. */
  abstract labels(name: string, ids: Id[]): Promise<[Id, string][]>;
  /** For each of these rows, by its ID as text, the IDs in its `many` field. */
  abstract related(name: string, ids: Id[]): Promise<Map<string, Id[]>>;

  async find(name: string, value: unknown): Promise<Row | null> {
    return (await this.list({ filters: [[name, value]], perPage: 1 })).rows[0] ?? null;
  }

  async count(): Promise<number> {
    return (await this.list({ perPage: 1 })).total;
  }
}

/** The rows of a source whose field `name` has one of the values in `allowed`. Null allows every row. */
export class Limited extends Source {
  readonly table: string;
  readonly pk: string;
  readonly fields: Record<string, Field>;
  private readonly known: Set<string> | null;

  constructor(
    readonly inner: Source,
    protected readonly name: string,
    protected readonly allowed: Id[] | null,
  ) {
    super();
    this.table = inner.table;
    this.pk = inner.pk;
    this.fields = inner.fields;
    this.known = allowed && new Set(allowed.map(String));
  }

  protected allows(value: unknown): boolean {
    return !this.known || (value !== null && value !== undefined && this.known.has(String(value)));
  }

  private within(query: Query): Query {
    return this.allowed ? { ...query, filters: [...(query.filters ?? []), [this.name, 'in', this.allowed]] } : query;
  }

  list(query: Query): Promise<{ rows: Row[]; total: number }> {
    return this.inner.list(this.within(query));
  }

  sum(name: string, query: Query): Promise<number | string | null> {
    return this.inner.sum(name, this.within(query));
  }

  async get(pk: Id): Promise<Row | null> {
    const row = await this.inner.get(pk);
    return row && this.allows(row[this.name]) ? row : null;
  }

  async values(...names: string[]): Promise<Row[]> {
    return (await this.inner.values(...names, this.name)).filter((row) => this.allows(row[this.name]));
  }

  createRow(values: Row): Promise<Id> {
    return this.inner.createRow(values);
  }

  updateRow(pk: Id, values: Row): Promise<void> {
    return this.inner.updateRow(pk, values);
  }

  swapRow(pk: Id, name: string, old: unknown, value: unknown): Promise<boolean> {
    return this.inner.swapRow(pk, name, old, value);
  }

  deleteRow(pk: Id): Promise<void> {
    return this.inner.deleteRow(pk);
  }

  purge(ids: Id[]): Promise<void> {
    return this.inner.purge(ids);
  }

  choices(name: string): Promise<[Id, string][]> {
    return this.inner.choices(name);
  }

  labels(name: string, ids: Id[]): Promise<[Id, string][]> {
    return this.inner.labels(name, ids);
  }

  related(name: string, ids: Id[]): Promise<Map<string, Id[]>> {
    return this.inner.related(name, ids);
  }
}

/** The rows an admin reaches: those of the owners in `allowed`. A new row belongs to the admin who creates it. */
export class Owned extends Limited {
  constructor(
    inner: Source,
    name: string,
    allowed: Id[] | null,
    private readonly user: Id,
  ) {
    super(inner, name, allowed);
  }

  override async create(values: Row): Promise<Id> {
    return super.create(this.checked({ ...values, [this.name]: values[this.name] ?? this.user }));
  }

  override async update(pk: Id, values: Row): Promise<void> {
    await super.update(pk, this.checked(values));
  }

  private checked(values: Row): Row {
    if (Object.hasOwn(values, this.name) && !this.allows(values[this.name])) {
      throw new Invalid({ [this.name]: 'You may only give rows to yourself or to the users below you.' });
    }
    return values;
  }
}

export interface Relation {
  /** The table it points at. */
  table: string;
  /** The column that names a row. Default: name. */
  label?: string;
  /** Default: id. */
  key?: string;
}

export interface Many extends Relation {
  /** The table between the two. */
  through: string;
  /** Its column with the ID of this table's row. */
  from: string;
  /** Its column with the ID of the other table's row. */
  to: string;
}

export interface SourceOptions {
  /** The primary key. Default: id. */
  pk?: string;
  relations?: Record<string, Relation>;
  many?: Record<string, Many>;
  /** Replaces the kind the column's type gives, such as { contact: 'email' }. */
  kinds?: Record<string, Kind>;
}

export type SystemTable = 'users' | 'roles' | 'permissions' | 'menu' | 'operation_log' | 'settings' | 'history' | 'config';

export interface Backend {
  source(table: string, options?: SourceOptions): Promise<Source>;
  /** One of the panel's own tables. */
  system(name: SystemTable): Promise<Source>;
  transaction<T>(work: () => Promise<T>): Promise<T>;
  /** The time as the panel's tables hold it. */
  now(): string;
  /** Creates the panel's tables that don't exist yet. */
  createTables(): Promise<void>;
  /** The databases of the terminal, by name. */
  databases?(): Record<string, Knex>;
  /** The tables of the application, for the generator. */
  tables?(): Promise<string[]>;
}

/** Whether a field holds something the panel must not show or log. */
export function isSecret(name: string): boolean {
  return /password|secret|token|api_?key|private_?key|recovery_?code/i.test(name);
}

/** `created_at` and `createdAt` become `Created at`. */
export function headline(name: string): string {
  const text = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/_id$/, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  return text === 'id' ? 'ID' : text.charAt(0).toUpperCase() + text.slice(1);
}
