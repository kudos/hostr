// State for the request service: every message it has handled (so nothing is
// answered twice), each request and where it's got to, every email it sent,
// and a log of events for the daily summary. One SQLite file, next to the
// index on storage-01.
//
// A request moves awaiting -> confirmed -> building -> sent, or ends as
// escalated (handed to a person) or lapsed (never confirmed).
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    handledAt TEXT NOT NULL,
    outcome TEXT NOT NULL,
    requestId INTEGER
  );
  CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tokenHash TEXT UNIQUE,
    email TEXT NOT NULL,
    userId INTEGER NOT NULL,
    state TEXT NOT NULL,
    subject TEXT,
    thread TEXT NOT NULL DEFAULT '[]',
    createdAt TEXT NOT NULL,
    confirmedAt TEXT,
    finishedAt TEXT,
    archiveToken TEXT,
    archiveCreated TEXT,
    archive TEXT,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS requests_user ON requests (userId, state);
  CREATE INDEX IF NOT EXISTS requests_state ON requests (state, confirmedAt);
  CREATE TABLE IF NOT EXISTS sent (
    messageId TEXT PRIMARY KEY,
    requestId INTEGER,
    kind TEXT NOT NULL,
    recipient TEXT NOT NULL,
    sentAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sent_recipient ON sent (recipient, sentAt);
  CREATE TABLE IF NOT EXISTS events (
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    requestId INTEGER
  );
  CREATE INDEX IF NOT EXISTS events_at ON events (at);
`;

const iso = (date = new Date()) => date.toISOString();

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function openRequests(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

// When the service first ran. Mail that arrived before then is left alone.
export function startedAt(db, now = new Date()) {
  let value = getMeta(db, 'startedAt');
  if (!value) {
    value = iso(now);
    setMeta(db, 'startedAt', value);
  }
  return new Date(value);
}

export function isHandled(db, messageId) {
  return Boolean(db.prepare('SELECT 1 FROM messages WHERE id = ?').get(messageId));
}

export function recordMessage(db, messageId, outcome, requestId = null) {
  db.prepare('INSERT OR REPLACE INTO messages (id, handledAt, outcome, requestId) VALUES (?, ?, ?, ?)')
    .run(messageId, iso(), outcome, requestId);
}

export function logEvent(db, kind, requestId = null, at = new Date()) {
  db.prepare('INSERT INTO events (at, kind, requestId) VALUES (?, ?, ?)').run(iso(at), kind, requestId);
}

export function eventCounts(db, since) {
  const counts = {};
  for (const row of db.prepare('SELECT kind, count(*) AS n FROM events WHERE at >= ? GROUP BY kind').all(iso(since))) {
    counts[row.kind] = row.n;
  }
  return counts;
}

function decode(row) {
  if (!row) return row;
  return {
    ...row,
    thread: JSON.parse(row.thread || '[]'),
    archive: row.archive ? JSON.parse(row.archive) : null,
  };
}

export function createRequest(db, {
  tokenHash, email, userId, subject, thread, now = new Date(),
}) {
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO requests (tokenHash, email, userId, state, subject, thread, createdAt)
    VALUES (?, ?, ?, 'awaiting', ?, ?, ?)
  `).run(tokenHash, email, userId, subject ?? null, JSON.stringify(thread || []), iso(now));
  return Number(lastInsertRowid);
}

export function getRequest(db, id) {
  return decode(db.prepare('SELECT * FROM requests WHERE id = ?').get(id));
}

export function requestByToken(db, token) {
  return decode(db.prepare('SELECT * FROM requests WHERE tokenHash = ?').get(hashToken(token)));
}

const UPDATABLE = new Set([
  'state', 'thread', 'confirmedAt', 'finishedAt', 'archiveToken', 'archiveCreated', 'archive', 'detail',
]);

export function updateRequest(db, id, fields) {
  const entries = Object.entries(fields);
  for (const [key] of entries) if (!UPDATABLE.has(key)) throw new Error(`Can't update ${key}`);
  const values = entries.map(([key, value]) => {
    if (key === 'thread' || key === 'archive') return value == null ? null : JSON.stringify(value);
    if (value instanceof Date) return iso(value);
    return value ?? null;
  });
  db.prepare(`UPDATE requests SET ${entries.map(([key]) => `${key} = ?`).join(', ')} WHERE id = ?`)
    .run(...values, id);
}

// Requests for an account in a given state.
export function requestsForUser(db, userId, states) {
  return db.prepare(`SELECT * FROM requests WHERE userId = ? AND state IN (${states.map(() => '?').join(', ')}) ORDER BY id`)
    .all(userId, ...states)
    .map(decode);
}

// Unconfirmed requests older than the cutoff become lapsed; returns their ids.
export function lapseRequests(db, olderThan, now = new Date()) {
  const rows = db.prepare('SELECT id FROM requests WHERE state = \'awaiting\' AND createdAt < ?').all(iso(olderThan));
  const lapse = db.prepare('UPDATE requests SET state = \'lapsed\', finishedAt = ? WHERE id = ?');
  for (const { id } of rows) lapse.run(iso(now), id);
  return rows.map((r) => r.id);
}

// The next request to build: one interrupted mid-build first, then the
// longest-confirmed.
export function nextQueued(db) {
  return decode(db.prepare(`
    SELECT * FROM requests WHERE state IN ('building', 'confirmed')
    ORDER BY state = 'building' DESC, confirmedAt, id LIMIT 1
  `).get());
}

export function queuedCount(db) {
  return db.prepare('SELECT count(*) AS n FROM requests WHERE state IN (\'building\', \'confirmed\')').get().n;
}

// The most recent archive made for an account, if any.
export function latestArchive(db, userId) {
  return decode(db.prepare(`
    SELECT * FROM requests WHERE userId = ? AND archiveCreated IS NOT NULL AND state = 'sent'
    ORDER BY archiveCreated DESC LIMIT 1
  `).get(userId));
}

export function recordSent(db, {
  messageId, requestId = null, kind, recipient, at = new Date(),
}) {
  db.prepare('INSERT INTO sent (messageId, requestId, kind, recipient, sentAt) VALUES (?, ?, ?, ?, ?)')
    .run(messageId, requestId, kind, recipient.toLowerCase(), iso(at));
}

// The first of these Message-IDs that is one we sent.
export function findSent(db, messageIds) {
  const find = db.prepare('SELECT * FROM sent WHERE messageId = ?');
  for (const id of messageIds) {
    const row = find.get(id);
    if (row) return row;
  }
  return null;
}

// How many unprompted emails went to an address since a time, for the cap.
export function sentCount(db, recipient, since, kinds) {
  return db.prepare(`SELECT count(*) AS n FROM sent WHERE recipient = ? AND sentAt >= ? AND kind IN (${kinds.map(() => '?').join(', ')})`)
    .get(recipient.toLowerCase(), iso(since), ...kinds).n;
}
