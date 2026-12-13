// What the request service does with each email, and the build queue. The
// mailbox, SMTP, the index and RustFS are passed in, so this can be tested
// without any of them.
//
// The rule that matters: links and confirmations only ever go to the address
// on the account. Anyone can put any address in From, but only the account's
// owner receives the confirmation token, and only a reply carrying that token
// (in the archives+<token>@ address it was sent from, or the Message-ID it
// references) confirms a request.
import { randomBytes } from 'node:crypto';
import { resolveUser, planArchive, buildArchive } from './build.js';
import { linksEmail } from './plan.js';
import { publicUrl, head, removePrefix } from './store.js';
import {
  ignoreReason, normaliseAddress, confirmToken, referencedIds, newMessageId, plusAddress,
  replySubject, resendSeconds, confirmEmail, noAccountEmail, buildingEmail, needsPersonEmail,
  closedEmail, supportEmail, summaryEmail,
} from './mail.js';
import {
  isHandled, recordMessage, logEvent, eventCounts, createRequest, getRequest, requestByToken,
  updateRequest, requestsForUser, lapseRequests, nextQueued, queuedCount, latestArchive,
  recordSent, findSent, sentCount, hashToken, getMeta, setMeta, startedAt,
} from './requests-db.js';

const DAY_MS = 24 * 60 * 60 * 1000;
// Emails nobody confirmed asking for; these count towards the daily cap.
const UNPROMPTED = ['confirm', 'no-account', 'needs-person', 'closed'];

export const DEFAULTS = {
  own: 'archives@hostr.co',
  support: 'support@hostr.co',
  closesAt: new Date('2028-01-01T00:00:00Z'), // the end of 31 December 2027 in Ireland
  dailyCap: 3,
  confirmDays: 7,
  partSize: 20 * 1024 ** 3,
  maxSize: 250 * 1024 ** 3,
  buildingNoticeAfterMs: 2 * 60 * 1000,
  summaryHour: 9,
};

export function createRequests({
  db, // requests-db
  openIndex, // () => index db (closed after each use)
  root, // uploads root
  store, // RustFS store, from storeFromEnv
  mailer, // { send(message) }
  config: overrides = {},
  build = buildArchive,
  now = () => new Date(),
  log = (...args) => console.log(new Date().toISOString(), ...args),
}) {
  const config = { ...DEFAULTS, ...overrides };
  const { own } = config;

  const event = (kind, requestId = null) => logEvent(db, kind, requestId, now());
  startedAt(db, now()); // recorded on the first run; see requests-db.js

  function withIndex(fn) {
    const index = openIndex();
    try {
      return fn(index);
    } finally {
      index.close();
    }
  }

  // Send one email and remember it. Returns its Message-ID, or null if the
  // daily cap stopped it.
  async function send({
    kind, to, requestId = null, subject, text, thread = [], replyTo, attachments,
    messageId = newMessageId(kind, own),
  }) {
    if (UNPROMPTED.includes(kind)
      && sentCount(db, to, new Date(now() - DAY_MS), UNPROMPTED) >= config.dailyCap) {
      log(`not sending ${kind} for request ${requestId ?? '-'}: daily cap reached`);
      event('not sent (daily cap)', requestId);
      return null;
    }
    const references = thread.filter(Boolean);
    await mailer.send({
      to,
      subject,
      text,
      messageId,
      replyTo,
      attachments,
      inReplyTo: references.at(-1),
      references,
    });
    recordSent(db, {
      messageId, requestId, kind, recipient: to, at: now(),
    });
    log(`sent ${kind} for request ${requestId ?? '-'}`);
    return messageId;
  }

  // Tell support@ about something a person needs to handle.
  async function escalate(reason, {
    msg, request, users, command,
  }) {
    const attachments = [];
    if (msg?.raw) {
      const raw = await msg.raw();
      if (raw) attachments.push({ filename: 'original.eml', content: raw, contentType: 'message/rfc822' });
    }
    await send({
      kind: 'support',
      to: config.support,
      requestId: request?.id,
      subject: `Archive request needs a person: ${reason}`,
      text: supportEmail({
        reason,
        from: msg?.from ?? request?.email,
        subject: msg?.subject ?? request?.subject,
        date: msg?.date ?? (request && new Date(request.createdAt)),
        requestId: request?.id,
        users,
        command,
      }),
      attachments,
    });
    event('escalated', request?.id);
  }

  // Send on the request's thread and add the new message to it.
  async function sendOnThread(request, message) {
    const fresh = getRequest(db, request.id);
    const id = await send({
      ...message,
      requestId: request.id,
      to: request.email,
      subject: replySubject(request.subject),
      thread: fresh.thread,
    });
    if (id) updateRequest(db, request.id, { thread: [...fresh.thread, id] });
    return id;
  }

  async function newRequest(msg) {
    const from = normaliseAddress(msg.from);
    const { user, problem, users } = withIndex((index) => resolveUser(index, from));
    if (problem === 'none') {
      await send({
        kind: 'no-account',
        to: from,
        subject: replySubject(msg.subject),
        text: noAccountEmail({ email: from, own }),
        thread: [msg.messageId],
      });
      event('no account');
      return { outcome: 'no account' };
    }
    if (problem) {
      const reason = problem === 'deleted' ? 'the account was deleted by its owner' : 'more than one account has this address';
      const flags = problem === 'deleted' ? ' --include-deleted-account' : ' --user-id <id>';
      await escalate(reason, { msg, users, command: `make archive ARGS="create ${from}${flags}"` });
      await send({
        kind: 'needs-person',
        to: from,
        subject: replySubject(msg.subject),
        text: needsPersonEmail(),
        thread: [msg.messageId],
      });
      return { outcome: `escalated: ${problem}` };
    }

    if (requestsForUser(db, user.id, ['confirmed', 'building']).length) {
      return { outcome: 'already being built' };
    }
    for (const old of requestsForUser(db, user.id, ['awaiting'])) {
      updateRequest(db, old.id, { state: 'lapsed', finishedAt: now(), detail: 'replaced by a newer request' });
    }
    const token = randomBytes(16).toString('hex');
    const requestId = createRequest(db, {
      tokenHash: hashToken(token),
      email: user.email,
      userId: user.id,
      subject: msg.subject,
      thread: [msg.messageId].filter(Boolean),
      now: now(),
    });
    const sentId = await sendOnThread(getRequest(db, requestId), {
      kind: 'confirm',
      text: confirmEmail({
        email: user.email,
        expires: new Date(now().getTime() + config.confirmDays * DAY_MS),
      }),
      replyTo: plusAddress(own, token),
      messageId: newMessageId('confirm', own),
    });
    if (sentId) event('confirmations sent', requestId);
    return { outcome: sentId ? 'confirmation sent' : 'confirmation capped', requestId };
  }

  async function closed(msg) {
    await send({
      kind: 'closed',
      to: normaliseAddress(msg.from),
      subject: replySubject(msg.subject),
      text: closedEmail({ deadline: new Date(config.closesAt.getTime() - DAY_MS) }),
      thread: [msg.messageId],
    });
    event('closed');
    return { outcome: 'closed' };
  }

  // Decide what to do with one incoming email.
  async function decide(msg) {
    const reason = ignoreReason({ from: msg.from, headers: msg.headers, own });
    if (reason) {
      event('ignored');
      return { outcome: `ignored: ${reason}` };
    }
    event('received');

    // Is it a reply to something we sent?
    const token = confirmToken(msg.recipients, own);
    const sentRow = findSent(db, referencedIds(msg.headers));
    let request = token ? requestByToken(db, token) : null;
    if (!request && sentRow?.requestId) request = getRequest(db, sentRow.requestId);

    if (request?.state === 'awaiting'
      && new Date(request.createdAt) < new Date(now() - config.confirmDays * DAY_MS)) {
      updateRequest(db, request.id, { state: 'lapsed', finishedAt: now() });
      event('lapsed', request.id);
      request = getRequest(db, request.id);
    }
    if (request && request.state !== 'lapsed') {
      if (request.state === 'awaiting') {
        if (now() >= config.closesAt) return closed(msg);
        updateRequest(db, request.id, {
          state: 'confirmed',
          confirmedAt: now(),
          thread: [...request.thread, msg.messageId].filter(Boolean),
        });
        event('confirmed', request.id);
        return { outcome: 'confirmed', requestId: request.id, queued: true };
      }
      if (request.state === 'confirmed' || request.state === 'building') {
        return { outcome: 'reply while building', requestId: request.id };
      }
      // A reply after the links were sent, or after it went to a person.
      await escalate('a reply to a finished request', { msg, request });
      return { outcome: 'forwarded to support', requestId: request.id };
    }
    if (!request && sentRow) {
      // A reply to a no-account or closed email: a person should answer.
      await escalate(`a reply to our "${sentRow.kind}" email`, { msg });
      return { outcome: 'forwarded to support' };
    }

    if (now() >= config.closesAt) return closed(msg);
    return newRequest(msg);
  }

  // Handle one message from the inbox. msg: { key, messageId, from, recipients,
  // subject, date, headers, raw() }. Returns the outcome; throws if it should
  // be retried (nothing is recorded then).
  async function handle(msg) {
    if (isHandled(db, msg.key)) return { outcome: 'already handled' };
    const result = await decide(msg);
    recordMessage(db, msg.key, result.outcome, result.requestId ?? null);
    log(`message ${msg.key}: ${result.outcome}${result.requestId ? ` (request ${result.requestId})` : ''}`);
    return result;
  }

  async function finish(request, state, detail) {
    updateRequest(db, request.id, { state, finishedAt: now(), detail });
  }

  async function handOver(request, reason, { users, command } = {}) {
    await escalate(reason, { request, users, command });
    // Not 'needs-person': this one follows a confirmation, so it isn't capped.
    await sendOnThread(request, { kind: 'held', text: needsPersonEmail() });
    await finish(request, 'escalated', reason);
  }

  // Links to an archive already made for this account, if it'll last long
  // enough to be worth re-sending rather than rebuilding.
  async function reusable(userId) {
    const previous = latestArchive(db, userId);
    if (!previous?.archive) return null;
    const seconds = resendSeconds(new Date(previous.archiveCreated), now());
    if (!seconds) return null;
    try {
      await Promise.all(previous.archive.keys.map((key) => head(store, key)));
    } catch {
      return null; // revoked or already gone
    }
    return { previous, seconds };
  }

  // Build (or re-send) one confirmed request.
  async function fulfil(request) {
    if (request.state === 'building' && request.archiveToken) {
      log(`request ${request.id}: resuming an interrupted build`);
      await removePrefix(store, `${request.archiveToken}/`);
    }
    updateRequest(db, request.id, { state: 'building' });

    const found = withIndex((index) => {
      const { user } = resolveUser(index, request.email, {
        userId: request.userId, includeDeleted: true,
      });
      return user && planArchive({
        db: index, root, user, partSize: config.partSize,
      });
    });
    const command = `make archive ARGS="create ${request.email} --user-id ${request.userId}"`;
    if (!found) {
      await handOver(request, 'the account is no longer in the index', { command });
      return;
    }
    const plan = found;
    if (!plan.included.length) {
      await handOver(request, 'none of the account\'s files are left on disk', { command });
      return;
    }
    if (plan.total > config.maxSize) {
      await handOver(request, `the archive would be ${Math.round(plan.total / 1024 ** 3)} GB, over the limit`, {
        command: `${command.slice(0, -1)} --max-size <size>"`,
      });
      return;
    }

    const reuse = await reusable(request.userId);
    if (reuse) {
      const { previous, seconds } = reuse;
      const urls = await Promise.all(previous.archive.keys
        .map((key) => publicUrl(store, key, seconds)));
      await sendOnThread(request, {
        kind: 'links',
        text: linksEmail({
          ...previous.archive.summary,
          urls,
          expires: new Date(now().getTime() + seconds * 1000),
        }),
      });
      await finish(request, 'sent', `links re-sent from request ${previous.id}`);
      event('links re-sent', request.id);
      return;
    }

    const token = randomBytes(16).toString('hex');
    updateRequest(db, request.id, { archiveToken: token });
    const summary = {
      included: plan.included.length, total: plan.total, skipped: plan.skipped.length,
    };
    let notice;
    const timer = setTimeout(() => {
      notice = sendOnThread(request, {
        kind: 'building',
        text: buildingEmail({ files: summary.included, total: summary.total }),
      }).catch((err) => log(`request ${request.id}: building email failed: ${err.message}`));
    }, config.buildingNoticeAfterMs);

    let archive;
    const started = Date.now();
    try {
      archive = await build({
        store, root, plan, token, created: now(),
      });
    } catch (err) {
      clearTimeout(timer);
      await notice;
      log(`request ${request.id}: build failed: ${err.stack || err}`);
      await removePrefix(store, `${token}/`).catch(() => {});
      await handOver(request, `the build failed (${err.message})`, { command });
      return;
    }
    clearTimeout(timer);
    await notice;
    log(`request ${request.id}: built ${archive.keys.length} part(s) in ${Math.round((Date.now() - started) / 1000)}s`);

    updateRequest(db, request.id, {
      archiveCreated: archive.created,
      archive: { keys: archive.keys, summary },
    });
    await sendOnThread(request, {
      kind: 'links',
      text: linksEmail({ ...summary, urls: archive.urls, expires: archive.expires }),
    });
    await finish(request, 'sent');
    event('archives sent', request.id);
  }

  // Work through the queue, one archive at a time.
  let draining = null;
  function drain() {
    if (!draining) {
      draining = (async () => {
        for (let request = nextQueued(db); request; request = nextQueued(db)) {
          await fulfil(request);
        }
      })().finally(() => { draining = null; });
    }
    return draining;
  }

  // Housekeeping: lapse unconfirmed requests, and send the daily summary.
  async function sweep() {
    for (const id of lapseRequests(db, new Date(now() - config.confirmDays * DAY_MS), now())) {
      event('lapsed', id);
    }
    const today = now().toISOString().slice(0, 10);
    if (now().getUTCHours() >= config.summaryHour && getMeta(db, 'summaryDate') !== today) {
      const since = new Date(getMeta(db, 'summaryAt') || startedAt(db));
      const counts = eventCounts(db, since);
      const pending = queuedCount(db);
      if (Object.keys(counts).length || pending) {
        await send({
          kind: 'summary',
          to: config.support,
          subject: `Hostr archive requests, ${today}`,
          text: summaryEmail({ since, counts, pending }),
        });
      }
      setMeta(db, 'summaryDate', today);
      setMeta(db, 'summaryAt', now().toISOString());
    }
  }

  return {
    handle, drain, sweep, config,
  };
}
