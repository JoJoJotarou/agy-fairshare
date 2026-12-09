import type { PlanTier } from '@agy-fairshare/shared/types';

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
  formatCountdown,
  formatRelativeTime,
  formatTokens,
  formatUsd,
  normalizePlanTier,
  resolvePoolLowThresholds,
} from '@agy-fairshare/shared/constants';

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
