import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addCompany, ATS, fetchCompany, isAts, type Posting } from "./ats";
import { config, DATA, PROMPTS } from "./config";
import { logEvent } from "./db";
import { errorMessage } from "./errors";
import * as gmail from "./gmail";
import { arg, S, schema, type HostTool } from "./worker";
import { fillTemplate } from "./template";

export const readPrompt = (name: string) => readFileSync(join(PROMPTS, `${name}.md`), "utf8");

const phaseLine = () =>
  config.targets.holdBack
    ? "Application phase: PRACTICE (target employers are held back for later)"
    : "Application phase: PRACTICE AND REAL (nothing is held back: a job at a target employer is judged by the real phase targets, any other by the practice phase targets)";

export const render = (name: string, vars: Record<string, string | number | null>) =>
  `${phaseLine()}\n\n` + fillTemplate(readPrompt(name), vars, `prompts/${name}.md`);

export const lowStakesRule = () => readPrompt("low-stakes").trim();
export const termsRule = () => readPrompt("terms").trim();
// How the fill and recheck agents edit a free-text answer before it goes onto a form: the humanizer
// skill (prompts/humanizer.md, MIT, prompts/humanizer.LICENSE), given to every harness in the prompt,
// since workers load no skills of their own.
export const humanizerRules = () => readPrompt("humanizer").trim();

export const workDir = () => {
  const dir = join(DATA, "work");
  mkdirSync(dir, { recursive: true });
  return dir;
};

export const addCompanyTool = (also?: (postings: Posting[]) => string): HostTool => ({
  description: "Add a company job board to the watch list. Verifies the board exists.",
  parameters: schema({
    name: S.str("Company name"),
    ats: { type: "string", enum: [...ATS] },
    slug: S.str("Board slug as the board table in your task gives it; for workday '<tenant>.<wdN>/<site>'"),
  }),
  handler: async args => {
    const name = arg.str(args, "name"),
      ats = arg.str(args, "ats"),
      slug = arg.str(args, "slug").trim();
    if (!isAts(ats)) return `ERROR: ats must be one of ${ATS.join(", ")}`;
    const company = { name, ats, slug };
    const postings = await fetchCompany(company).catch((err: unknown) => {
      throw new Error(`board ${ats}/${slug} not reachable (${errorMessage(err)}); check the slug`);
    });
    return (addCompany(company) ? `Added ${name}: ${postings.length} open postings will be scanned.` : "Already on the watch list.") + (also?.(postings) ?? "");
  },
});

export type ReadMail = Awaited<ReturnType<typeof gmail.read>>;

// `onRead` sees every message a worker opens (gmail_read, wait_for_email_code), so a fill can archive
// its codes once the application is in. `shouldContinue` stops wait_for_email_code once the worker lost its job.
export const gmailTools = (opts?: { onRead?: (message: ReadMail) => void; shouldContinue?: () => boolean }): Record<string, HostTool> => ({
  gmail_search: {
    description:
      "Search the application mailbox with Gmail query syntax (e.g. 'from:greenhouse newer_than:1h'). Returns message summaries with receivedMs/receivedAt timestamps, now_ms, and `next_page` when more match. Pass `since_ms` to filter out older messages (for example, old verification codes from earlier applications).",
    parameters: schema(
      {
        query: S.str("Gmail search query"),
        max: S.int("Max results per page (default 10, limit 25)"),
        page: S.str("`next_page` from the previous call"),
        since_ms: S.int("Optional epoch milliseconds: return only messages received at or after this timestamp"),
      },
      ["query"],
    ),
    handler: async args => {
      const sinceMs = arg.optInt(args, "since_ms");
      const { messages, next } = await gmail.searchPage(arg.str(args, "query"), arg.optInt(args, "max") ?? 10, arg.optStr(args, "page"));
      const filtered = sinceMs ? messages.filter(m => (m.receivedMs ?? 0) >= sinceMs) : messages;
      return JSON.stringify({ now_ms: Date.now(), messages: filtered, ...(next ? { next_page: next } : {}) }, null, 1);
    },
  },
  gmail_read: {
    description: "Read one message in full (headers, receivedMs/receivedAt, and body text with link targets).",
    parameters: schema({ id: S.str("Message id from gmail_search") }),
    handler: async args => {
      const id = arg.str(args, "id");
      const message = await gmail.read(id);
      opts?.onRead?.(message);
      return JSON.stringify(message, null, 1);
    },
  },
  gmail_mark_read: {
    description: "Mark a message as read.",
    parameters: schema({ id: S.str("Message id") }),
    handler: async args => (await gmail.markRead(arg.str(args, "id")), "Marked read."),
  },
  gmail_archive: {
    description: "Mark a message as read and move it out of the inbox (it stays under All Mail).",
    parameters: schema({ id: S.str("Message id") }),
    handler: async args => (await gmail.archive(arg.str(args, "id")), "Archived."),
  },
  wait_for_email_code: {
    description:
      "Wait for a fresh verification code or reset email matching `query` received after `since_ms` (default: 45 seconds before this call). Polls Gmail automatically so you never enter a stale code from an earlier job. Reads the newest matching message and marks it read by default.",
    parameters: schema(
      {
        query: S.str("Gmail search query targeting the sender or employer, e.g. 'from:adp.com'"),
        since_ms: S.int("Epoch ms cutoff: only accept messages received at or after this time (defaults to 45s ago)"),
        timeout_seconds: S.int("How long to wait in seconds (default 120, max 240)"),
        mark_read: { type: "boolean", description: "Mark the returned message read so other applications do not reuse it (default true)" },
      },
      ["query"],
    ),
    handler: async args => {
      const query = arg.str(args, "query");
      const sinceMs = arg.optInt(args, "since_ms") ?? Date.now() - 45_000;
      const timeoutSec = Math.min(Math.max(arg.optInt(args, "timeout_seconds") ?? 120, 5), 240);
      const markRead = args["mark_read"] !== false;
      const deadline = Date.now() + timeoutSec * 1000;
      const searchQuery = /\bnewer_than:|\bafter:/i.test(query) ? query : `(${query}) newer_than:1h`;
      for (let done = false; !done;) {
        if (opts?.shouldContinue && !opts.shouldContinue()) return JSON.stringify({ found: false, reason: "session_ended" });
        const { messages } = await gmail.searchPage(searchQuery, 10);
        const fresh = messages.filter(m => (m.receivedMs ?? 0) >= sinceMs).sort((a, b) => (b.receivedMs ?? 0) - (a.receivedMs ?? 0))[0];
        if (fresh) {
          const full = await gmail.read(fresh.id);
          opts?.onRead?.(full);
          if (markRead) await gmail.markRead(fresh.id).catch(() => {});
          return JSON.stringify({ found: true, now_ms: Date.now(), message: full }, null, 1);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          done = true;
        } else {
          await Bun.sleep(Math.min(6000, remaining));
        }
      }
      return JSON.stringify({
        found: false,
        now_ms: Date.now(),
        since_ms: sinceMs,
        waited_seconds: timeoutSec,
        message:
          "No matching email arrived newer than since_ms. Click Resend on the site if available and call wait_for_email_code again with since_ms set to now_ms.",
      });
    },
  },
});

// Best effort: a message that cannot be archived stays in the inbox, which is all that is lost.
export async function archiveMail(ids: Iterable<string>, jobId: number, worker: string) {
  let archived = 0;
  for (const id of ids) {
    try {
      await gmail.archive(id);
      archived++;
    } catch (err) {
      logEvent("error", `Could not archive mail ${id}: ${errorMessage(err)}`, jobId, worker);
    }
  }
  if (archived) logEvent("mail", `Archived ${archived} application email${archived === 1 ? "" : "s"}`, jobId, worker);
}
