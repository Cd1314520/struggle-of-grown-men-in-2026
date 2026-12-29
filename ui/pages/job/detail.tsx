import { ArrowUpRight, ChevronDown, ChevronUp, Maximize2, MapPin, SearchX, X } from "lucide-react";
import { useEffect, useState, type CSSProperties } from "react";
import type { JobDetail as Job } from "../../../src/api-types";
import { Button, EmptyState, NewBadge, ScoreBadge, Segments, Skeleton, StatusDot, Time, Tooltip } from "../../components/ui";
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

function Header({
  job,
  threshold,
  layout,
  onFit,
  onOpenFit,
}: {
  job: Job;
  threshold: number | null;
  layout: JobDetailProps["layout"];
  onFit: boolean;
  onOpenFit: () => void;
}) {
  const status = headerStatus(job);
  const applied = status.label === "Applied";
  const Title = layout === "panel" ? "h2" : "h1";
  return (
    <header className="flex min-w-0 flex-col items-start gap-1.5 [overflow-wrap:anywhere]">
      <div className="flex w-full min-w-0 items-start justify-between gap-3">
        <Title className="pane-title min-w-0 flex-1">{job.title}</Title>
        {job.score !== null &&
          (onFit ? (
            <span className="mt-0.5 inline-flex shrink-0">
              <ScoreBadge value={job.score} threshold={threshold} size="md" />
            </span>
          ) : (
            <button
              type="button"
              onClick={onOpenFit}
              title={threshold != null ? `Fit ${job.score}/100 (threshold ${threshold}) — open Fit breakdown` : `Fit ${job.score}/100 — open Fit breakdown`}
              className="mt-0.5 inline-flex shrink-0 rounded-md transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <ScoreBadge value={job.score} threshold={threshold} size="md" />
            </button>
          ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm">
        <span className="font-medium text-fg">{job.company}</span>
        {job.location && (
          <span className="inline-flex items-center gap-1 text-fg-muted">
            <MapPin aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0">{job.location}</span>
          </span>
        )}
        <a
          href={job.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-0.5 rounded-sm text-accent-text underline-offset-2 hover:underline touch:-my-1.5 touch:py-1.5"
        >
          <span>Original posting</span>
          <ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
        </a>
      </div>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-sm text-fg-muted">
        {!(applied && job.submitted_at) && (
          <p className="flex items-center gap-1.5">
            <StatusDot tone={status.tone} pulse={status.pulse} />
            {status.label}
          </p>
        )}
        {job.submitted_at && (
          <p className="flex items-center gap-1.5">
            {applied && <StatusDot tone={status.tone} />}
            <Time at={job.submitted_at} prefix="Applied " />
          </p>
        )}
        {!job.submitted_at && job.posted_at && (
          <p>
            <Time at={job.posted_at} prefix="Posted " />
          </p>
        )}
        {job.is_new && <NewBadge days={job.newDays} className="mt-0" />}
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
          <span className="tabular ml-1 text-xs whitespace-nowrap text-fg-muted">
            {(position.index + 1).toLocaleString()} <span className="text-fg-subtle">of</span> {position.total.toLocaleString()}
          </span>
        </>
      )}
      <div className="ml-auto flex items-center gap-0.5">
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
  // A second key press meant for the job just acted on must not decide this one, as with the mouse below.
  useDecisionKeys(decision, actions.busy, decisionActive && !settling);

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
  }));

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", settling && "pointer-events-none")}>
      <div className={cn("flex-1", panel && "min-h-0 overflow-y-auto overscroll-contain")}>
        <div className={cn("pt-4 sm:pt-5", pad)}>
          <div className={measure}>
            <Header
              job={job}
              threshold={threshold}
              layout={layout}
              onFit={view === "fit"}
              onOpenFit={() => {
                open("fit");
              }}
            />
          </div>
        </div>
        <div
          className={cn(
            "sticky z-10 mt-3 border-b border-border bg-[var(--job-bg)] py-2",
            panel ? "top-0" : "top-[var(--topbar-h)] lg:top-[calc(3rem+1px)]",
            pad,
          )}
        >
          <div className={measure}>
            <Segments aria-label="Job details" value={view} onValueChange={open} segments={tabSegments} className="-ml-2" />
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
      <Body key={job.id} kind={kind} job={job} layout={layout} onActed={onActed} />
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
