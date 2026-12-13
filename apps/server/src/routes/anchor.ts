import { QuotaAnchorBatchRequestSchema } from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateDevice, extractBearerToken } from '../auth.js';
import {
  calKvKey,
  deserializeCalV4State,
  milestoneStepForPct,
  type CalV4State,
} from '../calEstimator.js';
import {
  EVAL_THROTTLE_MS,
  finalizePendingClosedCyclesForGroup,
  hasPendingFinalizeCyclesInLedger,
  isSpuriousIdleReset,
  loadGroupDeviceHealth,
  normalizeAnchorObservedAt,
  processAnchorForWindow,
  ROLLOVER_SHIFT_MS,
  settle7dCalibration,
} from '../calibration.js';
import {
  classifyCycleBoundary,
  parsePool7dCycleLedger,
  type Pool7dCycleLedger,
} from '../cycleHistory.js';
import {
  SQL_CONFIG_KV_CAL4_RANGE,
  SQL_CONFIG_KV_CYCLE_HISTORY_7D,
  SQL_DEVICE_HEARTBEAT_WITH_WATERMARK,
} from '../db/queries.js';
import { parseUtcMs, POOLS, toUtcIso, WINDOWS } from '../defaults.js';
import {
  jsonError,
  MAX_FUTURE_WATERMARK_MS,
  parseJsonBody,
  type RouteDeps,
} from '../middleware.js';
import { runPoolLowAlerts } from '../notify.js';
import { buildBumpStateVersionStatements, getGroupConfig } from '../state.js';
import { hasPoolUsageAfter } from '../storage/usageStore.js';
import type { Env, PoolId, QuotaWindowRecord } from '../types.js';

const QUIET_SAMPLE_REFRESH_MS = 4 * 60 * 1000;

export function createAnchorRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // POST /v1/anchor
  router.post('/v1/anchor', async (c) => {
    const bearer = extractBearerToken(c.req.raw);
    if (!bearer) {
      return jsonError(c, 401, 'unauthorized', 'Device Bearer token required');
    }
    const auth = await authenticateDevice(c.env.DB, bearer);
    if (!auth || !auth.groupId || !auth.deviceId) {
      return jsonError(c, 401, 'unauthorized', 'Invalid/revoked device token or removed member');
    }

    const parsed = await parseJsonBody(c, QuotaAnchorBatchRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    if (parseUtcMs(body.logs_flushed_until) > nowMs + MAX_FUTURE_WATERMARK_MS) {
      return jsonError(c, 400, 'bad_request', 'logs_flushed_until exceeds server_now + 5m');
    }

    for (const item of body.anchors) {
      const obsMs = parseUtcMs(item.observed_at);
      if (obsMs > nowMs + MAX_FUTURE_WATERMARK_MS) {
        return jsonError(c, 400, 'bad_request', 'anchor.observed_at exceeds server_now + 5m');
      }
      if (item.reset_at !== null) {
        const resetMs = parseUtcMs(item.reset_at);
        if (resetMs < obsMs - 3600_000) {
          return jsonError(
            c,
            400,
            'bad_request',
            'anchor.reset_at is more than 1h before observed_at',
          );
        }
        const maxFutureResetMs = item.window_type === '5h' ? 6 * 3600_000 : 8 * 86400_000;
        if (resetMs > obsMs + maxFutureResetMs) {
          return jsonError(
            c,
            400,
            'bad_request',
            `anchor.reset_at exceeds plausible ${item.window_type} horizon from observed_at`,
          );
        }
      }
    }

    const clockSkewMs = auth.clockSkewMs ?? 0;

    const [groupConfig, windowsRes, cal4Res, ledger7dRow, sharedHealth] = await Promise.all([
      getGroupConfig(c.env.DB, auth.groupId),
      c.env.DB.prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?`,
      )
        .bind(auth.groupId)
        .all<QuotaWindowRecord>(),
      c.env.DB.prepare(SQL_CONFIG_KV_CAL4_RANGE)
        .bind(auth.groupId)
        .all<{ key: string; value_json: string }>(),
      c.env.DB.prepare(SQL_CONFIG_KV_CYCLE_HISTORY_7D)
        .bind(auth.groupId)
        .first<{ key: string; value_json: string }>(),
      loadGroupDeviceHealth(c.env.DB, auth.groupId),
    ]);

    const winMap = new Map<string, QuotaWindowRecord>();
    for (const w of windowsRes.results ?? []) {
      winMap.set(`${w.pool_id}:${w.window_type}`, w);
    }

    const cal4RawMap = new Map<string, string>();
    for (const row of cal4Res.results ?? []) {
      cal4RawMap.set(row.key, row.value_json);
    }

    let ledger7dJson: string | null = ledger7dRow?.value_json ?? null;
    const hasAnyPendingFinalize = hasPendingFinalizeCyclesInLedger(ledger7dJson, nowMs);

    const cal4Map = new Map<string, CalV4State>();
    for (const poolId of POOLS) {
      for (const winType of WINDOWS) {
        const kvKey = calKvKey(poolId, winType);
        const raw = cal4RawMap.get(kvKey);
        if (raw !== undefined) {
          cal4Map.set(kvKey, deserializeCalV4State(raw));
        }
      }
    }

    const usageAfterCache = new Map<string, boolean>();
    const checkUsageAfter = async (poolId: PoolId, afterIso: string): Promise<boolean> => {
      const cacheKey = `${poolId}\0${afterIso}`;
      const cached = usageAfterCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const hasUsage = await hasPoolUsageAfter(c.env.DB, auth.groupId!, poolId, afterIso);
      usageAfterCache.set(cacheKey, hasUsage);
      return hasUsage;
    };

    let updatedWindows = 0;
    let invalidate7d = false;
    let ignoredOutOfOrder = 0;
    let authFailed = false;
    let any7dRollover = false;
    const updatedPools = new Set<PoolId>();
    const settle7dPools = new Set<PoolId>();

    for (const anchor of body.anchors) {
      const winRow = winMap.get(`${anchor.pool_id}:${anchor.window_type}`);
      const kvKey = calKvKey(anchor.pool_id, anchor.window_type);
      const { obsMs, obsIso } = normalizeAnchorObservedAt(anchor.observed_at, nowMs, clockSkewMs);
      const existingCal = cal4Map.get(kvKey);

      if (winRow && isSpuriousIdleReset(winRow.reset_at, anchor.reset_at, obsMs)) {
        continue;
      }

      const boundary = winRow
        ? classifyCycleBoundary({
            windowType: anchor.window_type,
            prevResetAt: winRow.reset_at,
            nextResetAt: anchor.reset_at,
            prevRemainingPct: winRow.remaining_pct,
            nextRemainingPct: anchor.remaining_pct,
            observedAtMs: obsMs,
          })
        : 'new_cycle';

      // Per-device monotonic guard when staying in same cycle
      const prevDevSnap = existingCal?.device_anchors[auth.deviceId];
      if (boundary !== 'new_cycle') {
        if (prevDevSnap && obsMs <= prevDevSnap.observed_at_ms) {
          ignoredOutOfOrder += 1;
          continue;
        }
        if (
          !prevDevSnap &&
          (!existingCal || Object.keys(existingCal.device_anchors).length === 0) &&
          winRow?.observed_at &&
          obsIso <= winRow.observed_at
        ) {
          ignoredOutOfOrder += 1;
          continue;
        }
      } else if (winRow?.observed_at && obsIso <= winRow.observed_at) {
        ignoredOutOfOrder += 1;
        continue;
      }

      const resetChangedNotably =
        boundary === 'new_cycle' ||
        (boundary === 'minor_jitter' &&
          winRow?.reset_at !== null &&
          winRow?.reset_at !== undefined &&
          anchor.reset_at !== null &&
          Math.abs(parseUtcMs(anchor.reset_at) - parseUtcMs(winRow.reset_at)) > ROLLOVER_SHIFT_MS);

      // Determine whether 7D needs another quiet median sample in median_ring
      const latestRingMs =
        existingCal && existingCal.median_ring.length > 0
          ? existingCal.median_ring[existingCal.median_ring.length - 1]!.observed_at_ms
          : 0;
      const usedPct = Math.max(0, Math.min(100, 100 - anchor.remaining_pct));
      const needs7dQuietSample =
        anchor.window_type === '7d' &&
        anchor.reset_at !== null &&
        obsMs - latestRingMs >= QUIET_SAMPLE_REFRESH_MS &&
        (!existingCal ||
          existingCal.median_ring.length < 2 ||
          existingCal.drop_alert !== null ||
          (!existingCal.is_full_cycle && existingCal.trust_start_at === null) ||
          milestoneStepForPct(usedPct) > existingCal.last_calibrated_step);

      // No-op gate: skip DB write when this device's reading is unchanged, no rollover/shift,
      // no pending 7D calibration sample needed, and no post-obs usage.
      if (
        winRow &&
        winRow.observed_at !== null &&
        prevDevSnap !== undefined &&
        Math.abs(anchor.remaining_pct - prevDevSnap.remaining_pct) < 0.01 &&
        !resetChangedNotably &&
        !needs7dQuietSample &&
        !(winRow.accounting_started_at && winRow.observed_at < winRow.accounting_started_at) &&
        !(await checkUsageAfter(anchor.pool_id, winRow.observed_at))
      ) {
        continue;
      }

      const res = await processAnchorForWindow(c.env.DB, auth.groupId, anchor, nowMs, {
        deviceId: auth.deviceId,
        tokenHash: auth.tokenHash!,
        clockSkewMs,
        logsFlushedUntil: body.logs_flushed_until,
      });
      if (res.authFailed) {
        authFailed = true;
        break;
      }
      if (res.updated) {
        updatedWindows += 1;
        if (res.calState) {
          cal4Map.set(kvKey, res.calState);
        }
        if (res.windowRecord) {
          winMap.set(`${anchor.pool_id}:${anchor.window_type}`, res.windowRecord);
        }
        if (res.ledgerJson !== undefined && anchor.window_type === '7d') {
          ledger7dJson = res.ledgerJson;
        }
        if (res.rolledOver && anchor.window_type === '7d') {
          any7dRollover = true;
        }
        if (
          anchor.window_type === '7d' &&
          (res.rolledOver ||
            res.accountingStartedChanged ||
            res.resetAtChanged ||
            res.cycleHistoryChanged)
        ) {
          invalidate7d = true;
        }
        updatedPools.add(anchor.pool_id);
        if (anchor.window_type === '7d') {
          settle7dPools.add(anchor.pool_id);
        }
      }
      if (res.ignoredOutOfOrder) ignoredOutOfOrder += 1;
    }

    if (authFailed) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }

    let heartbeatUpdated = false;
    if (updatedWindows === 0) {
      const lastSeenMs = auth.lastSeenAt ? parseUtcMs(auth.lastSeenAt) : 0;
      const needsHeartbeat = !Number.isFinite(lastSeenMs) || nowMs - lastSeenMs >= 180_000;
      if (needsHeartbeat) {
        const devUpdate = await c.env.DB.prepare(SQL_DEVICE_HEARTBEAT_WITH_WATERMARK)
          .bind(
            nowIso,
            body.logs_flushed_until,
            body.logs_flushed_until,
            auth.groupId,
            auth.deviceId,
            auth.tokenHash!,
          )
          .run();
        if ((devUpdate.meta?.changes ?? 0) === 0) {
          return jsonError(
            c,
            401,
            'unauthorized',
            'Device revoked, member removed, or group archived',
          );
        }
        heartbeatUpdated = true;
      }
    }

    if (updatedWindows > 0 || heartbeatUpdated) {
      for (const dev of sharedHealth.devices) {
        if (dev.device_id === auth.deviceId) {
          if (nowIso > dev.last_seen_at) dev.last_seen_at = nowIso;
          if (body.logs_flushed_until > dev.logs_flushed_until) {
            dev.logs_flushed_until = body.logs_flushed_until;
          }
        }
      }
    }

    // Immediate 7D closed/expired cycle finalization BEFORE evaluating active cycles
    let anyCapOrCalUpdated = false;
    let parsedLedger7d: Pool7dCycleLedger | null = null;
    if (any7dRollover || hasAnyPendingFinalize) {
      const finRes = await finalizePendingClosedCyclesForGroup(c.env.DB, auth.groupId, nowMs, {
        maxCycles: 2,
        maxD1Calls: 20,
        health: sharedHealth,
        planTier: groupConfig.plan_tier,
        prefetchedLedger7dJson: ledger7dJson,
        skipStateVersionBump: true,
      });
      if (finRes.updatedCalStates) {
        for (const [k, v] of finRes.updatedCalStates.entries()) {
          cal4Map.set(k, v);
        }
      }
      if (finRes.updatedWindows) {
        for (const [k, v] of finRes.updatedWindows.entries()) {
          winMap.set(k, v);
        }
      }
      if (finRes.updatedLedger7d) {
        parsedLedger7d = finRes.updatedLedger7d;
      }
      if (finRes.finalizedCount > 0 || (finRes.closedCount ?? 0) > 0) {
        anyCapOrCalUpdated = true;
      }
    }

    // Also consider any pool with >= 2 median samples ready for 7D quiet-milestone evaluation
    for (const poolId of POOLS) {
      const cal7 = cal4Map.get(calKvKey(poolId, '7d'));
      if (
        cal7 &&
        cal7.cycle_start_at !== null &&
        cal7.median_ring.length >= 2 &&
        (cal7.last_eval_at_ms === null || nowMs - cal7.last_eval_at_ms >= EVAL_THROTTLE_MS)
      ) {
        settle7dPools.add(poolId);
      }
    }

    for (const poolId of settle7dPools) {
      const kvKey = calKvKey(poolId, '7d');
      const cal7 = cal4Map.get(kvKey);
      if (!cal7 || cal7.median_ring.length < 2 || !cal7.cycle_start_at) continue;
      if (parsedLedger7d === null) {
        parsedLedger7d = parsePool7dCycleLedger(ledger7dJson);
      }
      const settleRes = await settle7dCalibration(c.env.DB, auth.groupId, poolId, nowMs, {
        calState: cal7,
        health: sharedHealth,
        planTier: groupConfig.plan_tier,
        window7d: winMap.get(`${poolId}:7d`),
        window5h: winMap.get(`${poolId}:5h`),
        ledgerEntries: parsedLedger7d.pools[poolId],
      });
      if (settleRes.calState) {
        cal4Map.set(kvKey, settleRes.calState);
      }
      if (settleRes.capUpdated || settleRes.trustStartChanged || settleRes.dropAlertChanged) {
        anyCapOrCalUpdated = true;
        updatedPools.add(poolId);
      }
    }

    if (updatedWindows > 0 || anyCapOrCalUpdated) {
      await c.env.DB.batch(
        buildBumpStateVersionStatements(
          c.env.DB,
          auth.groupId,
          nowIso,
          invalidate7d ? 'all' : 'state_only',
        ),
      );
      const poolList = Array.from(updatedPools);
      if (poolList.length > 0) {
        const alertTask = runPoolLowAlerts(
          c.env.DB,
          c.env,
          auth.groupId,
          poolList,
          groupConfig,
          nowMs,
          deps.fetchImpl,
        ).catch((err) => {
          console.error('runPoolLowAlerts error:', err);
        });
        let scheduledInBg = false;
        try {
          if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
            c.executionCtx.waitUntil(alertTask);
            scheduledInBg = true;
          }
        } catch {
          scheduledInBg = false;
        }
        if (!scheduledInBg) {
          await alertTask;
        }
      }
    }

    return c.json({
      updated_windows: updatedWindows,
      ignored_out_of_order: ignoredOutOfOrder,
      server_time_utc: nowIso,
    });
  });

  return router;
}
