/** What an extension adds to the panel: pages that answer to every method, with a permission and a menu item. */
import type { Admin, Context } from './admin';
import { Stop } from './http';
import type { PanelResponse } from './http';

export interface Tool {
  slug: string;
  title: string;
  icon: string;
  /** Gets the parts of the path after the slug. */
  open: (admin: Admin, ctx: Context, rest: string[]) => Promise<PanelResponse>;
  /** The permission that opens it. */
  permission: { name: string; slug: string; paths: string };
  /** The menu item it stands below. */
  group?: { title: string; icon: string };
}

/** Pass it to `admin.extend`. */
export interface Extension {
  /** These two show on the page Extensions. */
  readonly title?: string;
  readonly description?: string;
  register(admin: Admin): void;
}

/** An extension of the panel. */
export interface Installed {
  name: string;
  title: string;
  description: string;
  /** Its resources, pages and tools. */
  slugs: string[];
}

/** Registers an extension and notes what it added. */
export function installed(admin: Admin, extension: Extension): Installed {
  const title = extension.title || extension.constructor.name.replace(/([a-z0-9])(?=[A-Z])/g, '$1 ');
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'extension';
  let name = base;
  for (let number = 2; admin.extensions.some((one) => one.name === name); number++) {
    name = `${base}-${number}`;
  }
  const before = admin.slugs;
  extension.register(admin);
  return { name, title, description: extension.description ?? '', slugs: admin.slugs.filter((slug) => !before.includes(slug)) };
}

export const missing = (): Stop => new Stop(404, 'Page not found', 'The panel has no page with this address.');

/** `1.5 s` or `2 min 5 s`. */
export function took(milliseconds: number): string {
  const seconds = milliseconds / 1000;
  if (seconds < 1) {
    return `${Math.round(milliseconds)} ms`;
  }
  if (seconds < 60) {
    return `${seconds.toFixed(1).replace(/\.0$/, '')} s`;
  }
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${Math.floor(seconds) % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The end of a long text. */
export const tail = (text: string, limit: number): string => (text.length <= limit ? text : '…' + text.slice(-limit));

/** An error with its stack, as a text. */
export const stackOf = (error: unknown): string => (error instanceof Error ? (error.stack ?? String(error)) : String(error));

export const two = (number: number): string => String(number).padStart(2, '0');
/** `2026-12-27` in local time. */
export const dayOf = (date: Date): string => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
