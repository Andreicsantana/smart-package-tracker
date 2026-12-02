export const pad = n => String(n).padStart(2, '0');
export const rnd = (a, b) => a + Math.random() * (b - a);

export function formatTimestamp(date = new Date()) {
  return (
    date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
  );
}

export function escapeHtml(str) {
  return String(str).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

export function cleanOrderId(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20) || 'PED-0001';
}

export function levelClass(level) {
  const s = String(level || '');
  return s.startsWith('CRIT') || s.startsWith('CRÍT') ? 'cr' : s === 'ALERTA' ? 'wr' : 'in';
}

export function formatDuration(order) {
  const sec = Math.max(0, Math.round(((order.t1 || Date.now()) - order.t0) / 1000));
  return pad(Math.floor(sec / 60)) + ':' + pad(sec % 60);
}

export function categorizeEvent(tipo) {
  const lower = String(tipo || '').toLowerCase();
  if (lower.includes('impact')) return 'imp';
  if (lower.includes('inclin')) return 'inc';
  if (lower.includes('temp')) return 'temp';
  if (lower.includes('umid')) return 'umid';
  return 'sis';
}
