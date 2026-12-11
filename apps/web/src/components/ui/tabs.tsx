'use client';

import { Tabs as TabsPrimitive } from '@base-ui/react/tabs';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from 'cn';

function Tabs({ className, orientation = 'horizontal', ...props }: TabsPrimitive.Root.Props) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      orientation={orientation}
      className={cn('group/tabs flex gap-2 data-horizontal:flex-col', className)}
      {...props}
    />
  );
}

const tabsListVariants = cva(
  'group/tabs-list no-scrollbar relative inline-flex w-fit max-w-full items-center justify-center rounded-full p-1 text-muted-foreground group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col group-data-vertical/tabs:rounded-2xl data-[variant=line]:rounded-none',
  {
    variants: {
      variant: {
        default: 'overflow-x-auto bg-muted',
        nav: 'gap-0.5 overflow-x-auto bg-transparent p-0.5 group-data-horizontal/tabs:h-8',
        line: 'gap-1 overflow-x-auto bg-transparent p-0 group-data-horizontal/tabs:h-10',
        cards:
          'grid w-full grid-cols-2 gap-3 overflow-visible rounded-none bg-transparent p-0 group-data-horizontal/tabs:h-auto',
      },
      surface: {
        default: '',
        card: 'bg-secondary',
      },
      size: {
        default: '',
        sm: 'p-0.5 group-data-horizontal/tabs:h-7',
        xs: 'p-0.5 group-data-horizontal/tabs:h-7',
      },
    },
    compoundVariants: [
      {
        variant: 'default',
        size: 'default',
        className: 'group-data-horizontal/tabs:h-9',
      },
    ],
    defaultVariants: {
      variant: 'default',
      surface: 'default',
      size: 'default',
    },
  },
);

function TabsList({
  className,
  variant = 'default',
  surface = 'default',
  size = 'default',
  tone = 'default',
  children,
  ...props
}: TabsPrimitive.List.Props &
  VariantProps<typeof tabsListVariants> & {
    tone?: 'default' | 'gemini' | '3p';
  }) {
  const showIndicator = variant === 'default' || variant === 'nav';
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(tabsListVariants({ variant, surface, size }), className)}
      {...props}
    >
      {showIndicator && (
        <TabsPrimitive.Indicator
          data-slot="tabs-indicator"
          className={cn(
            'pointer-events-none absolute top-(--active-tab-top) left-(--active-tab-left) h-(--active-tab-height) w-(--active-tab-width) rounded-full transition-[left,top,width,height] duration-200 ease-[cubic-bezier(0.2,0,0,1)] group-data-vertical/tabs:rounded-2xl motion-reduce:transition-none',
            variant === 'nav'
              ? 'bg-secondary'
              : tone === 'gemini'
                ? 'bg-pool-gemini-soft'
                : tone === '3p'
                  ? 'bg-pool-3p-soft'
                  : 'bg-background shadow-sm dark:border dark:border-input dark:bg-input/30',
          )}
        />
      )}
      {children}
    </TabsPrimitive.List>
  );
}

const tabsTriggerVariants = cva(
  "relative z-10 inline-flex cursor-pointer items-center justify-center gap-2 font-medium transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'h-[calc(100%-1px)] flex-1 rounded-full border border-transparent bg-transparent px-3 py-1 text-sm whitespace-nowrap text-foreground/60 group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start group-data-vertical/tabs:rounded-2xl group-data-vertical/tabs:px-3 group-data-vertical/tabs:py-1.5 hover:text-foreground has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 dark:text-muted-foreground dark:hover:text-foreground group-data-[variant=line]/tabs-list:h-full group-data-[variant=line]/tabs-list:flex-none group-data-[variant=line]/tabs-list:rounded-none group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:px-3 group-data-[variant=line]/tabs-list:data-active:bg-transparent dark:group-data-[variant=line]/tabs-list:data-active:border-transparent dark:group-data-[variant=line]/tabs-list:data-active:bg-transparent data-active:bg-transparent data-active:text-foreground data-active:shadow-none dark:data-active:text-foreground after:absolute after:bg-foreground after:opacity-0 after:transition-opacity group-data-horizontal/tabs:after:inset-x-0 group-data-horizontal/tabs:after:bottom-0 group-data-horizontal/tabs:after:h-0.5 group-data-vertical/tabs:after:inset-y-0 group-data-vertical/tabs:after:-right-1 group-data-vertical/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-active:after:opacity-100',
        card: 'h-auto flex-col items-stretch justify-between gap-2 rounded-2xl bg-card p-4 text-left whitespace-normal text-muted-foreground transition-[background-color,color] duration-200 ease-out not-data-active:hover:bg-secondary/80 not-data-active:hover:text-foreground data-active:bg-secondary data-active:text-foreground',
      },
      tone: {
        default: '',
        gemini: '',
        '3p': '',
      },
      size: {
        default: '',
        sm: 'px-2.5 py-0.5 text-xs',
        xs: 'gap-1 px-2 py-0.5 text-xs',
      },
    },
    compoundVariants: [
      {
        variant: 'default',
        tone: 'gemini',
        className: 'data-active:text-pool-gemini dark:data-active:text-pool-gemini',
      },
      {
        variant: 'default',
        tone: '3p',
        className: 'data-active:text-pool-3p dark:data-active:text-pool-3p',
      },
      {
        variant: 'card',
        tone: 'gemini',
        className: 'data-active:bg-pool-gemini-soft data-active:text-foreground',
      },
      {
        variant: 'card',
        tone: '3p',
        className: 'data-active:bg-pool-3p-soft data-active:text-foreground',
      },
    ],
    defaultVariants: {
      variant: 'default',
      tone: 'default',
      size: 'default',
    },
  },
);

function TabsTrigger({
  className,
  variant = 'default',
  tone = 'default',
  size = 'default',
  ...props
}: TabsPrimitive.Tab.Props & VariantProps<typeof tabsTriggerVariants>) {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      className={cn(tabsTriggerVariants({ variant, tone, size }), className)}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props) {
  return (
    <TabsPrimitive.Panel
      data-slot="tabs-content"
      className={cn('animate-tab-in flex-1 text-sm outline-none', className)}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants };
