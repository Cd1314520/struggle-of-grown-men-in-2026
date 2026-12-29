import { isValidElement, type ComponentProps, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "../../lib/cn";

const X = "px-[var(--list-x,1rem)]";

const shown = (n: ReactNode) => n !== undefined && n !== null && n !== false;

export type ListRowProps = Omit<ComponentProps<"a">, "title" | "ref"> & {
  href?: string;
  selected?: boolean;
  lead?: ReactNode;
  indent?: boolean;
  title: ReactNode;
  titleClassName?: string | undefined;
  badge?: ReactNode; // beside the title at every width, outside its line clamp
  secondary?: ReactNode;
  gist?: ReactNode;
  snippet?: ReactNode;
  fact?: ReactNode;
  actions?: ReactNode;
};

const ROW =
  "group relative scroll-mt-12 scroll-mb-12 text-sm text-fg outline-none transition-colors after:pointer-events-none after:absolute after:right-0 after:bottom-0 after:h-px after:bg-border/70 focus-visible:bg-subtle focus-visible:ring-2 focus-visible:ring-accent/50 focus-visible:ring-inset";

export function ListRow({
  href,
  selected,
  lead,
  indent,
  title,
  titleClassName,
  badge,
  secondary,
  gist,
  snippet,
  fact,
  actions,
  className,
  ...props
}: ListRowProps) {
  const Row = (href ? "a" : "div") as "a";
  const heading = <div className={cn("pane-body font-medium text-fg", titleClassName)}>{title}</div>;
  return (
    <Row
      role="row"
      href={href}
      aria-current={selected ? "true" : undefined}
      className={cn(
        ROW,
        X,
        "flex min-h-12 items-start gap-3 py-2.5 after:left-[var(--list-x,1rem)]",
        href && "cursor-pointer hover:bg-subtle",
        selected && "bg-muted hover:bg-muted",
        className,
      )}
      {...props}
    >
      {(lead || indent) && (
        <div role="cell" className="mt-0.5 flex size-8 shrink-0 items-center justify-center">
          {lead}
        </div>
      )}
      <div role="cell" className="min-w-0 flex-1 space-y-0.5">
        {shown(badge) ? (
          <div className="flex items-start gap-1.5">
            {heading}
            <span className="flex shrink-0">{badge}</span>
          </div>
        ) : (
          heading
        )}
        {shown(secondary) && <div className="pane-caption">{secondary}</div>}
        {shown(gist) && <div className="pane-caption">{gist}</div>}
        {shown(snippet) && <div className="pane-caption max-w-prose">{snippet}</div>}
      </div>
      {shown(fact) && (
        <div role="cell" className="tabular flex shrink-0 flex-col items-end gap-1 pt-0.5 text-right text-xs text-fg-muted whitespace-nowrap">
          {fact}
        </div>
      )}
      {shown(actions) && (
        <div role="cell" className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {actions}
        </div>
      )}
    </Row>
  );
}

export function ListGroup({
  label,
  count,
  hint,
  lead,
  sticky = true,
  className,
}: {
  label: ReactNode;
  count?: number | undefined;
  hint?: ReactNode;
  lead?: ReactNode;
  sticky?: boolean;
  className?: string;
}) {
  return (
    <div
      role="presentation"
      className={cn(
        "pane-body relative flex min-h-9 flex-wrap items-center gap-x-2 bg-subtle py-1 font-medium text-fg after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-border/70",
        sticky && "sticky top-[var(--group-top,var(--topbar-h))] z-10",
        X,
        className,
      )}
    >
      {lead}
      <span className="min-w-0 wrap-anywhere">{label}</span>
      {count !== undefined && (
        <span className="tabular inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full border border-border/80 bg-surface-raised px-1.5 text-2xs leading-none font-medium text-fg-muted">
          {count.toLocaleString()}
        </span>
      )}
      {hint && <span className="pane-caption basis-full font-normal">{hint}</span>}
    </div>
  );
}

export function ListNotice({
  tone = "neutral",
  role,
  icon,
  children,
  action,
}: {
  tone?: "neutral" | "warning";
  role?: "alert" | "status" | undefined;
  icon?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div role={role} className={cn("flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border py-2 text-sm text-fg", X)}>
      <div className="flex min-w-0 flex-1 basis-56 items-start gap-x-3">
        {icon && (
          <span
            className={cn(
              "flex h-[1lh] w-8 shrink-0 items-center justify-center [&>svg]:size-4",
              tone === "warning" ? "[&>svg]:text-warning-text" : "[&>svg]:text-fg-subtle",
            )}
          >
            {icon}
          </span>
        )}
        <div className="min-w-0 flex-1">{children}</div>
      </div>
      {action && <div className="ml-auto shrink-0">{action}</div>}
    </div>
  );
}

export function ListFooter({ center, className, ...props }: ComponentProps<"div"> & { center?: boolean }) {
  return (
    <div
      className={cn(
        "z-10 -mt-px flex min-h-11 shrink-0 items-center gap-3 border-t border-border bg-surface py-1.5 text-sm text-fg-muted lg:sticky lg:bottom-0",
        center ? "justify-center text-fg-subtle" : "justify-between",
        X,
        className,
      )}
      {...props}
    />
  );
}

const TONES = {
  neutral: "bg-subtle text-fg-muted",
  accent: "bg-accent-soft text-accent-text",
  warning: "bg-warning-soft text-warning-text",
  danger: "bg-danger-soft text-danger-text",
  info: "bg-info-soft text-info-text",
  success: "bg-success-soft text-success-text",
};
export function ListIcon({ icon, tone = "neutral", className }: { icon: LucideIcon | ReactNode; tone?: keyof typeof TONES; className?: string }) {
  const component = typeof icon === "function" || (typeof icon === "object" && icon !== null && !isValidElement(icon) && "render" in icon);
  const Icon = icon as LucideIcon;
  return (
    <span
      aria-hidden
      className={cn("tabular flex size-8 shrink-0 items-center justify-center rounded-md text-sm font-semibold [&_svg]:size-4", TONES[tone], className)}
    >
      {component ? <Icon /> : icon}
    </span>
  );
}
