import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA, PROFILE, STOCK_MAIN } from "../src/config";
import { MAIN } from "../src/resume";
import { acceptImport, importState, reviseImport } from "../src/resume-import";
import { Scheduler } from "../src/scheduler";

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

describe("a resume import whose agent is gone", () => {
  const dir = join(DATA, "resume-import");
  const start = (state: object) => {
    mkdirSync(join(dir, "work", "sources"), { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  };
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is over, so it can be tried again, when the agent could not be started", async () => {
    start({ status: "running", files: ["cv.txt"] });
    await new Scheduler({
      runWorker: () => {
        throw new Error("no such program");
      },
    }).importResume();
    expect(importState()).toMatchObject({ status: "failed", error: expect.stringContaining("no such program") as string });
    expect(reviseImport("shorter")).toBeNull();
  });

  it("starts again for a change asked for while the last agent was still closing", async () => {
    start({ status: "running", files: ["cv.txt"] });
    const closing = Promise.withResolvers<{ status: "completed"; lastText: string }>();
    let runs = 0;
    const scheduler = new Scheduler({
      runWorker: () => ({
        done: ++runs === 1 ? closing.promise : Promise.resolve({ status: "completed" as const, lastText: "could not compile" }),
        abort: () => undefined,
      }),
    });
    const first = scheduler.importResume();
    // The agent has handed in its draft; the owner asks for a change before its process has ended.
    writeFileSync(join(dir, "state.json"), JSON.stringify({ status: "failed", files: ["cv.txt"] }));
    expect(reviseImport("shorter")).toBeNull();
    const second = scheduler.importResume();
    closing.resolve({ status: "completed", lastText: "" });
    await Promise.all([first, second]);
    expect(importState().status).not.toBe("running");
  });
});
