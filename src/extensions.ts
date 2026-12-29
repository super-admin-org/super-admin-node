/** The page Extensions: what the application added with `admin.extend`, and a button that adds its menu items and permissions. */
import type { Admin, Context } from './admin';
import { PanelResponse } from './http';
import type { Row } from './source';
import { addItems, itemsOf, missingItems } from './system';
import { missing } from './tools';

const ADDRESS = '/auth/extensions';

export async function extensionsPage(admin: Admin, ctx: Context, rest: string[]): Promise<PanelResponse> {
  const { method } = ctx.request;
  if (rest.length > 0) {
    const found = rest.length === 1 && method === 'POST' ? admin.extensions.find((one) => one.name === rest[0]) : undefined;
    if (!found) {
      throw missing();
    }
    await admin.backend.transaction(async () => addItems(admin, await itemsOf(admin, found.slugs)));
    ctx.session.notice = `Imported ${found.title}. Give its permission to the roles that use it.`;
    ctx.dirty = true;
    return PanelResponse.redirect(ctx.request.url(ADDRESS));
  }
  if (method !== 'GET') {
    throw missing();
  }
  const shown: Row[] = [];
  for (const { name, title, description, slugs } of admin.extensions) {
    const items = await itemsOf(admin, slugs);
    const absent = await missingItems(admin, items);
    shown.push({
      title, description, menu: items.length, permissions: new Set(items.flatMap((item) => item.permission?.slug ?? [])).size,
      missing: absent.items.length + absent.permissions.size, url: items.map((item) => ctx.link('GET', '/' + item.slug)).find(Boolean) ?? '',
      action: ctx.link('POST', `${ADDRESS}/${name}`),
    });
  }
  return admin.render(ctx, 'extensions.html', { title: 'Extensions', extensions: shown }, 200, 'auth/extensions');
}
