import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Plus } from "lucide-react";
import { shellActions } from "../../components/shell/state";
import { Button, Disclosure, ListIcon, ListRow, Workspace } from "../../components/ui";
import { api, useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { plural } from "../../lib/format";
import { todayActions, type TodayAction } from "./needs-you";
import { Calibration } from "./calibration";
import { Funnel } from "./funnel";
import { Kpis } from "./kpis";
import { Trend } from "./trend";

function Performance() {
  return (
    <div className="border-t border-border px-4 py-2 sm:px-6">
      <Disclosure id="overview-analytics" summary="Trends, funnel & calibration" inset={false}>
        <div className="-mx-4 mt-2 border-t border-border sm:-mx-6">
          <Trend />
          <Funnel />
          <Calibration />
        </div>
      </Disclosure>
    </div>
  );
}

function ActionLink({ action, primary = false }: { action: TodayAction; primary?: boolean }) {
  const Icon = action.icon;
  if (primary)
    return (
      <section aria-labelledby="next-move-heading" className="mx-4 my-5 rounded-xl border border-accent/20 bg-accent-soft p-4 sm:mx-6 sm:my-6 sm:p-6">
        <div className="flex min-w-0 items-start gap-3">
          <span aria-hidden className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-raised text-accent-text shadow-xs">
            <Icon className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="next-move-heading" className="pane-heading text-fg">
              {action.label}
            </h2>
            <p className="mt-1 pane-body break-words text-fg-muted [overflow-wrap:anywhere]">{action.description}</p>
            {action.details && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {action.details.map(detail => (
                  <span
                    key={detail}
                    className="inline-flex items-center rounded-md border border-accent/15 bg-surface-raised px-2 py-0.5 text-xs font-medium text-fg-muted"
                  >
                    {detail}
                  </span>
                ))}
              </div>
            )}
            <div className="mt-4">
              <Button asChild variant="primary" size="lg">
                <a href={action.href}>
                  {action.cta}
                  <ArrowRight aria-hidden className="size-4" />
                </a>
              </Button>
            </div>
          </div>
          {action.count !== undefined && action.count > 0 && (
            <span
              aria-label={`${action.count} items`}
              className="tabular inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full border border-accent/15 bg-surface-raised px-2.5 text-xs leading-none font-semibold text-fg"
            >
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
      className="items-center"
      fact={
        <span className="flex items-center gap-2 pt-0">
          {action.count !== undefined && (
            <span className="tabular inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-muted px-2 text-xs leading-none font-semibold text-fg">
              {action.count.toLocaleString()}
            </span>
          )}
          <ArrowRight aria-hidden className="size-4 text-fg-subtle transition-transform group-hover:translate-x-0.5" />
        </span>
      }
      aria-label={`${action.label}${action.details ? `: ${action.details.join(", ")}` : action.count === undefined ? "" : `, ${plural(action.count, "item")}`}: ${action.cta}`}
    />
  );
}

export function OverviewPage() {
  const { data: summary } = useSummary();
  const appQuery = { view: "applications", limit: 1 } as const;
  const { data: applications, isError: applicationsError } = useQuery({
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
      <Kpis summary={summary} />
      <div className="min-w-0 flex-1">
        {!summary ? (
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
                <h2 id="applications-heading" className="px-4 pt-5 pb-2 pane-heading text-fg-muted sm:px-6">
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
      <Performance />
    </Workspace>
  );
}
