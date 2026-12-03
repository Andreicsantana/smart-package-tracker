# SmartPack — Rastreabilidade de Transporte

Sistema embarcado com ESP32 para monitoramento e auditoria de condições de transporte em embalagens reutilizáveis. Registra impactos, inclinação, temperatura e umidade localmente em cartão microSD (com carimbo de data/hora do RTC DS3231) e sincroniza com a nuvem para consulta por número do pedido ou QR Code.

## Estrutura do projeto

```text
smart-package-tracker/
├── firmware/smartpack_esp32/
│   ├── smartpack_esp32.ino       # Firmware ESP32 (sensores, microSD, AP+STA, sync HTTPS e tela 192.168.4.1)
│   └── data/index.html           # Cópia opcional para LittleFS
├── frontend/
│   ├── index.html                # Painel web (Operação, Relatório com dashboards e Etiqueta QR)
│   ├── netlify.toml
│   ├── styles/main.css
│   └── js/
│       ├── app.js
│       ├── qrcode.min.js         # Gerador de QR Code offline
│       ├── services/apiService.js
│       └── utils/format.js
├── netlify/functions/
│   └── api.mjs                   # API Serverless em produção (@netlify/blobs)
├── api/                          # API local alternativa (Node.js 22 + SQLite)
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

## Pinagem do hardware (ESP32 DevKit V1)

| Componente | Interface | Pinos no ESP32 | Observação |
|---|---|---|---|
| MPU6050 (GY-521) | I²C (`0x69`) | `SDA D21`, `SCL D22` | `AD0` ligado ao `3V3`; faixa `±8g` a `50 Hz` |
| RTC DS3231 | I²C (`0x68`) | `SDA D21`, `SCL D22` | Timestamp offline |
| DHT11 | Digital (1 fio) | `DATA D4` (`GPIO 4`) | Leitura a cada `2 s` |
| Leitor microSD | SPI | `CS D5`, `SCK D18`, `MISO D19`, `MOSI D23`, `VCC VIN (5V)` | Cartão FAT32 · `/pedidos/<ID>.csv` |
| LED de alerta | GPIO | `D26` (`GPIO 26`) | Resistor `220 Ω` → `GND` |
| Buzzer | GPIO | `D27` (`GPIO 27`) | Acionado apenas em eventos `CRITICO` |

## Como executar

### 1. Firmware (ESP32)
1. Na Arduino IDE, instale o pacote `esp32` (Espressif Systems) e a biblioteca `SdFat` (Bill Greiman).
2. Abra [smartpack_esp32.ino](firmware/smartpack_esp32/smartpack_esp32.ino), selecione **ESP32 Dev Module** e a porta serial do dispositivo e clique em **Upload**.
3. Conecte no Wi-Fi `SmartPack-ESP32` (senha `12345678`) e acesse `http://192.168.4.1` para selecionar a rede Wi-Fi 2,4 GHz, configurar a URL da API e iniciar/finalizar entregas.

### 2. Servidor local (opcional, Node.js 22+)
```bash
cd api
npm start
```
Acesse `http://localhost:3000`.

### 3. Produção (Netlify)
- Aplicação e API publicadas em: `https://smartpack-esp32.netlify.app`
- Consulta direta de relatório por pedido: `/relatorio?id=PED-0001`

## Endpoints da API

- `GET /api/pedidos` — lista os pedidos registrados
- `GET /api/status?pedido=<ID>` — estado atual e última telemetria do pedido
- `POST /api/entrega/iniciar` — inicia um pedido (`{"pedido_id": "PED-0001"}`)
- `POST /api/entrega/finalizar` — encerra o pedido ativo
- `POST /api/telemetry` — recebe leituras em tempo real do ESP32
- `POST /api/eventos` — registra eventos com deduplicação
- `GET /api/eventos?pedido=<ID>` — lista eventos do pedido
- `GET /api/relatorio?id=<ID>` — resumo consolidado, máximos e linha do tempo
