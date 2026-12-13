// Pure functions that turn a user's index rows into an archive plan: which
// files go in which zip part, what each entry is called, and the manifest.
// Nothing here touches the disk or the network, so it is what the tests cover.
import path from 'node:path';

export const GiB = 1024 ** 3;

// Types the uploader classified as already compressed; deflating them again
// costs CPU and saves nothing.
const STORED_TYPES = new Set(['image', 'audio', 'video', 'archive']);

export function shouldCompress(file) {
  return !STORED_TYPES.has(file.type);
}

// Where the uploader wrote the original: <root>/<first char of id>/<id>_<name>.
export function diskPath(root, file) {
  return path.join(root, file.id[0], `${file.id}_${file.name}`);
}

const UNSAFE = /[\u0000-\u001f\u007f/\\:*?"<>|]/g; // eslint-disable-line no-control-regex
const MAX_NAME = 180;

// The id prefix makes every entry unique (a user can have hundreds of
// "screenshot.png"), and the date prefix keeps the zip sorted by upload.
export function entryName(file) {
  const date = new Date(file.createdAt).toISOString().slice(0, 10);
  let name = String(file.originalName || file.name || 'file').replace(UNSAFE, '_').trim();
  if (!name || /^\.+$/.test(name)) name = 'file';
  if (name.length > MAX_NAME) {
    const ext = path.extname(name).slice(0, 20);
    name = name.slice(0, MAX_NAME - ext.length) + ext;
  }
  return `${date}_${file.id}_${name}`;
}

// Group files, in upload order, into parts of at most `partSize` bytes. A
// single file larger than `partSize` gets a part of its own.
export function splitParts(files, partSize) {
  const parts = [];
  let current = [];
  let currentSize = 0;
  for (const file of files) {
    if (current.length && currentSize + file.size > partSize) {
      parts.push(current);
      current = [];
      currentSize = 0;
    }
    current.push(file);
    currentSize += file.size;
  }
  if (current.length) parts.push(current);
  return parts;
}

export function zipFilename(date, partNumber, partCount) {
  const day = date.toISOString().slice(0, 10);
  return partCount > 1
    ? `hostr-archive-${day}-part-${partNumber}-of-${partCount}.zip`
    : `hostr-archive-${day}.zip`;
}

function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// One row per file the user had, including the ones we could not include, so
// nobody is left wondering where a file went.
export function manifestCsv(rows) {
  const header = ['file_id', 'original_link', 'name', 'size_bytes', 'uploaded_at', 'zip_file', 'path_in_zip', 'status'];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push([
      row.file.id,
      `https://hostr.co/${row.file.id}`,
      row.file.originalName || row.file.name,
      row.file.size,
      new Date(row.file.createdAt).toISOString(),
      row.zipFile || '',
      row.pathInZip || '',
      row.status,
    ].map(csvField).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function plural(count, one, many = `${one}s`) {
  return `${count.toLocaleString('en-GB')} ${count === 1 ? one : many}`;
}

export function readme({
  email, created, partNumber, partCount, included, skipped,
}) {
  const lines = [
    'Your Hostr files',
    '================',
    '',
    `Exported for ${email} on ${created.toISOString().slice(0, 10)}.`,
    '',
  ];
  if (partCount > 1) {
    lines.push(
      `Your ${plural(included, 'file')} are split across ${partCount} zip files because of their total size.`,
      `This is part ${partNumber} of ${partCount}.`,
    );
  } else {
    lines.push(`This archive contains your ${plural(included, 'file')}.`);
  }
  lines.push(
    '',
    'Each file is named <upload date>_<hostr id>_<original name>.',
    '',
    'manifest.csv lists every file on your account, which zip file it is in,',
    'and the original hostr.co link it was shared at.',
  );
  if (skipped) {
    lines.push('', `${plural(skipped, 'file')} could not be included; manifest.csv gives the reason for each.`);
  }
  lines.push('', 'Thanks for using Hostr.', '');
  return lines.join('\r\n');
}

export function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

const SIZE = /^(\d+)\s*(b|kb|mb|gb|tb)?$/i;
export function parseSize(text) {
  const match = SIZE.exec(String(text).trim());
  if (!match) throw new Error(`Not a size: ${text}`);
  const multiplier = {
    b: 1, kb: 1024, mb: 1024 ** 2, gb: GiB, tb: 1024 ** 4,
  }[(match[2] || 'b').toLowerCase()];
  return Number(match[1]) * multiplier;
}

// "13 December 2026", in UTC.
export function formatDate(date) {
  return date.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
}

// The body of the email that hands over an archive. Used by archive.js (which
// prints it to paste into a reply) and the request service (which sends it).
export function linksEmail({
  included, total, urls, expires, skipped,
}) {
  const files = `${plural(included, 'file')} on your Hostr account (${formatBytes(total)})`;
  const lines = [
    'Hi,',
    '',
    urls.length === 1
      ? `Here's an archive of the ${files}:`
      : `Here's an archive of the ${files}. It's split into ${urls.length} zip files; download each one:`,
    '',
    urls.join('\n\n'),
    '',
    `The link${urls.length > 1 ? 's work' : ' works'} until ${formatDate(expires)}. Inside, manifest.csv lists every file and the hostr.co link it was shared at.`,
  ];
  if (skipped) {
    lines.push(`${plural(skipped, 'file')} couldn't be included (the manifest says why for each). Most often that's because the file was lost from storage years ago.`);
  }
  lines.push('', 'Thanks for using Hostr.');
  return `${lines.join('\n')}\n`;
}
