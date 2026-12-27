/** The routes of an application, whatever framework serves it. */

export interface Route {
  /** Empty for every method. */
  methods: string[];
  path: string;
  name: string;
  handler: string;
}

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Reads an Express application or router, a router of Koa, or a list of `{ method, path, name, handler }`, as Fastify's onRoute gives. */
export function routesOf(application: any): Route[] {
  if (Array.isArray(application)) {
    return application.map((one) => ({
      methods: methodsOf([one.methods ?? one.method ?? []].flat()), path: String(one.path ?? one.url ?? ''), name: String(one.name ?? ''),
      handler: nameOf(one.handler),
    }));
  }
  const stack = stackOf(application);
  if (!stack) {
    throw new Error('Super Admin: routes of Helpers returns an Express application, a router of Koa, or a list of { method, path }.');
  }
  return read(stack, '');
}

function stackOf(application: any): any[] | null {
  if (Array.isArray(application?.stack)) {
    return application.stack;
  }
  try {
    const router = application?._router ?? application?.router; // Express 4 and 5. In 4, `router` throws.
    return Array.isArray(router?.stack) ? router.stack : typeof application?.use === 'function' && typeof application.handle === 'function' ? [] : null;
  } catch {
    return [];
  }
}

function read(stack: any[], prefix: string): Route[] {
  return stack.flatMap((layer): Route[] => {
    if (Array.isArray(layer.methods)) { // Koa.
      return [{ methods: methodsOf(layer.methods), path: String(layer.path), name: String(layer.name ?? ''), handler: nameOf(layer.stack?.at(-1)) }];
    }
    if (layer.route) {
      const { path, stack: handlers = [], methods = {} } = layer.route;
      // app.all() names every method there is.
      const names = methods._all || (methods.trace && METHODS.every((name) => methods[name.toLowerCase()])) ? [] : methodsOf(Object.keys(methods).map((name) => name.toUpperCase()));
      return [path].flat().map((one) => ({ methods: names, path: prefix + String(one), name: '', handler: nameOf(handlers.at(-1)?.handle) }));
    }
    return Array.isArray(layer.handle?.stack) ? read(layer.handle.stack, prefix + mountOf(layer)) : [];
  });
}

/** Where a router is mounted. Express 5 doesn't keep it. */
function mountOf(layer: any): string {
  if (layer.regexp instanceof RegExp) {
    return layer.regexp.fast_slash ? '' : layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replaceAll('\\/', '/').replace(/\(\?:\(\[\^\/\]\+\?\)\)/g, ':…');
  }
  return layer.slash ? '' : '/…';
}

function methodsOf(names: string[]): string[] {
  const place = (name: string): number => (METHODS.includes(name) ? METHODS.indexOf(name) : 9);
  return names.map((name) => String(name).toUpperCase()).filter((name) => name !== 'HEAD' && name !== 'OPTIONS').sort((a, b) => place(a) - place(b));
}

const nameOf = (handler: any): string => (typeof handler === 'string' ? handler : (handler?.name ?? ''));
