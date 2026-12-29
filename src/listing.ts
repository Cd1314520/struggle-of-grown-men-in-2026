import type { ListedJob } from "./api-types";
import { assessedFacets } from "./list-qualities";
import { htmlToText } from "./ats";
import { siteBlockedJobs } from "./blockers";
import { config, describing } from "./config";
import { countByCompany, lastMovedFrom, listedJobs, listedJobTexts, listedMatchTexts, openedAt } from "./db";
import { homeOf, nearHome } from "./home";
import { openGateKinds, type GateKind } from "./questions";
import { parsePracticeAssessment, rubricOf } from "./practice";
import { freshDays, isNew, openedWithin } from "./priority";
import { setAsideReason, type Reason } from "./reasons";
import { ASSESSING, FILL_STAGE, PARKED, SENT, type Status } from "./status";
import { nextSteps, type NextStep } from "./steps";

export const LIST_VIEWS = ["review", "pipeline", "applications", "held", "rejected"] as const;
export type ListView = (typeof LIST_VIEWS)[number];
export const isListView = (v: unknown): v is ListView => LIST_VIEWS.includes(v as ListView);

const VIEW_STATUSES: Record<ListView, readonly Status[]> = {
  review: ["awaiting_approval"],
  pipeline: [...FILL_STAGE, ...ASSESSING],
  applications: SENT,
  held: ["held"],
  rejected: ["rejected"],
};

export interface ListRow extends ListedJob {
  group: string;
  gate: GateKind | null;
  blocked: boolean;
  appliedThere: number;
  companyCount: number;
  reason: Reason | null;
  rubric: "practice" | "real";
  match?: { field: "posting" | "assessment"; text: string };
}
export interface ListGroup {
  key: string;
  label: string;
  count: number;
}
export interface ListResult {
  view: ListView;
  rows: ListRow[];
  total: number;
  offset: number;
  limit: number;
  groups: ListGroup[];
  filters: ListGroup[];
  all: number;
  newDays: number; // how many days a posting counts as new (is_new)
  focusIndex: number | null;
  focusGroup: string | null;
}
export interface ListQuery {
  view: ListView;
  group?: string | null;
  q?: string | null;
  filters?: readonly string[];
  sort?: string | null;
  offset?: number;
  limit?: number;
  focus?: number | null;
}

const HOUR = 3600_000;
const WEEK = 168 * HOUR;
const stamp = (s: string | null | undefined) => (s ? Date.parse(s.length === 10 || s.includes("T") ? s : s.replace(" ", "T") + "Z") : 0);

interface Spec {
  groups: readonly (readonly [key: string, label: string])[];
  aliases?: Readonly<Record<string, readonly string[]>>;
  of: (j: ListRow, now: number) => string;
  sorts: Record<string, (a: ListRow, b: ListRow) => number>;
}
const byNewest = (a: ListRow, b: ListRow) => (b.opened_at || 0) - (a.opened_at || 0);
const byScore = (a: ListRow, b: ListRow) => (b.score ?? -1) - (a.score ?? -1) || byNewest(a, b);
const byUpdated = (a: ListRow, b: ListRow) => stamp(b.updated_at) - stamp(a.updated_at);
const byCompany = (a: ListRow, b: ListRow) => a.company.localeCompare(b.company) || byScore(a, b);
const sentAt = (j: ListRow) => stamp(j.submitted_at ?? j.updated_at);

const QUEUED: readonly Status[] = ["approved", "filling"];
const CLOSED: readonly Status[] = ["rejected_by_company", "withdrawn"];

const SPECS: Record<ListView, Spec> = {
  review: {
    groups: [
      ["new", "Just opened"],
      ["today", "Today"],
      ["week", "This week"],
      ["older", "Older"],
    ],
    of: (j, now) => {
      const age = now - j.opened_at;
      return age < 6 * HOUR ? "new" : age < 24 * HOUR ? "today" : age < WEEK ? "week" : "older";
    },
    sorts: { newest: byNewest, score: byScore, company: byCompany },
  },
  pipeline: {
    groups: [
      ["needs_you", "Needs you"],
      ["failed", "Failed"],
      ["blocked", "Blocked by site"],
      ["questions", "Waiting on answers"],
      ["applying", "Applying"],
      ["assessing", "Assessing"],
    ],
    of: j =>
      j.blocked
        ? "blocked"
        : j.status === "failed"
          ? "failed"
          : j.status === "needs_input" && j.gate === "question"
            ? "questions"
            : PARKED.includes(j.status)
              ? "needs_you"
              : QUEUED.includes(j.status)
                ? "applying"
                : "assessing",
    sorts: {
      default: (a, b) =>
        (QUEUED.includes(a.status) && QUEUED.includes(b.status)) || (ASSESSING.includes(a.status) && ASSESSING.includes(b.status))
          ? byNewest(a, b)
          : stamp(a.updated_at) - stamp(b.updated_at),
      newest: byNewest,
      updated: byUpdated,
      score: byScore,
    },
  },
  applications: {
    groups: [
      ["offer", "Offers"],
      ["your_move", "Your move"],
      ["upcoming", "Upcoming"],
      ["waiting", "Waiting on them"],
      ["quiet", "Gone quiet"],
      ["no_reply", "No reply yet"],
      ["closed", "Closed"],
    ],
    aliases: {
      action: ["offer", "your_move", "upcoming"],
      in_progress: ["waiting", "quiet"],
      in_process: ["offer", "your_move", "upcoming", "waiting", "quiet"],
    },
    of: j =>
      j.status === "offer"
        ? "offer"
        : CLOSED.includes(j.status)
          ? "closed"
          : j.next?.whose === "you"
            ? "your_move"
            : j.next?.whose === "upcoming"
              ? "upcoming"
              : j.next?.quiet
                ? "quiet"
                : j.next || j.status === "interview"
                  ? "waiting"
                  : "no_reply",
    sorts: {
      default: (a, b) => {
        if (a.next && b.next && a.next.whose !== "them" && b.next.whose !== "them") return stamp(a.next.at) - stamp(b.next.at);
        if (a.next?.quiet && b.next?.quiet) return stamp(a.next.at) - stamp(b.next.at);
        return (b.next ? stamp(b.next.at) : sentAt(b)) - (a.next ? stamp(a.next.at) : sentAt(a));
      },
      score: byScore,
      sent: (a, b) => sentAt(b) - sentAt(a),
      updated: byUpdated,
      company: byCompany,
    },
  },
  held: {
    groups: [
      ["strong", "Strong match"],
      ["other", "Everything else"],
    ],
    of: j => ((j.score ?? 0) >= 80 ? "strong" : "other"),
    sorts: { score: byScore, newest: byNewest, company: byCompany },
  },
  rejected: {
    groups: [["all", "Rejected"]],
    of: () => "all",
    sorts: { updated: byUpdated, score: byScore, company: byCompany },
  },
};

type Filter = readonly [key: string, label: string, test: (j: ListRow) => boolean];
function filtersOf(view: ListView, now: number, newDays: number, rows: readonly ListRow[], requested: readonly string[] = []): Filter[] {
  const home = homeOf(config.boards?.location);
  const out: Filter[] = [
    ["top", "Fit 80+", j => j.score !== null && j.score >= 80],
    ["remote", "Remote", j => /\b(?:remote|anywhere)\b/i.test(j.location ?? "")],
    ["hybrid", "Hybrid", j => /\bhybrid\b/i.test(j.location ?? "")],
  ];
  if (home) {
    const near = nearHome(home);
    out.push(["near", near.label, j => near.test(j.location, j.source)]);
  }
  // Sent and rejected jobs never carry is_new, so there the filter goes by the posting's age alone.
  const sentOrRejected = view === "applications" || view === "rejected";
  out.push([
    "new",
    `Opened in last ${newDays} ${newDays === 1 ? "day" : "days"}`,
    sentOrRejected ? j => openedWithin(j.opened_at, newDays, now) : j => j.is_new,
  ]);
  if (view === "review" || view === "held") out.push(["first", "First at employer", j => j.appliedThere === 0]);
  for (const facet of assessedFacets(rows, requested)) out.push([facet.key, facet.label, j => facet.ids.has(j.id)]);
  return out;
}

function isWorkplace(key: string) {
  return key === "remote" || key === "hybrid";
}

function matchesFilters(row: ListRow, active: readonly Filter[], omit: (key: string) => boolean): boolean {
  let hasWorkplace = false;
  let matchesWorkplace = false;
  for (const [key, , test] of active) {
    if (omit(key)) continue;
    if (isWorkplace(key)) {
      hasWorkplace = true;
      if (test(row)) matchesWorkplace = true;
    } else if (!test(row)) return false;
  }
  return !hasWorkplace || matchesWorkplace;
}

function contextualFilters(rows: readonly ListRow[], matchesGroup: (g: string) => boolean, active: readonly Filter[], filters: readonly Filter[]) {
  return filters.map(([key, label, test]) => {
    let count = 0;
    for (const row of rows) {
      if (matchesGroup(row.group) && test(row) && matchesFilters(row, active, activeKey => activeKey === key || (isWorkplace(key) && isWorkplace(activeKey))))
        count++;
    }
    return { key, label, count };
  });
}

function viewRows(view: ListView, now: number, newDays: number): ListRow[] {
  const jobs = listedJobs(VIEW_STATUSES[view]);
  const gates = openGateKinds(),
    blocked = view === "pipeline" ? siteBlockedJobs() : new Map<number, Status>(),
    applied = countByCompany(SENT),
    next: Map<number, NextStep> = view === "applications" ? nextSteps() : new Map<number, NextStep>();
  const here = new Map<string, number>();
  for (const j of jobs) here.set(j.company, (here.get(j.company) ?? 0) + 1);
  const from = view === "held" || view === "rejected" ? lastMovedFrom(jobs.filter(j => !j.note).map(j => j.id)) : null;
  const spec = SPECS[view];
  return jobs.map(({ practice_assessment, hold_reason, ...j }) => {
    const row: ListRow = {
      ...j,
      rubric: rubricOf(parsePracticeAssessment(practice_assessment), describing()),
      opened_at: openedAt(j),
      is_new: isNew(j, newDays, now),
      next: next.get(j.id) ?? null,
      gate: gates.get(j.id) ?? null,
      blocked: blocked.has(j.id),
      appliedThere: applied.get(j.company) ?? 0,
      companyCount: here.get(j.company) ?? 1,
      reason: from ? setAsideReason(j.note, from.get(j.id) ?? null, hold_reason) : null,
      group: "",
    };
    row.group = spec.of(row, now);
    return row;
  });
}

interface MatchTerm {
  field: NonNullable<ListRow["match"]>["field"];
  term: string;
}

const plainText = (text: string | null) => (text && /<!--|<\/?[a-z][\w-]*[\s/>]/i.test(text) ? htmlToText(text) : (text ?? ""));

function searched(rows: ListRow[], q: ListQuery["q"]): { found: ListRow[]; evidence: Map<number, MatchTerm> } {
  const terms = q?.toLowerCase().match(/\S+/g);
  const evidence = new Map<number, MatchTerm>();
  if (!terms) return { found: rows, evidence };

  const missing = new Map<number, string[]>();
  for (const j of rows) {
    const metadata = `${j.title} ${j.company} ${j.location ?? ""} ${j.source} ${j.reason?.label ?? ""} ${j.reason?.detail ?? ""}`.toLowerCase();
    const unmatched = terms.filter(term => !metadata.includes(term));
    if (unmatched.length) missing.set(j.id, unmatched);
  }
  if (!missing.size) return { found: rows, evidence };

  // Stream these rows rather than retaining the descriptions and rationales as a result set.
  for (const { id, description, rationale } of listedJobTexts([...missing.keys()])) {
    const unmatched = missing.get(id);
    const term = unmatched?.[0];
    if (!term) continue;
    const posting = plainText(description).toLowerCase();
    let assessment: string | undefined;
    if (unmatched.every(word => posting.includes(word) || (assessment ??= plainText(rationale).toLowerCase()).includes(word))) {
      evidence.set(id, { field: posting.includes(term) ? "posting" : "assessment", term });
    }
  }
  return { found: rows.filter(j => !missing.has(j.id) || evidence.has(j.id)), evidence };
}

function excerpt(text: string | null, term: string): string {
  const plain = plainText(text).replace(/\s+/g, " ").trim();
  const length = 100;
  if (plain.length <= length) return plain;

  const at = plain.toLowerCase().indexOf(term);
  const hitEnd = at + Math.min(term.length, length);
  let start = Math.max(0, Math.min(at - Math.floor((length - (hitEnd - at)) / 2), plain.length - length));
  let end = start + length;
  if (start && plain[start - 1] !== " ") {
    const space = plain.indexOf(" ", start);
    if (space !== -1 && space < at) start = space + 1;
  }
  if (end < plain.length && plain[end] !== " ") {
    const space = plain.lastIndexOf(" ", end);
    if (space >= hitEnd) end = space;
  }
  return `${start ? "…" : ""}${plain.slice(start, end).trim()}${end < plain.length ? "…" : ""}`;
}

function showMatches(rows: ListRow[], evidence: ReadonlyMap<number, MatchTerm>) {
  if (!evidence.size) return;
  const requests: [number, MatchTerm["field"]][] = [];
  const visible = new Map<number, { row: ListRow; hit: MatchTerm }>();
  for (const row of rows) {
    const hit = evidence.get(row.id);
    if (hit) {
      requests.push([row.id, hit.field]);
      visible.set(row.id, { row, hit });
    }
  }
  if (!requests.length) return;
  for (const { id, text } of listedMatchTexts(requests)) {
    const match = visible.get(id);
    if (match) match.row.match = { field: match.hit.field, text: excerpt(text, match.hit.term) };
  }
}

export function listJobs(query: ListQuery): ListResult {
  const { view } = query,
    spec = SPECS[view],
    offset = Math.max(0, query.offset ?? 0),
    limit = Math.min(500, Math.max(1, query.limit ?? 50));
  const now = Date.now(),
    newDays = freshDays();
  const all = viewRows(view, now, newDays);
  const { found, evidence } = searched(all, query.q);
  const filters = filtersOf(view, now, newDays, all, query.filters),
    active = filters.filter(f => query.filters?.includes(f[0]));
  const alias = query.group ? spec.aliases?.[query.group] : undefined;
  const group = alias && query.group ? query.group : (spec.groups.find(([k]) => k === query.group)?.[0] ?? null);
  const matchesGroup = (g: string) => !group || (alias ? alias.includes(g) : g === group);
  const groupCounts = new Map<string, number>();
  const inGroup: ListRow[] = [];
  for (const j of found) {
    if (!matchesFilters(j, active, () => false)) continue;
    groupCounts.set(j.group, (groupCounts.get(j.group) ?? 0) + 1);
    if (matchesGroup(j.group)) inGroup.push(j);
  }
  const sort = spec.sorts[query.sort ?? ""] ?? Object.values(spec.sorts)[0] ?? byNewest;
  const order = new Map(spec.groups.map(([k], i) => [k, i]));
  const preserveGroupOrder = (!group || !!alias) && !query.sort;
  const sorted = inGroup.sort((a, b) => (preserveGroupOrder ? (order.get(a.group) ?? 0) - (order.get(b.group) ?? 0) : 0) || sort(a, b) || a.id - b.id);
  const focus = query.focus ? sorted.findIndex(j => j.id === query.focus) : -1;
  const start = focus >= 0 ? focus - (focus % limit) : offset;
  const rows = sorted.slice(start, start + limit);
  showMatches(rows, evidence);
  return {
    view,
    rows,
    total: sorted.length,
    offset: start,
    limit,
    groups: spec.groups.map(([key, label]) => ({ key, label, count: groupCounts.get(key) ?? 0 })),
    filters: contextualFilters(found, matchesGroup, active, filters),
    all: all.length,
    newDays,
    focusIndex: focus >= 0 ? focus : null,
    focusGroup: query.focus ? (all.find(j => j.id === query.focus)?.group ?? null) : null,
  };
}
