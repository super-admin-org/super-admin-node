/** The user manual under a page: what the page is for, what to fill in before it, and its steps, in English and Bangla. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Admin, Context } from './admin';
import type { Row } from './source';

const SITE = 'https://super-admin.org/';
const EDITION = 'node';

/** One step: a CSS selector of the part of the page, or nothing, and what to do there. */
export interface ManualStep {
  target?: string;
  english: string;
  bangla?: string;
}

/** A page to fill in first, such as `categories`, and why. */
export interface ManualNeed {
  page: string;
  english: string;
  bangla?: string;
}

export interface Manual {
  /** What the page is for. */
  english: string;
  bangla?: string;
  title?: string;
  steps?: ManualStep[];
  needs?: ManualNeed[];
  /** The URL of a longer manual. */
  docs?: string;
}

/** The manuals of the panel's own pages, and those of the list, tree, form and detail page of any resource. */
let texts: { generic: Record<string, Manual>; pages: Record<string, Manual>; tools: Record<string, Manual> } | undefined;
const textsOf = (): NonNullable<typeof texts> =>
  (texts ??= JSON.parse(readFileSync(join(__dirname, '../resources/manuals.json'), 'utf8')) as NonNullable<typeof texts>);

/** Throws when something is missing. */
export function checkManual(page: string, manual: Manual): Manual {
  if (!page || /^\/|\/$/.test(page)) {
    throw new Error(`Super Admin: the page of a manual is a path such as posts or posts/form, not "${page}".`);
  }
  const right = (items: unknown = [], fits: (item: Row) => boolean): boolean =>
    Array.isArray(items) && (items as Row[]).every((item) => typeof item?.english === 'string' && fits(item));
  if (typeof manual?.english !== 'string') {
    throw new Error(`Super Admin: the manual of "${page}" needs an english text.`);
  }
  if (!right(manual.steps, ({ target }) => ['string', 'undefined'].includes(typeof target))) {
    throw new Error(`Super Admin: each of the steps of "${page}" is { target, english, bangla }.`);
  }
  if (!right(manual.needs, (need) => typeof need.page === 'string')) {
    throw new Error(`Super Admin: each of the needs of "${page}" is { page, english, bangla }.`);
  }
  return manual;
}

export const panelsOwn = (admin: Admin, page: string): boolean => page === 'dashboard' || page.startsWith('auth/') || ofExtension(admin, page);

const ofExtension = (admin: Admin, page: string): boolean =>
  admin.tools.has(page) || [...admin.guards.keys()].some((slug) => page === slug || page.startsWith(slug + '/'));

async function generic(admin: Admin): Promise<Map<string, Manual>> {
  const found = new Map<string, Manual>();
  for (const { slug, title, tree, readOnly } of [...(await admin.system()).values(), ...(await admin.ready()).values()]) {
    const kinds = [['', tree ? 'tree' : 'list'], ...(readOnly ? [] : [['/form', 'form']]), ['/show', 'show']] as [string, string][];
    for (const [end, kind] of kinds) {
      const text = textsOf().generic[kind] as Manual;
      const named = (one = ''): string => one.replaceAll('{title}', () => title);
      found.set(slug + end, { ...text, title: named(text.title), english: named(text.english), bangla: named(text.bangla) });
    }
  }
  return found;
}

/** The manual of every page: the application's own, else the panel's, else the generic one. The panel's pages come first. */
export async function collect(admin: Admin): Promise<Map<string, Manual>> {
  const { pages, tools } = textsOf();
  const manuals = new Map(Object.entries({ ...pages, ...Object.fromEntries(Object.entries(tools).filter(([page]) => ofExtension(admin, page))) }));
  for (const [page, one] of await generic(admin)) {
    if (!manuals.has(page)) {
      manuals.set(page, one);
    }
  }
  for (const [page, own] of admin.manuals) {
    manuals.set(page, { ...own, title: own.title || manuals.get(page)?.title || admin.pages.get(page)?.title || page });
  }
  const all = [...manuals];
  return new Map([...all.filter(([page]) => panelsOwn(admin, page)), ...all.filter(([page]) => !panelsOwn(admin, page))]);
}

type Text = { lang: string; text: string };

function inLanguage(language: string, english = '', given = ''): Text[] {
  const bangla = given || english;
  const shown: Text[] = language === 'english' || bangla === english ? [{ lang: 'en', text: english }] : [{ lang: 'bn', text: bangla }];
  if (language === 'both' && bangla !== english) {
    shown.unshift({ lang: 'en', text: english });
  }
  return shown.filter(({ text }) => text);
}

/** The manual for the template, or null when the page has none or the settings hide it. */
export async function shownManual(admin: Admin, ctx: Context, page: string): Promise<Row | null> {
  const settings = await ctx.settings();
  const group = panelsOwn(admin, page) ? 'manual_super_admin' : 'manual_project';
  if (!page || settings.get('manual') === 'hide' || settings.get(group) === 'hide' || settings.hidden.includes(page)) {
    return null;
  }
  const manuals = await collect(admin);
  const manual = manuals.get(page);
  if (!manual) {
    return null;
  }
  const language = settings.get('manual_language');
  const bangla = language === 'bangla';
  const resources = await admin.ready();
  return {
    page,
    heading: inLanguage(language, 'How to use this page', 'এই পেজটি কীভাবে ব্যবহার করবেন'),
    intro: inLanguage(language, manual.english, manual.bangla),
    needs_heading: inLanguage(language, 'Before you start', 'শুরু করার আগে'),
    needs: (manual.needs ?? []).map((need) => {
      const known = resources.get(need.page) ?? admin.pages.get(need.page) ?? manuals.get(need.page);
      return {
        title: known?.title ?? need.page,
        url: known ? ctx.link('GET', '/' + need.page) : '',
        texts: inLanguage(language, need.english, need.bangla),
      };
    }),
    steps: (manual.steps ?? []).map((step) => ({ target: step.target ?? '', texts: inLanguage(language, step.english, step.bangla) })),
    docs: docsOf(language, manual.docs ?? ''),
    show: bangla ? 'পেজে ধাপগুলো দেখান' : 'Show the steps on the page',
    settings: ctx.link('GET', '/auth/panel'),
    settings_label: bangla ? 'ম্যানুয়াল সেটিংস' : 'Manual settings',
  };
}

/** The links to the full manual. */
function docsOf(language: string, docs: string): { lang: string; label: string; url: string }[] {
  if (!docs || /^https?:\/\//.test(docs)) {
    return docs ? [{ lang: 'en', label: 'Full manual', url: docs }] : [];
  }
  return [
    ...(language !== 'bangla' ? [{ lang: 'en', label: 'Full manual with pictures', url: `${SITE}${EDITION}/manual/${docs}` }] : []),
    ...(language !== 'english' ? [{ lang: 'bn', label: 'ছবিসহ পূর্ণ ম্যানুয়াল', url: `${SITE}bn/${EDITION}/manual/${docs}` }] : []),
  ];
}
