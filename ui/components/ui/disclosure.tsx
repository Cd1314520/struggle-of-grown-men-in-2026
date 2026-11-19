import { ChevronRight } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";

const opened = new Set<string>();
export function Disclosure({
  id,
  summary,
  inset = true,
  children,
  className,
}: {
  id?: string;
  summary: ReactNode;
  inset?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(() => (id ? opened.has(id) : false));
  return (
    <Collapsible.Root
      open={open}
      onOpenChange={o => {
        setOpen(o);
        if (id) {
          if (o) opened.add(id);
          else opened.delete(id);
        }
      }}
      className={className}
    >
      <Collapsible.Trigger className="pane-body group inline-flex max-w-full items-start gap-1 text-left text-fg-muted hover:text-fg touch:min-h-9">
        <ChevronRight className="mt-[0.25em] size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
        {summary}
      </Collapsible.Trigger>
      <Collapsible.Content className={cn("pane-body mt-2 animate-in", inset && "pl-[18px]")}>{children}</Collapsible.Content>
    </Collapsible.Root>
  );
}
