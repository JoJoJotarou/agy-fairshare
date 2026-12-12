import {
  CYCLE_HISTORY_7D_KEY,
  parsePool7dCycleLedger,
  reconcilePool7dCycleLedger,
  type Pool7dCycleLedger,
} from './cycleHistory.js';
import {
  buildCycleHistoryCasInsertSql,
  buildCycleHistoryCasUpdateSql,
  DEVICE_ACTIVE_GUARD_SQL,
  DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL,
  SQL_Q7_ACTIVE_DEVICES_HEALTH,
  SQL_Q8_QUOTA_WINDOW_SINGLE,
  SQL_Q9_CONFIG_KV_GET,
} from './db/queries.js';
import { parseUtcMs, toUtcIso, WINDOW_DURATION_SECONDS } from './defaults.js';
import { queryCalibrationDelta } from './storage/usageStore.js';
import type {
  CalibrationAnchorPoint,
  CalibrationConfig,
  CalibrationState,
  CapSource,
  PoolId,
  QuotaAnchorItem,
  QuotaWindowRecord,
  WindowType,
} from './types.js';

export const ROLLOVER_SHIFT_MS = 60_000;
export const RECENT_DEVICE_WINDOW_MS = 24 * 3600 * 1000;

export function calibrationKvKey(poolId: PoolId, windowType: WindowType): string {
  return `cal:${poolId}:${windowType}`;
}

export function emptyCalibrationState(): CalibrationState {
  return {
    version: 0,
    start_anchor: null,
    pending_end: null,
    samples: [],
    redrift_samples: [],
    redrift_direction: null,
  };
}

export function parseCalibrationState(rawJson: string | null | undefined): CalibrationState {
  if (!rawJson) return emptyCalibrationState();
  try {
    return { ...emptyCalibrationState(), ...JSON.parse(rawJson) };
  } catch {
    return emptyCalibrationState();
  }
}

export function computeMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Unified 60s threshold shared with isSameCyclePair (eliminates the (60s, 120s] dead zone).
 * Rollover occurs when reset_at becomes null, becomes non-null, or shifts by strictly > 60s.
 */
export function detectWindowRollover(
  existingResetAt: string | null,
  incomingResetAt: string | null,
): boolean {
  if (existingResetAt === null && incomingResetAt === null) return false;
  if (existingResetAt === null || incomingResetAt === null) return true;
  return Math.abs(parseUtcMs(existingResetAt) - parseUtcMs(incomingResetAt)) > ROLLOVER_SHIFT_MS;
}

/**
 * Guard against spurious idle/unstarted anchors (`reset_at: null`, e.g. from another member's
 * device or CLI probe reporting an empty/epoch-0 3P bucket) overwriting an unexpired active
 * window (`existingResetAt > obsMs + ROLLOVER_SHIFT_MS`).
 * An active window cannot legitimately reset to idle before its scheduled `reset_at` (within
 * 60s clock-skew tolerance); accepting such an anchor blanks out pool telemetry and advances
 * `accounting_started_at` to `obsMs`, truncating prior usage in the active cycle.
 */
export function isSpuriousIdleReset(
  existingResetAt: string | null,
  incomingResetAt: string | null,
  obsMs: number,
): boolean {
  if (existingResetAt === null || incomingResetAt !== null) return false;
  const existingResetMs = parseUtcMs(existingResetAt);
  return Number.isFinite(existingResetMs) && existingResetMs > obsMs + ROLLOVER_SHIFT_MS;
}

export interface SampleApplicationResult {
  nextState: CalibrationState;
  newCapUsd: number | null;
  newCapSource: CapSource | null;
  locked: boolean;
  redrifted: boolean;
}

/**
 * Pure 3-sample auto-median lock & >25% same-direction 3-sample redrift engine.
 * NEVER alters cap when cap_source === 'admin_override' (and clears any residual samples).
 */
export function applyCalibrationSample(
  currentCapUsd: number,
  currentCapSource: CapSource,
  state: CalibrationState,
  cHat: number,
  config: CalibrationConfig,
): SampleApplicationResult {
  const nextState: CalibrationState = {
    ...state,
    samples: [...state.samples],
    redrift_samples: [...state.redrift_samples],
  };

  if (!Number.isFinite(cHat) || cHat <= 0) {
    return { nextState, newCapUsd: null, newCapSource: null, locked: false, redrifted: false };
  }

  // Admin override is strictly immune to auto-calibration; clear stale samples if any
  if (currentCapSource === 'admin_override') {
    nextState.samples = [];
    nextState.redrift_samples = [];
    nextState.redrift_direction = null;
    return { nextState, newCapUsd: null, newCapSource: null, locked: false, redrifted: false };
  }

  if (currentCapSource === 'preset') {
    nextState.samples.push(cHat);
    if (nextState.samples.length >= config.auto_median_samples) {
      const recent = nextState.samples.slice(-config.auto_median_samples);
      const lockedCap = computeMedian(recent);
      nextState.samples = [];
      nextState.redrift_samples = [];
      nextState.redrift_direction = null;
      return {
        nextState,
        newCapUsd: lockedCap,
        newCapSource: 'auto_median',
        locked: true,
        redrifted: false,
      };
    }
    return { nextState, newCapUsd: null, newCapSource: null, locked: false, redrifted: false };
  }

  // currentCapSource === 'auto_median': check strict > redrift_threshold_pct (25%)
  const ratio = config.redrift_threshold_pct / 100.0;
  const upperBound = currentCapUsd * (1.0 + ratio);
  const lowerBound = currentCapUsd * (1.0 - ratio);

  let dir: 'up' | 'down' | null = null;
  if (cHat > upperBound) {
    dir = 'up';
  } else if (cHat < lowerBound) {
    dir = 'down';
  }

  if (dir === null) {
    nextState.redrift_direction = null;
    nextState.redrift_samples = [];
    return { nextState, newCapUsd: null, newCapSource: null, locked: false, redrifted: false };
  }

  if (nextState.redrift_direction === dir) {
    nextState.redrift_samples.push(cHat);
  } else {
    nextState.redrift_direction = dir;
    nextState.redrift_samples = [cHat];
  }

  if (nextState.redrift_samples.length >= config.auto_median_samples) {
    const recent = nextState.redrift_samples.slice(-config.auto_median_samples);
    const relockedCap = computeMedian(recent);
    nextState.redrift_samples = [];
    nextState.redrift_direction = null;
    return {
      nextState,
      newCapUsd: relockedCap,
      newCapSource: 'auto_median',
      locked: false,
      redrifted: true,
    };
  }

  return { nextState, newCapUsd: null, newCapSource: null, locked: false, redrifted: false };
}

interface Q4Row {
  quiet1_events: number;
  quiet2_events: number;
  delta_quota_usd: number;
  unpriced_count: number;
}

interface Q4AndLogsSnapshot {
  q4: Q4Row;
  logsComplete: boolean;
}

/**
 * Check active members + Q7 active devices FIRST; only query segmented usage if all recent
 * active devices have flushed logs >= t2 + quiet_margin.
 * Active members with 0 enrolled devices or devices offline > 24h never stall group calibration.
 */
async function runQ4AndLogsSnapshot(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  t1Ms: number,
  t2Ms: number,
  quietMarginMs: number,
  nowMs: number,
): Promise<Q4AndLogsSnapshot> {
  const q2End = toUtcIso(t2Ms + quietMarginMs);

  const [activeMembersRes, devicesRes] = await db.batch([
    db
      .prepare(`SELECT user_id FROM members WHERE group_id = ? AND status = 'active'`)
      .bind(groupId),
    db.prepare(SQL_Q7_ACTIVE_DEVICES_HEALTH).bind(groupId),
  ]);

  const activeMemberIds = ((activeMembersRes?.results ?? []) as Array<{ user_id: string }>).map(
    (r) => r.user_id,
  );
  const devices = (devicesRes?.results ?? []) as Array<{
    user_id: string;
    last_seen_at: string;
    logs_flushed_until: string;
  }>;

  const recentCutoffIso = toUtcIso(nowMs - RECENT_DEVICE_WINDOW_MS);
  const activeMemberSet = new Set(activeMemberIds);
  const recentActiveDevices = devices.filter(
    (dev) => activeMemberSet.has(dev.user_id) && dev.last_seen_at >= recentCutoffIso,
  );

  const logsComplete =
    recentActiveDevices.length > 0 &&
    recentActiveDevices.every((dev) => dev.logs_flushed_until >= q2End);

  if (!logsComplete) {
    return {
      q4: { quiet1_events: 0, quiet2_events: 0, delta_quota_usd: 0, unpriced_count: 0 },
      logsComplete: false,
    };
  }

  const q4 = await queryCalibrationDelta(db, groupId, poolId, t1Ms, t2Ms, quietMarginMs);
  return { q4, logsComplete: true };
}

function isSameCyclePair(a1: CalibrationAnchorPoint, a2: CalibrationAnchorPoint): boolean {
  if (!a1.reset_at || !a2.reset_at) return false;
  return Math.abs(parseUtcMs(a1.reset_at) - parseUtcMs(a2.reset_at)) <= ROLLOVER_SHIFT_MS;
}

function isValidDrop(dropPct: number, minDropPct: number): boolean {
  return dropPct >= minDropPct && dropPct <= 80.0;
}

/**
 * Normalize anchor observed_at so a fast-clock device (positive clock_skew_ms or observed_at > serverNow)
 * can never push quota_windows.observed_at into the future and freeze accurate-clock devices out.
 */
export function normalizeAnchorObservedAt(
  observedAtIso: string,
  nowMs: number,
  clockSkewMs = 0,
): { obsMs: number; obsIso: string } {
  const rawMs = parseUtcMs(observedAtIso);
  const positiveSkew =
    Number.isFinite(clockSkewMs) && clockSkewMs > 0 ? Math.round(clockSkewMs) : 0;
  const normalizedMs = Math.min(rawMs - positiveSkew, nowMs);
  return { obsMs: normalizedMs, obsIso: toUtcIso(normalizedMs) };
}

export interface AnchorProcessResult {
  updated: boolean;
  ignoredOutOfOrder: boolean;
  rolledOver: boolean;
  accountingStartedChanged: boolean;
  resetAtChanged?: boolean;
  cycleHistoryChanged?: boolean;
  sampleRecorded: boolean;
  capUpdated: boolean;
  authFailed?: boolean;
}

export interface DeviceAuthGuard {
  deviceId: string;
  tokenHash: string;
  clockSkewMs?: number;
  logsFlushedUntil?: string;
}

export async function processAnchorForWindow(
  db: D1Database,
  groupId: string,
  item: QuotaAnchorItem,
  calConfig: CalibrationConfig,
  nowMs: number,
  deviceAuth?: DeviceAuthGuard,
): Promise<AnchorProcessResult> {
  const nowIso = toUtcIso(nowMs);
  const kvKey = calibrationKvKey(item.pool_id, item.window_type);
  const quietMarginMs = calConfig.quiet_margin_seconds * 1000;
  const minSpanMs = 2 * quietMarginMs; // 240s when quiet_margin_seconds=120
  const { obsMs, obsIso } = normalizeAnchorObservedAt(
    item.observed_at,
    nowMs,
    deviceAuth?.clockSkewMs ?? 0,
  );

  for (let attempt = 0; attempt < 3; attempt++) {
    // Q8 + Q9 (+ 7d cycle_history_7d) in one consistent read snapshot
    const readStmts: D1PreparedStatement[] = [
      db.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, item.pool_id, item.window_type),
      db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, kvKey),
    ];
    if (item.window_type === '7d') {
      readStmts.push(db.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, CYCLE_HISTORY_7D_KEY));
    }
    const readResults = await db.batch(readStmts);
    const winBatchRes = readResults[0];
    const kvBatchRes = readResults[1];
    const ledgerKvBatchRes = item.window_type === '7d' ? readResults[2] : undefined;

    const winRow = (winBatchRes?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const kvRow =
      (kvBatchRes?.results?.[0] as { value_json: string; updated_at: string } | undefined) ?? null;
    const ledgerKvRow =
      (ledgerKvBatchRes?.results?.[0] as { value_json: string; updated_at: string } | undefined) ??
      null;

    if (!winRow) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
        accountingStartedChanged: false,
        sampleRecorded: false,
        capUpdated: false,
      };
    }

    // Strictly monotonic observed_at guard (reject out-of-order and duplicate snapshots)
    if (winRow.observed_at !== null && obsIso <= winRow.observed_at) {
      return {
        updated: false,
        ignoredOutOfOrder: true,
        rolledOver: false,
        accountingStartedChanged: false,
        sampleRecorded: false,
        capUpdated: false,
      };
    }

    // Never allow a spurious idle anchor (reset_at: null) to wipe an unexpired active window
    // or advance accounting_started_at past in-cycle usage.
    if (isSpuriousIdleReset(winRow.reset_at, item.reset_at, obsMs)) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
        accountingStartedChanged: false,
        sampleRecorded: false,
        capUpdated: false,
      };
    }

    let calState: CalibrationState = parseCalibrationState(kvRow?.value_json);
    const hadKvRow = kvRow !== null;
    // Coerce numeric version strictly so a stringified version never causes "3"+1="31" CAS deadlock
    const parsedVersion = Number(calState.version ?? 0);
    const prevCalVersion = Number.isFinite(parsedVersion) ? Math.trunc(parsedVersion) : 0;

    // Clear residual samples if window is under admin_override
    if (winRow.cap_source === 'admin_override') {
      calState.samples = [];
      calState.redrift_samples = [];
      calState.redrift_direction = null;
    }

    const rolledOver = detectWindowRollover(winRow.reset_at, item.reset_at);
    const durationMs = WINDOW_DURATION_SECONDS[item.window_type] * 1000;
    const incomingDefaultStart = item.reset_at
      ? toUtcIso(parseUtcMs(item.reset_at) - durationMs)
      : null;

    let nextAccountingStartedAt = winRow.accounting_started_at;
    if (rolledOver) {
      if (incomingDefaultStart !== null) {
        let floorMs = parseUtcMs(incomingDefaultStart);
        if (winRow.reset_at && parseUtcMs(winRow.reset_at) <= obsMs) {
          floorMs = Math.max(floorMs, parseUtcMs(winRow.reset_at));
        }
        if (winRow.accounting_started_at && parseUtcMs(winRow.accounting_started_at) <= obsMs) {
          floorMs = Math.max(floorMs, parseUtcMs(winRow.accounting_started_at));
        }
        nextAccountingStartedAt = toUtcIso(floorMs);
      } else {
        // P1-9: Reset-to-idle (reset_at: null) MUST preserve prev_reset_at (or observed_at)
        // instead of clearing accounting_started_at to null and resurrecting old spend!
        let floorMs =
          winRow.reset_at && parseUtcMs(winRow.reset_at) <= obsMs
            ? parseUtcMs(winRow.reset_at)
            : obsMs;
        if (winRow.accounting_started_at) {
          floorMs = Math.max(floorMs, parseUtcMs(winRow.accounting_started_at));
        }
        nextAccountingStartedAt = toUtcIso(floorMs);
      }
    } else if (nextAccountingStartedAt === null && incomingDefaultStart !== null) {
      nextAccountingStartedAt = incomingDefaultStart;
    }

    const incomingPoint: CalibrationAnchorPoint = {
      observed_at: obsIso,
      remaining_pct: item.remaining_pct,
      reset_at: item.reset_at,
    };

    let sampleRecorded = false;
    let currentCapUsd = winRow.cap_usd;
    let currentCapSource: CapSource = winRow.cap_source;
    let newCapUsd: number | null = null;
    let newCapSource: CapSource | null = null;

    const tryConfirmCandidate = async (
      startPt: CalibrationAnchorPoint,
      endPt: CalibrationAnchorPoint,
    ): Promise<'confirmed' | 'rejected' | 'waiting_logs'> => {
      const t1Ms = parseUtcMs(startPt.observed_at);
      const t2Ms = parseUtcMs(endPt.observed_at);
      const dropPct = startPt.remaining_pct - endPt.remaining_pct;
      if (!isSameCyclePair(startPt, endPt) || !isValidDrop(dropPct, calConfig.min_drop_pct)) {
        return 'rejected';
      }
      const { q4, logsComplete } = await runQ4AndLogsSnapshot(
        db,
        groupId,
        item.pool_id,
        t1Ms,
        t2Ms,
        quietMarginMs,
        nowMs,
      );
      if (!logsComplete) {
        return 'waiting_logs';
      }
      // S-P0-4: Reject polluted/noisy/unpriced intervals safely without locking future samples
      if (
        q4.quiet1_events > 0 ||
        q4.quiet2_events > 0 ||
        q4.unpriced_count > 0 ||
        q4.delta_quota_usd <= 0
      ) {
        return 'rejected';
      }
      const cHat = q4.delta_quota_usd / (dropPct / 100.0);
      const applied = applyCalibrationSample(
        currentCapUsd,
        currentCapSource,
        calState,
        cHat,
        calConfig,
      );
      calState = applied.nextState;
      if (applied.newCapUsd !== null && applied.newCapSource !== null) {
        currentCapUsd = applied.newCapUsd;
        currentCapSource = applied.newCapSource;
        newCapUsd = applied.newCapUsd;
        newCapSource = applied.newCapSource;
      }
      sampleRecorded = true;
      return 'confirmed';
    };

    if (rolledOver) {
      calState.start_anchor = item.reset_at ? incomingPoint : null;
      calState.pending_end = null;
    } else {
      // 1. Check if an existing pending_end needs rebound cancellation or confirmation
      if (calState.pending_end && calState.start_anchor) {
        const t2Ms = parseUtcMs(calState.pending_end.observed_at);
        const withinQuietWindow = obsMs - t2Ms <= quietMarginMs;

        if (withinQuietWindow && item.remaining_pct > calState.pending_end.remaining_pct + 0.5) {
          // Pre-deduct rebound cancellation rule (e.g. 95% -> 90% -> 92%): replace pending_end
          const t1Ms = parseUtcMs(calState.start_anchor.observed_at);
          const reboundDrop = calState.start_anchor.remaining_pct - item.remaining_pct;
          if (
            isSameCyclePair(calState.start_anchor, incomingPoint) &&
            obsMs - t1Ms >= minSpanMs &&
            isValidDrop(reboundDrop, calConfig.min_drop_pct)
          ) {
            calState.pending_end = incomingPoint;
          } else {
            calState.pending_end = null;
          }
        } else if (Math.max(nowMs, obsMs) >= t2Ms + quietMarginMs) {
          const outcome = await tryConfirmCandidate(calState.start_anchor, calState.pending_end);
          if (outcome === 'confirmed') {
            calState.start_anchor = calState.pending_end;
            calState.pending_end = null;
          } else if (outcome === 'rejected') {
            // Discard noisy/unpriced pending_end and advance start_anchor cleanly
            calState.start_anchor = item.reset_at ? incomingPoint : null;
            calState.pending_end = null;
          } else if (Math.max(nowMs, obsMs) - t2Ms > 30 * 60_000) {
            // Stale pending candidate whose logs never flushed in 30m: skip safely
            calState.start_anchor = item.reset_at ? incomingPoint : null;
            calState.pending_end = null;
          }
        }
      }

      // 2. Advance start_anchor / create new pending_end with incomingPoint
      if (!calState.start_anchor) {
        if (item.reset_at) {
          calState.start_anchor = incomingPoint;
        }
      } else if (!calState.pending_end) {
        const t1Ms = parseUtcMs(calState.start_anchor.observed_at);
        const dropPct = calState.start_anchor.remaining_pct - item.remaining_pct;
        if (
          isSameCyclePair(calState.start_anchor, incomingPoint) &&
          obsMs - t1Ms >= minSpanMs &&
          isValidDrop(dropPct, calConfig.min_drop_pct)
        ) {
          if (nowMs >= obsMs + quietMarginMs) {
            // Incoming snapshot is already older than quiet margin: evaluate directly
            const outcome = await tryConfirmCandidate(calState.start_anchor, incomingPoint);
            if (outcome === 'confirmed' || outcome === 'rejected') {
              calState.start_anchor = incomingPoint;
              calState.pending_end = null;
            } else {
              calState.pending_end = incomingPoint;
            }
          } else {
            calState.pending_end = incomingPoint;
          }
        } else if (item.remaining_pct > calState.start_anchor.remaining_pct || dropPct > 80.0) {
          // Watermark rebounded higher or dropped >80% in one jump: reset start_anchor cleanly
          calState.start_anchor = item.reset_at ? incomingPoint : null;
        }
      }
    }

    calState.version = prevCalVersion + 1;
    const calJson = JSON.stringify(calState);

    // Reconcile 7D cycle ledger in memory if this is a 7d anchor
    let nextLedgerJson: string | null = null;
    let hadLedgerRow = false;
    let prevLedgerRev = 0;
    if (item.window_type === '7d') {
      hadLedgerRow = ledgerKvRow !== null;
      const parsedLedger = parsePool7dCycleLedger(ledgerKvRow?.value_json);
      prevLedgerRev = parsedLedger.rev ?? 0;
      const reconciled = reconcilePool7dCycleLedger(parsedLedger.pools[item.pool_id], {
        prevResetAt: winRow.reset_at,
        prevRemainingPct: winRow.remaining_pct,
        nextResetAt: item.reset_at,
        nextRemainingPct: item.remaining_pct,
        observedAtIso: obsIso,
        nowMs,
      });
      if (reconciled.changed) {
        const nextLedger: Pool7dCycleLedger = {
          version: 1,
          rev: prevLedgerRev + 1,
          pools: {
            ...parsedLedger.pools,
            [item.pool_id]: reconciled.next,
          },
        };
        nextLedgerJson = JSON.stringify(nextLedger);
      }
    }

    // Atomic CAS batch write: optional device auth check + quota_windows CAS + guarded cap update + calibration CAS + optional 7d ledger CAS
    const statements: D1PreparedStatement[] = [];
    const deviceExistsSql = deviceAuth ? DEVICE_ACTIVE_GUARD_SQL : '';
    const deviceExistsBinds = deviceAuth
      ? [groupId, deviceAuth.deviceId, deviceAuth.tokenHash]
      : [];

    const calGuardSql = hadKvRow
      ? ` AND EXISTS (
            SELECT 1 FROM config_kv
            WHERE group_id = ? AND key = ? AND COALESCE(CAST(json_extract(value_json, '$.version') AS INTEGER), 0) = ?
          )`
      : ` AND NOT EXISTS (
            SELECT 1 FROM config_kv
            WHERE group_id = ? AND key = ?
          )`;
    const calGuardBinds = hadKvRow ? [groupId, kvKey, prevCalVersion] : [groupId, kvKey];

    const ledgerGuardSql =
      nextLedgerJson !== null
        ? hadLedgerRow
          ? ` AND EXISTS (
                SELECT 1 FROM config_kv
                WHERE group_id = ? AND key = 'cycle_history_7d' AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?
              )`
          : ` AND NOT EXISTS (
                SELECT 1 FROM config_kv
                WHERE group_id = ? AND key = 'cycle_history_7d'
              )`
        : '';
    const ledgerGuardBinds =
      nextLedgerJson !== null ? (hadLedgerRow ? [groupId, prevLedgerRev] : [groupId]) : [];

    if (deviceAuth) {
      if (deviceAuth.logsFlushedUntil) {
        statements.push(
          db
            .prepare(
              `UPDATE devices
               SET last_seen_at = CASE WHEN ? > last_seen_at THEN ? ELSE last_seen_at END,
                   logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END
               WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
            )
            .bind(
              nowIso,
              nowIso,
              deviceAuth.logsFlushedUntil,
              deviceAuth.logsFlushedUntil,
              groupId,
              deviceAuth.deviceId,
              deviceAuth.tokenHash,
            ),
        );
      } else {
        statements.push(
          db
            .prepare(
              `UPDATE devices
               SET last_seen_at = CASE WHEN ? > last_seen_at THEN ? ELSE last_seen_at END
               WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
            )
            .bind(nowIso, nowIso, groupId, deviceAuth.deviceId, deviceAuth.tokenHash),
        );
      }
    }

    const winStmtIdx = statements.length;
    statements.push(
      db
        .prepare(
          `UPDATE quota_windows
           SET remaining_pct = ?, reset_at = ?, accounting_started_at = ?, source = ?, observed_at = ?, updated_at = ?
           WHERE group_id = ? AND pool_id = ? AND window_type = ?
             AND (observed_at IS NULL OR observed_at < ?)${calGuardSql}${ledgerGuardSql}${deviceExistsSql}`,
        )
        .bind(
          item.remaining_pct,
          item.reset_at,
          nextAccountingStartedAt,
          item.source,
          obsIso,
          nowIso,
          groupId,
          item.pool_id,
          item.window_type,
          obsIso,
          ...calGuardBinds,
          ...ledgerGuardBinds,
          ...deviceExistsBinds,
        ),
    );

    let capStmtIdx = -1;
    if (newCapUsd !== null && newCapSource !== null) {
      capStmtIdx = statements.length;
      // Never clobber admin_override, and only apply if the snapshot CAS above succeeded
      statements.push(
        db
          .prepare(
            `UPDATE quota_windows
             SET cap_usd = ?, cap_source = ?, updated_at = ?
             WHERE group_id = ? AND pool_id = ? AND window_type = ?
               AND cap_source != 'admin_override'
               AND observed_at = ?${calGuardSql}${deviceExistsSql}`,
          )
          .bind(
            newCapUsd,
            newCapSource,
            nowIso,
            groupId,
            item.pool_id,
            item.window_type,
            obsIso,
            ...calGuardBinds,
            ...deviceExistsBinds,
          ),
      );
    }

    if (hadKvRow) {
      statements.push(
        db
          .prepare(
            `UPDATE config_kv
             SET value_json = ?, updated_at = ?
             WHERE group_id = ? AND key = ?
               AND COALESCE(CAST(json_extract(value_json, '$.version') AS INTEGER), 0) = ?
               AND EXISTS (
                 SELECT 1 FROM quota_windows
                 WHERE group_id = ? AND pool_id = ? AND window_type = ? AND observed_at = ?
               )${deviceExistsSql}`,
          )
          .bind(
            calJson,
            nowIso,
            groupId,
            kvKey,
            prevCalVersion,
            groupId,
            item.pool_id,
            item.window_type,
            obsIso,
            ...deviceExistsBinds,
          ),
      );
    } else {
      statements.push(
        db
          .prepare(
            `INSERT INTO config_kv (group_id, key, value_json, updated_at)
             SELECT ?, ?, ?, ?
             FROM (SELECT 1)
             WHERE EXISTS (
               SELECT 1 FROM quota_windows
               WHERE group_id = ? AND pool_id = ? AND window_type = ? AND observed_at = ?
             )${deviceExistsSql}
             ON CONFLICT(group_id, key) DO NOTHING`,
          )
          .bind(
            groupId,
            kvKey,
            calJson,
            nowIso,
            groupId,
            item.pool_id,
            item.window_type,
            obsIso,
            ...deviceExistsBinds,
          ),
      );
    }

    if (nextLedgerJson !== null) {
      if (hadLedgerRow) {
        statements.push(
          db
            .prepare(buildCycleHistoryCasUpdateSql(deviceExistsSql))
            .bind(
              nextLedgerJson,
              nowIso,
              groupId,
              prevLedgerRev,
              groupId,
              item.pool_id,
              obsIso,
              ...deviceExistsBinds,
            ),
        );
      } else {
        statements.push(
          db
            .prepare(buildCycleHistoryCasInsertSql(deviceExistsSql))
            .bind(nextLedgerJson, nowIso, groupId, item.pool_id, obsIso, ...deviceExistsBinds),
        );
      }
    }

    const batchRes = await db.batch(statements);

    if (deviceAuth && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
        accountingStartedChanged: false,
        sampleRecorded: false,
        capUpdated: false,
        authFailed: true,
      };
    }

    if ((batchRes[winStmtIdx]?.meta?.changes ?? 0) === 0) {
      // Lost CAS race: check whether a newer anchor already won
      const latest = await db
        .prepare(
          `SELECT observed_at FROM quota_windows WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
        )
        .bind(groupId, item.pool_id, item.window_type)
        .first<{ observed_at: string | null }>();
      if (latest && latest.observed_at !== null && obsIso <= latest.observed_at) {
        return {
          updated: false,
          ignoredOutOfOrder: true,
          rolledOver: false,
          accountingStartedChanged: false,
          sampleRecorded: false,
          capUpdated: false,
        };
      }
      // Calibration revision conflict on a strictly newer anchor: retry once
      continue;
    }

    return {
      updated: true,
      ignoredOutOfOrder: false,
      rolledOver,
      accountingStartedChanged: nextAccountingStartedAt !== winRow.accounting_started_at,
      resetAtChanged: item.reset_at !== winRow.reset_at,
      cycleHistoryChanged: nextLedgerJson !== null,
      sampleRecorded,
      capUpdated: capStmtIdx >= 0 && (batchRes[capStmtIdx]?.meta?.changes ?? 0) > 0,
    };
  }

  return {
    updated: false,
    ignoredOutOfOrder: false,
    rolledOver: false,
    accountingStartedChanged: false,
    sampleRecorded: false,
    capUpdated: false,
  };
}
