import { ExternalLink, ListFilter, ShieldCheck } from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import type { BlockerCause, ListedBlocker } from "../../../src/blockers";
import {
  Button,
  Clamp,
  CompanyMark,
  EmptyState,
  JobStatus,
  Linkified,
  ListIcon,
  ListRow,
  ListGroup,
  Pagination,
  ScoreBadge,
  SearchInput,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  SkeletonRows,
  Tooltip,
  Workspace,
} from "../../components/ui";
import { NoMatch } from "../../components/list";
import { useBlockers } from "../../lib/api";
import { dayLabel, num, plural } from "../../lib/format";
import { useHotkeys } from "../../lib/hotkeys";
import { CAUSE } from "../../lib/labels";
import { cn } from "../../lib/cn";
import { PARKED, type Status } from "../../../src/status";
import { href, setParams, useRoute } from "../../lib/router";
import { activityBar, Clock, Fold, JobLink, type ActivityHead } from "./parts";

const PAGE = 50;
const isCause = (c: string | null): c is BlockerCause => !!c && c in CAUSE;
const gist = (b: ListedBlocker) =>
  b.detail.replace(new RegExp(`\\b${b.job_id}\\b`, "g"), "…").replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "…");

const STUCK: readonly Status[] = [...PARKED, "failed"];
const isStuck = (b: ListedBlocker) => STUCK.includes(b.status);
const SHOW = { stuck: "Still stuck", resolved: "Resolved", all: "All" } as const;
type Show = keyof typeof SHOW;
const isShow = (v: string | null): v is Show => !!v && v in SHOW;

function Row({ run, dim }: { run: readonly ListedBlocker[]; dim: boolean }) {
  const b = run[0];
  if (!b) return null;
  const many = run.some(x => x.job_id !== b.job_id);
  const again = !many && run.length > 1;
  const faded = dim && run.every(x => !isStuck(x));
  const status = run.every(x => x.status === b.status) && <JobStatus status={b.status} className="shrink-0" />;
  return (
    <ListRow
      lead={many ? <ListIcon icon={num(run.length)} /> : <CompanyMark name={b.company} />}
      titleClassName={cn(faded && "font-normal text-fg-muted", "[overflow-wrap:anywhere]")}
      title={
        many ? (
          <span>{plural(run.length, "blocker")}</span>
        ) : (
          <a href={href("job", b.job_id)} className="block hover:underline hover:underline-offset-2 touch:-my-2 touch:py-2">
            {b.title}
          </a>
        )
      }
      secondary={many ? undefined : b.company}
      gist={
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <span className={cn("font-medium", faded ? "text-fg-muted" : "text-fg")}>{CAUSE[b.cause]}</span>
          {status}
          {again && <span className="text-fg-muted">{`Stopped ${num(run.length)} times`}</span>}
        </div>
      }
      snippet={
        <div className="flex min-w-0 flex-col gap-2">
          {b.detail && (
            <Clamp lines={2} className="pane-caption whitespace-pre-line [overflow-wrap:anywhere]">
              <Linkified text={b.detail} />
            </Clamp>
          )}
          {many && (
            <Fold label={`Jobs (${run.length})`}>
              <div className="flex flex-col gap-1 py-0.5">
                {run.map(x => (
                  <JobLink key={x.id} job={{ id: x.job_id, company: x.company, title: x.title }} />
                ))}
              </div>
            </Fold>
          )}
          {again && (
            <Fold label={`Earlier stops (${run.length - 1})`}>
              <div className="pane-caption flex flex-col gap-2 py-0.5">
                {run.slice(1).map(x => (
                  <p key={x.id} className="flex flex-col gap-0.5">
                    <span className="text-fg-subtle">
                      <Clock at={x.at} />
                      {x.cause !== b.cause && <span className="ml-2 font-medium text-fg">{CAUSE[x.cause]}</span>}
                    </span>
                    <span className="whitespace-pre-line [overflow-wrap:anywhere]">
                      <Linkified text={x.detail} />
                    </span>
                  </p>
                ))}
              </div>
            </Fold>
          )}
        </div>
      }
      fact={
        <>
          {!many && b.score !== null && <ScoreBadge value={b.score} />}
          <span className="flex items-center gap-1">
            {!many && (
              <Tooltip content="Open the posting">
                <Button
                  asChild
                  variant="ghost"
                  size="icon-sm"
                  className="-my-1 text-fg-subtle opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 touch:-my-2 touch:opacity-100"
                >
                  <a href={b.url} target="_blank" rel="noopener noreferrer" aria-label={`Open the ${b.company} posting`}>
                    <ExternalLink />
                  </a>
                </Button>
              </Tooltip>
            )}
            <Clock at={b.at} />
          </span>
        </>
      }
    />
  );
}

export function Blockers({ head }: { head: ActivityHead }) {
  const { data, isPending } = useBlockers();
  const { params } = useRoute();
  const raw = params.get("cause"),
    cause = isCause(raw) ? raw : null;
  const rawShow = params.get("show"),
    show: Show = isShow(rawShow) ? rawShow : "stuck";
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const box = useRef<HTMLInputElement>(null);
  useHotkeys([
    {
      key: "/",
      run: () => {
        box.current?.focus();
      },
    },
  ]);

  const all = useMemo(() => data ?? [], [data]);
  const split = useMemo(() => (show === "all" ? all : all.filter(b => isStuck(b) === (show === "stuck"))), [all, show]);
  const counts = useMemo(() => {
    const n = new Map<BlockerCause, number>();
    for (const b of split) n.set(b.cause, (n.get(b.cause) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]);
  }, [split]);
  const shown = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return split.filter(
      b => (!cause || b.cause === cause) && words.every(w => `${b.company} ${b.title} ${CAUSE[b.cause]} ${b.detail}`.toLowerCase().includes(w)),
    );
  }, [split, cause, search]);
  const page = shown.slice(offset, offset + PAGE);

  const rows: ReactNode[] = [];
  let day = "",
    run: ListedBlocker[] = [];
  const flush = () => {
    if (run[0]) rows.push(<Row key={run[0].id} run={run} dim={show === "all"} />);
    run = [];
  };
  for (const b of page) {
    const d = dayLabel(b.at);
    if (d !== day) {
      flush();
      rows.push(<ListGroup key={`d-${d}`} label={d} count={shown.filter(x => dayLabel(x.at) === d).length} />);
      day = d;
    }
    const last = run[0];
    if (last) {
      const sameJob = run.every(x => x.job_id === b.job_id),
        alike =
          last.cause === b.cause && gist(last) === gist(b) && !run.some(x => x.job_id === b.job_id) && (run.length === 1 || run[1]?.job_id !== last.job_id);
      if (!sameJob && !alike) flush();
    }
    run.push(b);
  }
  flush();

  return (
    <Workspace
      bar={activityBar(
        head,
        all.length > 0 || cause || show !== "stuck" ? (
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="secondary"
                size="sm"
                icon={<ListFilter />}
                aria-label={show !== "stuck" || cause ? "Filter blockers, filters active" : "Filter blockers"}
              >
                Filter{show !== "stuck" || cause ? ` (${Number(show !== "stuck") + Number(!!cause)})` : ""}
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto">
              <MenuLabel>Show blockers</MenuLabel>
              {(Object.keys(SHOW) as Show[]).map(k => (
                <MenuItem
                  key={k}
                  role="menuitemradio"
                  aria-checked={k === show}
                  checked={k === show}
                  onSelect={() => {
                    setOffset(0);
                    setParams({ show: k === "stuck" ? null : k, cause: null });
                  }}
                >
                  {SHOW[k]}
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuLabel>Cause</MenuLabel>
              {[null, ...(cause && !counts.some(([c]) => c === cause) ? [cause] : []), ...counts.map(([c]) => c)].map(c => (
                <MenuItem
                  key={c ?? "all"}
                  role="menuitemradio"
                  aria-checked={c === cause}
                  checked={c === cause}
                  onSelect={() => {
                    setOffset(0);
                    setParams({ cause: c });
                  }}
                >
                  {c ? CAUSE[c] : "Any cause"}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        ) : undefined,
        {
          ...(all.length > 0 && {
            search: (
              <SearchInput
                ref={box}
                value={search}
                onValueChange={v => {
                  setSearch(v);
                  setOffset(0);
                }}
                placeholder="Search blockers"
                aria-label="Search blockers"
              />
            ),
          }),
        },
      )}
      footer={shown.length > PAGE && <Pagination variant="footer" noun="blockers" offset={offset} limit={PAGE} total={shown.length} onChange={setOffset} />}
      bodyRole="table"
      bodyLabel="Blockers"
    >
      {isPending ? (
        <SkeletonRows rows={6} />
      ) : !shown.length ? (
        show === "stuck" && !search && !cause && all.length ? (
          <EmptyState icon={<ShieldCheck />} title="Nothing is stuck right now" description="Earlier stops are under Resolved." className="pt-24" />
        ) : all.length || search || cause || show !== "stuck" ? (
          <NoMatch
            noun="blockers"
            q={search}
            filtered={!!cause || show !== "stuck"}
            onClear={() => {
              setSearch("");
              setOffset(0);
              setParams({ cause: null, show: null });
            }}
          />
        ) : (
          <EmptyState
            icon={<ShieldCheck />}
            title="Nothing has been blocked yet"
            description="When an application stops short of being sent, it shows here with the reason."
            className="pt-24"
          />
        )
      ) : (
        rows
      )}
    </Workspace>
  );
}
