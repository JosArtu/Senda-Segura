import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Each entry runs once, in order. Never edit an applied migration; append a new one.
const migrations = [
  `
  CREATE TABLE staff_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('ranger', 'admin')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE staff_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    last_used_at TEXT NOT NULL
  );
  CREATE INDEX staff_sessions_user ON staff_sessions(user_id);

  CREATE TABLE incidents (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL CHECK (category IN ('injury', 'lost', 'other')),
    alert_created_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    first_channel TEXT NOT NULL CHECK (first_channel IN ('internet', 'lora', 'sms')),
    latitude REAL,
    longitude REAL,
    accuracy_meters REAL,
    outside_service_area INTEGER NOT NULL DEFAULT 0,
    visitor_name TEXT,
    visitor_phone TEXT,
    note TEXT,
    beacon_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('recibida', 'en_atencion', 'cerrada')),
    status_updated_at TEXT NOT NULL,
    assigned_to INTEGER REFERENCES staff_users(id),
    anonymized_at TEXT
  );
  CREATE INDEX incidents_status ON incidents(status, received_at);

  CREATE TABLE incident_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    channel TEXT NOT NULL CHECK (channel IN ('internet', 'lora', 'sms')),
    received_at TEXT NOT NULL,
    beacon_id TEXT,
    frame_counter INTEGER,
    ack_status TEXT
  );
  CREATE INDEX incident_receipts_incident ON incident_receipts(incident_id);

  CREATE TABLE incident_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    from_status TEXT,
    to_status TEXT NOT NULL,
    changed_at TEXT NOT NULL,
    staff_id INTEGER REFERENCES staff_users(id),
    note TEXT
  );
  CREATE INDEX incident_history_incident ON incident_history(incident_id);

  CREATE TABLE trail_events (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    custom_title TEXT,
    description TEXT NOT NULL,
    x REAL NOT NULL,
    y REAL NOT NULL,
    label TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('visitante', 'rescatista')),
    status TEXT NOT NULL CHECK (status IN ('pendiente', 'publicado', 'descartado')),
    created_at TEXT NOT NULL,
    reported_at TEXT NOT NULL,
    created_by INTEGER REFERENCES staff_users(id),
    reviewed_by INTEGER REFERENCES staff_users(id),
    reviewed_at TEXT
  );
  CREATE INDEX trail_events_status ON trail_events(status, reported_at);

  CREATE TABLE beacons (
    device_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    last_frame_counter INTEGER
  );

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    staff_id INTEGER REFERENCES staff_users(id),
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    detail TEXT
  );
  CREATE INDEX audit_log_at ON audit_log(at);
  `,
];

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)');
  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => row.version),
  );
  migrations.forEach((sql, index) => {
    const version = index + 1;
    if (applied.has(version)) return;
    transaction(db, () => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
    });
  });
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
