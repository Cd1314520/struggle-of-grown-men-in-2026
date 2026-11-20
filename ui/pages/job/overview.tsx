import { CircleHelp, Info } from "lucide-react";
import type { JobDetail } from "../../../src/api-types";
import { SENT } from "../../../src/status";
import { Callout, Clamp, Score } from "../../components/ui";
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
      {score !== undefined && (
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <h2 className="pane-heading flex items-baseline gap-2">
            <span>Fit</span>
            <Score value={score} threshold={threshold ?? null} className="text-base" />
            {score != null && <span className="pane-caption font-normal">/ 100</span>}
          </h2>
          {threshold != null && (
            <span className="pane-caption">
              {phase === "practice" ? "Practice" : "Real"} threshold {threshold}
            </span>
          )}
        </div>
      )}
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
