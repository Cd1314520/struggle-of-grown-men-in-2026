import { ArrowRight, Inbox, MessageCircleWarning } from "lucide-react";
import { Fragment, useRef } from "react";
import { ActiveFilters, ListDetail, ListViewMenu, NoMatch, useOpenRecord } from "../../components/list";
import { MatchExcerpt } from "../../components/list/match-excerpt";
import type { ListChoiceSet } from "../../components/list/controls";
import { Button, CompanyMark, EmptyState, ListGroup, ListNotice, ListRow, Pagination, SearchInput, SkeletonRows, Time, Workspace } from "../../components/ui";
import { useSummary } from "../../lib/api";
import { plural, unent } from "../../lib/format";
import { STATUS } from "../../lib/labels";
import { useListParams } from "../../lib/list-params";
import { useMedia, WIDE } from "../../lib/media";
import { JobDetail } from "../job/detail";
import { NextLabel, NextPhrase } from "./next-step";

const SORTS = [
  { value: "default", label: "Next step" },
  { value: "sent", label: "Recently sent" },
  { value: "updated", label: "Recently updated" },
  { value: "company", label: "Company" },
];
const EMPTY: Record<string, readonly [title: string, description?: string]> = {
  all: ["No applications sent yet"],
  offer: ["No offers yet", "Mark an application as an offer from its Next steps."],
  your_move: ["Nothing waiting on you"],
  upcoming: ["Nothing booked"],
  waiting: ["Not waiting on anyone"],
  quiet: ["Nothing has gone quiet"],
  no_reply: ["Every application has had a reply"],
  closed: ["Nothing closed"],
};

export function ApplicationsPage() {
  const lp = useListParams();
  const { data: summary } = useSummary();
  const search = useRef<HTMLInputElement>(null);
  const record = useOpenRecord({ base: "applications", view: "applications", lp, search, advance: false });
  const { data, rows } = record;
  const wide = useMedia(WIDE);
  const compact = record.panelOpen && wide;

  const groups = data?.groups ?? [];
  const segment = lp.group ?? "all";
  const headed = !lp.group && !lp.sort && new Set(rows.map(row => row.group)).size > 1;
  const labelOf = new Map(groups.map(g => [g.key, g]));
  const empty = EMPTY[segment];
  const quiet = groups.find(g => g.key === "quiet")?.count ?? 0;
  const groupChoices: ListChoiceSet = {
    label: "Segments",
    value: segment,
    options: [
      { value: "all", label: "All" },
      ...groups.map(g => ({
        value: g.key,
        label: g.label,
        count: g.count,
        tone: g.key === "your_move" || g.key === "quiet" ? ("warning" as const) : undefined,
      })),
    ],
    onChange: value => {
      lp.setGroup(value === "all" ? null : value);
    },
  };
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
        search: (
          <SearchInput
            ref={search}
            value={lp.search}
            onValueChange={lp.setSearch}
            placeholder="Role or skill"
            aria-label="Search applications by role, skill, company, location, or source"
          />
        ),
        controls: data && (
          <ListViewMenu
            lp={lp}
            views={[groupChoices]}
            sort={sortChoices}
            filters={data.filters}
            pending={record.query.isPlaceholderData || lp.search !== lp.q}
            total={record.query.isPlaceholderData || lp.search !== lp.q ? undefined : data.total}
          />
        ),
        actions: wide && !compact && (
          <div className="flex items-center gap-1">
            <Button asChild variant="link" size="sm" className="px-2 touch:px-2">
              <a href="#pipeline">Pipeline</a>
            </Button>
            <Button asChild variant="link" size="sm" className="px-2 touch:px-2">
              <a href="#archive/held">Archive</a>
            </Button>
          </div>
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
                lp.group
                  ? {
                      label: labelOf.get(lp.group)?.label ?? lp.group,
                      onClear: () => {
                        lp.setGroup(null);
                      },
                    }
                  : undefined
              }
            />
            {!compact && segment === "all" && quiet > 0 && !headed && (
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
                    See them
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
          <NoMatch noun="applications" q={lp.q} filtered={lp.filters.length > 0 || !!lp.group} />
        ) : (
          <EmptyState icon={<Inbox />} title={empty?.[0] ?? "Nothing here"} description={empty?.[1]} className="pt-24" />
        )
      ) : (
        rows.map((r, i) => {
          const group = headed && r.group !== rows[i - 1]?.group ? labelOf.get(r.group) : undefined;
          const sent = r.submitted_at ?? r.updated_at;
          const next = r.next;
          const active = next && next.whose !== "them";
          return (
            <Fragment key={r.id}>
              {group && <ListGroup label={group.label} count={group.count} />}
              <ListRow
                {...record.rowProps(r.id)}
                lead={<CompanyMark name={r.company} />}
                title={unent(r.title)}
                secondary={unent(r.company)}
                gist={
                  r.group === "closed" || r.group === "offer" ? (
                    STATUS[r.status][0]
                  ) : active ? (
                    <NextLabel next={next} company={r.company} />
                  ) : next ? (
                    <NextPhrase next={next} short />
                  ) : (
                    <Time at={sent} short prefix="Sent " />
                  )
                }
                snippet={r.match && <MatchExcerpt match={r.match} />}
                fact={active && r.group !== "closed" && r.group !== "offer" && (next.due || next.whose === "upcoming") && <NextPhrase next={next} short />}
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
