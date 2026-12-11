import { Check, Copy, HelpCircle, Monitor, Moon, Shield, Sun } from 'lucide-react';
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Avatar, AvatarBadge, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverItem, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type ThemeMode, useTheme } from '@/hooks/useTheme';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n, type MessageKey } from '@/i18n';
import { cn } from '@/lib/utils';
import type { PlanTier } from '@/types';
import { copyText, normalizePlanTier, PLAN_TIER_LABELS } from '@/utils';

export function DialogForm({
  children,
  onSubmit,
}: Pick<ComponentProps<'form'>, 'children' | 'onSubmit'>) {
  return (
    <form onSubmit={onSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {children}
    </form>
  );
}

export function DialogBody({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4', className)}
      {...props}
    />
  );
}

export function ErrorMessage({ children, role }: Pick<ComponentProps<'div'>, 'children' | 'role'>) {
  return (
    <div
      role={role}
      className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15"
    >
      {children}
    </div>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) {
          onCancel();
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel type="button" size="sm" disabled={busy}>
            {cancelLabel ?? t('action.cancel')}
          </AlertDialogCancel>
          <AlertDialogAction
            type="button"
            variant={danger ? 'destructive' : 'default'}
            size="sm"
            disabled={busy}
            onClick={() => void onConfirm()}
          >
            {busy ? t('action.processing') : (confirmLabel ?? t('action.confirm'))}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export interface InfoTipProps {
  content: ReactNode;
  label?: string;
  align?: 'left' | 'right' | 'center';
  className?: string;
}

export function InfoTip({ content, label, align = 'center', className }: InfoTipProps) {
  const { t } = useI18n();
  const resolvedLabel = label ?? t('ui.infoTipLabel');
  const mappedAlign = align === 'left' ? 'start' : align === 'right' ? 'end' : 'center';
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-tip"
            aria-label={resolvedLabel}
            onClick={(e) => e.stopPropagation()}
            className={className}
          />
        }
      >
        <HelpCircle className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent align={mappedAlign} side="top" className="max-w-65">
        {content}
      </TooltipContent>
    </Tooltip>
  );
}

export interface ActionIconButtonProps {
  label: string;
  destructive?: boolean;
  disabled?: boolean;
  size?: 'icon-xs' | 'icon-sm';
  side?: 'top' | 'bottom' | 'left' | 'right';
  onClick?: () => void;
  className?: string;
  children: ReactNode;
}

export function ActionIconButton({
  label,
  destructive = false,
  disabled = false,
  size = 'icon-sm',
  side = 'top',
  onClick,
  className,
  children,
}: ActionIconButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={destructive ? 'ghost-destructive' : 'ghost'}
            size={size}
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
            className={className}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  );
}

export interface CopyIconButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  onCopied?: (ok: boolean) => void;
  variant?: 'ghost' | 'secondary' | 'default';
  size?: 'icon-xs' | 'icon-sm';
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
}

export function CopyIconButton({
  text,
  label,
  copiedLabel,
  onCopied,
  variant = 'ghost',
  size = 'icon-sm',
  side = 'top',
  className,
}: CopyIconButtonProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const resolvedLabel = label ?? t('action.copy');
  const resolvedCopiedLabel = copiedLabel ?? t('action.copied');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopy() {
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1600);
    }
    onCopied?.(ok);
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={variant}
            size={size}
            aria-label={copied ? resolvedCopiedLabel : resolvedLabel}
            onClick={() => void handleCopy()}
            className={className}
          />
        }
      >
        <span className="relative inline-flex items-center justify-center">
          <Copy
            className={cn(
              'size-3.5 transition-[opacity,transform] duration-150 motion-reduce:transition-none',
              copied ? 'scale-75 opacity-0' : 'scale-100 opacity-100',
            )}
            aria-hidden="true"
          />
          <Check
            className={cn(
              'absolute size-3.5 text-success transition-[opacity,transform] duration-150 motion-reduce:transition-none',
              copied ? 'scale-100 opacity-100' : 'scale-75 opacity-0',
            )}
            aria-hidden="true"
          />
        </span>
      </TooltipTrigger>
      <TooltipContent side={side}>{copied ? resolvedCopiedLabel : resolvedLabel}</TooltipContent>
    </Tooltip>
  );
}

export interface EmptyStateCardProps {
  icon: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

export function EmptyStateCard({
  icon,
  title,
  description,
  action,
  className,
}: EmptyStateCardProps) {
  return (
    <div className={cn('rounded-2xl bg-card px-6 py-10 text-center', className)}>
      <div className="mx-auto flex size-10 items-center justify-center rounded-xl bg-secondary text-muted-foreground">
        {icon}
      </div>
      <h3 className="mt-3 text-base font-semibold text-foreground">{title}</h3>
      {description && (
        <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
      )}
      {action && <div className="mt-5 flex justify-center">{action}</div>}
    </div>
  );
}

function getAvatarInitials(name?: string | null): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return '?';
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = Array.from(parts[0]!)[0] ?? '';
    const last = Array.from(parts[parts.length - 1]!)[0] ?? '';
    return `${first}${last}`.toUpperCase();
  }
  return (Array.from(trimmed)[0] ?? '?').toUpperCase();
}

export interface UserAvatarProps {
  name?: string | null;
  isAdmin?: boolean;
  showAdminBadge?: boolean;
  statusTone?: 'ok' | 'warn' | 'muted';
  size?: 'xs' | 'sm' | 'default' | 'lg';
  className?: string;
}

export function UserAvatar({
  name,
  isAdmin = false,
  showAdminBadge = false,
  statusTone,
  size = 'default',
  className,
}: UserAvatarProps) {
  const fallbackLabel = name?.trim() ? getAvatarInitials(name) : isAdmin ? 'A' : '?';
  return (
    <Avatar size={size} className={className}>
      <AvatarFallback>
        <span className="font-medium tracking-tight">{fallbackLabel}</span>
      </AvatarFallback>
      {statusTone ? (
        <AvatarBadge tone={statusTone} aria-hidden="true" />
      ) : showAdminBadge ? (
        <AvatarBadge tone="admin" aria-hidden="true">
          <Shield
            fill="currentColor"
            strokeWidth={0}
            className={
              size === 'xs' || size === 'sm' ? 'size-1.5' : size === 'lg' ? 'size-2' : 'size-1.75'
            }
          />
        </AvatarBadge>
      ) : null}
    </Avatar>
  );
}

export interface PlanTierBadgeProps {
  tier: PlanTier | string;
  size?: 'default' | 'xs';
  className?: string;
}

export function PlanTierBadge({ tier, size = 'default', className }: PlanTierBadgeProps) {
  const normalized = normalizePlanTier(tier);
  const variant = normalized === 'pro_1x' ? 'info' : normalized === 'ultra_5x' ? 'tail' : 'warning';
  return (
    <Badge variant={variant} size={size} className={className}>
      {PLAN_TIER_LABELS[normalized] ?? tier}
    </Badge>
  );
}

export function MultiplierBadge({
  multiplier,
  size = 'default',
  className,
}: {
  multiplier: number;
  size?: 'default' | 'xs';
  className?: string;
}) {
  const variant = multiplier > 1 ? 'warning' : multiplier < 1 ? 'success' : 'secondary';
  return (
    <Badge variant={variant} size={size} tnum className={className}>
      {multiplier}×
    </Badge>
  );
}

const THEME_OPTIONS: ReadonlyArray<{
  value: ThemeMode;
  labelKey: MessageKey;
  icon: typeof Sun;
}> = [
  { value: 'light', labelKey: 'theme.light', icon: Sun },
  { value: 'dark', labelKey: 'theme.dark', icon: Moon },
  { value: 'system', labelKey: 'theme.system', icon: Monitor },
];

export function ThemeSwitcher() {
  const { mode, setMode } = useTheme();
  const prefs = useOptionalUserPreferences();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const activeMode = prefs?.themeMode ?? mode;
  const ActiveIcon = activeMode === 'light' ? Sun : activeMode === 'dark' ? Moon : Monitor;

  function selectTheme(next: ThemeMode) {
    if (prefs) {
      void prefs.updatePreferences({ theme: next });
    } else {
      setMode(next);
    }
    setOpen(false);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <PopoverTrigger
          render={
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('theme.switchAria')}
                />
              }
            />
          }
        >
          <ActiveIcon className="size-4" />
        </PopoverTrigger>
        <TooltipContent>{t('theme.switchAria')}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-40">
        {THEME_OPTIONS.map((opt) => {
          const Icon = opt.icon;
          const active = activeMode === opt.value;
          return (
            <PopoverItem
              key={opt.value}
              variant={active ? 'active' : 'default'}
              onClick={() => selectTheme(opt.value)}
            >
              <span className="flex items-center gap-2">
                <Icon className="size-3.5 text-muted-foreground" />
                <span>{t(opt.labelKey)}</span>
              </span>
              {active && <Check className="size-3.5 shrink-0 text-foreground" />}
            </PopoverItem>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

export interface NumberInputProps {
  id?: string;
  value: string;
  onChange: (val: string) => void;
  min?: number;
  max?: number;
  step?: number | string;
  prefix?: string;
  suffix?: string;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  placeholder?: string;
  compact?: boolean;
  disabled?: boolean;
  onKeyDown?: ComponentProps<'input'>['onKeyDown'];
  className?: string;
}

function sanitizeNumericString(raw: string, allowDecimal: boolean, allowNegative: boolean): string {
  let out = '';
  let hasDot = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch >= '0' && ch <= '9') {
      out += ch;
    } else if (ch === '.' && allowDecimal && !hasDot) {
      out += '.';
      hasDot = true;
    } else if (ch === '-' && allowNegative && out === '') {
      out += '-';
    }
  }
  return out;
}

export function NumberInput({
  id,
  value,
  onChange,
  min,
  max,
  step,
  prefix,
  suffix,
  ariaLabel,
  ariaInvalid = false,
  ariaDescribedBy,
  placeholder,
  compact = false,
  disabled = false,
  onKeyDown,
  className,
}: NumberInputProps) {
  const allowDecimal = step !== 1 && step !== '1';
  const allowNegative = min === undefined || min < 0;

  return (
    <div
      className={cn(
        'inline-flex w-full items-center rounded-3xl border border-transparent bg-input/50 text-foreground',
        'transition-[color,box-shadow,background-color] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30',
        ariaInvalid &&
          'border-destructive ring-3 ring-destructive/20 dark:border-destructive/50 dark:ring-destructive/40',
        disabled && 'cursor-not-allowed opacity-50',
        compact ? 'h-8 px-2.5' : 'h-9 px-3',
        className,
      )}
    >
      {prefix && (
        <span className="mr-1.5 text-xs font-medium text-muted-foreground select-none">
          {prefix}
        </span>
      )}
      <Input
        id={id}
        variant="bare"
        type="text"
        inputMode={allowDecimal ? 'decimal' : 'numeric'}
        pattern={
          allowNegative
            ? allowDecimal
              ? '-?[0-9]*\\.?[0-9]*'
              : '-?[0-9]*'
            : allowDecimal
              ? '[0-9]*\\.?[0-9]*'
              : '[0-9]*'
        }
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        onKeyDown={onKeyDown}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid || undefined}
        aria-describedby={ariaDescribedBy}
        aria-valuemin={min}
        aria-valuemax={max}
        onChange={(e) => {
          const inputEl = e.currentTarget;
          const raw = inputEl.value;
          const selStart = inputEl.selectionStart ?? raw.length;
          const clean = sanitizeNumericString(raw, allowDecimal, allowNegative);
          if (clean !== raw) {
            const beforeCursor = sanitizeNumericString(
              raw.slice(0, selStart),
              allowDecimal,
              allowNegative,
            );
            inputEl.value = clean;
            const nextPos = Math.min(clean.length, beforeCursor.length);
            try {
              inputEl.setSelectionRange(nextPos, nextPos);
            } catch {
              // ignore selection errors on unsupported inputs
            }
          }
          onChange(clean);
        }}
      />
      {suffix && (
        <span className="ml-1.5 text-xs font-medium text-muted-foreground select-none">
          {suffix}
        </span>
      )}
    </div>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
}

export interface SimpleSelectProps {
  id?: string;
  value: string;
  options: ReadonlyArray<SelectOption>;
  onValueChange: (value: string) => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  placeholder?: string;
  variant?: 'field' | 'compact';
  disabled?: boolean;
  className?: string;
}

export function SimpleSelect({
  id,
  value,
  options,
  onValueChange,
  ariaLabel,
  ariaLabelledBy,
  placeholder,
  variant = 'field',
  disabled = false,
  className,
}: SimpleSelectProps) {
  const { t } = useI18n();
  const selectedOption = options.find((o) => o.value === value);

  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
    >
      <SelectTrigger
        id={id}
        size={variant === 'compact' ? 'sm' : 'default'}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className={cn(variant === 'field' ? 'w-full' : 'w-auto', className)}
      >
        <SelectValue>
          {() =>
            selectedOption ? (
              <span className="truncate">{selectedOption.label}</span>
            ) : (
              <span className="text-muted-foreground">
                {placeholder ?? t('ui.selectPlaceholder')}
              </span>
            )
          }
        </SelectValue>
      </SelectTrigger>
      <SelectContent
        align={variant === 'compact' ? 'end' : 'start'}
        alignItemWithTrigger={false}
        className={cn('max-h-65 max-w-90', variant === 'compact' && 'min-w-49')}
      >
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value} disabled={opt.disabled}>
            <span className="flex flex-col gap-0.5 whitespace-normal">
              <span className="leading-snug">{opt.label}</span>
              {opt.hint && (
                <span className="text-xs leading-snug font-normal text-muted-foreground">
                  {opt.hint}
                </span>
              )}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
