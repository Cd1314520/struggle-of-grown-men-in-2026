import {
  CalendarDays,
  ClipboardList,
  Inbox,
  ListChecks,
  MailX,
  MessageSquareText,
  Radar,
  ShieldBan,
  Timer,
  TriangleAlert,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import type { ListGroup, Summary } from "../../../src/api-types";
import { MINUTE, plural } from "../../lib/format";
import { PROFILE_LABEL } from "../../lib/labels";

export interface TodayAction {
  label: string;
  description: string;
  details?: readonly string[];
  count?: number;
  href: string;
  cta: string;
  icon: LucideIcon;
  tone: "accent" | "warning" | "danger" | "neutral";
}

export function todayActions(summary: Summary, groups: readonly ListGroup[] = []) {
  const a = summary.attention;
  const applications = (key: string) => groups.find(g => g.key === key)?.count ?? 0;
  const fresh = summary.setupRemaining > 0 && !Object.values(summary.counts).some(Boolean);
  const work: TodayAction[] = [];
  const system: TodayAction[] = [];
  const radar: TodayAction[] = [];

  if (fresh)
    work.push({
      label: "Set up Auto Apply",
      description: "Get your models, resume, profile, and mailbox ready. Setup checks each step as you go.",
      href: "#setup",
      cta: "Start setup",
      icon: ListChecks,
      tone: "accent",
    });

  const offers = applications("offer");
  if (offers)
    work.push({
      label: "Offers to consider",
      description: "An employer has made an offer.",
      count: offers,
      href: "#applications?group=offer",
      cta: "Open offers",
      icon: ClipboardList,
      tone: "accent",
    });

  // Distinct gate types share a single Pipeline destination. Keep the details visible
  // without listing the same queue as several competing actions.
  const gates = [
    a.ambiguous > 0 && `${plural(a.ambiguous, "uncertain submission")} to verify`,
    a.confirmSubmit > 0 && `${plural(a.confirmSubmit, "submission")} to approve`,
    a.manual > 0 && plural(a.manual, "browser hand-off"),
    a.coverLetter > 0 && `${plural(a.coverLetter, "cover letter")} to write`,
  ].filter((item): item is string => Boolean(item));
  const gateTotal = a.ambiguous + a.confirmSubmit + a.manual + a.coverLetter;
  if (gates.length)
    work.push({
      label: "Pipeline items need your input",
      description: "Choose the next step for each application in the pipeline.",
      details: gates,
      count: gateTotal,
      href: "#pipeline?group=needs_you",
      cta: "Review pipeline inputs",
      icon: Workflow,
      tone: "warning",
    });
  if (a.questions)
    work.push({
      label: "Questions to answer",
      description: "Answers are holding up applications.",
      count: a.questions,
      href: "#questions",
      cta: "Open Questions",
      icon: MessageSquareText,
      tone: "warning",
    });
  const followups = applications("your_move");
  if (followups)
    work.push({
      label: "Employer follow-ups",
      description: "Review the next steps employers requested.",
      count: followups,
      href: "#applications?group=your_move",
      cta: "Open follow-ups",
      icon: ClipboardList,
      tone: "warning",
    });
  if (a.review)
    work.push({
      label: "Postings to review",
      description: "Assessed matches waiting for your decision.",
      count: a.review,
      href: "#review",
      cta: "Open Review",
      icon: Inbox,
      tone: "accent",
    });
  if (a.failed)
    work.push({
      label: "Failed applications",
      description: "Check each error and decide whether to retry or set it aside.",
      count: a.failed,
      href: "#pipeline?group=failed",
      cta: "See failed applications",
      icon: TriangleAlert,
      tone: "danger",
    });
  if (a.blocked)
    work.push({
      label: "Blocked by site",
      description: "Finish the browser step or set the application aside.",
      count: a.blocked,
      href: "#pipeline?group=blocked",
      cta: "See blocked applications",
      icon: ShieldBan,
      tone: "warning",
    });

  const digest = summary.digest;
  const digestError = digest.enabled && (digest.deliveryState === "failed" || digest.deliveryState === "abandoned");
  if (!fresh && !summary.gmail.connected)
    system.push({
      label: "Mailbox disconnected",
      description: `Connect Gmail to track replies and verification codes.${digestError ? " The daily digest also failed." : ""}`,
      href: "#settings/mail",
      cta: "Open mail settings",
      icon: MailX,
      tone: "warning",
    });
  else if (digestError)
    system.push({
      label: "Daily digest failed",
      description: "The questions digest did not go out. Check delivery in mail settings.",
      href: "#settings/mail",
      cta: "Open mail settings",
      icon: TriangleAlert,
      tone: "danger",
    });
  const problems = summary.profileProblems;
  if (!fresh && summary.setupRemaining)
    system.push({
      label: "Finish setting up",
      description: problems.length
        ? `${problems.map(file => PROFILE_LABEL[file] ?? file).join(", ")} ${problems.length === 1 ? "needs" : "need"} attention. ${plural(summary.setupRemaining, "setup step")} ${summary.setupRemaining === 1 ? "remains" : "remain"}.`
        : `${plural(summary.setupRemaining, "setup step")} ${summary.setupRemaining === 1 ? "remains" : "remain"} before Auto Apply is ready.`,
      href: "#setup",
      cta: "Open setup",
      icon: ListChecks,
      tone: "warning",
    });
  else if (!fresh && problems.length)
    system.push({
      label: "Finish your profile",
      description: `${problems.map(file => PROFILE_LABEL[file] ?? file).join(", ")} ${problems.length === 1 ? "needs" : "need"} attention.`,
      href: problems.length === 1 ? (problems[0] === "resume" ? "#resume" : `#profile/${problems[0]}`) : "#profile",
      cta: problems.length === 1 && problems[0] === "resume" ? "Open Resume" : "Open Profile",
      icon: ListChecks,
      tone: "warning",
    });
  const sinceScan = summary.lastScan ? Date.now() - Date.parse(summary.lastScan) : Infinity;
  if (!fresh && !summary.running.scan && summary.scanMinutes > 0 && sinceScan > 3 * summary.scanMinutes * MINUTE)
    system.push({
      label: "Scans are behind",
      description: `No recent scan on the ${summary.scanMinutes}-minute schedule.`,
      href: "#activity",
      cta: "Check scan activity",
      icon: Radar,
      tone: "warning",
    });

  const upcoming = applications("upcoming");
  if (upcoming)
    radar.push({
      label: "Coming up",
      description: "Scheduled next steps for your applications.",
      count: upcoming,
      href: "#applications?group=upcoming",
      cta: "See upcoming steps",
      icon: CalendarDays,
      tone: "neutral",
    });
  const quiet = applications("quiet");
  if (quiet)
    radar.push({
      label: "Gone quiet",
      description: "Applications waiting on an employer after a step.",
      count: quiet,
      href: "#applications?group=quiet",
      cta: "See quiet applications",
      icon: Timer,
      tone: "neutral",
    });

  return { work, system, radar };
}
