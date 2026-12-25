import { describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isJobSite } from "../src/locate";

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

describe("a job site", () => {
  it("is known by its own domain", () => {
    for (const url of [
      "https://www.linkedin.com/jobs/view/1",
      "https://linkedin.com/jobs/view/1",
      "http://uk.indeed.com/viewjob?jk=1",
      "https://www.monster.com",
      "https://talent.com?id=1",
      "https://www.google.com/search?q=intern&udm=8",
      "https://www.google.com/url?q=x",
    ])
      expect([url, isJobSite(url)]).toEqual([url, true]);
  });

  it("is not an employer whose name ends like one, nor Google's own careers pages", () => {
    for (const url of [
      "https://careers.fictionaltalent.com/jobs/1",
      "https://jobs.greenmonster.com/1",
      "https://www.google.com/about/careers/applications/jobs/results/1",
      "https://careers.google.com/jobs/1",
      "https://jobs.example.com/apply?from=linkedin.com/",
    ])
      expect([url, isJobSite(url)]).toEqual([url, false]);
  });
});
