const express = require('express');
const { createServer } = require('node:http');
const suite = require('./suite');

suite('express', (admin) => {
  const app = express();
  app.use('/admin', admin.express());
  app.get('/', (_request, response) => response.send('the application'));
  return suite.listen(createServer(app));
});
