# Questionnaire Worker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent opens each open questionnaire step's link, answers it from the candidate's materials, submits it, and records the outcome on the step, with no human review.

**Architecture:** A new worker module `src/questionnaire.ts`, shaped like `src/interview-prep.ts`, run by the scheduler right after the mailbox check. It borrows an idle fill browser slot through a small lending set the scheduler honours, and gets account and Gmail tools shared with fill through a new `src/account-tools.ts`. Step bookkeeping (tries, outcomes) lives in `src/steps.ts` behind a schema migration.

**Tech Stack:** Bun, TypeScript, bun:sqlite, bun:test (scenario tests in a child process, as in `tests/interview-prep.test.ts`).

**Spec:** `docs/superpowers/specs/2026-12-08-questionnaire-worker-design.md`

## Global Constraints

- Work in a worktree: `git worktree add ../auto-apply-questionnaire -b questionnaire mine/main`, then `bun install` there (repo CLAUDE.md; `mine/main` is the base).
- `bun run check` must pass; never `--no-verify`. The pre-commit hook takes about 14 minutes: a subagent implementer stages its task's files and reports; the controller commits one task at a time.
- Steps with `kind IN ('questionnaire', 'assessment')` are filled: questionnaires, and coding, math, logic and timed aptitude tests. Video tests and game-based tests are never done (outcome `skill_test`, step becomes an `assessment` with `fill_tries` at the max).
- `PER_RUN = 2`, at most 3 tries per step (`MAX_TRIES = 3`), worker `maxTime: "20m"`, CAPTCHA at most 3 tries.
- Any SSN field: stop with outcome `needs_you`. Never invent a fact.
- Event category for everything this worker logs: `"questionnaire"`.
- Fill behaviour must not change: every existing test passes unchanged.

## Review Focus

1. A step whose job left the in-process statuses (rejected, withdrawn) while queued: it must not be opened. Pinned in Task 1 (`questionnairesDue` filters on job status) and Task 3 (re-check `getStep`/`getJob` right before the run).
2. The step deleted or edited by Chris while the worker runs: `finish` must not write to a missing step, and an edited link must not be marked done with the old link's answers. Pinned in Task 3 (`finish` returns an ERROR when the step is gone or its link changed).
3. A questionnaire link that redirects to another host (a tracking link to Typeform, an ATS login): `get_account` must accept the live tab's host and refuse an unrelated employer's. Pinned in Task 2.
4. All fill slots busy every time the mailbox is checked: questionnaires must wait, spend no try, and never take a running fill's slot. Pinned in Task 4 (`pickIdleSlot`) and Task 3 (no slot → no `bumpFillTries`).
5. The worker calls `finish` twice, or with `done` and an empty note: only the first valid call counts. Pinned in Task 3.

---

### Task 1: Step bookkeeping for questionnaires

**Files:**
- Modify: `src/schema.ts` (new migration after `{ version: 20, name: "stats indexes" ... }`)
- Modify: `src/steps.ts`
- Modify: `tests/__snapshots__/schema.test.ts.snap` (regenerate with `bun test tests/schema.test.ts --update-snapshots`)
- Test: `tests/questionnaire-steps.test.ts` (scenario style copied from `tests/interview-prep.test.ts`)

**Interfaces:**
- Produces, in `src/steps.ts`:
  - `Step` gains `fill_tries: number; fill_at: string | null`.
  - `export const QUESTIONNAIRE_MAX_TRIES = 3;`
  - `export function questionnairesDue(limit: number, now?: number): Step[]` — `kind = 'questionnaire'`, `state = 'todo'`, `link IS NOT NULL`, `fill_tries < 3`, job status in `submitted | interview | offer`, and `due_at` null or `stepMs(due_at) >= now`; oldest `id` first.
  - `export function bumpFillTries(id: number): void` — `fill_tries + 1`, `fill_at = now`.
  - `export function refundFillTry(id: number): void` — `fill_tries = max(0, fill_tries - 1)`.
  - `export type QuestionnaireOutcome = "done" | "skill_test" | "needs_you" | "closed";`
  - `export function finishQuestionnaire(id: number, outcome: QuestionnaireOutcome, note: string): Step` — `done`: state `done`, `done_at` now, `done_note = note`; `skill_test` (video or game test only): `kind = 'assessment'`, state stays `todo`, `detail = note`, `fill_tries = 3`; `needs_you`: `detail = note`, `fill_tries = 3`; `closed`: state `expired`, `closed_at` now. Calls `notifyJobChange(job_id)`. Throws `"no such step"` when missing.
- `changeStep`: when `change.link` differs from the stored link, or `change.state === "todo"` and the stored state is not `todo`, also set `fill_tries = 0`. A `detail`-only change leaves it.

- [ ] **Step 1: Write the failing tests** in `tests/questionnaire-steps.test.ts`:
  - `"picks open questionnaire steps with a link on live applications, oldest first"`: jobs 1 (`submitted`), 2 (`interview`), 3 (`rejected_by_company`); steps: questionnaire todo with link on 1 and 2 (expect both, in id order), one on 3 (excluded), one without link (excluded), one `kind: "assessment"` with `fill_tries: 0` (included) and one with `fill_tries: 3` (excluded), one `kind: "interview"` (excluded), one `state: "done"` (excluded), one with `fill_tries: 3` (excluded), one with `due_at` yesterday as `YYYY-MM-DD` (excluded), one with `due_at` today as `YYYY-MM-DD` (included).
  - `"bumpFillTries and refundFillTry move the count and never below zero"`.
  - `"finishQuestionnaire records each outcome"`: assert the four field sets listed above.
  - `"changing the link or reopening the step resets tries; a detail edit does not"`.
- [ ] **Step 2: Run** `bun test tests/questionnaire-steps.test.ts`. Expected: FAIL (`questionnairesDue` is not a function).
- [ ] **Step 3: Add migration 21** `{ version: 21, name: "questionnaire tries", up }` running `ALTER TABLE application_steps ADD COLUMN fill_tries INTEGER NOT NULL DEFAULT 0` and `ALTER TABLE application_steps ADD COLUMN fill_at TEXT`. Then implement the `steps.ts` interface above.
- [ ] **Step 4: Run** `bun test tests/questionnaire-steps.test.ts tests/schema.test.ts tests/steps.test.ts` (update the schema snapshot once). Expected: PASS.
- [ ] **Step 5: Stage and commit** `feat(steps): track questionnaire fill tries and outcomes`.

### Task 2: Account tools shared by fill and questionnaire

**Files:**
- Create: `src/account-tools.ts`
- Modify: `src/fill-tools.ts:400-492` (replace the three tool bodies with a call into `accountTools`)
- Test: `tests/account-tools.test.ts`; existing fill tests must pass unchanged.

**Interfaces:**
- Produces:
  ```ts
  export interface AccountToolsContext {
    jobId: number;
    mailbox: string;
    category: "fill" | "questionnaire";
    ownUrls: () => Promise<string[]>;   // urls whose tenant may be used with get_account
    registerRefusal: () => string | null; // a JSON error string when register:true is forbidden now, else null
    isLive: () => boolean;              // false: throw "stale worker" as fill's ownsFill check does
  }
  export function accountTools(ctx: AccountToolsContext): { get_account: HostTool; reset_password: HostTool; password_reset_done: HostTool };
  ```
  Tool names, descriptions, parameters and return strings stay exactly as in `fill-tools.ts` today; `logEvent` uses `ctx.category`. `tenantOf` moves here and is exported for fill-tools' other users.
- Fill passes: `ownUrls` = job url, checkpoint url, saved tenant, live tab urls (today's list); `registerRefusal` = today's `registration_forbidden` JSON when `isVerification || isAmbiguous(job.id)`; `isLive = () => ownsFill(rt, session)`; category `"fill"`.

- [ ] **Step 1: Write the failing tests** in `tests/account-tools.test.ts` (scenario style, accounts db in the temp data dir):
  - `"get_account refuses a tenant not among ownUrls with domain_mismatch"`.
  - `"get_account accepts the tenant of a redirected live tab"`: `ownUrls` returns `["https://acme.example/jobs/1", "https://form.typeform.com/to/abc"]`; `form.typeform.com` → `existing: false`, no error.
  - `"register:true returns registerRefusal's error when set"`.
  - `"reset_password logs under the given category"`: check the `events` row's category is `"questionnaire"`.
- [ ] **Step 2: Run** `bun test tests/account-tools.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `src/account-tools.ts` by moving the three handlers out of `fillTools`; make `fillTools` spread `accountTools({...})` in their place.
- [ ] **Step 4: Run** `bun test tests/account-tools.test.ts` then `bun test` (whole suite). Expected: PASS, fill tests unchanged.
- [ ] **Step 5: Stage and commit** `refactor(fill): share account tools so other workers can sign in`.

### Task 3: The questionnaire worker

**Files:**
- Create: `src/questionnaire.ts`, `prompts/questionnaire.md`
- Modify: `src/config.ts` (`MODEL_STAGES` gains `"questionnaire"`; `models.questionnaire?: string | null`, optional like `import`/`interview`), `config.yml` (commented example line under `models`)
- Test: `tests/questionnaire.test.ts`

**Interfaces:**
- Consumes: Task 1's `questionnairesDue`, `bumpFillTries`, `refundFillTry`, `finishQuestionnaire`, `getStep`; Task 2's `accountTools`; `gmailTools` and `archiveMail` from `src/worker-tools.ts`; `choose`, `nextChoice` from `src/providers.ts`; `usesPlaywright` from `src/worker.ts`; `isCapacityError` from `src/errors.ts`; `browserSlot` from `src/config.ts`; `FillRuntime` (its `browser` and `runWorker`) from `src/fill-session.ts`.
- Produces:
  ```ts
  export const PER_RUN = 2;
  export interface SlotLender { borrow(preferred: number | null): number | null; giveBack(slot: number): void; }
  export async function fillQuestionnaires(rt: FillRuntime, lender: SlotLender): Promise<void>;
  ```

Behaviour per step from `questionnairesDue(PER_RUN)`:
1. Re-read the step and job; skip if either no longer qualifies.
2. `slot = lender.borrow(lastSlot(job.id))`; `null` → stop the loop, no try spent.
3. `bumpFillTries(step.id)`; `rt.browser.ensureChrome(slot)`; `jobBrowser = await rt.browser.prepareJobBrowser(slot, null, new Set())`.
4. Model: `choose("questionnaire", config.models.questionnaire ?? config.models.fill)`; guide `browser-playwright` or `browser-omp` by `usesPlaywright(model)`, rendered with `fillTemplate` as fill does.
5. `rt.runWorker({ name: "questionnaire", stage: "questionnaire", browser: true, cdpPort: jobBrowser.port, env: { DISPLAY: browserSlot(slot).display, ...choice.env }, builtins: onPlaywright ? ["read", "write"] : ["read", "write", "eval"], cwd: jobDir(job.id), jobId: job.id, maxTime: "20m", model, prompt, tools })`.
6. Tools: `accountTools({ jobId, mailbox, category: "questionnaire", ownUrls: step link + job url + `jobBrowser` tab urls, registerRefusal: () => null, isLive: () => true })`, `gmailTools(...)` with mail archived as fill's `onRead` does, and `finish`:
   - parameters `outcome` (enum of `QuestionnaireOutcome`), `note` (string), `answers` (optional array of `{ question, answer }`).
   - ERROR if already finished this run, if the step is gone, if its `link` changed since the run started, or if `outcome = "done"` and `note` is empty.
   - `done` note stored as `note` plus `\n\n` plus one `Q: ... / A: ...` line per answer.
   - Logs `"Questionnaire filled: <title>"`, `"Questionnaire is a video or game test, left for you: <title>"`, `"Questionnaire needs you: <title> (<note>)"` or `"Questionnaire closed: <title>"`.
7. After the run: close the tab (`jobBrowser.close()`), `lender.giveBack(slot)` in `finally`. If `isCapacityError(result.error)`: `refundFillTry`, log, stop the loop. If no `finish` and tries reached 3: `changeStep(step.id, { detail: "The agent could not finish this questionnaire in 3 tries: <last error>" })` and log.

`prompts/questionnaire.md` variables: `company`, `title`, `stepTitle`, `stepDetail`, `link`, `mailbox`, `personal` (`personal.yml`), `answers` (`answers.md`), `resumeNotes`, `resume` (frozen resume text), `humanizer` (`humanizerRules()`), `browser` (the guide), `captchaAttempts: 3`. Its rules are the spec's "The run" list verbatim in substance: questionnaire answers only from materials; work-style/personality answered as the candidate; coding, math, logic and timed aptitude tests solved and checked, with the time limit read before opening a timed test (does not fit → `needs_you`) and a page rule that forbids the agent → `needs_you`; video or game test → `finish skill_test` without answering; SSN → `needs_you`; missing required fact → `needs_you` naming it; CAPTCHA 3 tries → `needs_you`; account rules (check `get_account` first, register only when required, never a second account); full-page screenshot into the job folder before submit; then submit and call `finish`.

- [ ] **Step 1: Write the failing tests** in `tests/questionnaire.test.ts`, with a fake `rt` whose `runWorker` calls the given tools and resolves `done`, and a fake `browser` whose `prepareJobBrowser` returns `{ port: 1, tabId: "t", reused: false, close() {} }`:
  - `"fills a due step and marks it done with the answers"`: worker calls `finish({ outcome: "done", note: "Submitted", answers: [{ question: "Start date?", answer: "May 2027" }] })` → step `done`, `done_note` contains `"Q: Start date?"`, `fill_tries` 1, lender got the slot back.
  - `"a video or game test becomes an assessment step and is not retried"`, and `"a coding test is worked and finished done"`.
  - `"needs_you leaves the step todo with the note and stops retries"`.
  - `"no free slot spends no try"`: lender returns `null` → `fill_tries` 0, `runWorker` never called.
  - `"a capacity error refunds the try"`: result `{ status: "error", error: <a string isCapacityError accepts> }` → `fill_tries` 0.
  - `"a run without finish costs a try; the third leaves a note"`.
  - `"finish twice: the second call is an ERROR and changes nothing"`.
  - `"finish after Chris changed the link is an ERROR"`.
  - `"a step whose job was rejected before the run is skipped"`.
- [ ] **Step 2: Run** `bun test tests/questionnaire.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `src/questionnaire.ts`, `prompts/questionnaire.md`, and the config change.
- [ ] **Step 4: Run** `bun test tests/questionnaire.test.ts` and `bun run check`. Expected: PASS.
- [ ] **Step 5: Stage and commit** `feat: questionnaire worker fills and submits questionnaire steps`.

### Task 4: Scheduler hook and slot lending

**Files:**
- Modify: `src/scheduler.ts` (`track()`, `pump()`, new `questionnaires()`), `src/questionnaire.ts` (add `pickIdleSlot`)
- Modify: `docs/pipeline.md`, `docs/operations.md`, `README.md` (one short paragraph each: what the worker does, the video/game rule, `models.questionnaire`)
- Test: `tests/questionnaire.test.ts` (add cases)

**Interfaces:**
- Produces in `src/questionnaire.ts`:
  ```ts
  export function pickIdleSlot(busy: readonly boolean[], preferred: number | null): number | null;
  ```
  Returns `preferred` when it is in range and not busy, else the lowest index that is not busy, else `null`.
- Scheduler: `private readonly lent = new Set<number>()`. A slot is busy for lending when `this.filling[slot]`, `manualLeases().has(slot)`, `this.manualActivations.has(slot)` or `this.lent.has(slot)`. `pump()` skips a slot in `this.lent` the same way it skips a leased one. `questionnaires()` returns early when `backedOff()` or `!questionnairesDue(1).length`, else `this.exclusive("questionnaire", () => fillQuestionnaires(this.rt, lender))` where `borrow` adds to `lent` and `giveBack` deletes from it and calls `this.pump()`. `track()` awaits `this.questionnaires()` after `this.interviewPrep()`.

- [ ] **Step 1: Write the failing tests**: `"pickIdleSlot prefers the job's own slot, else the first idle, else null"` with `[false, false]`/1 → 1, `[false, true]`/1 → 0, `[true, true]`/0 → null, `[false]`/null → 0, `[false]`/5 → 0.
- [ ] **Step 2: Run** `bun test tests/questionnaire.test.ts -t pickIdleSlot`. Expected: FAIL.
- [ ] **Step 3: Implement** `pickIdleSlot`, the scheduler changes, and the docs paragraphs.
- [ ] **Step 4: Run** `bun run check`. Expected: PASS.
- [ ] **Step 5: Stage and commit** `feat(scheduler): run questionnaires after each mailbox check on an idle browser`.

### Finish

- [ ] Squash the four commits into one, rebase onto `mine/main` if it moved, `bun run check`, fast-forward `mine/main` (repo CLAUDE.md "Finish"; target is `mine/main` per Chris's fork setup), remove the worktree and branch. Push only when Chris says so.
