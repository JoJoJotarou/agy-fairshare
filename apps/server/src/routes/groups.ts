import {
  CreateGroupInputSchema,
  OPERATOR_PERSON_ID,
  UpdateGroupInputSchema,
  UpdateSharesInputSchema,
} from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateAny } from '../auth.js';
import {
  buildActiveEmailExclusivityGuard,
  buildGroupRestoreEmailGuard,
  buildPersonEmailOwnershipGuard,
  SQL_ACTIVE_EMAIL_CONFLICT,
  SQL_GROUP_MEMBERS_WITH_PERSON,
  SQL_GROUP_RESTORE_EMAIL_CONFLICT,
  SQL_GROUP_SUMMARY_BY_ID,
  SQL_GROUPS_LIST_OPERATOR_ACTIVE,
  SQL_GROUPS_LIST_OPERATOR_ALL,
  SQL_PERSON_BY_ID,
  SQL_PERSON_EMAIL_OWNER,
  SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP,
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
  resolveMemberBinding,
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
import { buildSingleAdminCleanupStatements } from './members.js';
import { hydrateMeProfile } from './profile.js';
import type {
  Env,
  GroupConfig,
  GroupStatus,
  GroupSummary,
  MemberDbRow,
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

function parseShareModeFromConfigJson(rawJson: string | null | undefined): ShareMode {
  if (!rawJson) return 'equal';
  try {
    const parsedCfg = JSON.parse(rawJson) as Partial<GroupConfig>;
    if (parsedCfg.share_mode === 'custom' || parsedCfg.share_mode === 'equal') {
      return parsedCfg.share_mode;
    }
  } catch {
    // ignore malformed JSON
  }
  return 'equal';
}

interface GroupSummaryRow {
  group_id: string;
  group_name: string;
  plan_tier: string;
  status: GroupStatus;
  member_count: number;
  device_count: number;
  group_config_json: string | null;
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
    const rawGroupId = c.req.query('group_id')?.trim() || null;
    const isOperator = isWorkerOperator(auth);

    if (isOperator) {
      const sql = includeArchived ? SQL_GROUPS_LIST_OPERATOR_ALL : SQL_GROUPS_LIST_OPERATOR_ACTIVE;
      const res = await c.env.DB.prepare(sql).all<GroupSummaryRow>();

      for (const r of res.results ?? []) {
        groups.push({
          group_id: r.group_id,
          group_name: r.group_name,
          plan_tier: normalizePlanTier(r.plan_tier),
          status: r.status,
          share_mode: parseShareModeFromConfigJson(r.group_config_json),
          member_count: Number(r.member_count ?? 0),
          device_count: Number(r.device_count ?? 0),
          role: 'admin',
        });
      }
    } else {
      const bindings =
        auth.memberships && auth.memberships.length > 0
          ? auth.memberships
          : auth.groupId && auth.userId
            ? [
                {
                  groupId: auth.groupId,
                  userId: auth.userId,
                  role: auth.role,
                  memberStatus: auth.memberStatus ?? ('active' as const),
                },
              ]
            : [];
      if (bindings.length > 0) {
        const batchRes = await c.env.DB.batch(
          bindings.map((b) => c.env.DB.prepare(SQL_GROUP_SUMMARY_BY_ID).bind(b.groupId)),
        );
        for (let i = 0; i < bindings.length; i++) {
          const binding = bindings[i]!;
          const row = (batchRes[i]?.results?.[0] as GroupSummaryRow | undefined) ?? null;
          if (!row) continue;
          groups.push({
            group_id: row.group_id,
            group_name: row.group_name,
            plan_tier: normalizePlanTier(row.plan_tier),
            status: row.status,
            share_mode: parseShareModeFromConfigJson(row.group_config_json),
            member_count: Number(row.member_count ?? 0),
            device_count: Number(row.device_count ?? 0),
            role: binding.role,
          });
        }
      }
    }

    const profileGroupId = isOperator
      ? rawGroupId
      : rawGroupId && resolveMemberBinding(auth, rawGroupId)
        ? rawGroupId
        : null;
    const { profile: me } = await hydrateMeProfile(c.env.DB, auth, profileGroupId);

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

    const im = body.initial_member;
    const emailCheck = normalizeGoogleEmail(im.google_email);
    if (!emailCheck.ok) {
      return jsonError(c, 400, 'bad_request', emailCheck.message);
    }
    const uid = im.user_id && im.user_id.trim() !== '' ? im.user_id.trim() : generateUserId();
    const initStatus = im.status ?? 'active';
    const targetPersonId =
      im.person_id && im.person_id.trim() !== '' ? im.person_id.trim() : OPERATOR_PERSON_ID;

    if (targetPersonId === OPERATOR_PERSON_ID) {
      await c.env.DB.prepare(
        `INSERT OR IGNORE INTO persons (person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json, created_at, updated_at)
         VALUES (?, '管理员', 1, 0, NULL, '{}', ?, ?)`,
      )
        .bind(OPERATOR_PERSON_ID, nowIso, nowIso)
        .run();
    }

    const targetPerson = await c.env.DB.prepare(SQL_PERSON_BY_ID).bind(targetPersonId).first<{
      person_id: string;
      display_name: string;
      is_operator: number;
      name_customized: number;
    }>();
    if (!targetPerson) {
      return jsonError(c, 404, 'not_found', `Person '${targetPersonId}' not found`);
    }

    const rawProvidedName = im.display_name?.trim() || null;
    const shouldCustomizeOperatorName =
      targetPersonId === OPERATOR_PERSON_ID &&
      targetPerson.name_customized === 0 &&
      rawProvidedName !== null;
    const finalDisplayName = shouldCustomizeOperatorName
      ? rawProvidedName!
      : targetPerson.display_name;

    const initMember = {
      user_id: uid,
      person_id: targetPersonId,
      display_name: finalDisplayName,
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

    if (initMember.google_email) {
      const emailOwner = await c.env.DB.prepare(SQL_PERSON_EMAIL_OWNER)
        .bind(initMember.google_email)
        .first<{ email: string; person_id: string }>();
      if (emailOwner && emailOwner.person_id !== targetPersonId) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${initMember.google_email}' already belongs to another person`,
        );
      }
      const activeConflict = await c.env.DB.prepare(SQL_ACTIVE_EMAIL_CONFLICT)
        .bind(initMember.google_email, groupId, uid)
        .first<{ group_id: string; user_id: string; group_name: string }>();
      if (activeConflict) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${initMember.google_email}' is already active in group '${activeConflict.group_name}'`,
        );
      }
    }

    const globalRates = await getGlobalModelRates(c.env.DB);
    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const emailOwnerGuard = buildPersonEmailOwnershipGuard(initMember.google_email, targetPersonId);
    const emailActiveGuard = buildActiveEmailExclusivityGuard(
      initMember.google_email,
      groupId,
      uid,
    );
    const combinedGuardSql = `${sessionGuard.sql}${emailOwnerGuard.sql}${emailActiveGuard.sql}`;
    const combinedGuardBinds = [
      ...sessionGuard.binds,
      ...emailOwnerGuard.binds,
      ...emailActiveGuard.binds,
    ];

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    stmts.push(
      ...buildInitGroupStatements(
        c.env.DB,
        groupId,
        groupName,
        planTier,
        nowIso,
        combinedGuardSql,
        combinedGuardBinds,
        globalRates,
      ),
    );

    if (shouldCustomizeOperatorName) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE persons
           SET display_name = ?, name_customized = 1, updated_at = ?
           WHERE person_id = ? AND name_customized = 0${combinedGuardSql}`,
        ).bind(finalDisplayName, nowIso, OPERATOR_PERSON_ID, ...combinedGuardBinds),
      );
    }

    const memberInsertIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO members (
           group_id, user_id, person_id, display_name, google_email, role, status, share_weight, joined_at, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${combinedGuardSql}`,
      ).bind(
        groupId,
        initMember.user_id,
        initMember.person_id,
        initMember.display_name,
        initMember.google_email,
        initMember.role,
        initMember.status,
        initMember.share_weight,
        nowIso,
        nowIso,
        ...combinedGuardBinds,
      ),
    );

    if (initMember.google_email) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT OR IGNORE INTO person_emails (email, person_id, created_at)
           SELECT ?, ?, ?
           FROM (SELECT 1)
           WHERE EXISTS (
             SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND google_email = ?
           )${sessionGuard.sql}`,
        ).bind(
          initMember.google_email,
          targetPersonId,
          nowIso,
          groupId,
          initMember.user_id,
          initMember.google_email,
          ...sessionGuard.binds,
        ),
      );
    }

    if (targetPersonId !== OPERATOR_PERSON_ID && initMember.role === 'admin') {
      stmts.push(
        ...buildSingleAdminCleanupStatements(
          c.env.DB,
          groupId,
          initMember.user_id,
          targetPersonId,
          initMember.status,
          nowIso,
          sessionGuard,
        ),
      );
    }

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
    if ((results[memberInsertIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(
        c,
        409,
        'conflict',
        `Google email '${initMember.google_email ?? ''}' is already owned by another person or active in another family group`,
      );
    }

    return c.json(
      {
        group: {
          group_id: groupId,
          group_name: groupName,
          plan_tier: planTier,
          status: 'active',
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

    const isRestoringArchivedGroup = existingGroup.status === 'archived' && nextStatus === 'active';
    if (isRestoringArchivedGroup) {
      const conflict = await c.env.DB.prepare(SQL_GROUP_RESTORE_EMAIL_CONFLICT)
        .bind(groupId, groupId)
        .first<{
          google_email: string;
          conflict_group_id: string;
          conflict_group_name: string;
        }>();
      if (conflict) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${conflict.google_email}' is already active in group '${conflict.conflict_group_name}' (${conflict.conflict_group_id}); unbind or reassign it before restoring this group`,
        );
      }
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const restoreGuard = isRestoringArchivedGroup
      ? buildGroupRestoreEmailGuard(groupId)
      : { sql: '', binds: [] };
    const mutationGuardSql = `${sessionGuard.sql}${restoreGuard.sql}`;
    const mutationGuardBinds = [...sessionGuard.binds, ...restoreGuard.binds];

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    const updateGroupIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE groups SET name = ?, plan_tier = ?, status = ? WHERE group_id = ?${mutationGuardSql}`,
      ).bind(nextName, nextTier, nextStatus, groupId, ...mutationGuardBinds),
      c.env.DB.prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'group_config', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${mutationGuardSql}
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).bind(groupId, JSON.stringify(cfgCheck.value), nowIso, ...mutationGuardBinds),
    );

    if (nextTier !== existingNormalizedTier) {
      stmts.push(
        ...buildPresetCapSyncStatements(
          c.env.DB,
          groupId,
          nextTier,
          nowIso,
          mutationGuardSql,
          mutationGuardBinds,
        ),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        mutationGuardSql,
        mutationGuardBinds,
      ),
    );

    if (nextStatus === 'archived') {
      stmts.push(
        c.env.DB.prepare(`${SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP}${sessionGuard.sql}`).bind(
          groupId,
          ...sessionGuard.binds,
        ),
      );
    }

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if (isRestoringArchivedGroup && (batchRes[updateGroupIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(
        c,
        409,
        'conflict',
        'One or more member Google emails in this archived group are currently active in another group',
      );
    }

    return c.json({
      group: {
        group_id: groupId,
        group_name: nextName,
        plan_tier: nextTier,
        status: nextStatus,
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
      c.env.DB.prepare(`${SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP}${sessionGuard.sql}`).bind(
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
      const membersRes = await c.env.DB.prepare(SQL_GROUP_MEMBERS_WITH_PERSON)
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

    const updatedRes = await c.env.DB.prepare(SQL_GROUP_MEMBERS_WITH_PERSON)
      .bind(groupId)
      .all<MemberDbRow>();

    return c.json({
      share_mode: body.mode,
      members: toMemberRecordsWithNormalizedShares(updatedRes.results ?? []),
    });
  });

  return router;
}
