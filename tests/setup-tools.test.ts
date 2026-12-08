import { describe, expect, it, spyOn } from "bun:test";
import { PROGRAM_LOOKUP_MS, programLookup, setupStatus } from "../src/setup";

describe("setup's program lookup", () => {
  it("searches PATH for a program at most once a minute", () => {
    let now = 1_000_000;
    const asked: string[] = [];
    const lookup = programLookup(
      name => {
        asked.push(name);
        return name === "typst" ? "/usr/bin/typst" : null;
      },
      () => now,
    );
    expect(lookup({ name: "typst" })).toBe(true);
    expect(lookup({ name: "pdfinfo" })).toBe(false);
    now += PROGRAM_LOOKUP_MS - 1;
    expect(lookup({ name: "typst" })).toBe(true);
    expect(lookup({ name: "pdfinfo" })).toBe(false);
    expect(asked).toEqual(["typst", "pdfinfo"]);

    // A minute on, PATH is searched again, so a program installed since shows up.
    now += 1;
    expect(lookup({ name: "pdfinfo" })).toBe(false);
    expect(asked).toEqual(["typst", "pdfinfo", "pdfinfo"]);
  });

  it("keeps a program's own check for a minute too", () => {
    let now = 0;
    let checks = 0;
    let installed = false;
    const which = () => {
      throw new Error("a program with its own check is not looked up on PATH");
    };
    const lookup = programLookup(which, () => now);
    const chrome = {
      name: "chrome",
      found: () => {
        checks++;
        return installed;
      },
    };
    expect(lookup(chrome)).toBe(false);
    installed = true;
    now += 30_000;
    expect(lookup(chrome)).toBe(false);
    expect(checks).toBe(1);
    now += 30_000;
    expect(lookup(chrome)).toBe(true);
    expect(checks).toBe(2);
  });

  it("forgets every answer when asked, so the next lookup searches again", () => {
    const asked: string[] = [];
    const lookup = programLookup(
      name => {
        asked.push(name);
        return null;
      },
      () => 0,
    );
    expect(lookup({ name: "typst" })).toBe(false);
    expect(lookup({ name: "typst" })).toBe(false);
    lookup.forget();
    expect(lookup({ name: "typst" })).toBe(false);
    expect(asked).toEqual(["typst", "typst"]);
  });

  it("looks the programs up again when the setup page checks again", () => {
    const which = spyOn(Bun, "which");
    try {
      setupStatus(null, true);
      const first = which.mock.calls.length;
      expect(first).toBeGreaterThan(0);
      setupStatus(null);
      expect(which.mock.calls.length).toBe(first);
      setupStatus(null, true);
      expect(which.mock.calls.length).toBe(2 * first);
    } finally {
      which.mockRestore();
    }
  });
});
