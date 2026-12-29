/** The panel: it turns a PanelRequest into a PanelResponse, whatever framework serves it. */
import { readdirSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as account from './account';
import { expressHandler, fastifyPlugin, fetchHandler, koaMiddleware, nodeHandler } from './adapters';
import { IMAGES, isLink } from './files';
import type { Storage } from './files';
import { EXPORT_TYPES, writeExport } from './export';
import { extensionsPage } from './extensions';
import { FormPage, StepsPage } from './formpages';
import type { FormPageOptions, Handle, OwnPage, Step, StepsOptions } from './formpages';
import { childSources } from './forms';
import type { Form, FormItem, Input } from './forms';
import { Hierarchy, hierarchyPanel, keyOf, permissionsOf, saveHierarchy } from './hierarchy';
import { historyPage, historyResource, Recorder, TRASH } from './history';
import { MAX_BODY, PanelResponse, parsePairs, Stop } from './http';
import type { Fields, PanelRequest } from './http';
import { Listing, pageLinks, whole } from './lists';
import type { Redirect, Runner } from './lists';
import { BASE, Look, RESOURCES } from './looks';
import { checkManual, shownManual } from './manuals';
import type { Manual } from './manuals';
import { escape, html } from './markup';
import { ADMINISTRATOR, User } from './permissions';
import { plan, relatedView } from './related';
import { Resource } from './resource';
import type { Column, ResourceOptions } from './resource';
import { REMEMBER_SECONDS, SESSION_COOKIE, Signer, Throttle, dummyHash, hashPassword, newSession, same, seconds, verifyPassword } from './security';
import type { Session } from './security';
import type { Scheduling } from './scheduling';
import { hiddenIn, Mask, MASK } from './sensitive';
import { check, Settings } from './settings';
import { Invalid, recording } from './source';
import type { Backend, Condition, Id, Row, Source, SourceOptions } from './source';
import { PLACED, settingResource, systemResources } from './system';
import { installed, missing } from './tools';
import type { Extension, Installed, Tool } from './tools';
import { MAX_TREE } from './tree';
import type { Node, Tree } from './tree';
import { VERSION } from './version';
import { contentOf, valueOf } from './widgets';
import type { Content } from './widgets';

export { MASK };
const MAX_SELECTED = 1000;
const RESERVED = ['auth', '_assets', '_files'];
const AFTER = [['list', 'List'], ['view', 'View'], ['edit', 'Continue editing'], ['create', 'Create another']] as const;
const TYPES: Record<string, string> = {
  js: 'text/javascript',
  css: 'text/css',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  ...IMAGES,
};

type Errors = Record<string, string>;

export interface AdminOptions {
  /** Signs the session cookie: a random text of at least 32 characters that stays the same. */
  secret: string;
  title?: string;
  /** Default: from the request's scheme. Pass true behind a proxy that ends HTTPS. */
  secureCookie?: boolean;
  /** Keeps uploaded files, such as `new LocalStorage('uploads')`. */
  storage?: Storage;
  /** The largest request in bytes. Default: 20 MB. */
  maxBody?: number;
  /** The panel's name in authenticator apps. Default: its title. */
  twoFactorIssuer?: string;
  /** Keeps the old and new values of what admins change, so that they can be put back. Default: true. */
  history?: boolean;
  /**
   * Keeps the uploads that admins delete, so that a rollback can put them back. By default that is a folder in `storage`, when its
   * files have no public address. Else pass a private one, or deleted files are gone.
   */
  trash?: Storage;
  /** Words that make a field secret in the operation log and the history, besides password, secret, token and the like. */
  sensitive?: string[];

  // The rest and the title are defaults, which an admin can change on the pages Panel settings, Templates and Users.

  /** The look of the panel. Default: tailwind-light. */
  template?: string;
  /** Default: optional, for the admins who turn it on. */
  twoFactor?: 'off' | 'optional' | 'required';
  /** The requests the operation log keeps. Default: changes. */
  operationLog?: 'all' | 'changes' | 'off';
  /** The box under each page that explains its steps. Default: show. */
  manual?: 'show' | 'hide';
  /** Default: english. */
  manualLanguage?: 'english' | 'bangla' | 'both';
  /** The manuals of the panel's own pages. Default: show. */
  manualSuperAdmin?: 'show' | 'hide';
  /** The manuals of your resources and pages. Default: hide. */
  manualProject?: 'show' | 'hide';
  /** Whether the tree of users and the levels of roles count. Default: true. */
  hierarchy?: boolean;
  /** Whether an admin also has the permissions of the users below. Default: true. */
  inheritPermissions?: boolean;
  /** Whether an admin also reaches the rows of the users below. Default: true. */
  inheritRows?: boolean;
  /** Whether the page Users shows admins only themselves and the users below them. Default: true. */
  limitUsers?: boolean;
}

/** One request with its session and its signed-in admin. */
export class Context {
  user: User | null = null;
  /** The row of the signed-in admin. */
  account: Row = {};
  dirty = false;
  notice: string;
  readonly problem: string;
  recorder?: Recorder;
  private chosen?: Promise<Settings>;
  private place?: Promise<Hierarchy>;

  constructor(
    readonly request: PanelRequest,
    public session: Session,
    private readonly admin: Admin,
  ) {
    this.notice = session.notice;
    this.problem = session.problem;
    if (this.notice || this.problem) {
      session.notice = session.problem = '';
      this.dirty = true;
    }
  }

  /** Read once for each request. */
  settings(): Promise<Settings> {
    return (this.chosen ??= Settings.read(this.admin.backend, this.admin.defaults));
  }

  /** What the signed-in admin's place in the user hierarchy allows. */
  hierarchy(): Promise<Hierarchy> {
    return (this.place ??= this.settings().then((settings) => new Hierarchy(this.admin.backend, settings, this.user as User, this.account)));
  }

  may(method: string, path: string): boolean {
    return this.user?.mayOpen(method, path) ?? false;
  }

  /** The URL of the page, or nothing when the admin may not open it. */
  link(method: string, path: string): string {
    return this.may(method, path) ? this.request.url(path) : '';
  }

  createLink(resource: Resource): string {
    const path = '/' + resource.slug;
    return resource.canCreate && this.may('POST', path) ? this.link('GET', path + '/create') : '';
  }

  editLink(resource: Resource, one: string): string {
    return !resource.readOnly && this.may('PUT', one) ? this.link('GET', one + '/edit') : '';
  }
}

/** What the function of a page, the dashboard or the top bar gets: who opened it, and with what query. */
export class Visit {
  readonly query: Fields;

  constructor(
    private readonly ctx: Context,
    readonly user: User,
    private readonly admin: Admin,
  ) {
    this.query = ctx.request.query;
  }

  /** The last query value with this name. */
  arg(name: string, fallback = ''): string {
    return this.ctx.request.arg(name, fallback);
  }

  /** The URL of a page of the panel, such as `/products`. */
  url(path = '/'): string {
    return this.ctx.request.url('/' + path.replace(/^\/+/, ''));
  }

  /** The rows of a resource that the admin reaches: all, unless they have an owner. */
  async source(slug: string): Promise<Source> {
    const resource = (await this.admin.ready()).get(slug);
    if (!resource) {
      throw new Error(`Super Admin: there is no resource "${slug}".`);
    }
    return (await this.admin.reached(this.ctx, resource)).source;
  }

  /** Whether the admin's permissions allow a request to this path of the panel. */
  may(method: string, path: string): boolean {
    return this.ctx.may(method, '/' + path.replace(/^\/+|\/+$/g, ''));
  }
}

/** Returns a widget, a list of widgets, text, or HTML as `html(...)`. */
export type PageContent = (visit: Visit) => Content | Promise<Content>;

export class Admin {
  /** What the settings are until an admin changes them. */
  readonly defaults: Record<string, string>;
  readonly twoFactorIssuer: string;
  readonly throttle = new Throttle();
  readonly codeThrottle = new Throttle(5, 15 * 60_000);
  readonly confirmThrottle = new Throttle();
  readonly storage: Storage | undefined;
  readonly maxBody: number;
  readonly signer: Signer;
  /** Whether changes are recorded. */
  keepsHistory: boolean;
  /** Where deleted uploads are kept. */
  readonly trash: Storage | undefined;
  readonly mask: Mask;
  /** The tables without a resource whose changes are recorded. */
  readonly moreTracked = new Map<string, SourceOptions & { title?: string }>();
  private readonly secureCookie: boolean | undefined;
  private readonly defined = new Map<string, { table: string; options: ResourceOptions }>();
  /** The pages of your own, by slug. */
  readonly pages = new Map<string, OwnPage>();
  /** The pages of extensions, by slug. */
  readonly tools = new Map<string, Tool>();
  /** The permissions of the resources and pages that extensions added, by slug. */
  readonly guards = new Map<string, Tool['permission']>();
  readonly extensions: Installed[] = [];
  scheduling?: Scheduling;
  /** The folders that `load` has read. */
  readonly loaded: string[] = [];
  /** The manuals of your own, by page. */
  readonly manuals = new Map<string, Manual>();
  /** The templates, by name. */
  readonly looks = new Map<string, Look>();
  private homeContent?: PageContent;
  private bar: { left?: PageContent; right?: PageContent } = {};
  private built?: Promise<Map<string, Resource>>;
  private own?: Promise<Map<string, Resource>>;
  private assets?: Promise<string[]>;

  constructor(
    readonly backend: Backend,
    options: AdminOptions,
  ) {
    this.defaults = check({
      title: options.title ?? 'Super Admin',
      template: options.template ?? BASE,
      two_factor: options.twoFactor ?? 'optional',
      operation_log: options.operationLog ?? 'changes',
      manual: options.manual ?? 'show',
      manual_language: options.manualLanguage ?? 'english',
      manual_super_admin: options.manualSuperAdmin ?? 'show',
      manual_project: options.manualProject ?? 'hide',
    });
    for (const [name, on] of Object.entries({
      enable: options.hierarchy, permissions: options.inheritPermissions, rows: options.inheritRows, users: options.limitUsers,
    })) {
      this.defaults[keyOf(name)] = on === false ? '0' : '1';
    }
    this.twoFactorIssuer = options.twoFactorIssuer ?? '';
    this.secureCookie = options.secureCookie;
    this.storage = options.storage;
    this.maxBody = options.maxBody ?? MAX_BODY;
    this.signer = new Signer(options.secret);
    this.keepsHistory = options.history ?? true;
    this.trash = options.trash ?? (this.storage?.url?.(TRASH + 'file') ? undefined : this.storage);
    this.mask = new Mask(options.sensitive);
    this.looks.set(BASE, new Look(BASE, null, this.looks));
    for (const name of readdirSync(join(RESOURCES, 'looks')).sort()) {
      this.template(name, join(RESOURCES, 'looks', name));
    }
  }

  /** Adds the pages of a table. Its columns are read from the database on the first request, or by `ready()`. */
  resource(table: string, options: ResourceOptions = {}): this {
    const slug = options.slug ?? table;
    this.free(slug);
    this.defined.set(slug, { table, options: { ...options, slug } });
    this.built = undefined;
    return this;
  }

  /**
   * Keeps the changes of a table without a resource in the change history, when an action changes it with
   * `(await admin.backend.source(table)).update(...)`.
   */
  track(table: string, options: SourceOptions & { title?: string } = {}): this {
    this.moreTracked.set(table, options);
    return this;
  }

  private free(slug: string): void {
    if (!/^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/.test(slug)) {
      throw new Error(`Super Admin: "${slug}" can't be a slug. Pass another one.`);
    }
    if (RESERVED.includes(slug.split('/')[0] as string)) {
      throw new Error(`Super Admin: the panel uses the path "${slug}" itself.`);
    }
    if (this.defined.has(slug) || this.pages.has(slug) || this.tools.has(slug)) {
      throw new Error(`Super Admin: the slug "${slug}" is taken.`);
    }
  }

  /** Adds a page of your own, which shows what `content` returns. */
  page(slug: string, title: string, content: PageContent, options: { icon?: string } = {}): this {
    return this.addPage({
      slug, title, icon: options.icon ?? 'icon-file-alt',
      open: async (_admin, ctx) => {
        if (ctx.request.method !== 'GET') {
          throw missing();
        }
        return this.show(ctx, ctx.user as User, title, content);
      },
    });
  }

  private addPage(page: OwnPage): this {
    this.free(page.slug);
    if (page.form?.uploads.length && !this.storage) {
      throw new Error(`Super Admin: ${page.slug} has file fields, so Admin needs a storage.`);
    }
    this.pages.set(page.slug, page);
    return this;
  }

  /**
   * Adds a page with a form that isn't a resource's. `items` are inputs with a kind, and any layout. `handle` gets the Visit and the
   * values, in a transaction. It returns the message the admin sees, or a Redirect, and throws Invalid to refuse. Opening the page
   * takes a permission for GET, and sending the form one for POST.
   */
  form(slug: string, title: string, items: FormItem[], handle: Handle, options: FormPageOptions = {}): this {
    return this.addPage(new FormPage(slug, title, items, handle, options));
  }

  /**
   * Adds a page with a form in steps. `done` gets the Visit and the values of every step by its key, once all of them are right, and
   * returns what the function of `form` does. Until then nothing is stored: the page carries what was filled in, encrypted.
   */
  steps(slug: string, title: string, steps: Step[], done: Handle, options: StepsOptions = {}): this {
    return this.addPage(new StepsPage(slug, title, steps, done, options));
  }

  /**
   * Adds extensions: `new Helpers()`, `new LogViewer('logs')`, `new Scheduling()`, or one of your own with a method
   * `register(admin)`. The command `menu` then adds their pages to the menu, and their permissions.
   */
  extend(...extensions: Extension[]): this {
    extensions.forEach((one) => this.extensions.push(installed(this, one)));
    return this;
  }

  /** Gives a resource or page of an extension a permission. The menu item then asks for it. */
  guard(slug: string, permission: Tool['permission']): this {
    if (!this.defined.has(slug) && !this.pages.has(slug)) {
      throw new Error(`Super Admin: there is no resource or page "${slug}" to guard.`);
    }
    this.guards.set(slug, permission);
    return this;
  }

  /** The slugs of the resources, pages and tools. */
  get slugs(): string[] {
    return [...this.defined.keys(), ...this.pages.keys(), ...this.tools.keys()];
  }

  /** Adds a page of an extension. */
  tool(tool: Tool): this {
    this.free(tool.slug);
    this.tools.set(tool.slug, tool);
    return this;
  }

  /**
   * Imports each file of a folder, such as `admin`, and calls the function it exports with this admin. The scaffold and the
   * command `make` write such files.
   */
  async load(folder: string): Promise<this> {
    const path = resolve(folder);
    for (const name of (await readdir(path)).sort()) {
      if (!/\.[cm]?[jt]s$/.test(name) || /\.d\.[cm]?ts$/.test(name)) {
        continue;
      }
      const { default: found } = (await import(pathToFileURL(join(path, name)).href)) as { default?: unknown };
      const register = typeof found === 'function' ? found : (found as { default?: unknown } | undefined)?.default;
      if (typeof register !== 'function') {
        throw new Error(`Super Admin: ${name} in ${folder} doesn't export a function that gets the admin.`);
      }
      await register(this);
    }
    this.loaded.push(path);
    return this;
  }

  /** Shows what `content` returns on the dashboard, in place of the number of rows of each resource. */
  dashboard(content: PageContent): this {
    this.homeContent = content;
    return this;
  }

  /** Shows widgets in the top bar of every page. One that fails is left out and logged. */
  navbar(bar: { left?: PageContent; right?: PageContent }): this {
    this.bar = bar;
    return this;
  }

  /**
   * Adds a look that admins can choose on the page Templates. `folder` has a `template.json`, and any views with the names
   * of the panel's own and a folder `assets`. Throws when something is wrong.
   */
  template(name: string, folder: string): this {
    this.looks.set(name, new Look(name, folder, this.looks));
    return this;
  }

  /** The template an admin chose, or else the one of the options. */
  async look(ctx: Context): Promise<Look> {
    const fallback = this.looks.get(this.defaults.template as string);
    if (!fallback) {
      throw new Error(`Super Admin: the template "${this.defaults.template}" isn't installed. There are: ${[...this.looks.keys()].join(', ')}.`);
    }
    return this.looks.get((await ctx.settings()).stored.get('template') ?? '') ?? fallback;
  }

  /**
   * Sets the text under a page. `page` is its path, such as `posts`; a resource also has `posts/form` and `posts/show`,
   * and the first page is `dashboard`.
   */
  manual(page: string, manual: Manual): this {
    this.manuals.set(page, checkManual(page, manual));
    return this;
  }

  /** Reads the tables and checks every resource. Call it at startup to see mistakes there. */
  ready(): Promise<Map<string, Resource>> {
    return (this.built ??= (async () => {
      const resources = new Map<string, Resource>();
      for (const [slug, { table, options }] of this.defined) {
        const children = await childSources(this.backend, options.form);
        const resource = new Resource(await this.backend.source(table, options), table, options, children);
        if (resource.form.uploads.length > 0 && !this.storage) {
          throw new Error(`Super Admin: ${slug} has file fields, so Admin needs a storage.`);
        }
        resources.set(slug, resource);
      }
      for (const [slug, { options }] of this.defined) {
        const resource = resources.get(slug) as Resource;
        resource.panels = await plan(resource, options.panels ?? [], (table, own) => {
          const known = [...this.defined.values()].find((one) => one.table === table)?.options ?? {};
          const { pk, relations, many, kinds } = known;
          return this.backend.source(table, {
            pk: own.pk ?? pk, relations: own.relations ?? relations, many: own.many ?? many, kinds: { ...kinds, ...own.kinds },
          });
        });
      }
      return resources;
    })().catch((error: unknown) => {
      this.built = undefined; // The table may be there on the next request.
      throw error;
    }));
  }

  /** The panel's own pages. */
  system(): Promise<Map<string, Resource>> {
    return (this.own ??= systemResources(this.backend, this.storage !== undefined).catch((error: unknown) => {
      this.own = undefined;
      throw error;
    }));
  }

  /** Escapes text for `html(...)`. */
  escape(text: unknown): string {
    return escape(text);
  }

  // Adapters

  /** For Express, Connect and NestJS on Express: `app.use('/admin', admin.express())`. */
  express = (): ReturnType<typeof expressHandler> => expressHandler(this);
  /** For Koa: `app.use(admin.koa('/admin'))`. */
  koa = (prefix = '/admin'): ReturnType<typeof koaMiddleware> => koaMiddleware(this, prefix);
  /** For Fastify, and NestJS on Fastify: `app.register(admin.fastify(), { prefix: '/admin' })`. */
  fastify = (): ReturnType<typeof fastifyPlugin> => fastifyPlugin(this);
  /** For `http.createServer`. */
  node = (prefix = '/admin'): ReturnType<typeof nodeHandler> => nodeHandler(this, prefix);
  /** For frameworks on the Fetch API, such as Hono: a function from Request to Response. */
  fetch = (prefix = '/admin'): ReturnType<typeof fetchHandler> => fetchHandler(this, prefix);

  // The request

  async handle(request: PanelRequest): Promise<PanelResponse> {
    if (request.path.startsWith('/_assets/')) {
      return this.asset(request);
    }
    const session = this.signer.load(request.cookie(SESSION_COOKIE));
    const ctx = new Context(request, session ?? newSession(), this);
    let response: PanelResponse;
    try {
      response = await this.dispatch(ctx);
    } catch (error) {
      if (!(error instanceof Stop)) {
        throw error;
      }
      response = wantsJson(request)
        ? PanelResponse.json({ message: error.text }, error.status)
        : await this.render(ctx, 'message.html', { title: error.title, text: error.text }, error.status);
    }
    if (!session || ctx.dirty || seconds() - ctx.session.issued > 300) {
      response.headers.push(['Set-Cookie', this.cookie(ctx)]);
    }
    response.headers.push(
      ['Cache-Control', 'no-store'],
      ['X-Frame-Options', 'SAMEORIGIN'],
      ['X-Content-Type-Options', 'nosniff'],
      ['Referrer-Policy', 'same-origin'],
    );
    return response;
  }

  private cookie(ctx: Context): string {
    const parts = [`${SESSION_COOKIE}=${this.signer.dump(ctx.session)}`, `Path=${ctx.request.base || '/'}`, 'HttpOnly', 'SameSite=Lax'];
    if (ctx.session.remember) {
      parts.push(`Max-Age=${REMEMBER_SECONDS}`);
    }
    if (this.secureCookie ?? ctx.request.secure) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }

  private async dispatch(ctx: Context): Promise<PanelResponse> {
    const { request } = ctx;
    if (request.method === 'HEAD') {
      request.method = 'GET';
    }
    if (request.method !== 'GET') {
      if (!same(request.value('_token') || (request.headers['x-csrf-token'] ?? ''), ctx.session.csrf)) {
        throw new Stop(419, 'Page expired', 'Go back, reload the page and try again.');
      }
      if (request.method === 'POST') {
        const wanted = request.value('_method').toUpperCase();
        request.method = ['PUT', 'DELETE'].includes(wanted) ? wanted : 'POST';
      }
    }
    await this.loadUser(ctx);

    if (request.path === '/auth/login') {
      return this.login(ctx);
    }
    if (request.path === '/auth/two-factor/challenge' && ['GET', 'POST'].includes(request.method)) {
      return account.challenge(this, ctx);
    }
    if (!ctx.user) {
      if (wantsJson(request)) {
        throw new Stop(401, 'Signed out', 'You are signed out. Reload the page and log in.');
      }
      return PanelResponse.redirect(request.url('/auth/login'));
    }
    if (request.method === 'GET' || !this.keepsHistory) {
      return this.signedIn(ctx, ctx.user);
    }
    ctx.recorder = await Recorder.of(this, ctx);
    return recording.run(ctx.recorder, () => this.signedIn(ctx, ctx.user as User));
  }

  private async signedIn(ctx: Context, user: User): Promise<PanelResponse> {
    const { request } = ctx;
    if (request.path === '/auth/logout' && request.method === 'POST') {
      ctx.session = newSession();
      ctx.dirty = true;
      return PanelResponse.redirect(request.url('/auth/login'));
    }
    if (/^\/auth\/two-factor(\/|$)/.test(request.path)) {
      await this.log(ctx, user);
      return account.twoFactor(this, ctx);
    }
    if ((await ctx.settings()).get('two_factor') === 'required' && !account.isProtected(ctx.account)) {
      if (wantsJson(request)) {
        throw new Stop(403, 'Two-factor login', 'Set up two-factor login first.');
      }
      return PanelResponse.redirect(request.url('/auth/two-factor'));
    }
    if (request.path.startsWith('/_files/') && request.method === 'GET') {
      return this.file(decode(request.path.replace('/_files/', '')));
    }
    if (!ctx.may(request.method, request.path)) {
      throw new Stop(403, 'Permission denied', "Your account doesn't have a permission for this page.");
    }
    await this.log(ctx, user);
    return this.route(ctx, user);
  }

  private async route(ctx: Context, user: User): Promise<PanelResponse> {
    const { path, method } = ctx.request;
    if (path === '/' && method === 'GET') {
      return this.home(ctx, user);
    }
    if (path === '/auth/setting' && ['GET', 'PUT'].includes(method)) {
      return this.setting(ctx, user);
    }
    if (path === '/auth/panel' && ['GET', 'PUT'].includes(method)) {
      return account.panelSettings(this, ctx);
    }
    if (path === '/auth/templates' && ['GET', 'PUT', 'DELETE'].includes(method)) {
      return account.templates(this, ctx);
    }
    if (/^\/auth\/extensions(\/|$)/.test(path)) {
      return extensionsPage(this, ctx, path.split('/').slice(3));
    }
    if (path === '/auth/users/hierarchy' && method === 'PUT') {
      return saveHierarchy(this, ctx);
    }
    if (/^\/auth\/history(\/|$)/.test(path)) {
      if (!user.isAdministrator) {
        throw new Stop(403, 'Permission denied', 'Only administrators open this page.');
      }
      const [pk, ...more] = path.split('/').slice(3);
      if (pk) {
        return historyPage(this, ctx, decode(pk), more);
      }
      const resource = await historyResource(this);
      if (method !== 'GET') {
        throw missing();
      }
      return ctx.request.arg('export') ? this.export(ctx, resource) : this.list(ctx, resource);
    }
    const parts = path.slice(1).split('/');
    for (let size = parts.length; size > 0; size--) {
      const tool = this.tools.get(parts.slice(0, size).join('/'));
      if (tool) {
        return tool.open(this, ctx, parts.slice(size));
      }
    }
    const own = this.pages.get(path.slice(1));
    if (own) {
      return own.open(this, ctx);
    }
    const [known, rest] = await this.find(path);
    if (!known) {
      throw missing();
    }
    const resource = await this.reached(ctx, known);
    const writes = !resource.readOnly;
    const [first, action] = rest;
    if (first === undefined) {
      if (method === 'GET') {
        if (ctx.request.arg('export')) {
          return this.export(ctx, resource);
        }
        return resource.tree ? this.tree(ctx, resource, resource.tree) : this.list(ctx, resource);
      }
      if (method === 'POST' && resource.canCreate) {
        return this.save(ctx, resource, null, user);
      }
      if (method === 'PUT' && resource.order && writes) {
        return this.reorder(ctx, resource);
      }
      if (method === 'DELETE' && writes) {
        return this.remove(ctx, resource, user);
      }
    } else if (first === 'actions' && rest.length === 2 && method === 'POST') {
      const runner = resource.actions.get(action as string);
      if (runner) {
        return this.act(ctx, resource, runner);
      }
    } else if (first === 'create' && rest.length === 1) {
      if (method === 'GET' && resource.canCreate) {
        return this.rowForm(ctx, resource, null);
      }
    } else {
      const row = rest.length < 3 ? await resource.source.get(decode(first)) : null;
      if (!row) {
        throw new Stop(404, 'Row not found', 'It may have been deleted.');
      }
      const reason = method !== 'GET' || action !== undefined ? resource.locked(row) : null;
      if (reason) {
        throw new Stop(403, 'Permission denied', reason);
      }
      if (action !== undefined) {
        if (action === 'edit' && method === 'GET' && writes) {
          return this.rowForm(ctx, resource, row);
        }
        if (action === 'switch' && method === 'PUT' && writes && resource.tree?.switch) {
          return this.toggle(ctx, resource, resource.tree, row, user);
        }
      } else if (method === 'GET') {
        return this.detail(ctx, resource, row);
      } else if (method === 'PUT' && writes) {
        return ctx.request.form._inline ? this.inline(ctx, resource, row) : this.save(ctx, resource, row, user);
      } else if (method === 'DELETE' && writes) {
        return this.remove(ctx, resource, user, [row]);
      }
    }
    throw missing();
  }

  /** The resource with the longest slug that starts the path, and the rest of the path. */
  private async find(path: string): Promise<[Resource | null, string[]]> {
    const parts = path.replace(/^\//, '').split('/');
    const [own, resources] = [await this.system(), await this.ready()];
    for (let size = parts.length; size > 0; size--) {
      const slug = parts.slice(0, size).join('/');
      const resource = own.get(slug) ?? resources.get(slug);
      if (resource) {
        return [resource, parts.slice(size)];
      }
    }
    return [null, []];
  }

  /** The resource as the signed-in admin may use it, by their place in the user hierarchy. */
  async reached(ctx: Context, resource: Resource): Promise<Resource> {
    const placed = PLACED[resource.slug];
    if (placed) {
      return placed(this.backend, await ctx.hierarchy(), this.storage !== undefined);
    }
    if (!resource.owner) {
      return resource;
    }
    const h = await ctx.hierarchy();
    return resource.visit(h.actor.id, await h.owners(), await h.people());
  }

  // The account

  /** What a session remembers of the account, so that it ends when the password or two-factor login changes. */
  mark(row: Row): string {
    return this.signer.mark(row.password as string, account.isProtected(row) ? (row.two_factor_secret as string) : '');
  }

  private async loadUser(ctx: Context): Promise<void> {
    if (!ctx.session.user) {
      return;
    }
    const row = await (await this.backend.system('users')).get(ctx.session.user);
    if (!row || !same(this.mark(row), ctx.session.mark)) {
      ctx.session = newSession({ csrf: ctx.session.csrf });
      ctx.dirty = true;
      return;
    }
    ctx.user = await this.userOf(row);
    ctx.account = row;
    await (await ctx.hierarchy()).inherit();
  }

  /** The admin of a row of the users table, with roles and permissions. */
  async userOf(row: Row): Promise<User> {
    const roleIds = row.roles as Id[];
    const granted = new Set<Id>(row.permissions as Id[]);
    let roles: string[] = [];
    let level = 0;
    if (roleIds.length > 0) {
      const source = await this.backend.system('roles');
      const { rows } = await source.list({ filters: [['id', roleIds]], perPage: 10_000 });
      roles = rows.map((role) => role.slug as string);
      level = roles.includes(ADMINISTRATOR) ? Infinity : Math.max(0, ...rows.map((role) => Number(role.level ?? 0)));
      for (const ids of (await source.related('permissions', roleIds)).values()) {
        ids.forEach((id) => granted.add(id));
      }
    }
    const permissions = await permissionsOf(this.backend, [...granted]);
    return new User(row.id as Id, row.username as string, row.name as string, row.password as string, roleIds, roles, permissions, granted, level);
  }

  private async login(ctx: Context): Promise<PanelResponse> {
    const { request } = ctx;
    if (ctx.user) {
      return PanelResponse.redirect(request.url());
    }
    const username = request.value('username').trim();
    let [error, status] = ['', 200];
    if (request.method === 'POST') {
      const key = `${username.toLowerCase()}|${request.ip}`;
      if (this.throttle.blocked(key)) {
        [error, status] = ['Too many attempts. Try again in a minute.', 429];
      } else {
        this.throttle.fail(key); // Counted before the slow check, so that requests at the same time count too.
        const row = await (await this.backend.system('users')).find('username', username);
        const right = await verifyPassword(request.value('password'), row ? (row.password as string) : await dummyHash());
        if (row && right) {
          this.throttle.clear(key);
          const remember = Boolean(request.value('remember'));
          if (account.isProtected(row) && (await ctx.settings()).get('two_factor') !== 'off') {
            return account.pend(this, ctx, row, remember);
          }
          ctx.session = newSession({ user: String(row.id), mark: this.mark(row), remember });
          ctx.dirty = true;
          return PanelResponse.redirect(request.url());
        }
        [error, status] = ['These credentials do not match our records.', 422];
      }
    }
    const page = { title: 'Login', action: request.url('/auth/login'), username, error: error || ctx.problem };
    return this.render(ctx, 'login.html', page, status, 'auth/login');
  }

  private async setting(ctx: Context, user: User): Promise<PanelResponse> {
    const { request } = ctx;
    const users = await this.backend.system('users');
    const resource = settingResource(users, async (values) => {
      if (values.password === undefined) {
        return values;
      }
      if (!(await verifyPassword(request.value('current_password'), user.password))) {
        throw new Invalid('Enter your current password to change it.');
      }
      return { ...values, password: await hashPassword(values.password as string) };
    }, this.storage !== undefined);
    let errors: Record<string, string> = {};
    if (request.method === 'PUT') {
      try {
        const { values } = await resource.save(this.backend, this.storage, request.form, request.files, await users.get(user.id));
        if (values.password !== undefined) {
          ctx.session.mark = this.mark({ ...ctx.account, ...values });
        }
        ctx.session.notice = 'Saved.';
        ctx.dirty = true;
        return PanelResponse.redirect(request.url('/auth/setting'));
      } catch (error) {
        errors = errorsOf(error);
      }
    }
    const failed = Object.keys(errors).length > 0;
    const nodes = await resource.form.view((await users.get(user.id)) ?? {}, failed ? request.form : null, errors, this.fileUrl(ctx));
    const current = { ...nodes.at(-1)?.field, name: 'current_password', label: 'Current password', help: 'Only needed for a new password.', error: '' };
    const page = {
      title: 'User setting',
      action: request.url('/auth/setting'),
      method: 'PUT',
      back: '',
      nodes: [...nodes, { node: 'field', field: current }],
      after: [],
      following: [],
      error: errors._form ?? '',
      uploads: resource.form.uploads.length > 0,
    };
    return this.render(ctx, 'form.html', page, failed ? 422 : 200, 'auth/setting');
  }

  // Pages

  private async show(ctx: Context, user: User, title: string, content: PageContent): Promise<PanelResponse> {
    const page = { title, content: contentOf(await content(new Visit(ctx, user, this))) };
    return this.render(ctx, 'page.html', page, 200, ctx.request.path.slice(1) || 'dashboard');
  }

  private async home(ctx: Context, user: User): Promise<PanelResponse> {
    if (this.homeContent) {
      return this.show(ctx, user, 'Dashboard', this.homeContent);
    }
    const cards: Row[] = [];
    for (const resource of (await this.ready()).values()) {
      const { slug, title } = resource;
      if (ctx.may('GET', '/' + slug)) {
        cards.push({ title, url: ctx.request.url('/' + slug), count: await (await this.reached(ctx, resource)).source.count() });
      }
    }
    return this.render(ctx, 'dashboard.html', { title: 'Dashboard', cards, runtime: `Node.js ${process.versions.node}` }, 200, 'dashboard');
  }

  /** `failed` is an action whose form is wrong, and `quick` what is wrong with the row for quick create. */
  private async list(ctx: Context, resource: Resource, failed?: { runner: Runner; errors: Errors }, quick?: Errors): Promise<PanelResponse> {
    const { request } = ctx;
    const { source, options } = resource;
    const path = '/' + resource.slug;
    const address = request.url(path);
    const listing = await Listing.of(resource, request.method === 'GET' ? request.query : this.cameFrom(ctx, address), address);
    let [found, total, number, last, problem] = [[] as Row[], 0, listing.page, 1, listing.error];
    try {
      ({ rows: found, total } = await listing.rows({ page: number }));
      last = Math.max(1, Math.ceil(total / listing.perPage));
      if (number > last) {
        number = last;
        ({ rows: found, total } = await listing.rows({ page: number }));
      }
    } catch (error) {
      problem = messageOf(error);
    }

    const columns = listing.columns.map((n) => resource.columns[n] as Column);
    const rows = await resource.related(columns, found);
    const labels = await resource.labels(columns, rows);
    const choices = await resource.choices(listing.columns, rows);
    const fileUrl = this.fileUrl(ctx);
    const actions = await this.actions(ctx, resource, failed);
    const shown: Row[] = [];
    for (const row of rows) {
      const id = String(row[source.pk]);
      const one = `${path}/${encodeURIComponent(id)}`;
      const locked = Boolean(resource.locked(row));
      const free = !resource.readOnly && !locked;
      const [show, edit] = [ctx.link('GET', one), free ? ctx.editLink(resource, one) : ''];
      const change = free && ctx.may('PUT', one) ? request.url(one) : '';
      const cells: Row[] = [];
      for (const n of listing.columns) {
        cells.push(await resource.cell(n, row, labels, choices, fileUrl, change));
      }
      shown.push({
        id,
        cells,
        show,
        edit,
        destroy: free ? ctx.link('DELETE', one) : '',
        locked,
        open: options.doubleClick ? edit || show : '',
      });
    }

    const mayOrder = resource.order !== '' && ctx.may('PUT', path);
    const dragging = mayOrder && listing.dragging;
    const destroy = resource.readOnly ? '' : ctx.link('DELETE', path);
    const batchEdit = resource.batchEdit ? ctx.editLink(resource, path + '/0') : '';
    const exports = options.exports ?? true;
    const select = exports || Boolean(destroy || batchEdit) || actions.some((one) => one.kind === 'batch');
    const quickNodes: Row[] = [];
    for (const name of ctx.may('POST', path) ? resource.quick : []) {
      quickNodes.push(await resource.form.show(resource.form.named(name) as Input, null, quick ? request.form : null, quick ?? {}, fileUrl));
    }
    if (quick) {
      problem = Object.entries(quick).filter(([name]) => !resource.quick.includes(name)).map(([, text]) => text).join(' ');
    }
    const inHeading = (view: Row): boolean => view.look === 'heading' && columns.some((column) => column.name === view.name);
    const panel = listing.filters.filter((one) => one.look !== 'links' && !inHeading(one));
    const { scope } = listing.kept;
    const which = (page: number): Record<string, string> => ({ page: String(page) });

    return this.render(ctx, 'list.html', {
      title: resource.title,
      total,
      url: address,
      error: problem,
      q: listing.search,
      sort: listing.kept.sort,
      scope,
      create: ctx.createLink(resource),
      searchable: resource.search.length > 0,
      filters: listing.filters,
      panel,
      opened: panel.some((one) => one.active),
      tabs: resource.scopes.length > 0
        ? [{ key: '', label: 'All' }, ...resource.scopes].map(({ key, label }) => ({ label, url: listing.url({ scope: key }), active: key === scope }))
        : [],
      headers: this.headers(listing, columns),
      rows: shown,
      span: columns.length + 1 + Number(select) + Number(dragging),
      select,
      dragging,
      drag: mayOrder && !dragging ? listing.url({ sort: resource.order }) : '',
      destroy,
      batch_edit: batchEdit,
      actions,
      exports: exports
        ? [['csv', 'CSV'], ['xlsx', 'Excel']].flatMap(([format = '', name]) => [
            { label: `All, as ${name}`, url: listing.url({ export: 'all', format }) },
            { label: `This page, as ${name}`, url: listing.url({ export: 'page', format, ...which(number) }) },
          ])
        : [],
      selected: exports
        ? [['csv', 'CSV', 'icon-download'], ['xlsx', 'Excel', 'icon-file-excel']].map(([format = '', label, icon]) => ({
            label, icon, url: listing.url({ export: 'selected', format }),
          }))
        : [],
      columns: resource.columns.length > 1
        ? resource.columns.map((one, n) => ({ name: one.name, label: one.label ?? resource.label(one.name), shown: listing.columns.includes(n) }))
        : [],
      quick: quickNodes,
      quick_open: quick !== undefined,
      scripts: quickNodes.length > 0 || actions.some((one) => (one.cells as Row[]).length > 0),
      header: options.header?.(rows) ?? '',
      footer: options.footer?.(rows) ?? '',
      totals: total > 0 ? await this.totals(listing, columns) : [],
      fix_header: options.fixHeader ?? false,
      fix: options.fixColumns?.some(Boolean) ? options.fixColumns.join(' ') : '',
      hotkeys: options.hotkeys ?? false,
      sizes: listing.sizes.map((value) => ({ value, selected: value === listing.perPage })),
      links: pageLinks(number, last, (page) => listing.url(which(page))),
      hierarchy: resource.slug === 'auth/users' ? await hierarchyPanel(ctx) : null,
    }, failed || quick ? 422 : 200, resource.slug);
  }

  private async tree(ctx: Context, resource: Resource, tree: Tree): Promise<PanelResponse> {
    const { form, readOnly } = resource;
    const path = '/' + resource.slug;
    let rows = await resource.rows();
    let error = '';
    if (rows.length > MAX_TREE) {
      error = `There are ${rows.length} rows, and a tree shows at most ${MAX_TREE}.`;
      rows = [];
    }
    const shown = (nodes: Node[]): Row[] =>
      nodes.map(({ row, children }) => {
        const one = `${path}/${encodeURIComponent(tree.key(row))}`;
        const free = !readOnly && !resource.locked(row);
        return {
          id: tree.key(row),
          name: String(row[tree.title]),
          title: html(valueOf(tree.options.branch ? tree.options.branch(row) : row[tree.title])),
          children: shown(children),
          show: ctx.link('GET', one),
          edit: free ? ctx.editLink(resource, one) : '',
          destroy: free ? ctx.link('DELETE', one) : '',
          switch: tree.switch && free ? ctx.link('PUT', one + '/switch') : '',
          on: Boolean(row[tree.switch]),
        };
      });
    const create = ctx.createLink(resource);
    return this.render(ctx, 'tree.html', {
      title: resource.title,
      url: ctx.request.url(path),
      error,
      branches: shown(tree.nest(rows)),
      save: readOnly || error ? '' : ctx.link('PUT', path),
      create: tree.form ? '' : create,
      label: tree.switch ? resource.label(tree.switch) : '',
      nodes: tree.form && create ? await form.view(null, null, {}, this.fileUrl(ctx)) : [],
      uploads: form.uploads.length > 0,
      folded: form.folded,
      icons: tree.form && form.inputs.some((input) => form.kind(input) === 'icon'),
    }, 200, resource.slug);
  }

  /** Turns the switch of a row in the tree. A script gets the sidebar too, which this may have changed. */
  private async toggle(ctx: Context, resource: Resource, tree: Tree, row: Row, user: User): Promise<PanelResponse> {
    const { request, session } = ctx;
    const on = request.value('visible') === '1';
    ctx.dirty = true;
    try {
      await resource.save(this.backend, this.storage, { [tree.switch]: on ? ['1'] : [] }, {}, row, [tree.switch]);
    } catch (error) {
      if (wantsJson(request)) {
        return PanelResponse.json({ message: messageOf(error) }, 422);
      }
      session.problem = messageOf(error);
      return this.back(ctx, resource);
    }
    const menu = await this.menu(ctx, user);
    const title = String(row[tree.title]);
    let message = `${title}: ${resource.label(tree.switch)} is ${on ? 'on' : 'off'}.`;
    if (resource.slug === 'auth/menu') {
      message = `${title} is ${on ? 'shown in' : 'hidden from'} the menu.`;
      const address = request.url('/auth/menu');
      if (!on && !leadsTo(menu, address)) {
        message += ` Nothing in the menu leads to this page now: its address is ${address}.`;
      }
    }
    if (wantsJson(request)) {
      return PanelResponse.json({ visible: on, message, menu: (await this.look(ctx)).views.render('menu.html', { panel: { menu } }) });
    }
    session.notice = message;
    return this.back(ctx, resource);
  }

  headers(listing: Listing, columns: Column[]): Row[] {
    const { resource, sort } = listing;
    return columns.map(({ name, label, help }) => {
      const kind = Object.hasOwn(resource.source.fields, name) ? resource.field(name).kind : 'json';
      const sorts = !['many', 'text', 'json'].includes(kind);
      return {
        label: label ?? resource.label(name),
        help: help ?? '',
        url: sorts ? listing.url({ sort: (sort === name ? '-' : '') + name }) : '',
        sorted: sorts && sort === name ? 'asc' : sorts && sort === '-' + name ? 'desc' : '',
        filter: listing.filters.find((one) => one.look === 'heading' && one.name === name) ?? null,
      };
    });
  }

  private async totals(listing: Listing, columns: Column[]): Promise<string[]> {
    if (!columns.some((column) => column.total)) {
      return [];
    }
    const { resource } = listing;
    const totals: string[] = [];
    for (const { name, total } of columns) {
      totals.push(total ? sumText(await resource.source.sum(name, listing.base), resource.field(name).kind) : '');
    }
    return totals;
  }

  /** The actions this admin may run, for the template. */
  private async actions(ctx: Context, resource: Resource, failed?: { runner: Runner; errors: Errors }): Promise<Row[]> {
    const shown: Row[] = [];
    for (const runner of resource.actions.values()) {
      const { key, label, icon = 'icon-bolt', confirm = '', danger = false, detail = false } = runner.action;
      const path = `/${resource.slug}/actions/${key}`;
      if (!ctx.may('POST', path)) {
        continue;
      }
      const errors = failed?.runner === runner ? failed.errors : null;
      shown.push({
        key, label, icon, confirm, danger, detail, kind: runner.kind, url: ctx.request.url(path), uploads: runner.form.uploads.length > 0,
        cells: await runner.view(errors && runner.own(ctx.request.form), errors ?? {}),
        open: errors !== null,
        ids: errors ? (ctx.request.form.ids ?? []) : [],
        error: Object.entries(errors ?? {}).filter(([name]) => !runner.form.shows(name)).map(([, text]) => text).join(' '),
      });
    }
    return shown;
  }

  /** The query of the page before, when it was this list. */
  private cameFrom(ctx: Context, address: string): Fields {
    const [path, query] = referer(ctx);
    return path === address ? parsePairs(query) : {};
  }

  /** To the list as it was, with its filters and page, or to the row's page `one` when the admin was there. */
  private back(ctx: Context, resource: Resource, one = ''): PanelResponse {
    const address = ctx.request.url('/' + resource.slug);
    const [path, query] = referer(ctx);
    if (one && path === ctx.request.url(one)) {
      return PanelResponse.redirect(path);
    }
    return PanelResponse.redirect(address + (query && path === address ? '?' + query : ''));
  }

  private async export(ctx: Context, resource: Resource): Promise<PanelResponse> {
    const { request } = ctx;
    const { source, exportLimit } = resource;
    const [which, kind] = [request.arg('export'), request.arg('format', 'csv')];
    if (resource.options.exports === false || !['all', 'page', 'selected'].includes(which) || !Object.hasOwn(EXPORT_TYPES, kind)) {
      throw new Stop(404, 'Page not found', 'The panel has no page with this address.');
    }
    const listing = await Listing.of(resource, request.query);
    const only: Condition[] = which === 'selected' ? [[source.pk, 'in', request.query.ids ?? []]] : [];
    const columns = listing.columns.map((n) => resource.columns[n] as Column);
    const lines = [columns.map((column) => column.label ?? resource.label(column.name))];
    const fileUrl = this.fileUrl(ctx);
    try {
      const { total } = await listing.rows({ page: 1, perPage: 1 }, only);
      if (which !== 'page' && total > exportLimit) {
        throw new Stop(422, 'Too many rows', `The list has ${total} rows, and an export takes at most ${exportLimit}. Filter the list first.`);
      }
      const perPage = which === 'page' ? listing.perPage : 500;
      for (let page = which === 'page' ? listing.page : 1; ; page++) {
        const { rows: found } = await listing.rows({ page, perPage, counted: false }, only);
        const rows = await resource.related(columns, found);
        const labels = await resource.labels(columns, rows);
        for (const row of rows) {
          const line: string[] = [];
          for (const column of columns) {
            line.push(await resource.plain(column, row, labels, fileUrl));
          }
          lines.push(line);
        }
        if (which === 'page' || rows.length < perPage) {
          break;
        }
      }
    } catch (error) {
      if (error instanceof Invalid) {
        throw new Stop(422, 'The export failed', error.message);
      }
      throw error;
    }
    const name = `${resource.slug.replaceAll('/', '-')}-${new Date().toISOString().slice(0, 10)}.${kind}`;
    return new PanelResponse(writeExport(kind, resource.title, lines), 200, [
      ['Content-Type', EXPORT_TYPES[kind] as string],
      ['Content-Disposition', `attachment; filename="${name}"`],
    ]);
  }

  /** The selected rows that still exist. */
  private async chosen(ctx: Context, resource: Resource): Promise<Row[]> {
    const ids = [...new Set(ctx.request.form.ids ?? [])];
    if (ids.length > MAX_SELECTED) {
      throw new Invalid(`Select at most ${MAX_SELECTED} rows.`);
    }
    const rows: Row[] = [];
    for (const id of ids) {
      const row = await resource.source.get(id);
      if (row) {
        rows.push(row);
      }
    }
    if (rows.length === 0) {
      throw new Invalid('Select the rows first.');
    }
    return rows;
  }

  private async act(ctx: Context, resource: Resource, runner: Runner): Promise<PanelResponse> {
    const { request, session } = ctx;
    const { action, form, kind } = runner;
    let one = '';
    let result: string | Redirect | void;
    ctx.dirty = true;
    try {
      const rows = kind === 'grid' ? [] : await this.chosen(ctx, resource);
      if (kind === 'row') {
        if (rows.length > 1) {
          throw new Invalid('This is for one row at a time.');
        }
        one = `/${resource.slug}/${encodeURIComponent(String(rows[0]![resource.source.pk]))}`;
      }
      const reason = rows.map((row) => resource.locked(row)).find(Boolean);
      if (reason) {
        throw new Invalid(reason);
      }
      const values = await form.read(runner.own(request.form), runner.own(request.files), null);
      result = await this.backend.transaction(async () => action.run(rows, values));
    } catch (error) {
      const errors = errorsOf(error);
      if (Object.keys(errors).some((name) => form.shows(name))) {
        return this.list(ctx, resource, { runner, errors });
      }
      session.problem = messageOf(error);
      return this.back(ctx, resource, one);
    }
    const go = typeof result === 'object' ? result : { url: '', message: result ?? '' };
    session.notice = go.message || `${action.label}: done.`;
    return go.url ? PanelResponse.redirect(go.url) : this.back(ctx, resource, one);
  }

  private async reorder(ctx: Context, resource: Resource): Promise<PanelResponse> {
    try {
      if (resource.tree) {
        await resource.arrange(this.backend, ctx.request.value('_order'));
      } else {
        await resource.reorder(this.backend, await this.chosen(ctx, resource), ctx.request.form.ids ?? []);
      }
      ctx.session.notice = 'The order is saved.';
    } catch (error) {
      ctx.session.problem = messageOf(error);
    }
    ctx.dirty = true;
    return this.back(ctx, resource);
  }

  /** Saves one value that was changed in the list, and answers with the new cell. */
  private async inline(ctx: Context, resource: Resource, row: Row): Promise<PanelResponse> {
    const { request } = ctx;
    const [name, move] = [request.value('_inline'), request.value('_move')];
    const n = whole(request.value('_cell'), -1);
    const { kind, inputs } = resource.editors.get(n) ?? { kind: '', inputs: [] };
    let pk: Id;
    try {
      if (kind === 'order' && name === resource.columns[n]?.name && ['up', 'down'].includes(move)) {
        await resource.move(this.backend, row, name, move === 'up');
        return PanelResponse.json({ reload: true });
      }
      if (!inputs.some((input) => input.name === name)) {
        throw new Invalid("This value can't be changed in the list.");
      }
      const sent = request.form[name] ?? [];
      const off = kind.startsWith('switch') && String(sent) === '0';
      ({ pk } = await resource.save(this.backend, this.storage, { [name]: off ? [] : sent }, {}, row, [name]));
    } catch (error) {
      return PanelResponse.json({ message: messageOf(error) }, 422);
    }
    const now = await resource.source.get(pk);
    if (!now) {
      return PanelResponse.json({ reload: true });
    }
    const one = request.url(`/${resource.slug}/${encodeURIComponent(String(pk))}`);
    const labels = await resource.labels([resource.columns[n] as Column], [now]);
    const cell = await resource.cell(n, now, labels, await resource.choices([n], [now]), this.fileUrl(ctx), one);
    return PanelResponse.json({ cell: (await this.look(ctx)).views.render('cell.html', { cell }) });
  }

  private async detail(ctx: Context, resource: Resource, row: Row): Promise<PanelResponse> {
    const path = '/' + resource.slug;
    const pk = String(row[resource.source.pk]);
    const hidden = resource.form.inputs.filter((input) => resource.form.kind(input) === 'password').map((input) => input.name);
    const labels = await resource.labels(resource.details, [row]);
    const free = !resource.locked(row);
    const actions = free ? (await this.actions(ctx, resource)).filter((action) => action.detail && action.kind === 'row') : [];
    const shown = resource.details.filter((column) => !hidden.includes(column.name));
    const fields: Row[] = [];
    for (const column of shown) {
      const value = await resource.text(column, row, labels, this.fileUrl(ctx));
      fields.push({ label: column.label ?? resource.label(column.name), value });
    }
    return this.render(ctx, 'show.html', {
      title: `${resource.title} · ${pk}`,
      back: ctx.request.url(path),
      edit: free ? ctx.editLink(resource, `${path}/${encodeURIComponent(pk)}`) : '',
      id: pk,
      actions,
      scripts: actions.some((action) => (action.cells as Row[]).length > 0),
      fields,
      panels: await relatedView(this, ctx, resource, row, ctx.request.url(`${path}/${encodeURIComponent(pk)}`)),
    }, 200, resource.slug + '/show');
  }

  private async rowForm(ctx: Context, resource: Resource, row: Row | null, errors: Record<string, string> = {}): Promise<PanelResponse> {
    const path = '/' + resource.slug;
    const failed = Object.keys(errors).length > 0;
    const one = row ? `${path}/${encodeURIComponent(String(row[resource.source.pk]))}` : null;
    const { form } = resource;
    const chosen = ctx.request.value('_after') || 'list';
    const following = row ? ((failed ? ctx.request.form._next : ctx.request.query.ids) ?? []) : [];
    const after = AFTER.filter(([value]) => value === 'list' || this.after(ctx, resource, value, one)).map(([value, label]) => ({
      value,
      label,
      selected: value === chosen,
    }));
    const page = {
      title: `${row ? 'Edit' : 'New'} · ${resource.title}`,
      action: ctx.request.url(one ?? path),
      method: row ? 'PUT' : '',
      back: ctx.request.url(path),
      nodes: await form.view(row, failed ? ctx.request.form : null, errors, this.fileUrl(ctx)),
      error: Object.entries(errors).filter(([name]) => !form.shows(name)).map(([, text]) => text).join(' '),
      uploads: form.uploads.length > 0,
      folded: form.folded,
      after: after.length > 1 && following.length === 0 ? after : [],
      following,
      icons: form.inputs.some((input) => form.kind(input) === 'icon'),
    };
    return this.render(ctx, 'form.html', page, failed ? 422 : 200, resource.slug + '/form');
  }

  /** The page a saved form goes on to, or nothing when the admin may not open it. A new row has no path yet. */
  private after(ctx: Context, resource: Resource, wanted: string, one: string | null): string {
    const path = one ?? `/${resource.slug}/0`;
    switch (wanted) {
      case 'create':
        return ctx.createLink(resource);
      case 'view':
        return ctx.link('GET', path);
      case 'edit':
        return ctx.editLink(resource, path);
      default:
        return '';
    }
  }

  private async save(ctx: Context, resource: Resource, row: Row | null, user: User): Promise<PanelResponse> {
    const { request } = ctx;
    const quick = !row && resource.quick.length > 0 && request.value('_quick') ? resource.quick : undefined;
    let saved: { pk: Id; values: Row };
    try {
      saved = await resource.save(this.backend, this.storage, request.form, request.files, row, quick);
    } catch (error) {
      return quick ? this.list(ctx, resource, undefined, errorsOf(error)) : this.rowForm(ctx, resource, row, errorsOf(error));
    }
    const { pk, values } = saved;
    if (row && row.id === user.id && values.password !== undefined && resource.slug === 'auth/users') {
      ctx.session.mark = this.mark({ ...row, ...values }); // Their own password: stay signed in.
    }
    ctx.session.notice = 'Saved.';
    ctx.dirty = true;
    if (quick) {
      return this.back(ctx, resource);
    }
    const path = '/' + resource.slug;
    const following = row ? (request.form._next ?? []) : [];
    for (const [number, other] of following.entries()) {
      const link = ctx.editLink(resource, `${path}/${encodeURIComponent(other)}`);
      if (link && (await resource.source.get(other))) {
        const left = new URLSearchParams(following.slice(number + 1).map((one) => ['ids[]', one])).toString();
        return PanelResponse.redirect(link + (left && '?' + left));
      }
    }
    const after = this.after(ctx, resource, request.value('_after'), `${path}/${encodeURIComponent(String(pk))}`);
    return PanelResponse.redirect(after || request.url(path));
  }

  /** Without `one`, deletes the selected rows. */
  private async remove(ctx: Context, resource: Resource, user: User, one?: [Row]): Promise<PanelResponse> {
    try {
      const rows = one ?? (await this.chosen(ctx, resource));
      if (resource.slug === 'auth/users' && rows.some((row) => row.id === user.id)) {
        throw new Invalid("You can't delete your own account.");
      }
      const count = await resource.remove(this.backend, this.storage, rows);
      ctx.session.notice = count > 1 ? `Deleted ${count} rows.` : 'Deleted.';
    } catch (error) {
      ctx.session.problem = messageOf(error);
    }
    ctx.dirty = true;
    return this.back(ctx, resource);
  }

  // Files

  fileUrl(ctx: Context): (path: string) => string {
    return (path) =>
      isLink(path) ? path : this.storage?.url?.(path) || ctx.request.url('/_files/' + path.split('/').map(encodeURIComponent).join('/'));
  }

  /** An uploaded file without a public address, for admins only. What a browser could run is downloaded. */
  private async file(path: string): Promise<PanelResponse> {
    const hidden = posix.normalize(path.replaceAll('\\', '/')).toLowerCase().startsWith(TRASH.slice(0, -1));
    const data = hidden ? null : ((await this.storage?.read(path)) ?? null);
    if (!data) {
      throw new Stop(404, 'File not found', 'It may have been deleted.');
    }
    const name = path.split('/').at(-1) as string;
    const extension = (name.split('.').at(-1) as string).toLowerCase();
    const known: Record<string, string> = { ...IMAGES, jpeg: 'image/jpeg', pdf: 'application/pdf' };
    const kind = Object.hasOwn(known, extension) ? known[extension] : undefined;
    const headers: [string, string][] = [
      ['Content-Type', kind ?? 'application/octet-stream'],
      ['Content-Disposition', `${kind ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (mark) => '%' + mark.charCodeAt(0).toString(16))}`],
    ];
    if (extension !== 'pdf') {
      headers.push(['Content-Security-Policy', "default-src 'none'; sandbox"]); // Browsers don't show a PDF in a sandbox.
    }
    return new PanelResponse(data, 200, headers);
  }

  // Parts of every page

  /** Keeps the request in the operation log, when the settings want it. */
  private async log(ctx: Context, user: User): Promise<void> {
    const { form, query, files, path, method, ip } = ctx.request;
    const keep = (await ctx.settings()).get('operation_log');
    if (keep === 'off' || (method === 'GET' && keep !== 'all')) {
      return;
    }
    const [resource] = await this.find(path);
    const passwords = (of: Form, before = ''): string[] => of.inputs.filter((input) => of.kind(input) === 'password').map(({ name }) => before + name);
    const hidden = resource ? [...passwords(resource.form), ...[...resource.actions].flatMap(([key, runner]) => passwords(runner.form, key + '.'))] : [];
    hidden.push(...(this.pages.get(path.slice(1))?.secrets ?? []));
    if (path.startsWith('/auth/two-factor')) {
      hidden.push('code', 'recovery_code');
    }
    const raw = method === 'GET' ? query : form;
    const sent: Row = {};
    for (const [name, values] of Object.entries(raw)) {
      if (['_token', '_method', '_state'].includes(name)) {
        continue;
      }
      const keys = raw[`${name}._keys`]; // The names in a field with keys and values.
      const clean = keys ? values.map((value, n) => this.mask.clean(keys[n] ?? '', value)) : values;
      sent[name] = hidden.includes(name) ? MASK : this.mask.clean(name, clean.length === 1 ? clean[0] : clean);
      if (['sql', 'command'].includes(name) && typeof sent[name] === 'string') {
        sent[name] = hiddenIn(sent[name]);
      }
    }
    if (sent.value && this.mask.namesSecret(sent)) {
      sent.value = MASK;
    }
    for (const [name, all] of Object.entries(files)) {
      sent[name] = all.map((file) => file.name).join(', ');
    }
    await (await this.backend.system('operation_log')).create({
      user_id: user.id,
      path: path.slice(0, 255),
      method: method.slice(0, 10),
      ip: ip.slice(0, 255),
      input: JSON.stringify(sent).slice(0, 15_000),
    });
  }

  private async menu(ctx: Context, user: User): Promise<Row[]> {
    const source = await this.backend.system('menu');
    const { rows } = await source.list({ sort: 'order', perPage: 10_000 });
    const roles = await source.related('roles', rows.map((row) => row.id as Id));
    const visible = (row: Row): boolean => {
      if (!row.is_visible || (row.permission && !user.can(row.permission as string))) {
        return false;
      }
      if ((row.uri as string | null)?.replace(/^\/+|\/+$/g, '') === 'auth/history' && !user.isAdministrator) {
        return false;
      }
      const limit = roles.get(String(row.id));
      return user.isAdministrator || !limit || limit.some((role) => user.roleIds.includes(role) || user.inheritedRoles.has(role));
    };
    const level = (parent: Id, above: Id[]): Row[] =>
      rows
        .filter((row) => row.parent_id === parent && !above.includes(row.id as Id) && visible(row))
        .map((row) => {
          const uri = (row.uri as string) ?? '';
          return {
            title: row.title,
            icon: row.icon,
            uri,
            children: level(row.id as Id, [...above, row.id as Id]),
            url: /^https?:\/\//.test(uri) ? uri : ctx.request.url('/' + uri.replace(/^\/+|\/+$/g, '')),
          };
        })
        .filter((item) => item.uri || item.children.length > 0);
    return level(0, []);
  }

  /** The widgets of the top bar. */
  private async topBar(ctx: Context, user: User): Promise<Row> {
    const shown: Row = { left: '', right: '' };
    for (const side of ['left', 'right'] as const) {
      try {
        const content = await this.bar[side]?.(new Visit(ctx, user, this));
        const text = (Array.isArray(content) ? (content as Content[]) : [content]).map(valueOf).join('');
        shown[side] = text && html(text);
      } catch (error) {
        console.error('Super Admin: the top bar failed.', error);
      }
    }
    return shown;
  }

  /** `manual` is the key of the page's user manual. */
  async render(ctx: Context, view: string, page: Row, status = 200, manual = ''): Promise<PanelResponse> {
    const url = (path?: string): string => ctx.request.url(path);
    const look = await this.look(ctx);
    const assets = ctx.request.base + '/_assets';
    const panel = {
      title: (await ctx.settings()).get('title'),
      version: VERSION,
      assets,
      styles: look.urls('css', assets),
      scripts: look.urls('js', assets),
      manual: await shownManual(this, ctx, manual),
      csrf: ctx.session.csrf,
      home: url(),
      setting: url('/auth/setting'),
      two_factor: url('/auth/two-factor'),
      logout: url('/auth/logout'),
      user: ctx.user?.name ?? '',
      avatar: ctx.user && this.storage && ctx.account.avatar ? this.fileUrl(ctx)(ctx.account.avatar as string) : '',
      menu: ctx.user ? await this.menu(ctx, ctx.user) : [],
      notice: ctx.notice,
      problem: ctx.problem,
      navbar: ctx.user ? await this.topBar(ctx, ctx.user) : {},
    };
    return PanelResponse.html(look.views.render(view, { panel, page }), status);
  }

  private async asset(request: PanelRequest): Promise<PanelResponse> {
    const name = request.path.replace('/_assets/', '');
    const [look = '', ...rest] = name.split('/');
    let data: Buffer | null | undefined;
    if (rest.length > 0) {
      data = this.looks.get(look)?.asset(rest.join('/'));
    } else if ((await (this.assets ??= readdir(join(RESOURCES, 'static')))).includes(name)) {
      data = await readFile(join(RESOURCES, 'static', name));
    }
    if (!['GET', 'HEAD'].includes(request.method) || !data) {
      return PanelResponse.text('Not found', 404);
    }
    return new PanelResponse(data, 200, [
      ['Content-Type', TYPES[name.split('.').at(-1) as string] ?? 'application/octet-stream'],
      ['Cache-Control', 'public, max-age=86400'],
      ['X-Content-Type-Options', 'nosniff'],
    ]);
  }
}

function errorsOf(error: unknown): Record<string, string> {
  if (error instanceof Invalid) {
    return error.errors;
  }
  throw error;
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const messageOf = (error: unknown): string => Object.values(errorsOf(error)).join('; ');

const leadsTo = (menu: Row[], url: string): boolean => menu.some((item) => item.url === url || leadsTo(item.children as Row[], url));

const wantsJson = (request: PanelRequest): boolean => (request.headers.accept ?? '').includes('application/json');

/** The path and the query of the page before. */
function referer(ctx: Context): [path: string, query: string] {
  try {
    const { pathname, search } = new URL(ctx.request.headers.referer ?? '', 'http://none');
    return [pathname.replace(/\/+$/, ''), search.slice(1)];
  } catch {
    return ['', ''];
  }
}

/** A total as text. Databases differ in how many digits they give. */
function sumText(value: number | string | null, kind: string): string {
  const [whole = '0', digits = ''] = (typeof value === 'string' ? value : (value ?? 0).toFixed(6)).split('.');
  return kind === 'integer' ? whole : `${whole}.${digits.slice(0, 6).replace(/0+$/, '').padEnd(2, '0')}`;
}
