import { ArrowLeft, ArrowUpRight, ChevronDown, ChevronUp } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { AnswerScope, QuestionGroup } from "../../../src/questions";
import type { Job } from "./model";
import { Button, Checkbox, Disclosure, Kbd, Linkified, ScoreBadge, Select, Spinner, Textarea, Time, Tooltip } from "../../components/ui";
import { cn } from "../../lib/cn";
import { plural } from "../../lib/format";
import { combo, typing, useHotkeys } from "../../lib/hotkeys";
import { WIDE } from "../../lib/media";
import { href } from "../../lib/router";
import { addsToQuestion, bankByDefault, choices, contextText, drafts, MAX_KEYED, queuedAfter, questionText } from "./model";

export interface Answer {
  gateId: string;
  answer: string;
  scope: AnswerScope;
  via: number | "text";
}

const SAVE_KEY = combo("↵");

function FormContext({ text }: { text: string }) {
  const context = (
    <blockquote className="pane-caption border-l-2 border-border pl-3 [overflow-wrap:anywhere]">
      <Linkified text={text} />
    </blockquote>
  );
  if (text.length > 480 || text.split("\n").length > 6)
    return (
      <Disclosure summary={<span className="pane-heading">On the form</span>} inset={false}>
        {context}
      </Disclosure>
    );
  return (
    <section className="flex flex-col gap-2">
      <h3 className="pane-heading">On the form</h3>
      {context}
    </section>
  );
}

function ForJob({ group, gateId, onGateId }: { group: QuestionGroup; gateId: string; onGateId: (id: string) => void }) {
  const multiCompany = new Set(group.jobs.map(j => j.company)).size > 1;
  const label = (j: Job) => {
    const title = j.title || `Job ${j.id}`;
    const base = multiCompany ? `${j.company} — ${title}` : title;
    return j.score != null ? `${base} (Fit ${j.score})` : base;
  };
  const job = group.jobs.find(j => j.gateId === gateId) ?? group.jobs[0];
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <Select
        aria-label="Answer for"
        value={gateId}
        onValueChange={onGateId}
        className="pane-body max-w-full min-w-0"
        options={group.jobs.map(j => ({
          value: j.gateId,
          label: group.jobs.filter(o => label(o) === label(j)).length > 1 ? `${label(j)} (#${j.id})` : label(j),
        }))}
      />
      {job && (
        <Tooltip content="Open in Pipeline">
          <Button asChild variant="ghost" size="icon-sm" className="shrink-0 text-fg-subtle">
            <a href={href("pipeline", job.id)} aria-label="Open in Pipeline">
              <ArrowUpRight />
            </a>
          </Button>
        </Tooltip>
      )}
    </div>
  );
}

function OptionCard({
  n,
  label,
  keyed,
  busy,
  disabled,
  onPick,
}: {
  n: number;
  label: string;
  keyed: boolean;
  busy: boolean;
  disabled: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      data-option={n}
      disabled={disabled}
      onClick={onPick}
      className={cn(
        "pane-body group flex min-h-12 w-full items-center gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5 text-left text-fg shadow-xs transition-[background-color,border-color,box-shadow] duration-100 outline-none",
        "hover:border-accent/40 hover:bg-accent-soft/50 focus-visible:border-accent focus-visible:ring-3 focus-visible:ring-accent/15 active:bg-accent-soft disabled:opacity-60",
        busy && "border-accent bg-accent-soft disabled:opacity-100",
      )}
    >
      {keyed && <Kbd className="group-hover:border-accent/30 group-hover:text-accent-text max-lg:hidden @max-xl/pane:hidden">{n}</Kbd>}
      <span className="min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere]">{label}</span>
      {busy && <Spinner className="text-accent-text" />}
    </button>
  );
}

export function FocusPane({
  group,
  index,
  total,
  sending,
  autoFocus,
  canAnswer,
  onAnswer,
  onMove,
  onSkip,
  onBack,
}: {
  group: QuestionGroup;
  index: number;
  total: number;
  sending: Answer["via"] | null;
  autoFocus: boolean;
  canAnswer: () => boolean;
  onAnswer: (a: Answer, group: QuestionGroup) => void;
  onMove: (by: 1 | -1) => void;
  onSkip: () => void;
  onBack: () => void;
}) {
  const [draft, setDraft] = useState(() => drafts.get(group.key) ?? "");
  const [chosen, setChosen] = useState(group.jobs[0]?.gateId ?? "");
  const [keep, setKeep] = useState(() => bankByDefault(group));
  const box = useRef<HTMLTextAreaElement>(null);
  const scopeHint = useId();
  const opts = choices(group),
    keyed = opts.length <= MAX_KEYED,
    // The one chosen, or the first still open once a live update has closed that one: what is shown is what is answered.
    job = group.jobs.find(j => j.gateId === chosen) ?? group.jobs[0],
    gateId = job?.gateId ?? "",
    many = group.jobs.length > 1,
    context = contextText(group),
    missing =
      addsToQuestion(group) &&
      group.missing &&
      !context.split("\n").some(line => line.trim().replace(/\s+/g, " ").toLowerCase() === group.missing?.trim().replace(/\s+/g, " ").toLowerCase())
        ? group.missing
        : null,
    after = queuedAfter(group),
    privateScope = group.why === "agreement" || group.why === "sensitive_id",
    busy = sending !== null;

  useEffect(() => {
    if (autoFocus) box.current?.focus();
  }, [autoFocus]);

  const submit = (answer: string, via: Answer["via"]) => {
    if (busy || !canAnswer()) return;
    const text = answer.trim();
    if (!text) {
      box.current?.focus();
      return;
    }
    onAnswer({ gateId, answer: text, scope: keep ? "bank" : "application", via }, group);
  };

  useHotkeys([
    ...opts.slice(0, keyed ? MAX_KEYED : 0).map((o, i) => ({
      key: String(i + 1),
      run: () => {
        submit(o, i + 1);
      },
    })),
    {
      key: "mod+Enter",
      inFields: true,
      run: () => {
        submit(draft, "text");
      },
    },
    {
      key: "Enter",
      run: ev => {
        if (ev.target instanceof HTMLElement && ev.target.matches("a, button")) ev.target.click();
        else box.current?.focus();
      },
    },
    {
      key: "Escape",
      inFields: true,
      run: ev => {
        if (typing(ev.target) && ev.target instanceof HTMLElement) ev.target.blur();
        else if (!matchMedia(WIDE).matches) onBack();
      },
    },
  ]);

  return (
    <div className="@container/pane flex h-full min-h-0 flex-col">
      {total > 1 && (
        <header className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2 sm:px-3">
          <a
            href={href("questions")}
            aria-label="Back to all questions"
            onClick={ev => {
              ev.preventDefault();
              onBack();
            }}
            className="mr-1 flex size-9 items-center justify-center rounded-md text-fg-muted hover:bg-subtle hover:text-fg lg:hidden"
          >
            <ArrowLeft className="size-4.5" />
          </a>
          <Tooltip content="Previous" shortcut="K">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Previous question"
              disabled={index === 0}
              onClick={() => {
                onMove(-1);
              }}
            >
              <ChevronUp />
            </Button>
          </Tooltip>
          <Tooltip content="Next" shortcut="J">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Next question"
              disabled={index >= total - 1}
              onClick={() => {
                onMove(1);
              }}
            >
              <ChevronDown />
            </Button>
          </Tooltip>
          <span className="pane-caption tabular ml-1 whitespace-nowrap">
            {(index + 1).toLocaleString()} <span className="text-fg-subtle">of</span> {total.toLocaleString()}
          </span>
        </header>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div key={group.key} className="flex w-full max-w-3xl animate-in flex-col gap-6 px-4 pt-6 pb-8 sm:px-6 lg:pt-8">
          <div className="flex flex-col gap-2">
            <h2 className="pane-title whitespace-pre-line [overflow-wrap:anywhere]">{questionText(group.text)}</h2>
            {job && (
              <div className="flex flex-col gap-0.5 [overflow-wrap:anywhere]">
                {many ? (
                  <>
                    {new Set(group.jobs.map(j => j.company)).size === 1 && <p className="pane-caption">{job.company}</p>}
                    <ForJob group={group} gateId={gateId} onGateId={setChosen} />
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <p className="pane-body font-medium">{job.title}</p>
                      {job.score != null && <ScoreBadge value={job.score} />}
                    </div>
                    <a href={href("pipeline", job.id)} className="pane-caption group self-start underline-offset-2 hover:text-fg hover:underline touch:py-1">
                      {job.company}
                      <ArrowUpRight aria-hidden className="ml-0.5 inline size-3.5 align-[-0.125em]" />
                    </a>
                  </>
                )}
              </div>
            )}
            <p className="pane-caption">
              Asked <Time at={group.createdAt} />
              {after > 0 && ` · ${plural(after, "more question")} after this`}
            </p>
            {missing && (
              <p className="rounded-md border border-border bg-subtle px-3 py-2 text-sm whitespace-pre-line text-fg [overflow-wrap:anywhere]">
                <span className="font-medium text-fg-muted">Missing: </span>
                {missing}
              </p>
            )}
          </div>

          {context && <FormContext text={context} />}

          <div className="flex flex-col gap-3">
            {group.kind === "question" && (
              <div className="flex flex-col gap-1">
                <label className="pane-body flex cursor-pointer items-start gap-2.5">
                  <Checkbox
                    className="mt-0.5"
                    checked={keep}
                    disabled={busy}
                    aria-describedby={many || privateScope ? scopeHint : undefined}
                    onCheckedChange={v => {
                      setKeep(v === true);
                    }}
                  />
                  <span>Save to my answers for reuse</span>
                </label>
                {(many || privateScope) && (
                  <div id={scopeHint} className="pane-caption flex flex-col gap-1 pl-6.5">
                    {many && (
                      <p>
                        {keep
                          ? `Answers all ${plural(group.jobs.length, "application")}${new Set(group.jobs.map(j => j.company)).size === 1 ? " at this employer" : " that ask this"}.`
                          : "Answers only the selected application."}
                      </p>
                    )}
                    {privateScope && (
                      <p>
                        {group.why === "agreement"
                          ? "Agreements stay with the application unless you opt in."
                          : "ID answers stay with the application unless you opt in."}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
            {opts.length > 0 && (
              <div className="@container">
                <div className={cn("grid gap-2", opts.length % 2 === 0 && opts.length <= 4 && opts.every(o => o.length <= 28) && "@xl:grid-cols-2")}>
                  {opts.map((o, i) => (
                    <OptionCard
                      key={`${i}:${o}`}
                      n={i + 1}
                      label={o}
                      keyed={keyed}
                      busy={sending === i + 1}
                      disabled={busy}
                      onPick={() => {
                        submit(o, i + 1);
                      }}
                    />
                  ))}
                </div>
              </div>
            )}
            <div className="rounded-lg border border-border bg-surface shadow-xs transition-[border-color,box-shadow] focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/15 hover:border-border-strong focus-within:hover:border-accent">
              <Textarea
                ref={box}
                aria-label="Your answer"
                rows={opts.length ? 2 : 4}
                value={draft}
                disabled={busy}
                placeholder={opts.length ? "Or type another answer" : "Type your answer"}
                onChange={e => {
                  setDraft(e.target.value);
                  if (e.target.value) drafts.set(group.key, e.target.value);
                  else drafts.delete(group.key);
                }}
                className="pane-body min-h-0 resize-none border-0 bg-transparent shadow-none hover:border-0 focus:ring-0"
              />
              <div className="flex items-center justify-end gap-1.5 px-2 pb-2">
                {total > 1 && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={onSkip}>
                    Skip
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  loading={sending === "text"}
                  disabled={busy || !draft.trim()}
                  shortcut={SAVE_KEY}
                  onClick={() => {
                    submit(draft, "text");
                  }}
                  className="max-lg:[&_kbd]:hidden @max-xl/pane:[&_kbd]:hidden"
                >
                  {total > 1 ? "Save and next" : "Save answer"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
