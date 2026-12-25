// Track: read the application mailbox and record what it says about applications already sent: each
// new request from an employer becomes a step (steps.ts), and later mail moves those steps on.
import { config } from "./config";
import { applicationsAwaitingOutcome, getJob, kvGet, kvSet, logEvent, type Job } from "./db";
import { takeMail } from "./fill-state";
import * as gmail from "./gmail";
import { confirmSubmittedByMail, readCheckpoint, unconfirmedSubmissions } from "./questions";
import { arg, S, schema, type RunWorker } from "./worker";
import { addStep, changeStep, CLOSED_OUTCOMES, getStep, openSteps, recordOutcome, STEP_KINDS, stepMs, type Step } from "./steps";
import { archiveMail, gmailTools, render, workDir } from "./worker-tools";

const MAIL_STEP_STATES = ["done", "scheduled", "closed", "expired", "cancelled"] as const;
const ENDINGS = ["offer", "rejected_by_company"] as const;
const day = (s: string | null | undefined) => s?.slice(0, 10) ?? "?";
// The prompt lists this many applications, most recent first; the agent looks up older ones with find_application.
const LISTED = 300;
const FOUND_MAX = 20;
// The requisition id the page showed before the final click, so a receipt can be matched to it.
const requisitionOf = (jobId: number) => {
  try {
    return readCheckpoint(jobId)?.requisitionId;
  } catch {
    return undefined;
  }
};

// One step as the agent reads it: what it is, and whose move it is.
function stepLine(s: Step, company: string, now: number) {
  const state =
    s.state === "todo"
      ? `to do: the candidate's move${s.due_at ? `, due ${s.due_at}` : ""}`
      : s.state === "done"
        ? `done by the candidate ${day(s.done_at)}: waiting on ${company}`
        : s.scheduled_at && stepMs(s.scheduled_at) > now
          ? `booked for ${s.scheduled_at}`
          : `held ${s.scheduled_at ?? "?"}: waiting on ${company}`;
  return `   step ${s.id} · ${s.kind} · ${JSON.stringify(s.title)} · ${state}`;
}
export function applicationList(open: readonly Pick<Job, "id" | "company" | "title" | "submitted_at">[], steps: readonly Step[], now = Date.now()) {
  return open
    .map(j =>
      [`${j.id} | ${j.company} | ${j.title} | ${day(j.submitted_at)}`, ...steps.filter(s => s.job_id === j.id).map(s => stepLine(s, j.company, now))].join(
        "\n",
      ),
    )
    .join("\n");
}

export async function trackMailbox(run: RunWorker) {
  if (!gmail.gmailStatus().connected) return;
  const awaiting = applicationsAwaitingOutcome(-1); // every one: SQLite reads LIMIT -1 as no limit
  const open = awaiting.slice(0, LISTED);
  const older = awaiting.slice(LISTED);
  const unconfirmed = unconfirmedSubmissions();
  if (!awaiting.length && !unconfirmed.length) return;
  const since = kvGet("last.track") ?? new Date(Date.now() - 7 * 86400_000).toISOString();
  const started = new Date().toISOString();
  const byId = new Map(awaiting.map(j => [j.id, j]));
  // What the agent has been shown, in the prompt or by find_application: only these ids are accepted.
  const shown = new Set(open.map(j => j.id));
  const listed = (id: number) => (shown.has(id) ? byId.get(id) : undefined);
  const openListed = openSteps(open.map(j => j.id));
  const shownSteps = new Set(openListed.map(s => s.id));
  const unconfirmedIds = new Set(unconfirmed.map(j => j.id));
  let finished = false as boolean; // set from the tool callback
  // A refusal goes back to the agent as text, so it can correct the call.
  const attempt = (fn: () => string) => {
    try {
      return fn();
    } catch (err) {
      return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
    }
  };
  const { done } = run({
    name: "track",
    builtins: ["read", "write"],
    model: config.models.track,
    cwd: workDir(),
    maxTime: "20m",
    prompt: render("track", {
      mailbox: gmail.gmailStatus().address ?? "",
      since,
      // Seconds, not a date: Gmail reads a date as midnight in a zone of its own, and the UTC date starts in the local evening.
      sinceSeconds: String(Math.floor(Date.parse(since) / 1000) - 60),
      applications:
        (applicationList(open, openListed) || "(none)") +
        (older.length
          ? `\n\n(${older.length} older application${older.length === 1 ? " is" : "s are"} not listed. Before you \`note\` mail that names no listed application, look for it with \`find_application\`.)`
          : ""),
      unconfirmed: unconfirmed.map(j => `${j.id} | ${j.company} | ${j.title} | ${requisitionOf(j.id) ?? "-"}`).join("\n") || "(none)",
    }),
    tools: {
      ...gmailTools(),
      confirm_received: {
        description:
          "Record that the employer's receipt arrived for an application listed under 'Sent, not yet confirmed': it was submitted. The receipt must name this exact posting.",
        parameters: schema(
          {
            job_id: S.int("Application id from the 'Sent, not yet confirmed' list"),
            message_id: S.str("Gmail message id of the receipt"),
            job_title: S.str("The role's title exactly as the receipt names it"),
            requisition_id: S.str("The job or requisition id as the receipt names it; empty if it names none"),
            note: S.str("One line: who sent it and what it says"),
          },
          ["job_id", "message_id", "job_title", "note"],
        ),
        handler: args =>
          attempt(() => {
            const id = arg.int(args, "job_id");
            if (!unconfirmedIds.has(id)) return "ERROR: that id is not in the 'Sent, not yet confirmed' list.";
            const note = arg.str(args, "note");
            const receipt = {
              messageId: arg.str(args, "message_id"),
              jobTitle: arg.optStr(args, "job_title") ?? "",
              requisitionId: arg.optStr(args, "requisition_id") ?? "",
            };
            confirmSubmittedByMail(id, receipt, note);
            void archiveMail(takeMail(id), id, "track");
            unconfirmedIds.delete(id);
            logEvent("mail", `Receipt arrived: ${note}`, id, "track");
            return "Recorded as submitted.";
          }),
      },
      find_application: {
        description: `Look up older open applications that are not in the list, by company or role title. Returns up to ${FOUND_MAX}, newest first, with their open steps.`,
        parameters: schema(
          {
            query: S.str("Company name or role title, or a word of it"),
            offset: S.int(`How many matches to skip: pass the offset the last result named to see the next ${FOUND_MAX}`),
          },
          ["query"],
        ),
        handler: args =>
          attempt(() => {
            const query = arg.str(args, "query").trim().toLowerCase();
            if (!query) return "ERROR: give a company or title to look for.";
            const offset = Math.max(0, arg.optInt(args, "offset") ?? 0);
            const matches = older.filter(j => `${j.company} ${j.title}`.toLowerCase().includes(query));
            const found = matches.slice(offset, offset + FOUND_MAX);
            if (!found.length) return "No older open application matches.";
            const foundSteps = openSteps(found.map(j => j.id));
            for (const j of found) shown.add(j.id);
            for (const s of foundSteps) shownSteps.add(s.id);
            const rest = matches.length - offset - found.length;
            const more = rest > 0 ? `\n\n(${rest} more: use offset=${offset + found.length} to continue.)` : "";
            return applicationList(found, foundSteps) + more;
          }),
      },
      add_step: {
        description: "Record a new request from an employer on one application: something the candidate has to do, book or attend.",
        parameters: schema(
          {
            job_id: S.int("Application id from the list"),
            kind: { type: "string", enum: [...STEP_KINDS] },
            title: S.str("Short name for it, e.g. 'HackerRank assessment, 90 min'"),
            due_at: S.str("Deadline: YYYY-MM-DD, or an ISO time with offset"),
            link: S.str("The link the candidate needs (assessment, booking page); you do not open it, the questionnaire worker does"),
            detail: S.str("Anything else the candidate needs: length, format, who they will meet"),
            message_id: S.str("Gmail message id it came from"),
          },
          ["job_id", "kind", "title", "message_id"],
        ),
        handler: args =>
          attempt(() => {
            const job = listed(arg.int(args, "job_id"));
            if (!job) return "ERROR: unknown application id.";
            const title = arg.str(args, "title");
            const { id, added } = addStep(job, {
              kind: arg.oneOf(args, "kind", STEP_KINDS),
              title,
              due_at: arg.optStr(args, "due_at") ?? null,
              link: arg.optStr(args, "link") ?? null,
              detail: arg.optStr(args, "detail") ?? null,
              source: "mail",
              message_id: arg.str(args, "message_id"),
            });
            // A repeat of a step that later mail closed stays closed: only a step still open can be updated.
            if (added || openSteps([job.id]).some(s => s.id === id)) shownSteps.add(id);
            if (!added) return `Already recorded as step ${id}.`;
            job.status = "interview";
            logEvent("mail", `New step: ${title}`, job.id, "track");
            return `Recorded as step ${id}.`;
          }),
      },
      update_step: {
        description: "Record what a message says about a step already listed.",
        parameters: schema(
          {
            step_id: S.int("Step id from the list"),
            state: { type: "string", enum: [...MAIL_STEP_STATES] },
            note: S.str("One line with the key fact"),
            scheduled_at: S.str("With scheduled: the booked time, ISO with offset"),
          },
          ["step_id", "state", "note"],
        ),
        handler: args =>
          attempt(() => {
            const id = arg.int(args, "step_id");
            const step = shownSteps.has(id) ? getStep(id) : null;
            const job = step && listed(step.job_id) && getJob(step.job_id);
            if (!step || !job) return "ERROR: unknown step id: use an open step listed for an application.";
            if (CLOSED_OUTCOMES.includes(job.status))
              return job.status === "rejected_by_company"
                ? "ERROR: that application was rejected, which closed its steps."
                : "ERROR: that application's outcome closed its steps.";
            const state = arg.oneOf(args, "state", MAIL_STEP_STATES),
              note = arg.str(args, "note");
            const scheduledAt = arg.optStr(args, "scheduled_at");
            // The note on a done step is the candidate's own: a later receipt does not replace one they wrote.
            const keepNote = state === "done" && step.state === "done" && !!step.done_note;
            changeStep(step.id, { state, ...(keepNote ? {} : { note }), ...(scheduledAt ? { scheduled_at: scheduledAt } : {}) });
            logEvent("mail", `${step.title}: ${state}. ${note}`, step.job_id, "track");
            return "Recorded.";
          }),
      },
      record_outcome: {
        description: "Record an offer or a rejection on one application. Closes its open steps.",
        parameters: schema({
          job_id: S.int("Application id from the list"),
          status: { type: "string", enum: [...ENDINGS] },
          note: S.str("One line with the key fact"),
        }),
        handler: args =>
          attempt(() => {
            const job = listed(arg.int(args, "job_id"));
            if (!job) return "ERROR: unknown application id.";
            const status = arg.oneOf(args, "status", ENDINGS),
              note = arg.str(args, "note");
            if (!recordOutcome(job.id, status, note)) return "ERROR: that application cannot take this outcome now.";
            job.status = status; // so later mail in this run cannot add steps to it
            logEvent("mail", `${status}: ${note}`, job.id, "track");
            return "Recorded.";
          }),
      },
      note: {
        description: "Flag a message for the candidate that matches no listed application.",
        parameters: schema({ summary: S.str("One-line summary including sender") }),
        handler: args => (logEvent("mail", arg.str(args, "summary"), null, "track"), "Noted."),
      },
      track_done: {
        description: "Finish the tracking task.",
        parameters: schema({ summary: S.str("One-line summary") }),
        handler: args => {
          finished = true;
          logEvent("system", `Track: ${arg.str(args, "summary")}`);
          return "Done.";
        },
      },
    },
  });
  await done;
  if (finished) kvSet("last.track", started);
}
