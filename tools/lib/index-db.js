// The archive index: a SQLite snapshot of the users and files tables, taken
// once by export-index.js so the Postgres cluster can be torn down. It holds
// only what archive.js needs to find a user's files on disk.
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    email TEXT,
    deletedAt TEXT
  );
  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    userId INTEGER NOT NULL,
    name TEXT,
    originalName TEXT,
    size INTEGER,
    type TEXT,
    createdAt TEXT NOT NULL,
    malwarePositives INTEGER
  );
`;

export const INDEXES = `
  CREATE INDEX IF NOT EXISTS users_email ON users (lower(email));
  CREATE INDEX IF NOT EXISTS files_user ON files (userId, createdAt);
`;

export function openIndex(file, { readOnly = true } = {}) {
  return new DatabaseSync(file, { readOnly });
}

export function findUsers(db, email) {
  return db
    .prepare('SELECT id, email, deletedAt FROM users WHERE lower(email) = lower(?) ORDER BY id')
    .all(email.trim());
}

export function filesForUser(db, userId) {
  return db
    .prepare('SELECT * FROM files WHERE userId = ? ORDER BY createdAt, id')
    .all(userId);
}

export function exportedAt(db) {
  return db.prepare('SELECT value FROM meta WHERE key = \'exportedAt\'').get()?.value;
}
