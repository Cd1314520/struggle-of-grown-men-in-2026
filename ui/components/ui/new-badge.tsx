import { cn } from "../../lib/cn";
import { plural } from "../../lib/format";
import { Tooltip } from "./tooltip";

// Marks a posting that opened within the last `days` days and is not sent yet (isNew in src/priority.ts).
export function NewBadge({ days, className }: { days: number; className?: string }) {
  return (
    <Tooltip content={`Opened in the last ${plural(days, "day")}: assessed and applied to first`}>
      <span
        className={cn(
          "mt-0.5 inline-flex h-[18px] shrink-0 items-center rounded-md border border-accent/25 bg-accent-soft px-1.5 text-2xs leading-none font-medium whitespace-nowrap text-accent-text",
          className,
        )}
      >
        New
      </span>
    </Tooltip>
  );
}
