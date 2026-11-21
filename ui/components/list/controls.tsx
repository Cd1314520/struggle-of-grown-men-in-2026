import { ArrowUpDown, ChevronRight, ListFilter, SearchX, X } from "lucide-react";
import { Popover } from "radix-ui";
import { useMemo, useState } from "react";
import type { ListGroup } from "../../../src/api-types";
import { Button, EmptyState, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "../ui";
import { cn } from "../../lib/cn";
import { plural } from "../../lib/format";
import type { Segment } from "../ui";

export function ListSortMenu({ sort, compact = false }: { sort: ListChoiceSet; compact?: boolean }) {
  const current = sort.options.find(o => o.value === sort.value) ?? sort.options[0];
  const nonDefault = sort.options[0] && sort.value !== sort.options[0].value;
  return (
    <Menu modal={false}>
      <MenuTrigger asChild>
        <Button
          variant="secondary"
          icon={<ArrowUpDown />}
          aria-label={`Sort: ${typeof current?.label === "string" ? current.label : sort.value}`}
          className={cn(
            "min-w-0 gap-1.5 px-2.5 touch:px-2.5",
            compact
              ? "@max-[42rem]/bar:w-8 @max-[42rem]/bar:px-0 touch:@max-[42rem]/bar:w-10"
              : "@max-[30rem]/bar:w-8 @max-[30rem]/bar:px-0 touch:@max-[30rem]/bar:w-10",
            nonDefault && "border-accent/25 bg-accent-soft text-accent-text hover:border-accent/40 hover:bg-accent-soft",
          )}
        >
          <span className={cn("truncate", compact ? "@max-[42rem]/bar:sr-only" : "@max-[30rem]/bar:sr-only")}>{current?.label ?? "Sort"}</span>
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className="w-52">
        <MenuLabel>Sort by</MenuLabel>
        {sort.options.map(option => {
          const checked = option.value === sort.value;
          return (
            <MenuItem
              key={option.value}
              role="menuitemradio"
              aria-checked={checked}
              checked={checked}
              onSelect={() => {
                if (!checked) sort.onChange(option.value);
              }}
            >
              {option.label}
            </MenuItem>
          );
        })}
      </MenuContent>
    </Menu>
  );
}

export function FilterMenu({
  filters,
  active,
  onToggle,
  onClear,
}: {
  filters: readonly ListGroup[];
  active: readonly string[];
  onToggle: (key: string) => void;
  onClear: () => void;
}) {
  const on = filters.filter(f => active.includes(f.key));
  if (!filters.length) return null;
  const label = on.length === 0 ? "Filter" : on.length === 1 ? (on[0]?.label ?? "Filter") : `${on.length} filters`;
  return (
    <Menu modal={false}>
      <MenuTrigger asChild>
        <Button
          variant="secondary"
          icon={
            <span className="relative flex">
              <ListFilter />
              {on.length > 0 && <span className="absolute -top-0.5 -right-0.5 hidden size-1.5 rounded-full bg-accent @max-[80rem]/bar:block" />}
            </span>
          }
          className={cn(
            "max-w-48 min-w-0 @max-[80rem]/bar:w-8 @max-[80rem]/bar:px-0 touch:@max-[80rem]/bar:w-10",
            on.length && "border-accent/25 bg-accent-soft text-accent-text hover:border-accent/40 hover:bg-accent-soft",
          )}
        >
          <span className="min-w-0 wrap-anywhere @max-[80rem]/bar:sr-only">{label}</span>
        </Button>
      </MenuTrigger>
      <MenuContent className="w-60">
        <MenuLabel>Show only</MenuLabel>
        {filters.map(f => {
          const checked = active.includes(f.key);
          return (
            <MenuItem
              key={f.key}
              role="menuitemcheckbox"
              aria-checked={checked}
              checked={checked}
              count={f.count.toLocaleString()}
              onSelect={e => {
                e.preventDefault();
                onToggle(f.key);
              }}
            >
              {f.label}
            </MenuItem>
          );
        })}
        {on.length > 0 && (
          <>
            <MenuSeparator />
            <MenuItem onSelect={onClear}>Clear filters</MenuItem>
          </>
        )}
      </MenuContent>
    </Menu>
  );
}

export function ActiveFilters({
  filters,
  active,
  total,
  q,
  onToggle,
  onClear,
  scope,
}: {
  filters: readonly ListGroup[];
  active: readonly string[];
  total: number | undefined;
  q: string;
  onToggle: (key: string) => void;
  onClear: () => void;
  scope?: { label: string; onClear: () => void } | undefined;
}) {
  if (!q.trim() && !active.length && !scope) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-(--list-x) py-1.5">
      {total !== undefined && (
        <span role="status" className="tabular text-xs font-medium whitespace-nowrap text-fg-muted">
          {plural(total, "match", "matches")}
        </span>
      )}
      {filters
        .filter(filter => active.includes(filter.key))
        .map(filter => (
          <Button
            key={filter.key}
            size="sm"
            variant="ghost"
            aria-label={`Remove filter: ${filter.label}`}
            className="min-w-0 max-w-full whitespace-normal rounded-full bg-accent-soft text-accent-text hover:bg-accent-soft hover:underline"
            onClick={() => {
              onToggle(filter.key);
            }}
          >
            <span className="min-w-0 whitespace-normal wrap-anywhere">{filter.label}</span>
            <X aria-hidden />
          </Button>
        ))}
      {scope && (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Remove group: ${scope.label}`}
          className="min-w-0 max-w-full whitespace-normal rounded-full bg-accent-soft text-accent-text hover:bg-accent-soft hover:underline"
          onClick={scope.onClear}
        >
          <span className="min-w-0 whitespace-normal wrap-anywhere">{scope.label}</span>
          <X aria-hidden />
        </Button>
      )}
      {active.length > 0 && (
        <Button size="sm" variant="link" onClick={onClear}>
          Clear filters
        </Button>
      )}
    </div>
  );
}

export interface ListChoiceSet {
  label: string;
  value: string;
  options: readonly Segment<string>[];
  onChange: (value: string) => void;
}

export function listGroupChoices(groups: readonly ListGroup[], value: string | null, label: string, onChange: (value: string | null) => void): ListChoiceSet {
  return {
    label,
    value: value ?? "all",
    options: [
      { value: "all", label: "All", count: groups.reduce((sum, group) => sum + group.count, 0) },
      ...groups.map(group => ({ value: group.key, label: group.label, count: group.count })),
    ],
    onChange: key => {
      onChange(key === "all" ? null : key);
    },
  };
}

export function ListViewMenu({
  lp,
  views,
  sort,
  filters = [],
  selection,
  pending = false,
  total,
  compact = false,
}: {
  lp: { filters: readonly string[]; toggleFilter: (key: string) => void; clearFilters: () => void };
  views?: readonly ListChoiceSet[];
  sort?: ListChoiceSet;
  filters?: readonly ListGroup[];
  selection?: string | undefined;
  total?: number | undefined;
  pending?: boolean;
  compact?: boolean;
}) {
  const active = lp.filters.length;
  const closeLabel = pending || total === undefined ? "Show results" : `Show ${plural(total, "match", "matches")}`;
  const commonFilters = useMemo(() => filters.filter(filter => !filter.key.startsWith("quality:")), [filters]);
  const qualities = useMemo(() => filters.filter(filter => filter.key.startsWith("quality:")), [filters]);
  const choices = [
    ...(views?.filter(view => view.options.length > 1).map(choice => ({ choice, showCounts: true })) ?? []),
    ...(sort ? [{ choice: sort, showCounts: false }] : []),
  ];
  const [open, setOpen] = useState(false);
  const arrangements = commonFilters.filter(filter => filter.key === "remote" || filter.key === "hybrid");
  const otherFilters = commonFilters.filter(filter => filter.key !== "remote" && filter.key !== "hybrid");
  const [qualitySearch, setQualitySearch] = useState("");
  const qualitySearchVisible = qualities.length > 6;
  const visibleQualities = qualitySearchVisible
    ? qualities.filter(filter => filter.label.toLocaleLowerCase().includes(qualitySearch.trim().toLocaleLowerCase()))
    : qualities;
  const renderFilter = (filter: ListGroup) => (
    <label key={filter.key} className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-muted touch:min-h-10">
      <input
        type="checkbox"
        checked={lp.filters.includes(filter.key)}
        onChange={() => {
          lp.toggleFilter(filter.key);
        }}
        className="size-4 shrink-0 accent-accent"
      />
      <span className="min-w-0 flex-1 wrap-anywhere">{filter.label}</span>
      {!pending && <span className="tabular text-xs text-fg-subtle">{filter.count.toLocaleString()}</span>}
    </label>
  );
  return (
    <Popover.Root
      open={open}
      onOpenChange={nextOpen => {
        setOpen(nextOpen);
        if (!nextOpen) setQualitySearch("");
      }}
    >
      <Popover.Trigger asChild>
        <Button
          variant="secondary"
          icon={<ListFilter />}
          aria-label={active > 0 ? `Filters (${active} active)` : "Filters"}
          className={cn(
            "gap-1.5 px-2.5 touch:px-2.5",
            compact
              ? active > 0
                ? "@max-[42rem]/bar:px-2"
                : "@max-[42rem]/bar:w-8 @max-[42rem]/bar:px-0 touch:@max-[42rem]/bar:w-10"
              : active > 0
                ? "@max-[26rem]/bar:px-2"
                : "@max-[26rem]/bar:w-8 @max-[26rem]/bar:px-0 touch:@max-[26rem]/bar:w-10",
            active > 0 && "border-accent/25 bg-accent-soft text-accent-text",
          )}
        >
          <span className={cn(compact ? "@max-[42rem]/bar:sr-only" : "@max-[26rem]/bar:sr-only")}>Filters</span>
          {active > 0 && (
            <span className="tabular text-xs" aria-label={`${active} active filters`}>
              {active}
            </span>
          )}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={4}
          collisionPadding={8}
          aria-label="Filters"
          className="z-50 flex max-h-[min(32rem,calc(100dvh-1rem))] w-[min(26rem,calc(100vw-1rem))] flex-col overflow-hidden animate-pop rounded-lg border border-border-strong bg-surface shadow-lg"
        >
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            <div className="flex flex-col gap-1">
              {otherFilters.map(renderFilter)}
              {arrangements.length > 0 && (
                <fieldset className="min-w-0 border-0 p-0">
                  <legend className="px-2 pt-1.5 pb-1 text-xs font-medium text-fg-subtle">
                    Work arrangement{arrangements.some(filter => lp.filters.includes(filter.key)) ? " · Any selected" : " · Either"}
                  </legend>
                  {arrangements.map(renderFilter)}
                </fieldset>
              )}
              {qualities.length > 0 && (
                <details className="group">
                  <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-2 py-1 text-sm text-fg-muted hover:bg-muted hover:text-fg touch:min-h-10 [&::-webkit-details-marker]:hidden">
                    <ChevronRight aria-hidden className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />
                    Assessed qualities
                  </summary>
                  {qualitySearchVisible && (
                    <>
                      <label className="sr-only" htmlFor="assessed-quality-search">
                        Search assessed qualities
                      </label>
                      <input
                        id="assessed-quality-search"
                        type="search"
                        value={qualitySearch}
                        onChange={event => {
                          setQualitySearch(event.target.value);
                        }}
                        placeholder="Find a quality"
                        className="my-1 h-8 w-full rounded-md border border-border-strong bg-surface px-2 text-sm outline-none focus-visible:border-accent focus-visible:ring-3 focus-visible:ring-accent/30"
                      />
                    </>
                  )}
                  {qualitySearch.trim() && !visibleQualities.length && <p className="px-2 py-2 text-sm text-fg-muted">No matching qualities</p>}
                  {visibleQualities.map(filter => (
                    <div key={filter.key}>{renderFilter(filter)}</div>
                  ))}
                </details>
              )}
              {active > 0 && (
                <button type="button" className="min-h-8 rounded-md px-2 text-left text-sm text-fg hover:bg-muted touch:min-h-10" onClick={lp.clearFilters}>
                  Clear filters
                </button>
              )}
              {choices.length > 0 && (
                <details className="group border-t border-border pt-1">
                  <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-2 py-1 text-sm text-fg-muted hover:bg-muted hover:text-fg touch:min-h-10 [&::-webkit-details-marker]:hidden">
                    <ChevronRight aria-hidden className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />
                    View{selection ? ` · ${selection}` : ""}
                  </summary>
                  <div className="flex flex-col gap-2 px-2 py-2">
                    {choices.map(({ choice, showCounts }) => (
                      <ViewChoices key={choice.label} {...choice} pending={pending} showCounts={showCounts} />
                    ))}
                  </div>
                </details>
              )}
            </div>
          </div>
          <div className="shrink-0 border-t border-border p-2">
            <Popover.Close asChild>
              <Button size="sm" variant="secondary" className="w-full justify-center">
                {closeLabel}
              </Button>
            </Popover.Close>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ViewChoices({ label, value, options, onChange, pending, showCounts }: ListChoiceSet & { pending: boolean; showCounts: boolean }) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-fg-subtle">
      {label}
      <select
        value={value}
        onChange={event => {
          if (event.target.value !== value) onChange(event.target.value);
        }}
        className="min-h-8 min-w-0 rounded-md border border-border-strong bg-surface px-2 text-sm font-normal text-fg outline-none focus-visible:border-accent focus-visible:ring-3 focus-visible:ring-accent/30 touch:min-h-10"
      >
        {options.map(option => (
          <option key={option.value} value={option.value}>
            {option.label}
            {showCounts && !pending && option.count !== undefined ? ` (${option.count.toLocaleString()})` : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

export function NoMatch({ noun, q, filtered, onClear }: { noun: string; q: string; filtered: boolean; onClear?: () => void }) {
  const q1 = q.trim();
  const clearLabel = q1 && filtered ? "Clear search and filters" : q1 ? "Clear search" : "Clear filters";
  return (
    <EmptyState
      size="sm"
      className="pt-24 wrap-anywhere"
      icon={<SearchX />}
      title={`No ${noun} match`}
      description={
        q1 && filtered
          ? "Try a different keyword or remove a filter."
          : q1
            ? "Try a different keyword."
            : filtered
              ? "Remove a filter to broaden the list."
              : undefined
      }
      action={onClear && <Button onClick={onClear}>{clearLabel}</Button>}
    />
  );
}
