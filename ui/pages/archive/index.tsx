import { Archive, Ellipsis, RotateCcw } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { ActiveFilters, ListDetail, ListSortMenu, ListViewMenu, NoMatch, useOpenRecord } from "../../components/list";
import type { ListChoiceSet } from "../../components/list/controls";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Pagination,
  SearchInput,
  SkeletonRows,
  Tabs,
  TabsList,
  TabsTrigger,
  Workspace,
} from "../../components/ui";
import { api, refreshAll, useSummary } from "../../lib/api";
import { plural } from "../../lib/format";
import { useListParams } from "../../lib/list-params";
import { useMedia, WIDE } from "../../lib/media";
import { navigate, useRoute } from "../../lib/router";
import { JobDetail } from "../job/detail";
import { thresholdOf } from "../job/model";
import { ArchiveRow } from "./row";

type View = "held" | "rejected";

const SORTS: Record<View, readonly { value: string; label: string }[]> = {
  held: [
    { value: "score", label: "Best fit" },
    { value: "newest", label: "Newest" },
    { value: "company", label: "Company" },
  ],
  rejected: [
    { value: "updated", label: "Recently rejected" },
    { value: "score", label: "Best fit" },
    { value: "company", label: "Company" },
  ],
};

const EMPTY: Record<View, [title: string, description: string]> = {
  held: ["Nothing held", "Jobs kept back by you or by the phase rules collect here."],
  rejected: ["Nothing rejected", "Jobs you turn down, and applications cleared as stuck, collect here."],
};

export function ArchivePage() {
  const { parts, params } = useRoute();
  const view: View = parts[0] === "rejected" ? "rejected" : "held";
  const lp = useListParams();
  const search = useRef<HTMLInputElement>(null);
  const record = useOpenRecord({ base: `archive/${view}`, view, lp, search });
  const { data: list, query } = record;
  const { data: summary } = useSummary();
  const compact = useMedia(WIDE) && record.panelOpen;

  const counts = summary?.counts ?? {};
  const held = counts["held"] ?? 0;
  const rows = record.rows;
  const filters = list?.filters ?? [];
  const sorts = SORTS[view];
  const [emptyTitle, emptyText] = EMPTY[view];
  const tools = list?.all !== 0;
  const sortChoices: ListChoiceSet = {
    label: "Sort",
    value: lp.sort ?? sorts[0]?.value ?? "",
    options: sorts,
    onChange: value => {
      lp.setSort(value === sorts[0]?.value ? null : value);
    },
  };

  const panel = (
    <Tabs
      value={view}
      onValueChange={value => {
        const nextView: View = value === "rejected" ? "rejected" : "held";
        const next = new URLSearchParams(params);
        next.delete("page");
        if (!(nextView === "held" && ["strong", "other"].includes(next.get("group") ?? ""))) next.delete("group");
        if (nextView === "rejected") {
          const supported = next.getAll("filter").filter(filter => filter !== "top" && filter !== "first");
          next.delete("filter");
          for (const filter of supported) next.append("filter", filter);
        }
        if (!SORTS[nextView].some(option => option.value === next.get("sort"))) next.delete("sort");
        const query = next.toString();
        navigate(`archive/${nextView}${query ? `?${query}` : ""}`);
      }}
      className="contents"
    >
      <Workspace
        frame={compact ? "column" : "page"}
        aria-label="Archive"
        bodyRole="table"
        bodyLabel={view === "held" ? "Held jobs" : "Rejected jobs"}
        aria-rowcount={list?.total}
        loading={query.isPlaceholderData}
        bar={{
          title: "Archive",
          tabs: (
            <TabsList variant="bar">
              {(["held", "rejected"] as const).map(v => (
                <TabsTrigger key={v} value={v} count={counts[v] === 0 ? undefined : counts[v]}>
                  {v === "held" ? "Held" : "Rejected"}
                </TabsTrigger>
              ))}
            </TabsList>
          ),
          actions: view === "held" && held > 0 && <ReleaseHeld count={held} />,
          ...(tools && {
            search: (
              <SearchInput
                ref={search}
                value={lp.search}
                onValueChange={lp.setSearch}
                placeholder="Role or skill"
                aria-label={`Search ${view} jobs by role, skill, company, location, source, or reason`}
              />
            ),
            controls: (
              <>
                <ListSortMenu sort={sortChoices} compact={compact} />
                <ListViewMenu
                  lp={lp}
                  filters={filters}
                  pending={query.isPlaceholderData || lp.search !== lp.q}
                  total={query.isPlaceholderData || lp.search !== lp.q ? undefined : list?.total}
                />
              </>
            ),
          }),
        }}
        footer={
          list && !query.isPlaceholderData && lp.search === lp.q ? (
            <Pagination variant="footer" noun="jobs" offset={list.offset} limit={list.limit} total={list.total} onChange={record.setPage} />
          ) : null
        }
        notice={
          list && (
            <ActiveFilters
              filters={filters}
              active={lp.filters}
              total={query.isPlaceholderData || lp.search !== lp.q ? undefined : list.total}
              q={lp.q}
              onToggle={lp.toggleFilter}
              onClear={lp.clearFilters}
              scope={
                view === "held" && lp.group
                  ? {
                      label: list.groups.find(g => g.key === lp.group)?.label ?? lp.group,
                      onClear: () => {
                        lp.setGroup(null);
                      },
                    }
                  : undefined
              }
            />
          )
        }
      >
        {!list || query.isPlaceholderData || lp.search !== lp.q ? (
          <SkeletonRows rows={12} />
        ) : list.all === 0 ? (
          <EmptyState icon={<Archive />} title={emptyTitle} description={emptyText} className="pt-24" />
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
          rows.map(job => (
            <ArchiveRow
              key={job.id}
              job={job}
              threshold={thresholdOf(job.rubric, summary)}
              newDays={list.newDays}
              at={view === "rejected" ? job.updated_at : job.opened_at}
              link={record.rowProps(job.id)}
            />
          ))
        )}
      </Workspace>
    </Tabs>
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

function ReleaseHeld({ count }: { count: number }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <Menu modal={false}>
        <MenuTrigger asChild>
          <Button variant="secondary" size="icon" aria-label="More actions">
            <Ellipsis />
          </Button>
        </MenuTrigger>
        <MenuContent>
          <MenuItem
            icon={<RotateCcw />}
            onSelect={() => {
              setConfirming(true);
            }}
          >
            Release all held jobs…
          </MenuItem>
        </MenuContent>
      </Menu>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Release all held jobs?"
        description={`Send all ${count.toLocaleString()} held jobs back through triage, including target and frontier employers held for the real search and jobs held by the phase rules? Each one is assessed again.`}
        confirm={`Release ${plural(count, "job")}`}
        danger
        onConfirm={() => {
          api.run("release_held").then(
            () => {
              toast.success("Held jobs released");
              void refreshAll();
            },
            () => undefined,
          );
        }}
      />
    </>
  );
}
