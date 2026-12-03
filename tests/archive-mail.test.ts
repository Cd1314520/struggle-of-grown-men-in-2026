import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

describe("archiving application mail", () => {
  it("records mail a worker opens and archives each message, logging any that fail", async () => {
    const data = mkdtempSync(join(tmpdir(), "auto-apply-archive-"));
    try {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "archive-mail.ts")], {
        cwd: resolve(import.meta.dir, ".."),
        env: { ...process.env, AUTO_APPLY_DATA: data },
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = new Response(proc.stdout).text();
      const err = new Response(proc.stderr).text();
      assert.equal(await proc.exited, 0, `${await out}\n${await err}`);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});
