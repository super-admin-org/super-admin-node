const suite = require('./suite');

// How Hono, Bun and Deno call it.
suite('fetch', (admin) => {
  const panel = admin.fetch('/admin');
  return { send: (path, options) => panel(new Request('http://localhost' + path, options)), stop: () => undefined };
});
