import { Menu as MenuIcon, Plus, Search, WifiOff } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { Toaster } from "sonner";
import { useSummary } from "../../lib/api";
import { cn } from "../../lib/cn";
import { typing, useHotkeys } from "../../lib/hotkeys";
import { useOnline } from "../../lib/live";
import { href, navigate, useRoute } from "../../lib/router";
import { scrollPageTop } from "../../lib/scroller";
import { useTheme } from "../../lib/theme";
import { Count, Sheet } from "../ui";
import { AddPostingDialog } from "./add-posting";
import { CommandPalette } from "./command-palette";
import { moreAttention, NAV, navItem, TABS } from "./nav";
import { ShortcutsDialog } from "./shortcuts";
import { SidebarContent } from "./sidebar";
import { useShell } from "./state";

function TabBar() {
  const { page } = useRoute();
  const { data: summary } = useSummary();
  const { menuOpen, setMenuOpen } = useShell();
  const onMore = !TABS.includes(page) && !!navItem(page);
  const hiddenCount = moreAttention(summary);
  return (
    <nav
      aria-label="Sections"
      className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-4 border-t border-border bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden"
    >
      {TABS.map(p => {
        const item = navItem(p);
        if (!item) return null;
        const on = page === p;
        const badge = summary && item.badge?.(summary);
        const about = summary && badge && badge.value > 0 ? item.describe?.(summary) : undefined;
        return (
          <a
            key={p}
            href={href(p)}
            data-nav={p}
            aria-current={on ? "page" : undefined}
            aria-description={about}
            className={cn("relative flex h-14 flex-col items-center justify-center gap-1 text-2xs font-medium", on ? "text-fg" : "text-fg-muted")}
          >
            <span className="relative">
              <item.icon aria-hidden className="size-5" strokeWidth={on ? 2 : 1.75} />
              {badge && badge.value > 0 && <Count value={badge.value} tone={badge.tone} badge className="absolute -top-1.5 left-3" />}
            </span>
            {item.label}
          </a>
        );
      })}
      <button
        type="button"
        aria-label="More"
        aria-expanded={menuOpen}
        onClick={() => {
          setMenuOpen(true);
        }}
        className={cn("relative flex h-14 flex-col items-center justify-center gap-1 text-2xs font-medium", onMore ? "text-fg" : "text-fg-muted")}
      >
        <span className="relative">
          <MenuIcon aria-hidden className="size-5" strokeWidth={onMore ? 2 : 1.75} />
          {hiddenCount > 0 && <Count value={hiddenCount} tone="warning" badge className="absolute -top-1.5 left-3" />}
        </span>
        More
      </button>
    </nav>
  );
}

function TopBar() {
  const { page } = useRoute();
  const { setPaletteOpen, setAddOpen } = useShell();
  return (
    <header className="sticky top-0 z-30 flex h-[var(--topbar-h)] items-center gap-1 border-b border-border bg-surface pt-[env(safe-area-inset-top)] pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] lg:hidden">
      <span className="flex-1 truncate text-base font-semibold text-fg">{navItem(page)?.label ?? "Job"}</span>
      <button
        type="button"
        aria-label="Search"
        onClick={() => {
          setPaletteOpen(true);
        }}
        className="flex size-10 items-center justify-center rounded-md text-fg-muted hover:bg-subtle"
      >
        <Search aria-hidden className="size-4.5" />
      </button>
      <button
        type="button"
        aria-label="Add a posting"
        onClick={() => {
          setAddOpen(true);
        }}
        className="-mr-2 flex size-10 items-center justify-center rounded-md text-fg-muted hover:bg-subtle"
      >
        <Plus aria-hidden className="size-5" />
      </button>
    </header>
  );
}

function OfflineBanner() {
  const online = useOnline();
  if (online) return null;
  return (
    <div
      id="offline"
      role="alert"
      className="sticky top-[calc(3rem+env(safe-area-inset-top))] z-40 flex items-start justify-center gap-2 bg-warning-soft px-4 py-1.5 text-sm text-warning-text lg:top-0"
    >
      <WifiOff className="mt-[3px] size-3.5 shrink-0" />
      <span>
        Connection lost.<span className="max-sm:hidden"> What you see may be out of date.</span> Reconnecting…
      </span>
    </div>
  );
}

const GO = new Map(NAV.flatMap(n => (n.go ? [[n.go, n.page] as const] : [])));

export function AppShell({ children }: { children: ReactNode }) {
  const shell = useShell();
  const { page } = useRoute();
  const theme = useTheme();
  useEffect(() => {
    scrollPageTop();
  }, [page]);
  useEffect(() => {
    let pending = 0;
    const onKey = (ev: KeyboardEvent) => {
      if (
        ev.isComposing ||
        typing(ev.target) ||
        ev.metaKey ||
        ev.ctrlKey ||
        ev.altKey ||
        document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [data-radix-popper-content-wrapper]")
      )
        return;
      const key = ev.key.toLowerCase();
      if (pending && Date.now() - pending < 1000) {
        pending = 0;
        if (key === "g") {
          pending = Date.now();
          return;
        }
        const target = GO.get(key);
        if (!target) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        navigate(target);
      } else if (key === "g") pending = Date.now();
    };
    addEventListener("keydown", onKey, true);
    return () => {
      removeEventListener("keydown", onKey, true);
    };
  }, []);
  useHotkeys([
    {
      key: "mod+k",
      inFields: true,
      inDialogs: true,
      run: () => {
        const next = !shell.paletteOpen;
        if (next) {
          shell.setAddOpen(false);
          shell.setShortcutsOpen(false);
          shell.setMenuOpen(false);
        }
        shell.setPaletteOpen(next);
      },
    },
    {
      key: "?",
      inDialogs: shell.shortcutsOpen,
      run: () => {
        shell.setShortcutsOpen(!shell.shortcutsOpen);
      },
    },
  ]);
  return (
    <div className="min-h-dvh bg-canvas">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 bg-canvas lg:block">
        <SidebarContent />
      </aside>
      <TopBar />
      <main
        id="main"
        className="min-h-[calc(100dvh-var(--topbar-h))] bg-surface lg:fixed lg:inset-y-2 lg:right-2 lg:left-60 lg:flex lg:min-h-0 lg:flex-col lg:overflow-y-auto lg:rounded-lg lg:border lg:border-border lg:shadow-sm"
      >
        <OfflineBanner />
        {children}
      </main>
      <TabBar />
      <Sheet
        open={shell.menuOpen}
        onOpenChange={shell.setMenuOpen}
        side="left"
        title="More"
        className="bg-canvas pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
      >
        <SidebarContent
          more
          onNavigate={() => {
            shell.setMenuOpen(false);
          }}
        />
      </Sheet>
      <CommandPalette />
      <AddPostingDialog />
      <ShortcutsDialog />
      <Toaster
        theme={theme}
        position="bottom-right"
        offset={{ bottom: page === "job" ? 88 : 24, right: 24 }}
        mobileOffset={{ bottom: `calc(${page === "job" ? 136 : 72}px + env(safe-area-inset-bottom))` }}
        toastOptions={{
          classNames: {
            toast: "!rounded-lg !border !border-border-strong !bg-surface dark:!bg-subtle !text-fg !shadow-lg !font-sans !text-sm",
            description: "!text-fg-muted",
            actionButton: "!bg-accent !text-accent-fg !font-medium !h-7 !px-2.5 !text-sm !rounded-md touch:!h-9",
            success: "[&_[data-icon]]:text-success-text",
            error: "[&_[data-icon]]:text-danger-text",
            warning: "[&_[data-icon]]:text-warning-text",
            info: "[&_[data-icon]]:text-info-text",
          },
        }}
      />
    </div>
  );
}
