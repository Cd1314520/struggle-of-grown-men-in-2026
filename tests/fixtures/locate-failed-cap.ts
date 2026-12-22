// A job that makes every locate run fail before reporting it does not stay at the head of the queue
// forever: its first three failed runs cost no try, from the fourth on each counts, so it is set
// aside as failed, where the owner can retry it. Once a job has failed three runs, jobs that have not go first,
// and it is run alone, so the jobs batched with it are not lost with it.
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

const add = (n: number) => {
  const id = insertJob(
    { url: `https://www.linkedin.com/jobs/view/${n}`, source: "linkedin", company: `Acme ${n}`, title: "Engineer", location: "Austin, TX", description: null },
    "locating",
  );
  assert(id);
  return id;
};
const poison = add(1);
const mates = [add(2), add(3)];

// The run crashes whenever the poison job is in its batch; otherwise it reports every job it was given.
const batches: number[][] = [];
const worker: RunWorker = opts => {
  const ids = [...opts.prompt.matchAll(/^(\d+) \|/gm)].map(m => Number(m[1]));
  batches.push(ids);
  const done = (async () => {
    if (ids.includes(poison)) return { status: "error" as const, lastText: "" };
    const report = opts.tools["no_posting"]?.handler;
    assert(report);
    for (const job_id of ids) await report({ job_id, reason: "checked" });
    return { status: "completed" as const, lastText: "" };
  })();
  return { done, abort: () => undefined };
};

// Failed runs one to three: nothing counts, nothing is skipped.
for (let n = 1; n <= 3; n++) {
  await locateEmployerPostings(worker);
  for (const id of [poison, ...mates]) {
    assert.equal(getJob(id)?.status, "locating", `failed run ${n} leaves job ${id} to try again`);
    assert.equal(getJob(id)?.locate_tries, 0, `failed run ${n} costs job ${id} no try`);
  }
}

// A job that has not failed goes ahead of the three-time failures; then the poison job runs alone,
// and its fourth failed run counts as a try.
const fresh = add(4);
batches.length = 0;
await locateEmployerPostings(worker);
assert.deepEqual(batches, [[fresh], [poison]], "the fresh job first, then the poison job alone");
assert.equal(getJob(fresh)?.status, "skipped");
assert.equal(getJob(poison)?.status, "locating");
assert.equal(getJob(poison)?.locate_tries, 1, "the fourth failed run counts");

// Its fifth failed run is its second try: it is skipped, and the jobs batched with it are then reported.
batches.length = 0;
await locateEmployerPostings(worker);
assert.deepEqual(batches, [[poison]]);
assert.equal(getJob(poison)?.status, "failed", "no run ever reported it, so it was not looked for and not found");
assert.match(getJob(poison)?.note ?? "", /search runs kept failing/);
batches.length = 0;
await locateEmployerPostings(worker);
assert.deepEqual(batches, [[mates[0]], [mates[1]]]);
for (const id of mates) {
  assert.equal(getJob(id)?.status, "skipped");
  assert.match(getJob(id)?.note ?? "", /checked/, `job ${id} was reported, not given up on`);
}
