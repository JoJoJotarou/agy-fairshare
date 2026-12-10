import {
  CreateGroupInputSchema,
  UpdateGroupInputSchema,
  UpdateSharesInputSchema,
} from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateAny } from '../auth.js';
import {
  SQL_GROUPS_LIST_OPERATOR_ACTIVE,
  SQL_GROUPS_LIST_OPERATOR_ALL,
  sqlPlaceholders,
} from '../db/queries.js';
import {
  normalizeGoogleEmail,
  normalizePlanTier,
  round2,
  round4,
  stripHollowFairnessFields,
  toUtcIso,
  validateGroupConfig,
} from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  buildPresetCapSyncStatements,
  generateGroupId,
  generateUserId,
  isUniqueConstraintError,
  isWorkerOperator,
  jsonError,
  parseJsonBody,
  rejectRevokedAdminSession,
  requireAdmin,
  resolveTargetGroupId,
  toMemberRecordsWithNormalizedShares,
  type RouteDeps,
} from '../middleware.js';
import {
  mergeNotifiersConfig,
  redactGroupConfigForClient,
  validateNotifierConfigForGroup,
} from '../notify.js';
import {
  buildBumpStateVersionStatements,
  buildInitGroupStatements,
  getGlobalModelRates,
  getGroupConfig,
} from '../state.js';
import type {
  Env,
  GroupConfig,
  GroupStatus,
  GroupSummary,
  MemberDbRow,
  MemberRole,
  MeProfile,
  PlanTier,
  ShareMode,
} from '../types.js';

export const SQL_SHARES_EQUAL_UPDATE = `UPDATE members SET share_weight = CASE WHEN status = 'active' THEN 1.0 ELSE 0.0 END WHERE group_id = ?`;
export const SQL_SHARES_CUSTOM_ACTIVE_UPDATE = `UPDATE members SET share_weight = ? WHERE group_id = ? AND user_id = ? AND status = 'active'`;
export const SQL_SHARES_CUSTOM_INACTIVE_UPDATE = `UPDATE members SET share_weight = 0.0 WHERE group_id = ? AND status != 'active'`;

export function buildSharesSnapshotGuard(
  groupId: string,
  expectedActiveIds: string[],
): { sql: string; binds: unknown[] } {
  if (expectedActiveIds.length === 0) {
    return {
      sql: ` AND (SELECT COUNT(*) FROM members WHERE group_id = ? AND status = 'active') = 0`,
      binds: [groupId],
    };
  }
  const placeholders = sqlPlaceholders(expectedActiveIds.length);
  return {
    sql: ` AND (SELECT COUNT(*) FROM members WHERE group_id = ? AND status = 'active') = ? AND (SELECT COUNT(*) FROM members WHERE group_id = ? AND status = 'active' AND user_id IN (${placeholders})) = ?`,
    binds: [
      groupId,
      expectedActiveIds.length,
      groupId,
      ...expectedActiveIds,
      expectedActiveIds.length,
    ],
  };
}

export function createGroupRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // GET /v1/groups
  router.get('/v1/groups', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groups: GroupSummary[] = [];
    const includeArchived = c.req.query('include_archived') === '1';
    const isOperator = isWorkerOperator(auth);

    if (isOperator) {
      const sql = includeArchived ? SQL_GROUPS_LIST_OPERATOR_ALL : SQL_GROUPS_LIST_OPERATOR_ACTIVE;
      const res = await c.env.DB.prepare(sql).all<{
        group_id: string;
        group_name: string;
        plan_tier: string;
        status: GroupStatus;
        member_count: number;
        device_count: number;
        group_config_json: string | null;
      }>();

      for (const r of res.results ?? []) {
        let groupTimezone = 'Asia/Shanghai';
        let shareMode: ShareMode = 'equal';
        if (r.group_config_json) {
          try {
            const parsedCfg = JSON.parse(r.group_config_json) as Partial<GroupConfig>;
            if (parsedCfg.group_timezone) groupTimezone = parsedCfg.group_timezone;
            if (parsedCfg.share_mode === 'custom' || parsedCfg.share_mode === 'equal') {
              shareMode = parsedCfg.share_mode;
            }
          } catch {
            // ignore malformed JSON
          }
        }
        groups.push({
          group_id: r.group_id,
          group_name: r.group_name,
          plan_tier: normalizePlanTier(r.plan_tier),
          status: r.status,
          group_timezone: groupTimezone,
          share_mode: shareMode,
          member_count: Number(r.member_count ?? 0),
          device_count: Number(r.device_count ?? 0),
          role: 'admin',
        });
      }
    } else if (auth.groupId) {
      const row = await c.env.DB.prepare(
        `SELECT g.group_id, g.name AS group_name, g.plan_tier, g.status,
                COUNT(DISTINCT CASE WHEN m.status != 'removed' THEN m.user_id END) AS member_count,
                COUNT(DISTINCT CASE WHEN d.status = 'active' THEN d.device_id END) AS device_count
         FROM groups g
         LEFT JOIN members m ON m.group_id = g.group_id
         LEFT JOIN devices d ON d.group_id = g.group_id
         WHERE g.group_id = ? AND g.status = 'active'
         GROUP BY g.group_id, g.name, g.plan_tier, g.status`,
      )
        .bind(auth.groupId)
        .first<{
          group_id: string;
          group_name: string;
          plan_tier: string;
          status: GroupStatus;
          member_count: number;
          device_count: number;
        }>();

      if (row) {
        const planTier = normalizePlanTier(row.plan_tier);
        const cfg = await getGroupConfig(c.env.DB, row.group_id, {
          name: row.group_name,
          plan_tier: planTier,
        });
        groups.push({
          group_id: row.group_id,
          group_name: row.group_name,
          plan_tier: planTier,
          status: row.status,
          group_timezone: cfg.group_timezone,
          share_mode: cfg.share_mode,
          member_count: Number(row.member_count ?? 0),
          device_count: Number(row.device_count ?? 0),
          role: auth.role,
        });
      }
    }

    let me: MeProfile = {
      user_id: auth.userId,
      display_name: isOperator ? '管理员' : null,
      google_email: null,
      group_id: auth.groupId,
      role: isOperator ? 'admin' : auth.role,
      is_operator: isOperator,
    };

    if (!isOperator && auth.groupId && auth.userId) {
      const memberInfo = await c.env.DB.prepare(
        `SELECT display_name, google_email, role FROM members WHERE group_id = ? AND user_id = ?`,
      )
        .bind(auth.groupId, auth.userId)
        .first<{ display_name: string; google_email: string | null; role: MemberRole }>();
      if (memberInfo) {
        me = {
          user_id: auth.userId,
          display_name: memberInfo.display_name,
          google_email: memberInfo.google_email ?? null,
          group_id: auth.groupId,
          role: memberInfo.role,
          is_operator: false,
        };
      }
    }

    return c.json({ groups, is_operator: isOperator, me });
  });

  // POST /v1/admin/groups
  router.post('/v1/admin/groups', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    if (!isWorkerOperator(guard.auth)) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Worker-wide operator authentication required to create family groups',
      );
    }

    const parsed = await parseJsonBody(c, CreateGroupInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const groupId =
      body.group_id && body.group_id.trim() !== '' ? body.group_id.trim() : generateGroupId();
    const groupName = (body.name ?? body.group_name ?? '').trim();
    const planTier: PlanTier = body.plan_tier ?? 'ultra_20x';
    const groupTimezone = body.group_timezone ?? 'Asia/Shanghai';

    const im = body.initial_member;
    const emailCheck = normalizeGoogleEmail(im.google_email);
    if (!emailCheck.ok) {
      return jsonError(c, 400, 'bad_request', emailCheck.message);
    }
    const uid = im.user_id && im.user_id.trim() !== '' ? im.user_id.trim() : generateUserId();
    const initStatus = im.status ?? 'active';
    const initMember = {
      user_id: uid,
      display_name: im.display_name,
      google_email: emailCheck.value,
      role: 'admin' as const,
      status: initStatus,
      share_weight: initStatus === 'paused' ? 0.0 : 1.0,
    };

    const existing = await c.env.DB.prepare(`SELECT group_id FROM groups WHERE group_id = ?`)
      .bind(groupId)
      .first<{ group_id: string }>();
    if (existing) {
      return jsonError(c, 409, 'conflict', `Group '${groupId}' already exists`);
    }

    const globalRates = await getGlobalModelRates(c.env.DB);
    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    stmts.push(
      ...buildInitGroupStatements(
        c.env.DB,
        groupId,
        groupName,
        planTier,
        nowIso,
        groupTimezone,
        sessionGuard.sql,
        sessionGuard.binds,
        globalRates,
      ),
    );

    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO members (
           group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${sessionGuard.sql}`,
      ).bind(
        groupId,
        initMember.user_id,
        initMember.display_name,
        initMember.google_email,
        initMember.role,
        initMember.status,
        initMember.share_weight,
        nowIso,
        nowIso,
        ...sessionGuard.binds,
      ),
    );

    let results: D1Result[];
    try {
      results = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(c, 409, 'conflict', `Group '${groupId}' already exists`);
      }
      throw err;
    }
    if (sessionVerify && (results[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.json(
      {
        group: {
          group_id: groupId,
          group_name: groupName,
          plan_tier: planTier,
          status: 'active',
          group_timezone: groupTimezone,
          share_mode: 'equal',
          member_count: 1,
          device_count: 0,
          role: 'admin',
        } satisfies GroupSummary,
      },
      201,
    );
  });

  // PATCH /v1/admin/groups/:group_id
  router.patch('/v1/admin/groups/:group_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const groupId = c.req.param('group_id');
    const isOperator = isWorkerOperator(guard.auth);
    if (!isOperator && guard.auth.groupId !== groupId) {
      return jsonError(c, 403, 'forbidden', 'Cannot modify another family group');
    }

    const existingGroup = await c.env.DB.prepare(
      `SELECT group_id, name, plan_tier, status, created_at FROM groups WHERE group_id = ?`,
    )
      .bind(groupId)
      .first<{
        group_id: string;
        name: string;
        plan_tier: string;
        status: GroupStatus;
        created_at: string;
      }>();
    if (!existingGroup) {
      return jsonError(c, 404, 'not_found', `Group '${groupId}' not found`);
    }
    if (!isOperator && existingGroup.status !== 'active') {
      return jsonError(c, 403, 'forbidden', 'Only operator can modify an archived group');
    }

    const parsed = await parseJsonBody(c, UpdateGroupInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const nextName = (body.name ?? body.group_name ?? existingGroup.name).trim();
    const existingNormalizedTier = normalizePlanTier(existingGroup.plan_tier);
    const nextTier: PlanTier = body.plan_tier ?? existingNormalizedTier;
    const nextStatus: GroupStatus = body.status ?? existingGroup.status;

    if (!isOperator && nextStatus !== existingGroup.status) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Operator authentication required to archive or restore family groups',
      );
    }

    const currentCfg = await getGroupConfig(c.env.DB, groupId, existingGroup);
    const mergedNotifiers = body.notifiers
      ? mergeNotifiersConfig(currentCfg.notifiers, body.notifiers)
      : currentCfg.notifiers;
    const incomingFairness = body.fairness
      ? stripHollowFairnessFields(body.fairness as Record<string, unknown>)
      : undefined;
    const nextCfg: GroupConfig = {
      ...currentCfg,
      group_name: nextName,
      plan_tier: nextTier,
      group_timezone: body.group_timezone ?? currentCfg.group_timezone,
      share_mode: body.share_mode ?? currentCfg.share_mode ?? 'equal',
      retention_days: body.retention_days ?? currentCfg.retention_days,
      fairness: incomingFairness
        ? { ...currentCfg.fairness, ...incomingFairness }
        : currentCfg.fairness,
      notifiers: mergedNotifiers,
    };

    const cfgCheck = validateGroupConfig(nextCfg);
    if (!cfgCheck.ok) {
      return jsonError(c, 400, 'bad_request', cfgCheck.message);
    }
    if (incomingFairness) {
      if (Array.isArray(incomingFairness.pool_low_thresholds_pct)) {
        const normalized = [...(cfgCheck.value.fairness.pool_low_thresholds_pct ?? [])].sort(
          (a, b) => b - a,
        );
        cfgCheck.value.fairness.pool_low_thresholds_pct = normalized;
        cfgCheck.value.fairness.pool_low_pct = normalized[0] ?? 0;
      } else if (typeof incomingFairness.pool_low_pct === 'number') {
        const rounded = Math.round(incomingFairness.pool_low_pct);
        cfgCheck.value.fairness.pool_low_pct = rounded;
        cfgCheck.value.fairness.pool_low_thresholds_pct = rounded > 0 ? [rounded] : [];
      }
    }
    const notifierCheck = validateNotifierConfigForGroup(groupId, cfgCheck.value.notifiers, c.env);
    if (!notifierCheck.ok) {
      return jsonError(c, notifierCheck.status, notifierCheck.error, notifierCheck.message);
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      c.env.DB.prepare(
        `UPDATE groups SET name = ?, plan_tier = ?, status = ? WHERE group_id = ?${sessionGuard.sql}`,
      ).bind(nextName, nextTier, nextStatus, groupId, ...sessionGuard.binds),
      c.env.DB.prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'group_config', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${sessionGuard.sql}
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).bind(groupId, JSON.stringify(cfgCheck.value), nowIso, ...sessionGuard.binds),
    );

    if (nextTier !== existingNormalizedTier) {
      stmts.push(
        ...buildPresetCapSyncStatements(
          c.env.DB,
          groupId,
          nextTier,
          nowIso,
          sessionGuard.sql,
          sessionGuard.binds,
        ),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        sessionGuard.sql,
        sessionGuard.binds,
      ),
    );

    if (nextStatus === 'archived') {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE web_sessions SET group_id = NULL, user_id = NULL
           WHERE group_id = ? AND auth_method = 'admin_token'${sessionGuard.sql}`,
        ).bind(groupId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND auth_method = 'member_link'${sessionGuard.sql}`,
        ).bind(groupId, ...sessionGuard.binds),
      );
    }

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.json({
      group: {
        group_id: groupId,
        group_name: nextName,
        plan_tier: nextTier,
        status: nextStatus,
        group_timezone: cfgCheck.value.group_timezone,
        share_mode: cfgCheck.value.share_mode ?? 'equal',
      },
      group_config: redactGroupConfigForClient(cfgCheck.value),
    });
  });

  // DELETE /v1/admin/groups/:group_id
  router.delete('/v1/admin/groups/:group_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    if (!isWorkerOperator(guard.auth)) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Operator authentication required to delete family groups',
      );
    }

    const groupId = c.req.param('group_id');
    const existingGroup = await c.env.DB.prepare(`SELECT group_id FROM groups WHERE group_id = ?`)
      .bind(groupId)
      .first<{ group_id: string }>();
    if (!existingGroup) {
      return jsonError(c, 404, 'not_found', `Group '${groupId}' not found`);
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      c.env.DB.prepare(
        `UPDATE web_sessions SET group_id = NULL, user_id = NULL
         WHERE group_id = ? AND auth_method = 'admin_token'${sessionGuard.sql}`,
      ).bind(groupId, ...sessionGuard.binds),
      c.env.DB.prepare(`DELETE FROM web_sessions WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM usage_segments WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM usage_rollups WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM devices WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM members WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM quota_windows WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM config_kv WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
      c.env.DB.prepare(`DELETE FROM groups WHERE group_id = ?${sessionGuard.sql}`).bind(
        groupId,
        ...sessionGuard.binds,
      ),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.body(null, 204);
  });

  // PUT /v1/admin/groups/:group_id/shares
  router.put('/v1/admin/groups/:group_id/shares', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const groupId = c.req.param('group_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, groupId);
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    const parsed = await parseJsonBody(c, UpdateSharesInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const currentCfg = await getGroupConfig(c.env.DB, groupId);
    const nextCfg: GroupConfig = { ...currentCfg, share_mode: body.mode };

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    if (body.mode === 'equal') {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, 'group_config', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(groupId, JSON.stringify(nextCfg), nowIso, ...sessionGuard.binds),
        c.env.DB.prepare(`${SQL_SHARES_EQUAL_UPDATE}${sessionGuard.sql}`).bind(
          groupId,
          ...sessionGuard.binds,
        ),
        ...buildBumpStateVersionStatements(
          c.env.DB,
          groupId,
          nowIso,
          true,
          sessionGuard.sql,
          sessionGuard.binds,
        ),
      );

      const batchRes = await c.env.DB.batch(stmts);
      if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
        return rejectRevokedAdminSession(c, nowIso);
      }
    } else {
      const membersRes = await c.env.DB.prepare(
        `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
         FROM members
         WHERE group_id = ?
         ORDER BY joined_at ASC, user_id ASC`,
      )
        .bind(groupId)
        .all<MemberDbRow>();
      const allMembers = membersRes.results ?? [];
      const activeMembers = allMembers.filter((m) => m.status === 'active');

      const nextWeights = new Map<string, number>();
      const inputMap = new Map<string, number>();
      for (const entry of body.shares) {
        inputMap.set(entry.user_id, entry.percent);
      }

      if (activeMembers.length > 0) {
        let sumPct = 0;
        let positiveCount = 0;
        for (const m of activeMembers) {
          const pct = inputMap.get(m.user_id);
          if (pct === undefined) {
            return jsonError(
              c,
              400,
              'bad_request',
              `Missing share percent for active member '${m.user_id}'`,
            );
          }
          sumPct += pct;
          if (pct > 0) positiveCount += 1;
        }
        if (positiveCount === 0) {
          return jsonError(
            c,
            400,
            'bad_request',
            'At least one active member must have share > 0%',
          );
        }
        if (Math.abs(sumPct - 100) > 0.15) {
          return jsonError(
            c,
            400,
            'bad_request',
            `Active member shares must sum to 100% (got ${round2(sumPct)}%)`,
          );
        }
        for (const m of activeMembers) {
          const pct = inputMap.get(m.user_id) ?? 0;
          nextWeights.set(m.user_id, round4(pct / sumPct));
        }
      }

      const sharesSnapshotGuard = buildSharesSnapshotGuard(
        groupId,
        activeMembers.map((m) => m.user_id),
      );
      const combinedGuardSql = `${sessionGuard.sql}${sharesSnapshotGuard.sql}`;
      const combinedGuardBinds = [...sessionGuard.binds, ...sharesSnapshotGuard.binds];

      const configUpdateIdx = stmts.length;
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, 'group_config', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${combinedGuardSql}
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(groupId, JSON.stringify(nextCfg), nowIso, ...combinedGuardBinds),
      );

      for (const [uid, weight] of nextWeights.entries()) {
        stmts.push(
          c.env.DB.prepare(`${SQL_SHARES_CUSTOM_ACTIVE_UPDATE}${combinedGuardSql}`).bind(
            weight,
            groupId,
            uid,
            ...combinedGuardBinds,
          ),
        );
      }
      stmts.push(
        c.env.DB.prepare(`${SQL_SHARES_CUSTOM_INACTIVE_UPDATE}${combinedGuardSql}`).bind(
          groupId,
          ...combinedGuardBinds,
        ),
        ...buildBumpStateVersionStatements(
          c.env.DB,
          groupId,
          nowIso,
          true,
          combinedGuardSql,
          combinedGuardBinds,
        ),
      );

      const batchRes = await c.env.DB.batch(stmts);
      if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
        return rejectRevokedAdminSession(c, nowIso);
      }
      if ((batchRes[configUpdateIdx]?.meta?.changes ?? 0) === 0) {
        return jsonError(
          c,
          409,
          'conflict',
          'Active members changed while saving shares; refresh and retry',
        );
      }
    }

    const updatedRes = await c.env.DB.prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ?
       ORDER BY joined_at ASC, user_id ASC`,
    )
      .bind(groupId)
      .all<MemberDbRow>();

    return c.json({
      share_mode: body.mode,
      members: toMemberRecordsWithNormalizedShares(updatedRes.results ?? []),
    });
  });

  return router;
}
