import type { I18nContextValue } from '@/i18n';
import type { AlertStatus, RemainingReason, WindowSnapshot } from '@/types';

type TranslateFn = I18nContextValue['t'];

export type Tone = 'ok' | 'warn' | 'danger' | 'tail' | 'muted';

export function toneTextClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'text-success';
    case 'warn':
      return 'text-warning';
    case 'danger':
      return 'text-destructive';
    case 'tail':
      return 'text-tail';
    default:
      return 'text-muted-foreground';
  }
}

export function toneDotClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'bg-success';
    case 'warn':
      return 'bg-warning';
    case 'danger':
      return 'bg-destructive';
    case 'tail':
      return 'bg-tail';
    default:
      return 'bg-muted-foreground/45';
  }
}

export function toneBarClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'bg-success';
    case 'warn':
      return 'bg-warning';
    case 'danger':
      return 'bg-destructive';
    case 'tail':
      return 'bg-tail';
    default:
      return 'bg-muted-foreground/30';
  }
}

export function capSourceLabel(t: TranslateFn, source: string): string {
  if (source === 'auto_median') return t('overview.capSource.autoMedian');
  if (source === 'admin_override') return t('overview.capSource.adminOverride');
  return t('overview.capSource.preset');
}

export function memberStatusLabel(t: TranslateFn, status: 'active' | 'paused' | 'removed'): string {
  if (status === 'paused') return t('memberStatus.paused');
  if (status === 'removed') return t('memberStatus.removed');
  return t('memberStatus.active');
}

export function stateBadge(
  t: TranslateFn,
  st: AlertStatus,
  reason: RemainingReason,
): { text: string; tone: Tone } {
  if (reason === 'paused_or_zero_weight' || st === 'N_A') {
    return { text: t('overview.status.paused'), tone: 'muted' };
  }
  if (reason === 'tail_borrow') {
    return { text: t('overview.status.tailOpen'), tone: 'tail' };
  }
  if (st === 'OVER_100' || st === 'OVER_REPEAT') {
    return { text: t('overview.status.over'), tone: 'danger' };
  }
  if (st === 'WARN_95') {
    return { text: t('overview.status.warn95'), tone: 'danger' };
  }
  if (st === 'WARN_80') {
    return { text: t('overview.status.warn80'), tone: 'warn' };
  }
  if (reason === 'pool_squeezed') {
    return { text: t('overview.status.poolSqueezed'), tone: 'warn' };
  }
  if (reason === 'personal_7d_exhausted') {
    return { text: t('overview.status.weekExhausted'), tone: 'danger' };
  }
  return { text: t('overview.status.ample'), tone: 'ok' };
}

export function rowStatusLabel(
  t: TranslateFn,
  st: AlertStatus,
  reason: RemainingReason,
): { text: string; tone: Tone } {
  if (st === 'N_A' || reason === 'paused_or_zero_weight') {
    return { text: t('overview.rowStatus.paused'), tone: 'muted' };
  }
  if (reason === 'tail_borrow') return { text: t('overview.rowStatus.tail'), tone: 'tail' };
  if (st === 'OVER_100' || st === 'OVER_REPEAT') {
    return { text: t('overview.rowStatus.over'), tone: 'danger' };
  }
  if (st === 'WARN_95') return { text: t('overview.rowStatus.warn95'), tone: 'danger' };
  if (st === 'WARN_80') return { text: t('overview.rowStatus.warn80'), tone: 'warn' };
  if (reason === 'pool_squeezed') {
    return { text: t('overview.rowStatus.squeezed'), tone: 'warn' };
  }
  return { text: t('overview.rowStatus.normal'), tone: 'muted' };
}

export function formatShareHeadline(
  t: TranslateFn,
  snap: WindowSnapshot,
): {
  text: string;
  compactUsedText: string;
  isOver: boolean;
  isPaused: boolean;
  usedPct: number | null;
} {
  const isPaused = snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A';
  if (isPaused) {
    return {
      text: t('overview.headline.paused'),
      compactUsedText: t('overview.headline.compactPaused'),
      isOver: false,
      isPaused: true,
      usedPct: null,
    };
  }
  const pct = snap.user_share_progress_pct;
  if (pct === null) {
    return {
      text: '—',
      compactUsedText: t('overview.headline.compactNoData'),
      isOver: false,
      isPaused: false,
      usedPct: null,
    };
  }
  if (pct > 100) {
    const over = Math.max(1, Math.round(pct - 100));
    return {
      text: t('overview.headline.over', { over }),
      compactUsedText: t('overview.headline.compactOver', { over }),
      isOver: true,
      isPaused: false,
      usedPct: pct,
    };
  }
  return {
    text: t('overview.headline.left', { pct: Math.max(0, Math.round(100 - pct)) }),
    compactUsedText: t('overview.headline.compactUsed', { used: Math.round(pct) }),
    isOver: false,
    isPaused: false,
    usedPct: pct,
  };
}
