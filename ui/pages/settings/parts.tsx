import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export function SettingsPanel({
  id,
  title,
  description,
  actions,
  notice,
  footer,
  tone,
  children,
}: {
  id: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  notice?: ReactNode;
  footer?: ReactNode;
  tone?: "danger";
  children: ReactNode;
}) {
  return (
    <section id={id} role="region" aria-label={title} className="max-w-[56rem] scroll-mt-28 pb-6 lg:scroll-mt-12">
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-(--list-x) pt-6 pb-3">
        <div className="min-w-0 flex-1 basis-48">
          <h2 className={cn("pane-title", tone === "danger" ? "text-danger-text" : "text-fg")}>{title}</h2>
          {description && <div className="pane-caption mt-1 max-w-[65ch] [overflow-wrap:anywhere]">{description}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {notice}
      <div className="min-w-0 divide-y divide-border/70 px-(--list-x) [&>h3]:border-t-0 [&>h3+*]:border-t-0">{children}</div>
      {footer && <div className="pane-caption mx-(--list-x) border-t border-border/70 pt-3">{footer}</div>}
    </section>
  );
}

export function SettingsGroup({ title }: { title: string }) {
  return <h3 className="pane-heading pt-6 pb-1.5 text-fg first:pt-2">{title}</h3>;
}

export function SettingRow({
  label,
  tag,
  description,
  children,
  stack,
  block,
  className,
}: {
  label: string;
  tag?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  stack?: boolean;
  block?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "grid min-w-0 gap-x-5 gap-y-1.5 py-3.5",
        block ? "grid-cols-1" : stack ? "sm:grid-cols-[minmax(0,1fr)_auto]" : "grid-cols-[minmax(0,1fr)_auto]",
        className,
      )}
    >
      <div className="pane-body min-w-0 self-center font-medium [overflow-wrap:anywhere]">
        {label}
        {tag}
      </div>
      {description && (
        <div className={cn("pane-caption min-w-0 max-w-[65ch] space-y-2 [overflow-wrap:anywhere]", !block && !stack && "max-sm:col-span-2")}>{description}</div>
      )}
      {children !== undefined && (
        <div
          className={cn(
            "pane-body flex min-w-0 flex-wrap items-center gap-2",
            block && "mt-1.5",
            !block && "sm:col-start-2 sm:row-start-1 sm:max-w-[26rem] sm:self-start sm:justify-end",
            !block && !!description && "sm:row-span-2",
            !block && !stack && "col-start-2 row-start-1 max-sm:justify-end",
            stack && "max-sm:mt-1.5",
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}
