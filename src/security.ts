/**
 * Password hashes, the signed session cookie, and the limit on failed logins.
 * The formats are the same in the Python edition, so both can share one database.
 */
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'super_admin_session';
export const SESSION_SECONDS = 2 * 60 * 60;
export const REMEMBER_SECONDS = 30 * 24 * 60 * 60;

/** What a new hash costs. A stored hash names its own cost, so a change here keeps old passwords working. */
export const COST = { n: 2 ** 14, r: 8, p: 5 };

function derive(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: n, r, p }, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

export function same(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const { n, r, p } = COST;
  const key = await derive(password, salt, n, r, p);
  return `scrypt$${n}$${r}$${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [name, n, r, p, salt, key, ...rest] = stored.split('$');
  if (name !== 'scrypt' || !salt || !key || rest.length > 0) {
    return false;
  }
  try {
    const found = await derive(password, Buffer.from(salt, 'base64url'), Number(n), Number(r), Number(p));
    return same(found.toString('base64url'), key);
  } catch {
    return false; // The numbers aren't ones scrypt accepts.
  }
}

let dummy: Promise<string> | undefined;

/** Checked when the username is unknown, so that the answer takes as long as for a wrong password. */
export function dummyHash(): Promise<string> {
  return (dummy ??= hashPassword(randomBytes(16).toString('hex')));
}

/** What the signed cookie holds. It is signed, not encrypted: keep secrets out of it. */
export interface Session {
  user: string;
  /** Derived from the password hash and the two-factor secret, so that a new one ends the other sessions. */
  mark: string;
  csrf: string;
  issued: number;
  remember: boolean;
  /** The account whose password was right and that still has to give a code. Not signed in. */
  pending: string;
  /** When the pending login ends. */
  until: number;
  notice: string;
  problem: string;
}

export function newSession(values: Partial<Session> = {}): Session {
  const csrf = randomBytes(24).toString('base64url');
  return { user: '', mark: '', csrf, issued: 0, remember: false, pending: '', until: 0, notice: '', problem: '', ...values };
}

export const seconds = (): number => Math.floor(Date.now() / 1000);

export class Signer {
  private readonly key: Buffer;
  private readonly vault: Buffer;
  private readonly seal: Buffer;
  private readonly codes: Buffer;

  constructor(secret: string) {
    if (typeof secret !== 'string' || secret.length < 32) {
      throw new Error('Super Admin: the secret must have at least 32 characters.');
    }
    const keyFor = (name: string): Buffer => createHash('sha256').update(name + secret).digest();
    this.key = keyFor('super-admin.session');
    this.vault = keyFor('super-admin.vault');
    this.seal = keyFor('super-admin.seal');
    this.codes = keyFor('super-admin.codes');
  }

  /** For what the database keeps but nobody may read there. The nonce is random, so equal texts look different. */
  encrypt(text: string): string {
    const nonce = randomBytes(16);
    const body = Buffer.concat([nonce, this.mix(nonce, Buffer.from(text))]);
    return `v1.${body.toString('base64url')}.${this.tag(body)}`;
  }

  /** The text, or nothing when it was changed or encrypted with another secret. */
  decrypt(sealed: string): string {
    const [version, body = '', tag = ''] = sealed.split('.');
    const data = Buffer.from(body, 'base64url');
    return version === 'v1' && same(this.tag(data), tag) ? this.mix(data.subarray(0, 16), data.subarray(16)).toString() : '';
  }

  private tag(body: Buffer): string {
    return createHmac('sha256', this.seal).update(body).digest('base64url');
  }

  /** HMAC-SHA256 as a stream cipher in counter mode, as in the Python edition, whose standard library has no AES. */
  private mix(nonce: Buffer, data: Buffer): Buffer {
    const blocks: Buffer[] = [];
    for (let n = 0; n * 32 < data.length; n++) {
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(n);
      blocks.push(createHmac('sha256', this.vault).update(nonce).update(counter).digest());
    }
    const stream = Buffer.concat(blocks);
    return Buffer.from(data.map((byte, i) => byte ^ (stream[i] as number)));
  }

  /** What is stored of a recovery code. The code is random, so it needs no slow hash. */
  digest(code: string): string {
    return createHmac('sha256', this.codes).update(code).digest('hex');
  }

  private sign(text: string): string {
    return createHmac('sha256', this.key).update(text).digest('base64url');
  }

  /** `twoFactor` is the encrypted secret once two-factor login is on, so that turning it on or off ends other sessions. */
  mark(passwordHash: string, twoFactor = ''): string {
    return this.sign('mark:' + passwordHash + (twoFactor && '|' + twoFactor)).slice(0, 22);
  }

  dump(session: Session): string {
    session.issued = seconds();
    const data = Object.fromEntries(Object.entries(session).filter(([, value]) => value));
    const body = Buffer.from(JSON.stringify(data)).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  /** The session, or null when the cookie is missing, changed or too old. */
  load(cookie: string): Session | null {
    const at = cookie.indexOf('.');
    const body = cookie.slice(0, at);
    if (at < 1 || !same(cookie.slice(at + 1), this.sign(body))) {
      return null;
    }
    const session = newSession(JSON.parse(Buffer.from(body, 'base64url').toString()) as Partial<Session>);
    const lifetime = session.remember ? REMEMBER_SECONDS : SESSION_SECONDS;
    return seconds() - session.issued < lifetime ? session : null;
  }
}

/** Counts failed attempts, in the memory of this process. */
export class Throttle {
  private fails = new Map<string, number[]>();

  constructor(
    private readonly limit = 5,
    private readonly milliseconds = 60_000,
  ) {}

  private recent(key: string): number[] {
    return (this.fails.get(key) ?? []).filter((time) => Date.now() - time < this.milliseconds);
  }

  blocked(key: string): boolean {
    return this.recent(key).length >= this.limit;
  }

  /** The seconds until another attempt is allowed. */
  wait(key: string): number {
    const recent = this.recent(key).slice(-this.limit);
    return recent.length === this.limit ? Math.max(0, Math.ceil(((recent[0] as number) + this.milliseconds - Date.now()) / 1000)) : 0;
  }

  fail(key: string): void {
    if (this.fails.size > 10_000) {
      for (const old of [...this.fails.keys()].filter((one) => this.recent(one).length === 0)) {
        this.fails.delete(old);
      }
    }
    this.fails.set(key, [...this.recent(key), Date.now()]);
  }

  clear(key: string): void {
    this.fails.delete(key);
  }
}
