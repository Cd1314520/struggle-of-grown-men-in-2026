import { ArrowRight, Inbox, MessageCircleWarning } from "lucide-react";
import { Fragment, useRef } from "react";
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
  type Segment,
} from "../../components/ui";
import { useSummary } from "../../lib/api";
import { place, plural, unent } from "../../lib/format";
import { STATUS } from "../../lib/labels";
import { useListParams } from "../../lib/list-params";
import { useMedia, WIDE } from "../../lib/media";
import { useRoute } from "../../lib/router";
import { JobDetail } from "../job/detail";
import { FitFact } from "../job/fit";
import { thresholdOf } from "../job/model";
import { NextLabel, NextPhrase } from "./next-step";

const SORTS = [
  { value: "default", label: "Next step" },
  { value: "score", label: "Best fit" },
  { value: "sent", label: "Recently sent" },
  { value: "updated", label: "Recently updated" },
  { value: "company", label: "Company" },
];
const EMPTY: Record<string, readonly [title: string, description?: string]> = {
  all: ["No applications sent yet"],
  action: ["Nothing needs your action right now", "Offers, employer follow-ups, and booked interviews show here."],
  in_progress: ["Not waiting on any employer right now", "Active conversations waiting on a reply or gone quiet show here."],
  in_process: ["No active applications in process right now", "Offers, employer follow-ups, booked interviews, and active replies show here."],
  offer: ["No offers yet", "Mark an application as an offer from its Next steps."],
  your_move: ["Nothing waiting on you"],
  upcoming: ["Nothing booked"],
  waiting: ["Not waiting on anyone"],
  quiet: ["Nothing has gone quiet"],
  no_reply: ["Every application has had a reply"],
  closed: ["Nothing closed"],
};

const ACTION_SUBS = new Set(["offer", "your_move", "upcoming"]);
const WAITING_SUBS = new Set(["waiting", "quiet"]);

export function ApplicationsPage() {
  const { parts } = useRoute();
  const openId = Number(parts[0]) || null;
  const lp = useListParams();
  const { data: summary } = useSummary();
  const search = useRef<HTMLInputElement>(null);

  // Default to Needs action on a fresh visit so Applications opens as focused tabs,
  // while keeping deep links (#applications/123) and searches broad across all applications.
  const effectiveGroup = lp.group === "all" ? null : (lp.group ?? (openId || lp.q || lp.filters.length > 0 ? null : "action"));
  const record = useOpenRecord({
    base: "applications",
    view: "applications",
    lp: { ...lp, group: effectiveGroup },
    search,
    advance: false,
  });
  const { data, rows } = record;
  const wide = useMedia(WIDE);
  const compact = record.panelOpen && wide;

  const groups = data?.groups ?? [];
  const labelOf = new Map(groups.map(g => [g.key, g]));
  const countOf = (key: string) => groups.find(g => g.key === key)?.count ?? 0;
  const actionCount = countOf("offer") + countOf("your_move") + countOf("upcoming");
  const waitingCount = countOf("waiting") + countOf("quiet");
  const noReplyCount = countOf("no_reply");
  const closedCount = countOf("closed");
  const allCount = groups.reduce((sum, g) => sum + g.count, 0);
  const quiet = countOf("quiet");

  const activeTab =
    effectiveGroup === null || effectiveGroup === "in_process"
      ? "all"
      : effectiveGroup === "action" || ACTION_SUBS.has(effectiveGroup)
        ? "action"
        : effectiveGroup === "in_progress" || WAITING_SUBS.has(effectiveGroup)
          ? "in_progress"
          : effectiveGroup;

  const subScope =
    effectiveGroup === "in_process"
      ? { key: "in_process", label: "In process", parent: "all" as const }
      : effectiveGroup && ACTION_SUBS.has(effectiveGroup)
        ? { key: effectiveGroup, label: labelOf.get(effectiveGroup)?.label ?? effectiveGroup, parent: "action" as const }
        : effectiveGroup && WAITING_SUBS.has(effectiveGroup)
          ? { key: effectiveGroup, label: labelOf.get(effectiveGroup)?.label ?? effectiveGroup, parent: "in_progress" as const }
          : null;

  const tabs: Segment<string>[] = [
    { value: "action", label: "Needs action", count: data ? actionCount : undefined, tone: countOf("your_move") > 0 ? "warning" : undefined },
    { value: "in_progress", label: "Waiting", count: data ? waitingCount : undefined, tone: quiet > 0 ? "warning" : undefined },
    { value: "no_reply", label: "No reply", count: data ? noReplyCount : undefined },
    { value: "closed", label: "Closed", count: data ? closedCount : undefined },
    { value: "all", label: "All", count: data ? allCount : undefined },
  ];

  const selectTab = (tab: string) => {
    lp.setGroup(tab);
  };

  const segment = effectiveGroup ?? "all";
  const headed =
    (!effectiveGroup || effectiveGroup === "action" || effectiveGroup === "in_progress" || effectiveGroup === "in_process") &&
    !lp.sort &&
    new Set(rows.map(row => row.group)).size > 1;
  const empty = EMPTY[segment];
  const sortChoices: ListChoiceSet = {
    label: "Sort",
    value: lp.sort ?? "default",
    options: SORTS,
    onChange: value => {
      lp.setSort(value === "default" ? null : value);
    },
  };

  const list = (
    <Workspace
      frame={compact ? "column" : "page"}
      aria-label="Sent applications"
      bodyRole="table"
      bodyLabel="Applications"
      aria-rowcount={data?.total}
      loading={record.query.isPlaceholderData}
      bar={{
        title: "Applications",
        count: data?.all,
        noun: "applications",
        tabsRow: <Segments aria-label="Application status" value={activeTab} onValueChange={selectTab} segments={tabs} />,
        search: (
          <SearchInput
            ref={search}
            value={lp.search}
            onValueChange={lp.setSearch}
            placeholder="Company, role, or skill"
            aria-label="Search applications by role, skill, company, location, or source"
          />
        ),
        controls: data && (
          <>
            <ListSortMenu sort={sortChoices} compact={compact} />
            <ListViewMenu
              lp={lp}
              filters={data.filters}
              compact={compact}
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
              scope={
                subScope
                  ? {
                      label: subScope.label,
                      onClear: () => {
                        selectTab(subScope.parent);
                      },
                    }
                  : undefined
              }
            />
            {!compact && (activeTab === "in_progress" || activeTab === "all") && effectiveGroup !== "quiet" && quiet > 0 && (
              <ListNotice
                tone="warning"
                icon={<MessageCircleWarning />}
                action={
                  <Button
                    size="sm"
                    variant="link"
                    className="px-0 touch:px-0"
                    onClick={() => {
                      lp.setGroup("quiet");
                    }}
                  >
                    See quiet only
                    <ArrowRight />
                  </Button>
                }
              >
                {plural(quiet, "application")} {quiet === 1 ? "has" : "have"} had no reply for {summary?.quietDays ?? "a while"}
                {summary ? "+ days" : ""} after your last step.
              </ListNotice>
            )}
          </>
        )
      }
      footer={data && <Pagination variant="footer" noun="applications" offset={data.offset} limit={data.limit} total={data.total} onChange={record.setPage} />}
    >
      {!data || record.query.isPlaceholderData || lp.search !== lp.q ? (
        <SkeletonRows rows={10} />
      ) : rows.length === 0 ? (
        lp.q || lp.filters.length > 0 ? (
          <NoMatch
            noun="applications"
            q={lp.q}
            filtered={lp.filters.length > 0 || !!subScope}
            onClear={() => {
              lp.setSearch("");
              lp.clearFilters();
              if (subScope) selectTab(subScope.parent);
            }}
          />
        ) : (
          <EmptyState
            icon={<Inbox />}
            title={empty?.[0] ?? "Nothing here"}
            description={empty?.[1]}
            action={
              activeTab === "action" && allCount > 0 ? (
                <div className="flex flex-wrap justify-center gap-2">
                  {waitingCount > 0 && (
                    <Button
                      size="sm"
                      onClick={() => {
                        selectTab("in_progress");
                      }}
                    >
                      Waiting ({waitingCount.toLocaleString()})
                    </Button>
                  )}
                  {noReplyCount > 0 && (
                    <Button
                      size="sm"
                      onClick={() => {
                        selectTab("no_reply");
                      }}
                    >
                      No reply ({noReplyCount.toLocaleString()})
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      selectTab("all");
                    }}
                  >
                    All ({allCount.toLocaleString()})
                  </Button>
                </div>
              ) : undefined
            }
            className="pt-20"
          />
        )
      ) : (
        rows.map((r, i) => {
          const group = headed && r.group !== rows[i - 1]?.group ? labelOf.get(r.group) : undefined;
          const sent = r.submitted_at ?? r.updated_at;
          const next = r.next;
          const active = next && next.whose !== "them";
          const where = r.location?.trim() ? place(r.location) : null;
          const timing = active && r.group !== "closed" && r.group !== "offer" ? <NextPhrase next={next} short /> : <Time at={sent} short />;
          return (
            <Fragment key={r.id}>
              {group && <ListGroup label={group.label} count={group.count} />}
              <ListRow
                {...record.rowProps(r.id)}
                lead={<CompanyMark name={r.company} />}
                title={unent(r.title)}
                titleClassName={compact ? "line-clamp-2" : undefined}
                secondary={where ? `${unent(r.company)} · ${where}` : unent(r.company)}
                gist={
                  <span className={compact ? "line-clamp-1" : undefined}>
                    {r.group === "closed" || r.group === "offer" ? (
                      STATUS[r.status][0]
                    ) : active ? (
                      <NextLabel next={next} company={r.company} />
                    ) : next ? (
                      <NextPhrase next={next} short />
                    ) : (
                      <Time at={sent} short prefix="Sent " />
                    )}
                  </span>
                }
                snippet={r.match && <MatchExcerpt match={r.match} />}
                fact={
                  <>
                    {r.score !== null && <FitFact value={r.score} threshold={thresholdOf(r.rubric, summary)} />}
                    {timing}
                  </>
                }
              />
            </Fragment>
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
      {list}
    </ListDetail>
  );
}
