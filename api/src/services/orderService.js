const db = require('../db/database');
const { cleanOrderId } = require('../utils/http');

function ensureOrder(orderId) {
  const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (existing) return existing;
  db.prepare('INSERT INTO orders (id, active, started_at) VALUES (?, 1, ?)').run(orderId, Date.now());
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
}

function getLatestOrderId() {
  const row = db.prepare('SELECT id FROM orders ORDER BY active DESC, started_at DESC LIMIT 1').get();
  return row ? row.id : 'PED-0001';
}

function listOrders() {
  return db
    .prepare('SELECT id, active, started_at, finished_at, max_temp_c, max_hum_pct, max_tilt_deg, max_accel_g FROM orders ORDER BY started_at DESC')
    .all();
}

function startOrder(rawOrderId) {
  const orderId = cleanOrderId(rawOrderId);
  const now = Date.now();
  db.prepare('UPDATE orders SET active = 0, finished_at = CASE WHEN finished_at = 0 THEN ? ELSE finished_at END WHERE active = 1 AND id != ?').run(now, orderId);
  const existing = db.prepare('SELECT id FROM orders WHERE id = ?').get(orderId);
  if (existing) {
    db.prepare('UPDATE orders SET active = 1, finished_at = 0 WHERE id = ?').run(orderId);
  } else {
    db.prepare('INSERT INTO orders (id, active, started_at) VALUES (?, 1, ?)').run(orderId, now);
  }
  return orderId;
}

function finishOrder(rawOrderId) {
  const orderId = rawOrderId ? cleanOrderId(rawOrderId) : getLatestOrderId();
  db.prepare('UPDATE orders SET active = 0, finished_at = ? WHERE id = ?').run(Date.now(), orderId);
  return orderId;
}

function getStatus(rawOrderId) {
  const orderId = rawOrderId ? cleanOrderId(rawOrderId) : getLatestOrderId();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  const tel = db.prepare('SELECT * FROM telemetry WHERE order_id = ?').get(orderId);
  const isFresh = tel && (Date.now() - tel.updated_at) < 15000;

  return {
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
  };
}

function saveTelemetry(payload) {
  const orderId = cleanOrderId(payload.pedido_id);
  ensureOrder(orderId);

  const sensors = payload.sensores || {};
  const actuators = payload.atuadores || {};
  const temp = typeof sensors.temperatura_c === 'number' ? sensors.temperatura_c : null;
  const hum = typeof sensors.umidade_pct === 'number' ? sensors.umidade_pct : null;
  const tilt = typeof sensors.inclinacao_graus === 'number' ? sensors.inclinacao_graus : 0;
  const accel = typeof sensors.aceleracao_g === 'number' ? sensors.aceleracao_g : 1;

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
    payload.sd_ok ? 1 : 0,
    payload.dht_ok ? 1 : 0,
    payload.rtc_ok ? 1 : 0,
    payload.mpu_ok ? 1 : 0,
    String(payload.rtc_timestamp || ''),
    temp,
    hum,
    tilt,
    accel,
    actuators.led ? 1 : 0,
    actuators.buzzer ? 1 : 0,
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
  `).run(payload.entrega_ativa ? 1 : 0, temp, hum, tilt, accel, orderId);
}

function saveEvents(payload) {
  const orderId = cleanOrderId(payload.pedido_id);
  ensureOrder(orderId);
  const list = Array.isArray(payload.eventos) ? payload.eventos : [payload];
  const insertStmt = db.prepare('INSERT INTO events (order_id, event_seq, rtc_timestamp, type, value, level, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const existsStmt = db.prepare('SELECT id FROM events WHERE order_id = ? AND event_seq = ? AND rtc_timestamp = ? AND type = ?');
  const now = Date.now();

  for (const ev of list) {
    const seq = Number(ev.id || 0);
    const ts = String(ev.timestamp || '');
    const type = String(ev.tipo || '');
    if (!type) continue;
    if (!existsStmt.get(orderId, seq, ts, type)) {
      insertStmt.run(orderId, seq, ts, type, String(ev.valor || ''), String(ev.nivel || 'INFO'), now);
    }
  }
}

function getEvents(rawOrderId) {
  const orderId = cleanOrderId(rawOrderId || getLatestOrderId());
  return db
    .prepare('SELECT event_seq AS id, rtc_timestamp AS timestamp, type AS tipo, value AS valor, level AS nivel FROM events WHERE order_id = ? ORDER BY id ASC')
    .all(orderId);
}

function getReport(rawOrderId) {
  const orderId = cleanOrderId(rawOrderId || getLatestOrderId());
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order) return null;

  const events = getEvents(orderId);
  const alerts = events.filter(e => e.nivel !== 'INFO').length;

  return {
    pedido_id: orderId,
    entrega_ativa: Boolean(order.active),
    started_at: order.started_at,
    finished_at: order.finished_at,
    total_eventos: events.length,
    total_alertas: alerts,
    temp_max_c: order.max_temp_c || null,
    hum_max_pct: order.max_hum_pct || null,
    tilt_max_deg: order.max_tilt_deg || 0,
    pico_impacto_g: order.max_accel_g || 0,
    eventos: events
  };
}

module.exports = {
  listOrders,
  startOrder,
  finishOrder,
  getStatus,
  saveTelemetry,
  saveEvents,
  getEvents,
  getReport
};
