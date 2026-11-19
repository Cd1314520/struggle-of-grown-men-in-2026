import { ChevronDown, ListFilter, SearchX, SlidersHorizontal } from "lucide-react";
import type { ListGroup } from "../../../src/api-types";
import { Button, EmptyState, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "../ui";
import { cn } from "../../lib/cn";
import { setParams } from "../../lib/router";
import type { Segment } from "../ui";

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
}: {
  lp: { filters: readonly string[]; toggleFilter: (key: string) => void };
  views?: readonly ListChoiceSet[];
  sort?: ListChoiceSet;
  filters?: readonly ListGroup[];
  selection?: string | undefined;
}) {
  const active = lp.filters.length;
  const label = selection ?? "View";
  return (
    <Menu modal={false}>
      <MenuTrigger asChild>
        <Button
          variant="secondary"
          icon={selection ? undefined : <SlidersHorizontal />}
          className={cn("max-w-36 gap-1.5 px-2.5 touch:px-2.5", active > 0 && "border-accent/25 bg-accent-soft text-accent-text")}
        >
          <span className="min-w-0 wrap-anywhere">{label}</span>
          {active > 0 && (
            <span className="tabular text-xs" aria-label={`${active} active filters`}>
              {active}
            </span>
          )}
          {selection && <ChevronDown className="size-3.5 shrink-0" />}
        </Button>
      </MenuTrigger>
      <MenuContent aria-label="View options" className="max-h-(--radix-dropdown-menu-content-available-height) w-56 overflow-y-auto">
        {views
          ?.filter(view => view.options.length > 1)
          .map(view => (
            <ViewChoices key={view.label} {...view} />
          ))}
        {filters.length > 0 && (
          <>
            <MenuLabel>Filters</MenuLabel>
            {filters.map(filter => (
              <MenuItem
                key={filter.key}
                role="menuitemcheckbox"
                aria-checked={lp.filters.includes(filter.key)}
                checked={lp.filters.includes(filter.key)}
                count={filter.count > 0 ? filter.count.toLocaleString() : undefined}
                onSelect={event => {
                  event.preventDefault();
                  lp.toggleFilter(filter.key);
                }}
              >
                {filter.label}
              </MenuItem>
            ))}
          </>
        )}
        {active > 0 && (
          <MenuItem
            onSelect={() => {
              setParams({ filter: null, page: null });
            }}
          >
            Clear filters
          </MenuItem>
        )}
        {sort && <ViewChoices {...sort} last />}
      </MenuContent>
    </Menu>
  );
}

function ViewChoices({ label, value, options, onChange, last }: ListChoiceSet & { last?: boolean }) {
  return (
    <>
      <MenuLabel>{label}</MenuLabel>
      {options.map(option => (
        <MenuItem
          key={option.value}
          role="menuitemradio"
          aria-checked={option.value === value}
          checked={option.value === value}
          count={option.count ? option.count.toLocaleString() : undefined}
          onSelect={() => {
            if (option.value !== value) onChange(option.value);
          }}
        >
          <span
            className={cn(option.count && option.tone === "warning" && "text-warning-text", option.count && option.tone === "danger" && "text-danger-text")}
          >
            {option.label}
          </span>
        </MenuItem>
      ))}
      {!last && <MenuSeparator />}
    </>
  );
}

export function NoMatch({ noun, q, filtered, onClear }: { noun: string; q: string; filtered: boolean; onClear: () => void }) {
  const q1 = q.trim();
  return (
    <EmptyState
      size="sm"
      className="pt-24"
      icon={<SearchX />}
      title={`No ${noun} match`}
      description={q1 ? `Nothing matches “${q1}”${filtered ? " with these filters" : ""}.` : "Nothing fits these filters."}
      action={<Button onClick={onClear}>{q1 && filtered ? "Clear search and filters" : q1 ? "Clear search" : "Clear filters"}</Button>}
    />
  );
}
