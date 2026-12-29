/**
 * Ways to show the value of a column, in a list and on the detail page:
 *
 *     { name: 'status', show: cells.badge({ live: 'success' }) }
 *     { name: 'body', show: [cells.limit(40), cells.copy()] }
 *
 * Each function returns a look. A column applies its looks one after another. An export has the value as text, without them.
 * A look of your own is a function that gets a `Shown` and changes it.
 */
import { randomBytes } from 'node:crypto';

import { escape, html, htmlOf } from './markup';
import { svg } from './qrcode';
import { headline } from './source';
import type { Row } from './source';
import { contentOf, views } from './widgets';
import type { Content } from './widgets';

// The class names are written out: the stylesheet has only these.
const BADGES = {
  primary: 'glass-badge-primary',
  success: 'glass-badge-success',
  info: 'glass-badge-info',
  warning: 'glass-badge-warning',
  danger: 'glass-badge-danger',
  default: 'glass-badge bg-gray-200/80 text-gray-700',
};
// eslint-disable-next-line no-control-regex
const SCRIPT = /^[\s\x00-\x1f]*(javascript|data|vbscript):/i;

export type BadgeColor = keyof typeof BADGES;

/** The content of a cell while the looks change it. */
export class Shown {
  /** What an export has. */
  plain: string;

  constructor(
    readonly row: Row,
    /** The value itself, or what `display` returned. */
    readonly value: unknown,
    /** The value as text. */
    public text: string,
    /** Gives the address of an uploaded file. */
    readonly url: (path: string) => string,
    /** The texts of a value that is a list. */
    readonly parts: string[] = [],
    /** What shows in place of the text. */
    public html: unknown = null,
  ) {
    this.plain = text;
  }

  get content(): unknown {
    return this.html ?? this.text;
  }

  get empty(): boolean {
    return String(this.content) === '';
  }

  render(kind: string, values: Row = {}): void {
    this.html = html(views.render('look.html', { c: { kind, content: this.content, ...values } }).trim());
  }
}

export type Look = (shown: Shown) => void | Promise<void>;

/** The content with the looks: text, or HTML that knows the text for an export. */
export async function applyLooks(looks: Look[], shown: Shown): Promise<unknown> {
  for (const look of looks) {
    await look(shown);
  }
  if (shown.html === null && shown.plain === shown.text) {
    return shown.text;
  }
  const cell = shown.html === null ? escape(shown.text) : String(shown.html);
  return Object.assign(html(cell) as object, { plain: shown.plain });
}

/** The text that an export shows in place of a cell with looks, or null for another content. */
export function plainOf(content: unknown): string | null {
  return htmlOf(content) !== null && typeof (content as { plain?: unknown }).plain === 'string' ? (content as { plain: string }).plain : null;
}

const unlessEmpty = (look: Look): Look => (shown) => (shown.empty ? undefined : look(shown));
const newId = (): string => 'cell-' + randomBytes(5).toString('hex');
/** The entry for a value. That of a boolean may be named `true`, or `1`. */
function entryOf<T>(words: Record<string, T>, value: unknown): T | undefined {
  const keys = typeof value === 'boolean' ? [String(value), value ? '1' : '0'] : [String(value)];
  const key = keys.find((one) => Object.hasOwn(words, one));
  return key === undefined ? undefined : words[key];
}

// Text

/** Shows each value as its text in `words`, such as a code as its name. `other` is the text of the values that aren't there. */
export function using(words: Record<string, string>, other?: string): Look {
  return (shown) => {
    shown.text = shown.plain = entryOf(words, shown.value) ?? other ?? shown.text;
  };
}

/** Cuts a long text. Exports, and `copy`, have all of it. */
export function limit(characters: number): Look {
  return (shown) => {
    const letters = [...shown.text];
    if (shown.html === null && letters.length > characters) {
      shown.text = letters.slice(0, characters).join('').trimEnd() + '…';
    }
  };
}

/** Shows a date or a time in a language and form of `Intl.DateTimeFormat`, such as `cells.date({ dateStyle: 'long' }, 'en-GB')`. */
export function date(options: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }, language = 'en-GB'): Look {
  const format = new Intl.DateTimeFormat(language, { ...options, timeZone: 'UTC' }); // The panel has no other time zone either.
  return (shown) => {
    const found = /^(?:(\d{4}-\d\d-\d\d)(?:$|[T ]))?(\d\d:\d\d(?::\d\d)?)?/.exec(String(shown.value ?? ''));
    if (!found?.[1] && !found?.[2]) {
      return;
    }
    const moment = new Date(`${found[1] ?? '1970-01-01'}T${found[2] ?? '00:00'}Z`);
    if (!Number.isNaN(moment.getTime())) {
      shown.text = shown.plain = format.format(moment);
    }
  };
}

/** Shows a number of bytes as `1.5 MB`. */
export function size(): Look {
  return (shown) => {
    let number = numberOf(shown.value);
    if (number === null) {
      return;
    }
    let unit = 0;
    for (; Math.abs(number) >= 1024 && unit < 4; unit++) {
      number /= 1024;
    }
    shown.text = shown.plain = `${Number(number.toFixed(2))} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
  };
}

/** Shows a text before the value, such as a currency. Exports leave it out. */
export const prefix = (text: string): Look => unlessEmpty((shown) => shown.render('affix', { before: text, after: '' }));

/** Shows a text after the value, such as a unit. Exports leave it out. */
export const suffix = (text: string): Look => unlessEmpty((shown) => shown.render('affix', { before: '', after: text }));

// Looks

/**
 * Shows the value as a badge, or each value of a list. `colors` gives values a color: primary, success, info, warning, danger or
 * default. Without it every badge is primary.
 */
export function badge(colors?: Record<string, BadgeColor>): Look {
  const wrong = Object.values(colors ?? {}).filter((color) => !Object.hasOwn(BADGES, color));
  if (wrong.length > 0) {
    throw new Error(`Super Admin: a badge can't be ${wrong.join(', ')}. Use ${Object.keys(BADGES).join(', ')}.`);
  }
  return unlessEmpty((shown) => {
    const texts = shown.parts.length > 0 ? shown.parts : [shown.text];
    const values = Array.isArray(shown.value) && shown.value.length === texts.length ? (shown.value as unknown[]) : [shown.value];
    shown.render('badge', {
      badges: texts.map((text, n) => ({
        text, style: BADGES[colors ? (entryOf(colors, values[n]) ?? entryOf(colors, text) ?? 'default') : 'primary'],
      })),
    });
  });
}

/** Shows a number as a bar, which is full at `max`. */
export function progress(max = 100): Look {
  if (!(max > 0)) {
    throw new Error('Super Admin: a progress bar needs a max above 0.');
  }
  return (shown) => {
    const number = numberOf(shown.value);
    if (number !== null) {
      shown.render('progress', { percent: Math.min(100, Math.max(0, (number / max) * 100)).toFixed(1) });
    }
  };
}

/** Makes the value a link to the URL that the function returns for the row. Without a URL there is no link. */
export function link(url: (row: Row) => string | null | undefined, options: { newTab?: boolean } = {}): Look {
  return unlessEmpty((shown) => {
    const address = url(shown.row);
    if (address && !SCRIPT.test(address)) {
      shown.render('link', { url: address, new_tab: options.newTab ?? false });
    }
  });
}

/** Adds a button that copies the value, or what `text` returns for the row. */
export const copy = (text?: (row: Row) => string): Look =>
  unlessEmpty((shown) => shown.render('copy', { text: text ? text(shown.row) : shown.plain }));

/**
 * Hides the value behind dots until the admin clicks them. It is in the page all the same, and in exports: don't use this for what
 * the admin may not see.
 */
export const secret = (): Look => unlessEmpty((shown) => shown.render('secret'));

/** Adds a button that shows the value as a QR code. */
export function qrcode(): Look {
  return unlessEmpty((shown) => {
    let picture: unknown;
    try {
      picture = svg(shown.plain);
    } catch {
      return; // Too long for a code.
    }
    shown.render('qrcode', { id: newId(), title: shown.plain.slice(0, 80), inside: picture });
  });
}

// Files

const pathsOf = ({ value }: Shown): string[] =>
  ([value].flat() as unknown[]).filter((one): one is string => typeof one === 'string' && one !== '' && !SCRIPT.test(one));

function file(kind: string): Look {
  return (shown) => {
    const [path] = pathsOf(shown);
    if (path) {
      shown.plain = shown.url(path);
      shown.render(kind, { url: shown.plain, text: path.split('/').at(-1) });
    }
  };
}

/** Shows the picture at a URL or at the path of an upload. */
export const image = (): Look => file('image');

/** Shows a link that downloads the file. */
export const download = (): Look => file('download');

/** Shows a picture or a list of them as small pictures that open larger. */
export function carousel(): Look {
  return (shown) => {
    const urls = pathsOf(shown).map(shown.url);
    if (urls.length > 0) {
      shown.plain = urls.join(', ');
      shown.render('carousel', { urls });
    }
  };
}

// Objects and lists

/** Shows the value as indented JSON. */
export function json(): Look {
  return (shown) => {
    let { value } = shown;
    if (value === null || value === undefined) {
      return;
    }
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return;
      }
    }
    shown.render('json', { text: JSON.stringify(value, null, 2) });
  };
}

/** Shows a list of objects, an object or a list as a small table. */
export function table(): Look {
  return (shown) => {
    const { value } = shown;
    let headers: string[] = [];
    let rows: string[][];
    if (Array.isArray(value)) {
      const names = [...new Set(value.flatMap((one) => (isObject(one) ? Object.keys(one) : [])))];
      headers = names.map(headline);
      rows = value.map((one) => (isObject(one) ? names.map((name) => wordOf(one[name])) : [wordOf(one)]));
    } else if (isObject(value)) {
      headers = ['Key', 'Value'];
      rows = Object.entries(value).map(([key, one]) => [key, wordOf(one)]);
    } else {
      return;
    }
    shown.plain = rows.map((row) => row.join(' ')).join('; ');
    shown.render('table', { headers, rows });
  };
}

// Content behind a button

type Inside = (row: Row) => Content | Promise<Content>;

function behind(kind: string, content: Inside, label: string, title = ''): Look {
  return async (shown) => {
    const inside = contentOf(await content(shown.row));
    if (shown.empty) {
      shown.text = label;
    }
    shown.render(kind, { id: newId(), title, inside });
  };
}

/**
 * Makes the value a button that opens what `content` returns for the row below it: a widget, a list of widgets, text or HTML.
 * `label` is the button when the value is empty.
 */
export const expand = (content: Inside, label = 'Show'): Look => behind('expand', content, label);

/** Makes the value a button that opens what `content` returns for the row in a dialog. See `expand`. */
export const modal = (title: string, content: Inside, label = 'Show'): Look => behind('modal', content, label, title);

const isObject = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A number, also one that the driver gives as text because it is a decimal. */
function numberOf(value: unknown): number | null {
  const number = typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : null;
}

function wordOf(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  return typeof value === 'boolean' ? (value ? 'Yes' : 'No') : typeof value === 'object' ? JSON.stringify(value) : String(value);
}
