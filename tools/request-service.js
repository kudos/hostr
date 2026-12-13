#!/usr/bin/env node
// The archive request service: answers mail to archives@hostr.co. It holds an
// IMAP IDLE connection to the archives@ Fastmail account, hands each new
// message to lib/requests.js, builds confirmed archives one at a time, and
// sends replies over SMTP (keeping a copy in the account's Sent folder).
//
// Runs in the hostr-archive namespace on storage-01; see README.md. Logs carry
// request ids and message ids, never addresses.
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { ImapFlow } from 'imapflow';
import { createTransport } from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { openIndex } from './lib/index-db.js';
import { storeFromEnv } from './lib/store.js';
import { openRequests, startedAt } from './lib/requests-db.js';
import { createRequests } from './lib/requests.js';
import { parseHeaders, addressesIn, crlf } from './lib/mail.js';

const { env } = process;
const log = (...args) => console.log(new Date().toISOString(), ...args);
// IMAP errors say "Command failed"; the server's reason is in responseText.
const why = (err) => [err.message, err.responseText].filter(Boolean).join(': ');
const MINUTE = 60 * 1000;
const MAX_ATTACHMENT = 10 * 1024 * 1024;

function required(name) {
  if (!env[name]) {
    console.error(`${name} is not set`);
    process.exit(1);
  }
  return env[name];
}

const paused = /^(1|true|yes)$/i.test(env.PAUSED || '');
const own = env.ARCHIVES_ADDRESS || 'archives@hostr.co';
const health = { imapOkAt: Date.now(), connected: false };

// Liveness: unhealthy if the IMAP server hasn't answered for 10 minutes.
http.createServer((req, res) => {
  const ok = paused || Date.now() - health.imapOkAt < 10 * MINUTE;
  res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    ok, paused, connected: health.connected, imapOkAt: new Date(health.imapOkAt).toISOString(),
  }));
}).listen(Number(env.PORT || 8080));

async function run() {
  const auth = { user: required('MAIL_USERNAME'), pass: required('MAIL_PASSWORD') };
  const indexPath = required('HOSTR_INDEX');
  const db = openRequests(required('REQUESTS_DB'));
  const since = startedAt(db);
  log(`handling mail that arrived after ${since.toISOString()}`);

  const smtp = createTransport({
    host: env.SMTP_HOST || 'smtp.fastmail.com', port: 465, secure: true, auth,
  });
  await smtp.verify();

  let imap = null;
  let sentPath = null;

  const mailer = {
    async send(m) {
      const raw = crlf(await new MailComposer({
        from: { name: env.MAIL_FROM_NAME || 'Hostr', address: own },
        to: m.to,
        replyTo: m.replyTo,
        subject: m.subject,
        text: m.text,
        messageId: `<${m.messageId}>`,
        inReplyTo: m.inReplyTo && `<${m.inReplyTo}>`,
        references: m.references?.length ? m.references.map((id) => `<${id}>`).join(' ') : undefined,
        attachments: m.attachments,
        headers: { 'Auto-Submitted': m.to === (env.SUPPORT_ADDRESS || 'support@hostr.co') ? 'auto-generated' : 'auto-replied' },
      }).compile().build());
      await smtp.sendMail({ envelope: { from: own, to: m.to }, raw });
      if (imap?.usable && sentPath) {
        await imap.append(sentPath, raw, ['\\Seen']).catch((err) => log(`couldn't save to Sent: ${why(err)}`));
      }
    },
  };

  const requests = createRequests({
    db,
    openIndex: () => openIndex(indexPath),
    root: required('UPLOAD_STORAGE_PATH'),
    store: storeFromEnv(),
    mailer,
    log,
    config: {
      own,
      ...(env.SUPPORT_ADDRESS && { support: env.SUPPORT_ADDRESS }),
      ...(env.CLOSES_AT && { closesAt: new Date(env.CLOSES_AT) }),
    },
  });

  const drain = () => requests.drain().catch((err) => log(`build queue: ${err.stack || err}`));
  const sweep = () => requests.sweep().catch((err) => log(`sweep: ${err.stack || err}`));
  drain();
  setInterval(() => { sweep(); drain(); }, 5 * MINUTE);

  // One message from the inbox -> the shape lib/requests.js expects.
  function toMessage(client, m) {
    const e = m.envelope || {};
    const headers = parseHeaders(m.headers || '');
    const forwarded = ['delivered-to', 'x-delivered-to', 'x-original-to'].flatMap((h) => headers.get(h) || []);
    const messageId = e.messageId ? e.messageId.replace(/^<|>$/g, '') : null;
    return {
      key: messageId || `uid:${client.mailbox.uidValidity}:${m.uid}`,
      messageId,
      from: e.from?.[0]?.address,
      recipients: [...(e.to || []), ...(e.cc || [])].map((a) => a.address).filter(Boolean)
        .concat(addressesIn(forwarded)),
      subject: e.subject,
      date: m.internalDate,
      headers,
      raw: async () => {
        if (m.size > MAX_ATTACHMENT) return null;
        return (await client.fetchOne(String(m.uid), { source: true }, { uid: true }))?.source;
      },
    };
  }

  async function scan(client) {
    const uids = await client.search({ seen: false, since }, { uid: true }) || [];
    for (const uid of uids) {
      const m = await client.fetchOne(String(uid), {
        uid: true, envelope: true, internalDate: true, headers: true, size: true,
      }, { uid: true });
      if (m && m.internalDate >= since) {
        try {
          const result = await requests.handle(toMessage(client, m));
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          if (result.queued) drain();
        } catch (err) {
          // Left unread, so the next scan tries again.
          log(`message uid ${uid}: ${err.stack || err}`);
        }
      }
    }
    health.imapOkAt = Date.now();
  }

  // Hold the IMAP connection open, reconnecting with backoff.
  for (let backoff = 5000; ; backoff = Math.min(backoff * 2, 5 * MINUTE)) {
    const client = new ImapFlow({
      host: env.IMAP_HOST || 'imap.fastmail.com',
      port: 993,
      secure: true,
      auth,
      logger: false,
      maxIdleTime: 4 * MINUTE,
    });
    client.on('error', (err) => log(`imap: ${why(err)}`));
    const timers = [];
    try {
      const closed = new Promise((resolve) => { client.on('close', resolve); });
      await client.connect();
      sentPath = (await client.list()).find((box) => box.specialUse === '\\Sent')?.path || null;
      await client.mailboxOpen('INBOX');
      imap = client;
      health.connected = true;
      health.imapOkAt = Date.now();
      log('imap: connected, watching INBOX');
      backoff = 5000;

      // Scans run one after another: on connect, on new mail, and every 15
      // minutes in case a notification was missed.
      let queue = Promise.resolve();
      const queueScan = () => {
        queue = queue.then(() => scan(client)).catch((err) => log(`scan: ${why(err)}`));
      };
      client.on('exists', queueScan);
      timers.push(setInterval(queueScan, 15 * MINUTE));
      timers.push(setInterval(() => {
        client.noop().then(() => { health.imapOkAt = Date.now(); }, () => {});
      }, 4 * MINUTE));
      queueScan();
      await closed;
      log('imap: connection closed');
    } catch (err) {
      log(`imap: ${why(err)}`);
    } finally {
      timers.forEach(clearInterval);
      imap = null;
      health.connected = false;
      client.close();
    }
    await sleep(backoff);
  }
}

process.on('SIGTERM', () => {
  log('stopping');
  process.exit(0);
});

if (paused) {
  log('PAUSED is set: not reading or sending mail');
} else {
  await run();
}
