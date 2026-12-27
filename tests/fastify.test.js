const fastify = require('fastify');
const suite = require('./suite');

suite('fastify', async (admin) => {
  const app = fastify();
  app.register(admin.fastify(), { prefix: '/admin' });
  app.get('/', async () => 'the application');
  await app.ready();
  return suite.listen(app.server);
});
