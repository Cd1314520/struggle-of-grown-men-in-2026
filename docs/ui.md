# The web UI

A React app in `ui/`, bundled by Bun on request (`src/ui.ts`; no build step) with Tailwind CSS v4. The daily workflow has three destinations: **Today** (`#overview`) for the next action, **Review** for approval decisions, and **Applications** for follow-up after sending. **More** holds the other workspaces on both desktop and phone. Keep direct links and the command palette: a user following a question or a failed application shouldn't have to navigate through More first.

## Layout of the code

| Path | What |
|---|---|
| `ui/app.tsx` | Entry: providers, the shell, the router outlet |
| `ui/styles.css` | Design tokens (`@theme`) and the few global styles. Tailwind's default palette, type scale, radii and shadows are switched off: only the tokens named here exist |
| `ui/components/ui/` | Design-system primitives. `Workspace`, `WorkspaceBar`, `WorkspaceSection`, `WorkspaceBody` and `ListBody` compose pages. `ListRow`, `ListGroup`, `ListNotice` and `ListFooter` compose queues. |
| `ui/components/shell/` | Sidebar, phone tab bar, ⌘K palette, Add a posting, shortcuts |
| `ui/components/list/` | Shared list/detail behavior: `useOpenRecord` selects and advances across pages; `ListDetail` presents the split or full-screen record; `useRecordHistory` supports Back; `ListViewMenu` groups view options, sort and filters. |
| `ui/lib/` | `api.ts` (fetchers and React Query hooks), `router.ts` (hash routes), `list-params.ts` (a list's URL state), `hotkeys.ts`, `media.ts` (`useMedia` and the breakpoints that switch components), `scroller.ts` (what scrolls the page: the panel from lg, the window below), `format.ts`, `labels.ts` (how every status, gate, cause and step kind reads), `live.ts` (SSE refetch) |
| `ui/pages/<page>/` | One folder per page. `index.tsx` exports `<Name>Page` |

Data: every query refetches when `/api/stream` says something changed, so pages never poll. After a write, call `refreshAll()`.

Routes are hash based: `#review/123?sort=score&filter=remote`. A list keeps group, sort, filters, search and page in the params (`useListParams`).

## API the UI reads

| Route | Returns |
|---|---|
| `GET /api/summary` | `Summary`: counts, `attention` (what waits on the owner, by kind), settings and system state. Small; the nav badges read it |
| `GET /api/jobs?view=&group=&q=&filter=&sort=&offset=&limit=&focus=` | `ListResult`: one page of a view (`review`, `pipeline`, `applications`, `held`, `rejected`), each row with its `group`, open `gate` kind, `appliedThere`, `companyCount` (the employer's jobs in the view) and, when held or rejected, its `reason`; group and filter counts; true totals (`src/listing.ts`). `focus=<id>`: the page holding that job instead of `offset`, with `focusIndex` (its place in `total`, null when the search, filters or group leave it out) and `focusGroup` (its group in the view, to switch tabs to) |
| `GET /api/jobs/:id` | `JobDetail` |
| `GET /api/jobs/:id/ats` | `AtsReport`: the job's resume scored against its posting and detected platform (`src/ats-job.ts`, `src/ats-score.ts`); 404 when there is no resume. The job's Resume tab shows it as the ATS score panel when there is a PDF (above What changed, below it once the resume is locked): score and verdict with a one-line reason, missing keywords by kind (required, preferred, mentioned) with the found ones folded, a row only for each failing parse check with the passing ones folded, and the platform with its notes in a tooltip. |
| `GET /api/questions` | open question groups |
| `GET /api/activity?feed=highlights\|all&kind=&before=` | one page of the event log |
| `GET /api/blockers` | every stop, newest first |
| `GET /api/stats` | aggregates for the Overview (`src/stats.ts`) |
| `GET /api/setup?refresh` | `SetupResult`: each setup step and its checks (`src/setup.ts`); `refresh` reads the model lists (omp and Claude Code) again |
| `GET /api/settings`, `PUT /api/settings` | every setting as `config.yml` with `config.local.yml` laid over it has it, what the latter sets, the settings read only at start (`restart`) and those saved but waiting for one (`pending`); a PUT (`{ path: [...keys], value }`, or `{ path, reset: true }` to hand it back to `config.yml`) is checked as the app would read it at start, written to `config.local.yml` and, unless read only at start, to the running config (`src/settings.ts`). A `publicUrl` that would stop answering the name the request came in under is refused unless the request comes from localhost |
| `GET /api/models?refresh`, `PUT /api/models/:stage` | the model catalog (omp's and Claude Code's, with `errors` per harness) and each stage's model; a PUT (`{ model }`, null for omp's default) writes `config.local.yml` (`src/models.ts`) |
| `GET /api/resume` | `ResumeState`: the stock resume (pages, compile error), the import under way and its latest steps, the notes. Pages: `/api/resume/{stock,draft}.png?page=N` and `.pdf` |
| `POST /api/resume/import` (form: `files`, `note`), `/import/{revise,accept,discard,cancel}`, `/api/resume/example` | the resume import (`src/resume-import.ts`) |
| `GET /api/referrals`, `POST /api/referrals/{contacts,contacts/:id,import,mail}` | referral outreach: the Referrals page (`docs/referrals.md`) |

## Design rules

**Type.** One scale, defined in `styles.css`, with a second set of values on touch (a coarse pointer, or narrower than 40rem: the `touch` variant's condition), where `styles.css` redefines the tokens so no page needs `touch:text-*`:

| Token | Desktop | Touch | For |
|---|---|---|---|
| `text-2xs` | 11 | 12 | counters, kbd, the tab bar's labels |
| `text-xs` | 12 | 13 | captions, hints, the log's facts |
| `text-sm` | 13 | 15 | UI text (the default): a row's second line, snippet and fact, meta, buttons |
| `text-base` | 14 | 16 | row titles, the bar's title, section titles, reading text, prose, inputs |
| `text-lg` | 16 | 17 | titles inside the open job |
| `text-xl` | 20 | 20 | the open job's numbers |
| `text-2xl` | 24 | 22 | the open job's title |
| `text-3xl` | 32 | 28 | headline numbers |

Nothing on a phone is under 12px. A row's title is `text-base font-medium` (`text-sm` on a one-line row, as Linear's 13px rows), its meta, gist, snippet and fact `text-sm text-fg-muted`; a group band's label is `text-sm font-medium`. `text-fg-subtle` is for placeholders, icons, a count beside a label and the "of" in "1 of 9": never for text a person needs to read. Weights: 400, 500 (labels, nav, buttons, row titles), 600 (headings, numbers). Never `text-[13px]`, never bold body text for emphasis.

**Headings.** A page's h1 is the bar's title, `text-sm font-medium`, with its count beside it in `text-fg-subtle`: the page is named quietly, as a Linear breadcrumb, and the rows carry the weight. A section's h2 is `text-base font-semibold` (`WorkspaceSection`; `Section` inside the open job is `text-lg`). A group inside a list is a `ListGroup` band: sentence case, `text-sm font-medium`, its count `text-fg-subtle`; outside a list it is a `Subhead`; a group of settings rows is a `text-xs text-fg-muted` label. Nothing is uppercase. Under a heading, prose is `text-base` and UI is `text-sm`.

**Frames.** From `lg`, `main#main` is an inset, independently scrolling panel on the grey canvas. `--app-h` is its available height. Below `lg`, the page fills the screen under the top bar and the window scrolls. Use `pageScroller()` or `scrollPageTop()` in `lib/scroller.ts` to target the correct scroller. Use hairlines between sections; reserve a distinct surface for the next decision, a gate or an overlay.

- **`Workspace`** sets the frame (`page` or `column` beside a record), header, optional notice/footer, list gutter and sticky grouping offset. Set `bodyRole="table"` and `bodyLabel` on a job list.
- **`WorkspaceBar`** holds the name, count and actions for this workspace. On a queue, prioritize the search field, the active view and the rows. Put alternate groupings, sort orders and filters in a menu rather than stacking strips above the first item.
- **`WorkspaceSection`** (a titled part of a page that is not a list, a rule under it; `flush` when it is a list), **`WorkspaceBody`** (a page with an `aside`: a `nav`, a `rail` or a `pane`, a full-height column with a rule between from lg) and **`ListBody`** (rows with no frame, for a list inside a section, bleeding to its edges).

**Page widths.** None: the panel is the window, less the sidebar. Rows, rules, hovers and the bar run edge to edge. What caps is reading content: prose, forms and settings rows' text stop at `max-w-[56rem]` on the left, and a row's snippet at 72ch; the rules under them do not.

**Colour.** Linear's palette: cool neutral greys and its indigo accent (`#5e6ad2`). Semantic tokens only: surfaces `bg-canvas` (around the panel: the sidebar, the paper viewer) `bg-surface` (the panel, dialogs, menus, tooltips) `bg-subtle` (hover, group bands, wells) `bg-muted` (the selected nav item, row and view pill); text `text-fg` `text-fg-muted` `text-fg-subtle`; lines `border-border` `border-border-strong`; brand `accent`, `accent-soft`, `accent-text`; status `success|warning|danger|info` each with `-soft` and `-text`. Every token has a dark value, so nothing needs `dark:`. Colour carries meaning, never decoration: accent for the one primary action and selection, warning for "waiting on you", danger for failures and destructive actions.

**Hierarchy, not decoration.**
- One primary button per view. Secondary actions are `secondary` or `ghost`; rare or destructive ones go in a `⋯` menu.
- Status is a `StatusLabel` (dot + word), not a pill; the design system has no badge. `Count` is a nav or tab counter: a bare number, as Linear's sidebar counts (accent or warning tinted), and a filled pill only with `badge`, over an icon in the phone's tab bar. Never a row of chips for checklist items or tags.
- **Applications' quiet reminder** is passive. An application that has waited on the employer for `quietDays` after a step is classified as Gone quiet, not Waiting on them. A sent application without a step stays in No reply yet. Show the distinction when tracking follow-ups; neither case triggers a message or an agent.
- `StatusLabel` is only for a record's state: a row's stage or status, the job's header. Not for setup steps, a step's "To do", or a verdict. At most one per block.
- No " · " or " — " strings joining facts. A row's second line is its `secondary` and `gist`, which `ListRow` joins with its own dash; one more fact is the row's `fact`; anything else goes in a `Properties` list, or goes.
- `WorkspaceSection` for a titled part of a page, `Section` inside the open job, `Subhead` for a group heading outside a list.
- A notice about a list or page is a one-line `ListNotice` under the bar: full bleed, a rule under it, no box and no amber fill (`alert` when it warns). `Callout` is for a notice inside the open job.
- A disabled primary button goes grey (`bg-muted`, `text-fg-subtle`), not a faded accent.
- Explanations of policy go: at most a line, or a tooltip on the label they explain. The screen leads with what is asked and what to do.
- Dialogs are `DialogContent` (or `ConfirmDialog`, built on it): the buttons sit in the footer band, Cancel as `secondary`, then the one primary or danger action.

**Lists.** One system, in `components/ui/list.tsx`, inside a `Workspace` (or a `ListBody`):

- **No columns, ever.** No column header row, no grid of cells, no `role=columnheader`, at any width. Every row has the same parts on a 1920px desktop, beside an open record and on a phone; only how they wrap changes.
- **`ListRow`**: a `lead` (`CompanyMark` or `ListIcon`; Review, Archive and Overview's step rows have none), a `title` (`text-base font-medium`), the meta and gist, and ONE `fact` at the right. **One line, Linear's issue row, where the list is wide**: with a mouse, a window of 40rem or more and a `Workspace` of 48rem or more (the `row-wide` variant in `styles.css`), a row is 44px: a 24px lead, the title (`text-sm`, up to two thirds of the line), then the meta and gist after it in `text-fg-muted`, then the fact. **Two lines otherwise**: in a list column beside an open record (as Linear's inbox), on a phone and on touch, the lead is 32px, the title takes the first line (on touch it wraps to two, `titleLines` 3 for questions) and the meta and gist the second. The meta is `secondary` (usually the company; its first child truncates, at most 70% of its line) then the `gist` behind a dash the row draws: the one thing that matters about this row (the next step, the stage, the reason, the place). Only a phone (under 40rem of sheet below lg) gives the gist a line of its own under the meta, two lines on touch. `snippet` is for prose rows only (Blockers, Questions, Highlights), clamped to 2 lines (3 on touch) and 72ch. The `fact` is one right-aligned fact of 12 characters or fewer, `text-sm text-fg-muted`, which may carry a tone: `Open 3d` (warning after 2 days), `Wed 12:00 PM` (info, a booked step), `Due today`, `Fit 88`, `4h`, a `StatusLabel` ("Declined"). Never two facts stacked. `actions` are `icon-sm` buttons after the fact, shown on hover and focus (always on touch). With `href` the row is a link (`a[role=row]`); without, a `div` holding links or buttons of its own. `selected` fills it `bg-muted`, as Linear marks the open issue. The `RowLink` props from `useOpenRecord` spread straight on. `dense` is the Full log's variant: one line, two on touch.
- **Separators are hairlines**: each row draws a 1px line under itself, edge to edge on a wide list, and from its title's x (from the gutter without a lead) on a two-line one. Rows are 44px on one line, 64px at least on two (72px on touch), 48px when a row has only a title. Hover is `bg-subtle` across the whole width. A prose row (one with a `snippet`, or a title that clamps itself) keeps its lines on a wide list too, its lead and fact level with the first.
- **`ListGroup`** is the one group heading inside a list (time bands, employers, Applications' segments, days): Linear's group band, a 36px `bg-subtle` strip across the list with a hairline under it, its label `text-sm font-medium` in sentence case and its count `text-fg-subtle`, sticky under the bar (`--group-top`, set by the `Workspace`: under the phone's top bar, under a one- or two-line bar, or at the top of a column's scroll). It is a `row`, so it reads as one ("Your move 6").
- **`ListFooter`** is the slim line under the rows (`Pagination variant="footer"`, "Load older", "That's everything"), sticky to the bottom from lg, hidden on a single page.
- Use server paging (`useJobList` + `Pagination`, 50 a page) and a `SearchInput` bound to `/`. `SkeletonRows` distinguishes loading from an empty list. `NoMatch` names the search or filters that narrowed a list away and clears those constraints. Keep an active filter visible even if it has no results; without an active filter, don't make the user scan rows of empty categories.

**Selection.** One control for one choice. Keep the current document, section or stage visible; put alternatives in a labeled picker or menu. Opening a deep link selects the requested view without a preliminary click. Use individual links for work the user actually needs to do; a high fit score, a failure or a pending submission should lead directly to its evidence or decision.

**A list beside the open item** uses a `Workspace frame="column"` and a detail pane. On desktop, Review keeps a decision visible and selecting a different job replaces it; Pipeline, Applications and Archive start as full-width lists and split when a job is open. On phone, a selected record covers its list and Back returns to the rows. J/K and the position bar move through results. Numeric shortcuts select supporting job information without changing the review or submission rules.

**Why a job was set aside** reads the same everywhere: the Archive's reason (its row's gist) and the open job's header both take it from `src/reasons.ts` (`row.reason`, `setAsideOf(job)`), never from the raw note. The row shortens the label (`ui/pages/archive/row.tsx`: no "Cleared:"/"Stopped:", plain names for blocker causes) and keeps the whole label and detail in its tooltip; the header shows them in full, and the held bar is titled with the label.

**Agent text.** Agents and the mailbox write notes with markdown, escaped quotes and long URLs. Where it can hold links, render it with `Linkified` (a bare URL shows as `host/path…` with the whole address on hover). Inside a row's link use `plain()`, and let the snippet clamp (a `Clamp` with its "Show more" never goes inside a link row); where a row has one line for a step or note, `brief(text, company)` gives its first clause without the employer's name the row already shows (`NextLabel` for a next step). Never render an agent's text raw.

**Spacing.** 4px grid. One gutter, `--list-x` (16px; 24px from `sm` on a page, 16px in a column), which the bar, rows, labels, rules' content and footer all read: never pad a page by hand. The bar is 48px a line, a strip 48px, a group band 36px, a row 44px on one line and 64px on two (72px on touch), the footer 44px. Radii are small, as Linear's: 4/6/8/12px (`sm`/`md`/`lg`/`xl`). A `WorkspaceSection` is `py-6` with its title at the gutter.

**Motion.** Short and functional: `animate-in`, `animate-pop` for overlays, `animate-slide-left` for panels. Nothing loops except spinners and the running-state dot.

**Keyboard.** `useHotkeys` for page keys: `j`/`k` move, `/` search, `a` primary action, `x` reject, `Esc` close. `?` lists them (`components/shell/shortcuts.tsx`). Beside an open record, only its row in the list is a tab stop (`tabIndex={-1}` on the rest), so Tab goes from the list to the record's buttons and J/K walk the list.

**Phone.** Everything works at 375px wide. The shell gives a top bar and a bottom tab bar (keep 72px clear at the bottom). The top bar names the page (a job on its own reads "Job": its back link, just below, names its list), so below lg the bar's h1 is for screen readers only (a column keeps its count as a line, "334 waiting for you"), the bar is not sticky, and it is the search and icon-only controls (with tabs: the tabs, then the search), then the segments. Group labels stick under the top bar. At most 160px of chrome above the first row; row titles wrap to two lines (three for questions), the gist takes its own line (two at most), prose clamps to three, and the one fact sits top-right, level with the title. `Properties` stack (the label over its value) under 28rem. The open job's decision bar drops its text when its own width leaves too little room (a container query, so a narrow panel at 1024px behaves like a phone), and its buttons share the width. A job opens full-screen over its list on a phone, and opening it from the list is a history entry: Back and its close button both return to the list. Tap targets are at least 36px: the `touch:` variant (a coarse pointer, or narrower than 40rem) grows the design system's controls; a text-sized link or button in a dense row gets `touch:-my-2 touch:py-2`, a bigger target without moving the layout. `max-sm:`/`max-lg:` are the exact complement of `sm:`/`lg:` (`styles.css` redefines them: Tailwind's own matched a 1024px window as both lg and max-lg); `useMedia` (`lib/media.ts`) switches components at the same widths. Inputs are `text-base`, 16px on touch, or iOS zooms the page when one takes focus. Key hints (`Kbd`) hide on touch by themselves.

**Accessibility.** Buttons are `<button>`, navigation is `<a href>`. Icon-only buttons have `aria-label`. Radix primitives handle focus in menus and dialogs; a dialog opened from state puts focus back where it was on close (`useReturnFocus`), so give its first field focus with `onOpenAutoFocus`, not `autoFocus`. A destructive confirmation focuses Cancel. Contrast comes from the tokens; do not lighten text further.
