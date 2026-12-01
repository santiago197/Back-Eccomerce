import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Migraciones en orden; PRAGMA user_version guarda la última aplicada.
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS orders (
     order_id        TEXT PRIMARY KEY,
     payload_hash    TEXT NOT NULL,
     source_payload  TEXT NOT NULL,
     erp_payload     TEXT,
     status          TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','RETRYING','SENT','FAILED')),
     attempts        INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL,
     locked_until    INTEGER,
     last_error      TEXT,
     erp_id          TEXT,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_orders_status_next ON orders (status, next_attempt_at);`,
];

export function openDb(path = ':memory:') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000;');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  migrate(db);
  return db;
}

export function migrate(db) {
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
