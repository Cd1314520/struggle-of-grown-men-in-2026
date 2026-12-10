import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = (name: string) => JSON.stringify(join(import.meta.dir, "../src", name));
const prelude = `
import assert from "node:assert/strict";
import { db } from ${src("db.ts")};
import * as steps from ${src("steps.ts")};
import { fillQuestionnaires } from ${src("questionnaire.ts")};
import { config } from ${src("config.ts")};
function job(id, status = "submitted") {
  db.query("INSERT INTO jobs (id, url, source, company, title, status, description, submitted_at) VALUES (?, ?, 'test', 'Acme', ?, ?, 'Build things.', '2026-10-01T00:00:00Z')").run(id, "https://acme.example/jobs/" + id, "Engineer " + id, status);
}
function step(job_id, over = {}) {
  const row = { kind: "questionnaire", state: "todo", link: "https://forms.example/q", fill_tries: 0, ...over };
  return db.query("INSERT INTO application_steps (job_id, kind, title, state, link, source, fill_tries) VALUES (?, ?, 'Survey', ?, ?, 'mail', ?) RETURNING id")
    .get(job_id, row.kind, row.state, row.link, row.fill_tries).id;
}
// act(tools, opts) plays the worker: it calls tools and returns the run's result.
function runtime(act, browser = {}) {
  const runs = [];
  const rt = {
    sessions: new Map(),
    browser: {
      ensureChrome: async () => {},
      tabs: async () => [],
      prepareJobBrowser: async () => ({ port: 9, tabId: "t", reused: false, close() {}, revoke() {}, ownsTarget: () => true }),
      screenshot: async () => new Uint8Array([1, 2, 3]),
      pageText: async () => "Thank you!   Your responses   were received. Questionnaire complete.",
      ...browser,
    },
    runWorker: opts => {
      runs.push(opts);
      const done = (async () => ({ lastText: "", ...((await act(opts.tools, opts)) ?? { status: "completed" }) }))();
      return { done, abort() {} };
    },
  };
  return { rt, runs };
}
function lender(slot = 0) {
  const log = { borrowed: [], returned: [] };
  return { log, borrow: preferred => (slot === null ? null : (log.borrowed.push(preferred), slot)), giveBack: s => log.returned.push(s) };
}
const finish = (tools, args) => Promise.resolve(tools.finish.handler(args));
const ANSWERS = [{ question: "Start date?", answer: "May 2027" }];
import { existsSync } from "node:fs";
import { join } from "node:path";
`;
function scenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-quest-"));
  try {
    const child = Bun.spawnSync([process.execPath, "--eval", `${prelude}\n(async () => {\n${body}\ndb.close();\n})();`], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: join(dir, "profile") },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) throw new Error(`Questionnaire scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("pickIdleSlot", () => {
  it("pickIdleSlot prefers the job's own slot, else the first idle, else null", async () => {
    const { pickIdleSlot } = await import("../src/questionnaire");
    expect(pickIdleSlot([false, false], 1)).toBe(1);
    expect(pickIdleSlot([false, true], 1)).toBe(0);
    expect(pickIdleSlot([true, true], 0)).toBeNull();
    expect(pickIdleSlot([false], null)).toBe(0);
    expect(pickIdleSlot([false], 5)).toBe(0);
  });
});

describe("questionnaire worker", () => {
  it("fills a due step and marks it done with the answers", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt, runs } = runtime(async tools => {
      assert.equal(await finish(tools, { outcome: "done", note: "Thanks, your answers were received", answers: ANSWERS, confirmation: "Your responses were received" }), "Recorded.");
    });
    const l = lender(0);
    await fillQuestionnaires(rt, l);
    const s = steps.getStep(id);
    assert.equal(s.state, "done");
    assert.match(s.done_note, /Thanks, your answers were received/);
    assert.ok(existsSync(join(process.env.AUTO_APPLY_DATA, "jobs", "1", "questionnaire-" + id + "-done.png")));
    assert.match(s.done_note, /Q: Start date\\?/);
    assert.match(s.done_note, /A: May 2027/);
    assert.equal(s.fill_tries, 1);
    assert.deepEqual(l.log.returned, [0]);
    assert.equal(runs[0].name, "questionnaire");
    assert.equal(runs[0].browser, true);
    assert.equal(runs[0].cdpPort, 9);
    assert.equal(runs[0].maxTime, "40m");
    assert.match(runs[0].prompt, /time limit of 40 minutes/);
    assert.match(runs[0].prompt, /forms\\.example\\/q/);
    `);
  });

  it("a video test becomes an assessment step and is not retried", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => { await finish(tools, { outcome: "skill_test", note: "HireVue video, 20 min" }); });
    await fillQuestionnaires(rt, lender());
    const s = steps.getStep(id);
    assert.equal(s.kind, "assessment");
    assert.equal(s.state, "todo");
    assert.equal(steps.questionnairesDue(5).length, 0);
    const row = db.query("SELECT message FROM events WHERE job_id = 1 AND worker = 'questionnaire' ORDER BY id DESC").get();
    assert.match(row.message, /^Video test, left for you: Survey$/);
    `);
  });

  it("a coding assessment step is worked and finished done", () => {
    scenario(`
    job(1);
    const id = step(1, { kind: "assessment" });
    const { rt } = runtime(async tools => { await finish(tools, { outcome: "done", note: "Submitted", answers: ANSWERS, confirmation: "Your responses were received" }); });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "done");
    `);
  });

  it("needs_you leaves the step todo with the note and stops retries", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => { await finish(tools, { outcome: "needs_you", note: "Asks for GPA" }); });
    await fillQuestionnaires(rt, lender());
    const s = steps.getStep(id);
    assert.equal(s.state, "todo");
    assert.equal(s.detail, "Asks for GPA");
    assert.equal(steps.questionnairesDue(5).length, 0);
    `);
  });

  it("no free slot spends no try", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt, runs } = runtime(async () => {});
    await fillQuestionnaires(rt, lender(null));
    assert.equal(runs.length, 0);
    assert.equal(steps.getStep(id).fill_tries, 0);
    `);
  });

  it("a capacity error refunds the try", () => {
    scenario(`
    job(1);
    const id = step(1);
    step(1);
    const { rt, runs } = runtime(async () => ({ status: "error", error: "429 Too Many Requests" }));
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).fill_tries, 0);
    assert.equal(runs.length, 1);
    `);
  });

  it("a run without finish costs a try; the third leaves a note", () => {
    scenario(`
    job(1);
    const id = step(1, { fill_tries: 2 });
    const { rt } = runtime(async () => ({ status: "error", error: "worker crashed" }));
    await fillQuestionnaires(rt, lender());
    const s = steps.getStep(id);
    assert.equal(s.fill_tries, 3);
    assert.equal(s.state, "todo");
    assert.match(s.detail, /could not finish this questionnaire in 3 tries: worker crashed/);
    `);
  });

  it("finish twice: the second call is an ERROR and changes nothing", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      assert.equal(await finish(tools, { outcome: "done", note: "Received", answers: ANSWERS, confirmation: "Your responses were received" }), "Recorded.");
      assert.match(await finish(tools, { outcome: "closed", note: "x" }), /^ERROR/);
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "done");
    `);
  });

  it("finish with done and an empty note is an ERROR", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      assert.match(await finish(tools, { outcome: "done", note: "  ", answers: ANSWERS, confirmation: "Your responses were received" }), /^ERROR/);
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "todo");
    `);
  });

  it("finish after Chris changed the link is an ERROR", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      steps.changeStep(id, { link: "https://forms.example/new" });
      assert.match(await finish(tools, { outcome: "done", note: "Submitted", answers: ANSWERS, confirmation: "Your responses were received" }), /^ERROR/);
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "todo");
    `);
  });

  it("finish after the step was removed is an ERROR", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      steps.removeStep(id);
      assert.match(await finish(tools, { outcome: "done", note: "Submitted", answers: ANSWERS, confirmation: "Your responses were received" }), /^ERROR/);
    });
    await fillQuestionnaires(rt, lender());
    `);
  });

  it("a step whose job was rejected before the run is skipped", () => {
    scenario(`
    job(1, "rejected_by_company");
    step(1);
    const { rt, runs } = runtime(async () => {});
    await fillQuestionnaires(rt, lender());
    assert.equal(runs.length, 0);
    `);
  });

  it("two finish calls at once: the first one wins and the second is an ERROR", () => {
    scenario(`
    job(1);
    const id = step(1);
    const slowShot = () => new Promise(resolve => setTimeout(() => resolve(new Uint8Array([1])), 200));
    const { rt } = runtime(async tools => {
      const [first, second] = await Promise.all([
        finish(tools, { outcome: "done", note: "Received", answers: ANSWERS, confirmation: "Your responses were received" }),
        finish(tools, { outcome: "needs_you", note: "Asks for GPA" }),
      ]);
      assert.equal(first, "Recorded.");
      assert.match(second, /^ERROR/);
    }, { screenshot: slowShot });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "done");
    `);
  });

  it("done without the answers given is an ERROR", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      assert.match(await finish(tools, { outcome: "done", note: "Received" }), /^ERROR/);
      assert.match(await finish(tools, { outcome: "done", note: "Received", answers: [] }), /^ERROR/);
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "todo");
    `);
  });

  it("a browser that fails to start gives the try back and the slot back", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt, runs } = runtime(async () => {}, { prepareJobBrowser: async () => { throw new Error("chrome is gone"); } });
    const l = lender(0);
    await fillQuestionnaires(rt, l);
    assert.equal(runs.length, 0);
    assert.equal(steps.getStep(id).fill_tries, 0);
    assert.deepEqual(l.log.returned, [0]);
    `);
  });

  it("finish after Chris marked the step done himself is an ERROR", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      steps.changeStep(id, { state: "cancelled" });
      assert.match(await finish(tools, { outcome: "done", note: "Received", answers: ANSWERS, confirmation: "Your responses were received" }), /^ERROR/);
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "cancelled");
    `);
  });

  it("a failed run leaves a step Chris changed meanwhile alone", () => {
    scenario(`
    job(1);
    const id = step(1, { fill_tries: 2 });
    const { rt } = runtime(async () => {
      steps.changeStep(id, { state: "done", note: "Did it myself" });
      return { status: "error", error: "worker crashed" };
    });
    await fillQuestionnaires(rt, lender());
    const s = steps.getStep(id);
    assert.equal(s.state, "done");
    assert.equal(s.detail, null);
    `);
  });

  it("done whose confirmation is not on the page is an ERROR and changes nothing", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      const out = await finish(tools, { outcome: "done", note: "Received", answers: ANSWERS, confirmation: "Application submitted successfully" });
      assert.match(out, /^ERROR.*not on the page/);
      assert.equal(await finish(tools, { outcome: "needs_you", note: "Submit button errored" }), "Recorded.");
    }, { pageText: async () => "There was a problem submitting your answers. Try again." });
    await fillQuestionnaires(rt, lender());
    const s = steps.getStep(id);
    assert.equal(s.state, "todo");
    assert.equal(s.detail, "Submit button errored");
    `);
  });

  it("done without a confirmation quote is an ERROR", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      assert.match(await finish(tools, { outcome: "done", note: "Received", answers: ANSWERS }), /^ERROR/);
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "todo");
    `);
  });

  it("done records the confirmation the page showed", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      assert.equal(await finish(tools, { outcome: "done", note: "Sent", answers: ANSWERS, confirmation: "your responses were received" }), "Recorded.");
    });
    await fillQuestionnaires(rt, lender());
    assert.match(steps.getStep(id).done_note, /Confirmation on the page: "your responses were received"/);
    `);
  });

  it("with no questionnaire model set, it runs on the fill stage's model", () => {
    scenario(`
    job(1);
    step(1);
    config.models.questionnaire = null;
    config.models.fill = "claude-code/claude-sonnet-5-5";
    const { rt, runs } = runtime(async tools => { await finish(tools, { outcome: "needs_you", note: "x" }); });
    await fillQuestionnaires(rt, lender());
    assert.equal(runs[0].model, "claude-code/claude-sonnet-5-5");
    assert.equal(runs[0].stage, "fill");
    `);
  });

  it("a worker that cannot start gives the try back and logs it on the job", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async () => {});
    rt.runWorker = () => { throw new Error('Executable not found in $PATH: "omp"'); };
    const l = lender(0);
    await fillQuestionnaires(rt, l);
    assert.equal(steps.getStep(id).fill_tries, 0);
    assert.deepEqual(l.log.returned, [0]);
    const row = db.query("SELECT message FROM events WHERE job_id = 1 AND worker = 'questionnaire' ORDER BY id DESC").get();
    assert.match(row.message, /could not start.*omp/);
    `);
  });

  it("a run that stops after the submit click is not redone: the step waits for the candidate", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      assert.equal(await tools.submit_now.handler({}), "Recorded. Click submit now, then call finish.");
      return { status: "error", error: "timed out after 40m" };
    });
    await fillQuestionnaires(rt, lender());
    const s = steps.getStep(id);
    assert.equal(s.state, "todo");
    assert.equal(s.fill_tries, steps.QUESTIONNAIRE_MAX_TRIES);
    assert.match(s.detail, /may already have been sent/);
    assert.equal(steps.questionnairesDue(5).length, 0);
    const row = db.query("SELECT message FROM events WHERE job_id = 1 AND worker = 'questionnaire' ORDER BY id DESC").get();
    assert.match(row.message, /may already have been sent/);
    `);
  });

  it("a capacity error after the submit click does not give the try back", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      await tools.submit_now.handler({});
      return { status: "error", error: "429 Too Many Requests" };
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).fill_tries, steps.QUESTIONNAIRE_MAX_TRIES);
    assert.equal(steps.questionnairesDue(5).length, 0);
    `);
  });

  it("done after submit_now still marks the step done", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      await tools.submit_now.handler({});
      assert.equal(await finish(tools, { outcome: "done", note: "Sent", answers: ANSWERS, confirmation: "Your responses were received" }), "Recorded.");
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).state, "done");
    `);
  });

  it("done after submit_now clears the may-be-sent note", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      await tools.submit_now.handler({});
      await finish(tools, { outcome: "done", note: "Sent", answers: ANSWERS, confirmation: "Your responses were received" });
    });
    await fillQuestionnaires(rt, lender());
    const s = steps.getStep(id);
    assert.equal(s.state, "done");
    assert.equal(s.detail, null);
    `);
  });

  it("done without submit_now keeps the step's other detail", () => {
    scenario(`
    job(1);
    const id = step(1);
    db.query("UPDATE application_steps SET detail = 'Use the invite link from the mail' WHERE id = ?").run(id);
    const { rt } = runtime(async tools => {
      await finish(tools, { outcome: "done", note: "Sent", answers: ANSWERS, confirmation: "Your responses were received" });
    });
    await fillQuestionnaires(rt, lender());
    assert.equal(steps.getStep(id).detail, "Use the invite link from the mail");
    `);
  });

  it("the submit_now note does not claim the click happened", () => {
    scenario(`
    job(1);
    const id = step(1);
    const { rt } = runtime(async tools => {
      await tools.submit_now.handler({});
      return { status: "error", error: "stopped" };
    });
    await fillQuestionnaires(rt, lender());
    const s = steps.getStep(id);
    assert.match(s.detail, /may already have been sent/);
    assert.doesNotMatch(s.detail, /clicked submit/);
    `);
  });
});
