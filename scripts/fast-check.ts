#!/usr/bin/env bun
// The pre-commit check: typecheck, then lint, format and tests for the changed files only. The full `bun run check`
// runs once per batch, after the merge (CLAUDE.md). FULL_CHECK=1 makes the hook run the full check instead.
// Changed files are the staged ones; `--worktree` takes every change against HEAD instead (for checking before `git add`),
// and `--files a b ...` takes the files named.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
function git(...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], { cwd: ROOT });
  // No answer is not "nothing changed".
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr.toString().trim()}`);
  return stdout
    .toString()
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);
}

// A change to any of these can break any test: run them all.
const EVERYTHING = [/^package\.json$/, /^bun\.lock$/, /^bunfig\.toml$/, /^tsconfig\.json$/, /^tests\/setup\.ts$/, /^tests\/fixtures\//];

export function relatedTests(files: string[], testFiles: string[], read: (test: string) => string): string[] | "all" {
  if (files.some(file => EVERYTHING.some(re => re.test(file)))) return "all";
  const picked = new Set<string>();
  for (const file of files) {
    if (/^tests\/[^/]+\.test\.tsx?$/.test(file)) picked.add(file);
    const snapshot = /^tests\/__snapshots__\/(.+\.test\.tsx?)\.snap$/.exec(file);
    if (snapshot) picked.add(`tests/${snapshot[1]}`);
    const module = /^((?:src|scripts|ui)\/.+)\.tsx?$/.exec(file)?.[1];
    if (!module) continue;
    const name = module.slice(module.lastIndexOf("/") + 1);
    const specifier = new RegExp(`["']\\.\\./${module.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\.tsx?)?["']`);
    for (const test of testFiles) if (test === `tests/${name}.test.ts` || specifier.test(read(test))) picked.add(test);
  }
  return [...picked].sort();
}

// The "where SQL lives" tests read every file under src/ and scripts/ rather than import it, so relatedTests
// cannot pick them for one.
const SQL_RULES_TEST = "tests/db.test.ts";

export const needsSqlRules = (files: string[], tests: string[] | "all") =>
  tests !== "all" && !tests.includes(SQL_RULES_TEST) && files.some(file => /^(src|scripts)\/.+\.ts$/.test(file));

function run(label: string, cmd: string[]) {
  const start = performance.now();
  console.log(`\n> ${label}`);
  const { exitCode } = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
  console.log(`  ${label}: ${exitCode === 0 ? "ok" : "FAILED"} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
  return exitCode === 0;
}

if (import.meta.main) {
  const named = process.argv.indexOf("--files");
  // Deleted files too: what still imports one breaks. Only the checks that read a file leave them out.
  const changed =
    named >= 0
      ? process.argv.slice(named + 1)
      : process.argv.includes("--worktree")
        ? [...git("diff", "--name-only", "HEAD"), ...git("ls-files", "--others", "--exclude-standard")]
        : git("diff", "--cached", "--name-only", "--no-renames");
  if (!changed.length) {
    console.log("fast-check: no changed files");
    process.exit(0);
  }
  const testFiles = readdirSync(join(ROOT, "tests"))
    .filter(name => /\.test\.tsx?$/.test(name))
    .map(name => `tests/${name}`);
  const present = changed.filter(file => existsSync(join(ROOT, file)));
  const related = relatedTests(changed, testFiles, test => readFileSync(join(ROOT, test), "utf8"));
  const tests = related === "all" ? related : related.filter(test => existsSync(join(ROOT, test)));
  const lintable = present.filter(file => /\.(ts|tsx|js|mjs|cjs)$/.test(file));
  const bun = process.execPath;

  let ok = run("typecheck", [bun, "run", "typecheck"]);
  if (lintable.length) ok = run("lint (changed files)", [bun, "x", "eslint", "--cache", "--cache-strategy", "content", "--no-warn-ignored", ...lintable]) && ok;
  if (present.length) ok = run("format (changed files)", [bun, "x", "prettier", "--check", "--ignore-unknown", ...present]) && ok;
  if (tests === "all") ok = run("tests (all: a shared file changed)", [bun, "run", "test"]) && ok;
  else if (tests.length) ok = run(`tests (${tests.length} related files)`, [bun, "test", "--timeout", "60000", ...tests.map(test => `./${test}`)]) && ok;
  else console.log("\n> tests: none related to the changed files");
  if (needsSqlRules(changed, tests)) ok = run("tests (SQL rules)", [bun, "test", "--timeout", "60000", `./${SQL_RULES_TEST}`, "-t", "where SQL lives"]) && ok;

  if (!ok) {
    console.error("\nfast-check failed. Fix the above; the full check (`bun run check`) runs once per batch after the merge.");
    process.exit(1);
  }
  console.log("\nfast-check passed. Remember: the batch still gets one full `bun run check` after the merge.");
}
