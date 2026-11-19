# auto-apply

Local job scanner, resume tailor and application filler with two manual gates. A small Bun app owns state and scheduling; every piece of agent work is an agent process, on omp (`omp --mode rpc`) or Claude Code (`claude -p`) as each stage's model says, that reports back through host tools.

## Start here

```bash
bun install                 # dependencies, and the pre-commit hook
bun run check               # typecheck, lint, format check, tests
systemctl --user status auto-apply
```

Open **Today** to see what needs a decision. **Review** is for jobs you haven’t approved; **Applications** is for jobs already sent and what happens next. **More** opens the other workspaces, including Pipeline for applications still being filled, Setup for a new installation, and Settings. Search (Ctrl/⌘K) jumps directly to a job or command. For a broad search, pick a queue to see all its matches without retyping.

An open job starts on **Decision**. Use **Job details** for the fit assessment, tailored resume, original posting or activity history. On a sent application, the decision pane shows the employer’s next requested step.

To narrow a long queue, type a role, skill, or employer. Search reads the whole queue, including posting text; a result that matches inside a posting or assessment shows the relevant passage. For a requirement rather than a mention, open **Filters → Assessed qualities** and choose a criterion from your rubric. Only jobs assessed **yes** qualify. Combine that with location, fit, or recency, then bookmark the filtered URL to reuse it.

| | |
|---|---|
| [docs/setup.md](docs/setup.md) | prerequisites, installing the service (Linux; Windows natively or through WSL2), the profile, Gmail, who can reach the app; the Setup page checks each step |
| [docs/operations.md](docs/operations.md) | auto apply, parked applications and Questions, the daily digest, the observation journal, Workday recovery |
| [docs/pipeline.md](docs/pipeline.md) | sources and scanning, duplicates, freshness, resumes |
| [docs/browser.md](docs/browser.md) | the browsers, the pacing proxy, and the fingerprint audit |
| [docs/harnesses.md](docs/harnesses.md) | omp and Claude Code as worker harnesses: how a stage picks one, what each is given, what differs |
| [docs/database.md](docs/database.md) | schema and migrations, backups, status history, fill state, application steps, retention |

Settings live in [`config.yml`](config.yml), with what identifies you or this machine in an untracked `config.local.yml` laid over it; both are checked when the app starts. The Settings page changes any of them, writing to `config.local.yml`. The documentation names the keys and leaves the values to the file.

## Flow

`found → triaged → prepping → awaiting_approval (gate 1) → approved → filling → awaiting_submit (gate 2) → submitted → interview / offer / rejected_by_company / withdrawn`

Once an application is sent, each thing the employer asks for (a questionnaire, an assessment, a time to book, an interview) is a step on it (`src/steps.ts`). The mailbox agent adds steps from mail and moves them on; you mark them done or booked on the job's page, and the Applied list is grouped by whose move it is. A step you mark done stays in the agent's brief as waiting on the employer, so the reply that follows (the next round, or a rejection) is attached to it.

Side exits: `needs_input` (agent asked a question), `needs_manual` (agent could not get past a CAPTCHA or block), `failed`, `skipped`, `rejected`.

Triage first drops, without a model, postings abroad, titles that do not match `screen.titles` when it is set (a regular expression in `config.yml`), titles naming a term that is over or, when `screen.terms` is set, not one of those terms, senior-level titles (senior, staff, principal, lead, manager and above), and descriptions that ask for 5 or more years of experience outside a "preferred" section (`src/screen.ts`). It then uses the model named in `models.triage`, up to 100 postings per call. A smaller batch waits for later scans to fill it, until its oldest posting was found 2 hours ago (`triage.batch` and `triage.waitHours` in `config.yml`); a job you picked by hand never waits. The prompt names only the employers from `profile/employers.yml` that are in the batch.

Before the full assessment, prep skips without a model a job listed abroad, one whose description asks for 5 or more years, and one whose employer already has `autoApply.perEmployer` applications (while `approval` is `auto`). With `screen.readPostings` on (off by default: it ruled out about one job in ten), it then has the cheaper `models.screen` read the posting for the required statements in `rubric.yml` that it settles on its own (those not marked `screen: false`). A job is screened out only when it fails a requirement under every rubric that could decide it; anything else, or a screen that does not finish, goes on to the full assessment, which answers every statement again. None of this counts against `limits.prepPerDay`. Jobs waiting for prep are taken one at a time, the most recently opened first, unless `profile/priority.yml` gives each a keyword score (no model; `src/priority.ts` describes its parts): then the highest first.

An employer is judged once against the description of a target employer (`targets.describe`). While targets are held back, a job at an employer an earlier full assessment judged a target (or on the frontier list in `profile/employers.yml`) only gets the screen for the real rubric's plain requirements (when `screen.readPostings` is on), then is held without a full assessment. `rememberedEmployer` in `src/employers.ts` reads the earlier judgments made against the current description; one target judgment outranks the rest, and the lists in `profile/employers.yml` outrank them all. A job you pick out by hand is always assessed in full.

| Worker | Built-in tools (omp's names; [harnesses](docs/harnesses.md)) | Host tools |
|---|---|---|
| triage | none | `triage_result` |
| discover | read, write, web_search | `add_company`, `save_job` |
| screen | none | `screen_result` |
| prep | read, write, edit (no shell: the posting is untrusted; `finish_prep` compiles) | `submit_checklist`, `finish_prep` |
| fill | read, write, eval (browser) | `prefill` (Claude Code only), `get_account`, `gmail_*`, `ask_user`, `confirm_submit`, `need_manual`, `verify_status`, `report_result` |
| track | read, write | `gmail_*`, `add_step`, `update_step`, `record_outcome`, `note` |
| import | read, write, edit, bash (typst) | `finish_import` |
| interview | read, web_search | `save_brief` |

## Checks

`bun run check` runs the typecheck, the linter, the format check and the tests. `bun run format` rewrites the TypeScript the way Prettier wants it (`.prettierrc.json`). CI (`.github/workflows/check.yml`) runs the same command on every push. A pre-commit hook (`.githooks/pre-commit`) runs it before every commit; `bun install` enables the hook by pointing `core.hooksPath` at `.githooks`.

## Layout

- `src/scheduler.ts`: what runs when. A `Scheduler` holds the state that only exists while the process is up (running workers, which job has which browser) and takes the agent runner and the browser functions as constructor arguments, so it can be driven without either.
- One module per worker: `src/scan.ts` (sources, triage, discovery), `src/locate.ts`, `src/prep.ts`, `src/fill.ts`, `src/track.ts`, `src/interview-prep.ts`. `src/fill-session.ts` is a fill worker's hold on a job and a browser; `src/fill-tools.ts` is the host tools it is given. `src/worker-tools.ts` is what the workers share.
- `src/server.ts`: the HTTP API. `createHandler(scheduler)` answers requests; `main()` starts the server, the proxies and the scheduler, and only runs when the file is the entry point.
- `ui/`: the web UI, a React and Tailwind app that `src/ui.ts` bundles on request, with no build step.
- `docs/ui.md`: how `ui/` is laid out, the API it reads, and the design rules every page keeps.
- `src/worker.ts`: the harness layer every worker goes through; `src/omp.ts` (RPC client) and `src/claude.ts` (Claude Code, with its MCP host-tool server) are the two harnesses. `src/cdp-tab.ts`: a browser tab the app drives itself, for prefill under Claude Code. `prompts/`: one prompt per worker.
- `src/schema.ts`: database migrations and how a connection is opened. `src/db.ts`: jobs, status history, events and kv.
- `src/status.ts`: the job statuses, their groups, and what each move between them writes. Every status change goes through `to`. `src/fill-state.ts`: where an application stands between approval and a recorded outcome.
- `src/setup.ts`: what a new install still needs, for the Setup page. `src/models.ts`: the models omp and Claude Code list, and the model per stage. `src/resume-import.ts`: uploaded files into the stock resume. `profile.example/`: the templates a new `profile/` is seeded from.
- `src/config.ts`: reads `config.yml`; `src/config-check.ts` is what the file must look like; `src/settings.ts` changes a setting from the app. `src/template.ts`: fills a prompt's placeholders.
- `deploy/systemd/`: the service and timer units. `deploy/wsl/`: what running under WSL2 adds. `docs/`: everything this page links to.
- `data/`: SQLite DB, per-job resume copies, omp sessions, Chrome profile (git-ignored; holds site passwords and Gmail tokens).
