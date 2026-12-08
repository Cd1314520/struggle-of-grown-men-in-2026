import { describe, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prelude = `
import assert from "node:assert/strict";
import { db, notifyJobChange } from ${JSON.stringify(join(import.meta.dir, "../src/db.ts"))};
import { computeStats as stats, stats as kept, STATS_DAYS } from ${JSON.stringify(join(import.meta.dir, "../src/stats.ts"))};
const NOW = Date.parse("2026-10-25T17:00:00Z");
let next = 1;
function job(fields = {}) {
  const id = next++;
  const row = { url: "https://ats.example/jobs/" + id, source: "test", company: "Acme", title: "Engineer " + id, status: "found", found_at: "2026-10-25 15:00:00", ...fields };
  const names = Object.keys(row);
  db.query("INSERT INTO jobs (id, " + names.join(", ") + ") VALUES (?" + ", ?".repeat(names.length) + ")").run(id, ...names.map(name => row[name]));
  return id;
}
const day = (s, d) => s.days.indexOf(d);
`;
function scenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-stats-"));
  try {
    const child = Bun.spawnSync([process.execPath, "--eval", prelude + body + "\ndb.close();"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, TZ: "America/Chicago", AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: join(dir, "profile") },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) throw new Error(`Stats scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("stats", () => {
  it("covers the last 30 local days, today last, with zeros on an empty database", () => {
    scenario(`
      const s = stats(NOW);
      assert.equal(s.days.length, STATS_DAYS);
      assert.equal(s.days.at(-1), "2026-10-25");
      assert.equal(s.days[0], "2026-09-26");
      assert.deepEqual(s.applied, Array(STATS_DAYS).fill(0));
      assert.deepEqual(s.funnel, { found: 0, assessed: 0, recommended: 0, approved: 0, applied: 0, responded: 0 });
      assert.deepEqual(s.response, { sent: 0, heard: 0 });
      assert.deepEqual(s.approvals, { auto: 0, user: 0 });
    `);
  });

  it("counts postings found and applications sent on the local day they happened", () => {
    scenario(`
      job({ found_at: "2026-10-25 15:00:00" });
      job({ found_at: "2026-10-25 02:00:00" });
      job({ found_at: "2026-10-20 12:00:00", status: "submitted", score: 90, submitted_at: "2026-10-25T03:30:00.000Z" });
      job({ found_at: "2026-10-20 12:00:00", status: "submitted", score: 90, submitted_at: "2026-10-23T18:00:00.000Z" });
      job({ found_at: "2026-09-01 12:00:00", status: "submitted", score: 90, submitted_at: "2026-09-02T12:00:00.000Z" });
      const s = stats(NOW);
      assert.equal(s.found[day(s, "2026-10-25")], 1);
      assert.equal(s.found[day(s, "2026-10-24")], 1);
      assert.equal(s.found[day(s, "2026-10-20")], 2);
      assert.equal(s.found.reduce((a, b) => a + b), 4);
      assert.equal(s.applied[day(s, "2026-10-24")], 1);
      assert.equal(s.applied[day(s, "2026-10-23")], 1);
      assert.equal(s.applied.reduce((a, b) => a + b), 2);
      assert.deepEqual(s.response, { sent: 2, heard: 0 });
    `);
  });

  it("counts each employer's answer once a day, from the status history", () => {
    scenario(`
      const a = job({ status: "submitted", score: 90, submitted_at: "2026-10-20T12:00:00.000Z" });
      const b = job({ status: "submitted", score: 90, submitted_at: "2026-10-20T12:00:00.000Z" });
      db.query("UPDATE jobs SET status = 'interview' WHERE id = ?").run(a);
      db.query("UPDATE jobs SET status = 'rejected_by_company' WHERE id = ?").run(b);
      db.query("UPDATE status_changes SET at = '2026-10-24 15:00:00'").run();
      db.query("INSERT INTO status_changes (job_id, from_status, to_status, at) VALUES (?, 'interview', 'offer', '2026-10-24 16:00:00')").run(a);
      const s = stats(NOW);
      assert.equal(s.responses[day(s, "2026-10-24")], 2);
      assert.equal(s.responses.reduce((x, y) => x + y), 2);
      assert.deepEqual(s.response, { sent: 2, heard: 2 });
    `);
  });

  it("follows the postings found in the window through each stage, never widening", () => {
    scenario(`
      job({ status: "skipped" });
      job({ status: "skipped", score: 30 });
      job({ status: "triaged", score: 70 });
      job({ status: "awaiting_approval", score: 75 });
      job({ status: "held", score: 85 });
      job({ status: "rejected", score: 66 });
      job({ status: "filling", score: 90, approved_by: "auto" });
      job({ status: "submitted", score: 92, approved_by: "user", submitted_at: "2026-10-25T14:00:00.000Z" });
      job({ status: "interview", score: 95, approved_by: "auto", submitted_at: "2026-10-24T14:00:00.000Z" });
      job({ status: "rejected_by_company", score: 80, submitted_at: "2026-10-22T14:00:00.000Z" });
      job({ status: "offer", score: 88 });
      job({ status: "awaiting_approval", score: 99, found_at: "2026-08-01 12:00:00" });
      const s = stats(NOW);
      assert.deepEqual(s.funnel, { found: 11, assessed: 10, recommended: 8, approved: 4, applied: 3, responded: 2 });
    `);
  });

  it("bands every application sent by Fit score, counting who moved it on and who turned it down", () => {
    scenario(`
      const sent = "2026-10-20T14:00:00.000Z";
      job({ status: "interview", score: 85, submitted_at: sent });
      const tested = job({ status: "rejected_by_company", score: 82, submitted_at: sent }); // an assessment, then a no: moved on
      db.query("INSERT INTO application_steps (job_id, kind, title, source) VALUES (?, 'assessment', 'Online test', 'mail')").run(tested);
      job({ status: "submitted", score: 81, submitted_at: sent });
      job({ status: "rejected_by_company", score: 72, submitted_at: sent });
      const called = job({ status: "rejected_by_company", score: 64, submitted_at: sent }); // an interview once, a no later
      db.query("INSERT INTO status_changes (job_id, from_status, to_status) VALUES (?, 'submitted', 'interview')").run(called);
      job({ status: "submitted", submitted_at: sent }); // imported, never assessed
      job({ status: "awaiting_approval", score: 90 }); // not sent
      const by = Object.fromEntries(stats(NOW).calibration.map(b => [b.label, [b.sent, b.advanced, b.rejected]]));
      assert.deepEqual(by, { "80 and up": [3, 2, 0], "70 to 79": [1, 0, 1], "60 to 69": [1, 1, 0], "Under 60": [0, 0, 0], "No score": [1, 0, 0] });
    `);
  });

  it("keeps its numbers until a job changes, and then for a few seconds more", () => {
    scenario(`
      assert.equal(kept(NOW).funnel.found, 0);
      notifyJobChange(job());
      assert.equal(kept(NOW + 5_000).funnel.found, 0);
      assert.equal(kept(NOW + 25_000).funnel.found, 1);
      job();
      assert.equal(kept(NOW + 120_000).funnel.found, 1);
    `);
  });

  // The queries before "stats indexes", as they were: the indexed ones must give the very same numbers.
  const before = `
    const RESPONDED = ["interview", "offer", "rejected_by_company"];
    const NOT_RECOMMENDED = ["found", "locating", "triaged", "prepping", "skipped"];
    const pad = n => String(n).padStart(2, "0");
    const localDay = d => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
    const dayOf = hour => localDay(new Date(hour.slice(0, 10) + "T" + hour.slice(11, 13) + ":00:00Z"));
    function calibrationBefore() {
      const rows = db.query(\`SELECT score,
          status IN (SELECT value FROM json_each(?1))
            OR EXISTS (SELECT 1 FROM status_changes c WHERE c.job_id = j.id AND c.to_status IN (SELECT value FROM json_each(?1)))
            OR EXISTS (SELECT 1 FROM application_steps s WHERE s.job_id = j.id AND s.kind IN (SELECT value FROM json_each(?2))) AS advanced,
          status = 'rejected_by_company' AS rejected
        FROM jobs j WHERE submitted_at IS NOT NULL\`).all(JSON.stringify(["interview", "offer"]), JSON.stringify(["assessment", "schedule", "interview"]));
      const bands = ["80 and up", "70 to 79", "60 to 69", "Under 60", "No score"].map(label => ({ label, sent: 0, advanced: 0, rejected: 0 }));
      for (const r of rows) {
        const band = bands[r.score === null ? 4 : r.score >= 80 ? 0 : r.score >= 70 ? 1 : r.score >= 60 ? 2 : 3];
        band.sent++;
        if (r.advanced) band.advanced++;
        else if (r.rejected) band.rejected++;
      }
      return bands;
    }
    function statsBefore(now) {
      const first = new Date(now);
      first.setHours(0, 0, 0, 0);
      first.setDate(first.getDate() - (STATS_DAYS - 1));
      const days = Array.from({ length: STATS_DAYS }, (_, i) => localDay(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i)));
      const since = new Date(first.getTime()).toISOString().slice(0, 19).replace("T", " "), sinceHour = since.slice(0, 13);
      const responded = JSON.stringify(RESPONDED);
      const groups = db.query(\`SELECT found_hour, sent_hour, count(*) AS n, sum(assessed) AS assessed, sum(recommended) AS recommended,
          sum(approved) AS approved, sum(applied) AS applied, sum(applied AND answered) AS heard, sum(answered) AS answered
        FROM (
          SELECT found_hour, sent_hour, answered, assessed, recommended, approved, approved AND sent_hour IS NOT NULL AS applied
          FROM (
            SELECT found_hour, sent_hour, answered, assessed, recommended, recommended AND (approved_by IS NOT NULL OR sent_hour IS NOT NULL) AS approved
            FROM (
              SELECT substr(found_at, 1, 13) AS found_hour, substr(datetime(submitted_at), 1, 13) AS sent_hour, approved_by,
                status IN (SELECT value FROM json_each(?1)) AS answered,
                score IS NOT NULL AS assessed,
                score IS NOT NULL AND status NOT IN (SELECT value FROM json_each(?2)) AS recommended
              FROM jobs WHERE found_at >= ?3 OR submitted_at IS NOT NULL
            )
          )
        )
        GROUP BY found_hour, sent_hour\`).all(responded, JSON.stringify(NOT_RECOMMENDED), since);
      const index = new Map(days.map((d, i) => [d, i]));
      const found = days.map(() => 0), applied = days.map(() => 0), responses = days.map(() => 0);
      const funnel = { found: 0, assessed: 0, recommended: 0, approved: 0, applied: 0, responded: 0 };
      const response = { sent: 0, heard: 0 };
      for (const g of groups) {
        const f = index.get(dayOf(g.found_hour));
        if (g.found_hour >= sinceHour && f !== undefined) {
          found[f] += g.n;
          funnel.found += g.n;
          funnel.assessed += g.assessed;
          funnel.recommended += g.recommended;
          funnel.approved += g.approved;
          funnel.applied += g.applied;
          funnel.responded += g.heard;
        }
        const s = g.sent_hour === null ? undefined : index.get(dayOf(g.sent_hour));
        if (s !== undefined) {
          applied[s] += g.n;
          response.sent += g.n;
          response.heard += g.answered;
        }
      }
      const answers = db
        .query("SELECT DISTINCT substr(at, 1, 13) AS hour, job_id FROM status_changes WHERE at >= ? AND to_status IN (SELECT value FROM json_each(?))")
        .all(since, responded);
      for (const key of new Set(answers.map(a => dayOf(a.hour) + "|" + a.job_id))) {
        const r = index.get(key.slice(0, 10));
        if (r !== undefined) responses[r] += 1;
      }
      const approvals = { auto: 0, user: 0 };
      const approvers = db
        .query("SELECT approved_by AS by, count(DISTINCT job_id) AS n FROM status_changes WHERE to_status = 'approved' AND at >= ? GROUP BY approved_by")
        .all(since);
      for (const r of approvers) if (r.by === "auto" || r.by === "user") approvals[r.by] = r.n;
      return { days, found, applied, responses, funnel, response, approvals, calibration: calibrationBefore() };
    }
  `;
  // Postings found inside and outside the window and right on its edge (it opens 2026-09-26 05:00:00 UTC,
  // local midnight in Chicago), sent or not, in every status, with history inside and outside the window.
  const spread = `
    const STATUSES = ["found", "locating", "triaged", "prepping", "awaiting_approval", "approved", "filling", "needs_input", "awaiting_submit",
      "needs_manual", "submitted", "interview", "offer", "rejected_by_company", "withdrawn", "held", "skipped", "rejected", "failed"];
    const FOUND = ["2026-10-25 16:59:59", "2026-10-25 05:00:00", "2026-10-25 04:59:59", "2026-10-01 12:30:00", "2026-09-26 05:00:00",
      "2026-09-26 04:59:59", "2026-09-26 04:00:00", "2026-09-25 23:00:00", "2026-09-01 12:00:00", "2025-01-01 00:00:00", "2026-10-10T08:00:00Z"];
    const SENT = [null, null, "2026-10-25T16:00:00.000Z", "2026-10-25T04:30:00.000Z", "2026-09-26T05:00:00.000Z", "2026-09-26T04:59:59.000Z",
      "2026-09-20T12:00:00.000Z", "2026-10-12 09:00:00"];
    const AT = ["2026-10-25 16:00:00", "2026-10-20 03:00:00", "2026-09-26 05:00:00", "2026-09-26 04:59:59", "2026-09-01 00:00:00"];
    const MOVES = ["approved", "interview", "offer", "rejected_by_company", "submitted", "failed"];
    let seed = 7;
    const pick = list => list[((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 16) % list.length];
    for (let i = 0; i < 600; i++) {
      const id = job({
        found_at: pick(FOUND),
        status: pick(STATUSES),
        score: pick([null, null, 45, 60, 69, 70, 79, 80, 99]),
        approved_by: pick([null, null, "auto", "user"]),
        submitted_at: pick(SENT),
      });
      for (let n = pick([0, 0, 1, 2, 3]); n > 0; n--)
        db.query("INSERT INTO status_changes (job_id, from_status, to_status, approved_by, at) VALUES (?, 'found', ?, ?, ?)").run(id, pick(MOVES), pick([null, "auto", "user"]), pick(AT));
      if (pick([0, 0, 0, 1])) db.query("INSERT INTO application_steps (job_id, kind, title, source) VALUES (?, ?, 'Step', 'mail')").run(id, pick(["assessment", "schedule", "interview", "other"]));
    }
  `;

  it("gives the same numbers as the queries before the stats indexes, across the window's edges", () => {
    scenario(`
      ${before}
      ${spread}
      for (const now of [NOW, Date.parse("2026-10-26T04:59:59Z"), Date.parse("2026-10-26T05:00:00Z"), Date.parse("2026-11-03T12:00:00Z")]) {
        const s = stats(now);
        assert.deepEqual(s, statsBefore(now));
        if (now === NOW) {
          assert.ok(s.funnel.found > 100 && s.funnel.applied > 0 && s.funnel.responded > 0, JSON.stringify(s.funnel));
          assert.ok(s.response.sent > 50 && s.response.heard > 0 && s.approvals.auto > 0 && s.approvals.user > 0, JSON.stringify(s));
          assert.ok(s.responses.reduce((a, b) => a + b) > 0 && s.calibration.every(b => b.sent > 0));
        }
      }
    `);
  });

  it("reads jobs and the status history through indexes, before and after ANALYZE", () => {
    scenario(`
      ${spread}
      const query = db.query;
      const seen = [];
      db.query = function (sql) {
        seen.push(sql);
        return query.call(this, sql);
      };
      stats(NOW);
      db.query = query;
      assert.equal(seen.length, 4);
      for (const analyzed of [false, true]) {
        if (analyzed) db.run("ANALYZE");
        for (const sql of seen) {
          const plan = db.query("EXPLAIN QUERY PLAN " + sql).all().map(row => row.detail);
          const scans = plan.filter(detail => /^SCAN (jobs|j|c|status_changes)\\b/.test(detail));
          assert.deepEqual(scans, [], (analyzed ? "after ANALYZE: " : "") + plan.join("; "));
          assert.ok(plan.some(detail => /^SEARCH (jobs|j|status_changes)\\b/.test(detail)), plan.join("; "));
        }
      }
    `);
  });

  it("splits approvals in the window by who gave them, once per job", () => {
    scenario(`
      const a = job({ status: "awaiting_approval", score: 90 });
      const b = job({ status: "awaiting_approval", score: 90 });
      const c = job({ status: "awaiting_approval", score: 90 });
      db.query("UPDATE jobs SET status = 'approved', approved_by = 'auto' WHERE id IN (?, ?)").run(a, b);
      db.query("UPDATE jobs SET status = 'approved', approved_by = 'user' WHERE id = ?").run(c);
      db.query("UPDATE jobs SET status = 'failed' WHERE id = ?").run(a);
      db.query("UPDATE jobs SET status = 'approved' WHERE id = ?").run(a);
      db.query("UPDATE status_changes SET at = '2026-10-25 12:00:00'").run();
      assert.deepEqual(stats(NOW).approvals, { auto: 2, user: 1 });
    `);
  });
});
