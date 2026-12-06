import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  entryName, splitParts, zipFilename, manifestCsv, parseSize, shouldCompress, diskPath, GiB, readme,
} from '../lib/plan.js';

const file = (over = {}) => ({
  id: 'aB3dE5', name: 'shot.png', originalName: 'shot.png', size: 10, type: 'image', createdAt: '2019-03-04T05:06:07.000Z', ...over,
});

test('entry names are dated, unique by id and safe', () => {
  assert.equal(entryName(file()), '2019-03-04_aB3dE5_shot.png');
  assert.equal(entryName(file({ originalName: '../../etc/passwd' })), '2019-03-04_aB3dE5_.._.._etc_passwd');
  assert.equal(entryName(file({ originalName: 'a\\b:c?.txt' })), '2019-03-04_aB3dE5_a_b_c_.txt');
  assert.equal(entryName(file({ originalName: '', name: '' })), '2019-03-04_aB3dE5_file');
  assert.equal(entryName(file({ originalName: '..' })), '2019-03-04_aB3dE5_file');
  const long = entryName(file({ originalName: `${'x'.repeat(400)}.jpeg` }));
  assert.ok(long.endsWith('.jpeg'));
  assert.ok(long.length <= 200);
});

test('files are read from <root>/<first char>/<id>_<name>', () => {
  assert.equal(diskPath('/up', file()), '/up/a/aB3dE5_shot.png');
});

test('already-compressed types are stored, the rest deflated', () => {
  assert.equal(shouldCompress(file({ type: 'image' })), false);
  assert.equal(shouldCompress(file({ type: 'archive' })), false);
  assert.equal(shouldCompress(file({ type: 'other' })), true);
  assert.equal(shouldCompress(file({ type: null })), true);
});

test('parts are filled in order and an oversized file gets its own part', () => {
  const files = [5, 4, 3, 20, 1].map((size, i) => file({ id: `f${i}`, size }));
  const parts = splitParts(files, 10);
  assert.deepEqual(parts.map((p) => p.map((f) => f.id)), [['f0', 'f1'], ['f2'], ['f3'], ['f4']]);
  assert.deepEqual(splitParts([], 10), []);
});

test('zip filenames only mention parts when there is more than one', () => {
  const d = new Date('2027-01-02T00:00:00Z');
  assert.equal(zipFilename(d, 1, 1), 'hostr-archive-2027-01-02.zip');
  assert.equal(zipFilename(d, 2, 3), 'hostr-archive-2027-01-02-part-2-of-3.zip');
});

test('manifest escapes CSV and links each file', () => {
  const csv = manifestCsv([
    {
      file: file({ originalName: 'a, "b".png' }), zipFile: 'z.zip', pathInZip: 'p', status: 'included',
    },
    { file: file({ id: 'zz' }), status: 'skipped: missing from storage' },
  ]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^aB3dE5,https:\/\/hostr\.co\/aB3dE5,"a, ""b""\.png",10,2019-03-04T05:06:07\.000Z,z\.zip,p,included$/);
  assert.match(lines[2], /,,,skipped: missing from storage$/);
});

test('sizes parse with binary units', () => {
  assert.equal(parseSize('20GB'), 20 * GiB);
  assert.equal(parseSize('512 mb'), 512 * 1024 ** 2);
  assert.equal(parseSize('100'), 100);
  assert.throws(() => parseSize('lots'));
});

test('the readme describes single and split archives', () => {
  const created = new Date('2027-01-02T00:00:00Z');
  const one = readme({
    email: 'a@b.c', created, partNumber: 1, partCount: 1, included: 1, skipped: 0,
  });
  assert.match(one, /This archive contains your 1 file\./);
  assert.doesNotMatch(one, /could not be included/);
  const split = readme({
    email: 'a@b.c', created, partNumber: 2, partCount: 3, included: 1500, skipped: 2,
  });
  assert.match(split, /Your 1,500 files are split across 3 zip files/);
  assert.match(split, /This is part 2 of 3\./);
  assert.match(split, /2 files could not be included/);
});
