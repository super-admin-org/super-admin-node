/** The commands of the panel, for a terminal and for the page Commands. */
import { parseArgs } from 'node:util';

import type { Admin } from './admin';
import { keyOf, SWITCHES, UserTree } from './hierarchy';
import { pruneHistory } from './history';
import { make } from './make';
import { Settings } from './settings';
import { createUser, install, resetPassword, resetTwoFactor, updateMenu } from './system';
import { took } from './tools';

export const COMMANDS: [name: string, help: string][] = [
  ['install', 'create the tables, the first account and the menu; it can run again'],
  ['menu', 'add a menu item for each page that has none'],
  ['create-user', 'create an account'],
  ['reset-password', 'give an account a new password'],
  ['hierarchy', 'show the switches of the user hierarchy, or change them'],
  ['history', 'show the size of the change history, or delete its old entries'],
  ['reset-two-factor', 'turn off the two-factor login of an account that lost its phone'],
  ['schedule', 'list the scheduled tasks, run one, or run them all when they are due'],
  ['make', 'write the resource of a table'],
];
/** The options of each command. */
export const OPTIONS: Record<string, string[]> = {
  install: ['username'], 'create-user': ['administrator'], hierarchy: SWITCHES.map(({ name }) => name), history: ['prune', 'force'],
  schedule: ['run', 'work'], make: ['folder', 'preview', 'replace'],
};
const FLAGS = ['administrator', 'force', 'work', 'preview', 'replace'];

/** How a command asks, and shows what it does before it ends. */
export interface Terminal {
  ask: (question: string) => Promise<boolean>;
  password?: () => Promise<string>;
  echo?: (text: string) => void;
}

/** Runs a command with the words after its name, and returns the lines to show. */
export async function runCommand(admin: Admin, name: string, args: string[], terminal: Terminal): Promise<string[]> {
  const options = Object.fromEntries((OPTIONS[name] ?? []).map((one) => [one, { type: FLAGS.includes(one) ? ('boolean' as const) : ('string' as const) }]));
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const given = values as Record<string, string & boolean>;
  const wanted = { 'create-user': 'username', 'reset-password': 'username', 'reset-two-factor': 'username', make: 'table' }[name];
  if (positionals.length !== (wanted ? 1 : 0)) {
    throw new Error(wanted ? `The command ${name} needs one ${wanted}.` : `The command ${name} doesn't take "${positionals[0]}".`);
  }
  const [first] = positionals as [string];
  const secret = async (): Promise<string> => (await terminal.password?.()) ?? '';
  switch (name) {
    case 'install': {
      const done = await install(admin, { username: given.username, password: process.env.SUPER_ADMIN_PASSWORD });
      return done.length > 0 ? done : ['Everything is there already.'];
    }
    case 'menu': {
      const done = await updateMenu(admin);
      return done.length > 0 ? done : ['Every page is in the menu.'];
    }
    case 'hierarchy':
      return hierarchyCommand(admin, given);
    case 'history':
      return historyCommand(admin, given.prune, given.force ? undefined : terminal.ask);
    case 'schedule':
      return scheduleCommand(admin, given, terminal.echo);
    case 'make': {
      if (!given.folder) {
        throw new Error('Give --folder: where the file goes, such as admin.');
      }
      const { files, steps } = await make(admin, first, given.folder, given);
      return given.preview ? files.map(({ code }) => code) : [...files.map(({ path }) => `Wrote ${path}.`), ...steps.map(({ text, code }) => `\n${text}\n    ${code}`)];
    }
    case 'create-user':
      await createUser(admin, first, await secret(), given.administrator);
      return [`Created the user ${first}.`];
    case 'reset-password':
      await resetPassword(admin, first, await secret());
      return [`Changed the password of ${first}.`];
    case 'reset-two-factor':
      await resetTwoFactor(admin, first);
      return [`Two-factor login of ${first} is off.`];
    default:
      throw new Error(`There is no command ${name}.`);
  }
}

async function scheduleCommand(admin: Admin, options: { run?: string; work?: boolean }, echo?: (text: string) => void): Promise<string[]> {
  const { scheduling } = admin;
  if (!scheduling) {
    throw new Error('There is no schedule. Add one with admin.extend(new Scheduling()).');
  }
  if (options.run !== undefined) {
    const { failed, error, output, ms } = await scheduling.run(options.run, { echo });
    if (failed) {
      throw new Error(error);
    }
    return [...(output && !echo ? [output] : []), `Finished in ${took(ms)}.`];
  }
  if (!options.work) {
    const lines = scheduling.lines();
    return lines.length > 0 ? lines : ['There are no scheduled tasks.'];
  }
  echo?.(`${scheduling.tasks.size} scheduled tasks. Press Ctrl+C to stop.`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => scheduling.stop());
  }
  await scheduling.until();
  await scheduling.wait();
  return ['Stopped.'];
}

/** Changes the switches that `options` names, and shows them all. */
export async function hierarchyCommand(admin: Admin, options: Record<string, unknown> = {}): Promise<string[]> {
  const { backend, defaults } = admin;
  for (const { name } of SWITCHES) {
    if (![undefined, 'on', 'off'].includes(options[name] as string | undefined)) {
      throw new Error(`Give --${name} on or off.`);
    }
  }
  const before = await Settings.read(backend, defaults);
  await backend.transaction(async () => {
    for (const { name } of SWITCHES.filter((one) => options[one.name])) {
      await before.save(keyOf(name), options[name] === 'on' ? '1' : '0');
    }
  });
  const [settings, tree] = [await Settings.read(backend, defaults), await UserTree.read(backend)];
  return [
    ...SWITCHES.map(({ name, label }) => `${label}: ${settings.get(keyOf(name)) === '1' ? 'on' : 'off'}`),
    `Top user: ${tree.names.get(tree.root ?? 0) ?? '-'}`,
    `Users: ${tree.parents.size}`,
  ];
}

/** Shows the size of the history, or deletes what is older than `prune` days once `agrees` says yes. */
export async function historyCommand(admin: Admin, prune?: string, agrees: (question: string) => Promise<boolean> = async () => true): Promise<string[]> {
  if (prune === undefined) {
    const { rows, total } = await (await admin.backend.system('history')).list({ sort: 'id', perPage: 1 });
    return [`Recording: ${admin.keepsHistory ? 'on' : 'off'}`, `Entries: ${total}`, `Oldest: ${rows[0]?.created_at ?? '-'}`];
  }
  if (!/^\d{1,6}$/.test(prune)) {
    throw new Error('Give --prune a number of days.');
  }
  if (!(await agrees(`Delete the history older than ${prune} days? Those changes can't be rolled back any more. [y/N] `))) {
    return ['Nothing was deleted.'];
  }
  return [`Deleted ${await pruneHistory(admin, Number(prune))} history entries.`];
}
