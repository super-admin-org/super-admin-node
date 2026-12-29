#!/usr/bin/env node
/** `npx super-admin <command> ./admin.js`, where the file exports an Admin as `admin` or by default. */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import { Admin } from './admin';
import { COMMANDS, runCommand } from './commands';

const HELP = `Usage: super-admin <command> <file> [username] [options]

  install <file>                    create the tables, the first account and the menu; it can run again
  menu <file>                       add a menu item for each page that has none
  create-user <file> <username>     create an account
  reset-password <file> <username>  give an account a new password
  reset-two-factor <file> <username>
                                    turn off the two-factor login of an account that lost its phone

  hierarchy <file>                  show the switches of the user hierarchy, or change them
  history <file>                    show the size of the change history, or delete its old entries
  schedule <file>                   list the scheduled tasks, run one, or run them all when they are due
  make <file> <table>               write the resource of a table

  permissions <file>                add permissions to list, view, create, edit and delete, for each resource and page
  template <file> [name]            list the templates of the panel, or switch to one
  redact-log <file>                 mask passwords and other secrets in the old entries of the operation log
  export-seed <file> <path>         write the menu, roles and permissions to a JSON file
  import-seed <file> <path>         put the menu, roles and permissions of such a file into the database

  --username <name>   the first account's name, for install (default: admin)
  --administrator     give the account the Administrator role, for create-user
  --enable, --permissions, --rows, --users on|off
                      the switches, for hierarchy
  --prune <days>      delete the entries older than this many days, for history
  --force             delete, or replace the menu, without asking, for history and import-seed
  --run <title>       run this task now, for schedule
  --work              run the tasks when they are due, until you stop it, for schedule
  --folder <folder>   where the file goes, such as admin, for make
  --preview           show the code, and write nothing
  --replace           replace a file that exists
  --resources <slugs> only these, with commas between them, for permissions
  --reset             go back to the template of the application's code
  --dry-run           count the entries that hold a secret, and change none, for redact-log
  --users             add the accounts, with the hashes of their passwords, for export-seed

<file> exports your Admin as "admin", or by default.
A password comes from SUPER_ADMIN_PASSWORD, or is asked for.`;

async function load(file: string): Promise<Admin> {
  const loaded = (await import(pathToFileURL(resolve(file)).href)) as { admin?: unknown; default?: unknown };
  const inner = loaded.default as { admin?: unknown } | undefined;
  const found = [loaded.admin, inner?.admin, inner].find((one) => one instanceof Admin);
  if (!found) {
    throw new Error(`${file} doesn't export an Admin.`);
  }
  return found as Admin;
}

async function password(): Promise<string> {
  let given = process.env.SUPER_ADMIN_PASSWORD ?? '';
  if (!given) {
    const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
    given = await new Promise<string>((done) => {
      lines.question('Password: ', done);
      lines.once('close', () => done(''));
      // What is typed isn't shown.
      (lines as unknown as { _writeToOutput: () => void })._writeToOutput = () => undefined;
    });
    lines.close();
    process.stdout.write('\n');
  }
  if (!given) {
    throw new Error("The password can't be empty.");
  }
  return given;
}

async function agrees(question: string): Promise<boolean> {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((done) => {
    lines.question(question, done);
    lines.once('close', () => done(''));
  });
  lines.close();
  return ['y', 'yes'].includes(answer.trim().toLowerCase());
}

async function main(): Promise<string[]> {
  const [command, file, ...rest] = process.argv.slice(2);
  if (!file || file.startsWith('-') || rest.includes('--help') || !COMMANDS.some(([name]) => name === command)) {
    return [HELP];
  }
  return runCommand(await load(file), command as string, rest, { ask: agrees, password, echo: console.log });
}

main().then(
  (lines) => {
    console.log(lines.join('\n'));
    process.exit(0); // The file's database connections would keep the process open.
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
