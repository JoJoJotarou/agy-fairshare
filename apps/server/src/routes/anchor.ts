import { QuotaAnchorBatchRequestSchema } from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateDevice, extractBearerToken } from '../auth.js';
import {
  calibrationKvKey,
  detectWindowRollover,
  isSpuriousIdleReset,
  normalizeAnchorObservedAt,
  parseCalibrationState,
  processAnchorForWindow,
} from '../calibration.js';
import { DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL, SQL_CONFIG_KV_CAL_RANGE } from '../db/queries.js';
import { parseUtcMs, toUtcIso } from '../defaults.js';
import {
  jsonError,
  MAX_FUTURE_WATERMARK_MS,
  parseJsonBody,
  type RouteDeps,
} from '../middleware.js';
import { runPoolLowAlerts } from '../notify.js';
import { buildBumpStateVersionStatements, getGroupConfig } from '../state.js';
import { hasPoolUsageAfter } from '../storage/usageStore.js';
import type { CalibrationState, Env, PoolId, QuotaWindowRecord } from '../types.js';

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

    // Prefetch groupConfig, quota_windows, and cal:* states in parallel (zero upfront device write!)
    const [groupConfig, windowsRes, calRes] = await Promise.all([
      getGroupConfig(c.env.DB, auth.groupId),
      c.env.DB.prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?`,
      )
        .bind(auth.groupId)
        .all<QuotaWindowRecord>(),
      c.env.DB.prepare(SQL_CONFIG_KV_CAL_RANGE)
        .bind(auth.groupId)
        .all<{ key: string; value_json: string }>(),
    ]);

    const winMap = new Map<string, QuotaWindowRecord>();
    for (const w of windowsRes.results ?? []) {
      winMap.set(`${w.pool_id}:${w.window_type}`, w);
    }

    const calMap = new Map<string, CalibrationState>();
    let hasAnyPendingEnd = false;
    for (const row of calRes.results ?? []) {
      const parsedCal = parseCalibrationState(row.value_json);
      calMap.set(row.key, parsedCal);
      if (parsedCal.pending_end !== null) {
        hasAnyPendingEnd = true;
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
    const updatedPools = new Set<PoolId>();

    for (const anchor of body.anchors) {
      const winRow = winMap.get(`${anchor.pool_id}:${anchor.window_type}`);
      const calState = calMap.get(calibrationKvKey(anchor.pool_id, anchor.window_type));
      const { obsMs, obsIso } = normalizeAnchorObservedAt(anchor.observed_at, nowMs, clockSkewMs);

      if (winRow && winRow.observed_at !== null && obsIso <= winRow.observed_at) {
        ignoredOutOfOrder += 1;
        continue;
      }

      if (winRow && isSpuriousIdleReset(winRow.reset_at, anchor.reset_at, obsMs)) {
        continue;
      }

      // 6-condition no-op gate
      if (
        winRow &&
        winRow.observed_at !== null &&
        winRow.remaining_pct !== null &&
        Math.abs(anchor.remaining_pct - winRow.remaining_pct) < 0.01 &&
        !detectWindowRollover(winRow.reset_at, anchor.reset_at) &&
        !(winRow.accounting_started_at && winRow.observed_at < winRow.accounting_started_at) &&
        (calState?.pending_end ?? null) === null &&
        !(await checkUsageAfter(anchor.pool_id, winRow.observed_at))
      ) {
        continue;
      }

      const res = await processAnchorForWindow(
        c.env.DB,
        auth.groupId,
        anchor,
        groupConfig.calibration,
        nowMs,
        {
          deviceId: auth.deviceId,
          tokenHash: auth.tokenHash!,
          clockSkewMs,
          logsFlushedUntil: body.logs_flushed_until,
        },
      );
      if (res.authFailed) {
        authFailed = true;
        break;
      }
      if (res.updated) {
        updatedWindows += 1;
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
      }
      if (res.ignoredOutOfOrder) ignoredOutOfOrder += 1;
    }

    if (authFailed) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }

    if (updatedWindows === 0) {
      const lastSeenMs = auth.lastSeenAt ? parseUtcMs(auth.lastSeenAt) : 0;
      const watermarkAdvanced = body.logs_flushed_until > (auth.logsFlushedUntil ?? '');
      const needsHeartbeat =
        !Number.isFinite(lastSeenMs) ||
        nowMs - lastSeenMs >= 180_000 ||
        (watermarkAdvanced && hasAnyPendingEnd);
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
      }
    } else {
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
