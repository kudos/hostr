// Building an archive for one account, shared by the archive.js CLI and the
// request service: find the account, check its files against the disk, and
// stream the zip part(s) into the hostr-archives bucket.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { findUsers, filesForUser } from './index-db.js';
import {
  diskPath, entryName, splitParts, zipFilename, manifestCsv, readme,
} from './plan.js';
import { zipPart } from './zip.js';
import { upload, publicUrl, LINK_TTL_SECONDS } from './store.js';

// Which account an email address means. Returns { user } or { problem, users }
// where problem is 'none', 'deleted' (only deleted accounts match) or
// 'ambiguous' (more than one could be meant).
export function resolveUser(db, email, { userId, includeDeleted = false } = {}) {
  const users = findUsers(db, email);
  if (!users.length) return { problem: 'none', users };
  if (userId !== undefined) {
    const user = users.find((u) => String(u.id) === String(userId));
    return user ? { user } : { problem: 'none', users };
  }
  const live = users.filter((u) => !u.deletedAt);
  if (live.length === 1) return { user: live[0] };
  if (!live.length) {
    if (!includeDeleted) return { problem: 'deleted', users };
    if (users.length === 1) return { user: users[0] };
  }
  return { problem: 'ambiguous', users };
}

// Check every file against the disk and decide whether it goes in the zip.
export function survey(root, files, includeMalware = false) {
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

// Everything known about an archive before building it.
export function planArchive({
  db, root, user, partSize, includeMalware = false,
}) {
  const files = filesForUser(db, user.id);
  const { included, skipped } = survey(root, files, includeMalware);
  return {
    user,
    files,
    included,
    skipped,
    total: included.reduce((sum, f) => sum + f.size, 0),
    parts: splitParts(included, partSize),
  };
}

// Upload the planned archive. Returns its token (the key prefix), the object
// keys and presigned links. onProgress(partIndex, name, loadedBytes, partBytes).
export async function buildArchive({
  store, root, plan, onProgress, token = randomBytes(16).toString('hex'), created = new Date(),
}) {
  const {
    user, included, skipped, parts,
  } = plan;
  const names = parts.map((_, i) => zipFilename(created, i + 1, parts.length));
  const rows = [
    ...parts.flatMap((part, i) => part.map((file) => ({
      file, zipFile: names[i], pathInZip: entryName(file), status: 'included',
    }))),
    ...skipped,
  ].sort((a, b) => a.file.createdAt.localeCompare(b.file.createdAt));
  const manifest = manifestCsv(rows);

  const keys = [];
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
      onProgress: onProgress && (({ loaded }) => onProgress(i, names[i], loaded, partBytes)),
    });
    keys.push(key);
    urls.push(await publicUrl(store, key));
  }
  return {
    token,
    created,
    keys,
    urls,
    expires: new Date(created.getTime() + LINK_TTL_SECONDS * 1000),
  };
}
