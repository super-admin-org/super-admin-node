/** Writes a resource for a table, and a migration for a new table with it: the command `make` and the page Scaffold. */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

import type { Admin, Context } from './admin';
import type { PanelResponse } from './http';
import { isSecret } from './source';
import type { Field, Relation, Row } from './source';
import { missing, two } from './tools';

const KINDS = ['string', 'text', 'integer', 'decimal', 'boolean', 'date', 'datetime', 'time', 'email', 'url', 'json', 'file', 'image', 'choice', 'relation'];
/** Text fields whose name tells the input. */
const NAMED: Record<string, string> = { color: 'color', phone: 'phone', ip: 'ip', ip_address: 'ip', icon: 'icon', timezone: 'timezone', email: 'email', url: 'url' };
const LABELS = ['name', 'title', 'label', 'username', 'email', 'slug'];

/** What the generator needs to know of a field. */
interface Known {
  name: string;
  kind: string;
  options?: string[];
  relation?: Relation;
  /** Whether the kind must be named, because the column's type doesn't tell it. */
  named?: boolean;
  editable: boolean;
}

interface NewField {
  name: string;
  kind: string;
  nullable: boolean;
  unique: boolean;
  index: boolean;
  options: string[];
  target: string;
}

export interface Output {
  /** The paths and the code to show. */
  files: { path: string; code: string }[];
  /** What to do next, with the code for it. */
  steps: { text: string; code: string }[];
  written: boolean;
}

export function plural(word: string): string {
  return /[^aeiou]y$/.test(word) ? word.slice(0, -1) + 'ies' : word + (/(s|x|z|ch|sh)$/.test(word) ? 'es' : 's');
}

const quoted = (value: unknown): string => `'${String(value).replace(/['\\]/g, '\\$&').replaceAll('\n', '\\n')}'`;
const keyOf = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : quoted(name));
const titleOf = (table: string): string => {
  const text = table.replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const slugOf = (table: string): string => table.replace(/[^A-Za-z0-9_-]+/g, '-').replaceAll('_', '-').toLowerCase();

// The code of a resource

function list(name: string, items: string[]): string {
  const line = `${name}: [${items.join(', ')}],`;
  return line.length <= 110 ? line : [`${name}: [`, ...items.map((item) => `  ${item},`), '],'].join('\n');
}

function resourceCode(table: string, pk: string, fields: Known[], modules: boolean): string {
  const shown = fields.filter(({ name }) => name !== pk && !isSecret(name));
  const given = shown.filter(({ editable }) => editable);
  const brief = given.filter(({ kind }) => !['text', 'json', 'file'].includes(kind));
  const columns = [pk, ...brief.slice(0, 7).map(({ name }) => name), ...shown.filter(({ name }) => name === 'created_at').map(({ name }) => name)];
  const search = given.filter(({ kind, options }) => ['string', 'text', 'email', 'url'].includes(kind) && !options).map(({ name }) => name).slice(0, 3);
  const filters = given.filter(({ kind, options }) => ['boolean', 'date', 'datetime', 'relation'].includes(kind) || options).map(({ name }) => name).slice(0, 5);
  const form = given.map(({ name, kind, options }) => {
    if (options) {
      return `{ name: ${quoted(name)}, options: [${options.map((one) => `[${quoted(one)}, ${quoted(titleOf(one.replaceAll('-', ' ')))}]`).join(', ')}] }`;
    }
    return kind === 'string' && NAMED[name] ? `{ name: ${quoted(name)}, kind: ${quoted(NAMED[name])} }` : quoted(name);
  });
  const relations = given.filter(({ relation }) => relation).map(({ name, relation }) => {
    const { table: target, label } = relation as Relation;
    return `  ${keyOf(name)}: { table: ${quoted(target)}${label && label !== 'name' ? `, label: ${quoted(label)}` : ''} },`;
  });
  const kinds = given.filter(({ named }) => named).map(({ name, kind }) => `${keyOf(name)}: ${quoted(kind)}`);
  const lines = [
    `title: ${quoted(titleOf(table))},`,
    ...(slugOf(table) === table ? [] : [`slug: ${quoted(slugOf(table))},`]),
    ...(pk === 'id' ? [] : [`pk: ${quoted(pk)},`]),
    ...(relations.length > 0 ? ['relations: {', ...relations, '},'] : []),
    ...(kinds.length > 0 ? [`kinds: { ${kinds.join(', ')} },`] : []),
    list('list', columns.map(quoted)),
    ...(search.length > 0 ? [list('search', search.map(quoted))] : []),
    ...(filters.length > 0 ? [list('filters', filters.map(quoted))] : []),
    list('form', form),
  ].join('\n').split('\n').map((line) => `    ${line}`);
  return [
    `// The pages of ${titleOf(table).toLowerCase()} in the panel. The generator of Super Admin wrote them: change what you like.`,
    `${modules ? 'export default' : 'module.exports ='} (admin) => {`, `  admin.resource(${quoted(table)}, {`, ...lines, '  });', '};', '',
  ].join('\n');
}

// Files

/** Whether Node.js reads the .js files of a folder as ES modules. */
function isModule(folder: string): boolean {
  for (let at = resolve(folder); ; at = dirname(at)) {
    const file = join(at, 'package.json');
    if (existsSync(file)) {
      return (JSON.parse(readFileSync(file, 'utf8')) as { type?: string }).type === 'module';
    }
    if (dirname(at) === at) {
      return false;
    }
  }
}

const shortPath = (path: string): string => {
  const near = relative(process.cwd(), path);
  return (near.startsWith('..') ? path : near).replaceAll('\\', '/');
};

function checkFree(path: string, replace: boolean): void {
  if (existsSync(path) && !replace) {
    throw new Error(`${shortPath(path)} exists already. Choose to replace it, or delete it first.`);
  }
}

async function write(path: string, code: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, code);
}

export interface MakeOptions {
  replace?: boolean;
  preview?: boolean;
}

function stepsOf(admin: Admin, folder: string, before: Output['steps'] = []): Output['steps'] {
  const load = admin.loaded.includes(resolve(folder)) ? [] : [{
    text: 'Load the folder when the application starts, once, before it serves the panel:',
    code: `await admin.load(${quoted(folder.replaceAll('\\', '/'))});`,
  }];
  return [...before, ...load, { text: 'Restart the application, and add the page to the menu:', code: 'npx super-admin menu ./admin.js' }];
}

/** Writes the resource of a table that exists. */
export async function make(admin: Admin, table: string, folder: string, options: MakeOptions = {}): Promise<Output> {
  const tables = (await admin.backend.tables?.()) ?? [];
  if (!tables.includes(table)) {
    throw new Error(`There is no table ${table}. There are: ${tables.join(', ') || 'none'}.`);
  }
  const { fields, pk } = await sourceOf(admin, table);
  const known: Known[] = [];
  for (const field of Object.values(fields)) {
    const relation = await relationOf(admin, field, tables);
    known.push({ name: field.name, kind: relation ? 'relation' : field.kind, relation, editable: field.editable });
  }
  const path = join(folder, `${table.replace(/[^\w-]+/g, '_')}.js`);
  const code = resourceCode(table, pk, known, isModule(folder));
  if (!options.preview) {
    checkFree(path, options.replace ?? false);
    await write(path, code);
  }
  return { files: [{ path: shortPath(resolve(path)), code }], steps: stepsOf(admin, folder), written: !options.preview };
}

async function sourceOf(admin: Admin, table: string): Promise<{ fields: Record<string, Field>; pk: string }> {
  try {
    return await admin.backend.source(table);
  } catch {
    throw new Error(`The table ${table} has no column id. Write its resource by hand, with the option pk.`);
  }
}

/** `category_id` points at the table categories, or at one whose name ends in _categories. */
async function relationOf(admin: Admin, { name, kind }: Field, tables: string[]): Promise<Relation | undefined> {
  if (!name.endsWith('_id') || !['integer', 'string'].includes(kind)) {
    return undefined;
  }
  const wanted = plural(name.slice(0, -3));
  const table = tables.find((one) => one === wanted) ?? tables.find((one) => one.endsWith('_' + wanted));
  return table ? { table, label: await labelOf(admin, table) } : undefined;
}

async function labelOf(admin: Admin, table: string): Promise<string> {
  const { fields } = await sourceOf(admin, table);
  return LABELS.find((one) => fields[one]) ?? 'id';
}

// A new table

const LINE = /^(\w+)\s*[\s:]\s*([a-z]+)(?::([^?]*?))?(\?)?((?:\s+(?:unique|index))*)$/;

/** One field a line: a name and a type, such as `price decimal?`, `status choice:draft,live` or `category_id relation:categories`. */
export function parseFields(text: string, stamps: boolean): NewField[] {
  const names = new Set(['id', ...(stamps ? ['created_at', 'updated_at'] : [])]);
  const found = text.split('\n').map((line) => line.trim()).filter(Boolean).map((line): NewField => {
    const parts = LINE.exec(line);
    if (!parts) {
      throw new Error(`"${line}" isn't a field. Write a name and a type, such as title string.`);
    }
    const [, name = '', kind = '', given = '', empty, words = ''] = parts;
    const more = given.trim();
    if (!/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(name) || name.length > 50 || names.has(name)) {
      throw new Error(`"${name}" can't be the name of a field: it is taken, or not in the form of unit_price.`);
    }
    if (!KINDS.includes(kind)) {
      throw new Error(`${name} has the type ${kind}. Use one of ${KINDS.join(', ')}.`);
    }
    const options = kind === 'choice' ? more.split(',').map((one) => one.trim()) : [];
    if (kind === 'choice' && (new Set(options).size < options.length || !options.every((one) => /^[A-Za-z][\w-]{0,48}$/.test(one)))) {
      throw new Error(`${name} needs its choices, such as ${name} choice:draft,live.`);
    }
    if (kind === 'relation' && (!/^\w+$/.test(more) || !name.endsWith('_id') || name === '_id')) {
      throw new Error(`A relation ends in _id and names its table, such as category_id relation:categories, and not ${line}.`);
    }
    if (more && kind !== 'choice' && kind !== 'relation') {
      throw new Error(`"${line}" isn't a field. Only choice and relation take something after a colon.`);
    }
    names.add(name);
    const all = words.split(/\s+/);
    return { name, kind, nullable: Boolean(empty), unique: all.includes('unique'), index: all.includes('index'), options, target: kind === 'relation' ? more : '' };
  });
  if (found.length === 0) {
    throw new Error('Write at least one field, such as title string.');
  }
  return found;
}

const COLUMNS: Record<string, (name: string) => string> = {
  string: (name) => `string(${name})`, text: (name) => `text(${name})`, integer: (name) => `integer(${name})`, decimal: (name) => `decimal(${name}, 12, 2)`,
  boolean: (name) => `boolean(${name})`, date: (name) => `date(${name})`, datetime: (name) => `datetime(${name}, { useTz: false })`,
  time: (name) => `time(${name})`, email: (name) => `string(${name}, 254)`, url: (name) => `string(${name}, 500)`, json: (name) => `json(${name})`,
  file: (name) => `string(${name})`, image: (name) => `string(${name})`, choice: (name) => `string(${name}, 50)`, relation: (name) => `integer(${name})`,
};

/** Writes a migration for a new table, and its resource. */
export async function makeTable(
  admin: Admin, table: string, text: string, folder: string, migrations: string, options: MakeOptions & { stamps?: boolean } = {},
): Promise<Output> {
  const { stamps = true, replace = false, preview = false } = options;
  if (!/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(table) || table.length > 50) {
    throw new Error('The name must be the name of a table, such as blog_posts.');
  }
  const fields = parseFields(text, stamps);
  const tables = (await admin.backend.tables?.()) ?? [];
  if (tables.includes(table)) {
    throw new Error(`There is a table ${table} already.`);
  }
  const known: Known[] = [];
  const lines = ["    table.increments('id');"];
  for (const one of fields) {
    let column = `    table.${COLUMNS[one.kind]!(quoted(one.name))}`;
    let relation: Relation | undefined;
    if (one.target) {
      if (!tables.includes(one.target)) {
        throw new Error(`${one.name}: there is no table ${one.target}.`);
      }
      const { fields: theirs, pk } = await sourceOf(admin, one.target);
      relation = { table: one.target, label: await labelOf(admin, one.target) };
      column = theirs[pk]?.kind === 'integer' ? column + '.unsigned()' : `    table.string(${quoted(one.name)})`;
      column += `.references(${quoted(pk)}).inTable(${quoted(one.target)})`;
    }
    column += one.nullable ? '.nullable()' : '.notNullable()';
    column += one.kind === 'boolean' && !one.nullable ? '.defaultTo(false)' : '';
    column += (one.unique ? '.unique()' : '') + (one.index ? '.index()' : '');
    lines.push(column + ';');
    known.push({
      name: one.name, kind: one.kind === 'choice' ? 'string' : one.kind, relation, editable: true, options: one.kind === 'choice' ? one.options : undefined,
      named: ['email', 'url', 'json', 'file', 'image', 'boolean'].includes(one.kind),
    });
  }
  if (stamps) {
    lines.push(...['created_at', 'updated_at'].map((name) => `    table.datetime('${name}', { useTz: false });`));
    known.push(...['created_at', 'updated_at'].map((name) => ({ name, kind: 'datetime', editable: false })));
  }
  const modules = isModule(migrations);
  const define = (name: string, body: string[]): string[] =>
    [`${modules ? `export const ${name} =` : `exports.${name} =`} (knex) =>`, ...body, ''];
  const migration = [
    ...define('up', [`  knex.schema.createTable(${quoted(table)}, (table) => {`, ...lines, '  });']),
    ...define('down', [`  knex.schema.dropTable(${quoted(table)});`]),
  ].join('\n');
  const now = new Date();
  const stamp = [now.getFullYear(), ...[now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()].map(two)].join('');
  const [first, second] = [join(migrations, `${stamp}_create_${table}.js`), join(folder, `${table}.js`)];
  const code = resourceCode(table, 'id', known, isModule(folder));
  if (!preview) {
    checkFree(second, replace);
    await write(second, code);
    await write(first, migration);
  }
  return {
    files: [{ path: shortPath(resolve(first)), code: migration }, { path: shortPath(resolve(second)), code }],
    steps: stepsOf(admin, folder, [{ text: 'Make the table:', code: 'npx knex migrate:latest' }]), written: !preview,
  };
}

// The page

export function scaffoldPage(folder: string, migrations: string): (admin: Admin, ctx: Context, rest: string[]) => Promise<PanelResponse> {
  return async (admin, ctx, rest) => {
    const { request } = ctx;
    if (rest.length > 0 || !['GET', 'POST'].includes(request.method)) {
      throw missing();
    }
    // The tables without a resource.
    const used = [...(await admin.ready()).values()].map(({ source }) => source.table);
    const choices = ((await admin.backend.tables?.()) ?? []).filter((table) => !used.includes(table));
    const sent: Row = Object.fromEntries(['model', 'name', 'fields'].map((name) => [name, request.value(name).trim()]));
    const posted = request.method === 'POST';
    const options = { stamps: !posted || Boolean(request.value('stamps')), replace: Boolean(request.value('replace')), preview: request.value('do') !== 'write' };
    let [output, error] = [null as Output | null, ''];
    if (posted) {
      try {
        if (request.value('what') === 'model') {
          if (!choices.includes(sent.model)) {
            throw new Error('Choose a table.');
          }
          output = await make(admin, sent.model, folder, options);
        } else if (migrations) {
          output = await makeTable(admin, sent.name, sent.fields, folder, migrations, options);
        } else {
          throw new Error('Pass migrations to Helpers: the folder of your Knex migrations.');
        }
      } catch (wrong) {
        error = (wrong as Error).message;
      }
    }
    return admin.render(ctx, 'helpers-scaffold.html', {
      title: 'Scaffold', action: ctx.link('POST', '/helpers/scaffold'), error, what: 'model', existing: 'Table', choices, makes_new: Boolean(migrations),
      sent, stamps: options.stamps, replace: options.replace, kinds: KINDS, name_label: 'Table', name_hint: 'blog_posts',
      target: 'category_id relation:categories', new_title: 'A new table', files: output?.files ?? [], steps: output?.steps ?? [],
      written: output?.written ?? false,
    }, error ? 422 : 200, 'helpers/scaffold');
  };
}
