import { afterEach, describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, letterPlan, letterWithoutWait, PROFILE } from "../src/config";
import { configProblems } from "../src/config-check";
import { coverLetterRule, storyBankSection } from "../src/fill";

const saved = { coverLetters: config.coverLetters, coverLetterMinScore: config.coverLetterMinScore, ownWritingAbove: config.ownWritingAbove };
afterEach(() => {
  Object.assign(config, saved);
  rmSync(join(PROFILE, "story-bank.md"), { force: true });
});
const set = (change: Partial<typeof saved>) => {
  delete config.coverLetters;
  delete config.coverLetterMinScore;
  delete config.ownWritingAbove;
  Object.assign(config, change);
};

describe("coverLetterMinScore", () => {
  it("is a number in config.yml, never a string", () => {
    const base = { coverLetters: "draft" };
    expect(configProblems({ ...base, coverLetterMinScore: 85 }).filter(p => p.startsWith("coverLetterMinScore"))).toEqual([]);
    expect(configProblems({ ...base, coverLetterMinScore: "85" }).filter(p => p.startsWith("coverLetterMinScore"))).toHaveLength(1);
  });

  it("enters the worker's own letter at once on a job scoring at or above it, and drops the rest", () => {
    set({ coverLetters: "draft", coverLetterMinScore: 85 });
    expect([91, 85, 84, null].map(letterPlan)).toEqual(["send", "send", "skip", "skip"]);
    expect([91, 85, 84, null].map(letterWithoutWait)).toEqual([true, true, false, false]);
    // `ownWritingAbove` keeps the essays only: a job above it still gets the worker's letter without a wait.
    set({ coverLetters: "draft", coverLetterMinScore: 85, ownWritingAbove: 80 });
    expect([91, 84].map(letterPlan)).toEqual(["send", "skip"]);
  });

  it("changes nothing while unset, and nothing under coverLetters: skip", () => {
    set({ coverLetters: "draft" });
    expect([91, 50, null].map(letterPlan)).toEqual(["park", "park", "park"]);
    set({ coverLetters: "draft", ownWritingAbove: 80 });
    expect([91, 80, null].map(letterPlan)).toEqual(["park", "send", "send"]);
    set({ coverLetters: "skip", coverLetterMinScore: 85 });
    expect([91, 85, null].map(letterPlan)).toEqual(["skip", "skip", "skip"]);
    expect(letterWithoutWait(91)).toBe(false);
  });
});

describe("the cover-letter rule in the fill prompt", () => {
  it("has a qualifying job's letter written in the candidate's voice, edited, and entered at once", () => {
    set({ coverLetters: "draft", coverLetterMinScore: 85, ownWritingAbove: 80 });
    const rule = coverLetterRule(91);
    expect(rule).toContain("call `cover_letter` with the field's label and your letter. It returns the letter to enter, exactly as written");
    expect(rule).toContain("No one reads this letter before it is sent, not even the candidate, so the editing step is mandatory");
    expect(rule).toContain('edit it as "Editing a free-text answer" below says');
    expect(rule).toContain("in the first person and in their own plain voice");
    expect(rule).toContain("profile/story-bank.md");
    expect(rule).toContain("profile/answers.md");
    expect(rule).toContain("profile/resume-notes.md");
    expect(rule).toContain("what the company actually makes or does");
    expect(rule).toContain("one or two of the candidate's real projects to that work, with their real numbers");
    expect(rule).toContain("between 60 and 250 words");
    expect(rule).toContain("no invented facts, tools, numbers or employers, no em or en dashes, and no generic opener");
    expect(rule).not.toContain("parks");
    expect(rule).not.toContain("skip_application` with `requires: cover_letter`");
  });

  it("drops a lower or unscored job's application as coverLetters: skip does", () => {
    set({ coverLetters: "skip" });
    const skipped = coverLetterRule(91);
    set({ coverLetters: "draft", coverLetterMinScore: 85 });
    expect(coverLetterRule(84)).toBe(skipped);
    expect(coverLetterRule(null)).toBe(skipped);
    expect(skipped).toContain("call `skip_application` with `requires: cover_letter`");
    expect(skipped).toContain("Leave an optional cover letter field or upload empty");
  });

  it("is today's rule while the key is unset", () => {
    set({ coverLetters: "draft" });
    expect(coverLetterRule(91)).toContain("Otherwise the application parks while the candidate reads and edits your draft; stop.");
    expect(coverLetterRule(91)).not.toContain("not even the candidate");
    set({ coverLetters: "draft", ownWritingAbove: 80 });
    expect(coverLetterRule(80)).toContain(
      'No one reads this letter before it is sent, so edit the draft as "Editing a free-text answer" below says before you call.',
    );
    expect(coverLetterRule(80)).not.toContain("not even the candidate");
  });

  it("hands the story bank only to a worker whose letter goes in unread", () => {
    writeFileSync(join(PROFILE, "story-bank.md"), "## Robot arm\nCut cycle time by 30% on a test rig.\n");
    set({ coverLetters: "draft", coverLetterMinScore: 85 });
    expect(storyBankSection(91)).toStartWith("## Story bank\n\n");
    expect(storyBankSection(91)).toContain("Cut cycle time by 30% on a test rig.");
    expect(storyBankSection(84)).toBe("");
    set({ coverLetters: "draft", ownWritingAbove: 80 });
    expect(storyBankSection(80)).toBe("");
  });
});
