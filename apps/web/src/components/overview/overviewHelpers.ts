import {
  compareCliVersions,
  getCliVersionStatus,
  RECOMMENDED_CLI_VERSION,
} from '@agy-fairshare/shared';
import type { I18nContextValue } from '@/i18n';
import { extractTimeZoneDateParts } from '@/lib/timezone';
import type {
  AlertStatus,
  DeviceRecord,
  FamilyMemberPoolRow,
  RemainingReason,
  WindowSnapshot,
  WindowType,
} from '@/types';

export const CLI_INSTALL_CMD_POSIX =
  'curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh';
export const CLI_INSTALL_CMD_WINDOWS =
  'irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex';

export function getCliUpgradeCommand(os: string | null | undefined): string {
  return os?.toLowerCase() === 'windows' ? CLI_INSTALL_CMD_WINDOWS : CLI_INSTALL_CMD_POSIX;
}

export interface OutdatedCliSummary {
  worstStatus: 'legacy' | 'outdated';
  lowestVersion: string;
  targetVersion: string;
  outdatedCount: number;
  hasWindows: boolean;
  hasPosix: boolean;
}

export function summarizeOutdatedCliDevices(
  devices: readonly Pick<DeviceRecord, 'os' | 'agent_version' | 'status'>[],
): OutdatedCliSummary | null {
  const outdated = devices
    .filter((d) => d.status === 'active')
    .map((d) => ({ device: d, status: getCliVersionStatus(d.agent_version) }))
    .filter((entry) => entry.status !== 'current');
  if (outdated.length === 0) return null;

  let worstStatus: 'legacy' | 'outdated' = 'outdated';
  let lowestVersion = '';
  let lowestIsValid = false;
  let hasWindows = false;
  let hasPosix = false;

  for (const { device, status } of outdated) {
    if (status === 'legacy') worstStatus = 'legacy';
    if (device.os?.toLowerCase() === 'windows') {
      hasWindows = true;
    } else {
      hasPosix = true;
    }
    const raw = device.agent_version?.trim() || '';
    const rawIsValid = compareCliVersions(raw, raw) !== null;
    if (!lowestVersion) {
      lowestVersion = raw;
      lowestIsValid = rawIsValid;
    } else if (rawIsValid && !lowestIsValid) {
      lowestVersion = raw;
      lowestIsValid = true;
    } else if (rawIsValid && lowestIsValid) {
      const cmp = compareCliVersions(raw, lowestVersion);
      if (cmp !== null && cmp < 0) {
        lowestVersion = raw;
      }
    }
  }

  return {
    worstStatus,
    lowestVersion: (lowestVersion || '0.0.0').replace(/^v/i, ''),
    targetVersion: RECOMMENDED_CLI_VERSION,
    outdatedCount: outdated.length,
    hasWindows,
    hasPosix,
  };
}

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
  isZeroConstrained = false,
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
  if (reason === 'personal_7d_exhausted') {
    return { text: t('overview.status.weekExhausted'), tone: 'danger' };
  }
  if (reason === 'pool_squeezed' && isZeroConstrained) {
    return { text: t('overview.status.poolExhausted'), tone: 'danger' };
  }
  if (st === 'WARN_95') {
    return { text: t('overview.status.warn95'), tone: 'danger' };
  }
  if (st === 'WARN_80') {
    return { text: t('overview.status.warn80'), tone: 'warn' };
  }
  return { text: t('overview.status.ample'), tone: 'ok' };
}

export function rowStatusLabel(
  t: TranslateFn,
  st: AlertStatus,
  reason: RemainingReason,
  isZeroConstrained = false,
): { text: string; tone: Tone } {
  if (st === 'N_A' || reason === 'paused_or_zero_weight') {
    return { text: t('overview.rowStatus.paused'), tone: 'muted' };
  }
  if (reason === 'tail_borrow') return { text: t('overview.rowStatus.tail'), tone: 'tail' };
  if (st === 'OVER_100' || st === 'OVER_REPEAT') {
    return { text: t('overview.rowStatus.over'), tone: 'danger' };
  }
  if (reason === 'personal_7d_exhausted') {
    return { text: t('overview.rowStatus.weekExhausted'), tone: 'danger' };
  }
  if (reason === 'pool_squeezed' && isZeroConstrained) {
    return { text: t('overview.rowStatus.poolExhausted'), tone: 'danger' };
  }
  if (st === 'WARN_95') return { text: t('overview.rowStatus.warn95'), tone: 'danger' };
  if (st === 'WARN_80') return { text: t('overview.rowStatus.warn80'), tone: 'warn' };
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
      mode: 'unexplained';
      gapPct: number;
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
 * Resolve the member-facing gap breakdown from a WindowSnapshot:
 * - Before trust start (`not_joined_count > 0`): show "N not joined yet".
 * - After trust start (`pre_trust_gap_pct` / `syncing_pct` present): show split gaps.
 * - Otherwise, when an official snapshot exists (`official_remaining_pct !== null`) and
 *   `unexplained_pct` is present (standard in Calibration v4 full/0-15% cycles & 5H): show `unexplained`.
 * - Before any official snapshot: 'none' (renders `—`).
 */
export function resolveMemberGapDisplay(
  snap: Pick<
    WindowSnapshot,
    | 'not_joined_count'
    | 'pre_trust_gap_pct'
    | 'syncing_pct'
    | 'unexplained_pct'
    | 'official_remaining_pct'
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

  if (
    snap.official_remaining_pct !== null &&
    snap.unexplained_pct !== undefined &&
    snap.unexplained_pct !== null &&
    Number.isFinite(snap.unexplained_pct)
  ) {
    const gapPct = cleanGapPct(snap.unexplained_pct);
    return {
      mode: 'unexplained',
      gapPct,
      isMaterialGap: gapPct >= 5,
    };
  }

  return { mode: 'none', isMaterialGap: false };
}

/**
 * True only when the shared pool's physical remaining materially constrains a member's headline
 * availability — either clamping remaining quota to $0, or cutting >= 10pp from nominal remaining.
 * Keeps headline, dollar estimate, and pace note consistent while ignoring small temporary
 * early-cycle reservation or preset-cap gaps (~2-3pp).
 */
export function isMaterialPoolConstraint(
  snap: Pick<
    WindowSnapshot,
    | 'remaining_reason'
    | 'cap_usd'
    | 'user_fair_share_pct'
    | 'user_share_progress_pct'
    | 'user_remaining_quota_usd'
  >,
): boolean {
  if (snap.remaining_reason !== 'pool_squeezed') return false;
  if (snap.user_remaining_quota_usd <= 1e-6) return true;
  const myFairUsd = (snap.cap_usd * snap.user_fair_share_pct) / 100;
  if (myFairUsd <= 0 || snap.user_share_progress_pct === null) return false;
  const nominalLeftPct = Math.max(0, 100 - snap.user_share_progress_pct);
  const effectiveLeftPct = Math.max(
    0,
    Math.min(100, (snap.user_remaining_quota_usd / myFairUsd) * 100),
  );
  const cutPp = nominalLeftPct - effectiveLeftPct;
  return cutPp >= 10;
}

export type WeeklyPaceStatus = 'early' | 'fast' | 'steady' | 'surplus';

export interface WeeklyPaceAdvisory {
  status: WeeklyPaceStatus;
  remainingDays: number;
  remainingHours: number;
  remainingSharePct: number;
  dailySharePct: number | null;
  dailyUsd: number | null;
  remainingUsd: number;
}

const WEEK_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const PACE_EARLY_ELAPSED_MS = 12 * HOUR_MS;

/**
 * Pure arithmetic 7D personal pace & daily budget advisory.
 * Returns null for 5H windows, idle/paused/exhausted/over-limit snapshots, or unanchored cycles.
 */
export function computeWeeklyPaceAdvisory(
  snap: Pick<
    WindowSnapshot,
    | 'idle'
    | 'reset_at'
    | 'cap_usd'
    | 'user_fair_share_pct'
    | 'user_share_progress_pct'
    | 'user_remaining_quota_usd'
    | 'remaining_reason'
    | 'status'
    | 'tail_borrow_open'
  >,
  win: WindowType,
  nowMs: number,
): WeeklyPaceAdvisory | null {
  if (win !== '7d' || snap.idle || !snap.reset_at || snap.tail_borrow_open) return null;
  if (snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A') return null;
  if (snap.remaining_reason === 'personal_7d_exhausted') return null;
  if (snap.status === 'OVER_100' || snap.status === 'OVER_REPEAT') return null;
  if (snap.user_share_progress_pct === null || !Number.isFinite(snap.user_share_progress_pct)) {
    return null;
  }

  const resetMs = Date.parse(snap.reset_at);
  if (!Number.isFinite(resetMs)) return null;
  const remainingMs = resetMs - nowMs;
  if (remainingMs <= 0) return null;

  const myFairUsd = (snap.cap_usd * snap.user_fair_share_pct) / 100;
  if (myFairUsd <= 0) return null;

  const nominalLeftPct = Math.max(0, 100 - snap.user_share_progress_pct);
  const effectiveLeftPct = Math.max(
    0,
    Math.min(100, (snap.user_remaining_quota_usd / myFairUsd) * 100),
  );
  const remainingSharePct = Math.round(Math.min(nominalLeftPct, effectiveLeftPct) * 10) / 10;
  if (remainingSharePct <= 0 || snap.user_remaining_quota_usd <= 1e-6) return null;

  const elapsedMs = Math.max(0, WEEK_MS - remainingMs);
  const remainingDays = remainingMs / DAY_MS;
  const remainingHours = Math.max(0, Math.floor(remainingMs / HOUR_MS));
  const expectedRemainingPct = (remainingMs / WEEK_MS) * 100;
  const deltaPp = remainingSharePct - expectedRemainingPct;

  let status: WeeklyPaceStatus;
  if (elapsedMs < PACE_EARLY_ELAPSED_MS || snap.user_share_progress_pct < 5) {
    status = 'early';
  } else if (deltaPp <= -10) {
    status = 'fast';
  } else if (deltaPp >= 10) {
    status = 'surplus';
  } else {
    status = 'steady';
  }

  const dailySharePct =
    remainingDays >= 1 ? Math.round((remainingSharePct / remainingDays) * 10) / 10 : null;
  const dailyUsd =
    remainingDays >= 1 ? Math.max(0, snap.user_remaining_quota_usd / remainingDays) : null;

  return {
    status,
    remainingDays: Math.round(remainingDays * 10) / 10,
    remainingHours,
    remainingSharePct,
    dailySharePct,
    dailyUsd,
    remainingUsd: Math.max(0, snap.user_remaining_quota_usd),
  };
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
  if (isMaterialPoolConstraint(snap)) {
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
