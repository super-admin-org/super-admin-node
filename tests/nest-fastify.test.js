require('reflect-metadata');
const { Controller, Get, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { FastifyAdapter } = require('@nestjs/platform-fastify');
const suite = require('./suite');

class AppController {
  home() {
    return 'the application';
  }
}
Get()(AppController.prototype, 'home', Object.getOwnPropertyDescriptor(AppController.prototype, 'home'));
Controller()(AppController);
class AppModule {}
Module({ controllers: [AppController] })(AppModule);

suite('nest on fastify', async (admin) => {
  const app = await NestFactory.create(AppModule, new FastifyAdapter(), { logger: false });
  await app.register(admin.fastify(), { prefix: '/admin' });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return suite.listen(app.getHttpServer());
});
