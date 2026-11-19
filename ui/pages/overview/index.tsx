import { useQuery } from "@tanstack/react-query";
import { ArrowRight, BarChart3, CalendarDays, Plus } from "lucide-react";
import { useState, type SyntheticEvent } from "react";
import type { Summary } from "../../../src/api-types";
import { shellActions } from "../../components/shell/state";
import { Button, ListIcon, ListRow, Workspace } from "../../components/ui";
import { api, useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { plural } from "../../lib/format";
import { todayActions, type TodayAction } from "./needs-you";
import { Calibration } from "./calibration";
import { Funnel } from "./funnel";
import { Kpis } from "./kpis";
import { Trend } from "./trend";

function Performance({ summary }: { summary: Summary | undefined }) {
  const [open, setOpen] = useState(false);
  const onToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    setOpen(event.currentTarget.open);
  };
  return (
    <details className="border-t border-border" onToggle={onToggle}>
      <summary className="flex min-h-14 cursor-pointer list-none items-center gap-2 px-4 py-3 pane-body font-medium text-fg-muted hover:bg-subtle hover:text-fg marker:hidden sm:px-6">
        <BarChart3 className="size-4" />
        History and trends
        <span aria-hidden className={cn("transition-transform", open && "rotate-90")}>
          ›
        </span>
      </summary>
      {open && (
        <div className="border-t border-border">
          <Kpis summary={summary} />
          <Trend />
          <Funnel />
          <Calibration />
        </div>
      )}
    </details>
  );
}

function ActionLink({ action, primary = false }: { action: TodayAction; primary?: boolean }) {
  const Icon = action.icon;
  if (primary)
    return (
      <section aria-labelledby="next-move-heading" className="mx-4 my-5 rounded-xl border border-accent/20 bg-accent-soft p-4 sm:mx-6 sm:my-6 sm:p-6">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface text-accent-text">
            <Icon className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="next-move-heading" className="pane-heading text-fg">
              {action.label}
            </h2>
            <p className="mt-1 pane-body break-words text-fg-muted [overflow-wrap:anywhere]">{action.description}</p>
            {action.details?.map(detail => (
              <p key={detail} className="mt-1 pane-caption break-words [overflow-wrap:anywhere]">
                {detail}
              </p>
            ))}
            <a
              href={action.href}
              className="mt-4 inline-flex min-h-10 items-center gap-2 rounded-md bg-accent px-3.5 py-2 text-sm font-medium text-accent-fg shadow-xs hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              {action.cta}
              <ArrowRight className="size-4" />
            </a>
          </div>
          {action.count !== undefined && action.count > 1 && !action.details && (
            <span aria-label={`${action.count} items`} className="tabular pane-body rounded-full bg-surface px-2.5 py-1 font-semibold text-fg">
              {action.count.toLocaleString()}
            </span>
          )}
        </div>
      </section>
    );
  return (
    <ListRow
      href={action.href}
      lead={<ListIcon icon={Icon} tone={action.tone} />}
      title={action.label}
      secondary={action.description}
      gist={
        action.details && (
          <div className="space-y-0.5">
            {action.details.map(detail => (
              <span key={detail} className="block break-words whitespace-normal">
                {detail}
              </span>
            ))}
          </div>
        )
      }
      fact={
        <span className="flex items-center gap-1.5">
          {action.count !== undefined && !action.details && <span className="tabular pane-body font-semibold text-fg">{action.count.toLocaleString()}</span>}
          <ArrowRight className="size-4 text-fg-subtle transition-transform group-hover:translate-x-0.5" />
        </span>
      }
      aria-label={`${action.label}${action.details ? `: ${action.details.join(", ")}` : action.count === undefined ? "" : `, ${plural(action.count, "item")}`}: ${action.cta}`}
    />
  );
}

export function OverviewPage() {
  const { data: summary } = useSummary();
  const appQuery = { view: "applications", limit: 1 } as const;
  const {
    data: applications,
    isPending: applicationsPending,
    isError: applicationsError,
  } = useQuery({
    queryKey: ["jobs", appQuery],
    queryFn: () => api.list(appQuery),
  });
  const actions = summary
    ? todayActions(summary, applications?.groups)
    : { work: [] as TodayAction[], system: [] as TodayAction[], radar: [] as TodayAction[] };
  const next = actions.work[0];
  const more = actions.work.slice(1);
  return (
    <Workspace bar={{ title: "Today" }}>
      <div className="min-w-0 flex-1">
        {!summary || applicationsPending ? (
          <div role="status" aria-label="Loading your work" aria-busy="true" className="mx-4 my-6 h-40 animate-pulse rounded-xl bg-subtle sm:mx-6" />
        ) : (
          <>
            {applicationsError && (
              <p role="alert" className="mx-4 my-4 rounded-lg border border-warning/25 bg-warning-soft px-4 py-3 pane-caption text-warning-text sm:mx-6">
                Couldn’t load scheduled application steps.{" "}
                <a href="#applications" className="font-medium underline underline-offset-2">
                  Open Applications
                </a>
                .
              </p>
            )}
            {next ? (
              <ActionLink action={next} primary />
            ) : (
              <div className="mx-4 my-5 rounded-xl border border-border bg-subtle p-4 sm:mx-6 sm:my-6 sm:p-6">
                <h2 className="pane-heading text-fg">You’re caught up</h2>
                <p className="mt-1 max-w-xl pane-caption text-fg-muted">No applications need your attention right now.</p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    icon={<Plus />}
                    onClick={() => {
                      shellActions.setAddOpen(true);
                    }}
                  >
                    Add a posting
                  </Button>
                </div>
              </div>
            )}
            {more.length > 0 && (
              <section aria-labelledby="more-to-do-heading" className="border-t border-border pb-2">
                <h2 id="more-to-do-heading" className="px-4 pt-5 pb-2 pane-heading text-fg-muted sm:px-6">
                  More to do
                </h2>
                <div>
                  {more.map(action => (
                    <ActionLink key={action.href} action={action} />
                  ))}
                </div>
              </section>
            )}
            {actions.radar.length > 0 && (
              <section aria-labelledby="applications-heading" className="border-t border-border pb-2">
                <h2 id="applications-heading" className="flex items-center gap-2 px-4 pt-5 pb-2 pane-heading text-fg-muted sm:px-6">
                  <CalendarDays className="size-4" />
                  Application updates
                </h2>
                <div>
                  {actions.radar.map(action => (
                    <ActionLink key={action.href} action={action} />
                  ))}
                </div>
              </section>
            )}
            {actions.system.length > 0 && (
              <section aria-labelledby="system-heading" className="border-t border-border px-4 py-4 sm:px-6">
                <h2 id="system-heading" className="mb-3 pane-heading text-fg-muted">
                  Setup and connections
                </h2>
                <div className="grid gap-2 sm:grid-cols-2">
                  {actions.system.map(action => {
                    const Icon = action.icon;
                    return (
                      <a
                        key={action.href + action.label}
                        href={action.href}
                        className="group flex min-h-18 gap-3 rounded-lg border border-border p-3 transition-colors hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                      >
                        <span
                          className={cn(
                            "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md",
                            action.tone === "danger" ? "bg-danger-soft text-danger-text" : "bg-warning-soft text-warning-text",
                          )}
                        >
                          <Icon className="size-4" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block pane-heading text-fg [overflow-wrap:anywhere]">{action.label}</span>
                          <span className="mt-0.5 block pane-caption text-fg-muted [overflow-wrap:anywhere]">{action.description}</span>
                        </span>
                        <ArrowRight className="mt-0.5 size-4 shrink-0 text-fg-subtle transition-transform group-hover:translate-x-0.5" />
                      </a>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
      <Performance summary={summary} />
    </Workspace>
  );
}
