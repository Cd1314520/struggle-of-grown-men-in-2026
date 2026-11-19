# Fill gates

After approval, a fill worker stops when it needs the user to answer a question, approve the final submit (gate 2), or take over the browser. In Pipeline, each stop appears in the job's Decision view with one primary action; open the application at `#pipeline/<id>` and choose its Job details view if needed. Clearing a gate moves the job onward or into Applications; failures stay in Pipeline with Retry. Hand-offs and failures are also listed by cause under Activity → Blockers. A form that requires a cover letter or references is skipped without a user gate. Skipped jobs are not rows in the Held/Rejected Archive lists; inspect the job directly or verify its API status.

## Sub-features

- `fill-question` an approved job parks on "The agent needs an answer"; the saved answer is reused when the worker resumes.
- `fill-skip` a job whose form requires a cover letter (or references) is skipped, with the reason as its note; nothing waits on the user.
- `fill-confirm-submit` gate 2: "Submit this application?" with the exact summary; "Approve submission" (a click only, never `A`) lets the worker submit once.
- `fill-manual` "Browser hand-off": reserve the browser, hand control back, the worker resumes.
- `fill-failed` a worker failure shows "This application failed" with Retry (and Mark submitted in ⋯).
- `fill-frozen-resume` the resume is frozen at first fill and can no longer be changed.
- `fill-blockers` the hand-off and the failure each add a row to Activity, Blockers, with its cause.

## How to get to it (user POV)

- Approve a seed job in Review (see [review-queue](./review-queue.md)); open its application at `#pipeline/<id>`. Today (`#overview`) links gates to `#pipeline?group=needs_you`, questions to `#questions`, and failures to `#pipeline?group=failed`.
- Open questions from the Questions inbox (`#questions`) or the Pipeline Questions stage. The Questions inbox links each question back to its application.

## Driving it with Playwright MCP and curl

Preconditions:

- Fresh seed (`ctl.sh reset`), doctor passes, viewport 1440×900.
- **Approve the question job.** From a fresh seed, open `#review/2`, capture the Decision and click Approve. Check `/api/jobs/2` records approval, then open `#pipeline/2`.
- **See and answer the question.** Wait for "The agent needs an answer". In `[data-decision="The agent needs an answer"]`, verify the employer question and all verbatim form context are fully visible as separate wrapping blocks; check `radiogroup "Options"` when choices are present, `textbox "Your answer For this application only. …"`, the `link "Answer in Questions"` (or its group-wide label), and `button "Save and queue Ctrl ↵"`. The question is "What is your desired annual base salary in USD?" with its compensation context. `/api/jobs/2` has status `needs_input`, `gate.kind: question`. Enter `95000` and click Save and queue. Verify the response is saved and the job leaves Waiting on answers; this stand-in asks only one question.
- **Approve the exact submit summary.** Reopen `#pipeline/2` and wait for `/api/jobs/2` status `awaiting_submit` and "Submit this application?". Capture the complete summary in its separate, wrapping fields, identifying the stand-in application, example identity, and `resume.pdf`. `button "Approve submission"` is click-only: pressing `A` must not approve it. Click the button only after capturing the summary. The stand-in reports `submitted`; confirm `submitted_at`, `resumeFrozen: true`, and `history` in `/api/jobs/2`, then open `#applications/2`. In the Job details selector choose Activity and confirm the submission and gate-response events. The frozen resume may also be inspected under `state/data/jobs/2/applied/<sha12>/`.
- **Cover-letter requirement.** Open `#review/3`, capture the Decision and click Approve. The stand-in records status `skipped` with note `requires a cover letter: Cover letter (required, plain text, at most 300 words)` and no gate. Confirm `/api/jobs/3` and view the skipped job directly at `#job/3`; it is not a Pipeline gate or an Archive Held/Rejected row.
- **Browser hand-off.** Approve job 4 from Review, open `#pipeline/4` and wait for `[data-decision="Browser hand-off"]`. Record the actual reason; an unsupported stand-in cause is reported as unknown, not as a verified CAPTCHA. Reserve the browser, then hand control back. Verify the job's next state via `/api/jobs/4`; a submit confirmation is a separate approval.
- **Failure and retry.** Approve job 5, then open `#pipeline/5` and wait for "This application failed", note `stand-in worker: scripted failure`, and `button "Retry A"`. Capture before retry; `/api/jobs/5` reports `failed`. Click Retry; job 5 returns to Review and is `awaiting_approval` with `resumeFrozen: true`. On `#review/5`, confirm the decision says "Locked for this application" and More actions has no "Change resume".
- **Blockers.** Before resolving the stops, open `#activity/blockers` and save `/api/blockers`. Open **Filter blockers** and choose **Site down** to isolate Verify Co E. Choose **Any cause** or switch to **All** to inspect other or resolved stops. Verify Co D is a hand-off; report its actual cause.
- **Proof.** Capture an ARIA snapshot or screenshot of each gate and submit summary before acting, then capture the result. Save `/api/jobs/<id>` for every job and `/__verify` with `refusedOutbound: []`.

## Gotchas

- "Submitted" is the stand-in worker's report. This proves the app's gate and status handling, not that a form can be filled.
- Clearing a gate takes the job out of its stage, so Pipeline opens the next job in that stage or closes the panel. Re-open the job by route before waiting on its next gate.
- Every gate but Held, running jobs and ambiguous submissions has `Hold for later` (and `Reject`) in its ⋯ menu; snapshots list the menu items only while it is open. Once a hand-off's browser is reserved, ⋯ holds `Release browser`, `Check status and recover`, `I submitted it`, `Hold for later`, `Reject`. The ambiguous gate leads with `Check status and recover`, with `Verified submitted` / `Verified not submitted` under "I checked it myself". Those paths (recovery, ambiguous submission) are not scripted here.
- The worker restarts its script from the top on every resume; the question is asked again and answered from storage. Seeing `ask_user` twice in `server.log` is correct.
- Gate 2 approval is bound to the exact summary text. A proof of `Change something` (`textbox "Changes for this application"`, `button "Save changes and queue"`) ends at a second gate 2, not at submitted.
- Gate screenshots do not exist here: the stand-in browser returns none, so `/api/jobs/<id>/gate.png` is 404 and the evidence disclosure is `Saved checkpoint` only. Expanded checkpoint details are explicitly saved evidence, not a live browser.
- The manual script hands off once per server process. After `ctl.sh reset` it hands off again; after hand-back it does not.
- One fill runs at a time (one slot). Approving several jobs at once is fine, but they park one after another; wait on each separately. If a second approved job sits in Applying ("Queued to apply") while the slot is idle, check that `serve.ts` still sets `config.limits.applySpreadHours = 0`.
- A real worker can ask several questions on one page and park once, on the first unanswered one (`ask_user` with `more: true`); answering it parks the next instead of resuming. The stand-in asks one question, so this map never drives that; `bun test` covers it.
- Job 5 after Retry goes to Review, not straight to the fill queue, because its resume PDF exists. That is the app's rule for retry, not a stand-in artifact.
- If a gate shows `Worker ended without a verified outcome (cause must be one of …)` or `ENOENT … resume.pdf`, the stand-in no longer matches the host tools or the resume file is missing (a snapshot): read `server.log` for `threw:` and see SKILL.md's Launch.
