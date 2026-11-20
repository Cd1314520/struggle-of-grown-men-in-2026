import { ScrollText } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ActivityItem } from "../../../src/api-types";
import { NoMatch } from "../../components/list";
import { EmptyState, Linkified, ListGroup, ListRow, SearchInput, Select, SkeletonRows, Workspace } from "../../components/ui";
import { cap, dayLabel } from "../../lib/format";
import { useHotkeys } from "../../lib/hotkeys";
import { setParams, useRoute } from "../../lib/router";
import { activityBar, byDay, Clock, JobLink, LoadOlder, useActivityPages, type ActivityHead } from "./parts";

const KINDS = ["step", "tool", "agent", "gate", "user", "auto", "error", "system", "mail", "recheck", "migration"] as const;
const KIND_TEXT: Record<string, string> = { error: "text-danger-text", gate: "text-warning-text", user: "text-accent-text" };
function Entry({ e }: { e: ActivityItem }) {
  return (
    <ListRow
      titleClassName="whitespace-normal [overflow-wrap:anywhere]"
      title={
        <div className="flex min-w-0 flex-col gap-1.5">
          {e.job_id && <JobLink job={{ id: e.job_id, company: e.company, title: e.title }} />}
          <p className="pane-body whitespace-pre-line [overflow-wrap:anywhere]">
            <Linkified fullUrl text={e.message} className={KIND_TEXT[e.kind] ?? ""} />
          </p>
        </div>
      }
      secondary={
        <>
          {cap(e.kind)}
          {e.worker && e.worker !== e.kind && <span className="block">{e.worker}</span>}
        </>
      }
      fact={<Clock at={e.at} />}
    />
  );
}

export function FullLog({ head }: { head: ActivityHead }) {
  const { params } = useRoute();
  const shown = params.get("kind") ?? "";
  const valid = (KINDS as readonly string[]).includes(shown);
  const [search, setSearch] = useState("");
  const box = useRef<HTMLInputElement>(null);
  useHotkeys([
    {
      key: "/",
      run: () => {
        box.current?.focus();
      },
    },
  ]);
  const q = useActivityPages("all", valid ? [shown] : []);
  const allItems = useMemo(() => q.data?.pages.flatMap(p => p.items) ?? [], [q.data]);
  const filtered = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return allItems;
    return allItems.filter(e => words.every(w => `${e.company ?? ""} ${e.title ?? ""} ${e.kind} ${e.worker ?? ""} ${e.message}`.toLowerCase().includes(w)));
  }, [allItems, search]);
  const days = useMemo(() => byDay(filtered, e => dayLabel(e.at)), [filtered]);
  const kind = (
    <Select
      aria-label="Filter by event kind"
      value={valid ? shown : "all"}
      onValueChange={v => {
        setParams({ kind: v === "all" ? null : v });
      }}
      options={[{ value: "all", label: "All kinds" }, ...KINDS.map(k => ({ value: k, label: cap(k) }))]}
    />
  );

  return (
    <Workspace
      bar={activityBar(head, allItems.length > 0 || valid ? kind : undefined, {
        ...(allItems.length > 0 && {
          search: <SearchInput ref={box} value={search} onValueChange={setSearch} placeholder="Search loaded events" aria-label="Search loaded events" />,
        }),
      })}
      footer={allItems.length > 0 && q.hasNextPage && <LoadOlder loading={q.isFetchingNextPage} onLoad={() => void q.fetchNextPage()} />}
      bodyRole="table"
      bodyLabel="Full log"
    >
      {q.isPending ? (
        <SkeletonRows rows={14} />
      ) : !days.length ? (
        search.trim() ? (
          <NoMatch
            noun="events"
            q={search}
            filtered={valid}
            onClear={() => {
              setSearch("");
              if (valid) setParams({ kind: null });
            }}
          />
        ) : (
          <EmptyState
            icon={<ScrollText />}
            title="The log is empty"
            description={valid ? `No ${shown} entries yet.` : "Entries appear as the workers run."}
            className="pt-24"
          />
        )
      ) : (
        days.map((d, i) => (
          <div key={d.day} className="contents">
            <ListGroup label={d.day} count={i < days.length - 1 || !q.hasNextPage ? d.items.length : undefined} />
            {d.items.map(e => (
              <Entry key={e.id} e={e} />
            ))}
          </div>
        ))
      )}
    </Workspace>
  );
}
