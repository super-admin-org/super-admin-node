const express = require('express');
const { createServer } = require('node:http');
const suite = require('./suite');

// The application's own body parser read the form before the panel.
suite('express with a body parser', (admin) => {
  const app = express();
  app.use(express.json(), express.urlencoded({ extended: true, limit: '4mb' }));
  app.use('/admin', admin.express());
  app.get('/', (_request, response) => response.send('the application'));
  return suite.listen(createServer(app));
});
