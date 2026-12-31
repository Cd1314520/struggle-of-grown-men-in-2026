import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { configProblems } from "./config-check";

export const ROOT = resolve(import.meta.dir, "..");
// Overridable so a test run can use throwaway state.
export const DATA = process.env["AUTO_APPLY_DATA"] ?? join(ROOT, "data");
export const PROFILE = process.env["AUTO_APPLY_PROFILE"] ?? join(ROOT, "profile");
export const PROMPTS = join(ROOT, "prompts");

mkdirSync(join(DATA, "jobs"), { recursive: true });

// The kinds of agent work, each run on the model `models.<stage>` names (null: omp's default).
export const MODEL_STAGES = ["triage", "discover", "locate", "screen", "prep", "fill", "track", "recheck", "import", "interview", "questionnaire"] as const;
export type ModelStage = (typeof MODEL_STAGES)[number];

export interface Config {
  port: number;
  publicUrl: string | null;
  vncUrl: string | null;
  mailbox: string | null;
  // Who gives the go-ahead: the app, within autoApply's bar, or the owner at both gates.
  approval: "auto" | "gated";
  // Employers saved for later: the frontier list in profile/employers.yml, plus any the assessment
  // judges to fit `describe`. While holdBack is on their jobs are held instead of applied to.
  targets: { holdBack: boolean; describe?: string | null };
  // `fallback`: per stage, the models it moves to when its provider is out, replacing the global `fallback` (src/providers.ts).
  models: Record<Exclude<ModelStage, "import" | "interview" | "questionnaire">, string | null> & {
    import?: string | null;
    interview?: string | null;
    // Does the questionnaires and tests employers send after an application; absent or null: the fill model.
    questionnaire?: string | null;
    // Early outreach's scout and follow-ups; absent or null: the discover model (with discover's fallbacks).
    outreach?: string | null;
    fallback?: Partial<Record<ModelStage, string | string[]>>;
  };
  autoApply?: {
    minScore?: number;
    allowConcerns?: boolean;
    perDay?: number;
    perEmployer?: number;
    cooldownDays?: number;
    // Postings opened longer ago than this are skipped, except jobs the owner asked for. Absent: no limit.
    maxAgeDays?: number;
    // Below minScore, a job still goes from lowerBar.minScore when it answers "yes" to any rubric criterion in anyOf.
    lowerBar?: { minScore: number; anyOf: string[] };
  };
  schedule: { scanMinutes: number; discoverMinutes: number; trackMinutes: number };
  quietDays?: number;
  // Early outreach (docs/outreach.md). minutes: between scout runs, 0 off. perDay: emails on the day's list.
  // hunterKey and sendFrom belong in config.local.yml.
  outreach?: {
    minutes?: number;
    perDay?: number;
    leadsPerRun?: number;
    minScore?: number;
    followUpDays?: number;
    resuggestDays?: number;
    hunterPerDay?: number;
    sendFrom?: string | null;
    hunterKey?: string | null;
    // Read without a model before each scout run (src/outreach-sources.ts): YC's hiring startups, HN's thread.
    sources?: { yc?: boolean; hn?: boolean; applied?: boolean };
    // An application this score or higher is followed up with its hiring manager (sources.applied).
    appliedMinScore?: number;
    ycMaxTeam?: number;
    // Send drafts from the connected Gmail mailbox instead of leaving them to copy (src/outreach-send.ts).
    autoSend?: boolean;
    // With autoSend, first emails a day to guessed addresses; 0: found or checked addresses only.
    guessedPerDay?: number;
  };
  questionDigest?: { enabled: boolean; time: string; timeZone: string };
  // A form that requires a cover letter: "skip" drops the application; "draft" has the fill worker
  // draft one and park it for the owner to edit and approve, whatever `approval` says.
  coverLetters?: "skip" | "draft";
  // With coverLetters "draft": the worker's letter goes in unread on a job scoring this or higher; the rest are dropped.
  coverLetterMinScore?: number;
  // The owner writes the prose of a job scoring above this themselves: its required cover letter and essay
  // questions park for them. At or below it, the fill worker writes them and enters them without waiting.
  // Absent: every required cover letter parks on its draft, and the worker answers essay questions.
  ownWritingAbove?: number;
  // A case-insensitive regular expression every title must match to be read at all; the rest are dropped
  // before triage, at no cost. null or absent: every title goes to triage. `terms` ("Summer 2027"): a
  // title naming any other term is dropped too. null or absent: only terms that are over. `readPostings`:
  // models.screen reads each posting for plain dealbreakers before prep; absent or false, prep alone does.
  screen?: { titles?: string | null; terms?: string[] | null; readPostings?: boolean };
  // Postings per triage call, and the hours a smaller batch waits for more (src/scan.ts).
  triage?: { batch?: number; waitHours?: number };
  feeds?: Record<string, { minutes: number; [param: string]: unknown }>;
  boards?: import("./boards").Boards;
  concurrency: { prep: number; fill?: number };
  limits: { prepPerDay: number; applyPerDay: number; locatePerDay?: number; applySpreadHours?: number; fillSteps?: number; locateSteps?: number };
  fillPauseSeconds: [number, number];
  resume: { dir: string; main: string; pdfName: string };
  // offscreen (Windows): the browsers' windows sit off the desktop except while inspected by hand.
  chrome: { cdpPort: number; proxyPort: number; display: string; window: [number, number]; vncPort: number; offscreen?: boolean };
  // When a stage's provider hits its usage limit, the work moves to these models in turn, and a Claude Code
  // model to these extra Claude config directories (each signed in once) in turn (src/providers.ts).
  fallback?: string[];
  claudeAccounts?: string[];
  // How long agents' step-by-step records are kept; 0 keeps them for good. Decisions, gates, errors and mail are never removed.
  retention?: { chatterDays?: number };
}

const isSection = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
// config.local.yml laid over config.yml: a section is merged key by key, anything else replaces what was there.
export function overlay(base: unknown, over: unknown): unknown {
  if (!isSection(base) || !isSection(over)) return over === undefined ? base : over;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) merged[key] = overlay(base[key], value);
  return merged;
}

// One file's settings with the keys from before `approval` and `targets` read as those: `phase`
// practice held targets back, and auto apply that also submitted is `approval: auto`. Old keys are
// dropped; new ones set in the same file win.
export function upgrade(file: unknown): unknown {
  if (!isSection(file)) return file;
  const out: Record<string, unknown> = { ...file };
  const phase = out["phase"];
  delete out["phase"];
  if (phase === "practice" || phase === "real") {
    const targets = isSection(out["targets"]) ? out["targets"] : {};
    out["targets"] = { holdBack: phase === "practice", ...targets };
  }
  delete out["confirmBeforeSubmit"];
  if (isSection(out["autoApply"])) {
    const { enabled, submit, phases: _phases, ...rest } = out["autoApply"];
    out["autoApply"] = rest;
    if (typeof enabled === "boolean" && out["approval"] === undefined) out["approval"] = enabled && submit !== false ? "auto" : "gated";
  }
  return out;
}

// config.yml holds the settings that are the same wherever the app runs. config.local.yml, which is
// not tracked, holds what belongs to this machine and its owner. Checked once, here, against config-check.ts: past this line the file is what `Config` says it is.
export const LOCAL_CONFIG = process.env["AUTO_APPLY_LOCAL_CONFIG"] ?? join(ROOT, "config.local.yml");
function loadConfig(): Config {
  let raw: unknown = upgrade(YAML.parse(readFileSync(join(ROOT, "config.yml"), "utf8")));
  // A test run sees config.yml alone, so it behaves the same on every machine.
  if (process.env.NODE_ENV !== "test" && existsSync(LOCAL_CONFIG)) raw = overlay(raw, upgrade(YAML.parse(readFileSync(LOCAL_CONFIG, "utf8"))));
  const problems = configProblems(raw);
  if (problems.length)
    throw new Error(`config.yml (with config.local.yml, if there is one) cannot be used:\n${problems.map(problem => `  - ${problem}`).join("\n")}`);
  started = structuredClone(raw) as Record<string, unknown>;
  return raw as Config;
}
// The files as the app started with them, before anything below or since changed the loaded config.
export let started: Record<string, unknown> = {};
export const config = loadConfig();
config.questionDigest = {
  enabled: true,
  time: "09:00",
  timeZone: "America/Chicago",
  ...config.questionDigest,
};
if (process.env["AUTO_APPLY_PORT"]) {
  // test runs: local port, no public URLs
  config.port = Number(process.env["AUTO_APPLY_PORT"]);
  config.chrome.proxyPort = config.port + 1;
  config.publicUrl = config.vncUrl = null;
}
// Whether the owner describes target employers in words, beyond the frontier list.
export const describing = () => !!config.targets.describe?.trim();

// Whether the owner writes this job's prose themselves, rather than the fill worker (`ownWritingAbove`).
export const ownerWrites = (score: number | null | undefined) => config.ownWritingAbove != null && score != null && score > config.ownWritingAbove;
// Whether the fill worker's own cover letter goes in without waiting for the owner.
export const sendsOwnLetter = (score: number | null | undefined) => config.ownWritingAbove != null && !ownerWrites(score);
// What becomes of a required cover letter on a job with this score: the application is dropped ("skip"), the
// worker's letter goes in unread ("send"), or it parks on the worker's draft for the owner ("park").
// `coverLetterMinScore` decides it alone where set; `ownWritingAbove` still decides the essay questions.
export function letterPlan(score: number | null | undefined): "skip" | "send" | "park" {
  if (config.coverLetters !== "draft") return "skip";
  const min = config.coverLetterMinScore;
  if (min == null) return sendsOwnLetter(score) ? "send" : "park";
  return score != null && score >= min ? "send" : "skip";
}
// Whether the worker's own cover letter goes in at once, with no park and no gate.
export const letterWithoutWait = (score: number | null | undefined) => letterPlan(score) === "send";

export const publicUrl = () => (config.publicUrl ?? `http://localhost:${config.port}`).replace(/\/$/, "");

// One real browser per application in flight. Browser 0 is the original one (its profile holds the
// logins made so far); each further one gets its own display, ports and profile, counted up from
// the configured ones, so nothing two applications do can meet in the same window or session.
export const browserCount = () => Math.max(1, Math.floor(config.concurrency.fill ?? 1));
export const browserSlot = (slot: number) => ({
  display: `:${Number(config.chrome.display.replace(":", "")) + slot}`,
  cdpPort: config.chrome.cdpPort + 2 * slot,
  proxyPort: config.chrome.proxyPort + 2 * slot,
  vncPort: config.chrome.vncPort ? config.chrome.vncPort + slot : 0,
  profile: join(DATA, slot ? `chrome-profile-${slot + 1}` : "chrome-profile"),
});
// The live view of browser `slot`: the configured address with its port counted up the same way.
export const vncUrl = (slot = 0) => {
  const url = new URL(config.vncUrl ?? `http://localhost:${config.chrome.vncPort}`);
  if (slot) url.port = String(Number(url.port || config.chrome.vncPort) + slot);
  return `${url.href.replace(/\/$/, "")}/vnc.html?autoconnect=1&resize=scale`;
};

export const RESUME_DIR = process.env["AUTO_APPLY_RESUME_DIR"] ?? resolve(ROOT, config.resume.dir);
export const STOCK_MAIN = join(RESUME_DIR, config.resume.main);

export const jobDir = (id: number) => {
  const dir = join(DATA, "jobs", String(id));
  mkdirSync(dir, { recursive: true });
  return dir;
};

// A YAML file in profile/, parsed: null when there is none or it holds nothing. One that is there but cannot
// be read or parsed throws, so that nothing takes it for an empty one. `text` checks a new version of it.
export function profileYaml(name: string, text?: string): unknown {
  const file = join(PROFILE, name);
  try {
    if (text === undefined && !existsSync(file)) return null;
    return YAML.parse(text ?? readFileSync(file, "utf8")) as unknown;
  } catch (err) {
    throw new Error(`profile/${name} is broken: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}
export const readProfile = (name: string) => {
  try {
    return readFileSync(join(PROFILE, name), "utf8");
  } catch {
    return "";
  }
};
