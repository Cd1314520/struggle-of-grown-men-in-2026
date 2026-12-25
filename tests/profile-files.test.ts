// A companies.yml or employers.yml that cannot be read is never taken for an empty one.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addCompany, loadCompanies, watchBoardOf } from "../src/ats";
import { confirmsSubmit } from "../src/auto";
import { config, PROFILE } from "../src/config";
import { db, getJob, insertJob, recentEvents } from "../src/db";
import { employerListing, loadEmployers } from "../src/employers";
import { profileProblems, requireProfile } from "../src/profile";
import { fillQueue, reviewStandingApprovals, Scheduler } from "../src/scheduler";
import { createHandler } from "../src/server";
import { setupStatus } from "../src/setup";

const companies = join(PROFILE, "companies.yml"),
  employers = join(PROFILE, "employers.yml");
const saved = new Map([companies, employers].map(f => [f, readFileSync(f, "utf8")]));
const rules = { approval: config.approval, targets: config.targets };
beforeEach(() => {
  config.approval = "auto";
  config.targets = { ...rules.targets, holdBack: true };
});
afterEach(() => {
  for (const [file, text] of saved) writeFileSync(file, text);
  Object.assign(config, rules);
});

const BROKEN_YAML = "frontier: [Fictional Labs\npractice: []\n";
const ACME = { name: "Acme", ats: "greenhouse", slug: "acme" } as const;

describe("a broken employers.yml", () => {
  it("throws instead of reading as empty lists; none, or an empty one, is no lists", () => {
    for (const text of [BROKEN_YAML, "frontier: Fictional Labs\n", "fronteir: [Fictional Labs]\n", "- Fictional Labs\n", "frontier: [404]\n"]) {
      writeFileSync(employers, text);
      expect(() => employerListing("Fictional Labs")).toThrow(/profile\/employers\.yml is broken/);
    }
    writeFileSync(employers, "frontier: [Fictional Labs]\npractice:\n");
    expect(loadEmployers()).toEqual({ frontier: ["Fictional Labs"], practice: [] });
    writeFileSync(employers, "# nothing yet\n");
    expect(loadEmployers()).toEqual({ frontier: [], practice: [] });
  });

  it("stops new work and says what is wrong, once", () => {
    writeFileSync(employers, BROKEN_YAML);
    const before = recentEvents(1)[0]?.id ?? 0;
    expect(profileProblems()).toContain("employers.yml");
    profileProblems();
    expect(recentEvents(50).filter(e => e.id > before && e.message.includes("employers.yml is broken"))).toHaveLength(1);
    expect(() => {
      requireProfile(["employers.yml"]);
    }).toThrow(/employers\.yml/);
    expect(setupStatus(null).steps.flatMap(s => s.checks)).toContainEqual(
      expect.objectContaining({ key: "employers.yml", ok: false, detail: expect.stringContaining("is broken") as string }) as never,
    );
    writeFileSync(employers, saved.get(employers) ?? "");
    expect(profileProblems()).not.toContain("employers.yml");
  });

  it("leaves auto-approved applications waiting, neither started nor sent back, and lets approved ones go", () => {
    const practice = JSON.stringify({
      version: 4,
      target: "no",
      employerEvidence: "Regional insurer",
      agentNative: "unclear",
      agentNativeEvidence: "",
      listed: null,
      against: "k",
    });
    const approved = (by: string) => {
      const id = insertJob(
        {
          url: `https://jobs.example/broken-lists/${by}`,
          source: "manual",
          company: "Fictional Labs",
          title: `Intern ${by}`,
          location: "Boston, MA",
          description: null,
        },
        "approved",
      );
      if (!id) throw new Error("no job");
      db.query("UPDATE jobs SET approved_by = ?, practice_assessment = ? WHERE id = ?").run(by, practice, id);
      return id;
    };
    const [auto, user] = [approved("auto"), approved("user")];
    const queued = () => fillQueue().flatMap(c => (c.job.id === auto || c.job.id === user ? [c.job.id] : []));
    try {
      writeFileSync(employers, BROKEN_YAML);
      reviewStandingApprovals();
      expect(getJob(auto)?.status).toBe("approved");
      expect(queued()).toEqual([user]);
      expect(confirmsSubmit({ approved_by: "auto", company: "Fictional Labs", practice_assessment: practice })).toBe(true);
      writeFileSync(employers, "frontier: []\n");
      expect(queued().sort((a, b) => a - b)).toEqual([auto, user]);
    } finally {
      db.query("DELETE FROM jobs WHERE id IN (?, ?)").run(auto, user);
    }
  });
});

describe("a broken companies.yml", () => {
  it("is not read as no boards, and never written over", async () => {
    for (const text of [
      "companies:\n  - {name: Kept, ats: lever, slug: kept\n",
      "companies: none\n",
      "- {name: Kept, ats: lever, slug: kept}\n",
      "companies:\n  - {name: Kept}\n",
    ]) {
      writeFileSync(companies, text);
      expect(() => loadCompanies()).toThrow(/profile\/companies\.yml is broken/);
      expect(() => addCompany(ACME)).toThrow(/profile\/companies\.yml is broken/);
      expect(await watchBoardOf("https://boards.greenhouse.io/acme/jobs/1", "Acme")).toBeNull();
      expect(readFileSync(companies, "utf8")).toBe(text);
    }
    writeFileSync(companies, "companies: []\n");
    expect(addCompany(ACME)).toBe(true);
    expect(loadCompanies()).toEqual([ACME]);
  });

  it("leaves the app answering, and the setup page says what is wrong", async () => {
    writeFileSync(companies, "companies: none\n");
    const res = await createHandler(new Scheduler())(new Request("http://localhost/api/summary"));
    expect(res.status).toBe(200);
    expect(setupStatus(null).steps.flatMap(s => s.checks)).toContainEqual(
      expect.objectContaining({ key: "companies.yml", ok: false, detail: expect.stringContaining("is broken") as string }) as never,
    );
  });
});

describe("saving a profile file", () => {
  it("refuses a companies.yml or employers.yml that is broken, and keeps the one there", async () => {
    const scheduler = new Scheduler();
    scheduler.pump = () => undefined;
    const handle = createHandler(scheduler);
    const put = (file: string, body: string) => handle(new Request(`http://localhost/api/profile/${file}`, { method: "PUT", body }));
    for (const [name, file, bad, good] of [
      ["companies.yml", companies, "companies: [", "companies:\n  - {name: Acme, ats: greenhouse, slug: acme}\n"],
      ["employers.yml", employers, BROKEN_YAML, "frontier: [Fictional Labs]\n"],
    ] as const) {
      const res = await put(name, bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(`profile/${name} is broken`);
      expect(readFileSync(file, "utf8")).toBe(saved.get(file) ?? "");
      expect((await put(name, good)).status).toBe(200);
      expect(readFileSync(file, "utf8")).toBe(good);
    }
  });
});
