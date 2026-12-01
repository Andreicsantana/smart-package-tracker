const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const port = Number(process.env.PORT || 3000);
const dbPath = process.env.DB_PATH || path.join(__dirname, 'smartpack.db');
const frontendPath = path.join(__dirname, '..', 'frontend', 'index.html');

const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    active INTEGER NOT NULL DEFAULT 1,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    max_temp_c REAL NOT NULL DEFAULT 0,
    max_hum_pct REAL NOT NULL DEFAULT 0,
    max_tilt_deg REAL NOT NULL DEFAULT 0,
    max_accel_g REAL NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    rtc_timestamp TEXT NOT NULL,
    type TEXT NOT NULL,
    value TEXT NOT NULL,
    level TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS telemetry (
    order_id TEXT PRIMARY KEY,
    wifi_connected INTEGER NOT NULL DEFAULT 1,
    sd_ok INTEGER NOT NULL DEFAULT 0,
    dht_ok INTEGER NOT NULL DEFAULT 0,
    rtc_ok INTEGER NOT NULL DEFAULT 0,
    mpu_ok INTEGER NOT NULL DEFAULT 0,
    rtc_timestamp TEXT NOT NULL DEFAULT '',
    temp_c REAL,
    hum_pct REAL,
    tilt_deg REAL NOT NULL DEFAULT 0,
    accel_g REAL NOT NULL DEFAULT 1,
    led INTEGER NOT NULL DEFAULT 0,
    buzzer INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
`);

function cleanOrderId(raw) {
  const cleaned = String(raw || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
  return cleaned || 'PED-0001';
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function ensureOrder(orderId) {
  const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (existing) return existing;
  const now = Date.now();
  db.prepare('INSERT INTO orders (id, active, started_at) VALUES (?, 1, ?)').run(orderId, now);
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
}

function getLatestOrderId() {
  const row = db.prepare('SELECT id FROM orders ORDER BY active DESC, started_at DESC LIMIT 1').get();
  return row ? row.id : 'PED-0001';
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/relatorio')) {
    try {
      const html = fs.readFileSync(frontendPath, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch {
      return sendJson(res, 404, { erro: 'frontend não encontrado' });
    }
  }

  if (req.method === 'GET' && pathname === '/api/pedidos') {
    const rows = db.prepare('SELECT id, active, started_at, finished_at, max_temp_c, max_hum_pct, max_tilt_deg, max_accel_g FROM orders ORDER BY started_at DESC').all();
    return sendJson(res, 200, rows);
  }

  if (req.method === 'GET' && pathname === '/api/status') {
    const orderId = url.searchParams.get('pedido') ? cleanOrderId(url.searchParams.get('pedido')) : getLatestOrderId();
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    const tel = db.prepare('SELECT * FROM telemetry WHERE order_id = ?').get(orderId);
    const isFresh = tel && (Date.now() - tel.updated_at) < 15000;

    return sendJson(res, 200, {
      pedido_id: orderId,
      entrega_ativa: order ? Boolean(order.active) : false,
      wifi_conectado: Boolean(isFresh),
      sd_ok: tel ? Boolean(tel.sd_ok) : false,
      dht_ok: tel ? Boolean(tel.dht_ok) : false,
      rtc_ok: tel ? Boolean(tel.rtc_ok) : false,
      mpu_ok: tel ? Boolean(tel.mpu_ok) : false,
      rtc_timestamp: tel ? tel.rtc_timestamp : '',
      sensores: {
        temperatura_c: tel ? tel.temp_c : null,
        umidade_pct: tel ? tel.hum_pct : null,
        inclinacao_graus: tel ? tel.tilt_deg : 0,
        aceleracao_g: tel ? tel.accel_g : 1
      },
      atuadores: {
        led: tel ? Boolean(tel.led) : false,
        buzzer: tel ? Boolean(tel.buzzer) : false
      }
    });
  }

  if (req.method === 'POST' && pathname === '/api/entrega/iniciar') {
    const body = await readBody(req);
    const orderId = cleanOrderId(body.pedido_id);
    const now = Date.now();
    db.prepare('UPDATE orders SET active = 0, finished_at = CASE WHEN finished_at = 0 THEN ? ELSE finished_at END WHERE active = 1 AND id != ?').run(now, orderId);
    const existing = db.prepare('SELECT id FROM orders WHERE id = ?').get(orderId);
    if (existing) {
      db.prepare('UPDATE orders SET active = 1, finished_at = 0 WHERE id = ?').run(orderId);
    } else {
      db.prepare('INSERT INTO orders (id, active, started_at) VALUES (?, 1, ?)').run(orderId, now);
    }
    return sendJson(res, 200, { ok: true, pedido_id: orderId, arquivo: `/pedidos/${orderId}.csv` });
  }

  if (req.method === 'POST' && pathname === '/api/entrega/finalizar') {
    const body = await readBody(req);
    const orderId = body.pedido_id ? cleanOrderId(body.pedido_id) : getLatestOrderId();
    db.prepare('UPDATE orders SET active = 0, finished_at = ? WHERE id = ?').run(Date.now(), orderId);
    return sendJson(res, 200, { ok: true, pedido_id: orderId });
  }

  if (req.method === 'POST' && pathname === '/api/telemetry') {
    const body = await readBody(req);
    const orderId = cleanOrderId(body.pedido_id);
    ensureOrder(orderId);

    const s = body.sensores || {};
    const a = body.atuadores || {};
    const temp = typeof s.temperatura_c === 'number' ? s.temperatura_c : null;
    const hum = typeof s.umidade_pct === 'number' ? s.umidade_pct : null;
    const tilt = typeof s.inclinacao_graus === 'number' ? s.inclinacao_graus : 0;
    const accel = typeof s.aceleracao_g === 'number' ? s.aceleracao_g : 1;

    db.prepare(`
      INSERT INTO telemetry (order_id, wifi_connected, sd_ok, dht_ok, rtc_ok, mpu_ok, rtc_timestamp, temp_c, hum_pct, tilt_deg, accel_g, led, buzzer, updated_at)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_id) DO UPDATE SET
        wifi_connected = 1,
        sd_ok = excluded.sd_ok,
        dht_ok = excluded.dht_ok,
        rtc_ok = excluded.rtc_ok,
        mpu_ok = excluded.mpu_ok,
        rtc_timestamp = excluded.rtc_timestamp,
        temp_c = excluded.temp_c,
        hum_pct = excluded.hum_pct,
        tilt_deg = excluded.tilt_deg,
        accel_g = excluded.accel_g,
        led = excluded.led,
        buzzer = excluded.buzzer,
        updated_at = excluded.updated_at
    `).run(
      orderId,
      body.sd_ok ? 1 : 0,
      body.dht_ok ? 1 : 0,
      body.rtc_ok ? 1 : 0,
      body.mpu_ok ? 1 : 0,
      String(body.rtc_timestamp || ''),
      temp,
      hum,
      tilt,
      accel,
      a.led ? 1 : 0,
      a.buzzer ? 1 : 0,
      Date.now()
    );

    db.prepare(`
      UPDATE orders SET
        active = ?,
        max_temp_c = MAX(max_temp_c, COALESCE(?, 0)),
        max_hum_pct = MAX(max_hum_pct, COALESCE(?, 0)),
        max_tilt_deg = MAX(max_tilt_deg, ?),
        max_accel_g = MAX(max_accel_g, ?)
      WHERE id = ?
    `).run(body.entrega_ativa ? 1 : 0, temp, hum, tilt, accel, orderId);

    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/eventos') {
    const body = await readBody(req);
    const orderId = cleanOrderId(body.pedido_id);
    ensureOrder(orderId);
    const list = Array.isArray(body.eventos) ? body.eventos : [body];
    const insert = db.prepare('INSERT INTO events (order_id, event_seq, rtc_timestamp, type, value, level, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const exists = db.prepare('SELECT id FROM events WHERE order_id = ? AND event_seq = ? AND rtc_timestamp = ? AND type = ?');
    const now = Date.now();
    for (const ev of list) {
      const seq = Number(ev.id || 0);
      const ts = String(ev.timestamp || '');
      const tp = String(ev.tipo || '');
      if (!tp) continue;
      if (!exists.get(orderId, seq, ts, tp)) {
        insert.run(orderId, seq, ts, tp, String(ev.valor || ''), String(ev.nivel || 'INFO'), now);
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/eventos') {
    const orderId = cleanOrderId(url.searchParams.get('pedido') || getLatestOrderId());
    const rows = db.prepare('SELECT event_seq AS id, rtc_timestamp AS timestamp, type AS tipo, value AS valor, level AS nivel FROM events WHERE order_id = ? ORDER BY id ASC').all(orderId);
    return sendJson(res, 200, rows);
  }

  if (req.method === 'GET' && pathname === '/api/relatorio') {
    const orderId = cleanOrderId(url.searchParams.get('id') || getLatestOrderId());
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order) {
      return sendJson(res, 404, { erro: 'pedido não encontrado' });
    }
    const evs = db.prepare('SELECT event_seq AS id, rtc_timestamp AS timestamp, type AS tipo, value AS valor, level AS nivel FROM events WHERE order_id = ? ORDER BY id ASC').all(orderId);
    const alerts = evs.filter(e => e.nivel !== 'INFO').length;
    return sendJson(res, 200, {
      pedido_id: orderId,
      entrega_ativa: Boolean(order.active),
      started_at: order.started_at,
      finished_at: order.finished_at,
      total_eventos: evs.length,
      total_alertas: alerts,
      temp_max_c: order.max_temp_c || null,
      hum_max_pct: order.max_hum_pct || null,
      tilt_max_deg: order.max_tilt_deg || 0,
      pico_impacto_g: order.max_accel_g || 0,
      eventos: evs
    });
  }

  return sendJson(res, 404, { erro: 'rota inexistente' });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`SmartPack API running on http://0.0.0.0:${port}`);
});
