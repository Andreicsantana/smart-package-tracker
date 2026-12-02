import { getStore } from '@netlify/blobs';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function cleanOrderId(raw) {
  const cleaned = String(raw || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
  return cleaned || 'PED-0001';
}

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders
    }
  });
}

async function readJson(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

async function getOrder(store, orderId) {
  return await store.get(`orders/${orderId}`, { type: 'json' });
}

async function saveOrder(store, order) {
  await store.setJSON(`orders/${order.id}`, order);
}

async function ensureOrder(store, orderId) {
  const existing = await getOrder(store, orderId);
  if (existing) return existing;
  const order = {
    id: orderId,
    active: true,
    started_at: Date.now(),
    finished_at: 0,
    max_temp_c: 0,
    max_hum_pct: 0,
    max_tilt_deg: 0,
    max_accel_g: 0,
    events: []
  };
  await saveOrder(store, order);
  return order;
}

async function getLatestOrderId(store) {
  const latest = await store.get('latest_order');
  return latest ? cleanOrderId(latest) : 'PED-0001';
}

export default async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const url = new URL(req.url);
  const pathname = url.pathname;
  const store = getStore('smartpack');

  if (req.method === 'GET' && pathname === '/api/pedidos') {
    const { blobs } = await store.list({ prefix: 'orders/' });
    const list = [];
    for (const item of blobs) {
      const order = await store.get(item.key, { type: 'json' });
      if (order) {
        list.push({
          id: order.id,
          active: order.active,
          started_at: order.started_at,
          finished_at: order.finished_at,
          max_temp_c: order.max_temp_c,
          max_hum_pct: order.max_hum_pct,
          max_tilt_deg: order.max_tilt_deg,
          max_accel_g: order.max_accel_g
        });
      }
    }
    list.sort((a, b) => (b.started_at || 0) - (a.started_at || 0));
    return jsonResponse(200, list);
  }

  if (req.method === 'GET' && pathname === '/api/status') {
    const orderId = url.searchParams.get('pedido')
      ? cleanOrderId(url.searchParams.get('pedido'))
      : await getLatestOrderId(store);
    const order = await getOrder(store, orderId);
    const tel = await store.get(`telemetry/${orderId}`, { type: 'json' });
    const isFresh = tel && (Date.now() - (tel.updated_at || 0)) < 15000;

    return jsonResponse(200, {
      pedido_id: orderId,
      entrega_ativa: order ? Boolean(order.active) : false,
      wifi_conectado: Boolean(isFresh),
      sd_ok: tel ? Boolean(tel.sd_ok) : false,
      dht_ok: tel ? Boolean(tel.dht_ok) : false,
      rtc_ok: tel ? Boolean(tel.rtc_ok) : false,
      mpu_ok: tel ? Boolean(tel.mpu_ok) : false,
      rtc_timestamp: tel ? (tel.rtc_timestamp || '') : '',
      sensores: {
        temperatura_c: tel ? tel.temp_c : null,
        umidade_pct: tel ? tel.hum_pct : null,
        inclinacao_graus: tel ? (tel.tilt_deg || 0) : 0,
        aceleracao_g: tel ? (tel.accel_g || 1) : 1
      },
      atuadores: {
        led: tel ? Boolean(tel.led) : false,
        buzzer: tel ? Boolean(tel.buzzer) : false
      }
    });
  }

  if (req.method === 'POST' && pathname === '/api/entrega/iniciar') {
    const body = await readJson(req);
    const orderId = cleanOrderId(body.pedido_id);
    const order = await ensureOrder(store, orderId);
    order.active = true;
    order.finished_at = 0;
    await saveOrder(store, order);
    await store.set('latest_order', orderId);
    return jsonResponse(200, { ok: true, pedido_id: orderId, arquivo: `/pedidos/${orderId}.csv` });
  }

  if (req.method === 'POST' && pathname === '/api/entrega/finalizar') {
    const body = await readJson(req);
    const orderId = body.pedido_id ? cleanOrderId(body.pedido_id) : await getLatestOrderId(store);
    const order = await ensureOrder(store, orderId);
    order.active = false;
    order.finished_at = Date.now();
    await saveOrder(store, order);
    return jsonResponse(200, { ok: true, pedido_id: orderId });
  }

  if (req.method === 'POST' && pathname === '/api/telemetry') {
    const body = await readJson(req);
    const orderId = cleanOrderId(body.pedido_id);
    const order = await ensureOrder(store, orderId);
    await store.set('latest_order', orderId);

    const sensors = body.sensores || {};
    const actuators = body.atuadores || {};
    const temp = typeof sensors.temperatura_c === 'number' ? sensors.temperatura_c : null;
    const hum = typeof sensors.umidade_pct === 'number' ? sensors.umidade_pct : null;
    const tilt = typeof sensors.inclinacao_graus === 'number' ? sensors.inclinacao_graus : 0;
    const accel = typeof sensors.aceleracao_g === 'number' ? sensors.aceleracao_g : 1;

    await store.setJSON(`telemetry/${orderId}`, {
      sd_ok: Boolean(body.sd_ok),
      dht_ok: Boolean(body.dht_ok),
      rtc_ok: Boolean(body.rtc_ok),
      mpu_ok: Boolean(body.mpu_ok),
      rtc_timestamp: String(body.rtc_timestamp || ''),
      temp_c: temp,
      hum_pct: hum,
      tilt_deg: tilt,
      accel_g: accel,
      led: Boolean(actuators.led),
      buzzer: Boolean(actuators.buzzer),
      updated_at: Date.now()
    });

    order.active = Boolean(body.entrega_ativa);
    if (temp !== null) order.max_temp_c = Math.max(order.max_temp_c || 0, temp);
    if (hum !== null) order.max_hum_pct = Math.max(order.max_hum_pct || 0, hum);
    order.max_tilt_deg = Math.max(order.max_tilt_deg || 0, tilt);
    order.max_accel_g = Math.max(order.max_accel_g || 0, accel);
    await saveOrder(store, order);

    return jsonResponse(200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/eventos') {
    const body = await readJson(req);
    const orderId = cleanOrderId(body.pedido_id);
    const order = await ensureOrder(store, orderId);
    await store.set('latest_order', orderId);

    const incoming = Array.isArray(body.eventos) ? body.eventos : [body];
    if (!Array.isArray(order.events)) order.events = [];

    for (const ev of incoming) {
      const id = Number(ev.id || 0);
      const timestamp = String(ev.timestamp || '');
      const tipo = String(ev.tipo || '');
      if (!tipo) continue;
      const duplicate = order.events.some(x => x.id === id && x.timestamp === timestamp && x.tipo === tipo);
      if (!duplicate) {
        order.events.push({
          id,
          timestamp,
          tipo,
          valor: String(ev.valor || ''),
          nivel: String(ev.nivel || 'INFO')
        });
      }
    }

    await saveOrder(store, order);
    return jsonResponse(200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/eventos') {
    const orderId = cleanOrderId(url.searchParams.get('pedido') || await getLatestOrderId(store));
    const order = await getOrder(store, orderId);
    return jsonResponse(200, order && Array.isArray(order.events) ? order.events : []);
  }

  if (req.method === 'GET' && pathname === '/api/relatorio') {
    const orderId = cleanOrderId(url.searchParams.get('id') || await getLatestOrderId(store));
    const order = await getOrder(store, orderId);
    if (!order) {
      return jsonResponse(404, { erro: 'pedido não encontrado' });
    }
    const events = Array.isArray(order.events) ? order.events : [];
    const alerts = events.filter(e => e.nivel !== 'INFO').length;
    return jsonResponse(200, {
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
    });
  }

  return jsonResponse(404, { erro: 'rota inexistente' });
};

export const config = {
  path: '/api/*'
};
