import * as React from 'react';
import { Input as InputPrimitive } from '@base-ui/react/input';
import { cn } from 'cn';

function Input({
  className,
  type,
  mono = false,
  variant = 'default',
  surface = 'default',
  ...props
}: React.ComponentProps<'input'> & {
  mono?: boolean;
  variant?: 'default' | 'bare';
  surface?: 'default' | 'card';
}) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        variant === 'bare'
          ? 'tnum h-auto min-w-0 flex-1 border-0 bg-transparent p-0 text-base shadow-none outline-none placeholder:text-muted-foreground focus-visible:ring-0 disabled:cursor-not-allowed md:text-sm'
          : cn(
              'h-9 w-full min-w-0 rounded-3xl border border-transparent px-3 py-1 text-base transition-[color,box-shadow,background-color] outline-none file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
              surface === 'card' ? 'bg-background dark:bg-secondary' : 'bg-input/50',
            ),
        mono && 'mono',
        className,
      )}
      {...props}
    />
  );
}

export { Input };
