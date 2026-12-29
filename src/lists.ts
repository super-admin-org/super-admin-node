/** The list page: its filters, scopes and actions, and what the admin chose in the URL. */
import { Refused } from './files';
import { Form, keysOf, parse, TEXTS, text } from './forms';
import type { Input } from './forms';
import type { Fields } from './http';
import type { Resource } from './resource';
import { Invalid, OPERATORS } from './source';
import type { Choice, Condition, Field, Id, Operator, Query, Row } from './source';

const PAGE_SIZES = [10, 20, 50, 100];
const TYPES: Record<string, string> = { integer: 'number', decimal: 'number', date: 'date', datetime: 'datetime-local', time: 'time' };
type Compare = [key: string, op: Operator, label: string][];
const COMPARE: Compare = [['eq', '=', '='], ['ne', '!=', '≠'], ['gt', '>', '>'], ['ge', '>=', '≥'], ['lt', '<', '<'], ['le', '<=', '≤']];
const COMPARE_TEXT: Compare = [['has', 'contains', 'Contains'], ['starts', 'starts', 'Starts with'], ['ends', 'ends', 'Ends with'], ['eq', '=', 'Is'], ['ne', '!=', 'Is not']];
const SINGLE: Record<string, Operator> = { equal: '=', not_equal: '!=', min: '>=', max: '<=', contains: 'contains', starts: 'starts', ends: 'ends' };
const SEVERAL: Record<string, Operator> = { in: 'in', not_in: 'not in' };
const DATES: Record<string, string> = { day: 'date', month: 'month', year: 'number' };
const KINDS = [SINGLE, SEVERAL, DATES].flatMap(Object.keys).concat('between', 'compare');
/** What the list itself keeps in the URL. A filter with such a name gets another parameter. */
const TAKEN = ['q', 'sort', 'page', 'per_page', 'scope', 'columns', 'export', 'format', 'ids'];
const WRONG = "A filter wasn't used, because its value is wrong.";

/** A filter of the list. A field name alone is the filter that suits the field's type. */
export interface Filter {
  name: string;
  /** `compare` lets the admin choose how to compare. */
  kind?:
    | 'equal' | 'not_equal' | 'in' | 'not_in' | 'contains' | 'starts' | 'ends' | 'min' | 'max' | 'between'
    | 'day' | 'month' | 'year' | 'compare';
  label?: string;
  /** The choices, or a function that returns them. */
  options?: Choice[] | (() => Choice[] | Promise<Choice[]>);
  /** `heading` puts it in the heading of the column, `links` shows the options as links above the list. */
  look?: 'heading' | 'links';
  help?: string;
  /** Gets the value and returns conditions of its own. `name` then needs no field. `between` gives a pair. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  where?: (value: any) => Condition[];
  /** Its name in the URL, for a second filter of the same field. */
  key?: string;
}

/** A tab above the list: `{ label: 'Live', where: [['status', '=', 'live']] }`. */
export interface Scope {
  label: string;
  /** The conditions, or a function that returns them, such as for "this week". */
  where: Condition[] | (() => Condition[]);
  key?: string;
}

/** What an action may return to open a page: a URL of the site or another one. */
export interface Redirect {
  url: string;
  message?: string;
}

/** A button that runs a function: `{ key: 'publish', label: 'Publish', run: (rows) => ... }`. */
export interface Action {
  key: string;
  label: string;
  /**
   * Gets the rows and the values of the form, in a transaction. Returns the message the admin sees, or a Redirect.
   * Throws Invalid to refuse.
   */
  run: (rows: Row[], values: Row) => string | Redirect | void | Promise<string | Redirect | void>;
  /** `row` for a button in each row, `batch` for the selected rows, `grid` for a button above the list, without rows. */
  kind?: 'row' | 'batch' | 'grid';
  icon?: string;
  /** A question to answer first, for an action without a form. */
  confirm?: string;
  danger?: boolean;
  /** Inputs to fill in first. */
  form?: (string | Input)[];
  /** Whether a row action is on the detail page too. */
  detail?: boolean;
}

/** An action with its form. */
export class Runner {
  readonly form: Form;
  readonly kind: string;

  constructor(readonly action: Action) {
    this.kind = action.kind ?? 'row';
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(action.key)) {
      throw new Error(`Super Admin: the action key "${action.key}" must have lowercase letters, digits and dashes.`);
    }
    if (!['row', 'batch', 'grid'].includes(this.kind)) {
      throw new Error(`Super Admin: the action "${action.key}" has the unknown kind "${this.kind}".`);
    }
    const inputs = (action.form ?? []).map((item) => (typeof item === 'string' ? { name: item } : item));
    this.form = new Form(keysOf(inputs), inputs);
  }

  /** What was sent for this action. Its inputs start with its key, so that two forms on a page don't mix. */
  own<T>(sent: Record<string, T>): Record<string, T> {
    const before = this.action.key + '.';
    return Object.fromEntries(Object.entries(sent).filter(([name]) => name.startsWith(before)).map(([name, value]) => [name.slice(before.length), value]));
  }

  view(raw: Fields | null, errors: Record<string, string>): Promise<Row[]> {
    const { key } = this.action;
    const own = Object.fromEntries(Object.entries(errors).map(([name, message]) => [`${key}.${name}`, message]));
    return this.form.cells(null, raw, own, key + '.', key, String);
  }
}

export const paramOf = ({ key, name }: Filter): string => (TAKEN.includes(key || name) ? (key || name) + '_' : key || name);

/** The filter with its kind. Throws when the field can't have it. */
export function checkFilter(resource: Resource, one: string | Filter): Filter {
  const filter: Filter = typeof one === 'string' ? { name: one } : one;
  const { name, look, where } = filter;
  const { fields } = resource.source;
  const field = Object.hasOwn(fields, name) ? fields[name] : undefined;
  if (!field && !where) {
    throw new Error(`Super Admin: ${resource.slug} has no field "${name}". It has: ${Object.keys(fields).join(', ')}.`);
  }
  if (field && ['many', 'json'].includes(field.kind) && !where) {
    throw new Error(`Super Admin: ${resource.slug} can't filter "${name}", a field of the kind ${field.kind}, without where.`);
  }
  const of = field?.kind ?? 'string';
  const choices = Boolean(typeof filter.options === 'function' || filter.options?.length || name === resource.owner || (field && resource.optionsOf(name).length > 0) || of === 'relation' || of === 'boolean');
  const [isText, isRange] = [TEXTS.includes(of), Object.hasOwn(TYPES, of)];
  const kind = filter.kind ?? (choices || where ? 'equal' : isText ? 'contains' : isRange ? 'between' : 'equal');
  const wrong =
    !KINDS.includes(kind) ||
    (Object.hasOwn(SEVERAL, kind) && !choices) ||
    (['contains', 'starts', 'ends'].includes(kind) && !isText) ||
    (Object.hasOwn(DATES, kind) && !['date', 'datetime'].includes(of)) ||
    (['min', 'max', 'between'].includes(kind) && !isRange) ||
    (kind === 'compare' && !isText && !isRange) ||
    !['', 'heading', 'links'].includes(look ?? '') ||
    (look === 'links' && !(choices && ['equal', 'not_equal'].includes(kind)));
  if (wrong) {
    throw new Error(`Super Admin: ${resource.slug} can't have the filter "${kind}"${look ? ` as ${look}` : ''} for "${name}".`);
  }
  return { ...filter, kind };
}

export function checkConditions(resource: Resource, conditions: Condition[]): void {
  for (const condition of conditions) {
    if (!Object.hasOwn(resource.source.fields, condition[0]) || (condition.length === 3 && !OPERATORS.includes(condition[1]))) {
      throw new Error(`Super Admin: ${resource.slug} can't use the condition ${JSON.stringify(condition)}.`);
    }
  }
}

export type Kept = Record<string, string | string[]>;

/** The rows an admin asked for: search, filters, scope, order, columns and page, from the URL. */
export class Listing {
  readonly search: string;
  readonly sort: string;
  readonly sizes: number[];
  readonly perPage: number;
  readonly page: number;
  /** The positions of the columns that show. */
  readonly columns: number[];
  /** What a link to another page or order of the same list keeps. */
  readonly kept: Kept;
  readonly conditions: Condition[];
  readonly filters: Row[] = [];
  error = '';

  /** `address` is the URL of the list, without a query. */
  static async of(resource: Resource, args: Fields, address = ''): Promise<Listing> {
    const listing = new Listing(resource, args, address);
    for (const filter of resource.filters) {
      listing.filters.push(await listing.filter(filter));
    }
    for (const view of listing.filters.filter((one) => one.look === 'links')) { // The links need what every filter keeps.
      const link = (label: string, value: string, chosen: boolean): Row => ({ label, url: listing.url({ [view.param as string]: value }), chosen });
      view.links = [link('All', '', !view.active), ...(view.options as Row[]).map((one) => link(one.label as string, one.value as string, one.selected as boolean))];
    }
    return listing;
  }

  protected constructor(
    readonly resource: Resource,
    private readonly args: Fields,
    protected readonly address: string,
  ) {
    const { fields } = resource.source;
    this.search = this.last('q').replaceAll('\0', '').trim();
    const sort = this.last('sort') || resource.sort;
    const named = sort.replace(/^-/, '');
    this.sort = Object.hasOwn(fields, named) && fields[named]?.kind !== 'many' ? sort : resource.sort;
    this.sizes = [...new Set([...PAGE_SIZES, resource.perPage])].sort((a, b) => a - b);
    const perPage = whole(this.last('per_page'), resource.perPage);
    this.perPage = this.sizes.includes(perPage) ? perPage : resource.perPage;
    this.page = Math.max(1, Math.min(whole(this.last('page'), 1), 1e9));

    const scope = resource.scopes.find((one) => one.key === this.last('scope'));
    const positions = [...resource.columns.keys()];
    const chosen = args.columns ?? [];
    const shown = positions.filter((n) => chosen.includes(resource.columns[n]!.name));
    const usual = positions.filter((n) => !resource.columns[n]!.hidden);
    this.columns = shown.length > 0 ? shown : usual;
    this.kept = {
      q: this.search,
      sort: this.sort === resource.sort ? '' : this.sort,
      scope: scope?.key ?? '',
      per_page: this.perPage === resource.perPage ? '' : String(this.perPage),
      columns: shown.length > 0 && String(shown) !== String(usual) ? shown.map((n) => resource.columns[n]!.name) : [],
    };
    this.conditions = scope ? [...(typeof scope.where === 'function' ? scope.where() : scope.where)] : [];
  }

  private last(name: string): string {
    return this.args[name]?.at(-1) ?? '';
  }

  /** The URL of the same list with these changes. */
  url(changes: Kept): string {
    const pairs = Object.entries({ ...this.kept, ...changes }).flatMap(([name, value]) => [value].flat().filter(Boolean).map((one) => [name, one]));
    return this.address + (pairs.length > 0 ? '?' + new URLSearchParams(pairs).toString() : '');
  }

  rows(options: Pick<Query, 'page' | 'perPage' | 'counted'> = {}, only: Condition[] = []): Promise<{ rows: Row[]; total: number }> {
    return this.resource.source.list({ ...this.base, perPage: this.perPage, ...options, filters: [...this.conditions, ...only] });
  }

  get base(): Query {
    return {
      search: this.search,
      searchFields: this.resource.search,
      filters: this.conditions,
      sort: this.sort.replace(/^-/, ''),
      descending: this.sort.startsWith('-'),
    };
  }

  /** Whether the rows are in the order that dragging changes. */
  get dragging(): boolean {
    return this.resource.order !== '' && this.sort === this.resource.order;
  }

  // Filters

  private async options(filter: Filter, field: Field | undefined): Promise<Choice[]> {
    if (typeof filter.options === 'function') {
      return filter.options();
    }
    if (filter.options?.length) {
      return filter.options;
    }
    if (!field) {
      return [];
    }
    const fixed = this.resource.optionsOf(filter.name);
    if (fixed.length > 0) {
      return fixed;
    }
    return field.kind === 'relation' ? this.resource.source.choices(filter.name) : field.kind === 'boolean' ? [[true, 'Yes'], [false, 'No']] : [];
  }

  /** Reads a filter: adds its conditions, and returns what the template needs. */
  private async filter(filter: Filter): Promise<Row> {
    const { name, look = '', where } = filter;
    const kind = filter.kind as string;
    const field = this.resource.source.fields[name];
    const of = field?.kind ?? 'string';
    const param = paramOf(filter);
    const sent = (this.args[param] ?? []).map((one) => one.trim()).filter(Boolean);
    const options = await this.options(filter, field);
    const view: Row = {
      param, label: filter.label || this.resource.label(name), help: filter.help ?? '', look, name, input: 'text', type: TYPES[of] ?? 'text',
      value: '', low: '', high: '', options: [], operators: [], links: [], error: '', active: false,
    };
    let value: unknown;
    let op: Operator = SINGLE[kind] ?? '=';
    const wrong = (message: string): Row => {
      this.error = WRONG;
      return Object.assign(view, { error: message, active: true });
    };
    try {
      if ((options.length > 0 || of === 'relation') && ['equal', 'not_equal', 'in', 'not_in'].includes(kind)) {
        const several = SEVERAL[kind];
        const chosen = several ? sent : sent.slice(-1);
        const picked = options.map(([choice]) => choice).filter((choice) => chosen.includes(text(choice)));
        view.input = several ? 'checkboxes' : 'select';
        view.options = options.map(([one, label]) => ({ value: text(one), label, selected: chosen.includes(text(one)) }));
        if (picked.length > 0) {
          [value, op] = several ? [picked, several] : [picked[0], op];
          this.kept[param] = picked.map(text);
        }
      } else if (kind === 'between') {
        value = this.between(filter, of, param, view);
      } else {
        const one = sent.at(-1) ?? '';
        view.value = one;
        if (kind === 'compare') {
          const table = TEXTS.includes(of) ? COMPARE_TEXT : COMPARE;
          const asked = table.find(([key]) => key === this.last(`${param}.op`)) ?? table[0]!;
          op = asked[1];
          view.input = 'compare';
          view.operators = table.map(([key, , label]) => ({ value: key, label, selected: key === asked[0] }));
          if (one && asked !== table[0]) {
            this.kept[`${param}.op`] = asked[0];
          }
        } else if (DATES[kind]) {
          view.type = DATES[kind];
        }
        if (one) {
          this.kept[param] = one;
          value = DATES[kind] ? period(kind, one, of) : parse(TYPES[of] ? of : 'string', one);
        }
      }
    } catch (error) {
      if (!(error instanceof Refused)) {
        throw error;
      }
      return wrong(error.message);
    }
    if (value === undefined || value === null) {
      return view;
    }
    view.active = true;
    if (where) {
      try {
        this.conditions.push(...where(value));
      } catch (error) {
        return wrong(error instanceof Invalid ? error.message : 'Enter another value.');
      }
    } else if (kind === 'between' || DATES[kind]) {
      const [low, high, last = '<'] = value as [string | null, string | null, Operator?];
      if (low !== null) {
        this.conditions.push([name, '>=', low]);
      }
      if (high !== null) {
        this.conditions.push([name, last, high]);
      }
    } else {
      this.conditions.push([name, op, value]);
    }
    return view;
  }

  /** Days of a date and time are whole days: the end is the start of the day after it. */
  private between(filter: Filter, kind: string, param: string, view: Row): unknown {
    const [from, to] = ['from', 'to'].map((end) => this.last(`${param}.${end}`).trim()) as [string, string];
    const days = kind === 'datetime';
    Object.assign(view, { input: 'range', low: from, high: to, type: days ? 'date' : view.type });
    for (const [end, one] of [['from', from], ['to', to]] as const) {
      if (one) {
        this.kept[`${param}.${end}`] = one;
      }
    }
    if (!from && !to) {
      return undefined;
    }
    const [low, high] = [from, to].map((one) => (one ? parse(days ? 'date' : kind, one) : null)) as [string | null, string | null];
    if (filter.where) {
      return [low, high];
    }
    return days ? [low && low + ' 00:00:00', high && nextDay(high) + ' 00:00:00', '<'] : [low, high, '<='];
  }
}

function nextDay(day: string): string {
  const next = new Date(Date.parse(day + 'T00:00:00Z') + 86_400_000).toISOString();
  if (!/^\d{4}-/.test(next)) {
    throw new Refused('Enter another value.');
  }
  return next.slice(0, 10);
}

/** The first moment of a day, month or year, and that of the next one. */
function period(name: string, sent: string, kind: string): [string, string] {
  let ends: [string, string];
  if (name === 'day') {
    const day = parse('date', sent) as string;
    ends = [day, nextDay(day)];
  } else if (name === 'month') {
    const found = /^([1-9]\d{3})-(0[1-9]|1[0-2])$/.exec(sent);
    if (!found) {
      throw new Refused('Enter a month such as 2026-12.');
    }
    const [year, month] = [Number(found[1]), Number(found[2])];
    ends = [sent + '-01', month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`];
  } else {
    if (!/^[1-9]\d{3}$/.test(sent) || sent === '9999') {
      throw new Refused('Enter a year such as 2026.');
    }
    ends = [`${sent}-01-01`, `${Number(sent) + 1}-01-01`];
  }
  return kind === 'datetime' ? [ends[0] + ' 00:00:00', ends[1] + ' 00:00:00'] : ends;
}

export function whole(sent: string, fallback: number): number {
  return /^\d{1,11}$/.test(sent) ? Number(sent) : fallback;
}

/**
 * The changed numbers of rows that were dragged into the order of `ids`. They share out the numbers they had;
 * numbers that two rows share become one apart.
 */
export function newOrder(rows: Row[], pk: string, name: string, ids: string[]): [Id, number][] {
  const known = new Map(rows.map((row) => [String(row[pk]), row]));
  if (new Set(ids).size !== ids.length || known.size !== ids.length || ids.some((id) => !known.has(id))) {
    throw new Invalid("The list has changed since you opened this page, so the order wasn't saved. Try again.");
  }
  const numbers = rows.map((row) => Number(row[name] ?? 0)).sort((a, b) => a - b);
  for (let n = 1; n < numbers.length; n++) {
    numbers[n] = Math.max(numbers[n]!, numbers[n - 1]! + 1);
  }
  return ids
    .map((id, n): [Row, number] => [known.get(id)!, numbers[n]!])
    .filter(([row, number]) => row[name] === null || Number(row[name]) !== number)
    .map(([row, number]) => [row[pk] as Id, number]);
}

/** Previous, the pages around the current one, and next. */
export function pageLinks(number: number, last: number, url: (page: number) => string): Row[] {
  if (last < 2) {
    return [];
  }
  const shown = [1, number - 2, number - 1, number, number + 1, number + 2, last].filter((page) => page >= 1 && page <= last);
  const result: Row[] = [{ label: '‹', url: number > 1 ? url(number - 1) : '', active: false }];
  let previous = 0;
  for (const page of [...new Set(shown)].sort((a, b) => a - b)) {
    if (page - previous > 1) {
      result.push({ label: '…', url: '', active: false });
    }
    result.push({ label: String(page), url: url(page), active: page === number });
    previous = page;
  }
  return [...result, { label: '›', url: number < last ? url(number + 1) : '', active: false }];
}
