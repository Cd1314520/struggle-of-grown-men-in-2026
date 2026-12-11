import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppRunningError, archiveSkipped, portListening } from "../scripts/archive-skipped";
import { runReassessment } from "../scripts/reassess-backlog";
import { ARCHIVE_SCHEMA, closeArchives } from "../src/job-archive";
import { openDatabase } from "../src/schema";

const OLD = "datetime('now', '-40 days')";
const text = (n: number) => `Posting ${n}: `.padEnd(2000, "x");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "archive-skipped-"));
  const dbPath = join(dir, "app.db");
  const db = openDatabase(dbPath, "migrate");
  const add = (id: number, status: string, description: string | null, updated: string, extra = "NULL") =>
    db
      .query(
        `INSERT INTO jobs (id, url, source, company, title, status, description, checklist, found_at, updated_at)
         VALUES (?, ?, 'test', 'Acme', ?, ?, ?, ${extra}, datetime('now', '-60 days'), ${updated})`,
      )
      .run(id, `https://ats.example/${id}`, `Engineer ${id}`, status, description);
  add(1, "skipped", text(1), OLD, "'[\"kept\"]'");
  add(2, "skipped", text(2), OLD);
  add(3, "skipped", text(3), "datetime('now', '-2 days')"); // recently skipped: stays
  add(4, "skipped", null, OLD); // nothing to move
  add(5, "triaged", text(5), OLD); // not skipped: stays
  const rows = () =>
    db
      .query<{ id: number; description: string | null; checklist: string | null; updated_at: string }, []>(
        "SELECT id, description, checklist, updated_at FROM jobs ORDER BY id",
      )
      .all();
  return { dir, dbPath, db, rows, archivePath: join(dir, "archive.db") };
}

function cleanup(f: { dir: string; db: Database }) {
  f.db.close();
  closeArchives();
  rmSync(f.dir, { recursive: true, force: true });
}

const archived = (path: string) => {
  const a = new Database(path, { readonly: true });
  try {
    return a.query<{ job_id: number; description: string }, []>("SELECT job_id, description FROM job_text ORDER BY job_id").all();
  } finally {
    a.close();
  }
};

describe("archive-skipped script", () => {
  it("dry run reports the old skipped text and changes nothing", () => {
    const f = fixture();
    try {
      const before = f.rows();
      const lines: string[] = [];
      const s = archiveSkipped({ dbPath: f.dbPath, log: l => lines.push(l) });
      expect(s.candidates).toBe(2);
      expect(s.bytes).toBe(text(1).length + text(2).length);
      expect(s.cleared).toBe(0);
      expect(lines.join("\n")).toContain("Dry run");
      expect(f.rows()).toEqual(before);
      expect(existsSync(f.archivePath)).toBe(false);
    } finally {
      cleanup(f);
    }
  });

  it("archives old skipped descriptions, clears only those rows, and a rerun changes nothing", () => {
    const f = fixture();
    try {
      const before = f.rows();
      const s = archiveSkipped({ dbPath: f.dbPath, apply: true, batch: 1 });
      expect(s).toMatchObject({ candidates: 2, archived: 2, cleared: 2 });
      expect(archived(f.archivePath)).toEqual([
        { job_id: 1, description: text(1) },
        { job_id: 2, description: text(2) },
      ]);
      const after = f.rows();
      expect(after.map(r => r.description)).toEqual([null, null, text(3), null, text(5)]);
      // The checklist stays (reassess-backlog reads it) and updated_at is not stamped.
      expect(after.map(r => r.checklist)).toEqual(before.map(r => r.checklist));
      expect(after.map(r => r.updated_at)).toEqual(before.map(r => r.updated_at));

      const again = archiveSkipped({ dbPath: f.dbPath, apply: true });
      expect(again).toMatchObject({ candidates: 0, archived: 0, cleared: 0 });
      expect(archived(f.archivePath)).toHaveLength(2);
      expect(f.rows()).toEqual(after);
    } finally {
      cleanup(f);
    }
  });

  it("finishes a run that died after archiving, and replaces archived text that has since changed", () => {
    const f = fixture();
    try {
      // An earlier run copied job 1 but died before clearing it; job 2's archived copy is from an earlier stint in "skipped".
      const a = new Database(f.archivePath, { create: true });
      a.run(ARCHIVE_SCHEMA);
      a.query("INSERT INTO job_text VALUES (1, ?, datetime('now'))").run(text(1));
      a.query("INSERT INTO job_text VALUES (2, 'older text', datetime('now', '-90 days'))").run();
      a.close();
      const s = archiveSkipped({ dbPath: f.dbPath, apply: true });
      expect(s).toMatchObject({ candidates: 2, archived: 2, cleared: 2 });
      expect(archived(f.archivePath)).toEqual([
        { job_id: 1, description: text(1) },
        { job_id: 2, description: text(2) },
      ]);
      expect(f.rows().map(r => r.description)).toEqual([null, null, text(3), null, text(5)]);
    } finally {
      cleanup(f);
    }
  });

  it("vacuums after archiving and reports the sizes", () => {
    const f = fixture();
    try {
      const s = archiveSkipped({ dbPath: f.dbPath, apply: true, vacuum: true });
      expect(s.cleared).toBe(2);
      expect(s.sizeBefore).toBeGreaterThan(0);
      expect(s.sizeAfter).toBeGreaterThan(0);
      expect(s.sizeAfter ?? Infinity).toBeLessThanOrEqual(s.sizeBefore ?? 0);
    } finally {
      cleanup(f);
    }
  });

  it("refuses to apply while another connection holds the write lock", () => {
    const f = fixture();
    try {
      f.db.run("BEGIN IMMEDIATE");
      expect(() => archiveSkipped({ dbPath: f.dbPath, apply: true })).toThrow(AppRunningError);
      f.db.run("ROLLBACK");
      expect(f.rows()[0]?.description).toBe(text(1));
    } finally {
      cleanup(f);
    }
  });

  it("sees a listening port", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = Number(server.port);
    try {
      expect(await portListening(port)).toBe(true);
    } finally {
      await server.stop(true);
    }
    expect(await portListening(port)).toBe(false);
  });

  it("reassess-backlog puts the archived text back on the skipped jobs it requeues", () => {
    const f = fixture();
    try {
      f.db.run("UPDATE jobs SET score = 40 WHERE id = 1");
      archiveSkipped({ dbPath: f.dbPath, apply: true });
      expect(f.rows()[0]?.description).toBeNull();
      runReassessment({ dbPath: f.dbPath, apply: true, silent: true });
      expect(f.db.query<{ status: string; description: string | null }, []>("SELECT status, description FROM jobs WHERE id = 1").get()).toEqual({
        status: "triaged",
        description: text(1),
      });
    } finally {
      cleanup(f);
    }
  });
});

// A scenario starts a fresh bun process: allow it more than the default 5 seconds on a busy machine.
const SCENARIO_MS = 30_000;

// src/db.ts opens the app database when imported: each scenario runs in a fresh process on its own data.
function scenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "archive-restore-"));
  const root = join(import.meta.dir, "..");
  const script = `
    import assert from "node:assert/strict";
    import { Database } from "bun:sqlite";
    import * as store from ${JSON.stringify(join(root, "src/db.ts"))};
    import { archiveSkipped } from ${JSON.stringify(join(root, "scripts/archive-skipped.ts"))};
    import { ARCHIVE_SCHEMA } from ${JSON.stringify(join(root, "src/job-archive.ts"))};
    const { db } = store;
    const posting = n => "Posting " + n + " ".padEnd(1000, "y");
    function skippedLongAgo(n) {
      const id = store.insertJob({ url: "https://ats.example/" + n, source: "test", company: "Acme " + n, title: "Engineer", location: null, description: posting(n) });
      assert.ok(store.moveJob(id, "found", { status: "skipped", note: "not a fit" }));
      db.query("UPDATE jobs SET updated_at = datetime('now', '-40 days') WHERE id = ?").run(id);
      return id;
    }
    const archive = () => archiveSkipped({ dbPath: db.filename, apply: true });
    void ARCHIVE_SCHEMA; void Database;
    ${body}
    db.close();`;
  try {
    const child = Bun.spawnSync([process.execPath, "--eval", script], {
      cwd: root,
      env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: join(dir, "profile") },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) throw new Error(`scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("archived descriptions in the app", () => {
  it(
    "come back when a job leaves skipped, and are read from the archive while it stays",
    () => {
      scenario(`
      const a = skippedLongAgo(1), b = skippedLongAgo(2);
      assert.equal(archive().cleared, 2);
      assert.equal(store.getJob(a).description, null);
      assert.equal(store.jobDescription(store.getJob(a)), posting(1));
      assert.ok(store.moveJob(a, "skipped", { status: "found", note: null }));
      assert.equal(store.getJob(a).description, posting(1));
      assert.ok(store.moveJob(b, "skipped", { status: "triaged", note: null }));
      assert.equal(store.getJob(b).description, posting(2));
    `);
    },
    SCENARIO_MS,
  );

  it(
    "come back when a better listing folded into an archived skipped job sends it back to found",
    () => {
      scenario(`
      const a = skippedLongAgo(1);
      db.query("UPDATE jobs SET location = 'Berlin, Germany', source = 'greenhouse' WHERE id = ?").run(a);
      db.query("UPDATE jobs SET updated_at = datetime('now', '-40 days') WHERE id = ?").run(a);
      assert.equal(archive().cleared, 1);
      // The same role, listed in the United States: it becomes the listing applied through, and the job is assessed again.
      const id = store.insertJob({ url: "https://ats.example/1-us", source: "greenhouse", company: "Acme 1", title: "Engineer", location: "New York, NY", description: posting(1) });
      assert.equal(id, null);
      const job = store.getJob(a);
      assert.equal(job.status, "found");
      assert.equal(job.description, posting(1));
    `);
    },
    SCENARIO_MS,
  );

  it(
    "are not given to a new job that reuses a folded-away job's id",
    () => {
      scenario(`
      const a = skippedLongAgo(1);
      archive();
      // The archived row is folded away; a later job gets the same id with no description of its own.
      db.query("DELETE FROM jobs WHERE id = ?").run(a);
      db.query("INSERT INTO jobs (id, url, source, company, title, status, found_at) VALUES (?, 'https://ats.example/new', 'test', 'Other', 'Designer', 'skipped', datetime('now', '+1 minute'))").run(a);
      assert.equal(store.jobDescription(store.getJob(a)), null);
      assert.ok(store.moveJob(a, "skipped", { status: "found", note: null }));
      assert.equal(store.getJob(a).description, null);
    `);
    },
    SCENARIO_MS,
  );

  it(
    "still tell a different posting with a close title apart from an archived job",
    () => {
      scenario(`
      const a = skippedLongAgo(1);
      db.query("UPDATE jobs SET title = 'Software Engineer Backend Platform Team Core', description = ? WHERE id = ?").run("Rust compilers and type systems. ".repeat(40), a);
      db.query("UPDATE jobs SET updated_at = datetime('now', '-40 days') WHERE id = ?").run(a);
      archive();
      assert.equal(store.getJob(a).description, null);
      // Same employer, close title, unrelated body: a new opening, not a twin of the archived job.
      const id = store.insertJob({ url: "https://ats.example/other", source: "test", company: "Acme 1", title: "Software Engineer Backend Platform Team Core Payments", location: null, description: "Kitchen staffing and restaurant operations. ".repeat(40) });
      assert.ok(id !== null && id !== a);
    `);
    },
    SCENARIO_MS,
  );
});

// The helper the app uses to read an archive with no table yet (an interrupted first run).
it("reads nothing from an archive file without its table", async () => {
  const dir = mkdtempSync(join(tmpdir(), "archive-empty-"));
  try {
    const path = join(dir, "archive.db");
    new Database(path, { create: true }).close();
    const { archivedDescription } = await import("../src/job-archive");
    expect(archivedDescription(path, { id: 1, found_at: "2000-01-01 00:00:00" })).toBeNull();
    closeArchives();
    const a = new Database(path);
    a.run(ARCHIVE_SCHEMA);
    a.query("INSERT INTO job_text VALUES (1, 'kept', datetime('now'))").run();
    a.close();
    expect(archivedDescription(path, { id: 1, found_at: "2000-01-01 00:00:00" })).toBe("kept");
    closeArchives();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
