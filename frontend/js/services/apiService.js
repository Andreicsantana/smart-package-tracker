import { formatTimestamp } from '../utils/format.js';

export async function requestApi({ mode, baseUrl, method, path, body, mockHandler, onLog, quiet = false }) {
  let res;
  if (mode === 'real') {
    try {
      const response = await fetch(baseUrl + path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });
      res = await response.json();
    } catch (err) {
      res = { erro: String(err.message || err) };
    }
  } else {
    res = mockHandler(method, path, body);
  }

  if (!quiet && onLog) {
    const line = `${formatTimestamp().split(' ')[1]} ${method} ${path}${body ? ' ' + JSON.stringify(body) : ''} → ${res.erro ? 'ERRO' : '200 OK'}`;
    onLog(line);
  }
  return res;
}

export async function configureEspWifi({ ssid, password, apiUrl }) {
  const response = await fetch('http://192.168.4.1/api/wifi', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssid, password, api_url: apiUrl })
  });
  return response.json();
}

export async function fetchEspWifiStatus() {
  const response = await fetch('http://192.168.4.1/api/wifi');
  return response.json();
}
