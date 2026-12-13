import fs from 'node:fs';
import yazl from 'yazl';
import { diskPath, entryName, shouldCompress } from './plan.js';

// Build one zip part as a stream. Errors (a file vanishing or changing size
// mid-read) destroy the output stream, which aborts whatever consumes it.
export function zipPart({
  root, files, manifest, readmeText, created,
}) {
  const zip = new yazl.ZipFile();
  zip.on('error', (err) => zip.outputStream.destroy(err));

  zip.addBuffer(Buffer.from(readmeText), 'README.txt', { mtime: created });
  zip.addBuffer(Buffer.from(manifest), 'manifest.csv', { mtime: created });
  for (const file of files) {
    zip.addReadStreamLazy(entryName(file), {
      mtime: new Date(file.createdAt),
      mode: 0o100644,
      compress: shouldCompress(file),
      size: file.size,
    }, (cb) => cb(null, fs.createReadStream(diskPath(root, file))));
  }
  zip.end();
  return zip.outputStream;
}
