import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export function Section({
  title,
  count,
  description,
  actions,
  children,
  className,
  id,
}: {
  title: ReactNode;
  count?: number | undefined;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cn("scroll-mt-6", className)}>
      <div className="mb-3">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <h2 className="pane-heading flex flex-auto items-center gap-2 text-fg">
            <span>{title}</span>
            {count !== undefined && (
              <span className="tabular inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-xs leading-none font-medium text-fg-muted">
                {count.toLocaleString()}
              </span>
            )}
          </h2>
          {actions}
        </div>
        {description && <p className="pane-caption mt-1 max-w-prose">{description}</p>}
      </div>
      {children}
    </section>
  );
}

export function Subhead({ children, count, className }: { children: ReactNode; count?: number | undefined; className?: string }) {
  return (
    <div className={cn("pane-body flex items-center gap-1.5 font-semibold text-fg", className)}>
      <span>{children}</span>
      {count !== undefined && (
        <span className="tabular inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-muted px-1.5 text-2xs leading-none font-medium text-fg-muted">
          {count.toLocaleString()}
        </span>
      )}
    </div>
  );
}

export const Separator = ({ className, vertical }: { className?: string; vertical?: boolean }) => (
  <div role="separator" className={cn(vertical ? "w-px self-stretch bg-border" : "h-px w-full bg-border", className)} />
);
