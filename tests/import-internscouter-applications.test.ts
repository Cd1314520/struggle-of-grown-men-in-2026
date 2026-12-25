import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { schemaVersion } from "../src/schema";
import { BEFORE_COMPANY_KEYS_SCHEMA, createLegacyDatabase } from "./fixtures/legacy-db";

const ROOT = join(import.meta.dir, "..");
const DB = JSON.stringify(join(ROOT, "src/db.ts"));

describe("the Internscouter applications import", () => {
  it("records what was applied to on a posting the app already had, and writes nothing on a dry run", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-import-"));
    const bun = (...args: string[]) => {
      const child = Bun.spawnSync([process.execPath, ...args], {
        cwd: ROOT,
        env: { ...process.env, AUTO_APPLY_DATA: join(dir, "data"), AUTO_APPLY_PROFILE: join(dir, "profile") },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.stderr.toString()).toBe("");
      return child.stdout.toString().trim();
    };
    const url = (n: number) => `https://jobs.example/fictional/${n}`;
    const statuses = () =>
      bun("--eval", `import { db } from ${DB}; console.log(JSON.stringify(db.query("SELECT status FROM jobs ORDER BY id").all().map(r => r.status)))`);
    try {
      bun(
        "--eval",
        `import { insertJob } from ${DB};
         for (const n of [1, 2]) insertJob({ url: "https://jobs.example/fictional/" + n, source: "manual", company: "Fictional " + n, title: "Intern", location: null, description: null });`,
      );
      mkdirSync(join(dir, "scouter", "data"), { recursive: true });
      writeFileSync(
        join(dir, "scouter", "data", "status.json"),
        JSON.stringify({ a: { Status: "Applied", "Applied On": "2026-10-01" }, b: { Status: "Skip" } }),
      );
      const row = (n: number) => ({ row: { Link: url(n), Company: `Fictional ${n}`, Title: "Intern" } });
      writeFileSync(join(dir, "scouter", "data", "jobs_db.json"), JSON.stringify({ a: row(1), b: row(2) }));
      const script = join(ROOT, "scripts/import-internscouter-applications.ts");
      bun(script, join(dir, "scouter"));
      expect(statuses()).toBe('["found","found"]');
      bun(script, join(dir, "scouter"), "--apply");
      expect(statuses()).toBe('["submitted","skipped"]');
      // A second run changes nothing: a sent application is never taken back.
      bun(script, join(dir, "scouter"), "--apply");
      expect(statuses()).toBe('["submitted","skipped"]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("a script that only reads", () => {
  it("leaves the app's older database as it is", () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-reads-"));
    const path = join(dir, "data", "app.db");
    const version = () => {
      const db = new Database(path, { readonly: true });
      try {
        return schemaVersion(db);
      } finally {
        db.close();
      }
    };
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, ...args], {
        cwd: ROOT,
        env: { ...process.env, AUTO_APPLY_DATA: join(dir, "data"), AUTO_APPLY_PROFILE: join(dir, "profile") },
        stdout: "pipe",
        stderr: "pipe",
      });
    try {
      for (const folder of ["data", "scouter/data"]) mkdirSync(join(dir, folder), { recursive: true });
      createLegacyDatabase(path, BEFORE_COMPANY_KEYS_SCHEMA).close();
      const before = version();
      writeFileSync(join(dir, "scouter", "data", "status.json"), "{}");
      writeFileSync(join(dir, "scouter", "data", "jobs_db.json"), "{}");
      expect(run(join(ROOT, "scripts/import-internscouter-applications.ts"), join(dir, "scouter")).exitCode).toBe(0);
      expect(version()).toBe(before);
      run(join(ROOT, "scripts/ats-score.ts"), "--job", "1", "--json");
      expect(version()).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
