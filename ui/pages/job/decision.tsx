import {
  ArrowRight,
  Clock,
  Ban,
  Check,
  CircleHelp,
  ExternalLink,
  FileCheck2,
  FileText,
  Hand,
  MonitorPlay,
  MoreHorizontal,
  Pause,
  PenLine,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  X,
  XCircle,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { JobDetail } from "../../../src/api-types";
import { RETRYABLE } from "../../../src/status";
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Disclosure,
  Linkified,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Spinner,
  StatusDot,
  Textarea,
  Time,
} from "../../components/ui";
import { useQuestions, useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { cap, plain } from "../../lib/format";
import { combo, useHotkeys } from "../../lib/hotkeys";
import type { Tone } from "../../lib/labels";
import { href } from "../../lib/router";
import { whyLabel } from "../../lib/why";
import { useDraft, type JobActions } from "./actions";
import { enteredOf, IN_PROGRESS, parsePending, resumeNote, setAsideOf, type DecisionKind } from "./model";

interface Act {
  key: string;
  label: string;
  run: () => void;
  icon?: ReactNode;
  keyable?: boolean;
  danger?: boolean;
  href?: string;
  shortcut?: string;
}

export interface Decision {
  placement: "card" | "bar";
  tone: Tone;
  icon: ReactNode;
  title: string;
  lead?: ReactNode;
  body?: ReactNode;
  after?: ReactNode;
  primary?: Act | undefined;
  secondary: Act[];
  menu: Act[];
  evidence: boolean;
  running?: boolean;
}

const CHECK_ROW = "flex flex-col gap-2 py-3";
const CHECK_LABEL = "pane-caption";

const RUNNING_TITLE: Partial<Record<JobDetail["status"], string>> = {
  approved: "Queued to apply",
  filling: "Applying",
  triaged: "Not assessed yet",
  prepping: "Assessing",
  locating: "Finding the posting",
};

function Asked({
  text,
  context,
  promptLabel = "Employer asks",
  contextLabel = "Form context",
}: {
  text: string;
  context?: string | undefined;
  promptLabel?: string;
  contextLabel?: string;
}) {
  const extra = context?.trim() && context.trim() !== text.trim() ? context.trim() : "";
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="min-w-0">
        <div className="pane-caption">{promptLabel}</div>
        <p className="pane-body [overflow-wrap:anywhere]">
          <Linkified fullUrl text={text} />
        </p>
      </div>
      {extra && (
        <div className="min-w-0">
          <div className="pane-caption">{contextLabel}</div>
          <p className="pane-body [overflow-wrap:anywhere]">
            <Linkified fullUrl text={extra} />
          </p>
        </div>
      )}
    </div>
  );
}

function WhyAsked({ gate }: { gate: NonNullable<JobDetail["gate"]> }) {
  const label = whyLabel(gate.why);
  if (!label && !gate.missing) return null;
  return (
    <div className="min-w-0">
      {label && <p className="pane-body [overflow-wrap:anywhere]">{label}</p>}
      {gate.missing && (
        <div className="mt-1">
          <div className="pane-caption">Missing information</div>
          <p className="pane-body [overflow-wrap:anywhere]">{gate.missing}</p>
        </div>
      )}
    </div>
  );
}

function Options({ options, value, onPick }: { options: readonly string[]; value?: string; onPick?: (o: string) => void }) {
  if (!options.length) return null;
  return (
    <div className="flex min-w-0 flex-col divide-y divide-border border-y border-border" role={onPick ? "radiogroup" : undefined} aria-label="Options">
      {options.map(o =>
        onPick ? (
          <button
            key={o}
            type="button"
            role="radio"
            aria-checked={value === o}
            onClick={() => {
              onPick(o);
            }}
            className={cn(
              "flex min-h-9 min-w-0 items-start gap-2.5 px-2 py-2 text-left pane-body [overflow-wrap:anywhere]",
              value === o ? "bg-accent-soft text-fg" : "bg-surface text-fg hover:bg-subtle",
            )}
          >
            <span
              className={cn(
                "mt-1 flex size-4 shrink-0 items-center justify-center rounded-full border",
                value === o ? "border-accent bg-accent text-accent-fg" : "border-border-strong",
              )}
            >
              {value === o && <Check className="size-2.5" strokeWidth={3.5} />}
            </span>
            {o}
          </button>
        ) : (
          <p key={o} className="min-w-0 py-2 pane-body [overflow-wrap:anywhere]">
            {o}
          </p>
        ),
      )}
    </div>
  );
}

const PriorNote = ({ note }: { note: string | null }) =>
  note ? (
    <Disclosure id="prior-note" summary="Previous run note">
      <p className="pane-body [overflow-wrap:anywhere]">
        <Linkified fullUrl text={note} />
      </p>
    </Disclosure>
  ) : null;

function Entered({ text }: { text: string }) {
  const e = enteredOf(text);
  if ("text" in e)
    return (
      <div className="min-w-0">
        <p className="pane-caption">Submission summary — verify every field before authorizing</p>
        <p className="pane-body [overflow-wrap:anywhere]">
          <Linkified fullUrl text={e.text} />
        </p>
      </div>
    );
  return (
    <div className="min-w-0 divide-y divide-border border-y border-border">
      <p className="pane-caption py-2">Submission summary — verify every field before authorizing</p>
      {e.rows.map(([k, v], i) => (
        <div key={i} className="min-w-0 py-2">
          {k && <div className="pane-caption [overflow-wrap:anywhere]">{k}</div>}
          <p className="pane-body [overflow-wrap:anywhere]">
            <Linkified fullUrl text={v} />
          </p>
        </div>
      ))}
    </div>
  );
}

function AnswerBox({
  label,
  hint,
  value,
  onChange,
  onSubmit,
  rows,
  placeholder,
}: {
  label: string;
  hint?: ReactNode;
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  rows: number;
  placeholder?: string;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="pane-body font-medium">{label}</span>
      <Textarea
        rows={rows}
        value={value}
        placeholder={placeholder}
        onChange={e => {
          onChange(e.target.value);
        }}
        onKeyDown={e => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSubmit();
          }
        }}
      />
      {hint && <span className="pane-caption [overflow-wrap:anywhere]">{hint}</span>}
    </label>
  );
}

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

export function useDecision(job: JobDetail, kind: DecisionKind | null, a: JobActions): { decision: Decision | null; dialogs: ReactNode; openRedo: () => void } {
  const { data: summary } = useSummary();
  const gate = job.gate;
  const [answer, setAnswer] = useDraft(`answer:${gate?.id ?? job.id}`);
  const [letterEdited, setLetterEdited] = useState(false);
  const [change, setChange] = useDraft(`change:${gate?.id ?? job.id}`);
  const [feedback, setFeedback] = useDraft(`redo:${job.id}`);
  const feedbackBox = useRef<HTMLTextAreaElement>(null);
  const [changing, setChanging] = useState(false);
  const [redoOpen, setRedoOpen] = useState(false);
  const [confirm, setConfirm] = useState<"mark_submitted" | "confirmed_not_submitted" | null>(null);

  const ambiguous = job.submissionAmbiguous;
  const { data: questions } = useQuestions();
  const sharing = (gate && questions?.find(q => q.key === gate.groupKey)?.jobs.length) ?? 0;
  const hold: Act[] = ambiguous ? [] : [{ key: "hold", label: "Hold for later", icon: <Pause />, shortcut: "H", run: () => void a.act("hold") }];
  const reject = (label = "Reject"): Act => ({ key: "reject", label, icon: <X />, danger: true, shortcut: "X", run: () => void a.act("reject") });
  const markSubmitted = (label: string): Act => ({
    key: "mark_submitted",
    label,
    icon: <Send />,
    run: () => {
      if (ambiguous) setConfirm("mark_submitted");
      else void a.act("mark_submitted");
    },
  });
  const live: Act[] = job.vncUrl ? [{ key: "live", label: "Inspect reserved browser", icon: <MonitorPlay />, href: job.vncUrl, run: () => undefined }] : [];
  const reserve: Act = { key: "reserve", label: "Reserve browser", icon: <MonitorPlay />, run: () => void a.browser("reserve") };
  const release: Act = { key: "release", label: "Release browser", icon: <Ban />, run: () => void a.browser("release") };
  const recover: Act = { key: "recover", label: "Check status and recover", icon: <RefreshCw />, run: () => void a.recover() };
  const typed = (text: string, then?: () => void) => {
    if (!text.trim()) {
      toastTypeFirst();
      return;
    }
    void a.act("respond", text.trim()).then(ok => {
      if (ok) then?.();
    });
  };

  const dialogs = (
    <>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={o => {
          if (!o) setConfirm(null);
        }}
        title={confirm === "confirmed_not_submitted" ? "Verified not submitted?" : "Verified submitted?"}
        description={
          confirm === "confirmed_not_submitted"
            ? "I inspected the existing employer application/account and confirmation mail and verified this application was NOT submitted. Requeue this existing application?"
            : "I verified the existing application was submitted. Mark it submitted without another submit attempt?"
        }
        confirm={confirm === "confirmed_not_submitted" ? "Requeue application" : "Mark submitted"}
        onConfirm={() => {
          if (confirm) void a.act(confirm);
        }}
      />
      <Dialog open={redoOpen} onOpenChange={setRedoOpen}>
        <DialogContent
          onOpenAutoFocus={e => {
            e.preventDefault();
            feedbackBox.current?.focus();
          }}
          title="Change the resume"
          description="The assessment runs again with your note, and the tailored resume is rebuilt before this job comes back for review."
          footer={
            <>
              <Button
                onClick={() => {
                  setRedoOpen(false);
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={a.busy === "redo"}
                onClick={() => {
                  if (!feedback.trim()) {
                    toastTypeFirst();
                    return;
                  }
                  void a.act("redo", feedback.trim()).then(ok => {
                    if (!ok) return;
                    setFeedback("");
                    setRedoOpen(false);
                  });
                }}
              >
                Redo with this note
              </Button>
            </>
          }
        >
          <Textarea
            ref={feedbackBox}
            rows={4}
            value={feedback}
            placeholder="What should change in the resume?"
            onChange={e => {
              setFeedback(e.target.value);
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );

  const evidence = !!gate?.shot || !!job.checkpoint;
  const base = { secondary: [] as Act[], menu: [] as Act[], evidence: false };
  let d: Decision | null = null;

  if (kind === "verify") {
    const running = job.status === "filling";
    d = {
      ...base,
      placement: "card",
      tone: "info",
      icon: <ShieldAlert />,
      running,
      title: running ? "Checking application status" : "Queued to check status",
      lead: running ? "The agent is checking the exact application and mail in the browser." : "Waiting for an eligible browser worker.",
      body: <PriorNote note={job.note} />,
      menu: [reject("Reject application")],
      evidence,
    };
  } else if (kind === "ambiguous") {
    const context = (gate?.context || parsePending(job.pending)?.context || "").trim();
    const reason = context && context !== gate?.text ? context : (gate?.text ?? job.note ?? "");
    d = {
      ...base,
      placement: "card",
      tone: "warning",
      icon: <ShieldAlert />,
      title: "Submission outcome unknown",
      lead: "The final submit may already have happened. Never start a new application to check.",
      body: reason ? (
        <div className="min-w-0">
          <p className="pane-caption">What is known</p>
          <p className="pane-body [overflow-wrap:anywhere]">
            <Linkified fullUrl text={reason} />
          </p>
        </div>
      ) : undefined,
      after: (
        <div className="@container flex min-w-0 flex-col gap-3">
          <div>
            <p className="pane-heading">Or check it yourself</p>
            <div className="mt-1 divide-y divide-border border-y border-border">
              <div className={CHECK_ROW}>
                <span className={CHECK_LABEL}>Look for yourself</span>
                <div className="flex flex-wrap gap-2">
                  {job.manualBrowserReserved ? (
                    <>
                      {live.map(l => (
                        <ActButton key={l.key} act={l} busy={a.busy} size="sm" />
                      ))}
                      <ActButton act={release} busy={a.busy} size="sm" />
                    </>
                  ) : (
                    <ActButton act={reserve} busy={a.busy} size="sm" />
                  )}
                </div>
              </div>
              <div className={CHECK_ROW}>
                <span className={CHECK_LABEL}>I checked it myself</span>
                <div className="flex flex-wrap gap-2">
                  <ActButton act={markSubmitted("Verified submitted")} busy={a.busy} size="sm" />
                  <ActButton
                    act={{
                      key: "confirmed_not_submitted",
                      label: "Verified not submitted",
                      icon: <RotateCcw />,
                      run: () => {
                        setConfirm("confirmed_not_submitted");
                      },
                    }}
                    busy={a.busy}
                    size="sm"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      ),
      primary: a.gateId ? { ...recover, keyable: true } : undefined,
      menu: [reject()],
      evidence,
    };
  } else if (kind === "review") {
    d = {
      ...base,
      placement: "bar",
      tone: "accent",
      icon: <Send />,
      title: "Apply to this job?",
      lead: resumeNote(job),
      primary: {
        key: "approve",
        label: summary?.approval === "auto" && !job.resumeFrozen ? "Approve and send" : "Approve",
        icon: <Check />,
        keyable: true,
        run: () => void a.act("approve"),
      },
      secondary: [reject()],
      menu: [
        ...(job.resumeFrozen
          ? []
          : [
              {
                key: "redo",
                label: "Change resume",
                icon: <PenLine />,
                run: () => {
                  setRedoOpen(true);
                },
              },
            ]),
        ...hold,
      ],
    };
  } else if ((kind === "question" || kind === "cover_letter") && gate) {
    const letter = kind === "cover_letter";
    // A letter gate carries the agent's draft as its one option: seed once, then allow clearing.
    const text = letter && !letterEdited && !answer ? (gate.options[0] ?? "") : answer;
    const save = () => {
      typed(text, () => {
        setAnswer("");
        setLetterEdited(false);
      });
    };
    d = {
      ...base,
      placement: "card",
      tone: "warning",
      icon: letter ? <FileText /> : <CircleHelp />,
      title: letter ? (gate.options[0] ? "Check the cover letter the agent drafted" : "This application needs a cover letter") : "The agent needs an answer",
      body: (
        <div className="flex min-w-0 flex-col gap-3">
          <Asked text={gate.text} context={gate.context} />
          {!letter && <WhyAsked gate={gate} />}
          {!letter && <Options options={gate.options} value={answer} onPick={setAnswer} />}
          <AnswerBox
            label={letter ? "Cover letter" : "Your answer"}
            hint={
              letter ? (
                text ? (
                  `${words(text)} words, entered exactly as written`
                ) : (
                  "Entered exactly as you write it"
                )
              ) : (
                <>
                  For this application only.{" "}
                  <a href={href("questions", gate.groupKey)} className="text-accent-text underline-offset-2 hover:underline">
                    {sharing > 1 ? `Answer all ${sharing} that ask this in Questions` : "Answer in Questions"}
                  </a>
                </>
              )
            }
            rows={letter ? 12 : 3}
            value={text}
            onChange={v => {
              if (letter) setLetterEdited(true);
              setAnswer(v);
            }}
            onSubmit={save}
            placeholder={letter ? "Dear hiring team," : "Type the answer the agent should enter"}
          />
        </div>
      ),
      primary: { key: "respond", label: letter ? "Save letter and queue" : "Save and queue", icon: <ArrowRight />, shortcut: combo("↵"), run: save },
      menu: [...hold, reject()],
      evidence,
    };
  } else if (kind === "confirm_submit" && gate) {
    // Text not sent yet keeps its box open, and the approval waits: approving would submit without the change.
    const unsent = !!change.trim();
    d = {
      ...base,
      placement: "card",
      tone: "warning",
      icon: <FileCheck2 />,
      title: "Submit this application?",
      body: (
        <div className="flex flex-col gap-4">
          <Entered text={gate.text} />
          {(changing || unsent) && (
            <div className="flex animate-in flex-col gap-3 border-t border-border pt-4">
              <AnswerBox
                label="Changes for this application"
                rows={3}
                value={change}
                onChange={setChange}
                onSubmit={() => {
                  typed(change, () => {
                    setChange("");
                  });
                }}
                placeholder="What should the agent change first?"
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setChange("");
                    setChanging(false);
                  }}
                >
                  Cancel
                </Button>
                <Button
                  size="sm"
                  loading={a.busy === "respond"}
                  onClick={() => {
                    typed(change, () => {
                      setChange("");
                    });
                  }}
                >
                  Save changes and queue
                </Button>
              </div>
            </div>
          )}
        </div>
      ),
      primary: unsent ? undefined : { key: "respond", label: "Approve submission", icon: <Send />, run: () => void a.act("respond", "approve") },
      secondary:
        changing || unsent
          ? []
          : [
              {
                key: "change",
                label: "Change something",
                icon: <PenLine />,
                run: () => {
                  setChanging(true);
                },
              },
            ],
      menu: [...hold, reject()],
      evidence,
    };
  } else if (kind === "manual" && gate) {
    const reserved = job.manualBrowserReserved;
    const handBack: Act = { key: "respond", label: "Hand control back", icon: <ArrowRight />, keyable: true, run: () => void a.act("respond", "done") };
    d = {
      ...base,
      placement: "card",
      tone: "warning",
      icon: <Hand />,
      title: "Browser hand-off",
      lead: reserved ? "Hand control back when you finish." : "Reserve the browser to take over.",
      body: (
        <div className="flex min-w-0 flex-col gap-3">
          <Asked text={gate.text} context={gate.context} promptLabel="Reason for hand-off" contextLabel="More context" />
          <Options options={gate.options} />
        </div>
      ),
      primary: reserved ? handBack : { ...reserve, keyable: true },
      secondary: reserved ? live : [recover],
      menu: reserved ? [release, recover, markSubmitted("I submitted it"), ...hold, reject()] : [markSubmitted("I submitted it"), ...hold, reject()],
      evidence,
    };
  } else if (kind === "failed") {
    d = {
      ...base,
      placement: "card",
      tone: "danger",
      icon: <XCircle />,
      title: "This application failed",
      body: (
        <p className="pane-body [overflow-wrap:anywhere]">
          <Linkified fullUrl text={cap(job.note ?? "No reason was recorded.")} />
        </p>
      ),
      primary: { key: "retry", label: "Retry", icon: <RotateCcw />, keyable: true, run: () => void a.act("retry") },
      secondary: live,
      menu: [markSubmitted("Mark submitted"), ...hold, reject()],
      evidence,
    };
  } else if (kind === "held") {
    d = {
      ...base,
      placement: "bar",
      tone: "neutral",
      icon: <Pause />,
      title: setAsideOf(job)?.label ?? "Held for later",
      primary: { key: "retry", label: "Assess now", icon: <RotateCcw />, keyable: true, run: () => void a.act("retry") },
      menu: [reject()],
    };
  } else if (kind === "rejected" || kind === "skipped") {
    const blocked = !RETRYABLE.includes(job.status) || (kind === "rejected" && ambiguous);
    d = {
      ...base,
      placement: "bar",
      tone: "neutral",
      icon: <Ban />,
      title: kind === "rejected" ? "Rejected" : "Skipped by the assessment",
      ...(blocked && { lead: "Rejected with an unresolved submission marker. Reconsidering is disabled to prevent a duplicate application." }),
      secondary: blocked ? [] : [{ key: "retry", label: "Reconsider", icon: <RotateCcw />, run: () => void a.act("retry") }],
    };
  } else if (kind === "running") {
    const working = IN_PROGRESS.includes(job.status);
    const last = working ? job.events.find(e => e.kind === "step") : undefined;
    const resuming = job.checkpoint && (job.status === "approved" || job.status === "filling");
    d = {
      ...base,
      placement: "card",
      tone: "info",
      icon: working ? <Spinner className="size-4" /> : <Clock />,
      running: working,
      title: RUNNING_TITLE[job.status] ?? cap(job.status),
      lead: resuming
        ? job.status === "approved"
          ? "Queued to resume the authorized application when a worker is available."
          : "Resuming the authorized application with its saved answers and frozen resume."
        : last
          ? plain(last.message)
          : "Waiting for a free worker.",
      body: <PriorNote note={job.note} />,
      menu: [reject("Stop and reject")],
      evidence,
    };
  }
  return {
    decision: d,
    dialogs,
    openRedo: () => {
      setRedoOpen(true);
    },
  };
}

const toastTypeFirst = () => toast.error("Type something first.");

function ActButton({
  act,
  busy,
  variant = "secondary",
  size = "md",
  className,
}: {
  act: Act;
  busy: string | null;
  variant?: "primary" | "secondary" | "ghost";
  size?: "sm" | "md";
  className?: string;
}) {
  if (act.href)
    return (
      <Button asChild variant={variant} size={size} className={className}>
        <a href={act.href} target="_blank" rel="noopener noreferrer">
          {act.icon}
          {act.label}
          <ExternalLink className="text-fg-subtle" />
        </a>
      </Button>
    );
  const shortcut = variant === "primary" ? (act.keyable ? "A" : act.shortcut) : act.shortcut;
  return (
    <Button
      variant={act.danger && variant !== "primary" ? "danger-ghost" : variant}
      size={size}
      className={className}
      icon={act.icon}
      loading={busy === act.key}
      disabled={!!busy && busy !== act.key}
      {...(shortcut && { shortcut })}
      onClick={act.run}
    >
      {act.label}
    </Button>
  );
}

function MoreMenu({ acts, busy, label = "More actions", className }: { acts: Act[]; busy: string | null; label?: string; className?: string }) {
  if (!acts.length) return null;
  const safe = acts.filter(x => !x.danger),
    risky = acts.filter(x => x.danger);
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label} disabled={!!busy} className={className}>
          <MoreHorizontal />
        </Button>
      </MenuTrigger>
      <MenuContent>
        {safe.map(x => (
          <MenuItem key={x.key + x.label} icon={x.icon} {...(x.shortcut && { shortcut: x.shortcut })} onSelect={x.run}>
            {x.label}
          </MenuItem>
        ))}
        {safe.length > 0 && risky.length > 0 && <MenuSeparator />}
        {risky.map(x => (
          <MenuItem key={x.key + x.label} icon={x.icon} {...(x.shortcut && { shortcut: x.shortcut })} danger onSelect={x.run}>
            {x.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

export function useDecisionKeys(d: Decision | null, busy: string | null, enabled = true) {
  const find = (key: string) => [...(d?.menu ?? []), ...(d?.secondary ?? [])].find(x => x.key === key);
  useHotkeys([
    {
      key: "a",
      run: () => {
        if (enabled && !busy && d?.primary?.keyable) d.primary.run();
      },
    },
    {
      key: "mod+Enter",
      run: () => {
        if (enabled && !busy && d?.primary?.shortcut === combo("↵")) d.primary.run();
      },
    },
    {
      key: "x",
      run: () => {
        if (enabled && !busy) find("reject")?.run();
      },
    },
    {
      key: "h",
      run: () => {
        if (enabled && !busy) find("hold")?.run();
      },
    },
  ]);
}

function Evidence({ job }: { job: JobDetail }) {
  const shot = job.gate?.shot,
    c = job.checkpoint;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {shot && (
        <div className="flex flex-col gap-1">
          <p className="pane-caption">Saved application page — click to open full size</p>
          <a
            href={`/api/jobs/${job.id}/gate.png?v=${shot}`}
            target="_blank"
            rel="noopener noreferrer"
            className="block overflow-hidden rounded-lg border border-border bg-surface shadow-xs transition-shadow hover:shadow-md"
            title="Open full size"
          >
            <img
              src={`/api/jobs/${job.id}/gate.png?v=${shot}`}
              alt="Saved application page, not a live browser"
              className="max-h-72 w-full object-cover object-top"
            />
          </a>
        </div>
      )}
      {c && (
        <Disclosure id="gate-evidence" summary="Saved checkpoint details" inset={false}>
          <div className="flex min-w-0 flex-col gap-2 pt-1">
            <p className="pane-caption">Saved checkpoint — not a live browser</p>
            <div>
              <div className="pane-caption">Saved</div>
              <p className="pane-body">
                <Time at={c.savedAt} />
              </p>
            </div>
            <div>
              <div className="pane-caption">Step</div>
              <p className="pane-body [overflow-wrap:anywhere]">{c.step}</p>
            </div>
            {c.url && (
              <div>
                <div className="pane-caption">Page</div>
                <p className="pane-body [overflow-wrap:anywhere]">
                  <Linkified fullUrl text={c.url} />
                </p>
              </div>
            )}
            {c.notes && (
              <div>
                <div className="pane-caption">Notes</div>
                <p className="pane-body [overflow-wrap:anywhere]">
                  <Linkified fullUrl text={c.notes} />
                </p>
              </div>
            )}
          </div>
        </Disclosure>
      )}
    </div>
  );
}

export function DecisionCard({ d, job, busy }: { d: Decision; job: JobDetail; busy: string | null }) {
  const hasActions = !!d.primary || d.secondary.length > 0;
  return (
    <section className="flex min-w-0 flex-col gap-3" data-decision={d.title}>
      <div className="flex items-start justify-between gap-2">
        <h3 className="pane-heading flex min-w-0 items-center gap-2 [overflow-wrap:anywhere]">
          <span>{d.title}</span>
          {d.running && <StatusDot tone="info" pulse />}
        </h3>
        <MoreMenu acts={d.menu} busy={busy} className="-mt-1.5 -mr-2 touch:-mr-3" />
      </div>
      {d.lead && <p className="pane-body [overflow-wrap:anywhere]">{d.lead}</p>}
      {d.body}
      {hasActions && (
        <div className="flex flex-wrap items-center gap-2">
          {d.primary && <ActButton act={d.primary} busy={busy} variant="primary" />}
          {d.secondary.map(x => (
            <ActButton key={x.key + x.label} act={x} busy={busy} />
          ))}
        </div>
      )}
      {d.after}
      {d.evidence && (
        <div>
          <Evidence job={job} />
        </div>
      )}
    </section>
  );
}

export function DecisionBar({ d, busy, docked }: { d: Decision; busy: string | null; docked: boolean }) {
  return (
    <div
      className={cn(
        "border-t border-border bg-surface/95 backdrop-blur",
        docked ? "sticky bottom-[calc(3.5rem+1px+env(safe-area-inset-bottom))] z-10 animate-slide-up px-(--list-x) py-3 lg:bottom-0" : "px-4 py-2.5 sm:px-6",
      )}
      data-decision={d.title}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 lg:max-w-3xl">
        <div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
          <p className="pane-heading">{d.title}</p>
          {d.lead && <p className="pane-caption">{d.lead}</p>}
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
          <MoreMenu acts={d.menu} busy={busy} />
          {d.secondary.map(x => (
            <ActButton key={x.key + x.label} act={x} busy={busy} className="max-sm:[&_kbd]:hidden" />
          ))}
          {d.primary && <ActButton act={d.primary} busy={busy} variant="primary" className="max-sm:[&_kbd]:hidden" />}
        </div>
      </div>
    </div>
  );
}
