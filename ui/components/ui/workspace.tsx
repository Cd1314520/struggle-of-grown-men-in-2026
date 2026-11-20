import { Info } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Button } from "./button";
import { SkeletonRows } from "./feedback";
import { Tooltip } from "./tooltip";

export interface WorkspaceBarProps {
  title: ReactNode;
  titleAs?: "h1" | "h2";
  count?: number | undefined;
  noun?: string;
  meta?: ReactNode;
  back?: ReactNode;
  tabs?: ReactNode;
  tabsRow?: ReactNode;
  search?: ReactNode;
  controls?: ReactNode;
  actions?: ReactNode;
  hint?: string;
}

const LINE = "flex min-w-0 shrink-0 items-center";

export function WorkspaceBar({
  frame = "page",
  pinSearch = false,
  title,
  titleAs: Title = "h1",
  count,
  noun,
  meta,
  back,
  tabs,
  tabsRow,
  search,
  controls,
  actions,
  hint,
}: WorkspaceBarProps & { frame?: "page" | "column"; pinSearch?: boolean }) {
  const col = frame === "column";
  const tools = !!(search || controls || actions);
  const split = col && !!tabs && tools;
  return (
    <div
      className={cn(
        "@container/bar z-20 flex shrink-0 flex-wrap items-center gap-x-3 border-b border-border bg-surface px-(--list-x)",
        col ? "lg:relative lg:before:absolute lg:before:inset-x-0 lg:before:top-12 lg:before:h-px lg:before:bg-border" : "lg:sticky lg:top-0",
        pinSearch && "max-lg:sticky max-lg:top-[calc(3rem+env(safe-area-inset-top))]",
      )}
    >
      <div
        className={cn(
          LINE,
          "order-1 min-h-12 max-w-full flex-wrap gap-x-2",
          col && (search ? "lg:shrink-0" : "lg:flex-1"),
          noun && count !== undefined ? "max-lg:order-0 max-lg:min-h-0 max-lg:basis-full max-lg:pt-3" : "max-lg:sr-only",
        )}
      >
        {back}
        <Title className="pane-body font-medium text-fg max-lg:sr-only">{title}</Title>
        {count !== undefined && (
          <span className="tabular shrink-0 text-sm text-fg-subtle max-lg:text-fg-muted">
            {count.toLocaleString()}
            {noun && <span className="lg:hidden"> {noun}</span>}
          </span>
        )}
        {meta && <span className="pane-caption basis-full max-lg:hidden">{meta}</span>}
      </div>
      {tabs && <div className={cn(LINE, "order-1 min-h-12 min-w-0 max-lg:flex-1 lg:order-2 lg:ml-3 [&_[role=tablist]]:min-w-0")}>{tabs}</div>}
      {tabs && tools && <div aria-hidden className={cn("order-3 basis-full", !split && "lg:hidden")} />}
      {search && (
        <div
          className={cn(
            LINE,
            "order-4 h-12 flex-1 touch:h-14 [&>*]:w-full",
            col
              ? cn("lg:h-12 lg:min-w-36 lg:[&_input]:text-ellipsis", split ? "lg:order-4" : "lg:order-2 lg:basis-24")
              : "lg:ml-auto lg:h-12 lg:w-56 lg:flex-none lg:@[80rem]/bar:w-64",
          )}
        >
          {search}
        </div>
      )}
      {controls && (
        <div className={cn(LINE, "order-5 min-h-12 max-w-full flex-wrap gap-2 py-1 touch:min-h-14 lg:min-h-12", !search && !col && "lg:ml-auto")}>
          {controls}
        </div>
      )}
      {actions && (
        <div
          className={cn(
            LINE,
            "order-6 min-h-12 max-w-full flex-wrap gap-1.5 py-1 touch:min-h-14 lg:min-h-12",
            tabs && "max-lg:order-2 max-lg:min-h-12",
            controls && "lg:-ml-1",
            !search && !controls && "ml-auto",
          )}
        >
          {actions}
        </div>
      )}
      {hint && !col && (
        <div className={cn(LINE, "order-7 h-12 max-lg:hidden", !tools && "ml-auto")}>
          <Tooltip content={hint}>
            <Button variant="ghost" size="icon-sm" aria-label="About this page" icon={<Info />} className="-mr-1.5" />
          </Tooltip>
        </div>
      )}
      {tabsRow && (
        <div className="order-10 -mx-(--list-x) flex h-11 min-w-0 basis-[calc(100%+2*var(--list-x))] items-center border-t border-border/70 px-(--list-x) touch:h-12 [&_[role=tablist]]:min-w-0 [&_[role=tablist]]:flex-1">
          {tabsRow}
        </div>
      )}
    </div>
  );
}

export function Workspace({
  frame = "page",
  bar,
  notice,
  footer,
  loading,
  bodyRole,
  bodyLabel,
  className,
  children,
  "aria-label": ariaLabel,
  "aria-rowcount": rowCount,
}: {
  frame?: "page" | "column";
  bar?: WorkspaceBarProps;
  notice?: ReactNode;
  footer?: ReactNode;
  loading?: boolean;
  bodyRole?: "table" | "list" | "none";
  bodyLabel?: string;
  className?: string;
  children: ReactNode;
  "aria-label"?: string;
  "aria-rowcount"?: number | undefined;
}) {
  const col = frame === "column";
  const pinSearch = bodyRole === "table" && !!bar?.search && !!bar.controls;
  return (
    <section
      aria-label={ariaLabel}
      className={cn(
        "@container/ws flex min-w-0 flex-col bg-surface [--list-x:1rem] max-lg:min-h-[calc(100dvh-3rem)] max-lg:pb-[calc(3.5rem+1px+env(safe-area-inset-bottom))]",
        col ? "max-lg:sm:[--list-x:1.5rem] lg:h-full" : "min-h-full sm:[--list-x:1.5rem]",
        className,
      )}
    >
      {bar && <WorkspaceBar frame={frame} pinSearch={pinSearch} {...bar} />}
      {notice}
      <div
        role={bodyRole === "none" ? undefined : bodyRole}
        aria-label={bodyLabel}
        aria-rowcount={rowCount}
        className={cn(
          "min-w-0 [--group-top:3rem]",
          col
            ? "lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:[--group-top:0px]"
            : cn("flex flex-1 flex-col", bar?.tabsRow ? "lg:[--group-top:calc(5.75rem+2px)]" : "lg:[--group-top:calc(3rem+1px)]"),
          pinSearch && "max-lg:[&_[role=row].sticky]:static",
          loading && "opacity-60 transition-opacity",
        )}
      >
        {children}
      </div>
      {footer}
    </section>
  );
}

export function WorkspaceSection({
  title,
  count,
  description,
  actions,
  id,
  flush,
  tone,
  className,
  children,
}: {
  title: ReactNode;
  count?: number | undefined;
  description?: ReactNode;
  actions?: ReactNode;
  id?: string;
  flush?: boolean;
  tone?: "danger";
  className?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className={cn("scroll-mt-14 border-b border-border", !flush && "pb-4", className)}>
      <div className={cn("flex flex-wrap items-start gap-x-3 gap-y-2 px-(--list-x) pt-4", flush ? "pb-2" : "pb-3")}>
        <div className="min-w-0 flex-1 basis-60">
          <h2 className={cn("pane-heading", tone === "danger" ? "text-danger-text" : "text-fg")}>
            {title}
            {count !== undefined && <span className="tabular ml-2 font-normal text-fg-muted">{count.toLocaleString()}</span>}
          </h2>
          {description && <p className="pane-caption mt-1 max-w-prose">{description}</p>}
        </div>
        {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
      </div>
      <div className={cn(!flush && "px-(--list-x)")}>{children}</div>
    </section>
  );
}

const ASIDE = {
  nav: "lg:w-52",
  rail: "xl:w-88",
  pane: "lg:w-80 xl:w-104",
};
export function WorkspaceBody({
  aside,
  asideSide = "right",
  asideWidth = "rail",
  className,
  children,
}: {
  aside: ReactNode;
  asideSide?: "left" | "right";
  asideWidth?: keyof typeof ASIDE;
  className?: string;
  children: ReactNode;
}) {
  const at = asideWidth === "rail" ? "xl" : "lg";
  const left = asideSide === "left";
  return (
    <div className={cn("flex min-w-0 flex-1 flex-col", at === "xl" ? "xl:flex-row" : "lg:flex-row", className)}>
      <div className={cn("min-w-0 flex-1", left && asideWidth !== "nav" && "order-2")}>{children}</div>
      <aside
        className={cn(
          "min-w-0 shrink-0 border-border",
          ASIDE[asideWidth],
          asideWidth === "nav"
            ? "sticky top-12 z-10 order-first border-b bg-surface lg:top-[calc(3rem+1px)] lg:h-[calc(var(--app-h)-3rem-1px)] lg:overflow-y-auto lg:border-r lg:border-b-0 lg:bg-surface lg:backdrop-blur-none"
            : cn(at === "xl" ? "xl:border-l" : "lg:border-l", "max-lg:border-t", at === "xl" && "lg:max-xl:border-t"),
          left && asideWidth !== "nav" && cn("order-first", at === "xl" ? "xl:border-r xl:border-l-0" : "lg:border-r lg:border-l-0"),
        )}
      >
        {aside}
      </aside>
    </div>
  );
}

export function ListBody({
  label,
  role = "table",
  rowCount,
  loading,
  className,
  children,
}: {
  label: string;
  role?: "table" | "list";
  rowCount?: number | undefined;
  loading?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div role={role} aria-label={label} aria-rowcount={rowCount} className={cn("min-w-0 [--group-top:3rem] lg:[--group-top:calc(3rem+1px)]", className)}>
      {loading ? <SkeletonRows rows={4} /> : children}
    </div>
  );
}
