/** The request and response every framework adapter converts to and from. */

import { parseMultipart } from './files';
import type { Upload } from './files';

export const MAX_BODY = 20 * 1024 * 1024;
const MAX_FIELDS = 5000;

/** The request body is over the limit, or has too many fields. */
export class TooLarge extends Error {}

/** Every value of each name, in the order they were sent. */
export type Fields = Record<string, string[]>;

/** `tags[]` is `tags`: the brackets only tell parsers of other frameworks that it is a list. */
const plainName = (name: string): string => name.replace(/\[\]$/, '');

export function parsePairs(text: string): Fields {
  const fields: Fields = Object.create(null);
  let count = 0;
  for (const [name, value] of new URLSearchParams(text)) {
    if (++count > MAX_FIELDS) {
      throw new TooLarge();
    }
    (fields[plainName(name)] ??= []).push(value);
  }
  return fields;
}

/** The form of a body that the framework parsed already. */
export function fieldsOf(body: object): Fields {
  const fields: Fields = Object.create(null);
  for (const [name, value] of Object.entries(body)) {
    // Some parsers turn a long list of values into an object with numbers as keys.
    const values = value !== null && typeof value === 'object' ? Object.values(value) : [value];
    fields[plainName(name)] = values.map((one) => String(one ?? ''));
  }
  return fields;
}

export interface RequestInit {
  method: string;
  /** The path below the panel's mount point, percent-encoded as it was sent. */
  path: string;
  /** The URL prefix the panel is mounted at, such as /admin. */
  base?: string;
  query?: string;
  /** Header names are lowercase. */
  headers?: Record<string, string>;
  /** The raw body, or the form when the framework parsed it already. */
  body?: Buffer | string | object;
  ip?: string;
  secure?: boolean;
  maxBody?: number;
}

export class PanelRequest {
  method: string;
  readonly path: string;
  readonly base: string;
  readonly query: Fields;
  readonly form: Fields;
  readonly files: Record<string, Upload[]> = Object.create(null);
  readonly headers: Record<string, string>;
  readonly ip: string;
  readonly secure: boolean;

  constructor(init: RequestInit) {
    this.method = init.method.toUpperCase();
    this.path = '/' + init.path.replace(/^\/+|\/+$/g, '');
    this.base = (init.base ?? '').replace(/\/+$/, '');
    this.headers = init.headers ?? {};
    this.query = parsePairs(init.query ?? '');
    this.ip = init.ip ?? '';
    this.secure = init.secure ?? false;
    this.form = this.read(init.body, init.maxBody ?? MAX_BODY);
  }

  private read(body: RequestInit['body'], maxBody: number): Fields {
    if (body === undefined || body === null) {
      return {};
    }
    if (typeof body !== 'string' && !Buffer.isBuffer(body)) {
      return fieldsOf(body);
    }
    if (body.length > maxBody) {
      throw new TooLarge();
    }
    const kind = this.headers['content-type'] ?? '';
    if (/^application\/x-www-form-urlencoded/i.test(kind)) {
      return parsePairs(body.toString());
    }
    const fields: Fields = Object.create(null);
    if (/^multipart\/form-data/i.test(kind)) {
      const sent = parseMultipart(Buffer.from(body), kind, MAX_FIELDS);
      if (!sent) {
        throw new TooLarge();
      }
      sent.fields.forEach(([name, value]) => (fields[plainName(name)] ??= []).push(value));
      sent.files.forEach(([name, file]) => (this.files[plainName(name)] ??= []).push(file));
    }
    return fields;
  }

  cookie(name: string): string {
    for (const part of (this.headers['cookie'] ?? '').split(';')) {
      const at = part.indexOf('=');
      if (part.slice(0, at).trim() === name) {
        return part.slice(at + 1).trim();
      }
    }
    return '';
  }

  /** The last query value with this name. */
  arg(name: string, fallback = ''): string {
    return this.query[name]?.at(-1) ?? fallback;
  }

  /** The last form value with this name. */
  value(name: string, fallback = ''): string {
    return this.form[name]?.at(-1) ?? fallback;
  }

  /** The URL of a page of the panel. */
  url(path = '/'): string {
    return path === '/' ? this.base || '/' : this.base + path;
  }
}

/** Ends the request with this page. */
export class Stop extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    readonly text: string,
  ) {
    super(title);
  }
}

export class PanelResponse {
  constructor(
    readonly body: Buffer,
    readonly status = 200,
    readonly headers: [string, string][] = [],
  ) {}

  static html(text: string, status = 200): PanelResponse {
    return new PanelResponse(Buffer.from(text), status, [['Content-Type', 'text/html; charset=utf-8']]);
  }

  static text(text: string, status: number): PanelResponse {
    return new PanelResponse(Buffer.from(text), status, [['Content-Type', 'text/plain; charset=utf-8']]);
  }

  static json(value: object, status = 200): PanelResponse {
    return new PanelResponse(Buffer.from(JSON.stringify(value)), status, [['Content-Type', 'application/json']]);
  }

  static redirect(url: string): PanelResponse {
    return new PanelResponse(Buffer.alloc(0), 303, [['Location', url]]);
  }
}
