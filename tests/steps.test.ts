import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, migrate } from "../src/schema";

const prelude = `
import assert from "node:assert/strict";
import { db, getJob, statusHistory } from ${JSON.stringify(join(import.meta.dir, "../src/db.ts"))};
import * as steps from ${JSON.stringify(join(import.meta.dir, "../src/steps.ts"))};
import { applicationList } from ${JSON.stringify(join(import.meta.dir, "../src/track.ts"))};
function job(id, status = "submitted") {
  db.query("INSERT INTO jobs (id, url, source, company, title, status, submitted_at) VALUES (?, ?, 'test', 'Acme', ?, ?, '2026-10-01T00:00:00Z')").run(id, "https://ats.example/jobs/" + id, "Engineer " + id, status);
}
const DAY = 86400000;
const at = ms => new Date(ms).toISOString();
`;
function scenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-steps-"));
  try {
    const child = Bun.spawnSync([process.execPath, "--eval", prelude + body + "\ndb.close();"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: join(dir, "profile") },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) throw new Error(`Steps scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("application steps", () => {
  it("keeps a sent application where it is when the owner adds a reminder for themselves", () => {
    scenario(`
    job(1);
    assert.equal(steps.addStep(getJob(1), { kind: "other", title: "Check portal Friday", source: "user" }).added, true);
    assert.equal(getJob(1).status, "submitted");
    assert.equal(statusHistory(1).filter(c => c.to_status === "interview").length, 0);
    `);
  });

  it("moves a sent application into process with its first step, and adds a message's request once", () => {
    scenario(`
    job(1);
    const first = steps.addStep(getJob(1), { kind: "assessment", title: "Codility OA", due_at: "2026-10-27", link: "https://codility.example/t/1", source: "mail", message_id: "m1" });
    assert.equal(first.added, true);
    assert.equal(getJob(1).status, "interview");
    assert.equal(getJob(1).note, "Codility OA");
    assert.deepEqual(steps.addStep(getJob(1), { kind: "assessment", title: "Codility OA again", source: "mail", message_id: "m1" }), { id: first.id, added: false });
    assert.equal(steps.addStep(getJob(1), { kind: "schedule", title: "Book a call", source: "mail", message_id: "m1" }).added, true);
    assert.equal(steps.jobSteps(1).length, 2);
    assert.equal(statusHistory(1).filter(c => c.to_status === "interview").length, 1);

    job(2, "rejected_by_company");
    assert.throws(() => steps.addStep(getJob(2), { kind: "other", title: "x", source: "user" }), /in process/);
    assert.throws(() => steps.addStep(getJob(1), { kind: "other", title: "  ", source: "user" }), /title/);
    assert.throws(() => steps.addStep(getJob(1), { kind: "other", title: "x", due_at: "next week", source: "user" }), /not a date/);
  `);
  });

  it("keeps two requests of one message with different links apart", () => {
    scenario(`
    job(1);
    const oa = link => steps.addStep(getJob(1), { kind: "assessment", title: "OA", ...(link ? { link } : {}), source: "mail", message_id: "m1" });
    const first = oa("https://codility.example/t/1");
    const second = oa("https://hackerrank.example/t/2");
    assert.equal(second.added, true);
    assert.notEqual(second.id, first.id);
    assert.deepEqual(oa("https://codility.example/t/1"), { id: first.id, added: false });
    assert.deepEqual(oa("https://hackerrank.example/t/2"), { id: second.id, added: false });
    assert.equal(oa(null).added, false, "a repeat without a link is no new request");
    assert.equal(steps.jobSteps(1).length, 2);
  `);
  });

  it("says whose move it is from the steps' states", () => {
    scenario(`
    job(1);
    const now = Date.now();
    const a = steps.addStep(getJob(1), { kind: "assessment", title: "OA", source: "mail" }).id;
    const b = steps.addStep(getJob(1), { kind: "questionnaire", title: "Form", due_at: "2026-10-25", source: "mail" }).id;
    let next = steps.nextSteps(now).get(1);
    assert.equal(next.whose, "you"); assert.equal(next.label, "Form"); assert.equal(next.due, true);
    steps.changeStep(b, { state: "done", note: "sent it" });
    assert.equal(steps.getStep(b).done_note, "sent it");
    assert.ok(steps.getStep(b).done_at);
    assert.equal(steps.nextSteps(now).get(1).label, "OA");
    steps.changeStep(a, { state: "done" });
    next = steps.nextSteps(now).get(1);
    assert.equal(next.whose, "them"); assert.equal(next.quiet, false);
    assert.equal(steps.nextSteps(Date.now() + 15 * DAY).get(1).quiet, true);
    const c = steps.addStep(getJob(1), { kind: "schedule", title: "Onsite", source: "user" }).id;
    assert.throws(() => steps.changeStep(c, { state: "scheduled" }), /time/);
    steps.changeStep(c, { state: "scheduled", scheduled_at: at(now + 2 * DAY) });
    next = steps.nextSteps(now).get(1);
    assert.equal(next.whose, "upcoming"); assert.equal(next.label, "Onsite");
    next = steps.nextSteps(now + 3 * DAY).get(1);
    assert.equal(next.whose, "them"); assert.equal(next.at, at(now + 2 * DAY));
    steps.changeStep(a, { state: "todo" });
    assert.equal(steps.getStep(a).done_at, null);
    assert.deepEqual(steps.openSteps([1]).map(s => s.id), [a, b, c]);
  `);
  });

  it("settles open steps with the outcome, and reopening returns to where the steps say", () => {
    scenario(`
    job(1);
    const a = steps.addStep(getJob(1), { kind: "assessment", title: "OA", source: "mail" }).id;
    steps.recordOutcome(1, "rejected_by_company", "not moving forward");
    assert.equal(getJob(1).status, "rejected_by_company");
    assert.equal(steps.getStep(a).state, "closed");
    assert.equal(steps.nextSteps().has(1), false);
    steps.recordOutcome(1, "reopen", "reopened by you");
    assert.equal(getJob(1).status, "interview");
    steps.recordOutcome(1, "withdrawn", "took another offer");
    assert.equal(getJob(1).status, "withdrawn");

    job(2);
    steps.recordOutcome(2, "withdrawn", "no longer interested");
    steps.recordOutcome(2, "reopen", "reopened by you");
    assert.equal(getJob(2).status, "submitted");
  `);
  });

  it("calls an application quiet once the wait reaches quietDays, and only after a step", () => {
    scenario(`
    import { config } from ${JSON.stringify(join(import.meta.dir, "../src/config.ts"))};
    job(1);
    job(2);
    job(3);
    const a = steps.addStep(getJob(1), { kind: "assessment", title: "OA", source: "mail" }).id;
    steps.changeStep(a, { state: "done" });
    const since = Date.parse(steps.getStep(a).done_at);
    assert.equal(steps.quietDays(), 14);
    config.quietDays = 5;
    assert.equal(steps.quietDays(), 5);
    assert.equal(steps.nextSteps(since + 5 * DAY - 1).get(1).quiet, false);
    assert.equal(steps.nextSteps(since + 5 * DAY).get(1).quiet, true);
    assert.deepEqual(steps.quietApplications(since + 7 * DAY + 1000).map(q => [q.job_id, q.company, q.label, q.kind, q.days]), [[1, "Acme", "OA", "assessment", 7]]);
    assert.deepEqual(steps.quietApplications(since + 4 * DAY), []);

    // no step at all: sent and nothing back, never quiet however long
    assert.equal(steps.nextSteps(since + 400 * DAY).has(2), false);
    assert.equal(steps.quietApplications(since + 400 * DAY).some(q => q.job_id === 2), false);

    // a step still to do is the user's move, not the employer's silence
    const todo = steps.addStep(getJob(3), { kind: "assessment", title: "Take-home", source: "mail" }).id;
    assert.deepEqual([steps.nextSteps(since + 400 * DAY).get(3).whose, steps.nextSteps(since + 400 * DAY).get(3).quiet], ["you", false]);

    // an expired or cancelled step is not a step the candidate took
    steps.changeStep(todo, { state: "expired" });
    assert.deepEqual([steps.nextSteps(since + 400 * DAY).get(3).whose, steps.nextSteps(since + 400 * DAY).get(3).quiet], ["them", false]);
    steps.changeStep(todo, { state: "closed" });
    assert.equal(steps.nextSteps(Date.now() + 6 * DAY).get(3).quiet, true);
  `);
  });

  it("returns an application to waiting when its only steps are removed as mistakes", () => {
    scenario(`
    job(1);
    const a = steps.addStep(getJob(1), { kind: "questionnaire", title: "Feedback survey", source: "mail", message_id: "m1" }).id;
    const b = steps.addStep(getJob(1), { kind: "other", title: "Create an account", source: "mail", message_id: "m1" }).id;
    steps.removeStep(a);
    assert.equal(getJob(1).status, "interview");
    steps.removeStep(b);
    assert.equal(getJob(1).status, "submitted");

    job(2);
    const c = steps.addStep(getJob(2), { kind: "other", title: "x", source: "mail" }).id;
    steps.recordOutcome(2, "rejected_by_company", "not moving forward");
    steps.removeStep(c);
    assert.equal(getJob(2).status, "rejected_by_company");
  `);
  });

  it("lists steps still to do that are due within the window", () => {
    scenario(`
    job(1);
    const now = Date.parse("2026-10-23T12:00:00Z");
    steps.addStep(getJob(1), { kind: "assessment", title: "Soon", due_at: at(now + DAY), source: "mail" });
    steps.addStep(getJob(1), { kind: "assessment", title: "Later", due_at: at(now + 5 * DAY), source: "mail" });
    steps.addStep(getJob(1), { kind: "assessment", title: "No deadline", source: "mail" });
    const done = steps.addStep(getJob(1), { kind: "assessment", title: "Done already", due_at: at(now + DAY), source: "mail" }).id;
    steps.changeStep(done, { state: "done" });
    assert.deepEqual(steps.dueSoon(48, now).map(s => [s.title, s.company]), [["Soon", "Acme"]]);
  `);
  });
});

describe("the mailbox agent's brief", () => {
  it("lists each open application with its open steps and whose move each one is", () => {
    scenario(`
    job(1); job(2);
    const now = Date.parse("2026-10-23T12:00:00Z");
    const a = steps.addStep(getJob(1), { kind: "assessment", title: "Codility OA", source: "mail" }).id;
    const b = steps.addStep(getJob(1), { kind: "questionnaire", title: "Form", due_at: "2026-10-25", source: "mail" }).id;
    const c = steps.addStep(getJob(1), { kind: "schedule", title: "Onsite", source: "mail" }).id;
    const d = steps.addStep(getJob(1), { kind: "interview", title: "Screen", source: "mail" }).id;
    steps.changeStep(a, { state: "done" });
    steps.changeStep(c, { state: "scheduled", scheduled_at: "2026-10-30T15:00:00Z" });
    steps.changeStep(d, { state: "scheduled", scheduled_at: "2026-10-20T15:00:00Z" });
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(applicationList([getJob(1), getJob(2)], steps.openSteps([1, 2]), now), [
      "1 | Acme | Engineer 1 | 2026-10-01",
      "   step " + a + ' · assessment · "Codility OA" · done by the candidate ' + today + ": waiting on Acme",
      "   step " + b + ' · questionnaire · "Form" · to do: the candidate' + "'s move, due 2026-10-25",
      "   step " + c + ' · schedule · "Onsite" · booked for 2026-10-30T15:00:00.000Z',
      "   step " + d + ' · interview · "Screen" · held 2026-10-20T15:00:00.000Z: waiting on Acme',
      "2 | Acme | Engineer 2 | 2026-10-01",
    ].join(String.fromCharCode(10)));
  `);
  });

  it("keeps a rejection read earlier in the run from being undone by later mail", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    job(1);
    const a = steps.addStep(getJob(1), { kind: "assessment", title: "OA", source: "mail" }).id;
    const replies = [];
    await trackMailbox(opts => {
      const call = (name, args) => replies.push(opts.tools[name].handler(args));
      call("record_outcome", { job_id: 1, status: "rejected_by_company", note: "not moving forward" });
      call("add_step", { job_id: 1, kind: "questionnaire", title: "Survey", message_id: "m2" });
      call("update_step", { step_id: a, state: "done", note: "got it" });
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    assert.equal(replies[0], "Recorded.");
    assert.match(replies[1], /^ERROR: .*in process/);
    assert.match(replies[2], /^ERROR: .*rejected/);
    assert.equal(getJob(1).status, "rejected_by_company");
    assert.deepEqual(steps.jobSteps(1).map(s => s.state), ["closed"]);
  `);
  });

  it("asks Gmail for mail since a moment, not since a day, which starts at another hour there", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    kvSet("last.track", "2026-10-21T01:30:00.000Z"); // the evening of the 20th in the US
    job(1);
    let prompt = "";
    await trackMailbox(opts => {
      prompt = opts.prompt;
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    const after = Number(/after:(\\d+)\`/.exec(prompt)?.[1]) * 1000;
    const since = Date.parse("2026-10-21T01:30:00.000Z");
    assert.ok(after <= since && after > since - 864e5, prompt.slice(0, 600));
  `);
  });

  it("lets the tracker reach an application older than the ones listed in its prompt", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    for (let id = 1; id <= 301; id++) {
      job(id);
      db.query("UPDATE jobs SET submitted_at = ? WHERE id = ?").run(at(Date.parse("2026-09-01T00:00:00Z") + id * 60000), id);
    }
    db.query("UPDATE jobs SET company = 'Oldco' WHERE id = 1").run();
    const old = steps.addStep(getJob(1), { kind: "interview", title: "Screen", source: "mail" }).id;
    let prompt = "";
    const replies = [];
    await trackMailbox(opts => {
      prompt = opts.prompt;
      const call = (name, args) => replies.push(opts.tools[name].handler(args));
      call("add_step", { job_id: 1, kind: "assessment", title: "OA", message_id: "m1" });
      call("find_application", { query: "oldco" });
      call("add_step", { job_id: 1, kind: "assessment", title: "OA", message_id: "m1" });
      call("update_step", { step_id: old, state: "closed", note: "next round" });
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    assert.doesNotMatch(prompt, /\\n1 \\| Oldco/);
    assert.match(prompt, /1 older application.*find_application/);
    assert.match(replies[0], /^ERROR: unknown application id/);
    assert.match(replies[1], /^1 \\| Oldco \\| Engineer 1 \\|/);
    assert.match(replies[1], new RegExp("step " + old + " · interview"));
    assert.match(replies[2], /^Recorded as step/);
    assert.equal(replies[3], "Recorded.");
    assert.deepEqual(steps.jobSteps(1).map(s => s.state), ["closed", "todo"]);
  `);
  });

  it("adds no step to an application the candidate withdrew while the tracker ran", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    job(1);
    const replies = [];
    await trackMailbox(opts => {
      assert.equal(steps.recordOutcome(1, "withdrawn", "took another offer"), true);
      replies.push(opts.tools.add_step.handler({ job_id: 1, kind: "assessment", title: "OA", message_id: "m1" }));
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    assert.match(replies[0], /^ERROR: .*in process, not withdrawn/);
    assert.equal(getJob(1).status, "withdrawn");
    assert.deepEqual(steps.jobSteps(1), []);
    assert.throws(() => steps.addStep({ id: 1, status: "submitted" }, { kind: "other", title: "x", source: "user" }), /not withdrawn/);
  `);
  });

  it("refuses mail updates to steps of applications closed during tracking", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    const endings = ["withdrawn", "rejected_by_company", "offer"];
    const ids = endings.map((_, i) => {
      job(i + 1);
      return steps.addStep(getJob(i + 1), { kind: "interview", title: "Screen", source: "mail" }).id;
    });
    const replies = [];
    await trackMailbox(opts => {
      for (const [i, status] of endings.entries()) {
        assert.equal(steps.recordOutcome(i + 1, status, "owner update"), true);
        replies.push(opts.tools.update_step.handler({ step_id: ids[i], state: "scheduled", note: "Later invitation", scheduled_at: "2026-12-20T15:00:00Z" }));
      }
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    for (const reply of replies) assert.match(reply, /^ERROR:/);
    assert.deepEqual(ids.map(id => steps.getStep(id).state), ["cancelled", "closed", "closed"]);
    `);
  });

  it("updates only the open steps the tracker listed, and keeps the mail's note on a step marked done", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    job(1);
    const gone = steps.addStep(getJob(1), { kind: "interview", title: "Screen", source: "mail" }).id;
    steps.changeStep(gone, { state: "cancelled" });
    const oa = steps.addStep(getJob(1), { kind: "assessment", title: "OA", source: "mail" }).id;
    const replies = [];
    await trackMailbox(opts => {
      const call = (name, args) => replies.push(opts.tools[name].handler(args));
      call("update_step", { step_id: gone, state: "scheduled", note: "booked", scheduled_at: "2026-12-20T15:00:00Z" });
      call("update_step", { step_id: oa, state: "done", note: "Acme got the assessment" });
      const added = opts.tools.add_step.handler({ job_id: 1, kind: "interview", title: "Onsite", message_id: "m3" });
      call("update_step", { step_id: Number(added.match(/step (\\d+)/)[1]), state: "scheduled", note: "invite", scheduled_at: "2026-12-21T15:00:00Z" });
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    assert.match(replies[0], /^ERROR: unknown step id/);
    assert.equal(steps.getStep(gone).state, "cancelled");
    assert.equal(replies[1], "Recorded.");
    assert.equal(steps.getStep(oa).state, "done");
    assert.equal(steps.getStep(oa).done_note, "Acme got the assessment");
    assert.equal(replies[2], "Recorded.", "a step added in this run can be updated in it");
  `);
  });

  it("keeps the candidate's own note on a done step when the employer's receipt arrives", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    job(1);
    const mine = steps.addStep(getJob(1), { kind: "assessment", title: "OA", source: "mail" }).id;
    steps.changeStep(mine, { state: "done", note: "Solved 2 of 3 in Python" });
    const bare = steps.addStep(getJob(1), { kind: "questionnaire", title: "Form", source: "mail" }).id;
    steps.changeStep(bare, { state: "done" });
    const todo = steps.addStep(getJob(1), { kind: "other", title: "Video", source: "mail" }).id;
    const replies = [];
    await trackMailbox(opts => {
      const call = (name, args) => replies.push(opts.tools[name].handler(args));
      call("update_step", { step_id: mine, state: "done", note: "Acme got the assessment" });
      call("update_step", { step_id: bare, state: "done", note: "Acme got the form" });
      call("update_step", { step_id: todo, state: "done", note: "Acme got the video" });
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    assert.deepEqual(replies, ["Recorded.", "Recorded.", "Recorded."]);
    assert.equal(steps.getStep(mine).done_note, "Solved 2 of 3 in Python");
    assert.equal(steps.getStep(bare).done_note, "Acme got the form");
    assert.equal(steps.getStep(todo).done_note, "Acme got the video");
  `);
  });

  it("does not let a repeated add_step reopen a step later mail already closed", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    job(1);
    const invite = steps.addStep(getJob(1), { kind: "interview", title: "Screen", source: "mail", message_id: "m1" }).id;
    steps.changeStep(invite, { state: "closed" });
    const replies = [];
    await trackMailbox(opts => {
      const call = (name, args) => replies.push(opts.tools[name].handler(args));
      call("add_step", { job_id: 1, kind: "interview", title: "Screen", message_id: "m1" });
      call("update_step", { step_id: invite, state: "scheduled", note: "booked", scheduled_at: "2026-12-20T15:00:00Z" });
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    assert.equal(replies[0], "Already recorded as step " + invite + ".");
    assert.match(replies[1], /^ERROR: unknown step id/);
    assert.equal(steps.getStep(invite).state, "closed");
  `);
  });

  it("pages find_application past its first 20 matches", () => {
    scenario(`
    const { kvSet } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    for (let id = 1; id <= 325; id++) {
      job(id);
      db.query("UPDATE jobs SET submitted_at = ? WHERE id = ?").run(at(Date.parse("2026-09-01T00:00:00Z") + id * 60000), id);
    }
    db.query("UPDATE jobs SET company = 'Oldco', title = 'Engineer' WHERE id <= 25").run();
    const old = steps.addStep(getJob(1), { kind: "interview", title: "Screen", source: "mail" }).id;
    const replies = [];
    await trackMailbox(opts => {
      const call = (name, args) => replies.push(opts.tools[name].handler(args));
      call("find_application", { query: "oldco" });
      call("update_step", { step_id: old, state: "closed", note: "next round" });
      call("find_application", { query: "oldco", offset: 20 });
      call("update_step", { step_id: old, state: "closed", note: "next round" });
      call("add_step", { job_id: 1, kind: "assessment", title: "OA", message_id: "m1" });
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    const ids = text => [...text.matchAll(/^(\\d+) \\| Oldco/gm)].map(m => Number(m[1]));
    assert.deepEqual(ids(replies[0]), Array.from({ length: 20 }, (_, i) => 25 - i), "newest 20 first, as before");
    assert.match(replies[0], /5 more.*offset=20/);
    assert.match(replies[1], /^ERROR: unknown step id/);
    assert.deepEqual(ids(replies[2]), [5, 4, 3, 2, 1]);
    assert.doesNotMatch(replies[2], /more/);
    assert.match(replies[2], new RegExp("step " + old + " · interview"));
    assert.equal(replies[3], "Recorded.");
    assert.match(replies[4], /^Recorded as step/);
  `);
  });

  it("archives the application's mail when the employer's receipt settles an unclear submit", () => {
    scenario(`
    const { mock } = await import("bun:test");
    const archived = [];
    mock.module(${JSON.stringify(join(import.meta.dir, "../src/gmail.ts"))}, () => ({
      gmailStatus: () => ({ connected: true, address: "candidate@example.com" }),
      applicationMailbox: () => "candidate@example.com",
      archive: async id => { archived.push(id); },
    }));
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    const { parkGate } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    const { rememberMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/fill-state.ts"))});
    job(1, "filling");
    db.query("UPDATE jobs SET submitted_at = NULL WHERE id = 1").run();
    const checkpoint = { version: 1, slot: 0, tabId: "draft-tab", url: "https://ats.example/jobs/1", step: "Submit", notes: "Clicked submit", resumeSha: null, savedAt: new Date().toISOString() };
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    rememberMail(1, "code-1");
    const replies = [];
    await trackMailbox(opts => {
      replies.push(opts.tools.confirm_received.handler({ job_id: 1, message_id: "receipt-1", job_title: "Engineer 1", requisition_id: "", note: "Acme receipt" }));
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    assert.equal(replies[0], "Recorded as submitted.");
    assert.equal(getJob(1).status, "submitted");
    await Bun.sleep(50);
    assert.deepEqual(archived, ["code-1"], "mail read before the submit timed out is archived once the receipt settles it");
  `);
  });
});

describe("the step links migration", () => {
  it("keeps the steps there were and then allows one message two links", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-steps-"));
    const db = new Database(join(dir, "app.db"), { create: true });
    const insert = (link: string) =>
      db.run("INSERT INTO application_steps (job_id, kind, title, link, source, message_id) VALUES (1, 'assessment', 'OA', ?, 'mail', 'm1')", [link]);
    try {
      migrate(db, MIGRATIONS.slice(0, 24));
      db.run("INSERT INTO jobs (id, url, source, company, title, status) VALUES (1, 'https://a/1', 't', 'Acme', 'Eng', 'interview')");
      insert("https://codility.example/1");
      expect(() => insert("https://codility.example/2")).toThrow(/UNIQUE/);
      migrate(db);
      insert("https://codility.example/2");
      expect(() => insert("https://codility.example/2")).toThrow(/UNIQUE/);
      expect(db.query("SELECT count(*) AS n FROM application_steps").get()).toEqual({ n: 2 });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the application steps migration", () => {
  it("turns each application in interview into one step to sort out, with what its mail said", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-steps-"));
    const db = new Database(join(dir, "app.db"), { create: true });
    try {
      migrate(db, MIGRATIONS.slice(0, 4));
      db.run(
        "INSERT INTO jobs (id, url, source, company, title, status, note) VALUES (1, 'https://a/1', 't', 'Acme', 'Eng', 'interview', 'Book a call: calendly.example/x'), (2, 'https://a/2', 't', 'Acme', 'Eng 2', 'interview', NULL), (3, 'https://a/3', 't', 'Acme', 'Eng 3', 'submitted', 'received')",
      );
      migrate(db);
      expect(db.query("SELECT job_id, kind, title, state, source FROM application_steps ORDER BY job_id").all()).toEqual([
        { job_id: 1, kind: "other", title: "Book a call: calendly.example/x", state: "todo", source: "mail" },
        { job_id: 2, kind: "other", title: "Next step from the employer", state: "todo", source: "mail" },
      ]);
      db.run("DELETE FROM jobs WHERE id = 1");
      expect(db.query("SELECT job_id FROM application_steps").all()).toEqual([{ job_id: 2 }]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
