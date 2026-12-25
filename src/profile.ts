import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROFILE, readProfile, ROOT, STOCK_MAIN } from "./config";
import { logEvent } from "./db";
import { employersProblem } from "./employers";
import { errorMessage } from "./errors";
import { loadRubric } from "./rubric";

export const PLACEHOLDER = "TODO-FILL";
export const EXAMPLES = join(ROOT, "profile.example");

export function seedProfile(dir = PROFILE, from = EXAMPLES): string[] {
  mkdirSync(dir, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (existsSync(join(dir, name))) continue;
    copyFileSync(join(from, name), join(dir, name), constants.COPYFILE_EXCL);
    copied.push(name);
  }
  return copied;
}
export const isExample = (name: string) => existsSync(join(EXAMPLES, name)) && readProfile(name) === readFileSync(join(EXAMPLES, name), "utf8");
let lastRubricError: string | null = null;
let lastEmployersError: string | null = null;
export function profileProblems(files = ["targets.md", "resume", "rubric.yml", "personal.yml", "answers.md", "employers.yml"]) {
  return files.filter(f => {
    if (f === "resume") return !existsSync(STOCK_MAIN) || readFileSync(STOCK_MAIN, "utf8").includes(PLACEHOLDER);
    if (f === "rubric.yml") {
      try {
        loadRubric();
        lastRubricError = null;
        return false;
      } catch (err) {
        const message = errorMessage(err);
        if (message !== lastRubricError) logEvent("error", message);
        lastRubricError = message;
        return true;
      }
    }
    // Optional, so only a broken one is a problem.
    if (f === "employers.yml") {
      const message = employersProblem();
      if (message && message !== lastEmployersError) logEvent("error", message);
      lastEmployersError = message;
      return message !== null;
    }
    const text = readProfile(f);
    return !text.trim() || text.includes(PLACEHOLDER);
  });
}
export function requireProfile(files?: string[]) {
  const bad = profileProblems(files);
  if (bad.length) throw new Error(`Not ready: ${bad.join(", ")} (missing, empty, or still contains ${PLACEHOLDER})`);
}
