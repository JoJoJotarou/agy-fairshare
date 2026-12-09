import type { JSX } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';

/* ── Shared Minimalist Icons ──────────────────────────────────────────────── */

function ChevronDownIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      class={`ui-chevron${open ? ' is-open' : ''}`}
    >
      <path
        d="M4 6l4 4 4-4"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

function CheckIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8.5l3 3 6-6.5"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

/* ── 1. Select ────────────────────────────────────────────────────────────── */

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
}

export interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  variant?: 'field' | 'compact';
  disabled?: boolean;
  id?: string;
}

export function Select({
  value,
  options,
  onChange,
  placeholder = '请选择',
  ariaLabel,
  variant = 'field',
  disabled = false,
  id,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [menuStyle, setMenuStyle] = useState<JSX.CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const uid = useId();
  const menuId = `${uid}-listbox`;
  const optId = (idx: number) => `${uid}-opt-${idx}`;

  const selectedOption = options.find((o) => o.value === value);

  function findFirstEnabled(from = 0, dir: 1 | -1 = 1): number {
    if (options.length === 0) return -1;
    for (let step = 0; step < options.length; step++) {
      const idx = (from + step * dir + options.length) % options.length;
      if (!options[idx].disabled) return idx;
    }
    return -1;
  }

  function updatePosition() {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const gap = 6;

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const hasHints = options.some((o) => Boolean(o.hint));
    const estHeight = Math.min(260, options.length * (hasHints ? 52 : 36) + 12);
    const placeAbove = spaceBelow < Math.min(estHeight, 200) && spaceAbove > spaceBelow;

    const availHeight = placeAbove ? spaceAbove - gap : spaceBelow - gap;
    const maxHeight = Math.min(260, Math.max(120, availHeight));

    const minW = variant === 'compact' ? Math.max(rect.width, 196) : rect.width;
    const maxW = Math.min(vw - margin * 2, variant === 'compact' ? 300 : Math.max(rect.width, 380));

    const style: JSX.CSSProperties = {
      minWidth: `${Math.min(minW, vw - margin * 2)}px`,
      maxWidth: `${maxW}px`,
      maxHeight: `${maxHeight}px`,
    };

    if (placeAbove) {
      style.bottom = `${vh - rect.top + gap}px`;
    } else {
      style.top = `${rect.bottom + gap}px`;
    }

    const alignRight = variant === 'compact' && rect.left + minW > vw - margin;
    if (alignRight) {
      const rightOffset = Math.max(margin, vw - rect.right);
      style.right = `${rightOffset}px`;
      style.transformOrigin = placeAbove ? 'bottom right' : 'top right';
    } else {
      const clampedLeft = Math.max(margin, Math.min(rect.left, vw - minW - margin));
      style.left = `${clampedLeft}px`;
      style.transformOrigin = placeAbove ? 'bottom left' : 'top left';
    }

    setMenuStyle(style);
  }

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, options.length, variant]);

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(e: MouseEvent) {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    }

    function handleViewportChange() {
      updatePosition();
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => {
          const start = prev < 0 ? 0 : prev + 1;
          return findFirstEnabled(start, 1);
        });
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) => {
          const start = prev < 0 ? options.length - 1 : prev - 1;
          return findFirstEnabled(start, -1);
        });
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        setActiveIndex(findFirstEnabled(0, 1));
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        setActiveIndex(findFirstEnabled(options.length - 1, -1));
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const opt = activeIndex >= 0 ? options[activeIndex] : undefined;
        if (opt && !opt.disabled) {
          onChange(opt.value);
        }
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === 'Tab') {
        setOpen(false);
      }
    }

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', handleViewportChange, true);
    window.addEventListener('resize', handleViewportChange);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleViewportChange, true);
      window.removeEventListener('resize', handleViewportChange);
    };
  }, [open, activeIndex, options, onChange]);

  useEffect(() => {
    if (!open || activeIndex < 0 || !menuRef.current) return;
    const item = menuRef.current.querySelector<HTMLElement>(`[data-opt-index="${activeIndex}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  function openMenu() {
    if (disabled) return;
    const selectedIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : findFirstEnabled(0, 1));
    setOpen(true);
  }

  function handleTriggerKeyDown(e: KeyboardEvent) {
    if (disabled || open) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openMenu();
    }
  }

  function selectOption(opt: SelectOption) {
    if (opt.disabled) return;
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <div class={`ui-select${variant === 'compact' ? ' is-compact' : ''}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? menuId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optId(activeIndex) : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        class={`ui-select-trigger${variant === 'compact' ? ' is-compact' : ' is-field'}${open ? ' is-open' : ''}`}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
      >
        <span class={`ui-select-value${!selectedOption ? ' is-placeholder' : ''}`}>
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDownIcon open={open} />
      </button>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="listbox"
          aria-label={ariaLabel}
          class="ui-select-menu"
          style={menuStyle}
        >
          {options.map((opt, idx) => {
            const selected = opt.value === value;
            const active = idx === activeIndex;
            return (
              <button
                key={opt.value}
                id={optId(idx)}
                type="button"
                role="option"
                aria-selected={selected}
                disabled={opt.disabled}
                data-opt-index={idx}
                class={`ui-select-opt${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}`}
                onMouseEnter={() => !opt.disabled && setActiveIndex(idx)}
                onClick={() => selectOption(opt)}
              >
                <span class="ui-select-opt-main">
                  <span class="ui-select-opt-label">{opt.label}</span>
                  {opt.hint && <span class="ui-select-opt-hint">{opt.hint}</span>}
                </span>
                {selected && (
                  <span class="ui-select-check">
                    <CheckIcon size={13} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ── 2. Switch ────────────────────────────────────────────────────────────── */

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  description?: string;
  disabled?: boolean;
  ariaLabel?: string;
}

export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  ariaLabel,
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel || label}
      disabled={disabled}
      class={`ui-switch${label || description ? ' has-text' : ''}`}
      onClick={() => !disabled && onChange(!checked)}
    >
      <span class={`ui-switch-track${checked ? ' is-on' : ''}`} aria-hidden="true">
        <span class="ui-switch-thumb" />
      </span>
      {(label || description) && (
        <span class="ui-switch-text">
          {label && <span class="ui-switch-label">{label}</span>}
          {description && <span class="ui-switch-desc">{description}</span>}
        </span>
      )}
    </button>
  );
}

/* ── 3. Checkbox ──────────────────────────────────────────────────────────── */

export interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  compact?: boolean;
}

export function Checkbox({
  checked,
  onChange,
  label,
  disabled = false,
  compact = false,
}: CheckboxProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      class={`ui-checkbox${compact ? ' is-compact' : ''}`}
      onClick={() => !disabled && onChange(!checked)}
    >
      <span class={`ui-checkbox-box${checked ? ' is-checked' : ''}`} aria-hidden="true">
        {checked && <CheckIcon size={11} />}
      </span>
      <span class="ui-checkbox-label">{label}</span>
    </button>
  );
}

/* ── 4. NumberInput ───────────────────────────────────────────────────────── */

export interface NumberInputProps {
  value: string;
  onInput: (val: string) => void;
  min?: number;
  max?: number;
  step?: number | string;
  placeholder?: string;
  prefix?: string;
  suffix?: string;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  compact?: boolean;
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
  value,
  onInput,
  min,
  max,
  step,
  placeholder,
  prefix,
  suffix,
  disabled = false,
  ariaLabel,
  className,
  compact = false,
}: NumberInputProps) {
  const allowDecimal = step !== 1 && step !== '1';
  const allowNegative = min === undefined || min < 0;

  return (
    <div
      class={`ui-num-shell${compact ? ' is-compact' : ''}${disabled ? ' is-disabled' : ''}${
        className ? ` ${className}` : ''
      }`}
    >
      {prefix && <span class="ui-num-affix ui-num-prefix">{prefix}</span>}
      <input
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
        class="ui-num-input tnum"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        aria-label={ariaLabel}
        onInput={(e) => {
          const inputEl = e.target as HTMLInputElement;
          const raw = inputEl.value;
          const selStart = inputEl.selectionStart ?? raw.length;
          const clean = sanitizeNumericString(raw, allowDecimal, allowNegative);
          if (clean !== raw) {
            const beforeCursor = sanitizeNumericString(raw.slice(0, selStart), allowDecimal, allowNegative);
            inputEl.value = clean;
            const nextPos = Math.min(clean.length, beforeCursor.length);
            try {
              inputEl.setSelectionRange(nextPos, nextPos);
            } catch {
              // ignore selection errors on unsupported inputs
            }
          }
          onInput(clean);
        }}
      />
      {suffix && <span class="ui-num-affix ui-num-suffix">{suffix}</span>}
    </div>
  );
}

/* ── 5. ConfirmDialog ─────────────────────────────────────────────────────── */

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
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const prevActive = document.activeElement as HTMLElement | null;
    cancelBtnRef.current?.focus();
    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!busy) onCancel();
      }
    }
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      if (prevActive && typeof prevActive.focus === 'function') {
        prevActive.focus();
      }
    };
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      class="modal-backdrop ui-confirm-backdrop"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        class="modal-card ui-confirm-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="modal-head">
          <h3 id={titleId}>{title}</h3>
          <button
            type="button"
            class="icon-btn"
            aria-label="关闭"
            disabled={busy}
            onClick={onCancel}
          >
            ×
          </button>
        </div>
        <div class="modal-body">
          <p class="modal-desc ui-confirm-desc">{description}</p>
          <div class="modal-actions">
            <button ref={cancelBtnRef} type="button" class="btn btn-ghost" disabled={busy} onClick={onCancel}>
              {cancelLabel}
            </button>
            <button
              type="button"
              class={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
              disabled={busy}
              onClick={() => void onConfirm()}
            >
              {busy ? '处理中...' : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── 6. InfoTip ───────────────────────────────────────────────────────────── */

export interface InfoTipProps {
  content: string;
  label?: string;
  align?: 'left' | 'right' | 'center';
}

export function InfoTip({ content, label = '说明', align = 'center' }: InfoTipProps) {
  const [open, setOpen] = useState(false);
  const [popStyle, setPopStyle] = useState<JSX.CSSProperties>({});
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  function updatePosition() {
    const btn = btnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const gap = 8;
    const popWidth = Math.min(260, vw - margin * 2);

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const placeAbove = spaceBelow < 110 && spaceAbove > spaceBelow;

    let left: number;
    if (align === 'left') {
      left = rect.left;
    } else if (align === 'right') {
      left = rect.right - popWidth;
    } else {
      left = rect.left + rect.width / 2 - popWidth / 2;
    }
    left = Math.max(margin, Math.min(left, vw - popWidth - margin));

    const style: JSX.CSSProperties = {
      left: `${left}px`,
      maxWidth: `${popWidth}px`,
      transformOrigin: placeAbove ? 'bottom center' : 'top center',
    };
    if (placeAbove) {
      style.bottom = `${vh - rect.top + gap}px`;
    } else {
      style.top = `${rect.bottom + gap}px`;
    }
    setPopStyle(style);
  }

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(e: MouseEvent) {
      const target = e.target as Node | null;
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        btnRef.current?.focus();
      }
    }
    function handleViewportChange() {
      updatePosition();
    }
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', handleViewportChange, true);
    window.addEventListener('resize', handleViewportChange);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleViewportChange, true);
      window.removeEventListener('resize', handleViewportChange);
    };
  }, [open]);

  return (
    <span class="ui-info-tip">
      <button
        ref={btnRef}
        type="button"
        class={`info-tip-btn${open ? ' is-open' : ''}`}
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? popId : undefined}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        ?
      </button>
      {open && (
        <div ref={popRef} id={popId} role="tooltip" class="ui-info-tip-pop" style={popStyle}>
          {content}
        </div>
      )}
    </span>
  );
}
