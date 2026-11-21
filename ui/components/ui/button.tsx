import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Kbd } from "./kbd";
import { Spinner } from "./spinner";

const buttonVariants = cva(
  "inline-flex max-w-full shrink-0 select-none items-center justify-center gap-1.5 rounded-md font-medium wrap-anywhere transition-[background-color,border-color,color,box-shadow,opacity] duration-100 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary: "bg-accent text-accent-fg shadow-xs hover:bg-accent-hover disabled:bg-muted disabled:text-fg-subtle disabled:shadow-none disabled:opacity-100",
        secondary: "border border-border bg-surface-raised text-fg shadow-xs hover:border-border-strong hover:bg-subtle active:bg-muted",
        ghost: "text-fg-muted hover:bg-subtle hover:text-fg active:bg-muted",
        danger: "bg-danger text-white shadow-xs hover:bg-danger-hover",
        "danger-ghost": "text-danger-text hover:bg-danger-soft",
        link: "text-accent-text hover:underline underline-offset-2",
      },
      size: {
        sm: "min-h-7 px-2.5 py-0.5 text-sm touch:min-h-9 touch:px-3 [&_svg]:size-3.5",
        md: "min-h-8 px-3 py-1 text-sm touch:min-h-10",
        lg: "min-h-9 px-4 py-1 text-base touch:min-h-11",
        icon: "size-8 touch:size-10",
        "icon-sm": "size-7 touch:size-9 [&_svg]:size-3.5",
      },
    },
    compoundVariants: [{ variant: "link", class: "h-auto min-h-0 px-0 py-0 touch:min-h-0 touch:px-0" }],
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

export type ButtonProps = ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    loading?: boolean;
    icon?: ReactNode;
    shortcut?: string;
  };

export function Button({ className, variant, size, asChild, loading, icon, shortcut, children, disabled, ...props }: ButtonProps) {
  const Comp = asChild ? Slot.Root : "button";
  const isDisabled = Boolean(disabled) || Boolean(loading);
  const busy = loading ? true : undefined;
  if (asChild)
    return (
      <Comp className={cn(buttonVariants({ variant, size }), className)} aria-busy={busy} {...props}>
        {children}
      </Comp>
    );
  return (
    <button type="button" className={cn(buttonVariants({ variant, size }), className)} disabled={isDisabled} aria-busy={busy} {...props}>
      {loading ? (
        <Spinner />
      ) : (
        icon && (
          <span aria-hidden className="contents">
            {icon}
          </span>
        )
      )}
      {children}
      {shortcut && (
        <Kbd
          className={cn(
            "ml-1 touch:hidden",
            variant === "primary" && !isDisabled && "border-white/25 bg-black/20 text-accent-fg",
            variant === "danger-ghost" && !isDisabled && "border-danger/25 bg-danger-soft text-danger-text",
          )}
          size="sm"
        >
          {shortcut}
        </Kbd>
      )}
    </button>
  );
}
