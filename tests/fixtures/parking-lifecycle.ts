import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "bun:test";
import type { WorkerHandle, WorkerOptions } from "../../src/worker";
import type { JobBrowser } from "../../src/chrome";
import type { Browser, FillRuntime } from "../../src/fill-session";

assert(process.env["AUTO_APPLY_DATA"] && process.env["AUTO_APPLY_PROFILE"] && process.env["AUTO_APPLY_RESUME_DIR"], "isolated paths required");
const scenario = process.argv[2];
const { config, jobDir, DATA } = await import("../../src/config");
config.approval = "gated";
config.targets.holdBack = false;
config.concurrency.fill = scenario?.startsWith("restart-") || scenario === "recovery-prefix" || scenario === "blocked-prefix" ? 2 : 1;
config.concurrency.prep = 0;
config.fillPauseSeconds = [0, 0];
config.schedule = { scanMinutes: 0, discoverMinutes: 0, trackMinutes: 0 };
config.limits.applyPerDay = 50;
config.limits.applySpreadHours = 0;
if (scenario === "usage-limit") {
  config.models.fill = "claude-code/opus";
  // The fill's own list replaces the global one: Sonnet is never tried for it.
  config.fallback = ["claude-code/sonnet"];
  config.models.fallback = { fill: "codex/gpt-6-sol" };
}

if (scenario === "target-isolation") {
  await import("./cdp-isolation");
  process.exit(0);
}

if (scenario === "browser") {
  const closed: string[] = [];
  const respond = (url: string): Response => {
    if (url.endsWith("/json/version")) return Response.json({});
    if (url.endsWith("/json/list"))
      return Response.json([
        { type: "page", id: "recent", title: "Other job", url: "https://fixture.invalid/other" },
        { type: "page", id: "draft", title: "Parked draft", url: "https://fixture.invalid/draft" },
        { type: "page", id: "obsolete", title: "Old tab", url: "https://fixture.invalid/old" },
      ]);
    closed.push(url.slice(url.lastIndexOf("/") + 1));
    return new Response("ok");
  };
  globalThis.fetch = Object.assign((input: string | URL | Request) => Promise.resolve(respond(input instanceof Request ? input.url : String(input))), {
    preconnect: globalThis.fetch.preconnect,
  });
  const chrome = await import("../../src/chrome");
  await chrome.pruneTabs(0, 1, new Set(["draft"]));
  assert.deepEqual(closed, ["obsolete"]);
  closed.length = 0;
  await chrome.pruneTabs(0, 1, new Set(["draft"]), new Set(["recent"]));
  assert.deepEqual(closed, ["recent"]);
  assert.equal(await chrome.screenshot(0, "missing-parked-tab"), null);
  process.exit(0);
}

const resume = await import("../../src/resume");
if (scenario === "frozen") {
  const dir = jobDir(1);
  writeFileSync(join(dir, resume.PDF_NAME), "original PDF bytes");
  writeFileSync(join(dir, resume.MAIN), "original main source");
  writeFileSync(join(dir, "resume.typ"), "original template");
  const frozen = resume.freezeResume(1);
  writeFileSync(join(dir, resume.PDF_NAME), "new working PDF bytes");
  writeFileSync(join(dir, resume.MAIN), "new working main source");
  assert.equal(resume.frozenResume(1, frozen.sha).pdf, frozen.pdf);
  assert.equal(readFileSync(frozen.pdf, "utf8"), "original PDF bytes");
  const source = join(dir, "applied", frozen.sha.slice(0, 12), resume.MAIN);
  chmodSync(source, 0o644);
  writeFileSync(source, "tampered source");
  assert.throws(() => resume.frozenResume(1, frozen.sha), /source SHA mismatch/);
  chmodSync(frozen.pdf, 0o644);
  writeFileSync(frozen.pdf, "tampered PDF");
  assert.throws(() => resume.frozenResume(1, frozen.sha), /PDF SHA mismatch/);
  process.exit(0);
}

interface SimulatedWorker {
  options: WorkerOptions;
  aborted: boolean;
  exit: () => void;
  fail: (error: string) => void;
}
const closedApplicationTabs: string[] = [];
const { promise: closeWait, resolve: releaseCloseWait } = Promise.withResolvers<undefined>();
const workers: SimulatedWorker[] = [];
const runWorker = (options: WorkerOptions): WorkerHandle => {
  const { promise: done, resolve } = Promise.withResolvers<Awaited<WorkerHandle["done"]>>();
  const worker: SimulatedWorker = {
    options,
    aborted: false,
    exit: () => {
      resolve({ status: "aborted", lastText: "" });
    },
    fail: error => {
      resolve({ status: "error", error, lastText: "" });
    },
  };
  workers.push(worker);
  return {
    done,
    abort: () => {
      worker.aborted = true;
    },
  };
};
const simulatedTabs = new Set<string>();
// Where the application's tab is: the employer's own site until a scenario sends it on to its ATS.
let tabUrl = "https://fixture.invalid/draft";
// Runs as the tab list is read: a scenario throws from it to fail CDP, or changes state mid-call.
let onTabs: (() => void) | null = null;
const jobBrowsers: JobBrowser[] = [];
let nextTab = 0;
let activateWait: Promise<void> | null = null;
const windowMoves: string[] = [];
if (scenario?.startsWith("restart-")) for (const id of [1, 2, 3, 4]) simulatedTabs.add(id === 1 ? "draft-tab" : `draft-tab-${id}`);
const browser: Browser = {
  ensureChrome: async () => {},
  closeApplicationTab: async (_slot: number, tabId: string, stillOwned: () => boolean) => {
    if (scenario === "cleanup-hung") await closeWait;
    if (!stillOwned()) return;
    closedApplicationTabs.push(tabId);
    simulatedTabs.delete(tabId);
  },
  pruneTabs: async () => {},
  screenshot: () => Promise.resolve(null),
  showWindows: (slot: number, visible: boolean) => {
    windowMoves.push(`${slot}:${visible ? "shown" : "hidden"}`);
    return Promise.resolve();
  },
  tabs: async () => {
    await Promise.resolve();
    onTabs?.();
    return [...simulatedTabs].map(id => ({ id, title: "Fixture requisition", url: tabUrl, ws: "" }));
  },
  activateApplicationTab: async (_slot: number, tabId: string) => {
    if (!simulatedTabs.has(tabId)) throw new Error("Missing saved draft tab");
    if (activateWait) await activateWait;
  },
  prepareJobBrowser: (_slot: number, saved: string | null, excluded: ReadonlySet<string>): Promise<JobBrowser> => {
    if (saved && excluded.has(saved)) return Promise.reject(new Error("Checkpoint belongs to another application"));
    const reused = saved !== null && simulatedTabs.has(saved);
    const id = saved !== null && reused ? saved : ++nextTab === 1 ? "draft-tab" : `draft-tab-${nextTab}`;
    simulatedTabs.add(id);
    let revoked = false;
    const owned = new Set([id]);
    const b: JobBrowser = {
      tabId: id,
      reused,
      port: config.chrome.proxyPort,
      ownsTarget: target => !revoked && owned.has(target),
      admitTarget: target => {
        if (!revoked) owned.add(target);
      },
      revoke: () => {
        revoked = true;
      },
      close: () => {
        revoked = true;
      },
    };
    jobBrowsers.push(b);
    return Promise.resolve(b);
  },
};
await mock.module("../../src/gmail", () => ({
  gmailStatus: () => ({ connected: false, address: null }),
  applicationMailbox: () => "",
  search: () => {
    throw new Error("mail forbidden in fixture");
  },
  read: () => {
    throw new Error("mail forbidden in fixture");
  },
  markRead: () => {
    throw new Error("mail forbidden in fixture");
  },
  archive: () => {
    throw new Error("mail forbidden in fixture");
  },
}));
await mock.module("../../src/digest", () => ({
  tickQuestionDigest: async () => {},
  digestStatus: () => null,
  sendQuestionDigest: async () => {},
}));
const { db, getJob, kvGet, kvSet, moveJob, updateJob } = await import("../../src/db");
const { to } = await import("../../src/status");
const { authorizeSubmit, fillPhase, isSubmitting, isVerifying, isRecovering } = await import("../../src/fill-state");
const core = await import("../../src/questions");
const { jobBlockers } = await import("../../src/blockers");
const { backedOff, backoffUntil, usedToday } = await import("../../src/limits");
const { Scheduler, retryPassingHandoffs } = await import("../../src/scheduler");
const { listJobs } = await import("../../src/listing");
// blocked-prefix: browser 1 exists but rests, so its drafts wait for it instead of moving to browser 0.
if (scenario === "blocked-prefix") kvSet("fill.rest.1", String(Date.now() + 864e5));
const scheduler = new Scheduler({ runWorker, browser });

function must<T>(value: T | null | undefined, what: string): T {
  if (value == null) throw new Error(`missing ${what}`);
  return value;
}
const jobRow = (id: number) => must(getJob(id), `job ${id}`);
const openGate = (jobId: number) => must(core.getOpenGate(jobId), `open gate for job ${jobId}`);
const workerAt = (index: number) => must(workers[index], `worker ${index}`);
const FOUND_AT = new Date().toISOString().slice(0, 19).replace("T", " ");
function addJob(id: number) {
  db.query("INSERT INTO jobs (id,url,source,company,title,status,approved_by,found_at) VALUES (?,?,?, ?,?,'approved','user',?)").run(
    id,
    `https://fixture.invalid/job/${id}`,
    "fixture",
    `Employer ${id}`,
    `Requisition ${id}`,
    FOUND_AT,
  );
  const dir = jobDir(id);
  writeFileSync(join(dir, resume.PDF_NAME), `PDF for job ${id}`);
  writeFileSync(join(dir, resume.MAIN), `source for job ${id}`);
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error(
    `fixture transition timed out: ${JSON.stringify({
      workers: workers.map(worker => worker.options.jobId),
      jobs: db.query("SELECT id,status,pending,note,fill_checkpoint FROM jobs ORDER BY id LIMIT 8").all(),
      gates: db.query("SELECT id,job_id,kind,state,text FROM question_gates WHERE state = 'open'").all(),
    })}`,
  );
}
const navigation = {
  tab_id: "draft-tab",
  url: "https://fixture.invalid/draft",
  step: "Requisition 1 / questions",
  notes: "Use candidate home; verify saved draft",
};
const question = {
  ...navigation,
  question: "Required salary?",
  context: "Employer 1 / annual USD base salary",
  options: [],
  why: "fact_missing",
  missing: "Required salary",
};
function call(worker: SimulatedWorker, name: string, args: Record<string, unknown>) {
  return must(worker.options.tools[name], `host tool ${name}`).handler(args);
}

if (scenario === "restart-setup") {
  for (const id of [1, 2, 3, 4]) {
    addJob(id);
    const frozen = resume.freezeResume(id);
    moveJob(id, "approved", to.filling());
    updateJob(id, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
    core.recordCheckpoint(id, {
      version: 1,
      slot: 0,
      tabId: id === 1 ? "draft-tab" : `draft-tab-${id}`,
      url: navigation.url,
      step: `Requisition ${id}`,
      notes: "Existing draft",
      resumeSha: frozen.sha,
      savedAt: new Date().toISOString(),
    });
  }
  core.parkGate(1, { kind: "question", text: "Still unknown?", context: "Employer 1 exact question", options: [] }, core.readCheckpoint(1));
  const answered = core.parkGate(
    2,
    { kind: "question", text: "Known after restart?", context: "Employer 2 exact question", options: [] },
    core.readCheckpoint(2),
  );
  core.answerGate(answered.id, "durable answer", "application");
  authorizeSubmit(3);
  const checkpoint = must(core.readCheckpoint(3), "checkpoint for job 3");
  core.recordCheckpoint(3, { ...checkpoint, slot: 1 });
  writeFileSync(join(DATA, "expected-sha.txt"), must(jobRow(2).resume_sha, "resume SHA for job 2"));
  process.exit(0);
}
if (scenario === "restart-resume") {
  scheduler.start();
  await until(() => workers.length === 1);
  assert.equal(jobRow(1).status, "needs_input");
  assert.equal(openGate(1).kind, "question");
  assert.equal(workerAt(0).options.jobId, 2);
  assert.equal(jobRow(2).resume_sha, readFileSync(join(DATA, "expected-sha.txt"), "utf8"));
  assert.equal(must(core.resumeContext(2).answers[0], "answer for job 2").answer, "durable answer");
  assert.equal(openGate(3).kind, "submission_ambiguous");
  assert.equal(isSubmitting(3), true);
  assert.equal(jobRow(4).status, "approved");
  assert.equal(core.respond(3, "approve"), false);
  process.exit(0);
}

// The final click is authorized and the worker has not reported: hold and reject must not turn the
// application into an ordinary held or rejected one, or the possible submission is never shown.
if (scenario === "hold-submitting-setup") {
  addJob(1);
  const frozen = resume.freezeResume(1);
  moveJob(1, "approved", to.filling());
  updateJob(1, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
  core.recordCheckpoint(1, {
    version: 1,
    slot: 0,
    tabId: "draft-tab",
    url: navigation.url,
    step: "Requisition 1",
    notes: "Existing draft",
    resumeSha: frozen.sha,
    savedAt: new Date().toISOString(),
  });
  authorizeSubmit(1);
  const { createHandler } = await import("../../src/server");
  const handle = createHandler(scheduler);
  for (const action of ["hold", "reject"]) {
    const res = await handle(
      new Request(`http://127.0.0.1:${config.port}/api/jobs/1/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, text: "" }),
      }),
    );
    assert.equal(res.status, 409, `${action} while the final submission is under way`);
    assert.match(((await res.json()) as { error?: string }).error ?? "", /submi/);
    assert.equal(jobRow(1).status, "filling");
    assert.equal(fillPhase(1), "submitting");
  }
  process.exit(0);
}
if (scenario === "hold-submitting-resume") {
  scheduler.start();
  assert.notEqual(jobRow(1).status, "held");
  assert.equal(fillPhase(1), "ambiguous");
  assert.equal(openGate(1).kind, "submission_ambiguous");
  process.exit(0);
}
// Before hold was refused during the final click, an application could be held with the click
// authorized and its worker stopped: status held, phase still submitting.
if (scenario === "restart-held-setup") {
  addJob(1);
  const frozen = resume.freezeResume(1);
  moveJob(1, "approved", to.filling());
  updateJob(1, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
  core.recordCheckpoint(1, {
    version: 1,
    slot: 0,
    tabId: "draft-tab",
    url: navigation.url,
    step: "Requisition 1",
    notes: "Existing draft",
    resumeSha: frozen.sha,
    savedAt: new Date().toISOString(),
  });
  authorizeSubmit(1);
  db.run("UPDATE jobs SET status = 'held', hold_reason = 'user', note = 'held by you' WHERE id = 1");
  process.exit(0);
}
if (scenario === "restart-held-resume") {
  scheduler.start();
  await Bun.sleep(100);
  assert.equal(jobRow(1).status, "needs_manual", "an application held after the final click is shown as unclear, not as held");
  assert.equal(fillPhase(1), "ambiguous");
  assert.equal(openGate(1).kind, "submission_ambiguous");
  assert.equal(core.readCheckpoint(1)?.tabId, "draft-tab");
  assert.deepEqual(
    workers.map(worker => worker.options.jobId),
    [],
    "nothing fills it again on its own",
  );
  process.exit(0);
}

if (scenario === "restart-verify-setup") {
  for (const id of [1, 2]) {
    addJob(id);
    const frozen = resume.freezeResume(id);
    moveJob(id, "approved", to.filling());
    updateJob(id, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
    core.recordCheckpoint(id, {
      version: 1,
      slot: 0,
      tabId: id === 1 ? "draft-tab" : `draft-tab-${id}`,
      url: navigation.url,
      step: `Requisition ${id}`,
      notes: "Existing draft",
      resumeSha: frozen.sha,
      savedAt: new Date().toISOString(),
    });
    authorizeSubmit(id);
    const gate = core.parkGate(id, { kind: "submission_ambiguous", text: "Timeout after final click" }, core.readCheckpoint(id));
    core.queueRecovery(id, gate.id);
  }
  assert.equal(fillPhase(1), "verify_queued");
  db.run("UPDATE fill_state SET phase = 'verifying' WHERE job_id = 2");
  process.exit(0);
}
if (scenario === "restart-verify-resume") {
  scheduler.start();
  await until(() => workers.length === 1);
  assert.equal(workerAt(0).options.jobId, 1, "the queued verification is still queued after the restart");
  assert.equal(isVerifying(1), true);
  assert.equal(isSubmitting(1), true);
  assert.equal(core.getOpenGate(1), null, "a queued verification is not turned back into an ambiguity gate");
  assert.equal(fillPhase(2), "ambiguous", "a verification interrupted mid-run is ambiguous again");
  assert.equal(openGate(2).kind, "submission_ambiguous");
  assert.equal(jobRow(2).status, "needs_manual");
  process.exit(0);
}

// A thousand older hand-offs waiting on the user sort before a draft a capacity refusal stopped; a
// restart must still resume it.
if (scenario === "capacity-backlog") {
  const backlog = db.query("INSERT INTO jobs (id,url,source,company,title,status,found_at) VALUES (?,?,'fixture',?,'Backlog','needs_manual',?)");
  db.transaction(() => {
    for (let id = -1000; id < 0; id++) backlog.run(id, `https://fixture.invalid/backlog/${-id}`, `Backlog ${-id}`, FOUND_AT);
  })();
  addJob(1);
  const frozen = resume.freezeResume(1);
  moveJob(1, "approved", to.filling());
  updateJob(1, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
  core.parkGate(
    1,
    { kind: "manual", text: "Codex error event: Codex is at capacity, please try again later", context: "", options: [] },
    {
      version: 1,
      slot: 0,
      tabId: "draft-tab",
      url: navigation.url,
      step: "Requisition 1",
      notes: "Existing draft",
      resumeSha: frozen.sha,
      savedAt: new Date().toISOString(),
    },
  );
  assert.equal(jobRow(1).status, "needs_manual");
  scheduler.start();
  await until(() => workers.length === 1);
  assert.equal(workerAt(0).options.jobId, 1, "a capacity hand-off behind a thousand older ones still resumes");
  process.exit(0);
}

if (scenario === "blocked-prefix") {
  const insert = db.query(
    "INSERT INTO jobs (id,url,source,company,title,status,approved_by,fill_checkpoint) VALUES (?,?, 'fixture', ?,?, 'approved','user',?)",
  );
  db.transaction(() => {
    for (let id = 1; id <= 1001; id++) {
      const checkpoint = {
        version: 1,
        slot: 1,
        tabId: `blocked-${id}`,
        url: null,
        step: "Other browser draft",
        notes: "Resume only in original slot",
        resumeSha: null,
        savedAt: new Date().toISOString(),
      };
      insert.run(id, `https://fixture.invalid/blocked/${id}`, `Blocked employer ${id}`, `Blocked requisition ${id}`, JSON.stringify(checkpoint));
    }
  })();
  addJob(1002);
  addJob(1003);
  const frozen = resume.freezeResume(1003);
  updateJob(1003, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
  simulatedTabs.add("eligible-draft");
  core.recordCheckpoint(1003, {
    version: 1,
    slot: 0,
    tabId: "eligible-draft",
    url: navigation.url,
    step: "Exact eligible draft",
    notes: "Resume this draft",
    resumeSha: frozen.sha,
    savedAt: new Date().toISOString(),
  });
  scheduler.pump();
  await until(() => workers.length === 1);
  assert.equal(jobRow(1003).status, "filling");
  assert.equal(jobRow(1002).status, "approved");
  assert.equal(must(core.readCheckpoint(1003), "checkpoint for job 1003").tabId, "eligible-draft");
  assert.equal(jobRow(1003).resume_sha, frozen.sha);
  await call(workerAt(0), "report_result", { outcome: "closed", note: "Fixture draft was closed" });
  workerAt(0).exit();
  await until(() => workers.length === 2);
  assert.equal(jobRow(1002).status, "filling");
  assert.equal(
    must(db.query<{ count: number }, []>("SELECT count(*) AS count FROM jobs WHERE id <= 1001 AND status != 'approved'").get(), "blocked job count").count,
    0,
  );
  process.exit(0);
}

if (scenario === "stranded-slot") {
  // Parked in browser 2 while concurrency.fill was higher; with one browser now, browser 0 takes it.
  addJob(1);
  const frozen = resume.freezeResume(1);
  updateJob(1, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
  core.recordCheckpoint(1, {
    version: 1,
    slot: 2,
    tabId: "gone-tab",
    url: null,
    step: "Draft from a browser that no longer opens",
    notes: "Resume from the site's draft",
    resumeSha: frozen.sha,
    savedAt: new Date().toISOString(),
  });
  scheduler.pump();
  await until(() => workers.length === 1);
  assert.equal(jobRow(1).status, "filling");
  assert.equal(workerAt(0).options.cdpPort !== undefined, true);
  assert.match(workerAt(0).options.prompt, /THE SAVED TAB IS GONE/);
  process.exit(0);
}

if (scenario === "recovery-prefix") {
  for (const id of [1, 2, 3, 4]) addJob(id);
  updateJob(1, { company: "Shared employer", company_key: "shared-employer" });
  updateJob(2, { company: "Shared employer", company_key: "shared-employer" });
  for (const id of [1, 2, 4]) {
    const frozen = resume.freezeResume(id);
    updateJob(id, { resume_sha: frozen.sha });
    moveJob(id, "approved", to.filling());
    const tabId = `recovery-${id}`;
    simulatedTabs.add(tabId);
    core.recordCheckpoint(id, {
      version: 1,
      slot: id === 2 ? 1 : 0,
      tabId,
      url: navigation.url,
      step: `Requisition ${id}`,
      notes: "Saved draft",
      resumeSha: frozen.sha,
      savedAt: new Date().toISOString(),
    });
    const gate = core.parkGate(id, { kind: "manual", text: "Saved login failure" }, core.readCheckpoint(id));
    if (id !== 2) core.queueRecovery(id, gate.id);
  }
  await scheduler.reserveBrowser(2, openGate(2).id);
  await until(() => workers.length === 1);
  assert.equal(workerAt(0).options.jobId, 4, "skip blocked recovery, preserve the next recovery's priority");
  assert.equal(jobRow(1).status, "approved");
  const parked = call(workerAt(0), "need_manual", { ...navigation, cause: "other", tab_id: "recovery-4", reason: "Still blocked" });
  await until(() => core.getOpenGate(4) !== null);
  workerAt(0).exit();
  await parked;
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, 3, "unrunnable recovery must not block fresh work");
  assert.equal(openGate(4).kind, "manual");
  assert.equal(core.manualLeases().get(1), 2);
  process.exit(0);
}

if (scenario === "freshest-first") {
  addJob(1);
  addJob(2);
  db.query("UPDATE jobs SET posted_at = ? WHERE id = 1").run(new Date(Date.now() - 30 * 864e5).toISOString());
  scheduler.pump();
  await until(() => workers.length === 1);
  assert.equal(workerAt(0).options.jobId, 2, "the posting opened most recently is applied to first, whatever was found first");
  process.exit(0);
}

if (scenario === "cover-letter" || scenario === "cover-letter-sent" || scenario === "owner-prose") {
  config.coverLetters = scenario === "owner-prose" ? "skip" : "draft";
  config.ownWritingAbove = 80;
  delete config.coverLetterMinScore;
}
// `coverLetterMinScore` alone decides the letter: the worker's own goes in unread at or above it, the rest are dropped.
if (scenario === "cover-letter-min" || scenario === "cover-letter-min-dropped") {
  config.coverLetters = "draft";
  config.ownWritingAbove = 80;
  config.coverLetterMinScore = 85;
}
if (scenario === "paced") {
  config.limits.applySpreadHours = 24;
  config.limits.applyPerDay = 100;
}
addJob(1);
// The owner writes for a job scoring above `ownWritingAbove`; the worker's own letter goes in at or below it.
if (scenario === "cover-letter") db.query("UPDATE jobs SET score = 91 WHERE id = 1").run();
if (scenario === "owner-prose") db.query("UPDATE jobs SET score = 91 WHERE id = 1").run();
if (scenario === "cover-letter-sent") db.query("UPDATE jobs SET score = 80 WHERE id = 1").run();
if (scenario === "cover-letter-min") db.query("UPDATE jobs SET score = 91 WHERE id = 1").run();
if (scenario === "cover-letter-min-dropped") db.query("UPDATE jobs SET score = 84 WHERE id = 1").run();
if (
  [
    "paced",
    "release",
    "manual",
    "manual-same-employer",
    "manual-lost-tab",
    "confirm",
    "terminal-success",
    "terminal-closed",
    "cleanup-settled",
    "cleanup-shared",
    "cleanup-evidence",
    "cleanup-hung",
    "terminal-persistence-failure",
  ].includes(scenario ?? "")
)
  addJob(2);
if (scenario === "paced") db.query("UPDATE jobs SET posted_at = ? WHERE id = 2").run(new Date(Date.now() - 3 * 864e5).toISOString());
if (["manual-same-employer", "terminal-success", "terminal-closed", "terminal-persistence-failure", "cleanup-settled", "cleanup-hung"].includes(scenario ?? ""))
  updateJob(2, { company: jobRow(1).company, company_key: jobRow(1).company_key });
scheduler.pump();
await until(() => workers.length === 1);
const first = workerAt(0);
const initialSha = must(jobRow(1).resume_sha, "resume SHA for job 1");
if (scenario === "cleanup-settled" || scenario === "cleanup-shared" || scenario === "cleanup-evidence" || scenario === "cleanup-hung") {
  if (scenario === "cleanup-shared") {
    const frozen = resume.freezeResume(2);
    updateJob(2, { resume_sha: frozen.sha, resume_frozen_at: new Date().toISOString() });
    core.recordCheckpoint(2, {
      version: 1,
      slot: 0,
      tabId: "draft-tab",
      url: navigation.url,
      step: "Shared checkpoint",
      notes: "Must preserve shared target",
      resumeSha: frozen.sha,
      savedAt: new Date().toISOString(),
    });
  }
  await call(first, "report_result", { outcome: "closed", note: "Posting expired" });
  if (scenario === "cleanup-evidence") authorizeSubmit(1);
  assert.deepEqual(closedApplicationTabs, [], "tab remains open until the worker process exits");
  first.exit();
  if (scenario === "cleanup-hung") {
    await until(() => workers.length === 2);
    releaseCloseWait(undefined);
    await Bun.sleep(10);
    assert.deepEqual(closedApplicationTabs, [], "late cleanup cannot close after scheduler ownership transfers");
    process.exit(0);
  }
  await until(() => !scheduler.activeFillSession(1));
  assert.deepEqual(
    closedApplicationTabs,
    scenario === "cleanup-settled" ? ["draft-tab"] : [],
    "cleanup closes only a settled, unshared checkpoint without submission evidence",
  );
  if (scenario === "cleanup-shared") assert.equal(simulatedTabs.has("draft-tab"), true);
  if (scenario === "cleanup-settled") {
    await until(() => workers.length === 2);
    assert.equal(workerAt(1).options.jobId, 2, "slot and same-employer ownership release only after tab cleanup");
  }
  process.exit(0);
}
if (scenario === "owner-prose") {
  assert.doesNotMatch(first.options.prompt, /Editing a free-text answer|humanizer|edit it as .* below says/i);
  assert.match(first.options.prompt, /candidate writes the prose of this application themselves/);
  assert.match(first.options.prompt, /takes precedence over the low-stakes icebreakers and words the posting asks for below/);
  assert.match(first.options.prompt, /never write a cover letter/);
  assert.match(first.options.prompt, /Before final submit:.*re-observe and verify all fields/);
  process.exit(0);
}

if (scenario === "release" || scenario === "quick-answer") {
  const parking = call(first, "ask_user", question);
  await until(() => core.getOpenGate(1) !== null);
  assert.equal(first.aborted, true);
  assert.equal(jobRow(1).status, "needs_input");
  assert.equal(scheduler.fillSlot(1), null);
  assert.equal(isSubmitting(1), false);
  if (scenario === "quick-answer") {
    assert.equal(core.respond(1, "100000"), true);
    assert.equal(core.respond(1, "200000"), false);
    config.limits.applyPerDay = 1;
    writeFileSync(join(jobDir(1), resume.PDF_NAME), "changed working PDF must not upload");
    writeFileSync(join(jobDir(1), resume.MAIN), "changed working source must not freeze");
  }
  scheduler.pump();
  assert.equal(workers.length, 1, "abort is not process exit; slot must not be reused yet");
  await call(first, "report_result", { outcome: "failed", cause: "no_response", note: "late old callback" });
  assert.equal(jobRow(1).status, scenario === "release" ? "needs_input" : "approved");
  first.exit();
  await parking;
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, scenario === "release" ? 2 : 1);
  if (scenario === "release") {
    assert.equal(jobRow(1).status, "needs_input");
    assert.equal(scheduler.fillSlot(1), null);
  } else {
    assert.equal(usedToday("fill"), 1, "a resume is not counted as a new application");
    assert.equal(jobRow(1).resume_sha, initialSha);
    assert.equal(readFileSync(resume.frozenResume(1, initialSha).pdf, "utf8"), "PDF for job 1");
    assert.match(await call(workerAt(1), "ask_user", question), /100000/);
    await call(first, "report_result", { outcome: "submitted", note: "stale generation" });
    assert.equal(jobRow(1).status, "filling");
    assert.equal(core.getOpenGate(1), null);
  }
} else if (scenario === "skip") {
  const reply = await call(first, "skip_application", { requires: "cover_letter", note: "Cover Letter* (required upload)" });
  assert.match(reply, /skipped/);
  first.exit();
  assert.equal(jobRow(1).status, "skipped");
  assert.match(jobRow(1).note ?? "", /^requires a cover letter: Cover Letter\*/);
  assert.equal(core.getOpenGate(1), null);
  await until(() => !scheduler.activeFillSession(1));
} else if (scenario === "cover-letter") {
  const field = { ...navigation, field: "Cover Letter* (text box)" };
  const letter = Array.from({ length: 90 }, (_, i) => `word${i}`).join(" ");
  assert.match(await call(first, "skip_application", { requires: "cover_letter", note: "Cover Letter*" }), /^ERROR: draft the letter/);
  assert.match(await call(first, "cover_letter", { ...field, draft: "Too short." }), /^ERROR: the draft has 2 words/);
  assert.match(await call(first, "cover_letter", { ...field, draft: `${letter} — more` }), /^ERROR: the draft uses an em or en dash/);
  const parking = call(first, "cover_letter", { ...field, draft: letter });
  await until(() => core.getOpenGate(1) !== null);
  const gate = must(core.getOpenGate(1), "cover letter gate");
  assert.match(first.options.prompt, /The candidate writes the prose of this application themselves/);
  assert.match(first.options.prompt, /Ask in the same way for an answer the employer says must be written without AI/);
  assert.match(first.options.prompt, /written without AI and the candidate has not written it/);
  assert.match(first.options.prompt, /the application parks while the candidate reads and edits your draft/);
  assert.match(first.options.prompt, /Editing a free-text answer[\s\S]*# Humanizer: remove AI writing patterns/);
  assert.equal(gate.kind, "cover_letter");
  assert.deepEqual(gate.options, [letter], "the draft travels on the gate for the owner to edit");
  assert.equal(jobRow(1).status, "needs_input", "a letter waits for the owner even though nothing else would");
  first.exit();
  await parking;
  assert.equal(core.respond(1, "My edited letter."), true);
  scheduler.pump();
  await until(() => workers.length === 2);
  assert.equal(readFileSync(join(jobDir(1), "cover_letter.txt"), "utf8"), "My edited letter.\n");
  assert.match(await call(workerAt(1), "cover_letter", { ...field, draft: letter }), /Enter it exactly as written:\n\nMy edited letter\.$/);
} else if (scenario === "cover-letter-sent") {
  const field = { ...navigation, field: "Cover Letter* (text box)" };
  const letter = Array.from({ length: 90 }, (_, i) => `word${i}`).join(" ");
  assert.match(first.options.prompt, /No one reads this letter before it is sent/);
  assert.match(first.options.prompt, /For free-text questions \("why this company"\), write a concise/);
  assert.match(await call(first, "cover_letter", { ...field, draft: "Too short." }), /^ERROR: the draft has 2 words/);
  const reply = await call(first, "cover_letter", { ...field, draft: letter });
  assert.ok(
    reply.endsWith(`Enter it exactly as written:

${letter}`),
    "the worker's own letter comes straight back to be entered",
  );
  assert.equal(core.getOpenGate(1), null, "nothing waits for the owner");
  assert.equal(jobRow(1).status, "filling");
  assert.equal(first.aborted, false);
  assert.equal(
    readFileSync(join(jobDir(1), "cover_letter.txt"), "utf8"),
    `${letter}
`,
  );
  assert.equal(core.approvedCoverLetter(1), letter, "a later worker on this application is handed the same letter");
  assert.match(await call(first, "cover_letter", { ...field, draft: `${letter} changed` }), new RegExp(`Enter it exactly as written:\n\n${letter}$`));
} else if (scenario === "cover-letter-min") {
  const field = { ...navigation, field: "Cover Letter* (text box)" };
  const letter = Array.from({ length: 90 }, (_, i) => `word${i}`).join(" ");
  assert.match(first.options.prompt, /not even the candidate, so the editing step is mandatory/);
  assert.match(first.options.prompt, /Editing a free-text answer[\s\S]*# Humanizer: remove AI writing patterns/);
  assert.match(first.options.prompt, /The candidate writes the prose of this application themselves/, "the essays stay the owner's above ownWritingAbove");
  assert.match(await call(first, "skip_application", { requires: "cover_letter", note: "Cover Letter*" }), /^ERROR: draft the letter/);
  assert.match(await call(first, "cover_letter", { ...field, draft: "Too short." }), /^ERROR: the draft has 2 words/);
  const reply = await call(first, "cover_letter", { ...field, draft: letter });
  assert.ok(
    reply.endsWith(`Enter it exactly as written:

${letter}`),
    "the letter comes straight back to be entered",
  );
  assert.equal(core.getOpenGate(1), null, "nothing waits for the owner, though approval is gated and the score is above ownWritingAbove");
  assert.equal(jobRow(1).status, "filling");
  assert.equal(first.aborted, false);
  assert.equal(
    readFileSync(join(jobDir(1), "cover_letter.txt"), "utf8"),
    `${letter}
`,
  );
  assert.equal(core.approvedCoverLetter(1), letter, "stored for a later worker on this application");
} else if (scenario === "cover-letter-min-dropped") {
  assert.match(first.options.prompt, /never write a cover letter/);
  assert.equal(first.options.tools["cover_letter"], undefined, "a job below coverLetterMinScore gets no letter to write");
  const reply = await call(first, "skip_application", { requires: "cover_letter", note: "Cover Letter* (required upload)" });
  assert.match(reply, /skipped/);
  first.exit();
  assert.equal(jobRow(1).status, "skipped");
  assert.match(jobRow(1).note ?? "", /^requires a cover letter: Cover Letter\*/);
  assert.equal(core.getOpenGate(1), null);
  assert.equal(existsSync(join(jobDir(1), "cover_letter.txt")), false);
  await until(() => !scheduler.activeFillSession(1));
} else if (scenario === "skip-after-submit") {
  assert.equal(authorizeSubmit(1), true);
  assert.match(await call(first, "skip_application", { requires: "references", note: "References*" }), /cannot be skipped/);
  assert.equal(jobRow(1).status, "filling");
  // An hCaptcha anywhere but Lever is a block for the candidate to finish by hand, never a skip.
  assert.match(
    await call(first, "skip_application", { requires: "hcaptcha", note: "Three drag puzzles rejected; form came back" }),
    /^ERROR: .*need_manual.*"blocked"/,
  );
  assert.equal(jobRow(1).status, "filling");
  assert.equal(isSubmitting(1), true);
  assert.match(first.options.prompt, /A CAPTCHA is the exception: one that rejects every honest attempt is always `need_manual` with cause `blocked`/);
  // The application was on Lever once, but neither its posting nor its tab is now: that is no reason to skip.
  tabUrl = "https://jobs.lever.co/acme/0b1c2d3e/apply";
  await call(first, "checkpoint", { ...navigation, url: tabUrl });
  tabUrl = "https://fixture.invalid/draft";
  assert.match(
    await call(first, "skip_application", { requires: "hcaptcha", note: "Three drag puzzles rejected; form came back" }),
    /^ERROR: .*need_manual.*"blocked"/,
  );
  assert.equal(jobRow(1).status, "filling");
  assert.equal(isSubmitting(1), true);
  // Lever's hCaptcha rejects every submit from this machine: that application is dropped.
  tabUrl = "https://jobs.lever.co/acme/0b1c2d3e/apply";
  // ...but not by a worker whose session is replaced while its tabs are read.
  const sessions = (scheduler as unknown as { rt: FillRuntime }).rt.sessions;
  const own = must(sessions.get(1), "the worker's fill session");
  onTabs = () => sessions.set(1, { ...own });
  assert.equal(
    await call(first, "skip_application", { requires: "hcaptcha", note: "Three drag puzzles rejected; form came back" }),
    "ERROR: stale or parked fill worker; no action recorded.",
  );
  onTabs = null;
  assert.equal(jobRow(1).status, "filling");
  assert.equal(isSubmitting(1), true, "the submission mark stays");
  sessions.set(1, own);
  assert.match(await call(first, "skip_application", { requires: "hcaptcha", note: "Three drag puzzles rejected; form came back" }), /skipped/);
  first.exit();
  assert.equal(jobRow(1).status, "skipped");
  assert.match(jobRow(1).note ?? "", /^requires an hCaptcha this machine cannot pass: Three drag/);
  assert.equal(isSubmitting(1), false);
  assert.equal(core.getOpenGate(1), null);
  await until(() => !scheduler.activeFillSession(1));
} else if (scenario === "refused-submit" || scenario === "unclear-submit") {
  // The page showed the requisition id before the final click; the hand-off after it must keep it.
  core.recordCheckpoint(1, { ...must(core.readCheckpoint(1), "checkpoint before the final click"), requisitionId: "REQ-001" });
  assert.equal(authorizeSubmit(1), true);
  const refused = scenario === "refused-submit";
  const parking = call(first, "need_manual", {
    ...navigation,
    cause: "site_down",
    reason: "Submit returned HTTP 500 three times",
    ...(refused ? { not_submitted: "Unable to accept your application. Please try again later." } : {}),
  });
  await until(() => core.getOpenGate(1) !== null);
  first.exit();
  await parking;
  await until(() => !scheduler.activeFillSession(1));
  assert.equal(openGate(1).kind, refused ? "manual" : "submission_ambiguous");
  assert.equal(isSubmitting(1), !refused);
  assert.equal(core.readCheckpoint(1)?.requisitionId, "REQ-001", "need_manual keeps the requisition id recorded before the final click");
  db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 4 * 3600_000).toISOString());
  retryPassingHandoffs();
  scheduler.pump();
  if (refused) {
    await until(() => workers.length === 2);
    assert.equal(workerAt(1).options.jobId, 1, "the site's own refusal makes the outage retryable");
  } else {
    await until(() => workers.length === 2);
    assert.equal(workerAt(1).options.jobId, 1, "an unclear outcome is checked without the user");
    assert.equal(isVerifying(1), true);
    const unresolved = call(workerAt(1), "verify_status", { ...navigation, outcome: "unresolved", evidence: "No candidate portal; no confirmation mail yet" });
    await until(() => core.getOpenGate(1)?.kind === "submission_ambiguous");
    workerAt(1).exit();
    await unresolved;
    await until(() => !scheduler.activeFillSession(1));
    db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 4 * 3600_000).toISOString());
    retryPassingHandoffs();
    scheduler.pump();
    await Bun.sleep(20);
    assert.equal(workers.length, 2, "the second check waits a day");
    db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 25 * 3600_000).toISOString());
    retryPassingHandoffs();
    scheduler.pump();
    await until(() => workers.length === 3);
    const again = call(workerAt(2), "verify_status", { ...navigation, outcome: "unresolved", evidence: "Still no confirmation mail" });
    await until(() => core.getOpenGate(1)?.kind === "submission_ambiguous");
    workerAt(2).exit();
    await again;
    await until(() => !scheduler.activeFillSession(1));
    db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 48 * 3600_000).toISOString());
    retryPassingHandoffs();
    scheduler.pump();
    await Bun.sleep(20);
    assert.equal(workers.length, 3, "two checks only; what they could not settle waits for the user");
    assert.equal(jobRow(1).status, "needs_manual");
    assert.equal(openGate(1).kind, "submission_ambiguous");
  }
} else if (scenario === "retry-crash") {
  first.fail("worker crashed");
  await until(() => core.getOpenGate(1) !== null);
  await until(() => !scheduler.activeFillSession(1));
  retryPassingHandoffs();
  assert.equal(jobRow(1).status, "needs_manual", "a host-recorded stop waits half an hour");
  db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 3600_000).toISOString());
  retryPassingHandoffs();
  scheduler.pump();
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, 1);
  workerAt(1).fail("worker crashed again");
  await until(() => core.getOpenGate(1) !== null && jobRow(1).status === "needs_manual");
  await until(() => !scheduler.activeFillSession(1));
  db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 3600_000).toISOString());
  retryPassingHandoffs();
  scheduler.pump();
  await Bun.sleep(20);
  assert.equal(workers.length, 2, "the second retry waits three hours");
  db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 4 * 3600_000).toISOString());
  retryPassingHandoffs();
  scheduler.pump();
  await until(() => workers.length === 3);
  workerAt(2).fail("worker crashed a third time");
  await until(() => core.getOpenGate(1) !== null && jobRow(1).status === "needs_manual");
  await until(() => !scheduler.activeFillSession(1));
  db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 4 * 3600_000).toISOString());
  retryPassingHandoffs();
  assert.equal(jobRow(1).status, "failed", "a stop that never clears is marked failed, not left for the user");
  assert.equal(core.getOpenGate(1), null);
  assert.match(jobRow(1).note ?? "", /^gave up after 3 tries \(unknown\)/);
} else if (scenario === "paced") {
  await call(first, "report_result", { outcome: "submitted", note: "Submitted" });
  first.exit();
  await until(() => !scheduler.activeFillSession(1));
  scheduler.pump();
  assert.equal(workers.length, 1, "the next new application waits out its share of the day");
  assert.equal(jobRow(2).status, "approved");
  const gap = Number(db.query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'fill.nextNewAt'").get()?.value) - Date.now();
  assert.ok(gap > 14 * 60_000 && gap <= 14.4 * 60_000, `gap ${gap}`);
  addJob(3);
  scheduler.pump();
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, 3, "a posting opened today does not wait out the gap");
  assert.equal(jobRow(2).status, "approved");
} else if (scenario === "stale-blocker") {
  const parking = call(first, "need_manual", { ...navigation, cause: "browser", reason: "Clicks time out; reads work" });
  await until(() => core.getOpenGate(1) !== null);
  const older = openGate(1);
  first.exit();
  await parking;
  await until(() => !scheduler.activeFillSession(1));
  assert.equal(jobBlockers(1).at(-1)?.gate_id, older.id);
  const newer = core.parkGate(1, { kind: "manual", text: "Different stop, no cause recorded" }, core.readCheckpoint(1));
  assert.notEqual(newer.id, older.id);
  retryPassingHandoffs();
  scheduler.pump();
  await Bun.sleep(20);
  assert.equal(workers.length, 1, "a blocker recorded for the older gate does not retry the newer one");
  assert.equal(jobRow(1).status, "needs_manual");
  assert.equal(openGate(1).id, newer.id);
} else if (scenario === "crash") {
  await call(first, "checkpoint", navigation);
  assert.throws(() => call(first, "report_result", { outcome: "failed", note: "no cause given" }), /cause must be one of/);
  first.fail("worker crashed");
  await until(() => core.getOpenGate(1) !== null);
  assert.equal(openGate(1).kind, "manual");
  assert.deepEqual(
    jobBlockers(1).map(b => [b.cause, b.detail]),
    [["unknown", "Worker ended without a verified outcome (worker crashed)."]],
  );
} else if (scenario === "capacity") {
  await call(first, "checkpoint", navigation);
  first.fail("Codex error event: Codex is at capacity, please try again later (code=turn_rate_limit_exceeded)");
  await until(() => !scheduler.activeFillSession(1));
  assert.equal(jobRow(1).status, "approved", "back in the fill queue, not parked for a person");
  assert.equal(core.getOpenGate(1), null);
  assert.equal(jobBlockers(1).length, 0, "a capacity refusal is not a blocker");
  assert.equal(isRecovering(1), true);
  assert.equal(backedOff(), true);
  scheduler.pump();
  assert.equal(workers.length, 1, "nothing starts while the provider is at capacity");
  kvSet("backoff.until", "0");
  scheduler.pump();
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, 1, "the same draft resumes");
  assert.equal(jobRow(1).resume_sha, initialSha);
  assert.equal(usedToday("fill"), 1, "resuming is not a new application");
} else if (scenario === "usage-limit") {
  assert.equal(first.options.model, "claude-code/opus");
  assert.match(first.options.prompt, /# Humanizer: remove AI writing patterns/);
  await call(first, "checkpoint", navigation);
  const claudeResets = Date.now() + 3 * 3_600_000;
  first.fail(`Claude usage limit reached (five_hour, resets ${new Date(claudeResets).toISOString()}): limit reached`);
  // Nothing pauses, so the draft goes straight back to a browser.
  scheduler.pump();
  await until(() => workers.length === 2);
  assert.equal(backedOff(), false, "a usage limit with a fallback left does not pause the app");
  assert.equal(core.getOpenGate(1), null, "not parked for a person");
  const second = workerAt(1);
  assert.equal(second.options.jobId, 1, "the same draft resumes");
  assert.equal(second.options.model, "codex/gpt-6-sol", "on the fallback model");
  assert.match(second.options.prompt, /RESUMING an application/);
  // A Codex fill edits its free-text answers with the same humanizer rules as a Claude Code one.
  assert.match(second.options.prompt, /Editing a free-text answer[\s\S]*# Humanizer: remove AI writing patterns/);
  assert.equal(jobRow(1).resume_sha, initialSha);
  assert.equal(usedToday("fill"), 1, "resuming is not a new application");
  // The fallback runs out too: nothing is left to move to, so the app waits for the first of the two
  // to reset (Codex's, in 2 hours), not the doubling pause.
  await call(second, "checkpoint", navigation);
  const codexResets = Date.now() + 2 * 3_600_000;
  second.fail("You've hit your usage limit. Try again in 2 hours.");
  await until(() => !scheduler.activeFillSession(1));
  assert.equal(backedOff(), true);
  assert.ok(Math.abs(backoffUntil() - codexResets) < 60_000, `paused until Codex resets, not ${new Date(backoffUntil()).toISOString()}`);
  scheduler.pump();
  assert.equal(workers.length, 2, "nothing starts before then");
  // Once Codex's limit has lifted, the draft resumes on it; Claude's is still running.
  kvSet("limit.codex", "0");
  kvSet("backoff.until", "0");
  scheduler.pump();
  await until(() => workers.length === 3);
  assert.equal(workerAt(2).options.model, "codex/gpt-6-sol");
  assert.ok(Number(kvGet("limit.claude:default")) > claudeResets, "Claude's account stays out until just after its reset");
} else if (scenario === "retry-browser" || scenario === "retry-site-down" || scenario === "retry-backlog") {
  const cause = scenario === "retry-site-down" ? "site_down" : "browser";
  const parking = call(first, "need_manual", { ...navigation, cause, reason: "Clicks time out; reads work" });
  await until(() => core.getOpenGate(1) !== null);
  first.exit();
  await parking;
  await until(() => !scheduler.activeFillSession(1));
  if (scenario === "retry-backlog") {
    // A thousand older hand-offs waiting on the user sort before it; they must not hide it from the retry.
    const backlog = db.query("INSERT INTO jobs (id,url,source,company,title,status,found_at) VALUES (?,?,'fixture',?,'Backlog','needs_manual',?)");
    db.transaction(() => {
      for (let id = -1000; id < 0; id++) backlog.run(id, `https://fixture.invalid/backlog/${-id}`, `Backlog ${-id}`, FOUND_AT);
    })();
    retryPassingHandoffs();
    scheduler.pump();
    await until(() => workers.length === 2);
    assert.equal(workerAt(1).options.jobId, 1, "a retryable hand-off behind a thousand older ones is still retried");
    process.exit(0);
  }
  if (cause === "site_down") {
    retryPassingHandoffs();
    assert.equal(jobRow(1).status, "needs_manual", "an outage gets a few hours before the retry");
    db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 4 * 3600_000).toISOString());
    db.query("UPDATE blockers SET at = datetime('now', '-4 hours') WHERE job_id = 1").run();
  }
  retryPassingHandoffs();
  scheduler.pump();
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, 1, "the same draft is tried again without the user");
  assert.equal(jobRow(1).resume_sha, initialSha);
  if (cause === "browser") {
    const again = call(workerAt(1), "need_manual", { ...navigation, cause, reason: "Clicks still time out" });
    await until(() => core.getOpenGate(1) !== null);
    workerAt(1).exit();
    await again;
    await until(() => !scheduler.activeFillSession(1));
    retryPassingHandoffs();
    scheduler.pump();
    assert.equal(jobRow(1).status, "needs_manual", "the second retry waits an hour");
    assert.equal(workers.length, 2);
    db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 2 * 3600_000).toISOString());
    retryPassingHandoffs();
    scheduler.pump();
    await until(() => workers.length === 3);
    const third = call(workerAt(2), "need_manual", { ...navigation, cause, reason: "Clicks still time out" });
    await until(() => core.getOpenGate(1) !== null);
    workerAt(2).exit();
    await third;
    await until(() => !scheduler.activeFillSession(1));
    db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 2 * 3600_000).toISOString());
    retryPassingHandoffs();
    scheduler.pump();
    assert.equal(jobRow(1).status, "needs_manual", "the third retry waits six hours");
    assert.equal(workers.length, 3);
    db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 7 * 3600_000).toISOString());
    retryPassingHandoffs();
    scheduler.pump();
    await until(() => workers.length === 4);
    const fourth = call(workerAt(3), "need_manual", { ...navigation, cause, reason: "Clicks still time out" });
    await until(() => core.getOpenGate(1) !== null);
    workerAt(3).exit();
    await fourth;
    await until(() => !scheduler.activeFillSession(1));
    db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 7 * 3600_000).toISOString());
    retryPassingHandoffs();
    assert.equal(jobRow(1).status, "failed", "three retries only: a browser stop that never clears is marked failed");
    assert.equal(workers.length, 4);
  }
} else if (scenario === "manual-same-employer") {
  const parking = call(first, "need_manual", { ...navigation, cause: "other", reason: "CAPTCHA/session needs human" });
  await until(() => core.getOpenGate(1) !== null);
  const gate = openGate(1);
  first.exit();
  await parking;
  await until(() => !scheduler.activeFillSession(1));
  scheduler.pump();
  assert.equal(workers.length, 1, "a new application waits while the employer's started one is unfinished");
  assert.equal(jobRow(2).status, "approved");
  scheduler.scheduleRecovery(1, gate.id);
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, 1);
  scheduler.pump();
  assert.equal(workers.length, 2, "nor while that one resumes its draft");
  await call(workerAt(1), "report_result", { outcome: "submitted", note: "Submitted after recovery" });
  workerAt(1).exit();
  await until(() => workers.length === 3);
  assert.equal(workerAt(2).options.jobId, 2);
} else if (["manual", "manual-lost-tab"].includes(scenario ?? "")) {
  if (scenario === "manual-lost-tab") simulatedTabs.delete(navigation.tab_id);
  const parking = call(first, "need_manual", { ...navigation, cause: "blocked", reason: "CAPTCHA/session needs human" });
  await until(() => core.getOpenGate(1) !== null);
  const gate = openGate(1);
  assert.deepEqual(
    jobBlockers(1).map(b => b.cause),
    ["blocked"],
  );
  assert.match(jobBlockers(1)[0]?.detail ?? "", /^CAPTCHA\/session needs human/);
  await assert.rejects(scheduler.reserveBrowser(1, gate.id));
  scheduler.pump();
  assert.equal(workers.length, 1, "stopping worker still owns the slot");
  first.exit();
  await parking;
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, 2);
  assert.equal(scheduler.fillSlot(1), null);
  assert.equal(core.manualLeases().size, 0);
  assert.equal(core.getOpenGate(1)?.id, gate.id);
  await assert.rejects(scheduler.reserveBrowser(1, gate.id), "another worker owns the reused browser");
  await call(workerAt(1), "report_result", { outcome: "closed", note: "Other posting closed" });
  workerAt(1).exit();
  await until(() => !scheduler.activeFillSession(2));
  if (scenario === "manual-lost-tab") {
    await assert.rejects(scheduler.reserveBrowser(1, gate.id));
    assert.equal(core.manualLeases().size, 0, "missing target must not leave a reservation");
  }
  scheduler.scheduleRecovery(1, gate.id);
  await until(() => workers.length === 3);
  assert.equal(workerAt(2).options.jobId, 1);
  assert.equal(jobRow(1).resume_sha, initialSha);
} else if (scenario === "manual-reservation" || scenario === "manual-activation-race") {
  const parking = call(first, "need_manual", { ...navigation, cause: "other", reason: "Human inspection requested" });
  await until(() => core.getOpenGate(1) !== null);
  const gate = openGate(1);
  first.exit();
  await parking;
  await until(() => !scheduler.activeFillSession(1));
  if (scenario === "manual-activation-race") {
    const activation = Promise.withResolvers<undefined>();
    activateWait = activation.promise;
    const reserving = scheduler.reserveBrowser(1, gate.id);
    scheduler.scheduleRecovery(1, gate.id);
    assert.equal(workers.length, 1, "activating browser remains busy after gate resolution");
    activation.resolve(undefined);
    await assert.rejects(reserving);
    await until(() => workers.length === 2);
    assert.equal(workerAt(1).options.jobId, 1);
    assert.equal(core.manualLeases().size, 0);
  } else {
    await scheduler.reserveBrowser(1, gate.id);
    assert.equal(scheduler.manualBrowserReserved(1), true);
    assert.deepEqual(windowMoves, ["0:shown"], "an inspected browser comes on screen");
    assert.equal(scheduler.fillSlot(1), 0);
    addJob(2);
    scheduler.pump();
    assert.equal(workers.length, 1);
    assert.throws(() => {
      scheduler.releaseBrowser(1, "stale-gate");
    });
    assert.equal(scheduler.manualBrowserReserved(1), true);
    scheduler.releaseBrowser(1, gate.id);
    assert.deepEqual(windowMoves, ["0:shown", "0:hidden"], "a released browser goes back off screen");
    assert.equal(core.getOpenGate(1)?.id, gate.id);
    assert.equal(scheduler.manualBrowserReserved(1), false);
    await until(() => workers.length === 2);
    assert.equal(workerAt(1).options.jobId, 2);
  }
} else if (scenario === "manual-approval" || scenario === "manual-changes") {
  const summary = "Salary 100000; all fields checked";
  const review = call(first, "confirm_submit", { ...navigation, summary });
  await until(() => core.getOpenGate(1) !== null);
  assert.equal(core.respond(1, scenario === "manual-approval" ? "approve" : "Change salary to 110000"), true);
  first.exit();
  await review;
  await until(() => workers.length === 2);
  const second = workerAt(1);
  const handoff = call(second, "need_manual", { ...navigation, cause: "other", reason: "Session recovery before final re-observation" });
  await until(() => core.getOpenGate(1)?.kind === "manual");
  assert.equal(core.respond(1, "done"), true);
  assert.equal(core.respond(1, "duplicate return-control"), false);
  second.exit();
  await handoff;
  await until(() => workers.length === 3);
  const third = workerAt(2);
  if (scenario === "manual-approval") {
    const authorization = call(third, "confirm_submit", { ...navigation, summary });
    await until(() => isSubmitting(1) || core.getOpenGate(1) !== null);
    assert.equal(isSubmitting(1), true, "manual return must not erase unchanged unused approval");
    assert.equal(core.getOpenGate(1), null);
    await authorization;
  } else {
    assert.deepEqual(core.resumeContext(1).changeRequests, ["Change salary to 110000"]);
    const revisedReview = call(third, "confirm_submit", { ...navigation, summary: "Salary 110000; changed fields checked" });
    await until(() => core.getOpenGate(1) !== null);
    assert.equal(openGate(1).kind, "confirm_submit");
    assert.equal(isSubmitting(1), false, "manual return cannot turn a change request into approval");
    third.exit();
    await revisedReview;
  }
} else if (scenario === "confirm" || scenario === "changed-summary") {
  const parking = call(first, "confirm_submit", { ...navigation, summary: "Salary 100000; all fields checked" });
  await until(() => core.getOpenGate(1) !== null);
  assert.equal(openGate(1).kind, "confirm_submit");
  assert.equal(isSubmitting(1), false, "queuing approval cannot authorize a click");
  assert.equal(core.respond(1, "approve"), true);
  assert.equal(isSubmitting(1), false, "answering approval cannot authorize a click");
  first.exit();
  await parking;
  await until(() => workers.length === 2);
  const second = workerAt(1);
  if (scenario === "changed-summary") {
    const reparking = call(second, "confirm_submit", { ...navigation, summary: "Salary 110000; changed fields" });
    await until(() => core.getOpenGate(1) !== null);
    assert.equal(openGate(1).kind, "confirm_submit");
    assert.equal(isSubmitting(1), false);
    second.exit();
    await reparking;
  } else {
    assert.match(await call(second, "confirm_submit", { ...navigation, summary: "Salary 100000; all fields checked" }), /^APPROVED/);
    assert.equal(isSubmitting(1), true);
    const ambiguity = call(second, "report_result", { outcome: "failed", cause: "no_response", note: "Timed out after final click" });
    await ambiguity;
    assert.equal(openGate(1).kind, "submission_ambiguous");
    assert.equal(core.respond(1, "approve"), false);
    scheduler.pump();
    assert.equal(workers.length, 2, "stopping ambiguous worker retains capacity until exit");
    second.exit();
    await until(() => workers.length === 3);
    assert.equal(workerAt(2).options.jobId, 2);
    assert.equal(isSubmitting(1), true);
    assert.equal(scheduler.fillSlot(1), null);
    core.resolveAmbiguous(1, "not_submitted");
    assert.equal(isSubmitting(1), false);
    assert.equal(core.resumeContext(1).approvedSummary, null);
    await call(workerAt(2), "report_result", { outcome: "closed", note: "Other job closed" });
    workerAt(2).exit();
    await until(() => workers.length === 4);
    assert.equal(workerAt(3).options.jobId, 1);
  }
} else if (scenario === "recovery-manual") {
  const parking = call(first, "need_manual", { ...navigation, cause: "other", reason: "Pre-submit site outage; no account yet" });
  await until(() => core.getOpenGate(1) !== null);
  const gate = openGate(1);
  assert.equal(gate.kind, "manual");
  first.exit();
  await parking;
  await until(() => !scheduler.activeFillSession(1));
  scheduler.pump();
  assert.equal(workers.length, 1);
  assert.equal(core.manualLeases().size, 0);

  assert.throws(() => {
    scheduler.scheduleRecovery(1, "stale-gate-id");
  });
  assert.equal(core.getOpenGate(1)?.id, gate.id);
  assert.equal(core.manualLeases().size, 0);

  scheduler.scheduleRecovery(1, gate.id);
  assert.equal(core.getOpenGate(1), null);
  assert.equal(jobRow(1).note, "Pre-submit site outage; no account yet");

  scheduler.pump();
  await until(() => workers.length === 2);
  const second = workerAt(1);
  assert.equal(second.options.jobId, 1);
  assert.equal(isRecovering(1), false, "recovery flag cleared as worker starts");
  second.exit();
} else if (scenario === "recovery-verify-guards") {
  const summary = "Salary 100000; all fields checked";
  const parking = call(first, "confirm_submit", { ...navigation, summary });
  await until(() => core.getOpenGate(1) !== null);
  core.answerGate(openGate(1).id, "approve", "application");
  first.exit();
  await parking;
  scheduler.pump();
  await until(() => workers.length === 2);
  const second = workerAt(1);
  assert.match(await call(second, "confirm_submit", { ...navigation, summary }), /^APPROVED/);
  assert.equal(isSubmitting(1), true);

  const ambiguity = call(second, "report_result", { outcome: "failed", cause: "no_response", note: "Timeout waiting for confirmation" });
  await ambiguity;
  const gate = openGate(1);
  assert.equal(gate.kind, "submission_ambiguous");
  second.exit();
  await Bun.sleep(10);
  config.limits.applyPerDay = 0;

  scheduler.scheduleRecovery(1, gate.id);
  assert.equal(core.getOpenGate(1), null);
  assert.equal(isSubmitting(1), true, "submit marker preserved up front");
  assert.equal(isVerifying(1), true, "durable verify mode set");

  scheduler.pump();
  await until(() => workers.length === 3);
  const third = workerAt(2);
  assert.match(third.options.prompt, /VERIFICATION-ONLY MODE/);
  assert.match(third.options.prompt, /verify one job application's submission status/);
  assert.match(third.options.prompt, /Verification-only workers must NEVER complete pending challenges/);
  assert.doesNotMatch(third.options.prompt, /Editing a free-text answer|humanizer|edit it as .* below says/i);
  const submitAttempt = await call(third, "confirm_submit", { ...navigation, summary });
  assert.match(submitAttempt, /ERROR: verification workers are strictly forbidden/);

  const reportAttempt = await call(third, "report_result", { outcome: "submitted", note: "done" });
  assert.match(reportAttempt, /ERROR: verification workers must record status through verify_status/);

  third.exit();
} else if (scenario === "recovery-verify-inconclusive") {
  const summary = "Salary 100000; all fields checked";
  const parking = call(first, "confirm_submit", { ...navigation, summary });
  await until(() => core.getOpenGate(1) !== null);
  core.answerGate(openGate(1).id, "approve", "application");
  first.exit();
  await parking;
  scheduler.pump();
  await until(() => workers.length === 2);
  const second = workerAt(1);
  await call(second, "confirm_submit", { ...navigation, summary });
  await call(second, "report_result", { outcome: "failed", cause: "browser", note: "Browser dropped connection" });
  assert.equal(jobBlockers(1).at(-1)?.cause, "browser", "a failure after the final click is still logged with its cause");
  const gate = openGate(1);
  second.exit();
  await until(() => !scheduler.activeFillSession(1));

  scheduler.scheduleRecovery(1, gate.id);
  scheduler.pump();
  await until(() => workers.length === 3);
  const third = workerAt(2);

  const inconclusive = call(third, "verify_status", {
    ...navigation,
    outcome: "unresolved",
    evidence: "Portal dashboard returns 502 Bad Gateway; cannot observe status",
  });
  await until(() => core.getOpenGate(1) !== null);
  const reparked = openGate(1);
  assert.equal(reparked.kind, "submission_ambiguous");
  assert.match(reparked.text, /Verification inconclusive: Portal dashboard returns 502/);
  assert.equal(isSubmitting(1), true);
  assert.equal(isVerifying(1), false);
  assert.equal(isRecovering(1), false);
  assert.equal(third.aborted, true);
  third.exit();
  await inconclusive;
  await Bun.sleep(10);
  assert.equal(workers.length, 3, "does not auto-repeat after inconclusive verification");
} else if (scenario === "recovery-verify-submitted") {
  const summary = "Salary 100000; all fields checked";
  const parking = call(first, "confirm_submit", { ...navigation, summary });
  await until(() => core.getOpenGate(1) !== null);
  core.answerGate(openGate(1).id, "approve", "application");
  first.exit();
  await parking;
  scheduler.pump();
  await until(() => workers.length === 2);
  const second = workerAt(1);
  await call(second, "confirm_submit", { ...navigation, summary });
  await call(second, "report_result", { outcome: "failed", cause: "no_response", note: "Timeout after click" });
  const gate = openGate(1);
  second.exit();
  await until(() => !scheduler.activeFillSession(1));

  scheduler.scheduleRecovery(1, gate.id);
  scheduler.pump();
  await until(() => workers.length === 3);
  const third = workerAt(2);

  const submittedRes = call(third, "verify_status", {
    ...navigation,
    outcome: "submitted",
    evidence: "Applicant portal displays 'Application Submitted for Requisition 1' on 2026-10-10",
    source: "portal",
    status: "submitted",
    requisition_id: "REQ-001",
    job_title: "Requisition 1",
  });
  await until(() => jobRow(1).status === "submitted");
  assert.equal(isSubmitting(1), false);
  assert.equal(isVerifying(1), false);
  assert.equal(core.getOpenGate(1), null);
  assert.equal(third.aborted, true);
  third.exit();
  await submittedRes;
} else if (scenario === "recovery-verify-draft") {
  const summary = "Salary 100000; all fields checked";
  const parking = call(first, "confirm_submit", { ...navigation, summary });
  await until(() => core.getOpenGate(1) !== null);
  core.answerGate(openGate(1).id, "approve", "application");
  first.exit();
  await parking;
  scheduler.pump();
  await until(() => workers.length === 2);
  const second = workerAt(1);
  await call(second, "confirm_submit", { ...navigation, summary });
  await call(second, "report_result", { outcome: "failed", cause: "no_response", note: "Timeout after click" });
  const gate = openGate(1);
  second.exit();
  await until(() => !scheduler.activeFillSession(1));

  scheduler.scheduleRecovery(1, gate.id);
  scheduler.pump();
  await until(() => workers.length === 3);
  const third = workerAt(2);

  const draftRes = call(third, "verify_status", {
    ...navigation,
    outcome: "not_submitted",
    evidence: "Applicant portal displays 'Draft - Not Submitted' for Requisition 1",
    source: "portal",
    status: "draft",
    requisition_id: "REQ-001",
    job_title: "Requisition 1",
  });
  await until(() => jobRow(1).status === "approved");
  assert.equal(isSubmitting(1), false);
  assert.equal(isVerifying(1), false);
  assert.equal(core.resumeContext(1).approvedSummary, null, "approval invalidated");
  assert.equal(third.aborted, true);
  third.exit();
  await draftRes;
  scheduler.pump();
  await until(() => workers.length === 4);
  const fourth = workerAt(3);
  assert.equal(fourth.options.jobId, 1);
  const repark = call(fourth, "confirm_submit", { ...navigation, summary: "New summary verification" });
  await until(() => core.getOpenGate(1) !== null);
  assert.equal(openGate(1).kind, "confirm_submit");
  fourth.exit();
  await repark;
} else if (scenario === "terminal-success") {
  const summary = "Salary 100000; all fields checked";
  const parking = call(first, "confirm_submit", { ...navigation, summary });
  await until(() => core.getOpenGate(1) !== null);
  assert.equal(core.respond(1, "approve"), true);
  first.exit();
  await parking;
  await until(() => workers.length === 2);
  const second = workerAt(1);
  assert.match(await call(second, "confirm_submit", { ...navigation, summary }), /^APPROVED/);
  assert.equal(isSubmitting(1), true);

  const terminalReport = call(second, "report_result", { outcome: "submitted", note: "Confirmation #ABC-123" });
  assert.equal(await terminalReport, "Recorded.");

  assert.equal(jobRow(1).status, "submitted");
  assert.equal(jobRow(1).pending, null);
  assert.equal(core.getOpenGate(1), null, "success clears marker without ambiguity gate");
  assert.equal(isSubmitting(1), false, "submit marker cleared on conclusive success");
  assert.equal(isVerifying(1), false);
  assert.equal(isRecovering(1), false);
  assert.equal(second.aborted, true, "terminal result aborts worker process");
  assert.equal(must(jobBrowsers[1], "job browser 1").ownsTarget("draft-tab"), false, "browser revoked on terminal result");

  scheduler.pump();
  assert.equal(workers.length, 2, "slot remains occupied until handle.done / process exit");
  assert.equal(simulatedTabs.has("draft-tab"), true, "a terminal report cannot close the tab before worker exit");
  assert.equal(scheduler.activeFillSession(1), true, "session remains until process exit");
  assert.equal(scheduler.fillSlot(1), null, "slot ownership revoked for inactive session");
  assert.equal(jobRow(2).status, "approved", "same-employer job cannot start while previous worker runs");

  const staleSubmit = await call(second, "confirm_submit", { ...navigation, summary: "Stale attempt" });
  assert.match(staleSubmit, /ERROR: stale or parked fill worker/);
  const staleFail = await call(second, "report_result", { outcome: "failed", cause: "no_response", note: "Stale late failure" });
  assert.match(staleFail, /ERROR: stale or parked fill worker/);
  assert.equal(jobRow(1).status, "submitted");
  assert.equal(isSubmitting(1), false);

  second.exit();
  scheduler.pump();
  await until(() => workers.length === 3);
  const third = workerAt(2);
  assert.equal(third.options.jobId, 2, "same-employer job starts only after process exit");
  assert.equal(scheduler.activeFillSession(1), false, "fill session freed after process exit");

  const stalePostExit = await call(second, "report_result", { outcome: "closed", note: "Late callback" });
  assert.match(stalePostExit, /ERROR: stale or parked fill worker/);
  assert.equal(jobRow(1).status, "submitted");
  assert.equal(jobRow(2).status, "filling");

  assert.equal(simulatedTabs.has("draft-tab"), false, "the finished application's tab is released after exit");
  assert.equal(jobRow(1).resume_sha, initialSha, "frozen resume preserved");
  assert.equal(resume.frozenResume(1, initialSha).sha, initialSha);
  third.exit();
} else if (scenario === "terminal-closed") {
  const terminalReport = call(first, "report_result", { outcome: "closed", note: "Posting expired" });
  assert.equal(await terminalReport, "Recorded.");

  assert.equal(jobRow(1).status, "skipped");
  assert.equal(jobRow(1).note, "posting closed: Posting expired");
  assert.equal(core.getOpenGate(1), null);
  assert.equal(isSubmitting(1), false);
  assert.equal(first.aborted, true);
  assert.equal(must(jobBrowsers[0], "job browser 0").ownsTarget("draft-tab"), false, "browser revoked on closed report");

  scheduler.pump();
  assert.equal(workers.length, 1);
  assert.equal(scheduler.activeFillSession(1), true);
  assert.equal(jobRow(2).status, "approved");

  const staleCall = await call(first, "report_result", { outcome: "submitted", note: "Late submitted" });
  assert.match(staleCall, /ERROR: stale or parked fill worker/);
  assert.equal(jobRow(1).status, "skipped");

  first.exit();
  scheduler.pump();
  await until(() => workers.length === 2);
  const second = workerAt(1);
  assert.equal(second.options.jobId, 2);
  assert.equal(scheduler.activeFillSession(1), false);
  second.exit();
} else if (scenario === "terminal-persistence-failure") {
  const summary = "Salary 100000; all fields checked";
  const parking = call(first, "confirm_submit", { ...navigation, summary });
  await until(() => core.getOpenGate(1) !== null);
  assert.equal(core.respond(1, "approve"), true);
  first.exit();
  await parking;
  await until(() => workers.length === 2);
  const second = workerAt(1);
  assert.match(await call(second, "confirm_submit", { ...navigation, summary }), /^APPROVED/);
  assert.equal(isSubmitting(1), true);

  db.query(
    "INSERT INTO question_gates (id, job_id, kind, group_key, match_key, employer, text, context, options, state, created_at) VALUES ('gate-persist-test', 1, 'manual', 'group-persist-test', 'match-persist-test', 'Employer 1', 'Inspect draft', 'Employer 1 / draft', '[]', 'open', datetime('now'))",
  ).run();
  assert.equal(core.getGate("gate-persist-test")?.state, "open");

  db.run("CREATE TRIGGER fail_jobs_update BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT, 'injected persistence failure'); END;");
  assert.throws(() => call(second, "report_result", { outcome: "submitted", note: "Should fail persistence" }), /injected persistence failure/);

  assert.equal(isSubmitting(1), true, "failed persistence must not clear submit marker");
  assert.equal(core.getGate("gate-persist-test")?.state, "open", "failed persistence must not drop durable gates");
  assert.equal(jobRow(1).status, "filling", "job status remains filling");
  assert.equal(second.aborted, false, "worker must not be aborted when persistence fails");

  db.run("DROP TRIGGER fail_jobs_update;");
  assert.equal(await call(second, "report_result", { outcome: "submitted", note: "Successful retry" }), "Recorded.");
  assert.equal(isSubmitting(1), false, "marker cleared upon successful persistence commit");
  assert.equal(core.getGate("gate-persist-test")?.state, "closed", "gates dropped upon successful persistence commit");
  assert.equal(jobRow(1).status, "submitted");
  assert.equal(second.aborted, true);
  second.exit();
} else if (scenario === "site-blocked") {
  const pipelineGroup = (id: number) => listJobs({ view: "pipeline", limit: 500 }).rows.find(r => r.id === id)?.group;
  const parking = call(first, "need_manual", { ...navigation, cause: "blocked", reason: "reCAPTCHA rejected every honest attempt" });
  await until(() => core.getOpenGate(1) !== null);
  first.exit();
  await parking;
  await until(() => !scheduler.activeFillSession(1));
  assert.equal(pipelineGroup(1), "blocked", "a site block is not shown as needing the user");
  db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 2 * 3600_000).toISOString());
  retryPassingHandoffs();
  assert.equal(jobRow(1).status, "needs_manual", "a block waits a day before its one retry");
  db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 25 * 3600_000).toISOString());
  retryPassingHandoffs();
  scheduler.pump();
  await until(() => workers.length === 2);
  assert.equal(workerAt(1).options.jobId, 1);
  const again = call(workerAt(1), "need_manual", { ...navigation, cause: "blocked", reason: "Still rejected" });
  await until(() => core.getOpenGate(1) !== null);
  workerAt(1).exit();
  await again;
  await until(() => !scheduler.activeFillSession(1));
  db.query("UPDATE question_gates SET created_at = ? WHERE job_id = 1 AND state = 'open'").run(new Date(Date.now() - 49 * 3600_000).toISOString());
  retryPassingHandoffs();
  assert.equal(jobRow(1).status, "needs_manual", "a block stays for the user to finish by hand, not failed");
  assert.equal(pipelineGroup(1), "blocked");
  addJob(2);
  scheduler.pump();
  await until(() => workers.length === 3);
  await call(workerAt(2), "report_result", { outcome: "failed", cause: "blocked", note: "HTTP 406 Access Denied on the posting" });
  workerAt(2).exit();
  await until(() => !scheduler.activeFillSession(2));
  assert.equal(jobRow(2).status, "failed");
  assert.equal(pipelineGroup(2), "blocked");
  core.parkGate(1, { kind: "manual", text: "Different stop, no cause recorded" }, core.readCheckpoint(1));
  assert.equal(pipelineGroup(1), "needs_you", "a later stop without a block needs the user again");
} else if (scenario === "reset-password") {
  tabUrl = "https://acme.wd5.myworkdayjobs.com/en-US/External/job/Austin/Engineer_R1/apply";
  const json = async (name: string, args: Record<string, unknown>) => JSON.parse(await call(first, name, args)) as Record<string, unknown>;
  const { decryptPassword, encryptPassword } = await import("../../src/account-crypto");
  db.query("INSERT INTO accounts (domain, email, password) VALUES ('acme.wd5.myworkdayjobs.com', 'me@example.com', ?)").run(encryptPassword("old-pass"));
  const stored = () =>
    decryptPassword(
      db.query<{ password: string }, []>("SELECT password FROM accounts WHERE domain = 'acme.wd5.myworkdayjobs.com'").get()?.password ?? "",
      "acme",
    );
  const fresh = await json("reset_password", { domain: "https://acme.wd5.myworkdayjobs.com/en-US/External", password_min: 20 });
  const password = String(fresh["password"]);
  assert.equal(fresh["saved"], false);
  assert.ok(password.length >= 20);
  assert.notEqual(password, "old-pass");
  assert.equal(stored(), "old-pass", "nothing is saved until the site confirms the reset");
  const pending = await json("get_account", { domain: "acme.wd5.myworkdayjobs.com" });
  assert.equal(pending["password"], "old-pass");
  assert.equal(pending["pending_password"], password, "the reset password is kept, in case the site already took it");
  const candidate = String(fresh["candidate"]);
  assert.equal(pending["pending_candidate"], candidate);
  assert.match(
    await call(first, "password_reset_done", { domain: "other.wd1.myworkdayjobs.com", candidate }),
    /domain_mismatch/,
    "another employer's site is refused",
  );
  const refused = await json("password_reset_done", { domain: "acme.wd5.myworkdayjobs.com", candidate: "0123456789abcdef" });
  assert.equal(refused["error"], "candidate_mismatch", "another round's candidate is refused");
  assert.equal(stored(), "old-pass");
  const saved = await json("password_reset_done", { domain: "acme.wd5.myworkdayjobs.com", candidate });
  assert.deepEqual(saved, { saved: true, domain: "acme.wd5.myworkdayjobs.com", email: "me@example.com" });
  assert.equal(stored(), password);
  const after = await json("get_account", { domain: "acme.wd5.myworkdayjobs.com" });
  assert.equal(after["password"], password);
  assert.equal(after["pending_password"], undefined);
  assert.match(await call(first, "password_reset_done", { domain: "acme.wd5.myworkdayjobs.com", candidate }), /call reset_password/, "a reset is saved once");
  assert.match(await call(first, "reset_password", { domain: "ftp://acme.example" }), /invalid_domain/);
} else if (scenario === "reset-unsaved") {
  // No application mailbox and no stored login for the site: the save fails, and the new password must survive it.
  tabUrl = "https://acme.wd5.myworkdayjobs.com/en-US/External/job/Austin/Engineer_R1/apply";
  const { decryptPassword, encryptPassword } = await import("../../src/account-crypto");
  const events = () =>
    db
      .query<{ message: string }, []>("SELECT message FROM events WHERE message LIKE 'Password reset%' ORDER BY id")
      .all()
      .map(e => e.message);
  const pendingReset = () => {
    const row = db.query<{ password: string }, []>("SELECT password FROM password_resets WHERE domain = 'acme.wd5.myworkdayjobs.com'").get();
    return row && decryptPassword(row.password, "acme");
  };
  const fresh = JSON.parse(await call(first, "reset_password", { domain: "acme.wd5.myworkdayjobs.com" })) as Record<string, unknown>;
  const password = String(fresh["password"]);
  const candidate = String(fresh["candidate"]);
  const failed = await call(first, "password_reset_done", { domain: "acme.wd5.myworkdayjobs.com", candidate });
  assert.match(failed, /^ERROR: /);
  assert.match(failed, /no_mailbox/);
  assert.equal(pendingReset(), password, "the password the site may already have stays pending");
  assert.ok(!events().some(m => m.startsWith("Password reset saved")), "no success is logged for a failed save");
  assert.ok(events().some(m => m.startsWith("Password reset not saved for acme.wd5.myworkdayjobs.com")));
  db.query("INSERT INTO accounts (domain, email, password) VALUES ('acme.wd5.myworkdayjobs.com', 'me@example.com', ?)").run(encryptPassword("old-pass"));
  const saved = JSON.parse(await call(first, "password_reset_done", { domain: "acme.wd5.myworkdayjobs.com", candidate })) as Record<string, unknown>;
  assert.deepEqual(saved, { saved: true, domain: "acme.wd5.myworkdayjobs.com", email: "me@example.com" }, "the kept password is saved on retry");
  const stored = db.query<{ password: string }, []>("SELECT password FROM accounts WHERE domain = 'acme.wd5.myworkdayjobs.com'").get()?.password ?? "";
  assert.equal(decryptPassword(stored, "acme"), password);
  assert.equal(pendingReset(), null, "the pending password is cleared once saved");
  assert.ok(events().some(m => m === "Password reset saved for acme.wd5.myworkdayjobs.com"));
  assert.match(await call(first, "password_reset_done", { domain: "acme.wd5.myworkdayjobs.com", candidate }), /call reset_password/, "a reset is saved once");
} else if (scenario === "account-domain") {
  const json = async (args: Record<string, unknown>) => JSON.parse(await call(first, "get_account", args)) as Record<string, unknown>;
  const { encryptPassword } = await import("../../src/account-crypto");
  const accounts = () =>
    db
      .query<{ domain: string }, []>("SELECT domain FROM accounts ORDER BY domain")
      .all()
      .map(a => a.domain);
  db.query("INSERT INTO accounts (domain, email, password) VALUES ('other.wd1.myworkdayjobs.com', 'me@example.com', ?)").run(encryptPassword("other-pass"));
  db.query("INSERT INTO accounts (domain, email, password) VALUES ('acme.wd5.myworkdayjobs.com', 'me@example.com', ?)").run(encryptPassword("acme-pass"));
  db.query("INSERT INTO accounts (domain, email, password) VALUES ('fixture.invalid', 'me@example.com', ?)").run(encryptPassword("own-pass"));
  // Another employer's login is never handed out, whether asked for as a domain or a URL, to sign in or to register.
  for (const args of [
    { domain: "other.wd1.myworkdayjobs.com" },
    { domain: "https://other.wd1.myworkdayjobs.com/en-US/careers/login" },
    { domain: "acme.wd5.myworkdayjobs.com" },
    { domain: "brand-new.example", register: true },
  ]) {
    const reply = await json(args);
    assert.equal(reply["error"], "domain_mismatch", JSON.stringify(args));
    assert.equal(reply["password"], undefined);
    assert.equal(reply["email"], undefined);
  }
  assert.deepEqual(accounts(), ["acme.wd5.myworkdayjobs.com", "fixture.invalid", "other.wd1.myworkdayjobs.com"], "a mismatched register creates nothing");
  assert.match(await call(first, "get_account", { domain: "ftp://acme.example" }), /invalid_domain/);
  // The posting's own site.
  assert.equal((await json({ domain: "fixture.invalid" }))["password"], "own-pass");
  // The company site sent the application on to its Workday tenant: the tab is there now.
  tabUrl = "https://acme.wd5.myworkdayjobs.com/en-US/External/job/Austin/Engineer_R1/apply";
  assert.equal((await json({ domain: "acme.wd5.myworkdayjobs.com" }))["password"], "acme-pass");
  assert.equal((await json({ domain: "https://acme.wd5.myworkdayjobs.com/en-US/External/login" }))["password"], "acme-pass");
  assert.equal((await json({ domain: "other.wd1.myworkdayjobs.com" }))["error"], "domain_mismatch");
  // CDP cannot list the tabs: the posting and the last checkpoint still say which site this is.
  const cdpDown = () => {
    throw new Error("CDP /json/list failed");
  };
  onTabs = cdpDown;
  assert.equal((await json({ domain: "fixture.invalid" }))["password"], "own-pass", "the posting's own site, from job.url");
  assert.equal((await json({ domain: "acme.wd5.myworkdayjobs.com" }))["error"], "domain_mismatch", "no checkpoint is on that site yet");
  onTabs = null;
  await call(first, "checkpoint", { ...navigation, url: tabUrl });
  onTabs = cdpDown;
  assert.equal((await json({ domain: "acme.wd5.myworkdayjobs.com" }))["password"], "acme-pass", "the checkpoint's site");
  assert.equal((await json({ domain: "other.wd1.myworkdayjobs.com" }))["error"], "domain_mismatch");
  onTabs = null;
  // A sign-in page that names no tenant (SuccessFactors without its company parameter): the checkpoint still does.
  tabUrl = "https://career4.successfactors.com/career";
  assert.equal((await json({ domain: "acme.wd5.myworkdayjobs.com" }))["password"], "acme-pass");
  // The company site sent the application on to SuccessFactors, and the page it is resumed on is that sign-in
  // page without its company parameter: the checkpoint taken on the employer's page still names the tenant.
  db.query("INSERT INTO accounts (domain, email, password) VALUES ('career4.successfactors.com?company=acme', 'me@example.com', ?)").run(
    encryptPassword("sf-pass"),
  );
  tabUrl = "https://career4.successfactors.com/career?company=acme&career_job_req_id=1";
  await call(first, "checkpoint", { ...navigation, url: "https://career4.successfactors.com/career" });
  tabUrl = "https://career4.successfactors.com/career";
  assert.equal(must(core.readCheckpoint(1), "SuccessFactors checkpoint").url, "https://career4.successfactors.com/career?company=acme");
  assert.equal((await json({ domain: "career4.successfactors.com?company=acme" }))["password"], "sf-pass");
  assert.equal((await json({ domain: "career4.successfactors.com?company=other" }))["error"], "domain_mismatch");
  // A later checkpoint on that sign-in page names no company: the tenant stays saved with the application.
  await call(first, "checkpoint", { ...navigation, url: "https://career4.successfactors.com/career" });
  assert.equal(must(core.readCheckpoint(1), "later checkpoint").tenant, "career4.successfactors.com?company=acme");
  assert.equal((await json({ domain: "career4.successfactors.com?company=acme" }))["password"], "sf-pass");
  assert.equal((await json({ domain: "career4.successfactors.com?company=other" }))["error"], "domain_mismatch");
  // The browser restarted and the tab was lost: the checkpoint's page is gone, the saved tenant is not.
  const lost = { ...must(core.readCheckpoint(1), "checkpoint"), tabId: null, url: null };
  delete lost.tenant;
  core.recordCheckpoint(1, lost);
  assert.equal(must(core.readCheckpoint(1), "checkpoint without a page").tenant, "career4.successfactors.com?company=acme");
  // The application is taken from this worker while its tabs are read: no login is handed out.
  onTabs = () => {
    assert.equal(moveJob(1, "filling", to.skipped("taken from the worker"), { quiet: true }), true);
  };
  await assert.rejects(async () => call(first, "get_account", { domain: "fixture.invalid" }), /stale fill worker/);
  onTabs = null;
} else if (scenario === "batch-known-last" || scenario === "batch-known-last-moved") {
  // A stored answer for the salary question, from an earlier park on it.
  const parked = call(first, "ask_user", question);
  await until(() => core.getOpenGate(1) !== null);
  first.exit();
  await parked;
  assert.equal(core.respond(1, "100000"), true);
  scheduler.pump();
  await until(() => workers.length === 2);
  const second = workerAt(1);
  assert.equal(second.options.jobId, 1);
  const start = { ...question, question: "Earliest start date?", context: "Employer 1 / start date", missing: "Start date" };
  assert.match(await call(second, "ask_user", { ...start, more: true }), /^Recorded/);
  // The page's last question is the one already answered: the queued question must not be dropped.
  // -moved: the page has just navigated, so this call's navigation fields no longer match the tab; the
  // application still parks on the queued question, at its last valid checkpoint.
  if (scenario === "batch-known-last-moved") tabUrl = "https://fixture.invalid/next-page";
  const last = call(second, "ask_user", question);
  await until(() => core.getOpenGate(1) !== null || second.aborted);
  assert.equal(must(core.getOpenGate(1), "gate on the queued question").text, "Earliest start date?");
  assert.equal(second.aborted, true);
  assert.equal(jobRow(1).status, "needs_input");
  second.exit();
  assert.doesNotMatch(await last, /Exact scoped candidate answer/);
  assert.equal(must(core.readCheckpoint(1), "checkpoint after the park").url, navigation.url);
  assert.equal(core.respond(1, "June 1"), true);
  scheduler.pump();
  await until(() => workers.length === 3);
  // On the next visit both are answered, the known one again from its stored answer.
  assert.match(await call(workerAt(2), "ask_user", question), /100000/);
  assert.match(await call(workerAt(2), "ask_user", start), /June 1/);
} else {
  throw new Error(`Unknown fixture scenario: ${scenario}`);
}
process.exit(0);
