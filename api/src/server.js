const http = require('node:http');
const { handleRequest } = require('./routes/apiRoutes');

const port = Number(process.env.PORT || 3000);

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(err => {
    console.error(err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ erro: 'erro interno' }));
    }
  });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`SmartPack API running on http://0.0.0.0:${port}`);
});
