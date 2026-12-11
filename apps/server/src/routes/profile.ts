import {
  GROUP_OR_DEVICE_ID_RE,
  OPERATOR_PERSON_ID,
  UpdateMeProfileInputSchema,
} from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { authenticateAny, verifyCsrf } from '../auth.js';
import {
  SQL_GROUP_MEMBERS_FOR_PROFILE,
  SQL_MEMBER_PROFILE_STATUS,
  SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON,
  SQL_PERSON_ACTIVE_GROUP_IDS,
  SQL_PERSON_BY_ID,
  SQL_PERSON_SELF_PREFS,
  SQL_PERSON_SELF_RENAME,
} from '../db/queries.js';
import { round2, toUtcIso } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  isWorkerOperator,
  jsonError,
  parseJsonBody,
  rejectRevokedAdminSession,
  resolveMemberBinding,
  resolveTargetGroupId,
  type RouteDeps,
} from '../middleware.js';
import { buildBumpStateVersionStatements } from '../state.js';
import type {
  AuthContext,
  Env,
  GroupStatus,
  MemberRole,
  MemberStatus,
  MeProfile,
  UserPreferences,
  UserPreferencesPatch,
} from '../types.js';

export function defaultUserPreferences(): UserPreferences {
  return {
    locale: null,
    theme: null,
  };
}

export function parseUserPreferences(rawJson: string | null | undefined): UserPreferences {
  const base = defaultUserPreferences();
  if (!rawJson) return base;
  try {
    const parsed = JSON.parse(rawJson) as Partial<UserPreferences> | null;
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      locale: parsed.locale === 'zh-CN' || parsed.locale === 'en' ? parsed.locale : null,
      theme:
        parsed.theme === 'system' || parsed.theme === 'light' || parsed.theme === 'dark'
          ? parsed.theme
          : null,
    };
  } catch {
    return base;
  }
}

export function mergeUserPreferences(
  existing: UserPreferences,
  patch: UserPreferencesPatch,
): UserPreferences {
  return {
    locale: patch.locale !== undefined ? patch.locale : existing.locale,
    theme: patch.theme !== undefined ? patch.theme : existing.theme,
  };
}

interface ProfileMemberRow {
  user_id: string;
  person_id: string;
  display_name: string;
  google_email: string | null;
  role: MemberRole;
  status: MemberStatus;
  share_weight: number;
  joined_at: string;
}

interface ProfilePersonRow {
  person_id: string;
  display_name: string;
  is_operator: number;
  name_customized: number;
  prefs_json: string;
}

export function computeNormalizedSharePct(
  members: Array<Pick<ProfileMemberRow, 'user_id' | 'status' | 'share_weight'>>,
  targetUserId: string,
): number {
  let activeWeightSum = 0;
  let target: Pick<ProfileMemberRow, 'user_id' | 'status' | 'share_weight'> | undefined;
  for (const m of members) {
    if (m.status === 'active' && m.share_weight > 0) {
      activeWeightSum += m.share_weight;
    }
    if (m.user_id === targetUserId) {
      target = m;
    }
  }
  if (!target || target.status !== 'active' || target.share_weight <= 0 || activeWeightSum <= 0) {
    return 0;
  }
  return round2((target.share_weight / activeWeightSum) * 100);
}

export async function hydrateMeProfile(
  db: D1Database,
  auth: AuthContext,
  requestedGroupId?: string | null,
): Promise<{
  profile: MeProfile;
  memberFound: boolean;
  memberRemoved: boolean;
  groupActive: boolean;
}> {
  const isOperator = isWorkerOperator(auth);

  if (isOperator) {
    const targetGroupId = requestedGroupId ?? auth.groupId ?? null;
    const batchStmts: D1PreparedStatement[] = [
      db.prepare(SQL_PERSON_BY_ID).bind(OPERATOR_PERSON_ID),
    ];
    if (targetGroupId) {
      batchStmts.push(
        db.prepare(`SELECT status FROM groups WHERE group_id = ?`).bind(targetGroupId),
        db.prepare(SQL_GROUP_MEMBERS_FOR_PROFILE).bind(targetGroupId),
      );
    }
    const batchRes = await db.batch(batchStmts);
    const opPerson = (batchRes[0]?.results?.[0] as ProfilePersonRow | undefined) ?? null;
    const opDisplayName = opPerson?.display_name ?? '管理员';
    const operatorNamed = Boolean(opPerson?.name_customized);
    const preferences = parseUserPreferences(opPerson?.prefs_json);

    if (!targetGroupId) {
      return {
        profile: {
          person_id: OPERATOR_PERSON_ID,
          user_id: null,
          display_name: opDisplayName,
          google_email: null,
          group_id: null,
          role: 'admin',
          is_operator: true,
          operator_named: operatorNamed,
          status: null,
          share_pct: null,
          joined_at: null,
          preferences,
        },
        memberFound: false,
        memberRemoved: false,
        groupActive: true,
      };
    }

    const groupRow = (batchRes[1]?.results?.[0] as { status?: GroupStatus } | undefined) ?? null;
    const groupActive = groupRow?.status === 'active';
    const members = (batchRes[2]?.results ?? []) as ProfileMemberRow[];
    const adminMember =
      (groupActive
        ? members.find((m) => m.role === 'admin' && m.status !== 'removed')
        : undefined) ?? null;

    if (!adminMember) {
      return {
        profile: {
          person_id: OPERATOR_PERSON_ID,
          user_id: null,
          display_name: opDisplayName,
          google_email: null,
          group_id: groupActive ? targetGroupId : null,
          role: 'admin',
          is_operator: true,
          operator_named: operatorNamed,
          status: null,
          share_pct: null,
          joined_at: null,
          preferences,
        },
        memberFound: false,
        memberRemoved: false,
        groupActive,
      };
    }

    return {
      profile: {
        person_id: OPERATOR_PERSON_ID,
        user_id: adminMember.user_id,
        display_name:
          adminMember.person_id === OPERATOR_PERSON_ID ? opDisplayName : adminMember.display_name,
        google_email: adminMember.google_email ?? null,
        group_id: targetGroupId,
        role: adminMember.role,
        is_operator: true,
        operator_named: operatorNamed,
        status: adminMember.status,
        share_pct: computeNormalizedSharePct(members, adminMember.user_id),
        joined_at: adminMember.joined_at,
        preferences,
      },
      memberFound: true,
      memberRemoved: false,
      groupActive,
    };
  }

  const targetGroupId = requestedGroupId ?? auth.groupId ?? null;
  const binding = targetGroupId ? resolveMemberBinding(auth, targetGroupId) : null;
  const targetUserId = binding?.userId ?? auth.userId;
  const targetRole = binding?.role ?? auth.role;

  if (!targetGroupId || !targetUserId) {
    return {
      profile: {
        person_id: auth.personId ?? null,
        user_id: targetUserId,
        display_name: null,
        google_email: null,
        group_id: targetGroupId,
        role: targetRole,
        is_operator: false,
        status: null,
        share_pct: null,
        joined_at: null,
        preferences: defaultUserPreferences(),
      },
      memberFound: false,
      memberRemoved: false,
      groupActive: false,
    };
  }

  const readStmts: D1PreparedStatement[] = [
    db.prepare(`SELECT status FROM groups WHERE group_id = ?`).bind(targetGroupId),
    db.prepare(SQL_GROUP_MEMBERS_FOR_PROFILE).bind(targetGroupId),
  ];
  if (auth.personId) {
    readStmts.push(db.prepare(SQL_PERSON_BY_ID).bind(auth.personId));
  }
  const batchRes = await db.batch(readStmts);

  const groupRow = (batchRes[0]?.results?.[0] as { status?: GroupStatus } | undefined) ?? null;
  const groupActive = groupRow?.status === 'active';
  const members = (batchRes[1]?.results ?? []) as ProfileMemberRow[];
  const self = members.find((m) => m.user_id === targetUserId) ?? null;

  let personRow = auth.personId
    ? ((batchRes[2]?.results?.[0] as ProfilePersonRow | undefined) ?? null)
    : null;
  if (!personRow && self?.person_id) {
    personRow = await db.prepare(SQL_PERSON_BY_ID).bind(self.person_id).first<ProfilePersonRow>();
  }
  const preferences = parseUserPreferences(personRow?.prefs_json);

  if (!self) {
    return {
      profile: {
        person_id: auth.personId ?? null,
        user_id: targetUserId,
        display_name: personRow?.display_name ?? null,
        google_email: null,
        group_id: targetGroupId,
        role: targetRole,
        is_operator: false,
        status: null,
        share_pct: null,
        joined_at: null,
        preferences,
      },
      memberFound: false,
      memberRemoved: false,
      groupActive,
    };
  }

  return {
    profile: {
      person_id: self.person_id,
      user_id: self.user_id,
      display_name: self.display_name,
      google_email: self.google_email ?? null,
      group_id: targetGroupId,
      role: self.role,
      is_operator: false,
      status: self.status,
      share_pct: computeNormalizedSharePct(members, self.user_id),
      joined_at: self.joined_at,
      preferences,
    },
    memberFound: true,
    memberRemoved: self.status === 'removed',
    groupActive,
  };
}

export function createProfileRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // GET /v1/me/profile
  router.get('/v1/me/profile', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const rawGroupId = c.req.query('group_id')?.trim() || null;
    if (rawGroupId && !GROUP_OR_DEVICE_ID_RE.test(rawGroupId)) {
      return jsonError(c, 400, 'bad_request', 'Invalid group_id format');
    }

    const isOperator = isWorkerOperator(auth);
    let targetGroupId = rawGroupId;
    if (!isOperator && rawGroupId) {
      const groupRes = await resolveTargetGroupId(c.env.DB, auth, rawGroupId);
      if (!groupRes.ok) {
        return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
      }
      targetGroupId = groupRes.groupId;
    }

    const hydrated = await hydrateMeProfile(c.env.DB, auth, targetGroupId);
    if (isOperator) {
      if (rawGroupId && !hydrated.groupActive) {
        return jsonError(c, 404, 'not_found', `Active group '${rawGroupId}' not found`);
      }
      return c.json(hydrated.profile);
    }

    if (!hydrated.memberFound || hydrated.memberRemoved || !hydrated.groupActive) {
      return jsonError(c, 403, 'forbidden', 'Member is removed or group archived');
    }

    return c.json(hydrated.profile);
  });

  // PATCH /v1/me/profile
  router.patch('/v1/me/profile', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }
    if (auth.kind !== 'web_session') {
      return jsonError(c, 403, 'forbidden', 'Web session required to update profile');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }

    const parsed = await parseJsonBody(c, UpdateMeProfileInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const queryGroupId = c.req.query('group_id')?.trim() || null;
    if (queryGroupId && !GROUP_OR_DEVICE_ID_RE.test(queryGroupId)) {
      return jsonError(c, 400, 'bad_request', 'Invalid group_id format');
    }

    const isOperator = isWorkerOperator(auth);
    if (!isOperator) {
      if (!auth.groupId || !auth.userId) {
        return jsonError(c, 403, 'forbidden', 'No member profile bound to current session');
      }
      const requestedGroupId = body.group_id ?? queryGroupId ?? null;
      const groupRes = await resolveTargetGroupId(c.env.DB, auth, requestedGroupId);
      if (!groupRes.ok) {
        return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
      }
      const targetGroupId = groupRes.groupId;
      const binding = resolveMemberBinding(auth, targetGroupId);
      if (!binding) {
        return jsonError(c, 403, 'forbidden', 'No member profile bound to current session');
      }
      const targetUserId = binding.userId;

      const memberRow = await c.env.DB.prepare(SQL_MEMBER_PROFILE_STATUS)
        .bind(targetGroupId, targetUserId)
        .first<ProfileMemberRow & { group_status: GroupStatus }>();
      if (!memberRow || memberRow.status === 'removed' || memberRow.group_status !== 'active') {
        return jsonError(c, 403, 'forbidden', 'Member is removed or group archived');
      }

      const personId = memberRow.person_id;
      const personRow = await c.env.DB.prepare(SQL_PERSON_BY_ID)
        .bind(personId)
        .first<ProfilePersonRow>();
      if (!personRow) {
        return jsonError(c, 403, 'forbidden', 'Person profile not found');
      }
      const currentPrefs = parseUserPreferences(personRow.prefs_json);

      let activeGroupIds: string[] = [];
      if (body.display_name !== undefined) {
        const grpRes = await c.env.DB.prepare(SQL_PERSON_ACTIVE_GROUP_IDS)
          .bind(personId)
          .all<{ group_id: string }>();
        activeGroupIds = (grpRes.results ?? []).map((r) => r.group_id);
        if (!activeGroupIds.includes(targetGroupId)) {
          activeGroupIds.push(targetGroupId);
        }
      }

      const memberActiveGuardSql = ` AND EXISTS (
        SELECT 1 FROM members m_g
        JOIN groups g_g ON g_g.group_id = m_g.group_id
        WHERE m_g.group_id = ? AND m_g.user_id = ? AND m_g.status != 'removed' AND g_g.status = 'active'
      )`;
      const memberActiveGuardBinds = [targetGroupId, targetUserId];

      const stmts: D1PreparedStatement[] = [];
      let renameIdx = -1;
      let prefsIdx = -1;

      if (body.display_name !== undefined) {
        renameIdx = stmts.length;
        stmts.push(
          c.env.DB.prepare(SQL_PERSON_SELF_RENAME).bind(
            body.display_name,
            nowIso,
            personId,
            targetGroupId,
            targetUserId,
          ),
          c.env.DB.prepare(
            `${SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON}${memberActiveGuardSql}`,
          ).bind(body.display_name, personId, ...memberActiveGuardBinds),
        );
        for (const gid of activeGroupIds) {
          stmts.push(
            ...buildBumpStateVersionStatements(
              c.env.DB,
              gid,
              nowIso,
              'all',
              memberActiveGuardSql,
              memberActiveGuardBinds,
            ),
          );
        }
      }

      if (body.preferences !== undefined) {
        const nextPrefs = mergeUserPreferences(currentPrefs, body.preferences);
        prefsIdx = stmts.length;
        stmts.push(
          c.env.DB.prepare(SQL_PERSON_SELF_PREFS).bind(
            JSON.stringify(nextPrefs),
            nowIso,
            personId,
            targetGroupId,
            targetUserId,
          ),
        );
      }

      if (stmts.length > 0) {
        const writeRes = await c.env.DB.batch(stmts);
        if (
          (renameIdx >= 0 && (writeRes[renameIdx]?.meta?.changes ?? 0) === 0) ||
          (prefsIdx >= 0 && (writeRes[prefsIdx]?.meta?.changes ?? 0) === 0)
        ) {
          return jsonError(c, 403, 'forbidden', 'Member is removed or group archived');
        }
      }

      const updated = await hydrateMeProfile(c.env.DB, auth, targetGroupId);
      return c.json(updated.profile);
    }

    // Platform operator (web_session with authMethod === 'admin_token')
    const targetGroupId = body.group_id ?? queryGroupId ?? auth.groupId ?? null;

    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO persons (person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json, created_at, updated_at)
       VALUES (?, '管理员', 1, 0, NULL, '{}', ?, ?)`,
    )
      .bind(OPERATOR_PERSON_ID, nowIso, nowIso)
      .run();

    const opPerson = await c.env.DB.prepare(SQL_PERSON_BY_ID)
      .bind(OPERATOR_PERSON_ID)
      .first<ProfilePersonRow>();
    const currentPrefs = parseUserPreferences(opPerson?.prefs_json);

    let operatorActiveGroupIds: string[] = [];
    if (body.display_name !== undefined) {
      const grpRes = await c.env.DB.prepare(SQL_PERSON_ACTIVE_GROUP_IDS)
        .bind(OPERATOR_PERSON_ID)
        .all<{ group_id: string }>();
      operatorActiveGroupIds = (grpRes.results ?? []).map((r) => r.group_id);
    }

    const stmts: D1PreparedStatement[] = [];
    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(auth, nowIso);
    const hasMutations = body.display_name !== undefined || body.preferences !== undefined;

    if (hasMutations) {
      if (sessionVerify) stmts.push(sessionVerify);

      if (body.display_name !== undefined) {
        stmts.push(
          c.env.DB.prepare(
            `UPDATE persons
             SET display_name = ?, name_customized = 1, updated_at = ?
             WHERE person_id = ?${sessionGuard.sql}`,
          ).bind(body.display_name, nowIso, OPERATOR_PERSON_ID, ...sessionGuard.binds),
          c.env.DB.prepare(`${SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON}${sessionGuard.sql}`).bind(
            body.display_name,
            OPERATOR_PERSON_ID,
            ...sessionGuard.binds,
          ),
        );
        for (const gid of operatorActiveGroupIds) {
          stmts.push(
            ...buildBumpStateVersionStatements(
              c.env.DB,
              gid,
              nowIso,
              'all',
              sessionGuard.sql,
              sessionGuard.binds,
            ),
          );
        }
      }

      if (body.preferences !== undefined) {
        const nextPrefs = mergeUserPreferences(currentPrefs, body.preferences);
        stmts.push(
          c.env.DB.prepare(
            `UPDATE persons
             SET prefs_json = ?, updated_at = ?
             WHERE person_id = ?${sessionGuard.sql}`,
          ).bind(JSON.stringify(nextPrefs), nowIso, OPERATOR_PERSON_ID, ...sessionGuard.binds),
        );
      }

      const writeRes = await c.env.DB.batch(stmts);
      if (sessionVerify && (writeRes[0]?.meta?.changes ?? 0) === 0) {
        return rejectRevokedAdminSession(c, nowIso);
      }
    }

    const updated = await hydrateMeProfile(c.env.DB, auth, targetGroupId);
    return c.json(updated.profile);
  });

  return router;
}
