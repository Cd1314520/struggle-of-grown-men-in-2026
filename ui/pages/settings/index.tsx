import { ChevronRight, Copy, ExternalLink, MailWarning, RotateCw } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { Summary } from "../../../src/api-types";
import { Button, ConfirmDialog, ListNotice, Select, Skeleton, SkeletonRows, StatusLabel, Workspace, WorkspaceBody } from "../../components/ui";
import { api, refreshAll, useSettings, useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { gmailNotice, num, plural } from "../../lib/format";
import { href, navigate, useRoute } from "../../lib/router";
import { scrollPageTop } from "../../lib/scroller";
import { Mail } from "./mail";
import { Models } from "./models";
import { ConfigRow, SETTINGS_CHOOSER, type Confirm } from "./field";
import { SettingRow, SettingsPanel } from "./parts";
import { BrowserRows, Schedule, Server, Sources } from "./sections";

const SECTIONS = [
  ["general", "General"],
  ["auto-apply", "Auto-apply"],
  ["mail", "Mail & digest"],
  ["schedule", "Schedule"],
  ["targets", "Target employers"],
  ["models", "Models"],
  ["sources", "Job sources"],
  ["browser", "Browser"],
  ["server", "Server"],
  ["danger", "Danger zone"],
] as const;
type Section = (typeof SECTIONS)[number][0];

const APPROVALS = [
  { value: "auto", label: "Auto-apply" },
  { value: "gated", label: "Gated" },
] as const;
const COVER_LETTERS = [
  { value: "skip", label: "Skip the job" },
  { value: "draft", label: "Draft for me" },
] as const;

function RestartNotice() {
  const { data } = useSettings();
  if (!data?.pending.length) return null;
  const cmd = "systemctl --user restart auto-apply";
  return (
    <ListNotice
      tone="warning"
      icon={<RotateCw />}
      action={
        <Button
          size="sm"
          variant="ghost"
          icon={<Copy />}
          onClick={() => {
            void navigator.clipboard.writeText(cmd).then(
              () => toast.success("Restart command copied"),
              () => toast.error("Could not copy"),
            );
          }}
        >
          Copy
        </Button>
      }
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">Restart to apply saved changes to {data.pending.join(", ")}.</span>
      <code className="pane-body block max-w-full overflow-x-auto [overflow-wrap:anywhere] font-mono text-fg">{cmd}</code>
    </ListNotice>
  );
}

function MailNotice({ s }: { s: Summary }) {
  const d = s.digest;
  const digestDown = d.enabled && (d.deliveryState === "failed" || d.deliveryState === "abandoned");
  if (s.gmail.connected && !digestDown) return null;
  return (
    <ListNotice tone="warning" icon={<MailWarning />}>
      {!s.gmail.connected ? (
        <>
          {gmailNotice(s.gmail).text}. Jobs needing email verification stop, and the digest can&apos;t send.{" "}
          <a className="font-medium underline underline-offset-2" href="/oauth/start">
            {gmailNotice(s.gmail).action}
          </a>
          {s.gmail.reconnect && (
            <>
              {" · "}
              <a className="font-medium underline underline-offset-2" href={href("settings", "mail")}>
                Mail &amp; digest
              </a>
            </>
          )}
        </>
      ) : (
        <>
          {d.deliveryState === "abandoned" ? "The questions digest gave up after repeated failures" : "The last questions digest failed to send"}
          {d.lastError ? `: ${d.lastError}` : "."}{" "}
          <a className="font-medium underline underline-offset-2" href={href("settings", "mail")}>
            Mail &amp; digest
          </a>
        </>
      )}
    </ListNotice>
  );
}

const link = "text-accent-text underline-offset-2 hover:underline";
const APPROVAL_LABEL: Record<string, string> = { auto: "Auto-apply", gated: "Gated" };

const holdBackConfirm =
  (s: Summary) =>
  (next: unknown): Confirm | null =>
    next === false
      ? {
          title: "Stop holding back target employers?",
          description: `Jobs at target employers are applied to from now on${s.approval === "auto" ? ", and Auto-apply may send them" : ""}. Held jobs go back through triage; jobs you held yourself stay held.`,
          confirm: "Stop holding back",
          danger: true,
          then: () => api.run("release_targets"),
        }
      : next === true
        ? {
            title: "Hold back target employers?",
            description: "New jobs at target employers are set aside in Archive → Held instead of applied to. Applications already under way carry on.",
            confirm: "Hold them back",
          }
        : next === undefined
          ? {
              title: "Reset target employer setting?",
              description: `This restores config.yml's setting. Depending on that value, target jobs may be applied to${s.approval === "auto" ? " and qualifying applications may be sent automatically" : ""}.`,
              confirm: "Reset setting",
              danger: true,
            }
          : null;

function General({ s }: { s: Summary }) {
  const raw = useSettings().data?.values["approval"];
  const saved = typeof raw === "string" ? raw : undefined;
  const a = s.autoApply;
  return (
    <SettingsPanel id="general" title="General">
      <ConfigRow
        path="approval"
        label="Approval"
        description={
          <>
            {(saved ?? s.approval) === "auto"
              ? "Qualifying applications can be sent without a final review. Questions the app can't answer still come to you."
              : "You approve each job in Review and each submission before it sends."}
            {saved !== undefined && saved !== s.approval && (
              <span className="block text-warning-text">
                <span className="block">Saved: {APPROVAL_LABEL[saved] ?? saved}.</span>
                <span className="block">Running: {APPROVAL_LABEL[s.approval] ?? s.approval}.</span>
              </span>
            )}
            {a.enabled && (
              <span className="block">
                {num(a.approvedToday)} of {num(a.perDay)} used today.
              </span>
            )}
          </>
        }
        field={{ kind: "choice", options: APPROVALS }}
        confirm={next =>
          next === "auto" || next === undefined
            ? {
                title: next === "auto" ? "Turn on Auto-apply?" : "Reset approval?",
                description:
                  next === "auto"
                    ? "Qualifying applications can be sent to employers without your review or a final approval."
                    : "This restores config.yml's approval mode. If it is Auto-apply, qualifying applications can be sent without your approval.",
                confirm: next === "auto" ? "Turn on Auto-apply" : "Reset approval",
                danger: true,
              }
            : null
        }
      />
      <ConfigRow
        path="coverLetters"
        label="Required cover letters"
        description={
          <>
            <span className="block">Skip or draft required cover letters for your approval, even in Auto-apply.</span>
            <span className="block">Optional letters stay blank.</span>
          </>
        }
        field={{ kind: "choice", options: COVER_LETTERS }}
      />
      <SettingRow label="Auto-apply rules" description="Control which jobs qualify and how many can be approved.">
        <Button asChild size="sm" variant="secondary">
          <a href={href("settings", "auto-apply")}>
            Edit rules
            <ChevronRight aria-hidden />
          </a>
        </Button>
      </SettingRow>
    </SettingsPanel>
  );
}

function Targets({ s }: { s: Summary }) {
  const held = s.counts["held"] ?? 0;
  return (
    <SettingsPanel id="targets" title="Target employers">
      <ConfigRow
        path="targets.holdBack"
        label="Hold back target employers"
        description={
          s.targets.holdBack
            ? "Set aside jobs at target employers and use other jobs for practice."
            : "Consider jobs at target employers using the real rubric."
        }
        field={{ kind: "bool" }}
        confirm={holdBackConfirm(s)}
      />
      {s.targets.holdBack && (
        <SettingRow label="Held for later" description="Released back through triage when you stop holding them back.">
          <span className="tabular">{num(held)}</span>
          <Button asChild size="sm" variant="link" className="-my-1 px-0 touch:-my-1.5 touch:px-0">
            <a href={href("archive", "held")}>View</a>
          </Button>
        </SettingRow>
      )}
      <ConfigRow
        path="targets.describe"
        label="Target employers"
        description={
          <>
            <span className="block">
              Add employers that fit this description to{" "}
              <a className={link} href={href("profile", "employers.yml")}>
                employers.yml
              </a>
              .
            </span>
            <span className="block">Leave empty to use just the list.</span>
          </>
        }
        field={{ kind: "words", placeholder: "The list alone" }}
      />
    </SettingsPanel>
  );
}

function AutoApply({ s }: { s: Summary }) {
  const a = s.autoApply;
  const t = s.thresholds;
  const used = Math.min(1, a.perDay ? a.approvedToday / a.perDay : 0);
  return (
    <SettingsPanel
      id="auto-apply"
      title="Auto-apply"
      description={a.enabled ? "Used while Approval is Auto-apply." : "Off: Approval is Gated, so every job waits for you in Review."}
    >
      <SettingRow stack label="Status" description="Approvals reset at midnight UTC.">
        <StatusLabel tone={a.enabled ? "success" : "neutral"} label={a.enabled ? "On" : "Off"} className="text-fg" />
        <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted" aria-hidden>
          <div className={cn("h-full rounded-full", used >= 1 ? "bg-warning" : "bg-accent")} style={{ width: `${used * 100}%` }} />
        </div>
        <span className="tabular">
          {a.approvedToday > a.perDay ? `${num(a.approvedToday)} today, limit ${num(a.perDay)}` : `${num(a.approvedToday)} of ${num(a.perDay)} today`}
        </span>
      </SettingRow>
      <ConfigRow
        path="autoApply.minScore"
        label="Minimum fit"
        description={
          t ? (
            <>
              <span className="block">
                Fit thresholds in{" "}
                <a className={link} href={href("profile", "rubric.yml")}>
                  rubric.yml
                </a>
                : practice {t.practice}, real {t.real}.
              </span>
              <span className="block">A score alone never makes a job practice.</span>
            </>
          ) : (
            "A score alone never makes a job practice."
          )
        }
        field={{ kind: "number" }}
      />
      <ConfigRow
        path="autoApply.allowConcerns"
        label="Approve despite concerns"
        description="Hard requirements and the evidence gates still apply."
        field={{ kind: "bool" }}
      />
      <ConfigRow
        path="autoApply.perDay"
        label="Approvals a day"
        description={`New applications are still capped at ${num(s.applyPerDay)} a day.`}
        field={{ kind: "number", unit: "a day" }}
      />
      <ConfigRow
        path="autoApply.perEmployer"
        label="Applications per employer"
        description={
          <>
            <span className="block">Counts applications under way, sent or interviewing.</span>
            <span className="block">Rejections and withdrawals free a place.</span>
            <span className="block">Further passing roles at that employer wait for your review.</span>
          </>
        }
        field={{ kind: "number" }}
      />
      <ConfigRow
        path="autoApply.cooldownDays"
        label="Wait after an interview rejection"
        description="Roles at an employer that turned you down after interviewing wait for your review this long. 0 turns it off."
        field={{ kind: "number", unit: "days" }}
      />
    </SettingsPanel>
  );
}

function Browser({ s }: { s: Summary }) {
  const slots = s.browsers;
  return (
    <SettingsPanel
      id="browser"
      title="Browser"
      description={slots.length ? undefined : "Live view is off: set a live view port to watch the browser from here."}
    >
      {slots.length > 0 && (
        <SettingRow stack label="Live view" description="Check which application is open before taking over a shared browser.">
          {slots.map((u, i) => (
            <Button key={u} asChild size="sm">
              <a href={u} target="_blank" rel="noopener noreferrer">
                {slots.length > 1 ? `Open browser ${i + 1}` : "Open browser"}
                <ExternalLink />
              </a>
            </Button>
          ))}
        </SettingRow>
      )}
      <BrowserRows />
    </SettingsPanel>
  );
}

function DangerZone({ s }: { s: Summary }) {
  const held = s.counts["held"] ?? 0;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const release = async () => {
    setBusy(true);
    try {
      await api.run("release_held");
      toast.success("Held jobs released");
      await refreshAll();
    } catch {
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsPanel id="danger" title="Danger zone" tone="danger">
      <SettingRow
        stack
        label="Release held jobs"
        description={
          held ? (
            <>
              Sends {plural(held, "held job")} back through triage to be assessed again.{" "}
              <a className={link} href={href("archive", "held")}>
                View
              </a>
            </>
          ) : (
            "No jobs are held back."
          )
        }
      >
        <Button
          size="sm"
          variant="danger"
          disabled={!held || busy}
          loading={busy}
          onClick={() => {
            setConfirming(true);
          }}
        >
          Release held jobs
        </Button>
      </SettingRow>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Release ${plural(held, "held job")}?`}
        description={`All ${num(held)} go back through triage and are assessed again.${s.approval === "auto" ? " Qualifying applications may be sent automatically." : ""} This can't be undone.`}
        confirm="Release them"
        danger
        onConfirm={() => void release()}
      />
    </SettingsPanel>
  );
}

export function SettingsPage() {
  const { data: s } = useSummary();
  const { parts } = useRoute();
  const section = SECTIONS.find(([id]) => id === parts[0])?.[0] ?? "general";
  const [visited, setVisited] = useState<ReadonlySet<Section>>(() => new Set([section]));
  // Keep a visited form mounted when Back changes sections without blurring its field.
  if (!visited.has(section)) setVisited(new Set([...visited, section]));
  useEffect(() => {
    scrollPageTop();
  }, [section]);
  const panel = (id: Section, content: ReactNode) => visited.has(id) && <div hidden={section !== id}>{content}</div>;
  const navRail = (
    <>
      <nav aria-label="Settings sections" className="px-(--list-x) py-2.5 lg:hidden">
        <Select
          aria-label={SETTINGS_CHOOSER}
          prefix="Section"
          className="w-full justify-between"
          value={section}
          options={SECTIONS.map(([value, label]) => ({ value, label }))}
          onValueChange={id => {
            navigate(href("settings", id));
          }}
        />
      </nav>
      <nav aria-label="Settings sections" className="hidden flex-col gap-0.5 p-2.5 lg:flex">
        {SECTIONS.map(([id, label]) => {
          const active = id === section;
          return (
            <a
              key={id}
              href={href("settings", id)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex h-8 items-center rounded-md px-2.5 text-sm font-medium transition-colors",
                id === "danger"
                  ? active
                    ? "bg-danger-soft text-danger-text"
                    : "text-danger-text/80 hover:bg-danger-soft/60 hover:text-danger-text"
                  : active
                    ? "bg-muted text-fg"
                    : "text-fg-muted hover:bg-subtle hover:text-fg",
              )}
            >
              {label}
            </a>
          );
        })}
      </nav>
    </>
  );
  return (
    <Workspace bar={{ title: "Settings", hint: "Changes override config.yml. Reset restores its value." }}>
      <WorkspaceBody aside={navRail} asideWidth="nav">
        <div className="w-full min-w-0">
          {s ? (
            <>
              <RestartNotice />
              {section !== "mail" && <MailNotice s={s} />}
              {panel("general", <General s={s} />)}
              {panel("auto-apply", <AutoApply s={s} />)}
              {panel("mail", <Mail s={s} />)}
              {panel("schedule", <Schedule />)}
              {panel("targets", <Targets s={s} />)}
              {panel("models", <Models />)}
              {panel("sources", <Sources />)}
              {panel("browser", <Browser s={s} />)}
              {panel("server", <Server />)}
              {panel("danger", <DangerZone s={s} />)}
            </>
          ) : (
            <div className="py-6">
              <Skeleton className="mx-(--list-x) mb-4 h-5 w-28" />
              <SkeletonRows lead={false} rows={5} />
            </div>
          )}
        </div>
      </WorkspaceBody>
    </Workspace>
  );
}
