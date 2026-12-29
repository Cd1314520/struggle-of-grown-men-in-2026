# The web UI

A React app in `ui/`, bundled by Bun on request (`src/ui.ts`; no build step) with Tailwind CSS v4. The daily workflow leads with three destinations: **Today** (`#overview`) for the next action and KPIs, **Review** for approval decisions, and **Applications** for follow-up after sending. **More** expands inline in the desktop sidebar (and opens a sheet on phone) for the other workspaces, carrying a collapsed badge when hidden queues need attention. Keep direct links and the command palette: a user following a question or a failed application shouldn't have to navigate through More first.

Bun uses the UI directory as its build root so Tailwind discovers classes there rather than scanning the server’s working directory.

## Layout of the code

| Path | What |
|---|---|
| `ui/app.tsx` | Entry: providers, the shell, the router outlet |
| `ui/styles.css` | Design tokens (`@theme`) and the few global styles. Tailwind's default palette, type scale, radii and shadows are switched off: only the tokens named here exist |
| `ui/components/ui/` | Design-system primitives. `Workspace`, `WorkspaceBar`, `WorkspaceSection`, `WorkspaceBody` and `ListBody` compose pages. `ListRow`, `ListGroup`, `ListNotice` and `ListFooter` compose queues. |
| `ui/components/shell/` | Sidebar, phone tab bar, ⌘K palette, Add a posting, shortcuts |
| `ui/components/list/` | Shared list/detail behavior: `useOpenRecord` selects and advances across pages; `ListDetail` presents the split or full-screen record; `useRecordHistory` supports Back. `ListViewMenu` exposes filters and optional sort/group controls; `ActiveFilters` shows how to broaden a narrowed list. |
| `ui/lib/` | `api.ts` (fetchers and React Query hooks), `router.ts` (hash routes), `list-params.ts` (a list's URL state), `hotkeys.ts`, `media.ts` (`useMedia` and the breakpoints that switch components), `scroller.ts` (what scrolls the page: the panel from lg, the window below), `format.ts`, `labels.ts` (how every status, gate, cause and step kind reads), `live.ts` (SSE refetch) |
| `ui/pages/<page>/` | One folder per page. `index.tsx` exports `<Name>Page` |

Data: every query refetches when `/api/stream` says something changed, so pages never poll. After a write, call `refreshAll()`.

Routes are hash based: `#review/123?sort=score&filter=remote`. A list keeps group, sort, filters, search and page in the params (`useListParams`).

Search is literal, not an eligibility judgment. All query terms must occur somewhere across the job’s searchable fields. A bounded, source-labelled passage explains a hit in posting or assessment text when the compact metadata alone does not explain it. For “does this job meet my requirement?”, use **Assessed qualities**: only a recorded **yes** on the job’s scoring rubric counts. Unknown, no, absent, and answers on the alternate rubric do not qualify.

`filter` is repeatable. Workplace choices (`remote`, `hybrid`) are alternatives; other filters intersect, including `quality:<recorded criterion label>`. Evaluate search and facets before grouping, sorting and paging. Option counts reflect the current search and other active filters; workplace counts describe each individual mode in that context. The `total` is the matching result count, not the number of rows on screen.

## API the UI reads

| Route | Returns |
|---|---|
| `GET /api/summary` | `Summary`: counts, `attention` (what waits on the owner, by kind), settings and system state. Small; the nav badges read it |
| `GET /api/jobs?view=&group=&q=&filter=&sort=&offset=&limit=&focus=` | `ListResult`: one page of a view (`review`, `pipeline`, `applications`, `held`, `rejected`), each row with its `group`, open `gate` kind, `is_new` (with the list's `newDays`), `appliedThere`, `companyCount` (the employer's jobs in the view) and, when held or rejected, its `reason`; group and filter counts; true totals (`src/listing.ts`). `focus=<id>`: the page holding that job instead of `offset`, with `focusIndex` (its place in `total`, null when the search, filters or group leave it out) and `focusGroup` (its group in the view, to switch tabs to) |
| `GET /api/jobs/:id` | `JobDetail` |
| `GET /api/jobs/:id/ats` | `AtsReport`: the job's resume scored against its posting and detected platform (`src/ats-job.ts`, `src/ats-score.ts`); 404 when there is no resume. The Resume view shows the score, verdict and required keyword gaps. Its report retains keyword coverage, parsing findings and the scoring method. |
| `GET /api/questions` | open question groups |
| `GET /api/activity?feed=highlights\|all&kind=&before=` | one page of the event log |
| `GET /api/blockers` | every stop, newest first |
| `GET /api/stats` | aggregates for Today’s history and trends (`src/stats.ts`) |
| `GET /api/setup?refresh` | `SetupResult`: each setup step and its checks (`src/setup.ts`); `refresh` reads the model lists (omp and Claude Code) again |
| `GET /api/settings`, `PUT /api/settings` | every setting as `config.yml` with `config.local.yml` laid over it has it, what the latter sets, the settings read only at start (`restart`) and those saved but waiting for one (`pending`); a PUT (`{ path: [...keys], value }`, or `{ path, reset: true }` to hand it back to `config.yml`) is checked as the app would read it at start, written to `config.local.yml` and, unless read only at start, to the running config (`src/settings.ts`). A `publicUrl` that would stop answering the name the request came in under is refused unless the request comes from localhost |
| `GET /api/models?refresh`, `PUT /api/models/:stage` | the model catalog (omp's and Claude Code's, with `errors` per harness) and each stage's model; a PUT (`{ model }`, null for omp's default) writes `config.local.yml` (`src/models.ts`) |
| `GET /api/resume` | `ResumeState`: the stock resume (pages, compile error), the import under way and its latest steps, the notes. Pages: `/api/resume/{stock,draft}.png?page=N` and `.pdf` |
| `POST /api/resume/import` (form: `files`, `note`), `/import/{revise,accept,discard,cancel}`, `/api/resume/example` | the resume import (`src/resume-import.ts`) |
| `GET /api/referrals`, `GET /api/referrals/stats`, `POST /api/referrals/{contacts,contacts/:id,checked,import,mail}` | referral outreach: the Referrals page (`docs/referrals.md`) |

## Design rules

**Typography in records and detail panes.** Use the semantic classes in `ui/styles.css`. A title identifies the record; section headings name a decision, form, or group of evidence. Body and supporting text share one reading size: use weight, colour, and spacing rather than progressively smaller labels.

| Role | Class | Desktop | Phone |
|---|---|---:|---:|
| Record or dialog title | `pane-title` | 20px | 20px |
| Section heading | `pane-heading` | 16px semibold | 16px semibold |
| Body, field value, row title | `pane-body` | 14px | 16px |
| Description or secondary fact | `pane-caption` | 14px muted | 16px muted |

Navigation, shortcut keys and controls have their own compact scale. Don't use control or badge sizing for substantive content. Keep the hierarchy semantic (`h1`, `h2`, `h3`); a muted description isn't a subheading.

**Frames.** From `lg`, `main#main` is an inset, independently scrolling panel on the grey canvas. `--app-h` is its available height. Below `lg`, the page fills the screen under the top bar and the window scrolls. Use `pageScroller()` or `scrollPageTop()` in `lib/scroller.ts` to target the correct scroller. Use hairlines between sections; reserve a distinct surface for the next decision, a gate or an overlay.

- **`Workspace`** sets the frame (`page` or `column` beside a record), header, optional notice/footer, list gutter and sticky grouping offset. Set `bodyRole="table"` and `bodyLabel` on a job list.
- **`WorkspaceBar`** holds the name, count, search, sort/filter controls and actions for this workspace, with an optional full-width `tabsRow` for multi-stage queues (`Applications`, `Pipeline`, `Referrals`). Keep primary stage tabs visible; put filters in `ListViewMenu` and sort in `ListSortMenu`.
- **`WorkspaceSection`** (a titled part of a page that is not a list, a rule under it; `flush` when it is a list), **`WorkspaceBody`** (a page with an `aside`: a `nav`, a `rail` or a `pane`, a full-height column with a rule between from lg) and **`ListBody`** (rows with no frame, for a list inside a section, bleeding to its edges).

**Page widths.** None: the panel is the window, less the sidebar. Rows, rules, hovers and the bar run edge to edge. What caps is reading content: prose, forms and settings rows' text stop at `max-w-[56rem]` on the left, and a row's snippet at 72ch; the rules under them do not.

**Colour.** Linear's palette: cool neutral greys and its indigo accent (`#5e6ad2`). Semantic tokens only: surfaces `bg-canvas` (around the panel: the sidebar, the paper viewer) `bg-surface` (the panel, dialogs, menus, tooltips) `bg-subtle` (hover, group bands, wells) `bg-muted` (the selected nav item, row and view pill); text `text-fg` `text-fg-muted` `text-fg-subtle`; lines `border-border` `border-border-strong`; brand `accent`, `accent-soft`, `accent-text`; status `success|warning|danger|info` each with `-soft` and `-text`. Every token has a dark value, so nothing needs `dark:`. Colour carries meaning, never decoration: accent for the one primary action and selection, warning for "waiting on you", danger for failures and destructive actions.

**Hierarchy, not decoration.**
- One primary button per view. Secondary actions are `secondary` or `ghost`; rare or destructive ones go in a `⋯` menu.
- Status is a `StatusLabel` (dot + word), not a pill; the design system has no status badge. `NewBadge` marks a fresh posting with the word New (`is_new`), beside the row title through `ListRow`'s `badge` or in the job header. `Count` is a nav or tab counter: a bare number, as Linear's sidebar counts (accent or warning tinted), and a filled pill only with `badge`, over an icon in the phone's tab bar. Never a row of chips for checklist items or tags.
- **Applications' quiet reminder** is passive. An application that has waited on the employer for `quietDays` after a step is classified as Gone quiet, not Waiting on them. A sent application without a step stays in No reply yet. Show the distinction when tracking follow-ups; neither case triggers a message or an agent.
- `StatusLabel` is only for a record's state: a row's stage or status, the job's header. Not for setup steps, a step's "To do", or a verdict. At most one per block.
- Each independent fact gets its own line at every width. A label belongs with its value, and a count may accompany its own label. No bullet- or dash-separated strips of facts. Avoid repeating the same information in a heading, subtitle and badge.
- `WorkspaceSection` for a titled part of a page, `Section` inside the open job, `Subhead` for a group heading outside a list.
- A `ListNotice` sits under the bar and wraps. `Callout` is for an important notice inside a pane. Keep the warning or consequence visible; hide only supporting evidence.
- A disabled primary button goes grey (`bg-muted`, `text-fg-subtle`), not a faded accent.
- Explanations of policy go: at most a line, or a tooltip on the label they explain. The screen leads with what is asked and what to do.
- Dialogs are `DialogContent` (or `ConfirmDialog`, built on it): the buttons sit in the footer band, Cancel as `secondary`, then the one primary or danger action.

**Lists.** One system, in `components/ui/list.tsx`, inside a `Workspace` (or a `ListBody`):

- **No columns, ever.** No column header row, no grid of cells, no `role=columnheader`, at any width (the one exception is the People table on the Referrals Stats tab, a report rather than a list). Every row has the same parts on a 1920px desktop, beside an open record and on a phone; only how they wrap changes.
- **`ListRow`** puts the title first. The employer or essential context comes next. If the user needs a reason, show it as a separate line. Keep only facts that help choose a row; move other evidence into the record. Titles and retained facts wrap at every width, including long, unbroken identifiers.
- Optional icons and action buttons may sit beside the text; do not use the action slot as another column of facts. Rows grow with their contents, with a separating hairline and a minimum 48px hit area.
- **`ListGroup`** is the sticky group heading (day, employer, or application stage). Its count belongs with its label. A supplemental hint, if necessary, appears below.
- **`ListFooter`** is the slim line under the rows (`Pagination variant="footer"`, "Load older", "That's everything"), sticky to the bottom from lg, hidden on a single page.
- Use server paging (`useJobList` + `Pagination`, 50 a page) and a `SearchInput` bound to `/`. `SkeletonRows` distinguishes loading from an empty list. `NoMatch` names the search or filters that narrowed a list away and clears those constraints. Keep an active filter visible even if it has no results; without an active filter, don't make the user scan rows of empty categories.

**Selection.** One control for one choice. Keep the current document, section or stage visible; put alternatives in a labeled picker or menu. Opening a deep link selects the requested view without a preliminary click. Use individual links for work the user actually needs to do; a high fit score, a failure or a pending submission should lead directly to its evidence or decision.

**A list beside the open item** uses a `Workspace frame="column"` and a detail pane. On desktop, Review keeps a decision visible and selecting a different job replaces it; Pipeline, Applications and Archive start as full-width lists and split when a job is open. On phone, a selected record covers its list and Back returns to the rows. J/K and the position bar move through results. Numeric shortcuts select supporting job information without changing the review or submission rules.

**Reasons and authored text.** Use the server’s reason and gate state, not a guess from a note. Show the actionable reason where the user makes the decision. Use a disclosure for additional history or diagnostics. Keep employer questions, verification evidence and submission particulars complete; never make a tooltip or ellipsis the only way to inspect them. Render URLs safely with `Linkified`; use `fullUrl` when the actual address is part of the evidence.

**Spacing.** Use the `--list-x` gutter (16px; 24px from `sm` on a page). Keep related facts close and independent sections distinct. Let content determine row height; don't pad short states into cards or squeeze longer ones to a fixed height.

**Motion.** Short and functional: `animate-in`, `animate-pop` for overlays, `animate-slide-left` for panels. Nothing loops except spinners and the running-state dot.

**Keyboard.** `useHotkeys` for page keys: `j`/`k` move, `/` search, `a` primary action, `x` reject, `Esc` close. `?` lists them (`components/shell/shortcuts.tsx`). Beside an open record, only its row in the list is a tab stop (`tabIndex={-1}` on the rest), so Tab goes from the list to the record's buttons and J/K walk the list.

**Phone.** A selected record covers its list. Keep Back, the next action, and warnings accessible; put evidence below the action or behind a named disclosure. On narrow screens, stack property labels over values, wrap long titles and actions, and allow dropdown contents to scroll without extending beyond the viewport. Avoid repeating the page name below the shell header.

**Accessibility.** Buttons are `<button>`, navigation is `<a href>`. Icon-only buttons have `aria-label`. Radix primitives handle focus in menus and dialogs; a dialog opened from state puts focus back where it was on close (`useReturnFocus`), so give its first field focus with `onOpenAutoFocus`, not `autoFocus`. A destructive confirmation focuses Cancel. Contrast comes from the tokens; do not lighten text further.
