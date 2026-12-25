# Early outreach

Design: `docs/superpowers/specs/2026-11-18-early-outreach-design.md`.

A job posting draws hundreds of applicants. The Early outreach page (`#outreach`) helps the owner write to
the person who hires before the crowd gets there, by email, with drafts the app prepares. The app sends nothing
unless `outreach.autoSend` is on (by default the owner copies each draft into his own mail, sends it, and
marks it sent; see "Sending automatically" below).

## Sending automatically

With `outreach.autoSend: true` and Gmail connected, the app sends the drafts itself from the connected
mailbox (`src/outreach-send.ts`): one email every 15 minutes, on weekdays from 8 AM to 6 PM in the digest's
time zone, within the day's `perDay`. A first email goes to an address found on a public page or by
Hunter.io, or one the owner checked on the page, and to at most `outreach.guessedPerDay` guessed addresses a
day (default 0: a guess waits for the owner). The follow-up goes out as a reply in the same thread, and only
to someone whose first email the app sent and who has not answered: the mailbox is searched for their reply
right before it goes, and while that search fails no follow-up does. A send whose outcome is unknown counts as sent, so nobody gets an
email twice; an address Gmail refuses is left on the page and not tried again.

Bounces are what get a sender's mail marked as spam, so before each send the app searches the mailbox for
bounces (from mailer-daemon or postmaster) of the emails it sent in the last week. A bounced address is
closed (a notice that an email is only delayed does not count), and once 2 guessed addresses bounce within 30 days no more guesses go out; found and checked ones
still do. To need fewer guesses, the scout uses an address the company's own site shows (careers@, jobs@
or hiring@ first, then founders@, hello@, team@ or info@) whenever no page shows a person's own address,
greeting "Hi <Company> team,", and guesses only when the site shows none. The emails stay plain text with no links, attachments or tracking, one every 15 minutes at most.

## Hiring managers of applications

With `outreach.sources.applied` (on by default), each scout run is also handed up to two applications sent
in the last two weeks that scored `outreach.appliedMinScore` (default 80) or more, at companies that are not
leads yet, Texas first, then by score. The scout looks for the manager of the team the posting describes,
through web search only, and writes a short, casual email: he applied for the role, one line of fitting
background, and a question about what the team is working on and how he could help. Only an address shown
on a public page or found by Hunter.io is used: `add_person` refuses a guess for these leads, so without
`outreach.hunterKey` most established companies get no email. Such a lead stays fresh for 14 days.

## Where leads come from

A scout agent runs every `outreach.minutes` (default 1440: once a day) while fewer drafts wait than today
still has room for. Before it starts, the app reads two lists without a model (`src/outreach-sources.ts`):

- **YC's startups that are hiring** (a public daily copy of YC's directory, read once a day): small
  (`outreach.ycMaxTeam`, default 50) US hardware, energy, robotics, space, manufacturing, semiconductor
  and defense companies that are not leads yet, Texas first, then the smallest, then the newest batch.
  For the few it hands over each run it reads the company's YC jobs page for the founders and open roles.
- **HN's "Who is hiring?" thread**: posts from the last 3 days that name interns or co-ops and hardware
  work, with any addresses they give.

`outreach.sources` turns either off. The scout judges and writes to these first, then searches the web
while the day still has room. It does not look at LinkedIn at all (LinkedIn is already searched for
jobs). The kinds of lead:

| Kind | What | Fresh for |
|---|---|---|
| `startup` | a small company YC lists as hiring (its time is when it was found) | 7 days |
| `listing` | a post in HN's "Who is hiring?" | 3 days |
| `post` | a "we're hiring" post on X, under 100 likes | 1 day |
| `seed` | a startup that announced a seed or pre-seed round | 7 days |

It scores each company's fit against `profile/targets.md` and keeps those at `outreach.minScore` or above.
A company emailed within `outreach.resuggestDays` is not a lead again. For each lead it picks up to three
people (founders first), finds their work address on public pages, or else asks `find_email`, which uses
Hunter.io when `outreach.hunterKey` is set (at most `hunterPerDay` lookups a day) and otherwise returns the
common patterns marked low confidence. Each email is five lines or fewer, written for that company from
`profile/answers.md` only, under the humanizer rules (`prompts/humanizer.md`).

## The page

- **Today's emails**: up to `outreach.perDay` (default 20) drafts, best fit first, then newest. Copy the
  address and the email, send it, then **Mark sent**.
- **Follow-ups due**: people emailed `followUpDays` (default 5) days ago with no reply. Once a day a short
  run drafts one follow-up (three lines or fewer) for each; send it as a reply, then **Mark follow-up sent**.
- **Check this address first**: drafts whose address is only a guess. Check it, then **Address checked**
  puts it on the list.
- **Waiting**, **Replied**, **Done**: everyone else, by stage.

An unsent draft goes away once its lead is no longer fresh, except one you copied: it may have gone out by
hand, so it stays until you mark it sent or closed. **Drop** removes a company's drafts.

## Replies

With Gmail connected, the app searches the mailbox, read only, every two hours for mail from each person
written to, and for what anyone else wrote in the thread the app sent the email in, and marks them Replied. It sees only that mailbox: replies to another address (a school
account, say) are marked by hand, unless the owner forwards them there with his own mail rule.

## Settings

In `config.yml`, overridable in `config.local.yml`:

```yaml
outreach:
  minutes: 1440 # once a day; 0 turns early outreach off
  perDay: 20
  leadsPerRun: 8
  minScore: 60
  followUpDays: 5
  resuggestDays: 30
  hunterPerDay: 3
  sendFrom: null # config.local.yml: the address you send from
  hunterKey: null # config.local.yml only
  sources: { yc: true, hn: true }
  ycMaxTeam: 50
```

`models.outreach` picks the model (default: the discover model, with discover's fallbacks).

## Code

| File | Holds |
|---|---|
| `src/leads.ts` | the `outreach_leads` and `outreach_people` tables |
| `src/outreach-plan.ts` | freshness, the daily list, follow-up dates, address guesses. Pure |
| `src/outreach-sources.ts` | the YC list and HN thread, read without a model |
| `src/outreach-scout.ts` | the scout and follow-up runs, their host tools, when they run |
| `src/outreach-leads-api.ts` | the page's state, the owner's changes, the reply check |
| `prompts/outreach.md`, `prompts/outreach-followup.md` | the two runs' tasks |
| `ui/pages/outreach/` | the page |

| Route | Does |
|---|---|
| `GET /api/outreach` | `OutreachState`: the day, sent today, and each section's people with their leads |
| `POST /api/outreach/people/:id` | `{ stage }` moves a person; `{ promote: true }` marks a guessed address checked |
| `POST /api/outreach/leads/:id/drop` | drops a lead and its drafts |
| `POST /api/outreach/run` | starts the scout now |
| `POST /api/outreach/mail` | checks the mailbox for replies now |
