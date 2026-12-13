#!/usr/bin/env node
// Build and hand out archives of a user's uploads. See README.md.
import { parseArgs } from 'node:util';
import { openIndex, exportedAt } from './lib/index-db.js';
import { formatBytes, parseSize, linksEmail } from './lib/plan.js';
import { resolveUser, planArchive, buildArchive } from './lib/build.js';
import {
  storeFromEnv, listObjects, head, deleteKeys, LINK_TTL_SECONDS,
} from './lib/store.js';

const USAGE = `usage:
  archive.js create <email> [--dry-run] [--part-size 20GB] [--max-size 250GB]
                            [--user-id N] [--include-deleted-account] [--include-malware]
  archive.js list
  archive.js revoke <token>
  archive.js prune

environment:
  HOSTR_INDEX            SQLite index written by export-index.js
  UPLOAD_STORAGE_PATH    root of the uploads tree
  S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, [S3_ENDPOINT], [S3_SIGNING_ENDPOINT],
  [S3_REGION], [ARCHIVE_BUCKET], [ARCHIVE_PUBLIC_URL]`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function requireEnv(name) {
  if (!process.env[name]) fail(`${name} is not set.\n\n${USAGE}`);
  return process.env[name];
}

function pickUser(db, email, values) {
  const { user, problem, users } = resolveUser(db, email, {
    userId: values['user-id'], includeDeleted: values['include-deleted-account'],
  });
  if (user) return user;
  const describe = users.map((u) => `  id ${u.id}${u.deletedAt ? ` (deleted ${u.deletedAt.slice(0, 10)})` : ''}`).join('\n');
  if (problem === 'none') {
    return fail(values['user-id']
      ? `User ${values['user-id']} does not have the email ${email}.`
      : `No account found for ${email}.`);
  }
  if (problem === 'deleted') {
    return fail(`The account for ${email} was deleted by its owner:\n${describe}\nPass --include-deleted-account to archive it anyway.`);
  }
  return fail(`More than one account matches ${email}:\n${describe}\nChoose one with --user-id.`);
}

async function create(email, values) {
  const db = openIndex(requireEnv('HOSTR_INDEX'));
  const root = requireEnv('UPLOAD_STORAGE_PATH');
  const partSize = parseSize(values['part-size']);
  const maxSize = parseSize(values['max-size']);

  const user = pickUser(db, email, values);
  const plan = planArchive({
    db, root, user, partSize, includeMalware: values['include-malware'],
  });
  const {
    files, included, skipped, total, parts,
  } = plan;

  console.log(`Account ${user.id} <${user.email}> (index exported ${exportedAt(db) || 'unknown'})`);
  console.log(`  ${files.length} files, ${included.length} to include (${formatBytes(total)}), ${skipped.length} skipped`);
  for (const s of skipped) console.log(`    ${s.file.id} ${s.status}`);
  console.log(`  ${parts.length} zip part(s) of up to ${formatBytes(partSize)}`);

  if (values['dry-run']) return;
  if (!included.length) fail('Nothing to archive.');
  if (total > maxSize) {
    fail(`That is more than --max-size ${formatBytes(maxSize)}. Check there is room in RustFS, then raise --max-size.`);
  }

  const archive = await buildArchive({
    store: storeFromEnv(),
    root,
    plan,
    onProgress: (i, name, loaded, partBytes) => {
      const pct = Math.min(100, Math.round((loaded / Math.max(partBytes, 1)) * 100));
      process.stdout.write(`\r  uploading ${name}: ${formatBytes(loaded)} (~${pct}%)   `);
    },
  });
  process.stdout.write('\n');

  console.log(`\nToken ${archive.token}; links expire ${archive.expires.toISOString()}.`);
  console.log(`Send only to ${user.email}. Reply:\n`);
  console.log('-----');
  process.stdout.write(linksEmail({
    included: included.length,
    total,
    urls: archive.urls,
    expires: archive.expires,
    skipped: skipped.length,
  }));
  console.log('-----');
}

function groupByToken(objects) {
  const groups = new Map();
  for (const obj of objects) {
    const token = obj.Key.split('/')[0];
    if (!groups.has(token)) groups.set(token, []);
    groups.get(token).push(obj);
  }
  return groups;
}

async function list() {
  const store = storeFromEnv();
  const groups = groupByToken(await listObjects(store));
  if (!groups.size) {
    console.log('No archives.');
    return;
  }
  for (const [token, objects] of groups) {
    const meta = (await head(store, objects[0].Key)).Metadata || {};
    const created = new Date(Math.min(...objects.map((o) => o.LastModified.getTime())));
    const expires = new Date(created.getTime() + LINK_TTL_SECONDS * 1000);
    const size = objects.reduce((sum, o) => sum + o.Size, 0);
    const state = expires < new Date() ? 'EXPIRED' : `expires ${expires.toISOString().slice(0, 16)}Z`;
    console.log(`${token}  ${meta.email || '?'}  ${objects.length} part(s)  ${formatBytes(size)}  ${state}`);
  }
}

async function revoke(token) {
  if (!/^[a-f0-9]{32}$/.test(token || '')) fail('revoke needs the 32-character archive token.');
  const store = storeFromEnv();
  const keys = (await listObjects(store)).map((o) => o.Key).filter((k) => k.startsWith(`${token}/`));
  if (!keys.length) fail(`No archive ${token}.`);
  await deleteKeys(store, keys);
  console.log(`Deleted ${keys.length} object(s).`);
}

async function prune() {
  const store = storeFromEnv();
  const cutoff = Date.now() - LINK_TTL_SECONDS * 1000;
  const keys = (await listObjects(store))
    .filter((o) => o.LastModified.getTime() < cutoff)
    .map((o) => o.Key);
  await deleteKeys(store, keys);
  console.log(`Deleted ${keys.length} expired object(s).`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean', default: false },
      'part-size': { type: 'string', default: '20GB' },
      'max-size': { type: 'string', default: '250GB' },
      'user-id': { type: 'string' },
      'include-deleted-account': { type: 'boolean', default: false },
      'include-malware': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command, arg] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  switch (command) {
    case 'create':
      if (!arg) fail(USAGE);
      await create(arg, values);
      break;
    case 'list': await list(); break;
    case 'revoke': await revoke(arg); break;
    case 'prune': await prune(); break;
    default: fail(USAGE);
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
