'use client';

import * as React from 'react';
import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from 'cn';

function Popover({ ...props }: PopoverPrimitive.Root.Props) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

function PopoverContent({
  className,
  align = 'center',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  ...props
}: PopoverPrimitive.Popup.Props &
  Pick<PopoverPrimitive.Positioner.Props, 'align' | 'alignOffset' | 'side' | 'sideOffset'>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-60"
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            'z-60 flex w-72 origin-(--transform-origin) flex-col gap-0.5 overflow-y-auto overscroll-contain rounded-xl border-0 bg-popover p-1.5 text-sm text-popover-foreground shadow-pop ring-1 ring-border outline-hidden duration-150 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98 data-closed:animate-out data-closed:duration-100 data-closed:fade-out-0 data-closed:zoom-out-98',
            className,
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}

const popoverItemVariants = cva(
  'flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm transition-[color,background-color] select-none focus-visible:ring-2 focus-visible:ring-ring/35 focus-visible:outline-none focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'text-foreground hover:bg-muted dark:hover:bg-foreground/8',
        active: 'bg-secondary font-medium text-foreground dark:bg-foreground/12',
        muted:
          'text-muted-foreground hover:bg-muted hover:text-foreground dark:hover:bg-foreground/8',
        destructive:
          'font-medium text-destructive hover:bg-destructive/10 dark:hover:bg-destructive/15',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function PopoverItem({
  className,
  variant = 'default',
  type = 'button',
  ...props
}: React.ComponentProps<'button'> & VariantProps<typeof popoverItemVariants>) {
  return (
    <button
      type={type}
      data-slot="popover-item"
      className={cn(popoverItemVariants({ variant }), className)}
      {...props}
    />
  );
}

function PopoverHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="popover-header"
      className={cn('flex flex-col gap-0.5 px-2.5 py-1.5 text-sm', className)}
      {...props}
    />
  );
}

function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return (
    <PopoverPrimitive.Title
      data-slot="popover-title"
      className={cn('text-sm font-semibold text-foreground', className)}
      {...props}
    />
  );
}

function PopoverDescription({ className, ...props }: PopoverPrimitive.Description.Props) {
  return (
    <PopoverPrimitive.Description
      data-slot="popover-description"
      className={cn('text-xs text-muted-foreground', className)}
      {...props}
    />
  );
}

export {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverItem,
  PopoverTitle,
  PopoverTrigger,
};
