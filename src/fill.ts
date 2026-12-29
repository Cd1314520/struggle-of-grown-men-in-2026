// Fill: one worker drives one browser through one application, from the frozen resume to a recorded outcome.
import { copyFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { checkAutoApprovedPractice } from "./auto";
import { browserSlot, config, jobDir, letterPlan, ownerWrites, PROFILE, readProfile } from "./config";
import { isCapacityError } from "./errors";
import { db, lastEventId, logEvent, moveJob, notifyJobChange, stepsSince, updateJob, type Job } from "./db";
import { isSubmitting, isVerifying, queueDraftRecovery, queueVerification, rememberSlot } from "./fill-state";
import { endSession, ownsFill, stopFailedFill, type FillRuntime, type FillSession } from "./fill-session";
import { fillTools, prefillTool } from "./fill-tools";
import * as gmail from "./gmail";
import { buildFacts } from "./prefill";
import { parkGate, recordCheckpoint, resumeContext, tabCheckpoints } from "./questions";
import { freezeResume, frozenResume } from "./resume";
import { applicationStarted, to } from "./status";
import { fillTemplate } from "./template";
import { BROWSER_SERVER } from "./tool-schema";
import { usesPlaywright } from "./worker";
import { choose, nextChoice } from "./providers";
import { deadEnd } from "./screen";
import { humanizerRules, lowStakesRule, readPrompt, render, termsRule } from "./worker-tools";

// The prefill script the worker imports into its JavaScript session.
const PREFILL_MODULE = join(import.meta.dir, "prefill.ts");

// What the worker is told about where this application stands.
const VERIFY_BRIEF =
  "VERIFICATION-ONLY MODE. Final submission was authorized previously, but its outcome is ambiguous. Your ONLY task is to check whether this application was already submitted, is still an unsubmitted draft, or is closed. Sign in with existing credentials and check the candidate portal/status or confirmation email. The form-filling, account-registration and submission instructions below apply to normal fills only. Do not change the application. NEVER submit, authorize, or click final submit. Valid proof for outcome 'not_submitted' includes: (1) explicit portal status ('draft', 'incomplete', 'not_submitted'), (2) a fully loaded, non-truncated portal 'Jobs Applied' / 'My Applications' list showing this requisition is NOT among submitted applications alongside zero confirmation emails (use source 'portal', status 'not_submitted', quoting the portal list), (3) a page still asking for an emailed verification code or showing a validation/rejection error, or (4) an earlier handoff record in resumeContext.handoffHistory that quotes the site's own message that the application was not sent, alongside a still-unsubmitted form and zero confirmation emails (use source 'submission_error', status 'rejected', quoting that message). A recorded HTTP status or a missing submit request alone proves nothing: it may have been another request. If the exact posting now says closed/filled/unavailable AND no account or confirmation email exists, call verify_status with outcome 'closed', source 'portal', status 'closed'. Call verify_status to record evidence, or need_manual only if genuinely inconclusive.";
const RESUME_BRIEF =
  "RESUMING an application. Recover the exact requisition and check if an account or draft exists. A frozen resume or checkpoint is navigation history, NOT proof that an ATS account or draft exists on the site. Previous handoff notes in resumeContext.handoffHistory are historical observations, NOT binding directives; current instructions and live site evidence supersede intermediate assumptions. Look at the earliest/oldest handoff to identify the true root failure. If the earliest failure occurred before account creation (e.g. outage or 302 before registration) and the site confirms no account exists, create credentials with get_account (register: true) and proceed with the first application. If remote signup never finished or this is the first application after pre-draft outage, permit initial registration with previously stored credentials or new account. If identity cannot be verified, call need_manual.";
const FIRST_BRIEF = "First fill for this application. Open the exact posting and record the draft/requisition identity.";
const lostTabBrief = (url: string) =>
  `THE SAVED TAB IS GONE: the browser restarted since this draft was parked, so the assigned tab is blank and anything the page held that the site had not saved is lost. That is expected, not a browser failure: do not stop for it. Open ${url} (the last page recorded, else the posting), sign in with get_account if the site asks, and continue from the draft the site kept; if it kept none, apply again from the posting. The answers already given are in resumeContext.`;
const SUBMIT_RULE =
  "- **Before final submit:** re-observe and verify all fields, take a full-page screenshot, then call `confirm_submit` with an exact summary and current navigation checkpoint. Click only if it returns APPROVED. An unused approval is valid only for the unchanged summary. Immediate post-click verification challenges (email codes or CAPTCHAs) continue this pending attempt; complete them, clicking final application submit again when the site requires it to finish. Call `need_manual` only when you cannot tell whether the application was sent.";

// Parked applications whose pages stay open in one browser. Every open page costs memory for as long
// as its question goes unanswered, so only the most recently parked keep theirs.
// What the worker does about cover letters and references, by `coverLetters` (config.yml).
const REFERENCES =
  "Never invent a reference. Leave optional reference fields empty. When the form requires references (names and contact details of people to contact), the candidate does not apply: call `skip_application` with `requires: references` and the field's label in `note`, as soon as you see it and before filling further. A question asking only whether references can be provided is answered from the answer bank, not skipped. When the form makes completed coursework a condition of applying and the answer bank says the candidate has not completed it, call `skip_application` with `requires: coursework` and the question in `note`.";
const LETTER_ENTRY =
  "paste it into a text box, or upload `cover_letter.txt` from this application's folder (if the upload refuses a .txt file, call `need_manual`)";
// A letter that goes in unread on a job scoring `coverLetterMinScore` or more: what it says and how it reads.
const UNREAD_LETTER =
  'No one reads this letter before it is sent, not even the candidate, so the editing step is mandatory: write a draft, edit it as "Editing a free-text answer" below says, and call `cover_letter` only with the edited letter. ' +
  "Write it as the candidate, in the first person and in their own plain voice; their own answers in the answer bank are the sample to match. " +
  "Draw only on the resume you upload, the resume notes (profile/resume-notes.md), the answer bank (profile/answers.md) and the story bank (profile/story-bank.md), all below. " +
  "Read the posting for what the company actually makes or does; when it does not say, read the company's own website in a new tab and close that tab after. " +
  "Then connect one or two of the candidate's real projects to that work, with their real numbers. " +
  'Keep it between 60 and 250 words, in plain sentences under the writing rules: no invented facts, tools, numbers or employers, no em or en dashes, and no generic opener ("I am writing to apply", "I am excited to apply").';
export const coverLetterRule = (score: number | null = null) => {
  const plan = letterPlan(score);
  if (plan === "skip")
    return `- **Cover letters and references:** never write a cover letter. Leave an optional cover letter field or upload empty. When the form requires a cover letter, the candidate does not apply: call \`skip_application\` with \`requires: cover_letter\` and the field's label in \`note\`, as soon as you see it and before filling further. ${REFERENCES}`;
  if (plan === "send" && config.coverLetterMinScore != null)
    return `- **Cover letters and references:** leave an optional cover letter field or upload empty. When the form requires a cover letter, call \`cover_letter\` with the field's label and your letter. It returns the letter to enter, exactly as written: ${LETTER_ENTRY}. ${UNREAD_LETTER} ${REFERENCES}`;
  return `- **Cover letters and references:** leave an optional cover letter field or upload empty. When the form requires a cover letter, call \`cover_letter\` with the field's label and your draft. ${
    plan === "send"
      ? `No one reads this letter before it is sent, so edit the draft as "Editing a free-text answer" below says before you call. It returns the letter to enter, exactly as written: ${LETTER_ENTRY}.`
      : `If it returns the candidate's approved letter, enter that exactly: ${LETTER_ENTRY}. Otherwise the application parks while the candidate reads and edits your draft; stop.`
  } Write the draft in under 250 words from the resume and the answer bank only, with one or two specifics from the posting: what draws the candidate to this role, the one or two projects that match it best with their real numbers, and when they can start. Plain sentences under the writing rules: no invented facts, tools or numbers, no em or en dashes, no generic openers. ${REFERENCES}`;
};
// The story bank, for the one letter the worker writes that no one reads first (`coverLetterMinScore`).
export const storyBankSection = (score: number | null = null) => {
  const stories = config.coverLetterMinScore != null && letterPlan(score) === "send" ? readProfile("story-bank.md").trim() : "";
  return stories
    ? `## Story bank\n\nThe candidate's own stories (profile/story-bank.md), for a cover letter. Their facts count as what the candidate has done.\n\n${stories}\n\n`
    : "";
};

// Who writes a free-text answer that takes sentences about the candidate (`ownWritingAbove`).
export const freeTextRule = (score: number | null = null) =>
  ownerWrites(score)
    ? 'The candidate writes the prose of this application themselves. This takes precedence over the low-stakes icebreakers and words the posting asks for below: do not draft prose for them or append anything to the candidate’s own answers. The only exception is a required cover letter when the cover-letter rule below calls for a draft. A question that asks for sentences about the candidate (why this company or this role, a project or a story, a short essay) is not yours to write: when an answer bank entry covers it, enter the text of that entry exactly as written; otherwise call `ask_user` with `why: free_text` and `options: []`, which is the true reason here, whether or not the field is required. Ask in the same way for an answer the employer says must be written without AI, instead of skipping the application. Leave an optional catch-all ("anything else", "additional information") empty. A text box that takes a fact (a date, a number, a name, a link, where you heard of the job) is filled as usual.'
    : 'For free-text questions ("why this company"), write a concise, specific, honest answer grounded in the resume, the resume notes and the job description, and edit it as "Editing a free-text answer" below says before typing it.';

export const PARKED_TABS = 8;

// What becomes of the tabs that checkpoints on this browser point at, when `jobId` starts a fill there.
// `keep` stay open. `closing` are given up: tab id -> the unfinished job that will resume without its
// page (null for a job that is over). `others` belong to other applications and are off limits to this one.
export function tabPlan(slot: number, jobId: number, limit = PARKED_TABS) {
  const keep = new Set<string>(),
    others = new Set<string>(),
    closing = new Map<string, number | null>();
  const parked: { tabId: string; jobId: number; savedAt: string }[] = [];
  for (const row of tabCheckpoints(slot)) {
    if (row.jobId !== jobId) others.add(row.tabId);
    // A page that may show whether the final submit went through is evidence until the outcome is known.
    if (row.jobId === jobId || row.evidence) keep.add(row.tabId);
    else if (row.settled) closing.set(row.tabId, null);
    else parked.push({ tabId: row.tabId, jobId: row.jobId, savedAt: row.savedAt });
  }
  parked.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  for (const [i, p] of parked.entries()) {
    if (i < limit) keep.add(p.tabId);
    else closing.set(p.tabId, p.jobId);
  }
  for (const tabId of keep) closing.delete(tabId); // two checkpoints on one tab: keeping wins
  return { keep, closing, others };
}

// The model and account a fill runs on: models.fill's first in its chain whose provider is not at a
// limit (src/providers.ts). It is picked before the prompt is written, since the prompt and tools
// follow the harness. A draft a limit stopped resumes on the next one.
export const fillChoice = () => choose("fill", config.models.fill);

export async function fill(rt: FillRuntime, job: Job, session: FillSession) {
  const { slot } = session;
  const isVerification = isVerifying(job.id);
  if (isSubmitting(job.id) && !isVerification) {
    if (!moveJob(job.id, "approved", to.filling())) {
      endSession(session, "job changed before fill start");
      return;
    }
    stopFailedFill(rt, session, "Runnable job still had a final-submit marker.");
    return;
  }
  if (!isVerification) {
    const guard = checkAutoApprovedPractice(job);
    if (!guard.ok) {
      session.active = false;
      const note = `needs your review: ${guard.reason ?? "invalid practice assessment"}`;
      if (moveJob(job.id, "approved", to.held(note, "review")))
        logEvent("auto", `Early fill guard: held auto-approved job #${job.id} (${guard.reason})`, job.id, "fill");
      return;
    }
  }
  // Locating the employer's own posting can lead to a portal no application gets through.
  const portal = isVerification || applicationStarted(job) ? null : deadEnd(job.url);
  if (portal) {
    session.active = false;
    if (moveJob(job.id, "approved", to.skipped(portal))) logEvent("auto", `Skipped before filling: ${portal}`, job.id, "fill");
    return;
  }
  if (!moveJob(job.id, isVerification ? "needs_manual" : "approved", to.filling())) {
    endSession(session, "job changed before fill start");
    return;
  }
  const dir = jobDir(job.id);
  const browser = browserSlot(slot);
  const context = resumeContext(job.id);
  rememberSlot(job.id, slot);
  const frozen = job.resume_sha ? frozenResume(job.id, job.resume_sha) : freezeResume(job.id);
  if (context.checkpoint?.resumeSha && context.checkpoint.resumeSha !== frozen.sha)
    throw new Error("checkpoint resume SHA does not match the frozen application resume");
  session.checkpoint = { ...session.checkpoint, slot, resumeSha: frozen.sha };
  updateJob(job.id, { resume_sha: frozen.sha, resume_frozen_at: job.resume_frozen_at ?? new Date().toISOString() });
  recordCheckpoint(job.id, session.checkpoint);
  const mailbox = gmail.applicationMailbox();
  for (const answer of context.answers) {
    if (answer.kind === "cover_letter") writeFileSync(join(dir, "cover_letter.txt"), answer.answer + "\n");
  }
  // PDFs the answers point to (a transcript, say) go beside the resume: the browser uploads only from here.
  for (const f of readdirSync(PROFILE)) if (f.toLowerCase().endsWith(".pdf")) copyFileSync(join(PROFILE, f), join(dir, f));
  await rt.browser.ensureChrome(slot);
  if (!ownsFill(rt, session)) return;
  const { keep: protectedTabs, closing, others: excludedTargets } = tabPlan(slot, job.id);
  const open = new Set((await rt.browser.tabs(slot)).map(tab => tab.id));
  await rt.browser.pruneTabs(slot, 5, protectedTabs, new Set(closing.keys()));
  for (const [tabId, parkedJob] of closing)
    if (parkedJob !== null && open.has(tabId))
      logEvent(
        "system",
        `Closed this application's parked browser tab to free memory (more than ${PARKED_TABS} are parked in its browser). It resumes from its saved answers and the site's draft.`,
        parkedJob,
        "fill",
      );
  if (!ownsFill(rt, session)) return;
  const { tabId: savedTab, url: savedUrl } = session.checkpoint;
  const jobBrowser = await rt.browser.prepareJobBrowser(slot, savedTab, excludedTargets);
  session.browser = jobBrowser;
  // The draft's page closed with its browser (a crash or restart): the worker gets a blank tab and
  // must go back to the site instead of reporting the missing page as a browser failure.
  const tabLost = !isVerification && savedTab !== null && !jobBrowser.reused;
  if (!ownsFill(rt, session)) return;
  session.checkpoint = {
    ...session.checkpoint,
    tabId: session.browser.tabId,
    url: session.browser.reused ? session.checkpoint.url : null,
    savedAt: new Date().toISOString(),
  };
  recordCheckpoint(job.id, session.checkpoint);
  // What the prefill script fills from (src/prefill.ts), written fresh so profile edits reach the next fill.
  const prefillFacts = join(dir, "prefill.json");
  writeFileSync(
    prefillFacts,
    JSON.stringify(buildFacts((YAML.parse(readProfile("personal.yml")) ?? {}) as Record<string, unknown>, mailbox, frozen.pdf), null, 1),
  );
  // An omp worker drives omp's browser tool and runs the prefill script in its JavaScript session; a
  // Claude Code or Codex one drives Playwright's MCP tools, and the app runs the prefill script for it.
  const choice = fillChoice();
  const model = choice.model;
  const onPlaywright = usesPlaywright(model);
  const ctx = { job, session, mailbox, isVerification, jobBrowser };
  const tools = fillTools(rt, ctx);
  if (onPlaywright) tools["prefill"] = prefillTool(rt, ctx, prefillFacts);
  const guide = onPlaywright ? "browser-playwright" : "browser-omp";
  // An owner-reviewed cover-letter draft still counts as worker-written prose.
  const canDraft = !isVerification && (!ownerWrites(job.score) || letterPlan(job.score) !== "skip");
  const vars = {
    ...job,
    task: isVerification ? "verify one job application's submission status" : "submit one job application",
    objective: isVerification ? "Check its status in the browser and report the evidence." : "Fill out and submit it in the browser.",
    resumePdf: frozen.pdf,
    mailbox,
    personal: readProfile("personal.yml"),
    answers: readProfile("answers.md"),
    resumeNotes: readProfile("resume-notes.md"),
    storyBank: isVerification ? "" : storyBankSection(job.score),
    lowStakes: lowStakesRule(),
    coverLetterRule: isVerification
      ? "- **Cover letters and references:** do not draft, enter, or upload any in verification-only mode."
      : coverLetterRule(job.score),
    freeTextRule: isVerification ? "Do not draft or enter answers in verification-only mode." : freeTextRule(job.score),
    terms: termsRule(),
    freeTextEditing: canDraft ? `${fillTemplate(readPrompt("fill-editing"), { humanizer: humanizerRules() }, "prompts/fill-editing.md").trimEnd()}\n\n` : "",
    resumeContext: JSON.stringify(context, null, 2),
    browserTabId: session.browser.tabId,
    browserServer: BROWSER_SERVER,
    continuationNote: job.note ?? "(none)",
    recovery:
      (isVerification ? VERIFY_BRIEF : applicationStarted(job) || context.checkpoint ? RESUME_BRIEF : FIRST_BRIEF) +
      (tabLost ? `\n\n${lostTabBrief(savedUrl ?? job.url)}` : ""),
    description: job.description || "(not captured; read it from the URL)",
    captchaAttempts: 3,
    approval:
      job.approved_by === "auto"
        ? "Approved by the candidate's standing auto-apply rules; they have not reviewed this application."
        : "The candidate has reviewed and approved this application.",
    submitRule: SUBMIT_RULE,
    prefillModule: PREFILL_MODULE,
    prefillFacts,
  };
  const firstEvent = lastEventId();
  session.handle = rt.runWorker({
    name: "fill",
    builtins: onPlaywright ? ["read", "write"] : ["read", "write", "eval"],
    jobId: job.id,
    model,
    cwd: dir,
    browser: true,
    cdpPort: session.browser.port,
    maxTime: isVerification ? "10m" : "24h",
    env: { DISPLAY: browser.display, ...choice.env },
    prompt: render("fill", { ...vars, browser: fillTemplate(readPrompt(guide), vars, `prompts/${guide}.md`).trimEnd() }),
    tools,
  });
  const stopWatch = isVerification ? null : watchSteps(rt, session, firstEvent);
  const result = await session.handle.done;
  if (stopWatch) clearInterval(stopWatch);
  const fallback = isCapacityError(result.error) ? nextChoice("fill", config.models.fill, choice) : null;
  if (fallback)
    logEvent(
      "system",
      `Fill refused for capacity on ${model ?? "omp's default"} (${choice.provider}): the same draft resumes on ${fallback.model ?? "omp's default"} (${fallback.provider})`,
      job.id,
      "fill",
    );
  // The provider stopped the worker, not the site: the next worker picks up the same draft.
  const capacity = isCapacityError(result.error);
  if (isVerification) {
    if (session.active && capacity && ownsFill(rt, session)) {
      const requeued = db.transaction(() => {
        if (!moveJob(job.id, "filling", to.verifyAgain(`verification stopped by model provider capacity; checking again (${result.error})`), { quiet: true }))
          return false;
        queueVerification(job.id);
        return true;
      })();
      if (requeued) notifyJobChange(job.id);
      endSession(session, "model provider at capacity; verification will retry");
    } else if (session.active) {
      parkGate(
        job.id,
        {
          kind: "submission_ambiguous",
          text: `Verification worker ended without conclusive evidence (${result.error ?? result.status}).`,
        },
        session.checkpoint,
      );
      session.active = false;
    }
    return;
  }
  if (capacity && !isSubmitting(job.id) && ownsFill(rt, session)) {
    const requeued = db.transaction(() => {
      if (!moveJob(job.id, "filling", to.resumeFill(`Resuming the same draft: the model provider was at capacity (${result.error})`), { quiet: true }))
        return false;
      queueDraftRecovery(job.id);
      return true;
    })();
    if (requeued) notifyJobChange(job.id);
    endSession(session, "model provider at capacity; resuming the same draft");
    return;
  }
  stopFailedFill(rt, session, `Worker ended without a verified outcome (${result.error ?? result.status}).`);
}

// A fill that takes limits.fillSteps browser steps in one sitting without finishing is costing more than
// it is likely to return (one took over a thousand): it stops and waits for the owner, who can finish it
// by hand or recover it for another round. One whose final submit is authorized is left to finish.
const STEP_CHECK_MS = 15_000;
// The browser steps a fill has taken since event `firstEvent` once they reach `cap`, or null while they
// have not, or once its final submit is authorized.
export function overStepCap(jobId: number, firstEvent: number, cap: number): number | null {
  const steps = stepsSince(jobId, "fill", firstEvent);
  return steps < cap || isSubmitting(jobId) ? null : steps;
}
function watchSteps(rt: FillRuntime, session: FillSession, firstEvent: number): ReturnType<typeof setInterval> | null {
  const cap = config.limits.fillSteps ?? 0;
  if (cap <= 0) return null;
  const watch = setInterval(() => {
    const steps = overStepCap(session.jobId, firstEvent, cap);
    if (steps === null) return;
    clearInterval(watch);
    stopFailedFill(
      rt,
      session,
      `Stopped after ${steps} browser steps without finishing (limits.fillSteps: ${cap}), to save tokens. Finish it by hand, or recover it for another ${cap} steps.`,
      "other",
    );
  }, STEP_CHECK_MS);
  return watch;
}
