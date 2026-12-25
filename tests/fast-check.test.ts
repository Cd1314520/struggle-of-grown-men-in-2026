import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsSqlRules, relatedTests } from "../scripts/fast-check";

const sources: Record<string, string> = {
  "tests/db.test.ts": `import { db } from "../src/db";`,
  "tests/listing.test.ts": `import { preferUsListings } from "../src/listings";\nimport { db } from "../src/db.ts";`,
  "tests/stats.test.ts": `const stats = await import("../src/stats");`,
  "tests/cleanup-disk.test.ts": `import { plan } from "../scripts/cleanup-disk";`,
};
const tests = Object.keys(sources);
const pick = (...files: string[]) => relatedTests(files, tests, test => sources[test] ?? "");

describe("relatedTests", () => {
  test("a source file picks the tests that import it and its namesake test", () => {
    expect(pick("src/db.ts")).toEqual(["tests/db.test.ts", "tests/listing.test.ts"]);
    expect(pick("src/stats.ts")).toEqual(["tests/stats.test.ts"]);
    expect(pick("scripts/cleanup-disk.ts")).toEqual(["tests/cleanup-disk.test.ts"]);
  });
  test("a module name that is a prefix of another does not match it", () => {
    expect(pick("src/list.ts")).toEqual([]);
  });
  test("a changed test or its snapshot runs that test", () => {
    expect(pick("tests/stats.test.ts")).toEqual(["tests/stats.test.ts"]);
    expect(pick("tests/__snapshots__/db.test.ts.snap")).toEqual(["tests/db.test.ts"]);
  });
  test("shared files run everything; docs run nothing", () => {
    expect(pick("package.json")).toBe("all");
    expect(pick("tests/setup.ts")).toBe("all");
    expect(pick("docs/operations.md")).toEqual([]);
  });
});

describe("needsSqlRules", () => {
  test("a changed source or script runs the SQL rules, which no import picks up", () => {
    expect(needsSqlRules(["scripts/show-account.ts"], [])).toBe(true);
    expect(needsSqlRules(["src/listings.ts"], ["tests/listing.test.ts"])).toBe(true);
  });
  test("not again when the whole of db.test.ts or every test already runs", () => {
    expect(needsSqlRules(["src/db.ts"], ["tests/db.test.ts"])).toBe(false);
    expect(needsSqlRules(["src/db.ts", "package.json"], "all")).toBe(false);
  });
  test("files the rules do not read need no run", () => {
    expect(needsSqlRules(["docs/operations.md", "ui/lib/format.ts", "tests/stats.test.ts"], [])).toBe(false);
  });
});

describe("the check of a commit", () => {
  // The script in a repository of its own, whose typecheck only says that it ran.
  const inFolder = (use: (dir: string, git: (...args: string[]) => void, check: () => { code: number; out: string }) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "auto-apply-fast-check-"));
    // Run from a commit hook, git names this repository in the environment.
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))), GIT_CEILING_DIRECTORIES: tmpdir() };
    try {
      for (const folder of ["scripts", "tests", "ui"]) mkdirSync(join(dir, folder));
      copyFileSync(join(import.meta.dir, "../scripts/fast-check.ts"), join(dir, "scripts/fast-check.ts"));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { typecheck: "echo types were checked" } }));
      writeFileSync(join(dir, "ui/gone.ts"), "export const gone = 1;\n");
      use(
        dir,
        (...args) => {
          const { exitCode, stderr } = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir, env });
          if (exitCode !== 0) throw new Error(stderr.toString());
        },
        () => {
          const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, "scripts/fast-check.ts"], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
          return { code: exitCode, out: `${stdout.toString()}${stderr.toString()}` };
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a commit that only deletes a file is still typechecked: something may import it", () => {
    inFolder((_dir, git, check) => {
      git("init", "-q");
      git("add", "-A");
      git("commit", "-qm", "start");
      expect(check()).toMatchObject({ code: 0, out: expect.stringContaining("no changed files") as string });
      git("rm", "-q", "ui/gone.ts");
      expect(check()).toMatchObject({ code: 0, out: expect.stringContaining("types were checked") as string });
    });
  }, 60_000);

  test("a git that fails stops the commit instead of finding nothing to check", () => {
    inFolder((_dir, _git, check) => {
      const { code, out } = check();
      expect(code).not.toBe(0);
      expect(out).not.toContain("no changed files");
    });
  }, 60_000);
});
