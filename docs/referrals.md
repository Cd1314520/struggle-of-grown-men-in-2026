# Referral outreach

The Referrals page (`#referrals`) keeps track of the people the owner asks about their applications.

| Module | What |
|---|---|
| `src/referrals.ts` | The `referral_*` tables: contacts and their stages and days, the owner's connections, what the daily list suggested when, each file read |
| `src/referral-plan.ts` | `profile/referral.yml` parsed, each contact's next step, and the daily list. Pure |
| `src/referral-drafts.ts` | The words to send, put together from `referral.yml` only. No model writes them |
| `src/linkedin-export.ts` | Reading LinkedIn's data export (a zip, or `Connections.csv` alone). Pure |
| `src/referral-stats.ts` | The Stats tab's figures, from the contacts and the cold emails (`docs/outreach.md`). Pure |
| `src/outreach.ts` | The page's state, the owner's changes, an uploaded export, the mailbox check |
| `ui/pages/referrals/` | The page |
| `scripts/import-internscouter-outreach.ts` | Brings InternScouter's `data/outreach.json` in once (`--dry-run` to preview) |

## The profile

`profile/referral.yml` (copied from `profile.example/referral.yml`) holds who the owner is (`me`), what they are after (`interest`), and per kind of role (`areas`, matched on the job title) one hook for the invite note and one fact for the message. Drafts stay hidden until no `TODO-FILL` is left; the page says what is missing. `daily` sets how many employers and people the list names a day and where (`places`, regular expressions over a job's location), and `watchlist` adds employers worth a message without an opening.

## Stages

`drafted` → `requested` (invite sent; with a note, it uses one of the month's `notesPerMonth`) → `connected` → `messaged` → `followed_up` (once, `followUpDays` later) → `replied` → `referred`, or `declined`, `no_response`, `closed`. The owner moves a contact with the Stage select on its row. A LinkedIn export moves contacts on when it shows an accepted invite or a message (forward only), and every two hours, with Gmail connected, the scheduler searches the mailbox read-only for LinkedIn's notifications about open contacts and for mail with those whose address is known.

## The daily list

"Next steps due" first (contacts whose next step falls today or earlier), then "Who to contact today": connections from the last export who work at an employer the owner is applying to (one per employer a day), then employers worth a cold message (those the owner is interviewing with first, then by place, then by how recent and good the application is), each with search links and an Add contact button. An employer is not named again within `resuggestDays`, nor while a conversation there is open.

## Stats

The Stats tab counts LinkedIn invites and cold emails apart; drafts are in neither. A step counts as reached from its day, or from a later step that implies it. `requested` only means that no answer is recorded, so the page keeps the day the LinkedIn answers were last checked (`kv` `referrals.answersCheckedOn`): an uploaded export that lists connections moves it forward to the export's own day, and `POST /api/referrals/checked` sets it. An invite sent by that day is "no answer yet", a later one "not checked yet", and the acceptance rate is out of the invites sent by that day only (a dash when there are none). A person who was a connection already had no invite: they are left out until messaged, and then count as messaged, not as accepted. That is a contact with no invite day who was added as a connection, or who connected (by their own day, or by the last export's network) before the day they were added. A contact messaged at an email address, with no invite and no connection, counts as a cold email.

## Check the hiring team

Above the daily list, up to five applications sent in the last two weeks that scored 80 or more, Texas
first, at employers with no manager or recruiter among the contacts yet. Each links to its posting on
LinkedIn (or a LinkedIn job search for it) for the owner to open signed in and read "Meet the hiring team",
which LinkedIn shows only to signed-in members. Adding the person there as a manager or recruiter contact
tied to the job takes the application off the list, and the early-outreach scout, which writes to the
hiring managers of these applications (docs/outreach.md), starts with them.

## API

| Route | Does |
|---|---|
| `GET /api/referrals` | `ReferralsState`: the day, problems in `referral.yml`, due contacts, today's people and employers, every contact with its next step and drafts, invite notes left, the export's age, the mailbox |
| `GET /api/referrals/stats` | `ReferralStats`: both channels' counts, invites and emails per week, per employer, and one row per person written to |
| `POST /api/referrals/checked` | `{ on: "YYYY-MM-DD" }`: the day the LinkedIn answers were last checked |
| `GET /api/referrals/jobs?company=` | applications at an employer, to tie a contact to |
| `POST /api/referrals/contacts` | add a contact (`name`, `company`, `relation`, optional `title`, `profileUrl`, `email`, `jobId`, `area`, `notes`) |
| `POST /api/referrals/contacts/:id` | `{ op: "stage", stage, withNote?, on? }` (`on`: the day it happened, not before the invite; today when left out), `{ op: "edit", ... }` or `{ op: "remove" }` |
| `POST /api/referrals/import` | a LinkedIn export as a form with one `file` (and its `modified` time) |
| `POST /api/referrals/mail` | check the mailbox now |
