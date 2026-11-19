# Applications: next steps

A sent application leads with the current step and whose move it is. Step names, timing, links and notes occupy separate wrapping lines; completed or cancelled steps are grouped under Past steps. Add steps that came another way, mark them done with an optional note, book a time, and record an offer, decline or withdrawal through Outcome. Applications segments the sent jobs by whose move it is.

## Sub-features

- `step-add` "Add a step" opens a form (Kind, What, Due, Link, Notes); the first step moves a submitted application to In process.
- `step-done` "Done" (or "Done, with a note…" in the step's ⋯, then "Save as done") marks a step done: its section lead reads Waiting on <company>, while the completed step and note move under Past steps.
- `step-book` "Booked for…" on a Booking or Interview step saves a time: the step shows its booking and the section lead reads Upcoming.
- `step-edit` / `step-cancel` / `step-remove` / `step-todo` correct a step (Edit), drop it (Cancel step), delete it (Remove, asks to confirm), or put it back (Back to to-do; Reopen once closed).
- `applications-segments` the View menu groups applications by Offers, Your move, Upcoming, Waiting on them, Gone quiet, No reply yet, or Closed. Each application belongs to one group. After a step, one waiting on the employer for `quietDays` (14) or more is Gone quiet; one with no step stays in No reply yet.
- `outcome` the card's Outcome menu: "Mark offer", "Mark declined", "Withdraw" end the application and close its open steps; "Back in process" undoes it.

## How to get to it (user POV)

- "Applications" in the sidebar (`G` then `A`), then a sent application; or `#applications/<id>`.
- Today links directly to applications with follow-ups.

## Driving it with Playwright MCP and curl

Preconditions:

- Fresh seed, doctor passes, viewport 1440×900. Job 9 is the only sent application (`curl -s $B/api/jobs/9` → `status` `submitted`, `steps` `[]`).

1. Navigate to `#applications/9`; the job header status is Applied and `[data-decision="Next steps"]` shows the lead `No reply yet`, with `button "Outcome"` and `button "Add a step"`.
2. **Add a step.** Click Add a step; the form has `combobox "Kind"` and fields `textbox "What"`, `textbox "Due"`, `textbox "Link"`, and `textbox "Notes"`. Leave Kind as Assessment; enter `Codility assessment, 90 min`, a date two days ahead, an HTTPS link and optional note; click `Add step`. The lead is `Your move`; the Assessment step follows with its status, due date, link and notes in separate wrapping lines. `/api/jobs/9` has status `interview`, one `todo` step with `due_at`, and `next.whose: you`.
3. **Mark it done with a note.** On the step, click `button "More step actions"` → `menuitem "Done, with a note…"`. Fill `textbox "How it went, what you sent"` and click `button "Save as done"`. Confirm the lead changes to `Waiting on Verify Co I`, and the step shows Done, its completion date and the note. API step state is `done`, `done_note` is set, and `next.whose: them`.
4. **Book a time.** Add another step with Kind Booking and What `Book a call with the hiring manager`. On the new step click `button "Booked for…"`, fill the native `textbox "Booked for"` (`datetime-local`) with a future time, and click `button "Save time"`. The lead is `Upcoming`; the step shows its booked time and `button "Change time"`. API records the second step as `scheduled`, with `scheduled_at`, and `next.whose: upcoming`.
5. **Filter applications.** Navigate to `#applications`, open View, and choose the Upcoming radio item. The active view button reads Upcoming and the row shows the booked step. Reopen the menu and choose All to clear the group, even when the selected group is empty.
6. **Record and undo an outcome.** Return to `#applications/9`; click `button "Outcome"` → `menuitem "Mark declined"`. The job remains open, the lead says Declined, open steps are closed and shown under `Past steps`, and Add a step is gone. Verify API status `rejected_by_company`; then choose Outcome → `Back in process`. API history ends `interview, rejected_by_company, interview`, while both steps remain closed.
- **Evidence and safety.** Capture an ARIA snapshot or screenshot of Next steps before and after each change. Save `/api/jobs/9` after adding, completing, booking and changing the outcome, plus `/__verify` with `refusedOutbound: []`. The seed's sent status is fixture data; the stand-in does not contact an employer or send anything.

## Gotchas

- Steps are only added while an application is submitted, in process or an offer; the form is not shown once it ended.
- Reopening the application leaves its steps closed; reopen a step with its own `Reopen` (⋯).
- `Due` and `Booked for` are native date and datetime-local inputs. Use Playwright `fill` (or `browser_fill_form`) with a date and future local datetime rather than typing; verify the saved value in the step. `/api/jobs/9` stores `scheduled_at` in UTC (`Z`).
- At 1440 with a job open, Applications keeps the list in a column beside the job. Its `tablist "Segments"` remains a tablist; close the job (`button "Close"`) to use the full-width list.
- The mailbox agent that adds steps from mail needs a model and Gmail: not verifiable here (`tests/steps.test.ts` checks the brief it is given, `tests/digest.test.ts` the due-soon mail).
