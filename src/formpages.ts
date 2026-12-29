/** Pages with a form that isn't a resource's: one form, or a form in steps. */
import { Visit } from './admin';
import type { Admin, Context } from './admin';
import { Form, keysOf } from './forms';
import type { FormItem, Input } from './forms';
import { PanelResponse } from './http';
import type { Fields } from './http';
import type { Redirect } from './lists';
import { Invalid } from './source';
import type { Row } from './source';
import { missing } from './tools';

/** Gets who sent the form and its values. Returns the message the admin sees, or a Redirect. Throws Invalid to refuse. */
export type Handle = (visit: Visit, values: Row) => string | Redirect | void | Promise<string | Redirect | void>;

/** A page of the panel that the application added. */
export interface OwnPage {
  slug: string;
  title: string;
  icon: string;
  /** Its password inputs, which the operation log leaves out. */
  secrets?: string[];
  /** Its form, when it has one. */
  form?: Form;
  open(admin: Admin, ctx: Context): Promise<PanelResponse>;
}

export interface FormPageOptions {
  icon?: string;
  /** Returns what the form starts with. */
  fill?: (visit: Visit) => Row | Promise<Row>;
  description?: string;
  /** The text of the button. */
  submit?: string;
  /** A question to answer first. */
  confirm?: string;
}

/** One step of `admin.steps`: `{ key: 'address', title: 'Address', items: ['city', 'street'] }`. */
export interface Step {
  key: string;
  title: string;
  /** Inputs, and any layout without hasMany and files. */
  items: FormItem[];
  description?: string;
}

export interface StepsOptions {
  icon?: string;
  description?: string;
  /** The text of the last button. */
  submit?: string;
}

/** How many seconds a form in steps can stay open. */
export const STEPS = { lasts: 24 * 3600 };

/** The inputs of a layout, for the fields that they stand for. */
function inputsOf(items: FormItem[], page: string): Input[] {
  return items.flatMap((item): Input[] => {
    if (typeof item === 'string') {
      return [{ name: item }];
    }
    if (!('node' in item)) {
      return item.end ? [item, { ...item, name: item.end, end: undefined, label: undefined }] : [item];
    }
    if (item.node === 'hasMany') {
      throw new Error(`Super Admin: ${page} has no row, so its form can't have hasMany. Use rows.`);
    }
    if (item.node === 'embeds' || item.node === 'rows') {
      return [{ name: item.name, kind: 'list' }];
    }
    return 'items' in item ? inputsOf(item.items ?? [], page) : [];
  });
}

const formOf = (items: FormItem[], page: string): Form => new Form(keysOf(inputsOf(items, page)), items, page);
const secretsOf = (form: Form): string[] => form.inputs.filter((input) => form.kind(input) === 'password').map(({ name }) => name);

async function finish(admin: Admin, ctx: Context, visit: Visit, slug: string, handle: Handle, values: Row): Promise<PanelResponse> {
  const result = await admin.backend.transaction(async () => handle(visit, values));
  const go = typeof result === 'object' ? result : { url: '', message: result ?? '' };
  ctx.session.notice = go.message || 'Saved.';
  ctx.dirty = true;
  return PanelResponse.redirect(go.url || ctx.request.url('/' + slug));
}

async function renderForm(
  admin: Admin, ctx: Context, page: { slug: string; title: string }, form: Form, row: Row | null, raw: Fields | null,
  errors: Record<string, string>, more: Row,
): Promise<PanelResponse> {
  return admin.render(ctx, 'form-page.html', {
    title: page.title, action: ctx.request.url('/' + page.slug), description: '', submit: '', confirm: '',
    nodes: await form.view(row, raw, errors, admin.fileUrl(ctx)), uploads: form.uploads.length > 0, folded: form.folded,
    error: Object.entries(errors).filter(([name]) => !form.shows(name)).map(([, text]) => text).join(' '),
    icons: form.inputs.some((input) => form.kind(input) === 'icon'), steps: [], state: '', back: '', ...more,
  }, Object.keys(errors).length > 0 ? 422 : 200, page.slug);
}

/** The messages for the fields. Another error than a refusal goes on. */
function refusal(error: unknown): Record<string, string> {
  if (error instanceof Invalid) {
    return error.errors;
  }
  throw error;
}

export class FormPage implements OwnPage {
  readonly icon: string;
  readonly form: Form;
  readonly secrets: string[];

  constructor(
    readonly slug: string,
    readonly title: string,
    items: FormItem[],
    private readonly handle: Handle,
    private readonly options: FormPageOptions,
  ) {
    this.icon = options.icon ?? 'icon-edit';
    this.form = formOf(items, slug);
    this.secrets = secretsOf(this.form);
  }

  async open(admin: Admin, ctx: Context): Promise<PanelResponse> {
    const { request, user } = ctx;
    if (!user || !['GET', 'POST'].includes(request.method)) {
      throw missing();
    }
    const visit = new Visit(ctx, user, admin);
    const row = (await this.options.fill?.(visit)) ?? null;
    const sent = request.method === 'POST' ? request.form : null;
    let errors: Record<string, string> = {};
    if (sent) {
      try {
        return await finish(admin, ctx, visit, this.slug, this.handle, await this.form.read(sent, request.files, row));
      } catch (error) {
        errors = refusal(error);
      }
    }
    const { description = '', submit = 'Save', confirm = '' } = this.options;
    return renderForm(admin, ctx, this, this.form, row, sent, errors, { description, submit, confirm });
  }
}

type Sent = Record<string, Fields>;

export class StepsPage implements OwnPage {
  readonly icon: string;
  readonly secrets: string[];
  private readonly steps: (Step & { form: Form })[];

  constructor(
    readonly slug: string,
    readonly title: string,
    steps: Step[],
    private readonly done: Handle,
    private readonly options: StepsOptions,
  ) {
    this.icon = options.icon ?? 'icon-list-ol';
    if (steps.length === 0 || new Set(steps.map(({ key }) => key)).size < steps.length) {
      throw new Error(`Super Admin: ${slug} needs steps, each with a key of its own.`);
    }
    this.steps = steps.map((step) => {
      if (!/^[A-Za-z0-9_-]+$/.test(step.key)) {
        throw new Error(`Super Admin: the key "${step.key}" of a step must have letters, digits, dashes and underscores.`);
      }
      const form = formOf(step.items, step.key);
      if (form.uploads.length > 0) {
        throw new Error(`Super Admin: the step "${step.key}" can't have file fields.`);
      }
      return { ...step, form };
    });
    this.secrets = this.steps.flatMap(({ form }) => secretsOf(form));
  }

  async open(admin: Admin, ctx: Context): Promise<PanelResponse> {
    const { request, user } = ctx;
    if (request.method === 'GET') {
      return this.show(admin, ctx, 0, {});
    }
    if (!user || request.method !== 'POST') {
      throw missing();
    }
    const state = this.load(admin, ctx, request.value('_state'));
    if (!state) {
      ctx.session.problem = 'This form was open for too long. Start again.';
      ctx.dirty = true;
      return PanelResponse.redirect(request.url('/' + this.slug));
    }
    const { now, sent } = state;
    const { key, form } = this.steps[now]!;
    const raw = Object.fromEntries(Object.entries(request.form).filter(([name]) => form.shows(name)));
    sent[key] = raw;
    const go = request.value('_go');
    if (/^\d{1,3}$/.test(go) && Number(go) < this.steps.length && this.reached(Number(go), sent)) {
      return this.show(admin, ctx, Number(go), sent);
    }
    try {
      await form.read(raw, {}, null);
    } catch (error) {
      return this.show(admin, ctx, now, sent, refusal(error));
    }
    if (now + 1 < this.steps.length) {
      return this.show(admin, ctx, now + 1, sent);
    }
    const values: Row = {};
    for (const [number, step] of this.steps.entries()) { // An earlier step may have changed without a check.
      try {
        values[step.key] = await step.form.read(sent[step.key] ?? {}, {}, null);
      } catch (error) {
        return this.show(admin, ctx, number, sent, refusal(error));
      }
    }
    try {
      return await finish(admin, ctx, new Visit(ctx, user, admin), this.slug, this.done, values);
    } catch (error) {
      return this.refused(admin, ctx, sent, refusal(error));
    }
  }

  /** Whether every step before this one was filled in. */
  private reached(number: number, sent: Sent): boolean {
    return this.steps.slice(0, number).every(({ key }) => Object.hasOwn(sent, key));
  }

  /** Shows the first step that has a field with one of the errors, which are named `key.field`. Else the last step. */
  private refused(admin: Admin, ctx: Context, sent: Sent, errors: Record<string, string>): Promise<PanelResponse> {
    for (const [number, { key, form }] of this.steps.entries()) {
      const own = Object.entries(errors).filter(([name]) => name.startsWith(key + '.')).map(([name, text]) => [name.slice(key.length + 1), text] as const);
      if (own.some(([name]) => form.shows(name))) {
        return this.show(admin, ctx, number, sent, Object.fromEntries(own));
      }
    }
    return this.show(admin, ctx, this.steps.length - 1, sent, { _form: Object.values(errors).join(' ') });
  }

  private show(admin: Admin, ctx: Context, now: number, sent: Sent, errors: Record<string, string> = {}): Promise<PanelResponse> {
    const { key, form, description } = this.steps[now]!;
    const last = now + 1 === this.steps.length;
    const state = { page: this.slug, user: String(ctx.user?.id), at: Math.floor(Date.now() / 1000), now, sent };
    return renderForm(admin, ctx, this, form, null, sent[key] ?? null, errors, {
      description: description || this.options.description || '',
      submit: last ? (this.options.submit ?? 'Finish') : 'Next',
      back: now > 0 ? String(now - 1) : '',
      state: admin.signer.encrypt(JSON.stringify(state)),
      steps: this.steps.map((step, number) => ({
        number: number + 1, title: step.title, now: number === now, done: Object.hasOwn(sent, step.key),
        go: number !== now && this.reached(number, sent) ? String(number) : '',
      })),
    });
  }

  /** The step and what was sent of each, or null when the state is old, or of another page or admin. */
  private load(admin: Admin, ctx: Context, sealed: string): { now: number; sent: Sent } | null {
    const text = admin.signer.decrypt(sealed);
    if (!text) {
      return null;
    }
    const { page, user, at, now, sent } = JSON.parse(text) as { page?: string; user?: string; at: number; now: number; sent: Sent };
    if (page !== this.slug || user !== String(ctx.user?.id) || Date.now() / 1000 - at > STEPS.lasts) {
      return null;
    }
    const known = Object.entries(sent).filter(([key]) => this.steps.some((step) => step.key === key));
    return { now: Math.min(now, this.steps.length - 1), sent: Object.fromEntries(known) };
  }
}
