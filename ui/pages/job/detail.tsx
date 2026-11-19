import { ArrowUpRight, Building2, ChevronDown, ChevronUp, Clock, Maximize2, MapPin, SearchX, X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { JobDetail as Job } from "../../../src/api-types";
import { Button, CompanyMark, Disclosure, EmptyState, Score, Select, Skeleton, StatusLabel, Time, Tooltip } from "../../components/ui";
import { ApiError, useJob, useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { place } from "../../lib/format";
import { useHotkeys } from "../../lib/hotkeys";
import { href } from "../../lib/router";
import { useJobActions } from "./actions";
import { Activity } from "./activity";
import { DecisionBar, DecisionCard, useDecision, useDecisionKeys } from "./decision";
import { Fit } from "./fit";
import { InterviewPrep } from "./interview";
import { SENT } from "../../../src/status";
import { decisionOf, fitLeads, headerStatus, rubricOf, setAsideOf, thresholdOf, type DecisionKind, type Phase } from "./model";
import { Overview } from "./overview";
import { Posting } from "./posting";
import { NextSteps } from "./process";
import { Resume } from "./resume";

export interface JobDetailProps {
  id: number;
  layout: "panel" | "page";
  onClose?: (() => void) | undefined;
  onActed?: ((action: string) => void) | undefined;
  position?: { index: number; total: number; prev?: (() => void) | undefined; next?: (() => void) | undefined } | undefined;
}

const VIEWS = [
  { value: "decision", label: "Decision" },
  { value: "fit", label: "Fit" },
  { value: "resume", label: "Resume" },
  { value: "posting", label: "Posting" },
  { value: "activity", label: "Activity" },
] as const;
type View = (typeof VIEWS)[number]["value"];

let actedAt = 0;
const markActed = () => {
  actedAt = Date.now();
};

function Fact({ icon, children, title }: { icon: ReactNode; children: ReactNode; title?: string | undefined }) {
  return (
    <span title={title} className="inline-flex min-w-0 items-center gap-1.5 [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-fg-subtle">
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

const STATED: readonly (DecisionKind | null)[] = ["process", "held", "rejected", "skipped", null];

function Header({ job, kind, threshold, onScore }: { job: Job; kind: DecisionKind | null; threshold: number | null; onScore: () => void }) {
  const status = headerStatus(job);
  const others = job.siblings.length;
  const sentThere = job.siblings.filter(s => SENT.includes(s.status)).length;
  const aside = job.status === "held" || job.status === "rejected" ? setAsideOf(job) : null;
  const fit = threshold != null ? `Fit score, needs ${threshold}` : "Fit score";
  const label = job.score != null ? `Fit ${job.score}, open Fit details` : undefined;
  const merged = aside?.label.toLowerCase().startsWith(status.label.toLowerCase()) ? aside : null;
  const shown = merged?.label ?? (aside ? `${status.label}: ${aside.label}` : status.label);
  const stated = STATED.includes(kind);
  const big = fitLeads(kind);
  const needs = big && threshold != null;
  return (
    <header className="@container">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <a
            href={job.url}
            target="_blank"
            rel="noopener noreferrer"
            className="group inline-flex max-w-full items-center gap-1 text-sm font-medium text-fg-muted hover:text-fg touch:-my-1.5 touch:py-1.5"
            title="Open the original posting"
          >
            <span className="truncate">{job.company}</span>
            <ArrowUpRight className="size-3.5 shrink-0 text-fg-subtle group-hover:text-fg" />
          </a>
          <h1 className="mt-1 text-2xl font-semibold tracking-[-0.015em] text-balance break-words text-fg">{job.title}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-fg-muted @xl:mt-3 @xl:gap-y-1.5">
            {stated && <StatusLabel tone={status.tone} label={shown} pulse={status.pulse} className="text-fg @xl:hidden" />}
            {job.score != null && (
              <button
                type="button"
                onClick={onScore}
                title={fit}
                aria-label={label}
                className={cn("inline-flex items-baseline gap-1.5 rounded-md outline-offset-2 hover:text-fg touch:-my-1.5 touch:py-1.5", big && "@xl:hidden")}
              >
                Fit
                <Score value={job.score} threshold={threshold} className="text-base" />
                {needs && <span className="text-fg-muted">needs {threshold}</span>}
              </button>
            )}
            {job.location && (
              <Fact icon={<MapPin />} title={job.location}>
                {place(job.location)}
              </Fact>
            )}
            {job.submitted_at && (
              <Fact icon={<Clock />}>
                <Time at={job.submitted_at} prefix={status.label === "Applied" ? "" : "Applied "} />
              </Fact>
            )}
            {sentThere > 0 ? (
              <span className="text-warning-text">
                <Fact icon={<Building2 />}>
                  Applied to {sentThere} other {sentThere === 1 ? "role" : "roles"} here
                </Fact>
              </span>
            ) : (
              others > 0 && (
                <span className="hidden min-w-0 @xl:contents">
                  <Fact icon={<Building2 />}>
                    +{others} {others === 1 ? "role" : "roles"} here
                  </Fact>
                </span>
              )
            )}
          </div>
          {aside?.detail && <p className="mt-2 text-sm text-fg-muted">{aside.detail}</p>}
        </div>
        {(stated || (big && job.score != null)) && (
          <div className="hidden shrink-0 flex-col items-end gap-3 @xl:flex">
            {stated && <StatusLabel tone={status.tone} label={shown} pulse={status.pulse} className="text-fg" />}
            {big && job.score != null && (
              <Tooltip content={fit}>
                <button type="button" onClick={onScore} className="flex flex-col items-end gap-1 rounded-md outline-offset-4" aria-label={label}>
                  <Score value={job.score} threshold={threshold} size="lg" className="items-end" />
                  {threshold != null && <span className="text-xs text-fg-muted">needs {threshold}</span>}
                </button>
              </Tooltip>
            )}
          </div>
        )}
      </div>
    </header>
  );
}

function HeaderSkeleton() {
  return (
    <div className="flex items-start gap-4">
      <div className="flex-1 space-y-3">
        <Skeleton className="h-3.5 w-32" />
        <Skeleton className="h-6 w-3/5" />
        <Skeleton className="h-3.5 w-2/5" />
      </div>
      <Skeleton className="h-8 w-12" />
    </div>
  );
}

function PanelBar({ job, position, onClose, condensed }: Pick<JobDetailProps, "position" | "onClose"> & { job: Job | undefined; condensed: boolean }) {
  return (
    <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2 sm:px-3">
      {position && (
        <>
          <Tooltip content="Previous" shortcut="K">
            <Button variant="ghost" size="icon-sm" aria-label="Previous job" disabled={!position.prev} onClick={position.prev}>
              <ChevronUp />
            </Button>
          </Tooltip>
          <Tooltip content="Next" shortcut="J">
            <Button variant="ghost" size="icon-sm" aria-label="Next job" disabled={!position.next} onClick={position.next}>
              <ChevronDown />
            </Button>
          </Tooltip>
          <span className="tabular ml-1 text-sm whitespace-nowrap text-fg-muted">
            {(position.index + 1).toLocaleString()} <span className="text-fg-subtle">of</span> {position.total.toLocaleString()}
          </span>
        </>
      )}
      <div
        className={cn("ml-3 flex min-w-0 flex-1 items-center gap-2 transition-opacity duration-150", condensed && job ? "opacity-100" : "opacity-0")}
        aria-hidden={!condensed}
      >
        {job && (
          <>
            <CompanyMark name={job.company} size="sm" />
            <span className="truncate text-sm font-medium text-fg">{job.title}</span>
          </>
        )}
      </div>
      {job && (
        <Tooltip content="Open as a page">
          <Button asChild variant="ghost" size="icon-sm">
            <a href={href("job", job.id)} aria-label="Open as a page">
              <Maximize2 />
            </a>
          </Button>
        </Tooltip>
      )}
      {onClose && (
        <Tooltip content="Close" shortcut="Esc">
          <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
            <X />
          </Button>
        </Tooltip>
      )}
    </div>
  );
}

function Body({ job, kind, layout, onActed }: { job: Job; kind: DecisionKind | null; layout: JobDetailProps["layout"]; onActed: JobDetailProps["onActed"] }) {
  const { data: summary } = useSummary();
  const targets = summary?.targets ?? { holdBack: true, describe: "" };
  const phase: Phase = rubricOf(job, !!targets.describe);
  const threshold = thresholdOf(phase, summary);
  const actions = useJobActions(job, action => {
    markActed();
    onActed?.(action);
  });
  const [view, open] = useState<View>("decision");
  const { decision, dialogs } = useDecision(job, kind, actions);
  useDecisionKeys(decision, actions.busy);
  useHotkeys(
    VIEWS.map(({ value }, i) => ({
      key: String(i + 1),
      run: () => {
        open(value);
      },
    })),
  );

  const [settling, setSettling] = useState(() => Date.now() - actedAt < 1500);
  useEffect(() => {
    if (!settling) return;
    const t = setTimeout(() => {
      setSettling(false);
    }, 600);
    return () => {
      clearTimeout(t);
    };
  }, [settling]);

  const panel = layout === "panel";
  const pad = "px-4 sm:px-6";
  const measure = "lg:max-w-3xl";
  const card =
    decision?.placement === "card" ? (
      <DecisionCard d={decision} job={job} busy={actions.busy} />
    ) : kind === "process" ? (
      <NextSteps job={job} a={actions} />
    ) : null;
  const bar = decision?.placement === "bar" ? decision : null;

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", settling && "pointer-events-none")}>
      <div className={cn("flex-1", panel && "min-h-0 overflow-y-auto overscroll-contain")} data-job-scroll>
        <div className={cn("pt-4 sm:pt-6", pad)}>
          <div className={measure}>
            <Header
              job={job}
              kind={kind}
              threshold={threshold}
              onScore={() => {
                open("fit");
              }}
            />
          </div>
        </div>
        <div className={cn("sticky z-10 mt-4 border-b border-border bg-[var(--job-bg)] py-2", panel ? "top-0" : "top-12 lg:top-[calc(3rem+1px)]", pad)}>
          <div className={measure}>
            <Select value={view} onValueChange={open} options={VIEWS} prefix="Job details:" aria-label="Job details" />
          </div>
        </div>
        {card && (
          <div hidden={view !== "decision"} className={cn("border-b border-border bg-subtle py-4 sm:py-5", pad)}>
            <div className={measure}>{card}</div>
          </div>
        )}
        <div className={cn("pt-5 pb-8", pad)}>
          <div className={cn("@container", measure)}>
            {view === "decision" && (
              <div className="flex flex-col gap-5">
                <InterviewPrep job={job} />
                {card ? (
                  (job.score != null || job.rationale || job.concerns || job.checklist) && (
                    <Disclosure summary="Assessment summary">
                      <Overview job={job} phase={phase} targets={targets} />
                    </Disclosure>
                  )
                ) : (
                  <Overview job={job} phase={phase} targets={targets} />
                )}
              </div>
            )}
            {view === "fit" && <Fit job={job} phase={phase} targets={targets} threshold={threshold} />}
            {view === "resume" && <Resume job={job} />}
            {view === "posting" && <Posting job={job} />}
            {view === "activity" && <Activity job={job} />}
          </div>
        </div>
      </div>
      {bar && <DecisionBar d={bar} busy={actions.busy} docked={!panel} />}
      {dialogs}
    </div>
  );
}

export function JobDetail({ id, layout, onClose, onActed, position }: JobDetailProps) {
  const { data: job, error } = useJob(id);
  const panel = layout === "panel";
  const [condensed, setCondensed] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useHotkeys([onClose && { key: "Escape", run: onClose }]);

  const loaded = job?.id === id;
  const kind = loaded ? decisionOf(job) : null;
  useEffect(() => {
    const scroller = root.current?.querySelector<HTMLElement>("[data-job-scroll]");
    if (!panel || !scroller) return;
    scroller.scrollTo({ top: 0 });
    const on = () => {
      setCondensed(scroller.scrollTop > 96);
    };
    on();
    scroller.addEventListener("scroll", on, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", on);
    };
  }, [panel, id, loaded]);

  const content =
    error instanceof ApiError && error.status === 404 ? (
      <EmptyState icon={<SearchX />} title="This job no longer exists" description="It may have been removed by a cleanup." />
    ) : !job || !loaded ? (
      <div className="flex flex-col gap-8 px-4 pt-6 sm:px-6">
        <HeaderSkeleton />
        <Skeleton className="h-9 w-full" />
        <div className="space-y-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-11/12" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      </div>
    ) : (
      <Body key={`${job.id}:${kind ?? ""}`} kind={kind} job={job} layout={layout} onActed={onActed} />
    );

  return (
    <div
      ref={root}
      style={{ "--job-bg": "var(--surface)" } as CSSProperties}
      className={cn("flex flex-col", panel ? "h-full min-h-0 bg-[var(--job-bg)]" : "flex-1")}
      data-job={id}
    >
      {panel && <PanelBar job={loaded ? job : undefined} position={position} onClose={onClose} condensed={condensed} />}
      {content}
    </div>
  );
}
