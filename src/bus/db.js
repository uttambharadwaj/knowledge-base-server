import Database from 'better-sqlite3';
import { ensureBusStorage, getBusDbPath } from './config.js';

let db = null;
let dbPath = null;

function addColumnIfMissing(database, table, name, ddl) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(column => column.name === name)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
  }
}

function migrateBusReaders(database) {
  const columns = database.prepare(`PRAGMA table_info(bus_readers)`).all();
  const columnNames = new Set(columns.map(column => column.name));
  const needsRebuild =
    columnNames.has('notify_cursor')
    || !columnNames.has('last_hook_at')
    || !columnNames.has('capabilities_json');

  if (!needsRebuild) return;

  database.exec(`
    CREATE TABLE bus_readers_v3 (
      reader TEXT NOT NULL,
      channel TEXT NOT NULL,
      last_seen_id INTEGER NOT NULL DEFAULT 0,
      last_hook_at TEXT,
      capabilities_json TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (reader, channel)
    );

    INSERT INTO bus_readers_v3 (reader, channel, last_seen_id, last_hook_at, capabilities_json, updated_at)
    SELECT
      reader,
      channel,
      CASE
        WHEN COALESCE(notify_cursor, 0) > COALESCE(last_seen_id, 0) THEN COALESCE(notify_cursor, 0)
        ELSE COALESCE(last_seen_id, 0)
      END,
      NULL,
      NULL,
      COALESCE(updated_at, CURRENT_TIMESTAMP)
    FROM bus_readers;

    DROP TABLE bus_readers;
    ALTER TABLE bus_readers_v3 RENAME TO bus_readers;

    CREATE INDEX IF NOT EXISTS idx_bus_readers_channel
      ON bus_readers(channel);
  `);
}

function initSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS bus_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      sender TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'message',
      body TEXT NOT NULL,
      metadata_json TEXT,
      thread TEXT,
      reply_to INTEGER,
      to_reader TEXT,
      deadline TEXT,
      expects_reply INTEGER NOT NULL DEFAULT 0,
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
      last_hook_at TEXT,
      capabilities_json TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (reader, channel)
    );

    CREATE INDEX IF NOT EXISTS idx_bus_readers_channel
      ON bus_readers(channel);

    CREATE TABLE IF NOT EXISTS bus_presence (
      reader TEXT NOT NULL,
      channel TEXT NOT NULL,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      capabilities_json TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (reader, channel)
    );

    CREATE INDEX IF NOT EXISTS idx_bus_presence_channel
      ON bus_presence(channel);
  `);

  addColumnIfMissing(database, 'bus_messages', 'thread', 'thread TEXT');
  addColumnIfMissing(database, 'bus_messages', 'reply_to', 'reply_to INTEGER');
  addColumnIfMissing(database, 'bus_messages', 'to_reader', 'to_reader TEXT');
  addColumnIfMissing(database, 'bus_messages', 'deadline', 'deadline TEXT');
  addColumnIfMissing(database, 'bus_messages', 'expects_reply', 'expects_reply INTEGER NOT NULL DEFAULT 0');
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_bus_messages_channel_to_reader_id
      ON bus_messages(channel, to_reader, id);
  `);
  migrateBusReaders(database);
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
