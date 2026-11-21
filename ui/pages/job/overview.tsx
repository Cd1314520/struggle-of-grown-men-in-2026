import { CircleHelp, Info } from "lucide-react";
import type { JobDetail } from "../../../src/api-types";
import { SENT } from "../../../src/status";
import { Callout, Clamp, ScoreBar, scoreTone } from "../../components/ui";
import { cn } from "../../lib/cn";
import { cap } from "../../lib/format";
import { risksOf, setAsideOf, type Phase } from "./model";

function needsYou(job: JobDetail) {
  if (job.status !== "awaiting_approval" || !job.note || !/^needs your review:/i.test(job.note)) return null;
  const why = job.note
    .replace(/^needs your review:\s*/i, "")
    .replace(/^the posting does not settle:/i, "the posting doesn't settle:")
    .replace(/\bthis employer\b/i, job.company)
    .trim();
  return why ? cap(why) : null;
}

export function AssessmentNotes({
  rationale,
  concerns,
  score,
  threshold,
  phase,
}: Pick<JobDetail, "rationale" | "concerns"> & {
  score?: number | null;
  threshold?: number | null;
  phase?: Phase;
}) {
  const risks = risksOf(concerns);
  if (!rationale && !risks.length && score == null) return null;
  return (
    <section className="flex flex-col gap-3 [overflow-wrap:anywhere]">
      {score !== undefined && score != null && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-border/80 bg-subtle/60 px-3.5 py-2.5">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-medium text-fg-muted">Fit</h2>
            <div className="tabular flex items-baseline gap-0.5 leading-none">
              <span className={cn("text-lg font-semibold", scoreTone(score, threshold ?? null))}>{score}</span>
              <span className="text-xs font-normal text-fg-subtle">/100</span>
            </div>
            <ScoreBar value={score} threshold={threshold ?? null} className="w-24" />
          </div>
          {threshold != null && (
            <span className="tabular text-xs text-fg-muted">
              {phase === "practice" ? "Practice" : "Real"} threshold <span className="font-medium text-fg">{threshold}</span>
            </span>
          )}
        </div>
      )}
      {score !== undefined && score == null && <h2 className="pane-heading">Fit</h2>}
      {score === undefined && <h2 className="pane-heading">Assessment summary</h2>}
      {rationale && (
        <Clamp lines={5} className="pane-body">
          {rationale}
        </Clamp>
      )}
      {risks.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h3 className="pane-caption font-medium text-warning-text">Concerns ({risks.length})</h3>
          <ul className="pane-body list-disc space-y-1.5 pl-5 marker:text-warning-text/70">
            {risks.map((risk, i) => (
              <li key={`${i}-${risk}`}>{risk}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export function Overview({ job, threshold = null, phase, hasCard = false }: { job: JobDetail; threshold?: number | null; phase?: Phase; hasCard?: boolean }) {
  const isSetAside = job.status === "held" || job.status === "rejected" || job.status === "skipped";
  const reason = isSetAside ? setAsideOf(job) : null;
  const why = needsYou(job);
  const applied = !SENT.includes(job.status) && !(why && /already applying/i.test(why)) ? job.siblings.filter(s => SENT.includes(s.status)).length : 0;
  const hasNotes = job.score != null || !!job.rationale || risksOf(job.concerns).length > 0;

  if (!reason && !why && !applied && !hasNotes) {
    if (hasCard) return null;
    return <p className="pane-caption">Not assessed yet.</p>;
  }

  return (
    <div className="flex flex-col gap-5 [overflow-wrap:anywhere]">
      {reason && (
        <div className="space-y-1">
          <p className="pane-body font-medium text-fg">{reason.label}</p>
          {reason.detail && <p className="pane-caption">{reason.detail}</p>}
        </div>
      )}
      {why && (
        <Callout tone="warning" icon={<CircleHelp />}>
          <p className="pane-body">{why}</p>
        </Callout>
      )}
      {applied > 0 && (
        <Callout tone="neutral" icon={<Info />}>
          <p className="pane-body">
            You have applied to {applied} other {applied === 1 ? "role" : "roles"} at this employer.
          </p>
        </Callout>
      )}
      {hasNotes && <AssessmentNotes rationale={job.rationale} concerns={job.concerns} score={job.score} threshold={threshold} {...(phase && { phase })} />}
    </div>
  );
}
