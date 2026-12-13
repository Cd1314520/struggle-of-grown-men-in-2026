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
import { ARCHIVE_SCHEMA, archivePathFor, hasArchiveTable } from "../src/job-archive";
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
// NULL, updated_at before one cutoff, computed once per run so every step works on the same rows.
const MB = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
// The database file with its write-ahead log, which holds pages not yet copied back.
const fileSize = (path: string) => [path, `${path}-wal`].reduce((n, p) => n + (existsSync(p) ? statSync(p).size : 0), 0);

export class AppRunningError extends Error {}
const STOP_FIRST = "Stop the app first: create E:\\ai-tools\\auto-apply-watchdog\\PAUSE, end the server process, then run this again (docs/operations.md).";
const IN_USE = `The database is in use by another process. ${STOP_FIRST}`;
const busy = (error: unknown) => error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_BUSY");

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

// Opens the app database. A busy error here (a database not yet in WAL mode while the app writes to it)
// means the same as a held write lock.
function open(dbPath: string, apply: boolean): Database {
  try {
    return openDatabase(dbPath, apply ? "readwrite" : "readonly");
  } catch (error) {
    if (apply && busy(error)) throw new AppRunningError(IN_USE);
    throw error;
  }
}

// Takes the main database's write lock and keeps it until the run ends, so the app (or a migration) cannot
// write between copying, checking and clearing. Refuses when another connection holds it.
function takeWriteLock(db: Database) {
  db.run("PRAGMA busy_timeout = 1000");
  try {
    db.run("BEGIN IMMEDIATE");
  } catch (error) {
    if (busy(error)) throw new AppRunningError(IN_USE);
    throw error;
  }
}

interface Row {
  id: number;
  url: string;
  found_at: string;
  description: string;
}
interface Stored {
  job_id: number;
  url: string;
  found_at: string;
  description: string | null;
}

export function archiveSkipped(options: ArchiveOptions): ArchiveSummary {
  const { dbPath, days = 30, apply = false, vacuum = false, batch = 2000 } = options;
  const archivePath = options.archivePath ?? archivePathFor(dbPath);
  const log = options.log ?? (() => {});
  if (!Number.isFinite(days) || days < 0) throw new Error(`--days must be a number of days, not ${days}`);
  if (apply && existsSync(archivePath)) {
    const probe = connectDatabase(archivePath, "readonly");
    try {
      hasArchiveTable(probe, archivePath);
    } finally {
      probe.close();
    }
  }
  const db = open(dbPath, apply);
  try {
    if (apply) takeWriteLock(db);
    const summary = (() => {
      const cutoff = db.query<{ cutoff: string }, [string]>("SELECT datetime('now', ?) AS cutoff").get(`-${days} days`)?.cutoff ?? "";
      const ids = db
        .query<{ id: number }, [string]>(`SELECT id FROM jobs WHERE status = 'skipped' AND description IS NOT NULL AND updated_at < ? ORDER BY id`)
        .all(cutoff)
        .map(r => r.id);
      const bytes =
        db
          .query<{ n: number | null }, [string]>(
            `SELECT sum(length(CAST(description AS BLOB))) AS n FROM jobs WHERE status = 'skipped' AND description IS NOT NULL AND updated_at < ?`,
          )
          .get(cutoff)?.n ?? 0;
      log(`${ids.length} skipped jobs untouched for ${days}+ days still hold their description: ${MB(bytes)} of text.`);
      const summary: ArchiveSummary = { candidates: ids.length, bytes, archived: 0, cleared: 0, sizeBefore: null, sizeAfter: null };
      if (!apply) {
        log(`Dry run: nothing changed. Run with --apply (app stopped) to move it to ${archivePath}.`);
        return summary;
      }
      if (!ids.length) return summary;

      const batches: string[] = [];
      for (let i = 0; i < ids.length; i += batch) batches.push(JSON.stringify(ids.slice(i, i + batch)));
      const rowsOf = db.query<Row, [string, string]>(
        `SELECT id, url, found_at, description FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND status = 'skipped' AND description IS NOT NULL AND updated_at < ? ORDER BY id`,
      );

      // 1. Copy, each batch committed to the archive's file. The archive row for an id is replaced unless it
      // already holds this row's exact text: an earlier stint in "skipped" with other text, or an earlier
      // job that had the same id, must not stand for this row.
      const arc = connectDatabase(archivePath, "create");
      try {
        arc.run("PRAGMA journal_mode = DELETE");
        arc.run("PRAGMA synchronous = FULL");
        arc.run(ARCHIVE_SCHEMA);
        const put = arc.query<unknown, [number, string, string, string]>(`
          INSERT INTO job_text (job_id, url, found_at, description, archived_at) VALUES (?, ?, ?, ?, datetime('now'))
          ON CONFLICT(job_id) DO UPDATE SET url = excluded.url, found_at = excluded.found_at, description = excluded.description, archived_at = excluded.archived_at
          WHERE job_text.url IS NOT excluded.url OR job_text.found_at IS NOT excluded.found_at OR job_text.description IS NOT excluded.description`);
        for (const list of batches)
          arc.transaction(() => {
            for (const r of rowsOf.all(list, cutoff)) put.run(r.id, r.url, r.found_at, r.description);
          })();
      } finally {
        arc.close();
      }

      // 2. Check, on a fresh connection to the archive file: every target row has its own exact text there.
      const saved = connectDatabase(archivePath, "readonly");
      try {
        const storedOf = saved.query<Stored, [string]>(
          "SELECT job_id, url, found_at, description FROM job_text WHERE job_id IN (SELECT value FROM json_each(?))",
        );
        for (const list of batches) {
          const stored = new Map(storedOf.all(list).map(a => [a.job_id, a]));
          for (const r of rowsOf.all(list, cutoff)) {
            const a = stored.get(r.id);
            if (a?.url === r.url && a.found_at === r.found_at && a.description === r.description) summary.archived++;
          }
        }
        if (summary.archived !== ids.length)
          throw new Error(`Archive check failed: ${summary.archived} of ${ids.length} descriptions are in ${archivePath}. Nothing was cleared.`);
        log(`Archived ${summary.archived} descriptions to ${archivePath}.`);

        // 3. Clear a row only where it is still the row the archived text names, still a candidate, and
        // still holds that same text. updated_at is left alone: the job did not change, and the duplicate
        // sweep reads updated_at to find rows to compare again.
        const clear = db.query<unknown, [number, string, string, string, string]>(
          `UPDATE jobs SET description = NULL WHERE id = ? AND url = ? AND found_at = ? AND status = 'skipped' AND description IS NOT NULL AND updated_at < ? AND description = ?`,
        );
        for (const list of batches)
          for (const a of storedOf.all(list))
            if (a.description !== null) summary.cleared += clear.run(a.job_id, a.url, a.found_at, cutoff, a.description).changes;
      } finally {
        saved.close();
      }
      return summary;
    })();
    if (apply) db.run("COMMIT");
    if (summary.cleared) log(`Cleared ${summary.cleared} descriptions from ${dbPath}.`);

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
    if (db.inTransaction) db.run("ROLLBACK");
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
  const data = process.env["AUTO_APPLY_DATA"] ?? join(import.meta.dir, "..", "data");
  if (apply) {
    // Importing config creates the jobs directory, so skip it on a dry run.
    const { config } = await import("../src/config");
    if (await portListening(config.port)) throw new AppRunningError(`The app is listening on port ${config.port}. ${STOP_FIRST}`);
  }
  archiveSkipped({
    dbPath: join(data, "app.db"),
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
