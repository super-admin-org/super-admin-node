/** The pages of two-factor login, Panel settings and Templates. */
import type { Admin, Context } from './admin';
import { PanelResponse, Stop } from './http';
import { collect } from './manuals';
import { svg } from './qrcode';
import { newSession, same, seconds, verifyPassword } from './security';
import { Invalid } from './source';
import type { Id, Row } from './source';
import { match, newRecoveryCodes, newSecret, setupLink } from './twofactor';

const PENDING_SECONDS = 5 * 60;
const EXPIRED = 'Your login expired. Sign in again.';
const WRONG_CODE = 'The code is not valid. Check that the time on your phone is right and try again.';
/** The values that turn two-factor login off. */
export const OFF = { two_factor_secret: null, two_factor_recovery_codes: null, two_factor_confirmed_at: null, two_factor_step: null };

/** Whether the account finished setting up two-factor login. */
export const isProtected = (row: Row): boolean => Boolean(row.two_factor_secret) && row.two_factor_confirmed_at !== null;

const codesLeft = (row: Row): string[] => JSON.parse((row.two_factor_recovery_codes as string | null) || '[]') as string[];

// The second step of a login

/** Waits for the code of an account whose password was right. */
export function pend(admin: Admin, ctx: Context, row: Row, remember: boolean): PanelResponse {
  ctx.session = newSession({ pending: String(row.id), mark: admin.mark(row), remember, until: seconds() + PENDING_SECONDS });
  ctx.dirty = true;
  return PanelResponse.redirect(ctx.request.url('/auth/two-factor/challenge'));
}

/** The account that the session's login waits for. A new password ends the login, as it ends sessions. */
async function waiting(admin: Admin, { session }: Context): Promise<Row | null> {
  if (!session.pending || seconds() >= session.until) {
    return null;
  }
  const row = await (await admin.backend.system('users')).get(session.pending);
  return row && isProtected(row) && same(admin.mark(row), session.mark) ? row : null;
}

export async function challenge(admin: Admin, ctx: Context): Promise<PanelResponse> {
  const { request } = ctx;
  if (ctx.user) {
    return PanelResponse.redirect(request.url());
  }
  const row = await waiting(admin, ctx);
  if (!row) {
    return toLogin(ctx, ctx.session.pending || request.method === 'POST' ? EXPIRED : '');
  }
  let [error, recoveryError] = ['', ''];
  if (request.method === 'POST') {
    const key = String(row.id);
    const code = request.value('code').trim();
    const recovery = code ? '' : request.value('recovery_code').trim().toLowerCase();
    if (admin.codeThrottle.blocked(key)) {
      const minutes = Math.max(1, Math.ceil(admin.codeThrottle.wait(key) / 60));
      return toLogin(ctx, `Too many wrong codes. Try again in ${minutes} minutes.`);
    }
    admin.codeThrottle.fail(key);
    if (await (recovery ? useRecoveryCode(admin, row, recovery) : checkCode(admin, row, code))) {
      admin.codeThrottle.clear(key);
      const left = `You signed in with a recovery code. ${codesLeft(row).length} left: create new ones under Two-factor login.`;
      ctx.session = newSession({ user: key, mark: ctx.session.mark, remember: ctx.session.remember, notice: recovery ? left : '' });
      ctx.dirty = true;
      return PanelResponse.redirect(request.url());
    }
    [error, recoveryError] = recovery ? ['', 'The recovery code is not valid.'] : [WRONG_CODE, ''];
  }
  const page = {
    title: 'Two-factor login',
    account: row.username,
    action: request.url('/auth/two-factor/challenge'),
    login: request.url('/auth/login'),
    error,
    recovery_error: recoveryError,
  };
  return admin.render(ctx, 'two-factor-challenge.html', page, error || recoveryError ? 422 : 200, 'auth/two-factor/challenge');
}

function toLogin(ctx: Context, problem: string): PanelResponse {
  ctx.session = newSession({ problem });
  ctx.dirty = true;
  return PanelResponse.redirect(ctx.request.url('/auth/login'));
}

/** Each code works once, so that someone who saw it can't use it again. */
async function checkCode(admin: Admin, row: Row, code: string): Promise<boolean> {
  const secret = admin.signer.decrypt((row.two_factor_secret as string | null) ?? '');
  const step = secret ? match(secret, code) : null;
  const last = row.two_factor_step as number | null;
  if (step === null || (last !== null && step <= last)) {
    return false;
  }
  return (await admin.backend.system('users')).swap(row.id as Id, 'two_factor_step', last, step);
}

/** Checks a recovery code and removes it. */
async function useRecoveryCode(admin: Admin, row: Row, code: string): Promise<boolean> {
  const stored = codesLeft(row);
  const digest = admin.signer.digest(code);
  const left = stored.filter((one) => !same(one, digest));
  if (left.length === stored.length) {
    return false;
  }
  const now = JSON.stringify(left);
  if (!(await (await admin.backend.system('users')).swap(row.id as Id, 'two_factor_recovery_codes', row.two_factor_recovery_codes, now))) {
    return false;
  }
  row.two_factor_recovery_codes = now;
  return true;
}

// The admin's own two-factor login

type Errors = { form?: string; code?: string; password?: string };

/** Every admin may open it, whatever their permissions: the panel can require it. */
export async function twoFactor(admin: Admin, ctx: Context): Promise<PanelResponse> {
  const { account, request } = ctx;
  const { path, method } = request;
  const mode = (await ctx.settings()).get('two_factor');
  const own = PanelResponse.redirect(request.url('/auth/two-factor'));
  if (path === '/auth/two-factor/recovery-codes' && method === 'POST') {
    if (!isProtected(account)) {
      return own;
    }
    const password = await wrongPassword(admin, ctx);
    return password ? ownPage(admin, ctx, { password }) : withNewCodes(admin, ctx, {}, 'New recovery codes created. The old ones no longer work.');
  }
  if (path !== '/auth/two-factor') {
    throw new Stop(404, 'Page not found', 'The panel has no page with this address.');
  }
  if (method === 'GET') {
    return ownPage(admin, ctx);
  }
  if (method === 'DELETE') {
    if (!isProtected(account)) {
      return change(admin, ctx, OFF, 'Setup canceled.');
    }
    if (mode === 'required') {
      return ownPage(admin, ctx, { form: "This panel requires two-factor login, so it can't be turned off." });
    }
    const password = await wrongPassword(admin, ctx);
    return password ? ownPage(admin, ctx, { password }) : change(admin, ctx, OFF, 'Two-factor login is off.');
  }
  if (mode === 'off') {
    return ownPage(admin, ctx, { form: 'Two-factor login is off for this panel.' });
  }
  if (isProtected(account)) {
    return own;
  }
  if (method === 'POST') {
    return change(admin, ctx, { ...OFF, two_factor_secret: admin.signer.encrypt(newSecret()) }, '');
  }
  if (!account.two_factor_secret) {
    return own;
  }
  if (!(await checkCode(admin, account, request.value('code')))) {
    return ownPage(admin, ctx, { code: WRONG_CODE });
  }
  return withNewCodes(admin, ctx, { two_factor_confirmed_at: admin.backend.now() }, 'Two-factor login is on.');
}

/** The account's other sessions end when two-factor login goes on or off. This one stays. */
async function save(admin: Admin, ctx: Context, values: Row): Promise<void> {
  await (await admin.backend.system('users')).update(ctx.account.id as Id, values);
  Object.assign(ctx.account, values);
  ctx.session.mark = admin.mark(ctx.account);
  ctx.dirty = true;
}

async function change(admin: Admin, ctx: Context, values: Row, notice: string): Promise<PanelResponse> {
  await save(admin, ctx, values);
  ctx.session.notice = notice;
  return PanelResponse.redirect(ctx.request.url('/auth/two-factor'));
}

/** Shows the codes in the answer itself: the session cookie is not encrypted, so they can't wait there. */
async function withNewCodes(admin: Admin, ctx: Context, values: Row, notice: string): Promise<PanelResponse> {
  const codes = newRecoveryCodes();
  await save(admin, ctx, { ...values, two_factor_recovery_codes: JSON.stringify(codes.map((code) => admin.signer.digest(code))) });
  ctx.notice = notice;
  return ownPage(admin, ctx, {}, codes);
}

/** What is wrong with the password that was sent, or nothing. */
async function wrongPassword(admin: Admin, ctx: Context): Promise<string> {
  const key = String(ctx.account.id);
  if (admin.confirmThrottle.blocked(key)) {
    return 'Too many attempts. Try again in a minute.';
  }
  admin.confirmThrottle.fail(key);
  if (!(await verifyPassword(ctx.request.value('password'), ctx.account.password as string))) {
    return 'The password is incorrect.';
  }
  admin.confirmThrottle.clear(key);
  return '';
}

async function ownPage(admin: Admin, ctx: Context, errors: Errors = {}, codes: string[] = []): Promise<PanelResponse> {
  const { account } = ctx;
  const settings = await ctx.settings();
  const mode = settings.get('two_factor');
  const enabled = isProtected(account);
  const secret = !enabled && mode !== 'off' && account.two_factor_secret ? admin.signer.decrypt(account.two_factor_secret as string) : '';
  const address = ctx.request.url('/auth/two-factor');
  const page = {
    title: 'Two-factor login',
    mode,
    enabled,
    action: address,
    renew: address + '/recovery-codes',
    secret: (secret.match(/.{1,4}/g) ?? []).join(' '),
    qr: secret ? svg(setupLink(admin.twoFactorIssuer || settings.get('title'), account.username as string, secret)) : '',
    codes,
    left: codesLeft(account).length,
    error: errors.form ?? '',
    code_error: errors.code ?? '',
    password_error: errors.password ?? '',
  };
  return admin.render(ctx, 'two-factor.html', page, Object.keys(errors).length > 0 ? 422 : 200, 'auth/two-factor');
}

// The settings of the whole panel

export async function panelSettings(admin: Admin, ctx: Context): Promise<PanelResponse> {
  const { request } = ctx;
  const settings = await ctx.settings();
  const users = await admin.backend.system('users');
  const form = settings.form([...(await collect(admin))].map(([page, { title }]) => [page, title ?? page]));
  let errors: Record<string, string> | undefined;
  if (request.method === 'PUT') {
    try {
      const values = await form.read(request.form, {}, null);
      await admin.backend.transaction(() => settings.saveAll(values));
      ctx.session.notice = 'Panel settings saved.';
      ctx.dirty = true;
      return PanelResponse.redirect(request.url('/auth/panel'));
    } catch (error) {
      if (!(error instanceof Invalid)) {
        throw error;
      }
      errors = error.errors;
    }
  }
  const { total: using } = await users.list({ filters: [['two_factor_confirmed_at', '!=', null]], perPage: 1 });
  const page = {
    title: 'Panel settings',
    action: request.url('/auth/panel'),
    method: 'PUT',
    back: '',
    after: [],
    following: [],
    nodes: await form.view(settings.row(), errors ? request.form : null, errors ?? {}, String),
    error: errors?._form ?? '',
    note: `${using} of ${await users.count()} admins use two-factor login.`,
  };
  return admin.render(ctx, 'form.html', page, errors ? 422 : 200, 'auth/panel');
}

export async function templates(admin: Admin, ctx: Context): Promise<PanelResponse> {
  const { method } = ctx.request;
  const settings = await ctx.settings();
  const address = ctx.request.url('/auth/templates');
  const fallback = settings.defaults.template as string;
  let error = '';
  if (method !== 'GET') {
    const name = method === 'DELETE' ? '' : ctx.request.value('template');
    const chosen = admin.looks.get(name || (method === 'DELETE' ? fallback : ''));
    if (chosen) {
      await settings.save('template', name);
      ctx.session.notice = `Template ${name ? 'switched' : 'reset'} to ${chosen.label}.`;
      ctx.dirty = true;
      return PanelResponse.redirect(address);
    }
    error = "This template isn't installed.";
  }
  const active = await admin.look(ctx);
  const page = {
    title: 'Templates',
    error,
    action: address,
    stored: admin.looks.has(settings.stored.get('template') ?? ''),
    change: ctx.may('PUT', '/auth/templates'),
    reset: ctx.may('DELETE', '/auth/templates'),
    templates: [...admin.looks.values()].map((one) => ({
      name: one.name,
      label: one.label,
      description: one.description,
      framework: one.framework,
      swatches: one.swatches,
      active: one === active,
      default: one.name === fallback,
    })),
  };
  return admin.render(ctx, 'templates.html', page, error ? 422 : 200, 'auth/templates');
}
