# Early outreach: a standing startup list from YC, and HN's hiring thread

Status: design, 2026-11-19. Builds on `2026-11-18-early-outreach-design.md`.

## Why

The scout's web searches find a few seed rounds a day and almost no hiring posts. A check on 2026-11-19
found no YC internship posted in the last 3 days (the newest was 8 days old; most were about 2 months
old) and about 2 HN "Who is hiring?" comments a month that mention both interns and hardware. Fresh
posts alone will not fill 20 emails a day. The owner chose a standing list instead: US hardware
startups that YC lists as hiring, written to a few a day, plus the HN thread.

## What changes

1. **A new lead kind, `startup`**: a small company that is hiring now, found in a list rather than in
   a dated post. Its `posted_at` is when the app found it, and its drafts stay for 7 days. Migration 14
   rebuilds `outreach_leads` to allow the new kind; nothing else in the tables changes.
2. **`src/outreach-sources.ts`** fetches without a model:
   - **YC list**: `https://yc-oss.github.io/api/companies/hiring.json` (a public daily copy of YC's
     directory), read at most once a day and kept in `data/work/yc-hiring.json`. Kept: hiring, active, a
     US region, a hardware, energy, robotics, space, manufacturing, semiconductor or defense tag or
     industry, and a team of 50 or fewer (or unknown). Dropped: companies with a lead already (any
     status) or emailed within `resuggestDays`. Order: Texas first, then the smallest team, then the
     newest batch.
   - **YC company page**: for each company picked, `https://www.ycombinator.com/companies/<slug>/jobs`,
     whose page data (no login) gives the founders' names and titles and the open roles. One request
     per company, two seconds apart.
   - **HN**: the latest "Ask HN: Who is hiring?" thread through the Algolia API; top-level comments
     from the last 3 days that mention intern or co-op and a hardware word. From each: the company (the
     text before the first `|`), any email addresses written in it, and the comment's link. Kind
     `listing`, `posted_at` the comment's time.
3. **The scout's prompt** gets these as "Leads found for you": up to `leadsPerRun` YC startups and the
   matching HN comments, each with what the source says (one-liner, site, team size, location,
   founders, open roles, addresses). The scout judges fit and drafts for these first, with
   `add_lead` (kind `startup` or `listing`, the given source URL); it searches the web for posts and
   seed rounds only while today still has room. An address written in an HN comment counts as
   `public`.
4. **Settings**: `outreach.sources: { yc: true, hn: true }`, `outreach.ycMaxTeam: 50`.
5. **Once a day, no LinkedIn (the owner, 2026-11-19)**: `outreach.minutes` defaults to 1440, so the
   scout runs once a day. It no longer looks for LinkedIn posts at all: LinkedIn is already searched
   for jobs and has been rate-limiting this machine. Fresh hiring posts come from X only.

## Not changing

- Nothing is sent; no login anywhere; no linkedin.com or x.com pages.
- Email finding stays as it is (public pages, Hunter when a key is set, else guesses marked low).
  Guessed founder addresses still wait under "Check this address first" until checked or a Hunter key
  is added.
- A failed fetch (network, a changed page) skips that source for the run and logs one line; the scout
  still runs on web search.

## Approaches considered

- **Fresh YC postings only** (posted in the last 3 days): almost no leads, per the check above.
- **HN only**: about 2 leads a month.
- **Standing startup list (chosen)**: about 190 companies to work through, a few a day, at the cost
  of being cold outreach rather than a reply to a fresh post.

## Left to the builder

- The exact hardware keyword list, shared with HN's filter.
- Test fixtures: small hand-written copies of the YC JSON, a YC page and an HN item.
