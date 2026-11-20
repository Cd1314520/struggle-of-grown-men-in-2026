import { ArrowUpRight, ChevronDown, ChevronUp, Maximize2, MapPin, SearchX, X } from "lucide-react";
import { useEffect, useState, type CSSProperties } from "react";
import type { JobDetail as Job } from "../../../src/api-types";
import { Button, EmptyState, Score, Segments, Skeleton, StatusDot, Time, Tooltip } from "../../components/ui";
import { ApiError, useJob, useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { useHotkeys } from "../../lib/hotkeys";
import { href } from "../../lib/router";
import { useJobActions } from "./actions";
import { Activity } from "./activity";
import { DecisionBar, DecisionCard, useDecision, useDecisionKeys } from "./decision";
import { Fit } from "./fit";
import { InterviewPrep } from "./interview";
import { decisionOf, headerStatus, rubricOf, thresholdOf, type DecisionKind, type Phase } from "./model";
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
  { value: "decision", label: "Overview" },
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

function Header({ job, threshold, onOpenFit }: { job: Job; threshold: number | null; onOpenFit: () => void }) {
  const status = headerStatus(job);
  const applied = status.label === "Applied";
  return (
    <header className="flex min-w-0 flex-col items-start gap-2 [overflow-wrap:anywhere]">
      <div className="flex w-full min-w-0 items-start justify-between gap-3">
        <h1 className="pane-title min-w-0 flex-1">{job.title}</h1>
        {job.score !== null && (
          <button
            type="button"
            onClick={onOpenFit}
            title={threshold != null ? `Fit ${job.score}/100 (threshold ${threshold}) — open Fit breakdown` : `Fit ${job.score}/100 — open Fit breakdown`}
            className="mt-0.5 inline-flex shrink-0 items-baseline gap-1.5 rounded-md border border-border bg-subtle px-2 py-0.5 text-sm transition-colors hover:border-border-strong hover:bg-muted"
          >
            <span className="text-xs text-fg-muted">Fit</span>
            <Score value={job.score} threshold={threshold} />
          </button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="pane-body font-medium text-fg">{job.company}</span>
        <a
          href={job.url}
          target="_blank"
          rel="noopener noreferrer"
          className="pane-caption inline-flex items-center gap-1 rounded-sm text-accent-text underline-offset-2 hover:underline touch:-my-1.5 touch:py-1.5"
        >
          <span>Original posting</span>
          <ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
        </a>
      </div>
      {job.location && (
        <p className="pane-caption flex items-start gap-1.5">
          <MapPin aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0">{job.location}</span>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {!(applied && job.submitted_at) && (
          <p className="pane-caption flex items-center gap-1.5">
            <StatusDot tone={status.tone} pulse={status.pulse} />
            {status.label}
          </p>
        )}
        {job.submitted_at && (
          <p className="pane-caption flex items-center gap-1.5">
            {applied && <StatusDot tone={status.tone} />}
            <Time at={job.submitted_at} prefix="Applied " />
          </p>
        )}
        {!job.submitted_at && job.posted_at && (
          <p className="pane-caption">
            <Time at={job.posted_at} prefix="Posted " />
          </p>
        )}
      </div>
    </header>
  );
}

function HeaderSkeleton() {
  return (
    <div className="space-y-3">
      <Skeleton className="h-6 w-3/5" />
      <Skeleton className="h-4 w-32" />
      <Skeleton className="h-4 w-2/5" />
    </div>
  );
}

function PanelBar({ id, position, onClose }: Pick<JobDetailProps, "id" | "position" | "onClose">) {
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
      <Tooltip content="Open as a page">
        <Button asChild variant="ghost" size="icon-sm">
          <a href={href("job", id)} aria-label="Open as a page">
            <Maximize2 />
          </a>
        </Button>
      </Tooltip>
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
  const { decision, dialogs, openRedo } = useDecision(job, kind, actions);
  const decisionActive = !(decision?.placement === "card" && view !== "decision");
  useDecisionKeys(decision, actions.busy, decisionActive);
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
  const tabSegments = VIEWS.map(v => ({
    value: v.value,
    label: v.label,
    ...(v.value === "fit" && job.score !== null ? { count: job.score } : {}),
  }));

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", settling && "pointer-events-none")}>
      <div className={cn("flex-1", panel && "min-h-0 overflow-y-auto overscroll-contain")}>
        <div className={cn("pt-4 sm:pt-6", pad)}>
          <div className={measure}>
            <Header
              job={job}
              threshold={threshold}
              onOpenFit={() => {
                open("fit");
              }}
            />
          </div>
        </div>
        <div
          className={cn(
            "sticky z-10 mt-4 border-b border-border bg-[var(--job-bg)] py-2",
            panel ? "top-0" : "top-[calc(3rem+env(safe-area-inset-top))] lg:top-[calc(3rem+1px)]",
            pad,
          )}
        >
          <div className={measure}>
            <Segments aria-label="Job details" value={view} onValueChange={open} segments={tabSegments} />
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
              <div className="flex flex-col gap-6">
                <InterviewPrep job={job} />
                <Overview job={job} threshold={threshold} phase={phase} hasCard={!!card} />
              </div>
            )}
            {view === "fit" && <Fit job={job} phase={phase} targets={targets} threshold={threshold} />}
            {view === "resume" && <Resume job={job} onRedo={kind === "review" && !job.resumeFrozen ? openRedo : undefined} />}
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
  useHotkeys([onClose && { key: "Escape", run: onClose }]);

  const loaded = job?.id === id;
  const kind = loaded ? decisionOf(job) : null;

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
      style={{ "--job-bg": "var(--surface)" } as CSSProperties}
      className={cn("flex flex-col", panel ? "h-full min-h-0 bg-[var(--job-bg)]" : "flex-1")}
      data-job={id}
    >
      {panel && <PanelBar id={id} position={position} onClose={onClose} />}
      {content}
    </div>
  );
}
