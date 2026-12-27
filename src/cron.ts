/** Cron expressions with five fields: minute, hour, day of the month, month, day of the week. */
import { two } from './tools';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
};
const FIELDS: [what: string, low: number, high: number, names: string[]][] = [
  ['minute', 0, 59, []], ['hour', 0, 23, []], ['day of the month', 1, 31, []], ['month', 1, 12, MONTHS], ['day of the week', 0, 7, DAYS],
];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const formats = new Map<string, Intl.DateTimeFormat>();

/** The clock of a time zone at this moment, as the UTC time that shows the same. Throws RangeError for an unknown zone. */
export function clock(moment: number, zone: string): number {
  let format = formats.get(zone);
  if (!format) {
    const number = 'numeric';
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: number, month: number, day: number, hour: number, minute: number, second: number,
    });
    formats.set(zone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(moment).map(({ type, value }) => [type, Number(value)])) as Record<string, number>;
  return Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** The first moment at which the clock of the zone shows this, or null when it skips it. */
function moment(local: number, zone: string): number | null {
  const offsets = [local - DAY, local + DAY].map((near) => clock(near, zone) - near);
  const fits = offsets.map((offset) => local - offset).filter((one) => clock(one, zone) === local);
  return fits.length > 0 ? Math.min(...fits) : null;
}

/**
 * Each field takes `*`, numbers, lists such as `1,15`, ranges such as `1-5`, steps such as `0-59/10` and, for months and
 * weekdays, English names. `@hourly`, `@daily`, `@weekly`, `@monthly` and `@yearly` work too.
 */
export class Cron {
  readonly expression: string;
  private readonly fields: string[];
  private readonly allowed: Set<number>[];
  private readonly either: boolean;

  constructor(expression: string) {
    this.expression = expression.trim();
    this.fields = (MACROS[this.expression.toLowerCase()] ?? this.expression).split(/\s+/);
    if (this.fields.length !== 5) {
      throw new Error(
        `Super Admin: the schedule "${expression}" needs five fields, minute, hour, day of the month, month and day of the `
        + 'week, such as "0 3 * * *"; or @hourly, @daily, @weekly, @monthly or @yearly.',
      );
    }
    try {
      this.allowed = this.fields.map((field, n) => numbers(field, ...(FIELDS[n] as (typeof FIELDS)[number])));
    } catch (error) {
      throw new Error(`Super Admin: the schedule "${expression}" is wrong: ${(error as Error).message}`);
    }
    if (this.allowed[4]!.has(7)) {
      this.allowed[4]!.add(0);
    }
    this.either = !this.fields[2]!.startsWith('*') && !this.fields[4]!.startsWith('*');
  }

  /** As cron does: when both fields are limited, either of them is enough. */
  private isDay(local: Date): boolean {
    const day = this.allowed[2]!.has(local.getUTCDate());
    const weekday = this.allowed[4]!.has(local.getUTCDay());
    return this.either ? day || weekday : day && weekday;
  }

  /** The first run after a time, by the clock of the zone, or null when there is none within five years. */
  next(after: Date, zone: string): Date | null {
    let local = Math.floor(clock(after.getTime(), zone) / MINUTE) * MINUTE;
    const end = local + 5 * 366 * DAY;
    while (local < end) {
      const date = new Date(local);
      if (!this.allowed[3]!.has(date.getUTCMonth() + 1)) {
        local = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      } else if (!this.isDay(date)) {
        local = Math.floor(local / DAY) * DAY + DAY;
      } else if (!this.allowed[1]!.has(date.getUTCHours())) {
        local = Math.floor(local / HOUR) * HOUR + HOUR;
      } else if (!this.allowed[0]!.has(date.getUTCMinutes())) {
        local += MINUTE;
      } else {
        // When the clock goes back, an hour comes twice: a run belongs to its first pass. When it goes forward, an hour is missing.
        const run = moment(local, zone);
        if (run !== null && run > after.getTime()) {
          return new Date(run);
        }
        local += MINUTE;
      }
    }
    return null;
  }

  /** Whether a run starts in this minute. */
  matches(minute: Date, zone: string): boolean {
    return this.next(new Date(minute.getTime() - 1), zone)?.getTime() === minute.getTime();
  }

  /** The common schedules in words, such as "Every day at 03:00", or nothing for the others. */
  words(): string {
    const [when, days] = [this.time(), this.whichDays()];
    if (when === null || days === null) {
      return '';
    }
    const [text, isTime] = when;
    if (isTime) {
      return days ? `${days[0]!.toUpperCase()}${days.slice(1)} at ${text}` : `Every day at ${text}`;
    }
    return days ? `${text}, ${days}` : text;
  }

  private time(): [string, boolean] | null {
    const [minutes, hours] = this.fields as [string, string];
    const each = step(hours);
    if (hours === '*' && (minutes === '*' || step(minutes))) {
      return [every(step(minutes) || 1, 'minute'), false];
    }
    const found = list(minutes);
    if (found?.length !== 1) {
      return null;
    }
    if (hours === '*' || each) {
      const text = every(each || 1, 'hour');
      return [found[0] ? `${text} at minute ${found[0]}` : text, false];
    }
    const at = list(hours);
    return at ? [join(at.map((hour) => `${two(hour)}:${two(found[0]!)}`)), true] : null;
  }

  /** Nothing for every day, and null when words would be longer than the expression. */
  private whichDays(): string | null {
    const [days, months, week] = this.fields.slice(2) as [string, string, string];
    if (days === '*' && months === '*') {
      if (week === '*') {
        return '';
      }
      if (['1-5', 'mon-fri'].includes(week.toLowerCase())) {
        return 'on weekdays';
      }
      const named = list(week, DAYS);
      return named && join(named.map((day) => `every ${DAY_NAMES[day % 7]}`));
    }
    const dates = list(days);
    if (week !== '*' || !dates) {
      return null;
    }
    const on = 'on day ' + join(dates.map(String));
    if (months === '*') {
      return on + ' of every month';
    }
    const chosen = list(months, MONTHS, 1);
    return chosen && `${on} of ${join(chosen.map((month) => MONTH_NAMES[month - 1] as string))}`;
  }
}

function numbers(field: string, what: string, low: number, high: number, names: string[]): Set<number> {
  const number = (text: string): number => {
    if (names.includes(text.toLowerCase())) {
      return names.indexOf(text.toLowerCase()) + low;
    }
    if (!/^\d{1,4}$/.test(text) || Number(text) < low || Number(text) > high) {
      throw new Error(`"${text}" isn't a ${what} from ${low} to ${high}.`);
    }
    return Number(text);
  };
  const allowed = new Set<number>();
  for (const part of field.split(',')) {
    const [, span, step] = /^([^/]*)(?:\/(.*))?$/s.exec(part) as unknown as [string, string, string | undefined];
    if (step !== undefined && (!/^\d{1,4}$/.test(step) || Number(step) < 1 || Number(step) > high)) {
      throw new Error(`"${part}" isn't a step of the ${what}.`);
    }
    const [, first, last] = /^([^-]*)(?:-(.*))?$/s.exec(span) as unknown as [string, string, string | undefined];
    const start = span === '*' ? low : number(first);
    const end = last !== undefined ? number(last) : span === '*' || step !== undefined ? high : start;
    if (end < start) {
      throw new Error(`the range "${span}" of the ${what} ends before it starts.`);
    }
    for (let one = start; one <= end; one += Number(step ?? 1)) {
      allowed.add(one);
    }
  }
  return allowed;
}

const step = (field: string): number => Number(/^\*\/(\d+)$/.exec(field)?.[1] ?? 0);

/** The numbers of a plain list such as `1,15`. */
function list(field: string, names: string[] = [], first = 0): number[] | null {
  const found = field.toLowerCase().split(',').map((text) => (names.includes(text) ? names.indexOf(text) + first : /^\d+$/.test(text) ? Number(text) : NaN));
  return found.some(Number.isNaN) ? null : found;
}

const every = (number: number, unit: string): string => (number === 1 ? `Every ${unit}` : `Every ${number} ${unit}s`);
const join = (words: string[]): string => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : (words[0] ?? ''));
