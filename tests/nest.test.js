require('reflect-metadata');
const { Controller, Get, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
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

suite('nest', async (admin) => {
  const app = await NestFactory.create(AppModule, { logger: false });
  app.use('/admin', admin.express());
  await app.init();
  return suite.listen(app.getHttpServer());
});
