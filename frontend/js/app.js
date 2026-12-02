import { formatTimestamp, escapeHtml, cleanOrderId, levelClass, formatDuration, categorizeEvent, rnd } from './utils/format.js';
import { requestApi, configureEspWifi, fetchEspWifiStatus } from './services/apiService.js';

const $ = id => document.getElementById(id);
const maxHistory = 60;
const state = { mode: 'sim', base: 'http://192.168.4.1', ped: 'PED-0001', rep: 'PED-0001', wifi: true, sound: true, tab: 'operador', filt: 'TODOS' };
let orders = {}, led = false, buz = false, prevBuz = false, motivo = '', tAl, tToast, reqCounter = 0, logs = [];
const sim = { t: 24.6, u: 54, i: 3.2, a: 1, tT: 24.6, uT: 54, iT: 3, imp: 0, ts: 0, lastImp: 0, fI: false, fT: false, fU: false };
const history = { t: [], u: [], i: [], a: [] };

const SENS = [
  { k: 't', n: 'Temperatura', un: '°C', chip: 'DHT11 · GPIO 4', lim: 'Limite > 30 °C', lo: 15, hi: 40, thr: 30, d: 1, ok: 'Normal', bad: 'Acima do limite', missing: 'Conectar DHT11 ao GPIO 4' },
  { k: 'u', n: 'Umidade relativa', un: '%', chip: 'DHT11 · GPIO 4', lim: 'Limite > 75 %', lo: 30, hi: 100, thr: 75, d: 1, ok: 'Normal', bad: 'Acima do limite', missing: 'Conectar DHT11 ao GPIO 4' },
  { k: 'i', n: 'Inclinação', un: '°', chip: 'MPU6050 · 0x69', lim: 'Limite > 40° por 2 s', lo: 0, hi: 90, thr: 40, d: 1, ok: 'Estável', bad: 'Inclinada', missing: 'Verificar barramento I2C' },
  { k: 'a', n: 'Aceleração', un: 'g', chip: 'MPU6050 · 0x69', lim: 'Impacto: |a − 1| > 1,2 g', lo: 0, hi: 4, thr: 2.2, d: 2, ok: 'Sem choque', bad: 'Impacto', missing: 'Verificar barramento I2C' }
];
const TABS = [['operador', 'Operação'], ['relatorio', 'Relatório'], ['qrcode', 'Etiqueta QR'], ['hardware', 'Hardware'], ['api', 'Integração']];
const HW = [
  ['ESP32 DevKit V1', '—', '3V3 · lógica 3,3 V', '—', '30 pinos, USB-C'],
  ['MPU6050 (GY-521)', 'I2C', 'SDA 21 · SCL 22', '0x69', 'AD0 ligado ao 3V3 para evitar colisão com DS3231'],
  ['DHT11', 'Digital (1 fio)', 'DATA D4 (GPIO 4)', '—', 'Amostragem a cada 2 s'],
  ['RTC DS3231', 'I2C', 'SDA 21 · SCL 22', '0x68', 'Bateria de backup para carimbo offline'],
  ['Leitor microSD', 'SPI', 'CS 5 · MOSI 23 · MISO 19 · SCK 18', '—', 'microSDHC FAT32 · /pedidos/PED-0001.csv'],
  ['LED de alerta', 'GPIO', 'GPIO 26', '—', 'Resistor limitador de 220 ohm'],
  ['Buzzer', 'GPIO', 'GPIO 27', '—', 'Ligado ao GPIO 27 e GND'],
  ['Alimentação', 'USB 5 V', 'Power bank / USB', '—', 'Módulo embarcado removível']
];
const RL = [
  ['Impacto', '|a − 1,0 g| > 1,2 g com debounce de 500 ms', 'CRÍTICO'],
  ['Inclinação', 'Pitch ou roll acima de 40° por mais de 2 s contínuos', 'ALERTA'],
  ['Temperatura', 'Transição para > 30 °C', 'ALERTA'],
  ['Umidade', 'Transição para > 75 %', 'ALERTA'],
  ['Operação offline', 'Grava no cartão microSD e sincroniza ao reconectar', 'INFO']
];
const EPS = [['GET', '/api/status'], ['POST', '/api/entrega/iniciar'], ['POST', '/api/entrega/finalizar'], ['GET', '/api/eventos?pedido='], ['GET', '/api/relatorio?id=']];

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

function toast(t) {
  $('toast').textContent = t;
  clearTimeout(tToast);
  tToast = setTimeout(() => $('toast').textContent = '', 3000);
}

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
    quiet,
    onLog: line => {
      logs.unshift(line);
      logs = logs.slice(0, 30);
      $('a-log').textContent = logs.join('\n');
    }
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

async function startOrder() {
  const id = cleanOrderId($('in-ped').value);
  $('in-ped').value = id;
  await callApi('POST', '/api/entrega/iniciar', { pedido_id: id });
}

async function finishOrder() {
  await callApi('POST', '/api/entrega/finalizar');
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
  const hState = $('h-state');
  if (motivo) {
    hState.textContent = 'Alerta agora · ' + motivo;
    hState.className = 'state-title cr alert-active';
  } else if (at) {
    hState.textContent = alCount ? 'Em trânsito · ' + alCount + (alCount === 1 ? ' ocorrência' : ' ocorrências') : 'Em trânsito · íntegra';
    hState.className = 'state-title ' + (alCount ? 'wr' : 'ok');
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
  $('b-ini').disabled = at;
  $('b-fim').disabled = !at;
  led = st.atuadores.led;
  buz = st.atuadores.buzzer;
  $('led').className = 'ind' + (led ? ' led-on' : '');
  $('bz').className = 'ind' + (buz ? ' bz-on' : '');
  $('led-s').textContent = 'GPIO 26: ' + (led ? 'HIGH' : 'LOW');
  $('bz-s').textContent = 'GPIO 27: ' + (buz ? 'HIGH' : 'LOW');
  $('banner').innerHTML = motivo ? '<b class="cr">Alerta ativo:</b> ' + escapeHtml(motivo) : 'Nenhuma regra violada no momento.';
  if (buz && !prevBuz) beep();
  prevBuz = buz;
}

async function tick() {
  if (state.mode === 'sim') simStep();
  const st = state.mode === 'sim' ? statusJSON() : await callApi('GET', '/api/status', null, true);
  if (st && st.sensores) render(st);
  if (state.mode === 'real' && st && st.pedido_id) {
    state.ped = cleanOrderId(st.pedido_id);
    if (!orders[state.ped]) newOrder(state.ped);
    orders[state.ped].ativa = !!st.entrega_ativa;
    if (++reqCounter % 6 === 0) {
      const e = await callApi('GET', '/api/eventos?pedido=' + state.ped, null, true);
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
  const p = orders[state.ped];
  $('t-ped').textContent = state.ped;
  $('s-file').textContent = '/pedidos/' + state.ped + '.csv';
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
  if (state.mode !== 'real') return;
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
    }
  } catch {}
}

$('nav').innerHTML = TABS.map(t => '<button id="t-' + t[0] + '">' + t[1] + '</button>').join('');
TABS.forEach(t => $('t-' + t[0]).onclick = () => go(t[0]));
$('sens').innerHTML = SENS.map(x => '<div class="sr"><div class="sl"><div class="sr-top"><span class="sr-name">' + x.n + '</span><span class="sr-chip">' + x.chip + '</span></div><div class="sr-val"><span id="v-' + x.k + '">—</span><small>' + x.un + '</small></div><div class="sr-meta"><span class="mu">' + x.lim + '</span><b id="b-' + x.k + '" class="ok"></b></div></div><div class="sp" id="sp-' + x.k + '"></div></div>').join('');
$('filt').innerHTML = ['TODOS', 'CRÍTICO', 'ALERTA', 'INFO'].map(f => '<button class="filt-btn" role="tab" data-f="' + f + '">' + f + '</button>').join('');
document.querySelectorAll('#filt button').forEach(b => b.onclick = () => { state.filt = b.dataset.f; draw(); });
$('hw').innerHTML = HW.map(r => '<tr>' + r.map((c, i) => '<td' + (i === 2 || i === 3 ? ' class="m"' : '') + '>' + c + '</td>').join('') + '</tr>').join('');
$('rl').innerHTML = RL.map(r => '<tr class="' + levelClass(r[2]) + '"><td><b>' + r[0] + '</b></td><td>' + r[1] + '</td><td><span class="sev-text ' + levelClass(r[2]) + '">' + r[2] + '</span></td></tr>').join('');
$('a-eps').innerHTML = EPS.map((e, i) => '<div class="row"><span class="m sm"><b>' + e[0] + '</b> ' + e[1] + '</span><button class="btn" data-i="' + i + '">Testar</button></div>').join('');
document.querySelectorAll('#a-eps button').forEach(b => b.onclick = async () => {
  const e = EPS[b.dataset.i];
  const body = e[1].endsWith('iniciar') ? { pedido_id: cleanOrderId($('in-ped').value) } : null;
  const path = e[1].endsWith('=') ? e[1] + state.ped : e[1];
  const r = await callApi(e[0], path, body);
  $('a-out').textContent = JSON.stringify(r, null, 2);
  draw();
});
$('b-ini').onclick = startOrder;
$('b-fim').onclick = finishOrder;
$('b-rel').onclick = () => go('relatorio');
$('b-csv').onclick = exportCsv;
$('b-csv2').onclick = exportCsv;
$('b-qr').onclick = () => go('relatorio');
$('b-som').onclick = () => { state.sound = !state.sound; $('b-som').textContent = state.sound ? 'Áudio ativo' : 'Áudio mudo'; };
$('x-imp').onclick = () => needActive() && (sim.imp = rnd(2.4, 3.6));
$('x-inc').onclick = () => needActive() && hold('iT', rnd(48, 75), 3500, 3);
$('x-tmp').onclick = () => needActive() && hold('tT', rnd(32, 35), 9000, 24.6);
$('x-umi').onclick = () => needActive() && hold('uT', rnd(80, 88), 9000, 54);
$('x-wifi').onclick = toggleWifi;
$('r-sel').onchange = e => { state.rep = e.target.value; draw(); };
$('a-mode').onchange = e => { state.mode = e.target.value; $('s-mode').textContent = state.mode === 'sim' ? 'Simulado' : 'ESP32 / Remoto'; };
$('a-base').onchange = e => state.base = e.target.value.replace(/\/+$/, '');
$('w-save').onclick = async () => {
  try {
    const d = await configureEspWifi({ ssid: $('w-ssid').value.trim(), password: $('w-pass').value, apiUrl: $('w-api').value.trim().replace(/\/+$/, '') });
    $('w-status').textContent = d.ok ? 'Salvo! Conectando em ' + d.ssid + '...' : 'Erro ao salvar';
  } catch {
    $('w-status').textContent = 'Conecte no Wi-Fi SmartPack-ESP32 (192.168.4.1) para configurar.';
  }
};
$('w-check').onclick = async () => {
  try {
    const d = await fetchEspWifiStatus();
    if (d.ssid) $('w-ssid').value = d.ssid;
    if (d.api_url) $('w-api').value = d.api_url;
    $('w-status').textContent = d.sta_conectado ? 'Conectado em ' + d.ssid + ' (IP: ' + d.sta_ip + ')' : 'Desconectado' + (d.ssid ? ' (rede salva: ' + d.ssid + ')' : '');
  } catch {
    $('w-status').textContent = 'ESP32 local inacessível em 192.168.4.1';
  }
};
$('a-reset').onclick = () => {
  try { localStorage.removeItem('sp'); } catch {}
  orders = {};
  for (const k in history) history[k] = [];
  newOrder('PED-0001');
  addEvent('sis', 'Monitoramento iniciado', '/pedidos/PED-0001.csv criado', 'INFO');
};
$('theme').onclick = () => {
  const d = document.documentElement;
  const dark = d.dataset.theme ? d.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme:dark)').matches;
  d.dataset.theme = dark ? 'light' : 'dark';
};
addEventListener('hashchange', () => go(location.hash.slice(1)));

try {
  const s = JSON.parse(localStorage.getItem('sp') || 'null');
  if (s && Object.keys(s).length) {
    orders = s;
    for (const k in orders) orders[k].ativa = false;
    state.ped = state.rep = Object.keys(orders).pop();
  }
} catch {}
if (!Object.keys(orders).length) {
  newOrder('PED-0001');
  addEvent('sis', 'Monitoramento iniciado', '/pedidos/PED-0001.csv criado', 'INFO');
}
const params = new URLSearchParams(location.search);
const queryId = params.get('id'), queryApi = params.get('api');
if (queryId) {
  const cleaned = cleanOrderId(queryId);
  if (!orders[cleaned]) newOrder(cleaned);
  state.rep = cleaned;
  location.hash = 'relatorio';
}
if (location.protocol.startsWith('http')) {
  state.mode = 'real';
  state.base = queryApi ? queryApi.replace(/\/+$/, '') : location.origin;
  $('a-mode').value = 'real';
  $('a-base').value = state.base;
  $('s-mode').textContent = location.hostname === '192.168.4.1' ? 'ESP32 real' : 'Servidor remoto';
}
if (state.mode === 'real' && queryId) loadRemoteReport(state.rep);
$('in-ped').value = state.ped;
go(location.hash.slice(1) || 'operador');
setInterval(tick, 500);
tick();
