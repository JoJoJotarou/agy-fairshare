import type { I18nContextValue } from '@/i18n';
import { extractTimeZoneDateParts } from '@/lib/timezone';
import type {
  AlertStatus,
  FamilyMemberPoolRow,
  RemainingReason,
  WindowSnapshot,
  WindowType,
} from '@/types';

const WINDOW_DURATION_MS: Record<WindowType, number> = {
  '5h': 5 * 3_600_000,
  '7d': 7 * 86_400_000,
};

/**
 * Formats an anchored 5H or 7D quota window span from `reset_at` backwards by the window duration.
 * Returns null when the window is idle or lacks a valid `reset_at`.
 */
export function formatOverviewWindowSpan(
  snap: Pick<WindowSnapshot, 'idle' | 'reset_at'>,
  win: WindowType,
  timeZone?: string | null,
): string | null {
  if (snap.idle || !snap.reset_at) return null;
  const endMs = Date.parse(snap.reset_at);
  if (!Number.isFinite(endMs)) return null;

  const startIso = new Date(endMs - WINDOW_DURATION_MS[win]).toISOString();
  const start = extractTimeZoneDateParts(startIso, timeZone);
  const end = extractTimeZoneDateParts(snap.reset_at, timeZone);
  if (!start || !end) return null;

  const startDate = `${start.month}/${start.day}`;
  const endDate = `${end.month}/${end.day}`;
  const startTime = `${start.hour}:${start.minute}`;
  const endTime = `${end.hour}:${end.minute}`;

  if (win === '5h' && startDate === endDate) {
    return `${startTime} – ${endTime}`;
  }
  return `${startDate} ${startTime} – ${endDate} ${endTime}`;
}

/**
 * Picks the active window (`5h` or `7d`) for a specific pool independently of the other pool.
 * Honors an explicit per-pool selection; otherwise prefers `7d` when `5h` is idle and `7d` is active.
 */
export function resolveOverviewWindowForPool(
  poolState: { w5h: Pick<WindowSnapshot, 'idle'>; w7d: Pick<WindowSnapshot, 'idle'> },
  preferred: WindowType | null,
): WindowType {
  if (preferred !== null) return preferred;
  if (poolState.w5h.idle && !poolState.w7d.idle) return '7d';
  return '5h';
}

/**
 * True when an unanchored window snapshot represents a just-expired cycle awaiting Google's
 * next official snapshot (or already has reported usage without a new `reset_at`).
 */
export function isOverviewWindowSyncing(
  snap: Pick<WindowSnapshot, 'idle' | 'reset_at' | 'awaiting_new_cycle'>,
): boolean {
  if (snap.reset_at) return false;
  return Boolean(snap.awaiting_new_cycle) || !snap.idle;
}

type TranslateFn = I18nContextValue['t'];

export function computeGroupLoggedSpendUsd(
  activeSnap: WindowSnapshot,
  activeRows: readonly FamilyMemberPoolRow[],
  win: WindowType,
): number {
  const memberSum = activeRows.reduce(
    (sum, row) => sum + (win === '5h' ? row.w5h.user_quota_usd : row.w7d.user_quota_usd),
    0,
  );
  const pctUsd =
    activeSnap.logged_group_used_pct > 0 && activeSnap.cap_usd > 0
      ? (activeSnap.logged_group_used_pct / 100) * activeSnap.cap_usd
      : 0;
  if (memberSum > 0) {
    // Only prefer pctUsd when unmonitored/removed members contributed materially beyond row sum rounding
    return pctUsd - memberSum > 0.15 ? pctUsd : memberSum;
  }
  return pctUsd;
}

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

export function formatSharePct(pct: number): string {
  if (!Number.isFinite(pct)) return '0.0%';
  return `${(Math.round(pct * 10) / 10).toFixed(1)}%`;
}

export function resolveShareProgressTone(snap: WindowSnapshot): Tone {
  if (snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A') {
    return 'muted';
  }
  const pct = snap.user_share_progress_pct;
  if (pct === null) {
    return 'muted';
  }
  if (
    pct >= 100 ||
    snap.remaining_reason === 'personal_7d_exhausted' ||
    snap.status === 'OVER_100' ||
    snap.status === 'OVER_REPEAT'
  ) {
    return 'danger';
  }
  if (snap.status === 'WARN_80' || snap.status === 'WARN_95') {
    return 'warn';
  }
  return 'ok';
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
  if (reason === 'personal_7d_exhausted') {
    return { text: t('overview.rowStatus.weekExhausted'), tone: 'danger' };
  }
  if (reason === 'pool_squeezed') {
    return { text: t('overview.rowStatus.squeezed'), tone: 'warn' };
  }
  return { text: t('overview.rowStatus.normal'), tone: 'muted' };
}

export type MemberGapDisplay =
  | {
      mode: 'not_joined';
      notJoinedCount: number;
      barPct: number;
      isMaterialGap: boolean;
    }
  | {
      mode: 'split';
      preTrustGapPct: number;
      syncingPct: number;
      totalGapPct: number;
      isMaterialGap: boolean;
    }
  | {
      mode: 'none';
      isMaterialGap: false;
    };

function cleanGapPct(val: number | null | undefined): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return 0;
  const rounded = Math.round(Math.min(100, val) * 10) / 10;
  return rounded > 0 ? rounded : 0;
}

/**
 * Resolve the member-facing D7 gap breakdown from a WindowSnapshot:
 * - Before trust start (`not_joined_count > 0`): show "N not joined yet".
 * - After trust start (`pre_trust_gap_pct` / `syncing_pct` present): show split gaps (> 0 only).
 * - Before any official snapshot / trust start with everyone joined: 'none'.
 */
export function resolveMemberGapDisplay(
  snap: Pick<
    WindowSnapshot,
    'not_joined_count' | 'pre_trust_gap_pct' | 'syncing_pct' | 'unexplained_pct'
  >,
): MemberGapDisplay {
  const notJoined =
    typeof snap.not_joined_count === 'number' &&
    Number.isFinite(snap.not_joined_count) &&
    snap.not_joined_count > 0
      ? Math.trunc(snap.not_joined_count)
      : 0;

  if (notJoined > 0) {
    const barPct = cleanGapPct(snap.unexplained_pct);
    return {
      mode: 'not_joined',
      notJoinedCount: notJoined,
      barPct,
      isMaterialGap: true,
    };
  }

  const hasSplitFields =
    (snap.pre_trust_gap_pct !== undefined && snap.pre_trust_gap_pct !== null) ||
    (snap.syncing_pct !== undefined && snap.syncing_pct !== null);

  if (hasSplitFields) {
    const preTrustGapPct = cleanGapPct(snap.pre_trust_gap_pct);
    const syncingPct = cleanGapPct(snap.syncing_pct);
    const totalGapPct = Math.round(Math.min(100, preTrustGapPct + syncingPct) * 10) / 10;
    return {
      mode: 'split',
      preTrustGapPct,
      syncingPct,
      totalGapPct,
      isMaterialGap: totalGapPct >= 5,
    };
  }

  return { mode: 'none', isMaterialGap: false };
}

export function formatShareHeadline(
  t: TranslateFn,
  snap: WindowSnapshot,
): {
  text: string;
  compactUsedText: string;
  isOver: boolean;
  isPaused: boolean;
  isConstrainedZero: boolean;
  usedPct: number | null;
  barFillPct: number;
} {
  const isPaused = snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A';
  if (isPaused) {
    return {
      text: t('overview.headline.paused'),
      compactUsedText: t('overview.headline.compactPaused'),
      isOver: false,
      isPaused: true,
      isConstrainedZero: false,
      usedPct: null,
      barFillPct: 0,
    };
  }
  const pct = snap.user_share_progress_pct;
  if (pct === null) {
    return {
      text: '—',
      compactUsedText: t('overview.headline.compactNoData'),
      isOver: false,
      isPaused: false,
      isConstrainedZero: false,
      usedPct: null,
      barFillPct: 0,
    };
  }
  if (pct > 100) {
    const over = Math.max(0.1, Math.round((pct - 100) * 10) / 10).toFixed(1);
    return {
      text: t('overview.headline.over', { over }),
      compactUsedText: t('overview.headline.compactOver', { over }),
      isOver: true,
      isPaused: false,
      isConstrainedZero: false,
      usedPct: pct,
      barFillPct: 100,
    };
  }
  if (snap.remaining_reason === 'personal_7d_exhausted') {
    return {
      text: t('overview.headline.left', { pct: (0).toFixed(1) }),
      compactUsedText: t('overview.headline.compactUsed', {
        used: (Math.round(pct * 10) / 10).toFixed(1),
      }),
      isOver: false,
      isPaused: false,
      isConstrainedZero: true,
      usedPct: pct,
      barFillPct: 100,
    };
  }
  if (snap.remaining_reason === 'pool_squeezed') {
    const myFairUsd = (snap.cap_usd * snap.user_fair_share_pct) / 100;
    const effectiveLeftPct =
      myFairUsd > 0
        ? Math.max(0, Math.min(100, (snap.user_remaining_quota_usd / myFairUsd) * 100))
        : 0;
    return {
      text: t('overview.headline.left', {
        pct: (Math.round(effectiveLeftPct * 10) / 10).toFixed(1),
      }),
      compactUsedText: t('overview.headline.compactUsed', {
        used: (Math.round(pct * 10) / 10).toFixed(1),
      }),
      isOver: false,
      isPaused: false,
      isConstrainedZero: snap.user_remaining_quota_usd <= 1e-6,
      usedPct: pct,
      barFillPct: Math.min(100, Math.max(pct, 100 - effectiveLeftPct)),
    };
  }
  return {
    text: t('overview.headline.left', {
      pct: Math.max(0, Math.round((100 - pct) * 10) / 10).toFixed(1),
    }),
    compactUsedText: t('overview.headline.compactUsed', {
      used: (Math.round(pct * 10) / 10).toFixed(1),
    }),
    isOver: false,
    isPaused: false,
    isConstrainedZero: false,
    usedPct: pct,
    barFillPct: Math.min(100, Math.max(0, pct)),
  };
}
