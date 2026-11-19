import { ArrowUpRight, ChevronDown, ChevronUp, Maximize2, MapPin, SearchX, X } from "lucide-react";
import { useEffect, useState, type CSSProperties } from "react";
import type { JobDetail as Job } from "../../../src/api-types";
import { Button, EmptyState, Select, Skeleton, StatusDot, Time, Tooltip } from "../../components/ui";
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

function Header({ job, kind }: { job: Job; kind: DecisionKind | null }) {
  const status = kind === "process" || kind === null ? headerStatus(job) : null;
  const applied = status?.label === "Applied";
  return (
    <header className="flex min-w-0 flex-col items-start gap-2 [overflow-wrap:anywhere]">
      <h1 className="pane-title">{job.title}</h1>
      <a
        href={job.url}
        target="_blank"
        rel="noopener noreferrer"
        className="pane-body group inline-flex max-w-full items-start gap-1.5 rounded-sm text-accent-text underline-offset-2 hover:underline touch:-my-1.5 touch:py-1.5"
        title="Open the original posting"
      >
        <span className="min-w-0">{job.company}</span>
        <ArrowUpRight aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      </a>
      {job.location && (
        <p className="pane-caption flex items-start gap-1.5">
          <MapPin aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0">{job.location}</span>
        </p>
      )}
      {status && !(applied && job.submitted_at) && (
        <p className="pane-caption flex items-start gap-1.5">
          <StatusDot tone={status.tone} pulse={status.pulse} className="mt-1.5" />
          {status.label}
        </p>
      )}
      {job.submitted_at && (
        <p className="pane-caption">
          <Time at={job.submitted_at} prefix="Applied " />
        </p>
      )}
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
      <div className={cn("flex-1", panel && "min-h-0 overflow-y-auto overscroll-contain")}>
        <div className={cn("pt-4 sm:pt-6", pad)}>
          <div className={measure}>
            <Header job={job} kind={kind} />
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
                {!card && <Overview job={job} />}
              </div>
            )}
            {view === "fit" && <Fit job={job} phase={phase} targets={targets} threshold={threshold} includeNotes={kind !== "review"} />}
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
