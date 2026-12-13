import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { zipPart } from '../lib/zip.js';

function readZip(file) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      const entries = {};
      zip.on('entry', (entry) => {
        zip.openReadStream(entry, (e, stream) => {
          if (e) return reject(e);
          const chunks = [];
          stream.on('data', (c) => chunks.push(c));
          stream.on('end', () => {
            entries[entry.fileName] = {
              data: Buffer.concat(chunks),
              method: entry.compressionMethod,
              mtime: entry.getLastModDate(),
            };
            zip.readEntry();
          });
          return undefined;
        });
      });
      zip.on('end', () => resolve(entries));
      zip.on('error', reject);
      zip.readEntry();
      return undefined;
    });
  });
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hostr-zip-'));
  fs.mkdirSync(path.join(root, 'a'));
  fs.mkdirSync(path.join(root, 'b'));
  fs.writeFileSync(path.join(root, 'a', 'abc_photo.jpg'), Buffer.alloc(1000, 1));
  fs.writeFileSync(path.join(root, 'b', 'bcd_notes.txt'), 'hello '.repeat(100));
  return root;
}

const files = [
  {
    id: 'abc', name: 'photo.jpg', originalName: 'Photo.JPG', size: 1000, type: 'image', createdAt: '2015-06-01T12:00:00.000Z',
  },
  {
    id: 'bcd', name: 'notes.txt', originalName: 'notes.txt', size: 600, type: 'other', createdAt: '2016-07-02T12:00:00.000Z',
  },
];

test('a part contains the readme, manifest and files with their upload dates', async () => {
  const root = setup();
  const out = path.join(root, 'out.zip');
  await pipeline(zipPart({
    root, files, manifest: 'm', readmeText: 'r', created: new Date(),
  }), fs.createWriteStream(out));

  const entries = await readZip(out);
  assert.deepEqual(Object.keys(entries).sort(), [
    '2015-06-01_abc_Photo.JPG', '2016-07-02_bcd_notes.txt', 'README.txt', 'manifest.csv',
  ]);
  assert.equal(entries['2015-06-01_abc_Photo.JPG'].data.length, 1000);
  assert.equal(entries['2015-06-01_abc_Photo.JPG'].method, 0, 'images are stored');
  assert.equal(entries['2016-07-02_bcd_notes.txt'].method, 8, 'other files are deflated');
  assert.equal(entries['2016-07-02_bcd_notes.txt'].data.toString(), 'hello '.repeat(100));
  assert.equal(entries['2015-06-01_abc_Photo.JPG'].mtime.getUTCFullYear(), 2015);
  assert.equal(entries['manifest.csv'].data.toString(), 'm');
});

test('a file that changes size mid-archive fails the stream instead of corrupting it', async () => {
  const root = setup();
  const wrong = [{ ...files[0], size: 999 }];
  await assert.rejects(pipeline(zipPart({
    root, files: wrong, manifest: 'm', readmeText: 'r', created: new Date(),
  }), fs.createWriteStream(path.join(root, 'bad.zip'))));
});
