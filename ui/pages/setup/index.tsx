import { Check, Copy, ExternalLink, Minus, Radar, RefreshCw, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { SetupCheck, SetupResult, SetupStep, SetupStepId } from "../../../src/api-types";
import { Button, Disclosure, SkeletonRows, Workspace, WorkspaceSection } from "../../components/ui";
import { api, queryClient, refreshAll, useSetup, useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { ago, dateTime } from "../../lib/format";
import { href } from "../../lib/router";

function Code({ children }: { children: string }) {
  return (
    <div className="group relative my-2 rounded-md border border-border bg-subtle">
      <pre className="pane-body overflow-x-auto px-3 py-2 pr-10 font-mono leading-relaxed text-fg max-sm:whitespace-pre-wrap max-sm:[overflow-wrap:anywhere]">
        {children}
      </pre>
      <button
        type="button"
        aria-label="Copy"
        onClick={() => {
          void navigator.clipboard.writeText(children).then(
            () => toast.success("Copied"),
            () => toast.error("Could not copy"),
          );
        }}
        className="absolute top-1.5 right-1.5 flex size-7 items-center justify-center rounded-md bg-subtle text-fg-subtle hover:bg-muted hover:text-fg touch:size-9"
      >
        <Copy className="size-3.5" />
      </button>
    </div>
  );
}
const Mono = ({ children }: { children: ReactNode }) => <code className="pane-body font-mono text-fg [overflow-wrap:anywhere]">{children}</code>;

interface StepCopy {
  title: string;
  description: string;
  how?: (r: SetupResult) => ReactNode;
  action?: (props: { primary: boolean; step: SetupStep; result: SetupResult }) => ReactNode;
  summary?: (step: SetupStep) => string | null | undefined;
}

const detail = (step: SetupStep, key: string) => step.checks.find(c => c.key === key)?.detail;
const lastScan = (d: string | null | undefined) => d?.match(/^Last scan (\S+)$/)?.[1];

const link = (to: string, label: string) =>
  function StepLink({ primary }: { primary: boolean }) {
    return (
      <Button asChild variant={primary ? "primary" : "secondary"}>
        <a href={to}>{label}</a>
      </Button>
    );
  };

function ScanNow({ primary, result }: { primary: boolean; result: SetupResult }) {
  const [busy, setBusy] = useState(false);
  const profile = result.steps.find(s => s.id === "profile");
  const ready = !!profile?.checks.find(c => c.key === "targets.md")?.ok;
  return (
    <>
      <Button
        variant={primary ? "primary" : "secondary"}
        icon={<Radar />}
        loading={busy}
        disabled={!ready || busy}
        onClick={() => {
          setBusy(true);
          api.run("scan").then(
            () => {
              toast.success("Scan started");
              void refreshAll();
              setBusy(false);
            },
            () => {
              setBusy(false);
            },
          );
        }}
      >
        Scan now
      </Button>
      {!ready && (
        <span className="pane-caption self-center">
          Fill in{" "}
          <a href={href("profile", "targets.md")} className="text-accent-text underline-offset-2 hover:underline">
            targets.md
          </a>{" "}
          first
        </span>
      )}
    </>
  );
}

const STEPS: Record<SetupStepId, StepCopy> = {
  tools: {
    title: "Programs",
    description: "Install the missing programs, then check again.",
    how: () => (
      <>
        <p>On Debian or Ubuntu, install these packages:</p>
        <Code>sudo apt install xvfb x11vnc websockify novnc poppler-utils git</Code>
        <p>
          Install Google Chrome, Typst, and at least one configured agent CLI: omp, Claude Code, Codex or Antigravity. On Windows, Codex&apos;s desktop app CLI
          also works.
        </p>
        <p>Check an installed CLI:</p>
        <Code>omp --version</Code>
        <Code>claude --version</Code>
        <Code>codex --version</Code>
        <Code>agy --version</Code>
        <p>Then restart the service so it sees them:</p>
        <Code>systemctl --user restart auto-apply</Code>
        <p>
          The service sets its own <Mono>PATH</Mono> in <Mono>deploy/systemd/auto-apply.service</Mono>. Add programs installed elsewhere to that path.
        </p>
      </>
    ),
    summary: step => {
      const missing = step.checks.filter(c => !c.ok).map(c => c.label);
      return missing.length ? `Not found (optional): ${missing.join(", ")}` : `All ${step.checks.length} found`;
    },
  },
  models: {
    title: "Models",
    description: "Choose a model for each kind of work.",
    how: () => (
      <>
        <p>
          In a terminal on this machine, sign in to at least one model provider. Codex workers keep their sign-in under <Mono>data/codex</Mono>, separate from
          your own setup.
        </p>
        <Code>omp login</Code>
        <Code>claude auth login</Code>
        <Code>bun run codex:login</Code>
        <p>For Antigravity, run:</p>
        <Code>agy</Code>
      </>
    ),
    action: link(href("settings", "models"), "Choose models"),
    summary: step => detail(step, "catalog"),
  },
  machine: {
    title: "Identity & address",
    description: "Set the email address you use for applications.",
    how: r => (
      <>
        <p>
          Settings saves to <Mono>{r.localConfig}</Mono> (not tracked by git) and overrides <Mono>config.yml</Mono> key by key. To configure it by hand, copy
          the example and fill in the application mailbox and your name:
        </p>
        <Code>cp config.local.example.yml config.local.yml</Code>
        <p>
          Set <Mono>publicUrl</Mono> if you use another address, such as a tailnet address. Other hostnames are refused; Gmail sign-in returns to this address.
        </p>
        <Button asChild size="sm">
          <a href={href("settings", "server")}>Set address</a>
        </Button>
      </>
    ),
    action: link(href("settings", "mail"), "Set mailbox"),
    summary: step => detail(step, "mailbox"),
  },
  resume: {
    title: "Resume",
    description: "Add the base resume used for your applications.",
    action: link(href("resume"), "Open Resume"),
    summary: step => {
      const pages = detail(step, "compiles");
      return pages && `Compiles to ${pages}`;
    },
  },
  profile: {
    title: "Profile",
    description: "Fill in your preferences and application details.",
    action: link(href("profile"), "Open Profile"),
    summary: step => detail(step, "companies.yml"),
  },
  gmail: {
    title: "Gmail",
    description: "Connect your mailbox for codes, replies and interview invitations.",
    how: r => (
      <ol className="list-decimal space-y-1.5 pl-4">
        <li>In Google Cloud, create a project and enable the Gmail API.</li>
        <li>Configure the OAuth consent screen (External), and add the mailbox as a test user.</li>
        <li>
          Create an OAuth client of type Web application, with this redirect URI:
          <Code>{r.redirectUri}</Code>
        </li>
        <li>
          Download its JSON and save it as <Mono>profile/gmail-client.json</Mono>.
        </li>
        <li>Connect, and sign in as the mailbox named in config.local.yml. Any other account is refused.</li>
      </ol>
    ),
    action: ({ primary, step }) =>
      step.checks.find(c => c.key === "client")?.ok ? (
        <Button asChild variant={primary ? "primary" : "secondary"}>
          <a href="/oauth/start">
            Connect Gmail
            <ExternalLink />
          </a>
        </Button>
      ) : null,
    summary: step => detail(step, "connected") && `Connected as ${detail(step, "connected")}`,
  },
  scan: {
    title: "First scan",
    description: "Find matches for your Review queue.",
    action: ScanNow,
    summary: step => {
      const at = lastScan(detail(step, "scan"));
      return at && `Last scan ${ago(at)}`;
    },
  },
};

function checkLink(key: string) {
  if (/\.(md|yml)$/.test(key) && key !== "config.local.yml") return href("profile", key);
  if (key === "mailbox") return href("settings", "mail");
  if (key === "publicUrl" || key === "pdfName") return href("settings", "server");
  if (key === "catalog" || key.startsWith("stage.") || key.startsWith("harness.")) return href("settings", "models");
  if (key === "main" || key === "compiles") return href("resume");
  return null;
}

function CheckRow({ c, optional }: { c: SetupCheck; optional: boolean }) {
  const needed = c.required && !optional;
  const Icon = c.ok ? Check : needed ? X : Minus;
  const to = checkLink(c.key);
  const at = c.key === "scan" ? lastScan(c.detail) : undefined;
  return (
    <li className="flex items-start gap-1 py-1">
      <Icon className={cn("mt-[3px] size-3.5 shrink-0", c.ok ? "text-success-text" : needed ? "text-danger-text" : "text-fg-subtle")} aria-hidden />
      <span className="sr-only">{c.ok ? "Done:" : needed ? "To do:" : "Optional:"}</span>
      <span className="pane-body min-w-0 flex-1 [overflow-wrap:anywhere]">
        {to ? (
          <a href={to} className="text-accent-text underline-offset-2 hover:underline">
            {c.label}
          </a>
        ) : (
          <span className="text-fg">{c.label}</span>
        )}
        {!c.ok && !needed && (
          <span aria-hidden className="pane-caption ml-1.5">
            optional
          </span>
        )}
        {c.detail && (
          <span className="pane-caption mt-0.5 block [overflow-wrap:anywhere]">
            {at ? (
              <time dateTime={at} title={dateTime(at)}>
                Last scan {ago(at)}
              </time>
            ) : (
              c.detail
            )}
          </span>
        )}
      </span>
    </li>
  );
}

function StepDetails({ step, result, current = false }: { step: SetupStep; result: SetupResult; current?: boolean }) {
  const copy = STEPS[step.id];
  const checks = current ? step.checks.filter(c => c.ok || !c.required) : step.checks;
  return (
    <div className="pane-body max-w-[66ch] space-y-4">
      {copy.how && (
        <section aria-label="How to do it" className="space-y-2 [overflow-wrap:anywhere]">
          {copy.how(result)}
        </section>
      )}
      {checks.length > 0 && (
        <ul aria-label={current ? "Other checks" : "Checks"}>
          {checks.map(c => (
            <CheckRow key={c.key} c={c} optional={!step.required} />
          ))}
        </ul>
      )}
      {!current && !step.done && copy.action && <div className="flex flex-wrap gap-2">{copy.action({ primary: false, step, result })}</div>}
    </div>
  );
}

function CurrentStep({ step, n, result, action }: { step: SetupStep; n: number; result: SetupResult; action: ReactNode }) {
  const copy = STEPS[step.id];
  const unmet = step.checks.filter(c => c.required && !c.ok);
  const otherChecks = step.checks.filter(c => c.ok || !c.required);
  return (
    <section aria-current="step" aria-labelledby="setup-current" className="border-b border-border bg-accent-soft/30 px-(--list-x) py-6 sm:py-8">
      <p className="pane-caption mb-2 font-medium text-accent-text">
        {step.required ? `Step ${n} of ${result.steps.filter(st => st.required).length}` : "Optional next step"}
      </p>
      <h1 id="setup-current" className="pane-title text-fg">
        {copy.title}
      </h1>
      <p className="pane-body mt-1 max-w-[66ch] text-fg">{copy.description}</p>
      {unmet.length > 0 && (
        <ul aria-label="Unmet checks" className="pane-body mt-3 max-w-[66ch]">
          {unmet.map(c => (
            <CheckRow key={c.key} c={c} optional={!step.required} />
          ))}
        </ul>
      )}
      {action && <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1">{action}</div>}
      {copy.how && (
        <section aria-label="How to do it" className="pane-body mt-4 max-w-[66ch] space-y-2 [overflow-wrap:anywhere]">
          {copy.how(result)}
        </section>
      )}
      {otherChecks.length > 0 && (
        <Disclosure summary="Other checks" inset={false} className="mt-3">
          <ul aria-label="Other checks" className="max-w-[66ch]">
            {otherChecks.map(c => (
              <CheckRow key={c.key} c={c} optional={!step.required} />
            ))}
          </ul>
        </Disclosure>
      )}
    </section>
  );
}

function ChecklistStep({ step, result }: { step: SetupStep; result: SetupResult }) {
  const copy = STEPS[step.id];
  const state = step.done ? "Done" : step.required ? "To do" : "Optional";
  return (
    <li>
      <Disclosure
        id={`setup-${step.id}`}
        className="border-b border-border/70 [&>button]:flex [&>button]:min-h-10 [&>button]:w-full [&>button]:items-center [&>button]:gap-3 [&>button]:py-2 [&>button]:touch:min-h-12"
        summary={
          <>
            <span className="pane-body min-w-0 flex-1 text-left font-medium [overflow-wrap:anywhere]">{copy.title}</span>
            <span className={cn("pane-caption flex shrink-0 items-center gap-1.5", step.done ? "text-success-text" : "text-fg-muted")}>
              {step.done && <Check className="size-3.5" aria-hidden />}
              {state}
            </span>
          </>
        }
      >
        <div className="space-y-3 pb-4">
          <p className="pane-caption max-w-[66ch] [overflow-wrap:anywhere]">{step.done ? copy.summary?.(step) || copy.description : copy.description}</p>
          <StepDetails step={step} result={result} />
        </div>
      </Disclosure>
    </li>
  );
}

export function SetupPage() {
  const { data, isPending } = useSetup();
  const { data: s } = useSummary();
  const [checking, setChecking] = useState(false);
  const recheck = async () => {
    setChecking(true);
    try {
      queryClient.setQueryData(["setup"], await api.setup(true));
      void refreshAll();
    } catch {
    } finally {
      setChecking(false);
    }
  };
  const required = data?.steps.filter(st => st.required) ?? [];
  const done = required.filter(st => st.done).length;
  const current = data?.steps.find(st => !st.done && st.required) ?? data?.steps.find(st => !st.done);
  const action = data && current && STEPS[current.id].action?.({ primary: true, step: current, result: data });
  const checkButton = (
    <Button variant="secondary" size="sm" icon={<RefreshCw />} loading={checking} onClick={() => void recheck()}>
      Check again
    </Button>
  );
  const status =
    data &&
    (data.remaining ? `${done} of ${required.length} done` : s?.scanMinutes ? `Complete · scans every ${s.scanMinutes} min` : "Complete · scheduled scans off");
  return (
    <Workspace
      className="max-lg:[&_div:has(>[data-lead])]:flex-1"
      bar={{
        title: "Setup",
        meta: status,
        controls: status && (
          <span data-lead className="pane-caption flex-1 tabular lg:hidden">
            {status}
          </span>
        ),
        actions: checkButton,
      }}
    >
      {isPending || !data ? (
        <SkeletonRows rows={6} />
      ) : (
        <>
          {current ? (
            <CurrentStep step={current} n={required.indexOf(current) + 1} result={data} action={action} />
          ) : (
            <section className="border-b border-border bg-success-soft/40 px-(--list-x) py-6 sm:py-8">
              <h1 className="pane-title text-fg">Setup complete</h1>
              <p className="pane-body mt-1 max-w-[66ch] text-fg-muted">Auto Apply is ready to scan boards, assess roles, and track applications.</p>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button asChild variant="primary">
                  <a href={href("overview")}>Open Today</a>
                </Button>
                <Button asChild variant="secondary">
                  <a href={href("review")}>Open Review</a>
                </Button>
              </div>
            </section>
          )}
          <WorkspaceSection title="Setup checklist" className="border-b-0">
            <ul aria-label={current ? "Other setup steps" : "Setup checklist"} className="max-w-4xl">
              {data.steps
                .filter(step => step !== current)
                .map(step => (
                  <ChecklistStep key={step.id} step={step} result={data} />
                ))}
            </ul>
          </WorkspaceSection>
        </>
      )}
    </Workspace>
  );
}
