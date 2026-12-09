import {
  CreateMemberInputSchema,
  IssueEnrollCodeInputSchema,
  UpdateMemberInputSchema,
} from '@agy-fairshare/shared';
import { SQL_WEB_SESSIONS_DELETE_USER } from '../db/queries.js';
import { Hono } from 'hono';
import { randomTokenHex, sha256Hex } from '../auth.js';
import { SQL_MEMBER_HAS_USAGE } from '../db/queries.js';
import { normalizeGoogleEmail, toUtcIso } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  ENROLL_TTL_SECONDS,
  generateUserId,
  isForeignKeyConstraintError,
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
import { buildBumpStateVersionStatements, getGroupConfig } from '../state.js';
import type {
  AuthContext,
  Env,
  MemberDbRow,
  MemberRecord,
  MemberRole,
  MemberStatus,
} from '../types.js';

async function fetchMemberRow(
  db: D1Database,
  groupId: string,
  userId: string,
): Promise<MemberDbRow | null> {
  return db
    .prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ? AND user_id = ?`,
    )
    .bind(groupId, userId)
    .first<MemberDbRow>();
}

async function fetchNormalizedGroupMembers(
  db: D1Database,
  groupId: string,
): Promise<MemberRecord[]> {
  const res = await db
    .prepare(
      `SELECT group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
       FROM members
       WHERE group_id = ?`,
    )
    .bind(groupId)
    .all<MemberDbRow>();
  return toMemberRecordsWithNormalizedShares(res.results ?? []);
}

async function hasDuplicateGoogleEmail(
  db: D1Database,
  groupId: string,
  googleEmail: string,
  excludeUserId: string,
): Promise<boolean> {
  const dup = await db
    .prepare(
      `SELECT user_id FROM members WHERE group_id = ? AND google_email = ? AND user_id != ? AND status != 'removed'`,
    )
    .bind(groupId, googleEmail, excludeUserId)
    .first<{ user_id: string }>();
  return Boolean(dup);
}

async function assertAtLeastOneActiveWeightedMember(
  db: D1Database,
  groupId: string,
  overrideUser: { user_id: string; status: MemberStatus; share_weight: number },
): Promise<boolean> {
  const res = await db
    .prepare(`SELECT user_id, status, share_weight FROM members WHERE group_id = ?`)
    .bind(groupId)
    .all<{ user_id: string; status: MemberStatus; share_weight: number }>();

  const rows = new Map<string, { status: MemberStatus; share_weight: number }>();
  for (const r of res.results ?? []) {
    rows.set(r.user_id, { status: r.status, share_weight: r.share_weight });
  }
  rows.set(overrideUser.user_id, {
    status: overrideUser.status,
    share_weight: overrideUser.share_weight,
  });

  for (const m of rows.values()) {
    if (m.status === 'active' && m.share_weight > 0) {
      return true;
    }
  }
  return false;
}

function buildOtherActiveGuard(
  groupId: string,
  userId: string,
  status: MemberStatus,
  shareWeight: number,
): { sql: string; binds: unknown[] } {
  if (status === 'active' && shareWeight > 0) {
    return { sql: '', binds: [] };
  }
  return {
    sql: ` AND EXISTS (
      SELECT 1 FROM members other
      WHERE other.group_id = ? AND other.user_id != ? AND other.status = 'active' AND other.share_weight > 0
    )`,
    binds: [groupId, userId],
  };
}

const ADMIN_REMOVAL_ERROR_MSG = '不能直接移除管理员本人，请先取消或转移管理员标识';

function isSelfMemberSession(auth: AuthContext, groupId: string, userId: string): boolean {
  return (
    auth.kind === 'web_session' &&
    auth.authMethod === 'member_link' &&
    auth.groupId === groupId &&
    auth.userId === userId
  );
}

function isProtectedAdminRemoval(
  auth: AuthContext,
  existingRole: MemberRole | null,
  nextRole: MemberRole,
  nextStatus: MemberStatus,
  explicitNextRole?: MemberRole,
): boolean {
  if (!isWorkerOperator(auth) || nextStatus !== 'removed') {
    return false;
  }
  if (existingRole === 'admin') {
    return explicitNextRole !== 'member';
  }
  return nextRole === 'admin';
}

function buildNotProtectedAdminGuard(
  auth: AuthContext,
  groupId: string,
  userId: string,
  nextStatus: MemberStatus,
  explicitNextRole?: MemberRole,
): { sql: string; binds: unknown[] } {
  if (!isWorkerOperator(auth) || nextStatus !== 'removed' || explicitNextRole === 'member') {
    return { sql: '', binds: [] };
  }
  return {
    sql: ` AND NOT EXISTS (
      SELECT 1 FROM members target
      WHERE target.group_id = ? AND target.user_id = ? AND target.role = 'admin'
    )`,
    binds: [groupId, userId],
  };
}

async function isMemberCurrentlyAdmin(
  db: D1Database,
  groupId: string,
  userId: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT role FROM members WHERE group_id = ? AND user_id = ?`)
    .bind(groupId, userId)
    .first<{ role: MemberRole }>();
  return row?.role === 'admin';
}

function buildSingleAdminCleanupStatements(
  db: D1Database,
  groupId: string,
  userId: string,
  status: MemberStatus,
  sessionGuard: { sql: string; binds: unknown[] },
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE members SET role = 'member'
         WHERE group_id = ? AND user_id != ? AND role = 'admin'
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND role = 'admin')${sessionGuard.sql}`,
      )
      .bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
  ];
  if (status !== 'removed') {
    stmts.push(
      db
        .prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
             AND EXISTS (
               SELECT 1 FROM members
               WHERE group_id = ? AND user_id = ? AND role = 'admin' AND web_token_hash IS NULL
             )${sessionGuard.sql}`,
        )
        .bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
    );
  }
  return stmts;
}

function buildRemovedMemberCleanupStatements(
  db: D1Database,
  groupId: string,
  userId: string,
  sessionGuard: { sql: string; binds: unknown[] },
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE devices SET status = 'revoked'
         WHERE group_id = ? AND user_id = ?
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
      )
      .bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
    db
      .prepare(
        `UPDATE web_sessions SET group_id = NULL, user_id = NULL
         WHERE group_id = ? AND user_id = ? AND auth_method = 'admin_token'
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
      )
      .bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
    db
      .prepare(
        `DELETE FROM web_sessions
         WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
      )
      .bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
  ];
}

export function createMemberRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // POST /v1/admin/members (upsert member + optional enroll_code / web_token)
  router.post('/v1/admin/members', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c, CreateMemberInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const groupRes = await resolveTargetGroupId(
      c.env.DB,
      guard.auth,
      c.req.query('group_id') ?? body.group_id ?? null,
    );
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const userId =
      body.user_id && body.user_id.trim() !== '' ? body.user_id.trim() : generateUserId();
    const cleanDisplayName = body.display_name.trim();
    const emailCheck = normalizeGoogleEmail(body.google_email);
    if (!emailCheck.ok) {
      return jsonError(c, 400, 'bad_request', emailCheck.message);
    }
    const role: MemberRole = body.role ?? 'member';
    const status: MemberStatus = body.status ?? 'active';
    const shareWeight = body.share_weight ?? (status === 'active' ? 1.0 : 0.0);

    if (status === 'removed' && isSelfMemberSession(guard.auth, groupId, userId)) {
      return jsonError(c, 400, 'bad_request', 'Cannot remove your own active member account');
    }

    const existing = await fetchMemberRow(c.env.DB, groupId, userId);
    if (isProtectedAdminRemoval(guard.auth, existing?.role ?? null, role, status, body.role)) {
      return jsonError(c, 400, 'bad_request', ADMIN_REMOVAL_ERROR_MSG);
    }
    const finalGoogleEmail =
      body.google_email !== undefined ? emailCheck.value : (existing?.google_email ?? null);

    if (
      finalGoogleEmail &&
      status !== 'removed' &&
      (await hasDuplicateGoogleEmail(c.env.DB, groupId, finalGoogleEmail, userId))
    ) {
      return jsonError(
        c,
        409,
        'conflict',
        `Google email '${finalGoogleEmail}' is already assigned to another member in this group`,
      );
    }

    if (
      !(await assertAtLeastOneActiveWeightedMember(c.env.DB, groupId, {
        user_id: userId,
        status,
        share_weight: shareWeight,
      }))
    ) {
      return jsonError(
        c,
        400,
        'bad_request',
        'Group must keep at least one active member with share_weight > 0',
      );
    }

    const shouldRotateWebToken =
      body.rotate_web_token === true && status !== 'removed' && role !== 'admin';
    let rotatedWebTokenHash: string | null = null;
    let webLoginUrl: string | null = null;
    if (shouldRotateWebToken) {
      const rawWebToken = `agy_web_${randomTokenHex(24)}`;
      rotatedWebTokenHash = await sha256Hex(rawWebToken);
      const origin = new URL(c.req.url).origin;
      webLoginUrl = `${origin}/#token=${rawWebToken}`;
    }

    const activeGuard = buildOtherActiveGuard(groupId, userId, status, shareWeight);
    const adminRemovalGuard = buildNotProtectedAdminGuard(
      guard.auth,
      groupId,
      userId,
      status,
      body.role,
    );
    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const combinedGuardSql = `${sessionGuard.sql}${activeGuard.sql}${adminRemovalGuard.sql}`;
    const combinedGuardBinds = [
      ...sessionGuard.binds,
      ...activeGuard.binds,
      ...adminRemovalGuard.binds,
    ];

    let enrollCode: string | null = null;
    let enrollCodeExpiresAt: string | null = null;
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        combinedGuardSql,
        combinedGuardBinds,
      ),
    );

    if (body.issue_enroll_code === true && status !== 'removed') {
      enrollCode = `agy_enr_${randomTokenHex(20)}`;
      enrollCodeExpiresAt = toUtcIso(nowMs + ENROLL_TTL_SECONDS * 1000);
      const enrollHash = await sha256Hex(enrollCode);
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, ?, ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${combinedGuardSql}`,
        ).bind(
          groupId,
          `enroll:${enrollHash}`,
          JSON.stringify({
            user_id: userId,
            expires_at: enrollCodeExpiresAt,
            created_at: nowIso,
          }),
          nowIso,
          ...combinedGuardBinds,
        ),
      );
    }

    const upsertConflictWebTokenSql = shouldRotateWebToken
      ? `web_token_hash = excluded.web_token_hash`
      : `web_token_hash = CASE
           WHEN excluded.role = 'admin' OR excluded.status = 'removed' THEN NULL
           ELSE members.web_token_hash
         END`;

    const memberStmtIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO members (
           group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${combinedGuardSql}
         ON CONFLICT(group_id, user_id) DO UPDATE SET
           display_name = excluded.display_name,
           google_email = excluded.google_email,
           role = excluded.role,
           status = excluded.status,
           share_weight = excluded.share_weight,
           ${upsertConflictWebTokenSql}`,
      ).bind(
        groupId,
        userId,
        cleanDisplayName,
        finalGoogleEmail,
        role,
        status,
        shareWeight,
        rotatedWebTokenHash,
        existing?.joined_at ?? nowIso,
        existing?.created_at ?? nowIso,
        ...combinedGuardBinds,
      ),
    );

    if (role === 'admin') {
      stmts.push(
        ...buildSingleAdminCleanupStatements(c.env.DB, groupId, userId, status, sessionGuard),
      );
    }

    if (status === 'removed') {
      stmts.push(
        ...buildRemovedMemberCleanupStatements(c.env.DB, groupId, userId, {
          sql: `${sessionGuard.sql}${adminRemovalGuard.sql}`,
          binds: [...sessionGuard.binds, ...adminRemovalGuard.binds],
        }),
      );
    }

    if (rotatedWebTokenHash) {
      stmts.push(
        c.env.DB.prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link' AND credential_hash != ?
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND web_token_hash = ?)${sessionGuard.sql}`,
        ).bind(
          groupId,
          userId,
          rotatedWebTokenHash,
          groupId,
          userId,
          rotatedWebTokenHash,
          ...sessionGuard.binds,
        ),
      );
    }

    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${finalGoogleEmail ?? ''}' is already assigned to another member in this group`,
        );
      }
      throw err;
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[memberStmtIdx]?.meta?.changes ?? 0) === 0) {
      if (adminRemovalGuard.sql && (await isMemberCurrentlyAdmin(c.env.DB, groupId, userId))) {
        return jsonError(c, 400, 'bad_request', ADMIN_REMOVAL_ERROR_MSG);
      }
      return jsonError(
        c,
        409,
        'conflict',
        'Group must keep at least one active member with share_weight > 0',
      );
    }

    const normalizedAll = await fetchNormalizedGroupMembers(c.env.DB, groupId);
    const savedMember = normalizedAll.find((m) => m.user_id === userId)!;

    return c.json({
      member: savedMember,
      enroll_code: enrollCode,
      enroll_code_expires_at: enrollCodeExpiresAt,
      web_login_url: webLoginUrl,
    });
  });

  // PATCH /v1/admin/members/:user_id
  router.patch('/v1/admin/members/:user_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const parsed = await parseJsonBody(c, UpdateMemberInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const groupRes = await resolveTargetGroupId(
      c.env.DB,
      guard.auth,
      c.req.query('group_id') ?? body.group_id ?? null,
    );
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const existing = await fetchMemberRow(c.env.DB, groupId, userId);
    if (!existing) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }

    const displayName = body.display_name ?? existing.display_name;
    let googleEmail = existing.google_email ?? null;
    if (body.google_email !== undefined) {
      const emailCheck = normalizeGoogleEmail(body.google_email);
      if (!emailCheck.ok) {
        return jsonError(c, 400, 'bad_request', emailCheck.message);
      }
      googleEmail = emailCheck.value;
    }
    const role: MemberRole = body.role ?? existing.role;
    const status: MemberStatus = body.status ?? existing.status;

    if (status === 'removed' && isSelfMemberSession(guard.auth, groupId, userId)) {
      return jsonError(c, 400, 'bad_request', 'Cannot remove your own active member account');
    }
    if (isProtectedAdminRemoval(guard.auth, existing.role, role, status, body.role)) {
      return jsonError(c, 400, 'bad_request', ADMIN_REMOVAL_ERROR_MSG);
    }

    let shareWeight = body.share_weight ?? existing.share_weight;

    // Restore weight to 1.0 when reactivating in equal mode without explicit share_weight
    if (
      body.share_weight === undefined &&
      existing.status !== 'active' &&
      status === 'active' &&
      shareWeight <= 0
    ) {
      const cfg = await getGroupConfig(c.env.DB, groupId);
      if ((cfg.share_mode ?? 'equal') === 'equal') {
        shareWeight = 1.0;
      }
    }
    if (status === 'removed' && body.share_weight === undefined) {
      shareWeight = 0;
    }

    if (
      googleEmail &&
      status !== 'removed' &&
      (await hasDuplicateGoogleEmail(c.env.DB, groupId, googleEmail, userId))
    ) {
      return jsonError(
        c,
        409,
        'conflict',
        `Google email '${googleEmail}' is already assigned to another member in this group`,
      );
    }

    if (
      !(await assertAtLeastOneActiveWeightedMember(c.env.DB, groupId, {
        user_id: userId,
        status,
        share_weight: shareWeight,
      }))
    ) {
      return jsonError(
        c,
        400,
        'bad_request',
        'Group must keep at least one active member with share_weight > 0',
      );
    }

    const activeGuard = buildOtherActiveGuard(groupId, userId, status, shareWeight);
    const adminRemovalGuard = buildNotProtectedAdminGuard(
      guard.auth,
      groupId,
      userId,
      status,
      body.role,
    );
    const targetExistsSql = ` AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ?)`;
    const targetExistsBinds = [groupId, userId];

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const combinedGuardSql = `${sessionGuard.sql}${activeGuard.sql}${adminRemovalGuard.sql}${targetExistsSql}`;
    const combinedGuardBinds = [
      ...sessionGuard.binds,
      ...activeGuard.binds,
      ...adminRemovalGuard.binds,
      ...targetExistsBinds,
    ];

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        combinedGuardSql,
        combinedGuardBinds,
      ),
    );

    const updateStmtIdx = stmts.length;
    stmts.push(
      status === 'removed' || role === 'admin'
        ? c.env.DB.prepare(
            `UPDATE members
             SET display_name = ?, google_email = ?, role = ?, status = ?, share_weight = ?, web_token_hash = NULL
             WHERE group_id = ? AND user_id = ?${sessionGuard.sql}${activeGuard.sql}${adminRemovalGuard.sql}`,
          ).bind(
            displayName,
            googleEmail,
            role,
            status,
            shareWeight,
            groupId,
            userId,
            ...sessionGuard.binds,
            ...activeGuard.binds,
            ...adminRemovalGuard.binds,
          )
        : c.env.DB.prepare(
            `UPDATE members
             SET display_name = ?, google_email = ?, role = ?, status = ?, share_weight = ?
             WHERE group_id = ? AND user_id = ?${sessionGuard.sql}${activeGuard.sql}${adminRemovalGuard.sql}`,
          ).bind(
            displayName,
            googleEmail,
            role,
            status,
            shareWeight,
            groupId,
            userId,
            ...sessionGuard.binds,
            ...activeGuard.binds,
            ...adminRemovalGuard.binds,
          ),
    );

    if (role === 'admin') {
      stmts.push(
        ...buildSingleAdminCleanupStatements(c.env.DB, groupId, userId, status, sessionGuard),
      );
    }

    if (status === 'removed') {
      stmts.push(
        ...buildRemovedMemberCleanupStatements(c.env.DB, groupId, userId, {
          sql: `${sessionGuard.sql}${adminRemovalGuard.sql}`,
          binds: [...sessionGuard.binds, ...adminRemovalGuard.binds],
        }),
      );
    }

    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${googleEmail ?? ''}' is already assigned to another member in this group`,
        );
      }
      throw err;
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[updateStmtIdx]?.meta?.changes ?? 0) === 0) {
      if (adminRemovalGuard.sql && (await isMemberCurrentlyAdmin(c.env.DB, groupId, userId))) {
        return jsonError(c, 400, 'bad_request', ADMIN_REMOVAL_ERROR_MSG);
      }
      return jsonError(
        c,
        409,
        'conflict',
        'Group must keep at least one active member with share_weight > 0',
      );
    }

    const normalizedAll = await fetchNormalizedGroupMembers(c.env.DB, groupId);
    const savedMember = normalizedAll.find((m) => m.user_id === userId)!;

    return c.json({ member: savedMember });
  });

  // DELETE /v1/admin/members/:user_id (hard-delete if no usage history + prune alert:<uid>:*, else soft-remove & revoke)
  router.delete('/v1/admin/members/:user_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    if (isSelfMemberSession(guard.auth, groupId, userId)) {
      return jsonError(c, 400, 'bad_request', 'Cannot delete your own active member account');
    }

    const existing = await c.env.DB.prepare(
      `SELECT user_id, role FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ user_id: string; role: MemberRole }>();
    if (!existing) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }
    if (isProtectedAdminRemoval(guard.auth, existing.role, existing.role, 'removed')) {
      return jsonError(c, 400, 'bad_request', ADMIN_REMOVAL_ERROR_MSG);
    }

    const hasUsage = await c.env.DB.prepare(SQL_MEMBER_HAS_USAGE)
      .bind(groupId, userId)
      .first<{ ok: number }>();

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const adminRemovalGuard = buildNotProtectedAdminGuard(guard.auth, groupId, userId, 'removed');
    const deleteGuard = {
      sql: `${sessionGuard.sql}${adminRemovalGuard.sql}`,
      binds: [...sessionGuard.binds, ...adminRemovalGuard.binds],
    };
    const buildDeleteBatch = (softRemove: boolean) => {
      const s: D1PreparedStatement[] = [];
      if (sessionVerify) s.push(sessionVerify);
      const memberIdx = s.length + 1;
      if (softRemove) {
        s.push(
          c.env.DB.prepare(
            `UPDATE devices SET status = 'revoked' WHERE group_id = ? AND user_id = ?${deleteGuard.sql}`,
          ).bind(groupId, userId, ...deleteGuard.binds),
          c.env.DB.prepare(
            `UPDATE members SET status = 'removed', share_weight = 0, web_token_hash = NULL
             WHERE group_id = ? AND user_id = ?${deleteGuard.sql}`,
          ).bind(groupId, userId, ...deleteGuard.binds),
          ...buildBumpStateVersionStatements(
            c.env.DB,
            groupId,
            nowIso,
            true,
            deleteGuard.sql,
            deleteGuard.binds,
          ),
          c.env.DB.prepare(
            `UPDATE web_sessions SET group_id = NULL, user_id = NULL
             WHERE group_id = ? AND user_id = ? AND auth_method = 'admin_token'${deleteGuard.sql}`,
          ).bind(groupId, userId, ...deleteGuard.binds),
          c.env.DB.prepare(
            `DELETE FROM web_sessions
             WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
               AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${deleteGuard.sql}`,
          ).bind(groupId, userId, groupId, userId, ...deleteGuard.binds),
        );
        return { stmts: s, memberIdx };
      }

      // Hard-delete path: remove sessions, devices, orphaned alert:<uid>:*, then member
      s.push(
        c.env.DB.prepare(
          `UPDATE web_sessions SET group_id = NULL, user_id = NULL
           WHERE group_id = ? AND user_id = ? AND auth_method = 'admin_token'${deleteGuard.sql}`,
        ).bind(groupId, userId, ...deleteGuard.binds),
        c.env.DB.prepare(
          `DELETE FROM web_sessions
           WHERE group_id = ? AND user_id = ? AND auth_method = 'member_link'
             AND (? = '' OR session_hash != ?)${deleteGuard.sql}`,
        ).bind(
          groupId,
          userId,
          guard.auth.sessionHash ?? '',
          guard.auth.sessionHash ?? '',
          ...deleteGuard.binds,
        ),
        c.env.DB.prepare(
          `DELETE FROM devices WHERE group_id = ? AND user_id = ?${deleteGuard.sql}`,
        ).bind(groupId, userId, ...deleteGuard.binds),
        c.env.DB.prepare(
          `DELETE FROM config_kv WHERE group_id = ? AND key >= ? AND key < ?${deleteGuard.sql}`,
        ).bind(groupId, `alert:${userId}:`, `alert:${userId};`, ...deleteGuard.binds),
      );
      const hardMemberIdx = s.length;
      s.push(
        c.env.DB.prepare(
          `DELETE FROM members WHERE group_id = ? AND user_id = ?${deleteGuard.sql}`,
        ).bind(groupId, userId, ...deleteGuard.binds),
        ...buildBumpStateVersionStatements(
          c.env.DB,
          groupId,
          nowIso,
          true,
          deleteGuard.sql,
          deleteGuard.binds,
        ),
      );
      return { stmts: s, memberIdx: hardMemberIdx };
    };

    let usedSoftRemove = Boolean(hasUsage);
    let plan = buildDeleteBatch(usedSoftRemove);
    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(plan.stmts);
    } catch (err) {
      if (!usedSoftRemove && isForeignKeyConstraintError(err)) {
        usedSoftRemove = true;
        plan = buildDeleteBatch(true);
        batchRes = await c.env.DB.batch(plan.stmts);
      } else {
        throw err;
      }
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[plan.memberIdx]?.meta?.changes ?? 0) === 0) {
      if (adminRemovalGuard.sql && (await isMemberCurrentlyAdmin(c.env.DB, groupId, userId))) {
        return jsonError(c, 400, 'bad_request', ADMIN_REMOVAL_ERROR_MSG);
      }
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }

    return c.json({ deleted: !usedSoftRemove, status: usedSoftRemove ? 'removed' : 'deleted' });
  });

  // POST /v1/admin/members/:user_id/web-link
  router.post('/v1/admin/members/:user_id/web-link', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const member = await c.env.DB.prepare(
      `SELECT user_id, role, status FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ user_id: string; role: MemberRole; status: MemberStatus }>();
    if (!member) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }
    if (member.status === 'removed') {
      return jsonError(c, 400, 'bad_request', 'Cannot generate web link for a removed member');
    }
    if (member.role === 'admin') {
      return jsonError(
        c,
        400,
        'bad_request',
        'Admin members authenticate with ADMIN_TOKENS and cannot use magic login links',
      );
    }

    const rawWebToken = `agy_web_${randomTokenHex(24)}`;
    const webTokenHash = await sha256Hex(rawWebToken);
    const origin = new URL(c.req.url).origin;
    const webLoginUrl = `${origin}/#token=${rawWebToken}`;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const updateIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE members SET web_token_hash = ?
         WHERE group_id = ? AND user_id = ? AND status != 'removed' AND role != 'admin'${sessionGuard.sql}`,
      ).bind(webTokenHash, groupId, userId, ...sessionGuard.binds),
      c.env.DB.prepare(
        `${SQL_WEB_SESSIONS_DELETE_USER} AND auth_method = 'member_link'
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND web_token_hash = ?)`,
      ).bind(groupId, userId, groupId, userId, webTokenHash),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[updateIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(
        c,
        400,
        'bad_request',
        'Cannot generate web link for an admin or removed member',
      );
    }

    return c.json({ user_id: userId, web_login_url: webLoginUrl });
  });

  // DELETE /v1/admin/members/:user_id/web-link
  router.delete('/v1/admin/members/:user_id/web-link', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    stmts.push(
      c.env.DB.prepare(
        `UPDATE members SET web_token_hash = NULL WHERE group_id = ? AND user_id = ?${sessionGuard.sql}`,
      ).bind(groupId, userId, ...sessionGuard.binds),
      c.env.DB.prepare(
        `${SQL_WEB_SESSIONS_DELETE_USER} AND auth_method = 'member_link'
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND web_token_hash IS NULL)`,
      ).bind(groupId, userId, groupId, userId),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    return c.body(null, 204);
  });

  // POST /v1/admin/members/:user_id/enroll-code
  router.post('/v1/admin/members/:user_id/enroll-code', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const userId = c.req.param('user_id');
    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const member = await c.env.DB.prepare(
      `SELECT user_id, google_email, status FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ user_id: string; google_email: string | null; status: MemberStatus }>();
    if (!member) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }
    if (member.status === 'removed') {
      return jsonError(c, 400, 'bad_request', 'Cannot issue enroll code for a removed member');
    }

    let ttlSeconds = ENROLL_TTL_SECONDS;
    try {
      const rawJson = await c.req.json();
      const parsedTtl = IssueEnrollCodeInputSchema.safeParse(rawJson);
      if (parsedTtl.success && parsedTtl.data.ttl_minutes !== undefined) {
        ttlSeconds = Math.round(parsedTtl.data.ttl_minutes * 60);
      }
    } catch {
      // Optional JSON body
    }

    const enrollCode = `agy_enr_${randomTokenHex(20)}`;
    const enrollCodeExpiresAt = toUtcIso(nowMs + ttlSeconds * 1000);
    const enrollHash = await sha256Hex(enrollCode);

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    const insertIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, ?, ?, ?
         FROM (SELECT 1)
         WHERE EXISTS (
           SELECT 1 FROM members m
           JOIN groups g ON g.group_id = m.group_id
           WHERE m.group_id = ? AND m.user_id = ? AND m.status != 'removed' AND g.status = 'active'
         )${sessionGuard.sql}`,
      ).bind(
        groupId,
        `enroll:${enrollHash}`,
        JSON.stringify({
          user_id: userId,
          expires_at: enrollCodeExpiresAt,
          created_at: nowIso,
        }),
        nowIso,
        groupId,
        userId,
        ...sessionGuard.binds,
      ),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[insertIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 400, 'bad_request', 'Cannot issue enroll code for a removed member');
    }

    return c.json({
      group_id: groupId,
      user_id: userId,
      google_email: member.google_email ?? null,
      enroll_code: enrollCode,
      enroll_code_expires_at: enrollCodeExpiresAt,
    });
  });

  return router;
}
