import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { db } from "./db";
import { decryptPassword, encryptPassword } from "./account-crypto";
import { connectDatabase, migrate, RESEARCH_ACCOUNTS_MIGRATIONS } from "./schema";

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
};

const QUERY_TENANT_HOSTS: [RegExp, string][] = [
  [/^career\d*\.(successfactors|sapsf)\.(com|eu|cn)$/, "company"],
  [/^sjobs\.brassring\.com$/, "partnerid"],
  [/^www\d*\.jobdiva\.com$/, "a"],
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

// `store` is the job accounts table by default; scripts/account-mcp.ts passes its own database. Passwords go
// in and come out in the clear here; the tables hold them encrypted (account-crypto.ts).
export function saveResetPassword(domain: string, mailbox: string, password: string, store: Database = db): string {
  const existing = store.query<{ email: string }, [string]>("SELECT email FROM accounts WHERE domain = ?").get(domain);
  const email = existing?.email ?? mailbox.trim();
  if (!email) return JSON.stringify({ saved: false, error: "no_mailbox", message: "No application mailbox configured; cannot save the login." });
  store
    .query("INSERT INTO accounts (domain, email, password) VALUES (?, ?, ?) ON CONFLICT(domain) DO UPDATE SET password = excluded.password")
    .run(domain, email, encryptPassword(password));
  return JSON.stringify({ saved: true, domain, email });
}

// A password handed out by reset_password is kept in `password_resets` until password_reset_done: the site
// may already have taken it when the process restarts, and then it is the only way back into the account.
export function startPasswordReset(domain: string, password: string, store: Database = db) {
  store
    .query(
      "INSERT INTO password_resets (domain, password) VALUES (?, ?) ON CONFLICT(domain) DO UPDATE SET password = excluded.password, started_at = datetime('now')",
    )
    .run(domain, encryptPassword(password));
}

function pendingReset(domain: string, store: Database) {
  const row = store.query<{ password: string; started_at: string }, [string]>("SELECT password, started_at FROM password_resets WHERE domain = ?").get(domain);
  return row && { password: decryptPassword(row.password, domain), started_at: row.started_at };
}

// Makes the pending reset password the site's login; null when no reset was started for the domain.
export function finishPasswordReset(domain: string, mailbox: string, store: Database = db): string | null {
  return store
    .transaction(() => {
      const pending = pendingReset(domain, store);
      if (!pending) return null;
      const result = saveResetPassword(domain, mailbox, pending.password, store);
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
    pending_since: pending.started_at,
    pending_note:
      "A new password (from reset_password, or from a registration with new length limits) was handed out but never confirmed with password_reset_done. It may have taken effect: if the stored password is refused, sign in with pending_password, and once that works call password_reset_done.",
  });
};

export function resolveAccount(domain: string, mailbox: string, allowCreate: boolean, rule: PasswordRule = {}, store: Database = db): string {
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
  const existingRow = stored && { email: stored.email, password: decryptPassword(stored.password, key) };

  // The stored login is never overwritten here: the rule may come from another form, or the sign-up may fail.
  // The password to register with waits in password_resets, like a reset's, until password_reset_done.
  // A pending one that fits is handed out again, so an interrupted sign-up finishes with the same password.
  if (existingRow && allowCreate && breaksRule(existingRow.password, rule)) {
    const pending = pendingReset(key, store);
    const password = pending && !breaksRule(pending.password, rule) ? pending.password : newPassword(rule);
    if (password !== pending?.password) startPasswordReset(key, password, store);
    return JSON.stringify({
      email: existingRow.email,
      password,
      existing: false,
      saved: false,
      replaced:
        "The stored password breaks the length rule you gave, so it could not have been registered here. Register with this one. The stored login stays as it is until the site confirms the new account (it says so, or signing in with this password works): then call password_reset_done. If the sign-up fails, do not call it.",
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

  const password = newPassword(rule);
  store.query("INSERT INTO accounts (domain, email, password) VALUES (?, ?, ?)").run(key, cleanMailbox, encryptPassword(password));
  return JSON.stringify({ email: cleanMailbox, password, existing: false });
}

// Chris's research logins (Instagram, Reddit, X; scripts/account-mcp.ts) live in a database of their own,
// never in the job accounts table. Same shape, so the functions above work on either. Its tables and their
// encryption come from schema.ts RESEARCH_ACCOUNTS_MIGRATIONS, with a .bak copy before an upgrade.
export function researchAccountStore(path: string): Database {
  const store = connectDatabase(path, "create");
  try {
    migrate(store, RESEARCH_ACCOUNTS_MIGRATIONS);
  } catch (error) {
    store.close();
    throw error;
  }
  return store;
}
