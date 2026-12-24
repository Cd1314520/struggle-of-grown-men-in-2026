import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { accountsKey, decryptPassword, encryptPassword, isEncrypted } from "./account-crypto";
import { platformOf } from "./ats-score";
import { connectDatabase, mayMakeKey, migrate, plainBackupWarning, plainPasswordBackup, RESEARCH_ACCOUNTS_MIGRATIONS } from "./schema";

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
    // A key this function made ("host/tenant") names the tenant alone, so it normalizes to itself.
    const tenant = at < 0 ? (segments.length === 1 ? segments[0] : undefined) : segments[at + 1];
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

// Chris's own site logins (scripts/account-mcp.ts, scripts/show-account.ts) are keyed by site: one account
// per site, plus any labelled ones (accountKey). Instagram, Reddit, X and Facebook keep one key for all their subdomains (twitter.com = x.com);
// any other site is its normalizeTenantDomain host without a leading www. Job application portals are
// refused: their logins are in data/app.db and auto-apply manages them, so one made here would be a second.
const SITES: Record<string, string> = {
  "instagram.com": "instagram.com",
  "reddit.com": "reddit.com",
  "x.com": "x.com",
  "twitter.com": "x.com",
  "facebook.com": "facebook.com",
};

const isPortalHost = (url: URL) =>
  !!PATH_TENANT_HOSTS[url.hostname] ||
  QUERY_TENANT_HOSTS.some(([host]) => host.test(url.hostname)) ||
  /(^|\.)(myworkdayjobs|myworkdaysite)\.com$/.test(url.hostname) ||
  platformOf(url.href) !== "unknown";

export function siteDomain(urlOrDomain: string): string {
  const raw = urlOrDomain.trim().toLowerCase();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error("invalid domain or URL"); // never the input: it may hold a password
  }
  if (url.username || url.password) throw new Error("a site URL must not carry a user name or password");
  url.hostname = url.hostname.replace(/\.$/, ""); // the DNS root dot: reddit.com. is reddit.com
  const site = SITES[url.hostname.split(".").slice(-2).join(".")];
  if (site) return site;
  if (isPortalHost(url))
    throw new Error(
      `${url.hostname} is a job application portal: its logins are kept in data/app.db and managed by auto-apply, so an account made here would be a second one. Refused.`,
    );
  return normalizeTenantDomain(url.href).replace(/^www\./, "");
}

// The key of one login on a site: the site's own key, or "<site>#<label>" for a further account there. Each key
// has its own rows, encryption context and candidates, so no account of a site ever touches another's.
export function accountKey(site: string, account?: string): string {
  if (account === undefined) return site;
  if (!/^[a-z0-9-]{1,24}$/.test(account)) throw new Error("account must be a label of 1 to 24 characters: lowercase a-z, 0-9 and '-' only");
  return `${site}#${account}`;
}

function keyParts(key: string): { domain: string; account?: string } {
  const [, domain, account] = /^(.*)#([a-z0-9-]{1,24})$/.exec(key) ?? [];
  return domain && account ? { domain, account } : { domain: key };
}

// A key as people and agents read it. Never the raw key: given back as a domain, its "#label" would be
// dropped as a URL fragment and name the site's unlabelled login.
export function accountName(key: string): string {
  const { domain, account } = keyParts(key);
  return account ? `${domain} (account: ${account})` : domain;
}

// The address a login is registered or reset with: the stored login's, else the one its pending password was
// handed out for, else `custom` (an address the caller signs up with instead of the mailbox), else the mailbox,
// plus-addressed with the label for a labelled one (sites like Instagram allow one account per email). Throws
// when `custom` is not the address the login already has. Research logins only: the job tools never call this.
export function accountMailbox(key: string, mailbox: string, store: Database, custom?: string): string {
  if (custom !== undefined && !/^[^\s@<>()",;:]+@[^\s@<>()",;:]+$/.test(custom))
    throw new Error("email must be one plain address (name@example.com): one '@', no spaces and no display name. Nothing was made.");
  const known =
    store.query<{ email: string }, [string]>("SELECT email FROM accounts WHERE domain = ?").get(key)?.email ||
    store.query<{ email: string | null }, [string]>("SELECT email FROM password_resets WHERE domain = ?").get(key)?.email;
  if (known && custom !== undefined && known.toLowerCase() !== custom.toLowerCase())
    throw new Error(
      `email_mismatch: ${accountName(key)} already has a login or an unconfirmed sign-up under ${known}, not the email you gave. Nothing was changed. Leave email out to go on with that one; a separate account on this site needs its own account label.`,
    );
  if (known) return known;
  if (custom !== undefined) return custom;
  const { account } = keyParts(key);
  if (!account) return mailbox;
  const [local, domain, ...rest] = mailbox.trim().split("@");
  if (!local || !domain || rest.length || local.includes("+"))
    throw new Error(
      "the research mailbox cannot be plus-addressed (it has no '@' or already contains '+'), so there is no email for a labelled account. Nothing was made.",
    );
  return `${local}+${account}@${domain}`;
}

// The host of a key, without port, path, query or account label.
const hostOf = (key: string) => key.split(/[/?:#]/)[0] ?? key;
const lastTwo = (key: string) => hostOf(key).split(".").slice(-2).join(".");

// Every key in `store` with a saved login or a pending password.
const storedKeys = (store: Database) =>
  store
    .query<{ domain: string }, []>("SELECT domain FROM accounts UNION SELECT domain FROM password_resets ORDER BY domain")
    .all()
    .map(row => row.domain);

// Keys of other sites in `store` under the same last two labels as `domain`: maybe the same site under another
// name, maybe not (a.vercel.app and b.vercel.app are two sites). Other accounts of the same site are not here.
export function similarDomains(domain: string, store: Database): string[] {
  const site = keyParts(domain).domain;
  return storedKeys(store).filter(other => keyParts(other).domain !== site && lastTwo(other) === lastTwo(site));
}

// An unlabelled site key's answer, plus the labels of the site's other accounts, when it has any.
export function withOtherAccounts(site: string, result: string, store: Database): string {
  const others = storedKeys(store).flatMap(key => {
    const { domain, account } = keyParts(key);
    return domain === site && account ? [account] : [];
  });
  return others.length ? JSON.stringify({ ...(JSON.parse(result) as Record<string, unknown>), other_accounts: others }) : result;
}

// resolveAccount's answer for a site key with no saved login, plus the similar keys (names only, never their
// passwords) and a hint; any other answer is returned as it is.
export function withSimilar(domain: string, result: string, store: Database): string {
  if (store.query("SELECT 1 FROM accounts WHERE domain = ?").get(domain)) return result;
  const similar = similarDomains(domain, store).map(accountName);
  if (!similar.length) return result;
  return JSON.stringify({
    ...(JSON.parse(result) as Record<string, unknown>),
    similar,
    similar_note: `No login is saved for ${accountName(domain)}, but there is one (or a pending password) for ${similar.join(", ")}. First check whether that is the same website: if it is, use that domain and do not make a second account. Sites under a shared suffix (such as vercel.app) are different websites.`,
  });
}

// The query parameter that names the employer on a host whose tenant is given there (SuccessFactors'
// company=), as "?param=value"; "" for any other URL.
export function tenantQuery(url: URL): string {
  const param = QUERY_TENANT_HOSTS.find(([host]) => host.test(url.hostname.toLowerCase()))?.[1];
  const entry = [...url.searchParams].find(([key, value]) => key.toLowerCase() === param && value.trim());
  return entry ? `?${new URLSearchParams([entry]).toString()}` : "";
}

// The tenant a URL names in its query (tenantQuery), normalized; undefined when it names none. Checkpoints
// saved before the tenant was kept name it only in their URL.
export function urlTenant(url: string | null | undefined): string | undefined {
  try {
    return url && tenantQuery(new URL(url)) ? normalizeTenantDomain(url) : undefined;
  } catch {
    return undefined;
  }
}

export interface PasswordRule {
  min?: number;
  max?: number;
}

const DEFAULT_LENGTH = 16;
const SUFFIX = "aA1!";
// The shortest password made, and only when the site's own maximum asks for it: the suffix plus two random
// characters.
const SHORTEST = SUFFIX.length + 2;

// Why no password can fit the site's stated limits; null when one can.
function ruleProblem(rule: PasswordRule): string | null {
  const min = Math.floor(rule.min ?? 0);
  if (rule.max === undefined) return null;
  const max = Math.floor(rule.max);
  if (max < min) return `The stated longest password (${max}) is shorter than the stated shortest (${min}): check the limits the form gives.`;
  if (max < SHORTEST)
    return `The stated longest password (${max}) is too short for a password with upper and lower case, a digit and a symbol (at least ${SHORTEST}).`;
  return null;
}

function passwordLength(rule: PasswordRule): number {
  const problem = ruleProblem(rule);
  if (problem) throw new Error(problem);
  const min = Math.max(SUFFIX.length + 4, Math.floor(rule.min ?? 0));
  const max = rule.max === undefined ? Math.max(min, 64) : Math.floor(rule.max);
  return Math.min(Math.max(DEFAULT_LENGTH, min), max);
}

const unsatisfiable = (problem: string, more: Record<string, unknown> = {}) =>
  JSON.stringify({ ...more, error: "password_rule_unsatisfiable", message: `${problem} No password was made.` });

// Throws when the rule cannot be met (ruleProblem).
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

const keyFor = (store: Database) => accountsKey({ create: () => mayMakeKey(store) });
const reveal = (stored: string, domain: string, store: Database) => (isEncrypted(stored) ? decryptPassword(stored, domain, keyFor(store)) : stored);

// Every login saved or pending, with its email and never a password, for show-account; `account` is the label
// of a labelled one.
export function savedSites(store: Database): { domain: string; account?: string; email: string; saved: boolean; pending: boolean }[] {
  const sites = new Map<string, { domain: string; email: string; saved: boolean; pending: boolean }>();
  for (const { domain, email } of store.query<{ domain: string; email: string }, []>("SELECT domain, email FROM accounts").all())
    sites.set(domain, { domain, email, saved: true, pending: false });
  // SELECT *: a database opened read-only before its upgrade has no password_resets.email column.
  for (const row of store.query<{ domain: string; email?: string | null }, []>("SELECT * FROM password_resets").all()) {
    const site = sites.get(row.domain);
    if (site) site.pending = true;
    else sites.set(row.domain, { domain: row.domain, email: row.email ?? "?", saved: false, pending: true });
  }
  return [...sites.values()]
    .map(site => ({ ...site, ...keyParts(site.domain) }))
    .sort((a, b) => a.domain.localeCompare(b.domain) || (a.account ?? "").localeCompare(b.account ?? ""));
}

// A saved login's password, else a pending one's, for show-account; undefined when `domain` has neither.
export function storedPassword(domain: string, store: Database): { password: string; pending: boolean } | undefined {
  const saved = store.query<{ password: string }, [string]>("SELECT password FROM accounts WHERE domain = ?").get(domain);
  if (saved) return { password: reveal(saved.password, domain, store), pending: false };
  const pending = store.query<{ password: string }, [string]>("SELECT password FROM password_resets WHERE domain = ?").get(domain);
  return pending ? { password: reveal(pending.password, domain, store), pending: true } : undefined;
}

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
  return JSON.stringify({ saved: true, ...keyParts(domain), email });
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

// A pending password kept before rows recorded their email, unless it is a reset of the tenant's stored login
// (handed out once that login existed, and saved under its own email): the address it was made with is
// unknown, so it is never saved, whether or not the tenant has a login for some address now. Without the
// login's creation time there is no telling, so it counts as unknown. Both times keep only the second, so a
// row handed out in the same second as the login may predate it and counts as unknown too.
const unknownEmail = (pending: { email: string | null; started_at: string }, domain: string, store: Database) => {
  if (pending.email !== null) return false;
  if (!store.query("SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'created_at'").get()) return true;
  const login = store.query<{ created_at: string }, [string]>("SELECT created_at FROM accounts WHERE domain = ?").get(domain);
  return !login || pending.started_at <= login.created_at;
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
      if (unknownEmail(pending, domain, store))
        return JSON.stringify({
          saved: false,
          error: "email_unknown",
          message:
            "This password was handed out by an older version that did not record which email the sign-up used, so it may belong to another mailbox. Nothing was saved. Register again with get_account register:true (or reset the password) using the current mailbox.",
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
    ...(pending.email ? { pending_email: pending.email } : {}), // a labelled sign-up's plus-address is nowhere else
    pending_note:
      "A new password (from reset_password, or from a registration) was handed out but never confirmed with password_reset_done. It may have taken effect: if the stored password is refused, or there is none, sign in with pending_password (and pending_email, the address it was handed out for), and once that works call password_reset_done with pending_candidate.",
  });
};

// A password to register or reset with: a pending one that fits the rule is handed out again, so an
// interrupted sign-up finishes with the same password and a second reset round never replaces one the site
// may already have taken; otherwise (it breaks the rule, or was for another or an unknown email) a new one
// replaces it, as it does when `fresh` says the site rejected the pending one.
function registration(domain: string, mailbox: string, rule: PasswordRule, store: Database, fresh = false) {
  const pending = fresh ? null : pendingReset(domain, store);
  if (pending && !breaksRule(pending.password, rule) && !movedEmail(pending, domain, mailbox, store) && !unknownEmail(pending, domain, store))
    return { password: pending.password, candidate: pending.candidate, reused: true };
  const password = newPassword(rule);
  return { password, candidate: startPasswordReset(domain, password, mailbox, store), reused: false };
}

const signUp = (domain: string, mailbox: string, rule: PasswordRule, store: Database) => {
  const { password, candidate } = registration(domain, mailbox, rule, store);
  return { password, candidate };
};

// A password for the site's reset form of `domain` (a tenant key), kept pending until password_reset_done.
// The email is the one the login is saved under (the stored login's, which may differ from the mailbox).
// `previousRejected`: the site refused the pending password, so a new one replaces it instead of handing it out again.
export function resetPassword(
  domain: string,
  mailbox: string,
  rule: PasswordRule,
  store: Database,
  previousRejected = false,
  rejectedCandidate?: string,
): string {
  const problem = ruleProblem(rule);
  if (problem) return unsatisfiable(problem, { saved: false });
  return store
    .transaction(() => {
      if (previousRejected && rejectedCandidate !== undefined && pendingReset(domain, store)?.candidate !== rejectedCandidate)
        return JSON.stringify({ saved: false, error: "candidate_mismatch" });
      const { password, candidate, reused } = registration(domain, mailbox, rule, store, previousRejected);
      return JSON.stringify({
        email: loginEmail(domain, mailbox, store),
        password,
        candidate,
        saved: false,
        ...(reused
          ? {
              reused:
                "This is the pending password an earlier reset or sign-up handed out and never confirmed: the site may already have it. Try signing in with it first; a reset form refusing it as a current or recent password does not prove it is the correct login. Either way, once signing in with it works, call password_reset_done with this candidate.",
            }
          : {}),
      });
    })
    .immediate();
}

// `account`: the label of a further account on the site (accountKey), research logins only.
export function resolveAccount(domain: string, mailbox: string, allowCreate: boolean, rule: PasswordRule, store: Database, account?: string): string {
  let key: string;
  try {
    key = accountKey(normalizeTenantDomain(domain), account);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Invalid domain or URL";
    return JSON.stringify({
      existing: false,
      error: "invalid_domain",
      message,
    });
  }

  const problem = allowCreate ? ruleProblem(rule) : null;
  if (problem) return unsatisfiable(problem, { existing: false });

  const stored = store.query<{ email: string; password: string }, [string]>("SELECT email, password FROM accounts WHERE domain = ?").get(key);
  const existingRow = stored && { email: stored.email, password: reveal(stored.password, key, store) };

  // The stored login is never overwritten here: the rule may come from another form, or the sign-up may fail.
  // The password to register with waits in password_resets, like a reset's, until password_reset_done.
  if (existingRow && allowCreate && breaksRule(existingRow.password, rule)) {
    return JSON.stringify({
      email: existingRow.email,
      ...signUp(key, mailbox, rule, store),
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
    ...signUp(key, mailbox, rule, store),
    existing: false,
    saved: false,
    note: "Register with these. They become the stored login once the site confirms the new account (it says so, or signing in with them works): then call password_reset_done with this candidate. If the sign-up fails, do not call it.",
  });
}

// Chris's own logins on any site other than job portals (siteDomain; scripts/account-mcp.ts) live in a
// database of their own, never in the job accounts table. Same shape, so the functions above work on either. Its tables and their
// encryption come from schema.ts RESEARCH_ACCOUNTS_MIGRATIONS, with a .bak copy before an upgrade.
export function researchAccountStore(path: string): Database {
  const store = connectDatabase(path, "create");
  try {
    migrate(store, RESEARCH_ACCOUNTS_MIGRATIONS);
    const plainBackup = plainPasswordBackup(path, RESEARCH_ACCOUNTS_MIGRATIONS);
    if (plainBackup) console.error(plainBackupWarning(plainBackup)); // stderr: stdout may be an MCP channel
  } catch (error) {
    store.close();
    throw error;
  }
  return store;
}
