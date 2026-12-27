/** Uploaded files: reading them from a request, checking them, and keeping them. */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

import { recording } from './source';

export const IMAGES: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp' };
/** A browser could run these with the panel's rights when they are opened. A field takes them only when it names them. */
const ACTIVE = 'htm html xhtml shtml xht svg svgz xml xsl js mjs php phtml phar cgi pl py rb asp aspx jsp exe bat cmd sh ps1'.split(' ');

/** A file of a sent form. */
export interface Upload {
  name: string;
  data: Buffer;
}

/** A checked file that isn't stored yet. */
export class Pending {
  constructor(
    readonly folder: string,
    readonly extension: string,
    readonly data: Buffer,
    /** What the admin's file is called. */
    readonly name = '',
  ) {}
}

/** A file or a value the form can't take. Its message is for the form. */
export class Refused extends Error {}

/** The fields and files of a multipart/form-data body, or null when it has too many parts. */
export function parseMultipart(body: Buffer, contentType: string, maxParts: number) {
  const fields: [string, string][] = [];
  const files: [string, Upload][] = [];
  const found = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!found) {
    return { fields, files };
  }
  const mark = Buffer.from('\r\n--' + (found[1] ?? found[2]), 'latin1');
  const whole = Buffer.concat([Buffer.from('\r\n'), body]);
  let at = whole.indexOf(mark);
  for (let count = 1; at >= 0; count++) {
    if (count > maxParts) {
      return null;
    }
    const start = at + mark.length;
    if (whole.toString('latin1', start, start + 2) === '--') {
      break;
    }
    at = whole.indexOf(mark, start);
    const part = whole.subarray(start, at < 0 ? whole.length : at);
    const split = part.indexOf('\r\n\r\n');
    const line = split < 0 ? null : /^content-disposition:(.*)$/im.exec(part.toString('utf8', 0, split));
    const name = line && /[;\s]name="([^"]*)"/.exec(line[1] as string)?.[1]?.replaceAll('%22', '"');
    if (!line || name === undefined || name === null) {
      continue;
    }
    const data = part.subarray(split + 4);
    const filename = /[;\s]filename="([^"]*)"/.exec(line[1] as string)?.[1];
    if (filename === undefined) {
      fields.push([name, data.toString()]);
    } else if (filename) {
      files.push([name, { name: filename.split(/[\\/]/).at(-1) as string, data }]);
    }
  }
  return { fields, files };
}

/** The extension for the picture's real type, or nothing when it isn't a picture the panel shows. */
function imageType(data: Buffer): string {
  const head = data.toString('latin1', 0, 12);
  if (head.startsWith('\xff\xd8\xff')) {
    return 'jpg';
  }
  if (head.startsWith('\x89PNG\r\n\x1a\n')) {
    return 'png';
  }
  if (/^GIF8[79]a/.test(head)) {
    return 'gif';
  }
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) {
    return 'webp';
  }
  return head.startsWith('BM') ? 'bmp' : '';
}

function sizeText(size: number): string {
  const [amount, unit] = size >= 1024 * 1024 ? [size / 1024 / 1024, 'MB'] : [size / 1024, 'KB'];
  return `${Number(amount.toPrecision(3))} ${unit}`;
}

export function checkUpload(upload: Upload, rules: { folder: string; picture: boolean; accept: string[]; maxSize: number }): Pending {
  let allowed = rules.accept.map((one) => one.toLowerCase().replace(/^\./, ''));
  let extension = upload.name.includes('.') ? (upload.name.split('.').at(-1) as string).toLowerCase() : '';
  if (rules.maxSize && upload.data.length > rules.maxSize) {
    throw new Refused(`The file ${upload.name} is too large. Use at most ${sizeText(rules.maxSize)}.`);
  }
  if (rules.picture) {
    extension = imageType(upload.data);
    if (!extension) {
      throw new Refused('Choose a JPEG, PNG, GIF, BMP or WebP picture.');
    }
    allowed = allowed.map((one) => (one === 'jpeg' ? 'jpg' : one));
  }
  if (allowed.length > 0 && !allowed.includes(extension)) {
    throw new Refused(`Choose a file of the type ${allowed.join(', ')}.`);
  }
  if (allowed.length === 0 && ACTIVE.includes(extension)) {
    throw new Refused(`Files of the type ${extension} aren't allowed here.`);
  }
  return new Pending(rules.folder, /^[a-z0-9]{1,10}$/.test(extension) ? extension : '', upload.data, upload.name);
}

/** Where uploaded files are kept. Write your own for S3 and the like. */
export interface Storage {
  /** Stores a new file and returns the path to keep in the row. */
  save(path: string, data: Buffer): Promise<string>;
  /** The file, or null. Only asked when `url` gives nothing. */
  read(path: string): Promise<Buffer | null>;
  delete(path: string): Promise<void>;
  /** The file's public address. When it is empty, the panel sends the file, to signed-in admins only. */
  url?(path: string): string;
}

/** A folder on this machine. Without `url`, the public address of the folder, its files stay private. */
export class LocalStorage implements Storage {
  private readonly folder: string;
  private readonly base: string;

  constructor(folder: string, url = '') {
    this.folder = resolve(folder);
    this.base = url.replace(/\/+$/, '');
  }

  private file(path: string): string | null {
    const file = resolve(this.folder, path);
    return file.startsWith(this.folder + sep) ? file : null;
  }

  async save(path: string, data: Buffer): Promise<string> {
    const file = this.file(path);
    if (!file) {
      throw new Error(`Super Admin: ${path} is outside the folder of the uploads.`);
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    return path;
  }

  async read(path: string): Promise<Buffer | null> {
    const file = this.file(path);
    try {
      return file ? await readFile(file) : null;
    } catch (error) {
      if (['ENOENT', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE'].includes((error as { code?: string }).code ?? '')) {
        return null;
      }
      throw error;
    }
  }

  async delete(path: string): Promise<void> {
    const file = this.file(path);
    if (file) {
      await rm(file, { force: true });
    }
  }

  url(path: string): string {
    return this.base ? `${this.base}/${path}` : '';
  }
}

/** Whether a stored value is an address already. The panel never deletes the file behind one. */
export function isLink(path: string): boolean {
  return /^(\/|https?:\/\/)/.test(path);
}

/** Stores the new files of one form, and takes them back when the row isn't saved. */
export class Batch {
  private readonly stored: string[] = [];

  constructor(private readonly storage: Storage | undefined) {}

  /** The value with a path in place of every pending file. */
  async store(value: unknown): Promise<unknown> {
    if (value instanceof Pending) {
      const name = randomBytes(16).toString('hex') + (value.extension ? '.' + value.extension : '');
      const path = await (this.storage as Storage).save(`${value.folder}/${name}`, value.data);
      this.stored.push(path);
      return path;
    }
    if (!Array.isArray(value)) {
      return value;
    }
    const result: unknown[] = [];
    for (const one of value) {
      result.push(await this.store(one));
    }
    return result;
  }

  /** Deletes the files of a row that changed or is gone. With the change history, they go to its trash. */
  async retire(paths: string[]): Promise<void> {
    const recorder = recording.getStore();
    if (!recorder?.keepsFiles) {
      return this.discard(paths);
    }
    for (const path of paths) {
      if (!this.storage || !path || isLink(path)) {
        continue;
      }
      try {
        await recorder.trash(this.storage, path);
      } catch (error) {
        console.warn(`Super Admin: the file ${path} wasn't moved to the trash.`, error);
      }
    }
  }

  undo(): Promise<void> {
    return this.discard(this.stored);
  }

  /** Deletes files. A failure only leaves a file behind, so it is logged and the request goes on. */
  async discard(paths: string[]): Promise<void> {
    for (const path of paths) {
      if (!this.storage || !path || isLink(path)) {
        continue;
      }
      try {
        await this.storage.delete(path);
      } catch (error) {
        console.warn(`Super Admin: the file ${path} wasn't deleted.`, error);
      }
    }
  }
}
