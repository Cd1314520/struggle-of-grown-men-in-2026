import { addCompany, fetchDescription, watchBoardOf } from "./ats";
import { isBoardUrl, linkedinDescription, probeEmployer } from "./boards";
import { config } from "./config";
import { findTwin, jobsByStatus, kvDelete, kvGet, kvSet, lastEventId, logEvent, moveJob, relocateJob, updateJob, workerStepsSince } from "./db";
import { errorMessage } from "./errors";
import { countOne, usedToday } from "./limits";
import { arg, S, schema, type RunWorker } from "./worker";
import { to } from "./status";
import { addCompanyTool, render, workDir } from "./worker-tools";

const LOCATE_BATCH = 8;
// Job sites by their own domain, not any name that ends like one. Of Google only its search (and its job
// listings there): careers.google.com and google.com/about/careers are Google as an employer.
const NOT_EMPLOYER =
  /^https?:\/\/(?:(?:[\w-]+\.)*(?:linkedin|indeed|dice|ziprecruiter|glassdoor|simplyhired|monster|lensa|builtin|jooble|talent|careerbuilder|jobgether)\.com(?::\d+)?(?:[/?#]|$)|(?:www\.)?google\.com\/(?:search|url)\b)/i;
export const isJobSite = (url: string) => NOT_EMPLOYER.test(url);
export const locatePerDay = () => config.limits.locatePerDay ?? 40;
// Steps (searches, pages read) a job may cost the search agent, counted over its batch; 0 = no cap.
export const locateSteps = () => config.limits.locateSteps ?? 0;
// Whether a batch of `jobs` that has taken `steps` has spent its allowance.
export const overLocateCap = (steps: number, jobs: number, perJob = locateSteps()) => perJob > 0 && steps >= perJob * jobs;
// Failed runs (error, timeout, expired login) a job may sit through unreported before they count as
// tries: a job that breaks every run it is in would otherwise stay at the head of the queue for good.
const FREE_FAILURES = 3;
const failedKey = (id: number) => `locate.failed.${id}`;
const failedRuns = (id: number) => Number(kvGet(failedKey(id)) ?? 0);

// What is logged when the owner held, submitted or otherwise acted on a job while its posting was being found.
const ignoredPosting = (url: string) => `Ignored the employer's posting ${url}: the job is no longer being located`;

export async function locateEmployerPostings(run: RunWorker) {
  for (const job of jobsByStatus("locating")) {
    if (!isBoardUrl(job.url)) {
      moveJob(job.id, "locating", to.triaged());
      continue;
    }
    const hit = await probeEmployer(job);
    if (!hit) continue;
    if (relocateJob(job, hit.posting.url, hit.posting.description ?? (await fetchDescription(hit.posting.url, job.company))) === "stale") {
      logEvent("system", ignoredPosting(hit.posting.url), job.id, "locate");
      continue;
    }
    try {
      addCompany(hit.company);
    } catch (err) {
      logEvent("error", `Not watching ${hit.company.ats}/${hit.company.slug}: ${errorMessage(err)}`, job.id, "locate");
    }
    logEvent("system", `Found on the employer's board: ${hit.company.ats}/${hit.company.slug}`, job.id, "locate");
  }
  const cap = locatePerDay();
  for (;;) {
    const room = Math.min(LOCATE_BATCH, cap - usedToday("locate"));
    // Jobs that have failed FREE_FAILURES runs wait behind the others and then run one at a time, so
    // the job that breaks the run does not take its batch down with it.
    const queue = room > 0 ? jobsByStatus("locating") : [];
    const fresh = queue.filter(j => failedRuns(j.id) < FREE_FAILURES);
    const batch = fresh.length ? fresh.slice(0, room) : queue.slice(0, 1);
    if (!batch.length) break;
    const open = new Map(batch.map(j => [j.id, j]));
    for (const j of batch) {
      countOne("locate");
      updateJob(j.id, { locate_tries: j.locate_tries + 1 });
    }
    const perJob = locateSteps();
    const firstEvent = lastEventId();
    const { done, abort } = run({
      name: "locate",
      builtins: ["read", "write", "web_search"],
      model: config.models.locate,
      cwd: workDir(),
      maxTime: "25m",
      prompt: render("locate", {
        jobs: batch.map(j => `${j.id} | ${j.company} | ${j.title} | ${j.location ?? "?"} | ${j.source}`).join("\n"),
        budget:
          perJob > 0
            ? `- Keep to about ${perJob} searches and page reads a job. When that has not found the posting, call \`no_posting\` and go on to the next job: the whole task is stopped once it has taken ${perJob * batch.length} steps, and jobs not reported by then are lost.`
            : "",
      }),
      tools: {
        found_posting: {
          description: "Record the employer's own posting for one job.",
          parameters: schema({
            job_id: S.int("Job id from the list"),
            url: S.str("Direct URL of the posting on the employer's site"),
            description: S.str("Full job description text from that page"),
          }),
          handler: async args => {
            const job_id = arg.int(args, "job_id"),
              url = arg.str(args, "url");
            const job = open.get(job_id);
            if (!job) return "ERROR: unknown job id, or already reported.";
            if (!/^https?:\/\//i.test(url) || isJobSite(url))
              return "ERROR: that is a job site, not the employer's own posting. Find the employer's page or call no_posting.";
            const status = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000) }).then(
              r => r.status,
              () => 0,
            );
            if (status === 404 || status === 410) return `ERROR: that URL answers ${status}. Check it, or call no_posting.`;
            open.delete(job_id);
            const text = (arg.optStr(args, "description") ?? "").trim();
            const result = relocateJob(
              job,
              url,
              text.length >= 300 ? text : ((await fetchDescription(url, job.company)) ?? job.description ?? (await linkedinDescription(job.url)) ?? text),
            );
            if (result === "stale") {
              logEvent("system", ignoredPosting(url), job_id, "locate");
              return "Ignored: this job is no longer being located (the owner acted on it meanwhile), so that result is out of date and nothing was recorded. Go on to the next job.";
            }
            const merged = result === "merged";
            logEvent("system", `Found the employer's posting: ${url}`, merged ? null : job_id, "locate");
            const board = await watchBoardOf(url, job.company);
            if (board) logEvent("system", `Watching ${board.name}'s board (${board.ats}/${board.slug}), found through a posting`, null, "locate");
            return merged ? "Recorded (that posting was already known)." : "Recorded.";
          },
        },
        add_company: addCompanyTool(postings => {
          const same = [...open.values()].flatMap(j =>
            postings
              .filter(p => findTwin({ company: j.company, title: p.title, description: null }, [j]))
              .map(p => `job ${j.id}: ${p.title} | ${p.location ?? "?"} | ${p.url}`),
          );
          return same.length
            ? `\nOn this board, with a title matching a job in your list:\n${same.slice(0, 12).join("\n")}`
            : "\nNo posting on this board has a title matching a job in your list.";
        }),
        no_posting: {
          description: "Report that a job has no findable posting on the employer's own site.",
          parameters: schema({ job_id: S.int("Job id from the list"), reason: S.str("Short reason") }),
          handler: args => {
            const job_id = arg.int(args, "job_id");
            if (!open.delete(job_id)) return "ERROR: unknown job id, or already reported.";
            if (!moveJob(job_id, "locating", to.skipped(`no posting on the employer's own site: ${arg.str(args, "reason")}`)))
              return "ERROR: that job is no longer being located.";
            return "Recorded.";
          },
        },
        locate_done: {
          description: "Finish the task.",
          parameters: schema({ summary: S.str("One-line summary") }),
          handler: args => (logEvent("system", `Locate: ${arg.str(args, "summary")}`), "Done."),
        },
      },
    });
    // A search that wanders costs more than the postings it might still find: stop the batch at its
    // allowance. Jobs it had not reported get their second try in a later batch, like any others left over.
    let capped = false as boolean; // set from the timer, which control-flow narrowing cannot see
    const watch = setInterval(() => {
      const steps = workerStepsSince("locate", firstEvent);
      if (!overLocateCap(steps, batch.length, perJob)) return;
      clearInterval(watch);
      capped = true;
      logEvent("system", `Locate stopped after ${steps} steps on ${batch.length} jobs (limits.locateSteps: ${perJob} a job), to save tokens`, null, "locate");
      abort("over its step allowance");
    }, 15_000);
    const res = await done;
    clearInterval(watch);
    for (const j of batch) if (!open.has(j.id)) kvDelete(failedKey(j.id));
    // A run that failed (expired login, timeout, error) says nothing about the jobs it did not report:
    // they keep their tries for a later run, for their first FREE_FAILURES such runs.
    const failed = res.status !== "completed" && !capped;
    for (const j of open.values()) {
      if (failed) {
        const runs = failedRuns(j.id);
        kvSet(failedKey(j.id), String(runs + 1));
        if (runs < FREE_FAILURES) {
          updateJob(j.id, { locate_tries: j.locate_tries });
          continue;
        }
      }
      if (j.locate_tries + 1 < 2) continue;
      // A run that failed never looked: the job is not "not found", and the owner can retry it.
      const end = failed
        ? to.failed("locate: the search runs kept failing before this job was reported; retry it")
        : to.skipped("could not find a posting on the employer's own site");
      if (moveJob(j.id, "locating", end)) kvDelete(failedKey(j.id));
    }
    if (failed) break;
  }
}
