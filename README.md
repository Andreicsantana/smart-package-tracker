# SmartPack — Transport Traceability System

ESP32-based embedded system for monitoring and auditing transport conditions in reusable packaging for fragile goods. It records impacts, tilt, temperature, and humidity locally to a microSD card (with RTC DS3231 timestamps) and syncs with the cloud for order-ID lookup and QR Code reporting.

## Project Structure

```text
smart-package-tracker/
├── firmware/smartpack_esp32/
│   ├── smartpack_esp32.ino       # ESP32 firmware (sensors, microSD, AP+STA, HTTPS sync, and 192.168.4.1 setup UI)
│   └── data/index.html           # Optional LittleFS copy
├── frontend/
│   ├── index.html                # Web dashboard (Operation, Report with SVG charts, and QR Label)
│   ├── netlify.toml
│   ├── styles/main.css
│   └── js/
│       ├── app.js
│       ├── qrcode.min.js         # Offline QR Code generator
│       ├── services/apiService.js
│       └── utils/format.js
├── netlify/functions/
│   └── api.mjs                   # Production Serverless API (@netlify/blobs)
├── api/                          # Alternative local API (Node.js 22 + SQLite)
│   ├── package.json
│   └── src/
│       ├── server.js
│       ├── db/database.js
│       ├── routes/apiRoutes.js
│       ├── services/orderService.js
│       └── utils/http.js
├── docs/
│   └── VISAO_GERAL_APRESENTACAO.md
├── netlify.toml
└── package.json
```

## Hardware Pinout (ESP32 DevKit V1)

| Component | Interface | ESP32 Pins | Notes |
|---|---|---|---|
| MPU6050 (GY-521) | I²C (`0x69`) | `SDA D21`, `SCL D22` | `AD0` tied to `3V3`; `±8g` range at `50 Hz` |
| RTC DS3231 | I²C (`0x68`) | `SDA D21`, `SCL D22` | Offline battery-backed timestamping |
| DHT11 | Digital (1-wire) | `DATA D4` (`GPIO 4`) | Sampled every `2 s` |
| microSD Reader | SPI | `CS D5`, `SCK D18`, `MISO D19`, `MOSI D23`, `VCC VIN (5V)` | FAT32 card · `/pedidos/<ID>.csv` |
| Alert LED | GPIO | `D26` (`GPIO 26`) | `220 Ω` resistor to `GND` |
| Buzzer | GPIO | `D27` (`GPIO 27`) | Triggered only on `CRITICO` events |

## Getting Started

### 1. Firmware (ESP32)
1. In the Arduino IDE, install the `esp32` board package (Espressif Systems) and the `SdFat` library (Bill Greiman).
2. Open [smartpack_esp32.ino](firmware/smartpack_esp32/smartpack_esp32.ino), select **ESP32 Dev Module** and your serial port, then click **Upload**.
3. Connect to the `SmartPack-ESP32` Wi-Fi network (password `12345678`) and open `http://192.168.4.1` to select a 2.4 GHz Wi-Fi network, set the API URL, and start/finish deliveries.

### 2. Local Server (Optional, Node.js 22+)
```bash
cd api
npm start
```
Open `http://localhost:3000`.

### 3. Production (Netlify)
- Live app and API: `https://smartpack-esp32.netlify.app`
- Direct order report route: `/relatorio?id=PED-0001`

## API Endpoints

- `GET /api/pedidos` — list recorded orders
- `GET /api/status?pedido=<ID>` — current order state and latest telemetry
- `POST /api/entrega/iniciar` — start an order (`{"pedido_id": "PED-0001"}`)
- `POST /api/entrega/finalizar` — finish the active order
- `POST /api/telemetry` — receive real-time sensor telemetry from the ESP32
- `POST /api/eventos` — store events with deduplication
- `GET /api/eventos?pedido=<ID>` — list events for an order
- `GET /api/relatorio?id=<ID>` — consolidated summary, peak values, and timeline
