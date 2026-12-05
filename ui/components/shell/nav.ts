import {
  Activity,
  Archive,
  FileText,
  Handshake,
  Inbox,
  LayoutGrid,
  ListChecks,
  MessageSquareText,
  Rocket,
  Send,
  Settings,
  UserRound,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import type { Summary } from "../../../src/api-types";
import { plural } from "../../lib/format";
import type { Page } from "../../lib/router";

export interface NavItem {
  page: Page;
  label: string;
  icon: LucideIcon;
  group: "workspace" | "library" | "system";
  go?: string;
  aliases?: string;
  badge?: (s: Summary) => { value: number; tone: "neutral" | "accent" | "warning" } | null;
  describe?: (s: Summary) => string;
}

const parts = (pairs: readonly (readonly [number, string])[]) =>
  pairs
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n.toLocaleString()} ${what}`)
    .join(", ");

export function pipelineAttention(a: Summary["attention"]): number {
  return a.confirmSubmit + a.manual + a.coverLetter + a.ambiguous + a.failed + a.blocked;
}

export const NAV: readonly NavItem[] = [
  { page: "overview", label: "Today", icon: LayoutGrid, group: "workspace", go: "o", aliases: "overview home dashboard" },
  {
    page: "review",
    label: "Review",
    icon: Inbox,
    group: "workspace",
    go: "r",
    aliases: "triage queue approve",
    badge: s => ({ value: s.attention.review, tone: "accent" }),
    describe: s => `${plural(s.attention.review, "posting")} to review`,
  },
  {
    page: "applications",
    label: "Applications",
    icon: Send,
    group: "workspace",
    go: "a",
    aliases: "sent interviews offers followups",
    badge: s => ({ value: s.attention.applications ?? s.quiet, tone: "warning" }),
    describe: s =>
      parts([
        [s.attention.applications ?? 0, "need your action"],
        [s.quiet, `gone quiet for ${s.quietDays}+ days`],
      ]),
  },
  {
    page: "questions",
    label: "Questions",
    icon: MessageSquareText,
    group: "workspace",
    go: "q",
    aliases: "answers forms",
    badge: s => ({ value: s.attention.questions, tone: "warning" }),
    describe: s => `${plural(s.attention.questions, "question")} to answer`,
  },
  {
    page: "pipeline",
    label: "Pipeline",
    icon: Workflow,
    group: "workspace",
    go: "p",
    aliases: "failed blocked applying assessing",
    badge: s => ({ value: pipelineAttention(s.attention), tone: "warning" }),
    describe: ({ attention: a }) =>
      parts([
        [a.confirmSubmit, a.confirmSubmit === 1 ? "submit to OK" : "submits to OK"],
        [a.manual, a.manual === 1 ? "browser hand-off" : "browser hand-offs"],
        [a.coverLetter, a.coverLetter === 1 ? "cover letter" : "cover letters"],
        [a.ambiguous, "to check if sent"],
        [a.failed, "failed"],
        [a.blocked, "blocked by site"],
      ]),
  },
  { page: "referrals", label: "Referrals", icon: Handshake, group: "workspace", aliases: "outreach contacts networking" },
  { page: "outreach", label: "Early outreach", icon: Rocket, group: "workspace", aliases: "founders hiring managers emails leads" },
  { page: "archive", label: "Archive", icon: Archive, group: "library", go: "h", aliases: "held rejected history" },
  { page: "activity", label: "Activity", icon: Activity, group: "library", go: "l", aliases: "highlights blockers log events" },
  { page: "resume", label: "Resume", icon: FileText, group: "library", aliases: "cv pdf" },
  {
    page: "profile",
    label: "Profile",
    icon: UserRound,
    group: "library",
    aliases: "targets rubric companies answers",
    badge: s => (s.profileProblems.length ? { value: s.profileProblems.length, tone: "warning" } : null),
    describe: s => `${plural(s.profileProblems.length, "file")} to fix`,
  },
  {
    page: "setup",
    label: "Setup",
    icon: ListChecks,
    group: "system",
    aliases: "onboarding checklist",
    badge: s => (s.setupRemaining ? { value: s.setupRemaining, tone: "warning" } : null),
    describe: s => `${plural(s.setupRemaining, "step")} left`,
  },
  { page: "settings", label: "Settings", icon: Settings, group: "system", go: "s", aliases: "config mail models auto apply" },
];
export const TABS: readonly Page[] = ["overview", "review", "applications"];
export const navItem = (page: Page) => NAV.find(n => n.page === page);

export function moreAttention(summary: Summary | undefined): number {
  if (!summary) return 0;
  return NAV.filter(n => !TABS.includes(n.page)).reduce((total, item) => total + (item.badge?.(summary)?.value ?? 0), 0);
}
