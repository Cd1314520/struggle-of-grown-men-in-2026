#!/usr/bin/env bun
// Brings the applications made with Internscouter (the owner's earlier Python tool) into the app, so
// they count as sent: the same posting is never applied to twice, and autoApply.perEmployer sees them.
// Reads <dir>/data/status.json (key -> Status, Applied On) and <dir>/data/jobs_db.json (key -> posting).
// Applied rows become submitted, Rejected ones rejected_by_company, Skip ones skipped; anything else is
// left out. A posting already in the database takes the status only while nothing was started for it, so
// running it again changes nothing.
// Stop the app first: it writes the app's own database (AUTO_APPLY_DATA, or data/).
//
//   bun scripts/import-internscouter-applications.ts E:\Job_Search [--apply]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applicationStarted, canMove, to, UNASSESSED, wasSent } from "../src/status";

interface Row {
  Company?: string;
  Title?: string;
  Location?: string;
  Link?: string;
  ATS?: string;
}
interface Status {
  Status?: string;
  "Applied On"?: string;
  Notes?: string;
}

const [dir, flag] = process.argv.slice(2);
if (!dir) throw new Error("usage: bun scripts/import-internscouter-applications.ts <Internscouter folder> [--apply]");
const apply = flag === "--apply";
// Opening the database upgrades it, so a dry run, which needs none of it, leaves it closed.
const store = apply ? await import("../src/db") : null;
const statuses = JSON.parse(readFileSync(join(dir, "data", "status.json"), "utf8")) as Record<string, Status>;
const postings = JSON.parse(readFileSync(join(dir, "data", "jobs_db.json"), "utf8")) as Record<string, { row?: Row }>;

const counts: Record<string, number> = {};
const count = (what: string) => (counts[what] = (counts[what] ?? 0) + 1);
for (const [key, st] of Object.entries(statuses)) {
  const row = postings[key]?.row;
  const kind = st.Status === "Applied" ? "submitted" : st.Status === "Rejected" ? "rejected" : st.Status === "Skip" ? "skipped" : null;
  if (!kind) {
    count(`left out (${st.Status ?? "no status"})`);
    continue;
  }
  if (!row?.Link || !row.Company || !row.Title) {
    count("no posting on record");
    console.log(`  no posting for ${key} (${st.Status})`);
    continue;
  }
  if (!store) {
    count(kind);
    continue;
  }
  const { findTwin, getJob, insertJob, knownJobId, logEvent, moveJob } = store;
  const posting = { url: row.Link, source: "internscouter", company: row.Company, title: row.Title, location: row.Location ?? null, description: null };
  // A posting the app already has takes the status too, so it is not applied to again.
  const id = insertJob(posting) ?? knownJobId(row.Link) ?? findTwin(posting)?.id;
  const job = id === undefined ? null : getJob(id);
  // Only a job nothing was started for; a skip only takes one still waiting.
  const open = kind !== "skipped" || [...UNASSESSED, "held", "awaiting_approval"].includes(job?.status ?? "skipped");
  if (!job || !open || applicationStarted(job) || wasSent(job) || !canMove(job.status, kind === "skipped" ? "skipped" : "submitted")) {
    count("already here");
    continue;
  }
  const note = `Imported from Internscouter (${key}): ${st.Status}${st["Applied On"] ? ` on ${st["Applied On"]}` : ""}${st.Notes ? `; ${st.Notes}` : ""}`;
  if (kind === "skipped") moveJob(job.id, job.status, to.skipped(note));
  else {
    // Sent on the day Internscouter recorded, not today.
    const sentAt = st["Applied On"] ? new Date(`${st["Applied On"]}T12:00:00Z`).toISOString() : new Date().toISOString();
    moveJob(job.id, job.status, { ...to.submitted(note), submitted_at: sentAt });
    if (kind === "rejected") moveJob(job.id, "submitted", to.outcome("rejected_by_company", note));
  }
  logEvent("system", note, job.id, "import");
  count(kind);
}
console.log(apply ? "Imported:" : "Would import (dry run; pass --apply):", counts);
