import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

async function runScenarios(scenarios: string[]) {
  const root = mkdtempSync(join(tmpdir(), "auto-apply-parking-"));
  const data = join(root, "data");
  const profile = join(root, "profile");
  const resume = join(root, "resume");
  for (const dir of [data, profile, resume]) mkdirSync(dir, { recursive: true });
  try {
    for (const scenario of scenarios) {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "parking-lifecycle.ts"), scenario], {
        cwd: resolve(import.meta.dir, ".."),
        env: { ...process.env, AUTO_APPLY_DATA: data, AUTO_APPLY_PROFILE: profile, AUTO_APPLY_RESUME_DIR: resume, AUTO_APPLY_PORT: "19000" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = new Response(proc.stdout).text();
      const stderr = new Response(proc.stderr).text();
      const code = await proc.exited;
      assert.equal(code, 0, `${scenario}\n${await stdout}\n${await stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("durable parking lifecycle", () => {
  it("exits before releasing an ordinary question's slot and starts another job", () => runScenarios(["release"]));
  it("preserves a fast answer against old cleanup/callbacks and resumes the same frozen artifact", () => runScenarios(["quick-answer"]));
  it("drops an application whose form requires a cover letter, without parking it", () => runScenarios(["skip"]));
  it("omits prose-editing rules only when both writing policies prohibit agent prose", () => runScenarios(["owner-prose"]));
  it("parks a required cover letter on the agent's draft and hands the approved letter back", () => runScenarios(["cover-letter"]));
  it("enters the agent's own cover letter without waiting, for a job at or below the owner's writing score", () => runScenarios(["cover-letter-sent"]));
  it("enters the agent's own letter at once on a job at or above coverLetterMinScore, whatever approval and ownWritingAbove say", () =>
    runScenarios(["cover-letter-min"]));
  it("drops a job below coverLetterMinScore that requires a cover letter, as coverLetters: skip does", () => runScenarios(["cover-letter-min-dropped"]));
  it("releases stopped manual blockers and resumes their frozen drafts later", () => runScenarios(["manual"]));
  it("retries a browser stop at once, an hour and six hours later, then marks it failed", () => runScenarios(["retry-browser"]));
  it("retries a stop the host recorded itself after half an hour and three hours, then marks it failed", () => runScenarios(["retry-crash"]));
  it("retries an outage after the approved click when the site itself refused the submission", () => runScenarios(["refused-submit"]));
  it("checks an unclear outcome after the approved click twice by itself before it waits for the user", () => runScenarios(["unclear-submit"]));
  it("shows a site block apart from what needs the user, retries it once a day later, and keeps it for finishing by hand", () =>
    runScenarios(["site-blocked"]));
  it("resets a password with a new one and saves it only once the site confirms", () => runScenarios(["reset-password"]));
  it("keeps a reset password it could not save, logs the failure, and saves it on retry", () => runScenarios(["reset-unsaved"]));
  it("hands out only the login of this application's own site or the ATS its tab is on", () => runScenarios(["account-domain"]));
  it("parks on the page's queued questions when the last one asked has a stored answer", () => runScenarios(["batch-known-last"]));
  it("still parks on the queued questions at the last checkpoint when the page has just moved on", () => runScenarios(["batch-known-last-moved"]));
  it("skips after the approved click only for what the site demands then, and an hCaptcha only on Lever", () => runScenarios(["skip-after-submit"]));
  it("retries a site outage after a few hours", () => runScenarios(["retry-site-down"]));
  it("retries a hand-off that a thousand older ones waiting on the user sort before", () => runScenarios(["retry-backlog"]));
  it("keeps a new application to a stopped blocker's employer waiting until that one is finished", () => runScenarios(["manual-same-employer"]));
  it("applies to the most recently opened posting first", () => runScenarios(["freshest-first"]));
  it("spreads new applications to older postings over the day, but not one opened today", () => runScenarios(["paced"]));
  it("resumes the same draft after a capacity refusal, once the back-off ends", () => runScenarios(["capacity"]));
  it("resumes a capacity hand-off at start that a thousand older ones waiting on the user sort before", () => runScenarios(["capacity-backlog"]));
  it("resumes a draft stopped by a usage limit on the fallback model at once, and waits when that runs out too", () => runScenarios(["usage-limit"]));
  it("logs a worker that ends without reporting as an unknown blocker, and requires a cause for a failure", () => runScenarios(["crash"]));
  it("rejects missing-tab inspection without leasing the slot and allows recovery", () => runScenarios(["manual-lost-tab"]));
  it("holds capacity only during explicit inspection and releases without dismissing the gate", () => runScenarios(["manual-reservation"]));
  it("keeps asynchronous browser activation isolated when its gate changes", () => runScenarios(["manual-activation-race"]));
  it("preserves an unchanged unused final approval through durable manual return-control", () => runScenarios(["manual-approval"]));
  it("preserves pending review changes through manual return without authorizing submission", () => runScenarios(["manual-changes"]));
  it("consumes unchanged final approval only on re-observation and refuses ambiguous submission retry", () => runScenarios(["confirm"]));
  it("requires a new final approval when the observed summary changes", () => runScenarios(["changed-summary"]));
  it("preserves open/answered gates across process restart and quarantines the final-submit marker", () => runScenarios(["restart-setup", "restart-resume"]));
  it("refuses hold and reject while the final submission is under way, and a restart shows it as unclear", () =>
    runScenarios(["hold-submitting-setup", "hold-submitting-resume"]));
  it("shows an application held after its final click before the upgrade as unclear after a restart", () =>
    runScenarios(["restart-held-setup", "restart-held-resume"]));
  it("keeps a queued verification across a restart and returns an interrupted one to ambiguity", () =>
    runScenarios(["restart-verify-setup", "restart-verify-resume"]));
  it("does not retry a newer handoff because of a blocker recorded for an older gate", () => runScenarios(["stale-blocker"]));
  it("rejects tampered frozen source/PDF rather than substituting a modified working resume", () => runScenarios(["frozen"]));
  it("retains parked draft tabs and never screenshots another job when the requested tab disappeared", () => runScenarios(["browser"]));
  it("prevents browser.open adoption of parked/manual tabs and resumes the exact unsaved draft through scoped CDP", () => runScenarios(["target-isolation"]));
  it("resumes an eligible draft then a fresh job beyond 1000 wrong-slot approved drafts", () => runScenarios(["blocked-prefix"]));
  it("moves a draft parked in a browser beyond concurrency.fill to one that opens, telling the worker its tab is gone", () => runScenarios(["stranded-slot"]));
  it("skips an employer-blocked recovery without starving another saved recovery or fresh work", () => runScenarios(["recovery-prefix"]));
  it("recovers a manual pre-submit failure with original notes and no parked lease", () => runScenarios(["recovery-manual"]));
  it("enforces verification guards while omitting prose-editing rules", () => runScenarios(["recovery-verify-guards"]));
  it("preserves submission ambiguity on inconclusive verification without auto-looping", () => runScenarios(["recovery-verify-inconclusive"]));
  it("transitions verified submitted application to terminal submitted state and cleans markers", () => runScenarios(["recovery-verify-submitted"]));
  it("atomically resolves draft ambiguity and requires fresh final approval on normal fill resumption", () => runScenarios(["recovery-verify-draft"]));
  it("consumer-visible terminal result releases scheduler/employer slot only after process exit, clearing submit marker without ambiguity gate", () =>
    runScenarios(["terminal-success"]));
  it("conclusively closed posting releases slot and same-employer lock only after process exit and rejects stale callbacks", () =>
    runScenarios(["terminal-closed"]));
  it("preserves submit marker and durable gates when terminal persistence fails", () => runScenarios(["terminal-persistence-failure"]));
  it("closes only a settled, unshared checkpoint after worker exit and before releasing its slot", () => runScenarios(["cleanup-settled"]));
  it("preserves shared checkpoint tabs and targets with unresolved submission evidence", async () => {
    await runScenarios(["cleanup-shared"]);
    await runScenarios(["cleanup-evidence"]);
  });
  it("bounds hung release cleanup and ignores its late response after slot takeover", () => runScenarios(["cleanup-hung"]));
});

describe("an application turned away as it starts", () => {
  it("costs neither the day's allowance nor the gap before the next new one", async () => {
    const root = mkdtempSync(join(tmpdir(), "auto-apply-quota-"));
    const at = (file: string) => JSON.stringify(join(import.meta.dir, "../src", file));
    const script = `
      import assert from "node:assert/strict";
      const { writeFileSync } = await import("node:fs");
      const { config, jobDir } = await import(${at("config.ts")});
      const { MAIN, PDF_NAME } = await import(${at("resume.ts")});
      config.targets.holdBack = false;
      config.concurrency = { prep: 0, fill: 1 };
      config.fillPauseSeconds = [0, 0];
      config.limits.applyPerDay = 100;
      config.limits.applySpreadHours = 24;
      const { db, getJob, insertJob, kvGet } = await import(${at("db.ts")});
      const { usedToday } = await import(${at("limits.ts")});
      const { Scheduler } = await import(${at("scheduler.ts")});
      const never = new Promise(() => {});
      const scheduler = new Scheduler({
        runWorker: () => { throw new Error("no agent is needed here"); },
        browser: { ensureChrome: () => never, tabs: async () => [], pruneTabs: async () => {}, closeApplicationTab: async () => {} },
      });
      const add = (url, company, daysOld) => {
        const id = insertJob({ url, source: "manual", company, title: "Intern", location: null, description: null }, "approved");
        db.query("UPDATE jobs SET approved_by = 'user', posted_at = ? WHERE id = ?").run(new Date(Date.now() - daysOld * 864e5).toISOString(), id);
        return id;
      };
      const deadEnd = add("https://jobs.lever.co/fictional/1", "Fictional One", 3);
      const next = add("https://jobs.example.com/2", "Fictional Two", 4);
      for (const file of [MAIN, PDF_NAME]) writeFileSync(jobDir(next) + "/" + file, "placeholder");
      scheduler.pump();
      assert.equal(getJob(deadEnd).status, "skipped");
      assert.equal(usedToday("fill"), 0);
      assert.equal(kvGet("fill.nextNewAt"), null);
      for (let i = 0; i < 200 && getJob(next).status !== "filling"; i++) await Bun.sleep(5);
      assert.equal(getJob(next).status, "filling", "the next one does not wait");
      assert.equal(usedToday("fill"), 1);
      assert.ok(Number(kvGet("fill.nextNewAt")) > Date.now());
      process.exit(0);
    `;
    try {
      for (const dir of ["data", "profile", "resume"]) mkdirSync(join(root, dir));
      const proc = Bun.spawn([process.execPath, "--eval", script], {
        cwd: resolve(import.meta.dir, ".."),
        env: {
          ...process.env,
          AUTO_APPLY_DATA: join(root, "data"),
          AUTO_APPLY_PROFILE: join(root, "profile"),
          AUTO_APPLY_RESUME_DIR: join(root, "resume"),
          AUTO_APPLY_PORT: "19000",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      assert.equal(code, 0, `${out}\n${err}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
