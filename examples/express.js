// node examples/express.js, then http://127.0.0.1:3000/admin (admin / admin)
const express = require('express');
const { LogFile, install } = require('..');
const { admin, migrate, scheduling, site } = require('./admin');

async function main() {
  await migrate();
  await install(admin, { password: 'admin' }); // In production, run `npx super-admin install` instead.
  const log = new LogFile('demo_logs');
  const app = (site.app = express());
  app.use((request, response, next) => {
    response.on('finish', () => log.info(`${request.method} ${request.originalUrl} ${response.statusCode}`));
    next();
  });
  app.use('/admin', admin.express());
  app.get('/', (_request, response) => response.redirect('/admin'));
  scheduling.start();
  app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1');
}

main();
