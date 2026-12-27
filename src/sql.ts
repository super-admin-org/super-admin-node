/** Runs the statements of the database terminal with the driver itself, because Knex gives a question mark a meaning. */
import type { Knex } from 'knex';

/** What a database says to a statement. */
export interface Answer {
  columns: string[];
  rows: unknown[][];
  /** The number of rows changed, or -1 when it isn't known. */
  changed: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Runs one statement in a transaction, and gives at most `limit` rows. The database stops it after `seconds`, but SQLite can't. */
export async function runSql(knex: Knex, sql: string, limit: number, seconds: number): Promise<Answer> {
  const { client } = knex;
  const milliseconds = Math.max(1, Math.round(seconds * 1000));
  const run = { 'better-sqlite3': sqlite, pg: postgres, mysql2: mysql, mysql }[String(client.driverName)];
  if (!run) {
    return other(knex, sql, limit, milliseconds);
  }
  const connection = await client.acquireConnection();
  try {
    return await run(connection, sql, limit, milliseconds);
  } finally {
    await client.releaseConnection(connection);
  }
}

async function sqlite(connection: any, sql: string, limit: number): Promise<Answer> {
  const statement = connection.prepare(sql);
  if (!statement.reader) {
    const { changes } = statement.run();
    return { columns: [], rows: [], changed: /^\s*(insert|update|delete|replace|with)\b/i.test(sql) ? changes : -1 };
  }
  const columns = statement.columns().map(({ name }: { name: string }) => name);
  const rows: unknown[][] = [];
  for (const row of statement.safeIntegers().raw().iterate()) {
    if (rows.push(row) >= limit) {
      break;
    }
  }
  return { columns, rows, changed: -1 };
}

async function postgres(connection: any, sql: string, limit: number, milliseconds: number): Promise<Answer> {
  await connection.query('BEGIN');
  try {
    await connection.query(`SET LOCAL statement_timeout = ${milliseconds}`);
    const types = { getTypeParser: () => (value: unknown) => value }; // The values as PostgreSQL writes them.
    const results = [await connection.query({ text: sql, rowMode: 'array', types })].flat();
    await connection.query('COMMIT');
    const { fields = [], rows = [], rowCount } = results.at(-1);
    return { columns: fields.map(({ name }: { name: string }) => name), rows: rows.slice(0, limit), changed: rowCount ?? -1 };
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  }
}

async function mysql(connection: any, sql: string, limit: number, milliseconds: number): Promise<Answer> {
  const query = (text: string | object): Promise<[any, any]> =>
    new Promise((done, fail) => connection.query(text, (error: unknown, rows: unknown, fields: unknown) => (error ? fail(error) : done([rows, fields]))));
  const [[{ version }]] = await query('select version() as version');
  const [name, value] = /maria/i.test(version) ? ['max_statement_time', milliseconds / 1000] : ['max_execution_time', milliseconds];
  await query(`SET SESSION ${name} = ${value}`);
  try {
    await query('START TRANSACTION');
    const [rows, fields] = await query({ sql, rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true });
    await query('COMMIT');
    if (Array.isArray(rows)) {
      return { columns: (fields ?? []).map((field: { name: string }) => field.name), rows: rows.slice(0, limit), changed: -1 };
    }
    return { columns: [], rows: [], changed: rows.affectedRows ?? -1 };
  } catch (error) {
    await query('ROLLBACK');
    throw error;
  } finally {
    await query(`SET SESSION ${name} = DEFAULT`);
  }
}

/** The databases whose driver this file doesn't know. */
async function other(knex: Knex, sql: string, limit: number, milliseconds: number): Promise<Answer> {
  const result: any = await knex.raw(sql).timeout(milliseconds);
  const rows: object[] = (Array.isArray(result) ? result : (result?.rows ?? [])).slice(0, limit);
  return { columns: Object.keys(rows[0] ?? {}), rows: rows.map((row) => Object.values(row)), changed: -1 };
}
