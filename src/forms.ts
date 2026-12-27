/** Forms: the inputs, their layout, reading what was sent, and what the template needs. */
import { isIP } from 'node:net';

import { checkUpload, IMAGES, Refused } from './files';
import type { Pending, Upload } from './files';
import type { Fields } from './http';
import { html } from './markup';
import { headline, Invalid, isSecret } from './source';
import type { Backend, Choice, Field, Id, Kind, Row, Source, SourceOptions } from './source';

const REQUIRED = 'This field is required.';
const CHOOSE = 'Choose from the list.';
const MAX_ROWS = 1000;

const INPUTS: Record<string, string> = {
  string: 'text',
  text: 'textarea',
  json: 'textarea',
  boolean: 'checkbox',
  relation: 'select',
  many: 'multiselect',
  integer: 'number',
  decimal: 'number',
  datetime: 'datetime-local',
};
export const TEXTS = ['string', 'text', 'email', 'url'];
export const FILES = ['file', 'image', 'files', 'images'];
const BOXES = ['checkbox', 'switch'];
const SEVERAL = ['multiselect', 'checkboxes', 'listbox'];
const LISTS = ['tags', 'list', 'keyvalue', 'files', 'images'];
const RANGES = ['number', 'date', 'datetime-local', 'time', 'month', 'year'];
const IN_ROWS = [...BOXES, ...RANGES, 'text', 'textarea', 'email', 'url', 'ip', 'phone', 'select'];
const KINDS = [...IN_ROWS, ...FILES, ...SEVERAL, ...LISTS, 'password', 'color', 'slider', 'radio', 'icon', 'timezone', 'hidden', 'display'];
const ELEMENTS: Record<string, string> = { ip: 'text', phone: 'tel', year: 'number', timezone: 'select' };

/** A field of the form. */
export interface Input {
  name: string;
  label?: string;
  /**
   * Replaces the input the field's type gives: text, textarea, password, email, url, ip, phone, color, number, slider,
   * date, datetime-local, time, month, year, checkbox, switch, select, radio, multiselect, checkboxes, listbox, tags,
   * list, keyvalue, icon, timezone, file, image, files, images, hidden or display.
   */
  kind?: string;
  help?: string;
  required?: boolean;
  /** Pairs of value and label, for select, radio, multiselect, checkboxes and listbox; suggestions for tags. */
  options?: Choice[];
  placeholder?: string;
  prepend?: string;
  append?: string;
  min?: number | string;
  max?: number | string;
  step?: number | string;
  /** For radio and checkboxes. */
  look?: 'buttons' | 'cards';
  /** A second field, which makes this a range: `{ name: 'starts_on', end: 'ends_on' }`. */
  end?: string;
  /** The file extensions a file field takes. */
  accept?: string[];
  /** The largest file in bytes. The whole form is limited by the admin's `maxBody` too. */
  maxSize?: number;
  /** The folder in the storage. Default: the resource's slug. */
  folder?: string;
  /** Gets the value and returns a message when it is wrong. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  check?: (value: any) => string | null | undefined | void;
}

interface Group {
  node: 'tab' | 'row' | 'fieldset' | 'when';
  items: FormItem[];
  label?: string;
  collapsed?: boolean;
  /** The field a `when` looks at, and the value it must have. */
  name?: string;
  value?: string;
}
interface Nested {
  node: 'hasMany' | 'embeds' | 'rows';
  name: string;
  items?: (string | Input)[];
  label?: string;
  table?: string;
  key?: string;
  options?: SourceOptions;
}
type Plain = { node: 'divider'; label: string } | { node: 'html'; html: string | HtmlOf };
/** Gets the row, or null for a new one. */
type HtmlOf = (row: Row | null) => string | Promise<string>;
export type FormItem = string | Input | Group | Nested | Plain;

export const tab = (label: string, ...items: FormItem[]): FormItem => ({ node: 'tab', label, items });
/** Fields beside each other, up to four. */
export const row = (...items: FormItem[]): FormItem => ({ node: 'row', items });
/** Fields that can be folded away. */
export const fieldset = (label: string, items: FormItem[], options: { collapsed?: boolean } = {}): FormItem => ({ node: 'fieldset', label, items, ...options });
/** Fields for one value of another field. While they are hidden, they are neither checked nor saved. */
export const when = (name: string, value: Id | boolean, ...items: FormItem[]): FormItem => ({ node: 'when', name, value: text(value), items });
export const divider = (label = ''): FormItem => ({ node: 'divider', label });
/** HTML between the fields, or a function that gets the row and returns it. It isn't escaped. */
export const htmlBlock = (content: string | HtmlOf): FormItem => ({ node: 'html', html: content });
/** Rows of another table that belong to this row: `hasMany('comments', 'post_id', ['author', 'body'])`. */
export const hasMany = (table: string, key: string, items?: (string | Input)[], options: SourceOptions & { label?: string; name?: string } = {}): FormItem => ({
  node: 'hasMany',
  name: options.name ?? table,
  table,
  key,
  items,
  label: options.label,
  options,
});
/** The keys of one JSON object, each with an input of its own. */
export const embeds = (name: string, items: (string | Input)[], label?: string): FormItem => ({ node: 'embeds', name, items, label });
/** A JSON list of objects, as a table with a row for each. */
export const rows = (name: string, items: (string | Input)[], label?: string): FormItem => ({ node: 'rows', name, items, label });

/** The sources of the other tables in a form. */
export async function childSources(backend: Backend, items: FormItem[] = []): Promise<Map<FormItem, Source>> {
  const found = new Map<FormItem, Source>();
  for (const item of items) {
    if (typeof item === 'string' || !('node' in item)) {
      continue;
    }
    if (item.node === 'hasMany') {
      found.set(item, await backend.source(item.table as string, item.options ?? {}));
    } else if ('items' in item && isGroup(item)) {
      (await childSources(backend, item.items)).forEach((source, key) => found.set(key, source));
    }
  }
  return found;
}

const isGroup = (item: object): item is Group => ['tab', 'row', 'fieldset', 'when'].includes((item as Group).node);

type Errors = Record<string, string>;
type Url = (path: string) => string;
/** What a form needs of a Source. An object in JSON has it too. */
export type FormSource = Pick<Source, 'pk' | 'fields' | 'choices' | 'labels'>;
type BuiltGroup = Omit<Group, 'items'> & { items: Built[] };
type Built = Input | BuiltGroup | Nested | Plain;

/** Stands in for a Source, for the keys of a JSON object. */
export function keysOf(items: Input[]): FormSource {
  const kinds: Record<string, Kind> = {
    textarea: 'text', number: 'number', checkbox: 'boolean', switch: 'boolean', date: 'date', 'datetime-local': 'datetime',
    time: 'time', email: 'email', url: 'url', year: 'integer', file: 'file', image: 'image',
    ...Object.fromEntries([...SEVERAL, ...LISTS].map((kind) => [kind, 'json'])),
  };
  const fields = items.map(({ name, kind, required }): [string, Field] => [
    name,
    { name, kind: kinds[kind ?? ''] ?? 'string', nullable: !required, hasDefault: false, editable: true },
  ]);
  return { pk: '', fields: Object.fromEntries(fields), choices: async () => [], labels: async () => [] };
}

export class Form {
  readonly inputs: Input[] = [];
  /** Inputs whose choices depend on the row, which is null for a new one. The value '' stands for none. */
  readonly dynamic = new Map<string, (row: Row | null) => Promise<Choice[]>>();
  /** What a new form starts with, besides the defaults of the fields. */
  readonly starts = new Map<string, unknown>();
  /** Which of the related rows an input offers. Those that are chosen already stay. */
  readonly offers = new Map<string, (id: Id) => boolean>();
  /** Inputs that a form for a new row leaves out. */
  readonly late = new Set<string>();
  /** The rows and objects in the form, with the form of one of them. */
  readonly nested = new Map<string, { item: Nested; form: Form }>();
  /** The text of a display input. */
  display: (name: string, row: Row) => Promise<unknown> = async (name, row) => row[name];
  /** Whether some fields can be out of sight. */
  folded = false;
  private readonly items: Built[];
  private readonly conditions = new Map<string, Group[]>();

  constructor(
    readonly source: FormSource,
    items: FormItem[],
    private readonly folder = '',
    private readonly children = new Map<FormItem, Source>(),
  ) {
    const whens: Group[] = [];
    this.items = items.map((item) => this.add(item, [], whens));
    for (const { name } of whens) {
      if (!this.named(name as string)) {
        throw new Error(`Super Admin: when("${name}") needs an input "${name}" in the form.`);
      }
    }
  }

  // Building

  private add(item: FormItem, around: Group[], whens: Group[]): Built {
    if (typeof item === 'string') {
      item = { name: item };
    }
    if (!('node' in item)) {
      this.input(item, around);
      return item;
    }
    if (isGroup(item)) {
      this.folded ||= item.node !== 'row';
      if (item.node === 'when') {
        whens.push(item);
        around = [...around, item];
      }
      return { ...item, items: item.items.map((one) => this.add(one, around, whens)) };
    }
    if (item.node === 'hasMany') {
      this.hasMany(item, around);
    } else if (item.node === 'embeds' || item.node === 'rows') {
      this.known(item.name, 'json');
      const inputs = (item.items ?? []).map((one) => (typeof one === 'string' ? { name: one } : one));
      this.nest(item, new Form(keysOf(inputs), inputs), around);
    }
    return item as Nested | Plain;
  }

  private hasMany(item: Nested, around: Group[]): void {
    const child = this.children.get(item as FormItem);
    const key = item.key as string;
    if (!child || !Object.hasOwn(child.fields, key)) {
      throw new Error(`Super Admin: ${item.table} has no field "${key}".`);
    }
    if (Object.hasOwn(this.source.fields, item.name) || !/^[\w-]+$/.test(item.name)) {
      throw new Error(`Super Admin: hasMany needs another name than "${item.name}": pass { name }.`);
    }
    const plain = Object.values(child.fields).filter(
      ({ name, kind, editable }) => editable && name !== key && !['many', 'json', 'file', 'image'].includes(kind) && !isSecret(name),
    );
    this.nest(item, new Form(child, item.items ?? plain.map((field) => field.name)), around);
  }

  private nest(item: Nested, form: Form, around: Group[]): void {
    for (const one of form.inputs) {
      if (!IN_ROWS.includes(form.kind(one)) || one.end) {
        throw new Error(`Super Admin: ${item.name}.${one.name} can't be a ${form.kind(one)} in a row.`);
      }
    }
    this.once(item.name, around);
    this.nested.set(item.name, { item, form });
  }

  private once(name: string, around: Group[]): void {
    if (this.conditions.has(name)) {
      throw new Error(`Super Admin: the form has "${name}" twice.`);
    }
    this.conditions.set(name, around);
  }

  private known(name: string, kind?: Kind): Field {
    if (!Object.hasOwn(this.source.fields, name)) {
      throw new Error(`Super Admin: there is no field "${name}". There are: ${Object.keys(this.source.fields).join(', ')}.`);
    }
    const field = this.field(name);
    if (kind && field.kind !== kind) {
      throw new Error(`Super Admin: "${name}" must be a JSON field for this input. Set kinds: { ${name}: 'json' } if it holds JSON.`);
    }
    return field;
  }

  private input(item: Input, around: Group[]): void {
    const field = this.known(item.name);
    const kind = this.kind(item);
    if (!KINDS.includes(kind)) {
      throw new Error(`Super Admin: "${item.name}" has the unknown kind "${kind}".`);
    }
    if (LISTS.includes(kind) || (SEVERAL.includes(kind) && field.kind !== 'many')) {
      this.known(item.name, 'json');
    }
    this.once(item.name, around);
    this.inputs.push(item);
    if (item.end) {
      if (!RANGES.includes(kind)) {
        throw new Error(`Super Admin: "${item.name}" can't be a range.`);
      }
      this.input({ ...item, name: item.end, end: undefined, label: `${item.label ?? headline(item.name)}, end` }, around);
    }
  }

  // Questions about a field

  private field(name: string): Field {
    return this.source.fields[name] as Field;
  }

  named(name: string): Input | undefined {
    return this.inputs.find((input) => input.name === name);
  }

  options(input: Input): Choice[] {
    return input.options ?? (input.kind === 'timezone' ? timezones() : []);
  }

  kind(input: Input): string {
    const { kind } = this.field(input.name);
    return input.kind ?? (input.options || this.dynamic.has(input.name) ? 'select' : (INPUTS[kind] ?? kind));
  }

  required(input: Input, creating: boolean): boolean {
    const kind = this.kind(input);
    if (input.required !== undefined) {
      return input.required;
    }
    if (kind === 'password' && this.source.pk) {
      return creating;
    }
    const field = this.field(input.name);
    return !(field.nullable || field.hasDefault) && ![...BOXES, 'display'].includes(kind) && field.kind !== 'many';
  }

  get uploads(): Input[] {
    return this.inputs.filter((input) => FILES.includes(this.kind(input)));
  }

  /** Whether the form has a place for this field's message. */
  shows(name: string): boolean {
    return this.conditions.has(name.split('.')[0] as string);
  }

  /** Whether the field is inside a `when`. */
  conditional(name: string): boolean {
    return (this.conditions.get(name) ?? []).length > 0;
  }

  /** Whether every `when` around the field has its value. */
  private active(name: string, raw: Fields): boolean {
    return (this.conditions.get(name) ?? []).every(({ name: other = '', value = '' }) => {
      const controller = this.named(other);
      const sent = raw[other] ?? [];
      const values = controller && BOXES.includes(this.kind(controller)) ? [sent.length > 0 ? '1' : '0'] : sent;
      return values.includes(value) && this.active(other, raw);
    });
  }

  // Reading

  /**
   * The values of a sent form. `row` is null for a new one. `only` are the fields to read, when the form wasn't the whole one.
   * Throws Invalid.
   */
  async read(raw: Fields, files: Record<string, Upload[]>, row: Row | null, only?: string[]): Promise<Row> {
    const values: Row = {};
    const errors: Errors = {};
    for (const input of this.inputs) {
      if (only ? !only.includes(input.name) : !this.active(input.name, raw)) {
        continue;
      }
      if (!row && this.late.has(input.name)) {
        continue;
      }
      try {
        await this.readOne(input, raw, files, row, values);
      } catch (error) {
        if (!(error instanceof Refused)) {
          throw error;
        }
        errors[input.name] = error.message;
      }
    }
    const around = only ? { ...row, ...values } : values;
    for (const { name, end } of this.inputs) {
      if (!end || !(Object.hasOwn(values, name) || Object.hasOwn(values, end))) {
        continue;
      }
      if (around[name] != null && around[end] != null && compare(around[end], around[name], this.field(name).kind) < 0) {
        errors[end] = 'The end must not be before the start.';
      }
    }
    for (const [name, { item, form }] of this.nested) {
      if (!only && this.active(name, raw)) {
        values[name] = await this.readNested(item, form, raw, errors);
      }
    }
    if (Object.keys(errors).length > 0) {
      throw new Invalid(errors);
    }
    return values;
  }

  private async readNested(item: Nested, form: Form, raw: Fields, errors: Errors): Promise<unknown> {
    const read = async (inner: Fields, old: Row | null, path: string): Promise<Row | null> => {
      try {
        return await form.read(inner, {}, old);
      } catch (error) {
        if (!(error instanceof Invalid)) {
          throw error;
        }
        Object.entries(error.errors).forEach(([name, message]) => (errors[`${path}.${name}`] = message));
        return null;
      }
    };
    if (item.node === 'embeds') {
      const values = await read(form.inner(item.name, raw), null, item.name);
      return values && form.plain(values);
    }
    const sent = form.sentRows(item.name, raw);
    if (!sent) {
      errors[item.name] = "The rows didn't arrive complete. Reload the page and try again.";
      return null;
    }
    const result: Row[] = [];
    for (const [number, { key, inner }] of sent.entries()) {
      const values = await read(inner, key ? {} : null, `${item.name}.${number}`);
      if (values) {
        result.push(item.node === 'hasMany' ? { ...values, _key: key } : form.plain(values));
      }
    }
    return item.node === 'hasMany' ? { rows: result, had: raw[`${item.name}._had`] ?? [] } : result;
  }

  /** The values as JSON holds them. */
  private plain(values: Row): Row {
    return Object.fromEntries(
      Object.entries(values).map(([name, value]) => [name, this.field(name).kind === 'datetime' && value ? String(value).replace(' ', 'T') : value]),
    );
  }

  private inner(name: string, raw: Fields): Fields {
    return Object.fromEntries(this.inputs.map((input) => [input.name, raw[`${name}.${input.name}`] ?? []]));
  }

  /** The rows of a table, or null when some are missing. Each input sends one value for every row. */
  private sentRows(name: string, raw: Fields): { key: string; inner: Fields }[] | null {
    const keys = raw[`${name}._key`] ?? [];
    const columns = Object.entries(this.inner(name, raw));
    if (keys.length > MAX_ROWS || columns.some(([, sent]) => sent.length !== keys.length)) {
      return null;
    }
    const boxes = this.inputs.filter((input) => BOXES.includes(this.kind(input))).map((input) => input.name);
    return keys.map((key, number) => ({
      key,
      inner: Object.fromEntries(
        columns.map(([column, sent]) => [column, boxes.includes(column) && sent[number] === '0' ? [] : [sent[number] as string]]),
      ),
    }));
  }

  private async readOne(input: Input, raw: Fields, files: Record<string, Upload[]>, row: Row | null, values: Row): Promise<void> {
    const { name } = input;
    const field = this.field(name);
    const kind = this.kind(input);
    const required = this.required(input, !row);
    const sent = raw[name] ?? [];
    const need = (there: boolean): void => {
      if (required && !there) {
        throw new Refused(REQUIRED);
      }
    };
    if (kind === 'display') {
      return;
    }
    if (BOXES.includes(kind)) {
      values[name] = sent.length > 0;
    } else if (FILES.includes(kind)) {
      this.readFiles(input, kind, raw, files[name] ?? [], row, required, values);
    } else if (SEVERAL.includes(kind)) {
      const chosen = await this.several(input, field, sent.filter(Boolean));
      need(chosen.length > 0);
      values[name] = chosen;
    } else if (kind === 'tags' || kind === 'list') {
      const texts = sent.map((one) => one.trim()).filter(Boolean);
      need(texts.length > 0);
      values[name] = kind === 'tags' ? [...new Set(texts)] : texts;
    } else if (kind === 'keyvalue') {
      const keys = (raw[`${name}._keys`] ?? []).map((key) => key.trim());
      const pairs = keys.map((key, i) => [key, sent[i] ?? ''] as const).filter(([key]) => key);
      if (new Set(pairs.map(([key]) => key)).size < pairs.length) {
        throw new Refused('Use each key once.');
      }
      need(pairs.length > 0);
      values[name] = Object.fromEntries(pairs);
    } else {
      let one = sent.at(-1) ?? '';
      if (kind !== 'password' && field.kind !== 'text') {
        one = one.trim();
      }
      if (one) {
        values[name] = await this.parse(input, field, kind, one, row);
      } else {
        need(false);
        if (kind === 'password' || (field.hasDefault && !field.nullable && (!row || input.required === false))) {
          return; // Keep the password, or let the database give its default.
        }
        if (!field.nullable && (!TEXTS.includes(field.kind) || this.options(input).length > 0)) {
          throw new Refused(REQUIRED);
        }
        values[name] = field.nullable ? null : '';
      }
    }
    const message = values[name] != null && input.check?.(values[name]);
    if (message) {
      throw new Refused(message);
    }
  }

  private async several(input: Input, field: Field, sent: string[]): Promise<unknown[]> {
    const choices = field.kind !== 'many' ? this.options(input) : sent.length > 0 ? await this.source.labels(input.name, sent) : [];
    const known = new Map(choices.map(([value]) => [text(value), value]));
    if (sent.some((one) => !known.has(one))) {
      throw new Refused(CHOOSE);
    }
    return [...new Set(sent)].map((one) => known.get(one));
  }

  private readFiles(input: Input, kind: string, raw: Fields, uploads: Upload[], row: Row | null, required: boolean, values: Row): void {
    const { name } = input;
    const old = pathsOf(row?.[name]);
    const removed = raw[`${name}._remove`] ?? [];
    const rules = { folder: input.folder ?? this.folder, picture: kind.startsWith('image'), accept: input.accept ?? [], maxSize: input.maxSize ?? 0 };
    const added = uploads.map((upload) => checkUpload(upload, rules));
    const left = old.filter((path) => !removed.includes(path));
    let kept: (string | Pending)[] = left;
    if (kind === 'files' || kind === 'images') {
      kept = [...left, ...added];
      if (added.length > 0 || left.length < old.length || !row) {
        values[name] = kept;
      }
    } else if (added.length > 0) {
      kept = added.slice(-1);
      values[name] = kept[0];
    } else if (old.length > 0 && left.length === 0) {
      values[name] = this.field(name).nullable ? null : '';
    }
    if (required && kept.length === 0) {
      throw new Refused(REQUIRED);
    }
  }

  private async parse(input: Input, field: Field, kind: string, sent: string, row: Row | null): Promise<unknown> {
    if (field.maxLength && [...sent].length > field.maxLength) {
      throw new Refused(`Use at most ${field.maxLength} characters.`);
    }
    const options = (await this.dynamic.get(input.name)?.(row)) ?? this.options(input);
    if (options.length > 0 || field.kind === 'relation') {
      const choices = options.length > 0 ? options : await this.source.labels(input.name, [sent]);
      const found = choices.find(([value]) => text(value) === sent);
      if (!found) {
        throw new Refused(CHOOSE);
      }
      return found[0];
    }
    checkKind(kind, sent);
    const value = parse(field.kind, sent);
    if (input.min !== undefined && compare(value, input.min, field.kind) < 0) {
      throw new Refused(`Use at least ${input.min}.`);
    }
    if (input.max !== undefined && compare(value, input.max, field.kind) > 0) {
      throw new Refused(`Use at most ${input.max}.`);
    }
    return value;
  }

  // Showing

  /** The tree the template draws. `raw` is what was sent when the form is shown again with errors. */
  view(row: Row | null, raw: Fields | null, errors: Errors, url: Url): Promise<Row[]> {
    return this.level(this.items, row, raw, errors, url, 'tab');
  }

  private async level(items: Built[], row: Row | null, raw: Fields | null, errors: Errors, url: Url, path: string): Promise<Row[]> {
    const nodes: Row[] = [];
    for (const [number, item] of items.entries()) {
      if (!('node' in item)) {
        if (!row && this.late.has(item.name)) {
          continue;
        }
        nodes.push({ node: 'field', field: await this.show(item, row, raw, errors, url) });
        continue;
      }
      if (item.node === 'divider') {
        nodes.push({ ...item });
        continue;
      }
      if (item.node === 'html') {
        nodes.push({ node: 'html', html: html(typeof item.html === 'function' ? await item.html(row) : item.html) });
        continue;
      }
      if (item.node === 'embeds') {
        nodes.push(await this.showObject(item, row, raw, errors, url));
        continue;
      }
      if (item.node === 'hasMany' || item.node === 'rows') {
        nodes.push(await this.showRows(item, row, raw, errors, url));
        continue;
      }
      const group = item as BuiltGroup;
      const id = `${path}-${number}`;
      const children = await this.level(group.items, row, raw, errors, url, id);
      if (group.node === 'tab') {
        if (nodes.at(-1)?.node !== 'tabs') {
          nodes.push({ node: 'tabs', children: [] });
        }
        nodes.at(-1)?.children.push({ id, label: group.label, children, active: false });
      } else if (group.node === 'row') {
        nodes.push({ node: 'row', columns: ['', '', 'md:grid-cols-2', 'md:grid-cols-3'][children.length] ?? 'md:grid-cols-4', children });
      } else if (group.node === 'fieldset') {
        nodes.push({ node: 'fieldset', label: group.label, open: !group.collapsed || hasError(children), children });
      } else {
        nodes.push({ node: 'when', name: group.name, value: group.value, children, hidden: !(await this.shown(group, row, raw)) });
      }
    }
    for (const { children: tabs } of nodes.filter((one) => one.node === 'tabs') as { children: Row[] }[]) {
      (tabs.find((one) => hasError(one.children as Row[])) ?? (tabs[0] as Row)).active = true;
    }
    return nodes;
  }

  private async shown({ name, value }: BuiltGroup, row: Row | null, raw: Fields | null): Promise<boolean> {
    const field = await this.show(this.named(name as string) as Input, row, raw, {}, String);
    if (BOXES.includes(field.kind as string)) {
      return value === (field.checked ? '1' : '0');
    }
    const options = field.options as Row[];
    return options.length > 0 ? options.some((option) => option.selected && option.value === value) : field.value === value;
  }

  private async showObject(item: Nested, row: Row | null, raw: Fields | null, errors: Errors, url: Url): Promise<Row> {
    const { form } = this.nested.get(item.name) as { form: Form };
    const stored: unknown = row?.[item.name];
    const values = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Row) : {};
    const children = await form.cells(values, raw && form.inner(item.name, raw), errors, item.name + '.', item.name, url);
    return { node: 'embeds', name: item.name, label: item.label ?? headline(item.name), children };
  }

  private async showRows(item: Nested, row: Row | null, raw: Fields | null, errors: Errors, url: Url): Promise<Row> {
    const { name } = item;
    const { form } = this.nested.get(name) as { form: Form };
    const child = this.children.get(item as FormItem);
    let shown: Row[] = [];
    let had: string[] = [];
    if (raw) {
      had = raw[`${name}._had`] ?? [];
      for (const [number, { key, inner }] of (form.sentRows(name, raw) ?? []).entries()) {
        shown.push({ key, cells: await form.cells({}, inner, errors, `${name}.${number}.`, name, url) });
      }
    } else {
      let stored: Row[] = [];
      if (child) {
        const filters: [string, unknown][] = [[item.key as string, row?.[this.source.pk]]];
        stored = row ? (await child.list({ filters, sort: child.pk, perPage: MAX_ROWS })).rows : [];
      } else if (Array.isArray(row?.[name])) {
        stored = (row[name] as Row[]).filter((one) => one && typeof one === 'object');
      }
      shown = [];
      for (const one of stored) {
        shown.push({ key: child ? String(one[child.pk]) : '', cells: await form.cells(one, null, {}, '', name, url) });
      }
      had = child ? shown.map((one) => one.key as string) : [];
    }
    const blank = { key: '', cells: await form.cells(null, null, {}, '', name, url) };
    return { node: 'rows', name, label: item.label ?? headline(name), rows: shown, had, blank, error: errors[name] ?? '' };
  }

  async cells(row: Row | null, raw: Fields | null, errors: Errors, before: string, name: string, url: Url): Promise<Row[]> {
    const own = Object.fromEntries(
      Object.entries(errors).filter(([key]) => before && key.startsWith(before)).map(([key, message]) => [key.slice(before.length), message]),
    );
    const cells: Row[] = [];
    for (const input of this.inputs) {
      cells.push({ ...(await this.show(input, row, raw, own, url)), name: `${name}.${input.name}` });
    }
    return cells;
  }

  /** What the template needs for one field. */
  async show(input: Input, row: Row | null, raw: Fields | null, errors: Errors, url: Url): Promise<Row> {
    const { name } = input;
    const field = this.field(name);
    const kind = this.kind(input);
    const value: unknown = row ? row[name] : (this.starts.get(name) ?? field.default);
    const sent = raw ? (raw[name] ?? []) : null;
    const step = text(input.step ?? (field.kind === 'decimal' || field.kind === 'number' ? 'any' : ''));
    const shown: Row = {
      name,
      label: input.label ?? headline(name),
      kind: kind === 'timezone' ? 'select' : kind,
      type: elementOf(kind),
      help: !row && kind === 'password' ? '' : (input.help ?? ''),
      error: errors[name] ?? '',
      required: kind !== 'display' && this.required(input, !row),
      value: '',
      checked: false,
      options: [],
      list: [],
      files: [],
      placeholder: input.placeholder ?? '',
      prepend: input.prepend ?? '',
      append: input.append ?? '',
      look: input.look ?? '',
      end: null,
      grouped: ['radio', 'checkboxes', 'listbox', 'list', 'keyvalue', 'display'].includes(kind),
      min: text(input.min ?? ''),
      max: text(input.max ?? ''),
      step: ['datetime-local', 'time'].includes(kind) && !step ? '1' : step,
    };
    if (kind === 'display') {
      shown.value = row ? await this.display(name, row) : '';
    } else if (BOXES.includes(kind)) {
      shown.checked = sent ? sent.length > 0 : Boolean(value);
    } else if (FILES.includes(kind)) {
      const picture = kind.startsWith('image');
      const accept = input.accept ?? (picture ? Object.keys(IMAGES) : []);
      Object.assign(shown, {
        files: pathsOf(value).map((path) => ({ path, name: path.split('/').at(-1), url: url(path) })),
        pictures: picture,
        removable: !shown.required || kind === 'files' || kind === 'images',
        accept: accept.map((one) => '.' + one.replace(/^\./, '')).join(','),
      });
    } else if (this.dynamic.has(name)) {
      const choices = (await this.dynamic.get(name)!(row)).map(([one, label]) => ({ value: text(one), label }));
      let chosen = sent ? (sent.at(-1) ?? '') : text(value === false ? value : value || '');
      if (chosen === '' && !choices.some((one) => one.value === '')) {
        chosen = '0';
      }
      shown.options = choices.map((one) => ({ ...one, selected: one.value === chosen }));
      shown.blank = !choices.some((one) => one.value === chosen);
    } else if (SEVERAL.includes(kind) || this.options(input).length > 0 || field.kind === 'relation') {
      const chosen = [value].flat().filter((one) => one !== null && one !== undefined) as Id[];
      const picked = sent ?? chosen.map(text);
      if (kind === 'tags') {
        shown.list = picked;
      }
      const options = (await this.choicesOf(input, field, chosen)).map(([one, label]) => ({ value: text(one), label, selected: picked.includes(text(one)) }));
      shown.blank = field.nullable || !options.some((option) => option.selected);
      if (kind === 'radio' && field.nullable && !shown.required) {
        options.unshift({ value: '', label: 'None', selected: !picked.some(Boolean) });
      }
      shown.options = options;
    } else if (kind === 'tags' || kind === 'list') {
      shown.list = sent ?? (Array.isArray(value) ? value.map(text) : []);
    } else if (kind === 'keyvalue') {
      const keys = raw?.[`${name}._keys`] ?? [];
      shown.list = sent
        ? keys.map((key, i) => ({ key, value: sent[i] ?? '' }))
        : Object.entries((value as Row | null) ?? {}).map(([key, one]) => ({ key, value: text(one) }));
    } else if (kind !== 'password') {
      shown.value = sent ? (sent.at(-1) ?? '') : toInput(value, field);
      if (kind === 'slider') {
        Object.assign(shown, { min: shown.min || '0', max: shown.max || '100', step: shown.step || '1' });
        shown.value ||= shown.min;
      }
    }
    if (input.end) {
      shown.end = await this.show(this.named(input.end) as Input, row, raw, errors, url);
    }
    return shown;
  }

  /** The choices of an input for all of these rows, so that a list asks for them once. */
  choices(input: Input, rows: Row[]): Promise<Choice[]> {
    const field = this.field(input.name);
    const chosen = ['relation', 'many'].includes(field.kind) ? rows.flatMap((row) => (row[input.name] ?? []) as Id | Id[]) : [];
    return this.choicesOf(input, field, [...new Set(chosen)]);
  }

  /** The choices of a select. The chosen rows are added when the table has more than fit. */
  private async choicesOf(input: Input, field: Field, chosen: Id[]): Promise<Choice[]> {
    const options = this.options(input);
    if (options.length > 0 || (field.kind !== 'relation' && field.kind !== 'many')) {
      return options;
    }
    const offered = this.offers.get(input.name) ?? (() => true);
    const choices = (await this.source.choices(input.name)).filter(([id]) => chosen.includes(id) || offered(id));
    const known = new Set(choices.map(([id]) => String(id)));
    const missing = chosen.filter((id) => !known.has(String(id)));
    return missing.length > 0 ? [...choices, ...(await this.source.labels(input.name, missing))] : choices;
  }
}

function hasError(nodes: Row[]): boolean {
  return nodes.some((node) => {
    const children = (node.children ?? []) as Row[];
    switch (node.node) {
      case 'field':
        return Boolean(node.field.error || node.field.end?.error);
      case 'rows':
        return Boolean(node.error) || (node.rows as { cells: Row[] }[]).some((one) => one.cells.some((cell) => cell.error));
      case 'embeds':
        return children.some((cell) => cell.error);
      case 'tabs':
        return children.some((one) => hasError(one.children as Row[]));
      default:
        return hasError(children);
    }
  });
}

function timezones(): Choice[] {
  return [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])].map((name) => [name, name.replaceAll('_', ' ')]);
}

/** The type of the HTML input for a kind. */
export const elementOf = (kind: string): string => ELEMENTS[kind] ?? kind;

function pathsOf(value: unknown): string[] {
  return ([value].flat() as unknown[]).filter(Boolean).map(String);
}

/** A value as a form or a URL sends it. */
export function text(value: unknown): string {
  return value === true ? '1' : value === false ? '0' : String(value);
}

function compare(left: unknown, right: unknown, kind: Kind): number {
  if (['integer', 'decimal', 'number'].includes(kind)) {
    return Number(left) - Number(right);
  }
  const [one, two] = [left, right].map((value) => String(value).replace('T', ' ')) as [string, string];
  return one < two ? -1 : one > two ? 1 : 0;
}

function checkKind(kind: string, sent: string): void {
  const patterns: Record<string, [RegExp, string]> = {
    phone: [/^\+?[0-9 ().-]{4,30}$/, 'Enter a phone number.'],
    color: [/^#([0-9a-f]{3}|[0-9a-f]{6})$/i, 'Enter a color such as #3b82f6.'],
    month: [/^\d{4}-(0[1-9]|1[0-2])$/, 'Enter a month such as 2026-12.'],
    year: [/^\d{4}$/, 'Enter a year such as 2026.'],
    icon: [/^[\w -]+$/, 'Enter the name of an icon.'],
    email: [/^[^@\s]+@[^@\s]+\.[^@\s]+$/, 'Enter an email address.'],
    url: [/^https?:\/\/[^\s/]\S*$/, 'Enter a URL that starts with http:// or https://.'],
  };
  const pattern = Object.hasOwn(patterns, kind) ? patterns[kind] : undefined;
  if (pattern && !pattern[0].test(sent)) {
    throw new Refused(pattern[1]);
  }
  if (kind === 'ip' && !isIP(sent)) {
    throw new Refused('Enter an IP address.');
  }
}

/** The value a text stands for. */
export function parse(kind: string, sent: string): unknown {
  const refuse = (message: string): never => {
    throw new Refused(message);
  };
  switch (kind) {
    case 'integer': {
      if (!/^[+-]?\d{1,19}$/.test(sent)) {
        refuse('Enter a whole number.');
      }
      const number = Number(sent);
      return Number.isSafeInteger(number) ? number : sent;
    }
    case 'decimal':
    case 'number':
      if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(sent)) {
        refuse('Enter a number.');
      }
      return kind === 'number' ? Number(sent) : sent; // A decimal stays text: a JavaScript number would lose digits.
    case 'date':
      return isDate(sent) ? sent : refuse('Enter a date.');
    case 'time':
      return isTime(sent) ? sent : refuse('Enter a time.');
    case 'datetime': {
      const [date = '', time = ''] = sent.split(/[T ]/);
      return isDate(date) && isTime(time) ? `${date} ${time.length === 5 ? time + ':00' : time}` : refuse('Enter a date and time.');
    }
    case 'json':
      try {
        return JSON.parse(sent);
      } catch {
        return refuse('Enter valid JSON.');
      }
    default:
      checkKind(kind, sent);
      return sent.includes('\0') ? refuse('Remove the invalid characters.') : sent;
  }
}

function isDate(sent: string): boolean {
  if (!/^\d{4}-\d\d-\d\d$/.test(sent)) {
    return false;
  }
  const date = new Date(sent + 'T00:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(sent);
}

function isTime(sent: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,6})?)?$/.test(sent);
}

export function toInput(value: unknown, field: Field): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (field.kind === 'json') {
    return JSON.stringify(value, null, 2);
  }
  return field.kind === 'datetime' ? String(value).replace(' ', 'T') : text(value);
}
