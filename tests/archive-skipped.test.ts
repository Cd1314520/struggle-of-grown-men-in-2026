import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppRunningError, archiveSkipped, portListening } from "../scripts/archive-skipped";
import { runReassessment } from "../scripts/reassess-backlog";
import { ARCHIVE_SCHEMA, archivedDescription, closeArchives, restoreDescription } from "../src/job-archive";
import { openDatabase } from "../src/schema";

const OLD = "datetime('now', '-40 days')";
const text = (n: number) => `Posting ${n}: `.padEnd(2000, "x");
// Allow fresh Bun processes more than the default 5 seconds on a busy machine.
const SCENARIO_MS = 30_000;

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
  const identity = (id: number) =>
    db.query<{ id: number; url: string; found_at: string }, [number]>("SELECT id, url, found_at FROM jobs WHERE id = ?").get(id) ?? {
      id,
      url: "",
      found_at: "",
    };
  return { dir, dbPath, db, add, rows, identity, archivePath: join(dir, "archive.db") };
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

  it(
    "the CLI dry run leaves jobs and archive.db absent",
    () => {
      const f = fixture();
      try {
        f.db.run("PRAGMA journal_mode = DELETE");
        const root = join(import.meta.dir, "..");
        const child = Bun.spawnSync([process.execPath, join(root, "scripts/archive-skipped.ts")], {
          cwd: root,
          env: { ...process.env, AUTO_APPLY_DATA: f.dir },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(child.exitCode).toBe(0);
        expect(child.stdout.toString()).toContain("Dry run: nothing changed");
        expect(existsSync(join(f.dir, "jobs"))).toBe(false);
        expect(existsSync(f.archivePath)).toBe(false);
      } finally {
        cleanup(f);
      }
    },
    SCENARIO_MS,
  );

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

  it("rejects an older archive on read and apply without changing the main database", () => {
    const f = fixture();
    try {
      const a = new Database(f.archivePath, { create: true });
      a.run("CREATE TABLE job_text (job_id INTEGER PRIMARY KEY, description TEXT, archived_at TEXT)");
      a.close();
      const message = `archive.db at ${f.archivePath} is from an older draft without row identity; move it aside and run scripts/archive-skipped.ts again`;
      expect(() => archivedDescription(f.archivePath, f.identity(1))).toThrow(message);

      for (const days of [30, 365]) {
        const before = f.rows();
        expect(() => archiveSkipped({ dbPath: f.dbPath, apply: true, days })).toThrow(message);
        expect(f.rows()).toEqual(before);
      }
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
      const one = f.identity(1),
        two = f.identity(2);
      a.query("INSERT INTO job_text VALUES (1, ?, ?, ?, datetime('now'))").run(one.url, one.found_at, text(1));
      a.query("INSERT INTO job_text VALUES (2, ?, ?, 'older text', datetime('now', '-90 days'))").run(two.url, two.found_at);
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

const archivedAt = (path: string, id: number) => {
  const a = new Database(path, { readonly: true });
  try {
    return a.query<{ archived_at: string }, [number]>("SELECT archived_at FROM job_text WHERE job_id = ?").get(id)?.archived_at ?? "";
  } finally {
    a.close();
  }
};
const code = (error: unknown) => (error instanceof Error && "code" in error ? String(error.code) : String(error));

describe("archived text belongs to the row it came from", () => {
  it("archives and restores a job that reuses an archived job's id with byte-identical text", () => {
    const f = fixture();
    try {
      archiveSkipped({ dbPath: f.dbPath, apply: true });
      // Job 2 was archived long ago, then folded away; a later job takes its id with the same text and ages into the archive.
      const old = new Database(f.archivePath);
      old.run("UPDATE job_text SET archived_at = datetime('now', '-50 days') WHERE job_id = 2");
      old.close();
      f.db.run("DELETE FROM jobs WHERE id = 2");
      f.db
        .query(
          `INSERT INTO jobs (id, url, source, company, title, status, description, found_at, updated_at)
           VALUES (2, 'https://ats.example/2-new', 'test', 'Acme', 'Engineer 2', 'skipped', ?, datetime('now', '-40 days'), datetime('now', '-35 days'))`,
        )
        .run(text(2));
      expect(archiveSkipped({ dbPath: f.dbPath, apply: true })).toMatchObject({ candidates: 1, archived: 1, cleared: 1 });
      const b = f.identity(2);
      expect(archivedDescription(f.archivePath, b)).toBe(text(2));
      expect(restoreDescription(f.db, f.archivePath, 2)).toBe(true);
      expect(f.rows()[1]?.description).toBe(text(2));
    } finally {
      cleanup(f);
    }
  });

  it("gives no text to a job that reuses an archived job's id in the same second", () => {
    const f = fixture();
    try {
      archiveSkipped({ dbPath: f.dbPath, apply: true });
      const a = f.identity(1);
      f.db.run("DELETE FROM jobs WHERE id = 1");
      // Found in the second job 1 was archived, and (a clock set back) in the second job 1 was found.
      for (const found of [archivedAt(f.archivePath, 1), a.found_at]) {
        f.db.run("DELETE FROM jobs WHERE id = 1");
        f.db
          .query(
            "INSERT INTO jobs (id, url, source, company, title, status, found_at) VALUES (1, 'https://ats.example/new', 'test', 'Other', 'Designer', 'skipped', ?)",
          )
          .run(found);
        expect(archivedDescription(f.archivePath, f.identity(1))).toBeNull();
        expect(restoreDescription(f.db, f.archivePath, 1)).toBe(false);
        expect(f.rows()[0]?.description).toBeNull();
      }
    } finally {
      cleanup(f);
    }
  });

  it("rolls back a reassess-backlog requeue when the archive cannot be read, and the retry restores the text", () => {
    const f = fixture();
    try {
      f.db.run("UPDATE jobs SET score = 40 WHERE id = 1");
      archiveSkipped({ dbPath: f.dbPath, apply: true });
      // Another process holds the archive past the busy timeout.
      const lock = new Database(f.archivePath);
      lock.run("BEGIN EXCLUSIVE");
      try {
        expect(() => runReassessment({ dbPath: f.dbPath, apply: true, silent: true })).toThrow();
      } finally {
        lock.run("ROLLBACK");
        lock.close();
      }
      const job = () => f.db.query<{ status: string; description: string | null }, []>("SELECT status, description FROM jobs WHERE id = 1").get();
      expect(job()).toEqual({ status: "skipped", description: null });
      runReassessment({ dbPath: f.dbPath, apply: true, silent: true });
      expect(job()).toEqual({ status: "triaged", description: text(1) });
    } finally {
      cleanup(f);
    }
  }, 30_000);
});

describe("archive-skipped --apply and the running app", () => {
  it("holds the write lock from the first count to the last clear", () => {
    const f = fixture();
    try {
      f.db.run("PRAGMA busy_timeout = 0");
      // The app tries to re-skip job 1 (making it recent) at each step of the run.
      const tries: string[] = [];
      const s = archiveSkipped({
        dbPath: f.dbPath,
        apply: true,
        batch: 1,
        log: line => {
          if (/^Cleared|^Run again/.test(line)) return;
          try {
            f.db.run("UPDATE jobs SET updated_at = datetime('now') WHERE id = 1");
            tries.push("wrote");
          } catch (error) {
            tries.push(code(error));
          }
        },
      });
      expect(tries).toEqual(["SQLITE_BUSY", "SQLITE_BUSY"]);
      expect(s).toMatchObject({ candidates: 2, archived: 2, cleared: 2 });
    } finally {
      cleanup(f);
    }
  });

  it("says to stop the app when a database not yet in WAL mode is busy at open", () => {
    const f = fixture();
    try {
      f.db.run("PRAGMA journal_mode = DELETE");
      f.db.run("BEGIN IMMEDIATE");
      expect(() => archiveSkipped({ dbPath: f.dbPath, apply: true })).toThrow(AppRunningError);
      f.db.run("ROLLBACK");
      expect(f.rows()[0]?.description).toBe(text(1));
    } finally {
      cleanup(f);
    }
  }, 30_000);
});

// src/db.ts opens the app database when imported: each scenario runs in a fresh process on its own data.
function scenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "archive-restore-"));
  const root = join(import.meta.dir, "..");
  const script = `
    import assert from "node:assert/strict";
    import { Database } from "bun:sqlite";
    import * as store from ${JSON.stringify(join(root, "src/db.ts"))};
    import { archiveSkipped } from ${JSON.stringify(join(root, "scripts/archive-skipped.ts"))};
    import { ARCHIVE_SCHEMA, closeArchives } from ${JSON.stringify(join(root, "src/job-archive.ts"))};
    import { readFileSync, writeFileSync } from "node:fs";
    const { db } = store;
    const posting = n => "Posting " + n + " ".padEnd(1000, "y");
    function skippedLongAgo(n) {
      const id = store.insertJob({ url: "https://ats.example/" + n, source: "test", company: "Acme " + n, title: "Engineer", location: null, description: posting(n) });
      assert.ok(store.moveJob(id, "found", { status: "skipped", note: "not a fit" }));
      db.query("UPDATE jobs SET updated_at = datetime('now', '-40 days') WHERE id = ?").run(id);
      return id;
    }
    const archive = () => archiveSkipped({ dbPath: db.filename, apply: true });
    const archivePath = db.filename.slice(0, -"app.db".length) + "archive.db";
    void ARCHIVE_SCHEMA; void Database; void closeArchives; void readFileSync; void writeFileSync; void archivePath;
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
    "stay with a skipped job whose aggregator listing gives way to the employer's own",
    () => {
      scenario(`
      const a = skippedLongAgo(1);
      db.query("UPDATE jobs SET source = 'remotive', updated_at = datetime('now', '-40 days') WHERE id = ?").run(a);
      assert.equal(archive().cleared, 1);
      // The employer's own listing turns up: the job now applies through it and stays skipped.
      const employer = { url: "https://boards.example/acme-1", source: "greenhouse", company: "Acme 1", title: "Engineer", location: null, description: posting(1) };
      db.run("CREATE TRIGGER block_switch BEFORE UPDATE OF url ON jobs BEGIN SELECT RAISE(ABORT, 'blocked listing switch'); END");
      assert.throws(() => store.insertJob(employer), /blocked listing switch/);
      assert.equal(store.getJob(a).description, null);
      assert.equal(store.getJob(a).url, "https://ats.example/1");
      assert.equal(store.getJob(a).source, "remotive");
      db.run("DROP TRIGGER block_switch");

      assert.equal(store.insertJob(employer), null);
      const job = store.getJob(a);
      assert.equal(job.status, "skipped");
      assert.equal(job.url, employer.url);
      assert.equal(job.source, employer.source);
      assert.equal(job.description, posting(1));
      assert.ok(store.moveJob(a, "skipped", { status: "found", note: null }));
      assert.equal(store.getJob(a).description, posting(1));
    `);
    },
    SCENARIO_MS,
  );

  it(
    "keep a job skipped when the archive cannot be read, and come back on the retry",
    () => {
      scenario(`
      const a = skippedLongAgo(1);
      assert.equal(archive().cleared, 1);
      const good = readFileSync(archivePath);
      writeFileSync(archivePath, "not a database ".repeat(200));
      assert.throws(() => store.moveJob(a, "skipped", { status: "found", note: null }));
      assert.equal(store.getJob(a).status, "skipped");
      assert.equal(store.getJob(a).description, null);
      // The job page shows no text and logs why.
      const errors = [];
      const original = console.error;
      console.error = line => errors.push(String(line));
      assert.equal(store.shownDescription(store.getJob(a)), null);
      console.error = original;
      assert.match(errors.join("\\n"), /archived description/);
      closeArchives();
      writeFileSync(archivePath, good);
      assert.ok(store.moveJob(a, "skipped", { status: "found", note: null }));
      assert.equal(store.getJob(a).description, posting(1));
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
it("reads nothing from an archive file without its table", () => {
  const dir = mkdtempSync(join(tmpdir(), "archive-empty-"));
  try {
    const path = join(dir, "archive.db");
    new Database(path, { create: true }).close();
    const job = { id: 1, url: "https://ats.example/1", found_at: "2000-01-01 00:00:00" };
    expect(archivedDescription(path, job)).toBeNull();
    expect(archivedDescription(join(dir, "missing.db"), job)).toBeNull();
    closeArchives();
    const a = new Database(path);
    a.run(ARCHIVE_SCHEMA);
    a.query("INSERT INTO job_text VALUES (1, ?, ?, 'kept', datetime('now'))").run(job.url, job.found_at);
    a.close();
    expect(archivedDescription(path, job)).toBe("kept");
    expect(archivedDescription(path, { ...job, id: 2 })).toBeNull();
    closeArchives();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
