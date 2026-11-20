import { Check, CircleHelp, X } from "lucide-react";
import type { JobDetail, Summary } from "../../../src/api-types";
import { Clamp, Disclosure, EmptyState, Score, Section, Subhead } from "../../components/ui";
import { cn } from "../../lib/cn";
import { checklistOf, groupsOf, itemLabel, practiceOf, tally, type Item, type Phase } from "./model";
import { AssessmentNotes } from "./overview";

const MARK = {
  no: <X className="size-4 text-danger-text" />,
  unclear: <CircleHelp className="size-4 text-warning-text" />,
  yes: <Check className="size-4 text-success-text" />,
};

function ItemRow({ item }: { item: Item }) {
  const unsettled = item.required && item.answer === "unclear";
  const weight = (
    <span className={cn("tabular font-medium", unsettled ? "text-warning-text" : "text-fg-muted")}>
      {item.required ? (unsettled ? "Must pass, not settled" : "Must pass") : `${item.points} / ${item.weight}`}
    </span>
  );
  return (
    <li className="flex gap-3 py-3">
      <span className="mt-0.5 shrink-0">{MARK[item.answer]}</span>
      <div className="min-w-0 flex-1">
        {item.answer === "yes" ? (
          <p className="pane-body font-medium" title={item.statement}>
            {itemLabel(item)}
          </p>
        ) : (
          <p className="pane-body">
            <span className="font-medium">{itemLabel(item)}</span>
            <span className="pane-caption">. {item.statement}</span>
          </p>
        )}
        {item.evidence ? (
          <Clamp lines={2} className="pane-caption mt-1">
            {weight}
            <span aria-hidden className="mx-1.5 text-fg-subtle">
              ·
            </span>
            {item.evidence}
          </Clamp>
        ) : (
          <p className="pane-caption mt-1">{weight}</p>
        )}
      </div>
    </li>
  );
}

function Passed({ items }: { items: Item[] }) {
  return (
    <Disclosure summary={`Passed ${items.length} must-pass ${items.length === 1 ? "check" : "checks"}`} className="py-3">
      <ul className="pane-body flex flex-col gap-1.5 [overflow-wrap:anywhere]">
        {items.map(i => (
          <li key={i.key} className="flex items-start gap-2" title={i.statement}>
            <Check className="mt-0.5 size-4 shrink-0 text-success-text" />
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
    <div className="flex flex-col gap-8 [overflow-wrap:anywhere]">
      <Section title="Fit">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <Score value={job.score} threshold={threshold} size="lg" />
            <div className="flex flex-col gap-0.5">
              {threshold != null && (
                <p className="pane-caption">
                  {phase === "practice" ? "Practice" : "Real"} threshold: {threshold}
                </p>
              )}
              {here.length > 0 && (
                <p className="pane-caption">
                  Checklist: <span className="tabular font-medium text-fg">{t.points}</span> of <span className="tabular">{t.of}</span> points on the {phase}{" "}
                  rubric.
                </p>
              )}
            </div>
          </div>
        </div>
      </Section>
      {notes}
      {here.length > 0 && <Checklist items={here} />}
      {other.length > 0 && (
        <Disclosure id="other-rubric" summary={`${phase === "practice" ? "Real" : "Practice"} rubric: ${o.points} of ${o.of} points`}>
          <div className="pt-2">
            <Checklist items={other} nested />
          </div>
        </Disclosure>
      )}
      <PracticeEvidence job={job} targets={targets} />
    </div>
  );
}

export function FitFact({ value, threshold }: { value: number | null; threshold: number | null }) {
  return (
    <span className="flex items-baseline gap-1">
      Fit
      <Score value={value} threshold={threshold} className="inline-block min-w-[3ch] text-right" />
    </span>
  );
}
