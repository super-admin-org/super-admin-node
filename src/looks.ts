/** The templates an admin can choose for the whole panel: views, stylesheets and scripts over the panel's own. */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as nunjucks from 'nunjucks';

import { headline } from './source';

export const BASE = 'tailwind-light';
export const RESOURCES = join(__dirname, '../resources');
const SWATCHES = { sidebar: '#1f2937', header: '#ffffff', background: '#f3f4f6', primary: '#3b82f6' };

interface About {
  label?: string;
  description?: string;
  framework?: string;
  extends?: string;
  swatches?: Record<string, string>;
  css?: string[];
  js?: string[];
}

const TAILWIND: About = {
  label: 'Tailwind Light',
  framework: 'tailwind',
  description: 'Frosted-glass cards and a dark sidebar, built with Tailwind CSS.',
  swatches: { sidebar: '#0f172a', header: '#ffffff', background: '#eef2ff', primary: '#3b82f6' },
};

const elsewhere = (address: string): boolean => /^https?:\/\//.test(address);

/**
 * One template. Its folder has a `template.json` and any of: views with the names of the panel's own, such as
 * `login.html`, which replace them, and a folder `assets` with the files that template.json lists under css and js.
 */
export class Look {
  readonly label: string;
  readonly description: string;
  readonly framework: string;
  readonly swatches: Record<string, string>;
  /** The template after the ones it extends, without the panel's own. */
  readonly line: Look[];
  readonly css: string[];
  readonly js: string[];
  readonly views: nunjucks.Environment;

  constructor(
    readonly name: string,
    private readonly folder: string | null,
    others: Map<string, Look>,
  ) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
      this.wrong('the name has lowercase letters, digits and dashes, such as dark-blue');
    }
    if (others.has(name)) {
      this.wrong('there is one with this name already');
    }
    const about = folder ? this.read(folder) : TAILWIND;
    this.label = about.label || headline(name);
    this.description = about.description ?? '';
    this.framework = about.framework ?? '';
    this.swatches = { ...SWATCHES, ...about.swatches };
    for (const [part, color] of Object.entries(this.swatches)) {
      if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(color))) {
        this.wrong(`the swatch ${part} is a color such as #3b82f6, not ${JSON.stringify(color)}`);
      }
    }

    const parent = about.extends ? others.get(about.extends) : undefined;
    if (about.extends && !parent) {
      this.wrong(`it extends "${about.extends}", which was not added before it`);
    }
    this.line = folder ? [...(parent?.line ?? []), this] : [];
    this.css = this.links(about.css ?? []);
    this.js = this.links(about.js ?? []);
    const folders = this.line.map((one) => one.folder as string).reverse();
    this.views = new nunjucks.Environment(new nunjucks.FileSystemLoader([...folders, join(RESOURCES, 'templates')]), {
      autoescape: true,
      trimBlocks: true,
      lstripBlocks: true,
    });
  }

  private wrong(text: string): never {
    throw new Error(`Super Admin: the template "${this.name}": ${text}.`);
  }

  private read(folder: string): About {
    try {
      return JSON.parse(readFileSync(join(folder, 'template.json'), 'utf8')) as About;
    } catch (error) {
      return this.wrong(`its template.json can't be read: ${(error as Error).message}`);
    }
  }

  private links(files: string[]): string[] {
    return files.map((file) => {
      if (elsewhere(file)) {
        return file;
      }
      const data = this.asset(file);
      if (!data) {
        return this.wrong(`template.json lists "${file}", which isn't in its folder assets`);
      }
      return `/${this.name}/${file}?v=${createHash('sha256').update(data).digest('hex').slice(0, 10)}`;
    });
  }

  /** A file of the folder `assets`, or null. */
  asset(path: string): Buffer | null {
    if (!this.folder || !path.split('/').every((part) => /^\w[\w.-]*$/.test(part))) {
      return null;
    }
    const file = join(this.folder, 'assets', path);
    return statSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file) : null;
  }

  /** The addresses of the `css` or `js` files, those of the templates it extends first. */
  urls(kind: 'css' | 'js', assets: string): string[] {
    return this.line.flatMap((one) => one[kind]).map((url) => (elsewhere(url) ? url : assets + url));
  }
}
