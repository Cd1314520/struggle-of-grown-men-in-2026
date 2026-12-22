import { describe, expect, test } from "bun:test";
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
