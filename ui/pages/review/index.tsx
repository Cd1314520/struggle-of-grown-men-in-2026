import { ArrowRight, Inbox } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { ActiveFilters, ListDetail, ListSortMenu, ListViewMenu, listGroupChoices, NoMatch, useOpenRecord } from "../../components/list";
import { Button, EmptyState, ListGroup, Pagination, SearchInput, SkeletonRows, Workspace } from "../../components/ui";
import { useSummary } from "../../lib/api";
import { plural, unent } from "../../lib/format";
import { useListParams } from "../../lib/list-params";
import { useMedia, WIDE } from "../../lib/media";
import { JobDetail } from "../job/detail";
import { QueueRow } from "./queue-row";
import { thresholdOf } from "../job/model";

const SORTS = [
  { value: "newest", label: "Newest" },
  { value: "score", label: "Best fit" },
  { value: "company", label: "Company" },
] as const;

const SHORT: Record<string, string> = { new: "New", today: "Today", week: "Week", older: "Older" };

export function ReviewPage() {
  const wide = useMedia(WIDE);
  const lp = useListParams();
  const search = useRef<HTMLInputElement>(null);
  const record = useOpenRecord({ base: "review", view: "review", lp, search, autoOpen: wide });
  const { data: list, query } = record;
  const { data: summary } = useSummary();

  if (list?.all === 0) return <AllClear />;

  const rows = record.rows;
  const byAge = !lp.group && (!lp.sort || lp.sort === "newest");
  const byCompany = lp.sort === "company";
  const groups = new Map(list?.groups.map(g => [g.key, g]));
  const showAgeHeadings = new Set(rows.map(job => job.group)).size > 1;
  const groupChoices = listGroupChoices(
    (list?.groups ?? []).map(g => ({ ...g, label: SHORT[g.key] ?? g.label })),
    lp.group,
    "Opened",
    lp.setGroup,
  );
  const sortChoices = {
    label: "Sort",
    value: lp.sort ?? "newest",
    options: SORTS,
    onChange: (value: string) => {
      lp.setSort(value === "newest" ? null : value);
    },
  };

  return (
    <ListDetail
      layout="column"
      label="Open job"
      open={record.panelOpen}
      onListClick={record.onListClick}
      detail={record.panel && <JobDetail key={record.panel.id} layout="panel" {...record.panel} />}
      empty={list?.total ? <EmptyState size="sm" title="No job open" className="h-full" /> : undefined}
    >
      <Workspace
        frame="column"
        aria-label="Jobs to review"
        bodyRole="table"
        bodyLabel="Queue"
        aria-rowcount={list?.total}
        loading={query.isPlaceholderData}
        bar={{
          title: "Review",
          count: list?.all,
          noun: "postings",
          search: (
            <SearchInput
              ref={search}
              value={lp.search}
              onValueChange={lp.setSearch}
              placeholder="Company, role, or skill"
              aria-label="Search jobs by role, skill, company, location, or source"
            />
          ),
          controls: list && (
            <>
              <ListSortMenu sort={sortChoices} compact />
              <ListViewMenu
                lp={lp}
                views={[groupChoices]}
                filters={list.filters}
                selection={lp.group ? (SHORT[lp.group] ?? groups.get(lp.group)?.label ?? lp.group) : undefined}
                compact
                pending={query.isPlaceholderData || lp.search !== lp.q}
                total={query.isPlaceholderData || lp.search !== lp.q ? undefined : list.total}
              />
            </>
          ),
        }}
        notice={
          list && (
            <ActiveFilters
              filters={list.filters}
              active={lp.filters}
              total={query.isPlaceholderData || lp.search !== lp.q ? undefined : list.total}
              q={lp.q}
              onToggle={lp.toggleFilter}
              onClear={lp.clearFilters}
              scope={
                lp.group
                  ? {
                      label: SHORT[lp.group] ?? groups.get(lp.group)?.label ?? lp.group,
                      onClear: () => {
                        lp.setGroup(null);
                      },
                    }
                  : undefined
              }
            />
          )
        }
        footer={list && <Pagination variant="footer" noun="jobs" offset={list.offset} limit={list.limit} total={list.total} onChange={record.setPage} />}
      >
        {!list || query.isPlaceholderData || lp.search !== lp.q ? (
          <SkeletonRows rows={10} />
        ) : rows.length === 0 ? (
          <NoMatch
            noun="jobs"
            q={lp.q}
            filtered={lp.filters.length > 0 || !!lp.group}
            onClear={() => {
              lp.setSearch("");
              lp.clearFilters();
              lp.setGroup(null);
            }}
          />
        ) : (
          rows.map((job, i) => {
            const prev = rows[i - 1],
              next = rows[i + 1];
            const clustered = byCompany && (job.company === prev?.company || job.company === next?.company);
            let heading: ReactNode = null;
            if (byAge && job.group !== prev?.group && showAgeHeadings) {
              const g = groups.get(job.group);
              heading = <ListGroup label={g?.label ?? job.group} count={g?.count} />;
            } else if (clustered && job.company !== prev?.company) heading = <ListGroup label={unent(job.company)} />;
            return (
              <div key={job.id} className="contents">
                {heading}
                <QueueRow
                  job={job}
                  threshold={thresholdOf(job.rubric, summary)}
                  newDays={list.newDays}
                  underCompany={clustered}
                  link={record.rowProps(job.id)}
                />
              </div>
            );
          })
        )}
      </Workspace>
    </ListDetail>
  );
}

function AllClear() {
  const { data: s } = useSummary();
  const a = s?.attention;
  const pipeline = a ? a.confirmSubmit + a.manual + a.coverLetter + a.ambiguous + a.failed + a.blocked : 0;
  const next = [
    a?.questions ? (["#questions", `Answer ${plural(a.questions, "question")}`] as const) : null,
    pipeline ? (["#pipeline", `${plural(pipeline, "application")} in the pipeline need you`] as const) : null,
  ].filter(x => x !== null);
  return (
    <div className="flex min-h-[70dvh] items-center justify-center px-4 lg:min-h-(--app-h)">
      <EmptyState
        icon={<Inbox />}
        title="You're all caught up"
        action={
          next.length > 0 && (
            <div className="flex flex-col items-center gap-2">
              {next.map(([to, label]) => (
                <Button key={to} asChild variant="secondary">
                  <a href={to}>
                    {label}
                    <ArrowRight />
                  </a>
                </Button>
              ))}
            </div>
          )
        }
      />
    </div>
  );
}
