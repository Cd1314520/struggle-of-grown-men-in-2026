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
        <div className="flex min-h-8 items-center gap-3">
          <h2 className="min-w-0 flex-1 text-lg font-semibold text-fg">
            {title}
            {count !== undefined && <span className="tabular ml-2 font-normal text-fg-subtle">{count.toLocaleString()}</span>}
          </h2>
          {actions}
        </div>
        {description && <p className="text-sm text-fg-muted">{description}</p>}
      </div>
      {children}
    </section>
  );
}

export function Subhead({ children, count, className }: { children: ReactNode; count?: number | undefined; className?: string }) {
  return (
    <div className={cn("text-sm font-semibold text-fg", className)}>
      {children}
      {count !== undefined && <span className="tabular ml-1.5 font-normal text-fg-subtle">{count.toLocaleString()}</span>}
    </div>
  );
}

export const Separator = ({ className, vertical }: { className?: string; vertical?: boolean }) => (
  <div role="separator" className={cn(vertical ? "w-px self-stretch bg-border" : "h-px w-full bg-border", className)} />
);
