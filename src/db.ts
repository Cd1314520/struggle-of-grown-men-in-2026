import { existsSync } from "node:fs";
import { join } from "node:path";
import { hasPostingText } from "./ats";
import { DATA } from "./config";
import { placeOf } from "./location";
import { companyKey, squash } from "./company-key";
import { archivedDescription, archivePathFor, restoreDescription } from "./job-archive";
import { connectDatabase, migrate, MIGRATIONS, openDatabase, plainBackupWarning, plainPasswordBackup } from "./schema";
import {
  applicationStarted,
  AWAITING_OUTCOME,
  canMove,
  NOT_STARTED,
  OFF_BOARD,
  PARKED,
  to,
  UNASSESSED,
  UNREAD_NOTE,
  type HoldReason,
  type Status,
} from "./status";

// SQL lives with the module that owns the table: jobs, job_sources, status_changes, events and kv here,
// accounts in accounts.ts, gates and answers in questions.ts, fill_state in fill-state.ts, application_steps
// in steps.ts, the digest ledger in digest.ts, referral_* in referrals.ts. The tables themselves are defined in schema.ts.
// `bun test` sets NODE_ENV=test. Opening the database migrates it, so a test process must say where
// its throwaway state is (tests/setup.ts does) rather than fall through to the live data directory.
export function refuseLiveDataUnderTest(env: Record<string, string | undefined> = process.env) {
  if (env["NODE_ENV"] === "test" && !env["AUTO_APPLY_DATA"])
    throw new Error(
      "Refusing to open the live database from a test run: AUTO_APPLY_DATA is not set. Run `bun test` from the repository root so tests/setup.ts is loaded.",
    );
}
refuseLiveDataUnderTest();

const DB_PATH = join(DATA, "app.db");
const dbExisted = existsSync(DB_PATH);
// A script that only reads (src/db-readonly.ts) neither upgrades the app's database nor writes to it. With no
// database yet it reads an empty one in memory.
const readOnly = process.env["AUTO_APPLY_DB_READONLY"] === "1";
export const db = readOnly && dbExisted ? openDatabase(DB_PATH, "readonly") : connectDatabase(readOnly ? ":memory:" : DB_PATH, "create");
const appliedMigrations = readOnly && dbExisted ? [] : migrate(db);

export interface Job {
  id: number;
  url: string;
  source: string;
  company: string;
  title: string;
  location: string | null;
  description: string | null;
  status: Status;
  score: number | null;
  rationale: string | null;
  concerns: string | null;
  resume_changes: string | null;
  pending: string | null;
  note: string | null;
  found_at: string;
  posted_at: string | null; // when the employer opened it, where the source says: ISO time, or YYYY-MM-DD
  updated_at: string;
  submitted_at: string | null;
  resume_sha: string | null; // sha256 of the exact PDF handed to the fill worker
  resume_frozen_at: string | null;
  dedupe_key: string | null;
  company_key: string | null;
  approved_by: "user" | "auto" | null; // who gave gate 1
  checklist: string | null; // JSON: every rubric item with its answer, evidence and points
  practice_assessment: string | null; // JSON: PracticeAssessment { version: 1, ... }
  fill_checkpoint: string | null; // JSON: versioned FillCheckpoint; navigation only, never answer values
  hold_reason: HoldReason | null;
  feedback: string | null;
  hand_picked: 0 | 1;
  locate_tries: number;
  deferred_at: string | null;
}

type Listener = (change: { type: "job" | "event"; jobId?: number }) => void;
const listeners = new Set<Listener>();
export const onChange = (fn: Listener) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const emit: Listener = change => {
  for (const fn of listeners) fn(change);
};

// Transactional callers notify only after durable state has committed.
export const notifyJobChange = (jobId: number) => {
  emit({ type: "job", jobId });
};

// Long-skipped jobs keep their posting text in archive.db (scripts/archive-skipped.ts), not on the row.
const ARCHIVE = archivePathFor(DB_PATH);
// A job's posting text, from the archive when it was moved there. Throws when the archive cannot be read.
export const jobDescription = (job: Pick<Job, "id" | "url" | "description" | "found_at">) => job.description ?? archivedDescription(ARCHIVE, job);
// The same for a page or a score, which can be read again later: a failed archive read is logged and shows no text.
export function shownDescription(job: Pick<Job, "id" | "url" | "description" | "found_at">): string | null {
  try {
    return jobDescription(job);
  } catch (error) {
    console.error(`Could not read job ${job.id}'s archived description: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export const getJob = (id: number) => db.query<Job, [number]>("SELECT * FROM jobs WHERE id = ?").get(id);
export const getJobCheckpoint = (id: number) =>
  db.query<Pick<Job, "fill_checkpoint" | "resume_sha">, [number]>("SELECT fill_checkpoint, resume_sha FROM jobs WHERE id = ?").get(id);

// Best estimate of when a posting opened, in ms. Applying in the first hours matters, so this drives
// both the order jobs are assessed in and how the lists are sorted.
export function openedAt(j: Pick<Job, "posted_at" | "found_at">): number {
  const found = Date.parse(j.found_at.includes(" ") ? j.found_at.replace(" ", "T") + "Z" : j.found_at);
  const said = j.posted_at ? Date.parse(j.posted_at) : NaN;
  if (Number.isNaN(said)) return found;
  if (Number.isNaN(found)) return said;
  // Only the day is known: a first sighting within a day or so of it is the closer estimate.
  if (j.posted_at?.length === 10) return found - said < 36 * 3600_000 ? found : said + 12 * 3600_000;
  return Math.min(said, found);
}

// Triaged jobs waiting to be assessed, without their descriptions (src/priority.ts picks the next one).
// `described` is the description's length, so a score taken before the description arrived is not reused.
export const triagedJobs = () =>
  db
    .query<Pick<Job, "id" | "posted_at" | "found_at"> & { described: number | null }, []>(
      "SELECT id, posted_at, found_at, length(description) AS described FROM jobs WHERE status = 'triaged'",
    )
    .all();

export const jobsByStatus = (status: Status, limit = 1000) =>
  db.query<Job, [string, number]>("SELECT * FROM jobs WHERE status = ? ORDER BY id LIMIT ?").all(status, limit);

// Every job in any of the given statuses, oldest first.
export const jobsInStatuses = (statuses: readonly Status[]) =>
  db.query<Job, [string]>("SELECT * FROM jobs WHERE status IN (SELECT value FROM json_each(?)) ORDER BY id").all(JSON.stringify(statuses));

// Applications sent since an ISO time that scored minScore or more, for hiring-manager outreach.
export const recentApplications = (minScore: number, since: string) =>
  db
    .query<Job, [number, string]>("SELECT * FROM jobs WHERE status = 'submitted' AND score >= ? AND submitted_at >= ? AND company_key IS NOT NULL")
    .all(minScore, since);

export const jobsWithResume = () => db.query<Job, []>("SELECT * FROM jobs WHERE resume_sha IS NOT NULL ORDER BY id").all();

// Applications still waiting for an outcome, most recently submitted first.
export const applicationsAwaitingOutcome = (limit = 300) =>
  db
    .query<Job, [string, number]>("SELECT * FROM jobs WHERE status IN (SELECT value FROM json_each(?)) ORDER BY submitted_at DESC LIMIT ?")
    .all(JSON.stringify(AWAITING_OUTCOME), limit);

// ---- what the UI lists

export type BoardJob = Pick<
  Job,
  | "id"
  | "url"
  | "source"
  | "company"
  | "title"
  | "location"
  | "status"
  | "score"
  | "pending"
  | "note"
  | "found_at"
  | "posted_at"
  | "updated_at"
  | "submitted_at"
>;
// Every job in the given statuses, without the long text columns: a job list before it is paged.
// With the practice assessment, which decides the rubric a row's score is on.
export const listedJobs = (statuses: readonly Status[]) =>
  db
    .query<BoardJob & Pick<Job, "practice_assessment" | "hold_reason">, [string]>(
      `SELECT id, url, source, company, title, location, status, score, pending, note, found_at, posted_at, updated_at, submitted_at, practice_assessment, hold_reason
      FROM jobs WHERE status IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(statuses));

// Only jobs whose list metadata did not match every term need their long text.
export const listedJobTexts = (ids: readonly number[]) =>
  db
    .query<Pick<Job, "id" | "description" | "rationale">, [string]>("SELECT id, description, rationale FROM jobs WHERE id IN (SELECT value FROM json_each(?))")
    .iterate(JSON.stringify(ids));

export const listedJobChecklists = (ids: readonly number[]) =>
  db
    .query<{ id: number; checklist: string }, [string]>("SELECT id, checklist FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND checklist IS NOT NULL")
    .iterate(JSON.stringify(ids));

// Only one field per visible search hit is needed to render the excerpt.
export const listedMatchTexts = (matches: readonly (readonly [number, "posting" | "assessment"])[]) =>
  db
    .query<{ id: number; text: string | null }, [string]>(
      `SELECT j.id, CASE m.value ->> 1 WHEN 'posting' THEN j.description ELSE j.rationale END AS text
       FROM json_each(?) m JOIN jobs j ON j.id = m.value ->> 0`,
    )
    .iterate(JSON.stringify(matches));

// How many jobs in the given statuses each employer has.
export const countByCompany = (statuses: readonly Status[]) =>
  new Map(
    db
      .query<{ company: string; n: number }, [string]>(
        "SELECT company, count(*) AS n FROM jobs WHERE status IN (SELECT value FROM json_each(?)) GROUP BY company",
      )
      .all(JSON.stringify(statuses))
      .map(r => [r.company, r.n]),
  );
// Lists that grow with every scan: only their most recently touched `limit` reach the board.
const BACKLOG: readonly Status[] = ["locating", "triaged", "held", "rejected", "failed"];
// Everything past triage, most recently touched first (ties newest id first). Leaves out the long text
// columns. Jobs under review, in an application or applied to are always all there, however long the
// backlog behind them. "Not off the board and not backlog" cannot be read off the status index, so the
// query first lists the statuses present, one index step each, and then reads the ones it keeps off the
// index: a status the app no longer knows, left from an old database, is still listed. INDEXED BY keeps
// the planner on the index even if ANALYZE statistics would talk it into a full scan.
export const boardJobs = (limit = 500) =>
  db
    .query<BoardJob, [string, string, number]>(
      `
      WITH RECURSIVE present(status) AS (
        SELECT min(status) FROM jobs
        UNION ALL
        SELECT (SELECT min(status) FROM jobs WHERE status > present.status) FROM present WHERE present.status IS NOT NULL
      )
      SELECT id, url, source, company, title, location, status, score, pending, note, found_at, posted_at, updated_at, submitted_at
      FROM jobs INDEXED BY jobs_status
      WHERE status IN (
        SELECT status FROM present
        WHERE status NOT IN (SELECT value FROM json_each(?1)) AND status NOT IN (SELECT value FROM json_each(?2))
      )
      UNION ALL
      SELECT * FROM (
        SELECT id, url, source, company, title, location, status, score, pending, note, found_at, posted_at, updated_at, submitted_at
        FROM jobs INDEXED BY jobs_status WHERE status IN (SELECT value FROM json_each(?2)) ORDER BY updated_at DESC, id DESC LIMIT ?3
      )
      ORDER BY updated_at DESC, id DESC`,
    )
    .all(JSON.stringify(OFF_BOARD), JSON.stringify(BACKLOG), limit);

export const statusCounts = (): Record<string, number> =>
  Object.fromEntries(
    db
      .query<{ status: string; n: number }, []>("SELECT status, count(*) AS n FROM jobs GROUP BY status")
      .all()
      .map(r => [r.status, r.n]),
  );

// Statuses that count as an application to the employer: open ones are sent, or approved and on their way.
const OPEN_APPLICATIONS: readonly Status[] = ["approved", "filling", "needs_input", "awaiting_submit", "needs_manual", "submitted", "interview", "offer"];
const CLOSED_APPLICATIONS: readonly Status[] = ["rejected_by_company", "withdrawn"];
export const employerApplications = (job: Pick<Job, "id" | "company_key">) =>
  job.company_key
    ? (db
        .query<{ n: number }, [number, string, string, string]>(
          `SELECT count(*) AS n FROM jobs WHERE id != ? AND company_key = ?
          AND (status IN (SELECT value FROM json_each(?)) OR (submitted_at IS NOT NULL AND status NOT IN (SELECT value FROM json_each(?))))`,
        )
        .get(job.id, job.company_key, JSON.stringify(OPEN_APPLICATIONS), JSON.stringify(CLOSED_APPLICATIONS))?.n ?? 0)
    : 0;

// An interview, a booked call or an offer. A test or a form moves an application to interview too, so that
// status alone counts only when no step says what it was.
// Pinned to the per-job index: the (to_status, at) index the Overview uses would otherwise tempt SQLite
// to walk every rejection in the table for each job.
export const employerRejectionAfterInterview = (job: Pick<Job, "id" | "company_key">, days: number): string | null =>
  job.company_key && days > 0
    ? (db
        .query<{ at: string | null }, [number, string, number]>(
          `SELECT max(closed) AS at FROM (
            SELECT j.id, COALESCE(
              (SELECT max(c.at) FROM status_changes c INDEXED BY status_changes_job WHERE c.job_id = j.id AND c.to_status = 'rejected_by_company'),
              j.updated_at
            ) AS closed
            FROM jobs j
            WHERE j.id != ? AND j.company_key = ? AND j.status = 'rejected_by_company'
            AND (
              EXISTS (SELECT 1 FROM status_changes c INDEXED BY status_changes_job WHERE c.job_id = j.id AND c.to_status = 'offer')
              OR EXISTS (
                SELECT 1 FROM application_steps s
                WHERE s.job_id = j.id AND s.state != 'cancelled' AND (s.kind = 'interview' OR (s.kind = 'schedule' AND s.scheduled_at IS NOT NULL))
              )
              OR (
                EXISTS (SELECT 1 FROM status_changes c INDEXED BY status_changes_job WHERE c.job_id = j.id AND c.to_status = 'interview')
                AND NOT EXISTS (SELECT 1 FROM application_steps s WHERE s.job_id = j.id AND s.kind != 'other')
              )
            )
          ) WHERE closed >= datetime('now', '-' || ? || ' days')`,
        )
        .get(job.id, job.company_key, days)?.at ?? null)
    : null;

// Other live jobs at the same employer.
// Practice assessments recorded on full assessments of other jobs at the same employer, newest first.
export const employerAssessments = (job: Pick<Job, "id" | "company_key">) =>
  job.company_key
    ? db
        .query<{ id: number; practice_assessment: string }, [number, string]>(
          "SELECT id, practice_assessment FROM jobs WHERE id != ? AND company_key = ? AND practice_assessment IS NOT NULL AND checklist IS NOT NULL ORDER BY id DESC",
        )
        .all(job.id, job.company_key)
    : [];

export const siblingJobs = (job: Pick<Job, "id" | "company_key">, limit = 20) =>
  db
    .query<Pick<Job, "id" | "title" | "status">, [number, string, string, number]>(
      `
      SELECT id, title, status
      FROM jobs
      WHERE id != ? AND status NOT IN (SELECT value FROM json_each(?)) AND company_key = ?
      ORDER BY updated_at DESC
      LIMIT ?`,
    )
    .all(job.id, JSON.stringify(OFF_BOARD), job.company_key ?? "", limit);

export const jobSources = (jobId: number) =>
  db.query<{ url: string; source: string; location: string | null }, [number]>("SELECT url, source, location FROM job_sources WHERE job_id = ?").all(jobId);

// ---- duplicates: one row per (employer, role), however many boards, aggregators or locations list it
//
// Two postings are the same role when the employer matches and either the titles say the same thing
// (ignoring word order, abbreviations, punctuation and tags like "(Remote)" or a requisition id) or
// the titles are close and the description text is nearly identical.

const TITLE_STOP = new Set(["and", "the", "of", "for", "a", "an", "in", "at", "to", "with", "or"]);
const TITLE_SYNONYMS: Record<string, string> = {
  sr: "senior",
  snr: "senior",
  jr: "junior",
  jnr: "junior",
  eng: "engineer",
  engr: "engineer",
  dev: "developer",
  swe: "software engineer",
  sde: "software engineer",
  mgr: "manager",
  i: "1",
  ii: "2",
  iii: "3",
  iv: "4",
  v: "5",
  ml: "machine learning",
  backend: "back end",
  frontend: "front end",
  fullstack: "full stack",
  devops: "dev ops",
  qa: "quality assurance",
  ai: "artificial intelligence",
};
// What separates two genuinely different openings with otherwise similar titles.
const LEVEL = new Set(["1", "2", "3", "4", "5", "senior", "junior", "staff", "principal", "lead", "manager", "intern", "associate", "director"]);
const TITLE_TAGS = /[([][^)\]]*\b(remote|hybrid|onsite|on-site|usa?|united states|contract|full[- ]time|part[- ]time|req|r-?\d+|jr\d+|\d{4,})\b[^)\]]*[)\]]/gi;
export { companyKey };
// The term a title names ("Summer 2027", "Fall '27"). It is left out of the title's words and compared
// on its own: two titles naming different terms are different openings, such as an internship and the
// co-op after it. Two digits that count weeks, months or hours ("Summer 12 Weeks", "Summer 10-12 week") are no year.
const TERM =
  /\b(spring|summer|fall|autumn|winter)\b[\s,'’-]*(?:20(?=\d{2}\b)|(?!(?:\d{2}|[01]\d\s*(?:[-–/]|to)\s*\d{1,2})\s*\+?\s*-?\s*(?:weeks?|wks?|months?|mos|days?|hours?|hrs?)\b))(\d{2})\b/gi;
export function termOf(title: string): string | null {
  const m = new RegExp(TERM.source, "i").exec(title);
  return m ? `${(m[1] ?? "").toLowerCase().replace("autumn", "fall")} ${m[2]}` : null;
}

export function titleTokens(title: string) {
  const words = squash(title.replace(TITLE_TAGS, " ").replace(TERM, " "))
    .split(" ")
    .flatMap(w => (TITLE_SYNONYMS[w] ?? w).split(" "));
  return [...new Set(words.filter(w => w && !TITLE_STOP.has(w)))].sort();
}
// Two titles name the same role: the same words, and no two different terms ("Summer 2027" vs "Summer 2028").
export function sameRole(a: string, b: string) {
  const [ta, tb] = [termOf(a), termOf(b)];
  return titleTokens(a).join(" ") === titleTokens(b).join(" ") && !(ta && tb && ta !== tb);
}
// Other jobs at this job's employer whose title names the same role, whatever their status.
export function sameRoleJobs(job: Pick<Job, "id" | "company" | "company_key" | "title">): Pick<Job, "id" | "title">[] {
  const key = job.company_key ?? companyKey(job.company);
  return db
    .query<Pick<Job, "id" | "company" | "company_key" | "title">, [number, string]>(
      "SELECT id, company, company_key, title FROM jobs WHERE id != ? AND (company_key = ? OR company_key IS NULL)",
    )
    .all(job.id, key)
    .filter(r => (r.company_key ?? companyKey(r.company)) === key && sameRole(r.title, job.title))
    .map(({ id, title }) => ({ id, title }));
}
export const dedupeKey = (company: string, title: string) => `${companyKey(company)}|${titleTokens(title).join(" ")}`;

const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  let both = 0;
  for (const x of a) if (b.has(x)) both++;
  return both / (a.size + b.size - both || 1);
};
function similarAtLeast(a: Set<string>, b: Set<string>, threshold: number) {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  const needed = Math.ceil((threshold * (a.size + b.size)) / (1 + threshold) - 1e-9);
  if (needed > small.size) return false;
  let misses = small.size - needed;
  for (const x of small) if (!large.has(x) && --misses < 0) return false;
  return jaccard(a, b) >= threshold;
}
function shingles(text: string) {
  const words = squash(text.slice(0, 4000)).split(" ");
  const out = new Set<string>();
  for (let i = 0; i + 4 <= words.length; i++) out.add(words.slice(i, i + 4).join(" "));
  return out;
}

type Twinnable = Pick<Job, "company" | "title" | "description"> & { url?: string | null; location?: string | null };
interface Prepared {
  title: string;
  description: string | null;
  tokens: ReadonlySet<string>;
  key: string;
  text?: Set<string>;
}
// A title's words and term, kept by the title itself: rows are read fresh for every posting, and an
// employer with thousands of jobs would otherwise have every title split again each time. The words
// are shared between rows and never changed. The memo is emptied when it holds TITLE_MEMO_MAX titles.
export interface TitleWords {
  tokens: ReadonlySet<string>;
  key: string;
  term: string | null;
}
export const TITLE_MEMO_MAX = 50_000;
const titleMemo = new Map<string, TitleWords>();
let titleMemoMisses = 0;
export function titleWords(title: string): TitleWords {
  const hit = titleMemo.get(title);
  if (hit) return hit;
  if (titleMemo.size >= TITLE_MEMO_MAX) titleMemo.clear();
  titleMemoMisses++;
  const tokens = new Set(titleTokens(title));
  const words: TitleWords = { tokens, key: [...tokens].join(" "), term: termOf(title) };
  titleMemo.set(title, words);
  return words;
}
// For tests: how many titles the memo holds and how many it has worked out, and emptying it.
export const titleMemoStats = () => ({ size: titleMemo.size, misses: titleMemoMisses });
export const clearTitleMemo = () => {
  titleMemo.clear();
};

// Whether two posting texts are one posting's, by the bar findTwin holds close titles to; null when either
// is too short to tell.
export const sameText = (a: string | null | undefined, b: string | null | undefined): boolean | null =>
  (a ?? "").length <= 400 || (b ?? "").length <= 400 ? null : similarAtLeast(shingles(a ?? ""), shingles(b ?? ""), 0.6);

const prepared = new WeakMap<Twinnable, Prepared>();
function prepare(j: Twinnable): Prepared {
  const hit = prepared.get(j);
  if (hit?.title === j.title && hit.description === j.description) return hit;
  const { tokens, key } = titleWords(j.title);
  const p: Prepared = { title: j.title, description: j.description, tokens, key };
  prepared.set(j, p);
  return p;
}
const textOf = (p: Prepared) => (p.text ??= shingles(p.description ?? ""));

// Query parameters that carry a posting's id.
export const ID_PARAMS = /^(gh_jid|jid|job_?id|jobreqid|req(uisition)?(_?id)?|posting_?id|id)$/i;
// An id tag in a title ("(R-12345)", "REQ-12345", "JR12345"), which TITLE_TAGS drops from its words.
const TITLE_REQ = /\b((?:req|jr|r)-?\d{3,})\b/i;
// The requisition id a posting names, with the kind of id it is: an id parameter of its link, else an
// id tag in its title. Only ids of the same kind number the same openings: an aggregator's plain ?id= and
// the employer's ?gh_jid= can name one opening, and plain ?id= values only compare on the same host.
export interface Requisition {
  family: string;
  value: string;
}
export function requisitionOf(j: { title: string; url?: string | null }): Requisition | null {
  const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  try {
    const url = j.url ? new URL(j.url) : null;
    const param = url && [...url.searchParams].find(([name, value]) => ID_PARAMS.test(name) && compact(value));
    if (url && param) {
      const name = param[0].toLowerCase();
      return { family: name === "id" ? `id@${url.hostname}` : name, value: compact(param[1]) };
    }
  } catch {}
  const tag = TITLE_REQ.exec(j.title)?.[1];
  return tag ? { family: "title", value: tag.replace(/\D/g, "") } : null;
}

// Boards whose posting address carries the posting's id in its path: the board (host and employer), then the id.
const PATH_IDS = [
  /^(jobs\.(?:lever\.co|ashbyhq\.com)\/[^/]+)\/([0-9a-f]{8}-[0-9a-f-]{27,})/i,
  /^((?:job-)?boards\.greenhouse\.io\/[^/]+)\/jobs\/(\d+)/i,
  /^(jobs\.smartrecruiters\.com\/[^/]+)\/(\d+)/i,
  /^([^/]+\.oraclecloud\.com\/hcmUI\/CandidateExperience\/[^/]+\/sites\/[^/]+)\/job\/(\d+)/i,
  /^([^/]+\.bamboohr\.com)\/careers\/(\d+)/i,
  /^([^/]+\.myworkdayjobs\.com)\/.*\/job\/.*_([a-z]*-?\d+(?:-\d+)?)$/i,
];
function pathId(url: string | null | undefined) {
  const parsed = url ? URL.parse(url) : null;
  if (!parsed) return null;
  for (const shape of PATH_IDS) {
    const [, board, id] = shape.exec(parsed.host + parsed.pathname) ?? [];
    if (board && id) return { board: board.toLowerCase(), id: id.toLowerCase() };
  }
  return null;
}
// Whether two addresses are one posting's: the same address, or the same posting id. Greenhouse numbers its
// postings across all boards, so an employer's page with ?gh_jid= and the board's own page can be compared.
function postingId(url: string): string | null {
  const parsed = URL.parse(url);
  if (!parsed) return null;
  const greenhouse = parsed.searchParams.get("gh_jid") ?? (/(^|\.)greenhouse\.io$/.test(parsed.hostname) ? /\/jobs\/(\d+)/.exec(parsed.pathname)?.[1] : null);
  if (greenhouse) return `greenhouse ${greenhouse}`;
  const path = pathId(url);
  if (path) return `${path.board} ${path.id}`;
  const param = requisitionOf({ title: "", url });
  return param && `${parsed.hostname} ${param.family} ${param.value}`;
}
const samePosting = (a: string, b: string) => a === b || (postingId(a) !== null && postingId(a) === postingId(b));

// Whether two same-titled rows are two openings: one board numbers them differently and lists both at one
// place (a role listed once per office is one job). A new posting is still folded into an application that
// has been started or sent, or that was set aside, since it may be that posting listed again; two rows
// already saved stay two.
function separateOpenings(j: Twinnable, c: Job) {
  const [ours, theirs] = [pathId(j.url), pathId(c.url)];
  if (!ours || ours.board !== theirs?.board || ours.id === theirs.id) return false;
  const place = (location: string | null | undefined) => location?.split(" | ")[0]?.trim().toLowerCase();
  const here = place(j.location);
  if (!here || here !== place(c.location)) return false;
  return "id" in j || (!applicationStarted(c) && (UNASSESSED.includes(c.status) || ["prepping", "awaiting_approval", "approved"].includes(c.status)));
}

// An employer's jobs without their descriptions, which are most of a row's bytes and which matching only
// reads for the few titles close enough to compare bodies (descriptionOf). An employer with thousands of
// postings made every new posting, and every duplicate sweep, read hundreds of megabytes.
const light = new WeakSet<object>();
let lightColumns: string | null = null;
export function lightJobsOf(key: string): Job[] {
  lightColumns ??= db
    .query<{ name: string }, []>("PRAGMA table_info(jobs)")
    .all()
    .map(c => (c.name === "description" ? "NULL AS description" : c.name))
    .join(", ");
  const rows = db.query<Job, [string]>(`SELECT ${lightColumns} FROM jobs WHERE company_key = ? ORDER BY id`).all(key);
  for (const r of rows) light.add(r);
  return rows;
}
function descriptionOf(j: Twinnable): string | null {
  if (!light.has(j) || !("id" in j) || typeof j.id !== "number") return j.description;
  light.delete(j);
  const row = db
    .query<Pick<Job, "id" | "url" | "description" | "found_at">, [number]>("SELECT id, url, description, found_at FROM jobs WHERE id = ?")
    .get(j.id);
  // An archived skipped job is compared on its archived text, as it was before the text moved.
  j.description = row ? jobDescription(row) : null;
  return j.description;
}

// The existing job this posting duplicates, if any.
// The title a posting added by hand without one gets. Two of them say nothing about being the same role.
export const UNTITLED = "(untitled posting)";
export function findTwin(j: Twinnable, candidates?: Job[]): Job | null {
  if (j.title === UNTITLED) return null;
  const term = titleWords(j.title).term;
  const pool = candidates ?? lightJobsOf(companyKey(j.company));
  if (!pool.length) return null;
  const mine = prepare(j);
  const tokens = mine.tokens;
  // A twin found in a pool read here comes back whole: the caller may use any of its columns.
  const found = (c: Job) => (candidates ? c : (getJob(c.id) ?? c));
  for (const c of pool) {
    if (c.title === UNTITLED) continue;
    const theirTerm = term && titleWords(c.title).term;
    if (theirTerm && theirTerm !== term) continue;
    const theirs = prepare(c).tokens;
    if (prepare(c).key === mine.key) {
      // The same title under two different ids of the same kind is two openings, even on one template.
      const [ours, their] = [requisitionOf(j), requisitionOf(c)];
      if (ours && ours.family === their?.family && ours.value !== their.value) continue;
      if (separateOpenings(j, c)) continue;
      return found(c);
    }
    const overlap = jaccard(tokens, theirs);
    if (overlap < 0.5) continue;
    const differing = [...tokens].filter(t => !theirs.has(t)).concat([...theirs].filter(t => !tokens.has(t)));
    if (differing.some(t => LEVEL.has(t))) continue; // "Engineer 1" and "Engineer 2" are different jobs
    // Close titles: accept unless both bodies are there to compare and they disagree.
    // Related titles: only when the body text is nearly identical.
    if ((descriptionOf(j) ?? "").length <= 400 || (descriptionOf(c) ?? "").length <= 400) {
      if (overlap >= 0.8) return found(c);
      continue;
    }
    if (similarAtLeast(textOf(prepare(j)), textOf(prepare(c)), overlap >= 0.8 ? 0.6 : 0.85)) return found(c);
  }
  return null;
}

// Tracking parameters differ per board; everything else in the URL identifies the posting.
export function normalizeUrl(raw: string) {
  try {
    const u = new URL(raw);
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|ref$|source$|src$|gh_src$|lever-source)/i.test(k)) u.searchParams.delete(k);
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return raw;
  }
}
// The job a (normalized) URL belongs to, as its own posting or as another listing of it.
const jobIdForUrl = (url: string) =>
  db.query<{ id: number }, [string, string]>("SELECT id FROM jobs WHERE url = ? UNION SELECT job_id FROM job_sources WHERE url = ?").get(url, url)?.id ?? null;
export const knownJobId = (raw: string) => jobIdForUrl(normalizeUrl(raw));
export const knownUrl = (raw: string) => knownJobId(raw) !== null;

const addSource = (jobId: number, url: string, source: string, location: string | null) =>
  db.query("INSERT OR IGNORE INTO job_sources (job_id, url, source, location) VALUES (?, ?, ?, ?)").run(jobId, url, source, location);
const moveSources = (from: number, to: number) => db.query("UPDATE job_sources SET job_id = ? WHERE job_id = ?").run(to, from);

const mergeLocation = (existing: string | null, extra: string | null) => {
  if (!extra) return existing;
  if (!existing) return extra;
  return existing.toLowerCase().includes(extra.toLowerCase()) ? existing : `${existing} | ${extra}`.slice(0, 300);
};

// Aggregator listings only link on to the employer's form; a company board is the form itself.
export const AGGREGATORS = new Set(["remotive", "jobicy", "remoteok", "linkedin", "indeed"]);

// Where the listing a job is applied through is. `location` leads with it; the places of the other
// listings folded into the job follow, each after " | ".
export const appliedLocation = (job: Pick<Job, "location">) => job.location?.split(" | ")[0] ?? null;

// Makes another listing the one a job is applied through. The old one stays on as a listing.
export function applyThrough(job: Pick<Job, "id" | "url" | "source" | "location">, url: string, source: string, location: string | null) {
  db.transaction(() => {
    // Archived text names the row by its url (src/job-archive.ts): put it back before the url changes.
    restoreDescription(db, ARCHIVE, job.id);
    addSource(job.id, job.url, job.source, appliedLocation(job));
    db.query("DELETE FROM job_sources WHERE url = ?").run(url);
    const places = location ? [location, ...(job.location?.split(" | ") ?? []).filter(place => place !== location)].join(" | ") : job.location;
    db.query("UPDATE jobs SET url = ?, source = ?, location = ? WHERE id = ?").run(url, source, places, job.id);
  }).immediate();
}

// A role is often listed once per office. Whether `listing` is a better one to apply through than the
// job's current one: the employer's own form beats an aggregator's link to it, and between two of a
// kind a listing in the United States beats one abroad.
export function betterListing(job: Pick<Job, "source" | "location">, listing: { source: string; location: string | null }) {
  const aggregated = AGGREGATORS.has(job.source);
  if (aggregated !== AGGREGATORS.has(listing.source)) return aggregated;
  return placeOf(listing.location) === "us" && placeOf(appliedLocation(job)) === "abroad";
}

function fold(into: Job, url: string, source: string, location: string | null, description: string | null) {
  // Only a job no application was ever started for changes where it applies here; see preferUsListings.
  const switched =
    NOT_STARTED.includes(into.status) &&
    !(into.status === "held" && into.hold_reason === "user") &&
    !applicationStarted(into) &&
    betterListing(into, { source, location });
  if (switched) {
    const cameHome = AGGREGATORS.has(into.source) === AGGREGATORS.has(source);
    applyThrough(into, url, source, location);
    // What was decided about the listing abroad says nothing about this one: assess the job again.
    if (cameHome && !UNASSESSED.includes(into.status)) moveJob(into.id, NOT_STARTED, { status: "found", note: null });
  } else addSource(into.id, url, source, location);
  // Until it has been assessed, let the extra listing widen the location and fill a missing description.
  // A switch has already put the new listing's place first: `into.location` is the old one.
  if (UNASSESSED.includes(into.status))
    db.query("UPDATE jobs SET location = COALESCE(?, location), description = COALESCE(description, ?) WHERE id = ?").run(
      switched ? null : mergeLocation(into.location, location),
      description,
      into.id,
    );
  else fillText(into.id, url, description);
}

// Gives a job without usable text the text of its posting, which sends one held for the lack of it back to be
// assessed (updateJob). Only the posting it is applied through counts: another listing of it may be another
// opening's. A job being assessed, decided, applied to or skipped (its text may be archived) is left alone.
function fillText(id: number, url: string, description: string | null) {
  if (!hasPostingText(description)) return;
  const job = getJob(id);
  if (!job || !(job.status === "held" || UNASSESSED.includes(job.status)) || applicationStarted(job) || hasPostingText(job.description)) return;
  if (!samePosting(job.url, url)) return;
  updateJob(id, { description });
}

// Inserts a posting, or folds it into the job it duplicates (returns null either way when nothing new was added).
export function insertJob(
  j: Pick<Job, "url" | "source" | "company" | "title" | "location" | "description"> & { posted?: string | null },
  status: Status = "found",
) {
  const url = normalizeUrl(j.url);
  const known = jobIdForUrl(url);
  if (known !== null) {
    // Jobs saved before posting dates were recorded pick theirs up the next time the board is read.
    if (j.posted) db.query("UPDATE jobs SET posted_at = ? WHERE url = ? AND posted_at IS NULL").run(j.posted, url);
    fillText(known, url, j.description);
    return null;
  }
  const twin = findTwin(j);
  if (twin) return (fold(twin, url, j.source, j.location, j.description), null);
  const res = db
    .query(
      `
      INSERT INTO jobs (url, source, company, title, location, description, status, dedupe_key, company_key, posted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(url, j.source, j.company, j.title, j.location, j.description, status, dedupeKey(j.company, j.title), companyKey(j.company), j.posted ?? null);
  emit({ type: "job", jobId: Number(res.lastInsertRowid) });
  return Number(res.lastInsertRowid);
}

// Removes a job that was folded into another, with what was recorded under its id. Only jobs nothing
// has acted on are ever folded, so there is no fill state to carry over; triggers on jobs remove its
// status history and any fill_state row.
function deleteJob(id: number) {
  db.query("DELETE FROM events WHERE job_id = ?").run(id);
  db.query("DELETE FROM jobs WHERE id = ?").run(id);
}

// Points a job found on a job-search site at the employer's own posting. When that posting is already
// a job here, this one is folded into it instead.
export function relocateJob(job: Job, rawUrl: string, description: string | null): "moved" | "merged" | "stale" {
  const url = normalizeUrl(rawUrl);
  const other = jobIdForUrl(url);
  if (other !== null && other !== job.id) {
    // The owner may have held or submitted the job while its page was being fetched: fold it away only
    // while it is still being located.
    const merged = db.transaction(() => {
      const now = db.query<{ status: Status }, [number]>("SELECT status FROM jobs WHERE id = ?").get(job.id);
      if (now?.status !== "locating") return false;
      addSource(other, job.url, job.source, job.location);
      moveSources(job.id, other);
      deleteJob(job.id);
      return true;
    })();
    if (!merged) return "stale";
    emit({ type: "job", jobId: other });
    return "merged";
  }
  const moved = db.transaction(() => {
    if (!moveJob(job.id, "locating", { ...to.triaged(), url, description: description || job.description }, { quiet: true })) return false;
    addSource(job.id, job.url, job.source, job.location);
    return true;
  })();
  if (!moved) return "stale";
  notifyJobChange(job.id);
  return "moved";
}

// Re-keys rows and folds duplicates saved before the current matching rules. Safe to run on every start.
const DEDUPE_VERSION = "3";
export function dedupeExisting() {
  for (const _ of dedupeSweep());
}
// The same sweep for the running app: it lets requests through between employers, so a large database
// does not hold up the start or the API (the sweep took minutes on 300,000 jobs).
export async function dedupeInBackground() {
  for (const _ of dedupeSweep()) await Bun.sleep(0);
}
const SLICE_MS = 50;
const SWEEP_BLOCK = 1000;
// Only rows nothing has acted on yet may be folded away; the most advanced row of a set is kept.
const foldRank = (st: Status) => (st === "skipped" ? 0 : st === "found" ? 1 : st === "held" ? 2 : UNASSESSED.includes(st) ? 3 : 9);
// Exported for tests, which pass a negative slice to pause before every employer and every row.
export function* dedupeSweep(sliceMs = SLICE_MS): Generator<void> {
  const stale = kvGet("dedupe.version") !== DEDUPE_VERSION;
  const swept = stale ? null : (JSON.parse(kvGet("dedupe.swept") ?? "null") as { id: number; at: string } | null);
  const now = db.query<{ id: number; at: string }, []>("SELECT coalesce(max(id), 0) AS id, datetime('now') AS at FROM jobs").get() ?? { id: 0, at: "" };
  type Keyed = Pick<Job, "id" | "company" | "title">;
  const unkeyed = (
    stale ? db.query<Keyed, []>("SELECT id, company, title FROM jobs") : db.query<Keyed, []>("SELECT id, company, title FROM jobs WHERE company_key IS NULL")
  ).all();
  // Rows that may have become a twin since the last sweep: new, changed or newly keyed ones. Two rows that
  // were both there and unchanged at the last sweep were compared then (matching reads only the company,
  // title and description, and any change to a row stamps updated_at), so only pairs with a changed row
  // need comparing; a full pass runs when the matching rules change.
  const changed = new Set<number>();
  const keys = new Set<string>();
  for (const j of unkeyed) {
    const key = companyKey(j.company);
    keys.add(key);
    changed.add(j.id);
    db.query("UPDATE jobs SET dedupe_key = ?, company_key = ? WHERE id = ?").run(dedupeKey(j.company, j.title), key, j.id);
  }
  kvSet("dedupe.version", DEDUPE_VERSION);
  // A pause every SLICE_MS of work, also inside one employer: one with thousands of postings took minutes.
  let since = performance.now();
  const due = () => performance.now() - since > sliceMs;
  // updated_at has no index, so this reads the whole table: a block of ids at a time, since on a cold disk
  // it takes the better part of a minute and the app must answer meanwhile.
  if (swept)
    for (let from = 0; from < now.id; from += SWEEP_BLOCK) {
      if (due()) {
        yield;
        since = performance.now();
      }
      for (const r of db
        .query<{ id: number; company_key: string }, [number, number, number, string]>(
          "SELECT id, company_key FROM jobs WHERE id > ? AND id <= ? AND (id > ? OR updated_at >= ?)",
        )
        .all(from, from + SWEEP_BLOCK, swept.id, swept.at)) {
        changed.add(r.id);
        keys.add(r.company_key);
      }
    }
  const groups = swept
    ? [...keys]
    : db
        .query<{ company_key: string }, []>("SELECT company_key FROM jobs GROUP BY company_key HAVING count(*) > 1")
        .all()
        .map(g => g.company_key);
  const isChanged = (r: Job) => !swept || changed.has(r.id);
  type State = Pick<Job, "status" | "resume_sha" | "resume_frozen_at" | "fill_checkpoint" | "submitted_at" | "url" | "source" | "location">;
  const stateOf = db.query<State, [number]>(
    "SELECT status, resume_sha, resume_frozen_at, fill_checkpoint, submitted_at, url, source, location FROM jobs WHERE id = ?",
  );
  let merged = 0;
  for (const key of groups) {
    if (due()) {
      yield;
      since = performance.now();
    }
    const rows = lightJobsOf(key).sort((a, b) => foldRank(b.status) - foldRank(a.status) || a.id - b.id);
    if (rows.length < 2) continue;
    const kept: Job[] = [];
    const keptChanged: Job[] = [];
    for (const r of rows) {
      if (due()) {
        yield;
        since = performance.now();
      }
      const twin = foldRank(r.status) === 9 ? null : findTwin(r, isChanged(r) ? kept : keptChanged);
      // Between pauses the app keeps working, so both rows may have moved on since they were read: decide
      // on them as they are now, and fold into the kept row as it is now (fold leaves the listing of a job
      // whose application has started alone), reading and writing in one transaction.
      const decided =
        twin &&
        db
          .transaction(() => {
            const current = stateOf.get(r.id);
            // An application already started (frozen resume, checkpoint, submission) is never folded away,
            // whatever its status: keep both and say so once on the started one.
            const started = !!current && applicationStarted(current);
            const into = getJob(twin.id);
            if (!current || foldRank(current.status) === 9 || started || !into) return { started };
            const description = descriptionOf(r);
            // Gone before the fold, which may make its URL the one the twin applies through. Its listing as
            // it is now: the app may have found the employer's own form for it during the pause.
            moveSources(r.id, twin.id);
            deleteJob(r.id);
            fold(into, current.url, current.source, current.location, description);
            return null;
          })
          .immediate();
      if (!twin || decided) {
        kept.push(r);
        if (isChanged(r)) keptChanged.push(r);
        if (twin && decided?.started) {
          const note = `Kept apart from duplicate #${twin.id}: an application was already started here`;
          if (!db.query("SELECT 1 FROM events WHERE job_id = ? AND message = ?").get(r.id, note)) logEvent("system", note, r.id);
        }
        continue;
      }
      merged++;
    }
  }
  kvSet("dedupe.swept", JSON.stringify(now));
  if (merged) logEvent("system", `Folded ${merged} duplicate postings into existing jobs`);
}

// Every column a caller may set. `id` never changes and `updated_at` is stamped on every write.
export type JobFields = Partial<Omit<Job, "id" | "updated_at" | "status">> & { status?: never };
export type Move = Omit<JobFields, "status"> & { status: Status };
const WRITABLE_JOB_COLUMNS: Record<Exclude<keyof JobFields, "status">, true> = {
  url: true,
  source: true,
  company: true,
  title: true,
  location: true,
  description: true,
  score: true,
  rationale: true,
  concerns: true,
  resume_changes: true,
  pending: true,
  note: true,
  found_at: true,
  posted_at: true,
  submitted_at: true,
  resume_sha: true,
  resume_frozen_at: true,
  dedupe_key: true,
  company_key: true,
  approved_by: true,
  checklist: true,
  practice_assessment: true,
  fill_checkpoint: true,
  hold_reason: true,
  feedback: true,
  hand_picked: true,
  locate_tries: true,
  deferred_at: true,
};

function writableKeys(fields: object) {
  const keys = Object.keys(fields);
  if (keys.includes("status")) throw new Error("jobs.status can only change through moveJob");
  const unknown = keys.filter(k => !Object.hasOwn(WRITABLE_JOB_COLUMNS, k));
  if (unknown.length) throw new Error(`Not a writable jobs column: ${unknown.join(", ")}`);
  return keys as (keyof JobFields)[];
}

export function writeJob(id: number, fields: JobFields) {
  const keys = writableKeys(fields);
  if (!keys.length) return;
  const sets = keys.map(k => `${k} = ?`).join(", ");
  db.query(`UPDATE jobs SET ${sets}, updated_at = datetime('now') WHERE id = ?`).run(...keys.map(k => fields[k] ?? null), id);
}

export function updateJob(id: number, fields: JobFields) {
  if (!Object.keys(fields).length) return;
  db.transaction(() => {
    writeJob(id, fields);
    // The text a job was set aside for the lack of: it is assessed now, by the same rules as any other.
    if (hasPostingText(fields.description) && isUnread(getJob(id))) moveJob(id, "held", to.triaged());
  })();
  emit({ type: "job", jobId: id });
}
// Held only because its posting's text could not be read.
export const isUnread = (job: Pick<Job, "status" | "hold_reason" | "note"> | null) =>
  job?.status === "held" && job.hold_reason === "review" && job.note === UNREAD_NOTE;

const closeGates = (ids: readonly number[]) => {
  const list = JSON.stringify(ids);
  db.query("UPDATE question_gates SET state = 'closed' WHERE state = 'open' AND job_id IN (SELECT value FROM json_each(?))").run(list);
  db.query("UPDATE fill_state SET manual_gate = NULL WHERE manual_gate IS NOT NULL AND job_id IN (SELECT value FROM json_each(?))").run(list);
};

export function moveJob(id: number, from: Status | readonly Status[], move: Move, opts: { quiet?: boolean } = {}): boolean {
  const sources: readonly Status[] = typeof from === "string" ? [from] : from;
  const { status: target, ...columns } = move;
  for (const source of sources) if (!canMove(source, target)) throw new Error(`illegal job transition ${source} → ${target}`);
  if (target === "held" && !columns.hold_reason) throw new Error("a held job needs a hold_reason");
  const fields: JobFields = { ...columns, hold_reason: target === "held" ? (columns.hold_reason ?? null) : null };
  const keys = writableKeys(fields);
  const sets = ["status = ?", ...keys.map(k => `${k} = ?`)].join(", ");
  const moved = db.transaction(() => {
    const row = db
      .query<{ id: number }, (string | number | null)[]>(
        `UPDATE jobs SET ${sets}, updated_at = datetime('now') WHERE id = ? AND status IN (SELECT value FROM json_each(?)) RETURNING id`,
      )
      .get(target, ...keys.map(k => fields[k] ?? null), id, JSON.stringify(sources));
    if (!row) return false;
    if (!PARKED.includes(target)) closeGates([id]);
    // A job leaving "skipped" gets back the posting text archived while it sat there.
    if (target !== "skipped" && sources.includes("skipped")) restoreDescription(db, ARCHIVE, id);
    return true;
  })();
  if (moved && !opts.quiet) emit({ type: "job", jobId: id });
  return moved;
}

function moveWhere(from: Status, target: Status, sql: string): number {
  if (!canMove(from, target)) throw new Error(`illegal job transition ${from} → ${target}`);
  return db.transaction(() => {
    const ids = db
      .query<{ id: number }, [string, string]>(sql)
      .all(target, from)
      .map(r => r.id);
    if (!PARKED.includes(target)) closeGates(ids);
    return ids.length;
  })();
}

// A prep worker does not survive a restart: its jobs go back in the queue. Returns how many. (Counted
// from the rows themselves: `changes` would include what the status-history trigger writes.)
export const requeueInterruptedPrep = () => moveWhere("prepping", "triaged", "UPDATE jobs SET status = ?, hold_reason = NULL WHERE status = ? RETURNING id");

// Sends held jobs back through triage. Returns how many.
export const releaseHeldJobs = () =>
  moveWhere("held", "found", "UPDATE jobs SET status = ?, note = NULL, hold_reason = NULL, updated_at = datetime('now') WHERE status = ? RETURNING id");
// Only the jobs held because their employer is a target (prep.ts, rubric.ts) or at triage (scan.ts),
// not those the owner held by hand.
export const releaseTargetHolds = () =>
  moveWhere(
    "held",
    "found",
    "UPDATE jobs SET status = ?, note = NULL, hold_reason = NULL, updated_at = datetime('now') WHERE status = ? AND hold_reason IN ('triage', 'target') RETURNING id",
  );

// Only a job awaiting approval waits on a deferral (reconsiderDeferred). Reading it by status uses the
// status index: deferred_at has none, and this runs on every scheduler pump.
export const deferredJobs = () => db.query<Job, []>("SELECT * FROM jobs WHERE status = 'awaiting_approval' AND deferred_at IS NOT NULL").all();

// ---- status history: written by triggers on jobs (schema.ts), only read here

export interface StatusChange {
  from_status: Status;
  to_status: Status;
  note: string | null;
  approved_by: "user" | "auto" | null;
  at: string;
}
// Every status a job has moved through since history began, oldest first.
export const statusHistory = (jobId: number, limit = 500) =>
  db
    .query<StatusChange, [number, number]>("SELECT from_status, to_status, note, approved_by, at FROM status_changes WHERE job_id = ? ORDER BY id LIMIT ?")
    .all(jobId, limit);
// The status each of these jobs last moved from. A job with no recorded move is left out.
export const lastMovedFrom = (jobIds: readonly number[]) =>
  new Map(
    db
      .query<{ job_id: number; from_status: Status }, [string]>(
        `SELECT job_id, from_status FROM status_changes WHERE id IN (
          SELECT max(id) FROM status_changes WHERE job_id IN (SELECT value FROM json_each(?)) GROUP BY job_id)`,
      )
      .all(JSON.stringify(jobIds))
      .map(r => [r.job_id, r.from_status]),
  );

// ---- events

export interface EventRow {
  id: number;
  job_id: number | null;
  worker: string | null;
  kind: string;
  message: string;
  at: string;
}

// How many steps `worker` has logged for a job since event `after`.
export const stepsSince = (jobId: number, worker: string, after: number) =>
  db
    .query<{ n: number }, [number, number, string]>("SELECT count(*) AS n FROM events WHERE id > ? AND job_id = ? AND worker = ? AND kind = 'step'")
    .get(after, jobId, worker)?.n ?? 0;
// How many steps `worker` has logged, for any job or none, since event `after`.
export const workerStepsSince = (worker: string, after: number) =>
  db.query<{ n: number }, [number, string]>("SELECT count(*) AS n FROM events WHERE id > ? AND worker = ? AND kind = 'step'").get(after, worker)?.n ?? 0;

export function logEvent(kind: string, message: string, jobId?: number | null, worker?: string) {
  db.query("INSERT INTO events (job_id, worker, kind, message) VALUES (?, ?, ?, ?)").run(jobId ?? null, worker ?? null, kind, message.slice(0, 4000));
  emit(jobId == null ? { type: "event" } : { type: "event", jobId });
}

// What one worker run used, as its CLI reported it. `input` is tokens read at full price (cache writes
// included), `cached` tokens read from the provider's cache, `output` tokens written. `cost` is Claude
// Code's own dollar figure. `partial` marks a run stopped before its CLI totalled it: `output` is then
// short. `window` and `week` are the percent of Codex's 5-hour and weekly allowance used after the run.
export interface TokenUse {
  input: number;
  cached: number;
  output: number;
  cost?: number;
  partial?: boolean;
  window?: number;
  week?: number;
}
export function logUsage(worker: string, model: string, use: TokenUse | null, jobId?: number | null) {
  if (use && use.input + use.cached + use.output > 0) logEvent("usage", JSON.stringify({ model, ...use }), jobId, worker);
}
export interface UsageRow {
  stage: string;
  model: string;
  runs: number;
  jobs: number;
  input: number;
  cached: number;
  output: number;
  cost: number | null;
}
// Token use over the last `days` days, by stage and model, the largest first.
export const usageSince = (days: number) =>
  db
    .query<UsageRow, [string]>(
      `SELECT coalesce(worker, '?') AS stage, coalesce(json_extract(message, '$.model'), '?') AS model, count(*) AS runs, count(DISTINCT job_id) AS jobs,
        sum(json_extract(message, '$.input')) AS input, sum(json_extract(message, '$.cached')) AS cached,
        sum(json_extract(message, '$.output')) AS output, sum(json_extract(message, '$.cost')) AS cost
      FROM events WHERE kind = 'usage' AND json_valid(message) AND at >= datetime('now', ?)
      GROUP BY 1, 2 ORDER BY sum(json_extract(message, '$.input')) + sum(json_extract(message, '$.cached')) + sum(json_extract(message, '$.output')) DESC`,
    )
    .all(`-${days} days`);

// The newest event's id, so a run can later ask for only the events logged after it started.
export const lastEventId = () => db.query<{ id: number | null }, []>("SELECT MAX(id) AS id FROM events").get()?.id ?? 0;
// A worker's steps and messages since `afterId`, newest first.
export const workerEvents = (worker: string, afterId: number, limit = 8) =>
  db
    .query<EventRow, [string, number, number]>("SELECT * FROM events WHERE worker = ? AND id > ? AND kind IN ('step', 'agent') ORDER BY id DESC LIMIT ?")
    .all(worker, afterId, limit);

// Newest first; `before` pages back from an event id, `kinds` keeps only those kinds.
export const recentEvents = (limit = 150, before: number | null = null, kinds: readonly string[] = []) =>
  db
    .query<EventRow, [number, number, string, number]>(
      `SELECT id, job_id, worker, kind, message, at FROM events
      WHERE id < ?1 AND (?2 = 0 OR kind IN (SELECT value FROM json_each(?3)))
      ORDER BY id DESC LIMIT ?4`,
    )
    .all(before ?? Number.MAX_SAFE_INTEGER, kinds.length, JSON.stringify(kinds), limit);

// The agents' step-by-step chatter: each step taken, each tool call, each message. Useful while an
// application is in flight and for a while after; everything else in events is a decision or an outcome.
const CHATTER = JSON.stringify(["step", "tool", "agent"]);
// What the highlights leave out: the chatter, and each run's token count (GET /api/usage adds those up).
const QUIET = JSON.stringify(["step", "tool", "agent", "usage"]);

// Without the chatter: what a person scanning the feed cares about.
export const highlightEvents = (limit = 80, before: number | null = null, kinds: readonly string[] = []) =>
  db
    .query<Omit<EventRow, "worker"> & { company: string | null; title: string | null }, [string, number, number, string, number]>(
      `
      SELECT e.id, e.job_id, e.kind, e.message, e.at, j.company, j.title
      FROM events e
      LEFT JOIN jobs j ON j.id = e.job_id
      WHERE e.kind NOT IN (SELECT value FROM json_each(?1)) AND e.id < ?2 AND (?3 = 0 OR e.kind IN (SELECT value FROM json_each(?4)))
      ORDER BY e.id DESC
      LIMIT ?5`,
    )
    .all(QUIET, before ?? Number.MAX_SAFE_INTEGER, kinds.length, JSON.stringify(kinds), limit);

// Removes chatter older than `days`; returns how many records went. Nothing else is ever removed:
// approvals, gates, errors, mail and what the user did stay for good.
export function pruneChatter(days: number): number {
  if (!(days > 0)) return 0;
  return db
    .query<{ id: number }, [string, string]>("DELETE FROM events WHERE kind IN (SELECT value FROM json_each(?)) AND at < datetime('now', ?) RETURNING id")
    .all(CHATTER, `-${days} days`).length;
}

export const jobEvents = (jobId: number, limit = 200) =>
  db
    .query<Pick<EventRow, "worker" | "kind" | "message" | "at">, [number, number]>(
      "SELECT worker, kind, message, at FROM events WHERE job_id = ? ORDER BY id DESC LIMIT ?",
    )
    .all(jobId, limit);

// ---- kv: small durable values keyed by name

export const kvGet = (key: string) => db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key)?.value ?? null;
export const kvSet = (key: string, value: string) =>
  db.query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
export const kvDelete = (key: string) => db.query("DELETE FROM kv WHERE key = ?").run(key);
// Every entry whose key starts with `prefix`, oldest first.
export const kvEntries = (prefix: string) =>
  db
    .query<{ key: string; value: string }, [string, string]>("SELECT key, value FROM kv WHERE substr(key, 1, length(?)) = ? ORDER BY rowid")
    .all(prefix, prefix);
// The same get, set and drop on any database (a test's own).
export const kvOn = (database: typeof db) => {
  const get = (key: string) => database.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key)?.value ?? null;
  const set = (key: string, value: string) =>
    database.query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  return {
    get,
    set,
    drop: (key: string) => database.query("DELETE FROM kv WHERE key = ?").run(key),
  };
};

// A fresh database has nothing worth telling; an existing one records what changed under it.
if (dbExisted) for (const migration of appliedMigrations) logEvent("system", `Database schema upgraded to version ${migration.version} (${migration.name})`);
const plainBackup = dbExisted ? plainPasswordBackup(DB_PATH, MIGRATIONS) : null;
if (plainBackup) {
  console.warn(plainBackupWarning(plainBackup));
  logEvent("system", plainBackupWarning(plainBackup));
}
