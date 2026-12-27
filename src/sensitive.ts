/** Keeps passwords and other secrets out of the operation log and the change history. */
import { isSecret } from './source';
import type { Row } from './source';

export const MASK = '*****-filtered-out-*****';

export class Mask {
  private readonly more: string[];

  /** `more` are words that make a field secret, besides the usual ones. */
  constructor(more: string[] = []) {
    this.more = more.map((word) => word.toLowerCase());
  }

  secret(name: string): boolean {
    return isSecret(name) || this.more.some((word) => name.toLowerCase().includes(word));
  }

  /** The value without secrets, also inside of lists, objects and JSON text. */
  clean(name: string, value: unknown): unknown {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
      return value;
    }
    if (this.secret(name)) {
      return MASK;
    }
    if (Array.isArray(value)) {
      return value.map((one) => this.clean('', one));
    }
    if (typeof value === 'object') {
      const row = value as Row;
      return Object.fromEntries(
        Object.entries(row).map(([key, one]) => [key, key === 'value' && one && this.namesSecret(row) ? MASK : this.clean(key, one)]),
      );
    }
    if (typeof value === 'string' && /^\s*[{[]/.test(value)) {
      let found: unknown;
      try {
        found = JSON.parse(value);
      } catch {
        return value;
      }
      const cleaned = JSON.stringify(this.clean('', found));
      return cleaned === JSON.stringify(found) ? value : cleaned;
    }
    return value;
  }

  /** Whether the row's `value` is a secret, as in a table of settings with a row for `api_token`. */
  namesSecret(row: Row): boolean {
    return ['name', 'key', 'slug'].some((key) => typeof row[key] === 'string' && this.secret(row[key] as string));
  }
}

/** Whether a value is, or holds, a secret that was left out. */
export const isMasked = (value: unknown): boolean => (JSON.stringify(value) ?? '').includes(MASK);

const KEY = '[\\w-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)[\\w-]*';
const VALUE = '(?:"[^"\\n]*"|\'[^\'\\n]*\'|[^\\s,;&"\'}\\])]+)';
const SECRETS = [
  new RegExp(`(["']${KEY}["']\\s*:\\s*)${VALUE}`, 'gi'),
  new RegExp(`(\\b${KEY}\\s*=\\s*)${VALUE}`, 'gi'),
  /(\bauthorization["']?\s*[:=]\s*["']?(?:bearer |basic )?)[^\s"',;]+/gi,
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/@]+(?=@)/gi,
];

/** Masks the secrets that a text such as a log entry or a statement gives away. */
export const hiddenIn = (text: string): string => SECRETS.reduce((shown, pattern) => shown.replace(pattern, `$1${MASK}`), text);
