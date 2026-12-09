import type { AlertStatus, RemainingReason, WindowSnapshot } from '@/types';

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

export function stateBadge(st: AlertStatus, reason: RemainingReason): { text: string; tone: Tone } {
  if (reason === 'paused_or_zero_weight' || st === 'N_A') {
    return { text: '暂停分配', tone: 'muted' };
  }
  if (reason === 'tail_borrow') {
    return { text: '末期共享已开放', tone: 'tail' };
  }
  if (st === 'OVER_100' || st === 'OVER_REPEAT') {
    return { text: '已超出个人份额', tone: 'danger' };
  }
  if (st === 'WARN_95') {
    return { text: '临近上限', tone: 'danger' };
  }
  if (st === 'WARN_80') {
    return { text: '接近个人份额', tone: 'warn' };
  }
  if (reason === 'pool_squeezed') {
    return { text: '全池偏紧', tone: 'warn' };
  }
  if (reason === 'personal_7d_exhausted') {
    return { text: '本周份额已用完', tone: 'danger' };
  }
  return { text: '余量充裕', tone: 'ok' };
}

export function rowStatusLabel(
  st: AlertStatus,
  reason: RemainingReason,
): { text: string; tone: Tone } {
  if (st === 'N_A' || reason === 'paused_or_zero_weight') return { text: '已暂停', tone: 'muted' };
  if (reason === 'tail_borrow') return { text: '末期共享', tone: 'tail' };
  if (st === 'OVER_100' || st === 'OVER_REPEAT') return { text: '已超额', tone: 'danger' };
  if (st === 'WARN_95') return { text: '临近上限', tone: 'danger' };
  if (st === 'WARN_80') return { text: '接近上限', tone: 'warn' };
  if (reason === 'pool_squeezed') return { text: '受全池收紧', tone: 'warn' };
  return { text: '正常', tone: 'muted' };
}

export function formatShareHeadline(snap: WindowSnapshot): {
  text: string;
  compactUsedText: string;
  isOver: boolean;
  isPaused: boolean;
  usedPct: number | null;
} {
  const isPaused = snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A';
  if (isPaused) {
    return {
      text: '已暂停',
      compactUsedText: '个人暂停分配',
      isOver: false,
      isPaused: true,
      usedPct: null,
    };
  }
  const pct = snap.user_share_progress_pct;
  if (pct === null) {
    return {
      text: '—',
      compactUsedText: '个人暂无数据',
      isOver: false,
      isPaused: false,
      usedPct: null,
    };
  }
  if (pct > 100) {
    const over = Math.max(1, Math.round(pct - 100));
    return {
      text: `已超额 +${over}%`,
      compactUsedText: `个人超额 +${over}%`,
      isOver: true,
      isPaused: false,
      usedPct: pct,
    };
  }
  return {
    text: `还剩 ${Math.max(0, Math.round(100 - pct))}%`,
    compactUsedText: `个人已用 ${Math.round(pct)}%`,
    isOver: false,
    isPaused: false,
    usedPct: pct,
  };
}
