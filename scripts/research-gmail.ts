// Read-only Gmail access for the RESEARCH mailbox (not the application mailbox): its own OAuth
// token in data/research-gmail-token.json, the same Google OAuth client (profile/gmail-client.json),
// scope gmail.readonly. Nothing here touches src/gmail.ts's token or the app database. The refresh and access
// tokens in the file are encrypted with the account password key (src/account-crypto.ts); a file saved in the
// clear by an earlier version is encrypted in place when it is read.
// The address comes from RESEARCH_ACCOUNT_EMAIL (set it where the MCP server is configured, or in the shell
// that runs research-gmail-auth.ts); there is no default, so no real address lives in the repository.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountsKey, decryptPassword, encryptPassword, isEncrypted } from "../src/account-crypto";
import { bodyText, header } from "../src/gmail-message";
import { DATA, PROFILE } from "../src/config";
import { mayMakeKeyBeside } from "../src/schema";

export function researchMailbox(): string {
  const address = process.env["RESEARCH_ACCOUNT_EMAIL"]?.trim();
  if (!address) throw new Error("RESEARCH_ACCOUNT_EMAIL is not set: set it to the research mailbox's address (it has no default).");
  return address;
}
export const REDIRECT = "http://localhost:8787/oauth/callback"; // the only redirect the client allows
export const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const TOKEN_FILE = join(DATA, "research-gmail-token.json");
const API = "https://gmail.googleapis.com/gmail/v1/users/me";

interface Token {
  refresh: string;
  access?: string;
  exp?: number;
  address?: string;
}
interface Tokens {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

function client() {
  const raw = JSON.parse(readFileSync(join(PROFILE, "gmail-client.json"), "utf8")) as Record<string, Record<string, string>>;
  const c = raw["installed"] ?? raw["web"] ?? (raw as unknown as Record<string, string>);
  return { id: c["client_id"] ?? "", secret: c["client_secret"] ?? "" };
}
// A new key only while no database or token file beside this one holds a value saved with another (schema.ts).
const tokenKey = () => accountsKey({ create: () => mayMakeKeyBeside(TOKEN_FILE) });
function open(value: string) {
  if (!isEncrypted(value)) return value;
  try {
    return decryptPassword(value, "the research Gmail token", tokenKey());
  } catch (error) {
    throw new Error(
      `The research Gmail token cannot be read: ${error instanceof Error ? error.message : String(error)} Restore the key, or run \`bun scripts/research-gmail-auth.ts\` again to reconnect.`,
      { cause: error },
    );
  }
}
// Written to a file of its own beside the old one, then renamed over it: a write that stops halfway (a full
// disk, the process ending) leaves the old file whole. With `expected` (the file's text, or null for no file),
// the draft replaces the file only while it still holds that text, so a token another process saved meanwhile
// (a reconnect) stays; the answer says whether it was replaced. `write` is replaceable for the tests.
export function replaceFile(
  path: string,
  text: string,
  write = (draft: string, body: string) => {
    writeFileSync(draft, body, { mode: 0o600, flag: "wx" });
  },
  expected?: string | null,
) {
  const draft = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    write(draft, text);
    if (expected !== undefined && (existsSync(path) ? readFileSync(path, "utf8") : null) !== expected) return false;
    renameSync(draft, path);
    return true;
  } finally {
    rmSync(draft, { force: true });
  }
}
const writeToken = (t: Token, expected?: string | null) => {
  const key = tokenKey();
  const sealed = { ...t, refresh: encryptPassword(t.refresh, key), ...(t.access ? { access: encryptPassword(t.access, key) } : {}) };
  const text = JSON.stringify(sealed);
  return replaceFile(TOKEN_FILE, text, undefined, expected) ? text : null;
};
const fileText = () => (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8") : null);
// A plain file from an earlier version is encrypted in place, unless another process changed it since it was
// read (a reconnect) or the key cannot be read just now: the plain token is used, and encrypted on a later read.
// An access token the key cannot open is only a cache: it is dropped, and the refresh token gets a new one.
function readTokenFile(): { token: Token; text: string } | null {
  const text = fileText();
  if (text === null) return null;
  const stored = JSON.parse(text) as Token;
  let access: string | undefined;
  try {
    access = stored.access ? open(stored.access) : undefined;
  } catch {
    // fetched again with the refresh token
  }
  const { access: _sealed, ...rest } = stored;
  const token: Token = { ...rest, refresh: open(stored.refresh), ...(access === undefined ? {} : { access }) };
  if (!isEncrypted(stored.refresh) || (stored.access && !isEncrypted(stored.access)))
    try {
      return { token, text: writeToken(token, text) ?? text };
    } catch {
      // left in the clear for now
    }
  return { token, text };
}

// After 30 seconds without an answer from Google the request fails as any refresh that failed, and nothing is saved.
async function tokenRequest(params: Record<string, string>) {
  const c = client();
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json()) as Tokens;
  if (!res.ok) throw new Error(`Google token error: ${body.error_description ?? body.error}`);
  return body;
}

export const authUrl = (state: string) =>
  `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    state,
    client_id: client().id,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    login_hint: researchMailbox(),
  }).toString()}`;

// Exchange the code, check it belongs to the research mailbox, and store the token.
export async function storeCode(code: string) {
  const t = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: REDIRECT });
  if (!t.refresh_token) throw new Error("Google gave no refresh token; run the script again.");
  const profile = (await (await fetch(`${API}/profile`, { headers: { authorization: `Bearer ${t.access_token}` } })).json()) as {
    emailAddress?: string;
  };
  const mailbox = researchMailbox();
  if (profile.emailAddress?.toLowerCase() !== mailbox.toLowerCase())
    throw new Error(`Signed in as ${profile.emailAddress ?? "?"}, not ${mailbox}. Nothing was stored.`);
  writeToken({ refresh: t.refresh_token, access: t.access_token, exp: Date.now() + (t.expires_in - 60) * 1000, address: profile.emailAddress });
  unsaved = null;
  return profile.emailAddress;
}

// The token must belong to the mailbox RESEARCH_ACCOUNT_EMAIL names now: after the address changes, the old
// token would read the old mailbox while the account tools use the new address.
// A new access token the key cannot save just now is kept in this process's memory only, so a lasting key failure
// does not refresh for every message read. It serves only the token file text it came from (a reconnect or a
// removed file ends it), and only until a minute before it expires.
let unsaved: { text: string; token: string; exp: number } | null = null;
async function accessToken() {
  const mailbox = researchMailbox();
  const file = readTokenFile();
  if (!file) throw new Error("The research mailbox is not connected: Chris must run `bun scripts/research-gmail-auth.ts` once.");
  const t = file.token;
  if (t.address?.toLowerCase() !== mailbox.toLowerCase())
    throw new Error(
      `The saved research Gmail token belongs to ${t.address ?? "an unknown address"}, not ${mailbox} (RESEARCH_ACCOUNT_EMAIL). Run \`bun scripts/research-gmail-auth.ts\` again to connect ${mailbox}.`,
    );
  if (t.access && t.exp && t.exp > Date.now()) return t.access;
  if (unsaved?.text === file.text && unsaved.exp > Date.now()) return unsaved.token;
  unsaved = null;
  const n = await tokenRequest({ refresh_token: t.refresh, grant_type: "refresh_token" });
  // Another process may have reconnected while the refresh was out: its token stays, and is read again.
  // When the key cannot be read just now, the new access token is used without being saved, and kept in memory.
  const now = readTokenFile();
  if (now?.token.refresh !== t.refresh) return accessToken();
  const exp = Date.now() + (n.expires_in - 60) * 1000;
  let saved: string | null;
  try {
    saved = writeToken({ ...now.token, access: n.access_token, exp }, now.text);
  } catch {
    unsaved = { text: now.text, token: n.access_token, exp };
    return n.access_token;
  }
  if (saved === null) return accessToken();
  return n.access_token;
}

async function call(path: string) {
  const res = await fetch(API + path, { headers: { authorization: `Bearer ${await accessToken()}` } });
  const body = (await res.json()) as { error?: { message?: string } };
  if (!res.ok) throw new Error(`Gmail API ${res.status}: ${body.error?.message ?? "unknown error"}`);
  return body;
}

interface Msg {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  payload?: NonNullable<Parameters<typeof bodyText>[0]>;
}

export async function searchPage(query: string, max = 10, page?: string) {
  const params = new URLSearchParams({ q: query, maxResults: String(Math.min(max, 25)), ...(page ? { pageToken: page } : {}) });
  const list = (await call(`/messages?${params.toString()}`)) as { messages?: { id: string }[]; nextPageToken?: string };
  const messages = [];
  for (const m of list.messages ?? []) {
    const msg = (await call(`/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`)) as Msg;
    messages.push({
      id: m.id,
      thread: msg.threadId,
      from: header(msg, "from"),
      subject: header(msg, "subject"),
      date: header(msg, "date"),
      unread: (msg.labelIds ?? []).includes("UNREAD"),
      snippet: msg.snippet,
    });
  }
  return { messages, next: list.nextPageToken ?? null };
}

export async function read(id: string) {
  const msg = (await call(`/messages/${encodeURIComponent(id)}?format=full`)) as Msg;
  return {
    id: msg.id,
    thread: msg.threadId,
    from: header(msg, "from"),
    to: header(msg, "to"),
    subject: header(msg, "subject"),
    date: header(msg, "date"),
    body: bodyText(msg.payload).slice(0, 20_000),
  };
}
