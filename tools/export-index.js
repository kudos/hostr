#!/usr/bin/env node
// Snapshot the users and (live, owned) files tables from the production
// Postgres into a SQLite file for archive.js. Run once at go-live, after
// uploads have stopped and before the database is torn down.
//
//   DATABASE_URL=postgres://… node tools/export-index.js hostr-index.sqlite
import fs from 'node:fs';
import { Client } from 'pg';
import {
  openIndex, SCHEMA, INDEXES,
} from './lib/index-db.js';

const BATCH = 50000;

async function main() {
  const out = process.argv[2];
  if (!out || !process.env.DATABASE_URL) {
    console.error('usage: DATABASE_URL=… node tools/export-index.js <output.sqlite>');
    process.exit(2);
  }
  if (fs.existsSync(out)) {
    console.error(`${out} already exists; refusing to overwrite it.`);
    process.exit(1);
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  const tmp = `${out}.partial`;
  fs.rmSync(tmp, { force: true });
  const db = openIndex(tmp, { readOnly: false });
  db.exec(SCHEMA);

  const { rows: users } = await client.query(
    'SELECT id, email, "deletedAt" FROM users ORDER BY id',
  );
  const insertUser = db.prepare('INSERT INTO users (id, email, deletedAt) VALUES (?, ?, ?)');
  db.exec('BEGIN');
  for (const u of users) {
    insertUser.run(u.id, u.email, u.deletedAt ? u.deletedAt.toISOString() : null);
  }
  db.exec('COMMIT');
  console.log(`users: ${users.length}`);

  // Only files the user still had: soft-deleted files were deleted by them,
  // and files with no owner were anonymous uploads nobody can claim.
  const insertFile = db.prepare(`
    INSERT INTO files (id, userId, name, originalName, size, type, createdAt, malwarePositives)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  let last = '';
  let total = 0;
  for (;;) {
    const { rows } = await client.query(
      `SELECT id, "userId", name, "originalName", size, type, "createdAt", "malwarePositives"
       FROM files
       WHERE "deletedAt" IS NULL AND "userId" IS NOT NULL AND id > $1
       ORDER BY id LIMIT $2`,
      [last, BATCH],
    );
    if (!rows.length) break;
    db.exec('BEGIN');
    for (const f of rows) {
      insertFile.run(
        f.id,
        f.userId,
        f.name,
        f.originalName,
        Number(f.size || 0),
        f.type,
        f.createdAt.toISOString(),
        f.malwarePositives,
      );
    }
    db.exec('COMMIT');
    total += rows.length;
    last = rows[rows.length - 1].id;
    process.stdout.write(`\rfiles: ${total}`);
  }
  process.stdout.write('\n');

  db.exec(INDEXES);
  db.prepare('INSERT INTO meta (key, value) VALUES (\'exportedAt\', ?)').run(new Date().toISOString());
  db.close();
  await client.end();

  fs.renameSync(tmp, out);
  fs.chmodSync(out, 0o600);
  console.log(`wrote ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
