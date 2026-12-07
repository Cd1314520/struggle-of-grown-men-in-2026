// The host tools a fill worker is given. Each one acts for the session it was built for and for
// nothing else: once that session no longer owns the application, every tool refuses.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { finishPasswordReset, newPassword, normalizeTenantDomain, resolveAccount, startPasswordReset } from "./accounts";
import { config, jobDir, sendsOwnLetter } from "./config";
import { CAUSE_GUIDE, jobBlockers, recordBlocker, WORKER_CAUSES } from "./blockers";
import { connectTab } from "./cdp-tab";
import { companyWords, squash } from "./company-key";
import type { JobBrowser, SubmitPostRecord } from "./chrome";
import { db, logEvent, moveJob, notifyJobChange, type Job } from "./db";
import { errorMessage } from "./errors";
import { fillPhase, isAmbiguous, isSubmitting, refuseSubmit, rememberMail, resetFillPhase, takeMail } from "./fill-state";
import {
  checkpointFrom,
  confirmSubmission,
  endSession,
  navigationFields,
  ownsFill,
  parkFill,
  stopFailedFill,
  type FillRuntime,
  type FillSession,
} from "./fill-session";
import { prefill } from "./prefill";
import { arg, S, schema, type HostTool, type ToolArgs } from "./worker";
import {
  cancelJobGates,
  evidenceProblem,
  findStoredAnswer,
  nextQueuedQuestion,
  queueQuestion,
  QUESTION_REASONS,
  postingMismatch,
  recordCheckpoint,
  resolveAmbiguityWithEvidence,
  type AmbiguityEvidence,
  approvedCoverLetter,
  saveCoverLetter,
  type GateInput,
} from "./questions";
import { to } from "./status";
import { archiveMail, gmailTools, type ReadMail } from "./worker-tools";

const tenantOf = (domain: string): string | { error: string } => {
  try {
    return normalizeTenantDomain(domain);
  } catch (err) {
    return { error: JSON.stringify({ error: "invalid_domain", message: errorMessage(err) }) };
  }
};

const onLever = (url: string) => {
  try {
    return /(^|\.)lever\.co$/.test(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
};

const STALE_WORKER = "ERROR: stale or parked fill worker; no action recorded.";

export interface FillContext {
  job: Job;
  session: FillSession;
  mailbox: string;
  // A verification worker only finds out whether an authorized submit went through; it never submits.
  isVerification: boolean;
  jobBrowser: JobBrowser;
}

// Settles an ambiguous submit from what the verification worker observed, or parks it again.
async function verifyStatus(rt: FillRuntime, ctx: FillContext, args: ToolArgs): Promise<string> {
  const { job, session, isVerification } = ctx;
  if (!isVerification) return "ERROR: verify_status is only available during verification mode.";
  const outcome = arg.str(args, "outcome");
  const evidence = (arg.optStr(args, "evidence") ?? "").trim();
  if (evidence.length < 5) return "ERROR: detailed evidence text is required (minimum 5 characters).";

  if (outcome === "unresolved") {
    const cp = await checkpointFrom(rt, session, args).catch(() => session.checkpoint);
    return await parkFill(
      rt,
      session,
      {
        kind: "submission_ambiguous",
        text: `Verification inconclusive: ${evidence}`,
        context: evidence,
      },
      cp,
    );
  }

  const source = (arg.optStr(args, "source") ?? "") as AmbiguityEvidence["source"];
  const status = (arg.optStr(args, "status") ?? "") as AmbiguityEvidence["status"];
  const reqId = (arg.optStr(args, "requisition_id") ?? "").trim();
  const messageId = (arg.optStr(args, "message_id") ?? "").trim();
  const jobTitle = (arg.optStr(args, "job_title") ?? "").trim();
  if (!reqId) return "ERROR: exact non-empty requisition_id is required for verified resolution.";
  if (outcome !== "submitted" && outcome !== "not_submitted" && outcome !== "closed") return "ERROR: invalid outcome.";
  const problem =
    evidenceProblem(outcome, { source, status, messageId }) ?? (outcome === "closed" ? null : postingMismatch(job, { requisitionId: reqId, jobTitle }));
  if (problem) return `ERROR: ${problem} Leave this application for a person (outcome unresolved) unless the evidence names this exact posting.`;
  const cp = await checkpointFrom(rt, session, args);

  if (outcome === "submitted") {
    resolveAmbiguityWithEvidence(job.id, "submitted", {
      notes: `Verified submitted: ${evidence}`,
      requisitionId: reqId,
      jobTitle,
      source,
      status,
      ...(messageId ? { messageId } : {}),
      checkpoint: cp,
    });
    endSession(session, "verified as submitted");
    await session.handle?.done;
    return "Recorded: Application verified as submitted. Worker exiting.";
  }

  if (outcome === "closed") {
    resolveAmbiguityWithEvidence(job.id, "closed", {
      notes: `Verified posting closed with no submission: ${evidence}`,
      requisitionId: reqId,
      jobTitle,
      source,
      status,
      checkpoint: cp,
    });
    endSession(session, "verified as closed");
    await session.handle?.done;
    return "Recorded: Posting verified closed with no submission. Worker exiting.";
  }

  resolveAmbiguityWithEvidence(job.id, "not_submitted", {
    notes: `Verified unsubmitted draft: ${evidence}`,
    requisitionId: reqId,
    jobTitle,
    source,
    status,
    checkpoint: cp,
  });
  endSession(session, "verified as not submitted; draft requeued");
  await session.handle?.done;
  return "Recorded: Ambiguity resolved. Verified draft queued for normal fill with fresh confirm_submit required.";
}

// What a form may require that the candidate does not give, so the application is dropped instead of parked.
const SKIPPED_FOR = {
  cover_letter: "a cover letter",
  references: "references",
  recording: "a recording the candidate must make",
  own_work: "work the candidate must produce",
  phone_code: "a code sent to the candidate's phone",
  personal_login: "a personal account the candidate must sign in to",
  hcaptcha: "an hCaptcha this machine cannot pass",
  employer_limit: "an employer application rate limit",
  posting_changed: "a posting whose role or requirements no longer match the approved job",
  broken_form: "a broken employer form that cannot be submitted",
  direct_only: "direct manual submission by the applicant",
  coursework: "completed coursework the candidate does not have",
};
const SKIP_GUIDE =
  "What the form requires. cover_letter and references: as the task says. " +
  "recording: a video or audio recording of the candidate. " +
  "own_work: a portfolio file, work sample or take-home the candidate has not supplied, or an answer the employer says must be written without AI that the candidate has not written (one in resumeContext.answers or the answer bank is theirs: enter it). " +
  "phone_code: a code texted or phoned to the candidate, or an authenticator app, with no email alternative. " +
  "personal_login: signing in to a personal account you have no credentials for (Google, LinkedIn, Microsoft, Apple). " +
  "hcaptcha: a form on jobs.lever.co, whose hCaptcha rejects every submit from this machine. Lever only: a CAPTCHA anywhere else that rejects every honest attempt goes to need_manual with cause blocked. " +
  "employer_limit: the employer rejected submission because of an application frequency limit (e.g. 'may not apply more than N times in 30 days'). " +
  "posting_changed: the exact URL now shows a materially different job title or seniority/requirements than the approved job. " +
  "broken_form: the employer's own form is broken (e.g. required dropdown has invalid/unrelated options that make valid submission impossible). " +
  "direct_only: the posting explicitly forbids third-party/automated submission (for practice auto-approved jobs; for user-approved jobs park needs_you instead). " +
  "coursework: completed coursework the form makes a condition of applying and the answer bank says the candidate lacks.";
const SKIPPED_AFTER_SUBMIT = ["own_work", "phone_code", "hcaptcha", "employer_limit", "broken_form"];

const SUBMIT_DOM_INSPECT = String.raw`(() => {
  const clean = s => (s || "").replace(/\s+/g, " ").trim();
  const visible = el => {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const errors = [];
  const seenErr = new Set();
  const pushErr = t => {
    const c = clean(t).slice(0, 180);
    if (c && !seenErr.has(c) && errors.length < 8) { seenErr.add(c); errors.push(c); }
  };
  for (const el of document.querySelectorAll('[role="alert"], [aria-live="assertive"], [class*="error" i], [class*="invalid" i]')) {
    if (!visible(el) || el.querySelector("input, textarea, select")) continue;
    const txt = clean(el.innerText || el.textContent);
    if (txt && txt.length <= 240) pushErr(txt);
  }
  for (const el of document.querySelectorAll('input:invalid, textarea:invalid, select:invalid, [aria-invalid="true"]')) {
    if (!visible(el)) continue;
    const lbl = clean((el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute("aria-label") || el.name || el.id || el.placeholder);
    const msg = el.validationMessage || "invalid";
    pushErr((lbl ? lbl + ": " : "") + msg);
  }
  const submitButtons = [];
  for (const btn of document.querySelectorAll('button, input[type="submit"], [role="button"]')) {
    if (!visible(btn)) continue;
    const label = clean(btn.innerText || btn.value || btn.getAttribute("aria-label"));
    if (!/\b(submit|apply|send application|complete application)\b/i.test(label) || label.length > 60) continue;
    const r = btn.getBoundingClientRect();
    const cx = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
    const cy = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
    const hit = document.elementFromPoint(cx, cy);
    const obscured = !!(hit && hit !== btn && !btn.contains(hit) && !hit.contains(btn));
    submitButtons.push({
      label,
      disabled: !!btn.disabled || btn.getAttribute("aria-disabled") === "true",
      in_viewport: r.top >= 0 && r.bottom <= innerHeight,
      obscured_by: obscured ? clean((hit.tagName || "") + " " + String(hit.className || "").slice(0, 40) + " " + (hit.innerText || "").slice(0, 80)) : null,
    });
    if (submitButtons.length >= 4) break;
  }
  const captchaFrames = [];
  for (const f of document.querySelectorAll("iframe")) {
    const src = f.getAttribute("src") || "";
    const title = f.getAttribute("title") || "";
    if (!/recaptcha|hcaptcha|turnstile|cloudflare|arkose|funcaptcha|captcha/i.test(src + " " + title)) continue;
    let host = "";
    try { host = new URL(src, location.href).host; } catch {}
    captchaFrames.push({ host, title: clean(title).slice(0, 80), visible: visible(f) });
  }
  const cookieBanners = [];
  for (const el of document.querySelectorAll('[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [id*="onetrust" i], [class*="onetrust" i]')) {
    if (!visible(el)) continue;
    const st = getComputedStyle(el);
    if (!["fixed", "sticky"].includes(st.position)) continue;
    const accept = [...el.querySelectorAll('button, a, [role="button"]')].find(b => visible(b) && /\b(accept|agree|allow|ok|close|got it|continue)\b/i.test(clean(b.innerText)));
    cookieBanners.push({
      text: clean(el.innerText).slice(0, 120),
      dismiss_button: accept ? clean(accept.innerText).slice(0, 40) : null,
    });
    if (cookieBanners.length >= 2) break;
  }
  return {
    url: location.origin + location.pathname,
    validation_errors: errors,
    submit_buttons: submitButtons,
    captcha_frames: captchaFrames,
    cookie_banners: cookieBanners,
  };
})()`;

function definiteSubmitRejection(posts: SubmitPostRecord[]): string | null {
  if (!posts.length) return null;
  const succeeded = posts.some(p => p.status !== null && p.status >= 200 && p.status < 300 && !p.bodyError);
  if (succeeded) return null;
  const failed = posts.find(p => (p.status !== null && p.status >= 400) || p.errorText !== null || p.bodyError !== null);
  if (!failed) return null;
  const why = failed.status !== null ? `HTTP ${failed.status}` : (failed.errorText ?? "network error");
  return `${failed.method} ${failed.url} returned ${why}${failed.bodyError ? `: ${failed.bodyError}` : ""}`;
}

// Why a cover letter draft cannot go to the candidate as it is, or null.
export function coverLetterProblem(draft: string): string | null {
  const words = draft.split(/\s+/).filter(Boolean).length;
  if (words < 60) return `the draft has ${words} words; write a complete letter.`;
  if (words > 250) return `the draft has ${words} words; keep it under 250.`;
  if (/[\u2013\u2014]/.test(draft)) return "the draft uses an em or en dash; the writing rules forbid them.";
  return null;
}
// What stopped the application, so stops can be counted and looked at again by cause.
const causeParam = { type: "string", enum: WORKER_CAUSES, description: CAUSE_GUIDE };

const WHY_GUIDE =
  "Why you cannot answer this yourself. " +
  "agreement: an agreement or acknowledgement out of the ordinary, outside the terms rule. " +
  "fact_missing: a fact about the candidate that is in neither the candidate details nor the answer bank. " +
  "skill_not_on_resume: a skill, tool or experience question you cannot settle from the resume; rare, since these are answered from the resume. " +
  "free_text: a free-text question you cannot answer with a grounded, honest answer from the resume, the job description and the candidate details, or one the task says the candidate writes themselves. " +
  "sensitive_id: a Social Security number, date of birth or other ID number. " +
  "history_detail: employment or education detail the resume does not give, such as supervisors, an employer's phone number or exact dates. " +
  "other: none of these.";

const askUserFields = {
  question: S.str("The form question verbatim, not including options"),
  context: S.str(
    "Verbatim answer-relevant surrounding form/legal text and constraints. Put job IDs, navigation and fill progress in checkpoint fields, not here, unless materially required by this question. Never omit answer-relevant wording.",
  ),
  options: { type: "array", items: { type: "string" }, description: "All current choices verbatim and in order, or [] for free text" },
  why: { type: "string", enum: QUESTION_REASONS, description: WHY_GUIDE },
  missing: S.str("Optional: the candidate detail or answer bank entry that would settle this question, so the candidate can add it once"),
  more: { type: "boolean", description: "true when other unknown questions on this page are still to be asked: record this one and keep going" },
  ...navigationFields,
};

export function fillTools(rt: FillRuntime, ctx: FillContext): Record<string, HostTool> {
  const { job, session, mailbox, isVerification, jobBrowser } = ctx;
  const { slot } = session;
  // Mail opened while applying (codes, verification links) is archived once the application is in, but
  // only mail that names this employer: another posting's mail opened by mistake stays in the inbox.
  const employer = companyWords(job.company).join(" ");
  const onRead = (message: ReadMail) => {
    if (employer && ` ${squash(`${message.from} ${message.subject} ${message.body}`)} `.includes(` ${employer} `)) rememberMail(job.id, message.id);
  };
  // Where this application's tabs are now (the employer's site may have sent it on to its ATS); none when
  // CDP cannot list them.
  const tabUrls = async () => {
    const tabs = await (async () => rt.browser.tabs(slot))().catch(() => []);
    return tabs.filter(tab => jobBrowser.ownsTarget(tab.id)).map(tab => tab.url);
  };
  const tools: Record<string, HostTool> = {
    ...gmailTools({ onRead, shouldContinue: () => ownsFill(rt, session) }),
    application_tabs: {
      description: "Get actual CDP tab IDs and sanitized navigation URLs owned by this application. Other parked/manual drafts are inaccessible.",
      parameters: schema({}),
      handler: async () =>
        JSON.stringify(
          (await rt.browser.tabs(slot))
            .filter(tab => jobBrowser.ownsTarget(tab.id))
            .flatMap(tab => {
              const url = new URL(tab.url);
              return ["http:", "https:"].includes(url.protocol) ? [{ tab_id: tab.id, title: tab.title, url: `${url.origin}${url.pathname}` }] : [];
            }),
        ),
    },
    reopen_tab: {
      description:
        "Open a fresh blank tab inside this application's browser scope if the assigned tab closed unexpectedly before final submit (e.g. after clicking Apply Now or a popup link). Forbidden after final submit or during verification.",
      parameters: schema({}),
      handler: async () => {
        if (isVerification || isSubmitting(job.id)) return "ERROR: cannot reopen tab during verification or after final submission was authorized.";
        if (!rt.browser.openTab) return "ERROR: browser tab creation is unavailable in this environment.";
        const newTabId = await rt.browser.openTab(slot);
        if (!ownsFill(rt, session)) return STALE_WORKER;
        jobBrowser.admitTarget?.(newTabId);
        session.checkpoint = { ...session.checkpoint, tabId: newTabId, url: null, savedAt: new Date().toISOString() };
        recordCheckpoint(job.id, session.checkpoint);
        logEvent("auto", `Reopened lost application tab (${newTabId})`, job.id, "fill");
        return JSON.stringify({
          tab_id: newTabId,
          message: "Fresh application tab opened and admitted to scope. Attach/open it and resume from the posting or portal.",
        });
      },
    },
    clear_origin_session: {
      description:
        "Clear cookies and browser storage ONLY for the exact origin currently open in `tab_id`. Use when a portal gets stuck in a sign-in or unexpected sign-out loop. Forbidden after final submit or during verification.",
      parameters: schema({ tab_id: S.str("Exact CDP tab id from application_tabs") }),
      handler: async args => {
        if (isVerification || isSubmitting(job.id)) return "ERROR: cannot clear site session during verification or after final submission was authorized.";
        const tabId = arg.str(args, "tab_id");
        if (!jobBrowser.ownsTarget(tabId)) return "ERROR: tab is outside this application's browser scope.";
        if (!rt.browser.clearOriginSession) return "ERROR: clearing site session is unavailable in this environment.";
        const { origin } = await rt.browser.clearOriginSession(slot, tabId);
        logEvent("auto", `Cleared stale site session for ${origin}`, job.id, "fill");
        return JSON.stringify({
          cleared: true,
          origin,
          message: "Cleared cookies and storage for this origin only. Reload or navigate back to sign in fresh.",
        });
      },
    },
    inspect_submit: {
      description:
        "Inspect what happened after clicking Submit: returns every non-GET network request recorded since confirm_submit (sanitized URL, HTTP status, scrubbed error), plus visible validation errors, obscured submit buttons (e.g. cookie banners), and CAPTCHA frames on the page.",
      parameters: schema({ tab_id: S.str("Exact CDP tab id from application_tabs") }),
      handler: async args => {
        const tabId = arg.str(args, "tab_id");
        if (!jobBrowser.ownsTarget(tabId)) return "ERROR: tab is outside this application's browser scope.";
        const posts = session.submitWatch?.posts() ?? [];
        const rejection = definiteSubmitRejection(posts);
        let dom: unknown = null;
        let domError: string | null = null;
        try {
          const tab = await connectTab(jobBrowser.port, tabId);
          try {
            dom = await tab.evaluate(SUBMIT_DOM_INSPECT);
          } finally {
            tab.close();
          }
        } catch (err) {
          domError = errorMessage(err);
        }
        return JSON.stringify(
          {
            post_count: posts.length,
            observed_submit_rejection: rejection,
            submit_posts: posts,
            dom,
            ...(domError ? { dom_error: domError } : {}),
          },
          null,
          1,
        );
      },
    },
    checkpoint: {
      description: "Record navigation/draft identity after each page. This is NOT proof the ATS saved fields.",
      parameters: schema(navigationFields),
      handler: async args => (await checkpointFrom(rt, session, args), "Navigation checkpoint recorded; verify ATS persistence separately."),
    },
    get_account: {
      description:
        "Get the existing login, or with register:true credentials to sign up with. Those become the stored login once the site confirms the sign-up and you call password_reset_done with the returned candidate. A resumed application must use the same account.",
      parameters: schema(
        {
          domain: S.str("Site domain, e.g. acme.wd5.myworkdayjobs.com"),
          register: { type: "boolean", description: "Set true only if the site explicitly confirmed no existing account and registration is required" },
          password_min: S.int("With register: the shortest password the site's sign-up form accepts, when it states one"),
          password_max: S.int("With register: the longest password the site's sign-up form accepts, when it states one"),
        },
        ["domain"],
      ),
      handler: async args => {
        const domain = arg.str(args, "domain");
        const tenant = tenantOf(domain);
        if (typeof tenant !== "string") return tenant.error;
        // Only the login of this application's own site, never another employer's: its posting, its tabs, its
        // last checkpoint, or the tenant saved with it (a later page may drop SuccessFactors' company=).
        const tabs = await tabUrls();
        const { url: checkpointUrl, tenant: savedTenant } = session.checkpoint;
        const own = [job.url, ...(checkpointUrl ? [checkpointUrl] : []), ...(savedTenant ? [savedTenant] : []), ...tabs];
        if (!ownsFill(rt, session)) throw new Error("stale fill worker");
        if (!own.some(url => tenantOf(url) === tenant))
          return JSON.stringify({
            error: "domain_mismatch",
            message: `${tenant} is not the site of this application: give the domain of the page this application's tab is on.`,
          });
        const wantsRegister = args["register"] === true;
        if (wantsRegister && (isVerification || isAmbiguous(job.id))) {
          return JSON.stringify({
            existing: false,
            error: "registration_forbidden",
            message: "Account registration is forbidden in verification mode or while submission status is ambiguous.",
          });
        }
        const allowCreate = wantsRegister;
        const min = arg.optInt(args, "password_min"),
          max = arg.optInt(args, "password_max");
        return resolveAccount(domain, mailbox, allowCreate, { ...(min ? { min } : {}), ...(max ? { max } : {}) }, db);
      },
    },
    reset_password: {
      description:
        "Get a new password for this site's own password reset form, once its reset link or code has come by email. It is kept as a pending password; it becomes the login when you call password_reset_done with the candidate this returns.",
      parameters: schema(
        {
          domain: S.str("Site domain, exactly as for get_account"),
          password_min: S.int("The shortest password the reset form accepts, when it states one"),
          password_max: S.int("The longest password the reset form accepts, when it states one"),
        },
        ["domain"],
      ),
      handler: args => {
        const min = arg.optInt(args, "password_min"),
          max = arg.optInt(args, "password_max");
        const domain = tenantOf(arg.str(args, "domain"));
        if (typeof domain !== "string") return domain.error;
        const password = newPassword({ ...(min ? { min } : {}), ...(max ? { max } : {}) });
        const candidate = startPasswordReset(domain, password, mailbox, db);
        logEvent("auto", `Password reset started for ${domain}`, job.id, "fill");
        return JSON.stringify({ email: mailbox, password, candidate, saved: false });
      },
    },
    password_reset_done: {
      description:
        "Save the pending password (from reset_password, or from get_account register:true) as this site's login, once the site confirms it (the reset or the sign-up succeeded, or signing in with it works). Pass the candidate returned with that password: one handed out later in another round is refused. Do not call it when the reset or sign-up failed.",
      parameters: schema({
        domain: S.str("Site domain, exactly as given to reset_password or get_account"),
        candidate: S.str("The `candidate` (or `pending_candidate`) returned with the password you used"),
      }),
      handler: args => {
        const domain = tenantOf(arg.str(args, "domain"));
        if (typeof domain !== "string") return domain.error;
        let saved: string | null;
        try {
          saved = finishPasswordReset(domain, arg.str(args, "candidate"), mailbox, db);
        } catch (err) {
          saved = JSON.stringify({ saved: false, error: "save_failed", message: errorMessage(err) });
        }
        if (!saved) return "ERROR: no pending password for this domain: call reset_password first, and enter its password in the site's reset form.";
        const result = JSON.parse(saved) as { saved?: unknown; error?: unknown };
        if (result.saved !== true) {
          logEvent("error", `Password reset not saved for ${domain}: ${saved}`, job.id, "fill");
          // Another round's candidate, or one handed out for another mailbox: its own message says what to do,
          // and retrying it cannot help.
          if (result.error === "candidate_mismatch" || result.error === "email_mismatch") return saved;
          // The site may already have the new password: it stays pending, so the save can be tried again.
          return `ERROR: the new password was not saved: ${saved}. It is kept as pending: call password_reset_done again to retry.`;
        }
        logEvent("auto", `Password reset saved for ${domain}`, job.id, "fill");
        return saved;
      },
    },
    ask_user: {
      description:
        "Consult profile first; then get an exact scoped answer, or record the question. Every unknown question on the page goes in one batch: `more: true` records it and returns, the last one without `more` durably parks on all of them and terminates this worker.",
      parameters: schema(
        askUserFields,
        Object.keys(askUserFields).filter(key => key !== "missing"),
      ),
      handler: async args => {
        const options: unknown = args["options"];
        if (!Array.isArray(options) || !options.every((option): option is string => typeof option === "string"))
          return "ERROR: options must contain every current choice verbatim.";
        const why = arg.oneOf(args, "why", QUESTION_REASONS);
        const missing = arg.optStr(args, "missing")?.trim() || null;
        const input: GateInput = { kind: "question", text: arg.str(args, "question"), context: arg.str(args, "context"), options, why, missing };
        const last = args["more"] !== true;
        const answer = findStoredAnswer(job.id, input);
        // The page's last question may be one already answered; the ones queued before it still park the
        // application, and the next visit is handed this answer again.
        const queued = answer !== null && last ? nextQueuedQuestion(job.id) : null;
        if (answer !== null && !queued) return `Exact scoped candidate answer: ${answer}`;
        if (!ownsFill(rt, session)) throw new Error("stale fill worker");
        // A page that has just moved on fails the checkpoint: park at the last valid one rather than return an
        // error, since the queued questions are cleared when the application's next worker starts.
        if (queued) return parkFill(rt, session, queued, await checkpointFrom(rt, session, args).catch(() => session.checkpoint));
        queueQuestion(job.id, input);
        if (!last)
          return "Recorded. Leave this field blank, fill everything else you can on this page, and ask its other unknown questions; the last one without `more` parks the application on all of them.";
        return parkFill(rt, session, nextQueuedQuestion(job.id) ?? input, await checkpointFrom(rt, session, args));
      },
    },
    skip_application: {
      description:
        "Drop this application, unsubmitted, because it requires something the candidate does not give or this machine cannot do. Terminates the worker.",
      parameters: schema({
        requires: { type: "string", enum: Object.keys(SKIPPED_FOR), description: SKIP_GUIDE },
        note: S.str("The required field's label and the posting or form text that makes it required, or what the site showed"),
      }),
      handler: async args => {
        const requires = arg.oneOf(args, "requires", Object.keys(SKIPPED_FOR) as (keyof typeof SKIPPED_FOR)[]);
        const refused = fillPhase(job.id) === "submitting" && SKIPPED_AFTER_SUBMIT.includes(requires);
        if (isVerification || (isSubmitting(job.id) && !refused)) return "ERROR: an authorized or ambiguous submission cannot be skipped; report it as usual.";
        // Lever is the page being filled now (the application's current tab), not another tab or where it once was.
        const currentUrl = async () =>
          (await rt.browser.tabs(slot).catch(() => [])).filter(tab => tab.id === session.checkpoint.tabId && jobBrowser.ownsTarget(tab.id)).map(tab => tab.url);
        if (requires === "hcaptcha" && ![job.url, ...(await currentUrl())].some(onLever))
          return 'ERROR: requires "hcaptcha" is only for a form on jobs.lever.co. A CAPTCHA anywhere else that rejected every honest attempt is a block: call need_manual with cause "blocked" and what the challenge showed.';
        if (requires === "cover_letter" && config.coverLetters === "draft") return "ERROR: draft the letter with cover_letter instead of skipping.";
        const skipped = db.transaction(() => {
          // The tab list was awaited above: this session may no longer own the application.
          if (!ownsFill(rt, session)) return false;
          if (!moveJob(job.id, "filling", to.skipped(`requires ${SKIPPED_FOR[requires]}: ${arg.str(args, "note")}`), { quiet: true })) return false;
          cancelJobGates(job.id);
          resetFillPhase(job.id);
          return true;
        })();
        if (!skipped) return STALE_WORKER;
        notifyJobChange(job.id);
        endSession(session, "application skipped by the worker");
        return "Recorded: application skipped. Stop now.";
      },
    },
    ...(config.coverLetters === "draft" && {
      cover_letter: {
        description:
          "The form requires a cover letter. Returns the letter to enter for this application when there is one: the one the candidate approved, or your own draft where the task says it goes in without waiting. Otherwise parks the application on your draft for the candidate to edit and approve, and terminates this worker.",
        parameters: schema({
          field: S.str("The cover letter field's label, and whether it is a text box or an upload"),
          draft: S.str("Your complete draft letter, under 250 words"),
          ...navigationFields,
        }),
        handler: async args => {
          if (isVerification || isSubmitting(job.id)) return "ERROR: an authorized or ambiguous submission cannot park on a cover letter.";
          const approved = approvedCoverLetter(job.id);
          if (approved !== null)
            return `The candidate approved this letter (also saved as cover_letter.txt in this application's folder). Enter it exactly as written:\n\n${approved}`;
          const draft = arg.str(args, "draft").trim();
          const problem = coverLetterProblem(draft);
          if (problem) return `ERROR: ${problem} Rewrite the draft and call again.`;
          if (!ownsFill(rt, session)) throw new Error("stale fill worker");
          const input: GateInput = {
            kind: "cover_letter",
            text: `Cover letter: ${arg.str(args, "field")}`,
            context: `${job.company}, ${job.title}`,
            options: [draft],
          };
          // The candidate writes only the letters of the jobs they rate highest; this one goes in as drafted.
          if (sendsOwnLetter(job.score)) {
            saveCoverLetter(job.id, input, draft);
            writeFileSync(join(jobDir(job.id), "cover_letter.txt"), draft + "\n");
            logEvent(
              "auto",
              `Cover letter written by the agent and entered without waiting for review (score ${job.score ?? "none"}): ${draft}`,
              job.id,
              "fill",
            );
            return `Recorded (also saved as cover_letter.txt in this application's folder). Enter it exactly as written:\n\n${draft}`;
          }
          return parkFill(rt, session, input, await checkpointFrom(rt, session, args));
        },
      },
    }),
    confirm_submit: {
      description: "After re-observing all entered fields, authorize the one final click or durably park for review.",
      parameters: schema(
        {
          summary: S.str("Exact final entered values, every non-trivial answer and free text verbatim"),
          requisition_id: { type: "string", description: "The posting's job or requisition id as the page shows it, if it shows one" },
          ...navigationFields,
        },
        ["summary", ...Object.keys(navigationFields)],
      ),
      handler: async args => {
        if (isVerification) return "ERROR: verification workers are strictly forbidden from submitting or authorizing applications.";
        const requisitionId = arg.optStr(args, "requisition_id")?.trim();
        await checkpointFrom(rt, session, args, requisitionId || undefined);
        return confirmSubmission(rt, session, arg.str(args, "summary"));
      },
    },
    need_manual: {
      description:
        "Persist the blocker and draft checkpoint, then terminate the worker. The slot is reusable after exit; a human must explicitly reserve the browser before inspecting it.",
      parameters: schema(
        {
          cause: causeParam,
          reason: S.str("Blocking evidence and what the candidate needs to do"),
          not_submitted: S.str(
            "Only after final submit was authorized, and only when the site itself showed that the application was not sent: its message verbatim (a validation error, an error toast, a failed challenge with the form back). Leave out when you cannot tell.",
          ),
          ...navigationFields,
        },
        ["cause", "reason", ...Object.keys(navigationFields)],
      ),
      handler: async args => {
        const cause = arg.oneOf(args, "cause", WORKER_CAUSES);
        if (cause === "no_form" && !isSubmitting(job.id)) {
          return "ERROR: do not park no_form for the candidate. If the posting is closed/404/gone, call report_result with outcome 'closed'; if it is live with no online form (email/mail only), call report_result with outcome 'failed' and cause 'no_form'.";
        }
        const explicitRefusal = arg.optStr(args, "not_submitted")?.trim();
        const observedRejection = !explicitRefusal && !isVerification ? definiteSubmitRejection(session.submitWatch?.posts() ?? []) : null;
        const refusal = explicitRefusal && explicitRefusal.length >= 5 ? explicitRefusal : observedRejection;
        if (refusal && !isVerification && ownsFill(rt, session) && refuseSubmit(job.id))
          logEvent("auto", `The site refused the submission, so this stop can be retried: ${refusal}`, job.id, "fill");
        let checkpoint = session.checkpoint;
        let reason = arg.str(args, "reason");
        try {
          checkpoint = await checkpointFrom(rt, session, args);
        } catch (err) {
          if (!ownsFill(rt, session)) throw err;
          reason += `\nCurrent navigation could not be verified; checkpoint is the last observed draft: ${errorMessage(err)}`;
        }
        return parkFill(
          rt,
          session,
          isVerification ? { kind: "submission_ambiguous", text: `Verification handoff: ${reason}` } : { kind: "manual", text: reason },
          checkpoint,
          { cause, detail: reason },
        );
      },
    },
    report_result: {
      description: "Report verified success/closed status, or failure. Failure after final authorization requires inspection, not retry.",
      parameters: schema(
        {
          outcome: { type: "string", enum: ["submitted", "already_applied", "closed", "failed"] },
          note: S.str("Observed evidence"),
          cause: { ...causeParam, description: `Required when outcome is failed. ${CAUSE_GUIDE}` },
        },
        ["outcome", "note"],
      ),
      handler: args => {
        const outcome = arg.oneOf(args, "outcome", ["submitted", "already_applied", "closed", "failed"]),
          note = arg.str(args, "note");
        if (isVerification) {
          return "ERROR: verification workers must record status through verify_status with structured evidence, or hand off through need_manual.";
        }
        const cause = outcome === "failed" ? arg.oneOf(args, "cause", WORKER_CAUSES) : null;
        if (outcome !== "submitted" && outcome !== "already_applied" && isSubmitting(job.id)) {
          stopFailedFill(rt, session, note, cause ?? "no_response");
          return "Submission ambiguity recorded; automatic retry forbidden.";
        }
        if (outcome === "failed" && (cause === "browser" || cause === "site_down")) {
          const retryBudget = cause === "browser" ? 3 : 4;
          const prior = jobBlockers(job.id).filter(b => b.cause === cause).length;
          if (prior < retryBudget) {
            return parkFill(rt, session, { kind: "manual", text: note }, session.checkpoint, { cause, detail: note });
          }
        }
        const move =
          outcome === "submitted" || outcome === "already_applied"
            ? to.submitted(note)
            : outcome === "closed"
              ? to.skipped(`posting closed: ${note}`)
              : to.failed(note);
        const recorded = db.transaction(() => {
          if (!moveJob(job.id, "filling", move, { quiet: true })) return false;
          cancelJobGates(job.id);
          resetFillPhase(job.id);
          if (outcome === "failed") recordBlocker(job.id, cause ?? "other", note, null);
          return true;
        })();
        if (!recorded) return STALE_WORKER;
        notifyJobChange(job.id);
        if (outcome === "submitted" || outcome === "already_applied") void archiveMail(takeMail(job.id), job.id, "fill");
        endSession(session, `result reported: ${outcome}`);
        return "Recorded.";
      },
    },
    verify_status: {
      description: "Record verified submission outcome for an ambiguous application. Available only in verification mode.",
      parameters: schema(
        {
          outcome: {
            type: "string",
            enum: ["submitted", "not_submitted", "closed", "unresolved"],
            description: "Verified status of the exact application (use 'closed' if the posting is filled/gone and no account or confirmation email exists)",
          },
          evidence: S.str("Verbatim observed text/evidence from portal, form validation, or confirmation message"),
          source: {
            type: "string",
            enum: ["portal", "confirmation_email", "submission_error"],
            description: "Evidence category",
          },
          status: {
            type: "string",
            enum: ["submitted", "not_submitted", "draft", "incomplete", "rejected", "closed"],
            description: "Observed status category",
          },
          requisition_id: { type: "string", description: "Exact job or requisition ID verified on page or email" },
          message_id: { type: "string", description: "Gmail message id if source is confirmation_email" },
          job_title: { type: "string", description: "The role's title exactly as the portal page or confirmation email names it" },
          ...navigationFields,
        },
        ["outcome", "evidence"],
      ),
      handler: args => verifyStatus(rt, ctx, args),
    },
  };
  for (const tool of Object.values(tools)) {
    const handler = tool.handler;
    tool.handler = args => (ownsFill(rt, session) ? handler(args) : STALE_WORKER);
  }
  return tools;
}

// The prefill script (src/prefill.ts), run by the app on the application's tab, for a harness that has
// no JavaScript session to run it in itself (Claude Code). `factsPath` is what it fills from.
export function prefillTool(rt: FillRuntime, ctx: FillContext, factsPath: string): HostTool {
  const looked = new Set<string>();
  return {
    description:
      "Fill the plain fields of the application form on the tab's current page from the candidate details, at a person's pace. Replies with what it filled, every field it left, and whether to call it again. Takes up to a few minutes.",
    parameters: schema({ tab_id: S.str("Exact CDP tab id from application_tabs") }),
    handler: async args => {
      if (ctx.isVerification) return "ERROR: prefill is not available in verification-only mode.";
      const tabId = arg.str(args, "tab_id");
      if (!ownsFill(rt, ctx.session)) throw new Error("stale fill worker");
      if (!ctx.jobBrowser.ownsTarget(tabId)) throw new Error("tab is outside this application's browser scope");
      const tab = await connectTab(ctx.jobBrowser.port, tabId);
      try {
        return await prefill(tab, factsPath, { looked });
      } finally {
        tab.close();
      }
    },
  };
}
