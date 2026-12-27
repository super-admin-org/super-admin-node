const Koa = require('koa');
const { createServer } = require('node:http');
const suite = require('./suite');

suite('koa', (admin) => {
  const app = new Koa();
  app.use(admin.koa('/admin'));
  app.use((ctx) => {
    ctx.body = 'the application';
  });
  return suite.listen(createServer(app.callback()));
});
