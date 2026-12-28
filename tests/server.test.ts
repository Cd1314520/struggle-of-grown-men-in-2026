import { describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../src/config";
import { db, getJob, insertJob, recentEvents, updateJob } from "../src/db";
import * as profile from "../src/profile";
import * as resume from "../src/resume";
import { Scheduler } from "../src/scheduler";
import { createHandler } from "../src/server";
import * as settings from "../src/settings";

const request = (path: string, method: string, body: unknown) =>
  new Request(`http://localhost/api/${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function runScenario(scenario: string, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "auto-apply-server-"));
  const data = join(root, "data"),
    profile = join(root, "profile");
  for (const dir of [data, profile]) mkdirSync(dir, { recursive: true });
  try {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "server-actions.ts"), scenario], {
      cwd: resolve(import.meta.dir, ".."),
      env: { ...process.env, AUTO_APPLY_DATA: data, AUTO_APPLY_PROFILE: profile, AUTO_APPLY_PORT: "19100", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new Response(proc.stdout).text();
    const stderr = new Response(proc.stderr).text();
    const code = await proc.exited;
    assert.equal(code, 0, `${scenario}\n${await stdout}\n${await stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("auto-approvals waiting for a browser", () => {
  it("are held to the practice rules as they stand at start", () => runScenario("standing-approvals"));
});

describe("state polls", () => {
  it("log a broken profile file once, not once per poll", () => runScenario("profile-poll"));
});

describe("job actions over HTTP", () => {
  it("refuses an action the job's status does not allow, and changes nothing", () => runScenario("action-guards"));
  it("refuses an approval from a tab that saw an older resume or names none, and approves the current one", () => runScenario("stale-approval"));
  it("refuses a submit approval that names no gate, and accepts the one on screen", () => runScenario("stale-submit-approval"));
  it("refuses a posting it already has, naming the job it matched", () => runScenario("add-posting"));

  it("returns 400 for a posting URL that cannot be parsed", async () => {
    const scheduler = new Scheduler();
    scheduler.pump = () => undefined;
    const handle = createHandler(scheduler);
    for (const company of [undefined, "Fictional Labs"]) {
      const res = await handle(request("jobs", "POST", { url: "https://", company }));
      assert.equal(res.status, 400);
    }
  });

  it("logs settings changes without values of secret settings", async () => {
    const save = spyOn(settings, "setSetting").mockReturnValue({ restart: false });
    const handle = createHandler(new Scheduler());
    const secret = "fictional-hunter-key";
    try {
      const before = recentEvents(1)[0]?.id ?? 0;
      assert.equal((await handle(request("settings", "PUT", { path: ["outreach", "hunterKey"], value: secret }))).status, 200);
      assert.equal((await handle(request("settings", "PUT", { path: ["outreach"], value: { hunterKey: secret } }))).status, 200);
      const messages = recentEvents(20, null, ["user"])
        .filter(event => event.id > before)
        .map(event => event.message);
      assert.equal(messages.length, 2);
      assert.ok(messages.every(message => message.includes("set") && !message.includes(secret)));
    } finally {
      save.mockRestore();
    }
  });

  it("waits for running prep to settle after holding and retrying its job", async () => {
    const main = spyOn(resume, "stockPages").mockReturnValue(1);
    const ready = spyOn(profile, "profileProblems").mockReturnValue([]);
    const original = [config.concurrency.prep, config.limits.prepPerDay] as const;
    config.concurrency.prep = 2;
    config.limits.prepPerDay = 100;
    const active = Promise.withResolvers<{ status: "completed"; lastText: string }>();
    const started: number[] = [];
    const ids: number[] = [];
    const rest = { status: "completed" as const, lastText: "" };
    const scheduler = new Scheduler({
      runWorker: opts => {
        assert.equal(opts.name, "prep");
        assert.ok(opts.jobId);
        started.push(opts.jobId);
        return { done: started.length === 1 ? active.promise : Promise.resolve(rest), abort: () => undefined };
      },
    });
    const handle = createHandler(scheduler);
    const seed = (role: string) => {
      const id = insertJob(
        {
          url: `https://jobs.example/fictional/${role}`,
          source: "manual",
          company: "Fictional Labs",
          title: role,
          location: "Boston, MA",
          description: "Build and test. ".repeat(20),
        },
        "triaged",
      );
      assert.ok(id);
      ids.push(id);
      updateJob(id, { hand_picked: 1 });
      return id;
    };
    try {
      // The files of a run share one database: a job another test left to prepare would take the second slot.
      db.run("UPDATE jobs SET status = 'skipped' WHERE status = 'triaged'");
      const first = seed("Engineer");
      scheduler.pump();
      assert.deepEqual(started, [first]);
      for (const action of ["hold", "retry"]) {
        const res = await handle(request(`jobs/${first}/action`, "POST", { action }));
        assert.equal(res.status, 200, await res.text());
      }
      assert.deepEqual(started, [first]);
      assert.equal(getJob(first)?.status, "triaged");
      const second = seed("Analyst");
      scheduler.pump();
      assert.deepEqual(started, [first, second]);
      active.resolve(rest);
      await Bun.sleep(0);
      assert.deepEqual(started, [first, second, first]);
    } finally {
      scheduler.pump = () => undefined;
      active.resolve(rest);
      await Bun.sleep(0);
      for (const id of ids) db.run("DELETE FROM jobs WHERE id = ?", [id]);
      [config.concurrency.prep, config.limits.prepPerDay] = original;
      main.mockRestore();
      ready.mockRestore();
    }
  });
  it("changes the steps of a sent application, and records the outcomes the user knows of", () => runScenario("steps"));
  it("refuses requests that come from another site or arrive under another host name", () => runScenario("other-sites"));
  it("keeps referral contacts, drafts from referral.yml, and reads an uploaded LinkedIn export", () => runScenario("referrals"));
  it("serves the early outreach page and takes the owner's changes", () => runScenario("early-outreach"));
});
