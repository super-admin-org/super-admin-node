/** Rows that stand below each other, such as the categories of a shop or the panel's menu. */
import { Invalid } from './source';
import type { Choice, Id, Row } from './source';

/** The most rows a tree page shows. */
export const MAX_TREE = 5000;
const MAX_DEPTH = 50;
const CHANGED = "The rows have changed since you opened this page, so the order wasn't saved. Try again.";

/** Shows the rows of a resource as a tree in place of its list. The resource needs `order` too. */
export interface TreeOptions {
  /** The column with the ID of the row above: a nullable one, or a whole number that is 0 at the top. Default: parent_id. */
  parent?: string;
  /** The column that names a row. Default: title or name. */
  title?: string;
  /** Gets the row and returns what the tree shows for it. Text is escaped; return `html(...)` for HTML. */
  branch?: (row: Row) => unknown;
  /** The most levels. 1 keeps every row at the top. Default: 50. */
  maxDepth?: number;
  /** A boolean field of the form, which gets a switch in each row. */
  switch?: string;
  /** Shows the form for a new row beside the tree. */
  form?: boolean;
}

export interface Node {
  row: Row;
  children: Node[];
}

export class Tree {
  readonly parent: string;
  readonly levels: number;
  readonly switch: string;
  readonly form: boolean;

  constructor(
    readonly options: TreeOptions,
    readonly title: string,
    private readonly pk: string,
  ) {
    this.parent = options.parent ?? 'parent_id';
    this.levels = options.maxDepth || MAX_DEPTH;
    this.switch = options.switch ?? '';
    this.form = options.form ?? false;
  }

  /** The ID of the row above, as text, or nothing at the top. */
  above(row: Row): string {
    return String(row[this.parent] || '');
  }

  key(row: Row): string {
    return String(row[this.pk]);
  }

  /** The rows as nodes. One whose parent is missing stands at the top, and so does one of a circle of rows. */
  nest(rows: Row[]): Node[] {
    const known = new Set(rows.map((row) => this.key(row)));
    const below = new Map<string, Row[]>();
    for (const row of rows) {
      const above = known.has(this.above(row)) ? this.above(row) : '';
      below.set(above, [...(below.get(above) ?? []), row]);
    }
    const seen = new Set<string>();
    const build = (list: Row[]): Node[] => {
      const nodes: Node[] = [];
      for (const row of list) {
        const key = this.key(row);
        if (!seen.has(key)) {
          seen.add(key);
          nodes.push({ row, children: build(below.get(key) ?? []) });
        }
      }
      return nodes;
    };
    const top = build(below.get('') ?? []);
    return [...top, ...build(rows)];
  }

  /** The rows in the order the page sent, each with the row above it. Every row must have one place. */
  arrange(rows: Row[], sent: string): [row: Row, above: Row | null][] {
    const refuse = (message = "The order isn't valid."): never => {
      throw new Invalid(message);
    };
    let places: unknown;
    try {
      places = JSON.parse(sent);
    } catch {
      refuse();
    }
    const left = new Map(rows.map((row) => [this.key(row), row]));
    const result: [Row, Row | null][] = [];
    const place = (list: unknown, above: Row | null, depth: number): void => {
      if (!Array.isArray(list)) {
        return refuse();
      }
      if (list.length > 0 && depth > this.levels) {
        refuse(`The tree can be at most ${this.levels} levels deep.`);
      }
      for (const one of list as ({ id?: unknown; children?: unknown } | null)[]) {
        const key = String(one?.id);
        const row = left.get(key) ?? refuse(CHANGED);
        left.delete(key);
        result.push([row, above]);
        place(one?.children ?? [], row, depth + 1);
      }
    };
    place(places, null, 1);
    return left.size > 0 ? refuse(CHANGED) : result;
  }

  /** The rows that `row` can stand below: not itself, nor one below it, nor one so deep that the tree gets too deep. */
  parents(rows: Row[], row: Row | null): Choice[] {
    const nodes = this.nest(rows);
    const own = row ? this.key(row) : null;
    const node = walk(nodes).find((one) => this.key(one.row) === own);
    const height = node ? depth(node) : 1;
    const found: Choice[] = [];
    const add = (list: Node[], level: number): void => {
      for (const { row: one, children } of list) {
        if (this.key(one) !== own && level + height <= this.levels) {
          found.push([one[this.pk] as Id, '— '.repeat(level - 1) + String(one[this.title])]);
          add(children, level + 1);
        }
      }
    };
    add(nodes, 1);
    return found;
  }
}

/** The nodes and all below them, the deepest first. */
export function walk(nodes: Node[]): Node[] {
  return nodes.flatMap((node) => [...walk(node.children), node]);
}

function depth(node: Node): number {
  return 1 + Math.max(0, ...node.children.map(depth));
}
