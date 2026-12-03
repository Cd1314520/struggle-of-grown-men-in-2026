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

// `onRead` sees every message id a worker opens, so a fill can archive its codes once the application is in.
export const gmailTools = (onRead?: (id: string) => void): Record<string, HostTool> => ({
  gmail_search: {
    description:
      "Search the application mailbox with Gmail query syntax (e.g. 'from:greenhouse newer_than:1h'). Returns message summaries, and `next_page` when more match: call again with that `page` to read them.",
    parameters: schema(
      { query: S.str("Gmail search query"), max: S.int("Max results per page (default 10, limit 25)"), page: S.str("`next_page` from the previous call") },
      ["query"],
    ),
    handler: async args => {
      const { messages, next } = await gmail.searchPage(arg.str(args, "query"), arg.optInt(args, "max") ?? 10, arg.optStr(args, "page"));
      return JSON.stringify({ messages, ...(next ? { next_page: next } : {}) }, null, 1);
    },
  },
  gmail_read: {
    description: "Read one message in full (headers and body text, with link targets).",
    parameters: schema({ id: S.str("Message id from gmail_search") }),
    handler: async args => {
      const id = arg.str(args, "id");
      const message = await gmail.read(id);
      onRead?.(id);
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
