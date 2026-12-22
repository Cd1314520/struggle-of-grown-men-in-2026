import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

async function runFixture(name: string) {
  const data = mkdtempSync(join(tmpdir(), "auto-apply-locate-"));
  try {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", name)], {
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
}

describe("locating the employer's posting", () => {
  it("ignores a result for a job the owner held or submitted meanwhile: no board registered, and the agent is told", () => runFixture("locate-stale.ts"));

  it("keeps jobs a failed run did not report, without spending their tries", () => runFixture("locate-failed.ts"));

  it("counts a job's failed runs from the fourth on and runs it alone, so it is set aside as failed and blocks no other job", () =>
    runFixture("locate-failed-cap.ts"));
});
