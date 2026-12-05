import { useQuery } from "@tanstack/react-query";
import { Command, defaultFilter } from "cmdk";
import { Dialog as D } from "radix-ui";
import { ArrowRight, Check, Mail, Monitor, Moon, Plus, Radar, RefreshCw, Search, Sun, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { ListView, Summary } from "../../../src/api-types";
import { api, refreshAll, useSummary } from "../../lib/api";
import { navigate } from "../../lib/router";
import { setTheme, useTheme } from "../../lib/theme";
import { CompanyMark, Count, Kbd, ScoreBadge, useReturnFocus } from "../ui";
import { NAV, type NavItem } from "./nav";
import { useShell } from "./state";

const queuePath = (view: ListView) => (view === "held" || view === "rejected" ? `archive/${view}` : view);
const SEARCHED = [
  ["applications", "Applications"],
  ["pipeline", "Pipeline"],
  ["review", "Review"],
  ["held", "Archive — Held"],
  ["rejected", "Archive — Rejected"],
] as const;
const JOB_PREVIEW = 5;

// Keep server-matched jobs and queues visible alongside locally filtered pages and actions.
function paletteFilter(value: string, search: string) {
  if (value.startsWith("queue:")) return 1.2;
  if (value.startsWith("job:")) return 1.1;
  return defaultFilter(value, search.trim());
}

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => {
      setV(value);
    }, ms);
    return () => {
      clearTimeout(t);
    };
  }, [value, ms]);
  return v;
}

function Item({ onSelect, icon, children, hint, value }: { onSelect: () => void; icon: ReactNode; children: ReactNode; hint?: ReactNode; value: string }) {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className="flex min-h-9 cursor-pointer items-center gap-3 rounded-md px-2.5 text-sm text-fg outline-none select-none data-[selected=true]:bg-muted touch:min-h-11 touch:py-1.5"
    >
      <span aria-hidden className="flex size-6 shrink-0 items-center justify-center [&>svg]:size-4 [&>svg]:text-fg-subtle">
        {icon}
      </span>
      <span className="pane-body min-w-0 flex-1">{children}</span>
      {hint && <span className="shrink-0 text-xs text-fg-subtle">{hint}</span>}
    </Command.Item>
  );
}

function GoHint({ item, summary }: { item: NavItem; summary: Summary | undefined }) {
  const badge = summary && item.badge?.(summary);
  if (!item.go && !badge?.value) return null;
  return (
    <span className="flex items-center gap-3">
      {badge && <Count value={badge.value} tone={badge.tone} />}
      {item.go && (
        <span className="flex items-center gap-1 touch:hidden">
          <Kbd>G</Kbd>
          <Kbd>{item.go.toUpperCase()}</Kbd>
        </span>
      )}
    </span>
  );
}

const groupClass =
  "[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-fg-subtle";

export function CommandPalette() {
  const { paletteOpen, setPaletteOpen, setAddOpen } = useShell();
  const [q, setQ] = useState("");
  const { data: summary } = useSummary();
  const search = q.trim();
  const term = useDebounced(search, 160);
  const current = search.length >= 2 && search === term;
  const { data, isPending, isError } = useQuery({
    queryKey: ["search", term],
    enabled: paletteOpen && current,
    queryFn: () =>
      Promise.all(
        SEARCHED.map(async ([view, label]) => {
          const { rows, total } = await api.list({ view, q: term, limit: JOB_PREVIEW });
          return { view, label, rows, total };
        }),
      ),
  });
  const lists = current ? data : undefined;
  const theme = useTheme();
  const searching = search.length >= 2 && (!current || isPending);
  const jobs = lists
    ? (() => {
        const picked: { view: ListView; label: string; row: (typeof lists)[number]["rows"][number] }[] = [];
        for (let i = 0; i < JOB_PREVIEW && picked.length < JOB_PREVIEW; i++) {
          for (const list of lists) {
            const row = list.rows[i];
            if (row && picked.length < JOB_PREVIEW) picked.push({ view: list.view, label: list.label, row });
          }
        }
        return picked;
      })()
    : undefined;
  const queues = lists && lists.reduce((total, list) => total + list.total, 0) > JOB_PREVIEW ? lists.filter(list => list.total > 0) : [];
  const query = new URLSearchParams({ q: term });
  const focus = useReturnFocus();
  const close = () => {
    setPaletteOpen(false);
    setQ("");
  };
  const go = (to: string) => {
    close();
    navigate(to);
  };
  const run = (what: "scan" | "track" | "discover", done: string) => {
    close();
    api.run(what).then(
      () => {
        toast.success(done);
        void refreshAll();
      },
      (err: unknown) => {
        toast.error(err instanceof Error ? err.message : "Could not run action.");
      },
    );
  };
  return (
    <D.Root
      open={paletteOpen}
      onOpenChange={o => {
        if (!o) close();
        else setPaletteOpen(true);
      }}
    >
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 animate-in bg-overlay backdrop-blur-[2px]" />
        <D.Content
          {...focus}
          className="fixed top-[12dvh] left-1/2 z-50 w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 animate-pop overflow-hidden rounded-xl border border-border bg-surface shadow-lg outline-none"
        >
          <D.Title className="sr-only">Search and commands</D.Title>
          <D.Description className="sr-only">Search jobs and pages, or run a command</D.Description>
          <Command label="Search and commands" filter={paletteFilter} loop>
            <div className="flex items-center gap-3 border-b border-border px-4">
              <span className="flex size-6 shrink-0 items-center justify-center">
                <Search aria-hidden className="size-4 text-fg-subtle" />
              </span>
              <Command.Input
                value={q}
                onValueChange={setQ}
                placeholder="Search jobs, companies, pages…"
                className="h-12 flex-1 bg-transparent text-base text-fg outline-none placeholder:text-fg-subtle touch:text-lg"
              />
              {searching && (
                <span role="status" className="shrink-0 text-xs text-fg-subtle">
                  Searching…
                </span>
              )}
              {q && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setQ("");
                  }}
                  className="flex size-7 shrink-0 items-center justify-center rounded-md text-fg-subtle hover:bg-subtle hover:text-fg"
                >
                  <X aria-hidden className="size-4" />
                </button>
              )}
            </div>
            <Command.List className="max-h-[min(60dvh,420px)] overflow-y-auto p-1.5">
              {!searching && (
                <Command.Empty className="px-3 py-8 text-center text-sm text-fg-muted">
                  {search.length < 2 ? "Keep typing to search jobs." : isError ? "Could not search jobs." : "No matches."}
                </Command.Empty>
              )}
              {!!queues.length && (
                <Command.Group heading="Search in queues" className={groupClass}>
                  {queues.map(({ view, label, total }) => (
                    <Item
                      key={view}
                      value={`queue:${view}`}
                      onSelect={() => {
                        go(`${queuePath(view)}?${query}`);
                      }}
                      icon={<ArrowRight />}
                      hint={
                        <span className="tabular">
                          {total.toLocaleString()}
                          <span className="sr-only"> matching {total === 1 ? "job" : "jobs"}</span>
                        </span>
                      }
                    >
                      {label}
                    </Item>
                  ))}
                </Command.Group>
              )}
              {!!jobs?.length && (
                <Command.Group heading="Jobs" className={groupClass}>
                  {jobs.map(({ row, view, label }) => (
                    <Item
                      key={row.id}
                      value={`job:${row.id}`}
                      onSelect={() => {
                        go(`${queuePath(view)}/${row.id}`);
                      }}
                      icon={<CompanyMark name={row.company} size="sm" />}
                      hint={row.score !== null ? <ScoreBadge value={row.score} /> : undefined}
                    >
                      <span className="block py-1">
                        <span className="block font-medium text-fg">{row.title}</span>
                        <span className="pane-caption block">
                          {row.company} · {label}
                        </span>
                      </span>
                    </Item>
                  ))}
                </Command.Group>
              )}
              <Command.Group heading="Actions" className={groupClass}>
                <Item
                  value="add a posting url"
                  icon={<Plus />}
                  onSelect={() => {
                    close();
                    setAddOpen(true);
                  }}
                >
                  Add a posting
                </Item>
                <Item
                  value="scan job boards now"
                  icon={<RefreshCw />}
                  onSelect={() => {
                    run("scan", "Scan started");
                  }}
                >
                  Scan job boards now
                </Item>
                <Item
                  value="check mail for replies inbox"
                  icon={<Mail />}
                  onSelect={() => {
                    run("track", "Checking mail");
                  }}
                >
                  Check mail for replies
                </Item>
                <Item
                  value="find new companies to watch discover"
                  icon={<Radar />}
                  onSelect={() => {
                    run("discover", "Looking for new companies");
                  }}
                >
                  Find new companies to watch
                </Item>
              </Command.Group>
              <Command.Group heading="Go to" className={groupClass}>
                {NAV.map(n => (
                  <Item
                    key={n.page}
                    value={`go ${n.label} ${n.page} ${n.aliases ?? ""}`}
                    icon={<n.icon strokeWidth={1.75} />}
                    onSelect={() => {
                      go(n.page);
                    }}
                    hint={<GoHint item={n} summary={summary} />}
                  >
                    {n.label}
                  </Item>
                ))}
              </Command.Group>
              <Command.Group heading="Theme" className={groupClass}>
                {(
                  [
                    ["light", "Light theme", Sun],
                    ["dark", "Dark theme", Moon],
                    ["system", "System theme", Monitor],
                  ] as const
                ).map(([t, label, Icon]) => (
                  <Item
                    key={t}
                    value={`theme ${label}`}
                    icon={<Icon />}
                    hint={theme === t ? <Check aria-hidden className="size-3.5 text-accent-text" /> : undefined}
                    onSelect={() => {
                      setTheme(t);
                      close();
                    }}
                  >
                    {label}
                  </Item>
                ))}
              </Command.Group>
            </Command.List>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
