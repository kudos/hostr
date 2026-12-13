// The request service's decisions, end to end against a real SQLite index,
// real files on disk and offline S3 presigning. Only the mailer, the archive
// build and RustFS's network calls are faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, INDEXES } from '../lib/index-db.js';
import { storeFromEnv } from '../lib/store.js';
import { openRequests, getRequest, updateRequest } from '../lib/requests-db.js';
import { createRequests } from '../lib/requests.js';
import { parseHeaders } from '../lib/mail.js';

const own = 'archives@hostr.co';
const DAY = 24 * 60 * 60 * 1000;

function setup({ buildDelayMs = 0, buildFails = false, config = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostr-requests-'));
  const indexPath = path.join(dir, 'index.sqlite');
  const index = new DatabaseSync(indexPath);
  index.exec(SCHEMA);
  index.exec(INDEXES);
  const addUser = index.prepare('INSERT INTO users (id, email, deletedAt) VALUES (?, ?, ?)');
  addUser.run(1, 'Alice@Example.com', null);
  addUser.run(2, 'bob@example.com', '2020-01-01T00:00:00Z');
  addUser.run(3, 'carol@example.com', null);
  addUser.run(4, 'carol@example.com', null);
  addUser.run(5, 'dave@example.com', null);
  const addFile = index.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  addFile.run('aaaaaaaa', 1, 'cat.jpg', 'cat.jpg', 3, 'image/jpeg', '2015-01-01T00:00:00Z', 0);
  addFile.run('abbbbbbb', 1, 'notes.txt', 'notes.txt', 5, 'text/plain', '2015-01-02T00:00:00Z', 0);
  addFile.run('dddddddd', 5, 'gone.txt', 'gone.txt', 5, 'text/plain', '2015-01-02T00:00:00Z', 0);
  index.close();
  const root = path.join(dir, 'uploads');
  fs.mkdirSync(path.join(root, 'a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'aaaaaaaa_cat.jpg'), 'cat');
  fs.writeFileSync(path.join(root, 'a', 'abbbbbbb_notes.txt'), 'notes');

  const store = storeFromEnv({ S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test' });
  const calls = [];
  store.client.send = async (command) => {
    calls.push(command.constructor.name);
    if (command.constructor.name === 'ListObjectsV2Command') return { Contents: [] };
    if (command.constructor.name === 'ListMultipartUploadsCommand') return { Uploads: [] };
    return {};
  };

  const clock = { now: new Date('2026-12-14T10:00:00Z') };
  const sent = [];
  const builds = [];
  const db = openRequests(path.join(dir, 'requests.sqlite'));
  const requests = createRequests({
    db,
    openIndex: () => new DatabaseSync(indexPath, { readOnly: true }),
    root,
    store,
    mailer: { async send(m) { sent.push(m); } },
    config: { buildingNoticeAfterMs: 20, ...config },
    now: () => clock.now,
    log: () => {},
    build: async ({ plan, token, created }) => {
      builds.push({ token, files: plan.included.map((f) => f.id) });
      await new Promise((resolve) => { setTimeout(resolve, buildDelayMs); });
      if (buildFails) throw new Error('disk on fire');
      return {
        token,
        created,
        keys: [`${token}/hostr-archive.zip`],
        urls: [`https://download.hostr.co/archive/${token}/hostr-archive.zip?sig`],
        expires: new Date(created.getTime() + 7 * DAY),
      };
    },
  });

  let n = 0;
  // An incoming email.
  const mail = ({
    from, to = [own], subject = 'My files', headers = '', messageId,
  }) => {
    n += 1;
    const id = messageId === undefined ? `in-${n}@example.com` : messageId;
    return requests.handle({
      key: id || `uid:1:${n}`,
      messageId: id,
      from,
      recipients: to,
      subject,
      date: clock.now,
      headers: parseHeaders(headers),
      raw: async () => Buffer.from(`From: ${from}\r\nSubject: ${subject}\r\n\r\nhello\r\n`),
    });
  };
  // Reply to an email we sent, the way a mail client does.
  const reply = (message, from) => mail({
    from,
    to: [message.replyTo || own],
    subject: `Re: ${message.subject}`,
    headers: `In-Reply-To: <${message.messageId}>\r\nReferences: ${message.references.map((r) => `<${r}>`).join(' ')} <${message.messageId}>\r\n`,
  });

  return {
    requests, db, sent, builds, calls, clock, mail, reply,
  };
}

const tokenOf = (message) => /\+([0-9a-f]{32})@/.exec(message.replyTo)[1];

test('a request is confirmed by replying, then the links arrive on the same thread', async () => {
  const t = setup();
  const first = await t.mail({ from: 'alice@example.com', subject: 'Can I have my files?' });
  assert.equal(first.outcome, 'confirmation sent');

  const [confirm] = t.sent;
  assert.equal(confirm.to, 'Alice@Example.com', 'sent to the address on the account');
  assert.match(confirm.replyTo, /^archives\+[0-9a-f]{32}@hostr\.co$/);
  assert.match(confirm.messageId, /^confirm\.[0-9a-f]+@hostr\.co$/);
  assert.equal(confirm.subject, 'Re: Can I have my files?');
  assert.equal(confirm.inReplyTo, 'in-1@example.com');
  assert.match(confirm.text, /reply to this email/);

  const second = await t.reply(confirm, 'alice@example.com');
  assert.equal(second.outcome, 'confirmed');
  assert.equal(second.queued, true);
  await t.requests.drain();

  assert.deepEqual(t.builds.map((b) => b.files), [['aaaaaaaa', 'abbbbbbb']]);
  const links = t.sent.at(-1);
  assert.equal(t.sent.length, 2, 'no "being made" email for a quick build');
  assert.equal(links.to, 'Alice@Example.com');
  assert.match(links.text, /Here's an archive of the 2 files on your Hostr account \(8 B\):/);
  assert.match(links.text, /download\.hostr\.co\/archive\//);
  assert.deepEqual(links.references, ['in-1@example.com', confirm.messageId, 'in-2@example.com']);
  assert.equal(getRequest(t.db, first.requestId).state, 'sent');
});

test('a reply without the +token still confirms if it references the confirmation', async () => {
  const t = setup();
  await t.mail({ from: 'alice@example.com' });
  const result = await t.reply({ ...t.sent[0], replyTo: undefined }, 'alice@example.com');
  assert.equal(result.outcome, 'confirmed');
});

test('a forged request only ever reaches the account owner', async () => {
  const t = setup();
  // Someone puts Alice's address in From. The confirmation goes to Alice.
  await t.mail({ from: 'alice@example.com' });
  assert.deepEqual(t.sent.map((m) => m.to), ['Alice@Example.com']);
  // Guessing a token, or replying without one, is just a new request from them.
  const guess = await t.mail({ from: 'mallory@example.com', to: [`archives+${'0'.repeat(32)}@hostr.co`] });
  assert.equal(guess.outcome, 'no account');
  assert.equal(t.sent.at(-1).to, 'mallory@example.com');
  assert.doesNotMatch(t.sent.at(-1).text, /alice/i);
  assert.equal(t.builds.length, 0);
});

test('an address with no account gets one reply, and replies to that go to a person', async () => {
  const t = setup();
  assert.equal((await t.mail({ from: 'nobody@example.com' })).outcome, 'no account');
  const [noAccount] = t.sent;
  assert.equal(noAccount.to, 'nobody@example.com');
  assert.match(noAccount.text, /There's no Hostr account for nobody@example.com/);

  assert.equal((await t.reply(noAccount, 'nobody@example.com')).outcome, 'forwarded to support');
  const support = t.sent.at(-1);
  assert.equal(support.to, 'support@hostr.co');
  assert.equal(support.attachments[0].contentType, 'message/rfc822');
});

test('deleted and shared accounts go to a person', async () => {
  const t = setup();
  assert.equal((await t.mail({ from: 'bob@example.com' })).outcome, 'escalated: deleted');
  assert.equal(t.sent[0].to, 'support@hostr.co');
  assert.match(t.sent[0].text, /deleted by its owner/);
  assert.match(t.sent[0].text, /--include-deleted-account/);
  assert.equal(t.sent[1].to, 'bob@example.com');
  assert.match(t.sent[1].text, /Someone needs to look at it/);

  assert.equal((await t.mail({ from: 'carol@example.com' })).outcome, 'escalated: ambiguous');
  assert.match(t.sent[2].text, /id 3 <carol@example.com>\n {2}id 4 <carol@example.com>/);
});

test('machine mail gets no reply', async () => {
  const t = setup();
  const outcomes = [
    await t.mail({ from: 'alice@example.com', headers: 'Auto-Submitted: auto-replied\r\n' }),
    await t.mail({ from: 'mailer-daemon@example.com' }),
    await t.mail({ from: 'list@example.com', headers: 'List-Id: <a.example.com>\r\n' }),
    await t.mail({ from: own }),
  ].map((r) => r.outcome);
  assert.deepEqual(outcomes, [
    'ignored: automatic reply', 'ignored: from a mail system', 'ignored: mailing list', 'ignored: from ourselves',
  ]);
  assert.equal(t.sent.length, 0);
});

test('the same message is never handled twice', async () => {
  const t = setup();
  await t.mail({ from: 'alice@example.com', messageId: 'same@example.com' });
  assert.equal((await t.mail({ from: 'alice@example.com', messageId: 'same@example.com' })).outcome, 'already handled');
  assert.equal(t.sent.length, 1);
});

test('no address gets more than three unprompted emails a day', async () => {
  const t = setup();
  for (let i = 0; i < 5; i++) await t.mail({ from: 'nobody@example.com' });
  assert.equal(t.sent.length, 3);
  t.clock.now = new Date(t.clock.now.getTime() + DAY + 1);
  await t.mail({ from: 'nobody@example.com' });
  assert.equal(t.sent.length, 4);
});

test('a confirmation more than 7 days old starts a new request instead', async () => {
  const t = setup();
  const first = await t.mail({ from: 'alice@example.com' });
  t.clock.now = new Date(t.clock.now.getTime() + 8 * DAY);
  const late = await t.reply(t.sent[0], 'alice@example.com');
  assert.equal(late.outcome, 'confirmation sent');
  assert.equal(getRequest(t.db, first.requestId).state, 'lapsed');
  assert.notEqual(tokenOf(t.sent[1]), tokenOf(t.sent[0]));
});

test('a newer request replaces an unconfirmed one, and the old token stops working', async () => {
  const t = setup();
  const first = await t.mail({ from: 'alice@example.com' });
  await t.mail({ from: 'alice@example.com' });
  assert.equal(getRequest(t.db, first.requestId).state, 'lapsed');
  const old = await t.reply(t.sent[0], 'alice@example.com');
  assert.equal(old.outcome, 'confirmation sent', 'treated as a new request');
});

test('after the closing date every request gets the closed reply', async () => {
  const t = setup();
  t.clock.now = new Date('2028-01-01T00:00:01Z');
  assert.equal((await t.mail({ from: 'alice@example.com' })).outcome, 'closed');
  assert.match(t.sent[0].text, /until 31 December 2027/);
  assert.equal(t.sent[0].to, 'alice@example.com');
});

test('an account with nothing left on disk goes to a person after confirming', async () => {
  const t = setup();
  const { requestId } = await t.mail({ from: 'dave@example.com' });
  await t.reply(t.sent[0], 'dave@example.com');
  await t.requests.drain();
  assert.equal(t.builds.length, 0);
  assert.equal(t.sent[1].to, 'support@hostr.co');
  assert.match(t.sent[1].text, /none of the account's files are left on disk/);
  assert.equal(t.sent[2].to, 'dave@example.com');
  assert.equal(getRequest(t.db, requestId).state, 'escalated');
});

test('a slow build sends a "being made" email first', async () => {
  const t = setup({ buildDelayMs: 80 });
  await t.mail({ from: 'alice@example.com' });
  await t.reply(t.sent[0], 'alice@example.com');
  await t.requests.drain();
  assert.match(t.sent[1].text, /We're making the archive of your 2 files \(8 B\) now/);
  assert.match(t.sent[2].text, /Here's an archive/);
  assert.deepEqual(t.sent[2].references.slice(-1), [t.sent[1].messageId]);
});

test('a failed build is cleaned up and handed to a person', async () => {
  const t = setup({ buildFails: true });
  const { requestId } = await t.mail({ from: 'alice@example.com' });
  await t.reply(t.sent[0], 'alice@example.com');
  await t.requests.drain();
  assert.ok(t.calls.includes('ListMultipartUploadsCommand'), 'partial upload removed');
  assert.match(t.sent[1].text, /the build failed \(disk on fire\)/);
  assert.match(t.sent[2].text, /Someone needs to look at it/);
  assert.equal(getRequest(t.db, requestId).state, 'escalated');
});

test('asking again within a few days re-sends the same archive with shorter links', async () => {
  const t = setup();
  await t.mail({ from: 'alice@example.com' });
  await t.reply(t.sent[0], 'alice@example.com');
  await t.requests.drain();
  t.clock.now = new Date(t.clock.now.getTime() + 3 * DAY);
  const again = await t.mail({ from: 'alice@example.com' });
  await t.reply(t.sent.at(-1), 'alice@example.com');
  await t.requests.drain();
  assert.equal(t.builds.length, 1, 'not built twice');
  const links = t.sent.at(-1);
  assert.match(links.text, /https:\/\/download\.hostr\.co\/archive\/[0-9a-f]{32}\/hostr-archive\.zip\?/);
  // 4.5 days: 8 days of life, 3 gone, half a day spare. 14 Dec + 3 + 4.5 = 21 Dec.
  assert.match(links.text, /X-Amz-Expires=388800/);
  assert.match(links.text, /works until 21 December 2026/);
  assert.match(getRequest(t.db, again.requestId).detail, /links re-sent/);
});

test('a build interrupted by a restart is cleaned up and run again', async () => {
  const t = setup();
  const { requestId } = await t.mail({ from: 'alice@example.com' });
  await t.reply(t.sent[0], 'alice@example.com');
  updateRequest(t.db, requestId, { state: 'building', archiveToken: 'f'.repeat(32) });
  await t.requests.drain();
  assert.ok(t.calls.includes('ListMultipartUploadsCommand'));
  assert.notEqual(t.builds[0].token, 'f'.repeat(32));
  assert.equal(getRequest(t.db, requestId).state, 'sent');
});

test('the daily summary goes to support once a day, and lapses old requests', async () => {
  const t = setup();
  await t.mail({ from: 'alice@example.com' });
  await t.mail({ from: 'nobody@example.com' });
  t.clock.now = new Date('2026-12-21T08:00:00Z');
  await t.requests.sweep();
  assert.equal(t.sent.filter((m) => m.to === 'support@hostr.co').length, 0, 'not before 09:00');
  t.clock.now = new Date('2026-12-21T10:30:00Z'); // also 7 days after the request
  await t.requests.sweep();
  await t.requests.sweep();
  const summaries = t.sent.filter((m) => m.to === 'support@hostr.co');
  assert.equal(summaries.length, 1);
  assert.match(summaries[0].text, /confirmations sent +1\n/);
  assert.match(summaries[0].text, /no account +1\n/);
  assert.match(summaries[0].text, /lapsed +1\n/);
});
