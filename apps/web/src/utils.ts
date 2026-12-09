import type { PlanTier } from '@agy-fairshare/shared/types';
import { type Locale, translate } from '@/i18n';

export {
  CLIENT_APP_LABELS,
  COMMON_TIMEZONES,
  DEFAULT_POOL_LOW_THRESHOLDS,
  EMAIL_RE,
  MEMBER_STATUS_LABELS,
  POOL_LOW_THRESHOLD_MAX,
  POOL_LOW_THRESHOLD_MAX_COUNT,
  POOL_LOW_THRESHOLD_MIN,
  formatCapSource,
  formatTokens,
  formatUsd,
  normalizePlanTier,
  resolvePoolLowThresholds,
} from '@agy-fairshare/shared/constants';

export function formatCountdown(
  resetAt: string | null,
  nowMs = Date.now(),
  locale: Locale = 'zh-CN',
): string {
  if (!resetAt) return translate(locale, 'time.notStarted');
  const diffSec = Math.max(0, Math.floor((Date.parse(resetAt) - nowMs) / 1000));
  if (!Number.isFinite(diffSec)) return translate(locale, 'time.unknown');
  if (diffSec === 0) return translate(locale, 'time.resettingSoon');
  if (diffSec < 60) return translate(locale, 'time.lessThanMinReset');
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return translate(locale, 'time.daysHoursReset', { days, hours });
  if (hours > 0) return translate(locale, 'time.hoursMinsReset', { hours, mins });
  return translate(locale, 'time.minsReset', { mins });
}

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs = Date.now(),
  locale: Locale = 'zh-CN',
): string {
  if (!iso) return translate(locale, 'time.notSynced');
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return translate(locale, 'time.justNow');
  if (diffSec < 3600) {
    return translate(locale, 'time.minsAgo', { mins: Math.floor(diffSec / 60) });
  }
  if (diffSec < 86400) {
    return translate(locale, 'time.hoursAgo', { hours: Math.floor(diffSec / 3600) });
  }
  return translate(locale, 'time.daysAgo', { days: Math.floor(diffSec / 86400) });
}

export const PLAN_TIER_OPTIONS: ReadonlyArray<{
  value: PlanTier;
  label: string;
  hint: string;
}> = [
  {
    value: 'ultra_20x',
    label: 'Google AI Ultra 20x',
    hint: '5h ≈ $600 · 7d ≈ $2400',
  },
  {
    value: 'ultra_5x',
    label: 'Google AI Ultra 5x',
    hint: '5h ≈ $150 · 7d ≈ $600',
  },
  {
    value: 'pro_1x',
    label: 'Google AI Pro',
    hint: '5h ≈ $30 · 7d ≈ $120',
  },
];

export const PLAN_TIER_LABELS: Record<PlanTier, string> = {
  ultra_20x: 'Ultra 20x',
  ultra_5x: 'Ultra 5x',
  pro_1x: 'Pro',
};

export function formatRateUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '$0.00';
  const fixed = n.toFixed(6);
  const [intPart, fracPart = ''] = fixed.split('.');
  const trimmedFrac = fracPart.replace(/0+$/, '');
  const paddedFrac = trimmedFrac.length >= 2 ? trimmedFrac : trimmedFrac.padEnd(2, '0');
  return `$${intPart}.${paddedFrac}`;
}

export function buildEqualMemberShares(
  activeUserIds: readonly string[],
  inactiveUserIds: readonly string[] = [],
): Record<string, string> {
  const n = activeUserIds.length;
  const next: Record<string, string> = {};
  if (n > 0) {
    const base = Math.floor(1000 / n) / 10;
    let rem = 100;
    activeUserIds.forEach((uid, idx) => {
      if (idx === n - 1) {
        next[uid] = Math.max(0, Math.round(rem * 10) / 10).toFixed(1);
      } else {
        next[uid] = base.toFixed(1);
        rem -= base;
      }
    });
  }
  for (const uid of inactiveUserIds) {
    next[uid] = '0';
  }
  return next;
}

export function normalizeMemberSharesTo100(
  activeUserIds: readonly string[],
  draftPcts: Readonly<Record<string, string | number>>,
  inactiveUserIds: readonly string[] = [],
): Record<string, string> {
  if (activeUserIds.length === 0) return buildEqualMemberShares([], inactiveUserIds);
  let total = 0;
  const vals = activeUserIds.map((uid) => {
    const v = Math.max(0, Number(draftPcts[uid] ?? 0));
    const clean = Number.isFinite(v) ? v : 0;
    total += clean;
    return { uid, val: clean };
  });
  if (total <= 0) {
    return buildEqualMemberShares(activeUserIds, inactiveUserIds);
  }
  const next: Record<string, string> = {};
  let rem = 100;
  vals.forEach((item, idx) => {
    if (idx === vals.length - 1) {
      next[item.uid] = Math.max(0, Math.round(rem * 10) / 10).toFixed(1);
    } else {
      const pct = Math.round((item.val / total) * 100 * 10) / 10;
      next[item.uid] = pct.toFixed(1);
      rem -= pct;
    }
  });
  for (const uid of inactiveUserIds) {
    next[uid] = '0';
  }
  return next;
}

export function buildEnrollCommand(enrollCode: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-hub';
  return `agy-fairshare enroll --hub "${origin}" --code "${enrollCode}"`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(copied);
    } catch {
      return false;
    }
  }
}
