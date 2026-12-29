/** Runs functions on a schedule, and lists them with their last and next runs. */
import { AsyncResource } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import type { Admin, Context } from './admin';
import { clock, Cron } from './cron';
import { PanelResponse } from './http';
import { Invalid } from './source';
import type { Row, Source } from './source';
import { missing, stackOf, tail, took } from './tools';
import type { Extension } from './tools';

/** The characters of an output or error that are kept. */
const KEPT = 4000;
const MINUTE = 60_000;
/** Without the transaction and the change history of a request, with which a task has nothing to do. */
const outside = new AsyncResource('super-admin-scheduling');

/** What the function of a task gets. */
export class ScheduledRun {
  private text = '';

  constructor(
    readonly title: string,
    /** Who started it, or null for the schedule. */
    readonly by: string | null,
    private readonly echo?: (text: string) => void,
  ) {}

  /** Keeps a line for the page, which shows the last 4000 characters. */
  write(text: string): void {
    this.text = tail(`${this.text}${text}\n`, 2 * KEPT);
    this.echo?.(text);
  }

  get output(): string {
    return tail(this.text.trim(), KEPT);
  }
}

export type Work = (run: ScheduledRun) => unknown;

interface Task {
  key: string;
  title: string;
  cron: Cron;
  work: Work;
  /** In seconds. */
  timeout: number;
}

export interface SchedulingOptions {
  /** The time zone of the schedules and the page. Default: UTC. */
  timezone?: string;
  /** Adds a button that runs a task now: anyone with the permission `ext.scheduling` can then run the tasks. */
  allowRun?: boolean;
}

/**
 * `const scheduling = new Scheduling()`, then `scheduling.task('Delete old carts', '0 3 * * *', async (run) => …)` and
 * `admin.extend(scheduling)`.
 *
 * The tasks run in a process of their own, `npx super-admin schedule ./admin.js --work`, or in the application after
 * `scheduling.start()`. Each run is claimed in the database first, so several processes and servers don't run it twice.
 * A run that was due while nothing ran is not made up for.
 */
export class Scheduling implements Extension {
  readonly title = 'Scheduling';
  readonly description = 'Scheduled tasks with their last and next runs.';
  readonly timezone: string;
  readonly allowRun: boolean;
  readonly tasks = new Map<string, Task>();
  private admin?: Admin;
  private readonly running = new Set<Promise<unknown>>();
  private loop?: Promise<void>;
  private stopped = false;
  private wake?: () => void;

  constructor(options: SchedulingOptions = {}) {
    this.timezone = options.timezone ?? 'UTC';
    this.allowRun = options.allowRun ?? false;
    try {
      clock(0, this.timezone);
    } catch {
      throw new Error(`Super Admin: there is no time zone "${this.timezone}".`);
    }
  }

  /**
   * Adds a task. Its last run is kept under the title. A task doesn't start while it still runs; after `timeout` seconds,
   * by default 3600, a run counts as lost, and the next one may start.
   */
  task(title: string, schedule: string, work: Work, options: { timeout?: number } = {}): this {
    const key = createHash('sha256').update(title.toLowerCase()).digest('hex').slice(0, 32);
    const timeout = options.timeout ?? 3600;
    if (!title.trim() || this.tasks.has(key)) {
      throw new Error(`Super Admin: each scheduled task needs a title of its own, not "${title}".`);
    }
    if (!(timeout > 0)) {
      throw new Error(`Super Admin: the timeout of "${title}" must be more than 0 seconds.`);
    }
    this.tasks.set(key, { key, title, cron: new Cron(schedule), work, timeout });
    return this;
  }

  register(admin: Admin): void {
    admin.tool({
      slug: 'scheduling', title: 'Scheduling', icon: 'icon-clock', open: (panel, ctx, rest) => this.open(panel, ctx, rest),
      permission: { name: 'Scheduling', slug: 'ext.scheduling', paths: '/scheduling\r\n/scheduling/*' },
    });
    this.admin = admin;
    admin.scheduling = this;
  }

  // Runs

  private source(): Promise<Source> {
    if (!this.admin) {
      throw new Error('Super Admin: call admin.extend(scheduling) first.');
    }
    return this.admin.backend.system('settings');
  }

  /** Notes that a run starts, and returns the note. Null when it runs already, or another process has this one. */
  private async claim(task: Task, by: string | null, due = ''): Promise<string | null> {
    const source = await this.source();
    const key = `scheduling.${task.key}`;
    let row = await source.find('key', key);
    if (!row) {
      try {
        await source.create({ key, value: '{}' });
      } catch (error) {
        if (!(error instanceof Invalid)) {
          throw error;
        } // Else another process was faster.
      }
      row = (await source.find('key', key)) as Row;
    }
    const last = read(row.value);
    if ((last.running && !isLost(last, task)) || (due && String(last.due ?? '') >= due)) {
      return null;
    }
    const note = JSON.stringify({ due: due || last.due || '', started: iso(new Date()), by, running: true });
    return (await source.swap(row.id, 'value', row.value, note)) ? note : null;
  }

  private async work(task: Task, by: string | null, note: string, echo?: (text: string) => void): Promise<Row> {
    const run = new ScheduledRun(task.title, by, echo);
    const begun = performance.now();
    let error = '';
    try {
      const result = await task.work(run);
      if (result !== undefined && result !== null) {
        run.write(String(result));
      }
    } catch (thrown) {
      error = tail(stackOf(thrown).trim(), KEPT) || 'Error';
      console.error(`The scheduled task ${task.title} failed.`, thrown);
    }
    const done = { ...read(note), running: false, failed: Boolean(error), ms: Math.round(performance.now() - begun), error, output: run.output };
    try {
      const source = await this.source();
      const row = await source.find('key', `scheduling.${task.key}`);
      if (!row || !(await source.swap(row.id, 'value', note, JSON.stringify(done)))) {
        console.warn(`The scheduled task ${task.title} took longer than its timeout, so its result isn't kept.`);
      }
    } catch (thrown) {
      console.error(`The result of the scheduled task ${task.title} can't be kept.`, thrown);
    }
    return done;
  }

  /** Runs a task now and waits for it. The result has `failed`, `error`, `output` and `ms`. */
  async run(title: string, options: { by?: string | null; echo?: (text: string) => void } = {}): Promise<Row> {
    const { by = 'a command', echo } = options;
    const task = [...this.tasks.values()].find((one) => one.title.toLowerCase() === title.toLowerCase());
    if (!task) {
      throw new Error(`There is no scheduled task "${title}".`);
    }
    return outside.runInAsyncScope(async () => {
      const note = await this.claim(task, by);
      if (!note) {
        throw new Error(`${task.title} is running already.`);
      }
      return this.work(task, by, note, echo);
    });
  }

  /** Whether the task started. */
  private spawn(task: Task, by: string | null, due = ''): Promise<boolean> {
    return outside.runInAsyncScope(async () => {
      const note = await this.claim(task, by, due);
      if (note) {
        const work = this.work(task, by, note).finally(() => this.running.delete(work));
        this.running.add(work);
      }
      return note !== null;
    });
  }

  /** Starts the tasks that are due in this minute. */
  async tick(minute: Date): Promise<void> {
    for (const task of this.tasks.values()) {
      try {
        if (task.cron.matches(minute, this.timezone)) {
          await this.spawn(task, null, iso(minute));
        }
      } catch (error) {
        console.error(`The scheduled task ${task.title} couldn't start.`, error);
      }
    }
  }

  /** Starts the tasks when they are due, until `stop()`. With `background`, it doesn't keep the process from ending. */
  async until(background = false): Promise<void> {
    const now = (): number => Math.floor(Date.now() / MINUTE) * MINUTE;
    let minute = now();
    this.stopped = false;
    for (;;) {
      minute += MINUTE;
      while (!this.stopped && Date.now() < minute) {
        await new Promise<void>((done) => {
          this.wake = done;
          const timer = setTimeout(done, minute - Date.now());
          if (background) {
            timer.unref();
          }
        });
      }
      if (this.stopped) {
        return;
      }
      minute = Math.max(minute, now()); // After a sleep of the computer the missed minutes are left out.
      await this.tick(new Date(minute));
    }
  }

  /** Runs the tasks in this process. Call it when the application starts, once `admin.extend` has run. */
  start(): void {
    void this.source();
    this.loop ??= outside.runInAsyncScope(() => this.until(true)).finally(() => {
      this.loop = undefined;
    });
  }

  /** Starts no more tasks. */
  stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  /** Waits for the tasks that run in this process. */
  async wait(): Promise<void> {
    await Promise.all(this.running);
  }

  // The page

  /** For the command `schedule`. */
  lines(): string[] {
    const now = new Date();
    return [...this.tasks.values()].map((task) => `${task.cron.expression.padEnd(16)} ${(this.next(task, now)[0] || 'never').padEnd(17)} ${task.title}`);
  }

  private text(moment: Date): string {
    return new Date(clock(moment.getTime(), this.timezone)).toISOString().slice(0, 19).replace('T', ' ');
  }

  private next(task: Task, now: Date): [string, string] {
    const run = task.cron.next(now, this.timezone);
    return run ? [this.text(run).slice(0, 16), until(run.getTime() - now.getTime())] : ['', ''];
  }

  private async open(admin: Admin, ctx: Context, rest: string[]): Promise<PanelResponse> {
    const { method } = ctx.request;
    if (rest.length === 1 && rest[0] === 'run' && method === 'POST' && this.allowRun) {
      const task = this.tasks.get(ctx.request.value('task'));
      if (!task) {
        throw missing();
      }
      if (await this.spawn(task, ctx.user?.username ?? null)) {
        ctx.session.notice = `Started ${task.title}. Reload the page for its result.`;
      } else {
        ctx.session.problem = `${task.title} is running already.`;
      }
      ctx.dirty = true;
      return PanelResponse.redirect(ctx.request.url('/scheduling'));
    }
    if (rest.length > 0 || method !== 'GET') {
      throw missing();
    }
    const now = new Date();
    const tasks: Row[] = [];
    for (const task of this.tasks.values()) {
      const [next, wait] = this.next(task, now);
      const row = await (await this.source()).find('key', `scheduling.${task.key}`);
      tasks.push({
        key: task.key, title: task.title, expression: task.cron.expression, words: task.cron.words(), next, until: wait,
        last: this.last(task, row ? read(row.value) : {}),
      });
    }
    const run = this.allowRun ? ctx.link('POST', '/scheduling/run') : '';
    return admin.render(ctx, 'scheduling.html', { title: 'Scheduling', tasks, zone: this.timezone, run }, 200, 'scheduling');
  }

  private last(task: Task, last: Row): Row | null {
    const started = timeOf(last.started);
    if (!started) {
      return null;
    }
    const running = Boolean(last.running);
    return {
      state: running ? (isLost(last, task) ? 'lost' : 'running') : last.failed ? 'failed' : 'ok',
      started: this.text(started), by: last.by || 'the schedule', took: running ? '' : took(Number(last.ms ?? 0)),
      error: last.error || '', output: last.output || '',
    };
  }
}

const iso = (when: Date): string => when.toISOString().slice(0, 19) + 'Z';

const timeOf = (text: unknown): Date | null => (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(String(text)) ? new Date(String(text)) : null);

function read(text: unknown): Row {
  try {
    const found: unknown = JSON.parse(String(text || '{}'));
    return found && typeof found === 'object' && !Array.isArray(found) ? found : {};
  } catch {
    return {};
  }
}

/** Whether the run should have ended: its process was stopped. */
function isLost(last: Row, task: Task): boolean {
  const started = timeOf(last.started);
  return !started || Date.now() - started.getTime() > task.timeout * 1000;
}

function until(wait: number): string {
  const minutes = Math.floor(wait / MINUTE + 0.5);
  if (minutes < 1) {
    return 'in less than a minute';
  }
  const [number, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 48 * 60 ? [Math.floor(minutes / 60 + 0.5), 'hour'] : [Math.floor(minutes / 1440 + 0.5), 'day'];
  return `in ${number} ${unit}${number === 1 ? '' : 's'}`;
}
