#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <Preferences.h>
#include <Wire.h>
#include <SPI.h>
#include <LittleFS.h>
#define DISABLE_FS_H_WARNING
#include <SdFat.h>
#include <math.h>

const char* apSsid = "SmartPack-ESP32";
const char* apPass = "12345678";

const int sdaPin = 21;
const int sclPin = 22;
const int sdCsPin = 5;
const int sdMosiPin = 23;
const int sdMisoPin = 19;
const int sdSckPin = 18;
const int ledPin = 26;
const int buzzerPin = 27;
const int dhtPin = 4;

const float lightImpactThresholdG = 0.25f;
const float moderateImpactThresholdG = 1.20f;
const float criticalImpactThresholdG = 2.20f;
const unsigned long impactDebounceMs = 350;
const unsigned long lightImpactDebounceMs = 800;
const float tiltThresholdDeg = 40.0f;
const unsigned long tiltDurationMs = 2000;
const float tempThresholdC = 30.0f;
const float humThresholdPct = 75.0f;
const unsigned long alarmDurationMs = 2500;
const unsigned long sampleIntervalMs = 20;
const unsigned long dhtIntervalMs = 2000;

struct EventRecord {
  int id;
  String timestamp;
  String type;
  String value;
  String level;
  bool synced;
};

const int maxEventsInMemory = 80;
EventRecord events[maxEventsInMemory];
int eventCount = 0;

WebServer server(80);
SdFs sd;
Preferences prefs;

String staSsid = "";
String staPass = "";
String remoteApiUrl = "https://smartpack-esp32.netlify.app";
unsigned long lastTelemetryMs = 0;
const unsigned long telemetryIntervalMs = 2000;

bool mpuOk = false;
uint8_t mpuAddr = 0x69;
bool rtcOk = false;
bool dhtOk = false;
bool sdOk = false;
bool fsOk = false;

bool deliveryActive = false;
String currentOrderId = "PED-0001";

float currentTempC = NAN;
float currentHumPct = NAN;
float currentTiltDeg = 0.0f;
float currentAccelG = 1.0f;

float maxTempC = 0.0f;
float maxHumPct = 0.0f;
float maxTiltDeg = 0.0f;
float maxAccelG = 0.0f;
float lastLoggedTempC = NAN;
float lastLoggedHumPct = NAN;

bool ledActive = false;
bool buzzerActive = false;
unsigned long alarmUntilMs = 0;

unsigned long lastSampleMs = 0;
unsigned long lastDhtMs = 0;
unsigned long lastImpactMs = 0;
portMUX_TYPE dhtMux = portMUX_INITIALIZER_UNLOCKED;
unsigned long tiltStartMs = 0;
bool tiltTriggered = false;
bool tempTriggered = false;
bool humTriggered = false;

String cleanOrderId(String raw) {
  raw.trim();
  raw.toUpperCase();
  String out = "";
  for (size_t i = 0; i < raw.length() && out.length() < 20; i++) {
    char c = raw[i];
    if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
      out += c;
    }
  }
  return out.length() > 0 ? out : "PED-0001";
}

uint8_t bcdToDec(uint8_t val) {
  return ((val / 16) * 10) + (val % 16);
}

bool probeI2c(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

uint8_t readReg8(uint8_t addr, uint8_t reg) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return 0xFF;
  Wire.requestFrom(addr, (uint8_t)1);
  return Wire.available() ? Wire.read() : 0xFF;
}

void writeReg8(uint8_t addr, uint8_t reg, uint8_t val) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission();
}

void initSensors() {
  Wire.begin(sdaPin, sclPin);
  Wire.setTimeOut(50);

  Serial.print("[I2C] Enderecos encontrados:");
  int foundCount = 0;
  for (uint8_t addr = 1; addr < 127; addr++) {
    if (probeI2c(addr)) {
      Serial.printf(" 0x%02X", addr);
      foundCount++;
    }
  }
  if (foundCount == 0) Serial.print(" nenhum");
  Serial.println();

  if (probeI2c(0x69)) {
    uint8_t who = readReg8(0x69, 0x75);
    Serial.printf("[I2C] 0x69 WHO_AM_I = 0x%02X\n", who);
    if (who == 0x68 || who == 0x70 || who == 0x71 || who == 0x73) {
      mpuAddr = 0x69;
      mpuOk = true;
    }
  } else if (probeI2c(0x68)) {
    uint8_t who = readReg8(0x68, 0x75);
    if (who == 0x68 || who == 0x70 || who == 0x71 || who == 0x73) {
      mpuAddr = 0x68;
      mpuOk = true;
    }
  }

  if (mpuOk) {
    writeReg8(mpuAddr, 0x6B, 0x00);
    writeReg8(mpuAddr, 0x1C, 0x10);
  }

  if (probeI2c(0x68) && (!mpuOk || mpuAddr != 0x68)) {
    rtcOk = true;
  }
}

bool waitDhtLevel(int level, unsigned long timeoutUs) {
  unsigned long start = micros();
  while (digitalRead(dhtPin) != level) {
    if ((micros() - start) > timeoutUs) return false;
  }
  return true;
}

bool readDht11(bool logError = false) {
  uint8_t data[5] = {0, 0, 0, 0, 0};

  pinMode(dhtPin, OUTPUT);
  digitalWrite(dhtPin, LOW);
  delay(20);

  portENTER_CRITICAL(&dhtMux);
  pinMode(dhtPin, INPUT_PULLUP);
  delayMicroseconds(30);

  if (!waitDhtLevel(LOW, 120) || !waitDhtLevel(HIGH, 120) || !waitDhtLevel(LOW, 120)) {
    portEXIT_CRITICAL(&dhtMux);
    if (logError) Serial.println("[DHT] Sem resposta no handshake (pino D4)");
    return false;
  }

  for (int i = 0; i < 40; i++) {
    if (!waitDhtLevel(HIGH, 100)) {
      portEXIT_CRITICAL(&dhtMux);
      if (logError) Serial.printf("[DHT] Timeout HIGH no bit %d\n", i);
      return false;
    }
    unsigned long highStart = micros();
    if (!waitDhtLevel(LOW, 120)) {
      portEXIT_CRITICAL(&dhtMux);
      if (logError) Serial.printf("[DHT] Timeout LOW no bit %d\n", i);
      return false;
    }
    unsigned long pulseLen = micros() - highStart;
    data[i / 8] <<= 1;
    if (pulseLen > 45) {
      data[i / 8] |= 1;
    }
  }
  portEXIT_CRITICAL(&dhtMux);

  uint8_t checksum = (data[0] + data[1] + data[2] + data[3]) & 0xFF;
  if (data[4] != checksum) {
    if (logError) Serial.printf("[DHT] Checksum invalido: %02X != %02X\n", data[4], checksum);
    return false;
  }

  currentHumPct = data[0] + (data[1] * 0.1f);
  currentTempC = data[2] + (data[3] * 0.1f);
  dhtOk = true;
  return true;
}

String getTimestamp() {
  if (rtcOk) {
    Wire.beginTransmission(0x68);
    Wire.write(0x00);
    if (Wire.endTransmission(false) == 0 && Wire.requestFrom((uint8_t)0x68, (uint8_t)7) == 7) {
      uint8_t sec = bcdToDec(Wire.read() & 0x7F);
      uint8_t min = bcdToDec(Wire.read());
      uint8_t hr = bcdToDec(Wire.read() & 0x3F);
      Wire.read();
      uint8_t day = bcdToDec(Wire.read());
      uint8_t mon = bcdToDec(Wire.read() & 0x1F);
      uint16_t yr = 2000 + bcdToDec(Wire.read());
      char buf[24];
      snprintf(buf, sizeof(buf), "%04u-%02u-%02u %02u:%02u:%02u", yr, mon, day, hr, min, sec);
      return String(buf);
    }
  }
  unsigned long totalSec = millis() / 1000;
  unsigned long hr = (totalSec / 3600) % 24;
  unsigned long min = (totalSec / 60) % 60;
  unsigned long sec = totalSec % 60;
  char buf[24];
  snprintf(buf, sizeof(buf), "1970-01-01 %02lu:%02lu:%02lu", hr, min, sec);
  return String(buf);
}

void readMpu6050() {
  if (!mpuOk) {
    currentAccelG = 1.0f;
    currentTiltDeg = 0.0f;
    return;
  }
  Wire.beginTransmission(mpuAddr);
  Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(mpuAddr, (uint8_t)6) != 6) {
    return;
  }
  int16_t rawX = (Wire.read() << 8) | Wire.read();
  int16_t rawY = (Wire.read() << 8) | Wire.read();
  int16_t rawZ = (Wire.read() << 8) | Wire.read();

  float ax = rawX / 4096.0f;
  float ay = rawY / 4096.0f;
  float az = rawZ / 4096.0f;

  currentAccelG = sqrtf(ax * ax + ay * ay + az * az);
  float pitch = fabsf(atan2f(ax, sqrtf(ay * ay + az * az)) * 180.0f / PI);
  float roll = fabsf(atan2f(ay, sqrtf(ax * ax + az * az)) * 180.0f / PI);
  currentTiltDeg = fmaxf(pitch, roll);
}

void triggerAlarm() {
  ledActive = true;
  buzzerActive = true;
  digitalWrite(ledPin, HIGH);
  digitalWrite(buzzerPin, HIGH);
  alarmUntilMs = millis() + alarmDurationMs;
}

void appendEventToSd(const EventRecord& ev) {
  if (!sdOk) return;
  if (!sd.exists("/pedidos")) {
    sd.mkdir("/pedidos");
  }
  String path = "/pedidos/" + currentOrderId + ".csv";
  bool isNew = !sd.exists(path.c_str());
  FsFile f = sd.open(path.c_str(), O_WRONLY | O_CREAT | O_APPEND);
  if (!f) return;
  if (isNew) {
    f.println("id_evento,timestamp_rtc,pedido_id,tipo_evento,valor,nivel_alerta");
  }
  char line[192];
  snprintf(line, sizeof(line), "%d,\"%s\",%s,\"%s\",\"%s\",%s",
           ev.id, ev.timestamp.c_str(), currentOrderId.c_str(),
           ev.type.c_str(), ev.value.c_str(), ev.level.c_str());
  f.println(line);
  f.close();
}

void recordEvent(const String& type, const String& value, const String& level) {
  EventRecord ev;
  ev.id = eventCount + 1;
  ev.timestamp = getTimestamp();
  ev.type = type;
  ev.value = value;
  ev.level = level;
  ev.synced = false;

  if (eventCount < maxEventsInMemory) {
    events[eventCount++] = ev;
  } else {
    for (int i = 1; i < maxEventsInMemory; i++) {
      events[i - 1] = events[i];
    }
    events[maxEventsInMemory - 1] = ev;
    ev.id = events[maxEventsInMemory - 2].id + 1;
    events[maxEventsInMemory - 1].id = ev.id;
  }

  appendEventToSd(ev);
  if (level == "CRITICO") {
    triggerAlarm();
  }
  Serial.printf("[%s] %s | %s (%s)\n", ev.timestamp.c_str(), level.c_str(), type.c_str(), value.c_str());
}

void finishDelivery() {
  if (!deliveryActive) return;
  recordEvent("Entrega finalizada", "Relatorio consolidado para QR Code", "INFO");
  deliveryActive = false;
}

void startDelivery(const String& orderId) {
  if (deliveryActive) {
    finishDelivery();
    syncEventsToRemote();
    sendTelemetryToRemote();
    postJsonRemote("/api/entrega/finalizar", "{\"pedido_id\":\"" + currentOrderId + "\"}");
  }
  currentOrderId = cleanOrderId(orderId);
  eventCount = 0;
  deliveryActive = true;
  maxTempC = 0.0f;
  maxHumPct = 0.0f;
  maxTiltDeg = 0.0f;
  maxAccelG = 0.0f;
  lastLoggedTempC = NAN;
  lastLoggedHumPct = NAN;
  tiltStartMs = 0;
  tiltTriggered = false;
  tempTriggered = false;
  humTriggered = false;
  recordEvent("Monitoramento iniciado", "/pedidos/" + currentOrderId + ".csv criado", "INFO");
}

String extractJsonField(const String& body, const String& key) {
  String pattern = "\"" + key + "\"";
  int keyIdx = body.indexOf(pattern);
  if (keyIdx < 0) return "";
  int colonIdx = body.indexOf(':', keyIdx + pattern.length());
  if (colonIdx < 0) return "";
  int startQuote = body.indexOf('"', colonIdx + 1);
  if (startQuote < 0) return "";
  int endQuote = body.indexOf('"', startQuote + 1);
  if (endQuote < 0) return "";
  return body.substring(startQuote + 1, endQuote);
}

void sendCorsHeaders() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
}

void sendJson(int code, const String& payload) {
  sendCorsHeaders();
  server.send(code, "application/json", payload);
}

String buildEventsJson() {
  String json = "[";
  for (int i = 0; i < eventCount; i++) {
    if (i > 0) json += ",";
    json += "{\"id\":" + String(events[i].id) +
            ",\"timestamp\":\"" + events[i].timestamp + "\"" +
            ",\"tipo\":\"" + events[i].type + "\"" +
            ",\"valor\":\"" + events[i].value + "\"" +
            ",\"nivel\":\"" + events[i].level + "\"}";
  }
  json += "]";
  return json;
}

void handleOptions() {
  sendCorsHeaders();
  server.send(204);
}

String buildStatusJson() {
  String tempStr = isnan(currentTempC) ? "null" : String(currentTempC, 1);
  String humStr = isnan(currentHumPct) ? "null" : String(currentHumPct, 1);

  String json = "{";
  json += "\"pedido_id\":\"" + currentOrderId + "\",";
  json += "\"entrega_ativa\":" + String(deliveryActive ? "true" : "false") + ",";
  json += "\"wifi_conectado\":" + String(WiFi.status() == WL_CONNECTED ? "true" : "false") + ",";
  json += "\"sd_ok\":" + String(sdOk ? "true" : "false") + ",";
  json += "\"mpu_ok\":" + String(mpuOk ? "true" : "false") + ",";
  json += "\"rtc_ok\":" + String(rtcOk ? "true" : "false") + ",";
  json += "\"dht_ok\":" + String(dhtOk ? "true" : "false") + ",";
  json += "\"rtc_timestamp\":\"" + getTimestamp() + "\",";
  json += "\"sensores\":{";
  json += "\"temperatura_c\":" + tempStr + ",";
  json += "\"umidade_pct\":" + humStr + ",";
  json += "\"inclinacao_graus\":" + String(currentTiltDeg, 1) + ",";
  json += "\"aceleracao_g\":" + String(currentAccelG, 2);
  json += "},";
  json += "\"atuadores\":{";
  json += "\"led\":" + String(ledActive ? "true" : "false") + ",";
  json += "\"buzzer\":" + String(buzzerActive ? "true" : "false");
  json += "}}";
  return json;
}

bool postJsonRemote(const String& path, const String& payload) {
  if (WiFi.status() != WL_CONNECTED || remoteApiUrl.length() == 0) return false;
  String fullUrl = remoteApiUrl + path;
  HTTPClient http;
  http.setTimeout(900);
  if (fullUrl.startsWith("https://")) {
    WiFiClientSecure client;
    client.setInsecure();
    if (!http.begin(client, fullUrl)) return false;
    http.addHeader("Content-Type", "application/json");
    int code = http.POST(payload);
    http.end();
    return code >= 200 && code < 300;
  }
  if (!http.begin(fullUrl)) return false;
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(payload);
  http.end();
  return code >= 200 && code < 300;
}

void syncEventsToRemote() {
  if (WiFi.status() != WL_CONNECTED || remoteApiUrl.length() == 0) return;
  for (int i = 0; i < eventCount; i++) {
    if (events[i].synced) continue;
    String payload = "{\"pedido_id\":\"" + currentOrderId + "\",\"eventos\":[{\"id\":" + String(events[i].id) +
                     ",\"timestamp\":\"" + events[i].timestamp + "\",\"tipo\":\"" + events[i].type +
                     "\",\"valor\":\"" + events[i].value + "\",\"nivel\":\"" + events[i].level + "\"}]}";
    if (postJsonRemote("/api/eventos", payload)) {
      events[i].synced = true;
    } else {
      break;
    }
  }
}

void sendTelemetryToRemote() {
  postJsonRemote("/api/telemetry", buildStatusJson());
}

void handleStatus() {
  sendJson(200, buildStatusJson());
}

void handleWifiGet() {
  String json = "{";
  json += "\"ssid\":\"" + staSsid + "\",";
  json += "\"api_url\":\"" + remoteApiUrl + "\",";
  json += "\"sta_conectado\":" + String(WiFi.status() == WL_CONNECTED ? "true" : "false") + ",";
  json += "\"sta_ip\":\"" + (WiFi.status() == WL_CONNECTED ? WiFi.localIP().toString() : String("")) + "\"";
  json += "}";
  sendJson(200, json);
}

void handleWifiScan() {
  int count = WiFi.scanNetworks();
  String json = "[";
  bool first = true;
  for (int i = 0; i < count; i++) {
    String name = WiFi.SSID(i);
    if (name.length() == 0) continue;
    name.replace("\"", "");
    if (!first) json += ",";
    first = false;
    json += "{\"ssid\":\"" + name + "\",\"rssi\":" + String(WiFi.RSSI(i)) + ",\"open\":" + String(WiFi.encryptionType(i) == WIFI_AUTH_OPEN ? "true" : "false") + "}";
  }
  json += "]";
  WiFi.scanDelete();
  sendJson(200, json);
}

void handleWifiPost() {
  String body = server.arg("plain");
  String newSsid = extractJsonField(body, "ssid");
  String newPass = extractJsonField(body, "password");
  String newApi = extractJsonField(body, "api_url");

  if (newSsid.length() > 0) {
    staSsid = newSsid;
    staPass = newPass;
    prefs.putString("ssid", staSsid);
    prefs.putString("pass", staPass);
  }
  if (newApi.length() > 0) {
    newApi.trim();
    while (newApi.endsWith("/")) newApi.remove(newApi.length() - 1);
    remoteApiUrl = newApi;
    prefs.putString("apiUrl", remoteApiUrl);
  }
  if (staSsid.length() > 0) {
    WiFi.disconnect(false);
    WiFi.begin(staSsid.c_str(), staPass.c_str());
  }
  sendJson(200, "{\"ok\":true,\"ssid\":\"" + staSsid + "\",\"api_url\":\"" + remoteApiUrl + "\"}");
}

void handleStart() {
  String body = server.arg("plain");
  String orderId = extractJsonField(body, "pedido_id");
  if (orderId.length() == 0 && server.hasArg("pedido_id")) {
    orderId = server.arg("pedido_id");
  }
  startDelivery(orderId);
  sendJson(200, "{\"ok\":true,\"pedido_id\":\"" + currentOrderId + "\",\"arquivo\":\"/pedidos/" + currentOrderId + ".csv\"}");
  postJsonRemote("/api/entrega/iniciar", "{\"pedido_id\":\"" + currentOrderId + "\"}");
  sendTelemetryToRemote();
  syncEventsToRemote();
}

void handleFinish() {
  finishDelivery();
  sendJson(200, "{\"ok\":true,\"pedido_id\":\"" + currentOrderId + "\"}");
  syncEventsToRemote();
  sendTelemetryToRemote();
  postJsonRemote("/api/entrega/finalizar", "{\"pedido_id\":\"" + currentOrderId + "\"}");
}

void handleEvents() {
  sendJson(200, buildEventsJson());
}

void handleReportJson() {
  int alertCount = 0;
  for (int i = 0; i < eventCount; i++) {
    if (events[i].level != "INFO") alertCount++;
  }
  String json = "{";
  json += "\"pedido_id\":\"" + currentOrderId + "\",";
  json += "\"total_eventos\":" + String(eventCount) + ",";
  json += "\"total_alertas\":" + String(alertCount) + ",";
  json += "\"temp_max_c\":" + (dhtOk ? String(maxTempC, 1) : String("null")) + ",";
  json += "\"pico_impacto_g\":" + String(maxAccelG, 2) + ",";
  json += "\"eventos\":" + buildEventsJson();
  json += "}";
  sendJson(200, json);
}

const char setupPageHtml[] PROGMEM = R"rawliteral(<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>SmartPack — Dispositivo</title><style>:root{color-scheme:light dark;--bg:#f5f4f0;--cd:#fff;--sf:#ebe9e2;--tx:#181816;--mu:#64625a;--bd:#dcd9cf;--ok:#15803d;--wr:#b45309;--cr:#b91c1c;--rd:6px}@media(prefers-color-scheme:dark){:root{--bg:#111110;--cd:#181816;--sf:#20201d;--tx:#ecebe6;--mu:#a19f96;--bd:#2e2d29;--ok:#4ade80;--wr:#fbbf24;--cr:#f87171}}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:16px}main{max-width:480px;margin:auto;display:grid;gap:14px}.card{background:var(--cd);border:1px solid var(--bd);border-radius:var(--rd);padding:16px;display:grid;gap:10px}h1{font-size:16px;margin:0}h2{font-size:14px;margin:0;text-transform:uppercase;letter-spacing:.04em;color:var(--mu)}.row{display:flex;gap:8px;align-items:center}input,select,button{min-height:42px;padding:8px 11px;border-radius:var(--rd);border:1px solid var(--bd);background:var(--sf);color:var(--tx);font:inherit}button{font-weight:600;cursor:pointer}button:disabled{opacity:.4;cursor:not-allowed}.btn-p{background:var(--tx);border-color:var(--tx);color:var(--cd)}.btn-r{background:var(--cd);border-color:var(--cr);color:var(--cr)}.m{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;font-variant-numeric:tabular-nums}.mu{color:var(--mu)}.ok{color:var(--ok)}.wr{color:var(--wr)}</style></head><body><main><div class="card"><div><h1>SmartPack — Configuracao do dispositivo</h1><div class="m mu" id="st">Carregando...</div></div><div class="row"><select id="nets" style="flex:1" onchange="if(this.value)ssid.value=this.value"><option value="">Selecionar rede Wi-Fi...</option></select><button type="button" onclick="scan()">Buscar</button></div><input id="ssid" placeholder="Wi-Fi 2,4 GHz (SSID)"><input id="pass" type="password" placeholder="Senha do Wi-Fi"><input id="api" class="m" placeholder="URL da API remota"><button class="btn-p" onclick="save()">Salvar e conectar</button><div class="m mu" id="msg"></div></div><div class="card"><h2>Controle de entrega</h2><div class="m" id="ent-st">—</div><input id="ped" class="m" value="PED-0001" maxlength="20" placeholder="ID do pedido"><div class="row"><button class="btn-p" id="b-ini" onclick="cmd('iniciar')" style="flex:1">Iniciar entrega</button><button class="btn-r" id="b-fim" onclick="cmd('finalizar')" style="flex:1">Finalizar entrega</button></div><div class="m mu" id="ent-msg"></div><div class="m mu" id="sens"></div></div></main><script>async function scan(){nets.innerHTML='<option value="">Buscando redes...</option>';try{const list=await(await fetch('/api/wifi/scan')).json();const seen=new Set();nets.innerHTML='<option value="">Selecionar rede Wi-Fi...</option>';list.sort((a,b)=>b.rssi-a.rssi).forEach(n=>{if(seen.has(n.ssid))return;seen.add(n.ssid);const o=document.createElement('option');o.value=n.ssid;o.textContent=n.ssid+' ('+n.rssi+' dBm)'+(n.open?' [Aberta]':'');nets.appendChild(o);});}catch(e){nets.innerHTML='<option value="">Erro ao buscar</option>';}}async function load(){try{const w=await(await fetch('/api/wifi')).json();if(w.ssid&&!ssid.value)ssid.value=w.ssid;if(w.api_url&&!api.value)api.value=w.api_url;st.textContent=w.sta_conectado?'Conectado: '+w.ssid+' ('+w.sta_ip+')':'Desconectado'+(w.ssid?' ('+w.ssid+')':'');st.className='m '+(w.sta_conectado?'ok':'wr');const s=await(await fetch('/api/status')).json();document.getElementById('ent-st').textContent=(s.entrega_ativa?'Em transito · ':'Encerrada · ')+s.pedido_id;document.getElementById('ent-st').className='m '+(s.entrega_ativa?'ok':'mu');document.getElementById('b-fim').disabled=!s.entrega_ativa;sens.textContent='Temp: '+(s.sensores.temperatura_c??'--')+' C | Umid: '+(s.sensores.umidade_pct??'--')+' % | Incl: '+s.sensores.inclinacao_graus+' deg | Accel: '+s.sensores.aceleracao_g+' g';}catch(e){st.textContent='Sem comunicacao com o dispositivo';}}async function save(){msg.textContent='Salvando...';const r=await(await fetch('/api/wifi',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ssid:ssid.value,password:pass.value,api_url:api.value})})).json();msg.textContent=r.ok?'Salvo. Conectando...':'Erro ao salvar';setTimeout(load,2500);}async function cmd(a){const em=document.getElementById('ent-msg');em.textContent=a==='iniciar'?'Iniciando pedido...':'Finalizando entrega...';try{const r=await(await fetch('/api/entrega/'+a,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pedido_id:ped.value})})).json();em.textContent=r.ok?(a==='iniciar'?'Entrega iniciada: '+r.pedido_id:'Entrega finalizada: '+r.pedido_id):'Erro';}catch(e){em.textContent='Falha ao enviar comando';}await load();}load();scan();setInterval(load,2000);</script></body></html>)rawliteral";

void handleRoot() {
  if (fsOk && LittleFS.exists("/index.html")) {
    File f = LittleFS.open("/index.html", "r");
    server.streamFile(f, "text/html");
    f.close();
    return;
  }
  server.send_P(200, "text/html", setupPageHtml);
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("\n[BOOT] Iniciando SmartPack ESP32...");

  pinMode(ledPin, OUTPUT);
  pinMode(buzzerPin, OUTPUT);
  digitalWrite(ledPin, HIGH);
  digitalWrite(buzzerPin, HIGH);
  delay(300);
  digitalWrite(ledPin, LOW);
  digitalWrite(buzzerPin, LOW);

  Serial.println("[BOOT] Inicializando I2C/sensores...");
  initSensors();

  Serial.println("[BOOT] Inicializando DHT11...");
  delay(1000);
  dhtOk = readDht11(true);

  Serial.println("[BOOT] Inicializando microSD...");
  SPI.begin(sdSckPin, sdMisoPin, sdMosiPin, sdCsPin);
  sdOk = sd.begin(SdSpiConfig(sdCsPin, SHARED_SPI, SD_SCK_MHZ(4)));
  if (!sdOk) {
    Serial.printf("[SD] Erro SdFat: code=0x%02X data=0x%02X\n", sd.sdErrorCode(), sd.sdErrorData());
  }

  Serial.println("[BOOT] Inicializando LittleFS...");
  fsOk = LittleFS.begin(true);

  Serial.println("[BOOT] Iniciando Wi-Fi AP+STA...");
  prefs.begin("smartpack", false);
  staSsid = prefs.getString("ssid", "");
  staPass = prefs.getString("pass", "");
  remoteApiUrl = prefs.getString("apiUrl", "https://smartpack-esp32.netlify.app");

  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(apSsid, apPass);
  if (staSsid.length() > 0) {
    WiFi.begin(staSsid.c_str(), staPass.c_str());
  }

  server.on("/", HTTP_GET, handleRoot);
  server.on("/relatorio", HTTP_GET, handleRoot);
  server.on("/api/status", HTTP_GET, handleStatus);
  server.on("/api/wifi", HTTP_GET, handleWifiGet);
  server.on("/api/wifi/scan", HTTP_GET, handleWifiScan);
  server.on("/api/wifi", HTTP_POST, handleWifiPost);
  server.on("/api/wifi", HTTP_OPTIONS, handleOptions);
  server.on("/api/entrega/iniciar", HTTP_POST, handleStart);
  server.on("/api/entrega/iniciar", HTTP_OPTIONS, handleOptions);
  server.on("/api/entrega/finalizar", HTTP_POST, handleFinish);
  server.on("/api/entrega/finalizar", HTTP_OPTIONS, handleOptions);
  server.on("/api/eventos", HTTP_GET, handleEvents);
  server.on("/api/relatorio", HTTP_GET, handleReportJson);
  server.begin();

  Serial.println("SmartPack ESP32 iniciado");
  Serial.printf("AP IP: %s\n", WiFi.softAPIP().toString().c_str());
  Serial.printf("MPU6050: %s | RTC DS3231: %s | DHT11: %s | microSD: %s\n",
                mpuOk ? "OK" : "AUSENTE",
                rtcOk ? "OK" : "AUSENTE",
                dhtOk ? "OK" : "AUSENTE",
                sdOk ? "OK" : "AUSENTE");

  startDelivery("PED-0001");
}

void loop() {
  server.handleClient();

  unsigned long now = millis();
  if ((ledActive || buzzerActive) && now >= alarmUntilMs) {
    ledActive = false;
    buzzerActive = false;
    digitalWrite(ledPin, LOW);
    digitalWrite(buzzerPin, LOW);
  }

  if (now - lastSampleMs < sampleIntervalMs) return;
  lastSampleMs = now;

  if (now - lastTelemetryMs >= telemetryIntervalMs) {
    lastTelemetryMs = now;
    sendTelemetryToRemote();
    syncEventsToRemote();
  }

  readMpu6050();

  if (now - lastDhtMs >= dhtIntervalMs) {
    lastDhtMs = now;
    readDht11();
  }

  if (!deliveryActive) return;

  if (currentAccelG > maxAccelG) maxAccelG = currentAccelG;
  if (currentTiltDeg > maxTiltDeg) maxTiltDeg = currentTiltDeg;

  float deltaG = fabsf(currentAccelG - 1.0f);
  if (mpuOk && deltaG > criticalImpactThresholdG && (now - lastImpactMs) > impactDebounceMs) {
    lastImpactMs = now;
    recordEvent("Impacto critico detectado", String(currentAccelG, 2) + " g", "CRITICO");
    syncEventsToRemote();
  } else if (mpuOk && deltaG > moderateImpactThresholdG && (now - lastImpactMs) > impactDebounceMs) {
    lastImpactMs = now;
    recordEvent("Impacto moderado detectado", String(currentAccelG, 2) + " g", "ALERTA");
    syncEventsToRemote();
  } else if (mpuOk && deltaG > lightImpactThresholdG && (now - lastImpactMs) > lightImpactDebounceMs) {
    lastImpactMs = now;
    recordEvent("Movimentacao / impacto leve", String(currentAccelG, 2) + " g", "INFO");
  }

  if (mpuOk && currentTiltDeg > tiltThresholdDeg) {
    if (tiltStartMs == 0) {
      tiltStartMs = now;
    } else if ((now - tiltStartMs) > tiltDurationMs && !tiltTriggered) {
      tiltTriggered = true;
      recordEvent("Inclinacao > 40 graus por mais de 2 s", String(currentTiltDeg, 0) + " graus", "ALERTA");
    }
  } else {
    tiltStartMs = 0;
    tiltTriggered = false;
  }

  if (dhtOk && !isnan(currentTempC)) {
    if (currentTempC > maxTempC) maxTempC = currentTempC;
    if (isnan(lastLoggedTempC) || fabsf(currentTempC - lastLoggedTempC) >= 1.0f) {
      lastLoggedTempC = currentTempC;
      recordEvent("Temperatura registrada", String(currentTempC, 1) + " C", "INFO");
    }
    bool overTemp = currentTempC > tempThresholdC;
    if (overTemp && !tempTriggered) {
      recordEvent("Temperatura acima de 30 C", String(currentTempC, 1) + " C", "ALERTA");
    }
    tempTriggered = overTemp;
  }

  if (dhtOk && !isnan(currentHumPct)) {
    if (currentHumPct > maxHumPct) maxHumPct = currentHumPct;
    if (isnan(lastLoggedHumPct) || fabsf(currentHumPct - lastLoggedHumPct) >= 3.0f) {
      lastLoggedHumPct = currentHumPct;
      recordEvent("Umidade registrada", String(currentHumPct, 1) + " %", "INFO");
    }
    bool overHum = currentHumPct > humThresholdPct;
    if (overHum && !humTriggered) {
      recordEvent("Umidade acima de 75 %", String(currentHumPct, 1) + " %", "ALERTA");
    }
    humTriggered = overHum;
  }
}
