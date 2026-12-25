// Gmail access for the dedicated application mailbox (OAuth, gmail.modify scope).
// Client credentials: profile/gmail-client.json (the "Desktop app" or "Web" OAuth client
// JSON downloaded from Google Cloud). Tokens live in the local DB, encrypted (see storeToken).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accountsKey, decryptPassword, encryptPassword, isEncrypted } from "./account-crypto";
import { config, PROFILE, publicUrl } from "./config";
import { db, kvDelete, kvGet, kvSet } from "./db";
import { bodyText, header, type Part } from "./gmail-message";
import { mayMakeKey } from "./schema";

export { bodyText, header };

const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
export const redirectUri = () => `${publicUrl()}/oauth/callback`;

interface OAuthClient {
  client_id: string;
  client_secret: string;
}
interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}
interface Message {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: Part;
}
// A request Gmail answered with an error status.
class GmailApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
interface MessageList {
  messages?: { id: string }[];
  nextPageToken?: string;
}

function client() {
  let raw: OAuthClient & { installed?: OAuthClient; web?: OAuthClient };
  try {
    raw = JSON.parse(readFileSync(join(PROFILE, "gmail-client.json"), "utf8")) as typeof raw;
  } catch {
    throw new Error("profile/gmail-client.json is missing; see docs/setup.md (Gmail)");
  }
  const c = raw.installed ?? raw.web ?? raw;
  return { id: c.client_id, secret: c.client_secret };
}

// The callback is a plain GET, and any page in the browsers the app drives can open it. Without a check
// one could hand the app a code for an account of its choosing (login CSRF), so each sign-in started
// here leaves a one-time `state` the callback must bring back within ten minutes.
const STATE_KEY = "gmail.oauth.state";
const STATE_TTL_MS = 10 * 60_000;
export function checkOAuthState(state: string | null) {
  const raw = kvGet(STATE_KEY);
  if (raw !== null) kvDelete(STATE_KEY); // one use, whatever the outcome
  const saved = raw ? (JSON.parse(raw) as { state?: string; at?: number }) : {};
  if (!state || state !== saved.state || Date.now() - (saved.at ?? 0) > STATE_TTL_MS)
    throw new Error("This sign-in was not started from this app, or took longer than ten minutes. Connect Gmail again from Settings.");
}

export function authUrl() {
  const state = randomUUID();
  kvSet(STATE_KEY, JSON.stringify({ state, at: Date.now() }));
  const q = new URLSearchParams({
    state,
    client_id: client().id,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`;
}

// The OAuth tokens are stored encrypted with the account password key (account-crypto.ts), which is made
// only while nothing stored needs an older one (schema.ts mayMakeKey). A token an earlier version saved in
// the clear still works and is encrypted in place when it is read. Errors name the kv key, never the token.
type TokenKey = "gmail.refresh" | "gmail.access";
const tokenKey = () => accountsKey({ create: () => mayMakeKey(db) });
const storeToken = (name: TokenKey, value: string) => kvSet(name, encryptPassword(value, tokenKey()));
function readToken(name: TokenKey): string | null {
  const stored = kvGet(name);
  if (stored === null) return null;
  if (isEncrypted(stored)) return decryptPassword(stored, name, tokenKey());
  // A plain token works as it is: when the key cannot be read just now or the write fails, it is encrypted on
  // a later read instead.
  try {
    db.transaction(() => {
      if (kvGet(name) === stored) storeToken(name, stored);
    })();
  } catch {
    // left in the clear for now
  }
  return stored;
}

// Google not answering must not hold the caller (an outreach send's claim) forever: after 30 seconds, like the
// sends, the request fails as any refresh that failed, and nothing is stored.
async function tokenRequest(params: Record<string, string>) {
  const c = client();
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json()) as TokenResponse;
  if (!res.ok) throw new Error(`Google token error: ${body.error_description ?? body.error}`);
  return body;
}

export async function exchangeCode(code: string, state: string | null) {
  checkOAuthState(state);
  const t = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri() });
  // Check who signed in with the new token before storing anything: a wrong account or a failed
  // lookup leaves the working connection as it was, and tokens and address change together.
  const profile = (await call("/profile", undefined, t.access_token)) as { emailAddress: string };
  if (config.mailbox && profile.emailAddress.toLowerCase() !== config.mailbox.toLowerCase())
    throw new Error(`Signed in as ${profile.emailAddress}, but the application mailbox is ${config.mailbox}. Sign in with that account.`);
  // The tokens being replaced are dropped first: they never need the key again, so a lost key that only
  // they needed may be made anew here (mayMakeKey).
  db.transaction(() => {
    kvDelete("gmail.access");
    if (t.refresh_token) {
      kvDelete("gmail.refresh");
      storeToken("gmail.refresh", t.refresh_token);
    }
    storeToken("gmail.access", JSON.stringify({ token: t.access_token, exp: Date.now() + (t.expires_in - 60) * 1000 }));
    kvSet("gmail.address", profile.emailAddress);
  })();
  unsealed = null;
}

// A stored token that cannot be read (its key is missing or another one) is not connected, and says so in
// `reconnect` rather than looking like Gmail was never connected.
export function gmailStatus(): { connected: boolean; address: string | null; reconnect?: string } {
  const address = kvGet("gmail.address");
  try {
    return { connected: !!readToken("gmail.refresh"), address };
  } catch (error) {
    return { connected: false, address, reconnect: `Gmail needs reconnecting: ${error instanceof Error ? error.message : String(error)}` };
  }
}
// The address application forms and portal accounts use: the connected Gmail, or before it is
// connected the configured mailbox (codes sent there then wait for the candidate).
export const applicationMailbox = () => gmailStatus().address ?? config.mailbox?.trim() ?? "";

// The access token is only a cache: one that cannot be read (another key, damaged) is dropped, and the refresh
// token fetches a new one.
function cachedAccess() {
  try {
    return JSON.parse(readToken("gmail.access") ?? "null") as { token: string; exp: number } | null;
  } catch {
    const stored = kvGet("gmail.access");
    db.transaction(() => {
      if (stored !== null && kvGet("gmail.access") === stored) kvDelete("gmail.access");
    })();
    return null;
  }
}

// A new access token the key cannot seal just now is kept in this process's memory only (never stored in the
// clear), so a lasting key failure does not send every call back to Google. It serves only the refresh token it
// came from, beside the stored access value it could not replace, and only until a minute before it expires.
let unsealed: { refresh: string; stored: string | null; token: string; exp: number } | null = null;

async function accessToken() {
  const cached = cachedAccess();
  if (cached && cached.exp > Date.now()) return cached.token;
  const refresh = readToken("gmail.refresh");
  if (unsealed?.refresh === refresh && unsealed.stored === kvGet("gmail.access") && unsealed.exp > Date.now()) return unsealed.token;
  unsealed = null;
  if (!refresh) throw new Error("Gmail is not connected; connect it in the app's Settings tab");
  const t = await tokenRequest({ refresh_token: refresh, grant_type: "refresh_token" });
  // A reconnect may have stored another mailbox's tokens while this refresh was out: its answer belongs to
  // the old one, so it is neither stored nor used, and the token is read again. When the key cannot be read just
  // now, the new token is used without being stored, and kept in memory (unsealed).
  const current = db.transaction(() => {
    if (readToken("gmail.refresh") !== refresh) return false;
    const exp = Date.now() + (t.expires_in - 60) * 1000;
    const access = JSON.stringify({ token: t.access_token, exp });
    let sealed;
    try {
      sealed = encryptPassword(access, tokenKey());
    } catch {
      unsealed = { refresh, stored: kvGet("gmail.access"), token: t.access_token, exp };
      return true;
    }
    kvSet("gmail.access", sealed);
    return true;
  })();
  if (!current) return accessToken();
  return t.access_token;
}

async function call(path: string, init?: RequestInit, token?: string): Promise<unknown> {
  const res = await fetch(API + path, {
    ...init,
    headers: { authorization: `Bearer ${token ?? (await accessToken())}`, "content-type": "application/json" },
  });
  const body = (await res.json()) as { error?: { message?: string } };
  if (!res.ok) throw new GmailApiError(res.status, `Gmail API ${res.status}: ${body.error?.message ?? "unknown error"}`);
  return body;
}

export async function search(query: string, max = 10) {
  return (await searchPage(query, max)).messages;
}

// One page of a search, and the token for the next one (null on the last page): after a few days
// away the mailbox holds more than one page, and a reader that stops at the first misses the rest.
// An automatic answer (out of office, a bulk sender) by its headers: it can come back in the thread, or
// titled Re:, like a reply a person wrote.
const AUTO_HEADERS = ["Auto-Submitted", "X-Autoreply", "X-Autorespond", "Precedence"];
// Auto-Submitted is read by its first token ("no (human reply)" is no): "no" says a person wrote it, whatever
// Precedence says; any other value (auto-replied, auto-generated) is automatic.
const autoReply = (msg: Message) => {
  const submitted = (/^[^\s;(]*/.exec(header(msg, "auto-submitted").trim())?.[0] ?? "").toLowerCase();
  if (submitted) return submitted !== "no";
  return (
    !!header(msg, "x-autoreply") || !!header(msg, "x-autorespond") || ["bulk", "auto_reply", "junk"].includes(header(msg, "precedence").trim().toLowerCase())
  );
};

const META_HEADERS = ["From", "Subject", "Date", ...AUTO_HEADERS].map(h => `metadataHeaders=${h}`).join("&");
const summary = (msg: Message) => {
  const receivedMs = Number(msg.internalDate ?? 0) || 0;
  return {
    id: msg.id,
    thread: msg.threadId,
    from: header(msg, "from"),
    subject: header(msg, "subject"),
    date: header(msg, "date"),
    ...(receivedMs > 0 ? { receivedMs, receivedAt: new Date(receivedMs).toISOString() } : {}),
    unread: (msg.labelIds ?? []).includes("UNREAD"),
    autoReply: autoReply(msg),
    snippet: msg.snippet,
  };
};

export async function searchPage(query: string, max = 10, page?: string) {
  const params = new URLSearchParams({ q: query, maxResults: String(Math.min(max, 25)), ...(page ? { pageToken: page } : {}) });
  const list = (await call(`/messages?${params.toString()}`)) as MessageList;
  const messages = [];
  for (const m of list.messages ?? []) {
    const msg = (await call(`/messages/${m.id}?format=metadata&${META_HEADERS}`)) as Message;
    messages.push({ ...summary(msg), id: m.id });
  }
  return { messages, next: list.nextPageToken ?? null };
}

// What other people wrote in a thread, whatever address they wrote from: not the mailbox's own messages, nor
// the mail system's notices. None when the thread is gone.
export async function threadMail(id: string) {
  let thread: { messages?: Message[] };
  try {
    thread = (await call(`/threads/${encodeURIComponent(id)}?format=metadata&${META_HEADERS}`, { signal: AbortSignal.timeout(30_000) })) as typeof thread;
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) return [];
    throw error;
  }
  return (thread.messages ?? [])
    .filter(m => !(m.labelIds ?? []).some(l => l === "SENT" || l === "DRAFT") && !/\b(mailer-daemon|postmaster)@/i.test(header(m, "from")))
    .map(summary);
}

export async function read(id: string) {
  const msg = (await call(`/messages/${encodeURIComponent(id)}?format=full`)) as Message;
  const receivedMs = Number(msg.internalDate ?? 0) || 0;
  return {
    id: msg.id,
    thread: msg.threadId,
    from: header(msg, "from"),
    to: header(msg, "to"),
    subject: header(msg, "subject"),
    date: header(msg, "date"),
    ...(receivedMs > 0 ? { receivedMs, receivedAt: new Date(receivedMs).toISOString() } : {}),
    body: bodyText(msg.payload).slice(0, 20_000),
  };
}

export async function markRead(id: string) {
  await call(`/messages/${encodeURIComponent(id)}/modify`, { method: "POST", body: JSON.stringify({ removeLabelIds: ["UNREAD"] }) });
}

// Archived mail leaves the inbox read; it stays searchable under All Mail.
export async function archive(id: string) {
  await call(`/messages/${encodeURIComponent(id)}/modify`, { method: "POST", body: JSON.stringify({ removeLabelIds: ["INBOX", "UNREAD"] }) });
}

// Digest-only sending: recipient is resolved from the OAuth identity, never from worker input.
// `retry`: nothing went out, for a reason that is not the email's: no access token could be had, the check of
// whose mailbox it is failed, or Gmail is taking no more requests just now. It may be tried again later.
export class GmailSendError extends Error {
  constructor(
    message: string,
    readonly ambiguous: boolean,
    readonly retry = false,
  ) {
    super(message);
  }
}
// Getting an access token, or asking Gmail whose mailbox it opens, failed: thrown before the email is handed over.
class NotHandedOverError extends Error {}
const notHandedOver = (error: unknown) => {
  throw new NotHandedOverError(error instanceof Error ? error.message : String(error));
};
// Whether Gmail refused a send for the mailbox's sake (its token expired, or too many requests), not the
// email's. Gmail answers a rate limit with 429, or with 403 and a reason that names the limit.
async function refusedForNow(res: Response): Promise<boolean> {
  if (res.status === 401 || res.status === 429) return true;
  if (res.status !== 403) return false;
  const body = (await res.json().catch(() => null)) as { error?: { errors?: { reason?: string }[] } } | null;
  return (body?.error?.errors ?? []).some(e => (e.reason ?? "").endsWith("LimitExceeded"));
}

const mailboxAddress = (value: string) => {
  const address = value.trim().toLowerCase();
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(address)) throw new Error("Invalid Gmail mailbox identity");
  return address;
};

async function verifiedSelfIdentity(): Promise<{ recipient: string; token: string }> {
  const status = gmailStatus();
  if (!status.connected || !status.address) throw new Error("Gmail is not connected");
  const connected = mailboxAddress(status.address);
  const expected = config.mailbox ? mailboxAddress(config.mailbox) : connected;
  if (connected !== expected) throw new Error("Connected Gmail identity does not match the configured mailbox");
  // Keep this credential snapshot through all subsequent requests. OAuth callbacks can replace
  // the cache while profile verification is pending; rereading it would authorize another mailbox.
  const token = await accessToken().catch(notHandedOver);
  const profile = (await call("/profile", { signal: AbortSignal.timeout(30_000) }, token).catch(notHandedOver)) as { emailAddress?: unknown };
  if (typeof profile.emailAddress !== "string" || mailboxAddress(profile.emailAddress) !== expected)
    throw new Error("Authenticated Gmail identity does not match the digest mailbox");
  return { recipient: expected, token };
}

export function digestDeliveryReference(messageId: string): string {
  if (!/^<[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+>$/.test(messageId)) throw new Error("Invalid digest delivery identifier");
  return messageId.slice(1, -1);
}

export async function sendSelfMessage(message: { messageId: string; subject: string; text: string; expectedMailbox: string; date: string }): Promise<string> {
  let recipient: string;
  let token: string;
  let raw: string;
  try {
    const reference = digestDeliveryReference(message.messageId);
    if (!message.text.endsWith(`Auto-Apply delivery reference: ${reference}`)) throw new Error("Digest body is missing its persisted delivery reference");
    if (/[\r\n]/.test(message.subject)) throw new Error("Invalid digest subject");
    const date = new Date(message.date);
    if (!Number.isFinite(date.getTime())) throw new Error("Invalid digest message date");
    ({ recipient, token } = await verifiedSelfIdentity());
    if (recipient !== mailboxAddress(message.expectedMailbox)) throw new Error("Digest mailbox changed before delivery");
    raw = Buffer.from(
      [
        `From: ${recipient}`,
        `To: ${recipient}`,
        `Date: ${date.toUTCString()}`,
        `Message-ID: ${message.messageId}`,
        `X-Auto-Apply-Delivery-ID: ${reference}`,
        `Subject: =?UTF-8?B?${Buffer.from(message.subject, "utf8").toString("base64")}?=`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(message.text, "utf8")
          .toString("base64")
          .match(/.{1,76}/g)
          ?.join("\r\n") ?? "",
        "",
      ].join("\r\n"),
      "utf8",
    ).toString("base64url");
  } catch (error) {
    throw new GmailSendError(error instanceof Error ? error.message : "Gmail send preflight failed", false);
  }
  try {
    const res = await fetch(`${API}/messages/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(30_000),
    });
    // A definite rejection is safe to retry. A timeout/server error may follow acceptance.
    if (!res.ok) throw new GmailSendError(`Gmail send rejected (${res.status})`, res.status >= 500 || res.status === 408);
    const body = (await res.json()) as { id?: string };
    if (!body.id) throw new GmailSendError("Gmail send returned no message identifier", true);
    return body.id;
  } catch (error) {
    if (error instanceof GmailSendError) throw error;
    throw new GmailSendError("Gmail send outcome is unknown; reconcile against Sent before any retry", true);
  }
}

// Early outreach (outreach.autoSend): one plain-text email from the configured mailbox to one person. A
// follow-up passes the first email's thread and Message-ID, so it lands as a reply. `delivery`, a token the
// app saved before the send, goes in the email's headers so findSentOutreach can tell this email from any
// other to the same person. Returns Gmail's ids and the Message-ID Gmail stored; GmailSendError.ambiguous
// when the outcome is unknown.
export async function sendOutreach(m: {
  to: string;
  subject: string;
  text: string;
  thread?: { threadId: string; messageId: string };
  delivery?: string;
}): Promise<{ id: string; threadId: string; messageId: string }> {
  let from: string;
  let token: string;
  let raw: string;
  try {
    const to = mailboxAddress(m.to);
    if (/[\r\n]/.test(m.subject)) throw new Error("Invalid outreach subject");
    if (m.delivery !== undefined && !/^[a-zA-Z0-9._-]+$/.test(m.delivery)) throw new Error("Invalid outreach delivery identifier");
    ({ recipient: from, token } = await verifiedSelfIdentity());
    const reply = m.thread && /^<[^<>\s]+>$/.test(m.thread.messageId) ? m.thread.messageId : null;
    raw = Buffer.from(
      [
        `From: ${from}`,
        `To: ${to}`,
        `Date: ${new Date().toUTCString()}`,
        ...(m.delivery ? [`Message-ID: <${m.delivery}@${from.split("@")[1] ?? "localhost"}>`, `X-Auto-Apply-Delivery-ID: ${m.delivery}`] : []),
        ...(reply ? [`In-Reply-To: ${reply}`, `References: ${reply}`] : []),
        `Subject: =?UTF-8?B?${Buffer.from(m.subject, "utf8").toString("base64")}?=`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(m.text, "utf8")
          .toString("base64")
          .match(/.{1,76}/g)
          ?.join("\r\n") ?? "",
        "",
      ].join("\r\n"),
      "utf8",
    ).toString("base64url");
  } catch (error) {
    throw new GmailSendError(error instanceof Error ? error.message : "Gmail send preflight failed", false, error instanceof NotHandedOverError);
  }
  let sent: { id: string; threadId: string };
  try {
    const res = await fetch(`${API}/messages/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ raw, ...(m.thread ? { threadId: m.thread.threadId } : {}) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new GmailSendError(`Gmail send rejected (${res.status})`, res.status >= 500 || res.status === 408, await refusedForNow(res));
    const body = (await res.json()) as { id?: string; threadId?: string };
    if (!body.id || !body.threadId) throw new GmailSendError("Gmail send returned no message identifier", true);
    sent = { id: body.id, threadId: body.threadId };
  } catch (error) {
    if (error instanceof GmailSendError) throw error;
    throw new GmailSendError("Gmail send outcome is unknown; check Sent before any retry", true);
  }
  // The Message-ID Gmail gave the email, for the follow-up's In-Reply-To. Best effort: the send stands.
  let messageId = "";
  try {
    const msg = (await call(
      `/messages/${encodeURIComponent(sent.id)}?format=metadata&metadataHeaders=Message-ID`,
      { signal: AbortSignal.timeout(30_000) },
      token,
    )) as Message;
    messageId = header(msg, "Message-ID").trim();
  } catch {
    // threaded by threadId alone
  }
  return { ...sent, messageId };
}

// The outreach email sendOutreach sent with this delivery token, when the Sent folder holds it. Only the
// exact token header counts, never another email to the same address with the same subject.
export async function findSentOutreach(delivery: string, to: string, since: Date): Promise<{ threadId: string; messageId: string; at?: string } | null> {
  const q = `in:sent to:${mailboxAddress(to)} after:${Math.floor(since.getTime() / 1000) - 60}`;
  const list = (await call(`/messages?${new URLSearchParams({ q, maxResults: "100" }).toString()}`, { signal: AbortSignal.timeout(30_000) })) as MessageList;
  for (const item of list.messages ?? []) {
    const msg = (await call(`/messages/${encodeURIComponent(item.id)}?format=metadata&metadataHeaders=X-Auto-Apply-Delivery-ID&metadataHeaders=Message-ID`, {
      signal: AbortSignal.timeout(30_000),
    })) as Message;
    if ((msg.labelIds ?? []).includes("SENT") && header(msg, "X-Auto-Apply-Delivery-ID").trim() === delivery) {
      // When Gmail took it, so mail from before then is not taken for its reply.
      const sentMs = Number(msg.internalDate ?? 0) || 0;
      return { threadId: msg.threadId, messageId: header(msg, "Message-ID").trim(), ...(sentMs > 0 ? { at: new Date(sentMs).toISOString() } : {}) };
    }
  }
  return null;
}

export async function findSentSelfMessage(messageId: string, expectedMailbox: string): Promise<{ id: string; sentAt: string } | null> {
  const reference = digestDeliveryReference(messageId);
  const { recipient, token } = await verifiedSelfIdentity();
  if (recipient !== mailboxAddress(expectedMailbox)) throw new Error("Digest mailbox changed before reconciliation");
  // Gmail may replace RFC Message-ID. Search the persisted body reference, then require the
  // exact custom identity header; search indexing alone is never delivery proof.
  const q = `in:sent "${reference}"`;
  const list = (await call(
    `/messages?${new URLSearchParams({ q, maxResults: "100" }).toString()}`,
    { signal: AbortSignal.timeout(30_000) },
    token,
  )) as MessageList;
  for (const item of list.messages ?? []) {
    const msg = (await call(
      `/messages/${encodeURIComponent(item.id)}?format=metadata&metadataHeaders=X-Auto-Apply-Delivery-ID&metadataHeaders=From&metadataHeaders=To`,
      { signal: AbortSignal.timeout(30_000) },
      token,
    )) as Message;
    if (
      (msg.labelIds ?? []).includes("SENT") &&
      header(msg, "X-Auto-Apply-Delivery-ID").trim() === reference &&
      [header(msg, "From"), header(msg, "To")].every(value => (/<([^<>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase() === recipient)
    ) {
      const date = new Date(Number(msg.internalDate));
      if (!Number.isFinite(date.getTime())) throw new Error("Sent digest has no valid delivery timestamp");
      return { id: msg.id, sentAt: date.toISOString() };
    }
  }
  return null;
}
