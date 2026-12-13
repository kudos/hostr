// The parts of the request service that decide things about email, kept free
// of I/O so they can be tested: header parsing, what to ignore, matching a
// reply to its request, and the wording of every email it sends.
import { randomBytes } from 'node:crypto';
import { formatBytes, formatDate, plural } from './plan.js';
import { LINK_TTL_SECONDS, OBJECT_LIFETIME_SECONDS } from './store.js';

const DAY = 24 * 60 * 60;

// Raw header block -> Map of lower-case name -> [values], with folded lines
// joined. Only what the service reads; values are not MIME-decoded.
export function parseHeaders(raw) {
  const headers = new Map();
  const text = String(raw).split(/\r?\n\r?\n/)[0];
  for (const line of text.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      const name = line.slice(0, colon).trim().toLowerCase();
      if (!headers.has(name)) headers.set(name, []);
      headers.get(name).push(line.slice(colon + 1).trim());
    }
  }
  return headers;
}

export function header(headers, name) {
  return headers.get(name)?.[0] ?? '';
}

export function normaliseAddress(address) {
  return String(address || '').trim().toLowerCase();
}

function splitAddress(address) {
  const at = address.lastIndexOf('@');
  return [address.slice(0, at), address.slice(at + 1)];
}

// archives+<token>@hostr.co, given archives@hostr.co.
export function plusAddress(own, token) {
  const [local, domain] = splitAddress(own);
  return `${local}+${token}@${domain}`;
}

// Whether an address is ours, with or without a +tag.
export function isOwnAddress(address, own) {
  const [local, domain] = splitAddress(normaliseAddress(address));
  const [ownLocal, ownDomain] = splitAddress(normaliseAddress(own));
  return domain === ownDomain && (local === ownLocal || local.startsWith(`${ownLocal}+`));
}

// The confirmation token from any recipient address of the form
// archives+<32 hex>@hostr.co.
export function confirmToken(addresses, own) {
  const [ownLocal, ownDomain] = splitAddress(normaliseAddress(own));
  const pattern = new RegExp(`^${ownLocal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\+([0-9a-f]{32})@${ownDomain.replace(/\./g, '\\.')}$`);
  for (const address of addresses) {
    const match = pattern.exec(normaliseAddress(address));
    if (match) return match[1];
  }
  return null;
}

// Addresses mentioned in headers such as Delivered-To.
export function addressesIn(values) {
  return values.flatMap((v) => v.match(/[^\s<>,;"]+@[^\s<>,;"]+/g) || []);
}

// Message-IDs from In-Reply-To and References, without the angle brackets.
export function referencedIds(headers) {
  const values = [...(headers.get('in-reply-to') || []), ...(headers.get('references') || [])];
  return [...new Set(values.flatMap((v) => v.match(/<[^<>\s]+>/g) || []).map((id) => id.slice(1, -1)))];
}

// A fresh Message-ID (without brackets) for a message we send.
export function newMessageId(kind, own) {
  return `${kind}.${randomBytes(12).toString('hex')}@${splitAddress(own)[1]}`;
}

const MACHINE_SENDERS = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?)([+@]|$)/i;

// Why a message should get no reply at all, or null if it's for us to handle.
export function ignoreReason({ from, headers, own }) {
  if (!from) return 'no sender';
  if (isOwnAddress(from, own)) return 'from ourselves';
  if (MACHINE_SENDERS.test(normaliseAddress(from))) return 'from a mail system';
  const autoSubmitted = header(headers, 'auto-submitted').toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return 'automatic reply';
  if (/^(bulk|junk|list|auto_reply)$/i.test(header(headers, 'precedence'))) return 'bulk or list mail';
  if (headers.has('list-id') || headers.has('list-unsubscribe')) return 'mailing list';
  if (headers.has('x-autoreply') || headers.has('x-autorespond')) return 'automatic reply';
  if (/^multipart\/report/i.test(header(headers, 'content-type'))) return 'delivery report';
  return null;
}

// A composed message with every line ending as CRLF. nodemailer's composer
// writes bare LFs, which SMTP converts on the way out but IMAP APPEND (saving to
// Sent) rejects. latin1 keeps any 8-bit bytes as they are.
export function crlf(raw) {
  return Buffer.from(Buffer.from(raw).toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1');
}

export function replySubject(subject) {
  const s = String(subject || '').trim();
  if (!s) return 'Your Hostr files';
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

// How long (seconds) new links to an existing archive can last: up to the
// usual 7 days, but ending half a day before the lifecycle rule deletes it.
// null if that's under a day, so it's better to build a new one.
export function resendSeconds(archiveCreated, now = new Date()) {
  const deletedAt = archiveCreated.getTime() + OBJECT_LIFETIME_SECONDS * 1000;
  const seconds = Math.floor((deletedAt - now.getTime()) / 1000) - DAY / 2;
  if (seconds < DAY) return null;
  return Math.min(seconds, LINK_TTL_SECONDS);
}

// Bodies of the emails the service sends. Plain text, plain words.

export function confirmEmail({ email, expires }) {
  return `Hi,

We've had a request for a copy of the files on the Hostr account for ${email}.

To confirm it's you, reply to this email. You don't need to write anything. We'll then make a zip of your files and email you a link to download it.

If you didn't ask for this, ignore this email and nothing will happen. The request expires on ${formatDate(expires)}.

Hostr
`;
}

export function noAccountEmail({ email, own }) {
  return `Hi,

There's no Hostr account for ${email}. If you signed up with a different address, email ${own} from that address.

If you can no longer use that address, reply to this email and someone will help.

Hostr
`;
}

export function buildingEmail({ files, total }) {
  return `Hi,

Thanks, that's confirmed. We're making the archive of your ${plural(files, 'file')} (${formatBytes(total)}) now, and we'll email you a link when it's ready. That usually takes less than an hour.

Hostr
`;
}

export function needsPersonEmail() {
  return `Hi,

Thanks for your request. Someone needs to look at it before we can make your archive. We'll reply within a few days.

Hostr
`;
}

export function closedEmail({ deadline }) {
  return `Hi,

Hostr has closed. Copies of files could be requested until ${formatDate(deadline)}, and the files are no longer available.

Thanks for using Hostr.
`;
}

// To support@: a request the service won't handle on its own.
export function supportEmail({
  reason, from, subject, date, requestId, users = [], command,
}) {
  const lines = [
    `An archive request needs a person: ${reason}.`,
    '',
    `From:    ${from}`,
    `Subject: ${subject || '(none)'}`,
    `Date:    ${date ? date.toISOString() : '?'}`,
  ];
  if (requestId) lines.push(`Request: ${requestId}`);
  if (users.length) {
    lines.push('', 'Matching accounts:');
    for (const u of users) lines.push(`  id ${u.id} <${u.email}>${u.deletedAt ? `, deleted ${u.deletedAt.slice(0, 10)}` : ''}`);
  }
  if (command) lines.push('', 'To make the archive by hand:', `  ${command}`);
  lines.push('', 'The original email is attached. Only send a link to the address on the account.');
  return `${lines.join('\n')}\n`;
}

export function summaryEmail({ since, counts, pending }) {
  const order = ['received', 'confirmations sent', 'no account', 'confirmed', 'archives sent', 'links re-sent', 'escalated', 'ignored', 'lapsed'];
  const names = [...order, ...Object.keys(counts).filter((k) => !order.includes(k)).sort()];
  const lines = [`Archive requests since ${since.toISOString().slice(0, 16).replace('T', ' ')} UTC:`, ''];
  for (const name of names) lines.push(`  ${name.padEnd(22)} ${counts[name] || 0}`);
  lines.push('', `Waiting to be built: ${pending}`);
  return `${lines.join('\n')}\n`;
}
