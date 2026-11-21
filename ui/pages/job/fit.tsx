import { Check, CircleHelp, X } from "lucide-react";
import type { JobDetail, Summary } from "../../../src/api-types";
import { Clamp, Disclosure, EmptyState, ScoreBadge, ScoreBar, scoreTone, Section, Subhead } from "../../components/ui";
import { cn } from "../../lib/cn";
import { checklistOf, groupsOf, itemLabel, practiceOf, tally, type Item, type Phase } from "./model";
import { AssessmentNotes } from "./overview";

const MARK = {
  no: <X aria-hidden className="size-4 text-danger-text" />,
  unclear: <CircleHelp aria-hidden className="size-4 text-warning-text" />,
  yes: <Check aria-hidden className="size-4 text-success-text" />,
};

function ItemRow({ item }: { item: Item }) {
  const unsettled = item.required && item.answer === "unclear";
  const weightText = item.required ? (unsettled ? "Must pass · Unsettled" : "Must pass") : `${item.points} / ${item.weight}`;
  return (
    <li className="flex gap-3 py-3">
      <span className="mt-0.5 shrink-0">{MARK[item.answer]}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="pane-body font-medium text-fg" title={item.statement}>
            {itemLabel(item)}
          </p>
          <span
            className={cn(
              "tabular shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium whitespace-nowrap",
              unsettled ? "bg-warning-soft text-warning-text" : "bg-muted/80 text-fg-muted",
            )}
          >
            {weightText}
          </span>
        </div>
        {item.answer !== "yes" && item.statement && <p className="pane-caption mt-0.5">{item.statement}</p>}
        {item.evidence && (
          <Clamp lines={2} className="pane-caption mt-1">
            {item.evidence}
          </Clamp>
        )}
      </div>
    </li>
  );
}

function Passed({ items }: { items: Item[] }) {
  return (
    <Disclosure summary={`Passed ${items.length} must-pass ${items.length === 1 ? "check" : "checks"}`} inset={false} className="py-3">
      <ul className="pane-body flex flex-col gap-1.5 [overflow-wrap:anywhere]">
        {items.map(i => (
          <li key={i.key} className="flex items-start gap-3" title={i.statement}>
            <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-success-text" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="text-fg">{itemLabel(i)}</span>
              {i.evidence && <span className="pane-caption">: {i.evidence}</span>}
            </span>
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}

function Group({ title, items, nested }: { title: string; items: Item[]; nested: boolean }) {
  if (!items.length) return null;
  const rows = items.filter(i => !(i.required && i.answer === "yes")),
    passed = items.filter(i => i.required && i.answer === "yes");
  const list = (
    <div className="border-y border-border">
      {rows.length > 0 && (
        <ul className="divide-y divide-border">
          {rows.map(i => (
            <ItemRow key={i.key} item={i} />
          ))}
        </ul>
      )}
      {passed.length > 0 && (
        <div className={cn(rows.length > 0 && "border-t border-border")}>
          <Passed items={passed} />
        </div>
      )}
    </div>
  );
  if (nested)
    return (
      <div>
        <Subhead count={items.length} className="mb-2">
          {title}
        </Subhead>
        {list}
      </div>
    );
  return (
    <Section title={title} count={items.length}>
      {list}
    </Section>
  );
}

function Checklist({ items, nested = false }: { items: Item[]; nested?: boolean }) {
  const g = groupsOf(items);
  return (
    <div className={nested ? "flex flex-col gap-6" : "flex flex-col gap-8"}>
      <Group title="Missed" items={g.missed} nested={nested} />
      <Group title="Unclear" items={g.unclear} nested={nested} />
      <Group title="Met" items={g.met} nested={nested} />
    </div>
  );
}

function PracticeEvidence({ job, targets }: { job: JobDetail; targets: Summary["targets"] }) {
  const p = practiceOf(job, targets);
  if (!p) return null;
  const reason = p.reason.toLowerCase();
  const repeats = p.rows.some(
    ([, value, evidence]) => reason.includes(value.toLowerCase()) || (!!evidence && reason.includes(evidence.toLowerCase().slice(0, 40))),
  );
  const evidence =
    p.rows.length > 0 ? (
      <div className="flex flex-col gap-3 [overflow-wrap:anywhere]">
        {p.rows.map(([label, value, detail]) => (
          <div key={label} className="flex flex-col gap-0.5">
            <span className="pane-caption">{label}</span>
            <span className="pane-body">{value}</span>
            {detail && <p className="pane-caption">{detail}</p>}
          </div>
        ))}
      </div>
    ) : null;
  const reasonText = !repeats ? <p className="pane-caption [overflow-wrap:anywhere]">{p.reason}</p> : null;
  if (p.qualifies)
    return (
      <Disclosure summary={`Practice eligibility: ${p.verdict}`} inset={false}>
        <div className="flex flex-col gap-3">
          {reasonText}
          {evidence}
        </div>
      </Disclosure>
    );
  return (
    <Section title="Practice eligibility">
      <div className="flex flex-col gap-3">
        <p className="pane-body font-medium">{p.verdict}</p>
        {reasonText}
        {evidence && (
          <Disclosure summary="Evidence" inset={false}>
            {evidence}
          </Disclosure>
        )}
      </div>
    </Section>
  );
}

export function Fit({ job, phase, targets, threshold }: { job: JobDetail; phase: Phase; targets: Summary["targets"]; threshold: number | null }) {
  const items = checklistOf(job);
  const here = items.filter(i => i.phase === phase),
    other = items.filter(i => i.phase !== phase);
  const notes = <AssessmentNotes rationale={job.rationale} concerns={job.concerns} />;
  if (job.score == null && !items.length)
    return (
      <div className="flex flex-col gap-8 [overflow-wrap:anywhere]">
        <div className="flex flex-col gap-3">
          <EmptyState title="Not scored yet" description="The fit assessment appears here once the job is assessed." className="py-6" />
          {threshold != null && (
            <p className="pane-caption">
              Needs {threshold} to meet the {phase} threshold.
            </p>
          )}
        </div>
        {notes}
        <PracticeEvidence job={job} targets={targets} />
      </div>
    );
  const t = tally(here),
    o = tally(other);
  return (
    <div className="flex flex-col gap-6 [overflow-wrap:anywhere]">
      {job.score != null && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-border/80 bg-subtle/60 px-3.5 py-2.5">
          <div className="flex items-center gap-3">
            <div className="tabular flex items-baseline gap-0.5 leading-none">
              <span className={cn("text-lg font-semibold", scoreTone(job.score, threshold))}>{job.score}</span>
              <span className="text-xs font-normal text-fg-subtle">/100</span>
            </div>
            <ScoreBar value={job.score} threshold={threshold} className="w-24" />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-fg-muted">
            {threshold != null && (
              <span className="tabular">
                {phase === "practice" ? "Practice" : "Real"} threshold <span className="font-medium text-fg">{threshold}</span>
              </span>
            )}
            {here.length > 0 && (
              <span className="tabular">
                Checklist <span className="font-medium text-fg">{t.points}</span>/{t.of}
              </span>
            )}
          </div>
        </div>
      )}
      {here.length > 0 && <Checklist items={here} />}
      {other.length > 0 && (
        <Disclosure id="other-rubric" summary={`${phase === "practice" ? "Real" : "Practice"} rubric: ${o.points} of ${o.of} points`} inset={false}>
          <div className="pt-2">
            <Checklist items={other} nested />
          </div>
        </Disclosure>
      )}
      {notes}
      <PracticeEvidence job={job} targets={targets} />
    </div>
  );
}

export function FitFact({ value, threshold }: { value: number | null; threshold: number | null }) {
  return <ScoreBadge value={value} threshold={threshold} />;
}
