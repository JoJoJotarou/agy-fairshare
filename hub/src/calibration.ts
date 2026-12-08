import { parseUtcMs, toUtcIso, WINDOW_DURATION_SECONDS } from './defaults.js';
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

export function computeMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * ADR-0007 §1.2: Rollover occurs when reset_at becomes null, becomes non-null,
 * or shifts by strictly more than 120 seconds.
 */
export function detectWindowRollover(
  existingResetAt: string | null,
  incomingResetAt: string | null,
): boolean {
  if (existingResetAt === null && incomingResetAt === null) return false;
  if (existingResetAt === null || incomingResetAt === null) return true;
  return Math.abs(parseUtcMs(existingResetAt) - parseUtcMs(incomingResetAt)) > 120_000;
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
 * NEVER alters cap when cap_source === 'admin_override'.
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

  // Admin override is strictly immune to auto-calibration
  if (currentCapSource === 'admin_override') {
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
 * Q4 + active members + Q7 active devices in ONE consistent db.batch() snapshot.
 * Verifies every active member has >= 1 active device AND ALL active devices in the group
 * have logs_flushed_until >= t2 + quiet_margin_seconds (end of quiet2 margin!).
 */
async function runQ4AndLogsSnapshot(
  db: D1Database,
  groupId: string,
  poolId: PoolId,
  t1Ms: number,
  t2Ms: number,
  quietMarginMs: number,
): Promise<Q4AndLogsSnapshot> {
  const q1Start = toUtcIso(t1Ms - quietMarginMs);
  const q1End = toUtcIso(t1Ms + quietMarginMs);
  const q2Start = toUtcIso(t2Ms - quietMarginMs);
  const q2End = toUtcIso(t2Ms + quietMarginMs);
  const t1Iso = toUtcIso(t1Ms);
  const t2Iso = toUtcIso(t2Ms);

  const [q4Res, activeMembersRes, devicesRes] = await db.batch([
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN event_ts >= ? AND event_ts <= ? THEN 1 ELSE 0 END), 0) AS quiet1_events,
                COALESCE(SUM(CASE WHEN event_ts >= ? AND event_ts <= ? THEN 1 ELSE 0 END), 0) AS quiet2_events,
                COALESCE(SUM(CASE WHEN event_ts >  ? AND event_ts <= ? THEN quota_usd ELSE 0 END), 0.0) AS delta_quota_usd,
                COALESCE(SUM(CASE WHEN event_ts >  ? AND event_ts <= ? THEN is_unpriced ELSE 0 END), 0) AS unpriced_count
         FROM usage_events
         WHERE group_id = ? AND pool_id = ? AND event_ts >= ? AND event_ts <= ?`,
      )
      .bind(
        q1Start,
        q1End,
        q2Start,
        q2End,
        t1Iso,
        t2Iso,
        t1Iso,
        t2Iso,
        groupId,
        poolId,
        q1Start,
        q2End,
      ),
    db.prepare(`SELECT user_id FROM members WHERE group_id = ? AND status = 'active'`).bind(groupId),
    // Q7: covering index active_devices_health
    db
      .prepare(
        `SELECT user_id, last_seen_at, logs_flushed_until
         FROM devices
         WHERE group_id = ? AND status = 'active'
         ORDER BY last_seen_at DESC`,
      )
      .bind(groupId),
  ]);

  const row = (q4Res?.results?.[0] as Q4Row | undefined) ?? undefined;
  const q4: Q4Row = {
    quiet1_events: Number(row?.quiet1_events ?? 0),
    quiet2_events: Number(row?.quiet2_events ?? 0),
    delta_quota_usd: Number(row?.delta_quota_usd ?? 0),
    unpriced_count: Number(row?.unpriced_count ?? 0),
  };

  const activeMemberIds = ((activeMembersRes?.results ?? []) as Array<{ user_id: string }>).map(
    (r) => r.user_id,
  );
  const devices = (devicesRes?.results ?? []) as Array<{
    user_id: string;
    last_seen_at: string;
    logs_flushed_until: string;
  }>;

  let logsComplete = activeMemberIds.length > 0;
  if (logsComplete) {
    const activeMemberSet = new Set(activeMemberIds);
    const memberDeviceCount = new Map<string, number>();

    for (const dev of devices) {
      if (!activeMemberSet.has(dev.user_id)) {
        // ADR-0007 §2.2: paused/removed members' offline devices must not stall active-member calibration
        continue;
      }
      // Every active device of active members must have flushed past the end of quiet2 margin (t2 + quiet_margin)
      if (dev.logs_flushed_until < q2End) {
        logsComplete = false;
        break;
      }
      memberDeviceCount.set(dev.user_id, (memberDeviceCount.get(dev.user_id) ?? 0) + 1);
    }

    if (logsComplete) {
      for (const uid of activeMemberIds) {
        if ((memberDeviceCount.get(uid) ?? 0) === 0) {
          logsComplete = false;
          break;
        }
      }
    }
  }

  return { q4, logsComplete };
}

function isSameCyclePair(a1: CalibrationAnchorPoint, a2: CalibrationAnchorPoint): boolean {
  if (!a1.reset_at || !a2.reset_at) return false;
  return Math.abs(parseUtcMs(a1.reset_at) - parseUtcMs(a2.reset_at)) <= 60_000;
}

function isValidDrop(dropPct: number, minDropPct: number): boolean {
  return dropPct >= minDropPct && dropPct <= 80.0;
}

export interface AnchorProcessResult {
  updated: boolean;
  ignoredOutOfOrder: boolean;
  rolledOver: boolean;
  sampleRecorded: boolean;
  capUpdated: boolean;
  authFailed?: boolean;
}

export interface DeviceAuthGuard {
  deviceId: string;
  tokenHash: string;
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
  const obsMs = parseUtcMs(item.observed_at);

  for (let attempt = 0; attempt < 3; attempt++) {
    // Q8 + Q9 in one consistent read snapshot
    const [winBatchRes, kvBatchRes] = await db.batch([
      db
        .prepare(
          `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
           FROM quota_windows
           WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
        )
        .bind(groupId, item.pool_id, item.window_type),
      db
        .prepare(`SELECT value_json, updated_at FROM config_kv WHERE group_id = ? AND key = ?`)
        .bind(groupId, kvKey),
    ]);

    const winRow = (winBatchRes?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const kvRow =
      (kvBatchRes?.results?.[0] as { value_json: string; updated_at: string } | undefined) ?? null;

    if (!winRow) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
        sampleRecorded: false,
        capUpdated: false,
      };
    }

    // Strictly monotonic observed_at guard (reject out-of-order and duplicate snapshots)
    if (winRow.observed_at !== null && item.observed_at <= winRow.observed_at) {
      return {
        updated: false,
        ignoredOutOfOrder: true,
        rolledOver: false,
        sampleRecorded: false,
        capUpdated: false,
      };
    }

    let calState: CalibrationState = emptyCalibrationState();
    const hadKvRow = kvRow !== null;
    if (kvRow) {
      try {
        calState = { ...emptyCalibrationState(), ...JSON.parse(kvRow.value_json) };
      } catch {
        calState = emptyCalibrationState();
      }
    }
    const prevCalVersion = calState.version ?? 0;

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
      observed_at: item.observed_at,
      remaining_pct: item.remaining_pct,
      reset_at: item.reset_at,
    };

    let sampleRecorded = false;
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
      );
      if (!logsComplete) {
        return 'waiting_logs';
      }
      if (
        q4.quiet1_events > 0 ||
        q4.quiet2_events > 0 ||
        q4.unpriced_count > 0 ||
        q4.delta_quota_usd <= 0
      ) {
        return 'rejected';
      }
      const cHat = q4.delta_quota_usd / (dropPct / 100.0);
      const effectiveCapUsd = newCapUsd ?? winRow.cap_usd;
      const effectiveCapSource = newCapSource ?? winRow.cap_source;
      const applied = applyCalibrationSample(
        effectiveCapUsd,
        effectiveCapSource,
        calState,
        cHat,
        calConfig,
      );
      calState = applied.nextState;
      if (applied.newCapUsd !== null && applied.newCapSource !== null) {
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
            // Discard potentially noisy pending_end and start fresh from the new anchor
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
        } else if (item.remaining_pct > calState.start_anchor.remaining_pct) {
          // Watermark rebounded higher than start anchor; refresh start anchor
          calState.start_anchor = incomingPoint;
        }
      }
    }

    calState.version = prevCalVersion + 1;
    const calJson = JSON.stringify(calState);

    // Atomic CAS batch write: optional device auth check + quota_windows CAS + guarded cap update + calibration CAS
    const statements: D1PreparedStatement[] = [];
    const deviceExistsSql = deviceAuth
      ? ` AND EXISTS (
            SELECT 1 FROM devices d
            JOIN members m ON m.group_id = d.group_id AND m.user_id = d.user_id
            JOIN groups g ON g.group_id = d.group_id
            WHERE d.group_id = ? AND d.device_id = ? AND d.token_hash = ?
              AND d.status = 'active' AND m.status != 'removed' AND g.status = 'active'
          )`
      : '';
    const deviceExistsBinds = deviceAuth ? [groupId, deviceAuth.deviceId, deviceAuth.tokenHash] : [];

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

    if (deviceAuth) {
      statements.push(
        db
          .prepare(
            `UPDATE devices
             SET last_seen_at = CASE WHEN ? > last_seen_at THEN ? ELSE last_seen_at END
             WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'
               AND EXISTS (
                 SELECT 1 FROM members m
                 JOIN groups g ON g.group_id = m.group_id
                 WHERE m.group_id = devices.group_id AND m.user_id = devices.user_id
                   AND m.status != 'removed' AND g.status = 'active'
               )`,
          )
          .bind(nowIso, nowIso, groupId, deviceAuth.deviceId, deviceAuth.tokenHash),
      );
    }

    const winStmtIdx = statements.length;
    statements.push(
      db
        .prepare(
          `UPDATE quota_windows
           SET remaining_pct = ?, reset_at = ?, accounting_started_at = ?, source = ?, observed_at = ?, updated_at = ?
           WHERE group_id = ? AND pool_id = ? AND window_type = ?
             AND (observed_at IS NULL OR observed_at < ?)${calGuardSql}${deviceExistsSql}`,
        )
        .bind(
          item.remaining_pct,
          item.reset_at,
          nextAccountingStartedAt,
          item.source,
          item.observed_at,
          nowIso,
          groupId,
          item.pool_id,
          item.window_type,
          item.observed_at,
          ...calGuardBinds,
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
            item.observed_at,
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
            item.observed_at,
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
            item.observed_at,
            ...deviceExistsBinds,
          ),
      );
    }

    const batchRes = await db.batch(statements);

    if (deviceAuth && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return {
        updated: false,
        ignoredOutOfOrder: false,
        rolledOver: false,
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
      if (latest && latest.observed_at !== null && item.observed_at <= latest.observed_at) {
        return {
          updated: false,
          ignoredOutOfOrder: true,
          rolledOver: false,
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
      sampleRecorded,
      capUpdated: capStmtIdx >= 0 && (batchRes[capStmtIdx]?.meta?.changes ?? 0) > 0,
    };
  }

  return {
    updated: false,
    ignoredOutOfOrder: false,
    rolledOver: false,
    sampleRecorded: false,
    capUpdated: false,
  };
}
