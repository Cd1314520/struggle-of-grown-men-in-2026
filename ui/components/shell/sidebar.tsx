import { ChevronDown, Keyboard, Menu as MenuIcon, Monitor, Moon, Palette, Search, SquarePen, Sun, X } from "lucide-react";
import type { Summary } from "../../../src/api-types";
import { useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { modKey } from "../../lib/hotkeys";
import { href, useRoute } from "../../lib/router";
import { setTheme, useTheme } from "../../lib/theme";
import { Count, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tooltip } from "../ui";
import { NAV, navItem, TABS, type NavItem } from "./nav";
import { useShell } from "./state";

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("flex size-5 items-center justify-center rounded-[5px] bg-accent text-accent-fg", className)} aria-hidden>
      <svg viewBox="0 0 16 16" className="size-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 8.5 6.5 12 13 4.5" />
      </svg>
    </span>
  );
}

function NavLink({
  item,
  active,
  summary,
  onNavigate,
}: {
  item: NavItem;
  active: boolean;
  summary: Summary | undefined;
  onNavigate?: (() => void) | undefined;
}) {
  const badge = summary && item.badge?.(summary);
  const about = summary && badge && badge.value > 0 ? item.describe?.(summary) : undefined;
  const Icon = item.icon;
  return (
    <Tooltip content={about} side="right">
      <a
        href={href(item.page)}
        data-nav={item.page}
        aria-current={active ? "page" : undefined}
        aria-description={about}
        onClick={onNavigate}
        className={cn(
          "group flex h-7 items-center gap-2 rounded-md px-2 text-sm font-medium transition-colors touch:h-10",
          active ? "bg-muted text-fg" : "text-fg-muted hover:bg-muted/40 hover:text-fg",
        )}
      >
        <Icon className={cn("size-4 shrink-0", active ? "text-fg" : "text-fg-muted group-hover:text-fg")} strokeWidth={1.75} />
        <span className="flex-1 truncate">{item.label}</span>
        {badge && <Count value={badge.value} tone={badge.tone} />}
      </a>
    </Tooltip>
  );
}

function WorkspaceMenu({ inMore = false }: { inMore?: boolean }) {
  const theme = useTheme();
  const { setMenuOpen, setShortcutsOpen } = useShell();
  const themes = [
    ["light", "Light", Sun],
    ["dark", "Dark", Moon],
    ["system", "System", Monitor],
  ] as const;
  return (
    <Menu>
      <MenuTrigger className="flex h-8 min-w-0 touch:h-10 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-accent/30">
        {inMore ? <Palette className="size-4 shrink-0 text-fg-muted" /> : <Logo />}
        <span className="min-w-0 truncate text-sm font-semibold text-fg">{inMore ? "Appearance & shortcuts" : "Auto Apply"}</span>
        <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" />
      </MenuTrigger>
      <MenuContent align="start" className="w-56">
        <MenuLabel>Theme</MenuLabel>
        {themes.map(([value, label, Icon]) => (
          <MenuItem
            key={value}
            icon={<Icon />}
            checked={theme === value}
            onSelect={() => {
              setTheme(value);
            }}
          >
            {label}
          </MenuItem>
        ))}
        <div className="[@media(pointer:coarse)]:hidden">
          <MenuSeparator />
          <MenuItem
            icon={<Keyboard />}
            shortcut="?"
            onSelect={() => {
              if (inMore) setMenuOpen(false);
              setShortcutsOpen(true);
            }}
          >
            Keyboard shortcuts
          </MenuItem>
        </div>
      </MenuContent>
    </Menu>
  );
}

const HEAD_BUTTON =
  "flex size-7 shrink-0 items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-muted/40 hover:text-fg touch:size-10 [&_svg]:size-4";

export function SidebarContent({ onNavigate, more }: { onNavigate?: () => void; more?: boolean }) {
  const { page } = useRoute();
  const { data: summary } = useSummary();
  const { setPaletteOpen, setAddOpen, setMenuOpen } = useShell();
  const secondary = !TABS.includes(page) && navItem(page);
  const group = (g: NavItem["group"]) =>
    NAV.filter(n => n.group === g && (more ? !TABS.includes(n.page) : TABS.includes(n.page))).map(item => (
      <NavLink key={item.page} item={item} active={page === item.page} summary={summary} onNavigate={onNavigate} />
    ));
  if (more) {
    return (
      <div className="flex h-full flex-col gap-3 overflow-y-auto px-2.5 pt-2 pb-2.5">
        <div className="flex shrink-0 items-center justify-between px-2">
          <span className="text-base font-semibold text-fg" aria-hidden>
            More
          </span>
          <button
            type="button"
            aria-label="Close More"
            className={HEAD_BUTTON}
            onClick={() => {
              setMenuOpen(false);
            }}
          >
            <X />
          </button>
        </div>
        <nav aria-label="More destinations" className="flex flex-col gap-px">
          <div className="flex h-7 items-center px-2 text-xs font-medium text-fg-subtle">Workspace</div>
          {group("workspace")}
          <div className="mt-3 flex h-7 items-center px-2 text-xs font-medium text-fg-subtle">Library</div>
          {group("library")}
          <div className="mt-3 flex h-7 items-center px-2 text-xs font-medium text-fg-subtle">System</div>
          {group("system")}
        </nav>
        <div className="flex border-t border-border pt-2">
          <WorkspaceMenu inMore />
        </div>
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col gap-5 px-2.5 pt-2 pb-2.5">
      <div className="flex h-[50px] items-center gap-0.5">
        <WorkspaceMenu />
        <Tooltip content="Search" shortcut={`${modKey} K`}>
          <button
            type="button"
            aria-label="Search"
            onClick={() => {
              onNavigate?.();
              setPaletteOpen(true);
            }}
            className={HEAD_BUTTON}
          >
            <Search />
          </button>
        </Tooltip>
        <Tooltip content="Add a posting">
          <button
            type="button"
            aria-label="Add a posting"
            onClick={() => {
              onNavigate?.();
              setAddOpen(true);
            }}
            className={cn(HEAD_BUTTON, "border border-border bg-surface shadow-xs hover:border-border-strong hover:bg-subtle")}
          >
            <SquarePen />
          </button>
        </Tooltip>
      </div>
      <nav aria-label="Sections" className="flex flex-col gap-px">
        {group("workspace")}
      </nav>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label="More"
        aria-current={secondary ? "true" : undefined}
        onClick={() => {
          setMenuOpen(true);
        }}
        className={cn(
          "flex h-8 items-center gap-2 rounded-md px-2 text-sm font-medium touch:h-10",
          secondary ? "bg-muted text-fg" : "text-fg-muted hover:bg-muted/40 hover:text-fg",
        )}
      >
        <MenuIcon className="size-4" strokeWidth={1.75} />
        <span className="flex-1 text-left">More</span>
        {secondary && <span className="text-xs text-fg-muted">{secondary.label}</span>}
      </button>
    </div>
  );
}
