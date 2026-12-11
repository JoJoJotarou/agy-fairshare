import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from 'cn';

const buttonVariants = cva(
  "group/button inline-flex shrink-0 cursor-pointer items-center justify-center rounded-4xl border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,opacity,transform] outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/80',
        outline:
          'border-border bg-background hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground dark:bg-transparent dark:hover:bg-accent',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground',
        ghost:
          'hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground',
        'ghost-muted':
          'text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground',
        'sidebar-nav':
          'relative z-10 w-full justify-start rounded-xl text-muted-foreground hover:bg-black/4 hover:text-foreground dark:hover:bg-white/6 active:not-aria-[haspopup]:translate-y-0',
        'sidebar-nav-active':
          'relative z-10 w-full justify-start rounded-xl bg-transparent font-medium text-foreground active:not-aria-[haspopup]:translate-y-0',
        'sidebar-switcher':
          'w-full rounded-xl bg-black/4 text-left text-foreground hover:bg-black/7 dark:bg-white/6 dark:hover:bg-white/10 active:not-aria-[haspopup]:translate-y-0',
        'sidebar-switcher-collapsed':
          'w-full justify-center rounded-xl hover:bg-black/4 dark:hover:bg-white/6 active:not-aria-[haspopup]:translate-y-0',
        'sidebar-account':
          'w-full rounded-xl text-left hover:bg-black/5 dark:hover:bg-white/7 active:not-aria-[haspopup]:translate-y-0',
        'sidebar-brand':
          'min-w-0 justify-start rounded-lg text-left hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-0',
        'pill-tab':
          'rounded-full text-muted-foreground hover:text-foreground active:not-aria-[haspopup]:translate-y-0',
        'pill-tab-active':
          'rounded-full bg-background text-foreground shadow-sm dark:bg-popover active:not-aria-[haspopup]:translate-y-0',
        avatar: 'hover:opacity-90 aria-expanded:opacity-90',
        'ghost-destructive':
          'text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:border-destructive/40 focus-visible:ring-destructive/20 focus-visible:ring-inset dark:hover:bg-destructive/15 dark:focus-visible:ring-destructive/40',
        destructive:
          'bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40',
        link: 'text-primary underline-offset-4 hover:underline',
        'list-row':
          'w-full justify-start rounded-xl text-left font-normal whitespace-normal hover:bg-secondary/65 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset active:not-aria-[haspopup]:translate-y-0',
        'list-row-active':
          'w-full justify-start rounded-xl bg-transparent text-left font-normal whitespace-normal hover:bg-secondary/65 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset active:not-aria-[haspopup]:translate-y-0',
        'filter-row':
          'w-full justify-between rounded-lg text-left font-normal hover:bg-background active:not-aria-[haspopup]:translate-y-0',
        'filter-row-active':
          'w-full justify-between rounded-lg bg-background text-left font-medium shadow-xs hover:bg-background active:not-aria-[haspopup]:translate-y-0 dark:bg-secondary dark:hover:bg-secondary',
        'pill-toggle':
          'bg-muted text-muted-foreground hover:bg-secondary hover:text-foreground active:not-aria-[haspopup]:translate-y-0',
        'pill-toggle-active':
          'bg-primary text-primary-foreground hover:bg-primary/90 active:not-aria-[haspopup]:translate-y-0',
        'surface-chip':
          'bg-background text-muted-foreground hover:bg-secondary/80 hover:text-foreground dark:bg-secondary/60 dark:hover:bg-secondary',
        'warning-pill':
          'cursor-help bg-warning/12 text-warning hover:bg-warning/18 dark:bg-warning/15',
        'delta-success': 'cursor-help bg-success/10 text-success dark:bg-success/15',
        'delta-warning': 'cursor-help bg-warning/10 text-warning dark:bg-warning/15',
        'delta-info': 'cursor-help bg-info/12 text-info dark:bg-info/15',
        'delta-muted': 'cursor-help bg-secondary text-muted-foreground',
        'stat-link':
          'flex-col items-start justify-start rounded-lg text-left font-normal hover:bg-secondary/70 focus-visible:ring-2 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-0',
      },
      size: {
        default:
          'h-9 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5',
        xs: "h-6 gap-1 px-2.5 text-xs has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3",
        'pill-sm': "h-7 gap-1 px-2.5 text-xs [&_svg:not([class*='size-'])]:size-3",
        'badge-xs': 'tnum h-4 gap-1 px-1.5 text-xs',
        sm: 'h-8 gap-1 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        lg: 'h-10 gap-1.5 px-4 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3',
        icon: 'size-9',
        'icon-xs': "size-6 [&_svg:not([class*='size-'])]:size-3",
        'icon-sm': 'size-8',
        'icon-lg': 'size-10',
        'icon-tip':
          'relative size-4 rounded-full text-muted-foreground/90 hover:bg-transparent hover:text-foreground after:absolute after:-inset-1.5',
        row: 'h-auto px-3 py-3 sm:px-4',
        'filter-row': 'h-auto px-2 py-1.5 text-xs',
        sidebar: 'h-9 px-3.5',
        'sidebar-switcher': 'h-9 px-2.5 justify-between gap-2',
        'sidebar-switcher-collapsed': 'h-9 px-0 justify-center',
        'sidebar-account': 'h-12 px-2.5 justify-between gap-2',
        'sidebar-account-collapsed': 'h-11 px-0 justify-center',
        'sidebar-brand': 'h-auto p-1',
        pill: 'h-auto px-2 py-1 text-xs',
        auto: 'h-auto px-2 py-1 text-xs',
        'stat-link': 'h-auto gap-0.5 p-1.5',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

function Button({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
