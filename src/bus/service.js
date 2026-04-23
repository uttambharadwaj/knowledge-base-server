import { getBusDb } from './db.js';
import { getBusPollMs, getBusResourceLimit, getBusRetentionMessages } from './config.js';

const busListeners = new Set();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseMetadata(metadataJson) {
  if (!metadataJson) return null;
  return JSON.parse(metadataJson);
}

function mapMessage(row) {
  return {
    id: row.id,
    channel: row.channel,
    sender: row.sender,
    kind: row.kind,
    body: row.body,
    metadata: parseMetadata(row.metadata_json),
    created_at: row.created_at,
  };
}

function requireText(value, name) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(`${name} is required`);
  return trimmed;
}

function clampLimit(limit, fallback = 50, max = 500) {
  const value = Number(limit);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), max);
}

function normalizeSince(since) {
  const value = Number(since);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function normalizeTimeout(timeout_ms) {
  return clampLimit(timeout_ms, 30000, 300000);
}

function readReaderState(reader, channel) {
  const row = getBusDb().prepare(`
    SELECT last_seen_id, notify_cursor
    FROM bus_readers
    WHERE reader = ? AND channel = ?
  `).get(reader, channel);
  const lastSeenId = normalizeSince(row?.last_seen_id ?? 0);
  const notifyCursor = Math.max(lastSeenId, normalizeSince(row?.notify_cursor ?? 0));
  return { last_seen_id: lastSeenId, notify_cursor: notifyCursor };
}

function writeReaderCursor(reader, channel, lastSeenId) {
  getBusDb().prepare(`
    INSERT INTO bus_readers (reader, channel, last_seen_id, notify_cursor, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(reader, channel) DO UPDATE SET
      last_seen_id = CASE
        WHEN excluded.last_seen_id > bus_readers.last_seen_id THEN excluded.last_seen_id
        ELSE bus_readers.last_seen_id
      END,
      notify_cursor = CASE
        WHEN excluded.notify_cursor > bus_readers.notify_cursor THEN excluded.notify_cursor
        ELSE bus_readers.notify_cursor
      END,
      updated_at = CURRENT_TIMESTAMP
  `).run(reader, channel, normalizeSince(lastSeenId), normalizeSince(lastSeenId));
}

function writeNotifyCursor(reader, channel, notifyCursor) {
  getBusDb().prepare(`
    INSERT INTO bus_readers (reader, channel, last_seen_id, notify_cursor, updated_at)
    VALUES (?, ?, 0, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(reader, channel) DO UPDATE SET
      notify_cursor = CASE
        WHEN excluded.notify_cursor > bus_readers.notify_cursor THEN excluded.notify_cursor
        ELSE bus_readers.notify_cursor
      END,
      updated_at = CURRENT_TIMESTAMP
  `).run(reader, channel, normalizeSince(notifyCursor));
}

function emitBusMessage(message) {
  for (const listener of busListeners) {
    listener(message);
  }
}

export function onBusMessage(listener) {
  busListeners.add(listener);
  return () => busListeners.delete(listener);
}

export function sendBusMessage({ channel, sender, message, kind = 'message', metadata_json }) {
  const db = getBusDb();
  const cleanChannel = requireText(channel, 'channel');
  const cleanSender = requireText(sender, 'sender');
  const cleanMessage = requireText(message, 'message');
  const cleanKind = requireText(kind, 'kind');
  const metadata = metadata_json ? JSON.stringify(JSON.parse(metadata_json)) : null;

  const result = db.prepare(`
    INSERT INTO bus_messages (channel, sender, kind, body, metadata_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(cleanChannel, cleanSender, cleanKind, cleanMessage, metadata);

  pruneChannel(cleanChannel);
  const created = getMessageById(result.lastInsertRowid);
  emitBusMessage(created);
  return created;
}

function pruneChannel(channel) {
  const keep = getBusRetentionMessages();
  const db = getBusDb();
  db.prepare(`
    DELETE FROM bus_messages
    WHERE channel = ?
      AND id NOT IN (
        SELECT id FROM bus_messages
        WHERE channel = ?
        ORDER BY id DESC
        LIMIT ?
      )
  `).run(channel, channel, keep);
}

export function getMessageById(id) {
  const row = getBusDb().prepare(`
    SELECT id, channel, sender, kind, body, metadata_json, created_at
    FROM bus_messages
    WHERE id = ?
  `).get(id);
  return row ? mapMessage(row) : null;
}

export function getBusInbox({ channel, since = 0, limit = 50 }) {
  const cleanChannel = requireText(channel, 'channel');
  const cursor = normalizeSince(since);
  const pageSize = clampLimit(limit);
  const db = getBusDb();

  const rows = db.prepare(`
    SELECT id, channel, sender, kind, body, metadata_json, created_at
    FROM bus_messages
    WHERE channel = ? AND id > ?
    ORDER BY id ASC
    LIMIT ?
  `).all(cleanChannel, cursor, pageSize);

  const messages = rows.map(mapMessage);
  const latest = db.prepare(`
    SELECT MAX(id) AS latest_id
    FROM bus_messages
    WHERE channel = ?
  `).get(cleanChannel);

  return {
    channel: cleanChannel,
    messages,
    count: messages.length,
    next_since: messages.at(-1)?.id ?? cursor,
    latest_id: latest?.latest_id ?? cursor,
  };
}

export async function waitForBusInbox({ channel, since = 0, timeout_ms = 30000, limit = 50 }) {
  const cleanChannel = requireText(channel, 'channel');
  const cursor = normalizeSince(since);
  const timeout = normalizeTimeout(timeout_ms);
  const deadline = Date.now() + timeout;

  while (Date.now() <= deadline) {
    const inbox = getBusInbox({ channel: cleanChannel, since: cursor, limit });
    if (inbox.count > 0) {
      return { ...inbox, timed_out: false };
    }
    await sleep(getBusPollMs());
  }

  const latest = getBusInbox({ channel: cleanChannel, since: cursor, limit: 1 });
  return {
    channel: cleanChannel,
    messages: [],
    count: 0,
    next_since: cursor,
    latest_id: latest.latest_id,
    timed_out: true,
  };
}

export async function readBusInbox({ channel, reader, limit = 50, wait = false, timeout_ms = 30000, peek = false }) {
  const cleanChannel = requireText(channel, 'channel');
  const cleanReader = requireText(reader, 'reader');
  const shouldWait = wait === true || wait === 'true';
  const shouldPeek = peek === true || peek === 'true';
  const { last_seen_id: cursor, notify_cursor } = readReaderState(cleanReader, cleanChannel);

  const inbox = shouldWait
    ? await waitForBusInbox({ channel: cleanChannel, since: cursor, timeout_ms, limit })
    : getBusInbox({ channel: cleanChannel, since: cursor, limit });

  if (!shouldPeek && inbox.count > 0) {
    writeReaderCursor(cleanReader, cleanChannel, inbox.next_since);
  }

  return {
    reader: cleanReader,
    ...inbox,
    cursor,
    notify_cursor: shouldPeek ? notify_cursor : Math.max(notify_cursor, inbox.next_since),
    advanced: shouldPeek ? false : inbox.count > 0,
  };
}

function readNotificationRows(channel, reader, since, limit) {
  const db = getBusDb();
  const rows = db.prepare(`
    SELECT id, channel, sender, kind, body, metadata_json, created_at
    FROM bus_messages
    WHERE channel = ? AND sender != ? AND id > ?
    ORDER BY id ASC
    LIMIT ?
  `).all(channel, reader, since, limit);
  const stats = db.prepare(`
    SELECT
      SUM(CASE WHEN sender != ? THEN 1 ELSE 0 END) AS total_new,
      MAX(id) AS latest_id
    FROM bus_messages
    WHERE channel = ? AND id > ?
  `).get(reader, channel, since);
  return {
    rows,
    total_new: Number(stats?.total_new ?? 0),
    latest_id: normalizeSince(stats?.latest_id ?? since),
  };
}

function sanitizeDigestText(value) {
  return String(value ?? '')
    .replace(/[<>\`]/g, '')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizePreview(body, maxChars = 80) {
  const firstLine = String(body ?? '').split(/\r?\n/, 1)[0] ?? '';
  const normalized = sanitizeDigestText(firstLine);

  if (!normalized) return '(no preview)';
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function readBusNotifications({ channel, reader, limit = 5, preview_chars = 80 }) {
  const cleanChannel = requireText(channel, 'channel');
  const cleanReader = requireText(reader, 'reader');
  const pageSize = clampLimit(limit, 5, 20);
  const previewChars = clampLimit(preview_chars, 80, 240);
  const { last_seen_id, notify_cursor } = readReaderState(cleanReader, cleanChannel);
  const startCursor = Math.max(last_seen_id, notify_cursor);
  const { rows, total_new, latest_id } = readNotificationRows(cleanChannel, cleanReader, startCursor, pageSize);

  return {
    reader: cleanReader,
    channel: cleanChannel,
    last_seen_id,
    notify_cursor,
    total_new,
    latest_id,
    returned_count: rows.length,
    advanced_to: Math.max(latest_id, startCursor),
    messages: rows.map(row => ({
      id: row.id,
      sender: row.sender,
      kind: row.kind,
      preview: sanitizePreview(row.body, previewChars),
    })),
  };
}

export function advanceBusNotifications({ channel, reader, to_id }) {
  const cleanChannel = requireText(channel, 'channel');
  const cleanReader = requireText(reader, 'reader');
  const cursor = normalizeSince(to_id);
  writeNotifyCursor(cleanReader, cleanChannel, cursor);
  const state = readReaderState(cleanReader, cleanChannel);
  return {
    reader: cleanReader,
    channel: cleanChannel,
    notify_cursor: state.notify_cursor,
    last_seen_id: state.last_seen_id,
  };
}

export function formatBusNotificationDigest(notificationState) {
  if (!notificationState || notificationState.total_new === 0) return '';

  const noun = notificationState.total_new === 1 ? 'message' : 'messages';
  const lines = [`[bus] ${sanitizeDigestText(notificationState.channel)} — ${notificationState.total_new} new ${noun}:`];
  for (const message of notificationState.messages) {
    lines.push(`  • #${message.id} ${sanitizeDigestText(message.sender)} (${sanitizeDigestText(message.kind)}) — "${message.preview}"`);
  }
  if (notificationState.total_new > notificationState.messages.length) {
    lines.push(`  • …and ${notificationState.total_new - notificationState.messages.length} more`);
  }
  lines.push(`Run bus_read ${sanitizeDigestText(notificationState.channel)} --reader ${sanitizeDigestText(notificationState.reader)} to consume.`);
  return lines.join('\n');
}

export function readBusChannel(channel, limit = getBusResourceLimit()) {
  const cleanChannel = requireText(channel, 'channel');
  const db = getBusDb();
  const rows = db.prepare(`
    SELECT id, channel, sender, kind, body, metadata_json, created_at
    FROM bus_messages
    WHERE channel = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(cleanChannel, clampLimit(limit, getBusResourceLimit()));

  const messages = rows.reverse().map(mapMessage);
  return {
    channel: cleanChannel,
    messages,
    latest_id: messages.at(-1)?.id ?? 0,
  };
}

export function listBusChannels(limit = 100) {
  return getBusDb().prepare(`
    SELECT channel, MAX(id) AS latest_id, COUNT(*) AS message_count
    FROM bus_messages
    GROUP BY channel
    ORDER BY latest_id DESC
    LIMIT ?
  `).all(clampLimit(limit, 100, 500));
}
