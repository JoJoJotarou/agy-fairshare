import { ChevronDown } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

export function MultiSelectDropdown({
  label,
  allLabel,
  options,
  selected,
  onChange,
  renderIcon,
  surface = 'card',
}: {
  label: string;
  allLabel?: string;
  options: Array<{ value: string; label: string }>;
  selected: string[];
  onChange: (next: string[]) => void;
  renderIcon?: (value: string) => ReactNode;
  surface?: 'card' | 'canvas';
}) {
  const [open, setOpen] = useState(false);
  const { t } = useI18n();

  const hasFilter = selected.length > 0;
  const summary =
    selected.length === 0
      ? (allLabel ?? t('breakdown.filter.allOf', { label }))
      : selected.length === 1
        ? (options.find((o) => o.value === selected[0])?.label ?? selected[0])
        : `${label} (${selected.length})`;

  function toggle(val: string) {
    if (selected.includes(val)) {
      onChange(selected.filter((v) => v !== val));
    } else {
      onChange([...selected, val]);
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant={hasFilter ? 'default' : surface === 'canvas' ? 'pill-toggle' : 'surface-chip'}
            size={surface === 'canvas' ? 'pill-sm' : 'sm'}
          />
        }
      >
        <span className="max-w-35 truncate">{summary}</span>
        <ChevronDown
          className={cn(
            'size-3.5 shrink-0',
            hasFilter ? 'text-primary-foreground/80' : 'text-muted-foreground',
          )}
          aria-hidden="true"
        />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-57">
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-xs font-medium tracking-wide text-muted-foreground">
            {t('breakdown.filter.panelTitle', { label })}
          </span>
          {hasFilter && (
            <Button type="button" variant="ghost" size="auto" onClick={() => onChange([])}>
              {t('breakdown.filter.reset')}
            </Button>
          )}
        </div>
        <div className="mt-0.5 flex max-h-60 flex-col gap-0.5 overflow-y-auto overscroll-contain">
          {options.length === 0 ? (
            <div className="px-2 py-2 text-xs text-muted-foreground">
              {t('breakdown.filter.noOptions')}
            </div>
          ) : (
            options.map((opt) => {
              const checked = selected.includes(opt.value);
              return (
                <label
                  key={opt.value}
                  className={cn(
                    'flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors select-none',
                    checked
                      ? 'bg-muted font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <Checkbox
                    size="sm"
                    checked={checked}
                    onCheckedChange={() => toggle(opt.value)}
                    aria-label={opt.label}
                  />
                  {renderIcon && renderIcon(opt.value)}
                  <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                </label>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
