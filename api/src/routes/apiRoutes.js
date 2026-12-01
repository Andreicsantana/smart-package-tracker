const fs = require('node:fs');
const path = require('node:path');
const orderService = require('../services/orderService');
const { sendJson, sendCorsPreflight, readJsonBody } = require('../utils/http');

const frontendDir = path.join(__dirname, '..', '..', '..', 'frontend');

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

function serveStaticFile(res, relativePath) {
  const safePath = path.normalize(relativePath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(frontendDir, safePath);
  if (!fullPath.startsWith(frontendDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    return false;
  }
  const ext = path.extname(fullPath);
  res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
  fs.createReadStream(fullPath).pipe(res);
  return true;
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    return sendCorsPreflight(res);
  }

  if (req.method === 'GET' && !pathname.startsWith('/api/')) {
    const target = (pathname === '/' || pathname === '/relatorio') ? 'index.html' : pathname.slice(1);
    if (serveStaticFile(res, target)) return;
    return sendJson(res, 404, { erro: 'arquivo não encontrado' });
  }

  if (req.method === 'GET' && pathname === '/api/pedidos') {
    return sendJson(res, 200, orderService.listOrders());
  }

  if (req.method === 'GET' && pathname === '/api/status') {
    return sendJson(res, 200, orderService.getStatus(url.searchParams.get('pedido')));
  }

  if (req.method === 'POST' && pathname === '/api/entrega/iniciar') {
    const body = await readJsonBody(req);
    const orderId = orderService.startOrder(body.pedido_id);
    return sendJson(res, 200, { ok: true, pedido_id: orderId, arquivo: `/pedidos/${orderId}.csv` });
  }

  if (req.method === 'POST' && pathname === '/api/entrega/finalizar') {
    const body = await readJsonBody(req);
    const orderId = orderService.finishOrder(body.pedido_id);
    return sendJson(res, 200, { ok: true, pedido_id: orderId });
  }

  if (req.method === 'POST' && pathname === '/api/telemetry') {
    const body = await readJsonBody(req);
    orderService.saveTelemetry(body);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/eventos') {
    const body = await readJsonBody(req);
    orderService.saveEvents(body);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/eventos') {
    return sendJson(res, 200, orderService.getEvents(url.searchParams.get('pedido')));
  }

  if (req.method === 'GET' && pathname === '/api/relatorio') {
    const report = orderService.getReport(url.searchParams.get('id'));
    if (!report) return sendJson(res, 404, { erro: 'pedido não encontrado' });
    return sendJson(res, 200, report);
  }

  return sendJson(res, 404, { erro: 'rota inexistente' });
}

module.exports = { handleRequest };
