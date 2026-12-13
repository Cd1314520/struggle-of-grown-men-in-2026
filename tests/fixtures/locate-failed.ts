// A locate run that fails (expired login, timeout, error) says nothing about the jobs it did not report:
// they stay in locating and the failed run costs them no try. A run that finishes without reporting a
// job still counts, and a job's second such run skips it.
import assert from "node:assert/strict";
import { mock } from "bun:test";
import type { Job } from "../../src/db";

assert(process.env["AUTO_APPLY_DATA"], "isolated data dir required");

const realBoards = await import("../../src/boards");
await mock.module("../../src/boards", () => ({
  ...realBoards,
  probeEmployer: (_job: Job) => Promise.resolve(null),
  linkedinDescription: () => Promise.resolve(null),
}));

const { getJob, insertJob } = await import("../../src/db");
const { locateEmployerPostings } = await import("../../src/locate");
type RunWorker = import("../../src/worker").RunWorker;
type WorkerStatus = import("../../src/worker").WorkerStatus;

const id = insertJob(
  { url: "https://www.linkedin.com/jobs/view/1", source: "linkedin", company: "Acme", title: "Engineer", location: "Austin, TX", description: null },
  "locating",
);
assert(id);
const worker =
  (status: WorkerStatus): RunWorker =>
  () => ({ done: Promise.resolve({ status, lastText: "" }), abort: () => undefined });

for (const status of ["error", "aborted", "error"] as const) {
  await locateEmployerPostings(worker(status));
  assert.equal(getJob(id)?.status, "locating", `a run that ended "${status}" leaves the job to try again`);
  assert.equal(getJob(id)?.locate_tries, 0, `a run that ended "${status}" costs no try`);
}

// A run that finishes without reporting it counts; the next one gives up on it.
let runs = 0;
const completed: RunWorker = () => (runs++, { done: Promise.resolve({ status: "completed" as const, lastText: "" }), abort: () => undefined });
await locateEmployerPostings(completed);
assert.equal(runs, 2, "the job's second try comes in the next batch");
assert.equal(getJob(id)?.status, "skipped");
