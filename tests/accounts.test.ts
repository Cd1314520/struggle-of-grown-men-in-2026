import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { rejects } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptPassword, encryptPassword, isEncrypted } from "../src/account-crypto";
import {
  candidateOf,
  finishPasswordReset,
  newPassword,
  normalizeTenantDomain,
  researchAccountStore,
  resolveAccount,
  savedSites,
  siteDomain,
  startPasswordReset,
} from "../src/accounts";
import { backupPath, connectDatabase, encryptStoredPasswords, migrate, MIGRATIONS, plainPasswordBackup } from "../src/schema";
import * as research from "../scripts/research-gmail";
import { showAccount } from "../scripts/show-account";

// Most cases start child processes (one per restart, or a DPAPI call through PowerShell): more than 5 s on a busy machine.
// Same cap as the --timeout 60000 in the "test" script, so a plain `bun test` of this file gets it too.
setDefaultTimeout(60_000);

const prelude = `
import assert from "node:assert/strict";
import { db } from ${JSON.stringify(join(import.meta.dir, "../src/db.ts"))};
import * as accounts from ${JSON.stringify(join(import.meta.dir, "../src/accounts.ts"))};
import { decryptPassword, encryptPassword } from ${JSON.stringify(join(import.meta.dir, "../src/account-crypto.ts"))};
const resolveAccount = (domain, mailbox, allowCreate, rule = {}) => accounts.resolveAccount(domain, mailbox, allowCreate, rule, db);
const startPasswordReset = (domain, password, mailbox = "app@example.com") => accounts.startPasswordReset(domain, password, mailbox, db);
const finishPasswordReset = (domain, candidate, mailbox) => accounts.finishPasswordReset(domain, candidate, mailbox, db);
// Registers and confirms at once, as when the site accepts the sign-up.
const register = (domain, mailbox = "app@example.com", rule = {}) => {
  const result = JSON.parse(resolveAccount(domain, mailbox, true, rule));
  if (result.candidate) assert.equal(JSON.parse(finishPasswordReset(accounts.normalizeTenantDomain(domain), result.candidate, mailbox)).saved, true);
  return result;
};
`;

// Each body runs in a process of its own on the same data folder, so a later one sees only what was saved.
function scenario(...bodies: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-accounts-"));
  try {
    for (const body of bodies) {
      const child = Bun.spawnSync([process.execPath, "--eval", prelude + body + "\ndb.close();"], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, AUTO_APPLY_DATA: dir },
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

  it("keeps a first registration pending until the site confirms it, and stores it only then", () => {
    scenario(
      `
    const noMailbox = JSON.parse(await resolveAccount("acrisure.wd5.myworkdayjobs.com", "", true));
    assert.equal(noMailbox.existing, false);
    assert.equal(noMailbox.error, "no_mailbox");

    const created = JSON.parse(await resolveAccount("acrisure.wd5.myworkdayjobs.com", "app@example.com", true));
    assert.equal(created.existing, false);
    assert.equal(created.saved, false);
    assert.equal(created.email, "app@example.com");
    assert.ok(typeof created.password === "string" && created.password.length === 16);
    assert.match(created.candidate, /^[0-9a-f]{16}$/);
    assert.match(created.note, /password_reset_done/);
    assert.equal(db.query("SELECT COUNT(*) AS c FROM accounts").get().c, 0, "nothing is the login before the site confirms");
    await Bun.write(process.env.AUTO_APPLY_DATA + "/created.json", JSON.stringify(created));
  `,
      `
    const created = JSON.parse(await Bun.file(process.env.AUTO_APPLY_DATA + "/created.json").text());
    const lookup = JSON.parse(resolveAccount("acrisure.wd5.myworkdayjobs.com", "", false));
    assert.equal(lookup.existing, false);
    assert.equal(lookup.error, "no_account_found", "a sign-up the site never confirmed is not a login");
    assert.equal(lookup.pending_password, created.password);
    assert.equal(lookup.pending_candidate, created.candidate);
    const again = JSON.parse(resolveAccount("acrisure.wd5.myworkdayjobs.com", "app@example.com", true));
    assert.equal(again.password, created.password, "an interrupted sign-up finishes with the same password");
    assert.equal(again.candidate, created.candidate);

    assert.equal(JSON.parse(finishPasswordReset("acrisure.wd5.myworkdayjobs.com", created.candidate, "app@example.com")).saved, true);
    const row = db.query("SELECT email, password FROM accounts WHERE domain = ?").get("acrisure.wd5.myworkdayjobs.com");
    assert.equal(row.email, "app@example.com");
    assert.equal(decryptPassword(row.password, "acrisure"), created.password);
    const stored = JSON.parse(resolveAccount("acrisure.wd5.myworkdayjobs.com", "", false));
    assert.equal(stored.existing, true);
    assert.equal(stored.pending_password, undefined);
  `,
    );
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
    const initial = register("careers.rei.com");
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
    const acrisure = register("https://acrisure.wd5.myworkdayjobs.com/en-US/careers/job/1");
    assert.equal(acrisure.existing, false);

    const amerisure = JSON.parse(await resolveAccount("amerisure.wd5.myworkdayjobs.com", "app@example.com", false));
    assert.equal(amerisure.existing, false);
    assert.equal(amerisure.error, "no_account_found");

    const airbnb = register("https://boards.greenhouse.io/airbnb/jobs/100");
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
    const create = (d) => register(d);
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

    const jt4 = create("https://myjobs.adp.com/jt4currentopeningscx3/cx/job-details");
    assert.equal(look("myjobs.adp.com/JT4CurrentOpeningsCX3/auth").password, jt4.password);
    assert.equal(look("https://myjobs.adp.com/otheremployer/auth").error, "no_account_found");
    assert.equal(look("https://myjobs.adp.com/").error, "invalid_domain");

    const trident = create("https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=3825f7a8&jobId=596499");
    assert.equal(look("https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=3825F7A8&jobId=999").password, trident.password);
    assert.equal(look("https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=othercid").error, "no_account_found");
    assert.equal(look("https://workforcenow.cloud.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=3825f7a8").error, "no_account_found");

    const adpRecruit = create("https://recruiting.adp.com/srccsh/public/RTI.home?r=5001239455506&c=2168007&d=External");
    assert.equal(look("https://recruiting.adp.com/srccsh/public/RTI.home?c=2168007").password, adpRecruit.password);
    assert.equal(look("https://recruiting.adp.com/srccsh/public/RTI.home?c=9999999").error, "no_account_found");
  `);
  });
});

interface Login {
  password: string;
  candidate: string;
}

// The account MCP server on data folder `dir`, with a job database newer than this code beside it: the
// account tools must not open it, let alone migrate it.
function accountServer(dir: string) {
  const appDb = connectDatabase(join(dir, "app.db"), "create");
  appDb.run("PRAGMA user_version = 999");
  appDb.close();
  const appVersion = () => {
    const db = connectDatabase(join(dir, "app.db"), "readonly");
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
    db.close();
    return version;
  };
  const spawn = (input: string, env: Record<string, string | undefined>) =>
    Bun.spawn([process.execPath, join(import.meta.dir, "../scripts/account-mcp.ts")], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_SECRET_KEY: "ab".repeat(32), APPDATA: dir, ...env },
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });
  // One server process per batch of calls: it exits when its input closes, as when Codex restarts it.
  const session = async (calls: [string, Record<string, unknown>][], mailbox = "research@example.com") => {
    const input = calls.map(([name, args], i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } }));
    const child = spawn(input.join("\n") + "\n", { RESEARCH_ACCOUNT_EMAIL: mailbox });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return out
      .trim()
      .split("\n")
      .map(line => {
        const { result } = JSON.parse(line) as { result: { content: { text: string }[]; isError?: boolean } };
        const text = result.content[0]?.text ?? "";
        // A client sees every failure as one; a lookup that finds nothing is not a failure.
        const failed = text.startsWith("ERROR:") || /"error":"(?!no_account_found")/.test(text);
        expect(result.isError).toBe(failed ? true : undefined);
        return text;
      });
  };
  return { appVersion, spawn, session };
}

describe("password resets survive a restart", () => {
  it("keeps the reset password in the database, shows it with get_account, and saves it after a restart", () => {
    scenario(
      `
    const created = register("acme.wd5.myworkdayjobs.com");
    assert.match(startPasswordReset("acme.wd5.myworkdayjobs.com", "Reset-pass-1aA1!"), /^[0-9a-f]{16}$/, "the round's candidate");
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

    assert.deepEqual(JSON.parse(finishPasswordReset("acme.wd5.myworkdayjobs.com", before.pending_candidate, "app@example.com")), {
      saved: true,
      domain: "acme.wd5.myworkdayjobs.com",
      email: "app@example.com",
    });
    const after = JSON.parse(resolveAccount("acme.wd5.myworkdayjobs.com", "", false));
    assert.equal(after.password, "Reset-pass-1aA1!");
    assert.equal(after.pending_password, undefined);
    assert.equal(finishPasswordReset("acme.wd5.myworkdayjobs.com", before.pending_candidate, "app@example.com"), null, "a reset is saved once");
    assert.equal(finishPasswordReset("nothing.wd1.myworkdayjobs.com", before.pending_candidate, "app@example.com"), null);
  `,
    );
  });

  it("does the same for the research accounts through the MCP server, across two server processes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-research-accounts-"));
    const { appVersion, spawn, session } = accountServer(dir);
    try {
      const noMailbox = spawn("", { RESEARCH_ACCOUNT_EMAIL: "" });
      expect(await noMailbox.exited).not.toBe(0);
      expect(await new Response(noMailbox.stderr).text()).toMatch(/RESEARCH_ACCOUNT_EMAIL/);

      const [created, confirmed, reset] = await session([
        ["get_account", { domain: "reddit.com", register: true }],
        ["password_reset_done", { domain: "reddit.com", candidate: "0123456789abcdef" }],
        ["reset_password", { domain: "www.reddit.com" }],
      ]);
      const first = JSON.parse(created ?? "") as Login;
      expect(JSON.parse(confirmed ?? "")).toMatchObject({ saved: false, error: "candidate_mismatch" });
      const retry = JSON.parse(reset ?? "") as Login;
      expect(retry.password).toBe(first.password);
      expect(retry.candidate).toBe(first.candidate);
      const [rejected] = await session([["reset_password", { domain: "reddit.com", previous_rejected: true, rejected_candidate: first.candidate }]]);
      const fresh = JSON.parse(rejected ?? "") as Login;
      expect(fresh.password).not.toBe(first.password);
      expect(fresh.candidate).not.toBe(first.candidate);
      const [stale, againPending] = await session([
        ["reset_password", { domain: "reddit.com", previous_rejected: true, rejected_candidate: first.candidate }],
        ["reset_password", { domain: "reddit.com" }],
      ]);
      expect(JSON.parse(stale ?? "")).toMatchObject({ saved: false, error: "candidate_mismatch" });
      expect(JSON.parse(againPending ?? "")).toMatchObject({ password: fresh.password, candidate: fresh.candidate });
      const [registered] = await session([["password_reset_done", { domain: "reddit.com", candidate: first.candidate }]]);
      expect(JSON.parse(registered ?? "")).toMatchObject({ saved: false, error: "candidate_mismatch" });

      const [before, done, after, again] = await session([
        ["get_account", { domain: "reddit.com" }],
        ["password_reset_done", { domain: "reddit.com", candidate: fresh.candidate }],
        ["get_account", { domain: "reddit.com" }],
        ["password_reset_done", { domain: "reddit.com", candidate: fresh.candidate }],
      ]);
      expect(JSON.parse(before ?? "")).toMatchObject({ existing: false, pending_password: fresh.password, pending_candidate: fresh.candidate });
      expect(JSON.parse(done ?? "")).toEqual({ saved: true, domain: "reddit.com", email: "research@example.com" });
      const saved = JSON.parse(after ?? "") as Record<string, unknown>;
      expect(saved["password"]).toBe(fresh.password);
      expect(saved["pending_password"]).toBeUndefined();
      expect(again).toMatch(/call reset_password/);
      expect(appVersion()).toBe(999);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps one login per website through the MCP server, refuses job portals and never hands one site's password to another", async () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-any-site-"));
    const { appVersion, session } = accountServer(dir);
    const rows = () => {
      const db = connectDatabase(join(dir, "research-accounts.db"), "readonly");
      const all = db.query<{ domain: string }, []>("SELECT domain FROM accounts UNION ALL SELECT domain FROM password_resets ORDER BY domain").all();
      db.close();
      return all.map(row => row.domain);
    };
    try {
      const [canvaUp, vercelUp, instaUp, twitterUp] = (
        await session([
          ["get_account", { domain: "canva.com", register: true }],
          ["get_account", { domain: "https://a.vercel.app/home", register: true }],
          ["get_account", { domain: "m.instagram.com", register: true }],
          ["get_account", { domain: "twitter.com", register: true }],
        ])
      ).map(text => JSON.parse(text) as Login);
      const [canvaDone, vercelDone, instaDone, xDone] = (
        await session([
          ["password_reset_done", { domain: "canva.com", candidate: canvaUp?.candidate }],
          ["password_reset_done", { domain: "a.vercel.app", candidate: vercelUp?.candidate }],
          ["password_reset_done", { domain: "instagram.com", candidate: instaUp?.candidate }],
          ["password_reset_done", { domain: "x.com", candidate: twitterUp?.candidate }],
        ])
      ).map(text => JSON.parse(text) as unknown);
      expect(canvaDone).toEqual({ saved: true, domain: "canva.com", email: "research@example.com" });
      expect(vercelDone).toEqual({ saved: true, domain: "a.vercel.app", email: "research@example.com" });
      expect(instaDone).toEqual({ saved: true, domain: "instagram.com", email: "research@example.com" });
      expect(xDone).toEqual({ saved: true, domain: "x.com", email: "research@example.com" });

      const [canva, www, login, other, otherUp, insta] = await session([
        ["get_account", { domain: "canva.com" }],
        ["get_account", { domain: "www.canva.com" }],
        ["get_account", { domain: "login.canva.com" }],
        ["get_account", { domain: "b.vercel.app" }],
        ["get_account", { domain: "b.vercel.app", register: true }],
        ["get_account", { domain: "www.instagram.com" }],
      ]);
      const canvaPassword = canvaUp?.password ?? "";
      const vercelPassword = vercelUp?.password ?? "";
      expect(JSON.parse(canva ?? "")).toEqual({ email: "research@example.com", password: canvaPassword, existing: true });
      expect(JSON.parse(www ?? "")).toEqual({ email: "research@example.com", password: canvaPassword, existing: true });
      expect(JSON.parse(login ?? "")).toMatchObject({ existing: false, error: "no_account_found", similar: ["canva.com"] });
      expect(JSON.parse(login ?? "")).not.toHaveProperty("password");
      expect(login).toMatch(/same website/);
      expect(login).not.toContain(canvaPassword);
      expect(JSON.parse(other ?? "")).toMatchObject({ existing: false, similar: ["a.vercel.app"] });
      expect(other).not.toContain(vercelPassword);
      const fresh = JSON.parse(otherUp ?? "") as Login;
      expect(fresh.password).toBeTruthy();
      expect(fresh.password).not.toBe(vercelPassword);
      expect(otherUp).not.toContain(vercelPassword);
      expect(JSON.parse(insta ?? "")).toMatchObject({ existing: true, password: instaUp?.password });
      expect(rows()).toEqual(["a.vercel.app", "b.vercel.app", "canva.com", "instagram.com", "x.com"]);

      const portals = [
        "boards.greenhouse.io/acme",
        "https://boards.greenhouse.io",
        "job-boards.greenhouse.io",
        "acme.wd5.myworkdayjobs.com",
        "myworkdayjobs.com",
        "https://acme.wd1.myworkdaysite.com/recruiting/acme/jobs",
        "acme.wd1.myworkdaysite.com",
        "jobs.lever.co",
        "career4.successfactors.com",
      ];
      const refused = await session(
        portals.flatMap(domain => [
          ["get_account", { domain, register: true }],
          ["reset_password", { domain }],
        ]),
      );
      for (const text of refused) expect(text).toMatch(/^ERROR: .*job application portal.*app\.db/);
      expect(rows()).toEqual(["a.vercel.app", "b.vercel.app", "canva.com", "instagram.com", "x.com"]);
      expect(appVersion()).toBe(999);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("several accounts on one site through the MCP server", () => {
  const site = "instagram.com";
  const account = "reelish";
  const parse = (text: string | undefined) => JSON.parse(text ?? "") as Login & Record<string, unknown>;
  const withServer = async (body: (server: ReturnType<typeof accountServer>, dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-multi-account-"));
    try {
      await body(accountServer(dir), dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("keeps labelled and unlabelled logins apart from sign-up to reset, and lists the labels", () =>
    withServer(async ({ session }) => {
      const [mainUp, labelUp] = (
        await session([
          ["get_account", { domain: site, register: true }],
          ["get_account", { domain: "https://www.instagram.com/accounts/login/", account, register: true }],
        ])
      ).map(parse);
      expect(mainUp?.["email"]).toBe("research@example.com");
      expect(labelUp?.["email"]).toBe("research+reelish@example.com");
      expect(labelUp?.password).not.toBe(mainUp?.password);
      expect(labelUp).not.toHaveProperty("similar");

      // Neither round's candidate can save into the other account.
      const [crossMain, crossLabel, labelDone, mainPending, labelSaved, mainDone] = (
        await session([
          ["password_reset_done", { domain: site, candidate: labelUp?.candidate }],
          ["password_reset_done", { domain: site, account, candidate: mainUp?.candidate }],
          ["password_reset_done", { domain: site, account, candidate: labelUp?.candidate }],
          ["get_account", { domain: site }],
          ["get_account", { domain: site, account }],
          ["password_reset_done", { domain: site, candidate: mainUp?.candidate }],
        ])
      ).map(parse);
      expect(crossMain).toMatchObject({ saved: false, error: "candidate_mismatch" });
      expect(crossLabel).toMatchObject({ saved: false, error: "candidate_mismatch" });
      expect(labelDone as unknown).toEqual({ saved: true, domain: site, account, email: "research+reelish@example.com" });
      expect(mainPending).toMatchObject({ existing: false, pending_password: mainUp?.password, other_accounts: [account] });
      expect(labelSaved as unknown).toEqual({ email: "research+reelish@example.com", password: labelUp?.password, existing: true });
      expect(mainDone as unknown).toEqual({ saved: true, domain: site, email: "research@example.com" });

      // A reset of one, confirmed, leaves the other as it was; then the other way round.
      const [labelReset, mainDuring] = (
        await session([
          ["reset_password", { domain: site, account }],
          ["get_account", { domain: site }],
        ])
      ).map(parse);
      expect(labelReset?.["email"]).toBe("research+reelish@example.com");
      const main = { email: "research@example.com", password: mainUp?.password, existing: true, other_accounts: [account] };
      expect(mainDuring as unknown).toEqual(main);
      const [, mainAfter, labelAfter, mainReset, labelDuring] = (
        await session([
          ["password_reset_done", { domain: site, account, candidate: labelReset?.candidate }],
          ["get_account", { domain: site }],
          ["get_account", { domain: site, account }],
          ["reset_password", { domain: site }],
          ["get_account", { domain: site, account }],
        ])
      ).map(parse);
      expect(mainAfter as unknown).toEqual(main);
      const label = { email: "research+reelish@example.com", password: labelReset?.password, existing: true };
      expect(labelAfter as unknown).toEqual(label);
      expect(mainReset).toMatchObject({ email: "research@example.com" });
      expect(labelDuring as unknown).toEqual(label);

      // Another host of the same site is told of both, by name; a label on it is still another site's account.
      const [similar, unknown] = await session([
        ["get_account", { domain: "canva.com", account: "team", register: true }],
        ["get_account", { domain: "login.canva.com" }],
      ]);
      expect(parse(similar)["email"]).toBe("research+team@example.com");
      expect(parse(unknown)["similar"]).toEqual(["canva.com (account: team)"]);
      expect(unknown).not.toContain(parse(similar).password);
    }));

  it("a lookup of an unconfirmed sign-up names the email it was handed out for", () =>
    withServer(async ({ session }) => {
      const [up, lookup] = (
        await session([
          ["get_account", { domain: site, account, register: true }],
          ["get_account", { domain: site, account }],
        ])
      ).map(parse);
      expect(lookup).toMatchObject({ existing: false, pending_email: "research+reelish@example.com", pending_password: up?.password });
    }));

  it("refuses a bad label in every tool and stores nothing", () =>
    withServer(async ({ session }, dir) => {
      const bad = ["", "Reelish", "a b", "a#b", "a+b", "x".repeat(25), "é", 7, null];
      const answers = await session(
        bad.flatMap(label => [
          ["get_account", { domain: site, account: label, register: true }] as [string, Record<string, unknown>],
          ["reset_password", { domain: site, account: label }] as [string, Record<string, unknown>],
          ["password_reset_done", { domain: site, account: label, candidate: "x" }] as [string, Record<string, unknown>],
        ]),
      );
      expect(answers).toHaveLength(bad.length * 3);
      for (const text of answers) expect(text).toMatch(/^ERROR: account must be a/);
      const store = connectDatabase(join(dir, "research-accounts.db"), "readonly");
      expect(savedSites(store)).toEqual([]);
      store.close();
    }));

  it("a null label neither reads nor resets the site's main login", () =>
    withServer(async ({ session }) => {
      const [up] = (await session([["get_account", { domain: site, register: true }]])).map(parse);
      await session([["password_reset_done", { domain: site, candidate: up?.candidate }]]);
      const [read, reset, main] = await session([
        ["get_account", { domain: site, account: null }],
        ["reset_password", { domain: site, account: null }],
        ["get_account", { domain: site }],
      ]);
      for (const text of [read, reset]) expect(text).toBe("ERROR: account must be a string");
      expect(parse(main) as unknown).toEqual({ email: "research@example.com", password: up?.password, existing: true });
    }));

  it("refuses to sign up a labelled account when the mailbox cannot be plus-addressed, but still reads a stored one", () =>
    withServer(async ({ session }) => {
      const [up] = (await session([["get_account", { domain: site, account, register: true }]])).map(parse);
      await session([["password_reset_done", { domain: site, account, candidate: up?.candidate }]]);
      for (const [mailbox, fresh] of [
        ["no-at-sign", "canva.com"],
        ["research+x@example.com", "figma.com"],
      ] as const) {
        const [stored, storedReset, other, otherReset, main] = await session(
          [
            ["get_account", { domain: site, account }],
            ["reset_password", { domain: site, account }],
            ["get_account", { domain: site, account: "other", register: true }],
            ["reset_password", { domain: site, account: "other" }],
            ["get_account", { domain: fresh, register: true }],
          ],
          mailbox,
        );
        expect(parse(stored)).toMatchObject({ existing: true, password: up?.password });
        expect(parse(storedReset)["email"]).toBe("research+reelish@example.com");
        for (const text of [other, otherReset]) expect(text).toMatch(/^ERROR: .*cannot be plus-addressed/);
        expect(parse(main)["email"]).toBe(mailbox);
      }
    }));

  const brand = "brand@example.com";
  for (const label of [undefined, account])
    it(`signs up with a custom email and keeps it through save, lookup and reset (${label ?? "main login"})`, () =>
      withServer(async ({ session }) => {
        const who = { domain: "facebook.com", ...(label ? { account: label } : {}) };
        const [up, again, lookup, longer] = (
          await session([
            ["get_account", { ...who, register: true, email: brand }],
            ["get_account", { ...who, register: true }],
            ["get_account", who],
            ["get_account", { ...who, register: true, email: "Brand@example.com", password_min: 20 }],
          ])
        ).map(parse);
        expect(up).toMatchObject({ email: brand, existing: false, saved: false });
        expect(again).toMatchObject({ email: brand, password: up?.password, candidate: up?.candidate });
        expect(lookup).toMatchObject({ existing: false, pending_email: brand, pending_password: up?.password });
        expect(longer?.["email"]).toBe(brand);
        expect(longer?.password).toHaveLength(20);

        const [done, stored, same, reset] = (
          await session([
            ["password_reset_done", { ...who, candidate: longer?.candidate }],
            ["get_account", who],
            ["get_account", { ...who, register: true, email: brand }],
            ["reset_password", who],
          ])
        ).map(parse);
        expect(done as unknown).toEqual({ saved: true, ...who, email: brand });
        expect(stored as unknown).toEqual({ email: brand, password: longer?.password, existing: true });
        expect(same as unknown).toEqual(stored as unknown);
        expect(reset?.["email"]).toBe(brand);
        const [resetDone] = (await session([["password_reset_done", { ...who, candidate: reset?.candidate }]])).map(parse);
        expect(resetDone).toMatchObject({ saved: true, email: brand });
      }));

  it("marks a sign-up no password can fit and a save with a stale candidate as failed calls", () =>
    withServer(async ({ spawn }) => {
      const call = async (name: string, args: Record<string, unknown>) => {
        const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
        const child = spawn(input + "\n", { RESEARCH_ACCOUNT_EMAIL: "research@example.com" });
        const { result } = JSON.parse(await new Response(child.stdout).text()) as { result: { content: { text: string }[]; isError?: boolean } };
        return { isError: result.isError, ...parse(result.content[0]?.text) };
      };
      const signUp = { domain: site, register: true, email: brand };
      expect(await call("get_account", { ...signUp, password_max: 3 })).toMatchObject({ isError: true, error: "password_rule_unsatisfiable" });
      expect((await call("get_account", { domain: site })).isError).toBeUndefined();
      expect((await call("get_account", signUp)).isError).toBeUndefined();
      const stale = await call("password_reset_done", { domain: site, candidate: "0123456789abcdef" });
      expect(stale).toMatchObject({ isError: true, saved: false, error: "candidate_mismatch" });
    }));

  it("reset_password keeps the custom email another server registers while it waits for the database", () =>
    withServer(async ({ session }, dir) => {
      const [up] = (await session([["get_account", { domain: site, register: true, email: brand }]])).map(parse);
      const store = connectDatabase(join(dir, "research-accounts.db"), "create");
      try {
        // Put the sign-up back inside a write transaction that is still open when reset_password starts.
        store.run("CREATE TEMP TABLE sign_up AS SELECT * FROM password_resets");
        store.run("DELETE FROM password_resets");
        store.run("BEGIN IMMEDIATE");
        store.run("INSERT INTO password_resets SELECT * FROM sign_up");
        const waiting = session([["reset_password", { domain: site }]]);
        await Bun.sleep(3000); // long enough for the server to start and reach the lock, within its busy timeout
        store.run("COMMIT");
        const [reset] = (await waiting).map(parse);
        expect(reset).toMatchObject({ email: brand, password: up?.password, candidate: up?.candidate });
      } finally {
        store.close();
      }
      const [done] = (await session([["password_reset_done", { domain: site, candidate: up?.candidate }]])).map(parse);
      expect(done).toMatchObject({ saved: true, email: brand });
    }));

  it("refuses another email for a pending or stored login, and a bad or misplaced one, and changes nothing", () =>
    withServer(async ({ session }, dir) => {
      const rows = () => {
        const store = connectDatabase(join(dir, "research-accounts.db"), "readonly");
        const all = [store.query("SELECT * FROM accounts").all(), store.query("SELECT * FROM password_resets").all()];
        store.close();
        return all;
      };
      const register = (email: unknown, domain = site): [string, Record<string, unknown>] => ["get_account", { domain, register: true, email }];
      const [up] = (await session([["get_account", { domain: site, register: true }]])).map(parse);
      const pending = rows();
      const [whilePending] = await session([register(brand)]);
      expect(whilePending).toMatch(/^ERROR: email_mismatch: .*research@example\.com/);
      expect(rows()).toEqual(pending);

      await session([["password_reset_done", { domain: site, candidate: up?.candidate }]]);
      const saved = rows();
      const [whileStored, breaksRule] = await session([register(brand), ["get_account", { domain: site, register: true, email: brand, password_min: 30 }]]);
      for (const text of [whileStored, breaksRule]) expect(text).toMatch(/^ERROR: email_mismatch: /);

      const bad = ["", "brand", "a@b@example.com", "br and@example.com", " brand@example.com", "Brand <brand@example.com>", "@example.com", "brand@", null, 7];
      for (const text of await session(bad.map(email => register(email, "canva.com")))) expect(text).toMatch(/^ERROR: .*email must be/);
      const [lookup, portal] = await session([["get_account", { domain: "canva.com", email: brand }], register(brand, "jobs.lever.co/acme")]);
      expect(lookup).toMatch(/^ERROR: email is only for register:true/);
      expect(portal).toMatch(/^ERROR: .*job application portal/);
      expect(rows()).toEqual(saved);
    }));
});

describe("show-account", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-show-account-"));
    const path = join(dir, "research-accounts.db");
    const store = researchAccountStore(path);
    const up = JSON.parse(resolveAccount("canva.com", "research@example.com", true, {}, store)) as Login;
    finishPasswordReset("canva.com", up.candidate, "research@example.com", store);
    const pending = JSON.parse(resolveAccount("example.org", "research@example.com", true, {}, store)) as Login;
    store.close();
    const lines: string[] = [];
    const options = (clipboard: string[]) => ({ path, clipboard, out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) });
    return { dir, path, saved: up.password, pending: pending.password, lines, options };
  };
  // A clipboard command that writes what it is given on stdin to a file.
  const fakeClip = (dir: string) => {
    const script = join(dir, "clip.ts");
    writeFileSync(script, `import { readFileSync, writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], readFileSync(0));\n`);
    return { command: [process.execPath, script, join(dir, "clipboard.txt")], copied: () => readFileSync(join(dir, "clipboard.txt"), "utf8") };
  };

  it("lists the sites, emails and states without any password", () => {
    const s = setup();
    try {
      expect(showAccount([], s.options(["unused"]))).toBe(0);
      expect(s.lines).toEqual(["canva.com\tresearch@example.com\t已保存", "example.org\tresearch@example.com\t待确认"]);
      expect(s.lines.join("\n")).not.toContain(s.saved);
      expect(s.lines.join("\n")).not.toContain(s.pending);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  it("lists a database from before pending passwords kept their email", () => {
    const s = setup();
    try {
      const old = researchAccountStore(s.path);
      old.run("ALTER TABLE password_resets DROP COLUMN email");
      old.close();
      expect(showAccount([], s.options(["unused"]))).toBe(0);
      expect(s.lines).toEqual(["canva.com\tresearch@example.com\t已保存", "example.org\t?\t待确认"]);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  it("copies a site's password through the clipboard command's stdin and only says so", () => {
    const s = setup();
    const clip = fakeClip(s.dir);
    try {
      expect(showAccount(["https://www.canva.com/login"], s.options(clip.command))).toBe(0);
      expect(clip.copied()).toBe(s.saved);
      expect(s.lines).toEqual(["已复制 canva.com 的密码。"]);
      expect(showAccount(["example.org"], s.options(clip.command))).toBe(0);
      expect(clip.copied()).toBe(s.pending);
      expect(s.lines.join("\n")).not.toContain(s.saved);
      expect(s.lines.join("\n")).not.toContain(s.pending);
      expect(s.lines[1]).toMatch(/^已复制 example\.org .*待确认/);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  it("lists a labelled login by domain and label, and copies the one asked for", () => {
    const s = setup();
    const clip = fakeClip(s.dir);
    try {
      const store = researchAccountStore(s.path);
      const up = JSON.parse(resolveAccount("canva.com", "research+team@example.com", true, {}, store, "team")) as Login;
      store.close();
      expect(showAccount([], s.options(["unused"]))).toBe(0);
      expect(s.lines).toEqual([
        "canva.com\tresearch@example.com\t已保存",
        "canva.com (account: team)\tresearch+team@example.com\t待确认",
        "example.org\tresearch@example.com\t待确认",
      ]);
      expect(showAccount(["canva.com", "team"], s.options(clip.command))).toBe(0);
      expect(clip.copied()).toBe(up.password);
      expect(showAccount(["canva.com"], s.options(clip.command))).toBe(0);
      expect(clip.copied()).toBe(s.saved);
      expect(showAccount(["canva.com", "nobody"], s.options(["unused"]))).toBe(1);
      expect(showAccount(["canva.com", "Team"], s.options(["unused"]))).toBe(1);
      expect(s.lines[5]).toMatch(/没有 canva\.com \(account: nobody\) 的登录/);
      expect(s.lines.join("\n")).not.toContain(up.password);
      expect(s.lines.join("\n")).not.toContain(s.saved);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  it("fails without claiming a copy when the clipboard command fails, and exits non-zero for an unknown site or no database", () => {
    const s = setup();
    try {
      expect(showAccount(["canva.com"], s.options([process.execPath, "--eval", "process.exit(3)"]))).not.toBe(0);
      expect(showAccount(["canva.com"], s.options([join(s.dir, "no-such-clip.exe")]))).not.toBe(0);
      expect(showAccount(["unknown.example"], s.options(["unused"]))).not.toBe(0);
      expect(s.lines.join("\n")).not.toMatch(/已复制/);
      expect(s.lines.join("\n")).not.toContain(s.saved);
      expect(s.lines[0]).toMatch(/复制失败/);
      expect(s.lines[2]).toMatch(/没有 unknown\.example 的登录/);
      const missing = join(s.dir, "none", "research-accounts.db");
      expect(showAccount([], { ...s.options(["unused"]), path: missing })).toBe(1);
      expect(existsSync(missing)).toBe(false);
      expect(s.lines[3]).toMatch(/不存在/);
      for (const input of ["https://user:dummy-secret@[invalid", "https://user:dummy-secret@canva.com"]) {
        expect(showAccount([input], s.options(["unused"]))).toBe(1);
      }
      expect(s.lines.length).toBe(6);
      expect(s.lines.join("\n")).not.toContain("dummy-secret");
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

describe("siteDomain", () => {
  it("drops the DNS root dot before keying a site or spotting a job portal", () => {
    expect(siteDomain("reddit.com.")).toBe("reddit.com");
    expect(siteDomain("https://www.reddit.com./")).toBe("reddit.com");
    expect(siteDomain("www.canva.com.")).toBe("canva.com");
    expect(() => siteDomain("boards.greenhouse.io./x")).toThrow(/job application portal/);
    expect(() => siteDomain("acme.wd5.myworkdayjobs.com.")).toThrow(/job application portal/);
  });

  it("never repeats a URL it refuses, which may carry a password", () => {
    for (const input of ["https://user:dummy-secret@[invalid", "https://user:dummy-secret@canva.com"]) {
      let message = "";
      try {
        siteDomain(input);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("dummy-secret");
      expect(message).not.toContain("@");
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
    assert.deepEqual(JSON.parse(finishPasswordReset("ok.wd1.myworkdayjobs.com", offered.candidate, "app@example.com")), { saved: true, domain: "ok.wd1.myworkdayjobs.com", email: "app@example.com" });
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
      finishPasswordReset("x.com", offered["candidate"] as string, "r@example.com", store);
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
    expect(message).toMatch(/Cannot decrypt the stored password for acme\.example: the key \(AUTO_APPLY_SECRET_KEY or .*secret-key\.dpapi\)/);
    expect(message).not.toContain("Hunter2");
    expect(() => decryptPassword(a.slice(0, 12), "acme.example", k)).toThrow(/Cannot decrypt/);
    expect(decryptPassword("plain-text", "acme.example", k)).toBe("plain-text"); // a value stored before encryption still reads
  });

  it("keeps only ciphertext in the columns and the file, no key in the data folder, and reads the plain value back", () => {
    scenario(`
    const { readFileSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const created = register("acme.wd5.myworkdayjobs.com");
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
    const { readdirSync } = await import("node:fs");
    assert.deepEqual(readdirSync(process.env.AUTO_APPLY_DATA).filter(f => /key/i.test(f)), [], "the key is never kept beside the databases");
    const events = JSON.stringify(db.query("SELECT * FROM events").all());
    assert.ok(!events.includes(created.password) && !events.includes("Reset-secret"));
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const file = readFileSync(join(process.env.AUTO_APPLY_DATA, "app.db")).toString("latin1");
    assert.ok(!file.includes(created.password) && !file.includes("Reset-secret"), "the database file holds no plain password");
  `);
  });

  it("refuses to read the passwords under a different key", () => {
    scenario(
      `register("acme.wd5.myworkdayjobs.com");`,
      `
    process.env.AUTO_APPLY_SECRET_KEY = "${"ab".repeat(32)}";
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

      expect(migrate(old).map(m => m.name)).toEqual([
        "encrypt passwords",
        "outreach person ids",
        "password reset email",
        "stats indexes",
        "outreach stale marks",
        "referral network time",
        "referral empty network time",
        "questionnaire tries",
        "step links",
      ]);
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
      startPasswordReset("reddit.com", "research-reset-2", "r@example.com", store);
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

// Key tests run in a process of their own with no AUTO_APPLY_SECRET_KEY and a temporary %APPDATA%, so the
// owner's DPAPI key is never read or written.
function keyScenario(...bodies: string[]) {
  const root = mkdtempSync(join(tmpdir(), "auto-apply-key-"));
  const data = join(root, "data");
  const appdata = join(root, "appdata");
  mkdirSync(data);
  mkdirSync(appdata);
  const head = `
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { accountsKey, encryptPassword, secretKeyPath } from ${JSON.stringify(join(import.meta.dir, "../src/account-crypto.ts"))};
import { finishPasswordReset, researchAccountStore, resolveAccount, startPasswordReset } from ${JSON.stringify(join(import.meta.dir, "../src/accounts.ts"))};
const DATA = process.env.AUTO_APPLY_DATA;
`;
  return {
    data,
    run() {
      try {
        for (const body of bodies) {
          const child = Bun.spawnSync([process.execPath, "--eval", head + body], {
            cwd: join(import.meta.dir, ".."),
            env: { ...process.env, AUTO_APPLY_DATA: data, AUTO_APPLY_SECRET_KEY: "", APPDATA: appdata },
            stdout: "pipe",
            stderr: "pipe",
          });
          if (child.exitCode !== 0) throw new Error(`Scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

describe("the password key", () => {
  const windows = process.platform === "win32";

  it.skipIf(!windows)("moves data/accounts.key into a DPAPI-protected file outside data/, and reads it back in a new process", () => {
    const legacy = randomBytes(32);
    const s = keyScenario(
      `
    const key = accountsKey();
    assert.equal(key.toString("hex"), ${JSON.stringify(legacy.toString("hex"))});
    assert.ok(secretKeyPath().startsWith(process.env.APPDATA), "kept in %APPDATA%, not beside the databases");
    assert.ok(!existsSync(DATA + "/accounts.key"), "the plain key file is gone");
    const blob = readFileSync(secretKeyPath());
    assert.ok(!blob.includes(key), "the file holds DPAPI output, not the key");
    for (const text of [key.toString("hex"), key.toString("base64")]) assert.ok(!blob.toString("latin1").includes(text));
  `,
      `assert.equal(accountsKey().toString("hex"), ${JSON.stringify(legacy.toString("hex"))}, "a new process unprotects the same key");`,
    );
    writeFileSync(join(s.data, "accounts.key"), legacy.toString("base64") + "\n");
    s.run();
  });

  it.skipIf(!windows)("makes a new key in %APPDATA% only while no database holds an encrypted password", () => {
    keyScenario(`
    const store = researchAccountStore(DATA + "/research-accounts.db");
    const made = JSON.parse(resolveAccount("x.com", "r@example.com", true, {}, store));
    assert.ok(existsSync(secretKeyPath()));
    assert.deepEqual(readdirSync(DATA).filter(f => !f.startsWith("research-accounts.db")), []);
    assert.equal(JSON.parse(resolveAccount("x.com", "", false, {}, store)).pending_password, made.password);
  `).run();
  });

  it("refuses to read or write when the key is missing but the database holds ciphertext, and never makes a new one", () => {
    keyScenario(`
    const store = researchAccountStore(DATA + "/research-accounts.db");
    const lost = Buffer.from(${JSON.stringify(randomBytes(32).toString("hex"))}, "hex");
    store.query("INSERT INTO accounts (domain, email, password) VALUES ('x.com', 'r@example.com', ?)").run(encryptPassword("Old-login-aA1!", lost));
    store.query("INSERT INTO password_resets (domain, password) VALUES ('x.com', ?)").run(encryptPassword("Old-pending-aA1!", lost));
    const rows = () => store.query("SELECT password FROM accounts UNION ALL SELECT password FROM password_resets").all();
    const before = rows();
    assert.throws(() => resolveAccount("x.com", "", false, {}, store), /no new key is made/i);
    assert.throws(() => startPasswordReset("x.com", "New-pass-aA1!", "r@example.com", store), /no new key is made/i);
    assert.throws(() => resolveAccount("reddit.com", "r@example.com", true, {}, store), /no new key is made/i);
    assert.deepEqual(rows(), before, "nothing was overwritten");
    assert.ok(!existsSync(secretKeyPath()), "no key was made");
  `).run();
  });

  // The key file is shared by the job database and the research one: an empty database must not make a new
  // key while the other one holds passwords saved with the lost key.
  it.skipIf(!windows)("makes no new key for an empty database while the other account database holds ciphertext", () => {
    keyScenario(`
    const { Database } = await import("bun:sqlite");
    const lost = Buffer.from(${JSON.stringify(randomBytes(32).toString("hex"))}, "hex");
    const app = new Database(DATA + "/app.db");
    app.run("CREATE TABLE accounts (domain TEXT PRIMARY KEY, email TEXT NOT NULL, password TEXT NOT NULL)");
    app.run("CREATE TABLE password_resets (domain TEXT PRIMARY KEY, password TEXT NOT NULL, email TEXT, started_at TEXT NOT NULL DEFAULT (datetime('now')))");
    app.query("INSERT INTO accounts (domain, email, password) VALUES ('acme.example', 'app@example.com', ?)").run(encryptPassword("Job-login-aA1!", lost));
    const research = researchAccountStore(DATA + "/research-accounts.db");
    assert.throws(() => resolveAccount("x.com", "r@example.com", true, {}, research), /app\\.db.*no new key is made/is);
    assert.throws(() => startPasswordReset("x.com", "New-pass-aA1!", "r@example.com", research), /no new key is made/i);
    assert.ok(!existsSync(secretKeyPath()), "no key was made");
    assert.equal(research.query("SELECT COUNT(*) AS n FROM password_resets").get().n, 0);

    // The other way round: the research database holds the ciphertext, the job database is empty.
    app.run("DELETE FROM accounts");
    research.query("INSERT INTO accounts (domain, email, password) VALUES ('x.com', 'r@example.com', ?)").run(encryptPassword("Research-aA1!", lost));
    assert.throws(() => resolveAccount("acme.example", "app@example.com", true, {}, app), /research-accounts\\.db.*no new key is made/is);
    assert.ok(!existsSync(secretKeyPath()), "no key was made");
  `).run();
  });

  // Opening a database that still holds plain passwords encrypts them (migration): that must not make a new
  // key either while the other account database holds values saved with the lost one.
  it.skipIf(!windows)("makes no new key when an upgrade encrypts plain passwords while the other account database holds ciphertext", () => {
    keyScenario(`
    const { Database } = await import("bun:sqlite");
    const { connectDatabase, migrate, MIGRATIONS, RESEARCH_ACCOUNTS_MIGRATIONS } = await import(${JSON.stringify(join(import.meta.dir, "../src/schema.ts"))});
    const { rmSync } = await import("node:fs");
    const lost = Buffer.from(${JSON.stringify(randomBytes(32).toString("hex"))}, "hex");
    const app = new Database(DATA + "/app.db");
    app.run("CREATE TABLE accounts (domain TEXT PRIMARY KEY, email TEXT NOT NULL, password TEXT NOT NULL)");
    app.query("INSERT INTO accounts (domain, email, password) VALUES ('acme.example', 'app@example.com', ?)").run(encryptPassword("Job-login-aA1!", lost));
    app.close();
    const old = connectDatabase(DATA + "/research-accounts.db", "create");
    migrate(old, RESEARCH_ACCOUNTS_MIGRATIONS.slice(0, 1));
    old.run("INSERT INTO accounts (domain, email, password) VALUES ('x.com', 'r@example.com', 'Plain-research-aA1!')");
    old.close();
    assert.throws(() => researchAccountStore(DATA + "/research-accounts.db"), /app\\.db.*no new key is made/is);
    assert.ok(!existsSync(secretKeyPath()), "no key was made");

    // The other way round: the job database upgrades with plain passwords, the research one holds ciphertext.
    rmSync(DATA + "/app.db");
    const research = new Database(DATA + "/research-accounts.db");
    research.run("DELETE FROM accounts");
    research.query("INSERT INTO accounts (domain, email, password) VALUES ('x.com', 'r@example.com', ?)").run(encryptPassword("Research-aA1!", lost));
    research.close();
    const main = connectDatabase(DATA + "/app.db", "create");
    migrate(main, MIGRATIONS.slice(0, 16));
    main.run("INSERT INTO accounts (domain, email, password) VALUES ('acme.example', 'app@example.com', 'Plain-job-aA1!')");
    assert.throws(() => migrate(main), /research-accounts\\.db.*no new key is made/is);
    assert.ok(!existsSync(secretKeyPath()), "no key was made");
    main.close();
  `).run();
  });

  // Gmail's tokens are encrypted with the same key: while only they hold ciphertext, no new key is made either.
  it.skipIf(!windows)("makes no new key while only the Gmail tokens hold ciphertext, in the job database or the research token file", () => {
    keyScenario(`
    const { Database } = await import("bun:sqlite");
    const { writeFileSync, rmSync } = await import("node:fs");
    const { mayMakeKey } = await import(${JSON.stringify(join(import.meta.dir, "../src/schema.ts"))});
    const lost = Buffer.from(${JSON.stringify(randomBytes(32).toString("hex"))}, "hex");
    const app = new Database(DATA + "/app.db");
    app.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    app.query("INSERT INTO kv (key, value) VALUES ('gmail.refresh', ?)").run(encryptPassword("refresh-token-1", lost));
    assert.equal(mayMakeKey(app), false);
    const research = researchAccountStore(DATA + "/research-accounts.db");
    assert.throws(() => resolveAccount("x.com", "r@example.com", true, {}, research), /app\\.db.*no new key is made/is);
    assert.ok(!existsSync(secretKeyPath()), "no key was made");

    // The research mailbox's token file, beside the databases, counts too.
    app.run("DELETE FROM kv");
    writeFileSync(DATA + "/research-gmail-token.json", JSON.stringify({ refresh: encryptPassword("refresh-token-2", lost), address: "r@example.com" }));
    assert.throws(() => mayMakeKey(app), /research-gmail-token\\.json.*no new key is made/is);
    assert.throws(() => resolveAccount("x.com", "r@example.com", true, {}, research), /research-gmail-token\\.json.*no new key is made/is);
    assert.ok(!existsSync(secretKeyPath()), "no key was made");
  `).run();
  });

  // A token the lost key encrypted is shown as needing a reconnect, never as plain "not connected"; reconnecting
  // replaces it, and only then may a key be made (nothing else needed the lost one).
  it.skipIf(!windows)("shows Gmail as needing a reconnect when its token's key is missing, and a reconnect replaces it", () => {
    keyScenario(`
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { kvGet, kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { config, PROFILE } = await import(${JSON.stringify(join(import.meta.dir, "../src/config.ts"))});
    const gmail = await import(${JSON.stringify(join(import.meta.dir, "../src/gmail.ts"))});
    const lost = Buffer.from(${JSON.stringify(randomBytes(32).toString("hex"))}, "hex");
    const stored = encryptPassword("refresh-token-1", lost);
    kvSet("gmail.refresh", stored);
    kvSet("gmail.address", "owner@example.com");
    const status = gmail.gmailStatus();
    assert.equal(status.connected, false);
    assert.match(status.reconnect, /reconnect/i);
    assert.ok(!status.reconnect.includes("refresh-token-1"));
    await assert.rejects(gmail.search("x"), /no new key is made/i);
    assert.equal(kvGet("gmail.refresh"), stored, "the stored token is left as it was");
    assert.ok(!existsSync(secretKeyPath()), "no key was made");

    config.mailbox = "owner@example.com";
    writeFileSync(join(PROFILE, "gmail-client.json"), JSON.stringify({ installed: { client_id: "c", client_secret: "s" } }));
    globalThis.fetch = async url =>
      String(url).startsWith("https://oauth2.googleapis.com/token")
        ? Response.json({ access_token: "access-2", expires_in: 3600, refresh_token: "refresh-token-2" })
        : Response.json({ emailAddress: "owner@example.com" });
    await gmail.exchangeCode("code", new URL(gmail.authUrl()).searchParams.get("state"));
    assert.deepEqual(gmail.gmailStatus(), { connected: true, address: "owner@example.com" });
    assert.ok(kvGet("gmail.refresh").startsWith("enc1:") && !kvGet("gmail.refresh").includes("refresh-token-2"));
  `).run();
  });

  it.skipIf(!windows)("uses data/accounts.key, never a new key, when the job database holds values saved with it", () => {
    const legacy = randomBytes(32);
    const s = keyScenario(`
    const { Database } = await import("bun:sqlite");
    const legacy = Buffer.from(${JSON.stringify(legacy.toString("hex"))}, "hex");
    const app = new Database(DATA + "/app.db");
    app.run("CREATE TABLE accounts (domain TEXT PRIMARY KEY, email TEXT NOT NULL, password TEXT NOT NULL)");
    app.query("INSERT INTO accounts (domain, email, password) VALUES ('acme.example', 'app@example.com', ?)").run(encryptPassword("Job-login-aA1!", legacy));
    const research = researchAccountStore(DATA + "/research-accounts.db");
    resolveAccount("x.com", "r@example.com", true, {}, research);
    assert.equal(accountsKey().toString("hex"), legacy.toString("hex"), "the old key moved into the DPAPI file");
  `);
    writeFileSync(join(s.data, "accounts.key"), legacy.toString("base64") + "\n");
    s.run();
  });

  it("never overwrites a stored value the current key cannot read", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-wrong-key-"));
    const store = researchAccountStore(join(dir, "research-accounts.db"));
    try {
      const other = randomBytes(32);
      store.query("INSERT INTO accounts (domain, email, password) VALUES ('x.com', 'r@example.com', ?)").run(encryptPassword("Old-login-aA1!", other));
      store.query("INSERT INTO password_resets (domain, password) VALUES ('x.com', ?)").run(encryptPassword("Old-pending-aA1!", other));
      const rows = () => store.query<{ password: string }, []>("SELECT password FROM accounts UNION ALL SELECT password FROM password_resets").all();
      const before = rows();
      expect(() => startPasswordReset("x.com", "New-pass-aA1!", "r@example.com", store)).toThrow(/Cannot decrypt/);
      expect(rows()).toEqual(before);

      store.run("DELETE FROM password_resets");
      const candidate = startPasswordReset("x.com", "New-pass-aA1!", "r@example.com", store);
      expect(() => finishPasswordReset("x.com", candidate, "r@example.com", store)).toThrow(/Cannot decrypt/);
      expect(rows()[0]).toEqual(before[0]);
      expect(rows()).toHaveLength(2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still reads a login stored before encryption", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-plain-"));
    const store = researchAccountStore(join(dir, "research-accounts.db"));
    try {
      store.run("INSERT INTO accounts (domain, email, password) VALUES ('x.com', 'r@example.com', 'plain-login-aA1!')");
      expect(JSON.parse(resolveAccount("x.com", "", false, {}, store))).toMatchObject({ existing: true, password: "plain-login-aA1!" });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("password_reset_done confirms only the candidate its round was given", () => {
  it("refuses another round's candidate, so a later reset or registration is never saved by an earlier confirmation", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-candidate-"));
    const store = researchAccountStore(join(dir, "research-accounts.db"));
    const login = () => (JSON.parse(resolveAccount("x.com", "", false, {}, store)) as { password?: string }).password;
    const finish = (candidate: string) => JSON.parse(finishPasswordReset("x.com", candidate, "r@example.com", store) ?? "null") as Record<string, unknown>;
    try {
      const signUp = JSON.parse(resolveAccount("x.com", "r@example.com", true, {}, store)) as { password: string; candidate: string };
      expect(finish(signUp.candidate)).toMatchObject({ saved: true });

      // Round one's reset took effect on the site; round two then started another reset.
      const one = startPasswordReset("x.com", "Round-one-pass-aA1!", "r@example.com", store);
      const two = startPasswordReset("x.com", "Round-two-pass-aA1!", "r@example.com", store);
      expect(one).not.toBe(two);
      const refused = finish(one);
      expect(refused).toMatchObject({ saved: false, error: "candidate_mismatch" });
      expect(refused["message"]).toMatch(/reset_password/);
      expect(login()).toBe(signUp.password);
      expect(JSON.parse(resolveAccount("x.com", "", false, {}, store))).toMatchObject({ pending_password: "Round-two-pass-aA1!", pending_candidate: two });
      expect(finish(two)).toMatchObject({ saved: true });
      expect(login()).toBe("Round-two-pass-aA1!");

      // A registration with new limits replaces a reset's candidate: the reset's confirmation is refused.
      const three = startPasswordReset("x.com", "Round-three-long-pass-aA1!", "r@example.com", store);
      const register = JSON.parse(resolveAccount("x.com", "r@example.com", true, { max: 12 }, store)) as { password: string; candidate: string };
      expect(register.password).toHaveLength(12);
      expect(finish(three)).toMatchObject({ saved: false, error: "candidate_mismatch" });
      expect(login()).toBe("Round-two-pass-aA1!");
      expect(finish(register.candidate)).toMatchObject({ saved: true });
      expect(login()).toBe(register.password);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a pending password is bound to the email it was handed out for", () => {
  it("refuses a first registration's confirmation after the mailbox changed, and saves nothing under the new one", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-candidate-mail-"));
    const store = researchAccountStore(join(dir, "research-accounts.db"));
    const finish = (candidate: string, mailbox: string) =>
      JSON.parse(finishPasswordReset("x.com", candidate, mailbox, store) ?? "null") as Record<string, unknown>;
    try {
      const signUp = JSON.parse(resolveAccount("x.com", "old@example.com", true, {}, store)) as { password: string; candidate: string };
      // RESEARCH_ACCOUNT_EMAIL changed and the server restarted before the sign-up was confirmed.
      const refused = finish(signUp.candidate, "new@example.com");
      expect(refused).toMatchObject({ saved: false, error: "email_mismatch" });
      expect(refused["message"]).toContain("old@example.com");
      expect(store.query("SELECT 1 FROM accounts").get()).toBeNull();
      // A registration with the new mailbox gets a password of its own, not the old address's.
      const again = JSON.parse(resolveAccount("x.com", "new@example.com", true, {}, store)) as { password: string; candidate: string };
      expect(again.password).not.toBe(signUp.password);
      expect(finish(signUp.candidate, "old@example.com")).toMatchObject({ saved: false, error: "candidate_mismatch" });
      expect(finish(again.candidate, "new@example.com")).toEqual({ saved: true, domain: "x.com", email: "new@example.com" });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Rows kept before pending passwords recorded their email have none: the address the sign-up was made with
  // is unknown, so a first registration's row is never saved under whatever the mailbox is now.
  it("refuses a first registration's pending password kept without an email, and registers afresh", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-candidate-mail-"));
    const store = researchAccountStore(join(dir, "research-accounts.db"));
    try {
      store.query("INSERT INTO password_resets (domain, password, email) VALUES ('x.com', ?, NULL)").run(encryptPassword("Legacy-pending-aA1!"));
      const refused = JSON.parse(finishPasswordReset("x.com", candidateOf("x.com", "Legacy-pending-aA1!"), "new@example.com", store) ?? "null") as Record<
        string,
        unknown
      >;
      expect(refused).toMatchObject({ saved: false, error: "email_unknown" });
      expect(store.query("SELECT 1 FROM accounts").get()).toBeNull();
      const again = JSON.parse(resolveAccount("x.com", "new@example.com", true, {}, store)) as { password: string; candidate: string };
      expect(again.password).not.toBe("Legacy-pending-aA1!");
      expect(JSON.parse(finishPasswordReset("x.com", again.candidate, "new@example.com", store) ?? "null")).toMatchObject({
        saved: true,
        email: "new@example.com",
      });

      // A reset of a stored login is saved under that login's own email, so an old row without one still confirms.
      store
        .query("INSERT INTO password_resets (domain, password, email, started_at) VALUES ('x.com', ?, NULL, datetime('now', '+1 second'))")
        .run(encryptPassword("Legacy-reset-aA1!"));
      expect(JSON.parse(finishPasswordReset("x.com", candidateOf("x.com", "Legacy-reset-aA1!"), "other@example.com", store) ?? "null")).toEqual({
        saved: true,
        domain: "x.com",
        email: "new@example.com",
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The tenant got a login for another address after the old row was handed out: the row is not a reset of it.
  it("refuses a pending password kept without an email that is older than the tenant's login for another address", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-candidate-mail-"));
    const store = researchAccountStore(join(dir, "research-accounts.db"));
    const login = () => store.query<{ email: string; password: string }, []>("SELECT email, password FROM accounts WHERE domain = 'x.com'").get();
    try {
      store
        .query("INSERT INTO password_resets (domain, password, email, started_at) VALUES ('x.com', ?, NULL, '2026-01-01 00:00:00')")
        .run(encryptPassword("Legacy-pending-aA1!"));
      store.query("INSERT INTO accounts (domain, email, password) VALUES ('x.com', 'b@example.com', ?)").run(encryptPassword("Current-login-aA1!"));
      const before = login();
      const refused = JSON.parse(finishPasswordReset("x.com", candidateOf("x.com", "Legacy-pending-aA1!"), "b@example.com", store) ?? "null") as Record<
        string,
        unknown
      >;
      expect(refused).toMatchObject({ saved: false, error: "email_unknown" });
      expect(login()).toEqual(before);
      // A new round with the current mailbox confirms as usual.
      const candidate = startPasswordReset("x.com", "New-login-pass-aA1!", "b@example.com", store);
      expect(JSON.parse(finishPasswordReset("x.com", candidate, "b@example.com", store) ?? "null")).toEqual({
        saved: true,
        domain: "x.com",
        email: "b@example.com",
      });
      expect(login()?.password).not.toBe(before?.password);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Both times keep only the second: a row handed out in the same second as another address's login is not
  // shown to be that login's own reset.
  it("refuses a pending password kept without an email that was handed out in the same second as the tenant's login for another address", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-candidate-mail-"));
    const store = researchAccountStore(join(dir, "research-accounts.db"));
    const login = () => store.query<{ email: string; password: string }, []>("SELECT email, password FROM accounts WHERE domain = 'x.com'").get();
    try {
      store
        .query("INSERT INTO password_resets (domain, password, email, started_at) VALUES ('x.com', ?, NULL, '2026-01-01 00:00:00')")
        .run(encryptPassword("Mailbox-a-pending-aA1!"));
      store
        .query("INSERT INTO accounts (domain, email, password, created_at) VALUES ('x.com', 'b@example.com', ?, '2026-01-01 00:00:00')")
        .run(encryptPassword("Mailbox-b-login-aA1!"));
      const before = login();
      const refused = JSON.parse(finishPasswordReset("x.com", candidateOf("x.com", "Mailbox-a-pending-aA1!"), "b@example.com", store) ?? "null") as Record<
        string,
        unknown
      >;
      expect(refused).toMatchObject({ saved: false, error: "email_unknown" });
      expect(login()).toEqual(before);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves the confirmation when the mailbox is unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-candidate-mail-"));
    const store = researchAccountStore(join(dir, "research-accounts.db"));
    try {
      const signUp = JSON.parse(resolveAccount("x.com", "old@example.com", true, {}, store)) as { candidate: string };
      expect(JSON.parse(finishPasswordReset("x.com", signUp.candidate, "old@example.com", store) ?? "null")).toEqual({
        saved: true,
        domain: "x.com",
        email: "old@example.com",
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("upgrade backups", () => {
  it("replaces a half-written backup left by an interrupted upgrade, and names the backup that holds plain passwords", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-backup-"));
    const path = join(dir, "app.db");
    const old = connectDatabase(path, "create");
    try {
      migrate(old, MIGRATIONS.slice(0, 15));
      old.run("INSERT INTO accounts (domain, email, password) VALUES ('a.example', 'me@example.com', 'plain-login-1')");
      writeFileSync(backupPath(path, 15), "SQLite format 3\0 cut short");
      const applied = migrate(old);
      expect(applied.map(m => m.name)).toEqual([
        "password resets",
        "encrypt passwords",
        "outreach person ids",
        "password reset email",
        "stats indexes",
        "outreach stale marks",
        "referral network time",
        "referral empty network time",
        "questionnaire tries",
        "step links",
      ]);
      const backup = connectDatabase(backupPath(path, 15), "readonly");
      expect(backup.query("SELECT password FROM accounts").get()).toEqual({ password: "plain-login-1" });
      backup.close();
      expect(readdirSync(dir).filter(f => f.endsWith(".tmp"))).toEqual([]);
      expect(plainPasswordBackup(path, MIGRATIONS)).toBe(backupPath(path, 15));
      rmSync(backupPath(path, 15));
      expect(plainPasswordBackup(path, MIGRATIONS)).toBeNull();
    } finally {
      old.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plain password backup reminder", () => {
  it("still names the plain backup after an upgrade stopped right after the encryption step", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-backup-"));
    const path = join(dir, "app.db");
    const old = connectDatabase(path, "create");
    try {
      migrate(old, MIGRATIONS.slice(0, 15));
      old.run("INSERT INTO accounts (domain, email, password) VALUES ('a.example', 'me@example.com', 'plain-login-1')");
      const encrypt = MIGRATIONS.findIndex(m => m.up === encryptStoredPasswords) + 1;
      // The run that encrypted the passwords stopped before the later migrations and before its reminder.
      migrate(old, MIGRATIONS.slice(0, encrypt));
      const restart = migrate(old);
      expect(restart.some(m => m.up === encryptStoredPasswords)).toBe(false);
      expect(plainPasswordBackup(path, MIGRATIONS)).toBe(backupPath(path, 15));
      // A backup taken after encryption holds no plain password and is not named.
      expect(existsSync(backupPath(path, encrypt))).toBe(true);
      rmSync(backupPath(path, 15));
      expect(plainPasswordBackup(path, MIGRATIONS)).toBeNull();
      expect(existsSync(backupPath(path, encrypt))).toBe(true);
    } finally {
      old.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("research mailbox token", () => {
  it("refuses a token saved for another address than RESEARCH_ACCOUNT_EMAIL", async () => {
    const tokenFile = join(process.env["AUTO_APPLY_DATA"] ?? "", "research-gmail-token.json");
    const saved = process.env["RESEARCH_ACCOUNT_EMAIL"];
    process.env["RESEARCH_ACCOUNT_EMAIL"] = "new-research@example.com";
    try {
      writeFileSync(tokenFile, JSON.stringify({ refresh: "r", access: "a", exp: Date.now() + 3_600_000, address: "old-research@example.com" }));
      await rejects(research.searchPage("from:x"), /old-research@example\.com[\s\S]*new-research@example\.com[\s\S]*research-gmail-auth/);
      writeFileSync(tokenFile, JSON.stringify({ refresh: "r", access: "a", exp: Date.now() + 3_600_000 }));
      await rejects(research.read("1"), /research-gmail-auth/);
      delete process.env["RESEARCH_ACCOUNT_EMAIL"];
      await rejects(research.read("1"), /RESEARCH_ACCOUNT_EMAIL/);
    } finally {
      if (saved === undefined) delete process.env["RESEARCH_ACCOUNT_EMAIL"];
      else process.env["RESEARCH_ACCOUNT_EMAIL"] = saved;
      rmSync(tokenFile, { force: true });
    }
  });

  it("stores the token encrypted, and encrypts one saved in the clear when it is read", async () => {
    const tokenFile = join(process.env["AUTO_APPLY_DATA"] ?? "", "research-gmail-token.json");
    const clientFile = join(process.env["AUTO_APPLY_PROFILE"] ?? "", "gmail-client.json");
    const saved = process.env["RESEARCH_ACCOUNT_EMAIL"];
    const real = globalThis.fetch;
    process.env["RESEARCH_ACCOUNT_EMAIL"] = "research@example.com";
    writeFileSync(clientFile, JSON.stringify({ installed: { client_id: "c", client_secret: "s" } }));
    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        return Promise.resolve(
          url.startsWith("https://oauth2.googleapis.com/token")
            ? Response.json({ access_token: "access-2", expires_in: 3600, refresh_token: "refresh-2" })
            : url.endsWith("/profile")
              ? Response.json({ emailAddress: "research@example.com" })
              : Response.json({ messages: [] }),
        );
      },
      { preconnect: real.preconnect },
    );
    const stored = () => JSON.parse(readFileSync(tokenFile, "utf8")) as { refresh: string; access: string; address: string };
    try {
      writeFileSync(tokenFile, JSON.stringify({ refresh: "refresh-1", access: "access-1", exp: Date.now() + 3_600_000, address: "research@example.com" }));
      await research.searchPage("from:x");
      let t = stored();
      expect(isEncrypted(t.refresh) && isEncrypted(t.access)).toBe(true);
      expect([decryptPassword(t.refresh, "r"), decryptPassword(t.access, "a"), t.address]).toEqual(["refresh-1", "access-1", "research@example.com"]);

      await research.storeCode("code");
      t = stored();
      expect(readFileSync(tokenFile, "utf8")).not.toMatch(/refresh-2|access-2/);
      expect([decryptPassword(t.refresh, "r"), decryptPassword(t.access, "a")]).toEqual(["refresh-2", "access-2"]);
    } finally {
      globalThis.fetch = real;
      if (saved === undefined) delete process.env["RESEARCH_ACCOUNT_EMAIL"];
      else process.env["RESEARCH_ACCOUNT_EMAIL"] = saved;
      rmSync(tokenFile, { force: true });
      rmSync(clientFile, { force: true });
    }
  });

  // The token file is replaced whole: a write that stops halfway (a full disk, the process ending) leaves the
  // old file as it was, never an empty or half-written one.
  it("leaves the old token file whole when a write fails halfway", () => {
    const data = process.env["AUTO_APPLY_DATA"] ?? "";
    const tokenFile = join(data, "research-gmail-token.json");
    const before = JSON.stringify({ refresh: encryptPassword("refresh-1"), address: "research@example.com" });
    try {
      writeFileSync(tokenFile, before);
      expect(() => {
        research.replaceFile(tokenFile, JSON.stringify({ refresh: encryptPassword("refresh-2") }), (path, text) => {
          writeFileSync(path, text.slice(0, 10));
          throw new Error("ENOSPC: no space left on device");
        });
      }).toThrow("ENOSPC");
      expect(readFileSync(tokenFile, "utf8")).toBe(before);
      expect(readdirSync(data).filter(name => name.startsWith("research-gmail-token.json."))).toEqual([]);
      research.replaceFile(tokenFile, "{}");
      expect(readFileSync(tokenFile, "utf8")).toBe("{}");

      // Another process replaces the file while this one writes its draft: the draft is not renamed over it.
      const newer = JSON.stringify({ refresh: encryptPassword("refresh-3") });
      const replaced = research.replaceFile(
        tokenFile,
        JSON.stringify({ refresh: encryptPassword("refresh-old") }),
        (path, text) => {
          writeFileSync(path, text);
          writeFileSync(tokenFile, newer);
        },
        "{}",
      );
      expect(replaced).toBe(false);
      expect(readFileSync(tokenFile, "utf8")).toBe(newer);
      expect(readdirSync(data).filter(name => name.startsWith("research-gmail-token.json."))).toEqual([]);
    } finally {
      rmSync(tokenFile, { force: true });
    }
  });

  // Another process may reconnect while a refresh is out, or while a plain file is read: its new token stays,
  // and the answer for the old refresh token is not written over it.
  it("never writes an old refresh token back over a newer one, and keeps plain tokens working while the key cannot be read", async () => {
    const tokenFile = join(process.env["AUTO_APPLY_DATA"] ?? "", "research-gmail-token.json");
    const clientFile = join(process.env["AUTO_APPLY_PROFILE"] ?? "", "gmail-client.json");
    const saved = process.env["RESEARCH_ACCOUNT_EMAIL"];
    const key = process.env["AUTO_APPLY_SECRET_KEY"];
    const real = globalThis.fetch;
    process.env["RESEARCH_ACCOUNT_EMAIL"] = "research@example.com";
    writeFileSync(clientFile, JSON.stringify({ installed: { client_id: "c", client_secret: "s" } }));
    const bearers: (string | null)[] = [];
    let reconnectDuringRefresh = false;
    globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.startsWith("https://oauth2.googleapis.com/token")) {
          if (reconnectDuringRefresh)
            writeFileSync(
              tokenFile,
              JSON.stringify({
                refresh: encryptPassword("refresh-2"),
                access: encryptPassword("access-2"),
                exp: Date.now() + 3_600_000,
                address: "research@example.com",
              }),
            );
          return Promise.resolve(Response.json({ access_token: "access-old", expires_in: 3600 }));
        }
        bearers.push(new Headers(init?.headers).get("authorization"));
        return Promise.resolve(Response.json({ messages: [] }));
      },
      { preconnect: real.preconnect },
    );
    const stored = () => JSON.parse(readFileSync(tokenFile, "utf8")) as { refresh: string; access: string };
    const plain = JSON.stringify({ refresh: "refresh-1", access: "access-1", exp: Date.now() + 3_600_000, address: "research@example.com" });
    try {
      // The key cannot be read on the first read: the plain token is used, and encrypted on a later read.
      writeFileSync(tokenFile, plain);
      process.env["AUTO_APPLY_SECRET_KEY"] = "not-a-key";
      await research.searchPage("from:x");
      expect(readFileSync(tokenFile, "utf8")).toBe(plain);
      process.env["AUTO_APPLY_SECRET_KEY"] = key;
      await research.searchPage("from:x");
      expect(isEncrypted(stored().refresh)).toBe(true);
      expect(bearers).toEqual(["Bearer access-1", "Bearer access-1"]);

      // A reconnect lands while the refresh for the old token is out.
      bearers.length = 0;
      writeFileSync(tokenFile, JSON.stringify({ refresh: "refresh-1", address: "research@example.com" }));
      reconnectDuringRefresh = true;
      await research.searchPage("from:x");
      expect([decryptPassword(stored().refresh, "r"), decryptPassword(stored().access, "a")]).toEqual(["refresh-2", "access-2"]);
      expect(bearers).toEqual(["Bearer access-2"]);
      reconnectDuringRefresh = false;

      // A plain refresh token with no access token while the key cannot be read: the new access token is used
      // without being saved, and the file stays as it was.
      bearers.length = 0;
      const refreshOnly = JSON.stringify({ refresh: "refresh-1", address: "research@example.com" });
      writeFileSync(tokenFile, refreshOnly);
      process.env["AUTO_APPLY_SECRET_KEY"] = "not-a-key";
      await research.searchPage("from:x");
      expect(readFileSync(tokenFile, "utf8")).toBe(refreshOnly);
      process.env["AUTO_APPLY_SECRET_KEY"] = key;
      expect(bearers).toEqual(["Bearer access-old"]);

      // An access token the key cannot open, beside a plain refresh token: it is dropped and a new one fetched.
      bearers.length = 0;
      writeFileSync(
        tokenFile,
        JSON.stringify({
          refresh: "refresh-1",
          access: encryptPassword("access-1", randomBytes(32)),
          exp: Date.now() + 3_600_000,
          address: "research@example.com",
        }),
      );
      await research.searchPage("from:x");
      expect(bearers).toEqual(["Bearer access-old"]);
      expect([decryptPassword(stored().refresh, "r"), decryptPassword(stored().access, "a")]).toEqual(["refresh-1", "access-old"]);
    } finally {
      globalThis.fetch = real;
      process.env["AUTO_APPLY_SECRET_KEY"] = key;
      if (saved === undefined) delete process.env["RESEARCH_ACCOUNT_EMAIL"];
      else process.env["RESEARCH_ACCOUNT_EMAIL"] = saved;
      rmSync(tokenFile, { force: true });
      rmSync(clientFile, { force: true });
    }
  });

  // While the key stays unreadable, the new access token is kept in memory only, so reading mail message by
  // message does not refresh each time; it lasts until a minute before it expires, and gives way to a reconnect.
  it("keeps a new research access token it cannot save in memory until it expires, and only for the file it came from", async () => {
    const tokenFile = join(process.env["AUTO_APPLY_DATA"] ?? "", "research-gmail-token.json");
    const clientFile = join(process.env["AUTO_APPLY_PROFILE"] ?? "", "gmail-client.json");
    const saved = process.env["RESEARCH_ACCOUNT_EMAIL"];
    const key = process.env["AUTO_APPLY_SECRET_KEY"];
    const real = globalThis.fetch;
    const now = Date.now;
    let clock = now();
    process.env["RESEARCH_ACCOUNT_EMAIL"] = "research@example.com";
    writeFileSync(clientFile, JSON.stringify({ installed: { client_id: "c", client_secret: "s" } }));
    let refreshes = 0;
    const bearers: (string | null)[] = [];
    globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.startsWith("https://oauth2.googleapis.com/token"))
          return Promise.resolve(Response.json({ access_token: `memory-${++refreshes}`, expires_in: 3600 }));
        bearers.push(new Headers(init?.headers).get("authorization"));
        return Promise.resolve(Response.json({ messages: [] }));
      },
      { preconnect: real.preconnect },
    );
    const refreshOnly = JSON.stringify({ refresh: "memory-refresh-1", address: "research@example.com" });
    try {
      writeFileSync(tokenFile, refreshOnly);
      process.env["AUTO_APPLY_SECRET_KEY"] = "not-a-key";
      Date.now = () => clock;
      await research.searchPage("from:x");
      await research.searchPage("from:x");
      expect(bearers).toEqual(["Bearer memory-1", "Bearer memory-1"]);
      expect(readFileSync(tokenFile, "utf8")).toBe(refreshOnly);
      // A minute before it expires, it is fetched again.
      clock += 3_540_000;
      await research.searchPage("from:x");
      expect(bearers.at(-1)).toBe("Bearer memory-2");
      // A reconnect wrote another token: the one kept for the old file is not used.
      writeFileSync(tokenFile, JSON.stringify({ refresh: "memory-refresh-2", address: "research@example.com" }));
      await research.searchPage("from:x");
      expect(bearers.at(-1)).toBe("Bearer memory-3");
      // With the token file gone, the mailbox is not connected, whatever is kept in memory.
      rmSync(tokenFile, { force: true });
      await rejects(research.searchPage("from:x"), /not connected/);
      expect(refreshes).toBe(3);
    } finally {
      Date.now = now;
      globalThis.fetch = real;
      process.env["AUTO_APPLY_SECRET_KEY"] = key;
      if (saved === undefined) delete process.env["RESEARCH_ACCOUNT_EMAIL"];
      else process.env["RESEARCH_ACCOUNT_EMAIL"] = saved;
      rmSync(tokenFile, { force: true });
      rmSync(clientFile, { force: true });
    }
  });

  // Google not answering a refresh gives up after 30 seconds like a failed refresh, and the file stays as it was.
  it("gives up on a research token refresh Google never answers after 30 seconds, leaving the token file as it was", async () => {
    const tokenFile = join(process.env["AUTO_APPLY_DATA"] ?? "", "research-gmail-token.json");
    const clientFile = join(process.env["AUTO_APPLY_PROFILE"] ?? "", "gmail-client.json");
    const saved = process.env["RESEARCH_ACCOUNT_EMAIL"];
    const real = globalThis.fetch;
    process.env["RESEARCH_ACCOUNT_EMAIL"] = "research@example.com";
    writeFileSync(clientFile, JSON.stringify({ installed: { client_id: "c", client_secret: "s" } }));
    const timers: { ms: number; fire: () => void }[] = [];
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      const c = new AbortController();
      timers.push({
        ms,
        fire: () => {
          c.abort(new DOMException("The operation timed out.", "TimeoutError"));
        },
      });
      return c.signal;
    });
    globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (!url.startsWith("https://oauth2.googleapis.com/token")) return Promise.resolve(Response.json({ messages: [] }));
        const signal = init?.signal;
        if (!signal) return Promise.reject(new Error("token request without a timeout"));
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => {
            reject(signal.reason as Error);
          });
        });
      },
      { preconnect: real.preconnect },
    );
    try {
      writeFileSync(tokenFile, JSON.stringify({ refresh: encryptPassword("timeout-refresh"), address: "research@example.com" }));
      const before = readFileSync(tokenFile, "utf8");
      const outcome = research.searchPage("from:x").then(
        () => "answered",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      for (let i = 0; i < 100 && !timers.length; i++) await Bun.sleep(1);
      expect(timers.map(t => t.ms)).toEqual([30_000]);
      timers[0]?.fire();
      expect(await outcome).toMatch(/timed out/);
      expect(readFileSync(tokenFile, "utf8")).toBe(before);
    } finally {
      timeout.mockRestore();
      globalThis.fetch = real;
      if (saved === undefined) delete process.env["RESEARCH_ACCOUNT_EMAIL"];
      else process.env["RESEARCH_ACCOUNT_EMAIL"] = saved;
      rmSync(tokenFile, { force: true });
      rmSync(clientFile, { force: true });
    }
  });
});

describe("batch 12B: tenant keys, reset rounds and short password limits", () => {
  it("normalizing a myworkdaysite tenant key gives the same key (B4)", () => {
    const key = normalizeTenantDomain("https://wd1.myworkdaysite.com/en-US/recruiting/acme/External/job/123");
    expect(key).toBe("wd1.myworkdaysite.com/acme");
    expect(normalizeTenantDomain(key)).toBe(key);
    scenario(`
    const made = register("https://wd1.myworkdaysite.com/en-US/recruiting/acme/External/job/123");
    assert.equal(JSON.parse(resolveAccount("wd1.myworkdaysite.com/acme", "app@example.com", false)).password, made.password);
    `);
  });

  it("honours a site maximum shorter than 8 and refuses one that cannot fit (B10)", () => {
    for (const max of [6, 7]) {
      const password = newPassword({ max });
      expect(password).toHaveLength(max);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/\d/);
      expect(password).toMatch(/[^a-zA-Z0-9]/);
    }
    expect(newPassword({ min: 6, max: 6 })).toHaveLength(6);
    expect(() => newPassword({ max: 4 })).toThrow();
    expect(() => newPassword({ min: 10, max: 8 })).toThrow();
    scenario(`
    const tooShort = JSON.parse(resolveAccount("short.example", "app@example.com", true, { max: 4 }));
    assert.equal(tooShort.error, "password_rule_unsatisfiable");
    assert.equal(tooShort.password, undefined);
    assert.equal(JSON.parse(accounts.resetPassword("short.example", "app@example.com", { min: 10, max: 8 }, db)).error, "password_rule_unsatisfiable");
    assert.equal(JSON.parse(resolveAccount("short.example", "app@example.com", true, { max: 7 })).password.length, 7);
    `);
  });

  it("a second reset round reuses the unconfirmed pending password (B6)", () => {
    scenario(
      `
    register("reuse.example");
    const first = JSON.parse(accounts.resetPassword("reuse.example", "app@example.com", {}, db));
    const second = JSON.parse(accounts.resetPassword("reuse.example", "app@example.com", {}, db));
    assert.equal(second.password, first.password);
    assert.equal(second.candidate, first.candidate);
    assert.ok(second.reused);
    assert.equal(first.reused, undefined);
    // A pending password that breaks the new form's rule is replaced.
    const third = JSON.parse(accounts.resetPassword("reuse.example", "app@example.com", { max: 10 }, db));
    assert.notEqual(third.password, first.password);
    assert.equal(third.password.length, 10);
    `,
      `
    const fourth = JSON.parse(accounts.resetPassword("reuse.example", "app@example.com", { max: 10 }, db));
    assert.equal(JSON.parse(finishPasswordReset("reuse.example", fourth.candidate, "app@example.com")).saved, true);
    `,
    );
  });

  it("reset hands out the email the stored login is under, not a changed mailbox (B11)", () => {
    scenario(`
    register("moved.example", "old@example.com");
    const reset = JSON.parse(accounts.resetPassword("moved.example", "new@example.com", {}, db));
    assert.equal(reset.email, "old@example.com");
    const saved = JSON.parse(finishPasswordReset("moved.example", reset.candidate, "new@example.com"));
    assert.equal(saved.saved, true);
    assert.equal(saved.email, reset.email);
    `);
  });
});
