import { describe, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = (name: string) => JSON.stringify(join(import.meta.dir, "../src", name));
const prelude = `
import assert from "node:assert/strict";
import { db } from ${src("db.ts")};
import { accountTools } from ${src("account-tools.ts")};
db.query("INSERT INTO jobs (id, url, source, company, title, status) VALUES (1, 'https://acme.example/jobs/1', 'test', 'Acme', 'Engineer', 'submitted')").run();
const tools = (over = {}) => accountTools({
  jobId: 1,
  mailbox: "apply@example.com",
  category: "questionnaire",
  ownUrls: async () => ["https://acme.example/jobs/1", "https://form.typeform.com/to/abc"],
  registerRefusal: () => null,
  isLive: () => true,
  ...over,
});
const call = (tool, args) => Promise.resolve(tool.handler(args));
`;
function scenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-acct-"));
  try {
    const child = Bun.spawnSync([process.execPath, "--eval", `${prelude}\n(async () => {\n${body}\ndb.close();\n})();`], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: join(dir, "profile") },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) throw new Error(`Account tools scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("account tools", () => {
  it("get_account refuses a tenant not among ownUrls with domain_mismatch", () => {
    scenario(`
    const out = JSON.parse(await call(tools().get_account, { domain: "other-employer.example" }));
    assert.equal(out.error, "domain_mismatch");
    `);
  });

  it("get_account accepts the tenant of a redirected live tab", () => {
    scenario(`
    const out = JSON.parse(await call(tools().get_account, { domain: "form.typeform.com" }));
    assert.notEqual(out.error, "domain_mismatch");
    assert.equal(out.existing, false);
    `);
  });

  it("register:true returns registerRefusal's error when set", () => {
    scenario(`
    const refusal = JSON.stringify({ existing: false, error: "registration_forbidden", message: "no" });
    const out = await call(tools({ registerRefusal: () => refusal }).get_account, { domain: "acme.example", register: true });
    assert.equal(out, refusal);
    `);
  });

  it("get_account throws once the worker is no longer live", () => {
    scenario(`
    await assert.rejects(call(tools({ isLive: () => false }).get_account, { domain: "acme.example" }), /stale/);
    `);
  });

  it("reset_password logs under the given category", () => {
    scenario(`
    const out = JSON.parse(await call(tools().reset_password, { domain: "acme.example" }));
    assert.equal(out.email, "apply@example.com");
    const row = db.query("SELECT worker, message FROM events WHERE job_id = 1 ORDER BY id DESC").get();
    assert.equal(row.worker, "questionnaire");
    assert.match(row.message, /Password reset started for acme.example/);
    `);
  });
});

describe("account labels are for the research logins only", () => {
  it("the job tools offer no account label and keep one login per site", () => {
    scenario(`
    const t = tools();
    for (const tool of Object.values(t)) assert.equal(tool.parameters.properties.account, undefined);
    const up = JSON.parse(await call(t.get_account, { domain: "https://acme.example/#apply", register: true }));
    assert.equal(up.email, "apply@example.com");
    const done = JSON.parse(await call(t.password_reset_done, { domain: "acme.example", candidate: up.candidate }));
    assert.deepEqual(done, { saved: true, domain: "acme.example", email: "apply@example.com" });
    const stored = JSON.parse(await call(t.get_account, { domain: "acme.example" }));
    assert.deepEqual(stored, { email: "apply@example.com", password: up.password, existing: true });
    assert.deepEqual(db.query("SELECT domain FROM accounts").all(), [{ domain: "acme.example" }]);
    `);
  });
});

describe("a custom sign-up email is for the research logins only", () => {
  it("the job tools offer no email and sign up with the application mailbox even when given one", () => {
    scenario(`
    const t = tools();
    for (const tool of Object.values(t)) assert.equal(tool.parameters.properties.email, undefined);
    const up = JSON.parse(await call(t.get_account, { domain: "acme.example", register: true, email: "brand@example.com" }));
    assert.equal(up.email, "apply@example.com");
    assert.equal(db.query("SELECT email FROM password_resets").get().email, "apply@example.com");
    const done = JSON.parse(await call(t.password_reset_done, { domain: "acme.example", candidate: up.candidate, email: "brand@example.com" }));
    assert.equal(done.email, "apply@example.com");
    `);
  });
});

describe("batch 12B: reset tools check the site and the worker like get_account", () => {
  it("reset_password with previous_rejected drops the pending password and hands out a new one (B6)", () => {
    scenario(`
    const first = JSON.parse(await call(tools().reset_password, { domain: "acme.example" }));
    const again = JSON.parse(await call(tools().reset_password, { domain: "acme.example" }));
    assert.equal(again.password, first.password);
    const fresh = JSON.parse(await call(tools().reset_password, { domain: "acme.example", previous_rejected: true }));
    assert.notEqual(fresh.password, first.password);
    assert.notEqual(fresh.candidate, first.candidate);
    assert.equal(fresh.reused, undefined);
    const next = JSON.parse(await call(tools().reset_password, { domain: "acme.example" }));
    assert.equal(next.password, fresh.password);
    assert.ok(next.reused);
    `);
  });

  it("reset_password and password_reset_done refuse another employer's domain (B1)", () => {
    scenario(`
    const reset = JSON.parse(await call(tools().reset_password, { domain: "other-employer.example" }));
    assert.equal(reset.error, "domain_mismatch");
    assert.equal(reset.password, undefined);
    assert.equal(db.query("SELECT COUNT(*) AS n FROM password_resets").get().n, 0);
    const done = JSON.parse(await call(tools().password_reset_done, { domain: "other-employer.example", candidate: "x" }));
    assert.equal(done.error, "domain_mismatch");
    `);
  });

  it("reset_password and password_reset_done throw for a stale worker (B1)", () => {
    scenario(`
    const stale = tools({ isLive: () => false });
    await assert.rejects(call(stale.reset_password, { domain: "acme.example" }), /stale questionnaire worker/);
    await assert.rejects(call(stale.password_reset_done, { domain: "acme.example", candidate: "x" }), /stale questionnaire worker/);
    assert.equal(db.query("SELECT COUNT(*) AS n FROM password_resets").get().n, 0);
    `);
  });

  it("reset_password returns the stored login's email after the mailbox changed (B11)", () => {
    scenario(`
    const reg = JSON.parse(await call(tools({ mailbox: "old@example.com" }).get_account, { domain: "acme.example", register: true }));
    assert.equal(JSON.parse(await call(tools({ mailbox: "old@example.com" }).password_reset_done, { domain: "acme.example", candidate: reg.candidate })).saved, true);
    const reset = JSON.parse(await call(tools({ mailbox: "new@example.com" }).reset_password, { domain: "acme.example" }));
    assert.equal(reset.email, "old@example.com");
    const done = JSON.parse(await call(tools({ mailbox: "new@example.com" }).password_reset_done, { domain: "acme.example", candidate: reset.candidate }));
    assert.equal(done.email, "old@example.com");
    `);
  });
});
