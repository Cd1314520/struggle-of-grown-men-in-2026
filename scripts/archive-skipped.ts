#!/usr/bin/env bun
// Moves the posting text of long-skipped jobs out of app.db into archive.db, so the main database stays
// small. Nothing is lost: the text is copied and committed to the archive and checked there before the
// row's copy is cleared, and the app puts it back when a job leaves "skipped" (src/job-archive.ts).
//
//   bun scripts/archive-skipped.ts                    report what would move (changes nothing)
//   bun scripts/archive-skipped.ts --apply [--vacuum] move it; --vacuum then compacts app.db
//   --days N   only jobs skipped and untouched for N days (default 30)
//
// Run --apply only while the app is stopped (docs/operations.md).
import type { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { ARCHIVE_SCHEMA, archivePathFor } from "../src/job-archive";
import { connectDatabase, openDatabase } from "../src/schema";

export interface ArchiveOptions {
  dbPath: string;
  archivePath?: string;
  days?: number;
  apply?: boolean;
  vacuum?: boolean;
  batch?: number;
  log?: (line: string) => void;
}

export interface ArchiveSummary {
  candidates: number;
  bytes: number;
  archived: number;
  cleared: number;
  sizeBefore: number | null;
  sizeAfter: number | null;
}

// The rows whose text moves are written out in each statement: status = 'skipped', description IS NOT
// NULL, updated_at older than the one parameter, the age as "-30 days".
const MB = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
// The database file with its write-ahead log, which holds pages not yet copied back.
const fileSize = (path: string) => [path, `${path}-wal`].reduce((n, p) => n + (existsSync(p) ? statSync(p).size : 0), 0);

export class AppRunningError extends Error {}
const STOP_FIRST = "Stop the app first: create E:\\ai-tools\\auto-apply-watchdog\\PAUSE, end the server process, then run this again (docs/operations.md).";

// Whether something (the app server) is listening on the app's port.
export async function portListening(port: number, hostname = "127.0.0.1"): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname, port, socket: { data: () => undefined } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

// Refuses when another connection (the app, a running migration) holds or keeps taking the write lock.
function takeWriteLock(db: Database) {
  db.run("PRAGMA busy_timeout = 1000");
  try {
    db.run("BEGIN IMMEDIATE");
    db.run("ROLLBACK");
  } catch (error) {
    if (error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_BUSY"))
      throw new AppRunningError(`The database is in use by another process. ${STOP_FIRST}`);
    throw error;
  }
}

export function archiveSkipped(options: ArchiveOptions): ArchiveSummary {
  const { dbPath, days = 30, apply = false, vacuum = false, batch = 2000 } = options;
  const archivePath = options.archivePath ?? archivePathFor(dbPath);
  const log = options.log ?? (() => {});
  if (!Number.isFinite(days) || days < 0) throw new Error(`--days must be a number of days, not ${days}`);
  const age = `-${days} days`;
  const db = openDatabase(dbPath, apply ? "readwrite" : "readonly");
  try {
    if (apply) takeWriteLock(db);
    const ids = db
      .query<{ id: number }, [string]>(
        "SELECT id FROM jobs WHERE status = 'skipped' AND description IS NOT NULL AND updated_at < datetime('now', ?) ORDER BY id",
      )
      .all(age)
      .map(r => r.id);
    const bytes =
      db
        .query<{ n: number | null }, [string]>(
          "SELECT sum(length(CAST(description AS BLOB))) AS n FROM jobs WHERE status = 'skipped' AND description IS NOT NULL AND updated_at < datetime('now', ?)",
        )
        .get(age)?.n ?? 0;
    log(`${ids.length} skipped jobs untouched for ${days}+ days still hold their description: ${MB(bytes)} of text.`);
    const summary: ArchiveSummary = { candidates: ids.length, bytes, archived: 0, cleared: 0, sizeBefore: null, sizeAfter: null };
    if (!apply) {
      log(`Dry run: nothing changed. Run with --apply (app stopped) to move it to ${archivePath}.`);
      return summary;
    }

    if (ids.length) {
      // ATTACH opens with the main connection's flags, which do not include creating a file.
      const created = connectDatabase(archivePath, "create");
      try {
        created.run(ARCHIVE_SCHEMA);
      } finally {
        created.close();
      }
      db.query("ATTACH DATABASE ? AS arc").run(archivePath);
      try {
        // Every batch is committed to the archive's file before any row is cleared.
        db.run("PRAGMA arc.journal_mode = DELETE");
        db.run("PRAGMA arc.synchronous = FULL");
        const batches: string[] = [];
        for (let i = 0; i < ids.length; i += batch) batches.push(JSON.stringify(ids.slice(i, i + batch)));

        // 1. Copy. A rerun skips text already archived; text archived from an earlier stint in "skipped"
        // that has since changed is replaced by the row's current text.
        const copy = db.query<unknown, [string, string]>(`
          INSERT INTO arc.job_text (job_id, description, archived_at)
          SELECT id, description, datetime('now') FROM main.jobs WHERE id IN (SELECT value FROM json_each(?))
          AND status = 'skipped' AND description IS NOT NULL AND updated_at < datetime('now', ?)
          ON CONFLICT(job_id) DO UPDATE SET description = excluded.description, archived_at = excluded.archived_at
          WHERE job_text.description IS NOT excluded.description`);
        for (const list of batches) copy.run(list, age);

        // 2. Check: every target row has its exact text in the archive.
        const verified =
          db
            .query<{ n: number }, [string]>(
              `SELECT count(*) AS n FROM main.jobs j JOIN arc.job_text a ON a.job_id = j.id
               WHERE j.status = 'skipped' AND j.description IS NOT NULL AND j.updated_at < datetime('now', ?) AND a.description = j.description`,
            )
            .get(age)?.n ?? 0;
        summary.archived = verified;
        if (verified !== ids.length)
          throw new Error(`Archive check failed: ${verified} of ${ids.length} descriptions are in ${archivePath}. Nothing was cleared.`);
        log(`Archived ${verified} descriptions to ${archivePath}.`);

        // 3. Clear, only where the archive holds the same text. updated_at is left alone: the job did not
        // change, and the duplicate sweep reads updated_at to find rows to compare again.
        const clear = db.query<unknown, [string]>(`
          UPDATE main.jobs SET description = NULL
          WHERE id IN (SELECT value FROM json_each(?)) AND status = 'skipped' AND description IS NOT NULL
          AND description = (SELECT a.description FROM arc.job_text a WHERE a.job_id = jobs.id)`);
        for (const list of batches) summary.cleared += db.transaction(() => clear.run(list).changes)();
        log(`Cleared ${summary.cleared} descriptions from ${dbPath}.`);
      } finally {
        db.run("DETACH DATABASE arc");
      }
    }

    if (vacuum) {
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      summary.sizeBefore = fileSize(dbPath);
      log(`Compacting ${dbPath} (${MB(summary.sizeBefore)}) with VACUUM. It needs free disk about the size of the database.`);
      db.run("VACUUM");
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      summary.sizeAfter = fileSize(dbPath);
      log(`Size: ${MB(summary.sizeBefore)} -> ${MB(summary.sizeAfter)}.`);
    } else if (summary.cleared) log("Run again with --vacuum to give the freed space back to the disk.");
    return summary;
  } finally {
    db.close();
  }
}

async function main(argv: string[]) {
  const flag = (name: string) => argv.includes(name);
  const at = argv.indexOf("--days");
  const days = at >= 0 ? Number(argv[at + 1]) : 30;
  const apply = flag("--apply");
  const vacuum = flag("--vacuum");
  if (vacuum && !apply) throw new Error("--vacuum runs only with --apply");
  const { DATA, config } = await import("../src/config");
  if (apply && (await portListening(config.port))) throw new AppRunningError(`The app is listening on port ${config.port}. ${STOP_FIRST}`);
  archiveSkipped({
    dbPath: join(DATA, "app.db"),
    days,
    apply,
    vacuum,
    log: line => {
      console.log(line);
    },
  });
}

if (import.meta.main)
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
