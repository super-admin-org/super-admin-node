/** The codes of two-factor login: those of RFC 6238 that authenticator apps show, and the recovery codes. */
import { createHmac, randomBytes } from 'node:crypto';

import { same, seconds } from './security';

const PERIOD = 30;
/** How many codes before and after the current one are accepted, for a phone whose clock is off. */
const WINDOW = 1;
const RECOVERY_CODES = 8;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Base32 of whole groups of 5 bytes, which need no padding. */
function encode(data: Buffer): string {
  const bits = [...data].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  return (bits.match(/.{5}/g) ?? []).map((five) => LETTERS[parseInt(five, 2)]).join('');
}

function decode(text: string): Buffer {
  const bits = [...text].map((letter) => LETTERS.indexOf(letter).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
}

/** A random secret of 160 bits, as RFC 4226 recommends. */
export const newSecret = (): string => encode(randomBytes(20));

export const currentStep = (): number => Math.floor(seconds() / PERIOD);

/** The 6-digit code of a time step. */
export function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', decode(secret)).update(counter).digest();
  const start = (digest.at(-1) as number) & 15;
  return String((digest.readUInt32BE(start) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The time step of a code that is accepted now, or null. */
export function match(secret: string, code: string): number | null {
  const sent = code.replace(/\s+/g, '');
  const now = currentStep();
  for (let step = now - WINDOW; step <= now + WINDOW; step++) {
    if (same(codeAt(secret, step), sent)) {
      return step;
    }
  }
  return null;
}

/** What an authenticator app reads from the QR code. Apps show a plus sign as it is, so a space is %20. */
export function setupLink(issuer: string, account: string, secret: string): string {
  const quote = (text: string): string =>
    encodeURIComponent(text).replace(/[!'()*]/g, (mark) => '%' + mark.charCodeAt(0).toString(16).toUpperCase());
  return `otpauth://totp/${quote(issuer)}:${quote(account)}?secret=${secret}&issuer=${quote(issuer)}&algorithm=SHA1&digits=6&period=${PERIOD}`;
}

/** Codes such as k7q2x-m4dzp, of 50 random bits each. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () => {
    const text = encode(randomBytes(10)).toLowerCase();
    return `${text.slice(0, 5)}-${text.slice(5, 10)}`;
  });
}
