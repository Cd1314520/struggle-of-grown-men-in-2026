import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { config, DATA, PROFILE, readProfile, RESUME_DIR, STOCK_MAIN } from "./config";
import { lastEventId, logEvent, workerEvents } from "./db";
import { errorMessage } from "./errors";
import { arg, S, schema, type RunWorker, type WorkerHandle } from "./worker";
import { MAIN, pageCount, PDF_NAME } from "./resume";
import { readPrompt } from "./worker-tools";
import { fillTemplate } from "./template";

const DIR = join(DATA, "resume-import");
const WORK = join(DIR, "work");
const STATE = join(DIR, "state.json");
const HISTORY = join(DIR, "history");

export const MAX_FILES = 8;
export const MAX_BYTES = 20 * 1024 * 1024;

export interface ImportState {
  status: "idle" | "running" | "ready" | "failed";
  files: string[];
  note: string;
  feedback: string[];
  startedAt: string | null;
  finishedAt: string | null;
  sinceEvent: number;
  summary: string | null;
  warnings: string | null;
  pages: number | null;
  notesChanged: boolean;
  error: string | null;
}
const IDLE: ImportState = {
  status: "idle",
  files: [],
  note: "",
  feedback: [],
  startedAt: null,
  finishedAt: null,
  sinceEvent: 0,
  summary: null,
  warnings: null,
  pages: null,
  notesChanged: false,
  error: null,
};

export function importState(): ImportState {
  try {
    return { ...IDLE, ...(JSON.parse(readFileSync(STATE, "utf8")) as Partial<ImportState>) };
  } catch {
    return IDLE;
  }
}
function save(state: ImportState) {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify(state, null, 1));
}
export const importSteps = (s = importState()) =>
  s.status === "running" ? workerEvents("import", s.sinceEvent).map(e => ({ message: e.message, at: e.at })) : [];

export const draftPdf = () => join(WORK, PDF_NAME);
const draftNotes = () => join(WORK, "resume-notes.md");

const safeName = (name: string, taken: Set<string>) => {
  const clean =
    basename(name)
      .replace(/[^\w.() -]+/g, "_")
      .replace(/^\.+/, "") || "file";
  let candidate = clean;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = clean.replace(/(\.[^.]*)?$/, ext => ` (${n})${ext}`);
  taken.add(candidate.toLowerCase());
  return candidate;
};

function extractText(file: string) {
  try {
    if (/\.pdf$/i.test(file)) {
      Bun.spawnSync(["pdftotext", "-layout", file, `${file}.txt`]);
    } else if (/\.docx$/i.test(file)) {
      // Windows has no unzip; its own tar reads zip archives.
      const unzip = process.platform === "win32" ? [join(process.env["SYSTEMROOT"] ?? "C:\\Windows", "System32", "tar.exe"), "-xOf"] : ["unzip", "-p"];
      const xml = Bun.spawnSync([...unzip, file, "word/document.xml"]).stdout.toString();
      const text = xml
        .replace(/<\/w:p>/g, "\n")
        .replace(/<w:tab\/>/g, "\t")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
      if (text.trim()) writeFileSync(`${file}.txt`, text);
    }
  } catch {}
}

const templateFiles = () => readdirSync(RESUME_DIR).filter(f => f.endsWith(".typ") && f !== MAIN);

export async function beginImport(files: readonly (Blob & { name: string })[], note: string): Promise<string | null> {
  if (importState().status === "running") return "an import is already running";
  if (!files.length) return "choose at least one file";
  if (files.length > MAX_FILES) return `at most ${MAX_FILES} files at a time`;
  if (files.reduce((n, f) => n + f.size, 0) > MAX_BYTES) return `the files come to more than ${MAX_BYTES / 1024 / 1024} MB together`;
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(join(WORK, "sources"), { recursive: true });
  const taken = new Set<string>();
  const names: string[] = [];
  for (const f of files) {
    const name = safeName(f.name, taken);
    const path = join(WORK, "sources", name);
    await Bun.write(path, f);
    extractText(path);
    names.push(name);
  }
  for (const f of templateFiles()) copyFileSync(join(RESUME_DIR, f), join(WORK, f));
  writeFileSync(draftNotes(), readProfile("resume-notes.md"));
  save({ ...IDLE, status: "running", files: names, note: note.trim(), startedAt: new Date().toISOString(), sinceEvent: lastEventId() });
  logEvent("user", `resume import started from ${names.join(", ")}`);
  return null;
}

export function reviseImport(feedback: string): string | null {
  const s = importState();
  if (s.status !== "ready" && s.status !== "failed") return "there is no draft to change";
  if (!feedback.trim()) return "say what to change";
  if (!existsSync(join(WORK, "sources"))) return "the uploaded files are gone; import them again";
  save({ ...s, status: "running", feedback: [...s.feedback, feedback.trim()], error: null, startedAt: new Date().toISOString(), sinceEvent: lastEventId() });
  logEvent("user", `resume import: asked for changes: ${feedback.trim()}`);
  return null;
}

export interface Compiled {
  pages: number | null;
  error: string | null;
}
function compileDraft(): Compiled {
  try {
    const res = Bun.spawnSync(["typst", "compile", "--root", WORK, join(WORK, MAIN), draftPdf()]);
    if (res.exitCode !== 0) return { pages: null, error: res.stderr.toString().slice(0, 1500) };
    return { pages: pageCount(draftPdf()), error: null };
  } catch (err) {
    return { pages: null, error: errorMessage(err) };
  }
}

export interface ImportRun {
  handle: WorkerHandle | null;
  cancelled: boolean;
}

export async function runImport(run: RunWorker, control: ImportRun = { handle: null, cancelled: false }, compile: () => Compiled = compileDraft) {
  const s = importState();
  if (s.status !== "running") return;
  const draftExists = existsSync(join(WORK, MAIN));
  const revising = s.feedback.length > 0 && draftExists;
  let finished = false as boolean;
  const handle = run({
    name: "import",
    builtins: ["read", "write", "edit", "bash"],
    model: config.models.import ?? null,
    cwd: WORK,
    maxTime: "20m",
    prompt: fillTemplate(
      readPrompt("import"),
      {
        files: s.files.map(f => `\`sources/${f}\``).join(", "),
        main: MAIN,
        pdfName: PDF_NAME,
        draft: revising
          ? "your earlier draft. Change it as the candidate asks below, and keep the rest."
          : "does not exist yet: you write it. The candidate's current resume, if they had one here, is not used.",
        note: s.note ? `\n## Note from the candidate\n\n${s.note}\n` : "",
        feedback: revising ? `\n## Changes the candidate asked for (latest last)\n\n${s.feedback.map(f => `- ${f}`).join("\n")}\n` : "",
      },
      "prompts/import.md",
    ),
    tools: {
      finish_import: {
        description: "Report the finished draft. The host compiles it and checks the template; an ERROR reply says what to fix.",
        parameters: schema({
          summary: S.str("Two or three short sentences: what the resume holds, and what went into the notes"),
          warnings: S.str("Up to four short lines the candidate should check, one per line; empty if none"),
        }),
        handler: args => {
          if (!existsSync(join(WORK, MAIN))) return `ERROR: ${MAIN} does not exist in your working directory.`;
          const changed = templateFiles().filter(f => !existsSync(join(WORK, f)) || !readFileSync(join(WORK, f)).equals(readFileSync(join(RESUME_DIR, f))));
          if (changed.length) return `ERROR: template files were changed: ${changed.join(", ")}. Put them back as they were; edit ${MAIN} only.`;
          const out = compile();
          if (out.error) return `ERROR: ${MAIN} does not compile:\n${out.error}`;
          if (out.pages !== null && out.pages > 2)
            return `ERROR: the resume is ${out.pages} pages. Keep it to one page, two at most; move the rest into resume-notes.md.`;
          const notes = existsSync(draftNotes()) ? readFileSync(draftNotes(), "utf8") : "";
          finished = true;
          save({
            ...importState(),
            status: "ready",
            finishedAt: new Date().toISOString(),
            summary: arg.str(args, "summary").trim(),
            warnings: arg.str(args, "warnings").trim() || null,
            pages: out.pages,
            notesChanged: !!notes.trim() && notes !== readProfile("resume-notes.md"),
            error: null,
          });
          logEvent("system", `Resume import: a draft is ready to review (${out.pages ?? "?"} page${out.pages === 1 ? "" : "s"})`);
          return "Done. The candidate reviews the draft now.";
        },
      },
    },
  });
  control.handle = handle;
  const result = await handle.done;
  if (finished) return;
  const cancelled = control.cancelled;
  if (cancelled && !revising) clearImport();
  else
    save({
      ...importState(),
      status: "failed",
      finishedAt: new Date().toISOString(),
      error: cancelled
        ? "Cancelled. The draft may be half changed: ask for the change again, or discard it."
        : result.error || result.lastText || "the agent stopped without a draft",
    });
  logEvent(cancelled ? "system" : "error", cancelled ? "Resume import cancelled" : `Resume import failed: ${result.error ?? "no draft"}`);
}

// Ends an import no worker is on any more, so it can be tried again.
export function failImport(error: string) {
  const s = importState();
  if (s.status === "running") save({ ...s, status: "failed", error, finishedAt: new Date().toISOString() });
}
export const interruptedImport = () => {
  failImport("interrupted when the app restarted; try again");
};

export function acceptImport(notes: boolean): string | null {
  const s = importState();
  if (s.status !== "ready") return "there is no draft to use";
  if (!existsSync(join(WORK, MAIN))) return "the draft is gone; import again";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync(HISTORY, { recursive: true });
  const oldMain = join(HISTORY, `${stamp}-${MAIN}`);
  const hadMain = existsSync(STOCK_MAIN);
  const withNotes = notes && s.notesChanged && existsSync(draftNotes());
  const current = join(PROFILE, "resume-notes.md");
  const nextNotes = `${current}.import`;
  // Both or neither: everything that can fail is done before the live files change, and a failure
  // while they change puts the resume back.
  try {
    if (hadMain) copyFileSync(STOCK_MAIN, oldMain);
    if (withNotes) {
      if (existsSync(current)) copyFileSync(current, join(HISTORY, `${stamp}-resume-notes.md`));
      copyFileSync(draftNotes(), nextNotes);
    }
    mkdirSync(RESUME_DIR, { recursive: true });
    try {
      copyFileSync(join(WORK, MAIN), STOCK_MAIN);
      if (withNotes) renameSync(nextNotes, current);
    } catch (err) {
      if (hadMain) copyFileSync(oldMain, STOCK_MAIN);
      else rmSync(STOCK_MAIN, { force: true });
      throw err;
    }
  } finally {
    rmSync(nextNotes, { force: true });
  }
  clearImport();
  logEvent(
    "user",
    `replaced the stock resume${withNotes ? " and the resume notes" : ""} with the imported draft (earlier copies in data/resume-import/history)`,
  );
  return null;
}

export function discardImport(): string | null {
  const s = importState();
  if (s.status === "running") return "the import is still running; cancel it first";
  clearImport();
  logEvent("user", "discarded the resume import");
  return null;
}

function clearImport() {
  rmSync(WORK, { recursive: true, force: true });
  save(IDLE);
}
