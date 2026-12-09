# Questionnaire worker: design

Date: 2026-12-08, revised 2026-12-08 (scope widened). Status: draft for Chris's approval.

## Intent

After an application is sent, employers often email a follow-up: a questionnaire (screening questions,
availability, work authorization, preferences, short "why us" answers, work-style or personality
surveys) or a test (coding, math, logic or reasoning, timed aptitude or cognitive tests). Today the
track agent records each one as an `application_steps` row (`kind = 'questionnaire'` or
`'assessment'`), a title, a due date and the link, and stops there: the track agent never opens the
link (`src/track.ts`, `prompts/track.md`). Chris has to notice the step, open the link and do it.

Chris wants agents to handle these end to end: open the link, answer everything, submit, and record
that it is done. No review and no confirmation from him.

## Scope (Chris's decision, revised 2026-12-08)

| Kind of page | Who does it |
|---|---|
| Questionnaires: screening, availability, preferences, short answers, work-style or personality | Agent |
| Coding tests (HackerRank, CodeSignal and similar) | Agent |
| Math, logic and reasoning tests | Agent |
| Timed aptitude or cognitive tests (the clock is part of the test) | Agent |
| Game-based reasoning tests (Aon gridChallenge style) | Agent (since 2026-12-09, Chris's call; the agent can score poorly on real-time games) |
| Video tests (recorded answers, HireVue style) | Chris |

Earlier the same day the scope was "questionnaire only"; every kind of skill test stayed with Chris.
That is replaced by the table above. Video tests stay with Chris because they need his
face and voice.

## Goals

- Every open `questionnaire` or `assessment` step with a link that is not a video test gets
  done and submitted by an agent, without Chris.
- The step ends `done` with a note of what was answered (for a test: what was submitted and the
  result shown, if the site shows one), so the track agent then treats it as waiting on the employer
  (existing behaviour of `done` steps).
- Runs automatically after each mailbox check, the same way interview prep does.

## Non-goals

- Video tests: the worker never does these (see Scope).
- No UI for reviewing answers before submit (Chris: no review).
- No change to the fill worker (`src/fill.ts`) or the application pipeline.

## Anti-goals (a failure even if it "works")

- Invented facts: an answer about Chris that is not in the profile, answer bank or resume. (This
  covers questionnaires. Right answers to test problems are worked out, not taken from the profile.)
- Starting a timed test and abandoning it: the clock runs from the moment the test opens, so the
  worker only opens a timed test when it can finish it inside its own `maxTime`.
- Doing a video test because it arrived under the word "questionnaire" or "assessment".
- Breaking a rule the test page states for itself (for example "no outside tools", "no AI"): stop and
  finish `needs_you` quoting the rule. (Added by Claude; Chris can strike it.)
- Using another employer's account, or registering a second account on a site that has one.
- Entering any SSN digits.
- Fighting a CAPTCHA past 3 tries.

## Approaches considered

- **A. A questionnaire mode inside the fill worker.** Reuses fill's browser handling, accounts,
  Gmail codes and rules with the least new code, but makes `src/fill.ts` (already large and shaped
  around one application per job) more complex.
- **B. A separate questionnaire worker (chosen by Chris).** A new module shaped like
  `src/interview-prep.ts`: its own prompt, its own small tool set, its own scheduler hook. Cleaner
  separation from the application pipeline; costs wiring the browser and account tools again.
- **C. Like A but started by a button on the step.** Cheapest in tokens, but Chris wants it to
  happen without him.

## Design

### Module and trigger

- New `src/questionnaire.ts` exporting `fillQuestionnaires(run: RunWorker)`, modelled on
  `briefInterviews` in `src/interview-prep.ts`.
- `Scheduler.track()` (`src/scheduler.ts`) calls a new `questionnaires()` right after
  `interviewPrep()`, guarded by `backedOff()` and "any step due", wrapped in
  `this.exclusive("questionnaire", ...)`.
- Up to 2 steps per run (`PER_RUN = 2`), oldest first.

### Which steps qualify

`kind IN ('questionnaire', 'assessment')`, `state = 'todo'`, `link IS NOT NULL`, the job is in
process (`submitted`, `interview`, `offer`), `due_at` not passed, and fewer than 3 tries. Tries are
counted in a new column (schema migration adds `fill_tries INTEGER NOT NULL DEFAULT 0` and `fill_at
TEXT` to `application_steps`), bumped before each run like `bumpBriefTries`.

An `assessment` step that the worker handed back to Chris (video test, see `skill_test`
below) has `fill_tries` set to the maximum, so it is not picked up again.

### The run

`run({ name: "questionnaire", browser: true, model: config.models.questionnaire ?? config.models.fill,
maxTime: "40m", jobId, ... })` with a new prompt `prompts/questionnaire.md`. A step whose page is a
timed test that cannot finish in `maxTime` is not started: `needs_you` with the time limit. The worker
gets a browser the same way fill does (`browserSlot` / `rt.browser.prepareJobBrowser`), so it never
drives a tab a fill worker is using.

The prompt gives: company, job title, step title and detail, the link, `personal.yml`, the answer
bank (`answers.md`), the job's frozen resume, the humanizer rules (`humanizerRules`), and these rules:

- Read the whole page first and decide what it is (see Scope). Look at the time limit before
  starting a timed test.
- Questionnaire facts: answer only from the materials. Write short free-text answers the way fill
  does, honest and grounded in the resume.
- Work-style and personality questions: answer as the candidate, consistent with the profile and
  answer bank.
- Coding, math, logic and aptitude tests: solve them. Work each problem out, check it (run the code
  in the test's own editor against its sample cases) and submit. The materials are not needed for
  the answers; use them only for fields about the candidate (name, email, school).
- If the page is a video test (recorded answers), or any part of it is one,
  answer nothing and finish with outcome `skill_test`.
- A rule on the page that forbids the way the agent works: stop, outcome `needs_you`.
- Any SSN field: stop, outcome `needs_you`.
- A required fact about the candidate not in the materials: do not guess; outcome `needs_you`
  naming the question.
- CAPTCHA: at most 3 tries, then `needs_you`.
- Sign-in: use `get_account` for the site; the account rules from fill apply (one account per site,
  check first, register only when the site needs it, never a second account).
- Before submit, take a full-page screenshot into the job folder. Then submit.

### Tools

- `get_account`, `reset_password`, `password_reset_done`: same behaviour as in `src/fill-tools.ts`,
  but the allowed domain is the tenant of the step's `link` or the job's `url` (not other
  employers'). Factor the shared parts out of `fill-tools.ts` rather than copy them, where that is
  small; otherwise call `resolveAccount` directly.
- Gmail search and read for verification codes, as fill gets them.
- `finish(outcome, note, answers?)`, called once:
  - `done`: step state `done`, `done_note` = note plus a compact list of question and answer
    pairs. Log event "Questionnaire filled: <title>".
  - `skill_test`: now means only a video test left for Chris. Step `kind` changed to
    `assessment`, stays `todo`, `detail` gets the note, `fill_tries` set to the max. Log event. The
    worker does not retry it.
  - `needs_you`: step stays `todo`, `detail` gets the note (what is missing). Log event so Chris
    sees it. No retry until Chris edits the step (`fill_tries` set to the max).
  - `closed`: link expired or the questionnaire is no longer open: step `expired`.
- A run that ends without `finish` counts as a failed try; after 3 tries the step is left `todo`
  with a note for Chris. A timed test that was started and not finished is not retried (the
  attempt is spent): `needs_you` with what happened.

### Track agent

`prompts/track.md` and the `link` description in `src/track.ts` (now "never opened by you") keep
saying the track agent does not open links, and add that the questionnaire worker opens them. The
track agent still records tests as `assessment` steps; the worker picks them up by kind.

### Config

`config.models.questionnaire` (optional, falls back to the fill model). No new daily cap: `PER_RUN`
and the 3-try limit bound the cost.

### Settled after the builder check (Claude's calls, 2026-12-08)

- **Browser slot.** The worker borrows a fill slot only while no fill session is on it: first the
  job's `lastSlot(job.id)` (reuses the employer portal login), else any idle slot. It never takes a
  slot from a running fill and never prunes fill tabs; it opens one tab and closes it at the end. No
  idle slot: skip this run, no try spent. Fills wait while the slot is lent (short lease, 20 min max).
- **Which sites may get an account.** Allowed domains for `get_account` are the tenant of the step's
  `link`, the job's `url`, and the live tab of this run (a link that redirects to the real host).
  Registering is allowed when the site requires an account, under the same rules as fill (Chris's
  standing permission for application sites). Survey hosts that need no login (Typeform,
  SurveyMonkey, Google Forms) are just filled.
- **Shared tool code.** Factor `get_account`, `reset_password`, `password_reset_done` and the Gmail
  tools into functions that take a small context (job, allowed domains, event category, an
  `isLive()` check) instead of a `FillSession`. The questionnaire passes `isLive = () => true`, no
  verification mode, event category `"questionnaire"`. Mail it reads is archived the same way fill's
  is (`rememberMail`).
- **Step writes.** New helpers in `src/steps.ts` (`bumpFillTries`, `finishQuestionnaire`) using direct
  SQL; `changeStep` is not widened. `fill_tries` resets to 0 only when Chris changes the step's
  `link` or moves it back to `todo` from another state. Editing `detail` does not reset it.
- **Steps handed back.** After a `skill_test` outcome the step is an `assessment` with the tries
  used up, so the worker leaves it. If interview prep already writes briefs for `assessment` steps,
  that is fine (a prep brief for a test Chris takes himself); do not add one.
- **Due date.** Use `stepMs` as is (date-only = end of that day, UTC).
- **Capacity errors.** A run that fails on capacity or rate limits gives the try back and stops the
  loop, like `briefInterviews`; only a real run without `finish` costs a try.
- **Model and browser stack.** Use `fillChoice()` (or `config.models.questionnaire` when set) and the
  same Playwright/omp guide selection fill uses; factor that selection out rather than support one
  stack only.

## Tests

`tests/questionnaire.test.ts`: step selection (kind `questionnaire` and `assessment`, state, link,
due date, tries, job status), each `finish` outcome's effect on the step row (including `skill_test`
setting the tries to the max), the domain check on `get_account`, and the migration in the schema
snapshot.

## Left to the builder

- How exactly to share browser and account code with fill without making `fill.ts` harder to read.
- Prompt wording, within the rules above.
- How the worker reads a test's time limit before starting it, on each platform.
- Whether the UI needs any change to show the new notes (the step already shows `done_note` and
  `detail`; prefer no UI change).
