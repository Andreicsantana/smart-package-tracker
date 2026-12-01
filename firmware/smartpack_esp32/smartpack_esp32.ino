#include <WiFi.h>
#include <WebServer.h>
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

const float impactThresholdG = 1.2f;
const unsigned long impactDebounceMs = 500;
const float tiltThresholdDeg = 40.0f;
const unsigned long tiltDurationMs = 2000;
const float tempThresholdC = 30.0f;
const float humThresholdPct = 75.0f;
const unsigned long alarmDurationMs = 2500;
const unsigned long sampleIntervalMs = 200;
const unsigned long dhtIntervalMs = 2000;

struct EventRecord {
  int id;
  String timestamp;
  String type;
  String value;
  String level;
};

const int maxEventsInMemory = 80;
EventRecord events[maxEventsInMemory];
int eventCount = 0;

WebServer server(80);
SdFs sd;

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

  float ax = rawX / 16384.0f;
  float ay = rawY / 16384.0f;
  float az = rawZ / 16384.0f;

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
  if (level != "INFO") {
    triggerAlarm();
  }
  Serial.printf("[%s] %s | %s (%s)\n", ev.timestamp.c_str(), level.c_str(), type.c_str(), value.c_str());
}

void startDelivery(const String& orderId) {
  currentOrderId = cleanOrderId(orderId);
  eventCount = 0;
  deliveryActive = true;
  maxTempC = 0.0f;
  maxHumPct = 0.0f;
  maxTiltDeg = 0.0f;
  maxAccelG = 0.0f;
  tiltStartMs = 0;
  tiltTriggered = false;
  tempTriggered = false;
  humTriggered = false;
  recordEvent("Monitoramento iniciado", "/pedidos/" + currentOrderId + ".csv criado", "INFO");
}

void finishDelivery() {
  if (!deliveryActive) return;
  recordEvent("Entrega finalizada", "Relatorio consolidado para o QR Code", "INFO");
  deliveryActive = false;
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

void handleStatus() {
  String tempStr = isnan(currentTempC) ? "null" : String(currentTempC, 1);
  String humStr = isnan(currentHumPct) ? "null" : String(currentHumPct, 1);

  String json = "{";
  json += "\"pedido_id\":\"" + currentOrderId + "\",";
  json += "\"entrega_ativa\":" + String(deliveryActive ? "true" : "false") + ",";
  json += "\"wifi_conectado\":true,";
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
  sendJson(200, json);
}

void handleStart() {
  String body = server.arg("plain");
  String orderId = extractJsonField(body, "pedido_id");
  if (orderId.length() == 0 && server.hasArg("pedido_id")) {
    orderId = server.arg("pedido_id");
  }
  startDelivery(orderId);
  sendJson(200, "{\"ok\":true,\"pedido_id\":\"" + currentOrderId + "\",\"arquivo\":\"/pedidos/" + currentOrderId + ".csv\"}");
}

void handleFinish() {
  finishDelivery();
  sendJson(200, "{\"ok\":true,\"pedido_id\":\"" + currentOrderId + "\"}");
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

void handleRoot() {
  if (fsOk && LittleFS.exists("/index.html")) {
    File f = LittleFS.open("/index.html", "r");
    server.streamFile(f, "text/html");
    f.close();
    return;
  }
  sendJson(200, "{\"status\":\"SmartPack ESP32 API online\",\"dht_ok\":" + String(dhtOk ? "true" : "false") + "}");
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

  Serial.println("[BOOT] Iniciando Wi-Fi AP...");
  WiFi.mode(WIFI_AP);
  WiFi.softAP(apSsid, apPass);

  server.on("/", HTTP_GET, handleRoot);
  server.on("/relatorio", HTTP_GET, handleRoot);
  server.on("/api/status", HTTP_GET, handleStatus);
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

  readMpu6050();

  if (now - lastDhtMs >= dhtIntervalMs) {
    lastDhtMs = now;
    readDht11();
  }

  if (!deliveryActive) return;

  if (currentAccelG > maxAccelG) maxAccelG = currentAccelG;
  if (currentTiltDeg > maxTiltDeg) maxTiltDeg = currentTiltDeg;

  if (mpuOk && fabsf(currentAccelG - 1.0f) > impactThresholdG && (now - lastImpactMs) > impactDebounceMs) {
    lastImpactMs = now;
    recordEvent("Impacto detectado", String(currentAccelG, 2) + " g", "CRITICO");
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
    bool overTemp = currentTempC > tempThresholdC;
    if (overTemp && !tempTriggered) {
      recordEvent("Temperatura acima de 30 C", String(currentTempC, 1) + " C", "ALERTA");
    }
    tempTriggered = overTemp;
  }

  if (dhtOk && !isnan(currentHumPct)) {
    if (currentHumPct > maxHumPct) maxHumPct = currentHumPct;
    bool overHum = currentHumPct > humThresholdPct;
    if (overHum && !humTriggered) {
      recordEvent("Umidade acima de 75 %", String(currentHumPct, 1) + " %", "ALERTA");
    }
    humTriggered = overHum;
  }
}
