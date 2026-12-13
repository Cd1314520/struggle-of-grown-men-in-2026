import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA, PROFILE, STOCK_MAIN } from "../src/config";
import { MAIN } from "../src/resume";
import { acceptImport, importState } from "../src/resume-import";

describe("accepting a resume import", () => {
  it("replaces neither the resume nor the notes when the notes cannot be replaced", () => {
    const dir = join(DATA, "resume-import");
    const work = join(dir, "work");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, MAIN), "// imported draft\n");
    writeFileSync(join(work, "resume-notes.md"), "imported notes\n");
    writeFileSync(join(dir, "state.json"), JSON.stringify({ status: "ready", notesChanged: true }));
    const before = existsSync(STOCK_MAIN) ? readFileSync(STOCK_MAIN, "utf8") : null;
    // The live notes cannot be read or written: a directory stands where the file belongs.
    const notes = join(PROFILE, "resume-notes.md");
    const saved = existsSync(notes) ? readFileSync(notes, "utf8") : null;
    rmSync(notes, { force: true });
    mkdirSync(notes);
    try {
      expect(() => acceptImport(true)).toThrow();
      expect(existsSync(STOCK_MAIN) ? readFileSync(STOCK_MAIN, "utf8") : null).toBe(before);
      expect(importState().status).toBe("ready");
    } finally {
      rmSync(notes, { recursive: true, force: true });
      if (saved !== null) writeFileSync(notes, saved);
      if (before !== null) writeFileSync(STOCK_MAIN, before);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
