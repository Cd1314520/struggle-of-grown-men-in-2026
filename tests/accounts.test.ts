import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptPassword, encryptPassword, isEncrypted } from "../src/account-crypto";
import { finishPasswordReset, researchAccountStore, resolveAccount, startPasswordReset } from "../src/accounts";
import { backupPath, connectDatabase, encryptStoredPasswords, migrate, MIGRATIONS } from "../src/schema";

const prelude = `
import assert from "node:assert/strict";
import { db } from ${JSON.stringify(join(import.meta.dir, "../src/db.ts"))};
import { finishPasswordReset, resolveAccount, startPasswordReset } from ${JSON.stringify(join(import.meta.dir, "../src/accounts.ts"))};
import { decryptPassword, encryptPassword } from ${JSON.stringify(join(import.meta.dir, "../src/account-crypto.ts"))};
`;

// Each body runs in a process of its own on the same data folder, so a later one sees only what was saved.
function scenario(...bodies: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-accounts-"));
  try {
    for (const body of bodies) {
      const child = Bun.spawnSync([process.execPath, "--eval", prelude + body + "\ndb.close();"], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, AUTO_APPLY_DATA: dir, ACCOUNTS_KEY: "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (child.exitCode !== 0) {
        throw new Error(`Scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("account resolution behavioral semantics", () => {
  it("rejects unsafe URLs, non-http schemes, userinfo, and tenantless Workday domains without echoing secrets", () => {
    scenario(`
    const userinfoRes = JSON.parse(await resolveAccount("https://user:supersecret@careers.rei.com/login", "app@example.com", false));
    assert.equal(userinfoRes.existing, false);
    assert.equal(userinfoRes.error, "invalid_domain");
    assert.ok(!JSON.stringify(userinfoRes).includes("supersecret"));

    const ftpRes = JSON.parse(await resolveAccount("ftp://careers.rei.com", "app@example.com", false));
    assert.equal(ftpRes.existing, false);
    assert.equal(ftpRes.error, "invalid_domain");

    const bareWd = JSON.parse(await resolveAccount("https://wd5.myworkdayjobs.com", "app@example.com", false));
    assert.equal(bareWd.existing, false);
    assert.equal(bareWd.error, "invalid_domain");

    const bareGh = JSON.parse(await resolveAccount("https://boards.greenhouse.io", "app@example.com", false));
    assert.equal(bareGh.existing, false);
    assert.equal(bareGh.error, "invalid_domain");

    const emptyRes = JSON.parse(await resolveAccount("   ", "app@example.com", false));
    assert.equal(emptyRes.existing, false);
    assert.equal(emptyRes.error, "invalid_domain");
  `);
  });

  it("safely looks up stored credentials without leaking secrets or creating unpermitted accounts", () => {
    scenario(`
    const raw = await resolveAccount("https://acrisure.wd5.myworkdayjobs.com/en-US/careers", "app@example.com", false);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.existing, false);
    assert.equal(parsed.error, "no_account_found");
    assert.equal(parsed.password, undefined);

    const count = db.query("SELECT COUNT(*) AS c FROM accounts").get();
    assert.equal(count.c, 0);
  `);
  });

  it("creates and persists credentials only when allowCreate is true and mailbox is provided", () => {
    scenario(`
    const noMailbox = JSON.parse(await resolveAccount("acrisure.wd5.myworkdayjobs.com", "", true));
    assert.equal(noMailbox.existing, false);
    assert.equal(noMailbox.error, "no_mailbox");

    const created = JSON.parse(await resolveAccount("acrisure.wd5.myworkdayjobs.com", "app@example.com", true));
    assert.equal(created.existing, false);
    assert.equal(created.email, "app@example.com");
    assert.ok(typeof created.password === "string" && created.password.length === 16);

    const row = db.query("SELECT email, password FROM accounts WHERE domain = ?").get("acrisure.wd5.myworkdayjobs.com");
    assert.ok(row !== null);
    assert.equal(row.email, "app@example.com");
    assert.equal(decryptPassword(row.password, "acrisure"), created.password);
  `);
  });

  it("fits a new password to the site's stated limits, and offers a pending one only when the stored one breaks them", () => {
    scenario(`
    const strong = /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[^a-zA-Z0-9])/;
    const long = JSON.parse(resolveAccount("comcast.wd115.myworkdayjobs.com", "app@example.com", true, { min: 20 }));
    assert.equal(long.password.length, 20);
    assert.match(long.password, strong);
    const short = JSON.parse(resolveAccount("careers.short.example", "app@example.com", true, { max: 12 }));
    assert.equal(short.password.length, 12);
    assert.match(short.password, strong);

    db.query("INSERT INTO accounts (domain, email, password) VALUES ('career55.sapsf.eu?company=wipro', 'app@example.com', ?)").run(encryptPassword("abcdefghijklmnopaA1!"));
    const kept = JSON.parse(resolveAccount("https://career55.sapsf.eu/careers?company=wipro", "app@example.com", true, { min: 8, max: 20 }));
    assert.equal(kept.existing, true);
    assert.equal(kept.password, "abcdefghijklmnopaA1!");
    const lookup = JSON.parse(resolveAccount("https://career55.sapsf.eu/careers?company=wipro", "app@example.com", false, { max: 18 }));
    assert.equal(lookup.password, "abcdefghijklmnopaA1!", "a lookup never replaces");
    const replaced = JSON.parse(resolveAccount("https://career55.sapsf.eu/careers?company=wipro", "app@example.com", true, { max: 18 }));
    assert.equal(replaced.existing, false);
    assert.equal(replaced.password.length, 16);
    assert.match(replaced.replaced, /could not have been registered/);
    assert.match(replaced.replaced, /password_reset_done/);
    assert.equal(decryptPassword(db.query("SELECT password FROM accounts WHERE domain = 'career55.sapsf.eu?company=wipro'").get().password, "wipro"), "abcdefghijklmnopaA1!", "the stored login stays");
  `);
  });

  it("reuses existing stored credentials and refuses to overwrite known accounts even when allowCreate is true", () => {
    scenario(`
    const initial = JSON.parse(await resolveAccount("careers.rei.com", "app@example.com", true));
    assert.equal(initial.existing, false);
    const password = initial.password;

    const lookup = JSON.parse(await resolveAccount("https://careers.rei.com/jobs/123", "other@example.com", false));
    assert.equal(lookup.existing, true);
    assert.equal(lookup.email, "app@example.com");
    assert.equal(lookup.password, password);

    const createAttempt = JSON.parse(await resolveAccount("careers.rei.com", "other2@example.com", true));
    assert.equal(createAttempt.existing, true);
    assert.equal(createAttempt.email, "app@example.com");
    assert.equal(createAttempt.password, password);

    const row = db.query("SELECT email, password FROM accounts WHERE domain = ?").get("careers.rei.com");
    assert.equal(decryptPassword(row.password, "rei"), password);
  `);
  });

  it("strictly isolates credentials across different tenants on multi-tenant SaaS and Workday platforms", () => {
    scenario(`
    const acrisure = JSON.parse(await resolveAccount("https://acrisure.wd5.myworkdayjobs.com/en-US/careers/job/1", "app@example.com", true));
    assert.equal(acrisure.existing, false);

    const amerisure = JSON.parse(await resolveAccount("amerisure.wd5.myworkdayjobs.com", "app@example.com", false));
    assert.equal(amerisure.existing, false);
    assert.equal(amerisure.error, "no_account_found");

    const airbnb = JSON.parse(await resolveAccount("https://boards.greenhouse.io/airbnb/jobs/100", "app@example.com", true));
    assert.equal(airbnb.existing, false);

    const stripe = JSON.parse(await resolveAccount("https://boards.greenhouse.io/stripe/jobs/200", "app@example.com", false));
    assert.equal(stripe.existing, false);
    assert.equal(stripe.error, "no_account_found");
    assert.equal(stripe.password, undefined);

    const airbnbLookup = JSON.parse(await resolveAccount("https://boards.greenhouse.io/airbnb/jobs/101", "app@example.com", false));
    assert.equal(airbnbLookup.existing, true);
    assert.equal(airbnbLookup.password, airbnb.password);
  `);
  });
});

describe("tenants named in the path or query of shared ATS hosts", () => {
  it("keeps UKG, SuccessFactors, myworkdaysite, BrassRing and JobDiva employers apart", () => {
    scenario(`
    const create = (d) => JSON.parse(resolveAccount(d, "app@example.com", true));
    const look = (d) => JSON.parse(resolveAccount(d, "app@example.com", false));

    const miso = create("https://recruiting.ultipro.com/MID1029MISO/JobBoard/362b/OpportunityDetail?opportunityId=ef6b");
    assert.equal(look("recruiting.ultipro.com/mid1029miso").password, miso.password);
    assert.equal(look("https://recruiting.ultipro.com/HOM1007HSUC/JobBoard/0436").error, "no_account_found");
    assert.equal(look("recruiting2.ultipro.com/MID1029MISO").error, "no_account_found");

    const wipro = create("https://career55.sapsf.eu/careers?company=wiprolimitP2");
    assert.equal(look("https://career55.sapsf.eu/career?company=WIPROLIMITP2&career_job_req_id=1").password, wipro.password);
    assert.equal(look("https://career55.sapsf.eu/career?company=HCLPRD").error, "no_account_found");
    assert.equal(look("https://career4.successfactors.com/careers").error, "invalid_domain");

    const magna = create("https://wd3.myworkdaysite.com/recruiting/magna/Magna");
    assert.equal(look("wd3.myworkdaysite.com/en-US/recruiting/Magna/Careers/job/1").password, magna.password);
    assert.equal(look("wd3.myworkdaysite.com/recruiting/other/Site").error, "no_account_found");
    assert.equal(look("wd3.myworkdaysite.com/").error, "invalid_domain");

    const brass = create("https://sjobs.brassring.com/TGnewUI/Search/home/HomeWithPreLoad?partnerid=368&siteid=5205");
    assert.equal(look("sjobs.brassring.com/TGNewUI/?partnerid=368&siteid=1").password, brass.password);
    assert.equal(look("sjobs.brassring.com/TGNewUI/?partnerid=25771").error, "no_account_found");
    create("https://www1.jobdiva.com/portal/?a=abc");
    assert.equal(look("https://www1.jobdiva.com/portal/?a=xyz").error, "no_account_found");
  `);
  });
});

describe("password resets survive a restart", () => {
  it("keeps the reset password in the database, shows it with get_account, and saves it after a restart", () => {
    scenario(
      `
    const created = JSON.parse(resolveAccount("acme.wd5.myworkdayjobs.com", "app@example.com", true));
    startPasswordReset("acme.wd5.myworkdayjobs.com", "Reset-pass-1aA1!");
    startPasswordReset("other.wd1.myworkdayjobs.com", "Reset-pass-2aA1!");
    assert.equal(JSON.parse(resolveAccount("acme.wd5.myworkdayjobs.com", "", false)).password, created.password, "the login is unchanged until confirmed");
  `,
      `
    const before = JSON.parse(resolveAccount("acme.wd5.myworkdayjobs.com", "", false));
    assert.equal(before.existing, true);
    assert.notEqual(before.password, "Reset-pass-1aA1!");
    assert.equal(before.pending_password, "Reset-pass-1aA1!");
    assert.match(before.pending_note, /password_reset_done/);

    const unknown = JSON.parse(resolveAccount("other.wd1.myworkdayjobs.com", "", false));
    assert.equal(unknown.error, "no_account_found");
    assert.equal(unknown.pending_password, "Reset-pass-2aA1!", "a reset on a site with no stored login is shown too");

    assert.deepEqual(JSON.parse(finishPasswordReset("acme.wd5.myworkdayjobs.com", "app@example.com")), {
      saved: true,
      domain: "acme.wd5.myworkdayjobs.com",
      email: "app@example.com",
    });
    const after = JSON.parse(resolveAccount("acme.wd5.myworkdayjobs.com", "", false));
    assert.equal(after.password, "Reset-pass-1aA1!");
    assert.equal(after.pending_password, undefined);
    assert.equal(finishPasswordReset("acme.wd5.myworkdayjobs.com", "app@example.com"), null, "a reset is saved once");
    assert.equal(finishPasswordReset("nothing.wd1.myworkdayjobs.com", "app@example.com"), null);
  `,
    );
  });

  it("does the same for the research accounts through the MCP server, across two server processes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-research-accounts-"));
    // One server process per batch of calls: it exits when its input closes, as when Codex restarts it.
    const session = async (calls: [string, Record<string, unknown>][]) => {
      const input = calls.map(([name, args], i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } }));
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../scripts/account-mcp.ts")], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, AUTO_APPLY_DATA: dir, RESEARCH_ACCOUNT_EMAIL: "research@example.com" },
        stdin: new Blob([input.join("\n") + "\n"]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      return out
        .trim()
        .split("\n")
        .map(line => (JSON.parse(line) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "");
    };
    try {
      const [created, reset] = await session([
        ["get_account", { domain: "reddit.com", register: true }],
        ["reset_password", { domain: "www.reddit.com" }],
      ]);
      const oldPassword = (JSON.parse(created ?? "") as { password: string }).password;
      const newPassword = (JSON.parse(reset ?? "") as { password: string }).password;
      expect(newPassword).not.toBe(oldPassword);

      const [before, done, after, again] = await session([
        ["get_account", { domain: "reddit.com" }],
        ["password_reset_done", { domain: "reddit.com" }],
        ["get_account", { domain: "reddit.com" }],
        ["password_reset_done", { domain: "reddit.com" }],
      ]);
      expect(JSON.parse(before ?? "")).toMatchObject({ password: oldPassword, pending_password: newPassword });
      expect(JSON.parse(done ?? "")).toEqual({ saved: true, domain: "reddit.com", email: "research@example.com" });
      const saved = JSON.parse(after ?? "") as Record<string, unknown>;
      expect(saved["password"]).toBe(newPassword);
      expect(saved["pending_password"]).toBeUndefined();
      expect(again).toMatch(/call reset_password/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a registration with new length limits never overwrites the stored login", () => {
  const OLD = "abcdefghijklmnopaA1!"; // 20 characters: breaks a 16-character maximum

  it("keeps the job login until password_reset_done, and keeps it after a failed sign-up and a restart", () => {
    scenario(
      `
    const OLD = ${JSON.stringify(OLD)};
    const stored = domain => decryptPassword(db.query("SELECT password FROM accounts WHERE domain = ?").get(domain).password, domain);
    for (const domain of ["ok.wd1.myworkdayjobs.com", "fails.wd1.myworkdayjobs.com"])
      db.query("INSERT INTO accounts (domain, email, password) VALUES (?, 'app@example.com', ?)").run(domain, encryptPassword(OLD));

    const offered = JSON.parse(resolveAccount("ok.wd1.myworkdayjobs.com", "app@example.com", true, { max: 16 }));
    assert.equal(offered.existing, false);
    assert.equal(offered.saved, false);
    assert.equal(offered.password.length, 16);
    assert.notEqual(offered.password, OLD);
    assert.equal(stored("ok.wd1.myworkdayjobs.com"), OLD, "the stored login is untouched");
    const again = JSON.parse(resolveAccount("ok.wd1.myworkdayjobs.com", "app@example.com", true, { max: 16 }));
    assert.equal(again.password, offered.password, "an interrupted sign-up gets the same password again");
    const lookup = JSON.parse(resolveAccount("ok.wd1.myworkdayjobs.com", "", false));
    assert.equal(lookup.password, OLD);
    assert.equal(lookup.pending_password, offered.password);
    assert.match(lookup.pending_note, /registration/);
    assert.match(lookup.pending_note, /password_reset_done/);

    // The site confirms the sign-up: only now does the new password become the login.
    assert.deepEqual(JSON.parse(finishPasswordReset("ok.wd1.myworkdayjobs.com", "app@example.com")), { saved: true, domain: "ok.wd1.myworkdayjobs.com", email: "app@example.com" });
    assert.equal(stored("ok.wd1.myworkdayjobs.com"), offered.password);
    assert.equal(JSON.parse(resolveAccount("ok.wd1.myworkdayjobs.com", "", false)).pending_password, undefined);

    // This sign-up fails, so password_reset_done is never called.
    const failed = JSON.parse(resolveAccount("fails.wd1.myworkdayjobs.com", "app@example.com", true, { max: 16 }));
    await Bun.write(process.env.AUTO_APPLY_DATA + "/failed.txt", failed.password);
  `,
      `
    const OLD = ${JSON.stringify(OLD)};
    const failed = await Bun.file(process.env.AUTO_APPLY_DATA + "/failed.txt").text();
    const after = JSON.parse(resolveAccount("fails.wd1.myworkdayjobs.com", "", false));
    assert.equal(after.existing, true);
    assert.equal(after.password, OLD, "a failed sign-up leaves the stored login");
    assert.equal(after.pending_password, failed, "and still shows the candidate with its note");
    assert.match(after.pending_note, /password_reset_done/);
    const other = JSON.parse(resolveAccount("fails.wd1.myworkdayjobs.com", "app@example.com", true, { max: 12 }));
    assert.equal(other.password.length, 12, "a pending password that breaks the new rule is replaced by one that fits");
    assert.equal(JSON.parse(resolveAccount("fails.wd1.myworkdayjobs.com", "", false)).password, OLD);
  `,
    );
  });

  it("does the same for the research accounts database", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-research-register-"));
    const path = join(dir, "research-accounts.db");
    try {
      const store = researchAccountStore(path);
      const stored = () =>
        decryptPassword(store.query<{ password: string }, []>("SELECT password FROM accounts WHERE domain = 'x.com'").get()?.password ?? "", "x.com");
      store.query("INSERT INTO accounts (domain, email, password) VALUES ('x.com', 'r@example.com', ?)").run(encryptPassword(OLD));
      store.query("INSERT INTO accounts (domain, email, password) VALUES ('reddit.com', 'r@example.com', ?)").run(encryptPassword(OLD));

      const offered = JSON.parse(resolveAccount("x.com", "r@example.com", true, { max: 16 }, store)) as Record<string, unknown>;
      expect(offered).toMatchObject({ existing: false, saved: false });
      expect(offered["password"]).not.toBe(OLD);
      expect(stored()).toBe(OLD);
      expect(JSON.parse(resolveAccount("x.com", "", false, {}, store))).toMatchObject({ password: OLD, pending_password: offered["password"] });
      finishPasswordReset("x.com", "r@example.com", store);
      expect(stored()).toBe(offered["password"] as string);

      const failed = JSON.parse(resolveAccount("reddit.com", "r@example.com", true, { max: 16 }, store)) as Record<string, unknown>;
      store.close();
      const reopened = researchAccountStore(path);
      expect(JSON.parse(resolveAccount("reddit.com", "", false, {}, reopened))).toMatchObject({
        existing: true,
        password: OLD,
        pending_password: failed["password"],
      });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("passwords are encrypted at rest", () => {
  const key = () => randomBytes(32);

  it("encrypts with a fresh nonce each time, reads back the value, and refuses a wrong key with a clear error", () => {
    const k = key();
    const a = encryptPassword("Hunter2-pass-aA1!", k);
    const b = encryptPassword("Hunter2-pass-aA1!", k);
    expect(a).not.toBe(b);
    expect(a).not.toContain("Hunter2");
    expect(isEncrypted(a)).toBe(true);
    expect(decryptPassword(a, "acme.example", k)).toBe("Hunter2-pass-aA1!");
    let message = "";
    try {
      decryptPassword(a, "acme.example", key());
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/Cannot decrypt the stored password for acme\.example: the key \(ACCOUNTS_KEY or data\/accounts\.key\)/);
    expect(message).not.toContain("Hunter2");
    expect(() => decryptPassword(a.slice(0, 12), "acme.example", k)).toThrow(/Cannot decrypt/);
    expect(() => decryptPassword("plain-text", "acme.example", k)).toThrow(/not encrypted/);
  });

  it("keeps only ciphertext in the columns and the file, makes the key file, and reads the plain value back", () => {
    scenario(`
    const { readFileSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const created = JSON.parse(resolveAccount("acme.wd5.myworkdayjobs.com", "app@example.com", true));
    startPasswordReset("acme.wd5.myworkdayjobs.com", "Reset-secret-9aA1!");
    const row = db.query("SELECT password FROM accounts WHERE domain = 'acme.wd5.myworkdayjobs.com'").get();
    assert.ok(row.password.startsWith("enc1:"));
    assert.ok(!row.password.includes(created.password));
    const reset = db.query("SELECT password FROM password_resets WHERE domain = 'acme.wd5.myworkdayjobs.com'").get();
    assert.ok(reset.password.startsWith("enc1:"));
    assert.ok(!reset.password.includes("Reset-secret"));
    const back = JSON.parse(resolveAccount("acme.wd5.myworkdayjobs.com", "", false));
    assert.equal(back.password, created.password);
    assert.equal(back.pending_password, "Reset-secret-9aA1!");
    assert.ok(existsSync(join(process.env.AUTO_APPLY_DATA, "accounts.key")));
    const events = JSON.stringify(db.query("SELECT * FROM events").all());
    assert.ok(!events.includes(created.password) && !events.includes("Reset-secret"));
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const file = readFileSync(join(process.env.AUTO_APPLY_DATA, "app.db")).toString("latin1");
    assert.ok(!file.includes(created.password) && !file.includes("Reset-secret"), "the database file holds no plain password");
  `);
  });

  it("refuses to read the passwords under a different key", () => {
    scenario(
      `resolveAccount("acme.wd5.myworkdayjobs.com", "app@example.com", true);`,
      `
    process.env.ACCOUNTS_KEY = "${"ab".repeat(32)}";
    assert.throws(() => resolveAccount("acme.wd5.myworkdayjobs.com", "", false), /Cannot decrypt the stored password for acme\\.wd5\\.myworkdayjobs\\.com/);
  `,
    );
  });

  it("encrypts the plain rows of an older database once, after a backup, and leaves them alone when run again", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-encrypt-"));
    const path = join(dir, "app.db");
    const old = connectDatabase(path, "create");
    try {
      migrate(old, MIGRATIONS.slice(0, 16));
      old.run("INSERT INTO accounts (domain, email, password) VALUES ('a.example', 'me@example.com', 'plain-login-1')");
      old.run("INSERT INTO password_resets (domain, password) VALUES ('a.example', 'plain-reset-1')");

      expect(migrate(old).map(m => m.name)).toEqual(["encrypt passwords"]);
      const rows = () => old.query<{ password: string }, []>("SELECT password FROM accounts UNION ALL SELECT password FROM password_resets").all();
      const first = rows().map(r => r.password);
      expect(first.every(isEncrypted)).toBe(true);
      expect(first.map(p => decryptPassword(p, "a.example"))).toEqual(["plain-login-1", "plain-reset-1"]);
      expect(JSON.parse(resolveAccount("a.example", "", false, {}, old))).toMatchObject({ password: "plain-login-1", pending_password: "plain-reset-1" });

      encryptStoredPasswords(old);
      expect(migrate(old)).toEqual([]);
      expect(rows().map(r => r.password)).toEqual(first);
      old.run("PRAGMA wal_checkpoint(TRUNCATE)");
      const file = readFileSync(path).toString("latin1");
      expect(file).not.toContain("plain-login-1");
      expect(file).not.toContain("plain-reset-1");

      const backup = connectDatabase(backupPath(path, 16), "readonly");
      expect(backup.query("SELECT password FROM accounts").get()).toEqual({ password: "plain-login-1" });
      backup.close();
    } finally {
      old.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does the same for the research accounts database", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-research-encrypt-"));
    const path = join(dir, "research-accounts.db");
    const old = connectDatabase(path, "create");
    old.run("CREATE TABLE accounts (domain TEXT PRIMARY KEY, email TEXT NOT NULL, password TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
    old.run("INSERT INTO accounts (domain, email, password) VALUES ('reddit.com', 'r@example.com', 'plain-research-1')");
    old.close();
    try {
      const store = researchAccountStore(path);
      const stored = store.query<{ password: string }, []>("SELECT password FROM accounts").get()?.password ?? "";
      expect(isEncrypted(stored)).toBe(true);
      expect(JSON.parse(resolveAccount("reddit.com", "", false, {}, store))).toMatchObject({ existing: true, password: "plain-research-1" });
      startPasswordReset("reddit.com", "research-reset-2", store);
      expect(store.query<{ password: string }, []>("SELECT password FROM password_resets").get()?.password).toStartWith("enc1:");
      store.close();

      const again = researchAccountStore(path);
      expect(again.query<{ password: string }, []>("SELECT password FROM accounts").get()?.password).toBe(stored);
      again.run("PRAGMA wal_checkpoint(TRUNCATE)");
      again.close();
      const file = readFileSync(path).toString("latin1");
      expect(file).not.toContain("plain-research-1");
      expect(file).not.toContain("research-reset-2");
      const backup = connectDatabase(backupPath(path, 0), "readonly");
      expect(backup.query("SELECT password FROM accounts").get()).toEqual({ password: "plain-research-1" });
      backup.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
