import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { accountsKey, decryptPassword, ENCRYPTED_PREFIX, encryptPassword, isEncrypted, secretKeyPath } from "./account-crypto";
import { connectDatabase, migrate, plainBackupWarning, plainPasswordBackup, RESEARCH_ACCOUNTS_MIGRATIONS } from "./schema";

const PATH_TENANT_HOSTS: Record<string, true> = {
  "boards.greenhouse.io": true,
  "job-boards.greenhouse.io": true,
  "jobs.lever.co": true,
  "jobs.smartrecruiters.com": true,
  "apply.workable.com": true,
  "jobs.ashbyhq.com": true,
  "jobs.jobvite.com": true,
  "recruiting.ultipro.com": true,
  "recruiting2.ultipro.com": true,
  "www.jobapscloud.com": true,
  "myjobs.adp.com": true,
};

const QUERY_TENANT_HOSTS: [RegExp, string][] = [
  [/^career\d*\.(successfactors|sapsf)\.(com|eu|cn)$/, "company"],
  [/^sjobs\.brassring\.com$/, "partnerid"],
  [/^www\d*\.jobdiva\.com$/, "a"],
  [/^workforcenow(\.cloud)?\.adp\.com$/, "cid"],
  [/^recruiting\.adp\.com$/, "c"],
];

export function normalizeTenantDomain(urlOrDomain: string): string {
  if (typeof urlOrDomain !== "string") {
    throw new Error("Domain must be a non-empty string");
  }
  let s = urlOrDomain.trim();
  if (!s) {
    throw new Error("Domain must be a non-empty string");
  }

  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    s = "https://" + s;
  }

  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new Error("Invalid domain or URL format");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS protocols are supported");
  }

  if (url.username || url.password) {
    throw new Error("URLs with user credentials are not allowed");
  }

  const hostname = url.hostname.toLowerCase();
  if (!hostname || (!hostname.includes(".") && hostname !== "localhost")) {
    throw new Error("Invalid hostname");
  }

  const portSuffix = url.port && url.port !== "80" && url.port !== "443" ? `:${url.port}` : "";

  if (PATH_TENANT_HOSTS[hostname]) {
    const segments = url.pathname.split("/").filter(Boolean);
    if (!segments.length) {
      throw new Error("Multi-tenant domain requires tenant slug in path");
    }
    const tenantSlug = decodeURIComponent(segments[0] ?? "").toLowerCase();
    return `${hostname}${portSuffix}/${tenantSlug}`;
  }

  for (const [host, param] of QUERY_TENANT_HOSTS) {
    if (!host.test(hostname)) continue;
    const tenant = [...url.searchParams]
      .find(([key]) => key.toLowerCase() === param)?.[1]
      ?.trim()
      .toLowerCase();
    if (!tenant) throw new Error(`Multi-tenant domain requires its ${param}= query parameter`);
    return `${hostname}${portSuffix}?${param}=${tenant}`;
  }

  if (hostname.endsWith(".myworkdaysite.com")) {
    const segments = url.pathname.split("/").filter(Boolean);
    const at = segments.findIndex(s => s.toLowerCase() === "recruiting");
    const tenant = at < 0 ? undefined : segments[at + 1];
    if (!tenant) throw new Error("Workday domain requires employer tenant in path");
    return `${hostname}${portSuffix}/${decodeURIComponent(tenant).toLowerCase()}`;
  }

  if (hostname.endsWith(".myworkdayjobs.com") || hostname === "myworkdayjobs.com") {
    const parts = hostname.split(".");
    if (parts.length < 4) {
      throw new Error("Workday domain requires employer tenant subdomain");
    }
    return `${hostname}${portSuffix}`;
  }

  return `${hostname}${portSuffix}`;
}

// The query parameter that names the employer on a host whose tenant is given there (SuccessFactors'
// company=), as "?param=value"; "" for any other URL.
export function tenantQuery(url: URL): string {
  const param = QUERY_TENANT_HOSTS.find(([host]) => host.test(url.hostname.toLowerCase()))?.[1];
  const entry = [...url.searchParams].find(([key, value]) => key.toLowerCase() === param && value.trim());
  return entry ? `?${new URLSearchParams([entry]).toString()}` : "";
}

export interface PasswordRule {
  min?: number;
  max?: number;
}

const DEFAULT_LENGTH = 16;
const SUFFIX = "aA1!";

function passwordLength(rule: PasswordRule): number {
  const min = Math.max(SUFFIX.length + 4, Math.floor(rule.min ?? 0));
  const max = Math.max(min, Math.floor(rule.max ?? 64));
  return Math.min(Math.max(DEFAULT_LENGTH, min), max);
}

export function newPassword(rule: PasswordRule = {}): string {
  const length = passwordLength(rule) - SUFFIX.length;
  return randomBytes(length).toString("base64url").replace(/[-_]/g, "x").slice(0, length) + SUFFIX;
}

const breaksRule = (password: string, rule: PasswordRule) =>
  (rule.min !== undefined && password.length < rule.min) || (rule.max !== undefined && password.length > rule.max);

// `store` is the job database (src/db.ts) or the research one (researchAccountStore); this module never
// opens either itself to work on (only read-only, below, to see whether a new key may be made), so the
// research tools load without the job database. Passwords go in and come out
// in the clear here; the tables hold them encrypted (account-crypto.ts).

// A new key may be made only while no account database holds an encrypted value: one that does needs its own
// key, and a key made in its place could not read those values and would end up replacing them. The job and
// research databases share the key file, so the other one in the same folder counts too; one that cannot be
// read counts as holding ciphertext. (A legacy data/accounts.key is moved into place, never replaced.)
const ACCOUNT_DATABASES = ["app.db", "research-accounts.db"];
const CIPHERTEXT_QUERIES = {
  accounts: "SELECT 1 FROM accounts WHERE password LIKE ? LIMIT 1",
  password_resets: "SELECT 1 FROM password_resets WHERE password LIKE ? LIMIT 1",
} as const;
const holdsCiphertext = (db: Database) =>
  db
    .query<{ name: keyof typeof CIPHERTEXT_QUERIES }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('accounts', 'password_resets')")
    .all()
    .some(({ name }) => db.query(CIPHERTEXT_QUERIES[name]).get(`${ENCRYPTED_PREFIX}%`) !== null);

function otherDatabaseWithCiphertext(store: Database): string | undefined {
  if (!store.filename || store.filename === ":memory:") return undefined;
  const own = resolve(store.filename);
  for (const name of ACCOUNT_DATABASES) {
    const path = join(dirname(own), name);
    if (name === basename(own).toLowerCase() || !existsSync(path)) continue;
    try {
      const other = connectDatabase(path, "readonly");
      try {
        if (holdsCiphertext(other)) return path;
      } finally {
        other.close();
      }
    } catch {
      return path;
    }
  }
  return undefined;
}

const keyFor = (store: Database) =>
  accountsKey({
    create: () => {
      if (holdsCiphertext(store)) return false;
      const other = otherDatabaseWithCiphertext(store);
      if (other)
        throw new Error(
          `The account password key is missing: ${secretKeyPath()} does not exist and AUTO_APPLY_SECRET_KEY is not set, but ${other} holds encrypted passwords (or could not be checked). No new key is made, since it could not read them: restore secret-key.dpapi or set AUTO_APPLY_SECRET_KEY to the original key (docs/operations.md).`,
        );
      return true;
    },
  });
const reveal = (stored: string, domain: string, store: Database) => (isEncrypted(stored) ? decryptPassword(stored, domain, keyFor(store)) : stored);

// Names one handed-out password, so password_reset_done saves the one its own round was given and never a
// later round's. Derived, not stored: the same password handed out again (an interrupted sign-up) keeps it.
export const candidateOf = (domain: string, password: string) => createHash("sha256").update(`${domain}\n${password}`).digest("hex").slice(0, 16);

// The email a login for `domain` is saved under: the stored one, or for a first registration the mailbox.
const loginEmail = (domain: string, mailbox: string, store: Database) =>
  store.query<{ email: string }, [string]>("SELECT email FROM accounts WHERE domain = ?").get(domain)?.email ?? mailbox.trim();

function saveLogin(domain: string, mailbox: string, password: string, store: Database): string {
  const existing = store.query<{ email: string; password: string }, [string]>("SELECT email, password FROM accounts WHERE domain = ?").get(domain);
  const email = existing?.email ?? mailbox.trim();
  if (!email) return JSON.stringify({ saved: false, error: "no_mailbox", message: "No application mailbox configured; cannot save the login." });
  if (existing) reveal(existing.password, domain, store); // never replace a value the current key cannot read
  store
    .query("INSERT INTO accounts (domain, email, password) VALUES (?, ?, ?) ON CONFLICT(domain) DO UPDATE SET password = excluded.password")
    .run(domain, email, encryptPassword(password, keyFor(store)));
  return JSON.stringify({ saved: true, domain, email });
}

// A password handed out by reset_password or a registration is kept in `password_resets` until
// password_reset_done: the site may already have taken it when the process restarts, and then it is the only
// way back into the account. The row keeps the email it was handed out for, so a sign-up made with one
// mailbox is never saved under another. Returns the candidate the round confirms with.
export function startPasswordReset(domain: string, password: string, mailbox: string, store: Database): string {
  const old = store.query<{ password: string }, [string]>("SELECT password FROM password_resets WHERE domain = ?").get(domain);
  if (old) reveal(old.password, domain, store); // never replace a value the current key cannot read
  store
    .query(
      "INSERT INTO password_resets (domain, password, email) VALUES (?, ?, ?) ON CONFLICT(domain) DO UPDATE SET password = excluded.password, email = excluded.email, started_at = datetime('now')",
    )
    .run(domain, encryptPassword(password, keyFor(store)), loginEmail(domain, mailbox, store));
  return candidateOf(domain, password);
}

function pendingReset(domain: string, store: Database) {
  const row = store
    .query<{ password: string; email: string | null; started_at: string }, [string]>("SELECT password, email, started_at FROM password_resets WHERE domain = ?")
    .get(domain);
  if (!row) return undefined;
  const password = reveal(row.password, domain, store);
  return { password, email: row.email, candidate: candidateOf(domain, password), started_at: row.started_at };
}

// The email a pending password was handed out for, when the login would now be saved under another (the
// mailbox changed before the site confirmed it); null for a row kept before emails were, or one handed out
// with no mailbox.
const movedEmail = (pending: { email: string | null }, domain: string, mailbox: string, store: Database) => {
  const now = loginEmail(domain, mailbox, store);
  return pending.email && now && pending.email.toLowerCase() !== now.toLowerCase() ? pending.email : null;
};

// Makes the pending password the site's login, when it is the candidate the caller's round was given;
// null when nothing is pending for the domain.
export function finishPasswordReset(domain: string, candidate: string, mailbox: string, store: Database): string | null {
  return store
    .transaction(() => {
      const pending = pendingReset(domain, store);
      if (!pending) return null;
      if (pending.candidate !== candidate)
        return JSON.stringify({
          saved: false,
          error: "candidate_mismatch",
          message:
            "This candidate is no longer the pending password: a later reset_password or registration replaced it. Nothing was saved. If the site took this round's password, sign in with it and run reset_password again so the stored login matches the site; get_account shows the current pending_password and pending_candidate.",
        });
      const moved = movedEmail(pending, domain, mailbox, store);
      if (moved)
        return JSON.stringify({
          saved: false,
          error: "email_mismatch",
          message: `This password was handed out for ${moved}, but the login would now be saved under ${loginEmail(domain, mailbox, store)}: the mailbox changed before the site confirmed it. Nothing was saved. A sign-up or reset made with ${moved} is not that address's login; register or reset again with the current mailbox.`,
        });
      const result = saveLogin(domain, mailbox, pending.password, store);
      if ((JSON.parse(result) as { saved: boolean }).saved) store.query("DELETE FROM password_resets WHERE domain = ?").run(domain);
      return result;
    })
    .immediate();
}

const withPending = (domain: string, store: Database, result: Record<string, unknown>) => {
  const pending = pendingReset(domain, store);
  if (!pending) return JSON.stringify(result);
  return JSON.stringify({
    ...result,
    pending_password: pending.password,
    pending_candidate: pending.candidate,
    pending_since: pending.started_at,
    pending_note:
      "A new password (from reset_password, or from a registration) was handed out but never confirmed with password_reset_done. It may have taken effect: if the stored password is refused, or there is none, sign in with pending_password, and once that works call password_reset_done with pending_candidate.",
  });
};

// A password to register with: a pending one that fits the rule is handed out again, so an interrupted
// sign-up finishes with the same password; otherwise (it breaks the rule, or was for another email) a new one
// replaces it.
function registration(domain: string, mailbox: string, rule: PasswordRule, store: Database) {
  const pending = pendingReset(domain, store);
  if (pending && !breaksRule(pending.password, rule) && !movedEmail(pending, domain, mailbox, store))
    return { password: pending.password, candidate: pending.candidate };
  const password = newPassword(rule);
  return { password, candidate: startPasswordReset(domain, password, mailbox, store) };
}

export function resolveAccount(domain: string, mailbox: string, allowCreate: boolean, rule: PasswordRule, store: Database): string {
  let key: string;
  try {
    key = normalizeTenantDomain(domain);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Invalid domain or URL";
    return JSON.stringify({
      existing: false,
      error: "invalid_domain",
      message,
    });
  }

  const stored = store.query<{ email: string; password: string }, [string]>("SELECT email, password FROM accounts WHERE domain = ?").get(key);
  const existingRow = stored && { email: stored.email, password: reveal(stored.password, key, store) };

  // The stored login is never overwritten here: the rule may come from another form, or the sign-up may fail.
  // The password to register with waits in password_resets, like a reset's, until password_reset_done.
  if (existingRow && allowCreate && breaksRule(existingRow.password, rule)) {
    return JSON.stringify({
      email: existingRow.email,
      ...registration(key, mailbox, rule, store),
      existing: false,
      saved: false,
      replaced:
        "The stored password breaks the length rule you gave, so it could not have been registered here. Register with this one. The stored login stays as it is until the site confirms the new account (it says so, or signing in with this password works): then call password_reset_done with this candidate. If the sign-up fails, do not call it.",
    });
  }

  if (existingRow) {
    return withPending(key, store, {
      email: existingRow.email,
      password: existingRow.password,
      existing: true,
    });
  }

  if (!allowCreate) {
    return withPending(key, store, {
      existing: false,
      error: "no_account_found",
      message: "No stored credentials for this tenant. Check the existing login or registration state; this does not prove no account exists.",
    });
  }

  const cleanMailbox = typeof mailbox === "string" ? mailbox.trim() : "";
  if (!cleanMailbox) {
    return JSON.stringify({
      existing: false,
      error: "no_mailbox",
      message: "No application mailbox configured; cannot create account.",
    });
  }

  // A first registration is not the login either until the site confirms it: a refused sign-up must not
  // leave credentials that look like an account.
  return JSON.stringify({
    email: cleanMailbox,
    ...registration(key, mailbox, rule, store),
    existing: false,
    saved: false,
    note: "Register with these. They become the stored login once the site confirms the new account (it says so, or signing in with them works): then call password_reset_done with this candidate. If the sign-up fails, do not call it.",
  });
}

// Chris's research logins (Instagram, Reddit, X; scripts/account-mcp.ts) live in a database of their own,
// never in the job accounts table. Same shape, so the functions above work on either. Its tables and their
// encryption come from schema.ts RESEARCH_ACCOUNTS_MIGRATIONS, with a .bak copy before an upgrade.
export function researchAccountStore(path: string): Database {
  const store = connectDatabase(path, "create");
  try {
    const plainBackup = plainPasswordBackup(path, migrate(store, RESEARCH_ACCOUNTS_MIGRATIONS));
    if (plainBackup) console.error(plainBackupWarning(plainBackup)); // stderr: stdout may be an MCP channel
  } catch (error) {
    store.close();
    throw error;
  }
  return store;
}
