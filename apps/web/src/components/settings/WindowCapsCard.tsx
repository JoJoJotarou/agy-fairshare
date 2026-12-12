import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { CalibrationWindowPanel } from '@/components/settings/CalibrationWindowPanel';
import type { WindowCapsCardProps } from '@/components/settings/types';
import { ActionIconButton, ConfirmDialog } from '@/components/shared/AppPrimitives';
import { PoolBrandIcon } from '@/components/shared/BrandIcons';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/i18n';
import { formatCapUncertainty, formatCompactUsd } from '@/lib/calibrationView';
import { cn } from '@/lib/utils';
import type { CalibrationWindowDetail, PoolId, WindowType } from '@/types';

const POOLS_ORDER: readonly PoolId[] = ['gemini', '3p'];

export interface PoolCalibrationCardProps {
  poolId: PoolId;
  w7d: CalibrationWindowDetail;
  w5h: CalibrationWindowDetail;
  nowMs: number;
  busyKey: string | null;
  defaultShow5h?: boolean;
  onRequestAction: (action: 'reset' | 'recalibrate', pool: PoolId, win: WindowType) => void;
}

export function PoolCalibrationCard({
  poolId,
  w7d,
  w5h,
  nowMs,
  busyKey,
  defaultShow5h = false,
  onRequestAction,
}: PoolCalibrationCardProps) {
  const { t } = useI18n();
  const [show5h, setShow5h] = useState(defaultShow5h);

  const poolName = poolId === 'gemini' ? 'Gemini' : 'Claude / GPT (3P)';
  const unc7d = formatCapUncertainty(w7d.current.rel_sd);
  const unc5h = formatCapUncertainty(w5h.current.rel_sd);
  const busy7d = busyKey === `${poolId}:7d`;
  const busy5h = busyKey === `${poolId}:5h`;
  const alert5hPct =
    w5h.alert.active && w5h.alert.deviation_pct !== null
      ? Math.round(Math.abs(w5h.alert.deviation_pct))
      : null;

  return (
    <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
      {/* Prominent 7D Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <PoolBrandIcon poolId={poolId} className="size-5 shrink-0" />
          <div className="min-w-0">
            <h4 className="text-sm font-semibold text-foreground">
              {poolName} · {t('settings.caps.pool7dTitle')}
            </h4>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="tnum flex items-baseline gap-1.5">
            <span className="text-lg font-semibold tracking-tight text-foreground">
              {formatCompactUsd(w7d.current.cap_usd)}
            </span>
            {unc7d && (
              <span
                className={cn(
                  'text-xs',
                  unc7d.isWarning ? 'font-medium text-warning' : 'text-muted-foreground',
                )}
              >
                {unc7d.text}
              </span>
            )}
          </div>

          <div className="inline-flex items-center gap-1">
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

      {/* Prominent 7D Detail Panel */}
      <CalibrationWindowPanel
        detail={w7d}
        nowMs={nowMs}
        busy={busy7d}
        onRequestRelearn={() => onRequestAction('recalibrate', poolId, '7d')}
      />

      {/* Secondary Collapsible 5H Window */}
      <div className="rounded-xl border border-border/70 bg-background/50 dark:bg-background/30">
        <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5">
          <Button
            type="button"
            variant="list-row"
            size="filter-row"
            aria-expanded={show5h}
            onClick={() => setShow5h((v) => !v)}
            className="min-w-0 flex-1 items-center gap-2.5"
          >
            {show5h ? (
              <ChevronUp className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="text-xs font-medium text-foreground">
              {t('settings.caps.pool5hTitle')}
            </span>
            <span className="tnum inline-flex items-baseline gap-1 text-xs">
              <span className="font-semibold text-foreground">
                {formatCompactUsd(w5h.current.cap_usd)}
              </span>
              {unc5h && (
                <span
                  className={cn(
                    unc5h.isWarning ? 'font-medium text-warning' : 'text-muted-foreground',
                  )}
                >
                  {unc5h.text}
                </span>
              )}
            </span>
            {alert5hPct !== null && (
              <span className="tnum inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning">
                <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                <span>{t('settings.caps.pool5hAlertPill', { pct: alert5hPct })}</span>
              </span>
            )}
            <span className="ml-auto hidden text-xs text-muted-foreground sm:inline">
              {show5h ? t('settings.caps.pool5hCollapse') : t('settings.caps.pool5hExpand')}
            </span>
          </Button>

          <div className="inline-flex shrink-0 items-center gap-1">
            <ActionIconButton
              label={t('settings.caps.recalibrate')}
              size="icon-xs"
              disabled={busy5h}
              onClick={() => onRequestAction('recalibrate', poolId, '5h')}
            >
              <RefreshCw className="size-3.5" />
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

        {show5h && (
          <div className="border-t border-border/60 px-3.5 pt-3.5 pb-4">
            <CalibrationWindowPanel
              detail={w5h}
              nowMs={nowMs}
              busy={busy5h}
              onRequestRelearn={() => onRequestAction('recalibrate', poolId, '5h')}
            />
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
      accent: 'success' as const,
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
      accent: 'primary' as const,
      title: t('settings.caps.howStep3Title'),
      body: t('settings.caps.howStep3Body'),
    },
    {
      n: 4,
      accent: 'primary' as const,
      title: t('settings.caps.howStep4Title'),
      body: t('settings.caps.howStep4Body'),
    },
    {
      n: 5,
      accent: 'warning' as const,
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
        {/* Section Header + Plain-Language Explainer */}
        <div className="flex flex-col gap-3 rounded-2xl bg-card p-5">
          <div>
            <h3 className="text-base font-semibold text-foreground">{t('settings.caps.title')}</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {t('settings.caps.desc')}
            </p>
          </div>
          <CalibrationHowItWorks />
        </div>

        {/* Loading / Error / Pool Cards */}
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
                  onRequestAction={(action, pool, win) => setWinConfirm({ action, pool, win })}
                />
              );
            })}
          </div>
        ) : null}
      </section>

      {/* Window Reset / Recalibrate Confirm (D8) */}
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
