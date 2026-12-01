const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dbPath = process.env.DB_PATH || path.join(__dirname, '..', '..', 'smartpack.db');
const db = new DatabaseSync(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    active INTEGER NOT NULL DEFAULT 1,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    max_temp_c REAL NOT NULL DEFAULT 0,
    max_hum_pct REAL NOT NULL DEFAULT 0,
    max_tilt_deg REAL NOT NULL DEFAULT 0,
    max_accel_g REAL NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    rtc_timestamp TEXT NOT NULL,
    type TEXT NOT NULL,
    value TEXT NOT NULL,
    level TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS telemetry (
    order_id TEXT PRIMARY KEY,
    wifi_connected INTEGER NOT NULL DEFAULT 1,
    sd_ok INTEGER NOT NULL DEFAULT 0,
    dht_ok INTEGER NOT NULL DEFAULT 0,
    rtc_ok INTEGER NOT NULL DEFAULT 0,
    mpu_ok INTEGER NOT NULL DEFAULT 0,
    rtc_timestamp TEXT NOT NULL DEFAULT '',
    temp_c REAL,
    hum_pct REAL,
    tilt_deg REAL NOT NULL DEFAULT 0,
    accel_g REAL NOT NULL DEFAULT 1,
    led INTEGER NOT NULL DEFAULT 0,
    buzzer INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
`);

module.exports = db;
