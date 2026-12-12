import { QuotaAnchorBatchRequestSchema } from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateDevice, extractBearerToken } from '../auth.js';
import {
  cal3KvKey,
  computeGroupReadyAt,
  deserializeCalV3State,
  type CalV3State,
} from '../calEstimator.js';
import {
  finalizePendingClosedCyclesForGroup,
  hasPendingFinalizeCyclesInLedgers,
  hasUnsettledRingSample,
  isSpuriousIdleReset,
  isTrustStartInvalidForReadiness,
  loadGroupDeviceHealth,
  needsAnchorForReadiness,
  normalizeAnchorObservedAt,
  processAnchorForWindow,
  ROLLOVER_SHIFT_MS,
  SETTLE_THROTTLE_MS,
  settleWindowCalibration,
  toDeviceEnrollRefs,
  wasLastSettledEvictedByRebound,
} from '../calibration.js';
import {
  classifyCycleBoundary,
  CYCLE_HISTORY_5H_KEY,
  CYCLE_HISTORY_7D_KEY,
  parsePool5hCycleLedger,
  parsePool7dCycleLedger,
  type Pool5hCycleLedger,
  type Pool7dCycleLedger,
} from '../cycleHistory.js';
import {
  DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL,
  SQL_CONFIG_KV_CAL3_RANGE,
  SQL_CONFIG_KV_CYCLE_HISTORIES,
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
import type { Env, PoolId, QuotaWindowRecord, WindowType } from '../types.js';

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

    // P1-5: Reject future observed_at (> now + 5m) and implausible reset_at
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

    // Prefetch groupConfig, quota_windows, cal3:* states, ledgers, and member/device readiness in parallel
    const [groupConfig, windowsRes, cal3Res, ledgersRes, sharedHealth] = await Promise.all([
      getGroupConfig(c.env.DB, auth.groupId),
      c.env.DB.prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?`,
      )
        .bind(auth.groupId)
        .all<QuotaWindowRecord>(),
      c.env.DB.prepare(SQL_CONFIG_KV_CAL3_RANGE)
        .bind(auth.groupId)
        .all<{ key: string; value_json: string }>(),
      c.env.DB.prepare(SQL_CONFIG_KV_CYCLE_HISTORIES)
        .bind(auth.groupId)
        .all<{ key: string; value_json: string }>(),
      loadGroupDeviceHealth(c.env.DB, auth.groupId),
    ]);

    const ready = computeGroupReadyAt(
      sharedHealth.members,
      toDeviceEnrollRefs(sharedHealth.devices),
    );

    const winMap = new Map<string, QuotaWindowRecord>();
    for (const w of windowsRes.results ?? []) {
      winMap.set(`${w.pool_id}:${w.window_type}`, w);
    }

    const cal3RawMap = new Map<string, string>();
    for (const row of cal3Res.results ?? []) {
      cal3RawMap.set(row.key, row.value_json);
    }

    let ledger7dJson: string | null = null;
    let ledger5hJson: string | null = null;
    for (const row of ledgersRes.results ?? []) {
      if (row.key === CYCLE_HISTORY_7D_KEY) ledger7dJson = row.value_json;
      else if (row.key === CYCLE_HISTORY_5H_KEY) ledger5hJson = row.value_json;
    }
    const hasAnyPendingFinalize = hasPendingFinalizeCyclesInLedgers(
      ledger7dJson,
      ledger5hJson,
      nowMs,
    );

    const cal3Map = new Map<string, CalV3State>();
    for (const poolId of POOLS) {
      for (const winType of WINDOWS) {
        const kvKey = cal3KvKey(poolId, winType);
        const raw = cal3RawMap.get(kvKey);
        if (raw !== undefined) {
          cal3Map.set(kvKey, deserializeCalV3State(raw, winType));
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
    let anyRollover = false;
    const updatedPools = new Set<PoolId>();
    const settleTargets = new Map<string, { poolId: PoolId; windowType: WindowType }>();

    for (const anchor of body.anchors) {
      const winRow = winMap.get(`${anchor.pool_id}:${anchor.window_type}`);
      const kvKey = cal3KvKey(anchor.pool_id, anchor.window_type);
      const { obsMs, obsIso } = normalizeAnchorObservedAt(anchor.observed_at, nowMs, clockSkewMs);

      if (winRow && winRow.observed_at !== null && obsIso <= winRow.observed_at) {
        ignoredOutOfOrder += 1;
        continue;
      }

      if (winRow && isSpuriousIdleReset(winRow.reset_at, anchor.reset_at, obsMs)) {
        continue;
      }

      // No-op gate: skip quota_windows write when remaining_pct unchanged, no rollover / notable
      // reset_at shift, no post-obs usage, and readiness does not need a fresh trust-start anchor.
      const existingCal = cal3Map.get(kvKey);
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
      const resetChangedNotably =
        boundary === 'new_cycle' ||
        (boundary === 'minor_jitter' &&
          winRow?.reset_at !== null &&
          winRow?.reset_at !== undefined &&
          anchor.reset_at !== null &&
          Math.abs(parseUtcMs(anchor.reset_at) - parseUtcMs(winRow.reset_at)) > ROLLOVER_SHIFT_MS);
      const needsReadinessAnchor = needsAnchorForReadiness(existingCal, ready.group_ready_at_ms);

      if (
        winRow &&
        winRow.observed_at !== null &&
        winRow.remaining_pct !== null &&
        Math.abs(anchor.remaining_pct - winRow.remaining_pct) < 0.01 &&
        !resetChangedNotably &&
        !(winRow.accounting_started_at && winRow.observed_at < winRow.accounting_started_at) &&
        !needsReadinessAnchor &&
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
          cal3Map.set(kvKey, res.calState);
        }
        if (res.windowRecord) {
          winMap.set(`${anchor.pool_id}:${anchor.window_type}`, res.windowRecord);
        }
        if (res.ledgerJson !== undefined) {
          if (anchor.window_type === '7d') ledger7dJson = res.ledgerJson;
          else ledger5hJson = res.ledgerJson;
        }
        if (res.rolledOver) {
          anyRollover = true;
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
        settleTargets.set(`${anchor.pool_id}:${anchor.window_type}`, {
          poolId: anchor.pool_id,
          windowType: anchor.window_type,
        });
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
        const devUpdate = await c.env.DB.prepare(
          `UPDATE devices
           SET last_seen_at = ?,
               logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END
           WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}`,
        )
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

    // Keep the prefetched device health snapshot in sync with this request's device watermark update.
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

    // Include any window whose trust start became invalid under readiness, whose settled reading
    // was evicted by a rebound, or that has a matured unsettled ring sample (observed_at <= now - 2m).
    for (const poolId of POOLS) {
      for (const winType of WINDOWS) {
        const cal = cal3Map.get(cal3KvKey(poolId, winType));
        if (!cal) continue;
        const winKey = `${poolId}:${winType}`;
        if (
          isTrustStartInvalidForReadiness(cal, ready.group_ready_at_ms) ||
          wasLastSettledEvictedByRebound(cal) ||
          hasUnsettledRingSample(cal, nowMs, ready.group_ready_at_ms)
        ) {
          settleTargets.set(winKey, { poolId, windowType: winType });
        }
      }
    }

    // Scheme B: immediately finalize any rolled-over or expired cycles BEFORE settling active cycles,
    // so all 4 windows rolling over simultaneously finalize in ONE request and inherit the finalized prior.
    let anyCapOrTrustUpdated = false;
    let parsedLedger7d: Pool7dCycleLedger | null = null;
    let parsedLedger5h: Pool5hCycleLedger | null = null;
    if (anyRollover || hasAnyPendingFinalize) {
      const finRes = await finalizePendingClosedCyclesForGroup(c.env.DB, auth.groupId, nowMs, {
        maxCycles: 4,
        maxD1Calls: 24,
        health: sharedHealth,
        planTier: groupConfig.plan_tier,
        prefetchedLedgers: { ledger7dJson, ledger5hJson },
        skipStateVersionBump: true,
      });
      if (finRes.updatedCalStates) {
        for (const [k, v] of finRes.updatedCalStates.entries()) {
          cal3Map.set(k, v);
        }
      }
      if (finRes.updatedWindows) {
        for (const [k, v] of finRes.updatedWindows.entries()) {
          winMap.set(k, v);
        }
      }
      if (finRes.updatedLedgers) {
        parsedLedger7d = finRes.updatedLedgers.ledger7d;
        parsedLedger5h = finRes.updatedLedgers.ledger5h;
      }
      if (finRes.finalizedCount > 0 || (finRes.closedCount ?? 0) > 0) {
        anyCapOrTrustUpdated = true;
      }
    }

    // Throttled live settlement (settle horizon = now - 2m): share prefetched device health, cal3, windows, ledgers.
    const eligibleTargets = Array.from(settleTargets.values()).filter(({ poolId, windowType }) => {
      const cal = cal3Map.get(cal3KvKey(poolId, windowType));
      if (!cal || cal.ring.length === 0 || !cal.cycle_start_at) return false;
      const bypassThrottle =
        isTrustStartInvalidForReadiness(cal, ready.group_ready_at_ms) ||
        wasLastSettledEvictedByRebound(cal);
      if (
        !bypassThrottle &&
        cal.trust_start_at !== null &&
        cal.last_settled_at_ms !== null &&
        nowMs - cal.last_settled_at_ms < SETTLE_THROTTLE_MS
      ) {
        return false;
      }
      return true;
    });

    for (const { poolId, windowType } of eligibleTargets) {
      const kvKey = cal3KvKey(poolId, windowType);
      const winKey = `${poolId}:${windowType}`;
      const cal = cal3Map.get(kvKey);
      const win = winMap.get(winKey);
      if (windowType === '7d' && parsedLedger7d === null) {
        parsedLedger7d = parsePool7dCycleLedger(ledger7dJson);
      } else if (windowType === '5h' && parsedLedger5h === null) {
        parsedLedger5h = parsePool5hCycleLedger(ledger5hJson);
      }
      const ledgerEntries =
        windowType === '7d' ? parsedLedger7d!.pools[poolId] : parsedLedger5h!.pools[poolId];
      const settleRes = await settleWindowCalibration(
        c.env.DB,
        auth.groupId,
        poolId,
        windowType,
        nowMs,
        {
          calState: cal,
          health: sharedHealth,
          planTier: groupConfig.plan_tier,
          windowRecord: win,
          ledgerEntries,
        },
      );
      if (settleRes.calState) {
        cal3Map.set(kvKey, settleRes.calState);
      }
      if (settleRes.capUpdated || settleRes.trustStartChanged || settleRes.reverted) {
        anyCapOrTrustUpdated = true;
        updatedPools.add(poolId);
      }
    }

    if (updatedWindows > 0 || anyCapOrTrustUpdated) {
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
