import { parseUtcMs, toUtcIso, WINDOW_DURATION_SECONDS } from './defaults.js';
import type {
  AlertStatus,
  MemberStatus,
  PoolId,
  PoolSnapshot,
  QuotaWindowRecord,
  RemainingReason,
  WindowType,
} from './types.js';

export interface MemberFairnessMeta {
  status: MemberStatus;
  weight: number;
}

export interface DualWindowInput {
  memberMeta: Record<string, MemberFairnessMeta>;
  spent7d: Record<string, number>;
  spent5h: Record<string, number>;
  cap7d: number;
  cap5h: number;
  officialRem7dPct?: number | null;
  officialRem5hPct?: number | null;
  spentAfter7dObs?: number;
  spentAfter5hObs?: number;
  tail7d?: boolean;
  tail5h?: boolean;
  warnPct?: number;
  nearPct?: number;
}

export interface DualWindowResult {
  b7: number;
  b5: number;
  b5Eff: number;
  wHat7d: Record<string, number>;
  wHat5h: Record<string, number>;
  wRem: Record<string, number>;
  aRem: Record<string, number>;
  sharedBorrow7d: number;
  sharedBorrow5h: number;
  unexp7: number | null;
  unexp5: number | null;
  progress7d: Record<string, number | null>;
  progress5h: Record<string, number | null>;
  status7d: Record<string, AlertStatus>;
  status5h: Record<string, AlertStatus>;
  reason7d: Record<string, RemainingReason>;
  reason5h: Record<string, RemainingReason>;
}

/**
 * Exact closed-form ADR-0007 v2 Weighted Water-Filling over <= 6 members.
 * Matches scripts/validate-contracts.py::water_fill_remaining to <1e-12.
 */
export function waterFillRemaining(
  weights: Record<string, number>,
  spent: Record<string, number>,
  maxAdd: Record<string, number>,
  poolRem: number,
): Record<string, number> {
  const memberIds = Object.keys(weights);
  const alloc: Record<string, number> = {};
  for (const m of memberIds) {
    alloc[m] = 0.0;
  }

  const eligibleInitial = memberIds.filter(
    (m) =>
      Number.isFinite(weights[m]) &&
      (weights[m] ?? 0) > 0 &&
      Number.isFinite(maxAdd[m]) &&
      (maxAdd[m] ?? 0) > 0,
  );
  if (eligibleInitial.length === 0 || !Number.isFinite(poolRem) || poolRem <= 1e-12) {
    return alloc;
  }

  let wSum = 0;
  for (const m of eligibleInitial) {
    wSum += weights[m];
  }
  if (!Number.isFinite(wSum) || wSum <= 0) {
    return alloc;
  }

  // Filter out weights that underflow normalized wHat to 0 or non-finite
  const eligible = eligibleInitial.filter((m) => {
    const ratio = weights[m] / wSum;
    return Number.isFinite(ratio) && ratio > 0;
  });
  if (eligible.length === 0) {
    return alloc;
  }

  wSum = 0;
  let maxAddSum = 0;
  for (const m of eligible) {
    wSum += weights[m];
    maxAddSum += maxAdd[m];
  }
  const wHat: Record<string, number> = {};
  for (const m of eligible) {
    wHat[m] = weights[m] / wSum;
  }

  const target = Math.min(poolRem, maxAddSum);
  if (!Number.isFinite(target) || target <= 1e-12) {
    return alloc;
  }

  const evalSum = (lam: number): number => {
    let total = 0;
    for (const m of eligible) {
      const prod = lam * wHat[m];
      const val = Number.isFinite(prod) ? prod - (spent[m] ?? 0) : maxAdd[m];
      total += Math.min(maxAdd[m], Math.max(0.0, val));
    }
    return total;
  };

  const ptSet = new Set<number>([0.0]);
  for (const m of eligible) {
    const s = Number.isFinite(spent[m]) ? (spent[m] ?? 0) : 0;
    const p1 = s / wHat[m];
    const p2 = (s + maxAdd[m]) / wHat[m];
    if (Number.isFinite(p1)) ptSet.add(p1);
    if (Number.isFinite(p2)) ptSet.add(p2);
  }
  const pts = Array.from(ptSet).sort((a, b) => a - b);

  let lam = pts[pts.length - 1];
  for (let k = 0; k < pts.length - 1; k++) {
    const lo = pts[k];
    const hi = pts[k + 1];
    if (hi - lo <= 1e-15) continue;
    const sLo = evalSum(lo);
    const sHi = evalSum(hi);
    if (sHi >= target - 1e-12) {
      lam = sHi <= sLo + 1e-15 ? lo : lo + ((target - sLo) / (sHi - sLo)) * (hi - lo);
      break;
    }
  }

  if (!Number.isFinite(lam)) {
    // Fallback proportional distribution bounded by maxAdd when tiny weights overflow breakpoints
    let rem = target;
    for (const m of eligible) {
      const share = Math.min(maxAdd[m], rem);
      alloc[m] = share;
      rem = Math.max(0, rem - share);
    }
    return alloc;
  }

  for (const m of eligible) {
    const prod = lam * wHat[m];
    const raw = Number.isFinite(prod) ? prod - (spent[m] ?? 0) : maxAdd[m];
    alloc[m] = Number.isFinite(raw) ? Math.min(maxAdd[m], Math.max(0.0, raw)) : 0.0;
  }
  return alloc;
}

/**
 * Conserving fixed-decimal rounding (largest-remainder distribution) so
 * sum(rounded) NEVER exceeds capTotal and every member respects perMemberMax.
 */
export function conserveRoundAllocations(
  values: Record<string, number>,
  capTotal: number,
  decimals = 4,
  perMemberMax?: Record<string, number>,
): Record<string, number> {
  const scale = 10 ** decimals;
  const ids = Object.keys(values).sort();
  const out: Record<string, number> = {};
  if (ids.length === 0) return out;

  const safeCap = Number.isFinite(capTotal) && capTotal > 0 ? capTotal : 0;
  const capUnits = Math.floor(safeCap * scale + 1e-9);

  let rawSum = 0;
  const floorUnits: Record<string, number> = {};
  const maxUnitsMap: Record<string, number> = {};
  const fracMap: Record<string, number> = {};
  let floorSum = 0;

  for (const id of ids) {
    const raw = Number.isFinite(values[id]) && values[id] > 0 ? values[id] : 0;
    const cappedRaw =
      perMemberMax && Number.isFinite(perMemberMax[id])
        ? Math.min(raw, Math.max(0, perMemberMax[id]))
        : raw;
    rawSum += cappedRaw;
    const scaled = cappedRaw * scale;
    const maxU =
      perMemberMax && Number.isFinite(perMemberMax[id])
        ? Math.floor(Math.max(0, perMemberMax[id]) * scale + 1e-9)
        : Number.MAX_SAFE_INTEGER;
    const f = Math.min(maxU, Math.floor(scaled + 1e-9));
    floorUnits[id] = f;
    maxUnitsMap[id] = maxU;
    fracMap[id] = Math.max(0, scaled - f);
    floorSum += f;
  }

  // Clamp if floorSum exceeded capUnits due to +1e-9 nudge
  const targetUnits = Math.min(capUnits, Math.floor(rawSum * scale + 1e-9));
  let delta = targetUnits - floorSum;

  if (delta > 0) {
    const candidates = ids
      .filter((id) => floorUnits[id] < maxUnitsMap[id] && fracMap[id] > 1e-12)
      .sort((a, b) => (fracMap[b] !== fracMap[a] ? fracMap[b] - fracMap[a] : a.localeCompare(b)));
    for (const id of candidates) {
      if (delta <= 0) break;
      floorUnits[id] += 1;
      delta -= 1;
    }
  } else if (delta < 0) {
    const candidates = ids
      .filter((id) => floorUnits[id] > 0)
      .sort((a, b) => (fracMap[a] !== fracMap[b] ? fracMap[a] - fracMap[b] : b.localeCompare(a)));
    for (const id of candidates) {
      if (delta >= 0) break;
      floorUnits[id] -= 1;
      delta += 1;
    }
  }

  for (const id of ids) {
    out[id] = floorUnits[id] / scale;
  }
  return out;
}

/**
 * ADR-0007 §3.1: physical remaining B_w = min(B_log, B_off) so stale snapshots never over-report.
 */
export function computePhysicalRemaining(
  capUsd: number,
  totalSpentAll: number,
  officialRemPct: number | null | undefined,
  spentAfterObs = 0.0,
): { physicalRemaining: number; unexplainedPct: number | null } {
  if (!Number.isFinite(capUsd) || capUsd <= 0) {
    return { physicalRemaining: 0.0, unexplainedPct: null };
  }
  const bLog = Math.max(0.0, capUsd - totalSpentAll);
  if (officialRemPct === null || officialRemPct === undefined) {
    return { physicalRemaining: bLog, unexplainedPct: null };
  }
  const bOff = Math.max(0.0, (officialRemPct / 100.0) * capUsd - Math.max(0.0, spentAfterObs));
  const loggedPct = Math.min(100.0, (totalSpentAll / capUsd) * 100.0);
  const unexplainedPct = Math.max(0.0, 100.0 - officialRemPct - loggedPct);
  return { physicalRemaining: Math.min(bLog, bOff), unexplainedPct };
}

/**
 * ADR-0007 §4: strictly orthogonal to pool_squeezed; exact half-open intervals.
 */
export function evalPersonalAlertStatus(
  memberActiveWeight: boolean,
  spent: number,
  fairCap: number,
  tailOpen: boolean,
  warnPct = 80.0,
  nearPct = 95.0,
): { progressPct: number | null; status: AlertStatus } {
  if (!memberActiveWeight || !Number.isFinite(fairCap) || fairCap <= 0) {
    return { progressPct: null, status: 'N_A' };
  }
  const rawProgress = (spent / fairCap) * 100.0;
  const progress = Number.isFinite(rawProgress) ? rawProgress : spent > 0 ? 1e9 : 0.0;
  if (tailOpen) {
    return { progressPct: progress, status: 'OK' };
  }
  if (progress >= 100.0) {
    return { progressPct: progress, status: 'OVER_100' };
  }
  if (progress >= nearPct) {
    return { progressPct: progress, status: 'WARN_95' };
  }
  if (progress >= warnPct) {
    return { progressPct: progress, status: 'WARN_80' };
  }
  return { progressPct: progress, status: 'OK' };
}

/**
 * Exact TypeScript port of ADR-0007 v2 dual-window fairness with member status & physical caps.
 */
export function dualWindowAllocate(input: DualWindowInput): DualWindowResult {
  const {
    memberMeta,
    spent7d,
    spent5h,
    cap7d,
    cap5h,
    officialRem7dPct = null,
    officialRem5hPct = null,
    spentAfter7dObs = 0.0,
    spentAfter5hObs = 0.0,
    tail7d = false,
    tail5h = false,
    warnPct = 80.0,
    nearPct = 95.0,
  } = input;

  const memberIds = Object.keys(memberMeta);
  let totalSpent7d = 0;
  for (const v of Object.values(spent7d)) totalSpent7d += v;
  let totalSpent5h = 0;
  for (const v of Object.values(spent5h)) totalSpent5h += v;

  const { physicalRemaining: b7, unexplainedPct: unexp7 } = computePhysicalRemaining(
    cap7d,
    totalSpent7d,
    officialRem7dPct,
    spentAfter7dObs,
  );
  const { physicalRemaining: b5, unexplainedPct: unexp5 } = computePhysicalRemaining(
    cap5h,
    totalSpent5h,
    officialRem5hPct,
    spentAfter5hObs,
  );

  const activeWeights: Record<string, number> = {};
  let wSum = 0;
  for (const m of memberIds) {
    const meta = memberMeta[m];
    const w = meta.status === 'active' && meta.weight > 0 ? meta.weight : 0.0;
    activeWeights[m] = w;
    wSum += w;
  }

  const wHat7d: Record<string, number> = {};
  for (const m of memberIds) {
    wHat7d[m] = wSum > 0 ? activeWeights[m] / wSum : 0.0;
  }

  // Step 1: 7d remaining W_i (strictly conserved sum(W_i) <= B_7d even during tail borrow!)
  const m7: Record<string, number> = {};
  let sharedBorrow7d = 0.0;
  if (tail7d) {
    for (const m of memberIds) {
      m7[m] = wHat7d[m] > 0 ? b7 : 0.0;
    }
    sharedBorrow7d = b7;
  } else {
    for (const m of memberIds) {
      m7[m] = Math.max(0.0, wHat7d[m] * cap7d - (spent7d[m] ?? 0));
    }
  }
  const wRem = waterFillRemaining(wHat7d, spent7d, m7, b7);

  // Step 2: 5h remaining A_i strictly bounded by W_i & B_5h_eff
  const b5Eff = Math.max(0.0, Math.min(b5, b7));
  const e5Weights: Record<string, number> = {};
  let e5Sum = 0;
  for (const m of memberIds) {
    const w = wRem[m] > 1e-12 ? wHat7d[m] : 0.0;
    e5Weights[m] = w;
    e5Sum += w;
  }
  const wHat5h: Record<string, number> = {};
  for (const m of memberIds) {
    wHat5h[m] = e5Sum > 0 ? e5Weights[m] / e5Sum : 0.0;
  }

  const m5: Record<string, number> = {};
  let sharedBorrow5h = 0.0;
  if (tail5h) {
    let sumEligibleW = 0;
    for (const m of memberIds) {
      m5[m] = Math.min(b5Eff, wRem[m]);
      if (wHat7d[m] > 0) sumEligibleW += wRem[m];
    }
    sharedBorrow5h = Math.min(b5Eff, sumEligibleW);
  } else {
    for (const m of memberIds) {
      m5[m] = Math.min(Math.max(0.0, wHat5h[m] * cap5h - (spent5h[m] ?? 0)), wRem[m]);
    }
  }
  const aRem = waterFillRemaining(wHat5h, spent5h, m5, b5Eff);

  // Step 3: Orthogonal status & remaining_reason
  const progress7d: Record<string, number | null> = {};
  const progress5h: Record<string, number | null> = {};
  const status7d: Record<string, AlertStatus> = {};
  const status5h: Record<string, AlertStatus> = {};
  const reason7d: Record<string, RemainingReason> = {};
  const reason5h: Record<string, RemainingReason> = {};

  for (const m of memberIds) {
    const isElig = wHat7d[m] > 0;
    const s7 = spent7d[m] ?? 0;
    const s5 = spent5h[m] ?? 0;

    const r7 = evalPersonalAlertStatus(isElig, s7, wHat7d[m] * cap7d, tail7d, warnPct, nearPct);
    const r5 = evalPersonalAlertStatus(isElig, s5, wHat7d[m] * cap5h, tail5h, warnPct, nearPct);
    progress7d[m] = r7.progressPct;
    progress5h[m] = r5.progressPct;
    status7d[m] = r7.status;
    status5h[m] = r5.status;

    if (!isElig) {
      reason7d[m] = 'paused_or_zero_weight';
      reason5h[m] = 'paused_or_zero_weight';
    } else {
      const p7 = r7.progressPct ?? 0;
      const p5 = r5.progressPct ?? 0;
      const fair7d = wHat7d[m] * cap7d;
      const fair5h = wHat7d[m] * cap5h;
      const nominal7dRem = Math.max(0.0, fair7d - s7);
      const nominal5hRem = Math.max(0.0, fair5h - s5);
      const is7dPartiallySqueezed =
        nominal7dRem > 1e-9 && nominal7dRem - wRem[m] > Math.max(0.01, fair7d * 0.02);
      const is5hPartiallySqueezed =
        nominal5hRem > 1e-9 && nominal5hRem - aRem[m] > Math.max(0.01, fair5h * 0.02);

      if (tail7d) {
        reason7d[m] = 'tail_borrow';
      } else if (wRem[m] <= 1e-9) {
        reason7d[m] = p7 >= 100.0 ? 'personal_7d_exhausted' : 'pool_squeezed';
      } else if (is7dPartiallySqueezed) {
        reason7d[m] = 'pool_squeezed';
      } else {
        reason7d[m] = 'normal';
      }

      if (tail5h && wRem[m] > 1e-9) {
        reason5h[m] = 'tail_borrow';
      } else if (wRem[m] <= 1e-9) {
        reason5h[m] = p7 >= 100.0 ? 'personal_7d_exhausted' : 'pool_squeezed';
      } else if (aRem[m] <= 1e-9) {
        reason5h[m] = p5 < 100.0 ? 'pool_squeezed' : 'normal';
      } else if (is5hPartiallySqueezed) {
        reason5h[m] = 'pool_squeezed';
      } else {
        reason5h[m] = 'normal';
      }
    }
  }

  return {
    b7,
    b5,
    b5Eff,
    wHat7d,
    wHat5h,
    wRem,
    aRem,
    sharedBorrow7d,
    sharedBorrow5h,
    unexp7,
    unexp5,
    progress7d,
    progress5h,
    status7d,
    status5h,
    reason7d,
    reason5h,
  };
}

export interface WindowEffectiveTiming {
  activeWindow: boolean;
  expiredAwaitingRefresh: boolean;
  effectiveStartIso: string;
  effectiveStartMs: number;
  hasValidOfficialSnapshot: boolean;
  officialRemainingPct: number | null;
  observedAtIso: string | null;
  resetAtIso: string | null;
  tailBorrowOpen: boolean;
  nextBoundaryMs: number | null;
}

export const POST_EXPIRY_REFRESH_WINDOW_MS = 15 * 60_000;

/**
 * ADR-0007 §1: Window boundary, expiration handling (never carry over previous window 0%),
 * and tail-borrow open/boundary computation.
 */
export function computeWindowEffectiveTiming(
  win: QuotaWindowRecord,
  windowType: WindowType,
  nowMs: number,
  tailSeconds: number,
): WindowEffectiveTiming {
  const durationMs = WINDOW_DURATION_SECONDS[windowType] * 1000;
  const resetMs = win.reset_at ? parseUtcMs(win.reset_at) : null;
  const acctMs = win.accounting_started_at ? parseUtcMs(win.accounting_started_at) : null;
  const obsMs = win.observed_at ? parseUtcMs(win.observed_at) : null;

  if (resetMs !== null && resetMs > nowMs) {
    const defaultStartMs = resetMs - durationMs;
    const effectiveStartMs = acctMs !== null ? Math.max(defaultStartMs, acctMs) : defaultStartMs;
    const hasValidOfficialSnapshot =
      win.remaining_pct !== null && obsMs !== null && obsMs >= effectiveStartMs;

    const remainingToResetMs = resetMs - nowMs;
    const tailMs = Math.max(0, tailSeconds) * 1000;
    const tailBorrowOpen = tailMs > 0 && remainingToResetMs > 0 && remainingToResetMs <= tailMs;

    const tailStartMs = tailMs > 0 ? resetMs - tailMs : resetMs;
    const nextBoundaryMs = tailStartMs > nowMs ? tailStartMs : resetMs;

    return {
      activeWindow: true,
      expiredAwaitingRefresh: false,
      effectiveStartIso: toUtcIso(effectiveStartMs),
      effectiveStartMs,
      hasValidOfficialSnapshot,
      officialRemainingPct: hasValidOfficialSnapshot ? win.remaining_pct : null,
      observedAtIso: hasValidOfficialSnapshot ? win.observed_at : null,
      resetAtIso: win.reset_at,
      tailBorrowOpen,
      nextBoundaryMs,
    };
  }

  // Expired or null reset_at: NEVER carry over previous window's official snapshot (including 0%)
  let effectiveStartMs: number;
  if (resetMs !== null) {
    effectiveStartMs = acctMs !== null ? Math.max(resetMs, acctMs) : resetMs;
  } else {
    effectiveStartMs = acctMs !== null ? acctMs : nowMs - durationMs;
  }

  const postExpiryDeadlineMs = resetMs !== null ? resetMs + POST_EXPIRY_REFRESH_WINDOW_MS : null;
  const expiredAwaitingRefresh = postExpiryDeadlineMs !== null && nowMs < postExpiryDeadlineMs;

  return {
    activeWindow: false,
    expiredAwaitingRefresh,
    effectiveStartIso: toUtcIso(effectiveStartMs),
    effectiveStartMs,
    hasValidOfficialSnapshot: false,
    officialRemainingPct: null,
    observedAtIso: null,
    resetAtIso: null,
    tailBorrowOpen: false,
    nextBoundaryMs: expiredAwaitingRefresh ? postExpiryDeadlineMs : null,
  };
}

const STATUS_SEVERITY: Record<AlertStatus, number> = {
  N_A: -1,
  OK: 0,
  WARN_80: 1,
  WARN_95: 2,
  OVER_100: 3,
  OVER_REPEAT: 4,
};

export function statusSeverity(s: AlertStatus): number {
  return STATUS_SEVERITY[s];
}

export function mostSevereStatus(statuses: AlertStatus[]): AlertStatus {
  let best: AlertStatus = 'N_A';
  for (const s of statuses) {
    if (STATUS_SEVERITY[s] > STATUS_SEVERITY[best]) {
      best = s;
    }
  }
  return best;
}

export function formatCountdown(resetAt: string | null, nowMs: number): string {
  if (!resetAt) return '未启动';
  const diffSec = Math.max(0, Math.floor((parseUtcMs(resetAt) - nowMs) / 1000));
  if (diffSec === 0) return '即将重置';
  if (diffSec < 60) return '<1m 后重置';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d${hours}h 后重置`;
  if (hours > 0) return `${hours}h${mins}m 后重置`;
  return `${mins}m 后重置`;
}

export function formatAdvisoryMarkdown(
  overallStatus: AlertStatus,
  pools: Record<PoolId, PoolSnapshot>,
  nowMs: number,
): string {
  if (overallStatus === 'N_A') {
    return '[已暂停] 当前成员处于暂停或零权重状态，不参与本周期配额分配。';
  }

  const candidates: Array<{ label: string; win: PoolSnapshot['w5h'] }> = [
    { label: 'Gemini 5h', win: pools.gemini.w5h },
    { label: 'Gemini 7d', win: pools.gemini.w7d },
    { label: '3P 5h', win: pools['3p'].w5h },
    { label: '3P 7d', win: pools['3p'].w7d },
  ];

  candidates.sort((a, b) => {
    const sevDiff = statusSeverity(b.win.status) - statusSeverity(a.win.status);
    if (sevDiff !== 0) return sevDiff;
    return (b.win.user_share_progress_pct ?? 0) - (a.win.user_share_progress_pct ?? 0);
  });

  const top = candidates[0];
  const label =
    overallStatus === 'OVER_100' || overallStatus === 'OVER_REPEAT'
      ? '[已超额]'
      : overallStatus === 'WARN_95'
        ? '[临界预警]'
        : overallStatus === 'WARN_80'
          ? '[接近上限]'
          : '[配额充裕]';

  const pctStr =
    top.win.user_share_progress_pct !== null
      ? `${top.win.user_share_progress_pct.toFixed(1)}%`
      : '0.0%';
  const remStr = `$${top.win.user_remaining_quota_usd.toFixed(2)}`;
  const resetStr = formatCountdown(top.win.reset_at, nowMs);
  const offStr =
    top.win.official_remaining_pct !== null
      ? ` · 官方全池剩 ${top.win.official_remaining_pct.toFixed(1)}%`
      : '';
  const tailNote = top.win.tail_borrow_open ? '（周池末期余量共享已开放）' : '';

  return `${label} ${top.label} 已达个人份额 ${pctStr}（约剩 ${remStr} 计额，${resetStr}）${tailNote}${offStr}`;
}
