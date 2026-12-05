// A job the owner held or submitted while its employer's posting was being looked up: locate must log
// that it ignored the result, register no board, and tell the agent so, rather than report success.
import assert from "node:assert/strict";
import { mock } from "bun:test";
import type { Company } from "../../src/ats";
import type { Job } from "../../src/db";

assert(process.env["AUTO_APPLY_DATA"], "isolated data dir required");

const registered: string[] = [];
const watched: string[] = [];
// What probeEmployer does for a job, by id; it runs while the job's page is "being fetched".
const probes = new Map<number, () => { company: Company; posting: { url: string; description: string } } | null>();

const realAts = await import("../../src/ats");
await mock.module("../../src/ats", () => ({
  ...realAts,
  addCompany: (c: Company) => (registered.push(`${c.ats}/${c.slug}`), true),
  fetchDescription: () => Promise.resolve("A description long enough."),
  watchBoardOf: (url: string) => (watched.push(url), Promise.resolve(null)),
}));
const realBoards = await import("../../src/boards");
await mock.module("../../src/boards", () => ({
  ...realBoards,
  probeEmployer: (job: Job) => Promise.resolve(probes.get(job.id)?.() ?? null),
  linkedinDescription: () => Promise.resolve(null),
}));
globalThis.fetch = (() => Promise.resolve(new Response("ok", { status: 200 }))) as unknown as typeof fetch;

const { db, getJob, insertJob } = await import("../../src/db");
const { locateEmployerPostings } = await import("../../src/locate");
type RunWorker = import("../../src/worker").RunWorker;

let n = 0;
function locating() {
  const id = insertJob(
    {
      url: `https://www.linkedin.com/jobs/view/${++n}`,
      source: "linkedin",
      company: `Co ${n}`,
      title: `Engineer ${n}`,
      location: "Austin, TX",
      description: null,
    },
    "locating",
  );
  assert(id);
  return id;
}
const setStatus = (id: number, status: string) => db.run("UPDATE jobs SET status = ? WHERE id = ?", [status, id]);
const events = (id: number) => (db.query("SELECT message FROM events WHERE job_id = ? ORDER BY id").all(id) as { message: string }[]).map(e => e.message);
const noWorker: RunWorker = () => {
  throw new Error("no worker expected");
};

// The posting the employer has; job `known` already points at it.
const known = insertJob({
  url: "https://boards.greenhouse.io/acme/jobs/1",
  source: "greenhouse",
  company: "Acme",
  title: "Engineer",
  location: "Austin, TX",
  description: "x",
});
assert(known);
const company: Company = { name: "Acme", ats: "greenhouse", slug: "acme" };

// 1. Found by probing the employer's board, held meanwhile, and the posting is already a job (merge path).
const held = locating();
probes.set(held, () => (setStatus(held, "held"), { company, posting: { url: "https://boards.greenhouse.io/acme/jobs/1", description: "d".repeat(400) } }));
// 2. Found by probing, submitted meanwhile, and the posting is new (move path).
const sent = locating();
probes.set(sent, () => (setStatus(sent, "submitted"), { company, posting: { url: "https://boards.greenhouse.io/acme/jobs/2", description: "d".repeat(400) } }));
await locateEmployerPostings(noWorker);
assert.deepEqual(registered, [], "no board is registered for a stale result");
assert.equal(getJob(held)?.status, "held");
assert.equal(getJob(sent)?.status, "submitted");
for (const id of [held, sent]) {
  const log = events(id);
  assert(!log.some(m => m.includes("Found on the employer's board")), log.join("\n"));
  assert(
    log.some(m => m.startsWith("Ignored ") && m.includes("no longer being located")),
    log.join("\n"),
  );
}

// 3. Reported by the locate agent, after the owner held one job and submitted another.
const heldByAgent = locating();
const sentByAgent = locating();
const replies: unknown[] = [];
const run: RunWorker = opts => {
  const found = opts.tools["found_posting"];
  assert(found);
  const done = (async () => {
    setStatus(heldByAgent, "held");
    replies.push(await found.handler({ job_id: heldByAgent, url: "https://boards.greenhouse.io/acme/jobs/1", description: "d".repeat(400) }));
    setStatus(sentByAgent, "submitted");
    replies.push(await found.handler({ job_id: sentByAgent, url: "https://boards.greenhouse.io/acme/jobs/3", description: "d".repeat(400) }));
    return { status: "completed" as const, lastText: "" };
  })();
  return { done, abort: () => undefined };
};
await locateEmployerPostings(run);
assert.deepEqual(watched, [], "no board is watched for a stale result");
assert.equal(getJob(heldByAgent)?.status, "held");
assert.equal(getJob(sentByAgent)?.status, "submitted");
for (const reply of replies) {
  assert.equal(typeof reply, "string");
  assert.doesNotMatch(reply as string, /^Recorded/);
  assert.match(reply as string, /ignored/i);
}
for (const id of [heldByAgent, sentByAgent]) {
  const log = events(id);
  assert(!log.some(m => m.includes("Found the employer's posting")), log.join("\n"));
  assert(
    log.some(m => m.startsWith("Ignored ") && m.includes("no longer being located")),
    log.join("\n"),
  );
}
const unowned = (db.query("SELECT message FROM events WHERE job_id IS NULL").all() as { message: string }[]).map(e => e.message);
assert(!unowned.some(m => /Found the employer's posting|Watching /.test(m)), unowned.join("\n"));
