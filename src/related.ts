/** The panels below a detail page: the row that a field points at, a table of rows that belong to the row, or a widget. */
import type { Admin, Context } from './admin';
import type { Fields } from './http';
import { Listing, pageLinks } from './lists';
import type { Kept } from './lists';
import { Resource } from './resource';
import type { Column } from './resource';
import { Invalid, isSecret } from './source';
import type { Condition, Id, Row, Source, SourceOptions } from './source';
import { contentOf } from './widgets';
import type { Content } from './widgets';

/** Gets the row and returns a widget, a list of widgets, text, `html(...)`, or nothing for no panel. */
export type PanelContent = (row: Row) => Content | Promise<Content>;

interface PanelOptions extends SourceOptions {
  /** The fields to show. Default: those that don't look like secrets, and for a table the first eight. */
  list?: (string | Column)[];
  title?: string;
}
interface OnePanel {
  panel: 'one';
  field: string;
  options: PanelOptions;
}
interface ManyPanel {
  panel: 'many';
  of: string;
  options: PanelOptions & { key?: string; sort?: string; perPage?: number };
}
export type Panel = OnePanel | ManyPanel | PanelContent;

/** The row that a relation points at: `one('category_id', { list: ['name'] })`. */
export const one = (field: string, options: PanelOptions = {}): Panel => ({ panel: 'one', field, options });

/**
 * A table of rows that belong to the row. `many('tags')` has the rows of a field of the kind `many`, and
 * `many('comments', { key: 'post_id' })` those of a table whose column `key` points at the row. `sort` is a field, with a minus for
 * the highest first; without it the newest row is first.
 */
export const many = (of: string, options: ManyPanel['options'] = {}): Panel => ({ panel: 'many', of, options });

/** A panel, checked, with a resource that shows its rows. */
export type Planned =
  | { kind: 'content'; content: PanelContent }
  | { kind: 'one'; name: string; title: string; rows: Resource }
  /** `key` is the column that points at the row. Without it, the field `name` of the row has the IDs. */
  | { kind: 'many'; name: string; title: string; rows: Resource; key: string };

const open = (source: Source): string[] => Object.keys(source.fields).filter((name) => !isSecret(name));

/** The panels of a resource. Throws for a mistake. `sourceOf` reads a table. */
export async function plan(
  resource: Resource, panels: Panel[], sourceOf: (table: string, options: SourceOptions) => Promise<Source>,
): Promise<Planned[]> {
  const found: Planned[] = [];
  const { relations = {}, many: links = {} } = resource.options;
  const refuse = (message: string): never => {
    throw new Error(`Super Admin: ${resource.slug} can't have the panel ${message}`);
  };
  for (const panel of panels) {
    if (typeof panel === 'function') {
      found.push({ kind: 'content', content: panel });
    } else if (panel?.panel === 'one') {
      const { field, options } = panel;
      const relation = Object.hasOwn(relations, field) ? relations[field] : undefined;
      if (!relation) {
        return refuse(`one('${field}'): it needs a field in relations.`);
      }
      const source = await sourceOf(relation.table, { pk: relation.key, ...options });
      const rows = new Resource(source, relation.table, { ...options, list: options.list ?? open(source), readOnly: true });
      found.push({ kind: 'one', name: field, title: options.title ?? resource.label(field), rows });
    } else if (panel?.panel === 'many') {
      const { of, options } = panel;
      const { key = '', sort, perPage = 10, title } = options;
      const link = Object.hasOwn(links, of) && !key ? links[of] : undefined;
      if (!link && !key) {
        return refuse(`many('${of}'): it needs a field in many, or a table with { key }.`);
      }
      const table = link?.table ?? of;
      const source = await sourceOf(table, link ? { pk: link.key, ...options } : options);
      if (key && !Object.hasOwn(source.fields, key)) {
        return refuse(`many('${of}'): its column "${key}" doesn't exist. There are: ${Object.keys(source.fields).join(', ')}.`);
      }
      const usual = open(source).filter((name) => name !== key && !['many', 'text', 'json'].includes(source.fields[name]!.kind)).slice(0, 8);
      const rows = new Resource(source, table, { ...options, list: options.list ?? usual, sort, perPage, readOnly: true });
      const name = of.replace(/[^\w-]/g, '-');
      found.push({ kind: 'many', name, title: title ?? (link ? resource.label(of) : rows.title), rows, key });
    } else {
      refuse(`${JSON.stringify(panel)}. Use one, many or a function.`);
    }
  }
  const names = found.flatMap((panel) => (panel.kind === 'content' ? [] : [panel.name]));
  const twice = names.find((name, n) => names.indexOf(name) !== n);
  if (twice) {
    refuse(`"${twice}" twice.`);
  }
  return found;
}

/** One of the tables of a page. Its names in the URL start with that of the table. */
class Part extends Listing {
  private readonly others: Fields;

  constructor(
    private readonly name: string,
    resource: Resource,
    args: Fields,
    address: string,
  ) {
    const own = Object.entries(args).filter(([key]) => key.startsWith(name + '.'));
    super(resource, Object.fromEntries(own.map(([key, values]) => [key.slice(name.length + 1), values])), address);
    this.others = Object.fromEntries(Object.entries(args).filter(([key]) => !key.startsWith(name + '.')));
  }

  override url(changes: Kept): string {
    const own = Object.fromEntries(Object.entries({ ...this.kept, ...changes }).map(([key, value]) => [`${this.name}.${key}`, value]));
    return `${this.address}${queryOf({ ...this.others, ...own })}#related-${this.name}`;
  }
}

function queryOf(values: Kept): string {
  const pairs = Object.entries(values).flatMap(([name, value]) => [value].flat().filter(Boolean).map((text) => [name, text]));
  return pairs.length > 0 ? '?' + new URLSearchParams(pairs).toString() : '';
}

/** The panels for the template. `address` is the URL of the detail page. */
export async function relatedView(admin: Admin, ctx: Context, resource: Resource, row: Row, address: string): Promise<Row[]> {
  const shown: Row[] = [];
  for (const panel of resource.panels) {
    if (panel.kind === 'content') {
      const content = await panel.content(row);
      if (content !== null && content !== undefined) {
        shown.push({ kind: 'content', content: contentOf(content) });
      }
      continue;
    }
    const { page, rows } = await pageOf(admin, ctx, panel.rows);
    const link = (pk: unknown): string => (page ? ctx.link('GET', `/${page.slug}/${encodeURIComponent(String(pk))}`) : '');
    shown.push(panel.kind === 'one' ? await oneView(admin, ctx, panel, rows, row, link) : await manyView(admin, ctx, panel, rows, row, link, {
      address, linked: page !== undefined, pk: row[resource.source.pk] as Id,
    }));
  }
  return shown;
}

/** The resource with the pages of these rows, if the panel has one. The admin then sees only the rows they reach there. */
async function pageOf(admin: Admin, ctx: Context, rows: Resource): Promise<{ page?: Resource; rows: Resource }> {
  const page = [...(await admin.ready()).values()].find((one) => one.source.table === rows.source.table);
  if (!page?.owner) {
    return { page, rows };
  }
  const { source } = await admin.reached(ctx, page);
  return { page, rows: Object.assign(Object.create(Resource.prototype) as Resource, rows, { source }) };
}

type Link = (pk: unknown) => string;

async function oneView(admin: Admin, ctx: Context, { name, title }: Planned & { kind: 'one' }, rows: Resource, row: Row, link: Link): Promise<Row> {
  const value = row[name] as Id | null;
  const found = value === null || value === undefined ? null : await rows.source.get(value);
  const fields: Row[] = [];
  const labels = found ? await rows.labels(rows.columns, [found]) : {};
  for (const column of found ? rows.columns : []) {
    fields.push({ label: column.label ?? rows.label(column.name), value: await rows.text(column, found as Row, labels, admin.fileUrl(ctx)) });
  }
  return { kind: 'one', title, found: found !== null, url: found ? link(value) : '', fields };
}

async function manyView(
  admin: Admin, ctx: Context, { name, title, key }: Planned & { kind: 'many' }, rows: Resource, row: Row, link: Link,
  { address, linked, pk }: { address: string; linked: boolean; pk: Id },
): Promise<Row> {
  const { source } = rows;
  const only: Condition[] = key ? [[key, '=', pk]] : [[source.pk, 'in', row[name] ?? []]];
  const listing = new Part(name, rows, ctx.request.query, address);
  let [found, total, number, last, error] = [[] as Row[], 0, listing.page, 1, ''];
  try {
    ({ rows: found, total } = await listing.rows({ page: number }, only));
    last = Math.max(1, Math.ceil(total / listing.perPage));
    if (number > last) {
      number = last;
      ({ rows: found, total } = await listing.rows({ page: number }, only));
    }
  } catch (problem) {
    if (!(problem instanceof Invalid)) {
      throw problem;
    }
    error = problem.message;
  }
  const columns = listing.columns.map((n) => rows.columns[n] as Column);
  const full = await rows.related(columns, found);
  const labels = await rows.labels(columns, full);
  const lines: Row[] = [];
  for (const one of full) {
    const cells: unknown[] = [];
    for (const column of columns) {
      cells.push(await rows.text(column, one, labels, admin.fileUrl(ctx)));
    }
    lines.push({ cells, show: link(one[source.pk]) });
  }
  return {
    kind: 'many', name, title, total, error, headers: admin.headers(listing, columns), linked, span: columns.length + 1, rows: lines,
    links: pageLinks(number, last, (page) => listing.url({ page: String(page) })),
  };
}
