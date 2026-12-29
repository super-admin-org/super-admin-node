/** A table with its list, form and detail page. */
import { applyLooks, plainOf, Shown } from './cells';
import type { Look } from './cells';
import { Batch } from './files';
import type { Storage, Upload } from './files';
import { elementOf, FILES, Form, text, TEXTS, toInput } from './forms';
import type { FormItem, Input } from './forms';
import type { Fields } from './http';
import { checkConditions, checkFilter, newOrder, paramOf, Runner } from './lists';
import type { Action, Filter, Scope } from './lists';
import { escape, html, htmlOf, plainText } from './markup';
import type { Panel, Planned } from './related';
import { headline, Invalid, isSecret, Owned } from './source';
import { Tree, walk } from './tree';
import type { TreeOptions } from './tree';
import type { Backend, Choice, Field, Id, Row, Source, SourceOptions } from './source';

/** A column of the list, and a line of the detail page. */
export interface Column {
  name: string;
  label?: string;
  /** Gets the row and returns the content, or a promise of it. Text is escaped; return `html(...)` for HTML. */
  display?: (row: Row) => unknown;
  /** How the value looks: one of the functions in `cells`, such as `cells.badge()`, or several, one after another. */
  show?: Look | Look[];
  /**
   * Lets the admin change the value in the list. True chooses the input that suits the field; or name one: text, textarea,
   * switch, select, radio, checkboxes, or order, for arrows that move the row up and down the order of a whole number field.
   * A list of boolean fields shows a switch for each.
   */
  edit?: boolean | 'text' | 'textarea' | 'switch' | 'select' | 'radio' | 'checkboxes' | 'order' | string[];
  /** Shows the sum of all rows below the list. */
  total?: boolean;
  /** Leaves the column out until the admin chooses it in the columns menu. */
  hidden?: boolean;
  help?: string;
}

const INPUT_TYPES = ['number', 'email', 'url', 'tel', 'date', 'datetime-local', 'time', 'month', 'color'];
/** Whether the column shows switches of several fields, and its name is no field. */
const isGroup = (column: Column): boolean => Array.isArray(column.edit);

export interface ResourceOptions extends SourceOptions {
  /** The path of its pages. Default: the table's name. */
  slug?: string;
  title?: string;
  icon?: string;
  list?: (string | Column)[];
  /** Field names, inputs, and the parts tab, row, fieldset, when, hasMany, embeds, rows, divider and htmlBlock. */
  form?: FormItem[];
  show?: (string | Column)[];
  /** What stands below the detail page: `one(...)`, `many(...)`, or a function that gets the row and returns a widget. */
  panels?: Panel[];
  /** The text fields the search box looks in. */
  search?: string[];
  filters?: (string | Filter)[];
  /** Tabs above the list. */
  scopes?: Scope[];
  actions?: Action[];
  /** A whole number field that keeps the order of the rows, which the admin changes by dragging them. */
  order?: string;
  /** Shows the rows as a tree in place of the list. Deleting a row then deletes those below it too. */
  tree?: TreeOptions;
  /** Fields of the form for new rows above the list. */
  quickCreate?: string[];
  /** Opens the forms of the selected rows one after another. */
  batchEdit?: boolean;
  /** Default: true. */
  exports?: boolean;
  /** The most rows an export takes. Default: 100,000. */
  exportLimit?: number;
  /** What stands above and below the rows: gets the rows of the page and returns text, or `html(...)`. */
  header?: (rows: Row[]) => unknown;
  footer?: (rows: Row[]) => unknown;
  fixHeader?: boolean;
  /** The numbers of columns that stay in view on the left and on the right. */
  fixColumns?: [number, number];
  /** Opens a row on a double click. */
  doubleClick?: boolean;
  /** s, f, c, r and the arrows search, filter, create, reload and turn pages. */
  hotkeys?: boolean;
  /** A field to sort by, with a minus in front for descending. */
  sort?: string;
  perPage?: number;
  readOnly?: boolean;
  canCreate?: boolean;
  /** A field with the ID of the admin a row belongs to. Admins then reach their own rows and those of the users below them. */
  owner?: string;
  /** Returns why nobody may change or delete a row here, or nothing. */
  locked?: (row: Row) => string | null | undefined | void;
  /** Pass false to leave the table out of the change history. */
  history?: boolean;
  /** Runs before a row is saved. `row` is null for a new one. Return other values, or throw Invalid. */
  saving?: (values: Row, row: Row | null) => Row | void | Promise<Row | void>;
  /** Runs after a row is saved, in the same transaction. Throw Invalid to undo it. */
  saved?: (id: Id, values: Row) => void | Promise<void>;
  /** Runs before a row is deleted. Throw Invalid to refuse. */
  deleting?: (row: Row) => void | Promise<void>;
  /** Runs after a row is deleted, in the same transaction. */
  deleted?: (row: Row) => void | Promise<void>;
}

type Labels = Record<string, Map<string, string>>;

export class Resource {
  readonly slug: string;
  readonly title: string;
  readonly icon: string;
  readonly columns: Column[];
  readonly form: Form;
  readonly details: Column[];
  readonly search: string[];
  readonly filters: Filter[];
  readonly scopes: (Scope & { key: string })[];
  readonly actions: Map<string, Runner>;
  readonly order: string;
  readonly tree: Tree | null;
  readonly quick: string[];
  readonly batchEdit: boolean;
  /** How the columns at these positions are changed in the list, with the inputs that check the value. */
  readonly editors = new Map<number, { kind: string; inputs: Input[] }>();
  readonly sort: string;
  readonly perPage: number;
  readonly readOnly: boolean;
  readonly canCreate: boolean;
  readonly owner: string;
  readonly locked: NonNullable<ResourceOptions['locked']>;
  /** Set once the other tables are read. */
  panels: Planned[] = [];
  history: boolean;
  exportLimit: number;
  saving: ResourceOptions['saving'];
  saved: ResourceOptions['saved'];
  deleting: ResourceOptions['deleting'];
  deleted: ResourceOptions['deleted'];

  /** The admins a row can be given to. */
  private people: Choice[] = [];
  /** The rows of every owner. */
  private readonly every: Source;

  constructor(
    public source: Source,
    table: string,
    readonly options: ResourceOptions = {},
    children?: Map<FormItem, Source>,
  ) {
    this.every = source;
    this.owner = options.owner ?? '';
    this.locked = options.locked ?? (() => null);
    this.history = options.history ?? true;
    this.slug = options.slug ?? table;
    this.title = options.title ?? headline(table);
    this.icon = options.icon ?? 'icon-table';
    this.search = options.search ?? [];
    this.order = options.order ?? '';
    this.sort = options.sort ?? (this.order || '-' + source.pk);
    this.scopes = (options.scopes ?? []).map((scope, n) => ({
      ...scope,
      key: scope.key || scope.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || String(n + 1),
    }));
    this.actions = new Map(options.actions?.map((action) => [action.key, new Runner(action)]));
    this.exportLimit = options.exportLimit ?? 100_000;
    this.perPage = options.perPage ?? 20;
    this.readOnly = options.readOnly ?? false;
    this.canCreate = (options.canCreate ?? true) && !this.readOnly;
    this.batchEdit = Boolean(options.batchEdit) && !this.readOnly;
    this.quick = this.canCreate ? (options.quickCreate ?? []) : [];
    this.saving = options.saving;
    this.saved = options.saved;
    this.deleting = options.deleting;
    this.deleted = options.deleted;

    // Fields that look like secrets show up only when they are named.
    const open = Object.values(source.fields).filter((field) => !isSecret(field.name));
    const plain = open.filter((field) => !['many', 'text', 'json'].includes(field.kind));
    const named = <T extends { name: string }>(items: (string | T)[] | undefined, fallback: Field[]): T[] =>
      (items ?? fallback.map((field) => field.name)).map((item) => (typeof item === 'string' ? ({ name: item } as T) : item));
    this.columns = named<Column>(options.list, plain.slice(0, 8));
    const editable = open.filter((field) => field.editable).map((field) => field.name);
    this.form = new Form(source, options.form ?? editable, this.slug, children);
    this.form.display = (name, row) => this.shownText(name, row);
    this.details = named<Column>(options.show, open);
    this.filters = (options.filters ?? []).map((one) => checkFilter(this, one));
    this.tree = options.tree ? this.planted(options.tree) : null;
    this.check();
    this.columns.forEach((column, n) => column.edit && this.editors.set(n, this.editor(column)));
  }

  private check(): void {
    const { fields } = this.source;
    const names = [
      ...this.search,
      this.sort.replace(/^-/, ''),
      ...(this.order ? [this.order] : []),
      ...(this.owner ? [this.owner] : []),
      ...this.columns.filter((column) => column.total).map((column) => column.name),
      ...[...this.columns, ...this.details].filter((column) => !column.display && !isGroup(column)).map((column) => column.name),
    ];
    for (const name of names) {
      if (!Object.hasOwn(fields, name)) {
        throw new Error(`Super Admin: ${this.slug} has no field "${name}". It has: ${Object.keys(fields).join(', ')}.`);
      }
    }
    for (const name of this.search) {
      if (!TEXTS.includes(this.field(name).kind)) {
        throw new Error(`Super Admin: ${this.slug} can't search "${name}", which isn't text.`);
      }
    }
    const refuse = (message: string): never => {
      throw new Error(`Super Admin: ${this.slug} ${message}`);
    };
    const twice = (names: string[]): boolean => new Set(names).size < names.length;
    if (twice(this.filters.map(paramOf))) {
      refuse('has two filters of the same field. Give one of them a key.');
    }
    if (twice(this.scopes.map(({ key }) => key))) {
      refuse('has two scopes with the same key. Give one of them a key.');
    }
    if (this.actions.size < (this.options.actions?.length ?? 0)) {
      refuse('has two actions with the same key.');
    }
    if (this.order && ((this.readOnly && !this.tree) || this.field(this.order).kind !== 'integer')) {
      refuse(`can't keep its order in "${this.order}": it needs a whole number field, and forms.`);
    }
    if (this.owner && !['integer', 'relation'].includes(this.field(this.owner).kind)) {
      refuse(`needs a whole number field as its owner, not "${this.owner}".`);
    }
    for (const { name, total } of this.columns) {
      if (total && !['integer', 'decimal'].includes(this.field(name).kind)) {
        refuse(`can't total "${name}", which isn't a number.`);
      }
    }
    for (const { where } of this.scopes) {
      if (typeof where !== 'function') {
        checkConditions(this, where);
      }
    }
    for (const name of this.quick) {
      const input = this.form.named(name);
      if (!input || this.form.kind(input) === 'display' || this.form.conditional(name)) {
        refuse(`can't have "${name}" in quickCreate: it must be an input of the form.`);
      }
    }
    for (const input of this.quick.length > 0 ? this.form.inputs : []) {
      if (!this.quick.includes(input.name) && input.name !== this.owner && this.form.required(input, true) && !this.form.conditional(input.name)) {
        refuse(`needs "${input.name}" in quickCreate too, because it is required.`);
      }
    }
  }

  /** The tree, after a check of its fields. */
  private planted(options: TreeOptions): Tree {
    const { fields } = this.source;
    const refuse = (message: string): never => {
      throw new Error(`Super Admin: the tree of ${this.slug} ${message}`);
    };
    const tree = new Tree(options, options.title ?? (Object.hasOwn(fields, 'title') ? 'title' : 'name'), this.source.pk);
    for (const name of [tree.parent, tree.title]) {
      if (!Object.hasOwn(fields, name)) {
        refuse(`has no field "${name}". There are: ${Object.keys(fields).join(', ')}.`);
      }
    }
    if (!this.order) {
      refuse('needs an order, a whole number field that keeps the order of the rows.');
    }
    const parent = this.field(tree.parent);
    if (!parent.nullable && parent.kind !== 'integer') {
      refuse(`needs "${tree.parent}" to be nullable: it is empty at the top.`);
    }
    if (tree.switch) {
      const input = this.form.named(tree.switch);
      if (!input || !['checkbox', 'switch'].includes(this.form.kind(input)) || this.form.conditional(tree.switch)) {
        refuse(`needs a checkbox "${tree.switch}" in the form, outside of when().`);
      }
    }
    const input = this.form.named(tree.parent);
    if (input && (input.options || ![undefined, 'select', 'display'].includes(input.kind))) {
      refuse(`chooses the options of "${tree.parent}" itself: leave out kind and options.`);
    }
    if (input && input.kind !== 'display') {
      this.form.dynamic.set(tree.parent, (row) => this.parents(row));
    }
    this.form.late.add(this.order);
    return tree;
  }

  /** The kind of input a column is changed with, and the form's inputs that check it. */
  private editor(column: Column): { kind: string; inputs: Input[] } {
    const group = isGroup(column);
    const names = group ? (column.edit as string[]) : [column.name];
    const wanted = group ? 'switch' : column.edit;
    const refuse = (message: string): never => {
      throw new Error(`Super Admin: ${this.slug} can't edit "${column.name}" in the list: ${message}`);
    };
    if (this.readOnly) {
      refuse('it is readOnly.');
    }
    if (wanted === 'order') {
      return this.field(column.name).kind === 'integer' ? { kind: 'order', inputs: [] } : refuse('the order needs a whole number field.');
    }
    let kind = '';
    const inputs = names.map((name) => {
      const input = this.form.named(name);
      if (!input || this.form.conditional(name)) {
        return refuse(`the form needs an input "${name}", outside of when(), to check the value.`);
      }
      const own = this.form.kind(input);
      const fits = this.editorsOf(input, own);
      kind = wanted === true ? (fits[0] ?? 'none') : String(wanted);
      if (!fits.includes(kind)) {
        refuse(`"${name}" is a ${own} in the form.`);
      }
      return input;
    });
    return { kind: group ? 'switches' : kind, inputs };
  }

  private editorsOf(input: Input, kind: string): string[] {
    if (['checkbox', 'switch'].includes(kind)) {
      return ['switch'];
    }
    if (kind === 'radio') {
      return ['radio', 'select'];
    }
    if (['multiselect', 'checkboxes', 'listbox'].includes(kind)) {
      return ['checkboxes'];
    }
    if (this.field(input.name).kind === 'relation' || (this.form.options(input).length > 0 && kind !== 'tags')) {
      return ['select', 'radio'];
    }
    if ([...FILES, 'password', 'display', 'hidden', 'tags', 'list', 'keyvalue'].includes(kind)) {
      return [];
    }
    return kind === 'textarea' ? ['textarea', 'text'] : ['text', 'textarea'];
  }

  field(name: string): Field {
    return this.source.fields[name] as Field;
  }

  // Labels and text

  label(name: string): string {
    return this.form.named(name)?.label ?? headline(name);
  }

  /** The fixed options of a field. */
  optionsOf(name: string): Choice[] {
    return this.form.named(name)?.options ?? (name === this.owner ? this.people : []);
  }

  // Rows with an owner

  /** The resource as an admin reaches it: only the rows of `owners`, or every row when it is null. */
  visit(user: Id, owners: Id[] | null, people: Choice[]): Resource {
    const { owner: name, tree } = this;
    const one = Object.assign(Object.create(Resource.prototype) as Resource, this);
    const form = Object.assign(Object.create(Form.prototype) as Form, this.form, { dynamic: new Map(this.form.dynamic), starts: new Map([[name, user]]) });
    Object.assign(one, { form, people, source: new Owned(this.source, name, owners, user) });
    form.display = (field, row) => one.shownText(field, row);
    if (tree && form.dynamic.has(tree.parent)) {
      form.dynamic.set(tree.parent, (row) => one.parents(row));
    }
    const input = form.named(name);
    if (input && !input.kind && !input.options) {
      const nobody: Choice[] = !owners && this.field(name).nullable ? [['', 'Nobody']] : [];
      form.dynamic.set(name, async () => [...nobody, ...people]);
    }
    return one;
  }

  private async shownText(name: string, row: Row): Promise<unknown> {
    return this.text({ name }, row, await this.labels([{ name }], [row]));
  }

  /** The choices for the row above in the tree. */
  private async parents(row: Row | null): Promise<Choice[]> {
    const tree = this.tree as Tree;
    return [[this.field(tree.parent).nullable ? '' : 0, 'None (at the top)'], ...tree.parents(await this.rows(), row)];
  }

  private optionLabel(name: string, value: unknown): string | undefined {
    return this.optionsOf(name).find(([id]) => String(id) === String(value))?.[1];
  }

  /** The content of a cell. `url` gives the address of an uploaded file. */
  async text(column: Column, row: Row, labels: Labels, url: (path: string) => string = String): Promise<unknown> {
    const { show, ...bare } = column;
    const looks = [show ?? []].flat();
    if (looks.length === 0) {
      return this.content(bare, row, labels, url);
    }
    const content = await this.content(bare, row, labels, url);
    const value: unknown = column.display ? content : row[column.name];
    const isList = !column.display && Array.isArray(value) && !value.some((one) => typeof one === 'object');
    const parts = isList
      ? (value as unknown[]).map((one) => labels[column.name]?.get(String(one)) ?? this.optionLabel(column.name, one) ?? String(one))
      : [];
    const own = htmlOf(content);
    return applyLooks(looks, new Shown(row, value, own === null ? String(content) : plainText(own), url, parts, own === null ? null : content));
  }

  /** The content without the looks. */
  private async content(column: Column, row: Row, labels: Labels, url: (path: string) => string): Promise<unknown> {
    if (column.display) {
      return (await column.display(row)) ?? '';
    }
    const value: unknown = row[column.name];
    const { kind } = this.field(column.name);
    const labelOf = (id: unknown): string => labels[column.name]?.get(String(id)) ?? String(id);
    if (value === null || value === undefined) {
      return '';
    }
    if (kind === 'relation') {
      return labelOf(value);
    }
    if (kind === 'many') {
      return (value as Id[]).map(labelOf).join(', ');
    }
    if (this.form.nested.has(column.name) && typeof value === 'object') {
      return this.objects(column.name, [value].flat() as Row[]);
    }
    const input = this.form.named(column.name);
    const inputKind = input ? this.form.kind(input) : kind;
    if (FILES.includes(inputKind)) {
      return fileLinks([value].flat() as string[], inputKind.startsWith('image'), url);
    }
    const optionOf = (one: unknown): string | undefined => this.optionLabel(column.name, one);
    if (input && Array.isArray(value) && !value.some((one) => typeof one === 'object')) {
      return value.map((one) => optionOf(one) ?? String(one)).join(', ');
    }
    if (inputKind === 'keyvalue') {
      return Object.entries(value).map(([key, one]) => `${key}: ${String(one)}`).join(', ');
    }
    const option = optionOf(value);
    if (option !== undefined) {
      return option;
    }
    if (kind === 'boolean') {
      return value ? 'Yes' : 'No';
    }
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }

  /** The objects of an `embeds` or `rows` field, one per line. */
  private objects(name: string, values: Row[]): unknown {
    const { inputs } = this.form.nested.get(name)!.form;
    const lines = values.map((one) =>
      inputs
        .filter((input) => (one?.[input.name] ?? '') !== '')
        .map((input) => {
          const value: unknown = one[input.name];
          const option = input.options?.find(([id]) => String(id) === String(value))?.[1];
          return `${input.label ?? headline(input.name)}: ${option ?? (value === true ? 'Yes' : value === false ? 'No' : String(value))}`;
        })
        .join(', '),
    );
    return html(lines.map((line) => `<div>${escape(line)}</div>`).join(''));
  }

  /** The content of a cell as text, for an export. */
  async plain(column: Column, row: Row, labels: Labels, url: (path: string) => string): Promise<string> {
    const input = this.form.named(column.name);
    if (!column.display && isGroup(column)) {
      return (column.edit as string[]).filter((name) => row[name]).map((name) => this.label(name)).join(', ');
    }
    if (!column.display && !column.show && input && FILES.includes(this.form.kind(input))) {
      return ([row[column.name]].flat() as string[]).filter(Boolean).map(url).join(', ');
    }
    const shown = await this.text(column, row, labels, url);
    const known = plainOf(shown);
    if (known !== null) {
      return known;
    }
    const content = htmlOf(shown);
    return content === null ? String(shown) : plainText(content);
  }

  /** What the template needs for the cell of the column at this position. `link` is where a change is sent, if it may be. */
  async cell(
    n: number, row: Row, labels: Labels, choices: Record<string, Choice[]>, url: (path: string) => string, link: string,
  ): Promise<Row> {
    const column = this.columns[n] as Column;
    const { kind, inputs } = this.editors.get(n) ?? { kind: '', inputs: [] };
    const switches = kind === 'switches' && !column.display;
    if (!kind || !link) {
      return { shown: switches ? await this.plain(column, row, labels, url) : shownOf(await this.text(column, row, labels, url)), kind: '' };
    }
    const name = inputs.length === 1 ? inputs[0]!.name : column.name;
    const cell: Row = {
      shown: switches ? '' : shownOf(await this.text(column, row, labels, url)), kind, name, n, url: link, value: '', type: 'text', options: [], switches: [],
    };
    const value: unknown = row[column.name];
    if (kind === 'switch' || kind === 'switches') {
      cell.switches = inputs.map((input) => ({ name: input.name, label: this.label(input.name), on: Boolean(row[input.name]) }));
    } else if (['select', 'radio', 'checkboxes'].includes(kind)) {
      const chosen = ([value].flat() as unknown[]).filter((one) => one !== null && one !== undefined).map(text);
      const options = (choices[column.name] ?? []).map(([one, label]) => ({ value: text(one), label, selected: chosen.includes(text(one)) }));
      const input = inputs[0] as Input;
      if (kind !== 'checkboxes' && (chosen.length === 0 || (this.field(column.name).nullable && !this.form.required(input, false)))) {
        options.unshift({ value: '', label: kind === 'select' ? '' : 'None', selected: chosen.length === 0 });
      }
      Object.assign(cell, { options, value: chosen[0] ?? '' });
    } else if (kind !== 'order') {
      const type = elementOf(this.form.kind(inputs[0] as Input));
      Object.assign(cell, { value: toInput(value, this.field(column.name)), type: INPUT_TYPES.includes(type) ? type : 'text' });
    }
    return cell;
  }

  /** The choices of the inputs in the columns at these positions. */
  async choices(columns: number[], rows: Row[]): Promise<Record<string, Choice[]>> {
    const found: Record<string, Choice[]> = {};
    for (const n of columns) {
      const { kind, inputs } = this.editors.get(n) ?? { kind: '', inputs: [] };
      if (['select', 'radio', 'checkboxes'].includes(kind)) {
        found[inputs[0]!.name] = await this.form.choices(inputs[0]!, rows);
      }
    }
    return found;
  }

  /** The rows with the `many` fields that these columns show. */
  async related(columns: Column[], rows: Row[]): Promise<Row[]> {
    const { pk } = this.source;
    for (const column of columns) {
      const { name } = column;
      if (!column.display && !isGroup(column) && this.field(name).kind === 'many') {
        const found = await this.source.related(name, rows.map((row) => row[pk] as Id));
        rows = rows.map((row) => ({ ...row, [name]: found.get(String(row[pk])) ?? [] }));
      }
    }
    return rows;
  }

  /** The labels of every relation shown, with one query per column. */
  async labels(columns: Column[], rows: Row[]): Promise<Labels> {
    const found: Labels = {};
    for (const column of columns) {
      const kind = this.source.fields[column.name]?.kind;
      if (column.display || isGroup(column) || (kind !== 'relation' && kind !== 'many')) {
        continue;
      }
      const ids = new Set<Id>(rows.flatMap((row) => (row[column.name] ?? []) as Id | Id[]));
      const pairs = ids.size > 0 ? await this.source.labels(column.name, [...ids]) : [];
      found[column.name] = new Map(pairs.map(([id, label]) => [String(id), label]));
    }
    return found;
  }

  // The tree

  /** Every row, in order. */
  async rows(): Promise<Row[]> {
    return (await this.source.list({ sort: this.order, perPage: 100_000, counted: false })).rows;
  }

  /** Saves the tree as the admin dragged it. */
  async arrange(backend: Backend, sent: string): Promise<void> {
    const tree = this.tree as Tree;
    const top = this.field(tree.parent).nullable ? null : 0;
    await backend.transaction(async () => {
      const rows = await this.rows();
      const known = new Set(rows.map((row) => tree.key(row)));
      for (const [n, [row, above]] of tree.arrange(rows, sent).entries()) {
        const values: Row = row[this.order] === n + 1 ? {} : { [this.order]: n + 1 };
        const hidden = !above && tree.above(row) !== '' && !known.has(tree.above(row)); // At the top only because its parent doesn't show.
        if (!hidden && tree.above(row) !== (above ? tree.key(above) : '')) {
          values[tree.parent] = above ? above[this.source.pk] : top;
        }
        if (Object.keys(values).length > 0) {
          await this.source.update(row[this.source.pk] as Id, values);
        }
      }
    });
  }

  /** The rows and all below them, the deepest first. */
  private async withBelow(rows: Row[]): Promise<Row[]> {
    const { tree } = this;
    if (!tree) {
      return rows;
    }
    const chosen = new Set(rows.map((row) => tree.key(row)));
    const every = await this.every.list({ perPage: 100_000, counted: false });
    const nodes = walk(tree.nest(every.rows)).filter((node) => chosen.has(tree.key(node.row)));
    const ids = new Set(nodes.flatMap((node) => walk([node])).map((node) => node.row[this.source.pk] as Id));
    const found: Row[] = [];
    for (const id of ids) {
      const row = await this.source.get(id);
      if (!row) {
        throw new Invalid("Rows of other admins stand below this one, so you can't delete it.");
      }
      found.push(row);
    }
    return found;
  }

  // Changing rows

  /**
   * Reads a sent form and saves it with its files and its rows of other tables. `only` are the fields that were sent,
   * when it wasn't the whole form: the hooks get the row's values for the others.
   */
  async save(
    backend: Backend, storage: Storage | undefined, raw: Fields, files: Record<string, Upload[]>, row: Row | null, only?: string[],
  ): Promise<{ pk: Id; values: Row }> {
    let read = await this.form.read(raw, files, row, only);
    if (only && row) {
      const kept = this.form.inputs.filter((input) => !['password', 'display'].includes(this.form.kind(input)));
      read = { ...Object.fromEntries(kept.map(({ name }) => [name, row[name]])), ...read };
    }
    const batch = new Batch(storage);
    const had = new Map<string, string[]>();
    let done: { pk: Id; values: Row };
    try {
      for (const [name, value] of Object.entries(read)) {
        read[name] = await batch.store(value);
      }
      for (const [name, { item }] of this.form.nested) {
        if (item.node === 'hasMany' && read[name]) {
          had.set(name, read[name].had as string[]);
          read[name] = read[name].rows;
        }
      }
      done = await backend.transaction(async () => {
        const values = (await this.saving?.(read, row)) ?? read;
        const changed = (name: string, value: unknown): boolean =>
          !only || !row || only.includes(name) || !Object.hasOwn(row, name) || JSON.stringify(row[name]) !== JSON.stringify(value);
        const own = Object.fromEntries(Object.entries(values).filter(([name, value]) => !had.has(name) && changed(name, value)));
        if (!row && this.order && !Object.hasOwn(own, this.order)) {
          own[this.order] = await this.afterLast();
        }
        const pk = row ? (row[this.source.pk] as Id) : await this.source.create(own);
        if (row) {
          await this.source.update(pk, own);
        }
        for (const [name, keys] of had) {
          await this.saveRows(name, pk, (values[name] ?? []) as Row[], keys);
        }
        await this.saved?.(pk, values);
        return { pk, values };
      });
    } catch (error) {
      await batch.undo();
      throw error;
    }
    if (row) {
      await batch.retire(await this.unused(row, done.values));
    }
    return done;
  }

  /** `had` are the rows the form showed: of those, the ones that weren't sent back are deleted. */
  private async saveRows(name: string, pk: Id, rows: Row[], had: string[]): Promise<void> {
    const { item, form } = this.form.nested.get(name)!;
    const source = form.source as Source;
    const key = item.key as string;
    const stored = await source.list({ filters: [[key, pk]], sort: source.pk, perPage: 100_000 });
    const known = new Map(stored.rows.map((one) => [String(one[source.pk]), one]));
    const kept = new Set(rows.map((one) => one._key as string | undefined).filter((one) => one));
    if ([...kept].some((one) => !known.has(one as string))) {
      throw new Invalid({ [name]: "One of these rows doesn't exist any more. Reload the page and try again." });
    }
    for (const one of new Set(had)) {
      if (known.has(one) && !kept.has(one)) {
        await source.delete(known.get(one)![source.pk] as Id);
      }
    }
    for (const [number, { _key, ...values }] of rows.entries()) {
      const old = known.get(_key as string);
      try {
        if (!old) {
          await source.create({ ...values, [key]: pk });
        } else if (Object.entries(values).some(([field, value]) => old[field] !== value)) {
          await source.update(old[source.pk] as Id, values);
        }
      } catch (error) {
        if (!(error instanceof Invalid)) {
          throw error;
        }
        throw new Invalid(
          Object.fromEntries(Object.entries(error.errors).map(([field, message]) => [form.shows(field) ? `${name}.${number}.${field}` : name, message])),
        );
      }
    }
  }

  /** Deletes all of the rows, or none when one is refused. Returns how many. */
  async remove(backend: Backend, storage: Storage | undefined, chosen: Row[]): Promise<number> {
    const rows = await backend.transaction(async () => {
      const all = await this.withBelow(chosen);
      for (const row of all) {
        const reason = this.locked(row);
        if (reason) {
          throw new Invalid(reason);
        }
        await this.deleting?.(row);
        await this.source.delete(row[this.source.pk] as Id);
        await this.deleted?.(row);
      }
      return all;
    });
    const none = Object.fromEntries(this.form.uploads.map(({ name }) => [name, null]));
    for (const row of rows) {
      await new Batch(storage).retire(await this.unused(row, none));
    }
    return rows.length;
  }

  /** The number that puts a new row last. */
  private async afterLast(): Promise<number> {
    const { rows } = await this.source.list({ filters: [[this.order, '>=', 0]], sort: this.order, descending: true, perPage: 1, counted: false });
    return rows[0] ? Number(rows[0][this.order]) + 1 : 1;
  }

  /** Saves the order the admin dragged these rows into. */
  async reorder(backend: Backend, rows: Row[], ids: string[]): Promise<void> {
    await backend.transaction(async () => {
      for (const [pk, number] of newOrder(rows, this.source.pk, this.order, ids)) {
        await this.source.update(pk, { [this.order]: number });
      }
    });
  }

  /** Swaps the number of the row with that of the row before or after it. */
  async move(backend: Backend, row: Row, name: string, up: boolean): Promise<void> {
    await backend.transaction(async () => {
      const here = Number(row[name] ?? 0);
      const { rows } = await this.source.list({ filters: [[name, up ? '<' : '>', here]], sort: name, descending: up, perPage: 1, counted: false });
      for (const other of rows) {
        await this.source.update(row[this.source.pk] as Id, { [name]: other[name] });
        await this.source.update(other[this.source.pk] as Id, { [name]: here });
      }
    });
  }

  /** The files of the row that aren't in the new values, nor in another row. */
  async unused(row: Row, values: Row): Promise<string[]> {
    const unused: string[] = [];
    for (const { name } of this.form.uploads) {
      if (!Object.hasOwn(values, name)) {
        continue;
      }
      const [old, now] = [[row[name]].flat(), [values[name]].flat()] as [string[], string[]];
      for (const path of old) {
        if (path && !now.includes(path) && (Array.isArray(row[name]) || !(await this.every.find(name, path)))) {
          unused.push(path);
        }
      }
    }
    return unused;
  }
}

/** HTML as it is, and anything else as text. */
const shownOf = (value: unknown): unknown => (htmlOf(value) === null ? String(value) : value);

function fileLinks(paths: string[], pictures: boolean, url: (path: string) => string): unknown {
  const links = paths.filter(Boolean).map((path) => {
    const [address, name] = [escape(url(path)), escape(path.split('/').at(-1))];
    const inside = pictures ? `<img src="${address}" alt="${name}" class="h-10 w-auto rounded-md">` : name;
    return `<a href="${address}" target="_blank" rel="noopener" class="text-primary-600 hover:underline">${inside}</a>`;
  });
  return html(links.length > 1 ? `<div class="flex flex-wrap gap-2">${links.join('')}</div>` : links.join(''));
}
