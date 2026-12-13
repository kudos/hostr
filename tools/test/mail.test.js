import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseHeaders, header, confirmToken, isOwnAddress, plusAddress, referencedIds, ignoreReason,
  replySubject, resendSeconds, addressesIn, crlf,
} from '../lib/mail.js';

const own = 'archives@hostr.co';
const token = '0123456789abcdef0123456789abcdef';

test('parseHeaders unfolds, lower-cases names and stops at the body', () => {
  const headers = parseHeaders('Subject: one\r\n two\r\nReferences: <a@x>\r\n\t<b@x>\r\nX-Thing: 1\r\nX-Thing: 2\r\n\r\nBody: no\r\n');
  assert.equal(header(headers, 'subject'), 'one two');
  assert.deepEqual(referencedIds(headers), ['a@x', 'b@x']);
  assert.deepEqual(headers.get('x-thing'), ['1', '2']);
  assert.equal(headers.has('body'), false);
});

test('confirmToken finds archives+<token>@ in any recipient, case-insensitively', () => {
  assert.equal(confirmToken(['someone@example.com', `Archives+${token.toUpperCase()}@Hostr.co`], own), token);
  assert.equal(confirmToken([plusAddress(own, token)], own), token);
  assert.equal(confirmToken(['archives+short@hostr.co', own], own), null);
  assert.equal(confirmToken([`archives+${token}@evil.example`], own), null);
  assert.equal(confirmToken([`notarchives+${token}@hostr.co`], own), null);
});

test('addressesIn pulls addresses out of Delivered-To style headers', () => {
  assert.deepEqual(addressesIn([`<archives+${token}@hostr.co>`, 'a@b.c, d@e.f']), [`archives+${token}@hostr.co`, 'a@b.c', 'd@e.f']);
});

test('isOwnAddress matches the address with or without a +tag', () => {
  assert.equal(isOwnAddress('ARCHIVES@hostr.co', own), true);
  assert.equal(isOwnAddress(`archives+${token}@hostr.co`, own), true);
  assert.equal(isOwnAddress('archivesx@hostr.co', own), false);
  assert.equal(isOwnAddress('archives@hostr.co.evil', own), false);
});

test('referencedIds merges In-Reply-To and References without duplicates', () => {
  const headers = parseHeaders('In-Reply-To: <c@x>\r\nReferences: <a@x> <c@x>\r\n');
  assert.deepEqual(referencedIds(headers), ['c@x', 'a@x']);
});

test('ignoreReason drops machine mail and keeps people', () => {
  const ignore = (from, raw = '') => ignoreReason({ from, headers: parseHeaders(raw), own });
  assert.equal(ignore('person@example.com'), null);
  assert.equal(ignore('person@example.com', 'Auto-Submitted: no\r\n'), null);
  assert.equal(ignore(undefined), 'no sender');
  assert.equal(ignore(`archives+${token}@hostr.co`), 'from ourselves');
  assert.equal(ignore('MAILER-DAEMON@mx.example.com'), 'from a mail system');
  assert.equal(ignore('noreply@example.com'), 'from a mail system');
  assert.equal(ignore('person@example.com', 'Auto-Submitted: auto-replied\r\n'), 'automatic reply');
  assert.equal(ignore('person@example.com', 'Precedence: bulk\r\n'), 'bulk or list mail');
  assert.equal(ignore('person@example.com', 'List-Id: <x.example.com>\r\n'), 'mailing list');
  assert.equal(ignore('person@example.com', 'X-Autoreply: yes\r\n'), 'automatic reply');
  assert.equal(ignore('person@example.com', 'Content-Type: multipart/report; report-type=delivery-status\r\n'), 'delivery report');
});

test('replySubject adds Re: once and fills in an empty subject', () => {
  assert.equal(replySubject('My files'), 'Re: My files');
  assert.equal(replySubject('RE: My files'), 'RE: My files');
  assert.equal(replySubject(''), 'Your Hostr files');
});

test('resendSeconds keeps re-sent links inside the archive\'s lifetime', () => {
  const created = new Date('2026-12-01T00:00:00Z');
  const day = 24 * 60 * 60;
  // A day old: 8 days of life left minus a day minus half a day = 6.5 days.
  assert.equal(resendSeconds(created, new Date('2026-12-02T00:00:00Z')), 6.5 * day);
  // Brand new: capped at the 7-day presign maximum.
  assert.equal(resendSeconds(created, created), 7 * day);
  // Six and a half days old: only a day left before the half-day margin. Build again.
  assert.equal(resendSeconds(created, new Date('2026-12-07T13:00:00Z')), null);
});

test('crlf ends every line with CRLF without touching 8-bit bytes', () => {
  const raw = Buffer.concat([Buffer.from('A: 1\nB: 2\r\n\nbody\n'), Buffer.from([0xe9, 0x0a])]);
  assert.deepEqual(crlf(raw), Buffer.concat([Buffer.from('A: 1\r\nB: 2\r\n\r\nbody\r\n'), Buffer.from([0xe9, 0x0d, 0x0a])]));
});
