import { ArrowRight, CircleCheck, MessageSquareText, Send } from "lucide-react";
import { useRef } from "react";
import type { ListRow as Row } from "../../../src/api-types";
import { ASSESSING } from "../../../src/status";
import { ActiveFilters, ListDetail, ListSortMenu, ListViewMenu, NoMatch, useOpenRecord } from "../../components/list";
import { MatchExcerpt } from "../../components/list/match-excerpt";
import type { ListChoiceSet } from "../../components/list/controls";
import {
  Button,
  CompanyMark,
  EmptyState,
  ListGroup,
  ListNotice,
  ListRow,
  Pagination,
  SearchInput,
  Segments,
  SkeletonRows,
  Time,
  Workspace,
} from "../../components/ui";
import { useSummary } from "../../lib/api";
import { cap, place, unent } from "../../lib/format";
import { GATE } from "../../lib/labels";
import { useListParams } from "../../lib/list-params";
import { TABLET, useMedia, WIDE } from "../../lib/media";
import { href, setParams } from "../../lib/router";
import { JobDetail } from "../job/detail";
import { ATTENTION, stageSegments, STAGES } from "./stages";
import { FitFact } from "../job/fit";
import { thresholdOf } from "../job/model";

const STUCK = new Set(["needs_you", "questions", "blocked", "failed"]);

const askOf = (row: Row) => {
  if (!row.pending) return null;
  try {
    const p: unknown = JSON.parse(row.pending);
    if (!p || typeof p !== "object") return null;
    const { text, context, kind, state } = p as Record<string, unknown>;
    if (state !== undefined && state !== "open") return null;
    const ask = kind === "submission_ambiguous" && typeof context === "string" && context.trim() ? context : text;
    return typeof ask === "string" && ask.trim() ? ask.trim() : null;
  } catch {
    return null;
  }
};

const causeOf = (note: string) => {
  const at = note.indexOf(":");
  return at > 0 ? cap(note.slice(0, at).trim()) : cap(note.trim());
};

const gateOf = (row: Row) => (row.group === "needs_you" ? row.gate : null);

const timeOf = (group: string, row: Row) => (group === "assessing" ? row.opened_at : row.updated_at);

const EMPTY: Record<string, string> = {
  needs_you: "Nothing needs you",
  questions: "No applications waiting on answers",
  blocked: "No site is refusing the agent",
  failed: "Nothing has failed",
  all: "No applications in the pipeline",
  applying: "Nothing is applying right now",
  assessing: "Nothing waiting to be assessed",
};

const sortsFor = (group: string) => [
  { value: "default", label: group === "all" ? "Stage order" : STUCK.has(group) ? "Longest waiting" : "Newest posting" },
  ...(group === "all" || STUCK.has(group) ? [{ value: "newest", label: "Newest posting" }] : []),
  { value: "updated", label: "Recently updated" },
  { value: "score", label: "Best fit" },
];

export function PipelinePage() {
  const lp = useListParams();
  const { data: summary } = useSummary();
  const search = useRef<HTMLInputElement>(null);
  const record = useOpenRecord({ base: "pipeline", view: "pipeline", lp, search });
  const { data, rows } = record;
  const group = lp.group ?? "all";
  const stage = STAGES[group];

  const wide = useMedia(WIDE),
    tablet = useMedia(TABLET);
  const compact = record.panelOpen && wide;
  const current = data?.groups.find(g => g.key === group);
  const attention = data?.groups.filter(g => ATTENTION.includes(g.key)).reduce((n, g) => n + g.count, 0);
  const awaiting = summary?.counts["awaiting_approval"] ?? 0;
  const idle =
    group !== "applying"
      ? null
      : awaiting > 0 && !summary?.autoApply.enabled
        ? `${awaiting.toLocaleString()} ${awaiting === 1 ? "job is" : "jobs are"} waiting for your approval in Review; auto-apply is off.`
        : summary?.targets.holdBack
          ? `Targets are held back: ${summary.targets.describe}`
          : null;

  const stageTabs = [
    { value: "all", label: "All", count: data?.groups.reduce((n, g) => n + g.count, 0) },
    ...stageSegments(data ? new Map(data.groups.map(g => [g.key, g.count])) : null, compact || !wide),
  ];
  const sortChoices: ListChoiceSet = {
    label: "Sort",
    value: lp.sort ?? "default",
    options: sortsFor(group),
    onChange: value => {
      lp.setSort(value === "default" ? null : value);
    },
  };
  const panel = (
    <Workspace
      frame={compact ? "column" : "page"}
      aria-label="Applications in the pipeline"
      bodyRole="table"
      bodyLabel={stage?.label ?? "Applications"}
      aria-rowcount={data?.total}
      loading={record.query.isPlaceholderData}
      bar={{
        title: "Pipeline",
        count: attention,
        ...(tablet && { noun: "need you" }),
        tabsRow: (
          <Segments
            aria-label="Pipeline stage"
            value={group}
            onValueChange={key => {
              setParams({ group: key === "all" ? null : key, page: null });
            }}
            segments={stageTabs}
          />
        ),
        search: (
          <SearchInput
            ref={search}
            value={lp.search}
            onValueChange={lp.setSearch}
            placeholder="Role or skill"
            aria-label={`Search ${stage?.short.toLowerCase() ?? "all stages"} by role, skill, company, location, or source`}
          />
        ),
        controls: data && (
          <>
            <ListSortMenu sort={sortChoices} compact={compact} />
            <ListViewMenu
              lp={lp}
              filters={data.filters}
              pending={record.query.isPlaceholderData || lp.search !== lp.q}
              total={record.query.isPlaceholderData || lp.search !== lp.q ? undefined : data.total}
            />
          </>
        ),
      }}
      notice={
        data && (
          <>
            <ActiveFilters
              filters={data.filters}
              active={lp.filters}
              total={record.query.isPlaceholderData || lp.search !== lp.q ? undefined : data.total}
              q={lp.q}
              onToggle={lp.toggleFilter}
              onClear={lp.clearFilters}
            />
            {group === "questions" && tablet && !!current?.count && (
              <ListNotice icon={<MessageSquareText />}>
                <Button asChild size="sm" variant="link" className="px-0 touch:px-0">
                  <a href={href("questions")}>
                    Answer these in Questions
                    <ArrowRight />
                  </a>
                </Button>
              </ListNotice>
            )}
          </>
        )
      }
      footer={data && <Pagination variant="footer" noun="jobs" offset={data.offset} limit={data.limit} total={data.total} onChange={record.setPage} />}
    >
      {!data || record.query.isPlaceholderData || lp.search !== lp.q ? (
        <SkeletonRows rows={8} />
      ) : rows.length === 0 ? (
        lp.q || lp.filters.length > 0 ? (
          <NoMatch
            noun="jobs"
            q={lp.q}
            filtered={lp.filters.length > 0}
            onClear={() => {
              lp.setSearch("");
              lp.clearFilters();
            }}
          />
        ) : (
          <EmptyState
            icon={group === "applying" ? <Send /> : <CircleCheck />}
            title={EMPTY[group] ?? "Nothing here"}
            description={idle}
            action={
              idle && (
                <Button asChild size="sm" variant="secondary">
                  <a href={href("review")}>
                    Open Review
                    <ArrowRight />
                  </a>
                </Button>
              )
            }
            className="pt-16"
          />
        )
      ) : (
        rows.map((r, i) => {
          const rowGroup = lp.group ?? r.group;
          const rowStage = STAGES[rowGroup];
          const at = timeOf(rowGroup, r);
          const score = ASSESSING.includes(r.status) ? null : r.score;
          const where = r.location?.trim() ? place(r.location) : null;
          const ask = rowGroup === "needs_you" || rowGroup === "questions" ? askOf(r) : rowGroup === "blocked" ? (askOf(r) ?? (r.note?.trim() || null)) : null;
          const cause = rowGroup === "failed" && r.note?.trim() ? causeOf(r.note) : null;
          const gate = gateOf(r);
          const stageLabel = gate ? GATE[gate] : (cause ?? (rowGroup === "blocked" ? rowStage?.label : null));
          const primary = stageLabel ?? ask;
          return (
            <div key={r.id} className="contents">
              {!lp.group && !lp.sort && r.group !== rows[i - 1]?.group && (
                <ListGroup label={rowStage?.label ?? rowGroup} count={data.groups.find(g => g.key === rowGroup)?.count} />
              )}
              <ListRow
                {...record.rowProps(r.id)}
                lead={<CompanyMark name={r.company} />}
                title={unent(r.title)}
                secondary={where ? `${unent(r.company)} · ${where}` : unent(r.company)}
                gist={
                  primary && (
                    <span
                      className={`break-words whitespace-normal ${rowGroup === "failed" ? "text-danger-text" : gate || rowGroup === "blocked" ? "text-warning-text" : ""}`}
                    >
                      {primary}
                    </span>
                  )
                }
                snippet={r.match && <MatchExcerpt match={r.match} />}
                fact={
                  <>
                    {score !== null && <FitFact value={score} threshold={thresholdOf(r.rubric, summary)} />}
                    <Time at={at} short />
                  </>
                }
              />
            </div>
          );
        })
      )}
    </Workspace>
  );

  return (
    <ListDetail
      layout="split"
      label="Open job"
      open={record.panelOpen}
      onListClick={record.onListClick}
      detail={record.panel && <JobDetail key={record.panel.id} layout="panel" {...record.panel} />}
    >
      {panel}
    </ListDetail>
  );
}
