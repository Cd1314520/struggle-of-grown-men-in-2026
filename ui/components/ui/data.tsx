import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { ago, agoShort, dateTime, parseAt } from "../../lib/format";
import { Tooltip } from "./tooltip";

export function scoreTone(value: number, threshold?: number | null) {
  return threshold != null && value < threshold ? "text-fg-subtle" : value >= 80 ? "text-success-text" : "text-fg";
}

export function ScoreBar({ value, threshold, className }: { value: number; threshold?: number | null | undefined; className?: string | undefined }) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div className={cn("relative h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-muted", className)} aria-hidden>
      <div
        className={cn(
          "absolute inset-y-0 left-0 rounded-full transition-[width]",
          clamped >= 80 ? "bg-success" : clamped >= (threshold ?? 0) ? "bg-accent" : "bg-fg-subtle",
        )}
        style={{ width: `${clamped}%` }}
      />
      {threshold != null && (
        <div
          className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-fg/60 ring-1 ring-surface/75"
          style={{ left: `${Math.max(0, Math.min(100, threshold))}%` }}
        />
      )}
    </div>
  );
}

export function ScoreBadge({
  value,
  threshold,
  size = "sm",
  label = "Fit",
  className,
}: {
  value: number | null;
  threshold?: number | null | undefined;
  size?: "sm" | "md";
  label?: string;
  className?: string | undefined;
}) {
  const strong = value != null && value >= 80;
  const below = value != null && threshold != null && value < threshold;
  const pillTone =
    value == null || below
      ? "border-border/70 bg-subtle text-fg-muted"
      : strong
        ? "border-success/25 bg-success-soft text-success-text"
        : "border-border bg-subtle text-fg";
  return (
    <span
      className={cn(
        "tabular inline-flex shrink-0 items-center justify-center gap-1 rounded-md border leading-none whitespace-nowrap",
        size === "md" ? "h-6 px-2 text-xs" : "h-5 px-1.5 text-xs",
        pillTone,
        className,
      )}
    >
      {label && <span className={cn("font-normal", !strong && value != null && !below && "text-fg-muted")}>{label}</span>}
      <span className="font-semibold">{value ?? "–"}</span>
    </span>
  );
}

export function Score({
  value,
  threshold,
  size = "sm",
  className,
}: {
  value: number | null;
  threshold?: number | null;
  size?: "sm" | "lg";
  className?: string;
}) {
  if (value == null) return <span className={cn("pane-caption", className)}>–</span>;
  const tone = scoreTone(value, threshold);
  if (size === "sm") return <span className={cn("pane-body tabular font-semibold", tone, className)}>{value}</span>;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <div className="tabular flex items-baseline gap-0.5 leading-none">
        <span className={cn("text-xl font-semibold", tone)}>{value}</span>
        <span className="text-xs font-normal text-fg-subtle">/100</span>
      </div>
      <ScoreBar value={value} threshold={threshold} className="w-20" />
    </div>
  );
}

const TINTS = [
  "bg-[#eef0fe] text-[#4a4ac4] dark:bg-[#1e1e3a] dark:text-[#a5a5ff]",
  "bg-[#e9f7f0] text-[#1d7a52] dark:bg-[#11251c] dark:text-[#5fd39d]",
  "bg-[#fdf4e3] text-[#96600a] dark:bg-[#2a2010] dark:text-[#f0bb63]",
  "bg-[#ebf3fe] text-[#2563c4] dark:bg-[#12203a] dark:text-[#8ab9ff]",
  "bg-[#fbeefa] text-[#a3368f] dark:bg-[#2a1228] dark:text-[#f08ad8]",
  "bg-[#eef6f7] text-[#20727d] dark:bg-[#10262a] dark:text-[#6fd0dc]",
];
export function CompanyMark({ name, size = "md", className }: { name: string; size?: "sm" | "md" | "lg"; className?: string }) {
  const words = name
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const initials = (words.length > 1 ? (words[0]?.[0] ?? "") + (words[1]?.[0] ?? "") : (words[0] ?? name).slice(0, 2)).toUpperCase();
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) | 0;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-md font-semibold select-none",
        size === "sm" ? "size-6 text-2xs" : size === "md" ? "size-8 text-xs" : "size-11 text-base",
        TINTS[Math.abs(h) % TINTS.length],
        className,
      )}
    >
      {initials}
    </span>
  );
}

export function Time({ at, short, className, prefix = "" }: { at: string | number | null | undefined; short?: boolean; className?: string; prefix?: string }) {
  if (!at) return null;
  const ms = typeof at === "number" ? at : parseAt(at);
  return (
    <Tooltip content={dateTime(ms)}>
      <time dateTime={new Date(ms).toISOString()} title={dateTime(ms)} className={cn("tabular whitespace-nowrap", className)}>
        {prefix}
        {short ? agoShort(ms) : ago(ms)}
      </time>
    </Tooltip>
  );
}

export function Properties({
  items,
  className,
}: {
  items: readonly (readonly [label: ReactNode, value: ReactNode] | false | null | undefined)[];
  className?: string;
}) {
  return (
    <div className={cn("@container", className)}>
      <dl className="pane-body grid gap-y-3 @md:grid-cols-[minmax(96px,160px)_minmax(0,1fr)] @md:gap-x-6 @md:gap-y-2">
        {items.filter(Boolean).map((item, i) => {
          const [k, v] = item as readonly [ReactNode, ReactNode];
          return (
            <div key={i} className="flex min-w-0 flex-col gap-0.5 @md:contents">
              <dt className="pane-caption">{k}</dt>
              <dd className="pane-body text-fg">{v}</dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
