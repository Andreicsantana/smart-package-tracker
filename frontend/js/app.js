import { formatTimestamp, escapeHtml, cleanOrderId, levelClass, formatDuration, categorizeEvent, rnd } from './utils/format.js';
import { requestApi } from './services/apiService.js';

const $ = id => document.getElementById(id);
const maxHistory = 60;
const state = { mode: 'sim', base: 'http://192.168.4.1', ped: '', rep: '', wifi: true, sound: true, tab: 'operador', filt: 'TODOS', hasOrder: false };
let orders = {}, led = false, buz = false, prevBuz = false, motivo = '', tAl, tToast, reqCounter = 0;
const sim = { t: 24.6, u: 54, i: 3.2, a: 1, tT: 24.6, uT: 54, iT: 3, imp: 0, ts: 0, lastImp: 0, fI: false, fT: false, fU: false };
const history = { t: [], u: [], i: [], a: [] };

const SENS = [
  { k: 't', n: 'Temperatura', un: '°C', chip: 'DHT11 · GPIO 4', lim: 'Limite > 30 °C', lo: 15, hi: 40, thr: 30, d: 1, ok: 'Normal', bad: 'Acima do limite', missing: 'Conectar DHT11 ao GPIO 4' },
  { k: 'u', n: 'Umidade relativa', un: '%', chip: 'DHT11 · GPIO 4', lim: 'Limite > 75 %', lo: 30, hi: 100, thr: 75, d: 1, ok: 'Normal', bad: 'Acima do limite', missing: 'Conectar DHT11 ao GPIO 4' },
  { k: 'i', n: 'Inclinação', un: '°', chip: 'MPU6050 · 0x69', lim: 'Limite > 40° por 2 s', lo: 0, hi: 90, thr: 40, d: 1, ok: 'Estável', bad: 'Inclinada', missing: 'Verificar barramento I2C' },
  { k: 'a', n: 'Aceleração', un: 'g', chip: 'MPU6050 · 0x69', lim: 'Impacto: |a − 1| > 1,2 g', lo: 0, hi: 4, thr: 2.2, d: 2, ok: 'Sem choque', bad: 'Impacto', missing: 'Verificar barramento I2C' }
];
const TABS = [['operador', 'Operação'], ['relatorio', 'Relatório'], ['qrcode', 'Etiqueta QR']];

function newOrder(id) {
  orders[id] = { id, ev: [], ativa: true, t0: Date.now(), t1: 0, max: { t: 0, u: 0, i: 0, a: 0 } };
  state.ped = id;
  state.rep = id;
}

function addEvent(cat, tipo, valor, nivel) {
  const p = orders[state.ped];
  if (!p) return;
  p.ev.push({ id: p.ev.length + 1, ts: formatTimestamp(), tipo, valor, nivel, cat, sync: state.wifi });
  if (nivel !== 'INFO') alarm(tipo + ' (' + valor + ')');
  draw();
}

function alarm(m) {
  led = buz = true;
  motivo = m;
  clearTimeout(tAl);
  tAl = setTimeout(() => { led = buz = false; motivo = ''; }, 2500);
}

function toast() {}

function statusJSON() {
  const p = orders[state.ped];
  return {
    pedido_id: state.ped,
    entrega_ativa: !!(p && p.ativa),
    wifi_conectado: state.wifi,
    sd_ok: true,
    dht_ok: true,
    rtc_timestamp: formatTimestamp(),
    sensores: { temperatura_c: +sim.t.toFixed(1), umidade_pct: +sim.u.toFixed(1), inclinacao_graus: +sim.i.toFixed(1), aceleracao_g: +sim.a.toFixed(2) },
    atuadores: { led, buzzer: buz }
  };
}

function reportSummary(id) {
  const p = orders[id];
  if (!p) return { erro: 'pedido não encontrado' };
  return { pedido_id: id, total_eventos: p.ev.length, total_alertas: p.ev.filter(e => e.nivel !== 'INFO').length, temp_max_c: +p.max.t.toFixed(1), pico_impacto_g: +p.max.a.toFixed(2), eventos: p.ev };
}

function mockHandler(m, path, b) {
  if (path === '/api/status') return statusJSON();
  if (path === '/api/entrega/iniciar') { startLocal(cleanOrderId(b && b.pedido_id)); return { ok: true, arquivo: '/pedidos/' + state.ped + '.csv' }; }
  if (path === '/api/entrega/finalizar') { finishLocal(); return { ok: true }; }
  if (path.startsWith('/api/eventos')) { const p = orders[cleanOrderId(path.split('=')[1] || state.ped)]; return p ? p.ev : []; }
  if (path.startsWith('/api/relatorio') || path.startsWith('/relatorio')) return reportSummary(cleanOrderId(path.split('=')[1] || state.ped));
  return { erro: 'rota inexistente' };
}

async function callApi(method, path, body, quiet = false) {
  return requestApi({
    mode: state.mode,
    baseUrl: state.base,
    method,
    path,
    body,
    mockHandler,
    quiet
  });
}

function startLocal(id) {
  const a = orders[state.ped];
  if (a && a.ativa) finishLocal();
  Object.assign(sim, { t: 24.6, u: 54, i: 3, a: 1, tT: 24.6, uT: 54, iT: 3, ts: 0, fI: false, fT: false, fU: false });
  for (const k in history) history[k] = [];
  newOrder(id);
  addEvent('sis', 'Monitoramento iniciado', '/pedidos/' + id + '.csv criado', 'INFO');
}

function finishLocal() {
  const p = orders[state.ped];
  if (!p || !p.ativa) return;
  addEvent('sis', 'Entrega finalizada', 'Relatório consolidado para QR Code', 'INFO');
  p.ativa = false;
  p.t1 = Date.now();
  draw();
}

async function consultOrder() {
  const raw = $('in-ped').value.trim();
  if (!raw) {
    $('in-ped').focus();
    return;
  }
  const id = cleanOrderId(raw);
  $('in-ped').value = id;
  if (state.mode === 'real') {
    const found = await loadRemoteReport(id);
    if (!found) {
      state.hasOrder = false;
      $('op-body').hidden = true;
      $('b-rel').hidden = true;
      $('s-file').textContent = 'Pedido não localizado';
      $('h-state').textContent = 'Pedido ' + id + ' não encontrado';
      $('h-state').className = 'state-title wr';
      return;
    }
    state.ped = id;
    state.rep = id;
    state.hasOrder = true;
    await tick();
  } else {
    state.ped = id;
    state.rep = id;
    state.hasOrder = true;
    if (!orders[id]) newOrder(id);
    draw();
  }
}

function simStep() {
  sim.t += (sim.tT - sim.t) * 0.12 + rnd(-0.08, 0.08);
  sim.u += (sim.uT - sim.u) * 0.12 + rnd(-0.2, 0.2);
  sim.i = Math.max(0, sim.i + (sim.iT - sim.i) * 0.6 + rnd(-0.3, 0.3));
  sim.a = sim.imp || 1 + rnd(-0.03, 0.03);
  sim.imp = 0;
  const p = orders[state.ped];
  if (!p || !p.ativa) return;
  const now = Date.now();
  if (Math.abs(sim.a - 1) > 1.2 && now - sim.lastImp > 500) {
    sim.lastImp = now;
    addEvent('imp', 'Impacto detectado', sim.a.toFixed(2) + ' g', 'CRÍTICO');
  }
  if (sim.i > 40) {
    if (!sim.ts) sim.ts = now;
    else if (now - sim.ts > 2000 && !sim.fI) {
      sim.fI = true;
      addEvent('inc', 'Inclinação > 40° por mais de 2 s', sim.i.toFixed(0) + '°', 'ALERTA');
    }
  } else {
    sim.ts = 0;
    sim.fI = false;
  }
  const ot = sim.t > 30;
  if (ot && !sim.fT) addEvent('temp', 'Temperatura acima de 30 °C', sim.t.toFixed(1) + ' °C', 'ALERTA');
  sim.fT = ot;
  const ou = sim.u > 75;
  if (ou && !sim.fU) addEvent('umid', 'Umidade acima de 75 %', sim.u.toFixed(1) + ' %', 'ALERTA');
  sim.fU = ou;
}

const hold = (k, v, ms, back) => { sim[k] = v; clearTimeout(sim['_' + k]); sim['_' + k] = setTimeout(() => sim[k] = back, ms); };
const needActive = () => { const p = orders[state.ped]; if (p && p.ativa) return true; toast('Inicie uma entrega para simular eventos.'); return false; };

function toggleWifi() {
  state.wifi = !state.wifi;
  if (state.wifi && orders[state.ped]) orders[state.ped].ev.forEach(e => e.sync = true);
  $('x-wifi').textContent = state.wifi ? 'Simular queda de Wi-Fi' : 'Reconectar Wi-Fi';
  draw();
}

function beep() {
  if (!state.sound) return;
  try {
    const c = new (window.AudioContext || window.webkitAudioContext)();
    const o = c.createOscillator(), g = c.createGain();
    o.type = 'square';
    o.frequency.value = 2300;
    g.gain.value = 0.06;
    o.connect(g);
    g.connect(c.destination);
    o.start();
    setTimeout(() => { o.stop(); c.close(); }, 350);
  } catch {}
}

function spark(x) {
  const d = history[x.k], w = 150, h = 42;
  const y = t => (h - 3 - (Math.min(Math.max(t, x.lo), x.hi) - x.lo) / (x.hi - x.lo) * (h - 6)).toFixed(1);
  const pts = d.map((t, i) => (w - (d.length - 1 - i) * w / (maxHistory - 1)).toFixed(1) + ',' + y(t)).join(' ');
  $('sp-' + x.k).innerHTML = '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true"><line x1="0" x2="' + w + '" y1="' + y(x.thr) + '" y2="' + y(x.thr) + '" stroke="var(--cr)" stroke-dasharray="3 3" opacity=".55" vector-effect="non-scaling-stroke"/><polyline points="' + pts + '" fill="none" stroke="var(--tx)" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>';
}

function render(st) {
  const s = st.sensores, v = { t: s.temperatura_c, u: s.umidade_pct, i: s.inclinacao_graus, a: s.aceleracao_g }, p = orders[state.ped];
  SENS.forEach(x => {
    const val = v[x.k], b = $('b-' + x.k);
    if (val === null || val === undefined || Number.isNaN(val)) {
      $('v-' + x.k).textContent = 'Indisponível';
      b.textContent = x.missing;
      b.className = 'mu';
      $('sp-' + x.k).innerHTML = '';
      return;
    }
    history[x.k].push(val);
    if (history[x.k].length > maxHistory) history[x.k].shift();
    $('v-' + x.k).textContent = val.toFixed(x.d);
    spark(x);
    const bad = x.k === 'a' ? Math.abs(val - 1) > 1.2 : val > x.thr;
    b.textContent = bad ? x.bad : x.ok;
    b.className = bad ? (x.k === 'a' ? 'cr' : 'wr') : 'ok';
  });
  if (p && p.ativa) {
    if (typeof v.t === 'number') p.max.t = Math.max(p.max.t, v.t);
    if (typeof v.u === 'number') p.max.u = Math.max(p.max.u, v.u);
    if (typeof v.i === 'number') p.max.i = Math.max(p.max.i, v.i);
    if (typeof v.a === 'number') p.max.a = Math.max(p.max.a, v.a);
  }
  const at = !!st.entrega_ativa, wf = st.wifi_conectado;
  const alCount = p ? p.ev.filter(e => e.nivel !== 'INFO').length : 0;
  const crCount = p ? p.ev.filter(e => levelClass(e.nivel) === 'cr').length : 0;
  const isFinished = !at && p && (p.t1 > 0 || p.ev.length > 0);
  $('op-body').hidden = !state.hasOrder;
  $('b-rel').hidden = !state.hasOrder;
  $('live-panels').hidden = !at;
  const hState = $('h-state');
  if (!state.hasOrder) {
    hState.textContent = 'Consulte um pedido';
    hState.className = 'state-title';
  } else if (motivo) {
    hState.textContent = 'Alerta agora · ' + motivo;
    hState.className = 'state-title cr alert-active';
  } else if (at) {
    hState.textContent = alCount ? 'Em trânsito · ' + alCount + (alCount === 1 ? ' ocorrência' : ' ocorrências') : 'Em trânsito · íntegra';
    hState.className = 'state-title ' + (crCount ? 'cr' : alCount ? 'wr' : 'ok');
  } else if (isFinished) {
    hState.textContent = alCount ? 'Entrega finalizada · ' + alCount + (alCount === 1 ? ' ocorrência' : ' ocorrências') : 'Entrega finalizada · íntegra';
    hState.className = 'state-title ' + (crCount ? 'cr' : alCount ? 'wr' : 'ok');
  } else {
    hState.textContent = 'Aguardando entrega';
    hState.className = 'state-title';
  }

  $('s-ent').textContent = at ? 'Em andamento' : 'Encerrada';
  $('s-ent').className = at ? 'ok' : '';
  $('s-wifi').textContent = wf ? 'Conectado' : 'Offline · gravando no cartão';
  $('s-wifi').className = wf ? 'ok' : 'wr';
  $('s-sd').textContent = st.sd_ok ? 'Gravando' : 'Sem cartão · RAM';
  $('s-sd').className = st.sd_ok ? 'ok' : 'wr';
  const dhtConnected = (st.dht_ok !== false && st.bme280_ok !== false) && typeof s.temperatura_c === 'number';
  $('s-bme').textContent = dhtConnected ? 'Ativo' : 'Ausente';
  $('s-bme').className = dhtConnected ? 'ok' : 'wr';
  $('s-rtc').textContent = (st.rtc_timestamp || '').split(' ')[1] || 'Sem relógio';
  const pend = p ? p.ev.filter(e => !e.sync).length : 0;
  $('s-pend').textContent = pend;
  $('s-pend').className = 'm ' + (pend ? 'wr' : '');
  led = st.atuadores.led;
  buz = st.atuadores.buzzer;
  prevBuz = buz;
}

async function tick() {
  if (!state.hasOrder || !state.ped) return;
  const current = orders[state.ped];
  if (state.mode === 'real' && current && !current.ativa) {
    render({
      pedido_id: state.ped,
      entrega_ativa: false,
      wifi_conectado: false,
      sd_ok: true,
      dht_ok: !!current.max.t,
      rtc_timestamp: current.ev.length ? current.ev[current.ev.length - 1].ts : '',
      sensores: { temperatura_c: null, umidade_pct: null, inclinacao_graus: 0, aceleracao_g: 1 },
      atuadores: { led: false, buzzer: false }
    });
    return;
  }
  if (state.mode === 'sim') simStep();
  const st = state.mode === 'sim' ? statusJSON() : await callApi('GET', '/api/status?pedido=' + encodeURIComponent(state.ped), null, true);
  if (st && st.sensores) render(st);
  if (state.mode === 'real' && st && st.pedido_id) {
    const wasActive = current ? current.ativa : false;
    if (!orders[state.ped]) newOrder(state.ped);
    orders[state.ped].ativa = !!st.entrega_ativa;
    if (wasActive && !st.entrega_ativa) {
      await loadRemoteReport(state.ped);
      return;
    }
    if (++reqCounter % 6 === 0) {
      const e = await callApi('GET', '/api/eventos?pedido=' + encodeURIComponent(state.ped), null, true);
      if (Array.isArray(e)) {
        orders[state.ped].ev = e.map((x, i) => ({
          id: x.id || x.id_evento || i + 1,
          ts: x.timestamp || x.timestamp_rtc || '',
          tipo: x.tipo || x.tipo_evento || '',
          valor: x.valor,
          nivel: x.nivel || x.nivel_alerta || 'INFO',
          cat: categorizeEvent(x.tipo || x.tipo_evento || ''),
          sync: true
        }));
        draw();
      }
    }
  }
}

function draw() {
  const p = state.hasOrder ? orders[state.ped] : null;
  $('op-body').hidden = !state.hasOrder;
  $('b-rel').hidden = !state.hasOrder;
  $('t-ped').textContent = state.ped || '—';
  $('s-file').textContent = state.hasOrder ? 'Pedido ' + state.ped : 'Informe o código do pedido para consultar';
  const list = (p ? p.ev : []).slice().reverse().filter(e => state.filt === 'TODOS' || e.nivel === state.filt || (state.filt === 'CRÍTICO' && e.nivel === 'CRITICO'));
  $('tb').innerHTML = list.length
    ? list.map(e => '<tr class="' + levelClass(e.nivel) + '"><td class="m mu">' + e.id + '</td><td class="m">' + e.ts + '</td><td><b>' + escapeHtml(e.tipo) + '</b></td><td class="m">' + escapeHtml(e.valor) + '</td><td><span class="sev-text ' + levelClass(e.nivel) + '">' + e.nivel + '</span></td><td>' + (e.sync ? '<span class="ok">microSD + Web</span>' : '<b class="wr">Apenas microSD</b>') + '</td></tr>').join('')
    : '<tr><td colspan="6" class="mu">Nenhum evento neste filtro. Altere o filtro acima ou inicie uma entrega para registrar leituras.</td></tr>';
  document.querySelectorAll('#filt button').forEach(b => b.classList.toggle('on', b.dataset.f === state.filt));
  const ids = Object.keys(orders);
  $('r-sel').innerHTML = ids.map(i => '<option' + (i === state.rep ? ' selected' : '') + '>' + escapeHtml(i) + '</option>').join('');
  const r = orders[state.rep];
  if (r) {
    const al = r.ev.filter(e => e.nivel !== 'INFO');
    const cr = al.filter(e => levelClass(e.nivel) === 'cr').length;
    const f = (v, u, d) => v ? v.toFixed(d) + ' ' + u : 'Sem registro';
    $('r-id').textContent = r.id;
    $('r-sts').textContent = r.ativa ? 'Em trânsito' : 'Encerrada';
    const vr = $('r-ver');
    vr.className = 'verdict ' + (cr ? 'cr' : al.length ? 'wr' : 'ok');
    vr.textContent = cr ? 'Ocorrências críticas registradas' : al.length ? al.length + ' ocorrência(s) registrada(s)' : 'Transporte dentro dos padrões';
    $('r-kpi').innerHTML = [['Duração', formatDuration(r)], ['Eventos', r.ev.length], ['Alertas', al.length], ['Temp. máx.', f(r.max.t, '°C', 1)], ['Umid. máx.', f(r.max.u, '%', 1)], ['Pico de impacto', f(r.max.a, 'g', 2)], ['Inclinação máx.', f(r.max.i, '°', 0)]].map(k => '<div class="kpi"><span class="sm mu">' + k[0] + '</span><b>' + k[1] + '</b></div>').join('');
    const catCounts = [
      ['Impacto', r.ev.filter(e => e.cat === 'imp').length, 'cr'],
      ['Inclinação', r.ev.filter(e => e.cat === 'inc').length, 'wr'],
      ['Temperatura', r.ev.filter(e => e.cat === 'temp').length, 'wr'],
      ['Umidade', r.ev.filter(e => e.cat === 'umid').length, 'wr'],
      ['Sistema', r.ev.filter(e => e.cat === 'sis').length, 'ok']
    ];
    const maxCat = Math.max(1, ...catCounts.map(c => c[1]));
    const barsHtml = '<div class="dash-box"><h3>Ocorrências por tipo</h3>' + catCounts.map(c => '<div class="bar-row"><span class="mu">' + c[0] + '</span><div class="bar-track"><div class="bar-fill ' + c[2] + '" style="width:' + Math.round((c[1] / maxCat) * 100) + '%"></div></div><b class="m" style="text-align:right">' + c[1] + '</b></div>').join('') + '</div>';
    const impPts = r.ev.filter(e => e.cat === 'imp').map(e => parseFloat(String(e.valor).replace(',', '.'))).filter(n => !Number.isNaN(n));
    const chartW = 280, chartH = 110;
    let impSvg = '<div class="sm mu">Nenhum impacto registrado neste pedido.</div>';
    if (impPts.length) {
      const maxG = Math.max(3.5, ...impPts);
      const pts = impPts.map((g, idx) => {
        const x = impPts.length === 1 ? chartW / 2 : (idx * (chartW - 16) / (impPts.length - 1)) + 8;
        const y = chartH - 12 - (g / maxG) * (chartH - 24);
        return x.toFixed(1) + ',' + y.toFixed(1);
      }).join(' ');
      const limY = (chartH - 12 - (3.2 / maxG) * (chartH - 24)).toFixed(1);
      const dots = impPts.map((g, idx) => {
        const x = impPts.length === 1 ? chartW / 2 : (idx * (chartW - 16) / (impPts.length - 1)) + 8;
        const y = chartH - 12 - (g / maxG) * (chartH - 24);
        return '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="3" fill="' + (g > 3.2 ? 'var(--cr)' : 'var(--tx)') + '"/>';
      }).join('');
      impSvg = '<svg class="chart-svg" viewBox="0 0 ' + chartW + ' ' + chartH + '" preserveAspectRatio="none"><line x1="0" x2="' + chartW + '" y1="' + limY + '" y2="' + limY + '" stroke="var(--cr)" stroke-dasharray="3 3" opacity=".6"/><polyline points="' + pts + '" fill="none" stroke="var(--tx)" stroke-width="1.5"/>' + dots + '</svg><div class="sm mu">Linha tracejada: limite crítico (3,20 g) · ' + impPts.length + ' registro(s)</div>';
    }
    $('r-dash').innerHTML = barsHtml + '<div class="dash-box"><h3>Curva de impactos (g)</h3>' + impSvg + '</div>';
    $('r-ck').innerHTML = [['imp', 'Impacto (|a−1| <= 1,2 g)'], ['inc', 'Inclinação (<= 40° ou < 2 s)'], ['temp', 'Temperatura (<= 30 °C)'], ['umid', 'Umidade (<= 75 %)']].map(c => {
      const n = r.ev.filter(e => e.cat === c[0]).length;
      return '<div class="kpi"><span class="sm mu">' + c[1] + '</span><b class="' + (n ? 'cr' : 'ok') + '" style="font-size:14px">' + (n ? n + ' ocorrência(s)' : 'Conforme') + '</b></div>';
    }).join('');
    $('r-tl').innerHTML = r.ev.map(e => {
      const c = levelClass(e.nivel) === 'cr' ? 'var(--cr)' : e.nivel === 'ALERTA' ? 'var(--wr)' : 'var(--tx)';
      return '<div><i style="background:' + c + '"></i><div class="row"><b>' + escapeHtml(e.tipo) + '</b><span class="sm m mu">' + e.ts + '</span></div><div class="sm mu">Leitura: <b style="color:var(--tx)">' + escapeHtml(e.valor) + '</b> · Nível: ' + e.nivel + '</div></div>';
    }).join('');
  }
  if (state.tab === 'qrcode') renderQr();
  try { localStorage.setItem('sp', JSON.stringify(orders)); } catch {}
}

function exportCsv() {
  const p = orders[state.rep];
  if (!p) return;
  const lines = p.ev.map(e => [e.id, '"' + e.ts + '"', p.id, '"' + e.tipo + '"', '"' + e.valor + '"', e.nivel].join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['id_evento,timestamp_rtc,pedido_id,tipo_evento,valor,nivel_alerta\n' + lines], { type: 'text/csv;charset=utf-8' }));
  a.download = p.id + '_log_microSD.csv';
  a.click();
}

function renderQr() {
  const u = state.base + '/relatorio?id=' + encodeURIComponent(state.rep);
  $('qr-id').textContent = state.rep;
  $('qr-url').textContent = u;
  const c = $('qr');
  c.innerHTML = '';
  try { new QRCode(c, { text: u, width: 180, height: 180 }); } catch { c.textContent = 'QR indisponível'; }
}

function go(t) {
  if (!TABS.some(x => x[0] === t)) t = 'operador';
  state.tab = t;
  TABS.forEach(x => {
    $('v-' + x[0]).hidden = x[0] !== t;
    $('t-' + x[0]).classList.toggle('on', x[0] === t);
  });
  if (location.hash !== '#' + t) location.hash = t;
  draw();
}

async function loadRemoteReport(id) {
  if (state.mode !== 'real') return false;
  try {
    const r = await callApi('GET', '/api/relatorio?id=' + encodeURIComponent(id), null, true);
    if (r && r.pedido_id && Array.isArray(r.eventos)) {
      orders[r.pedido_id] = {
        id: r.pedido_id,
        ativa: !!r.entrega_ativa,
        t0: r.started_at || Date.now(),
        t1: r.finished_at || 0,
        max: { t: r.temp_max_c || 0, u: r.hum_max_pct || 0, i: r.tilt_max_deg || 0, a: r.pico_impacto_g || 0 },
        ev: r.eventos.map((x, i) => ({
          id: x.id || i + 1,
          ts: x.timestamp || '',
          tipo: x.tipo || '',
          valor: x.valor || '',
          nivel: x.nivel || 'INFO',
          cat: categorizeEvent(x.tipo || ''),
          sync: true
        }))
      };
      draw();
      return true;
    }
  } catch {}
  return false;
}

async function syncOrdersList() {
  if (state.mode !== 'real') return;
  try {
    const list = await callApi('GET', '/api/pedidos', null, true);
    if (Array.isArray(list)) {
      list.forEach(item => {
        if (!item || !item.id) return;
        if (!orders[item.id]) {
          orders[item.id] = {
            id: item.id,
            ativa: !!item.active,
            t0: item.started_at || Date.now(),
            t1: item.finished_at || 0,
            max: { t: item.max_temp_c || 0, u: item.max_hum_pct || 0, i: item.max_tilt_deg || 0, a: item.max_accel_g || 0 },
            ev: []
          };
        }
      });
      draw();
    }
  } catch {}
}

$('nav').innerHTML = TABS.map(t => '<button id="t-' + t[0] + '">' + t[1] + '</button>').join('');
TABS.forEach(t => $('t-' + t[0]).onclick = () => go(t[0]));
$('sens').innerHTML = SENS.map(x => '<div class="sr"><div class="sl"><div class="sr-top"><span class="sr-name">' + x.n + '</span><span class="sr-chip">' + x.chip + '</span></div><div class="sr-val"><span id="v-' + x.k + '">—</span><small>' + x.un + '</small></div><div class="sr-meta"><span class="mu">' + x.lim + '</span><b id="b-' + x.k + '" class="ok"></b></div></div><div class="sp" id="sp-' + x.k + '"></div></div>').join('');
$('filt').innerHTML = ['TODOS', 'CRÍTICO', 'ALERTA', 'INFO'].map(f => '<button class="filt-btn" role="tab" data-f="' + f + '">' + f + '</button>').join('');
document.querySelectorAll('#filt button').forEach(b => b.onclick = () => { state.filt = b.dataset.f; draw(); });
$('b-search').onclick = consultOrder;
$('in-ped').onkeydown = e => { if (e.key === 'Enter') consultOrder(); };
$('b-rel').onclick = () => go('relatorio');
$('b-csv').onclick = exportCsv;
$('b-csv2').onclick = exportCsv;
$('b-print').onclick = () => window.print();
$('b-copy').onclick = async () => {
  if (!state.rep) return;
  const link = location.origin + '/relatorio?id=' + encodeURIComponent(state.rep);
  try {
    await navigator.clipboard.writeText(link);
    $('b-copy').textContent = 'Link copiado';
    setTimeout(() => $('b-copy').textContent = 'Copiar link', 2000);
  } catch {}
};
$('b-qr').onclick = () => go('relatorio');
$('r-sel').onchange = e => { state.rep = e.target.value; if (state.mode === 'real') loadRemoteReport(state.rep); else draw(); };
$('theme').onclick = () => {
  const d = document.documentElement;
  const dark = d.dataset.theme ? d.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme:dark)').matches;
  d.dataset.theme = dark ? 'light' : 'dark';
};
addEventListener('hashchange', () => go(location.hash.slice(1)));

const params = new URLSearchParams(location.search);
const queryId = params.get('id'), queryApi = params.get('api');
if (queryId) {
  const cleaned = cleanOrderId(queryId);
  state.ped = cleaned;
  state.rep = cleaned;
  state.hasOrder = true;
  $('in-ped').value = cleaned;
  location.hash = 'relatorio';
}
if (location.protocol.startsWith('http')) {
  state.mode = 'real';
  state.base = queryApi ? queryApi.replace(/\/+$/, '') : location.origin;
  $('s-mode').textContent = location.hostname === '192.168.4.1' ? 'ESP32 real' : 'Servidor remoto';
}
if (state.mode === 'real' && queryId) {
  loadRemoteReport(state.rep);
}
go(location.hash.slice(1) || 'operador');
setInterval(tick, 500);
if (state.hasOrder) tick();
