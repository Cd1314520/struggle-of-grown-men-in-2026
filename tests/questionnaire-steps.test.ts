import { describe, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = (name: string) => JSON.stringify(join(import.meta.dir, "../src", name));
const prelude = `
import assert from "node:assert/strict";
import { db } from ${src("db.ts")};
import * as steps from ${src("steps.ts")};
function job(id, status = "submitted") {
  db.query("INSERT INTO jobs (id, url, source, company, title, status, description, submitted_at) VALUES (?, ?, 'test', 'Acme', ?, ?, 'Build things.', '2026-10-01T00:00:00Z')").run(id, "https://ats.example/jobs/" + id, "Engineer " + id, status);
}
function step(job_id, over = {}) {
  const row = { kind: "questionnaire", state: "todo", link: "https://forms.example/q", due_at: null, fill_tries: 0, ...over };
  return db.query("INSERT INTO application_steps (job_id, kind, title, state, link, due_at, source, fill_tries) VALUES (?, ?, 'Survey', ?, ?, ?, 'mail', ?) RETURNING id")
    .get(job_id, row.kind, row.state, row.link, row.due_at, row.fill_tries).id;
}
const DAY = 86400000;
const day = ms => new Date(ms).toISOString().slice(0, 10);
const ids = () => steps.questionnairesDue(20).map(s => s.id);
`;
function scenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-qsteps-"));
  try {
    const child = Bun.spawnSync([process.execPath, "--eval", `${prelude}\n(async () => {\n${body}\ndb.close();\n})();`], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: join(dir, "profile") },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0)
      throw new Error(`Questionnaire step scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("questionnaire steps", () => {
  it("picks open questionnaire steps with a link on live applications, oldest first", () => {
    scenario(`
    job(1); job(2, "interview"); job(3, "rejected_by_company");
    const a = step(1);
    const b = step(2);
    step(3);
    step(1, { link: null });
    const test = step(1, { kind: "assessment" });
    step(1, { kind: "assessment", fill_tries: 3 });
    step(1, { kind: "interview" });
    step(1, { state: "done" });
    step(1, { fill_tries: 3 });
    step(1, { due_at: day(Date.now() - 2 * DAY) });
    const today = step(1, { due_at: day(Date.now()) });
    assert.deepEqual(ids(), [a, b, test, today]);
    assert.deepEqual(steps.questionnairesDue(1).map(s => s.id), [a]);
    `);
  });

  it("keeps a step due on a day until that day ends where the app runs, not in UTC", () => {
    scenario(`
    process.env.TZ = "America/Chicago";
    job(1);
    const due = step(1, { due_at: "2026-12-24" });
    const on = t => steps.questionnairesDue(20, Date.parse(t)).map(s => s.id);
    assert.deepEqual(on("2026-12-24T23:30:00-06:00"), [due]);
    assert.deepEqual(on("2026-12-25T00:30:00-06:00"), []);
    `);
  });

  it("bumpFillTries and refundFillTry move the count and never below zero", () => {
    scenario(`
    job(1);
    const id = step(1);
    steps.bumpFillTries(id);
    assert.equal(steps.getStep(id).fill_tries, 1);
    assert.ok(steps.getStep(id).fill_at);
    steps.refundFillTry(id);
    steps.refundFillTry(id);
    assert.equal(steps.getStep(id).fill_tries, 0);
    `);
  });

  it("finishQuestionnaire records each outcome", () => {
    scenario(`
    job(1);
    const done = step(1), test = step(1), you = step(1), closed = step(1);
    let s = steps.finishQuestionnaire(done, "done", "Submitted");
    assert.equal(s.state, "done"); assert.ok(s.done_at); assert.equal(s.done_note, "Submitted");
    s = steps.finishQuestionnaire(test, "skill_test", "Video interview");
    assert.equal(s.kind, "assessment"); assert.equal(s.state, "todo"); assert.equal(s.detail, "Video interview"); assert.equal(s.fill_tries, steps.QUESTIONNAIRE_MAX_TRIES);
    s = steps.finishQuestionnaire(you, "needs_you", "Asks for GPA");
    assert.equal(s.state, "todo"); assert.equal(s.detail, "Asks for GPA"); assert.equal(s.fill_tries, steps.QUESTIONNAIRE_MAX_TRIES);
    s = steps.finishQuestionnaire(closed, "closed", "Link expired");
    assert.equal(s.state, "expired"); assert.ok(s.closed_at);
    assert.throws(() => steps.finishQuestionnaire(9999, "done", "x"), /no such step/);
    `);
  });

  it("changing the link or reopening the step resets tries; a detail edit does not", () => {
    scenario(`
    job(1);
    const id = step(1, { fill_tries: 3 });
    steps.changeStep(id, { detail: "note" });
    assert.equal(steps.getStep(id).fill_tries, 3);
    steps.changeStep(id, { link: "https://forms.example/other" });
    assert.equal(steps.getStep(id).fill_tries, 0);
    const other = step(1, { state: "expired", fill_tries: 3 });
    steps.changeStep(other, { state: "todo" });
    assert.equal(steps.getStep(other).fill_tries, 0);
    `);
  });
});
