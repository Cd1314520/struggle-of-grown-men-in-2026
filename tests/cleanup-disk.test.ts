import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "scripts", "cleanup-disk.ts");
const oldDate = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000);
const backup = (directory: string, version: number, contents = Buffer.from("sqlite backup\n".repeat(16_384))) => {
  const path = join(directory, `app.db.v${version}.bak`);
  writeFileSync(path, contents);
  utimesSync(path, oldDate, oldDate);
  return path;
};

async function run(directory: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, script, ...args], {
    env: { ...process.env, ...(args.includes("--data") ? {} : { AUTO_APPLY_DATA: directory }) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, stdout, stderr };
}

function withData<T>(runTest: (directory: string) => Promise<T>) {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), "auto-apply-cleanup-test-"));
    try {
      return await runTest(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

describe("migration backup disk cleanup", () => {
  it(
    "defaults to dry-run and honors an explicit data directory",
    withData(async directory => {
      const original = backup(directory, 1);
      const protectedTwo = backup(directory, 2);
      const protectedThree = backup(directory, 3);
      expect(await run(directory)).toMatchObject({ exitCode: 0, stdout: "Would consider app.db.v1.bak for gzip compression\n", stderr: "" });
      expect(readFileSync(original).length).toBeGreaterThan(0);
      expect(lstatSync(protectedTwo).isFile()).toBe(true);
      expect(lstatSync(protectedThree).isFile()).toBe(true);
      expect(await run(directory, "--data", directory, "--apply")).toMatchObject({ exitCode: 0, stderr: "" });
      expect(readFileSync(join(directory, "app.db.v1.bak.gz")).subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
      expect(() => lstatSync(original)).toThrow();
    }),
  );

  it(
    "uses numeric version order, preserves the two newest, and skips symlinks",
    withData(async directory => {
      const v1 = backup(directory, 1);
      const v2 = backup(directory, 2);
      const v10 = backup(directory, 10);
      const v11 = backup(directory, 11);
      // Windows refuses symlinks (EPERM) without Developer Mode or admin rights; the rest still runs there.
      let linked = true;
      try {
        symlinkSync(v1, join(directory, "app.db.v99.bak"));
      } catch (error) {
        if (process.platform !== "win32") throw error;
        linked = false;
      }
      writeFileSync(join(directory, "app.db.v100.bak.tmp"), "not a backup");
      const result = await run(directory, "--apply", "--data", directory);
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(result.stdout).toContain("Archived app.db.v1.bak as app.db.v1.bak.gz");
      expect(result.stdout).toContain("Archived app.db.v2.bak as app.db.v2.bak.gz");
      expect(() => lstatSync(v1)).toThrow();
      expect(() => lstatSync(v2)).toThrow();
      if (linked) expect(lstatSync(join(directory, "app.db.v99.bak")).isSymbolicLink()).toBe(true);
      for (const path of [v10, v11, join(directory, "app.db.v100.bak.tmp")]) expect(lstatSync(path).isFile()).toBe(true);
    }),
  );

  it(
    "restores exact backup bytes and retains sources when gzip cannot save disk blocks",
    withData(async directory => {
      const contents = Buffer.from("a long immutable restore point\n".repeat(32_768));
      const path = backup(directory, 1, contents);
      const random = randomBytes(32_768);
      const small = backup(directory, 2, random);
      const newerA = backup(directory, 3);
      const newerB = backup(directory, 4);
      const result = await run(directory, "--apply", "--data", directory);
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(gunzipSync(readFileSync(`${path}.gz`))).toEqual(contents);
      expect(readFileSync(small)).toEqual(random);
      expect(lstatSync(newerA).isFile()).toBe(true);
      expect(lstatSync(newerB).isFile()).toBe(true);
      // The two newest backups remain uncompressed; an incompressible older backup must remain too.
      expect(() => lstatSync(`${small}.gz`)).toThrow();
    }),
  );

  it(
    "keeps a conflicting corrupt archive and safely completes an interrupted valid archive",
    withData(async directory => {
      const conflicting = backup(directory, 1);
      const conflictingBytes = readFileSync(conflicting);
      const conflictArchive = Buffer.from("do not replace");
      writeFileSync(`${conflicting}.gz`, conflictArchive);
      const recover = backup(directory, 2);
      const recoverBytes = readFileSync(recover);
      writeFileSync(`${recover}.gz`, gzipSync(recoverBytes, { level: 1 }));
      const protectedA = backup(directory, 3);
      const protectedB = backup(directory, 4);
      const result = await run(directory, "--apply", "--data", directory);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("app.db.v1.bak: verification failed");
      expect(readFileSync(`${conflicting}.gz`)).toEqual(conflictArchive);
      expect(readFileSync(conflicting)).toEqual(conflictingBytes);
      expect(() => lstatSync(recover)).toThrow();
      expect(gunzipSync(readFileSync(`${recover}.gz`))).toEqual(recoverBytes);
      expect(lstatSync(protectedA).isFile()).toBe(true);
      expect(lstatSync(protectedB).isFile()).toBe(true);
    }),
  );

  it(
    "leaves recent backups alone",
    withData(async directory => {
      const path = join(directory, "app.db.v1.bak");
      writeFileSync(path, "recent");
      const result = await run(directory, "--apply", "--data", directory);
      expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      expect(readFileSync(path, "utf8")).toBe("recent");
    }),
  );
});
