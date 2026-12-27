const { createServer } = require('node:http');
const suite = require('./suite');

suite('node', (admin) => {
  const panel = admin.node('/admin');
  return suite.listen(createServer((request, response) => panel(request, response, () => response.end('the application'))));
});
