import { describe, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prelude = `
import assert from "node:assert/strict";
import { db, getJob, kvGet, kvSet, updateJob, moveJob, onChange } from ${JSON.stringify(join(import.meta.dir, "../src/db.ts"))};
import { to } from ${JSON.stringify(join(import.meta.dir, "../src/status.ts"))};
import { authorizeSubmit, markAmbiguous, beginAttempt, fillPhase, resetFillPhase, queueVerification, isSubmitting, isVerifying, isRecovering, manualLeaseGate } from ${JSON.stringify(join(import.meta.dir, "../src/fill-state.ts"))};
import { parkGate, getGate, getOpenGate, findStoredAnswer, answerGate, listQuestionGroups, openGateKinds, resumeContext, consumeSubmitApproval, returnManualControl, cancelJobGates, manualLeases, reserveManualLease, releaseManualLease, queueRecovery, resolveAmbiguous, resolveAmbiguityWithEvidence, recordCheckpoint, readCheckpoint, queueQuestion, nextQueuedQuestion, clearQueuedQuestions, unfiledAnswers, markFiled } from ${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))};
const prompt = { kind: "question", text: "May we contact your current employer?", context: "Employer contact consent; applies to this hiring process", options: ["Yes", "No"] };
const checkpoint = { version: 1, slot: 2, tabId: "draft-tab", url: "https://ats.example/draft/123", step: "contact consent", notes: "Inspect the existing draft", resumeSha: "frozen-sha", savedAt: "2026-10-10T01:00:00.000Z" };
function job(id, company = "Acme, Inc.", title = "Engineer") {
  db.query("INSERT INTO jobs (id,url,source,company,title,status,resume_sha,resume_frozen_at) VALUES (?,?,?,?,?,'filling','frozen-sha','2026-10-10T00:00:00Z')").run(id, "https://ats.example/jobs/" + id, "test", company, title);
}
const setStatus = (id, status) => db.query("UPDATE jobs SET status = ? WHERE id = ?").run(status, id);
function refill(id) {
  const { status } = getJob(id);
  if (status !== "approved") assert.ok(moveJob(id, status, to.resumeFill("Resumed")));
  assert.ok(moveJob(id, "approved", to.filling()));
}
`;
function scenario(first: string, restart?: string) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-questions-"));
  try {
    for (const body of restart === undefined ? [first] : [first, restart]) {
      const child = Bun.spawnSync([process.execPath, "--eval", prelude + body + "\ndb.close();"], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: join(dir, "profile") },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (child.exitCode !== 0)
        throw new Error(`Durable question scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("parked browser tabs", () => {
  it("keeps only the most recently parked pages, drops finished jobs' pages, and never gives up submission evidence", () => {
    scenario(`
    const { tabPlan } = await import(${JSON.stringify(join(import.meta.dir, "../src/fill.ts"))});
    const park = (id, status, savedAt, slot = 2) => { job(id); recordCheckpoint(id, { ...checkpoint, slot, tabId: "tab-" + id, savedAt }); setStatus(id, status); };
    park(1, "needs_input", "2026-10-10T01:00:00.000Z");
    park(2, "needs_input", "2026-10-10T03:00:00.000Z");
    park(3, "needs_manual", "2026-10-10T02:00:00.000Z");
    park(4, "submitted", "2026-10-10T04:00:00.000Z");
    park(5, "needs_manual", "2026-10-09T00:00:00.000Z"); authorizeSubmit(5);
    park(6, "approved", "2026-10-08T00:00:00.000Z");
    park(7, "needs_input", "2026-10-10T05:00:00.000Z", 3);
    park(8, "filling", "2026-10-10T06:00:00.000Z"); authorizeSubmit(8); assert.ok(moveJob(8, "filling", to.submitted("Sent")));
    const plan = tabPlan(2, 6, 2);
    assert.deepEqual([...plan.keep].sort(), ["tab-2", "tab-3", "tab-5", "tab-6"]);
    assert.deepEqual([...plan.closing].sort(), [["tab-1", 1], ["tab-4", null], ["tab-8", null]]);
    assert.deepEqual([...plan.others].sort(), ["tab-1", "tab-2", "tab-3", "tab-4", "tab-5", "tab-8"]);
    `);
  });
  it("keeps a tab protected by any duplicate checkpoint and applies shared validation to planning scans", () => {
    scenario(`
    const { tabPlan } = await import(${JSON.stringify(join(import.meta.dir, "../src/fill.ts"))});
    job(1); job(2);
    recordCheckpoint(1, { ...checkpoint, tabId: "shared", savedAt: "2026-10-10T01:00:00.000Z" });
    recordCheckpoint(2, { ...checkpoint, tabId: "shared", savedAt: "2026-10-10T02:00:00.000Z" });
    setStatus(1, "needs_input"); setStatus(2, "needs_input");
    assert.equal(tabPlan(2, 1, 0).closing.has("shared"), false);
    job(3);
    db.query("UPDATE jobs SET fill_checkpoint = ? WHERE id = 3").run("{");
    assert.throws(() => readCheckpoint(3), /JSON|position|end/i);
    assert.throws(() => tabPlan(2, 99), /JSON|position|end/i);
    `);
  });
});

describe("durable questions", () => {
  it("lists the question whose posting opened most recently first, whenever it was asked", () => {
    scenario(`
    const daysAgo = n => new Date(Date.now() - n * 864e5).toISOString();
    job(1, "Old Co"); job(2, "New Co"); job(3, "Middle Co");
    updateJob(1, { posted_at: daysAgo(40) });
    updateJob(3, { posted_at: daysAgo(3) });
    for (const id of [1, 2, 3]) parkGate(id, { ...prompt, text: "Question " + id }, null);
    assert.deepEqual(listQuestionGroups().map(g => g.jobs[0].company), ["New Co", "Middle Co", "Old Co"]);
    `);
  });
  it("groups only exact structured employer questions and isolates sensitive wording, choices, and context", () => {
    scenario(`
    job(1); job(2, "Acme, Inc.", "Analyst"); job(3, "Acme Inc");
    const a = parkGate(1, prompt, checkpoint), b = parkGate(2, prompt, null);
    const c = parkGate(3, prompt, null);
    assert.equal(a.groupKey, b.groupKey);
    assert.notEqual(a.groupKey, c.groupKey);
    for (const [id, changed] of [
      [4, { options: ["No", "Yes"] }],
      [5, { context: "Employer contact consent; applies to all future hiring processes" }],
      [6, { text: "May we contact your current employer!" }],
      [7, { text: "may we contact your current employer?" }],
      [8, { context: "" }],
      [9, { options: undefined }],
    ]) {
      job(id);
      assert.notEqual(parkGate(id, { ...prompt, ...changed }, null).groupKey, a.groupKey);
    }
    const group = listQuestionGroups().find(g => g.key === a.groupKey);
    assert.deepEqual(group.jobs.map(j => j.id).sort(), [1, 2]);
    for (const id of [8, 9]) assert.deepEqual(listQuestionGroups().find(g => g.jobs.some(j => j.id === id)).jobs.map(j => j.id), [id]);
    assert.equal(getJob(1).status, "needs_input");
    assert.equal(JSON.parse(getJob(1).pending).gateId, a.id);
  `);
  });

  it("keeps application answers local and available after pending is cleared", () => {
    scenario(`
    job(1); job(2);
    const a = parkGate(1, prompt, checkpoint), b = parkGate(2, prompt, null);
    assert.deepEqual(answerGate(a.id, "No", "application"), { jobIds: [1] });
    assert.equal(getJob(1).status, "approved");
    assert.equal(getOpenGate(2).id, b.id);
    updateJob(1, { pending: null });
    assert.equal(findStoredAnswer(1, prompt), "No");
    assert.equal(findStoredAnswer(2, prompt), null);
    assert.equal(findStoredAnswer(1, { ...prompt, options: undefined }), null);
    assert.equal(findStoredAnswer(1, { ...prompt, context: "" }), null);
    assert.deepEqual(resumeContext(1).answers, [{ kind: "question", question: prompt.text, context: prompt.context, options: prompt.options, answer: "No" }]);
    assert.deepEqual(readCheckpoint(1), checkpoint);
    assert.throws(() => answerGate(a.id, "Yes", "bank"), /stale|answered/);
    assert.equal(findStoredAnswer(2, prompt), null);
  `);
  });

  it("does not upgrade an answer with unknown choices into an explicit free-text answer", () => {
    scenario(`
    job(1);
    const incomplete = { kind: "question", text: "Recruiter code", context: "Exact code for this hiring process" };
    const first = parkGate(1, incomplete, checkpoint);
    answerGate(first.id, "private-code", "application");
    const complete = { ...incomplete, options: [] };
    assert.equal(findStoredAnswer(1, complete), null);
    refill(1);
    const unknownAgain = parkGate(1, incomplete, checkpoint);
    refill(1);
    const explicitText = parkGate(1, complete, checkpoint);
    assert.notEqual(explicitText.id, unknownAgain.id);
    assert.notEqual(explicitText.groupKey, unknownAgain.groupKey);
    assert.equal(getGate(unknownAgain.id).state, "closed");
    assert.equal(getOpenGate(1).id, explicitText.id);
  `);
  });

  it("keeps an answer for the answer bank once, and answers only its exact group now", () => {
    scenario(`
    for (let id = 1; id <= 5; id++) job(id);
    const a = parkGate(1, prompt, checkpoint);
    parkGate(2, prompt, null);
    const changed = parkGate(3, { ...prompt, options: ["Yes", "No", "Ask later"] }, null);
    const unstructured = parkGate(4, { ...prompt, context: "" }, null);
    assert.deepEqual(answerGate(a.id, "No", "bank"), { jobIds: [1, 2] });
    assert.equal(getGate(a.id).scope, "bank");
    assert.equal(getOpenGate(3).id, changed.id);
    assert.equal(findStoredAnswer(5, prompt), null);
    assert.deepEqual(unfiledAnswers(10).map(k => [k.employer, k.title, k.question, k.options, k.answer]), [["Acme, Inc.", "Engineer", prompt.text, ["Yes", "No"], "No"]]);
    assert.deepEqual(answerGate(unstructured.id, "Yes", "bank"), { jobIds: [4] });
    assert.equal(unfiledAnswers(10).length, 2);
    markFiled(unfiledAnswers(10).map(k => k.id));
    assert.deepEqual(unfiledAnswers(10), []);
    assert.deepEqual(answerGate(changed.id, "Ask later", "application"), { jobIds: [3] });
    assert.deepEqual(unfiledAnswers(10), []);
  `);
  });

  it("asks a page's queued questions one after another before requeueing the application once", () => {
    scenario(`
    job(1);
    const second = { ...prompt, text: "Have you ever used a different name?", options: [] };
    const third = { ...prompt, text: "Are you able to work from our office three days a week?", options: ["Yes", "No"] };
    queueQuestion(1, prompt); queueQuestion(1, second); queueQuestion(1, third);
    assert.deepEqual(nextQueuedQuestion(1), { ...prompt, why: null, missing: null });
    const first = parkGate(1, nextQueuedQuestion(1), checkpoint);
    const asking = () => listQuestionGroups().flatMap(g => g.jobs).find(j => j.id === 1);
    assert.equal(asking().queuedAfter, 2);
    assert.equal(asking().askedAt, first.createdAt);
    assert.deepEqual(answerGate(first.id, "No", "application"), { jobIds: [1] });
    assert.equal(getJob(1).status, "needs_input");
    assert.equal(getOpenGate(1).text, second.text);
    assert.equal(asking().queuedAfter, 1);
    assert.deepEqual(readCheckpoint(1), checkpoint);
    answerGate(getOpenGate(1).id, "No", "application");
    assert.equal(getOpenGate(1).text, third.text);
    answerGate(getOpenGate(1).id, "Yes", "application");
    assert.equal(getJob(1).status, "approved");
    assert.equal(getOpenGate(1), null);
    assert.deepEqual(resumeContext(1).answers.map(a => a.answer), ["No", "No", "Yes"]);

    job(2);
    queueQuestion(2, prompt); queueQuestion(2, second);
    clearQueuedQuestions(2);
    const only = parkGate(2, prompt, checkpoint);
    answerGate(only.id, "Yes", "application");
    assert.equal(getJob(2).status, "approved");

    // A question asked without context has no answer to reuse elsewhere, but once answered here it is not asked again.
    job(3);
    const bare = { ...prompt, context: "" };
    queueQuestion(3, bare);
    const asked = parkGate(3, nextQueuedQuestion(3), checkpoint);
    answerGate(asked.id, "No", "application");
    assert.equal(getJob(3).status, "approved");
    assert.equal(getOpenGate(3), null);
  `);
  });

  it("keeps why the agent asked and what would settle it from the queue to the parked gate and the Questions list", () => {
    scenario(`
    job(1); job(2);
    const second = { ...prompt, text: "Employer phone number?", options: [], why: "history_detail", missing: "Phone numbers of past employers" };
    queueQuestion(1, { ...prompt, why: "fact_missing", missing: "Relocation preference" }); queueQuestion(1, second);
    const first = parkGate(1, nextQueuedQuestion(1), checkpoint);
    assert.equal(first.why, "fact_missing");
    assert.equal(first.missing, "Relocation preference");
    const group = listQuestionGroups().find(g => g.key === first.groupKey);
    assert.equal(group.why, "fact_missing");
    assert.equal(group.missing, "Relocation preference");
    answerGate(first.id, "No", "application");
    assert.equal(getOpenGate(1).why, "history_detail");
    assert.equal(getOpenGate(1).missing, "Phone numbers of past employers");
    const old = parkGate(2, prompt, checkpoint);
    assert.equal(old.why, null);
    assert.equal(old.missing, null);
  `);
  });

  it("never asks a question again once it is answered, even without context", () => {
    scenario(`
    job(1);
    const bare = { kind: "question", text: "Do you require sponsorship?", context: "", options: [] };
    const second = { ...prompt, text: "Have you ever used a different name?", options: [] };
    queueQuestion(1, bare); queueQuestion(1, second);
    const first = parkGate(1, nextQueuedQuestion(1), checkpoint);
    assert.equal(first.text, bare.text);
    answerGate(first.id, "No", "application");
    assert.equal(getJob(1).status, "needs_input");
    assert.equal(getOpenGate(1).text, second.text);
    assert.equal(nextQueuedQuestion(1).text, second.text);
    answerGate(getOpenGate(1).id, "No", "application");
    assert.equal(getJob(1).status, "approved");
    assert.equal(getOpenGate(1), null);
    assert.equal(nextQueuedQuestion(1), null);
    assert.deepEqual(resumeContext(1).answers.map(a => a.answer), ["No", "No"]);
  `);
  });

  it("rejects replaced, cancelled, and detached responses without double requeue", () => {
    scenario(`
    job(1);
    const old = parkGate(1, prompt, checkpoint);
    refill(1);
    const current = parkGate(1, { ...prompt, context: "New hiring process" }, checkpoint);
    assert.equal(getGate(old.id).state, "closed");
    assert.throws(() => answerGate(old.id, "No", "application"), /stale/);
    updateJob(1, { pending: JSON.stringify({ version: 1, gateId: "not-current", state: "open" }) });
    assert.equal(getOpenGate(1), null);
    assert.deepEqual(listQuestionGroups(), []);
    assert.throws(() => answerGate(current.id, "No", "application"), /stale/);
    cancelJobGates(1);
    assert.equal(getGate(current.id).state, "closed");
    assert.equal(getJob(1).pending, null);
    assert.equal(findStoredAnswer(1, { ...prompt, context: "New hiring process" }), null);
  `);
  });

  it("rolls back answers, the answer kept for the bank, and requeues as one transaction", () => {
    scenario(`
    job(1); job(2);
    const a = parkGate(1, prompt, checkpoint), b = parkGate(2, prompt, null);
    const notifications = [];
    const unsubscribe = onChange(change => notifications.push(change));
    db.exec("CREATE TRIGGER fail_second_requeue BEFORE UPDATE OF status ON jobs WHEN NEW.id = 2 AND NEW.status = 'approved' BEGIN SELECT RAISE(ABORT, 'blocked requeue'); END");
    assert.throws(() => answerGate(a.id, "No", "bank"), /blocked requeue/);
    assert.equal(getOpenGate(1).id, a.id);
    assert.equal(getOpenGate(2).id, b.id);
    assert.equal(findStoredAnswer(1, prompt), null);
    assert.deepEqual(resumeContext(1).answers, []);
    assert.deepEqual(unfiledAnswers(10), []);
    assert.deepEqual(notifications, []);
    db.exec("DROP TRIGGER fail_second_requeue");
    assert.deepEqual(answerGate(a.id, "No", "bank"), { jobIds: [1, 2] });
    unsubscribe();
  `);
  });

  it("keeps final approval job-scoped, exact-summary, one-use, and invalidated by new answers", () => {
    scenario(`
    job(1); job(2);
    const confirmation = { kind: "confirm_submit", text: "Apply to Acme for Engineer with the frozen resume", context: "Final review", options: [] };
    const a = parkGate(1, confirmation, checkpoint), b = parkGate(2, confirmation, null);
    assert.notEqual(a.groupKey, b.groupKey);
    assert.throws(() => answerGate(a.id, "approve", "bank"), /answer bank/);
    answerGate(a.id, "approve", "application");
    assert.equal(isSubmitting(1), false);
    assert.equal(resumeContext(1).approvedSummary, confirmation.text);
    assert.equal(consumeSubmitApproval(1, "Apply  to Acme\\nfor Engineer with the frozen resume"), true);
    assert.equal(consumeSubmitApproval(1, confirmation.text), false);
    refill(1);
    const mismatch = parkGate(1, confirmation, checkpoint);
    answerGate(mismatch.id, "approve", "application");
    assert.equal(consumeSubmitApproval(1, confirmation.text + " and a different letter"), false);
    assert.equal(consumeSubmitApproval(1, confirmation.text), false);
    refill(1);
    const renewed = parkGate(1, confirmation, checkpoint);
    answerGate(renewed.id, "approve", "application");
    refill(1);
    const question = parkGate(1, prompt, checkpoint);
    assert.equal(resumeContext(1).approvedSummary, null);
    answerGate(question.id, "No", "application");
    assert.equal(consumeSubmitApproval(1, confirmation.text), false);
    answerGate(b.id, "Revise the cover letter", "application");
    assert.deepEqual(resumeContext(2).changeRequests, ["Revise the cover letter"]);
    refill(2);
    const letter = parkGate(2, { kind: "cover_letter", text: "Letter draft", context: "Acme Engineer", options: [] }, null);
    assert.throws(() => answerGate(letter.id, "Revised letter", "bank"), /answer bank/);
    answerGate(letter.id, "Revised letter", "application");
    assert.equal(findStoredAnswer(2, { kind: "cover_letter", text: "Letter draft", context: "Acme Engineer", options: [] }), "Revised letter");
    cancelJobGates(2);
    assert.deepEqual(resumeContext(2).changeRequests, []);
    assert.equal(findStoredAnswer(2, { kind: "cover_letter", text: "Letter draft", context: "Acme Engineer", options: [] }), "Revised letter");
  `);
  });

  it("preserves unused exact approval and scoped answers when manual control returns after restart", () => {
    scenario(
      `
    job(1);
    const question = parkGate(1, prompt, checkpoint);
    answerGate(question.id, "No", "bank");
    refill(1);
    const confirmation = parkGate(1, { kind: "confirm_submit", text: "Exact final submission summary" }, checkpoint);
    answerGate(confirmation.id, "approve", "application");
    refill(1);
    const manual = parkGate(1, { kind: "manual", text: "Inspect the browser before continuing" }, checkpoint);
    assert.deepEqual([...manualLeases()], []);
    assert.equal(resumeContext(1).approvedSummary, "Exact final submission summary");
  `,
      `
    const manual = getOpenGate(1);
    const before = resumeContext(1);
    assert.equal(returnManualControl(1, manual.id, "Draft inspected; ready to continue"), true);
    assert.equal(getGate(manual.id).state, "closed");
    assert.equal(getJob(1).status, "approved");
    assert.equal(getJob(1).pending, null);
    assert.equal(getJob(1).note, "Manual control returned: Draft inspected; ready to continue");
    assert.deepEqual(resumeContext(1), before);
    assert.equal(findStoredAnswer(1, prompt), "No");
    job(2);
    assert.equal(findStoredAnswer(2, prompt), null);
    assert.deepEqual(unfiledAnswers(10).map(k => k.answer), ["No"]);
    assert.equal(isSubmitting(1), false);
    assert.deepEqual([...manualLeases()], []);
    assert.equal(consumeSubmitApproval(1, "Exact final submission summary"), true);
    assert.equal(consumeSubmitApproval(1, "Exact final submission summary"), false);
    assert.equal(returnManualControl(1, manual.id, "Duplicate return"), false);
  `,
    );
  }, 15000);

  it("preserves pending confirmation change requests and application answers on manual return", () => {
    scenario(`
    job(1);
    const question = parkGate(1, prompt, checkpoint);
    answerGate(question.id, "No", "application");
    refill(1);
    const confirmation = parkGate(1, { kind: "confirm_submit", text: "Final review summary" }, checkpoint);
    answerGate(confirmation.id, "Remove the optional cover letter before submission", "application");
    refill(1);
    const manual = parkGate(1, { kind: "manual", text: "Complete interactive verification" }, checkpoint);
    const before = resumeContext(1);
    assert.equal(returnManualControl(1, manual.id, "   "), true);
    assert.equal(getJob(1).status, "approved");
    assert.equal(getJob(1).pending, null);
    assert.equal(getGate(confirmation.id).state, "answered");
    assert.deepEqual(resumeContext(1), before);
    assert.deepEqual(resumeContext(1).changeRequests, ["Remove the optional cover letter before submission"]);
    assert.equal(resumeContext(1).approvedSummary, null);
    assert.equal(findStoredAnswer(1, prompt), "No");
  `);
  });

  it("refuses stale, detached, wrong-job, and ambiguous manual returns without mutations or notifications", () => {
    scenario(`
    for (let id = 1; id <= 6; id++) job(id);
    const stale = parkGate(1, { kind: "manual", text: "Old browser handoff" }, checkpoint);
    const current = parkGate(1, { kind: "manual", text: "Current browser handoff" }, checkpoint);
    const wrongStatus = parkGate(2, { kind: "manual", text: "Browser handoff" }, checkpoint);
    setStatus(2, "approved");
    const detached = parkGate(3, { kind: "manual", text: "Browser handoff" }, checkpoint);
    updateJob(3, { pending: JSON.stringify({ version: 1, gateId: "another-gate", state: "open" }) });
    const marker = parkGate(4, { kind: "manual", text: "Browser handoff" }, checkpoint);
    authorizeSubmit(4);
    authorizeSubmit(5);
    const ambiguity = parkGate(5, { kind: "submission_ambiguous", text: "Inspect possible submission" }, checkpoint);
    const question = parkGate(6, prompt, checkpoint);
    assert.deepEqual([...manualLeases()], []);
    const notifications = [];
    const unsubscribe = onChange(change => notifications.push(change));
    for (const [id, gateId] of [[1, stale.id], [1, "missing-gate"], [2, wrongStatus.id], [3, detached.id], [4, marker.id], [5, ambiguity.id], [6, question.id], [6, current.id], [999, current.id]]) {
      const beforeJob = getJob(id), beforeGate = getGate(gateId);
      const beforeContext = beforeJob ? resumeContext(id) : null;
      const beforeMarker = isSubmitting(id);
      assert.equal(returnManualControl(id, gateId, "done"), false);
      assert.deepEqual(getJob(id), beforeJob);
      assert.deepEqual(getGate(gateId), beforeGate);
      assert.deepEqual(beforeJob ? resumeContext(id) : null, beforeContext);
      assert.equal(isSubmitting(id), beforeMarker);
    }
    assert.deepEqual(notifications, []);
    assert.equal(getOpenGate(1).id, current.id);
    assert.equal(returnManualControl(1, current.id, "done"), true);
    assert.deepEqual(notifications, [{ type: "job", jobId: 1 }]);
    const afterReturn = getJob(1);
    assert.equal(returnManualControl(1, current.id, "again"), false);
    assert.deepEqual(getJob(1), afterReturn);
    assert.deepEqual(notifications, [{ type: "job", jobId: 1 }]);
    assert.equal(getGate(marker.id).state, "open");
    assert.equal(getGate(ambiguity.id).state, "open");
    assert.equal(isSubmitting(4), true);
    assert.equal(isSubmitting(5), true);
    unsubscribe();
  `);
  });

  it("makes submit-marker ambiguity explicitly inspect-only", () => {
    scenario(`
    job(2); job(3);
    authorizeSubmit(2);
    assert.ok(moveJob(2, "filling", to.failed("Interrupted after authorization")));
    assert.ok(moveJob(3, "filling", to.submitted("Sent")));
    authorizeSubmit(3);
    const ambiguous = parkGate(2, { kind: "submission_ambiguous", text: "Submission may have occurred. Inspect the existing application before resolving." }, checkpoint);
    assert.equal(getJob(2).status, "needs_manual");
    assert.equal(isSubmitting(2), true);
    assert.deepEqual([...manualLeases()], []);
    assert.equal(getOpenGate(2).id, ambiguous.id);
    assert.equal(getOpenGate(3), null);
    assert.throws(() => answerGate(ambiguous.id, "approve", "application"), /manual/);
    assert.throws(() => parkGate(2, prompt, null), /Submission|ambiguity/);
    assert.equal(consumeSubmitApproval(2, ambiguous.text), false);
    assert.throws(() => resolveAmbiguous(2, "submitted"), /confirmed-not-submitted/);
    resolveAmbiguous(2, "not_submitted");
    assert.equal(isSubmitting(2), false);
    assert.equal(getJob(2).status, "approved");
    assert.equal(getGate(ambiguous.id).state, "closed");
    assert.deepEqual([...manualLeases()], []);
    assert.throws(() => resolveAmbiguous(2, "not_submitted"), /No current/);
    cancelJobGates(3);
    assert.equal(isSubmitting(3), true);
  `);
  });

  it("requires explicit reservations for interactive gates and refuses frozen-resume checkpoint changes atomically", () => {
    scenario(`
    job(1); job(2); job(3);
    assert.throws(() => parkGate(1, { kind: "manual", text: "Complete CAPTCHA" }, null), /checkpoint/);
    assert.equal(getJob(1).status, "filling");
    const manual = parkGate(1, { kind: "manual", text: "Complete CAPTCHA" }, checkpoint);
    assert.deepEqual([...manualLeases()], []);
    assert.deepEqual(reserveManualLease(1, manual.id), checkpoint);
    parkGate(2, prompt, { ...checkpoint, slot: 1 });
    assert.deepEqual([...manualLeases()], [[2, 1]]);
    assert.throws(() => answerGate(manual.id, "Finished", "application"), /manual/);
    assert.throws(() => recordCheckpoint(1, { ...checkpoint, resumeSha: "replacement-sha" }), /immutable/);
    assert.deepEqual(readCheckpoint(1), checkpoint);
    assert.throws(() => parkGate(3, prompt, { ...checkpoint, resumeSha: "replacement-sha" }), /immutable/);
    assert.equal(getOpenGate(3), null);
    assert.equal(getJob(3).status, "filling");
    assert.equal(readCheckpoint(3), null);
    releaseManualLease(1, manual.id);
    assert.equal(getOpenGate(1).id, manual.id);
    assert.equal(JSON.parse(getJob(1).pending).gateId, manual.id);
    assert.equal(manualLeaseGate(1), null);
    assert.deepEqual([...manualLeases()], []);
    reserveManualLease(1, manual.id);
    assert.deepEqual([...manualLeases()], [[2, 1]]);
    cancelJobGates(1);
    assert.deepEqual([...manualLeases()], []);
  `);
  });
  it("allows same-slot handoffs until explicitly reserved, then clears reservations on replacement or close", () => {
    scenario(`
    job(1); job(2);
    authorizeSubmit(1);
    const ambiguous = parkGate(1, { kind: "submission_ambiguous", text: "Inspect possible submission" }, checkpoint);
    const manual = parkGate(2, { kind: "manual", text: "Complete browser verification" }, checkpoint);
    assert.deepEqual([...manualLeases()], []);
    reserveManualLease(1, ambiguous.id);
    assert.deepEqual([...manualLeases()], [[2, 1]]);
    assert.throws(() => reserveManualLease(2, manual.id));
    releaseManualLease(1, ambiguous.id);
    assert.equal(getOpenGate(1).id, ambiguous.id);
    assert.equal(isSubmitting(1), true);
    assert.deepEqual([...manualLeases()], []);
    reserveManualLease(2, manual.id);
    assert.deepEqual([...manualLeases()], [[2, 2]]);
    const replacement = parkGate(2, { kind: "manual", text: "Replacement browser verification" }, checkpoint);
    assert.equal(getGate(manual.id).state, "closed");
    assert.equal(getOpenGate(2).id, replacement.id);
    assert.deepEqual([...manualLeases()], []);
    reserveManualLease(1, ambiguous.id);
    assert.deepEqual([...manualLeases()], [[2, 1]]);
    resolveAmbiguous(1, "not_submitted");
    assert.equal(getGate(ambiguous.id).state, "closed");
    assert.equal(isSubmitting(1), false);
    assert.deepEqual([...manualLeases()], []);
  `);
  });

  it("settles an unclear submission as sent when the employer's receipt arrives, and only that kind of hand-off", () => {
    scenario(`
    const { confirmSubmittedByMail, unconfirmedSubmissions } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    job(1, "Shield AI", "EE Intern"); job(2); job(3);
    parkGate(1, { kind: "submission_ambiguous", text: "Captcha; inspect before resolving" }, checkpoint);
    authorizeSubmit(1);
    parkGate(2, { kind: "manual", text: "Sign in by hand" }, checkpoint);
    assert.deepEqual(unconfirmedSubmissions().map(j => j.id), [1]);
    const receipt = (messageId, jobTitle = "EE Intern") => ({ messageId, requisitionId: "", jobTitle });
    assert.throws(() => confirmSubmittedByMail(2, receipt("m2"), "receipt"), /no unclear submission/);
    assert.throws(() => confirmSubmittedByMail(3, receipt("m3"), "receipt"), /being worked on/);
    assert.throws(() => confirmSubmittedByMail(1, receipt(" "), "receipt"), /message_id/);
    confirmSubmittedByMail(1, receipt("m1"), "Lever receipt from Shield AI");
    const done = getJob(1);
    assert.equal(done.status, "submitted");
    assert.match(done.note, /Lever receipt from Shield AI \\[confirmation email msg=m1\\]/);
    assert.equal(getOpenGate(1), null);
    assert.equal(isSubmitting(1), false);
    assert.deepEqual(unconfirmedSubmissions(), []);
    assert.throws(() => confirmSubmittedByMail(1, receipt("m1"), "again"), /already settled/);
  `);
  });

  it("never settles an unclear submission with a receipt for another posting at the same company", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    job(1, "Acme, Inc.", "Software Engineer Intern");
    job(2, "Acme, Inc.", "Data Science Intern");
    recordCheckpoint(1, { ...checkpoint, requisitionId: "REQ-100" });
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    authorizeSubmit(1);
    setStatus(1, "needs_manual");
    assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-2", requisitionId: "REQ-200", jobTitle: "Data Science Intern" }, "Acme receipt"), /another posting/);
    assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-2", requisitionId: "REQ-100", jobTitle: "Data Science Intern" }, "Acme receipt"), /another posting/);
    assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-2", requisitionId: "", jobTitle: "Software Engineer Intern" }, "Acme receipt"), /requisition/);
    assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-1", requisitionId: "REQ-100", jobTitle: "" }, "Acme receipt"), /job_title/);
    assert.equal(getOpenGate(1).kind, "submission_ambiguous", "still waiting for a person to confirm");
    assert.equal(isSubmitting(1), true);
    assert.notEqual(getJob(1).status, "submitted");

    confirmSubmittedByMail(1, { messageId: "msg-1", requisitionId: "req-100", jobTitle: "Software Engineer Intern (Remote)" }, "Acme receipt");
    assert.equal(getJob(1).status, "submitted");
  `);
  });

  it("never settles an unclear submission by title alone while the company has another posting with the same title", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    // No requisition id was captured for either application: only the title could tell them apart.
    job(1, "Acme, Inc.", "Software Engineer Intern");
    job(2, "Acme Inc", "Software Engineer Intern (Remote)");
    job(3, "Acme, Inc.", "Data Science Intern");
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    authorizeSubmit(1);
    setStatus(1, "needs_manual");
    const receipt = { messageId: "msg-2", requisitionId: "REQ-200", jobTitle: "Software Engineer Intern" };
    assert.throws(() => confirmSubmittedByMail(1, receipt, "Acme receipt"), /more than one posting/);
    assert.equal(getOpenGate(1).kind, "submission_ambiguous", "still waiting for a person to confirm");
    assert.equal(isSubmitting(1), true);
    assert.equal(getJob(1).status, "needs_manual");

    // With the requisition id on record the same receipt names this posting exactly.
    recordCheckpoint(1, { ...checkpoint, requisitionId: "REQ-100" });
    assert.throws(() => confirmSubmittedByMail(1, receipt, "Acme receipt"), /another posting/);
    confirmSubmittedByMail(1, { ...receipt, messageId: "msg-1", requisitionId: "REQ-100" }, "Acme receipt");
    assert.equal(getJob(1).status, "submitted");
  `);
  });

  it("never settles an unclear submission with a receipt that leaves out the year while the company has the role for another year", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    job(1, "Acme, Inc.", "Software Engineer Intern Summer 2027");
    job(2, "Acme, Inc.", "Software Engineer Intern Summer 2028");
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    authorizeSubmit(1);
    setStatus(1, "needs_manual");
    // The 2028 posting's receipt, titled without the year.
    const receipt = { messageId: "msg-2", requisitionId: "", jobTitle: "Software Engineer Intern" };
    assert.throws(() => confirmSubmittedByMail(1, receipt, "Acme receipt"), /more than one posting/);
    assert.equal(getOpenGate(1).kind, "submission_ambiguous", "still waiting for a person to confirm");
    assert.equal(getJob(1).status, "needs_manual");

    confirmSubmittedByMail(1, { ...receipt, messageId: "msg-1", jobTitle: "Software Engineer Intern - Summer 2027" }, "Acme receipt");
    assert.equal(getJob(1).status, "submitted");
  `);
  });

  it("never settles an unclear submission by title alone when another listing of the role was folded into it", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    job(1, "Acme, Inc.", "Software Engineer Intern");
    // A same-titled posting for another requisition, folded into job 1 as another listing of it.
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://boards.example/acme/jobs/200', 1, 'greenhouse', 'Austin, TX')");
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    authorizeSubmit(1);
    setStatus(1, "needs_manual");
    const receipt = { messageId: "msg-2", requisitionId: "REQ-200", jobTitle: "Software Engineer Intern" };
    assert.throws(() => confirmSubmittedByMail(1, receipt, "Acme receipt"), /no recorded requisition id/);
    assert.equal(getOpenGate(1).kind, "submission_ambiguous", "still waiting for a person to confirm");
    assert.equal(getJob(1).status, "needs_manual");

    // With the requisition id on record only the receipt naming it settles the application.
    recordCheckpoint(1, { ...checkpoint, requisitionId: "REQ-100" });
    assert.throws(() => confirmSubmittedByMail(1, receipt, "Acme receipt"), /another posting/);
    confirmSubmittedByMail(1, { ...receipt, messageId: "msg-1", requisitionId: "REQ-100" }, "Acme receipt");
    assert.equal(getJob(1).status, "submitted");
  `);
  });

  it("settles an unclear submission of a folded job by a receipt naming the requisition of the listing it applies through", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    const ambiguous = id => { parkGate(id, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint); authorizeSubmit(id); setStatus(id, "needs_manual"); };
    // The employer's own form, with the aggregator's link to it folded in; no requisition id recorded.
    job(1, "Acme, Inc.", "Software Engineer Intern");
    db.run("UPDATE jobs SET url = 'https://boards.example/acme/jobs/100', source = 'greenhouse' WHERE id = 1");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://www.linkedin.com/jobs/view/555', 1, 'linkedin', 'Austin, TX')");
    ambiguous(1);
    const receipt = { messageId: "msg-1", requisitionId: "REQ-100", jobTitle: "Software Engineer Intern" };
    assert.throws(() => confirmSubmittedByMail(1, { ...receipt, requisitionId: "REQ-200" }, "Acme receipt"), /no recorded requisition id/);
    confirmSubmittedByMail(1, receipt, "Acme receipt");
    assert.equal(getJob(1).status, "submitted");

    // Applied through the aggregator, which links on to the one employer form folded in.
    job(2, "Beta Corp", "Hardware Intern");
    db.run("UPDATE jobs SET url = 'https://www.linkedin.com/jobs/view/777', source = 'linkedin' WHERE id = 2");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://beta.wd5.myworkdayjobs.com/en-US/careers/job/Austin/Hardware-Intern_R12345', 2, 'workday', 'Austin, TX')");
    ambiguous(2);
    confirmSubmittedByMail(2, { messageId: "msg-2", requisitionId: "R12345", jobTitle: "Hardware Intern" }, "Beta receipt");
    assert.equal(getJob(2).status, "submitted");

    // Two employer forms folded into an aggregator's listing: either could be the one applied to.
    job(3, "Gamma LLC", "Firmware Intern");
    db.run("UPDATE jobs SET url = 'https://www.linkedin.com/jobs/view/888', source = 'linkedin' WHERE id = 3");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://boards.example/gamma/jobs/300', 3, 'greenhouse', 'Austin, TX'), ('https://boards.example/gamma/jobs/301', 3, 'greenhouse', 'Denver, CO')");
    ambiguous(3);
    assert.throws(() => confirmSubmittedByMail(3, { messageId: "msg-3", requisitionId: "300", jobTitle: "Firmware Intern" }, "Gamma receipt"), /no recorded requisition id/);
    assert.equal(getJob(3).status, "needs_manual");
  `);
  });

  it("settles an unclear submission of a folded job by a receipt naming the job's year, never by one without it", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    job(1, "Acme, Inc.", "Software Engineer Intern Summer 2027");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://www.linkedin.com/jobs/view/555', 1, 'linkedin', 'Austin, TX')");
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    authorizeSubmit(1);
    setStatus(1, "needs_manual");
    const receipt = { messageId: "msg-1", requisitionId: "", jobTitle: "Software Engineer Intern" };
    assert.throws(() => confirmSubmittedByMail(1, receipt, "Acme receipt"), /no recorded requisition id/);
    assert.throws(() => confirmSubmittedByMail(1, { ...receipt, jobTitle: "Software Engineer Intern - Summer 2028" }, "Acme receipt"), /another posting/);
    // A requisition id the job's own link does not name is checked, whatever the year says.
    assert.throws(
      () => confirmSubmittedByMail(1, { ...receipt, requisitionId: "JR-4410", jobTitle: "Software Engineer Intern - Summer 2027" }, "Acme receipt"),
      /no recorded requisition id/,
    );
    assert.equal(getJob(1).status, "needs_manual");
    confirmSubmittedByMail(1, { ...receipt, jobTitle: "Software Engineer Intern - Summer 2027" }, "Acme receipt");
    assert.equal(getJob(1).status, "submitted");
  `);
  });

  it("never settles an unclear submission of a folded job by the year when another same-year requisition of the role was folded into it", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    // Two employer requisitions of the same role and year, the second folded into the first.
    job(1, "Acme, Inc.", "Software Engineer Intern Summer 2027");
    db.run("UPDATE jobs SET url = 'https://boards.example/acme/jobs/100', source = 'greenhouse' WHERE id = 1");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://boards.example/acme/jobs/200', 1, 'greenhouse', 'Austin, TX')");
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    authorizeSubmit(1);
    setStatus(1, "needs_manual");
    const title = "Software Engineer Intern - Summer 2027";
    // The other requisition's receipt, with its own id.
    assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-2", requisitionId: "REQ-200", jobTitle: title }, "Acme receipt"), /no recorded requisition id/);
    // No id at all: the year cannot tell the two requisitions apart.
    assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-2", requisitionId: "", jobTitle: title }, "Acme receipt"), /no recorded requisition id/);
    assert.equal(getJob(1).status, "needs_manual");
    confirmSubmittedByMail(1, { messageId: "msg-1", requisitionId: "REQ-100", jobTitle: title }, "Acme receipt");
    assert.equal(getJob(1).status, "submitted");
  `);
  });

  it("never takes an aggregator's number or other digits in a link for the employer's requisition id", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    const ambiguous = id => { parkGate(id, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint); authorizeSubmit(id); setStatus(id, "needs_manual"); };
    // Applied through an aggregator whose own posting number is 555; the one employer form folded in is 100.
    job(1, "Acme, Inc.", "Software Engineer Intern");
    db.run("UPDATE jobs SET url = 'https://www.linkedin.com/jobs/view/555', source = 'linkedin' WHERE id = 1");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://boards.example/acme/jobs/100', 1, 'greenhouse', 'Austin, TX')");
    ambiguous(1);
    assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-2", requisitionId: "REQ-555", jobTitle: "Software Engineer Intern" }, "Acme receipt"), /no recorded requisition id/);
    assert.equal(getJob(1).status, "needs_manual");

    // An employer link with a year in its path and a tracking number in its query.
    job(2, "Beta Corp", "Hardware Intern");
    db.run("UPDATE jobs SET url = 'https://careers.beta.example/2027/jobs/4410?ref=8812', source = 'greenhouse' WHERE id = 2");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://www.linkedin.com/jobs/view/777', 2, 'linkedin', 'Austin, TX')");
    ambiguous(2);
    for (const requisitionId of ["REQ-8812", "REQ-2027", "R-777"])
      assert.throws(() => confirmSubmittedByMail(2, { messageId: "msg-2", requisitionId, jobTitle: "Hardware Intern" }, "Beta receipt"), /no recorded requisition id/);
    assert.equal(getJob(2).status, "needs_manual");
    confirmSubmittedByMail(2, { messageId: "msg-3", requisitionId: "JR-4410", jobTitle: "Hardware Intern" }, "Beta receipt");
    assert.equal(getJob(2).status, "submitted");

    // An id named by an explicit id parameter counts.
    job(3, "Gamma LLC", "Firmware Intern");
    db.run("UPDATE jobs SET url = 'https://gamma.example/careers/apply?gh_jid=5150&ref=9', source = 'greenhouse' WHERE id = 3");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://www.linkedin.com/jobs/view/999', 3, 'linkedin', 'Austin, TX')");
    ambiguous(3);
    confirmSubmittedByMail(3, { messageId: "msg-4", requisitionId: "5150", jobTitle: "Firmware Intern" }, "Gamma receipt");
    assert.equal(getJob(3).status, "submitted");
  `);
  });

  it("never takes an aggregator's number for the employer's requisition id when the link was added by hand", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    const ambiguous = id => { parkGate(id, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint); authorizeSubmit(id); setStatus(id, "needs_manual"); };
    // A LinkedIn link added by hand: its source is not an aggregator's, but its numbers are still LinkedIn's.
    job(1, "Acme, Inc.", "Software Engineer Intern");
    db.run("UPDATE jobs SET url = 'https://www.linkedin.com/jobs/view/555', source = 'manual' WHERE id = 1");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://boards.example/acme/jobs/100', 1, 'greenhouse', 'Austin, TX')");
    ambiguous(1);
    assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-2", requisitionId: "REQ-555", jobTitle: "Software Engineer Intern" }, "Acme receipt"), /no recorded requisition id/);
    assert.equal(getJob(1).status, "needs_manual");

    // An aggregator's listing with a hand-added Indeed link folded in as its only other form.
    job(2, "Beta Corp", "Hardware Intern");
    db.run("UPDATE jobs SET url = 'https://remotive.com/remote-jobs/software-dev/hardware-intern-777', source = 'remotive' WHERE id = 2");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://uk.indeed.com/jobs/viewjob/4410', 2, 'manual', 'Austin, TX')");
    ambiguous(2);
    assert.throws(() => confirmSubmittedByMail(2, { messageId: "msg-2", requisitionId: "JR-4410", jobTitle: "Hardware Intern" }, "Beta receipt"), /no recorded requisition id/);
    assert.equal(getJob(2).status, "needs_manual");

    // A LinkedIn link whose host ends in a dot, or is in capitals, is still LinkedIn's.
    job(3, "Gamma LLC", "Firmware Intern");
    db.run("UPDATE jobs SET url = 'https://www.LinkedIn.com./jobs/view/123456', source = 'manual' WHERE id = 3");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://boards.example/gamma/jobs/100', 3, 'greenhouse', 'Austin, TX')");
    ambiguous(3);
    assert.throws(() => confirmSubmittedByMail(3, { messageId: "msg-3", requisitionId: "R123456", jobTitle: "Firmware Intern" }, "Gamma receipt"), /no recorded requisition id/);
    assert.equal(getJob(3).status, "needs_manual");
  `);
  });

  it("never takes a bare number earlier in a link's path, such as a year or a company number, for the employer's requisition id", () => {
    scenario(`
    const { confirmSubmittedByMail } = await import(${JSON.stringify(join(import.meta.dir, "../src/questions.ts"))});
    job(1, "Beta Corp", "Hardware Intern");
    db.run("UPDATE jobs SET url = 'https://careers.beta.example/2027/org/31/jobs/Hardware-Intern_4410', source = 'greenhouse' WHERE id = 1");
    db.run("INSERT INTO job_sources (url, job_id, source, location) VALUES ('https://www.linkedin.com/jobs/view/777', 1, 'linkedin', 'Austin, TX')");
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    authorizeSubmit(1);
    setStatus(1, "needs_manual");
    for (const requisitionId of ["2027", "31"])
      assert.throws(() => confirmSubmittedByMail(1, { messageId: "msg-2", requisitionId, jobTitle: "Hardware Intern" }, "Beta receipt"), /no recorded requisition id/);
    assert.equal(getJob(1).status, "needs_manual");
    confirmSubmittedByMail(1, { messageId: "msg-3", requisitionId: "4410", jobTitle: "Hardware Intern" }, "Beta receipt");
    assert.equal(getJob(1).status, "submitted");
  `);
  });

  it("never requeues or settles an unclear submission on evidence matched by title alone when the company has a same-titled posting", () => {
    scenario(`
    job(1, "Acme, Inc.", "Software Engineer Intern");
    job(2, "Acme, Inc.", "Software Engineer Intern");
    authorizeSubmit(1); markAmbiguous(1); queueVerification(1); beginAttempt(1);
    const draft = { notes: "Portal shows a draft for the Software Engineer Intern", requisitionId: "REQ-200", jobTitle: "Software Engineer Intern", checkpoint, source: "portal", status: "draft" };
    assert.throws(() => resolveAmbiguityWithEvidence(1, "not_submitted", draft), /more than one posting/);
    assert.throws(
      () => resolveAmbiguityWithEvidence(1, "submitted", { ...draft, source: "confirmation_email", status: "submitted", messageId: "msg-2" }),
      /more than one posting/,
    );
    assert.equal(getJob(1).status, "filling");
    assert.equal(isSubmitting(1), true, "still waiting for a person to confirm");
    assert.equal(isVerifying(1), true);

    // A different term is a different opening, so the title still settles it.
    db.query("UPDATE jobs SET title = 'Software Engineer Intern Summer 2028' WHERE id = 2").run();
    db.query("UPDATE jobs SET title = 'Software Engineer Intern Summer 2027' WHERE id = 1").run();
    resolveAmbiguityWithEvidence(1, "not_submitted", { ...draft, jobTitle: "Software Engineer Intern, Summer 2027" });
    assert.equal(isSubmitting(1), false);
  `);
  });

  it("lets the mailbox tracker settle an unclear submission only with a receipt naming this posting", () => {
    scenario(`
    const { trackMailbox } = await import(${JSON.stringify(join(import.meta.dir, "../src/track.ts"))});
    kvSet("gmail.refresh", "token");
    job(1, "Acme, Inc.", "Software Engineer Intern");
    job(2, "Acme, Inc.", "Data Science Intern");
    recordCheckpoint(1, { ...checkpoint, requisitionId: "REQ-100" });
    parkGate(1, { kind: "submission_ambiguous", text: "No confirmation shown" }, checkpoint);
    authorizeSubmit(1);
    setStatus(1, "needs_manual");
    const replies = [];
    let shown = "";
    await trackMailbox(opts => {
      shown = opts.prompt;
      const confirm = args => replies.push(opts.tools.confirm_received.handler({ job_id: 1, note: "Acme receipt", ...args }));
      // The receipt for the other Acme posting, with its own non-empty message id.
      confirm({ message_id: "msg-2", job_title: "Data Science Intern", requisition_id: "REQ-200" });
      confirm({ message_id: "msg-2", job_title: "Software Engineer Intern" });
      confirm({ message_id: "msg-1", job_title: "Software Engineer Intern", requisition_id: "REQ-100" });
      return { done: Promise.resolve({ status: "completed", lastText: "" }), abort: () => undefined };
    });
    assert.ok(shown.includes("1 | Acme, Inc. | Software Engineer Intern | REQ-100"), "the tracker is shown the requisition id to match");
    assert.match(replies[0], /^ERROR: .*another posting/);
    assert.match(replies[1], /^ERROR: .*requisition/);
    assert.equal(replies[2], "Recorded as submitted.");
    assert.equal(getJob(1).status, "submitted");
    assert.match(getJob(1).note, /msg=msg-1/);
  `);
  });

  it("keeps the requisition id recorded before the final click when a later hand-off parks the application", () => {
    scenario(`
    job(1);
    recordCheckpoint(1, { ...checkpoint, requisitionId: "REQ-100" });
    authorizeSubmit(1);
    // need_manual after the final authorization parks with a fresh checkpoint that carries no id.
    parkGate(1, { kind: "submission_ambiguous", text: "Final submission was authorized; inspect" }, { ...checkpoint, step: "after submit" });
    assert.equal(readCheckpoint(1).step, "after submit");
    assert.equal(readCheckpoint(1).requisitionId, "REQ-100");
    job(2);
    recordCheckpoint(2, { ...checkpoint, requisitionId: "REQ-200" });
    parkGate(2, { kind: "manual", text: "Sign in by hand" }, { ...checkpoint, step: "login" });
    assert.equal(readCheckpoint(2).requisitionId, "REQ-200");
  `);
  });

  // A checkpoint saved before the tenant was kept names it only in its URL's company=; a later page that
  // drops the parameter must not lose it.
  it("keeps the tenant named only in an older checkpoint's URL when a later checkpoint drops it", () => {
    scenario(`
    job(1);
    db.query("UPDATE jobs SET fill_checkpoint = ? WHERE id = 1").run(JSON.stringify({ ...checkpoint, url: "https://career55.sapsf.eu/careers?company=wipro" }));
    recordCheckpoint(1, { ...checkpoint, url: "https://career55.sapsf.eu/careers/login", step: "sign in" });
    assert.equal(readCheckpoint(1).tenant, "career55.sapsf.eu?company=wipro");
    recordCheckpoint(1, { ...checkpoint, url: "https://career55.sapsf.eu/careers/profile", step: "profile" });
    assert.equal(readCheckpoint(1).tenant, "career55.sapsf.eu?company=wipro");
  `);
  });

  it("reopens the database with queued answers, explicit reservations, and frozen checkpoints intact", () => {
    scenario(
      `
    job(1); job(2); job(3); job(4); job(5); job(6);
    const answered = parkGate(1, prompt, checkpoint);
    answerGate(answered.id, "No", "bank");
    parkGate(2, { ...prompt, context: "Separate consent" }, { ...checkpoint, slot: 4 });
    const final = parkGate(3, { kind: "confirm_submit", text: "Final exact summary" }, checkpoint);
    answerGate(final.id, "approve", "application");
    updateJob(1, { pending: null });
    parkGate(4, { kind: "manual", text: "Inspect the existing draft" }, checkpoint);
    authorizeSubmit(5);
    parkGate(5, { kind: "submission_ambiguous", text: "Inspect possible submission" }, checkpoint);
    assert.deepEqual([...manualLeases()], []);
    const reserved = parkGate(6, { kind: "manual", text: "Complete browser verification" }, checkpoint);
    reserveManualLease(6, reserved.id);
    assert.deepEqual([...manualLeases()], [[2, 6]]);
  `,
      `
    assert.equal(getJob(1).status, "approved");
    assert.equal(findStoredAnswer(1, prompt), "No");
    assert.deepEqual(readCheckpoint(1), checkpoint);
    assert.equal(resumeContext(1).answers[0].answer, "No");
    assert.equal(getOpenGate(2).context, "Separate consent");
    assert.equal(getJob(2).status, "needs_input");
    assert.equal(readCheckpoint(2).slot, 4);
    const group = listQuestionGroups().find(g => g.jobs.some(j => j.id === 2));
    assert.equal(group.key, getOpenGate(2).groupKey);
    job(7);
    assert.equal(findStoredAnswer(7, prompt), null);
    assert.deepEqual(unfiledAnswers(10).map(k => k.answer), ["No"]);
    assert.equal(resumeContext(3).approvedSummary, "Final exact summary");
    assert.equal(consumeSubmitApproval(3, "Final exact summary"), true);
    assert.equal(consumeSubmitApproval(3, "Final exact summary"), false);
    assert.equal(getJob(3).resume_sha, "frozen-sha");
    assert.equal(getOpenGate(4).kind, "manual");
    assert.equal(getOpenGate(5).kind, "submission_ambiguous");
    assert.equal(isSubmitting(5), true);
    assert.deepEqual([...manualLeases()], [[2, 6]]);
    assert.equal(manualLeaseGate(6), getOpenGate(6).id);
  `,
    );
  }, 15000);

  it("queues manual and ambiguous recovery safely while enforcing guards and preserving evidence", () => {
    scenario(`
    job(1); job(2); job(3);
    recordCheckpoint(1, checkpoint);
    recordCheckpoint(2, checkpoint);

    assert.throws(() => queueRecovery(999, "nonexistent"));
    const qGate = parkGate(3, prompt, checkpoint);
    assert.throws(() => queueRecovery(3, qGate.id));
    cancelJobGates(3);

    const mGate = parkGate(1, { kind: "manual", text: "Cloudflare CAPTCHA blocked navigation", context: "Site maintenance outage" }, checkpoint);
    assert.deepEqual([...manualLeases()], []);
    assert.throws(() => queueRecovery(1, "stale-gate-id"));

    const mRec = queueRecovery(1, mGate.id);
    assert.equal(mRec.mode, "fill");
    assert.equal(mRec.slot, checkpoint.slot);
    assert.equal(getOpenGate(1), null);
    assert.equal(getGate(mGate.id).state, "closed");
    assert.equal(getJob(1).status, "approved");
    assert.equal(getJob(1).note, "Cloudflare CAPTCHA blocked navigation");
    assert.equal(isRecovering(1), true);
    assert.deepEqual([...manualLeases()], []);

    authorizeSubmit(2);
    const aGate = parkGate(2, { kind: "submission_ambiguous", text: "Final submission timed out", context: "Network dropped during submit" }, checkpoint);
    assert.deepEqual([...manualLeases()], []);
    const aRec = queueRecovery(2, aGate.id);
    assert.equal(aRec.mode, "verify");
    assert.equal(aRec.slot, checkpoint.slot);
    assert.equal(getOpenGate(2), null);
    assert.equal(getGate(aGate.id).state, "closed");
    assert.equal(getJob(2).status, "needs_manual");
    assert.equal(isSubmitting(2), true);
    assert.equal(isVerifying(2), true);
    assert.equal(isRecovering(2), true);
    assert.deepEqual([...manualLeases()], []);
  `);
  });

  it("enforces typed evidence validation and resolves submission ambiguity safely", () => {
    scenario(`
    job(1);
    recordCheckpoint(1, checkpoint);
    authorizeSubmit(1); markAmbiguous(1); queueVerification(1); beginAttempt(1);

    const badEvidence = { notes: "", requisitionId: "", source: "portal", status: "submitted", checkpoint };
    assert.throws(() => resolveAmbiguityWithEvidence(1, "submitted", badEvidence));
    assert.throws(() => resolveAmbiguityWithEvidence(1, "submitted", { ...badEvidence, notes: "Valid notes" }));

    assert.throws(() => resolveAmbiguityWithEvidence(1, "submitted", {
      notes: "Valid notes", requisitionId: "REQ-100", source: "portal", status: "not_submitted", checkpoint
    }));

    assert.throws(() => resolveAmbiguityWithEvidence(1, "not_submitted", {
      notes: "Valid notes", requisitionId: "REQ-100", source: "portal", status: "submitted", checkpoint
    }));

    resolveAmbiguityWithEvidence(1, "not_submitted", {
      notes: "Draft application active on portal",
      requisitionId: "REQ-100",
      jobTitle: "Engineer",
      source: "portal",
      status: "draft",
      checkpoint,
    });

    assert.equal(getJob(1).status, "approved");
    assert.match(getJob(1).note, /Draft application active on portal/);
    assert.match(getJob(1).note, /req=REQ-100/);
    assert.equal(isSubmitting(1), false);
    assert.equal(isVerifying(1), false);
    assert.equal(isRecovering(1), true);

    job(2, "Acme, Inc.", "Test Engineer");
    recordCheckpoint(2, checkpoint);
    authorizeSubmit(2); markAmbiguous(2); queueVerification(2); beginAttempt(2);

    resolveAmbiguityWithEvidence(2, "submitted", {
      notes: "Confirmed submission on portal",
      requisitionId: "REQ-200",
      jobTitle: "Test Engineer",
      source: "portal",
      status: "submitted",
      checkpoint,
    });

    assert.equal(getJob(2).status, "submitted");
    assert.notEqual(getJob(2).submitted_at, null);
    assert.match(getJob(2).note, /Confirmed submission on portal/);
    assert.match(getJob(2).note, /req=REQ-200/);
    assert.equal(isSubmitting(2), false);
    assert.equal(isVerifying(2), false);
    assert.equal(isRecovering(2), false);

    job(3);
    recordCheckpoint(3, checkpoint);
    authorizeSubmit(3); markAmbiguous(3); queueVerification(3); beginAttempt(3);

    assert.throws(() => resolveAmbiguityWithEvidence(3, "closed", {
      notes: "Posting filled", requisitionId: "REQ-300", source: "portal", status: "not_submitted", checkpoint
    }));

    resolveAmbiguityWithEvidence(3, "closed", {
      notes: "Posting says job has been filled and no account or receipt exists",
      requisitionId: "REQ-300",
      source: "portal",
      status: "closed",
      checkpoint,
    });

    assert.equal(getJob(3).status, "skipped");
    assert.match(getJob(3).note, /posting closed:/);
    assert.match(getJob(3).note, /req=REQ-300/);
    assert.equal(isSubmitting(3), false);
    assert.equal(isVerifying(3), false);
  `);
  });

  it("checks the recorded requisition before closing an ambiguous submission without a title", () => {
    scenario(`
    job(1);
    recordCheckpoint(1, { ...checkpoint, requisitionId: "R-101" });
    authorizeSubmit(1); markAmbiguous(1); queueVerification(1); beginAttempt(1);
    const evidence = { notes: "Posting is closed", requisitionId: "R-102", source: "portal", status: "closed", checkpoint };
    assert.throws(() => resolveAmbiguityWithEvidence(1, "closed", evidence), /another posting/);
    assert.equal(getJob(1).status, "filling");
    resolveAmbiguityWithEvidence(1, "closed", { ...evidence, requisitionId: "r-101" });
    assert.equal(getJob(1).status, "skipped");
    `);
  });

  it("never settles an unclear submission with evidence from another posting at the same company", () => {
    scenario(`
    job(1, "Acme, Inc.", "Software Engineer Intern");
    job(2, "Acme, Inc.", "Data Science Intern");
    recordCheckpoint(1, { ...checkpoint, requisitionId: "REQ-100" });
    recordCheckpoint(2, { ...checkpoint, requisitionId: "REQ-200" });
    assert.equal(readCheckpoint(1).requisitionId, "REQ-100", "the requisition id is kept with the application");
    authorizeSubmit(1); markAmbiguous(1); queueVerification(1); beginAttempt(1);

    const other = { notes: "Portal shows a draft for the Data Science Intern", requisitionId: "REQ-200", jobTitle: "Data Science Intern", checkpoint };
    assert.throws(() => resolveAmbiguityWithEvidence(1, "not_submitted", { ...other, source: "portal", status: "draft" }), /another posting/);
    assert.throws(
      () => resolveAmbiguityWithEvidence(1, "submitted", { ...other, source: "confirmation_email", status: "submitted", messageId: "msg-2" }),
      /another posting/,
    );
    // The right requisition id, but the email is about the other role.
    assert.throws(
      () => resolveAmbiguityWithEvidence(1, "submitted", { ...other, requisitionId: "REQ-100", source: "confirmation_email", status: "submitted", messageId: "msg-2" }),
      /another posting/,
    );
    // A receipt that names no role at all is not enough either.
    assert.throws(
      () => resolveAmbiguityWithEvidence(1, "submitted", { ...other, requisitionId: "REQ-100", jobTitle: "", source: "confirmation_email", status: "submitted", messageId: "msg-1" }),
    );
    assert.equal(getJob(1).status, "filling");
    assert.equal(isSubmitting(1), true, "still waiting for a person to confirm");
    assert.equal(isVerifying(1), true);

    resolveAmbiguityWithEvidence(1, "submitted", {
      notes: "Receipt for the Software Engineer Intern role",
      requisitionId: "req-100",
      jobTitle: "Software Engineer Intern (Remote)",
      source: "confirmation_email",
      status: "submitted",
      messageId: "msg-1",
      checkpoint,
    });
    assert.equal(getJob(1).status, "submitted");
    assert.equal(getJob(2).status, "filling");
  `);
  });

  it("includes bounded handoff history in resumeContext preserving root failure and newest context", () => {
    scenario(`
    job(1);
    recordCheckpoint(1, checkpoint);

    parkGate(1, prompt, checkpoint);
    cancelJobGates(1);
    assert.deepEqual(resumeContext(1).handoffHistory, []);

    const g1 = parkGate(1, { kind: "manual", text: "Workday outage HTTP 302 before account", context: "No account created" }, checkpoint);
    cancelJobGates(1);

    const g2 = parkGate(1, { kind: "manual", text: "Intermediate attempt 2", context: "Do not create account" }, checkpoint);
    cancelJobGates(1);

    const g3 = parkGate(1, { kind: "manual", text: "Intermediate attempt 3", context: "Wait for human" }, checkpoint);
    cancelJobGates(1);

    const g4 = parkGate(1, { kind: "manual", text: "Intermediate attempt 4", context: "Session expired" }, checkpoint);
    cancelJobGates(1);

    const g5 = parkGate(1, { kind: "manual", text: "Intermediate attempt 5", context: "Retry login" }, checkpoint);
    cancelJobGates(1);

    const g6 = parkGate(1, { kind: "submission_ambiguous", text: "Final submission timed out", context: "Inspect exact application" }, checkpoint);
    cancelJobGates(1);
    resetFillPhase(1);

    const g7 = parkGate(1, { kind: "manual", text: "Latest status check failed", context: "Check candidate home" }, checkpoint);

    const ctx = resumeContext(1);
    assert.equal(ctx.handoffHistory.length, 6, "strictly bounded to 6 records");
    assert.equal(ctx.handoffHistory[0].text, "Workday outage HTTP 302 before account");
    assert.equal(ctx.handoffHistory[0].context, "No account created");
    assert.equal(ctx.handoffHistory[0].kind, "manual");
    assert.equal(ctx.handoffHistory[1].text, "Intermediate attempt 2");
    assert.equal(ctx.handoffHistory[2].text, "Intermediate attempt 4");
    assert.equal(ctx.handoffHistory[3].text, "Intermediate attempt 5");
    assert.equal(ctx.handoffHistory[4].text, "Final submission timed out");
    assert.equal(ctx.handoffHistory[4].kind, "submission_ambiguous");
    assert.equal(ctx.handoffHistory[5].text, "Latest status check failed");
  `);
  });

  it("ignores an open gate whose job has left the gate's parked status", () => {
    scenario(`
    job(1); job(2); job(3); job(4);
    parkGate(1, prompt, checkpoint);
    const kept = parkGate(2, prompt, checkpoint);
    parkGate(3, { kind: "confirm_submit", text: "Final summary" }, checkpoint);
    parkGate(4, { kind: "manual", text: "Inspect the browser" }, checkpoint);
    assert.deepEqual([...openGateKinds()].sort(), [[1, "question"], [2, "question"], [3, "confirm_submit"], [4, "manual"]]);
    setStatus(1, "approved");
    setStatus(3, "needs_input");
    setStatus(4, "held");
    assert.deepEqual([...openGateKinds()], [[2, "question"]]);
    assert.deepEqual(listQuestionGroups().map(g => g.jobs.map(j => j.id)), [[2]]);
    assert.equal(getOpenGate(1), null);
    assert.equal(getGate(kept.id).state, "open");
    setStatus(2, "needs_manual");
    assert.deepEqual([...openGateKinds()], []);
    assert.deepEqual(listQuestionGroups(), []);
  `);
  });

  it("marks the answered gate and moves the job to approved", () => {
    scenario(`
    job(1);
    const gate = parkGate(1, prompt, checkpoint);
    assert.equal(getJob(1).status, "needs_input");
    answerGate(gate.id, "No", "application");
    const saved = getGate(gate.id);
    assert.equal(saved.state, "answered");
    assert.equal(saved.answer, "No");
    assert.equal(saved.scope, "application");
    assert.notEqual(saved.answeredAt, null);
    assert.equal(getJob(1).status, "approved");
    assert.equal(getOpenGate(1), null);
    assert.deepEqual([...openGateKinds()], []);
    assert.deepEqual(listQuestionGroups(), []);
    assert.throws(() => answerGate(gate.id, "Yes", "application"), /stale|answered/);
    assert.equal(findStoredAnswer(1, prompt), "No");
  `);
  });

  it("refuses to resolve ambiguity unless the job is in the ambiguous phase", () => {
    scenario(`
    job(1); job(2);
    assert.throws(() => resolveAmbiguous(1, "not_submitted"), /No current/);
    assert.equal(getJob(1).status, "filling");
    authorizeSubmit(2);
    const gate = parkGate(2, { kind: "submission_ambiguous", text: "Inspect possible submission" }, checkpoint);
    assert.equal(fillPhase(2), "ambiguous");
    resetFillPhase(2);
    assert.throws(() => resolveAmbiguous(2, "not_submitted"), /No current/);
    assert.equal(getJob(2).status, "needs_manual");
    assert.equal(getGate(gate.id).state, "open");
    assert.equal(fillPhase(2), "idle");
  `);
  });
});
