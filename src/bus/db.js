import Database from 'better-sqlite3';
import { ensureBusStorage, getBusDbPath } from './config.js';

let db = null;
let dbPath = null;

function initSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS bus_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      sender TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'message',
      body TEXT NOT NULL,
      metadata_json TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_bus_messages_channel_id
      ON bus_messages(channel, id);

    CREATE INDEX IF NOT EXISTS idx_bus_messages_created_at
      ON bus_messages(created_at);

    CREATE TABLE IF NOT EXISTS bus_readers (
      reader TEXT NOT NULL,
      channel TEXT NOT NULL,
      last_seen_id INTEGER NOT NULL DEFAULT 0,
      notify_cursor INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (reader, channel)
    );

    CREATE INDEX IF NOT EXISTS idx_bus_readers_channel
      ON bus_readers(channel);
  `);

  const columns = database.prepare(`PRAGMA table_info(bus_readers)`).all();
  if (!columns.some(column => column.name === 'notify_cursor')) {
    database.exec(`
      ALTER TABLE bus_readers
      ADD COLUMN notify_cursor INTEGER NOT NULL DEFAULT 0;

      UPDATE bus_readers
      SET notify_cursor = CASE
        WHEN last_seen_id > COALESCE(notify_cursor, 0) THEN last_seen_id
        ELSE COALESCE(notify_cursor, 0)
      END;
    `);
  }
}

export function getBusDb() {
  const nextPath = getBusDbPath();
  if (!db || dbPath !== nextPath) {
    closeBusDb();
    ensureBusStorage();
    db = new Database(nextPath);
    db.pragma('journal_mode = WAL');
    initSchema(db);
    dbPath = nextPath;
  }
  return db;
}

export function closeBusDb() {
  if (db) {
    db.close();
    db = null;
    dbPath = null;
  }
}
