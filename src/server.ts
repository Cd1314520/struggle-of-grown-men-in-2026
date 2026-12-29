import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scoreJob } from "./ats-job";
import type { ActivityResult, AppState, Attention, BlockersResult, JobDetail, ModelsResult, ResumeState, SettingsResult, Summary } from "./api-types";
import { feedNames, hasPostingText, loadCompanies } from "./ats";
import { jobBlockers, listBlockers, siteBlockedJobs } from "./blockers";
import { isBoardUrl } from "./boards";
import { screenshot, tabs } from "./chrome";
import { browserCount, config, jobDir, LOCAL_CONFIG, PROFILE, RESUME_DIR, STOCK_MAIN, vncUrl } from "./config";
import {
  boardJobs,
  db,
  getJob,
  shownDescription,
  highlightEvents,
  insertJob,
  isUnread,
  knownJobId,
  jobEvents,
  jobSources,
  kvGet,
  moveJob,
  logEvent,
  onChange,
  openedAt,
  recentEvents,
  releaseHeldJobs,
  releaseTargetHolds,
  siblingJobs,
  statusCounts,
  statusHistory,
  UNTITLED,
  type Job,
  usageSince,
} from "./db";
import * as gmail from "./gmail";
import { startCdpProxy } from "./cdp-proxy";
import { killAllWorkers } from "./worker";
import { MAIN, pagePng, PDF_NAME, resumeFiles, stockPdf, stockResume, workingPdf } from "./resume";
import { cachedCatalog, isModelStage, modelCatalog, setModel, stageModels } from "./models";
import { acceptImport, beginImport, discardImport, draftPdf, importState, importSteps, MAX_BYTES, MAX_FILES, reviseImport } from "./resume-import";
import { readBase, setSetting, settingsState } from "./settings";
import { setupStatus } from "./setup";
import { autoApply } from "./auto";
import { thresholds } from "./rubric";
import { forgetDeferredApproval } from "./deferred-approvals";
import { usedToday } from "./limits";
import { isExample, PLACEHOLDER, profileProblems, seedProfile } from "./profile";
import { answerGate, getOpenGate, listQuestionGroups, readCheckpoint, resolveAmbiguous, respond } from "./questions";
import { freshDays, isNew } from "./priority";
import { Scheduler } from "./scheduler";
import { digestStatus, sendQuestionDigest } from "./digest";
import { loadEmployers } from "./employers";
import { errorMessage } from "./errors";
import { fillPhase, isAmbiguous, recoveryMode } from "./fill-state";
import { RETRYABLE, to, wasSent, type Status } from "./status";
import { interviewPrep } from "./interview";
import {
  addStep,
  changeStep,
  clearBrief,
  jobSteps,
  nextStepOf,
  nextSteps,
  quietApplications,
  quietDays,
  recordOutcome,
  removeStep,
  STEP_KINDS,
  stepOf,
  takesBrief,
} from "./steps";
import { serveUi } from "./ui";
import { isListView, listJobs } from "./listing";
import { stats } from "./stats";
import { addContact, changeContact, importLinkedInExport, jobOptions, referralsState, setAnswersChecked, statsState, syncReferralMail } from "./outreach";
import { changePerson, dropLead, outreachState, syncOutreachMail } from "./outreach-leads-api";

// The app runs unattended and nothing restarts it: an error nobody caught (a socket or pipe that broke
// when the computer slept, say) is logged with its stack rather than ending the server.
const survive = (what: string) => (err: unknown) => {
  logEvent("error", `${what}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`.slice(0, 2000));
};
process.on("unhandledRejection", survive("unhandled rejection"));
process.on("uncaughtException", survive("uncaught exception"));

const PROFILE_FILES = ["targets.md", "rubric.yml", MAIN, "resume-notes.md", "answers.md", "personal.yml", "companies.yml", "employers.yml", "referral.yml"];
// Files that must parse before they are saved.
const PROFILE_CHECKS: Record<string, (text: string) => unknown> = { "companies.yml": loadCompanies, "employers.yml": loadEmployers };
const safeThresholds = () => {
  try {
    return thresholds();
  } catch {
    return null;
  }
};
const profilePath = (name: string) => (name === MAIN ? STOCK_MAIN : join(PROFILE, name));
// A full LinkedIn export with messages runs to tens of megabytes; Connections.csv alone is far smaller.
const REFERRAL_EXPORT_BYTES = 200 * 1024 * 1024;
const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (message: string, status = 400) => json({ error: message }, status);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ownHost = (hostname: string) => LOOPBACK.has(hostname) || (!!config.publicUrl && new URL(config.publicUrl).hostname === hostname);
export function refusal(req: Request): string | null {
  if (!ownHost(new URL(req.url).hostname)) return "this app does not answer under that host name";
  if (req.method === "GET" || req.method === "HEAD") return null;
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return "requests from other sites are refused";
  const origin = req.headers.get("origin");
  if (origin === null) return null;
  try {
    return ownHost(new URL(origin).hostname) ? null : "requests from other sites are refused";
  } catch {
    return "requests from other sites are refused";
  }
}

// stats() reads every job (seconds on a database of 300,000) and blocks the app while it does; the
// overview asks for it on every visit. Figures a few minutes old are fine there.
const STATS_TTL_MS = 5 * 60_000;
let statsCache: { at: number; value: ReturnType<typeof stats> } | null = null;
function cachedStats() {
  if (!statsCache || Date.now() - statsCache.at > STATS_TTL_MS) statsCache = { at: Date.now(), value: stats() };
  return statsCache.value;
}

function resumeDiff(job: Job) {
  const tailored = resumeFiles(job.id, job.resume_sha).main;
  if (!existsSync(tailored)) return "";
  const out = Bun.spawnSync(["git", "diff", "--no-index", "--no-color", "-U2", STOCK_MAIN, tailored]);
  return out.stdout.toString().split("\n").slice(4).join("\n");
}

const countBoards = () => {
  try {
    return loadCompanies().length;
  } catch {
    return 0; // a broken file: the scans and the setup page say what is wrong with it
  }
};
let companies: { stamp: string; count: number } | null = null;
function boardCount() {
  const file = statSync(profilePath("companies.yml"), { throwIfNoEntry: false });
  const stamp = file ? `${file.mtimeMs}:${file.size}` : "";
  if (companies?.stamp !== stamp) companies = { stamp, count: countBoards() };
  return companies.count + feedNames().length;
}

function settings(scheduler: Scheduler): Omit<Summary, "attention"> {
  return {
    counts: statusCounts(),
    quiet: quietApplications().length,
    quietDays: quietDays(),
    digest: digestStatus(),
    gmail: gmail.gmailStatus(),
    profileProblems: profileProblems(),
    running: { scan: scheduler.isRunning("scan"), track: scheduler.isRunning("track") },
    lastScan: kvGet("last.scan"),
    scanMinutes: config.schedule.scanMinutes,
    boards: boardCount(),
    lastTrack: kvGet("last.track"),
    approval: config.approval,
    targets: { holdBack: config.targets.holdBack, describe: config.targets.describe?.trim() ?? "" },
    autoApply: { ...autoApply(), perEmployer: Number.isFinite(autoApply().perEmployer) ? autoApply().perEmployer : null, approvedToday: usedToday("auto") },
    applyPerDay: config.limits.applyPerDay,
    thresholds: safeThresholds(),
    vncUrl: config.chrome.vncPort ? vncUrl() : null,
    browsers: config.chrome.vncPort ? Array.from({ length: browserCount() }, (_, slot) => vncUrl(slot)) : [],
    redirectUri: gmail.redirectUri(),
    mailbox: config.mailbox,
    profileFiles: PROFILE_FILES,
    setupRemaining: setupStatus(cachedCatalog()).remaining,
  };
}

function state(scheduler: Scheduler): AppState {
  const next = nextSteps(),
    newDays = freshDays();
  return {
    ...settings(scheduler),
    jobs: boardJobs().map(j => ({ ...j, opened_at: openedAt(j), is_new: isNew(j, newDays), next: next.get(j.id) ?? null })),
    questionGroups: listQuestionGroups(),
    events: recentEvents(),
    highlights: highlightEvents(),
  };
}

function summary(scheduler: Scheduler): Summary {
  const rest = settings(scheduler),
    questionGroups = listQuestionGroups();
  const gates = (kind: string) => questionGroups.filter(g => g.kind === kind).reduce((n, g) => n + g.jobs.length, 0);
  const blocked = [...siteBlockedJobs().values()],
    blockedFailed = blocked.filter(status => status === "failed").length;
  const offerCount = rest.counts["offer"] ?? 0;
  const offerIds =
    offerCount > 0
      ? new Set(
          boardJobs()
            .filter(j => j.status === "offer")
            .map(j => j.id),
        )
      : null;
  const next = nextSteps();
  const actionSteps = [...next.entries()].filter(([id, n]) => !offerIds?.has(id) && (n.whose === "you" || n.whose === "upcoming")).length;
  const attention: Omit<Attention, "total"> = {
    review: rest.counts["awaiting_approval"] ?? 0,
    applications: offerCount + actionSteps,
    questions: questionGroups.filter(g => g.kind === "question").length,
    confirmSubmit: gates("confirm_submit"),
    manual: gates("manual") - (blocked.length - blockedFailed),
    coverLetter: gates("cover_letter"),
    ambiguous: gates("submission_ambiguous"),
    failed: (rest.counts["failed"] ?? 0) - blockedFailed,
    blocked: blocked.length,
  };
  const total = attention.questions + attention.confirmSubmit + attention.manual + attention.coverLetter + attention.ambiguous + attention.failed;
  return { ...rest, attention: { ...attention, total } };
}

function activity(url: URL): ActivityResult {
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 60));
  const before = Number(url.searchParams.get("before")) || null;
  const kinds = url.searchParams.getAll("kind").filter(Boolean);
  const rows =
    url.searchParams.get("feed") === "all"
      ? recentEvents(limit, before, kinds).map(e => {
          const job = e.job_id ? getJob(e.job_id) : null;
          return { ...e, company: job?.company ?? null, title: job?.title ?? null };
        })
      : highlightEvents(limit, before, kinds).map(e => ({ ...e, worker: null }));
  return { items: rows, next: rows.length === limit ? (rows.at(-1)?.id ?? null) : null };
}

function jobDetail(scheduler: Scheduler, job: Job): JobDetail {
  const files = resumeFiles(job.id, job.resume_sha);
  const gate = getOpenGate(job.id);
  const slot = scheduler.fillSlot(job.id);
  const steps = jobSteps(job.id);
  const newDays = freshDays();
  return {
    ...job,
    description: shownDescription(job),
    opened_at: openedAt(job),
    is_new: isNew(job, newDays),
    newDays,
    events: jobEvents(job.id),
    history: statusHistory(job.id),
    sources: jobSources(job.id),
    siblings: siblingJobs(job),
    steps,
    blockers: jobBlockers(job.id),
    next: ["submitted", "interview", "offer"].includes(job.status) ? nextStepOf(steps) : null,
    gate,
    checkpoint: readCheckpoint(job.id),
    browserReserved: slot !== null,
    manualBrowserReserved: scheduler.manualBrowserReserved(job.id),
    submissionAmbiguous: isAmbiguous(job.id),
    recoveryMode: recoveryMode(job.id),
    interviewPrep: interviewPrep(job, steps),
    vncUrl: config.chrome.vncPort && slot !== null ? vncUrl(slot) : null,
    hasPdf: existsSync(files.pdf),
    resumeFrozen: files.frozen,
    pdfName: PDF_NAME,
    diff: resumeDiff(job),
  };
}

const CHANGED = "the job changed; reload and try again";
const RESUME_CHANGED = "the resume has changed since this review was opened; reload and review it again";
// An approval that names no version comes from a page older than this check (or from a script): it cannot say what it approves.
const PAGE_EXPIRED = "this page is out of date; reload it and review the current version before approving";
const UNSENT_TO_REJECTED: readonly Status[] = [
  "found",
  "locating",
  "triaged",
  "prepping",
  "awaiting_approval",
  "approved",
  "filling",
  "needs_input",
  "awaiting_submit",
  "needs_manual",
  "held",
  "skipped",
  "failed",
];
const UNSENT_TO_HELD: readonly Status[] = [
  "found",
  "locating",
  "triaged",
  "prepping",
  "awaiting_approval",
  "approved",
  "filling",
  "needs_input",
  "awaiting_submit",
  "needs_manual",
  "skipped",
  "failed",
];
const UNSENT_TO_SUBMITTED: readonly Status[] = [...UNSENT_TO_REJECTED, "rejected"];

// `seen`: the job's updated_at as the approving page showed it, so an approval from a stale tab
// cannot approve a resume its owner never saw. An approval without it is refused.
function jobAction(scheduler: Scheduler, job: Job, action: string, text: string, seen: string | undefined) {
  const ambiguous = isAmbiguous(job.id);
  if (ambiguous && !["reject", "mark_submitted", "confirmed_not_submitted"].includes(action))
    return "submission may already have occurred; inspect it, then mark submitted, confirm not submitted, or reject";
  // The final click is authorized and its worker has not reported: stopping it now would hide a possible submission.
  if (fillPhase(job.id) === "submitting" && ["hold", "reject"].includes(action))
    return "the final submission is under way; wait for its result, or mark it submitted";
  switch (action) {
    case "approve": {
      if (job.status !== "awaiting_approval") return "not awaiting approval";
      if (!seen) return PAGE_EXPIRED;
      const err = db.transaction(() => {
        if (getJob(job.id)?.updated_at !== seen) return RESUME_CHANGED;
        return moveJob(job.id, "awaiting_approval", to.approved("user")) ? null : CHANGED;
      })();
      if (err) return err;
      break;
    }
    case "reject":
      if (job.status === "rejected") return "already rejected";
      if (wasSent(job)) return "this application was already sent; it cannot be rejected here";
      scheduler.abortFill(job.id, "application rejected by you");
      if (!moveJob(job.id, UNSENT_TO_REJECTED, to.rejected(text || null))) return CHANGED;
      break;
    case "hold":
      if (job.status === "held") return "already held";
      if (job.status === "rejected") return "rejected; reconsider it first";
      if (wasSent(job)) return "this application was already sent; it cannot be held";
      scheduler.abortFill(job.id, "application held by you");
      if (!moveJob(job.id, UNSENT_TO_HELD, to.held(text || "held by you", "user"))) return CHANGED;
      break;
    case "redo":
      if (job.status !== "awaiting_approval") return "the resume can only be changed while the job is awaiting approval";
      if (job.resume_sha) return "this application has already started with its frozen resume; the resume can no longer be changed";
      if (!text) return "feedback text required";
      scheduler.abortFill(job.id, "resume redo requested by you");
      if (!moveJob(job.id, "awaiting_approval", { ...to.triaged("redo requested"), feedback: text, hand_picked: 1 })) return CHANGED;
      break;
    case "retry": {
      if (!RETRYABLE.includes(job.status)) return "nothing to retry";
      const next = existsSync(workingPdf(job.id)) ? to.awaitingApproval(null) : isBoardUrl(job.url) ? to.locating() : to.triaged();
      // A job held only for its missing text, which it has by now, is assessed like any other.
      const chosen =
        job.status === "held" && !(isUnread(job) && hasPostingText(job.description))
          ? { hand_picked: 1 as const, feedback: "The candidate chose to apply to this job now. Do not hold it back." }
          : {};
      if (!moveJob(job.id, job.status === "held" ? "held" : RETRYABLE, { ...next, ...chosen, locate_tries: 0 })) return CHANGED;
      break;
    }
    case "mark_submitted":
      if (wasSent(job)) return "already recorded as submitted";
      scheduler.abortFill(job.id, "application marked submitted by you");
      if (!moveJob(job.id, UNSENT_TO_SUBMITTED, to.submitted(text || "submitted manually"))) return CHANGED;
      break;
    case "mark_offer":
    case "mark_declined":
    case "withdraw": {
      if (!wasSent(job) || job.status === "rejected") return "only an application that was sent can have an outcome";
      const outcome = action === "mark_offer" ? "offer" : action === "mark_declined" ? "rejected_by_company" : "withdrawn";
      if (job.status === outcome) return "already recorded";
      if (!recordOutcome(job.id, outcome, text || (outcome === "withdrawn" ? "withdrawn by you" : "marked by you"))) return CHANGED;
      break;
    }
    case "reopen_application":
      if (!["offer", "rejected_by_company", "withdrawn"].includes(job.status)) return "this application has no outcome to undo";
      if (!recordOutcome(job.id, "reopen", text || "reopened by you")) return CHANGED;
      break;
    case "confirmed_not_submitted":
      if (!ambiguous) return "submission is not ambiguous";
      resolveAmbiguous(job.id, "not_submitted");
      break;
    case "respond":
      if (!respond(job.id, text)) return "this gate is no longer open or cannot accept an ordinary response";
      break;
    default:
      return "unknown action";
  }
  forgetDeferredApproval(job.id);
  logEvent("user", `${action}${text ? `: ${text}` : ""}`, job.id);
  scheduler.pump();
  return null;
}

const STEP_DONE: Record<string, string> = {
  add: "added",
  done: "done",
  book: "booked",
  edit: "edited",
  todo: "reopened",
  cancel: "cancelled",
  remove: "removed",
};
function stepAction(job: Job, b: Record<string, unknown>) {
  const str = (key: string) => (typeof b[key] === "string" ? b[key].trim() : undefined);
  const op = str("op") ?? "";
  if (!Object.hasOwn(STEP_DONE, op)) return "unknown step change";
  if (!wasSent(job)) return "this application was not sent";
  const kind = STEP_KINDS.find(k => k === b["kind"]);
  if (op === "add") {
    const title = str("title") ?? "";
    if (!kind || !title) return "a step needs a kind and a title";
    addStep(job, { kind, title, due_at: str("due") || null, link: str("link") || null, detail: str("detail") || null, source: "user" });
    logEvent("user", `step added: ${title}`, job.id);
    return null;
  }
  const step = typeof b["step"] === "number" ? stepOf(job.id, b["step"]) : null;
  if (!step) return "no such step on this application";
  if (op === "remove") removeStep(step.id);
  else if (op === "done") changeStep(step.id, { state: "done", note: str("note") ?? null });
  else if (op === "book") {
    const at = str("at");
    if (!at) return "the booked time is required";
    changeStep(step.id, { state: "scheduled", scheduled_at: at });
  } else if (op === "todo") changeStep(step.id, { state: "todo" });
  else if (op === "cancel") changeStep(step.id, { state: "cancelled" });
  else {
    const title = str("title");
    if (title === "") return "a step needs a title";
    changeStep(step.id, {
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(b["due"] !== undefined ? { due_at: str("due") || null } : {}),
      ...(b["link"] !== undefined ? { link: str("link") || null } : {}),
      ...(b["detail"] !== undefined ? { detail: str("detail") || null } : {}),
    });
  }
  logEvent("user", `step ${STEP_DONE[op]}: ${step.title}`, job.id);
  return null;
}

function resumeState(): ResumeState {
  const imp = importState();
  const notes = readProfileFile("resume-notes.md");
  return {
    stock: stockResume(),
    import: { ...imp, steps: importSteps(imp) },
    notes: { example: isExample("resume-notes.md"), empty: !notes.trim() },
    pdfName: PDF_NAME,
    main: MAIN,
    limits: { files: MAX_FILES, bytes: MAX_BYTES },
  };
}
const readProfileFile = (name: string) => {
  const file = profilePath(name);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

const pdf = async (file: string) =>
  (await Bun.file(file).exists())
    ? new Response(Bun.file(file), {
        headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="${PDF_NAME}"`, "cache-control": "no-store" },
      })
    : fail("no resume", 404);
const png = (file: string, page: number) => {
  const image = pagePng(file, page);
  return image ? new Response(image, { headers: { "content-type": "image/png", "cache-control": "no-store" } }) : fail("no such page", 404);
};

export function createHandler(scheduler: Scheduler) {
  return async function handle(req: Request): Promise<Response> {
    const refused = refusal(req);
    if (refused) return fail(refused, 403);
    const url = new URL(req.url);
    const path = url.pathname;
    const body = async () => (await req.json().catch(() => ({}))) as Record<string, unknown>;

    const page = await serveUi(path);
    if (page) return page;
    if (path === "/api/state") return json(state(scheduler));
    if (path === "/api/summary") return json(summary(scheduler));
    if (path === "/api/stats") return json(cachedStats());
    // Tokens by stage and model over the last `days` days (default 7), as each worker's CLI reported them.
    if (path === "/api/usage") return json(usageSince(Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 7))));
    if (path === "/api/activity") return json(activity(url));
    if (path === "/api/jobs" && req.method === "GET") {
      const view = url.searchParams.get("view");
      if (!isListView(view)) return fail("view must be one of review, pipeline, applications, held, rejected");
      const p = url.searchParams;
      return json(
        listJobs({
          view,
          group: p.get("group"),
          q: p.get("q"),
          filters: p.getAll("filter"),
          sort: p.get("sort"),
          offset: Number(p.get("offset")) || 0,
          limit: Number(p.get("limit")) || 50,
          focus: Number(p.get("focus")) || null,
        }),
      );
    }

    if (path === "/api/blockers" && req.method === "GET") return json({ blockers: listBlockers() } satisfies BlockersResult);
    if (path === "/api/questions" && req.method === "GET") return json({ groups: listQuestionGroups() });
    const answerMatch = /^\/api\/questions\/([^/]+)\/answer$/.exec(path);
    if (answerMatch && req.method === "POST") {
      const { answer, scope } = await body();
      if (typeof answer !== "string" || !answer.trim()) return fail("answer text required");
      if (scope !== "application" && scope !== "bank") return fail("scope must be application or bank");
      try {
        const { jobIds } = answerGate(decodeURIComponent(answerMatch[1] ?? ""), answer.trim(), scope);
        logEvent("user", `Answered question (${scope}); queued applications: ${jobIds.join(", ")}`);
        scheduler.pump();
        return json({ ok: true, jobIds });
      } catch (err) {
        return fail(err instanceof Error ? err.message : "gate cannot accept this answer", 409);
      }
    }
    if (path === "/api/digest/status" && req.method === "GET") return json(digestStatus());
    if (path === "/api/digest/send" && req.method === "POST") {
      try {
        return json(await sendQuestionDigest({ force: true }));
      } catch (err) {
        return fail(err instanceof Error ? err.message : "digest delivery failed", 502);
      }
    }

    if (path === "/api/stream") {
      let off: (() => void) | undefined;
      let timer: Timer;
      return new Response(
        new ReadableStream({
          start(ctrl) {
            let dirty = false;
            off = onChange(() => (dirty = true));
            timer = setInterval(() => {
              ctrl.enqueue(dirty ? "data: change\n\n" : ": ping\n\n");
              dirty = false;
            }, 1000);
          },
          cancel() {
            off?.();
            clearInterval(timer);
          },
        }),
        { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
      );
    }

    const jobMatch = /^\/api\/jobs\/(\d+)(\/[\w./]+)?$/.exec(path);
    if (jobMatch) {
      const job = getJob(Number(jobMatch[1]));
      if (!job) return fail("no such job", 404);
      const sub = jobMatch[2];
      if (!sub) {
        return json(jobDetail(scheduler, job));
      }
      const briefMatch = /^\/steps\/(\d+)\/brief$/.exec(sub);
      if (briefMatch && req.method === "POST") {
        const step = stepOf(job.id, Number(briefMatch[1]));
        if (!step || !takesBrief(step)) return fail("no such interview step on this application", 404);
        if (!wasSent(job)) return fail("this application was not sent", 409);
        clearBrief(step.id);
        void scheduler.interviewPrep();
        return json({ ok: true });
      }
      if (sub === "/ats") {
        try {
          const report = scoreJob({ ...job, description: shownDescription(job) });
          return report ? json(report) : fail("no resume yet", 404);
        } catch (e) {
          return fail(errorMessage(e), 500);
        }
      }
      if (sub === "/resume.pdf") {
        const file = Bun.file(resumeFiles(job.id, job.resume_sha).pdf);
        return (await file.exists())
          ? new Response(file, { headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="${PDF_NAME}"` } })
          : fail("no resume yet", 404);
      }
      if (sub === "/resume.png") {
        const file = resumeFiles(job.id, job.resume_sha).pdf;
        if (!existsSync(file)) return fail("no resume yet", 404);
        const image = pagePng(file);
        return image
          ? new Response(image, { headers: { "content-type": "image/png", "cache-control": "max-age=300" } })
          : fail("could not render the resume", 500);
      }
      if (sub === "/gate.png") {
        const file = Bun.file(join(jobDir(job.id), "gate.png"));
        return (await file.exists())
          ? new Response(file, { headers: { "content-type": "image/png", "cache-control": "no-store" } })
          : fail("no screenshot", 404);
      }
      if (sub === "/action" && req.method === "POST") {
        const { action, text, gateId, seen } = await body();
        // Approving a submission or a manual step must name the gate on screen, like an approval names its resume.
        if (action === "respond" && gateId === undefined && typeof text === "string" && text.trim() === "approve") return fail(PAGE_EXPIRED, 409);
        if (action === "respond" && gateId !== undefined && (typeof gateId !== "string" || getOpenGate(job.id)?.id !== gateId))
          return fail("this gate is no longer open; reload the application", 409);
        if (
          action === "confirmed_not_submitted" &&
          (typeof gateId !== "string" || getOpenGate(job.id)?.kind !== "submission_ambiguous" || getOpenGate(job.id)?.id !== gateId)
        )
          return fail("inspect the current ambiguous submission before resolving it; this gate has changed", 409);
        try {
          const err = jobAction(
            scheduler,
            job,
            typeof action === "string" ? action : "",
            typeof text === "string" ? text.trim() : "",
            typeof seen === "string" ? seen : undefined,
          );
          return err ? fail(err, 409) : json({ ok: true });
        } catch (err) {
          return fail(err instanceof Error ? err.message : "job action failed", 409);
        }
      }
      if (sub === "/prep-note" && req.method === "POST") {
        const err = scheduler.writePrepNote(job, jobSteps(job.id));
        return err ? fail(err, 409) : json({ ok: true });
      }
      if (sub === "/steps" && req.method === "POST") {
        try {
          const err = stepAction(job, await body());
          return err ? fail(err, 409) : json({ ok: true });
        } catch (err) {
          return fail(err instanceof Error ? err.message : "step change failed", 409);
        }
      }
      if (sub === "/browser" && req.method === "POST") {
        const { action, gateId } = await body();
        if (typeof gateId !== "string" || !gateId || (action !== "reserve" && action !== "release"))
          return fail("action (reserve or release) and gateId are required", 400);
        try {
          if (action === "reserve") await scheduler.reserveBrowser(job.id, gateId);
          else scheduler.releaseBrowser(job.id, gateId);
          return json({ ok: true });
        } catch (err) {
          return fail(err instanceof Error ? err.message : "browser reservation failed", 409);
        }
      }
      if (sub === "/recover" && req.method === "POST") {
        const { gateId } = await body();
        if (typeof gateId !== "string" || !gateId) return fail("gateId is required", 400);
        const open = getOpenGate(job.id);
        if (open?.id !== gateId) return fail("this gate is no longer open; reload the application", 409);
        if (open.kind !== "manual" && open.kind !== "submission_ambiguous") return fail("only manual handoffs and ambiguous submissions can be recovered", 400);
        const checkpoint = readCheckpoint(job.id);
        if (!checkpoint) return fail("recovery requires a saved browser checkpoint", 400);
        if (scheduler.activeFillSession(job.id)) return fail("an active worker is already running for this application", 409);
        try {
          scheduler.scheduleRecovery(job.id, gateId);
          return json({ ok: true });
        } catch (err) {
          return fail(err instanceof Error ? err.message : "recovery failed", 409);
        }
      }
    }

    if (path === "/api/jobs" && req.method === "POST") {
      const { url: jobUrl, company, title } = await body();
      if (typeof jobUrl !== "string" || !/^https?:\/\//.test(jobUrl)) return fail("a posting URL is required");
      const posting = URL.parse(jobUrl);
      if (!posting) return fail("a valid posting URL is required");
      const text = (value: unknown) => (typeof value === "string" ? value : "");
      const id = insertJob(
        {
          url: jobUrl,
          source: "manual",
          company: text(company) || posting.hostname,
          title: text(title) || UNTITLED,
          location: null,
          description: null,
        },
        "triaged",
      );
      if (!id) return json({ error: "already known", id: knownJobId(jobUrl) }, 409);
      scheduler.pump();
      return json({ id });
    }

    if (path === "/api/run" && req.method === "POST") {
      const { what } = await body();
      if (what === "scan" || what === "discover") {
        const bad = profileProblems(["targets.md"]);
        if (bad.length) return fail("fill in profile/targets.md first");
        void scheduler.scan({ discover: what === "discover" });
      } else if (what === "release_held") {
        const n = releaseHeldJobs();
        logEvent("user", `released ${n} held jobs for re-triage`);
        void scheduler.scan();
      } else if (what === "release_targets") {
        const n = releaseTargetHolds();
        logEvent("user", `released ${n} jobs held at target employers for re-triage`);
        void scheduler.scan();
      } else if (what === "track") void scheduler.track();
      else return fail("unknown run target");
      return json({ ok: true });
    }

    if (path === "/api/setup" && req.method === "GET") {
      const refresh = url.searchParams.has("refresh");
      return json(setupStatus(await modelCatalog(refresh), refresh));
    }

    if (path === "/api/models" && req.method === "GET")
      return json({ catalog: await modelCatalog(url.searchParams.has("refresh")), stages: stageModels(), localConfig: LOCAL_CONFIG } satisfies ModelsResult);
    const modelMatch = /^\/api\/models\/(\w+)$/.exec(path);
    if (modelMatch && req.method === "PUT") {
      const stage = modelMatch[1];
      if (!isModelStage(stage)) return fail("unknown stage", 404);
      const { model } = await body();
      if (model !== null && (typeof model !== "string" || !model.trim() || /\s/.test(model.trim())))
        return fail("model must be a model name, or null for omp's default");
      try {
        setModel(stage, model === null ? null : model.trim());
      } catch (err) {
        return fail(errorMessage(err), 409);
      }
      logEvent("user", `${stage} model set to ${model ?? "omp's default"}`);
      return json({ ok: true });
    }

    if (path === "/api/settings" && req.method === "GET") return json(settingsState() satisfies SettingsResult);
    if (path === "/api/settings" && req.method === "PUT") {
      const { path: key, value, reset } = await body();
      if (!Array.isArray(key) || !key.length || !key.every(k => typeof k === "string" && /^\w+$/.test(k))) return fail("path must name a setting");
      if (reset !== true && value === undefined) return fail("send a value, or reset: true for config.yml's");
      const setting = key.join(".");
      if (setting === "publicUrl") {
        const host = new URL(req.url).hostname;
        const next = reset === true ? (readBase() as Record<string, unknown>)["publicUrl"] : value;
        const nextHost = typeof next === "string" && URL.canParse(next) ? new URL(next).hostname : null;
        if (!LOOPBACK.has(host) && nextHost !== host)
          return fail(
            `you reach the app as ${host}: a public address under another name would lock this page out. Change it from this machine (localhost)`,
            409,
          );
      }
      let saved: { restart: boolean };
      try {
        saved = setSetting(key as string[], reset === true ? undefined : value);
      } catch (err) {
        return fail(errorMessage(err), 409);
      }
      const secret =
        setting === "outreach.hunterKey" || (setting === "outreach" && value !== null && typeof value === "object" && Object.hasOwn(value, "hunterKey"));
      const change = reset === true ? "reset to config.yml's" : secret ? "set" : `set to ${JSON.stringify(value)}`;
      logEvent("user", `setting ${setting} ${change}${saved.restart ? " (from the next restart)" : ""}`);
      return json({ ok: true, ...saved });
    }

    if (path === "/api/resume" && req.method === "GET") return json(resumeState());
    if (path === "/api/resume/stock.pdf") return pdf(stockPdf());
    if (path === "/api/resume/draft.pdf") return pdf(draftPdf());
    if (path === "/api/resume/stock.png" || path === "/api/resume/draft.png") {
      if (path === "/api/resume/stock.png") stockResume();
      return png(path.endsWith("stock.png") ? stockPdf() : draftPdf(), Math.max(1, Number(url.searchParams.get("page")) || 1));
    }
    if (path === "/api/resume/example" && req.method === "POST") {
      if (existsSync(STOCK_MAIN)) return fail("there is already a stock resume", 409);
      const example = readFileSync(join(RESUME_DIR, "main.example.typ"), "utf8");
      writeFileSync(STOCK_MAIN, `// ${PLACEHOLDER}: replace every detail below with your own, then delete this line.\n${example}`);
      logEvent("user", `started ${MAIN} from the example resume`);
      return json({ ok: true });
    }
    const importMatch = /^\/api\/resume\/import(?:\/(\w+))?$/.exec(path);
    if (importMatch && req.method === "POST") {
      const op = importMatch[1] ?? "start";
      let err: string | null;
      if (op === "start") {
        if (Number(req.headers.get("content-length") ?? Infinity) > MAX_BYTES + 1024 * 1024) return fail("the files are too large", 413);
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the body is bounded above and comes from the app's own page
        const form = await req.formData().catch(() => null);
        if (!form) return fail("send the files as a form");
        const files = form.getAll("files").flatMap(f => (typeof f === "string" || !f.size ? [] : [f]));
        const note = form.get("note");
        err = await beginImport(files, typeof note === "string" ? note : "");
        if (!err) void scheduler.importResume();
      } else if (op === "revise") {
        const { feedback } = await body();
        err = reviseImport(typeof feedback === "string" ? feedback : "");
        if (!err) void scheduler.importResume();
      } else if (op === "accept") {
        const { notes } = await body();
        err = acceptImport(notes !== false);
        if (!err) scheduler.pump();
      } else if (op === "discard") err = discardImport();
      else if (op === "cancel") err = scheduler.cancelImport() ? null : "no import is running";
      else return fail("not found", 404);
      return err ? fail(err, 409) : json({ ok: true });
    }

    // Referral outreach (src/outreach.ts). Nothing here sends a message or reaches LinkedIn.
    if (path === "/api/referrals" && req.method === "GET") return json(referralsState());
    if (path === "/api/referrals/stats" && req.method === "GET") return json(statsState());
    if (path === "/api/referrals/checked" && req.method === "POST") {
      const checked = setAnswersChecked(await body());
      return typeof checked === "string" ? fail(checked) : json(checked);
    }
    if (path === "/api/referrals/jobs" && req.method === "GET") return json({ jobs: jobOptions(url.searchParams.get("company") ?? "") });
    if (path === "/api/referrals/contacts" && req.method === "POST") {
      const added = addContact(await body());
      return typeof added === "string" ? fail(added, 409) : json(added);
    }
    const contactMatch = /^\/api\/referrals\/contacts\/(\d+)$/.exec(path);
    if (contactMatch && req.method === "POST") {
      const err = changeContact(Number(contactMatch[1]), await body());
      return err ? fail(err, err === "no such contact" ? 404 : 409) : json({ ok: true });
    }
    if (path === "/api/referrals/import" && req.method === "POST") {
      // Only the app's own pages may post here (refusal), and the size is checked before the body is read.
      if (Number(req.headers.get("content-length") ?? Infinity) > REFERRAL_EXPORT_BYTES) return fail("the file is too large", 413);
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- the body is bounded above and comes from the app's own page
      const form = await req.formData().catch(() => null);
      const file = form?.get("file");
      if (!file || typeof file === "string" || !file.size) return fail("send the export as a form with one file");
      const modified = Number(form?.get("modified"));
      try {
        return json(importLinkedInExport(file.name, new Uint8Array(await file.arrayBuffer()), Number.isFinite(modified) && modified > 0 ? modified : null));
      } catch (err) {
        return fail(errorMessage(err), 422);
      }
    }
    if (path === "/api/referrals/mail" && req.method === "POST") {
      try {
        return json(await syncReferralMail());
      } catch (err) {
        return fail(errorMessage(err), 502);
      }
    }

    // Early outreach (src/outreach-leads-api.ts). Nothing here sends anything.
    if (path === "/api/outreach" && req.method === "GET") return json(outreachState());
    const personMatch = /^\/api\/outreach\/people\/(\d+)$/.exec(path);
    if (personMatch && req.method === "POST") {
      const err = changePerson(Number(personMatch[1]), await body());
      return err ? fail(err, err === "no such person" ? 404 : 400) : json({ ok: true });
    }
    const dropMatch = /^\/api\/outreach\/leads\/(\d+)\/drop$/.exec(path);
    if (dropMatch && req.method === "POST") {
      const err = dropLead(Number(dropMatch[1]));
      return err ? fail(err, 404) : json({ ok: true });
    }
    if (path === "/api/outreach/run" && req.method === "POST") {
      if (scheduler.isRunning("outreach")) return fail("the scout is running already", 409);
      void scheduler.outreach();
      return json({ ok: true });
    }
    if (path === "/api/outreach/mail" && req.method === "POST") {
      try {
        return json(await syncOutreachMail());
      } catch (err) {
        return fail(errorMessage(err), 502);
      }
    }

    const profileMatch = /^\/api\/profile\/([\w.-]+)$/.exec(path);
    if (profileMatch) {
      const name = profileMatch[1] ?? "";
      if (!PROFILE_FILES.includes(name)) return fail("unknown profile file", 404);
      const file = profilePath(name);
      if (req.method === "PUT") {
        const { text, base } = await body();
        if (typeof text !== "string" || typeof base !== "string") return fail("this page is out of date; reload it, then make the change again", 409);
        // The app writes to these files too (kept answers, boards it found): an edit of an older copy would undo that.
        if (base !== readProfileFile(name).replace(/^\uFEFF/, ""))
          return fail(`${name} has changed since you started editing. Copy your changes, press Cancel, and make them again on the current version`, 409);
        try {
          PROFILE_CHECKS[name]?.(text);
        } catch (err) {
          return fail(`Not saved: ${errorMessage(err)}`);
        }
        writeFileSync(file, text);
        logEvent("user", `edited profile/${name}`);
        scheduler.pump();
        return json({ ok: true });
      }
      return new Response(readProfileFile(name), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    const slot = Math.min(Math.max(0, Number(url.searchParams.get("browser")) || 0), browserCount() - 1);
    if (path === "/api/browser/tabs") return json(await tabs(slot));
    if (path === "/api/browser/screenshot") {
      const png = await screenshot(slot, url.searchParams.get("tab") ?? undefined);
      return png ? new Response(png, { headers: { "content-type": "image/png", "cache-control": "no-store" } }) : fail("browser not running", 404);
    }

    if (path === "/oauth/start") {
      try {
        return Response.redirect(gmail.authUrl());
      } catch (err) {
        return fail(errorMessage(err));
      }
    }
    if (path === "/oauth/callback") {
      const code = url.searchParams.get("code");
      if (!code) return fail(url.searchParams.get("error") ?? "no code returned");
      try {
        await gmail.exchangeCode(code, url.searchParams.get("state"));
        logEvent("system", `Gmail connected: ${gmail.gmailStatus().address}`);
        return Response.redirect("/#settings");
      } catch (err) {
        return fail(errorMessage(err), 500);
      }
    }

    return fail("not found", 404);
  };
}

export function main() {
  const seeded = seedProfile();
  if (seeded.length) logEvent("system", `Copied the example ${seeded.join(", ")} into profile/: fill them in on the Profile page`);
  const scheduler = new Scheduler();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: config.port,
    idleTimeout: 0,
    fetch: createHandler(scheduler),
  });
  // Once the port is open: it looks for programs, which can take a while on a busy machine.
  void modelCatalog();
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      scheduler.stop();
      killAllWorkers();
      process.exit(0);
    });
  for (let slot = 0; slot < browserCount(); slot++) startCdpProxy(slot);
  scheduler.start();
  console.log(`auto-apply running at http://127.0.0.1:${server.port}`);
}

if (import.meta.main) main();
