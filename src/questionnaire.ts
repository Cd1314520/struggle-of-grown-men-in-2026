// Questionnaires: after an application is sent, an employer may email a questionnaire to fill in
// (screening questions, availability, work-style) or a test (coding, math, logic, timed aptitude). The track
// agent records it as a step with its link; this worker opens the link in a borrowed fill browser, does it,
// submits it and records the outcome on the step. Video tests are never done: they go back
// to the candidate.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { accountTools } from "./account-tools";
import { pageText } from "./chrome";
import { companyWords, squash } from "./company-key";
import { browserSlot, config, jobDir, readProfile } from "./config";
import { getJob, logEvent } from "./db";
import { errorMessage, isCapacityError } from "./errors";
import type { FillRuntime } from "./fill-session";
import { lastSlot } from "./fill-state";
import * as gmail from "./gmail";
import { choose } from "./providers";
import { resumeFiles, stockResumeSource } from "./resume";
import {
  bumpFillTries,
  changeStep,
  finishQuestionnaire,
  getStep,
  QUESTIONNAIRE_MAX_TRIES,
  QUESTIONNAIRE_OUTCOMES,
  questionnairesDue,
  refundFillTry,
  type Step,
} from "./steps";
import { arg, S, schema, usesPlaywright, type HostTool } from "./worker";
import { archiveMail, gmailTools, humanizerRules, render, type ReadMail } from "./worker-tools";

export const PER_RUN = 2;
// A run's time limit. The prompt tells the worker, so it does not open a timed test it cannot finish in it.
const MAX_MINUTES = 40;
const IN_PROCESS = ["submitted", "interview", "offer"];

// Lends this worker a fill browser that no fill is using, and takes it back.
export interface SlotLender {
  borrow(preferred: number | null): number | null;
  giveBack(slot: number): void;
}

/** The slot to lend: `preferred` when it is free, else the first free one, else none. */
export function pickIdleSlot(busy: readonly boolean[], preferred: number | null): number | null {
  if (preferred !== null && preferred >= 0 && preferred < busy.length && !busy[preferred]) return preferred;
  const free = busy.findIndex(b => !b);
  return free === -1 ? null : free;
}

const PLAYWRIGHT_GUIDE =
  '- Your browser tools (`browser_*` on the "browser" MCP server) are connected to one browser tab that is yours for this questionnaire. Start with `browser_snapshot`, then `browser_navigate` to the link. Re-observe with `browser_snapshot` after each navigation and verify fields hold what you entered. Work in that tab; open another only when the site itself opens one.';
const ompGuide = (stepId: number) =>
  `- Attach your assigned tab with \`browser.open\` (tab name \`questionnaire-${stepId}\`) without \`url\`, then \`tab.goto\` the link. Re-observe after each navigation and verify fields hold what you entered. Work in that tab; open another only when the site itself opens one.`;

// Page text and a quote compared without case, spacing or curly quotes getting in the way.
const squashText = (t: string) => t.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();

const resumeFor = (jobId: number, sha: string | null) => {
  const main = resumeFiles(jobId, sha).main;
  return existsSync(main) ? readFileSync(main, "utf8") : stockResumeSource();
};

const stillDue = (step: Step | null) =>
  !!step && (step.kind === "questionnaire" || step.kind === "assessment") && step.state === "todo" && !!step.link && step.fill_tries < QUESTIONNAIRE_MAX_TRIES;

export async function fillQuestionnaires(rt: FillRuntime, lender: SlotLender): Promise<void> {
  for (const queued of questionnairesDue(PER_RUN)) {
    const step = getStep(queued.id);
    const job = getJob(queued.job_id);
    if (!stillDue(step) || !step || !job || !IN_PROCESS.includes(job.status)) continue;
    const slot = lender.borrow(lastSlot(job.id));
    if (slot === null) return;
    try {
      if (!(await fillOne(rt, slot, step, job))) return;
    } finally {
      lender.giveBack(slot);
    }
  }
}

// One run on one step. false: stop the loop (the provider is out).
async function fillOne(rt: FillRuntime, slot: number, step: Step, job: NonNullable<ReturnType<typeof getJob>>): Promise<boolean> {
  const link = step.link ?? "";
  bumpFillTries(step.id);
  // The step as this run took it: once the candidate changes its link, state or kind, nothing here writes to it.
  const unchanged = () => {
    const now = getStep(step.id);
    return now?.link === step.link && now.state === "todo" && now.kind === step.kind ? now : null;
  };
  let jobBrowser: Awaited<ReturnType<FillRuntime["browser"]["prepareJobBrowser"]>>;
  try {
    await rt.browser.ensureChrome(slot);
    jobBrowser = await rt.browser.prepareJobBrowser(slot, null, new Set());
  } catch (err) {
    // The browser, not the questionnaire, failed: the try is given back and the round stops.
    if (unchanged()) refundFillTry(step.id);
    logEvent("error", `Questionnaire waits: the browser did not start (${errorMessage(err)})`, job.id, "questionnaire");
    return false;
  }
  const mailbox = gmail.applicationMailbox();
  const employer = companyWords(job.company).join(" ");
  const readMail = new Set<string>();
  const onRead = (message: ReadMail) => {
    if (employer && ` ${squash(`${message.from} ${message.subject} ${message.body}`)} `.includes(` ${employer} `)) readMail.add(message.id);
  };
  const ownTabs = async () => (await rt.browser.tabs(slot).catch(() => [])).filter(tab => jobBrowser.ownsTarget(tab.id));
  // Set by `finish` and `submit_now`; an object so the checks after the run are not narrowed away.
  const run = { finished: false, submitting: false };
  const SENT_MAYBE =
    "The agent clicked submit on this questionnaire but did not confirm the employer received it, so it may already have been sent. Check before doing it again.";
  // Like the fill's submit marker: recorded before the click, so a run that stops after it is not redone.
  const submitNow: HostTool = {
    description: "Call this right before the one click that sends the questionnaire or test, then click it and call finish.",
    parameters: schema({}, []),
    handler: () => {
      if (run.finished) return "ERROR: finish was already called for this questionnaire.";
      if (!unchanged()) return "ERROR: the candidate changed or closed this step while you worked; do not submit.";
      run.submitting = true;
      finishQuestionnaire(step.id, "needs_you", SENT_MAYBE);
      return "Recorded. Click submit now, then call finish.";
    },
  };
  const finish: HostTool = {
    description: "Record how the questionnaire ended. Call it exactly once, as your last action.",
    parameters: schema(
      {
        outcome: {
          type: "string",
          enum: [...QUESTIONNAIRE_OUTCOMES],
          description: "done, skill_test (a video test, left for the candidate), needs_you or closed",
        },
        note: S.str("done: what the confirmation said. Otherwise: why, naming the question, test or page message"),
        answers: {
          type: "array",
          description: "With done: every question and the answer given",
          items: { type: "object", properties: { question: { type: "string" }, answer: { type: "string" } }, required: ["question", "answer"] },
        },
        confirmation: S.str(
          "Required with done: the site's confirmation that it received the answers, copied word for word from the page as it is now (e.g. 'Thank you, your responses have been submitted'). The app checks it is on the page.",
        ),
      },
      ["outcome", "note"],
    ),
    handler: async args => {
      if (run.finished) return "ERROR: finish was already called for this questionnaire.";
      const outcome = arg.oneOf(args, "outcome", QUESTIONNAIRE_OUTCOMES);
      const note = arg.str(args, "note").trim();
      if (!note) return "ERROR: give a note saying what happened.";
      if (!getStep(step.id)) return "ERROR: this step no longer exists; nothing recorded.";
      if (!unchanged()) return "ERROR: the candidate changed or closed this step while you worked; nothing recorded.";
      const answers = Array.isArray(args["answers"]) ? (args["answers"] as { question?: unknown; answer?: unknown }[]) : [];
      const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
      const lines = answers.filter(a => text(a.question)).map(a => `Q: ${text(a.question)}\nA: ${text(a.answer)}`);
      let recorded = note;
      if (outcome === "done") {
        if (!lines.length) return "ERROR: done needs `answers`: every question on the questionnaire and the answer you gave. Nothing recorded.";
        const confirmation = text(args["confirmation"]);
        if (confirmation.length < 8)
          return "ERROR: done needs `confirmation`: the site's confirmation message, copied word for word from the page. Nothing recorded.";
        // Claimed before the waits below, so a second finish arriving meanwhile is refused.
        run.finished = true;
        // The worker's word is not enough: the confirmation it quotes must be on one of this questionnaire's pages now.
        const read = rt.browser.pageText ?? pageText;
        const ids = [...new Set([jobBrowser.tabId, ...(await ownTabs()).map(tab => tab.id)])];
        const pages = await Promise.all(ids.map(id => read(jobBrowser.port, id).catch(() => "")));
        if (!pages.some(page => squashText(page).includes(squashText(confirmation)))) {
          run.finished = false;
          return `ERROR: the confirmation you quoted is not on the page ("${confirmation}"). Nothing recorded. If the site did not confirm the questionnaire was received, it is not done: finish with needs_you and what the page shows.`;
        }
        // The host's own picture of the final page, beside the worker's word that it was sent.
        const name = `questionnaire-${step.id}-done.png`;
        const shot = await rt.browser.screenshot(slot, jobBrowser.tabId).catch(() => null);
        if (shot) await Bun.write(join(jobDir(job.id), name), shot);
        if (!unchanged()) return "ERROR: the candidate changed or closed this step while you worked; nothing recorded.";
        recorded = `${note}\nConfirmation on the page: "${confirmation}"\n\n${lines.join("\n")}\n\n${shot ? `Final page: ${name} in the job folder.` : "No picture of the final page could be taken."}`;
      }
      run.finished = true;
      finishQuestionnaire(step.id, outcome, recorded);
      logEvent(
        outcome === "done" ? "auto" : "system",
        outcome === "done"
          ? `Questionnaire filled: ${step.title}`
          : outcome === "skill_test"
            ? `Video test, left for you: ${step.title}`
            : outcome === "needs_you"
              ? `Questionnaire needs you: ${step.title} (${note})`
              : `Questionnaire closed: ${step.title}`,
        job.id,
        "questionnaire",
      );
      return "Recorded.";
    },
  };
  const tools: Record<string, HostTool> = {
    ...gmailTools({ onRead }),
    ...accountTools({
      jobId: job.id,
      mailbox,
      category: "questionnaire",
      ownUrls: async () => [link, job.url, ...(await ownTabs()).map(tab => tab.url)],
      registerRefusal: () => null,
      isLive: () => true,
    }),
    submit_now: submitNow,
    finish,
  };
  // Its own model when one is set, else the fill stage's chain (fill's model and fallbacks).
  const stage = config.models.questionnaire ? "questionnaire" : "fill";
  const choice = choose(stage);
  const onPlaywright = usesPlaywright(choice.model);
  let result: { status: string; error?: string };
  try {
    result = await rt.runWorker({
      name: "questionnaire",
      stage,
      builtins: onPlaywright ? ["read", "write"] : ["read", "write", "eval"],
      jobId: job.id,
      model: choice.model,
      cwd: jobDir(job.id),
      browser: true,
      cdpPort: jobBrowser.port,
      maxTime: `${MAX_MINUTES}m`,
      env: { DISPLAY: browserSlot(slot).display, ...choice.env },
      prompt: render("questionnaire", {
        company: job.company,
        title: job.title,
        stepTitle: step.title,
        stepDetail: step.detail ?? "(nothing more)",
        stepId: step.id,
        link,
        mailbox,
        browserGuide: onPlaywright ? PLAYWRIGHT_GUIDE : ompGuide(step.id),
        personal: readProfile("personal.yml"),
        answers: readProfile("answers.md"),
        resumeNotes: readProfile("resume-notes.md"),
        resume: resumeFor(job.id, job.resume_sha),
        humanizer: humanizerRules(),
        captchaAttempts: 3,
        minutes: MAX_MINUTES,
      }),
      tools,
    }).done;
  } catch (err) {
    // The worker never started (its CLI missing, say): not the questionnaire's fault, so the try is given back.
    if (unchanged() && !run.submitting) refundFillTry(step.id);
    logEvent("error", `Questionnaire waits: the worker could not start (${errorMessage(err)})`, job.id, "questionnaire");
    return false;
  } finally {
    try {
      jobBrowser.close();
    } catch (err) {
      logEvent("error", `questionnaire: closing the browser failed: ${errorMessage(err)}`, job.id, "questionnaire");
    }
  }
  if (run.finished) {
    if (readMail.size && getStep(step.id)?.state === "done") await archiveMail(readMail, job.id, "questionnaire");
    return true;
  }
  if (run.submitting) {
    logEvent("system", `Questionnaire may already have been sent, check it: ${step.title}${result.error ? ` (${result.error})` : ""}`, job.id, "questionnaire");
    return !isCapacityError(result.error);
  }
  if (isCapacityError(result.error)) {
    if (unchanged()) refundFillTry(step.id);
    logEvent("system", `Questionnaire waits: ${choice.provider} is out (${result.error ?? ""})`, job.id, "questionnaire");
    return false;
  }
  const now = unchanged();
  if (now && now.fill_tries >= QUESTIONNAIRE_MAX_TRIES) {
    changeStep(step.id, {
      detail: `The agent could not finish this questionnaire in ${QUESTIONNAIRE_MAX_TRIES} tries: ${result.error ?? "it stopped without saying how it ended"}`,
    });
    logEvent("system", `Questionnaire left for you after ${QUESTIONNAIRE_MAX_TRIES} tries: ${step.title}`, job.id, "questionnaire");
  } else logEvent("system", `Questionnaire not finished: ${step.title}${result.error ? ` (${result.error})` : ""}`, job.id, "questionnaire");
  return true;
}
