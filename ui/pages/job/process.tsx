import {
  Ban,
  CalendarClock,
  Check,
  ChevronDown,
  Flag,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ThumbsDown,
  Trash2,
  Undo2,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { JobDetail } from "../../../src/api-types";
import type { Step, StepKind } from "../../../src/steps";
import {
  Button,
  ConfirmDialog,
  Disclosure,
  Field,
  Input,
  Linkified,
  Markdown,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Select,
  Textarea,
  Time,
} from "../../components/ui";
import { cn } from "../../lib/cn";
import { withoutCompany } from "../../lib/format";
import { STEP_KIND } from "../../lib/labels";
import type { JobActions, StepFields } from "./actions";
import { ENDED, isOpenStep, localDay, localInput, stepAt, stepStateOf } from "./model";
const KIND_OPTIONS = (Object.keys(STEP_KIND) as StepKind[]).map(k => ({ value: k, label: STEP_KIND[k] }));

export function StepForm({
  step,
  submit,
  busy,
  onCancel,
}: {
  step: Step | null;
  submit: (f: Partial<StepFields> & { title: string }) => void;
  busy: boolean;
  onCancel: () => void;
}) {
  const [shownDue] = useState(localDay(step?.due_at ?? null));
  const [f, setF] = useState<StepFields>({
    kind: step?.kind ?? "assessment",
    title: step?.title ?? "",
    due: shownDue,
    link: step?.link ?? "",
    detail: step?.detail ?? "",
  });
  const set = (k: keyof StepFields) => (e: { target: { value: string } }) => {
    setF({ ...f, [k]: e.target.value });
  };
  return (
    <div className="@container">
      <form
        className="grid animate-in grid-cols-1 gap-3 border-t border-border pt-4 @md:grid-cols-[160px_minmax(0,1fr)]"
        onSubmit={e => {
          e.preventDefault();
          // The field holds a day only: a deadline left as it was is not sent, so it keeps its exact time.
          const { due, ...rest } = f;
          submit(step && due === shownDue ? rest : f);
        }}
      >
        <div className="flex flex-col gap-1.5">
          <span className="pane-body font-medium">Kind</span>
          <Select
            aria-label="Kind"
            value={f.kind as StepKind}
            onValueChange={v => {
              setF({ ...f, kind: v });
            }}
            options={KIND_OPTIONS}
            className="w-full justify-between"
          />
        </div>
        <Field label="What">
          <Input autoFocus value={f.title} onChange={set("title")} placeholder="HackerRank assessment, 90 min" />
        </Field>
        <Field label="Due">
          <Input type="date" value={f.due} onChange={set("due")} />
        </Field>
        <Field label="Link">
          <Input type="url" value={f.link} onChange={set("link")} placeholder="https://" />
        </Field>
        <Field label="Notes" className="@md:col-span-2">
          <Textarea rows={2} value={f.detail} onChange={set("detail")} />
        </Field>
        <div className="flex justify-end gap-2 @md:col-span-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={busy}>
            {step ? "Save changes" : "Add step"}
          </Button>
        </div>
      </form>
    </div>
  );
}

function InlineForm({
  children,
  onCancel,
  submit,
  busy,
  label,
}: {
  children: ReactNode;
  onCancel: () => void;
  submit: () => void;
  busy: boolean;
  label: string;
}) {
  return (
    <div className="@container">
      <form
        className="flex animate-in flex-col gap-3 border-t border-border pt-3"
        onSubmit={e => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="min-w-0 flex-1">{children}</div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={busy}>
            {label}
          </Button>
        </div>
      </form>
    </div>
  );
}

type Mode = "note" | "book" | "edit" | null;

const PREP = "pane-body [overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap";

export function StepItem({ step, company, a }: { step: Step; company: string; a: JobActions }) {
  const [mode, setMode] = useState<Mode>(null);
  const [note, setNote] = useState("");
  const [at, setAt] = useState(localInput(step.scheduled_at));
  const [removing, setRemoving] = useState(false);
  const state = stepStateOf(step);
  const open = isOpenStep(step);
  // As the server's takesBrief (src/steps.ts): an interview, or a booked call.
  const briefed = step.kind === "interview" || (step.kind === "schedule" && !!step.scheduled_at);
  const bookable = step.kind === "schedule" || step.kind === "interview";
  const title = withoutCompany(step.title, company);
  const kind = step.kind !== "other" && STEP_KIND[step.kind].toLowerCase() !== title.trim().toLowerCase() ? STEP_KIND[step.kind] : null;
  const busy = (op: string) => a.busy === `step:${op}:${step.id}`;
  const op = (name: string, body: Record<string, unknown> = {}) =>
    void a.step(name, { step: step.id, ...body }).then(ok => {
      if (ok) setMode(null);
    });
  const menu: { label: string; icon: ReactNode; run: () => void }[] = open
    ? [
        ...(step.state === "todo"
          ? [
              {
                label: "Done, with a note…",
                icon: <NotebookPen />,
                run: () => {
                  setMode("note");
                },
              },
            ]
          : [
              {
                label: "Back to to-do",
                icon: <Undo2 />,
                run: () => {
                  op("todo");
                },
              },
            ]),
        {
          label: "Edit",
          icon: <Pencil />,
          run: () => {
            setMode("edit");
          },
        },
        {
          label: "Cancel step",
          icon: <Ban />,
          run: () => {
            op("cancel");
          },
        },
        ...(briefed
          ? [
              {
                label: "Refresh prep",
                icon: <RefreshCw />,
                run: () => {
                  void a.refreshBrief(step.id);
                },
              },
            ]
          : []),
      ]
    : [
        {
          label: "Reopen",
          icon: <RotateCcw />,
          run: () => {
            op("todo");
          },
        },
      ];
  return (
    <li className="flex min-w-0 flex-col gap-2.5 py-3.5 first:pt-2 last:pb-0">
      <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="pane-body font-medium text-fg">
            <Linkified fullUrl text={title} />
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-fg-muted">
            {kind && <span>{kind}</span>}
            <span
              className={cn(
                "font-medium",
                state.tone === "danger" && "text-danger-text",
                state.tone === "warning" && "text-warning-text",
                state.tone === "info" && "text-info-text",
                state.tone === "success" && "text-success-text",
              )}
            >
              {state.label}
            </span>
            {step.scheduled_at && <span>Booked {stepAt(step.scheduled_at)}</span>}
            {step.due_at && !step.scheduled_at && <span>Due {stepAt(step.due_at)}</span>}
            {step.done_at && (
              <span>
                <Time at={step.done_at} prefix="Completed " />
              </span>
            )}
          </div>
          {step.link && (
            <a
              href={step.link}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1.5 inline-flex max-w-full items-center gap-1 text-xs break-all text-accent-text underline-offset-2 hover:underline"
            >
              <span className="truncate">{step.link}</span>
            </a>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {!mode && step.state === "todo" && (
            <Button
              size="sm"
              icon={<Check />}
              loading={busy("done")}
              onClick={() => {
                op("done", { note: "" });
              }}
            >
              Done
            </Button>
          )}
          {!mode && open && bookable && (
            <Button
              size="sm"
              variant={step.state === "todo" ? "ghost" : "secondary"}
              icon={<CalendarClock />}
              onClick={() => {
                // As booked now: the step may have been rescheduled since this page was opened.
                setAt(localInput(step.scheduled_at));
                setMode("book");
              }}
            >
              {step.state === "scheduled" ? "Change time" : "Booked for…"}
            </Button>
          )}
          <Menu>
            <MenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="More step actions">
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent>
              {menu.map(m => (
                <MenuItem key={m.label} icon={m.icon} onSelect={m.run}>
                  {m.label}
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem
                icon={<Trash2 />}
                danger
                onSelect={() => {
                  setRemoving(true);
                }}
              >
                Remove
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </div>
      {step.detail && (
        <p className="pane-caption whitespace-pre-wrap break-words">
          <Linkified text={step.detail} />
        </p>
      )}
      {step.done_note && (
        <p className="pane-caption border-l-2 border-border-strong pl-3 whitespace-pre-wrap break-words">
          <span className="font-medium text-fg">Your note: </span>
          <Linkified text={step.done_note} />
        </p>
      )}
      {briefed && step.brief && (
        <Disclosure id={`interview-prep-${step.id}`} summary="Round brief">
          <Markdown text={step.brief} className={cn("pt-2", PREP)} />
        </Disclosure>
      )}
      {briefed && !step.brief && step.brief_tries < 2 && (step.state === "todo" || state.label === "Booked") && (
        <p className="pane-caption text-fg-subtle">Interview prep is being written</p>
      )}
      {briefed && !step.brief && step.brief_tries >= 2 && open && (
        <div className="flex flex-wrap items-center gap-2 pane-caption text-fg-muted">
          Interview prep could not be written
          <Button
            variant="ghost"
            size="sm"
            loading={a.busy === `brief:${step.id}`}
            onClick={() => {
              void a.refreshBrief(step.id);
            }}
          >
            Refresh prep
          </Button>
        </div>
      )}
      {mode === "note" && (
        <InlineForm
          label="Save as done"
          busy={busy("done")}
          onCancel={() => {
            setMode(null);
          }}
          submit={() => {
            op("done", { note: note.trim() });
          }}
        >
          <Field label="How it went, what you sent">
            <Input
              autoFocus
              value={note}
              onChange={e => {
                setNote(e.target.value);
              }}
            />
          </Field>
        </InlineForm>
      )}
      {mode === "book" && (
        <InlineForm
          label="Save time"
          busy={busy("book")}
          onCancel={() => {
            setMode(null);
          }}
          submit={() => {
            if (!at) {
              toast.error("Pick the time first.");
              return;
            }
            op("book", { at: new Date(at).toISOString() });
          }}
        >
          <Field label="Booked for">
            <Input
              autoFocus
              type="datetime-local"
              value={at}
              onChange={e => {
                setAt(e.target.value);
              }}
            />
          </Field>
        </InlineForm>
      )}
      {mode === "edit" && (
        <StepForm
          step={step}
          busy={busy("edit")}
          onCancel={() => {
            setMode(null);
          }}
          submit={f => {
            if (!f.title.trim()) {
              toast.error("Say what the step is first.");
              return;
            }
            op("edit", { ...f });
          }}
        />
      )}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Remove this step?"
        description="Use this for a step entered by mistake. Cancelling the step instead keeps it in the record."
        confirm="Remove step"
        danger
        onConfirm={() => {
          op("remove");
        }}
      />
    </li>
  );
}

export function NextSteps({ job, a }: { job: JobDetail; a: JobActions }) {
  const [adding, setAdding] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const ended = ENDED.includes(job.status);
  const outcomes: { action: string; label: string; icon: ReactNode; danger?: boolean }[] = ended
    ? [{ action: "reopen_application", label: "Back in process", icon: <RotateCcw /> }]
    : [
        ...(job.status === "offer" ? [] : [{ action: "mark_offer", label: "Mark offer", icon: <Flag /> }]),
        { action: "mark_declined", label: "Mark declined", icon: <ThumbsDown /> },
        { action: "withdraw", label: "Withdraw", icon: <Undo2 />, danger: true },
      ];
  const next = job.next;
  const active = job.steps.filter(s => s.state === "todo" || s.state === "scheduled");
  if (next) {
    const first = active.findIndex(
      s => s.kind === next.kind && s.title === next.label && (s.state === "todo" ? (s.due_at ?? s.created_at) : s.scheduled_at) === next.at,
    );
    if (first > 0) active.unshift(...active.splice(first, 1));
  }
  const history = job.steps.filter(s => s.state !== "todo" && s.state !== "scheduled");
  const who = ended
    ? job.status === "withdrawn"
      ? "Withdrawn"
      : "Declined"
    : job.status === "offer"
      ? "Offer"
      : next?.whose === "you"
        ? "Your move"
        : next?.whose === "upcoming"
          ? "Upcoming"
          : next?.whose === "them"
            ? `Waiting on ${job.company}`
            : "No reply yet";
  return (
    <section data-decision="Next steps">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <h2 className="mr-auto pane-heading text-fg">Next steps</h2>
        {!ended && !adding && (
          <Button
            variant="ghost"
            size="sm"
            icon={<Plus />}
            onClick={() => {
              setAdding(true);
            }}
          >
            Add a step
          </Button>
        )}
        <Menu>
          <MenuTrigger asChild>
            <Button variant="ghost" size="sm" className="-mr-2.5 touch:-mr-3">
              Outcome
              <ChevronDown aria-hidden />
            </Button>
          </MenuTrigger>
          <MenuContent>
            {outcomes.map(o => (
              <MenuItem
                key={o.action}
                icon={o.icon}
                danger={!!o.danger}
                onSelect={() => {
                  if (o.action === "withdraw") setWithdrawing(true);
                  else void a.act(o.action);
                }}
              >
                {o.label}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      </div>
      <p
        className={cn(
          "mt-2 text-sm font-medium",
          !ended && next?.whose === "you" ? "text-warning-text" : job.status === "offer" ? "text-success-text" : "text-fg-muted",
        )}
      >
        {who}
      </p>
      {!ended && job.status !== "offer" && next?.quiet && <p className="mt-0.5 text-sm text-warning-text">Quiet since {stepAt(next.at)}</p>}
      {adding && (
        <div className="mt-3">
          <StepForm
            step={null}
            busy={a.busy === "step:add:"}
            onCancel={() => {
              setAdding(false);
            }}
            submit={f => {
              if (!f.title.trim()) {
                toast.error("Say what the step is first.");
                return;
              }
              void a.step("add", { ...f }).then(ok => {
                if (ok) setAdding(false);
              });
            }}
          />
        </div>
      )}
      {active.length > 0 && (
        <ul className="mt-1 divide-y divide-border">
          {active.map(step => (
            <StepItem key={step.id} step={step} company={job.company} a={a} />
          ))}
        </ul>
      )}
      {history.length > 0 && (
        <Disclosure id={`step-history:${job.id}`} summary={`Past steps (${history.length})`} className="mt-3">
          <ul className="divide-y divide-border">
            {history.map(step => (
              <StepItem key={step.id} step={step} company={job.company} a={a} />
            ))}
          </ul>
        </Disclosure>
      )}
      <ConfirmDialog
        open={withdrawing}
        onOpenChange={setWithdrawing}
        title={`Withdraw from ${job.company}?`}
        description="Marks this application as withdrawn and closes it. You can reopen it later if needed."
        confirm="Withdraw"
        danger
        onConfirm={() => {
          void a.act("withdraw");
        }}
      />
    </section>
  );
}
