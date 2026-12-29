/** Shows log files, sums up their errors, and suggests how to solve them. `LogFile` writes such files. */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { lstat, open, readdir, readFile, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import type { Admin, Context } from './admin';
import { PanelResponse } from './http';
import { hiddenIn } from './sensitive';
import type { Mask } from './sensitive';
import type { Row } from './source';
import { dayOf, missing, stackOf, two } from './tools';
import type { Extension } from './tools';

/** The entries of a page. */
const PAGE = 50;
/** How much is read at once, how much of a file one request reads, and how much of its end the summary covers. */
export const SIZES = { chunk: 512 << 10, scan: 8 << 20, analyzed: 2 << 20 };
/** The characters of an entry that the page shows. */
const SHOWN = 20_000;
const [ISSUES, ACTIVITY] = [8, 6];
const LEVELS = ['error', 'warning', 'info', 'debug'];
const BADGES: Record<string, string> = { error: 'bg-danger', warning: 'bg-warning', info: 'bg-info' };

const NAMES: Record<string, string> = {
  critical: 'error', fatal: 'error', alert: 'error', emergency: 'error', panic: 'error', err: 'error', error: 'error',
  warn: 'warning', warning: 'warning', notice: 'info', information: 'info', info: 'info', log: 'info', http: 'info',
  debug: 'debug', trace: 'debug', verbose: 'debug', silly: 'debug',
};
const WORDS = Object.keys(NAMES).sort((a, b) => b.length - a.length).join('|');
const UPPER = WORDS.toUpperCase();
const TIME = '\\d{4}-\\d\\d-\\d\\d[T ]\\d\\d:\\d\\d(?::\\d\\d(?:[.,]\\d+)?)?(?: ?(?:Z|[+-]\\d\\d:?\\d\\d))?';
const TIMED = new RegExp(`^\\[?(${TIME})\\]?(?=\\W|$)[ \\t|:-]*(.*)`, 's');
const LEVEL = new RegExp(`(?:^|[ \\t|(\\[])(?:(${UPPER})(?=[ \\t\\]|):]|$)|(?<=\\[)(${WORDS})(?=\\])|(?:^|(?<=[ \\t]))(${WORDS})(?=:))`);
const LEVEL_FIRST = new RegExp(`^\\[?(${UPPER})\\]?(?::|[ \\t])[ \\t|-]*(?:\\[?(${TIME})\\]?[ \\t|:-]*)?(.*)`, 's');
const CRASH = /^(?:Traceback \(most recent call last\):|(?:Uncaught )?[\w$.]*(?:Error|Exception)\b[^\n]*:)/;
const PYTHON = 'Traceback (most recent call last):';
const CHAINED = /^(?:During handling of the above exception|The above exception was the direct cause)/;
const NODE_ERROR = /^(?:Uncaught )?([\w$.]*(?:Error|Exception)[\w$]*)(?: \[\w+\])?(?:: ([^\n]*))?(?:\n(?!\s+at )[^\n]*)*\n\s+at /m;
const PYTHON_FRAME = /^\s*File "([^"]+)", line (\d+)/gm;
const NODE_FRAME = /^\s+at (?:[^\n]*?\()?(?:file:\/\/\/?)?([^()\s][^()\n]*?):(\d+):\d+\)?$/gm;
const PACKAGES = /site-packages|dist-packages|node_modules|^node:|^<|[\\/]lib[\\/]python\d/i;
const VARYING: [RegExp, string][] = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>'],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>'],
  [/\b0x[0-9a-f]+\b/gi, '<hex>'],
  [/\d+/g, '#'],
];

export interface Entry {
  time: string;
  level: string;
  message: string;
  attrs: [string, string][];
  /** The lines below the first, such as a stack trace. */
  more: string;
  /** The number of its first line in the text. */
  at: number;
  /** Whether no logger wrote it: the error went to the file as the interpreter printed it. */
  crash: boolean;
}

const entryOf = (time: string, level: string, message: string, attrs: [string, string][] = []): Entry =>
  ({ time, level, message, attrs, more: '', at: 0, crash: false });
const isIssue = ({ level }: Entry): boolean => level === 'error' || level === 'warning';
const short = (text: string): string => (text.length <= SHOWN ? text : text.slice(0, SHOWN) + '… (download the file for the rest)');
const viewOf = (entry: Entry): Row => ({
  time: entry.time, level: entry.level, badge: BADGES[entry.level] ?? 'bg-secondary', message: short(entry.message),
  attrs: entry.attrs.map(([key, value]) => ({ key, value: short(value) })), more: short(entry.more.trimEnd()),
});

/** Explains an error and how to solve it. The page shows the commands, and never runs them. */
export interface Fix {
  title: string;
  cause: string;
  steps?: string[];
  commands?: string[];
}

// Reading

/** The entry that starts with this line, or null when the line belongs to the entry above it. */
export function head(line: string, mask: Mask): Entry | null {
  if (line.startsWith('{')) {
    return jsonEntry(line, mask);
  }
  const timed = TIMED.exec(line);
  if (timed) {
    const [, time, rest] = timed as unknown as [string, string, string];
    const found = LEVEL.exec(rest.slice(0, 120));
    if (!found) {
      return entryOf(time, '', hiddenIn(rest));
    }
    const word = (found[1] ?? found[2] ?? found[3]) as string;
    const before = rest.slice(0, found.index).replace(/^[ \t[\]()|:-]+|[ \t[\]()|:-]+$/g, '');
    const after = rest.slice(found.index + found[0].length).replace(/^[ \t[\]()|:-]+/, '');
    return entryOf(time, NAMES[word.toLowerCase()] as string, hiddenIn(after), before ? [['source', before]] : []);
  }
  const first = LEVEL_FIRST.exec(line);
  return first ? entryOf(first[2] ?? '', NAMES[(first[1] as string).toLowerCase()] as string, hiddenIn(first[3] ?? '')) : null;
}

function jsonEntry(line: string, mask: Mask): Entry | null {
  let fields: Row;
  try {
    fields = JSON.parse(line) as Row;
  } catch {
    return null;
  }
  const take = (...names: string[]): unknown => {
    const name = names.find((one) => fields[one] !== null && fields[one] !== undefined);
    const value: unknown = name && fields[name];
    delete fields[name ?? ''];
    return value;
  };
  let level = take('level', 'levelname', 'severity');
  const message = take('message', 'msg', 'event');
  if (level === undefined || message === undefined) {
    return null;
  }
  if (typeof level === 'number') {
    level = level >= 50 ? 'error' : level >= 40 ? 'warning' : level >= 30 ? 'info' : 'debug'; // As pino writes it.
  }
  const entry = entryOf(when(take('time', 'timestamp', 'asctime', 'ts', '@timestamp')), NAMES[String(level).toLowerCase()] ?? '', hiddenIn(textOf(message)));
  let trace = take('stack', 'exc_info', 'exception', 'stack_trace');
  const error = (fields.err || fields.error) as Row | undefined;
  if (trace === undefined && error && typeof error === 'object') {
    trace = error.stack;
    delete error.stack;
  }
  if (typeof trace === 'string') {
    entry.more = hiddenIn(trace);
  } else if (trace) {
    fields.exception = trace;
  }
  for (const key of Object.keys(fields).sort()) {
    const value = mask.clean(key, fields[key]);
    entry.attrs.push([key, typeof value === 'string' ? hiddenIn(value) : JSON.stringify(value, null, 2)]);
  }
  return entry;
}

const textOf = (value: unknown): string => (typeof value === 'object' ? JSON.stringify(value) : String(value));

function when(value: unknown): string {
  if (typeof value === 'number') {
    const date = new Date(value > 1e11 ? value : value * 1000);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 19).replace('T', ' ') + 'Z';
  }
  return value ? String(value) : '';
}

/** The entries of lines of which the first starts one. */
export function entries(lines: string[], mask: Mask): Entry[] {
  const found: Entry[] = [];
  let entry: Entry | null = null;
  let more: string[] = [];
  const close = (): void => {
    if (entry) {
      found.push(whole(entry, more));
    }
  };
  for (const [at, raw] of lines.entries()) {
    const line = raw.replace(/\r+$/, '');
    let next = head(line, mask);
    if (!next && CRASH.test(line) && (!entry || !isIssue(entry) || nextCrash(entry, line, more))) {
      next = { ...entryOf('', 'error', hiddenIn(line)), crash: true };
    }
    if (!next && !entry && line.trim()) {
      next = entryOf('', '', hiddenIn(line));
    }
    if (!next) {
      if (entry && (line || more.length > 0)) {
        more.push(line);
      }
      continue;
    }
    close();
    [entry, more] = [next, []];
    entry.at = at;
  }
  close();
  return found;
}

/** Whether another traceback starts, and not the cause of the one above. */
const nextCrash = (entry: Entry, line: string, more: string[]): boolean =>
  entry.crash && line.startsWith(PYTHON) && !more.slice(-3).some((one) => CHAINED.test(one));

function whole(entry: Entry, more: string[]): Entry {
  entry.more = [entry.more, hiddenIn(more.join('\n')).trimEnd()].filter(Boolean).join('\n');
  if (entry.message === PYTHON) {
    const [name, text] = errorOf(entry);
    if (name) {
      entry.more = `${PYTHON}\n${entry.more}`;
      entry.message = text ? `${name}: ${text}` : name;
    }
  }
  return entry;
}

/** The line where the first entry surely starts in a part of a file, or -1. Its first line lacks its start. */
const firstHead = (lines: string[], mask: Mask): number => lines.findIndex((line, n) => n > 0 && head(line, mask) !== null);

/** The offset at which each line of the bytes starts. */
function startsOf(block: Buffer): number[] {
  const starts = [0];
  for (let at = block.indexOf(10); at >= 0; at = block.indexOf(10, at + 1)) {
    starts.push(at + 1);
  }
  return starts;
}

export interface Found {
  entries: Entry[];
  /** The offset at which the entries before these end, or 0 at the start of the file. */
  next: number;
  /** Whether the limit of what one request reads ended the page before it was full. */
  partly: boolean;
}

/** The entries that end before an offset, the latest first. New entries go to the end of the file, so an offset stays right. */
export async function readBack(path: string, before: number, mask: Mask, level = '', search = '', page = PAGE): Promise<Found> {
  const found: Found = { entries: [], next: 0, partly: false };
  const wanted = search.toLowerCase();
  const file = await open(path);
  try {
    const { size } = await file.stat();
    const end = before < 0 ? size : Math.min(before, size);
    let position = end;
    let rest: Buffer = Buffer.alloc(0); // What was read, but whose start wasn't yet.
    while (position > 0) {
      const step = Math.min(SIZES.chunk, position);
      position -= step;
      const read = Buffer.alloc(step);
      const { bytesRead } = await file.read(read, 0, step, position);
      const block = Buffer.concat([read.subarray(0, bytesRead), rest]);
      const [lines, starts] = [block.toString().split('\n'), startsOf(block)];
      let start = position ? firstHead(lines, mask) : 0;
      if (start < 0 && block.length >= SIZES.scan / 2) {
        start = 0; // One endless entry.
      }
      if (start >= 0) {
        for (const entry of entries(lines.slice(start), mask).reverse()) {
          if ((level && entry.level !== level) || (wanted && !allText(entry).toLowerCase().includes(wanted))) {
            continue;
          }
          found.entries.push(entry);
          if (found.entries.length === page) {
            found.next = position + (starts[start + entry.at] as number);
            return found;
          }
        }
      }
      rest = start >= 0 ? block.subarray(0, starts[start]) : block;
      if (end - position >= SIZES.scan && position) {
        [found.next, found.partly] = [position + rest.length, true];
        return found;
      }
    }
    return found;
  } finally {
    await file.close();
  }
}

const allText = ({ message, more, attrs }: Entry): string => [message, more, ...attrs.map(([key, value]) => `${key} ${value}`)].join('\n');

// The summary

/** The type and the text of the error in a stack trace. */
export function errorOf(entry: Entry): [string, string] {
  const text = `${entry.message}\n${entry.more}`;
  if (text.includes(PYTHON)) {
    const lines = text.slice(text.lastIndexOf(PYTHON)).split('\n').slice(1);
    const last = lines.find((line) => line && !/^\s/.test(line)) ?? '';
    const found = /^([A-Za-z_][\w.]*)(?:: (.*))?$/.exec(last);
    return found ? [found[1] as string, found[2] ?? ''] : ['', last];
  }
  const node = NODE_ERROR.exec(text);
  return node ? [node[1] as string, node[2] ?? ''] : ['', ''];
}

/** The file and line of an error: the innermost of the application, before those of packages. */
export function placeOf(text: string, base: string): string {
  const all = (pattern: RegExp): [string, string][] => [...text.matchAll(pattern)].map((found) => [found[1] as string, found[2] as string]);
  let frames = all(PYTHON_FRAME).reverse(); // Python's innermost is the last.
  frames = frames.length > 0 ? frames : all(NODE_FRAME);
  if (frames.length === 0) {
    return '';
  }
  let [file, line] = frames.find(([name]) => !PACKAGES.test(name)) ?? (frames[0] as [string, string]);
  file = file.replaceAll('\\', '/');
  const folder = base.replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  if (file.toLowerCase().startsWith(folder.toLowerCase())) {
    file = file.slice(folder.length);
  } else {
    file = /(?:site-packages|dist-packages|node_modules)\/(.+)/.exec(file)?.[1] ?? file;
  }
  return `${file}:${line}`;
}

const ruleOf = (pattern: string): RegExp => new RegExp(pattern, 'is');

type Rule = [RegExp, Fix];
let rules: Rule[] | undefined;
/** The advice, which both editions share. */
function solutions(): Rule[] {
  return (rules ??= (JSON.parse(readFileSync(join(__dirname, '../resources/solutions.json'), 'utf8')) as Row[]).map((one) => [
    ruleOf(one.match as string), { title: one.title, cause: one.cause, steps: one.steps, commands: one.commands?.node } as Fix,
  ]));
}

const UNKNOWN: Record<string, Fix> = {
  warning: {
    title: 'Unknown warning',
    cause: "The work went on, but something wasn't as expected. No rule knows this message.",
    steps: [
      'Read the full entry. It may say what the application was doing.',
      "If the warning is expected, log it at the info level, so that it doesn't hide real problems.",
    ],
  },
  error: {
    title: 'Unknown error',
    cause: "No rule knows this message. It probably comes from the application's own code.",
    steps: [
      'Open the file and line shown with the issue. That code raised or reported the error.',
      'Look at the entries just before it, to see what the application was doing.',
      'Repeat the request on your own computer, where a debugger can stop at the line.',
    ],
  },
};

interface Group {
  count: number;
  first: string;
  type: string;
  error: string;
  place: string;
  last: number;
  entry: Entry;
}

/**
 * `admin.extend(new LogViewer('logs'))` shows the files of a folder whose names end in `.log`, also with an ending of a rotation
 * such as `app.log.1`. It reads the formats of pino, winston, Python's logging, uvicorn, gunicorn and JSON lines.
 */
export class LogViewer implements Extension {
  readonly title = 'Log viewer';
  readonly description = 'Shows log files, sums up their errors and suggests how to solve them.';
  readonly summary: boolean;
  private readonly own: Rule[] = [];

  constructor(
    readonly folder = 'logs',
    options: { summary?: boolean } = {},
  ) {
    this.summary = options.summary ?? true;
  }

  /**
   * Adds advice of your own. `pattern` is a regular expression for the message, the type and the text of an error, without
   * regard to case. These rules count before the built-in ones.
   */
  suggest(pattern: string, fix: Fix): this {
    this.own.push([ruleOf(pattern), fix]);
    return this;
  }

  register(admin: Admin): void {
    admin.tool({
      slug: 'logs', title: 'Log viewer', icon: 'icon-exclamation-triangle', open: (panel, ctx, rest) => this.open(panel, ctx, rest),
      permission: { name: 'Log viewer', slug: 'ext.log-viewer', paths: '/logs\r\n/logs/*' },
    });
  }

  /** The names of the log files, the latest first. */
  async files(): Promise<string[]> {
    const names = await readdir(this.folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    const found: [number, string][] = [];
    for (const name of names) {
      if (/\.log(\.[\w-]+)?$/.test(name) && !/\.(gz|zip)$/.test(name)) {
        const about = await lstat(join(this.folder, name)).catch(() => null);
        if (about?.isFile()) {
          found.push([about.mtimeMs, name]);
        }
      }
    }
    return found.sort(([a, x], [b, y]) => b - a || (x < y ? 1 : -1)).map(([, name]) => name);
  }

  private async open(admin: Admin, ctx: Context, rest: string[]): Promise<PanelResponse> {
    const { method } = ctx.request;
    const files = await this.files();
    if (rest.length === 0 && method === 'GET') {
      return this.page(admin, ctx, files, files[0]);
    }
    // The name is compared with the folder's list, so it can't lead out of the folder.
    const name = files.find((one) => rest[0] === encode(one) || rest[0] === one);
    if (!name) {
      throw missing();
    }
    const path = join(this.folder, name);
    if (rest.length === 1 && method === 'GET') {
      return this.page(admin, ctx, files, name);
    }
    if (rest.length === 2 && rest[1] === 'download' && method === 'GET') {
      return new PanelResponse(await readFile(path), 200, [
        ['Content-Type', 'text/plain; charset=utf-8'], ['Content-Disposition', `attachment; filename*=UTF-8''${encode(name)}`],
      ]);
    }
    if (rest.length === 1 && method === 'DELETE') {
      try {
        if (isCurrent(name)) {
          await truncate(path, 0);
          ctx.session.notice = `Emptied ${name}.`;
        } else {
          await rm(path, { force: true });
          ctx.session.notice = `Deleted ${name}.`;
        }
      } catch (error) {
        ctx.session.problem = `${name} can't be changed: ${(error as NodeJS.ErrnoException).code}.`;
      }
      ctx.dirty = true;
      return PanelResponse.redirect(ctx.request.url('/logs'));
    }
    throw missing();
  }

  private async page(admin: Admin, ctx: Context, files: string[], name?: string): Promise<PanelResponse> {
    const { request } = ctx;
    const shown: Row[] = [];
    for (const file of files) {
      const about = await stat(join(this.folder, file)).catch(() => null);
      if (about) { // Else a rotation has just deleted it.
        shown.push({
          name: file, size: sizeOf(about.size), url: request.url('/logs/' + encode(file)), active: file === name,
          changed: `${dayOf(about.mtime)} ${two(about.mtime.getHours())}:${two(about.mtime.getMinutes())}`,
        });
      }
    }
    const page: Row = { title: 'Log viewer', files: shown, folder: this.folder, file: name ?? '', summary: null };
    if (!name) {
      return admin.render(ctx, 'log-viewer.html', page, 200, 'logs');
    }
    const level = LEVELS.includes(request.arg('level')) ? request.arg('level') : '';
    const [search, before, path] = [request.arg('q').trim(), request.arg('before'), join(this.folder, name)];
    if (before && !/^\d{1,15}$/.test(before)) {
      throw missing();
    }
    let found: Found;
    let summary: Row | null;
    try {
      found = await readBack(path, before ? Number(before) : -1, admin.mask, level, search);
      summary = this.summary && !before ? await this.summarize(path, admin.mask) : null;
    } catch (error) {
      throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? missing() : error;
    }
    const address = request.url('/logs/' + encode(name));
    const link = (query: Record<string, string>): string => {
      const kept = new URLSearchParams(Object.entries(query).filter(([, value]) => value)).toString();
      return address + (kept ? '?' + kept : '');
    };
    if (summary) {
      summary.levels = (Object.entries(summary.counts as Record<string, number>)).map(([one, count]) => ({
        name: one || 'all', badge: BADGES[one] ?? 'bg-secondary', count, url: link({ level: one }) + '#entries', active: one === level,
      }));
    }
    const one = '/logs/' + encode(name);
    return admin.render(ctx, 'log-viewer.html', {
      ...page, url: address, entries: found.entries.map(viewOf), partly: found.partly, summary, level, levels: LEVELS, q: search,
      latest: link({ level, q: search }), current: isCurrent(name),
      older: found.next ? link({ level, q: search, before: String(found.next) }) : '',
      download: ctx.link('GET', one + '/download'), destroy: ctx.link('DELETE', one),
    }, 200, 'logs');
  }

  private async summarize(path: string, mask: Mask): Promise<Row | null> {
    const file = await open(path);
    let [size, lines] = [0, [] as string[]];
    try {
      size = (await file.stat()).size;
      const block = Buffer.alloc(Math.min(size, SIZES.analyzed));
      const { bytesRead } = await file.read(block, 0, block.length, size - block.length);
      lines = block.subarray(0, bytesRead).toString().split('\n');
    } finally {
      await file.close();
    }
    if (size > SIZES.analyzed) {
      const start = firstHead(lines, mask);
      lines = start >= 0 ? lines.slice(start) : [];
    }
    const groups = new Map<string, Group>();
    const counts: Record<string, number> = Object.fromEntries(['', ...LEVELS].map((level) => [level, 0]));
    const times: string[] = [];
    for (const [last, entry] of entries(lines, mask).entries()) {
      if (!entry.level) {
        continue;
      }
      counts['']! += 1;
      counts[entry.level]! += 1;
      if (entry.time) {
        times.push(entry.time);
      }
      const traced = isIssue(entry) && Boolean(entry.more);
      const [type, error] = traced ? errorOf(entry) : ['', ''];
      const place = traced ? placeOf(entry.more, process.cwd()) : '';
      const key = JSON.stringify([entry.level, alike(entry.message), type, alike(error), place]);
      const group = groups.get(key) ?? { count: 0, first: entry.time, type, error, place, last, entry };
      groups.set(key, { ...group, count: group.count + 1, last, entry });
    }
    if (!counts['']) {
      return null;
    }
    const all = [...groups.values()].sort((a, b) => b.count - a.count || b.last - a.last);
    const issues = all.filter(({ entry }) => isIssue(entry)).sort((a, b) => (a.entry.level < b.entry.level ? -1 : a.entry.level > b.entry.level ? 1 : 0));
    const activity = all.filter(({ entry }) => !isIssue(entry));
    return {
      total: counts[''], alerts: counts.error! + counts.warning!, counts: Object.fromEntries(Object.entries(counts).filter(([, count]) => count)),
      issues: issues.slice(0, ISSUES).map((one) => this.issue(one)), issue_count: issues.length,
      activity: activity.slice(0, ACTIVITY).map((one) => ({ ...viewOf(one.entry), count: one.count })), activity_count: activity.length,
      partly: size > SIZES.analyzed, scanned: sizeOf(Math.min(size, SIZES.analyzed)), size: sizeOf(size),
      first: times[0] ?? '', last: times.at(-1) ?? '',
    };
  }

  private issue({ entry, count, first, type, error: text, place }: Group): Row {
    const said = `${entry.message}\n${type}: ${text}`;
    const fix = [...this.own, ...solutions()].find(([pattern]) => pattern.test(said))?.[1];
    const error = `${type}: ${text}`.replace(/^[: ]+|[: ]+$/g, '');
    const { title, cause, steps = [], commands = [] } = fix ?? (UNKNOWN[entry.level] as Fix);
    return {
      ...viewOf(entry), count, first, place, known: fix !== undefined, error: error === entry.message ? '' : short(error),
      fix: { title, cause, steps, commands },
    };
  }
}

/** What texts about the same thing have in common. */
const alike = (text: string): string => VARYING.reduce((shown, [pattern, name]) => shown.replace(pattern, name), text.slice(0, 400));

const encode = (name: string): string => encodeURIComponent(name).replace(/[!'()*]/g, (letter) => '%' + letter.charCodeAt(0).toString(16).toUpperCase());

/** Whether the application may still write to the file: one without a rotation's ending or the date of another day. */
function isCurrent(name: string): boolean {
  const day = /\d{4}-\d\d-\d\d/.exec(name);
  return name.endsWith('.log') && (!day || day[0] === dayOf(new Date()));
}

function sizeOf(count: number): string {
  for (const unit of ['B', 'KB', 'MB']) {
    if (count < 1024) {
      return unit === 'B' ? `${count} B` : `${count.toFixed(1)} ${unit}`;
    }
    count /= 1024;
  }
  return `${count.toFixed(1)} GB`;
}

/**
 * Writes a file a day, such as `logs/app-2026-12-27.log`: `const log = new LogFile('logs')`, then `log.info('Started')` and
 * `log.error('The order failed', error)`. It is a stream too, for `pino({}, log)` and winston's Stream transport.
 * It opens the file for each entry, so several processes can write to it, and the log viewer can empty or delete it.
 */
export class LogFile extends Writable {
  private readonly file: string;
  private readonly keep: number;
  private day = '';

  /** `keep` is the number of days kept; 0 keeps all. */
  constructor(
    readonly folder = 'logs',
    options: { name?: string; keep?: number } = {},
  ) {
    super({ decodeStrings: false });
    this.file = options.name ?? 'app';
    this.keep = options.keep ?? 14;
  }

  debug(message: unknown, error?: unknown): void {
    this.entry('DEBUG', message, error);
  }

  info(message: unknown, error?: unknown): void {
    this.entry('INFO', message, error);
  }

  warn(message: unknown, error?: unknown): void {
    this.entry('WARNING', message, error);
  }

  error(message: unknown, error?: unknown): void {
    this.entry('ERROR', message, error);
  }

  private entry(level: string, message: unknown, error?: unknown): void {
    const now = new Date();
    const time = `${dayOf(now)} ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())},${String(now.getMilliseconds()).padStart(3, '0')}`;
    const cause = error ?? (message instanceof Error ? message : undefined);
    const text = message instanceof Error ? message.message : textOf(message);
    this.write(`${time} [${level}] ${this.file}: ${text}${cause === undefined ? '' : '\n' + stackOf(cause)}\n`);
  }

  override _write(chunk: string | Buffer, _encoding: string, done: () => void): void {
    try {
      const day = dayOf(new Date());
      if (day !== this.day) {
        mkdirSync(this.folder, { recursive: true });
        this.day = day;
        this.clean();
      }
      appendFileSync(join(this.folder, `${this.file}-${day}.log`), chunk);
    } catch (error) {
      console.error('The log file can\'t be written.', error);
    }
    done();
  }

  private clean(): void {
    if (this.keep < 1) {
      return;
    }
    const ours = (name: string): boolean => name.startsWith(this.file + '-') && /^\d{4}-\d\d-\d\d\.log$/.test(name.slice(this.file.length + 1));
    for (const name of readdirSync(this.folder).filter(ours).sort().reverse().slice(this.keep - 1)) {
      if (!name.includes(this.day)) {
        rmSync(join(this.folder, name), { force: true });
      }
    }
  }
}
