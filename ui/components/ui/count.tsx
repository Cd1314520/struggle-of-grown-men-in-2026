import { cn } from "../../lib/cn";

export function Count({
  value,
  tone = "neutral",
  badge,
  className,
}: {
  value: number;
  tone?: "neutral" | "accent" | "warning";
  badge?: boolean;
  className?: string;
}) {
  if (!value) return null;
  const label = badge ? (value > 99 ? "99+" : String(value)) : value > 999 ? `${Math.floor(value / 1000)}k` : String(value);
  return (
    <span
      className={cn(
        "tabular inline-flex shrink-0 items-center justify-center rounded-full leading-none font-medium",
        badge
          ? cn(
              "h-4 min-w-4 px-1 text-[10px] ring-2 ring-surface",
              tone === "accent" ? "bg-accent text-accent-fg" : tone === "warning" ? "bg-warning-soft text-warning-text" : "bg-muted text-fg-muted",
            )
          : cn(
              "h-[18px] min-w-[20px] px-1.5 text-2xs",
              tone === "accent" ? "bg-accent-soft text-accent-text" : tone === "warning" ? "bg-warning-soft text-warning-text" : "bg-muted text-fg-muted",
            ),
        className,
      )}
    >
      {label}
    </span>
  );
}
