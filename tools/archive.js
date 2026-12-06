#!/usr/bin/env node
// Build and hand out archives of a user's uploads. See README.md.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  openIndex, findUsers, filesForUser, exportedAt,
} from './lib/index-db.js';
import {
  diskPath, entryName, splitParts, zipFilename, manifestCsv, readme, formatBytes, parseSize, plural,
} from './lib/plan.js';
import { zipPart } from './lib/zip.js';
import {
  storeFromEnv, upload, publicUrl, listObjects, head, deleteKeys, LINK_TTL_SECONDS,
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
  const users = findUsers(db, email);
  if (!users.length) fail(`No account found for ${email}.`);
  if (values['user-id']) {
    const user = users.find((u) => String(u.id) === values['user-id']);
    if (!user) fail(`User ${values['user-id']} does not have the email ${email}.`);
    return user;
  }
  const live = users.filter((u) => !u.deletedAt);
  if (live.length === 1) return live[0];
  const describe = users.map((u) => `  id ${u.id}${u.deletedAt ? ` (deleted ${u.deletedAt.slice(0, 10)})` : ''}`).join('\n');
  if (!live.length) {
    if (!values['include-deleted-account']) {
      fail(`The account for ${email} was deleted by its owner:\n${describe}\nPass --include-deleted-account to archive it anyway.`);
    }
    if (users.length === 1) return users[0];
  }
  return fail(`More than one account matches ${email}:\n${describe}\nChoose one with --user-id.`);
}

// Check every file against the disk and decide whether it goes in the zip.
function survey(root, files, includeMalware) {
  const included = [];
  const skipped = [];
  for (const file of files) {
    let stat;
    try {
      stat = fs.statSync(diskPath(root, file));
    } catch {
      skipped.push({ file, status: 'skipped: missing from storage' });
      continue; // eslint-disable-line no-continue
    }
    if (file.malwarePositives > 0 && !includeMalware) {
      skipped.push({ file, status: 'skipped: flagged as malware by VirusTotal' });
    } else {
      included.push({ ...file, size: stat.size });
    }
  }
  return { included, skipped };
}

async function create(email, values) {
  const db = openIndex(requireEnv('HOSTR_INDEX'));
  const root = requireEnv('UPLOAD_STORAGE_PATH');
  const partSize = parseSize(values['part-size']);
  const maxSize = parseSize(values['max-size']);

  const user = pickUser(db, email, values);
  const files = filesForUser(db, user.id);
  const { included, skipped } = survey(root, files, values['include-malware']);
  const total = included.reduce((sum, f) => sum + f.size, 0);
  const parts = splitParts(included, partSize);

  console.log(`Account ${user.id} <${user.email}> (index exported ${exportedAt(db) || 'unknown'})`);
  console.log(`  ${files.length} files, ${included.length} to include (${formatBytes(total)}), ${skipped.length} skipped`);
  for (const s of skipped) console.log(`    ${s.file.id} ${s.status}`);
  console.log(`  ${parts.length} zip part(s) of up to ${formatBytes(partSize)}`);

  if (values['dry-run']) return;
  if (!included.length) fail('Nothing to archive.');
  if (total > maxSize) {
    fail(`That is more than --max-size ${formatBytes(maxSize)}. Check there is room in RustFS, then raise --max-size.`);
  }

  const store = storeFromEnv();
  const token = randomBytes(16).toString('hex');
  const created = new Date();
  const names = parts.map((_, i) => zipFilename(created, i + 1, parts.length));

  const rows = [
    ...parts.flatMap((part, i) => part.map((file) => ({
      file, zipFile: names[i], pathInZip: entryName(file), status: 'included',
    }))),
    ...skipped,
  ].sort((a, b) => a.file.createdAt.localeCompare(b.file.createdAt));
  const manifest = manifestCsv(rows);

  const urls = [];
  for (let i = 0; i < parts.length; i++) {
    const key = `${token}/${names[i]}`;
    const partBytes = parts[i].reduce((sum, f) => sum + f.size, 0);
    const body = zipPart({
      root,
      files: parts[i],
      manifest,
      created,
      readmeText: readme({
        email: user.email,
        created,
        partNumber: i + 1,
        partCount: parts.length,
        included: included.length,
        skipped: skipped.length,
      }),
    });
    await upload(store, key, body, {
      filename: names[i],
      metadata: {
        email: user.email, 'user-id': String(user.id), part: `${i + 1}/${parts.length}`,
      },
      onProgress: ({ loaded }) => {
        const pct = Math.min(100, Math.round((loaded / Math.max(partBytes, 1)) * 100));
        process.stdout.write(`\r  uploading ${names[i]}: ${formatBytes(loaded)} (~${pct}%)   `);
      },
    });
    process.stdout.write('\n');
    urls.push(await publicUrl(store, key));
  }

  const expires = new Date(created.getTime() + LINK_TTL_SECONDS * 1000);
  const expiresText = expires.toUTCString().replace(/ \d\d:\d\d:\d\d GMT$/, '');
  console.log(`\nToken ${token}; links expire ${expires.toISOString()}.`);
  console.log(`Send only to ${user.email}. Reply:\n`);
  console.log('-----');
  console.log('Hi,\n');
  console.log(parts.length === 1
    ? `Here's an archive of the ${plural(included.length, 'file')} on your Hostr account (${formatBytes(total)}):`
    : `Here's an archive of the ${plural(included.length, 'file')} on your Hostr account (${formatBytes(total)}). It's split into ${parts.length} zip files; download each one:`);
  console.log(`\n${urls.join('\n\n')}\n`);
  console.log(`The link${urls.length > 1 ? 's work' : ' works'} until ${expiresText}. Inside, manifest.csv lists every file and the hostr.co link it was shared at.`);
  if (skipped.length) {
    console.log(`${plural(skipped.length, 'file')} couldn't be included (the manifest says why for each). Most often that's because the file was lost from storage years ago.`);
  }
  console.log('\nThanks for using Hostr.');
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
