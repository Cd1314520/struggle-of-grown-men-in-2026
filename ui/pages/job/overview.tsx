import { CircleHelp, Info } from "lucide-react";
import type { JobDetail } from "../../../src/api-types";
import { SENT } from "../../../src/status";
import { Callout, Clamp, Disclosure } from "../../components/ui";
import { cap } from "../../lib/format";
import { risksOf, setAsideOf } from "./model";

function needsYou(job: JobDetail) {
  if (job.status !== "awaiting_approval" || !job.note || !/^needs your review:/i.test(job.note)) return null;
  const why = job.note
    .replace(/^needs your review:\s*/i, "")
    .replace(/^the posting does not settle:/i, "the posting doesn't settle:")
    .replace(/\bthis employer\b/i, job.company)
    .trim();
  return why ? cap(why) : null;
}

export function AssessmentNotes({ rationale, concerns, score }: Pick<JobDetail, "rationale" | "concerns"> & { score?: number | null }) {
  const risks = risksOf(concerns);
  if (!rationale && !risks.length && score == null) return null;
  return (
    <section className="flex flex-col gap-2 [overflow-wrap:anywhere]">
      <h2 className="pane-heading">{score == null ? "Assessment summary" : `Fit: ${score}/100`}</h2>
      {rationale && (
        <Clamp lines={4} className="pane-body">
          {rationale}
        </Clamp>
      )}
      {risks.length > 0 && (
        <Disclosure summary={`Concerns (${risks.length})`} inset={false}>
          <ul className="pane-body list-disc space-y-2 pl-5 marker:text-fg-subtle">
            {risks.map((risk, i) => (
              <li key={`${i}-${risk}`}>{risk}</li>
            ))}
          </ul>
        </Disclosure>
      )}
    </section>
  );
}

export function Overview({ job }: { job: JobDetail }) {
  if (job.status === "held" || job.status === "rejected") {
    const reason = setAsideOf(job);
    if (!reason) return null;
    return (
      <div className="space-y-1 [overflow-wrap:anywhere]">
        {job.status === "rejected" && reason.label.toLowerCase() !== "rejected" && <p className="pane-body font-medium">{reason.label}</p>}
        {reason.detail && <p className="pane-caption">{reason.detail}</p>}
      </div>
    );
  }
  if (job.status !== "awaiting_approval") return job.score == null && !job.checklist ? <p className="pane-caption">Not assessed yet.</p> : null;

  const why = needsYou(job);
  const applied = why && /already applying/i.test(why) ? 0 : job.siblings.filter(s => SENT.includes(s.status)).length;
  return (
    <div className="flex flex-col gap-5 [overflow-wrap:anywhere]">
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
      <AssessmentNotes rationale={job.rationale} concerns={job.concerns} score={job.score} />
    </div>
  );
}
