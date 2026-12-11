import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { connectDatabase } from "./schema";

// Posting text of long-skipped jobs, moved out of app.db by scripts/archive-skipped.ts to keep the main
// database small. A job whose description is NULL may have its text here; it is put back when the job
// leaves "skipped" (moveJob) and read from here wherever a skipped job's text is still needed.
export const ARCHIVE_SCHEMA = "CREATE TABLE IF NOT EXISTS job_text (job_id INTEGER PRIMARY KEY, description TEXT, archived_at TEXT)";
export const archivePathFor = (dbPath: string) => join(dirname(dbPath), "archive.db");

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

// The archived text of a job, if it has one. jobs.id is not AUTOINCREMENT, so a folded-away job's id can
// come back on a new row: text archived before the job was found belongs to an earlier row with that id.
export function archivedDescription(path: string, job: { id: number; found_at: string }): string | null {
  try {
    return (
      archive(path)
        ?.query<{ description: string | null }, [number, string]>("SELECT description FROM job_text WHERE job_id = ? AND archived_at >= ?")
        .get(job.id, job.found_at)?.description ?? null
    );
  } catch {
    // An archive file without the table (an interrupted first run) holds nothing.
    return null;
  }
}

// Puts a job's archived text back on its row when the row has none. Leaves updated_at alone: the caller's
// own write stamps it. Returns whether it restored anything.
export function restoreDescription(db: Database, path: string, id: number): boolean {
  const row = db.query<{ description: string | null; found_at: string }, [number]>("SELECT description, found_at FROM jobs WHERE id = ?").get(id);
  if (row?.description !== null) return false;
  const text = archivedDescription(path, { id, found_at: row.found_at });
  if (text === null) return false;
  db.query("UPDATE jobs SET description = ? WHERE id = ? AND description IS NULL").run(text, id);
  return true;
}
