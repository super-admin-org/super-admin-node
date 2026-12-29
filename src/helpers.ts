/** Tools for developers: a database terminal, the commands, the routes, and a scaffold that writes tables and resources. */
import type { Knex } from 'knex';

import type { Admin, Context } from './admin';
import { COMMANDS, OPTIONS, runCommand } from './commands';
import type { PanelResponse } from './http';
import { scaffoldPage } from './make';
import { METHODS, routesOf } from './routes';
import type { Row } from './source';
import { runSql } from './sql';
import { missing, stackOf, tail, took } from './tools';
import type { Extension, Tool } from './tools';

/** The rows that the terminal shows. */
export const LIMITS = { rows: 1000 };
const CELL = 2000;
const OUTPUT = 100_000;
const COLORS: Record<string, string> = { GET: 'bg-success', POST: 'bg-primary', PUT: 'bg-warning', PATCH: 'bg-warning', DELETE: 'bg-danger' };
/** They ask for a password or show one, or write code. */
const LEFT_OUT = ['install', 'create-user', 'reset-password', 'make'];

/** What the function of a command gets. */
export class CommandRun {
  text = '';

  /** `args` are the words after the command's name. */
  constructor(readonly args: string[]) {}

  write(text: string): void {
    this.text = tail(`${this.text}${text}\n`, OUTPUT);
  }
}

export type CommandWork = (run: CommandRun) => unknown;

export interface HelpersOptions {
  /** More Knex instances for the terminal, by name. */
  databases?: Record<string, Knex>;
  /** Returns the Express application, a router of Koa, or a list of `{ method, path }`, for the page Routes. */
  routes?: () => unknown;
  /**
   * The folder that the scaffold writes resources to, such as `admin`. It writes code into the project, so set it only on a
   * developer's computer.
   */
  scaffold?: string;
  /** The folder of Knex migrations. It lets the scaffold write new tables too. */
  migrations?: string;
  /** The seconds that a statement or a command may take. Default: 60. */
  timeout?: number;
}

/**
 * `admin.extend(new Helpers())`. Whoever has the permission `ext.helpers` runs any SQL and any command, and so can do everything:
 * give it only to developers, and think twice before you install the helpers in production.
 */
export class Helpers implements Extension {
  readonly title = 'Helpers';
  readonly description = 'A database terminal, the commands, the routes, and a scaffold. For developers.';
  readonly commands = new Map<string, { help: string; work: CommandWork }>();
  timeout: number;
  private databases: Record<string, Knex>;

  constructor(readonly options: HelpersOptions = {}) {
    this.timeout = options.timeout ?? 60;
    this.databases = options.databases ?? {};
  }

  /** Adds a command of your own to the page Commands. */
  command(name: string, help: string, work: CommandWork): this {
    if (!name || this.commands.has(name) || /\s/.test(name)) {
      throw new Error(`Super Admin: "${name}" can't be the name of a command, or is taken.`);
    }
    this.commands.set(name, { help, work });
    return this;
  }

  register(admin: Admin): void {
    const permission = { name: 'Helpers', slug: 'ext.helpers', paths: '/helpers\r\n/helpers/*' };
    const add = (slug: string, title: string, icon: string, open: Tool['open']): void => {
      admin.tool({ slug: `helpers/${slug}`, title, icon, open, permission, group: { title: 'Helpers', icon: 'icon-cogs' } });
    };
    this.databases = { ...admin.backend.databases?.(), ...this.databases };
    if (this.options.scaffold) {
      add('scaffold', 'Scaffold', 'icon-keyboard', scaffoldPage(this.options.scaffold, this.options.migrations ?? ''));
    }
    add('database', 'Database terminal', 'icon-database', (panel, ctx, rest) => this.database(panel, ctx, rest));
    add('commands', 'Commands', 'icon-terminal', (panel, ctx, rest) => this.commandsPage(panel, ctx, rest));
    if (this.options.routes) {
      add('routes', 'Routes', 'icon-list', (panel, ctx, rest) => this.routes(panel, ctx, rest));
    }
  }

  // The database terminal

  private async database(admin: Admin, ctx: Context, rest: string[]): Promise<PanelResponse> {
    const { request } = ctx;
    if (rest.length > 0 || !['GET', 'POST'].includes(request.method)) {
      throw missing();
    }
    const [name, sql] = [request.value('connection'), request.value('sql')];
    let result: Row | null = null;
    if (request.method === 'POST') {
      const database = Object.hasOwn(this.databases, name) ? this.databases[name] : undefined;
      if (!database) {
        result = { error: 'Choose a connection.' };
      } else {
        result = sql.trim() ? await this.runSql(database, sql.trim()) : { error: 'Type a statement, such as select 1.' };
      }
    }
    return admin.render(ctx, 'helpers-database.html', {
      title: 'Database terminal', connections: Object.keys(this.databases), connection: name, sql, result, action: ctx.link('POST', '/helpers/database'),
    }, 200, 'helpers/database');
  }

  private async runSql(database: Knex, given: string): Promise<Row> {
    // As in the MySQL client: \G shows each row as a list of its columns.
    const vertical = given.endsWith('\\G');
    const sql = given.replace(/\\G$/, '').trim().replace(/;+$/, '');
    const begun = performance.now();
    try {
      const { columns, rows, changed } = await runSql(database, sql, LIMITS.rows + 1, this.timeout);
      return {
        error: '', columns, rows: rows.slice(0, LIMITS.rows).map((row) => row.map(cellOf)), more: rows.length > LIMITS.rows, changed, vertical,
        took: took(performance.now() - begun),
      };
    } catch (error) { // Whatever the driver says is the answer.
      return { error: (error instanceof Error && error.message) || String(error) };
    }
  }

  // Commands

  private async commandsPage(admin: Admin, ctx: Context, rest: string[]): Promise<PanelResponse> {
    const { request } = ctx;
    if (rest.length > 0 || !['GET', 'POST'].includes(request.method)) {
      throw missing();
    }
    const command = request.method === 'POST' ? request.value('command').trim() : request.arg('command');
    let result: Row | null = null;
    if (request.method === 'POST') {
      const begun = performance.now();
      const { code, output, error } = await this.runCommand(admin, command);
      result = { code, output: output.replace(/^\n+|\n+$/g, ''), error, took: took(performance.now() - begun) };
    }
    const own = [...this.commands].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, { help }]) => ({ name, help }));
    const panel = COMMANDS.filter(([name]) => !LEFT_OUT.includes(name)).map(([name, help]) => ({ name, help }));
    const groups = [{ name: 'The application', commands: own }, { name: 'Super Admin', commands: panel }].filter(({ commands }) => commands.length > 0);
    return admin.render(ctx, 'helpers-commands.html', {
      title: 'Commands', groups, command, result, action: ctx.link('POST', '/helpers/commands'), address: request.url('/helpers/commands'),
    }, 200, 'helpers/commands');
  }

  /** The exit code, the output, and why it didn't run or end. */
  private async runCommand(admin: Admin, line: string): Promise<{ code: number; output: string; error: string }> {
    let words: string[];
    try {
      words = splitWords(line);
    } catch (error) {
      return { code: 1, output: '', error: (error as Error).message };
    }
    const [name, ...args] = words;
    if (!name) {
      return { code: 1, output: '', error: 'Type a command.' };
    }
    const own = this.commands.get(name);
    if (!own) {
      return this.runPanel(admin, name, args);
    }
    const run = new CommandRun(args);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((done) => {
      timer = setTimeout(() => done('late'), this.timeout * 1000);
    });
    const work = (async () => {
      const result = await own.work(run);
      if (result !== undefined && result !== null) {
        run.write(String(result));
      }
      return '';
    })().catch((error: unknown) => `${stackOf(error)}\n`);
    const failed = await Promise.race([work, late]);
    clearTimeout(timer);
    if (failed === 'late') {
      return { code: 1, output: run.text, error: `The command still runs after ${this.timeout} seconds, and its result won't be shown here.` };
    }
    return { code: failed ? 1 : 0, output: run.text + failed, error: '' };
  }

  private async runPanel(admin: Admin, name: string, args: string[]): Promise<{ code: number; output: string; error: string }> {
    const known = COMMANDS.find(([one]) => one === name);
    if (!known || LEFT_OUT.includes(name)) {
      return { code: 1, output: '', error: `There is no command ${name}${known ? ' here' : ''}.` };
    }
    if (args.includes('--work')) {
      return { code: 1, output: '', error: "This command doesn't end. Run it in a terminal." };
    }
    if (args.includes('--help') || args.includes('-h')) {
      return { code: 0, output: `${name}: ${known[1]}\nOptions: ${OPTIONS[name]?.map((option) => `--${option}`).join(' ') || 'none'}`, error: '' };
    }
    try {
      const lines = await runCommand(admin, name, args, {
        ask: async (question) => {
          throw new Error(`${question.trim()} Add --force to say yes.`);
        },
      });
      return { code: 0, output: lines.join('\n'), error: '' };
    } catch (error) {
      return { code: 1, output: '', error: (error as Error).message };
    }
  }

  // Routes

  private async routes(admin: Admin, ctx: Context, rest: string[]): Promise<PanelResponse> {
    const { request } = ctx;
    if (rest.length > 0 || request.method !== 'GET') {
      throw missing();
    }
    const every = routesOf(await this.options.routes?.());
    const wanted = Object.fromEntries(['method', 'path', 'name', 'handler', 'sort'].map((name) => [name, request.arg(name).trim()])) as Record<string, string>;
    const found = every.filter((one) =>
      (!wanted.method || one.methods.length === 0 || one.methods.includes(wanted.method))
      && (['path', 'name', 'handler'] as const).every((name) => one[name].toLowerCase().includes((wanted[name] as string).toLowerCase())));
    if (wanted.sort === 'path' || wanted.sort === '-path') {
      const way = wanted.sort === 'path' ? 1 : -1;
      found.sort((a, b) => (a.path < b.path ? -way : a.path > b.path ? way : 0));
    }
    const kept = Object.entries(wanted).filter(([name, value]) => value && name !== 'sort');
    return admin.render(ctx, 'helpers-routes.html', {
      title: 'Routes', total: every.length, wanted, methods: METHODS,
      routes: found.map((one) => ({
        ...one, methods: (one.methods.length > 0 ? one.methods : ['ANY']).map((name) => ({ name, badge: COLORS[name] ?? 'bg-secondary' })),
      })),
      sort_url: '?' + new URLSearchParams([...kept, ['sort', wanted.sort === 'path' ? '-path' : 'path']]).toString(),
    }, 200, 'helpers/routes');
  }
}

function cellOf(value: unknown): Row {
  if (value === null || value === undefined) {
    return { text: 'NULL', empty: true };
  }
  if (Buffer.isBuffer(value)) {
    return { text: '0x' + value.toString('hex', 0, 64) + (value.length > 64 ? `… (${value.length} bytes)` : ''), empty: false };
  }
  const text = value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return { text: text.length <= CELL ? text : text.slice(0, CELL) + '…', empty: false };
}

/** The words of a line, as a shell splits it: `'a b'` and `"a b"` are one word. A backslash is only a letter. */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  let [word, quote, started] = ['', '', false];
  for (const letter of line) {
    if (quote) {
      if (letter === quote) {
        quote = '';
      } else {
        word += letter;
      }
    } else if (letter === '"' || letter === "'") {
      [quote, started] = [letter, true];
    } else if (/\s/.test(letter)) {
      if (started) {
        words.push(word);
      }
      [word, started] = ['', false];
    } else {
      [word, started] = [word + letter, true];
    }
  }
  if (quote) {
    throw new Error("A quote isn't closed.");
  }
  return started ? [...words, word] : words;
}
