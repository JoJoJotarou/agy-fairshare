import {
  OverrideWindowCapInputSchema,
  PoolIdSchema,
  WindowTypeSchema,
} from '@agy-fairshare/shared';
import { Hono, type Context } from 'hono';
import { authenticateAny } from '../auth.js';
import { calibrationKvKey } from '../calibration.js';
import { normalizePlanTier, TIER_PRESETS, toUtcIso } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  isWorkerOperator,
  jsonError,
  parseJsonBody,
  rejectRevokedAdminSession,
  requireAdmin,
  resolveTargetGroupId,
  type RouteDeps,
} from '../middleware.js';
import {
  buildBumpStateVersionStatements,
  buildStateEtag,
  type CachedGroupState,
  getOrComputeBreakdown,
  getOrComputeGroupState,
  projectUserState,
} from '../state.js';
import type {
  AuthContext,
  Env,
  FamilyMemberPoolRow,
  PoolId,
  QuotaWindowRecord,
  WindowType,
} from '../types.js';

async function applyWindowOverride(
  c: Context<{ Bindings: Env }>,
  auth: AuthContext,
  groupId: string,
  poolId: PoolId,
  windowType: WindowType,
  opts: {
    capUsd?: number;
    resetAccountingNow?: boolean;
    triggerAutoRecalibrate?: boolean;
  },
  nowIso: string,
) {
  const setClauses: string[] = [];
  const setBinds: unknown[] = [];

  if (opts.capUsd !== undefined) {
    if (typeof opts.capUsd !== 'number' || !Number.isFinite(opts.capUsd) || opts.capUsd <= 0) {
      return jsonError(c, 400, 'bad_request', 'cap_usd must be > 0');
    }
    setClauses.push(`cap_usd = ?`, `cap_source = 'admin_override'`);
    setBinds.push(opts.capUsd);
  }

  if (opts.triggerAutoRecalibrate) {
    if (opts.capUsd === undefined) {
      const gRow = await c.env.DB.prepare(`SELECT plan_tier FROM groups WHERE group_id = ?`)
        .bind(groupId)
        .first<{ plan_tier: string }>();
      const presetCap = TIER_PRESETS[normalizePlanTier(gRow?.plan_tier)][poolId][windowType];
      setClauses.push(`cap_usd = ?`, `cap_source = 'preset'`);
      setBinds.push(presetCap);
    } else {
      setClauses[setClauses.indexOf(`cap_source = 'admin_override'`)] = `cap_source = 'preset'`;
    }
  }

  if (opts.resetAccountingNow) {
    setClauses.push(`accounting_started_at = ?`);
    setBinds.push(nowIso);
  }

  setClauses.push(`updated_at = ?`);
  setBinds.push(nowIso);

  const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, auth, nowIso);
  const sessionGuard = buildAdminSessionGuardClause(auth, nowIso);
  const winExistsSql = ` AND EXISTS (SELECT 1 FROM quota_windows WHERE group_id = ? AND pool_id = ? AND window_type = ?)`;
  const winExistsBinds = [groupId, poolId, windowType];

  const stmts: D1PreparedStatement[] = [];
  if (sessionVerify) stmts.push(sessionVerify);

  const updateIdx = stmts.length;
  stmts.push(
    c.env.DB.prepare(
      `UPDATE quota_windows
       SET ${setClauses.join(', ')}
       WHERE group_id = ? AND pool_id = ? AND window_type = ?${sessionGuard.sql}`,
    ).bind(...setBinds, groupId, poolId, windowType, ...sessionGuard.binds),
  );

  // Wipe residual calibration samples whenever cap_source changes (admin_override or recalibrate)
  if (opts.capUsd !== undefined || opts.triggerAutoRecalibrate) {
    stmts.push(
      c.env.DB.prepare(
        `DELETE FROM config_kv WHERE group_id = ? AND key = ?${sessionGuard.sql}${winExistsSql}`,
      ).bind(
        groupId,
        calibrationKvKey(poolId, windowType),
        ...sessionGuard.binds,
        ...winExistsBinds,
      ),
    );
  }

  stmts.push(
    ...buildBumpStateVersionStatements(
      c.env.DB,
      groupId,
      nowIso,
      true,
      `${sessionGuard.sql}${winExistsSql}`,
      [...sessionGuard.binds, ...winExistsBinds],
    ),
    c.env.DB.prepare(
      `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
    ).bind(groupId),
    c.env.DB.prepare(
      `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
       FROM quota_windows
       WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
    ).bind(groupId, poolId, windowType),
  );

  const batchRes = await c.env.DB.batch(stmts);
  if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
    return rejectRevokedAdminSession(c, nowIso);
  }
  if ((batchRes[updateIdx]?.meta?.changes ?? 0) === 0) {
    return jsonError(c, 404, 'not_found', `Window ${poolId}/${windowType} not found`);
  }

  const verRow =
    (batchRes[batchRes.length - 2]?.results?.[0] as { v?: number } | undefined) ?? undefined;
  const updated = batchRes[batchRes.length - 1]?.results?.[0] as QuotaWindowRecord | undefined;

  return c.json({
    window: updated!,
    state_version: Number(verRow?.v ?? 1),
  });
}

async function resolveDefaultTargetUserId(
  db: D1Database,
  groupId: string,
  auth: AuthContext,
  cached: CachedGroupState,
): Promise<string | null> {
  if (!isWorkerOperator(auth)) {
    return auth.userId && cached.per_user[auth.userId] ? auth.userId : null;
  }

  let adminUserId = cached.admin_user_id;
  if (adminUserId === undefined) {
    const adminRow = await db
      .prepare(
        `SELECT user_id FROM members
         WHERE group_id = ? AND role = 'admin' AND status = 'active'
         ORDER BY joined_at ASC, user_id ASC
         LIMIT 1`,
      )
      .bind(groupId)
      .first<{ user_id: string }>();
    adminUserId = adminRow?.user_id ?? null;
  }
  if (adminUserId && cached.per_user[adminUserId]) {
    return adminUserId;
  }

  const firstActive =
    cached.members_online.find((m) => m.status === 'active') ?? cached.members_online[0];
  return firstActive?.user_id ?? null;
}

export function createWindowRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // GET /v1/state (boundary-aware ETag + 304, group cache, admin ?user_id / ?group_id)
  router.get('/v1/state', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const requestedUserId = c.req.query('user_id')?.trim() || null;
    if (requestedUserId && auth.role !== 'admin' && requestedUserId !== auth.userId) {
      return jsonError(c, 403, 'forbidden', 'Non-admin cannot query another user_id');
    }

    const cached = await getOrComputeGroupState(c.env.DB, groupId, nowMs);
    if (!cached) {
      return jsonError(c, 404, 'not_found', `Active group '${groupId}' not found`);
    }

    const targetUserId = requestedUserId
      ? requestedUserId
      : await resolveDefaultTargetUserId(c.env.DB, groupId, auth, cached);

    if (!targetUserId || !cached.per_user[targetUserId]) {
      return jsonError(
        c,
        404,
        'not_found',
        requestedUserId
          ? `Member '${requestedUserId}' not found in group '${groupId}'`
          : `No members found in group '${groupId}'`,
      );
    }

    let memberEmail = cached.member_emails?.[targetUserId] ?? null;
    if (cached.member_emails === undefined) {
      const memberEmailRow = await c.env.DB.prepare(
        `SELECT google_email FROM members WHERE group_id = ? AND user_id = ?`,
      )
        .bind(groupId, targetUserId)
        .first<{ google_email: string | null }>();
      memberEmail = memberEmailRow?.google_email ?? null;
    }
    if (memberEmail) {
      c.header('X-Fairshare-Member-Email', memberEmail);
    }

    const etag = buildStateEtag(targetUserId, cached);
    c.header('ETag', etag);
    c.header('Cache-Control', 'private, no-cache');
    c.header('Vary', 'Authorization, Cookie');

    const ifNoneMatch = c.req.header('if-none-match')?.trim();
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304);
    }

    const payload = projectUserState(cached, targetUserId)!;
    return c.json(payload);
  });

  // GET /v1/dashboard (Web Dashboard view: state + all family member rows from same cache)
  router.get('/v1/dashboard', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const cached = await getOrComputeGroupState(c.env.DB, groupId, nowMs);
    if (!cached) {
      return jsonError(c, 404, 'not_found', `Active group '${groupId}' not found`);
    }

    const targetUserId = await resolveDefaultTargetUserId(c.env.DB, groupId, auth, cached);
    if (!targetUserId || !cached.per_user[targetUserId]) {
      return c.json({
        empty_members: true,
        group_id: cached.group_id,
        group_name: cached.group_name,
        state: null,
        member_rows: { gemini: [], '3p': [] },
      });
    }

    const etag = `W/"dash-${cached.group_id}-${targetUserId}-v${cached.state_version}-${cached.computed_at}-${cached.valid_until}"`;
    c.header('ETag', etag);
    c.header('Cache-Control', 'private, no-cache');
    c.header('Vary', 'Authorization, Cookie');

    const ifNoneMatch = c.req.header('if-none-match')?.trim();
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304);
    }

    const state = projectUserState(cached, targetUserId)!;
    const memberRows: Record<PoolId, FamilyMemberPoolRow[]> = { gemini: [], '3p': [] };

    for (const poolId of ['gemini', '3p'] as const) {
      for (const m of cached.members_online) {
        const entry = cached.per_user[m.user_id];
        if (!entry) continue;
        const p = entry.pools[poolId];
        if (m.status === 'removed' && p.w5h.user_quota_usd <= 0 && p.w7d.user_quota_usd <= 0) {
          continue;
        }
        memberRows[poolId].push({
          user_id: m.user_id,
          display_name: m.display_name,
          member_status: m.status,
          w5h: p.w5h,
          w7d: p.w7d,
          member_7d_exhausted: p.member_7d_exhausted,
        });
      }
    }

    return c.json({ state, member_rows: memberRows });
  });

  // GET /v1/breakdown (visible to ALL authenticated members; Cache-Control: no-store set by middleware)
  router.get('/v1/breakdown', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    const breakdown = await getOrComputeBreakdown(c.env.DB, groupRes.groupId, nowMs);
    if (!breakdown) {
      return jsonError(c, 404, 'not_found', `Active group '${groupRes.groupId}' not found`);
    }

    return c.json(breakdown);
  });

  // POST /v1/admin/windows/override
  router.post('/v1/admin/windows/override', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c, OverrideWindowCapInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      body.pool_id,
      body.window_type,
      {
        capUsd: body.cap_usd,
        resetAccountingNow: body.reset_accounting_now === true,
        triggerAutoRecalibrate: body.trigger_auto_recalibrate === true,
      },
      nowIso,
    );
  });

  // POST /v1/admin/windows/:pool/:win/reset
  router.post('/v1/admin/windows/:pool/:win/reset', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const poolParsed = PoolIdSchema.safeParse(c.req.param('pool'));
    const winParsed = WindowTypeSchema.safeParse(c.req.param('win'));
    if (!poolParsed.success || !winParsed.success) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool or window');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      poolParsed.data,
      winParsed.data,
      { resetAccountingNow: true },
      nowIso,
    );
  });

  // POST /v1/admin/windows/:pool/:win/recalibrate
  router.post('/v1/admin/windows/:pool/:win/recalibrate', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const poolParsed = PoolIdSchema.safeParse(c.req.param('pool'));
    const winParsed = WindowTypeSchema.safeParse(c.req.param('win'));
    if (!poolParsed.success || !winParsed.success) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool or window');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      poolParsed.data,
      winParsed.data,
      { triggerAutoRecalibrate: true },
      nowIso,
    );
  });

  return router;
}
