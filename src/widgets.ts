/**
 * Pieces of a page: each function returns HTML for the dashboard, a page of your own, the top bar or a column.
 * Text is escaped. Pass `html(...)` for HTML of your own.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import * as nunjucks from 'nunjucks';

import { escape, html, htmlOf } from './markup';

export const views = new nunjucks.Environment(new nunjucks.FileSystemLoader(join(__dirname, '../resources/templates')), {
  autoescape: true,
  trimBlocks: true,
  lstripBlocks: true,
});

// The class names are written out: the stylesheet has only these.
const EQUAL = [
  '', 'grid-cols-1', 'grid-cols-1 lg:grid-cols-2', 'grid-cols-1 lg:grid-cols-3', 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4',
  'grid-cols-1 sm:grid-cols-2 xl:grid-cols-5', 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-6',
];
const COLORS = {
  primary: 'bg-primary-100 text-primary-600',
  success: 'bg-emerald-100 text-emerald-600',
  info: 'bg-sky-100 text-sky-600',
  warning: 'bg-amber-100 text-amber-600',
  danger: 'bg-red-100 text-red-600',
};
const ICONS = {
  success: 'icon-check-circle',
  info: 'icon-info-circle',
  warning: 'icon-exclamation-triangle',
  danger: 'icon-exclamation-circle',
};

/** A widget, a list of widgets below each other, `html(...)`, or anything else, which is shown as text. */
export type Content = unknown;
type Style = keyof typeof ICONS;

class Span {
  constructor(
    readonly width: number,
    readonly content: Content,
  ) {}
}

const render = (kind: string, widget: object): unknown => html(views.render('widget.html', { w: { kind, ...widget } }).trim());
const id = (name: string): string => `${name}-${randomBytes(5).toString('hex')}`;

function styleOf<T extends object>(known: T, name: keyof T): T[keyof T] {
  if (!Object.hasOwn(known, name)) {
    throw new Error(`Super Admin: a widget can't be "${String(name)}". Use ${Object.keys(known).join(', ')}.`);
  }
  return known[name];
}

/** HTML as it is, and anything else as text. */
export function valueOf(content: Content): string {
  if (content === null || content === undefined) {
    return '';
  }
  return htmlOf(content) ?? escape(content === true ? 'Yes' : content === false ? 'No' : content);
}

/** The HTML of a widget, of a list of widgets, or of a text, which becomes a paragraph. */
export function contentOf(content: Content): unknown {
  if (content instanceof Span) {
    return contentOf(content.content);
  }
  if (Array.isArray(content)) {
    return stack(...(content as Content[]));
  }
  return typeof content === 'string' ? render('text', { text: content }) : html(valueOf(content));
}

/** Widgets below each other. */
export function stack(...items: Content[]): unknown {
  return render('row', { style: 'space-y-4', cells: cellsOf(items) });
}

/** The cells of a row. One without content is left out. */
function cellsOf(items: Content[], share = ''): object[] {
  return items
    .map((item) => ({ style: item instanceof Span ? `lg:col-span-${item.width}` : share, content: contentOf(item) }))
    .filter((cell) => String(cell.content) !== '');
}

/** Widgets beside each other, and below each other on a phone. Those outside a `span` share what is left of the width. */
export function row(...items: Content[]): unknown {
  if (items.length === 0) {
    return html('');
  }
  const spans = items.filter((item) => item instanceof Span);
  if (spans.length === 0) {
    return render('row', { style: 'grid gap-4 ' + EQUAL[Math.min(items.length, 6)], cells: cellsOf(items) });
  }
  const left = 12 - spans.reduce((sum, { width }) => sum + width, 0);
  const share = Math.max(1, Math.floor(left / Math.max(1, items.length - spans.length)));
  return render('row', { style: 'grid gap-4 grid-cols-1 lg:grid-cols-12', cells: cellsOf(items, `lg:col-span-${share}`) });
}

/** Gives a widget in a row a width of 1 to 12 twelfths. */
export function span(width: number, content: Content): unknown {
  if (!Number.isInteger(width) || width < 1 || width > 12) {
    throw new Error(`Super Admin: a span is 1 to 12 wide, not ${width}.`);
  }
  return new Span(width, content);
}

/** A card. A `collapsible` one folds when its title is clicked; `collapsed` shows it folded. */
export function box(options: { title?: string; content: Content; footer?: Content; collapsible?: boolean; collapsed?: boolean }): unknown {
  const { title = '', content, footer, collapsible = false, collapsed = false } = options;
  const foot = valueOf(footer);
  return render('box', {
    title, content: contentOf(content), footer: foot && html(foot), collapsible: (collapsible || collapsed) && title !== '', collapsed,
  });
}

/** One number with an icon and a link. */
export function infoBox(options: { title: string; value: Content; icon?: string; color?: keyof typeof COLORS; url?: string; link?: string }): unknown {
  const { title, value, icon = '', color = 'primary', url = '', link = 'More' } = options;
  return render('info_box', { title, value: html(valueOf(value)), icon, style: styleOf(COLORS, color), url, link });
}

export function table(options: { headers?: Content[]; rows: Content[][]; empty?: string }): unknown {
  const { headers = [], rows, empty = 'No rows yet.' } = options;
  const cells = (one: Content[]): unknown[] => one.map((cell) => html(valueOf(cell)));
  const widest = rows.reduce((most, one) => Math.max(most, one.length), Math.max(1, headers.length));
  return render('table', { headers: cells(headers), rows: rows.map(cells), empty, span: widest });
}

/** Shows one of its parts at a time: at first the active one, or else the first. One with a `url` is a link. */
export function tabs(items: { title: string; content?: Content; url?: string; active?: boolean }[]): unknown {
  const own = items.filter((item) => !item.url);
  const chosen = own.find((item) => item.active) ?? own[0];
  const name = id('tab');
  return render('tabs', {
    tabs: items.map((item, n) => ({ id: `${name}-${n}`, title: item.title, url: item.url ?? '', content: contentOf(item.content), active: item === chosen })),
  });
}

/** Titles that open to show their content, one at a time. An active one is open at first. */
export function collapse(items: { title: string; content?: Content; active?: boolean }[]): unknown {
  return render('collapse', {
    id: id('collapse'),
    tabs: items.map(({ title, content, active = false }) => ({ title, content: contentOf(content), active })),
  });
}

/** A colored message. */
export function alert(options: { text?: string; title?: string; style?: Style; dismissible?: boolean }): unknown {
  const { text = '', title = '', style = 'info', dismissible = false } = options;
  return render('alert', { text, title, icon: styleOf(ICONS, style), style: `glass-alert-${style}`, dismissible });
}

/** A note with a colored edge. */
export function callout(options: { text?: string; title?: string; style?: Style }): unknown {
  const { text = '', title = '', style = 'info' } = options;
  styleOf(ICONS, style);
  return render('callout', { text, title, style: `callout-${style}` });
}

/** Pictures, one at a time. `height` is in pixels. */
export function carousel(options: { slides: { image: string; caption?: string }[]; title?: string; height?: number }): unknown {
  const { slides, title = '', height = 300 } = options;
  return render('carousel', { id: id('carousel'), title, height: Math.trunc(Number(height)), slides: slides.map(({ image, caption = '' }) => ({ image, caption })) });
}
