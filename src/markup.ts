import * as nunjucks from 'nunjucks';

/** Marks text from `display` as HTML, so that it isn't escaped. Escape what users wrote yourself. */
export function html(text: string): unknown {
  return new nunjucks.runtime.SafeString(text);
}

/** The value when it is HTML already, or null. */
export function htmlOf(value: unknown): string | null {
  return value instanceof (nunjucks.runtime.SafeString as unknown as new () => object) ? String(value) : null;
}

/** HTML without its tags. */
export function plainText(content: string): string {
  const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', amp: '&' };
  return content
    .replace(/<!--.*?-->/gs, '')
    .replace(/<\/(div|p|li)>|<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(lt|gt|quot|apos|nbsp|amp));/gi, (whole, number?: string, hex?: string, name?: string) => {
      const code = number ? Number(number) : parseInt(hex ?? '0', 16);
      return name ? (named[name.toLowerCase()] as string) : code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export function escape(text: unknown): string {
  return String(text ?? '').replace(/[&<>"'`]/g, (mark) => `&#${mark.charCodeAt(0)};`);
}
