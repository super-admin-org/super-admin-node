/** The settings of the whole panel: those an admin chose on the page Panel settings, over the options of Admin. */
import { Form, keysOf } from './forms';
import type { Input } from './forms';
import type { Backend, Choice, Row, Source } from './source';

interface Setting {
  label: string;
  help: string;
  options: [value: string, label: string][];
}

const SHOW: Setting['options'] = [['show', 'Show'], ['hide', 'Hide']];
export const CHOICES: Record<string, Setting> = {
  two_factor: {
    label: 'Two-factor login',
    help: 'Asks for a code from an authenticator app after the password.',
    options: [
      ['off', 'Off: never ask for a code'],
      ['optional', 'Optional: ask the admins who turned it on'],
      ['required', 'Required: every admin must set it up'],
    ],
  },
  operation_log: {
    label: 'Operation log',
    help: 'Which requests of admins the operation log keeps.',
    options: [
      ['all', 'All: every page and every change'],
      ['changes', 'Changes: only what saves or deletes something'],
      ['off', 'Off: nothing'],
    ],
  },
  manual: {
    label: 'User manual',
    help: 'The box under each page that explains its steps.',
    options: [['show', 'Show: pages have their manual'], ['hide', 'Hide: no page shows a manual']],
  },
  manual_language: {
    label: 'Language of the user manual',
    help: "The language of the manuals' texts.",
    options: [['english', 'English'], ['bangla', 'Bangla (বাংলা)'], ['both', 'Both: English, then Bangla']],
  },
  manual_super_admin: { label: "Manuals of the panel's own pages", help: 'Dashboard, users, roles, menu, logs and settings.', options: SHOW },
  manual_project: { label: "Manuals of the application's pages", help: 'The resources and pages that the application added.', options: SHOW },
};
/** Stored as in the PHP edition: 1 for show and 0 for hide. */
const SWITCHES = ['manual_super_admin', 'manual_project'];

const NAMES = ['title', ...Object.keys(CHOICES)];

/** Checks the options of Admin, which are the defaults of the settings. */
export function check(options: Record<string, string>): Record<string, string> {
  for (const [name, { options: choices }] of Object.entries(CHOICES)) {
    const known = choices.map(([value]) => value);
    if (!known.includes(options[name] as string)) {
      const option = name.replace(/_(.)/g, (_, letter: string) => letter.toUpperCase());
      throw new Error(`Super Admin: ${option} is ${known.join(', ')}, not ${JSON.stringify(options[name])}.`);
    }
  }
  return options;
}

export class Settings {
  private constructor(
    private readonly source: Source,
    readonly defaults: Record<string, string>,
    readonly stored: Map<string, string>,
  ) {}

  static async read(backend: Backend, defaults: Record<string, string>): Promise<Settings> {
    const source = await backend.system('settings');
    const { rows } = await source.list({ perPage: 1000, counted: false });
    return new Settings(source, defaults, new Map(rows.map((row) => [row.key as string, (row.value as string | null) ?? ''])));
  }

  /** What an admin chose, or nothing. */
  chosen(name: string): string {
    let value = this.stored.get(name) ?? '';
    if (name.startsWith('hierarchy.')) {
      return ['0', '1'].includes(value) ? value : ''; // Set above the list of users.
    }
    if (SWITCHES.includes(name)) {
      value = { 1: 'show', 0: 'hide' }[value] ?? '';
    }
    const choice = CHOICES[name];
    return !choice || choice.options.some(([one]) => one === value) ? value : '';
  }

  /** What an admin chose, or else the default. */
  get(name: string): string {
    return this.chosen(name) || (this.defaults[name] as string);
  }

  /** The pages without a manual. */
  get hidden(): string[] {
    return (this.stored.get('manual_hidden') ?? '').split(',').filter(Boolean);
  }

  /** Nothing goes back to the default. */
  async save(name: string, chosen: string): Promise<void> {
    const value = SWITCHES.includes(name) ? ({ show: '1', hide: '0' }[chosen] ?? '') : chosen;
    const row = await this.source.find('key', name);
    if (row) {
      await (value ? this.source.update(row.id as number, { value }) : this.source.delete(row.id as number));
    } else if (value) {
      await this.source.create({ key: name, value });
    }
  }

  // The page Panel settings

  /** `pages` are those with a manual, as pairs of key and title. */
  form(pages: Choice[]): Form {
    const items: Input[] = [
      {
        name: 'title',
        label: 'Name',
        placeholder: this.defaults.title,
        check: (text: string) => ([...text].length > 60 ? 'Use at most 60 characters.' : undefined),
        help: 'Shown in the sidebar, on the login page and in the browser tab. Leave it empty for the default.',
      },
      ...Object.entries(CHOICES).map(([name, { label, help }]): Input => ({ name, label, kind: 'select', help })),
      {
        name: 'manual_hidden',
        label: 'Pages without a manual',
        kind: 'checkboxes',
        options: pages,
        help: "The manual of a ticked page doesn't show, even when the manuals show.",
      },
    ];
    const form = new Form(keysOf(items), items);
    for (const [name, { options }] of Object.entries(CHOICES)) {
      form.dynamic.set(name, async () => [['', `Default (${this.defaults[name]})`], ...options]);
    }
    return form;
  }

  row(): Row {
    return { ...Object.fromEntries(NAMES.map((name) => [name, this.chosen(name)])), manual_hidden: this.hidden };
  }

  /** Saves what the form gave. */
  async saveAll(values: Row): Promise<void> {
    for (const name of NAMES) {
      await this.save(name, (values[name] as string | null) ?? '');
    }
    await this.save('manual_hidden', (values.manual_hidden as string[]).join(','));
  }
}
