/**
 * QR codes of ISO/IEC 18004 in byte mode, with error correction level M. A port of the PHP edition's encoder, so that
 * no other package is needed and no outside service sees the secret in the code.
 */
import { html } from './markup';

/** The error correction codewords per block and the number of blocks of level M, by version. */
const ECC = [
  0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const BLOCKS = [
  0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];
/** A mask inverts the modules for which it gives 0. */
const MASKS: ((x: number, y: number) => number)[] = [
  (x, y) => (x + y) % 2,
  (_x, y) => y % 2,
  (x) => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => ((x * y) % 2) + ((x * y) % 3),
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2,
];

const range = (count: number): number[] => Array.from({ length: count }, (_, i) => i);
const bitsOf = (value: number, size: number): string => value.toString(2).padStart(size, '0');

/** The code as an image of about 200 pixels, with a margin of 4 modules. Each module is a whole number of pixels. */
export function svg(text: string): unknown {
  const rows = matrix(text);
  const box = rows.length + 8;
  const pixels = box * Math.max(2, Math.floor(200 / box));
  const path = rows.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4},${y + 4}h1v1h-1z` : ''))).join('');
  return html(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}" width="${pixels}" height="${pixels}" ` +
      'shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="100%" height="100%" fill="#ffffff"/>' +
      `<path d="${path}" fill="#000000"/></svg>`,
  );
}

/** The dark modules, by row and column. */
export function matrix(text: string): boolean[][] {
  const data = Buffer.from(text);
  for (let version = 1; version <= 40; version++) {
    if (4 + lengthBits(version) + 8 * data.length <= 8 * capacityOf(version)) {
      return new Code(version, data).dark;
    }
  }
  throw new Error('The text is too long for a QR code.');
}

const lengthBits = (version: number): number => (version < 10 ? 8 : 16);

/** How many modules hold data or error correction. */
function modulesOf(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const alignments = Math.floor(version / 7) + 2;
    modules -= (25 * alignments - 10) * alignments - 55;
  }
  return version >= 7 ? modules - 36 : modules;
}

const capacityOf = (version: number): number => Math.floor(modulesOf(version) / 8) - ECC[version]! * BLOCKS[version]!;

/** In the field GF(2^8) with the polynomial 0x11d. */
function multiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >> 7) * 0x11d);
    z ^= ((y >> i) & 1) * x;
  }
  return z;
}

function divisorOf(degree: number): number[] {
  const result = [...range(degree - 1).map(() => 0), 1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = multiply(result[j]!, root) ^ (result[j + 1] ?? 0);
    }
    root = multiply(root, 2);
  }
  return result;
}

function remainderOf(data: number[], divisor: number[]): number[] {
  let result = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ result[0]!;
    result = divisor.map((one, i) => (result[i + 1] ?? 0) ^ multiply(one, factor));
  }
  return result;
}

class Code {
  readonly size: number;
  readonly dark: boolean[][];
  /** A fixed module belongs to a pattern, so it holds no data and no mask changes it. */
  private readonly fixed: boolean[][];

  constructor(
    private readonly version: number,
    data: Buffer,
  ) {
    this.size = 4 * version + 17;
    const empty = (): boolean[][] => range(this.size).map(() => range(this.size).map(() => false));
    this.dark = empty();
    this.fixed = empty();
    this.patterns();
    this.fill(this.corrected(this.encode(data)));
    const penalties = range(8).map((mask) => {
      this.mask(mask);
      this.format(mask);
      const penalty = this.penalty();
      this.mask(mask);
      return penalty;
    });
    const best = penalties.indexOf(Math.min(...penalties));
    this.mask(best);
    this.format(best);
  }

  private encode(data: Buffer): number[] {
    const capacity = capacityOf(this.version);
    let bits = '0100' + bitsOf(data.length, lengthBits(this.version)) + [...data].map((byte) => bitsOf(byte, 8)).join('');
    bits += '0'.repeat(Math.min(4, 8 * capacity - bits.length));
    bits += '0'.repeat((8 - (bits.length % 8)) % 8);
    const words = range(bits.length / 8).map((i) => parseInt(bits.slice(8 * i, 8 * i + 8), 2));
    return [...words, ...range(capacity - words.length).map((i) => (i % 2 === 0 ? 0xec : 0x11))];
  }

  /** The data in blocks, each with its error correction, and the codewords of the blocks in turns. */
  private corrected(data: number[]): number[] {
    const [blocks, perBlock] = [BLOCKS[this.version]!, ECC[this.version]!];
    const total = Math.floor(modulesOf(this.version) / 8);
    const short = blocks - (total % blocks);
    const size = Math.floor(total / blocks) - perBlock;
    const divisor = divisorOf(perBlock);
    let start = 0;
    const parts = range(blocks).map((i) => data.slice(start, (start += size + Number(i >= short))));
    const corrections = parts.map((part) => remainderOf(part, divisor));
    return [
      ...range(size + 1).flatMap((i) => parts.filter((part) => i < part.length).map((part) => part[i]!)),
      ...range(perBlock).flatMap((i) => corrections.map((one) => one[i]!)),
    ];
  }

  private fix(x: number, y: number, dark: boolean): void {
    this.dark[y]![x] = dark;
    this.fixed[y]![x] = true;
  }

  private patterns(): void {
    const { size } = this;
    for (let i = 0; i < size; i++) {
      this.fix(6, i, i % 2 === 0);
      this.fix(i, 6, i % 2 === 0);
    }
    for (const [left, top] of [[3, 3], [size - 4, 3], [3, size - 4]] as [number, number][]) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const [x, y] = [left + dx, top + dy];
          if (x >= 0 && x < size && y >= 0 && y < size) {
            this.fix(x, y, ![2, 4].includes(Math.max(Math.abs(dx), Math.abs(dy))));
          }
        }
      }
    }
    const places = this.alignments();
    const last = places.length - 1;
    for (const [i, x] of places.entries()) {
      for (const [j, y] of places.entries()) {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) {
          continue; // The corners have the large patterns.
        }
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            this.fix(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
    }
    this.format(0);
    this.versionBits();
  }

  private alignments(): number[] {
    if (this.version === 1) {
      return [];
    }
    const count = Math.floor(this.version / 7) + 2;
    const step = Math.floor((this.version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
    return [6, ...range(count - 1).reverse().map((i) => this.size - 7 - i * step)];
  }

  private format(mask: number): void {
    let rest = mask;
    for (let i = 0; i < 10; i++) {
      rest = (rest << 1) ^ ((rest >> 9) * 0x537);
    }
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const first = [...range(6).map((i) => [8, i]), [8, 7], [8, 8], [7, 8], ...range(6).map((i) => [5 - i, 8])];
    const second = [...range(8).map((i) => [this.size - 1 - i, 8]), ...range(7).map((i) => [8, this.size - 7 + i])];
    for (const places of [first, second]) {
      places.forEach(([x, y], i) => this.fix(x!, y!, ((bits >> i) & 1) === 1));
    }
    this.fix(8, this.size - 8, true);
  }

  private versionBits(): void {
    if (this.version < 7) {
      return;
    }
    let rest = this.version;
    for (let i = 0; i < 12; i++) {
      rest = (rest << 1) ^ ((rest >> 11) * 0x1f25);
    }
    const bits = (this.version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const [a, b] = [this.size - 11 + (i % 3), Math.floor(i / 3)];
      this.fix(a, b, ((bits >> i) & 1) === 1);
      this.fix(b, a, ((bits >> i) & 1) === 1);
    }
  }

  /** Fills the free modules in columns of two, from the right, going up and down in turns. */
  private fill(words: number[]): void {
    const bits = words.map((word) => bitsOf(word, 8)).join('');
    let next = 0;
    for (let right = this.size - 1; right >= 1; right -= right === 8 ? 3 : 2) {
      for (let step = 0; step < this.size; step++) {
        const y = (right + 1) & 2 ? step : this.size - 1 - step;
        for (const x of [right, right - 1]) {
          if (!this.fixed[y]![x]) {
            this.dark[y]![x] = bits[next++] === '1';
          }
        }
      }
    }
  }

  /** Applying a mask again undoes it. */
  private mask(mask: number): void {
    for (const [y, row] of this.dark.entries()) {
      for (const x of row.keys()) {
        if (!this.fixed[y]![x] && MASKS[mask]!(x, y) === 0) {
          row[x] = !row[x];
        }
      }
    }
  }

  /** How hard the code is to read, by the four rules of the standard. */
  private penalty(): number {
    const rows = this.dark.map((row) => row.map(Number).join(''));
    const columns = range(this.size).map((x) => rows.map((row) => row[x]).join(''));
    let penalty = 0;
    for (const line of [...rows, ...columns]) {
      (line.match(/0{5,}|1{5,}/g) ?? []).forEach((run) => (penalty += run.length - 2));
      penalty += 40 * (line.match(/(?=10111010000|00001011101)/g) ?? []).length;
    }
    for (let y = 1; y < this.size; y++) {
      for (let x = 0; x < this.size - 1; x++) {
        const [above, below] = [rows[y - 1]!.slice(x, x + 2), rows[y]!.slice(x, x + 2)];
        penalty += above === below && above[0] === above[1] ? 3 : 0;
      }
    }
    const total = this.size ** 2;
    const uneven = Math.abs(20 * rows.join('').replaceAll('0', '').length - 10 * total);
    return penalty + (Math.ceil(uneven / total) - 1) * 10;
  }
}
