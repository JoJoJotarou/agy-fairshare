import { QuotaAnchorBatchRequestSchema } from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateDevice, extractBearerToken } from '../auth.js';
import { processAnchorForWindow } from '../calibration.js';
import { DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL } from '../db/queries.js';
import { parseUtcMs, toUtcIso } from '../defaults.js';
import {
  jsonError,
  MAX_FUTURE_WATERMARK_MS,
  parseJsonBody,
  type RouteDeps,
} from '../middleware.js';
import { runPoolLowAlerts } from '../notify.js';
import { buildBumpStateVersionStatements, getGroupConfig } from '../state.js';
import type { Env, PoolId } from '../types.js';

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

    // Atomically verify active device/member/group, record logs_flushed_until, and fetch clock_skew_ms
    const devUpdate = await c.env.DB.prepare(
      `UPDATE devices
       SET last_seen_at = ?,
           logs_flushed_until = CASE WHEN ? > logs_flushed_until THEN ? ELSE logs_flushed_until END
       WHERE group_id = ? AND device_id = ? AND token_hash = ? AND status = 'active'${DEVICE_ROW_ACTIVE_MEMBER_GUARD_SQL}
       RETURNING clock_skew_ms`,
    )
      .bind(
        nowIso,
        body.logs_flushed_until,
        body.logs_flushed_until,
        auth.groupId,
        auth.deviceId,
        auth.tokenHash!,
      )
      .run<{ clock_skew_ms: number }>();

    if ((devUpdate.meta?.changes ?? 0) === 0) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }
    const clockSkewMs = Number(devUpdate.results?.[0]?.clock_skew_ms ?? 0);

    const groupConfig = await getGroupConfig(c.env.DB, auth.groupId);

    let updatedWindows = 0;
    let updated7d = false;
    let ignoredOutOfOrder = 0;
    let authFailed = false;
    const updatedPools = new Set<PoolId>();

    for (const anchor of body.anchors) {
      const res = await processAnchorForWindow(
        c.env.DB,
        auth.groupId,
        anchor,
        groupConfig.calibration,
        nowMs,
        { deviceId: auth.deviceId, tokenHash: auth.tokenHash!, clockSkewMs },
      );
      if (res.authFailed) {
        authFailed = true;
        break;
      }
      if (res.updated) {
        updatedWindows += 1;
        if (anchor.window_type === '7d') updated7d = true;
        updatedPools.add(anchor.pool_id);
      }
      if (res.ignoredOutOfOrder) ignoredOutOfOrder += 1;
    }

    if (authFailed) {
      return jsonError(c, 401, 'unauthorized', 'Device revoked, member removed, or group archived');
    }

    if (updatedWindows > 0) {
      await c.env.DB.batch(
        buildBumpStateVersionStatements(
          c.env.DB,
          auth.groupId,
          nowIso,
          updated7d ? true : 'state_only',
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
