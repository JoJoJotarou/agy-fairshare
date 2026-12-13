import {
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Lock,
  Pencil,
  RefreshCw,
  RotateCcw,
  Unlock,
} from 'lucide-react';
import { useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { CalibrationWindowPanel } from '@/components/settings/CalibrationWindowPanel';
import type { WindowCapsCardProps } from '@/components/settings/types';
import { ActionIconButton, ConfirmDialog } from '@/components/shared/AppPrimitives';
import { PoolBrandIcon } from '@/components/shared/BrandIcons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/i18n';
import { formatCompactUsd, formatRatioFraction } from '@/lib/calibrationView';
import { cn } from '@/lib/utils';
import type { Calibration5hDetail, Calibration7dDetail, PoolId, WindowType } from '@/types';

const POOLS_ORDER: readonly PoolId[] = ['gemini', '3p'];

export interface PoolCalibrationCardProps {
  poolId: PoolId;
  w7d: Calibration7dDetail;
  w5h: Calibration5hDetail;
  nowMs: number;
  busyKey: string | null;
  onSaveManualCap: (pool: PoolId, win: WindowType, capUsd: number) => Promise<void>;
  onRestoreAutoCap: (pool: PoolId, win: WindowType) => Promise<void>;
  onApplyMeasured: (pool: PoolId) => Promise<void>;
  onRequestAction: (action: 'reset' | 'recalibrate', pool: PoolId, win: WindowType) => void;
}

export function PoolCalibrationCard({
  poolId,
  w7d,
  w5h,
  nowMs,
  busyKey,
  onSaveManualCap,
  onRestoreAutoCap,
  onApplyMeasured,
  onRequestAction,
}: PoolCalibrationCardProps) {
  const { t } = useI18n();
  const [editingWin, setEditingWin] = useState<WindowType | null>(null);
  const [capInput, setCapInput] = useState('');
  const [capError, setCapError] = useState<string | null>(null);

  const poolName = poolId === 'gemini' ? 'Gemini' : 'Claude / GPT (3P)';
  const busy7d = busyKey === `${poolId}:7d`;
  const busy5h = busyKey === `${poolId}:5h`;

  function openEditor(win: WindowType, currentCap: number) {
    setEditingWin(win);
    setCapInput(String(Math.round(currentCap * 100) / 100));
    setCapError(null);
  }

  async function submitManualCap(win: WindowType) {
    const parsed = Number(capInput.trim());
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1_000_000) {
      setCapError(t('settings.caps.capInvalid'));
      return;
    }
    setCapError(null);
    await onSaveManualCap(poolId, win, parsed);
    setEditingWin(null);
  }

  const source7dLabel =
    w7d.cap_source === 'admin_override'
      ? t('settings.caps.sourceManual')
      : w7d.cap_source === 'auto_median'
        ? t('settings.caps.sourceAuto')
        : t('settings.caps.sourcePreset');

  return (
    <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
      {/* Prominent 7D Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <PoolBrandIcon poolId={poolId} className="size-5 shrink-0" />
          <div className="flex min-w-0 items-center gap-2">
            <h4 className="text-sm font-semibold text-foreground">
              {poolName} · {t('settings.caps.pool7dTitle')}
            </h4>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
                w7d.manual_locked
                  ? 'bg-primary/12 text-primary'
                  : w7d.cap_source === 'auto_median'
                    ? 'bg-success/12 text-success'
                    : 'bg-secondary text-muted-foreground',
              )}
            >
              {w7d.manual_locked && <Lock className="size-2.5" aria-hidden="true" />}
              <span>{source7dLabel}</span>
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <span className="tnum text-lg font-semibold tracking-tight text-foreground">
            {formatCompactUsd(w7d.cap_usd)}
          </span>

          <div className="inline-flex items-center gap-1">
            <ActionIconButton
              label={t('settings.caps.editCap')}
              disabled={busy7d}
              onClick={() => openEditor('7d', w7d.cap_usd)}
            >
              <Pencil className="size-3.5" />
            </ActionIconButton>
            <ActionIconButton
              label={t('settings.caps.recalibrate')}
              disabled={busy7d}
              onClick={() => onRequestAction('recalibrate', poolId, '7d')}
            >
              <RefreshCw className="size-3.5" />
            </ActionIconButton>
            <ActionIconButton
              label={t('settings.caps.reset')}
              disabled={busy7d}
              onClick={() => onRequestAction('reset', poolId, '7d')}
            >
              <RotateCcw className="size-3.5" />
            </ActionIconButton>
          </div>
        </div>
      </div>

      {/* Inline 7D Manual Cap Editor */}
      {editingWin === '7d' && (
        <div className="flex flex-wrap items-end gap-2 rounded-xl border border-border bg-secondary/40 p-3">
          <div className="flex min-w-40 flex-1 flex-col gap-1">
            <label className="text-xs font-medium text-muted-foreground">
              {t('settings.caps.capInputLabel')}
            </label>
            <Input
              type="number"
              min="1"
              step="1"
              value={capInput}
              onChange={(e) => setCapInput(e.target.value)}
              className="h-8"
            />
            {capError && <span className="text-xs text-destructive">{capError}</span>}
          </div>
          <Button
            type="button"
            size="sm"
            disabled={busy7d}
            onClick={() => void submitManualCap('7d')}
          >
            {t('settings.caps.saveLockBtn')}
          </Button>
          {w7d.manual_locked && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy7d}
              onClick={() => {
                setEditingWin(null);
                void onRestoreAutoCap(poolId, '7d');
              }}
            >
              <Unlock className="mr-1 size-3" aria-hidden="true" />
              {t('settings.caps.unlockAutoBtn')}
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditingWin(null)}>
            {t('settings.caps.cancelBtn')}
          </Button>
        </div>
      )}

      {/* Prominent 7D Detail Panel */}
      <CalibrationWindowPanel
        detail={w7d}
        nowMs={nowMs}
        busy={busy7d}
        onApplyMeasured={() => void onApplyMeasured(poolId)}
      />

      {/* Simplified 5H Ratio-Link Strip */}
      <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-background/50 px-3.5 py-2.5 dark:bg-background/30">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
            <span className="font-medium text-foreground">{t('settings.caps.pool5hTitle')}</span>
            <span className="tnum font-semibold text-foreground">
              {formatCompactUsd(w5h.cap_usd)}
            </span>
            <span className="text-muted-foreground">
              {w5h.manual_locked
                ? t('settings.caps.pool5hManualHint', {
                    derived: formatCompactUsd(w5h.derived_cap_usd),
                  })
                : t('settings.caps.pool5hLinkedHint', {
                    ratio: formatRatioFraction(w5h.ratio_of_7d),
                    derived: formatCompactUsd(w5h.derived_cap_usd),
                  })}
            </span>
          </div>

          <div className="inline-flex shrink-0 items-center gap-1">
            {w5h.manual_locked && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy5h}
                onClick={() => void onRestoreAutoCap(poolId, '5h')}
                className="h-7"
              >
                {t('settings.caps.pool5hRestoreLink')}
              </Button>
            )}
            <ActionIconButton
              label={t('settings.caps.editCap')}
              size="icon-xs"
              disabled={busy5h}
              onClick={() => openEditor('5h', w5h.cap_usd)}
            >
              <Pencil className="size-3.5" />
            </ActionIconButton>
            <ActionIconButton
              label={t('settings.caps.reset')}
              size="icon-xs"
              disabled={busy5h}
              onClick={() => onRequestAction('reset', poolId, '5h')}
            >
              <RotateCcw className="size-3.5" />
            </ActionIconButton>
          </div>
        </div>

        {editingWin === '5h' && (
          <div className="flex flex-wrap items-end gap-2 border-t border-border/60 pt-2">
            <div className="flex min-w-36 flex-1 flex-col gap-1">
              <Input
                type="number"
                min="1"
                step="1"
                value={capInput}
                onChange={(e) => setCapInput(e.target.value)}
                className="h-8"
              />
              {capError && <span className="text-xs text-destructive">{capError}</span>}
            </div>
            <Button
              type="button"
              size="sm"
              disabled={busy5h}
              onClick={() => void submitManualCap('5h')}
            >
              {t('settings.caps.saveLockBtn')}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditingWin(null)}>
              {t('settings.caps.cancelBtn')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

export function CalibrationHowItWorks({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const sep = locale === 'zh-CN' ? '：' : ': ';

  const steps = [
    {
      n: 1,
      accent: 'primary' as const,
      title: t('settings.caps.howStep1Title'),
      body: t('settings.caps.howStep1Body'),
    },
    {
      n: 2,
      accent: 'primary' as const,
      title: t('settings.caps.howStep2Title'),
      body: t('settings.caps.howStep2Body'),
    },
    {
      n: 3,
      accent: 'success' as const,
      title: t('settings.caps.howStep3Title'),
      body: t('settings.caps.howStep3Body'),
    },
    {
      n: 4,
      accent: 'warning' as const,
      title: t('settings.caps.howStep4Title'),
      body: t('settings.caps.howStep4Body'),
    },
    {
      n: 5,
      accent: 'primary' as const,
      title: t('settings.caps.howStep5Title'),
      body: t('settings.caps.howStep5Body'),
    },
  ];

  return (
    <div className="rounded-xl border border-border/70 bg-background/60 p-1 dark:bg-background/35">
      <Button
        type="button"
        variant="list-row"
        size="filter-row"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full items-center justify-between gap-2"
      >
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <HelpCircle className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>{t('settings.caps.howItWorksToggle')}</span>
        </span>
        {open ? (
          <ChevronUp className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
      </Button>

      {open && (
        <ol className="mt-1 flex flex-col gap-2 border-t border-border/60 px-2.5 py-2.5 text-xs leading-relaxed">
          {steps.map((step) => (
            <li key={step.n} className="grid grid-cols-[22px_minmax(0,1fr)] items-start gap-2">
              <span
                className={cn(
                  'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                  step.accent === 'success'
                    ? 'bg-success text-primary-foreground'
                    : step.accent === 'warning'
                      ? 'bg-warning text-primary-foreground'
                      : 'bg-primary text-primary-foreground',
                )}
                aria-hidden="true"
              >
                {step.n}
              </span>
              <div className="min-w-0">
                <span className="font-semibold text-foreground">{step.title}</span>
                <span className="text-muted-foreground">
                  {sep}
                  {step.body}
                </span>
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function WindowCapsCard({
  section,
  groupId,
  calibration,
  calibrationLoading = false,
  calibrationError = null,
  onRetryCalibration,
  onRefresh,
  notify,
}: WindowCapsCardProps) {
  const { t } = useI18n();
  const [winBusyKey, setWinBusyKey] = useState<string | null>(null);
  const [winConfirm, setWinConfirm] = useState<{
    action: 'reset' | 'recalibrate';
    pool: PoolId;
    win: WindowType;
  } | null>(null);

  async function handleSaveManualCap(pool: PoolId, win: WindowType, capUsd: number) {
    const key = `${pool}:${win}`;
    const label = `${pool === 'gemini' ? 'Gemini' : '3P'} ${win}`;
    setWinBusyKey(key);
    try {
      await hubApi.updateWindowCap(groupId, pool, win, { mode: 'manual', cap_usd: capUsd });
      notify(t('settings.caps.capSavedToast', { label, cap: formatCompactUsd(capUsd) }));
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.caps.capUpdateFailed'));
    } finally {
      setWinBusyKey(null);
    }
  }

  async function handleRestoreAutoCap(pool: PoolId, win: WindowType) {
    const key = `${pool}:${win}`;
    const label = `${pool === 'gemini' ? 'Gemini' : '3P'} ${win}`;
    setWinBusyKey(key);
    try {
      await hubApi.updateWindowCap(groupId, pool, win, { mode: 'auto' });
      notify(t('settings.caps.capAutoToast', { label }));
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.caps.capUpdateFailed'));
    } finally {
      setWinBusyKey(null);
    }
  }

  async function handleApplyMeasured(pool: PoolId) {
    const key = `${pool}:7d`;
    const label = `${pool === 'gemini' ? 'Gemini' : '3P'} 7d`;
    const measured = calibration?.pools[pool].w7d.drop_alert.measured_cap_usd;
    setWinBusyKey(key);
    try {
      await hubApi.applyMeasured7dCap(groupId, pool);
      notify(
        t('settings.caps.applyMeasuredToast', {
          label,
          cap: measured ? formatCompactUsd(measured) : '',
        }),
      );
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.caps.applyMeasuredFailed'));
    } finally {
      setWinBusyKey(null);
    }
  }

  async function executeWindowConfirm() {
    if (!winConfirm) return;
    const { action, pool, win } = winConfirm;
    const key = `${pool}:${win}`;
    const label = `${pool === 'gemini' ? 'Gemini' : '3P'} ${win}`;
    setWinBusyKey(key);
    try {
      if (action === 'reset') {
        await hubApi.resetWindow(groupId, pool, win);
        notify(t('settings.caps.resetToast', { label }));
      } else {
        await hubApi.recalibrateWindow(groupId, pool, win);
        notify(t('settings.caps.recalibrateToast', { label }));
      }
      setWinConfirm(null);
      await onRefresh();
    } catch (err) {
      notify(
        err instanceof ApiError
          ? err.message
          : action === 'reset'
            ? t('settings.caps.resetFailed')
            : t('settings.caps.recalibrateFailed'),
      );
    } finally {
      setWinBusyKey(null);
    }
  }

  const winConfirmLabel = winConfirm
    ? `${winConfirm.pool === 'gemini' ? 'Gemini' : '3P'} ${winConfirm.win}`
    : '';

  if (section !== 'rules') return null;

  const nowMs = calibration ? Date.parse(calibration.server_time_utc) || Date.now() : Date.now();

  return (
    <>
      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 rounded-2xl bg-card p-5">
          <div>
            <h3 className="text-base font-semibold text-foreground">{t('settings.caps.title')}</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {t('settings.caps.desc')}
            </p>
          </div>
          <CalibrationHowItWorks />
        </div>

        {!calibration && calibrationError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-card p-5 text-xs">
            <span className="text-destructive">{t('settings.caps.loadFailed')}</span>
            {onRetryCalibration && (
              <Button type="button" size="sm" variant="secondary" onClick={onRetryCalibration}>
                {t('settings.caps.retry')}
              </Button>
            )}
          </div>
        ) : !calibration && calibrationLoading ? (
          <div
            className="flex flex-col gap-4"
            role="status"
            aria-label={t('settings.caps.loading')}
          >
            <div className="h-64 rounded-2xl bg-card" />
            <div className="h-64 rounded-2xl bg-card" />
          </div>
        ) : calibration ? (
          <div className="flex flex-col gap-4">
            {POOLS_ORDER.map((poolId) => {
              const poolData = calibration.pools[poolId];
              return (
                <PoolCalibrationCard
                  key={poolId}
                  poolId={poolId}
                  w7d={poolData.w7d}
                  w5h={poolData.w5h}
                  nowMs={nowMs}
                  busyKey={winBusyKey}
                  onSaveManualCap={handleSaveManualCap}
                  onRestoreAutoCap={handleRestoreAutoCap}
                  onApplyMeasured={handleApplyMeasured}
                  onRequestAction={(action, pool, win) => setWinConfirm({ action, pool, win })}
                />
              );
            })}
          </div>
        ) : null}
      </section>

      <ConfirmDialog
        open={Boolean(winConfirm)}
        title={
          winConfirm?.action === 'reset'
            ? t('settings.caps.confirmResetTitle', { label: winConfirmLabel })
            : t('settings.caps.confirmRecalibrateTitle', { label: winConfirmLabel })
        }
        description={
          winConfirm?.action === 'reset'
            ? t('settings.caps.confirmResetDesc', { label: winConfirmLabel })
            : t('settings.caps.confirmRecalibrateDesc', { label: winConfirmLabel })
        }
        confirmLabel={
          winConfirm?.action === 'reset'
            ? t('settings.caps.confirmResetBtn')
            : t('settings.caps.confirmRecalibrateBtn')
        }
        danger={winConfirm?.action === 'reset'}
        busy={Boolean(winConfirm && winBusyKey === `${winConfirm.pool}:${winConfirm.win}`)}
        onConfirm={executeWindowConfirm}
        onCancel={() => setWinConfirm(null)}
      />
    </>
  );
}
