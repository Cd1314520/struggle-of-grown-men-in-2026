import { describe, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runScenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-resilience-"));
  const profileDir = join(dir, "profile");
  const script = `
import assert from "node:assert/strict";
import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const mockMessages = [];
const markedRead = [];
const archived = [];
await mock.module(${JSON.stringify(join(import.meta.dir, "../src/gmail.ts"))}, () => ({
  gmailStatus: () => ({ connected: true, address: "candidate@example.com" }),
  applicationMailbox: () => "candidate@example.com",
  searchPage: async () => ({ messages: mockMessages.map(({ body: _b, ...m }) => m), next: null }),
  read: async (id) => {
    const m = mockMessages.find(x => x.id === id);
    if (!m) throw new Error("missing " + id);
    return m;
  },
  markRead: async (id) => { markedRead.push(id); },
  archive: async (id) => { archived.push(id); },
}));

const { db, getJob, moveJob, updateJob } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
const { config, jobDir } = await import(${JSON.stringify(join(import.meta.dir, "../src/config.ts"))});
const { to } = await import(${JSON.stringify(join(import.meta.dir, "../src/status.ts"))});
const { freezeResume, PDF_NAME } = await import(${JSON.stringify(join(import.meta.dir, "../src/resume.ts"))});
const { fillTools, redactSecrets } = await import(${JSON.stringify(join(import.meta.dir, "../src/fill-tools.ts"))});
const { authorizeSubmit, isSubmitting, isAmbiguous, fillPhase, markAmbiguous, queueVerification, beginAttempt } = await import(${JSON.stringify(join(import.meta.dir, "../src/fill-state.ts"))});
const { getOpenGate, readCheckpoint, recordCheckpoint } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
const { jobBlockers } = await import(${JSON.stringify(join(import.meta.dir, "../src/blockers.ts"))});

function makeContext(id, opts = {}) {
  db.query("INSERT INTO jobs (id,url,source,company,title,status,approved_by) VALUES (?,?,?,?,?,'approved','auto')").run(
    id, "https://ats.example/jobs/" + id, "test", "Acme " + id, "Software Engineer",
  );
  const d = jobDir(id);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, PDF_NAME), "pdf-" + id);
  writeFileSync(join(d, "main.typ"), "typ-" + id);
  const frozen = freezeResume(id);
  moveJob(id, "approved", to.filling());
  updateJob(id, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
  const cp = {
    version: 1, slot: 0, tabId: "tab-" + id, url: "https://ats.example/jobs/" + id,
    step: "Application form", notes: "Ready", resumeSha: frozen.sha, savedAt: new Date().toISOString(),
  };
  recordCheckpoint(id, cp);
  const owned = new Set(["tab-" + id]);
  const liveTabs = [{ id: "tab-" + id, title: "Apply", url: "https://ats.example/jobs/" + id, ws: "" }];
  let opened = 0;
  const clearedOrigins = [];
  const session = {
    jobId: id, slot: 0, active: true, checkpoint: cp,
    handle: { done: Promise.resolve({ status: "aborted", lastText: "" }), abort: () => {} },
    submitWatch: opts.posts ? { posts: () => opts.posts, close: () => {} } : undefined,
  };
  const jobBrowser = {
    tabId: "tab-" + id, reused: false, port: 0,
    ownsTarget: (t) => owned.has(t),
    admitTarget: (t) => { owned.add(t); },
    revoke: () => {}, close: () => {},
  };
  const rt = {
    sessions: new Map([[id, session]]),
    runWorker: () => session.handle,
    browser: {
      ensureChrome: async () => {},
      pruneTabs: async () => {},
      prepareJobBrowser: async () => jobBrowser,
      tabs: async () => liveTabs,
      screenshot: async () => null,
      activateApplicationTab: async () => {},
      openTab: async () => {
        const nextId = "reopened-" + id + "-" + (++opened);
        liveTabs.push({ id: nextId, title: "Blank", url: "about:blank", ws: "" });
        return nextId;
      },
      clearOriginSession: async (_slot, tabId) => {
        clearedOrigins.push(tabId);
        return { origin: "https://ats.example" };
      },
    },
  };
  const ctx = { job: getJob(id), session, mailbox: "candidate@example.com", isVerification: !!opts.isVerification, jobBrowser };
  const tools = fillTools(rt, ctx);
  // A later worker round on the same application: the earlier round's tools (and memory) are gone.
  const nextRound = () => fillTools(rt, ctx);
  // The verification worker a submit timeout queues for the same application.
  const verifyRound = () => {
    session.browser = jobBrowser;
    return fillTools(rt, { ...ctx, isVerification: true });
  };
  return { tools, session, jobBrowser, liveTabs, clearedOrigins, nextRound, verifyRound };
}

${body}
db.close();
`;
  try {
    writeFileSync(join(dir, "run.ts"), script);
    const child = Bun.spawnSync([process.execPath, join(dir, "run.ts")], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: profileDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) {
      throw new Error(`Resilience scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("fill resilience tools and guards", () => {
  it("supports reopen_tab and clear_origin_session before submit, and blocks them after submit", () => {
    runScenario(`
      const { tools, jobBrowser, clearedOrigins } = makeContext(1);
      const reopened = JSON.parse(await tools.reopen_tab.handler({}));
      assert.equal(reopened.tab_id, "reopened-1-1");
      assert.equal(jobBrowser.ownsTarget("reopened-1-1"), true);
      assert.equal(readCheckpoint(1).tabId, "reopened-1-1");

      const cleared = JSON.parse(await tools.clear_origin_session.handler({ tab_id: "tab-1" }));
      assert.equal(cleared.cleared, true);
      assert.equal(cleared.origin, "https://ats.example");
      assert.deepEqual(clearedOrigins, ["tab-1"]);

      authorizeSubmit(1);
      assert.match(await tools.reopen_tab.handler({}), /ERROR: cannot reopen tab/);
      assert.match(await tools.clear_origin_session.handler({ tab_id: "tab-1" }), /ERROR: cannot clear site session/);
    `);
  });

  it("lists a reopened tab at about:blank, which checkpoint still refuses until it is on the application's page", () => {
    runScenario(`
      const { tools, session, jobBrowser, liveTabs } = makeContext(1);
      session.browser = jobBrowser;
      liveTabs.length = 0; // the assigned tab closed
      assert.deepEqual(JSON.parse(await tools.application_tabs.handler({})), []);
      liveTabs.push({ id: "other", title: "Another application's", url: "about:blank", ws: "" });
      liveTabs.push({ id: "tab-1", title: "Settings", url: "chrome://settings/", ws: "" });
      const { tab_id } = JSON.parse(await tools.reopen_tab.handler({}));
      assert.deepEqual(JSON.parse(await tools.application_tabs.handler({})), [{ tab_id, title: "Blank", url: "about:blank" }]);

      const nav = { tab_id, step: "Form", notes: "Draft" };
      await assert.rejects(async () => tools.checkpoint.handler({ ...nav, url: "about:blank" }), /must omit/);
      await assert.rejects(async () => tools.checkpoint.handler({ ...nav, url: "https://ats.example/jobs/1" }), /does not match/);
      liveTabs.find(t => t.id === tab_id).url = "https://ats.example/jobs/1?token=x";
      assert.equal(JSON.parse(await tools.application_tabs.handler({}))[0].url, "https://ats.example/jobs/1");
      assert.match(await tools.checkpoint.handler({ ...nav, url: "https://ats.example/jobs/1" }), /recorded/);
    `);
  });

  it("never authorises a submit while this application has no web page open in a tab of its own", () => {
    runScenario(`
      const { tools, session, jobBrowser, liveTabs } = makeContext(1);
      session.browser = jobBrowser;
      config.approval = "auto"; // no review in between: only the tab check stands before the final click
      config.targets.holdBack = false;
      const url = "https://ats.example/jobs/1";
      const submit = tab_id => tools.confirm_submit.handler({ tab_id, url, step: "Review", notes: "Ready", summary: "Everything" });
      const refused = async (tab_id, why) => {
        await assert.rejects(async () => submit(tab_id), why);
        assert.equal(isSubmitting(1), false);
        assert.equal(getOpenGate(1), null);
        assert.equal(getJob(1).status, "filling");
      };
      liveTabs.length = 0; // the form is in a browser the host cannot see
      await refused("tab-1", /tab id not found/);
      liveTabs.push({ id: "other", title: "Same form, not ours", url, ws: "" });
      await refused("other", /outside this application's browser scope/);
      liveTabs.push({ id: "tab-1", title: "Blank", url: "about:blank", ws: "" });
      await refused("tab-1", /does not match/);
      // With the form in its own tab the same call goes through.
      liveTabs[1].url = url;
      assert.match(await submit("tab-1"), /^APPROVED/);
      assert.equal(isSubmitting(1), true);
    `);
  });

  it("refuses need_manual(no_form), keeps the submit marker on a host-observed HTTP 422 alone, and retries transient browser/site_down failures", () => {
    runScenario(`
      const { tools: t1 } = makeContext(1);
      const noFormReply = await t1.need_manual.handler({
        cause: "no_form", reason: "404 page not found",
        tab_id: "tab-1", url: "https://ats.example/jobs/1", step: "Posting", notes: "Gone",
      });
      assert.match(noFormReply, /ERROR: do not park no_form/);
      assert.equal(getJob(1).status, "filling");

      const { tools: t2 } = makeContext(2, {
        posts: [{ method: "POST", url: "https://ats.example/api/apply", status: 422, errorText: null, bodyError: "Invalid form", at: new Date().toISOString() }],
      });
      authorizeSubmit(2);
      assert.equal(isSubmitting(2), true);
      await t2.need_manual.handler({
        cause: "site_down", reason: "Form returned without confirmation",
        tab_id: "tab-2", url: "https://ats.example/jobs/2", step: "Submit", notes: "No confirmation",
      });
      assert.equal(isSubmitting(2), true, "the 422 may be another request, with the submit itself unseen");
      assert.equal(getOpenGate(2).kind, "submission_ambiguous", "parked for inspection, not for a retry that could apply twice");

      const { tools: t3 } = makeContext(3);
      await t3.report_result.handler({ outcome: "failed", cause: "browser", note: "Clicking Apply closed the assigned tab" });
      assert.equal(getJob(3).status, "needs_manual", "first transient browser failure parks for automatic retry");
      assert.equal(jobBlockers(3).at(-1).cause, "browser");
    `);
  });

  it("clears the submit marker only on the site's own message, with no request still unanswered", () => {
    runScenario(`
      const post = (path, status, more = {}) => ({
        method: "POST", url: "https://ats.example/api/" + path, status, errorText: null, bodyError: null, at: new Date().toISOString(), ...more,
      });
      const said = "Unable to accept your application. Please try again later.";
      const cases = [
        ["the site's message", [post("apply", 422)], said, "manual"],
        ["the site's message with no request seen", [], said, "manual"],
        ["the submit still unanswered beside a refused request", [post("autosave", 422), post("apply", null)], said, "submission_ambiguous"],
        ["a dropped submit beside a refused request", [post("autosave", 422), post("apply", null, { errorText: "net::ERR_CONNECTION_RESET" })], said, "submission_ambiguous"],
        ["a gateway error on a request", [post("apply", 502)], said, "submission_ambiguous"],
        ["a line of the network log",[post("autosave", 422)], "POST https://ats.example/api/autosave returned HTTP 422", "submission_ambiguous"],
        ["nothing said", [post("autosave", 403)], undefined, "submission_ambiguous"],
      ];
      for (const [i, [name, posts, not_submitted, kind]] of cases.entries()) {
        const id = i + 1;
        const { tools } = makeContext(id, { posts });
        authorizeSubmit(id);
        await tools.need_manual.handler({
          cause: "site_down", reason: "Form returned without confirmation", ...(not_submitted ? { not_submitted } : {}),
          tab_id: "tab-" + id, url: "https://ats.example/jobs/" + id, step: "Submit", notes: "No confirmation",
        });
        assert.equal(getOpenGate(id).kind, kind, name);
        assert.equal(isSubmitting(id), kind !== "manual", name);
      }
    `);
  });

  it("shows the worker a refused request only when every request seen was refused", () => {
    runScenario(`
      const post = (path, status, bodyError = null) => ({ method: "POST", url: "https://ats.example/api/" + path, status, errorText: null, bodyError, at: "" });
      const cases = [
        [[post("apply", 422, "Invalid form")], "POST https://ats.example/api/apply returned HTTP 422: Invalid form"],
        [[post("graphql", 200, "Email is invalid")], "POST https://ats.example/api/graphql returned HTTP 200: Email is invalid"],
        [[post("autosave", 422), post("apply", null)], null],
        [[post("autosave", 422), post("apply", 302)], null],
        [[post("autosave", 422), post("apply", 200)], null],
        [[post("autosave", 422), post("apply", 502)], null],
        [[], null],
      ];
      for (const [i, [posts, expected]] of cases.entries()) {
        const { tools } = makeContext(i + 1, { posts });
        const seen = JSON.parse(await tools.inspect_submit.handler({ tab_id: "tab-" + (i + 1) }));
        assert.equal(seen.observed_submit_rejection, expected);
        assert.equal(seen.post_count, posts.length);
      }
    `);
  });

  it("keeps submission ambiguous after a server error on a submit request", () => {
    runScenario(`
      for (const [id, status] of [[6, 500], [7, 503]]) {
        const { tools } = makeContext(id, {
          posts: [{ method: "POST", url: "https://ats.example/api/apply", status, errorText: null, bodyError: "Server error", at: new Date().toISOString() }],
        });
        authorizeSubmit(id);
        await tools.need_manual.handler({
          cause: "site_down", reason: "Form returned without confirmation",
          tab_id: "tab-" + id, url: "https://ats.example/jobs/" + id, step: "Submit", notes: "No confirmation",
        });
        assert.equal(getOpenGate(id).kind, "submission_ambiguous", "HTTP " + status);
      }
    `);
  });

  it("keeps the submit marker when the submit request failed in the network, with no response from the site", () => {
    runScenario(`
      const { tools } = makeContext(4, {
        posts: [{ method: "POST", url: "https://ats.example/api/apply", status: null, errorText: "net::ERR_CONNECTION_RESET", bodyError: null, at: new Date().toISOString() }],
      });
      authorizeSubmit(4);
      await tools.need_manual.handler({
        cause: "site_down", reason: "The page hung after submit",
        tab_id: "tab-4", url: "https://ats.example/jobs/4", step: "Submit", notes: "No confirmation",
      });
      assert.equal(getOpenGate(4).kind, "submission_ambiguous", "a dropped connection is not the site refusing the application");
      const refused = db.query("SELECT count(*) AS n FROM events WHERE job_id = 4 AND message LIKE '%refused the submission%'").get();
      assert.equal(refused.n, 0);
    `);
  });

  it("redacts codes and tokens from the logged submit refusal", () => {
    runScenario(`
      const { tools } = makeContext(5);
      authorizeSubmit(5);
      await tools.need_manual.handler({
        cause: "site_down", reason: "Form came back",
        not_submitted: "Code 482913 is wrong; token Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2 expired at https://ats.example/verify/Ab3dEf9GhJkLmNoPqRsT12345/confirm",
        tab_id: "tab-5", url: "https://ats.example/jobs/5", step: "Submit", notes: "Error shown",
      });
      assert.equal(isSubmitting(5), false, "the site's own message is a refusal");
      const logged = db.query("SELECT message FROM events WHERE job_id = 5 AND message LIKE '%refused the submission%'").get().message;
      assert.ok(logged.includes("https://ats.example/verify/[redacted]/confirm"), logged);
      assert.doesNotMatch(logged, /Ab3dEf9GhJkLmNoPqRsT12345|482913|Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2/);
    `);
  });

  it("redacts long mixed-case letter tokens but keeps words and hyphen slugs", () => {
    runScenario(`
      const token = "QwErTyUiOpAsDfGhJkLzXcVb";
      assert.equal(redactSecrets("token " + token + " expired"), "token [redacted] expired");
      for (const keep of ["application-submitted-confirmation", "Pneumonoultramicroscopicsilicovolcanoconiosis", "internationalization", "AbCdEfGhIjKlMnOpQrStUvW"])
        assert.equal(redactSecrets(keep), keep);
    `);
  });

  it("redacts tokens from the need_manual reason before the handoff, blocker and gate log but keeps reference numbers", () => {
    runScenario(`
      const { tools } = makeContext(6);
      authorizeSubmit(6);
      await tools.need_manual.handler({
        cause: "site_down", reason: "请联系支持并提供问卷编号 482913; token QwErTyUiOpAsDfGhJkLzXcVb expired",
        tab_id: "tab-6", url: "https://ats.example/jobs/6", step: "Submit", notes: "Error shown",
      });
      const secret = /QwErTyUiOpAsDfGhJkLzXcVb/;
      const gate = getOpenGate(6);
      assert.doesNotMatch(gate.text + " " + (gate.context ?? ""), secret);
      assert.ok(gate.text.includes("问卷编号 482913; token [redacted] expired"), gate.text);
      assert.doesNotMatch(jobBlockers(6).at(-1).detail, secret);
      assert.match(jobBlockers(6).at(-1).detail, /问卷编号 482913/);
      for (const row of db.query("SELECT message FROM events WHERE job_id = 6").all()) assert.doesNotMatch(row.message, secret);
    `);
  });

  it("fixes get_account registration during submitting vs ambiguity, keeps CAPTCHAs out of skip_application, and supports new skip reasons", () => {
    runScenario(`
      const { tools: t1 } = makeContext(1);
      authorizeSubmit(1);
      const created = JSON.parse(await t1.get_account.handler({ domain: "ats.example", register: true }));
      assert.equal(created.existing, false);
      assert.equal(created.email, "candidate@example.com");
      assert.ok(typeof created.password === "string" && created.password.length >= 16);

      markAmbiguous(1);
      assert.equal(isAmbiguous(1), true);
      const denied = JSON.parse(await t1.get_account.handler({ domain: "ats.example", register: true }));
      assert.equal(denied.error, "registration_forbidden");

      const { tools: t2 } = makeContext(2);
      authorizeSubmit(2);
      // A CAPTCHA is never a skip reason off Lever: it is attempted, then parked with cause blocked.
      await assert.rejects(t2.skip_application.handler({ requires: "captcha", note: "Hidden reCAPTCHA blocked submit" }), /requires must be one of/);
      const skipHcaptcha = await t2.skip_application.handler({ requires: "hcaptcha", note: "Hidden hCaptcha blocked submit" });
      assert.match(skipHcaptcha, /only for a form on jobs.lever.co/);
      assert.equal(getJob(2).status, "filling");
      assert.equal(isSubmitting(2), true);

      const { tools: t3 } = makeContext(3);
      authorizeSubmit(3);
      const skipLimit = await t3.skip_application.handler({ requires: "employer_limit", note: "Max 2 applications in 30 days" });
      assert.match(skipLimit, /skipped/);
      assert.equal(getJob(3).status, "skipped");
    `);
  });

  it("allows the hCaptcha skip only when the page being filled is on Lever, not another tab of the application", () => {
    runScenario(`
      const { tools: t1, jobBrowser: b1, liveTabs: tabs1 } = makeContext(1);
      b1.admitTarget("tab-lever-1");
      tabs1.push({ id: "tab-lever-1", title: "Lever", url: "https://jobs.lever.co/acme/0b1c2d3e/apply", ws: "" });
      const refused = await t1.skip_application.handler({ requires: "hcaptcha", note: "Three drag puzzles rejected" });
      assert.match(refused, /only for a form on jobs.lever.co/);
      assert.equal(getJob(1).status, "filling");

      const { tools: t2, liveTabs: tabs2 } = makeContext(2);
      tabs2[0].url = "https://jobs.lever.co/acme/0b1c2d3e/apply";
      assert.match(await t2.skip_application.handler({ requires: "hcaptcha", note: "Three drag puzzles rejected" }), /skipped/);
      assert.equal(getJob(2).status, "skipped");
    `);
  });

  it("wait_for_email_code ignores stale messages from earlier jobs and marks fresh code read", () => {
    runScenario(`
      const { tools } = makeContext(1);
      const now = Date.now();
      mockMessages.push(
        { id: "old-adp", thread: "t1", from: "SecurityServices_NoReply@adp.com", subject: "Code", date: "old", receivedMs: now - 3_600_000, unread: true, body: "Old code 111111" },
        { id: "new-adp", thread: "t2", from: "SecurityServices_NoReply@adp.com", subject: "Code", date: "new", receivedMs: now + 500, unread: true, body: "Fresh code 987654" },
      );
      const res = JSON.parse(await tools.wait_for_email_code.handler({ query: "from:adp.com", since_ms: now, timeout_seconds: 5 }));
      assert.equal(res.found, true);
      assert.equal(res.message.id, "new-adp");
      assert.match(res.message.body, /987654/);
      assert.deepEqual(markedRead, ["new-adp"]);
    `);
  });

  it("archives on submit only the mail tied to this application, including codes read by an earlier round", () => {
    runScenario(`
      const { tools: round1, nextRound } = makeContext(1);
      const now = Date.now();
      mockMessages.push(
        { id: "code-1", thread: "t1", from: "no-reply@ats.example", subject: "Your Acme 1 verification code", date: "d", receivedMs: now + 100, unread: true, body: "Code 123456" },
        { id: "other-job", thread: "t2", from: "no-reply@globex.example", subject: "Globex: confirm your email", date: "d", receivedMs: now - 60_000, unread: true, body: "Confirm your Globex account" },
        { id: "link-1", thread: "t3", from: "no-reply@ats.example", subject: "Confirm your email", date: "d", receivedMs: now - 30_000, unread: true, body: "Thanks for applying to Acme 1. Confirm here." },
      );
      const code = JSON.parse(await round1.wait_for_email_code.handler({ query: "from:ats.example", since_ms: now, timeout_seconds: 5 }));
      assert.equal(code.message.id, "code-1");

      const round2 = nextRound();
      await round2.gmail_read.handler({ id: "other-job" });
      await round2.gmail_read.handler({ id: "link-1" });
      assert.equal(await round2.report_result.handler({ outcome: "submitted", note: "Confirmation page shown" }), "Recorded.");
      await Bun.sleep(50);
      assert.deepEqual(archived.sort(), ["code-1", "link-1"], "the other employer's mail stays in the inbox; the earlier round's code is archived");
    `);
  }, 30_000);

  it("verifies a closed posting only with the matching recorded requisition, without a title", () => {
    runScenario(`
      const { session, verifyRound } = makeContext(1);
      recordCheckpoint(1, { ...session.checkpoint, requisitionId: "R-101" });
      authorizeSubmit(1); markAmbiguous(1); queueVerification(1); beginAttempt(1);
      const verify = verifyRound().verify_status.handler;
      const args = {
        outcome: "closed", evidence: "Portal shows this posting is closed", source: "portal", status: "closed",
        tab_id: "tab-1", url: "https://ats.example/jobs/1", step: "Posting", notes: "Closed",
      };
      assert.match(await verify({ ...args, requisition_id: "R-102" }), /^ERROR: .*another posting/);
      assert.equal(getJob(1).status, "filling");
      assert.match(await verify({ ...args, requisition_id: "r-101" }), /verified closed/);
      assert.equal(getJob(1).status, "skipped");
    `);
  });

  it("archives the application's mail when the verification worker finds an unclear submit was sent", () => {
    runScenario(`
      const { tools, verifyRound } = makeContext(1);
      mockMessages.push(
        { id: "link-1", thread: "t1", from: "no-reply@ats.example", subject: "Confirm your email", date: "d", receivedMs: Date.now(), unread: true, body: "Thanks for applying to Acme 1. Confirm here." },
      );
      await tools.gmail_read.handler({ id: "link-1" });
      authorizeSubmit(1);
      markAmbiguous(1);
      queueVerification(1);
      beginAttempt(1);
      const res = await verifyRound().verify_status.handler({
        outcome: "submitted", evidence: "Candidate home lists the application as Submitted", source: "portal", status: "submitted",
        requisition_id: "R-1", job_title: "Software Engineer",
        tab_id: "tab-1", url: "https://ats.example/jobs/1", step: "Candidate home", notes: "Status page",
      });
      assert.match(res, /verified as submitted/);
      assert.equal(getJob(1).status, "submitted");
      await Bun.sleep(50);
      assert.deepEqual(archived, ["link-1"], "mail read before the submit timed out is archived once the verification settles it");
    `);
  }, 30_000);
});
