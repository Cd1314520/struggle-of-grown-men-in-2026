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
