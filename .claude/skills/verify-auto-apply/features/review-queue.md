# Review queue (gate 1)

Review lists assessed postings waiting for the user's first decision, newest first by default. On desktop the queue and open job sit side by side. The job starts on Decision; use the Job details selector for evidence. Its header shows the title, linked employer, location when available, and status or application date as separate wrapped rows. Decision shows the fit score; Fit explains the threshold and checklist. The decision bar remains available while you inspect it. Deciding advances the queue.

## Sub-features

- `review-list` search the full queue by keyword or open Filters to combine work arrangement, recency, fit and recorded assessment qualities. The nav badge counts the unfiltered queue.
- `review-approve` Approve moves the job to Pipeline (Applying) and opens the next one.
- `review-reject` Reject is directly in the decision bar; it moves the posting to Archive, Rejected. The toast offers Undo.
- `review-hold` Hold for later (in ⋯) moves it to Archive, Held; there "Assess now" brings it back to Review.
- `review-redo` Change resume takes a note in a dialog and sends the job back to be assessed (Pipeline, Assessing).
- `review-keys` `J`/`K` walk the queue, `A` approves, `X` rejects, `H` holds, `1`–`5` select a job detail view.
- `review-details` Decision, Fit, Resume, Posting and Activity in `combobox "Job details"`.

## How to get to it (user POV)

- "Review" in the sidebar (its badge is the number waiting), `G` then `R`, or "Open Review" on Today (`#overview`), under "Postings to review".
- On a phone: the Review tab in the bottom bar; the queue is the page and a job opens full screen over it.
- A job by link: `#review/<id>`, or from the ⌘K palette's Jobs group.

## Driving it with Playwright MCP and curl

Preconditions:

- Fresh seed, doctor passes, viewport 1440×900. Jobs 1-6 are in Review; job 6 is "Support Engineer (reject me)".

- **See the list.** Navigate to `$B/#review`. At desktop width a job opens automatically. In `region "Jobs to review"` check the Review heading, searchbox, Filters button and `table "Queue"` with six job links (`a[data-row]`). The fresh seed has only one opening-age bucket, so don't require age headings.
- **Filter and sort.** Open Filters and select the 80+ fit option. Check `filter=top` and only `a[data-row="1"]`. Press Escape and remove that active filter without reopening Filters. Under Filters → View choose Best fit and check `sort=score` and descending fit. Return to `#review` to reset.
- **Open a job.** Click `a[data-row="6"]`. At `#review/6`, `region "Open job"` contains `[data-job="6"]`, the Support Engineer heading, and `[data-decision="Apply to this job?"]` with Approve, Reject, and `button "More actions"`. Match the primary and Reject buttons by name prefix if their `A`/`X` hints are present.
- **Inspect evidence.** The job title, linked employer and location occupy separate lines. The Review decision labels its rationale with the Fit score. In `combobox "Job details"`, choose `option "Fit"` for the threshold and checklist. Choose `option "Resume"` for the ATS score (`91/100`) and verdict on separate lines. Expand `button "More ATS details"` for coverage and parse checks; check `img "First page of the tailored resume"` and `curl -s -o /dev/null -w '%{http_code}' "$B/api/jobs/6/resume.png"` → `200`. The decision bar stays visible; choose `option "Decision"` to return.
- **Reject and undo.** Click the decision bar's button whose name starts `Reject`; verify job 6 leaves the queue and `/api/jobs/6` reports `rejected`. Click `button "Undo"` in the `Rejected` toast; verify `awaiting_approval` and that job 6 is available in Review again.
- **Hold.** Reopen job 6 if needed; with focus outside a field, press `H` (or choose the menu item whose name starts `Hold for later` in More actions). Verify the toast, that the list advances, and API status `held` with note `held by you`. Open `#archive/held/6`, click the button whose name starts `Assess now`, and verify `awaiting_approval`.
- **Approve.** Open `#review/1`, click Approve, and check the toast, the next job opening and the Review count dropping to five. `/api/jobs/1` records `approved_by: user` and reaches `awaiting_submit` (see [fill-gates](./fill-gates.md)).
- **Change resume.** Open `#review/3`, then `button "More actions"` → `menuitem "Change resume"` → `dialog "Change the resume"`. Fill `textbox "What should change in the resume?"` with `Lead with the data work` and click `button "Redo with this note"`. Check `Redo requested`, API status `triaged` and note `redo requested`, then `#pipeline/3` (Assessing) for `Not assessed yet`.
- **Keyboard.** Return to `#review`; with focus on the page, press `J` then `K` and check the selected job changes. Press `2` and check the Job details selector shows Fit. Press `X` from Fit; verify the Rejected toast and that the queue advances.
- **Proof.** Capture an ARIA snapshot or screenshot before and after each decision. Save `/api/jobs/<id>` with `history` for every job touched and `/__verify` with `refusedOutbound: []`.

## Gotchas

- The Undo toast disappears after a few seconds. If it is gone, the user path back is Archive (`#archive/rejected/<id>`, `button "Reconsider"`); report which was used.
- "Change resume" disappears once a job's resume is frozen; the Review bar says "Locked for this application". Use a job that was never approved.
- After redo the job stays "Not assessed yet": re-assessment needs a model, and the seeded profile is incomplete, so prep is not even attempted. Do not claim the new resume was produced.
- Toasts stack (newest first) and outlive the action: read the first `[data-sonner-toast]`, or wait for the earlier ones to go.
- Keys are ignored while focus is in a field or a dialog is open. `browser_navigate` leaves focus on the page; after typing in the search box, press `Escape` or click a blank area first.
- At phone width (390), `#review` stays on the list until you pick a job; `A`/`X`/`H` have no job to act on before then. The job opens full screen with `button "Close"` (or use Back). On touch devices key hints are hidden.
- Search updates as you type after a short debounce. Wait for the new `q` in the URL and the matching rows, not a fixed delay. A posting or assessment excerpt explains matches outside the row metadata; a mention is not a positive assessment.
