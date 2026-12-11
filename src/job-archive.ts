import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { connectDatabase } from "./schema";

// Posting text of long-skipped jobs, moved out of app.db by scripts/archive-skipped.ts to keep the main
// database small. A job whose description is NULL may have its text here; it is put back when the job
// leaves "skipped" (moveJob) and read from here wherever a skipped job's text is still needed.
//
// jobs.id is not AUTOINCREMENT, so a folded-away job's id can come back on a new row. Each archived text
// therefore names the row it came from by (job_id, url, found_at): url is unique among live rows, and a row
// whose url changes (applyThrough) gets its text back first. Text is used only for the row it names.
export const ARCHIVE_SCHEMA =
  "CREATE TABLE IF NOT EXISTS job_text (job_id INTEGER PRIMARY KEY, url TEXT NOT NULL, found_at TEXT NOT NULL, description TEXT, archived_at TEXT)";
export const archivePathFor = (dbPath: string) => join(dirname(dbPath), "archive.db");

// The row an archived text belongs to.
export interface ArchivedRow {
  id: number;
  url: string;
  found_at: string;
}

// One read-only connection per archive file, opened on first use. The archive is only written while the
// app is stopped, so a connection kept open never misses rows.
const connections = new Map<string, Database>();
function archive(path: string): Database | null {
  const open = connections.get(path);
  if (open) return open;
  if (!existsSync(path)) return null;
  const db = connectDatabase(path, "readonly");
  connections.set(path, db);
  return db;
}

// For tests, which delete their temp directories (Windows will not while a file is open).
export function closeArchives() {
  for (const db of connections.values()) db.close();
  connections.clear();
}

// The archived text of a job, if it has one. Null only when there is nothing to read: no archive file, a
// file without the table (an interrupted first run), or no text for this row. A failed read (the file busy
// past the timeout, an I/O error, a damaged file) throws, so a status change that needs the text rolls back
// and can be tried again.
export function archivedDescription(path: string, job: ArchivedRow): string | null {
  const db = archive(path);
  if (!db) return null;
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_text'").get()) return null;
  return (
    db
      .query<{ description: string | null }, [number, string, string]>("SELECT description FROM job_text WHERE job_id = ? AND url = ? AND found_at = ?")
      .get(job.id, job.url, job.found_at)?.description ?? null
  );
}

// Puts a job's archived text back on its row when the row has none. Leaves updated_at alone: the caller's
// own write stamps it. Returns whether it restored anything; throws when the archive cannot be read.
export function restoreDescription(db: Database, path: string, id: number): boolean {
  const row = db.query<ArchivedRow & { description: string | null }, [number]>("SELECT id, url, found_at, description FROM jobs WHERE id = ?").get(id);
  if (row?.description !== null) return false;
  const text = archivedDescription(path, row);
  if (text === null) return false;
  return (
    db.query("UPDATE jobs SET description = ? WHERE id = ? AND url = ? AND found_at = ? AND description IS NULL").run(text, id, row.url, row.found_at).changes >
    0
  );
}
