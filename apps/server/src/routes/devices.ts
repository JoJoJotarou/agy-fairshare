import { GROUP_OR_DEVICE_ID_RE } from '@agy-fairshare/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { authenticateAny, randomTokenHex, sha256Hex, verifyCsrf } from '../auth.js';
import { toUtcIso } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  jsonError,
  parseJsonBody,
  rejectRevokedAdminSession,
  requireAdmin,
  resolveMemberBinding,
  resolveTargetGroupId,
  type RouteDeps,
} from '../middleware.js';
import { buildBumpStateVersionStatements } from '../state.js';
import type { AuthContext, DeviceRecord, Env, GroupStatus, MemberStatus } from '../types.js';

const RenameDeviceSchema = z.object({
  device_name: z.string().trim().min(1).max(64, 'device_name must be 1..64 chars'),
});

async function resolveMeDeviceScope(
  c: Context<{ Bindings: Env }>,
  auth: AuthContext,
  missingBindingStatus: 400 | 403,
): Promise<{ ok: true; groupId: string; userId: string } | { ok: false; response: Response }> {
  const requestedGroupId = c.req.query('group_id')?.trim() || null;
  if (requestedGroupId && !GROUP_OR_DEVICE_ID_RE.test(requestedGroupId)) {
    return { ok: false, response: jsonError(c, 400, 'bad_request', 'Invalid group_id format') };
  }
  if (!auth.groupId && !requestedGroupId) {
    return {
      ok: false,
      response: jsonError(
        c,
        missingBindingStatus,
        missingBindingStatus === 400 ? 'bad_request' : 'forbidden',
        'No member profile bound to current session',
      ),
    };
  }
  const groupRes = await resolveTargetGroupId(c.env.DB, auth, requestedGroupId);
  if (!groupRes.ok) {
    return {
      ok: false,
      response: jsonError(c, groupRes.status, groupRes.error, groupRes.message),
    };
  }
  const binding = resolveMemberBinding(auth, groupRes.groupId);
  if (!binding) {
    return {
      ok: false,
      response: jsonError(
        c,
        missingBindingStatus,
        missingBindingStatus === 400 ? 'bad_request' : 'forbidden',
        'No member profile bound to current session',
      ),
    };
  }
  return { ok: true, groupId: binding.groupId, userId: binding.userId };
}

export function createDeviceRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // GET /v1/me/devices
  router.get('/v1/me/devices', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    const requestedGroupId = c.req.query('group_id')?.trim() || null;
    if (requestedGroupId && !GROUP_OR_DEVICE_ID_RE.test(requestedGroupId)) {
      return jsonError(c, 400, 'bad_request', 'Invalid group_id format');
    }
    if (!auth.groupId && !requestedGroupId) {
      return c.json({ devices: [], google_email: null });
    }
    const groupRes = await resolveTargetGroupId(c.env.DB, auth, requestedGroupId);
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const binding = resolveMemberBinding(auth, groupRes.groupId);
    if (!binding) {
      return c.json({ devices: [], google_email: null });
    }

    const [devRes, memberRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT device_id, device_name, user_id, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms
         FROM devices
         WHERE group_id = ? AND user_id = ?
         ORDER BY last_seen_at DESC`,
      )
        .bind(binding.groupId, binding.userId)
        .all<DeviceRecord>(),
      c.env.DB.prepare(`SELECT google_email FROM members WHERE group_id = ? AND user_id = ?`)
        .bind(binding.groupId, binding.userId)
        .first<{ google_email: string | null }>(),
    ]);

    return c.json({
      devices: devRes.results ?? [],
      google_email: memberRow?.google_email ?? null,
    });
  });

  // POST /v1/me/enroll-code
  router.post('/v1/me/enroll-code', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    if (auth.kind !== 'web_session') {
      return jsonError(
        c,
        403,
        'forbidden',
        'Web session required to mint self-service enroll codes',
      );
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }
    const scope = await resolveMeDeviceScope(c, auth, 400);
    if (!scope.ok) return scope.response;

    const member = await c.env.DB.prepare(
      `SELECT m.user_id, m.google_email, m.status, g.status AS group_status
       FROM members m
       JOIN groups g ON g.group_id = m.group_id
       WHERE m.group_id = ? AND m.user_id = ?`,
    )
      .bind(scope.groupId, scope.userId)
      .first<{
        user_id: string;
        google_email: string | null;
        status: MemberStatus;
        group_status: GroupStatus;
      }>();

    if (!member || member.status === 'removed' || member.group_status !== 'active') {
      return jsonError(c, 403, 'forbidden', 'Member is inactive or group archived');
    }

    const enrollCode = `agy_enr_${randomTokenHex(20)}`;
    const enrollCodeExpiresAt = toUtcIso(nowMs + 10 * 60 * 1000); // 10 minutes single-use
    const enrollHash = await sha256Hex(enrollCode);

    await c.env.DB.prepare(
      `INSERT INTO config_kv (group_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)`,
    )
      .bind(
        scope.groupId,
        `enroll:${enrollHash}`,
        JSON.stringify({
          user_id: scope.userId,
          expires_at: enrollCodeExpiresAt,
          created_at: nowIso,
        }),
        nowIso,
      )
      .run();

    return c.json({
      group_id: scope.groupId,
      user_id: scope.userId,
      google_email: member.google_email ?? null,
      enroll_code: enrollCode,
      enroll_code_expires_at: enrollCodeExpiresAt,
    });
  });

  // PATCH /v1/me/devices/:device_id
  router.patch('/v1/me/devices/:device_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    if (auth.kind !== 'web_session') {
      return jsonError(c, 403, 'forbidden', 'Web session required to manage personal devices');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }
    const scope = await resolveMeDeviceScope(c, auth, 403);
    if (!scope.ok) return scope.response;

    const parsed = await parseJsonBody(c, RenameDeviceSchema);
    if (!parsed.ok) return parsed.response;
    const deviceName = parsed.data.device_name;

    const deviceId = c.req.param('device_id');
    const res = await c.env.DB.prepare(
      `UPDATE devices SET device_name = ? WHERE group_id = ? AND user_id = ? AND device_id = ?`,
    )
      .bind(deviceName, scope.groupId, scope.userId, deviceId)
      .run();

    if ((res.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    return c.json({ device_id: deviceId, device_name: deviceName });
  });

  // DELETE /v1/me/devices/:device_id
  router.delete('/v1/me/devices/:device_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    if (auth.kind !== 'web_session') {
      return jsonError(c, 403, 'forbidden', 'Web session required to revoke personal devices');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }
    const scope = await resolveMeDeviceScope(c, auth, 403);
    if (!scope.ok) return scope.response;

    const deviceId = c.req.param('device_id');
    const devExistsSql = ` AND EXISTS (SELECT 1 FROM devices WHERE group_id = ? AND user_id = ? AND device_id = ?)`;
    const devExistsBinds = [scope.groupId, scope.userId, deviceId];
    const batchRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE devices SET status = 'revoked' WHERE group_id = ? AND user_id = ? AND device_id = ?`,
      ).bind(scope.groupId, scope.userId, deviceId),
      ...buildBumpStateVersionStatements(
        c.env.DB,
        scope.groupId,
        nowIso,
        true,
        devExistsSql,
        devExistsBinds,
      ),
    ]);

    if ((batchRes[0]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    return c.json({ device_id: deviceId, status: 'revoked', revoked_at: nowIso });
  });

  // PATCH /v1/admin/devices/:device_id
  router.patch('/v1/admin/devices/:device_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const deviceId = c.req.param('device_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const parsed = await parseJsonBody(c, RenameDeviceSchema);
    if (!parsed.ok) return parsed.response;
    const deviceName = parsed.data.device_name;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const updateIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE devices SET device_name = ? WHERE group_id = ? AND device_id = ?${sessionGuard.sql}`,
      ).bind(deviceName, groupId, deviceId, ...sessionGuard.binds),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[updateIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    return c.json({ device_id: deviceId, device_name: deviceName });
  });

  // POST /v1/admin/devices/:device_id/revoke (canonical single route; DELETE alias removed)
  router.post('/v1/admin/devices/:device_id/revoke', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const deviceId = c.req.param('device_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const devExistsSql = ` AND EXISTS (SELECT 1 FROM devices WHERE group_id = ? AND device_id = ?)`;
    const devExistsBinds = [groupId, deviceId];

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const revokeIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE devices
         SET status = 'revoked'
         WHERE group_id = ? AND device_id = ?${sessionGuard.sql}`,
      ).bind(groupId, deviceId, ...sessionGuard.binds),
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        `${sessionGuard.sql}${devExistsSql}`,
        [...sessionGuard.binds, ...devExistsBinds],
      ),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[revokeIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Device '${deviceId}' not found`);
    }

    return c.json({
      device_id: deviceId,
      status: 'revoked',
      revoked_at: nowIso,
    });
  });

  return router;
}
