import {
  CreateMemberInputSchema,
  IssueEnrollCodeInputSchema,
  MAX_FAMILY_MEMBERS,
  MAX_INVITED_MEMBERS,
  UpdateMemberInputSchema,
} from '@agy-fairshare/shared';
import { Hono, type Context } from 'hono';
import { randomTokenHex, sha256Hex } from '../auth.js';
import {
  buildActiveEmailExclusivityGuard,
  buildPersonEmailOwnershipGuard,
  SQL_ACTIVE_EMAIL_CONFLICT,
  SQL_GROUP_MEMBERS_WITH_PERSON,
  SQL_MEMBER_BY_GROUP_PERSON_ACTIVE,
  SQL_MEMBER_HAS_USAGE,
  SQL_MEMBER_WITH_PERSON_SINGLE,
  SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON,
  SQL_PERSON_ACTIVE_GROUP_IDS,
  SQL_PERSON_BY_ID,
  SQL_PERSON_EMAIL_OWNER,
  SQL_WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS,
  SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS,
  SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP_USER,
} from '../db/queries.js';
import { normalizeGoogleEmail, round4, toUtcIso } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  ENROLL_TTL_SECONDS,
  generatePersonId,
  generateUserId,
  isForeignKeyConstraintError,
  isUniqueConstraintError,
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

interface PersonSummaryRow {
  person_id: string;
  display_name: string;
  is_operator: number;
  web_token_hash: string | null;
}

async function fetchMemberRow(
  db: D1Database,
  groupId: string,
  userId: string,
): Promise<MemberDbRow | null> {
  return db.prepare(SQL_MEMBER_WITH_PERSON_SINGLE).bind(groupId, userId).first<MemberDbRow>();
}

async function fetchNormalizedGroupMembers(
  db: D1Database,
  groupId: string,
): Promise<MemberRecord[]> {
  const res = await db.prepare(SQL_GROUP_MEMBERS_WITH_PERSON).bind(groupId).all<MemberDbRow>();
  return toMemberRecordsWithNormalizedShares(res.results ?? []);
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

export const SQL_MEMBER_SEAT_COUNTS = `SELECT COUNT(*) AS other_total,
       COALESCE(SUM(CASE WHEN role = 'member' THEN 1 ELSE 0 END), 0) AS other_regular
 FROM members
 WHERE group_id = ? AND user_id != ? AND status != 'removed'`;

export const SQL_ACTIVE_WEIGHTED_MEMBER_SUMMARY = `SELECT COUNT(*) AS cnt, COALESCE(SUM(share_weight), 0) AS total_weight
 FROM members
 WHERE group_id = ? AND user_id != ? AND status = 'active' AND share_weight > 0`;

export const SQL_SHARE_MODE_REACTIVATION_WEIGHT_EXPR = `CASE
  WHEN COALESCE(
    (SELECT json_extract(value_json, '$.share_mode') FROM config_kv WHERE group_id = ? AND key = 'group_config'),
    'equal'
  ) = 'equal' THEN 1.0
  ELSE ?
END`;

export const SQL_MEMBER_BATCH_DIAGNOSTIC = `SELECT
  EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ?) AS target_exists,
  EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND role = 'admin') AS target_is_admin,
  EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed') AS target_is_removed,
  (SELECT COUNT(*) FROM members WHERE group_id = ? AND user_id != ? AND status != 'removed') AS other_total,
  (SELECT COALESCE(SUM(CASE WHEN role = 'member' THEN 1 ELSE 0 END), 0) FROM members WHERE group_id = ? AND user_id != ? AND status != 'removed') AS other_regular,
  EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id != ? AND status = 'active' AND share_weight > 0) AS has_other_active
 FROM groups
 WHERE group_id = ?`;

interface MemberBatchDiagRow {
  target_exists: number;
  target_is_admin: number;
  target_is_removed: number;
  other_total: number;
  other_regular: number;
  has_other_active: number;
}

async function resolveCustomReactivationShareWeight(
  db: D1Database,
  groupId: string,
  userId: string,
): Promise<number> {
  const row = await db
    .prepare(SQL_ACTIVE_WEIGHTED_MEMBER_SUMMARY)
    .bind(groupId, userId)
    .first<{ cnt: number; total_weight: number }>();
  const cnt = Number(row?.cnt ?? 0);
  const totalWeight = Number(row?.total_weight ?? 0);
  if (cnt <= 0 || totalWeight <= 0) {
    return 1.0;
  }
  const avg = totalWeight / cnt;
  const rounded = round4(avg);
  return Math.min(1.0, rounded > 0 ? rounded : avg);
}

async function resolveReactivationShareWeight(
  db: D1Database,
  groupId: string,
  userId: string,
): Promise<{ preflightWeight: number; customFallbackWeight: number }> {
  const customFallbackWeight = await resolveCustomReactivationShareWeight(db, groupId, userId);
  const cfg = await getGroupConfig(db, groupId);
  const preflightWeight = (cfg.share_mode ?? 'equal') === 'equal' ? 1.0 : customFallbackWeight;
  return { preflightWeight, customFallbackWeight };
}

function buildMemberBatchDiagnosticStmt(
  db: D1Database,
  groupId: string,
  userId: string,
): D1PreparedStatement {
  return db
    .prepare(SQL_MEMBER_BATCH_DIAGNOSTIC)
    .bind(
      groupId,
      userId,
      groupId,
      userId,
      groupId,
      userId,
      groupId,
      userId,
      groupId,
      userId,
      groupId,
      userId,
      groupId,
    );
}

function resolveMemberBatchRejection(
  c: Context<{ Bindings: Env }>,
  opts: {
    checkTargetExists?: boolean;
    userId: string;
    role: MemberRole;
    hasAdminGuard: boolean;
    hasSeatGuard: boolean;
    hasPromoteNotRemovedGuard?: boolean;
    hasEmailGuard?: boolean;
    email?: string | null;
    diagRow: MemberBatchDiagRow | undefined;
  },
): Response {
  const {
    checkTargetExists,
    userId,
    role,
    hasAdminGuard,
    hasSeatGuard,
    hasPromoteNotRemovedGuard,
    hasEmailGuard,
    email,
    diagRow,
  } = opts;
  if (checkTargetExists && !diagRow?.target_exists) {
    return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
  }
  if (hasAdminGuard && Boolean(diagRow?.target_is_admin)) {
    return jsonError(c, 400, 'protected_admin_removal', ADMIN_REMOVAL_ERROR_MSG);
  }
  if (hasPromoteNotRemovedGuard && Boolean(diagRow?.target_is_removed)) {
    return jsonError(c, 409, 'conflict', 'Cannot promote a removed member to family manager');
  }
  if (
    hasSeatGuard &&
    (Number(diagRow?.other_total ?? 0) >= MAX_FAMILY_MEMBERS ||
      (role === 'member' && Number(diagRow?.other_regular ?? 0) >= MAX_INVITED_MEMBERS))
  ) {
    return jsonError(c, 409, 'family_seat_limit_reached', FAMILY_SEAT_LIMIT_ERROR_MSG);
  }
  if (hasEmailGuard && Boolean(diagRow?.has_other_active)) {
    return jsonError(
      c,
      409,
      'conflict',
      `Google email '${email ?? ''}' already belongs to another person or is active in another family group`,
    );
  }
  return jsonError(
    c,
    409,
    'conflict',
    'Group must keep at least one active member with share_weight > 0',
  );
}

async function checkFamilySeatCapacity(
  db: D1Database,
  groupId: string,
  userId: string,
  role: MemberRole,
): Promise<boolean> {
  const row = await db
    .prepare(SQL_MEMBER_SEAT_COUNTS)
    .bind(groupId, userId)
    .first<{ other_total: number; other_regular: number }>();
  const otherTotal = Number(row?.other_total ?? 0);
  const otherRegular = Number(row?.other_regular ?? 0);
  if (otherTotal >= MAX_FAMILY_MEMBERS) {
    return false;
  }
  if (role === 'member' && otherRegular >= MAX_INVITED_MEMBERS) {
    return false;
  }
  return true;
}

export function buildFamilySeatLimitGuard(
  groupId: string,
  userId: string,
  role: MemberRole,
  status: MemberStatus,
  allowExistingNonRemovedSeat = false,
): { sql: string; binds: unknown[] } {
  if (status === 'removed') {
    return { sql: '', binds: [] };
  }
  const existingSeatPrefix = allowExistingNonRemovedSeat
    ? `EXISTS (SELECT 1 FROM members self_seat WHERE self_seat.group_id = ? AND self_seat.user_id = ? AND self_seat.status != 'removed') OR `
    : '';
  const existingSeatBinds = allowExistingNonRemovedSeat ? [groupId, userId] : [];
  if (role === 'member') {
    return {
      sql: ` AND (${existingSeatPrefix}(
        SELECT CASE
          WHEN COUNT(*) < ? AND COALESCE(SUM(CASE WHEN m_lim.role = 'member' THEN 1 ELSE 0 END), 0) < ?
          THEN 1 ELSE 0
        END
        FROM members m_lim
        WHERE m_lim.group_id = ? AND m_lim.user_id != ? AND m_lim.status != 'removed'
      ) = 1)`,
      binds: [...existingSeatBinds, MAX_FAMILY_MEMBERS, MAX_INVITED_MEMBERS, groupId, userId],
    };
  }
  return {
    sql: ` AND (${existingSeatPrefix}(
      SELECT COUNT(*)
      FROM members m_lim
      WHERE m_lim.group_id = ? AND m_lim.user_id != ? AND m_lim.status != 'removed'
    ) < ?)`,
    binds: [...existingSeatBinds, groupId, userId, MAX_FAMILY_MEMBERS],
  };
}

function buildOtherActiveGuard(
  groupId: string,
  userId: string,
  role: MemberRole,
  status: MemberStatus,
  shareWeight: number,
): { sql: string; binds: unknown[] } {
  if ((status === 'active' && shareWeight > 0) || (role === 'admin' && status === 'paused')) {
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

const FAMILY_SEAT_LIMIT_ERROR_MSG =
  'Google Family Group supports at most 6 seats (1 family manager + 5 invited members)';
const ADMIN_REMOVAL_ERROR_MSG =
  '组长账号固定占用 1 个家庭席位，不能移出家庭组；如不使用请切换为不参与配额';

function isSelfMemberSession(auth: AuthContext, groupId: string, userId: string): boolean {
  if (auth.kind !== 'web_session' || auth.authMethod !== 'member_link') return false;
  if (auth.groupId === groupId && auth.userId === userId) return true;
  return Boolean(auth.memberships?.some((m) => m.groupId === groupId && m.userId === userId));
}

function isProtectedAdminMutation(
  existingRole: MemberRole | null,
  nextRole: MemberRole,
  nextStatus: MemberStatus,
): boolean {
  if (existingRole === 'admin' && (nextRole !== 'admin' || nextStatus === 'removed')) {
    return true;
  }
  return nextRole === 'admin' && nextStatus === 'removed';
}

function buildNotProtectedAdminGuard(
  groupId: string,
  userId: string,
  nextRole: MemberRole,
  nextStatus: MemberStatus,
): { sql: string; binds: unknown[] } {
  if (nextRole !== 'admin' || nextStatus === 'removed') {
    return {
      sql: ` AND NOT EXISTS (
        SELECT 1 FROM members target
        WHERE target.group_id = ? AND target.user_id = ? AND target.role = 'admin'
      )`,
      binds: [groupId, userId],
    };
  }
  return { sql: '', binds: [] };
}

export function buildSingleAdminCleanupStatements(
  db: D1Database,
  groupId: string,
  userId: string,
  personId: string,
  status: MemberStatus,
  nowIso: string,
  sessionGuard: { sql: string; binds: unknown[] },
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE members SET role = 'member'
         WHERE group_id = ? AND user_id != ? AND role = 'admin'
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND role = 'admin' AND status != 'removed')${sessionGuard.sql}`,
      )
      .bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
  ];
  if (status !== 'removed') {
    // Clear personal magic link & member_link sessions ONLY if promoted person has no regular member seats left in any active group.
    // Even if they remain a regular member in another group, authenticateWebSession filters m.role != 'admin' so this admin seat is never accessible via member_link.
    stmts.push(
      db
        .prepare(
          `UPDATE persons
           SET web_token_hash = NULL, updated_at = ?
           WHERE person_id = ? AND is_operator = 0
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND role = 'admin' AND status != 'removed')
             AND NOT EXISTS (
               SELECT 1 FROM members m
               JOIN groups g ON g.group_id = m.group_id
               WHERE m.person_id = ? AND m.status IN ('active', 'paused') AND m.role != 'admin' AND g.status = 'active'
             )${sessionGuard.sql}`,
        )
        .bind(nowIso, personId, groupId, userId, personId, ...sessionGuard.binds),
      db
        .prepare(`${SQL_WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS}${sessionGuard.sql}`)
        .bind(personId, personId, ...sessionGuard.binds),
    );
  }
  return stmts;
}

function buildRemovedMemberCleanupStatements(
  db: D1Database,
  groupId: string,
  userId: string,
  personId: string,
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
        `${SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP_USER}
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
      )
      .bind(groupId, userId, groupId, userId, ...sessionGuard.binds),
    db
      .prepare(
        `${SQL_WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS}
           AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status = 'removed')${sessionGuard.sql}`,
      )
      .bind(personId, personId, groupId, userId, ...sessionGuard.binds),
  ];
}

async function checkEmailAvailability(
  db: D1Database,
  email: string,
  targetPersonId: string | null,
  groupId: string,
  userId: string,
  checkActiveExclusivity: boolean,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const owner = await db
    .prepare(SQL_PERSON_EMAIL_OWNER)
    .bind(email)
    .first<{ email: string; person_id: string }>();
  if (owner && owner.person_id !== targetPersonId) {
    return {
      ok: false,
      message: `Google email '${email}' already belongs to another person`,
    };
  }
  if (checkActiveExclusivity) {
    const activeConflict = await db
      .prepare(SQL_ACTIVE_EMAIL_CONFLICT)
      .bind(email, groupId, userId)
      .first<{ group_id: string; user_id: string; group_name: string }>();
    if (activeConflict) {
      return {
        ok: false,
        message: `Google email '${email}' is already assigned to an active seat in group '${activeConflict.group_name}'`,
      };
    }
  }
  return { ok: true };
}

export function createMemberRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // POST /v1/admin/members (upsert member seat + optional person link / inline person / enroll_code / rotate_web_token)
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
    const emailCheck = normalizeGoogleEmail(body.google_email);
    if (!emailCheck.ok) {
      return jsonError(c, 400, 'bad_request', emailCheck.message);
    }
    const existing = await fetchMemberRow(c.env.DB, groupId, userId);
    const hasExplicitRole = body.role !== undefined;
    const role: MemberRole = body.role ?? existing?.role ?? 'member';
    const status: MemberStatus = body.status ?? 'active';

    // Resolve person identity: existing seat, explicit person_id, or inline new person
    const requestedPersonId = body.person_id?.trim() || null;
    let targetPersonId: string;
    let targetPersonRow: PersonSummaryRow | null = null;
    let isNewPerson = false;
    let cleanDisplayName: string;
    let shouldSyncGlobalName = false;

    if (existing) {
      if (requestedPersonId && requestedPersonId !== existing.person_id) {
        return jsonError(c, 400, 'bad_request', 'Cannot change person_id of an existing seat');
      }
      targetPersonId = existing.person_id;
      targetPersonRow = await c.env.DB.prepare(SQL_PERSON_BY_ID)
        .bind(targetPersonId)
        .first<PersonSummaryRow>();
      cleanDisplayName =
        body.display_name?.trim() || targetPersonRow?.display_name || existing.display_name;
      shouldSyncGlobalName =
        body.display_name !== undefined &&
        cleanDisplayName !== (targetPersonRow?.display_name ?? existing.display_name);
    } else if (requestedPersonId) {
      targetPersonId = requestedPersonId;
      targetPersonRow = await c.env.DB.prepare(SQL_PERSON_BY_ID)
        .bind(targetPersonId)
        .first<PersonSummaryRow>();
      if (!targetPersonRow) {
        return jsonError(c, 404, 'not_found', `Person '${targetPersonId}' not found`);
      }
      if (targetPersonRow.is_operator === 1 && role !== 'admin') {
        return jsonError(c, 400, 'bad_request', 'Operator cannot be added as a regular member');
      }
      if (status !== 'removed') {
        const dupPersonSeat = await c.env.DB.prepare(SQL_MEMBER_BY_GROUP_PERSON_ACTIVE)
          .bind(groupId, targetPersonId)
          .first<{ user_id: string }>();
        if (dupPersonSeat) {
          return jsonError(
            c,
            409,
            'conflict',
            `Person '${targetPersonId}' already has an active or paused seat in this group`,
          );
        }
      }
      cleanDisplayName = targetPersonRow.display_name;
    } else {
      targetPersonId = generatePersonId();
      cleanDisplayName = body.display_name!.trim();
      isNewPerson = true;
    }

    if (status === 'removed' && isSelfMemberSession(guard.auth, groupId, userId)) {
      return jsonError(c, 400, 'bad_request', 'Cannot remove your own active member account');
    }
    if (isProtectedAdminMutation(existing?.role ?? null, role, status)) {
      return jsonError(c, 400, 'protected_admin_removal', ADMIN_REMOVAL_ERROR_MSG);
    }
    const needsSeatLimitCheck =
      status !== 'removed' &&
      (!existing || existing.status === 'removed' || (hasExplicitRole && role !== existing.role));
    if (needsSeatLimitCheck && !(await checkFamilySeatCapacity(c.env.DB, groupId, userId, role))) {
      return jsonError(c, 400, 'family_seat_limit_reached', FAMILY_SEAT_LIMIT_ERROR_MSG);
    }

    let shareWeight =
      status === 'paused' || status === 'removed'
        ? 0
        : (body.share_weight ?? (existing?.status === 'active' ? existing.share_weight : 0));
    let customReactivationWeight: number | null = null;
    if (body.share_weight === undefined && status === 'active') {
      const resolved = await resolveReactivationShareWeight(c.env.DB, groupId, userId);
      customReactivationWeight = resolved.customFallbackWeight;
      if (existing?.status !== 'active' && shareWeight <= 0) {
        shareWeight = resolved.preflightWeight;
      }
    }
    const finalGoogleEmail =
      body.google_email !== undefined ? emailCheck.value : (existing?.google_email ?? null);

    if (finalGoogleEmail) {
      const emailAvail = await checkEmailAvailability(
        c.env.DB,
        finalGoogleEmail,
        isNewPerson ? null : targetPersonId,
        groupId,
        userId,
        status !== 'removed',
      );
      if (!emailAvail.ok) {
        return jsonError(c, 409, 'conflict', emailAvail.message);
      }
    }

    const allowZeroActiveForPausedAdmin = role === 'admin' && status === 'paused';
    if (
      !allowZeroActiveForPausedAdmin &&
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

    const targetIsOperator = targetPersonRow?.is_operator === 1;
    const shouldIssueNewPersonLink = isNewPerson && role !== 'admin' && status !== 'removed';
    const shouldRotateExistingPersonLink =
      !isNewPerson &&
      body.rotate_web_token === true &&
      !targetIsOperator &&
      role !== 'admin' &&
      status !== 'removed';

    let issuedWebTokenHash: string | null = null;
    let webLoginUrl: string | null = null;
    if (shouldIssueNewPersonLink || shouldRotateExistingPersonLink) {
      const rawWebToken = `agy_web_${randomTokenHex(24)}`;
      issuedWebTokenHash = await sha256Hex(rawWebToken);
      const origin = new URL(c.req.url).origin;
      webLoginUrl = `${origin}/#token=${rawWebToken}`;
    }

    let otherActiveGroupIdsForRename: string[] = [];
    if (shouldSyncGlobalName) {
      const grpRes = await c.env.DB.prepare(SQL_PERSON_ACTIVE_GROUP_IDS)
        .bind(targetPersonId)
        .all<{ group_id: string }>();
      otherActiveGroupIdsForRename = (grpRes.results ?? [])
        .map((r) => r.group_id)
        .filter((gid) => gid !== groupId);
    }

    const activeGuard =
      !hasExplicitRole && allowZeroActiveForPausedAdmin
        ? {
            sql: ` AND (
              EXISTS (SELECT 1 FROM members self WHERE self.group_id = ? AND self.user_id = ? AND self.role = 'admin')
              OR EXISTS (SELECT 1 FROM members other WHERE other.group_id = ? AND other.user_id != ? AND other.status = 'active' AND other.share_weight > 0)
            )`,
            binds: [groupId, userId, groupId, userId],
          }
        : buildOtherActiveGuard(groupId, userId, role, status, shareWeight);
    const adminRemovalGuard = buildNotProtectedAdminGuard(
      groupId,
      userId,
      hasExplicitRole ? role : 'admin',
      status,
    );
    const insertRole: MemberRole = hasExplicitRole ? role : 'member';
    const seatLimitGuard = buildFamilySeatLimitGuard(
      groupId,
      userId,
      insertRole,
      status,
      !needsSeatLimitCheck,
    );
    const emailOwnerGuard = buildPersonEmailOwnershipGuard(finalGoogleEmail, targetPersonId);
    const emailActiveGuard =
      status !== 'removed'
        ? buildActiveEmailExclusivityGuard(finalGoogleEmail, groupId, userId)
        : { sql: '', binds: [] };

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const combinedGuardSql = `${sessionGuard.sql}${activeGuard.sql}${adminRemovalGuard.sql}${seatLimitGuard.sql}${emailOwnerGuard.sql}${emailActiveGuard.sql}`;
    const combinedGuardBinds = [
      ...sessionGuard.binds,
      ...activeGuard.binds,
      ...adminRemovalGuard.binds,
      ...seatLimitGuard.binds,
      ...emailOwnerGuard.binds,
      ...emailActiveGuard.binds,
    ];

    let enrollCode: string | null = null;
    let enrollCodeExpiresAt: string | null = null;
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    if (isNewPerson) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO persons (
             person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json, created_at, updated_at
           )
           SELECT ?, ?, 0, 1, ?, '{}', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${combinedGuardSql}`,
        ).bind(
          targetPersonId,
          cleanDisplayName,
          issuedWebTokenHash,
          nowIso,
          nowIso,
          ...combinedGuardBinds,
        ),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        shouldSyncGlobalName ? 'all' : true,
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

    const upsertRoleSql = hasExplicitRole ? `role = excluded.role` : `role = members.role`;
    const useLiveModeShareWeight = customReactivationWeight !== null;
    const insertShareWeightExpr = useLiveModeShareWeight
      ? SQL_SHARE_MODE_REACTIVATION_WEIGHT_EXPR
      : `?`;
    const insertShareWeightBinds = useLiveModeShareWeight
      ? [groupId, customReactivationWeight]
      : [shareWeight];
    const upsertShareWeightSql = useLiveModeShareWeight
      ? `share_weight = CASE
           WHEN members.status = 'active' AND members.share_weight > 0 THEN members.share_weight
           ELSE excluded.share_weight
         END`
      : `share_weight = excluded.share_weight`;

    const memberStmtIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO members (
           group_id, user_id, person_id, display_name, google_email, role, status, share_weight, joined_at, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ${insertShareWeightExpr}, ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${combinedGuardSql}
         ON CONFLICT(group_id, user_id) DO UPDATE SET
           display_name = excluded.display_name,
           google_email = excluded.google_email,
           ${upsertRoleSql},
           status = excluded.status,
           ${upsertShareWeightSql}`,
      ).bind(
        groupId,
        userId,
        targetPersonId,
        cleanDisplayName,
        finalGoogleEmail,
        insertRole,
        status,
        ...insertShareWeightBinds,
        existing?.joined_at ?? nowIso,
        existing?.created_at ?? nowIso,
        ...combinedGuardBinds,
      ),
    );

    if (finalGoogleEmail) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT OR IGNORE INTO person_emails (email, person_id, created_at)
           SELECT ?, ?, ?
           FROM (SELECT 1)
           WHERE EXISTS (
             SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND google_email = ?
           )${sessionGuard.sql}`,
        ).bind(
          finalGoogleEmail,
          targetPersonId,
          nowIso,
          groupId,
          userId,
          finalGoogleEmail,
          ...sessionGuard.binds,
        ),
      );
    }

    if (!isNewPerson && shouldSyncGlobalName) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE persons
           SET display_name = ?, name_customized = 1, updated_at = ?
           WHERE person_id = ?
             AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ?)${sessionGuard.sql}`,
        ).bind(cleanDisplayName, nowIso, targetPersonId, groupId, userId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `${SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON}
             AND EXISTS (SELECT 1 FROM members m_ok WHERE m_ok.group_id = ? AND m_ok.user_id = ?)${sessionGuard.sql}`,
        ).bind(cleanDisplayName, targetPersonId, groupId, userId, ...sessionGuard.binds),
      );
      for (const otherGid of otherActiveGroupIdsForRename) {
        stmts.push(
          ...buildBumpStateVersionStatements(
            c.env.DB,
            otherGid,
            nowIso,
            'all',
            sessionGuard.sql,
            sessionGuard.binds,
          ),
        );
      }
    }

    if (shouldRotateExistingPersonLink && issuedWebTokenHash) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE persons
           SET web_token_hash = ?, updated_at = ?
           WHERE person_id = ? AND is_operator = 0
             AND EXISTS (
               SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status != 'removed' AND role != 'admin'
             )${sessionGuard.sql}`,
        ).bind(issuedWebTokenHash, nowIso, targetPersonId, groupId, userId, ...sessionGuard.binds),
        c.env.DB.prepare(
          `${SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS}
             AND credential_hash != ?
             AND EXISTS (SELECT 1 FROM persons WHERE person_id = ? AND web_token_hash = ?)${sessionGuard.sql}`,
        ).bind(
          targetPersonId,
          issuedWebTokenHash,
          targetPersonId,
          issuedWebTokenHash,
          ...sessionGuard.binds,
        ),
      );
    }

    if (hasExplicitRole && role === 'admin') {
      stmts.push(
        ...buildSingleAdminCleanupStatements(
          c.env.DB,
          groupId,
          userId,
          targetPersonId,
          status,
          nowIso,
          sessionGuard,
        ),
      );
    }

    if (status === 'removed') {
      stmts.push(
        ...buildRemovedMemberCleanupStatements(c.env.DB, groupId, userId, targetPersonId, {
          sql: `${sessionGuard.sql}${adminRemovalGuard.sql}`,
          binds: [...sessionGuard.binds, ...adminRemovalGuard.binds],
        }),
      );
    }

    const diagIdx = stmts.length;
    stmts.push(buildMemberBatchDiagnosticStmt(c.env.DB, groupId, userId));

    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(
          c,
          409,
          'conflict',
          `Person or Google email '${finalGoogleEmail ?? ''}' is already assigned in this group`,
        );
      }
      throw err;
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[memberStmtIdx]?.meta?.changes ?? 0) === 0) {
      const diagRow = batchRes[diagIdx]?.results?.[0] as MemberBatchDiagRow | undefined;
      return resolveMemberBatchRejection(c, {
        userId,
        role: insertRole,
        hasAdminGuard: Boolean(adminRemovalGuard.sql),
        hasSeatGuard: Boolean(seatLimitGuard.sql),
        hasEmailGuard: Boolean(emailOwnerGuard.sql || emailActiveGuard.sql),
        email: finalGoogleEmail,
        diagRow,
      });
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

    const personId = existing.person_id;
    let googleEmail = existing.google_email ?? null;
    if (body.google_email !== undefined) {
      const emailCheck = normalizeGoogleEmail(body.google_email);
      if (!emailCheck.ok) {
        return jsonError(c, 400, 'bad_request', emailCheck.message);
      }
      googleEmail = emailCheck.value;
    }
    const hasExplicitRole = body.role !== undefined;
    const hasExplicitStatus = body.status !== undefined;
    const hasExplicitWeight = body.share_weight !== undefined;
    const role: MemberRole = body.role ?? existing.role;
    const status: MemberStatus = body.status ?? existing.status;

    const isReactivatingFromRemoved = existing.status === 'removed' && status !== 'removed';
    if (isReactivatingFromRemoved) {
      const dupPersonSeat = await c.env.DB.prepare(SQL_MEMBER_BY_GROUP_PERSON_ACTIVE)
        .bind(groupId, personId)
        .first<{ user_id: string }>();
      if (dupPersonSeat && dupPersonSeat.user_id !== userId) {
        return jsonError(
          c,
          409,
          'conflict',
          `Person '${personId}' already has another active or paused seat in this group`,
        );
      }
    }

    let displayName = body.display_name ?? existing.display_name;
    if (body.display_name === undefined && isReactivatingFromRemoved) {
      const pRow = await c.env.DB.prepare(SQL_PERSON_BY_ID)
        .bind(personId)
        .first<{ display_name: string }>();
      if (pRow?.display_name) {
        displayName = pRow.display_name;
      }
    }

    if (status === 'removed' && isSelfMemberSession(guard.auth, groupId, userId)) {
      return jsonError(c, 400, 'bad_request', 'Cannot remove your own active member account');
    }
    if (isProtectedAdminMutation(existing.role, role, status)) {
      return jsonError(c, 400, 'protected_admin_removal', ADMIN_REMOVAL_ERROR_MSG);
    }
    const needsSeatLimitCheck =
      status !== 'removed' &&
      (existing.status === 'removed' || (hasExplicitRole && role !== existing.role));
    if (needsSeatLimitCheck && !(await checkFamilySeatCapacity(c.env.DB, groupId, userId, role))) {
      return jsonError(c, 400, 'family_seat_limit_reached', FAMILY_SEAT_LIMIT_ERROR_MSG);
    }

    let shareWeight =
      status === 'paused' || status === 'removed'
        ? 0
        : (body.share_weight ?? (existing.status === 'active' ? existing.share_weight : 0));

    // Restore proportional weight when reactivating in custom mode (or 1.0 in equal mode / sole active member)
    let customReactivationWeight: number | null = null;
    if (hasExplicitStatus && !hasExplicitWeight && status === 'active') {
      const resolved = await resolveReactivationShareWeight(c.env.DB, groupId, userId);
      customReactivationWeight = resolved.customFallbackWeight;
      if (existing.status !== 'active' && shareWeight <= 0) {
        shareWeight = resolved.preflightWeight;
      }
    }

    const shouldCheckEmail =
      googleEmail !== null && (body.google_email !== undefined || isReactivatingFromRemoved);
    if (shouldCheckEmail && googleEmail) {
      const emailAvail = await checkEmailAvailability(
        c.env.DB,
        googleEmail,
        personId,
        groupId,
        userId,
        status !== 'removed',
      );
      if (!emailAvail.ok) {
        return jsonError(c, 409, 'conflict', emailAvail.message);
      }
    }

    const modifiesAllocation = hasExplicitStatus || hasExplicitWeight;
    const allowZeroActiveForPausedAdmin = role === 'admin' && status === 'paused';
    const needsActiveMemberGuard =
      modifiesAllocation &&
      (status !== 'active' || shareWeight <= 0) &&
      !allowZeroActiveForPausedAdmin &&
      (status === 'removed' || (existing.status === 'active' && existing.share_weight > 0));

    if (
      needsActiveMemberGuard &&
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

    let otherActiveGroupIdsForRename: string[] = [];
    if (body.display_name !== undefined) {
      const grpRes = await c.env.DB.prepare(SQL_PERSON_ACTIVE_GROUP_IDS)
        .bind(personId)
        .all<{ group_id: string }>();
      otherActiveGroupIdsForRename = (grpRes.results ?? [])
        .map((r) => r.group_id)
        .filter((gid) => gid !== groupId);
    }

    const activeGuard = needsActiveMemberGuard
      ? buildOtherActiveGuard(groupId, userId, role, status, shareWeight)
      : modifiesAllocation && !hasExplicitRole && allowZeroActiveForPausedAdmin
        ? {
            sql: ` AND (
              EXISTS (SELECT 1 FROM members self WHERE self.group_id = ? AND self.user_id = ? AND self.role = 'admin')
              OR EXISTS (SELECT 1 FROM members other WHERE other.group_id = ? AND other.user_id != ? AND other.status = 'active' AND other.share_weight > 0)
            )`,
            binds: [groupId, userId, groupId, userId],
          }
        : { sql: '', binds: [] };
    const adminRemovalGuard = buildNotProtectedAdminGuard(
      groupId,
      userId,
      hasExplicitRole ? role : 'admin',
      status,
    );
    const seatLimitGuard =
      needsSeatLimitCheck || (hasExplicitStatus && status !== 'removed')
        ? buildFamilySeatLimitGuard(groupId, userId, role, status, !needsSeatLimitCheck)
        : { sql: '', binds: [] };
    const promoteNotRemovedGuard =
      hasExplicitRole && role === 'admin' && !hasExplicitStatus
        ? {
            sql: ` AND EXISTS (SELECT 1 FROM members self_active WHERE self_active.group_id = ? AND self_active.user_id = ? AND self_active.status != 'removed')`,
            binds: [groupId, userId],
          }
        : { sql: '', binds: [] };
    const emailOwnerGuard =
      shouldCheckEmail && googleEmail
        ? buildPersonEmailOwnershipGuard(googleEmail, personId)
        : { sql: '', binds: [] };
    const emailActiveGuard =
      shouldCheckEmail && googleEmail && status !== 'removed'
        ? buildActiveEmailExclusivityGuard(googleEmail, groupId, userId)
        : { sql: '', binds: [] };
    const targetExistsSql = ` AND EXISTS (SELECT 1 FROM members WHERE group_id = ? AND user_id = ?)`;
    const targetExistsBinds = [groupId, userId];

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const mutationGuardSql = `${sessionGuard.sql}${activeGuard.sql}${adminRemovalGuard.sql}${seatLimitGuard.sql}${promoteNotRemovedGuard.sql}${emailOwnerGuard.sql}${emailActiveGuard.sql}`;
    const mutationGuardBinds = [
      ...sessionGuard.binds,
      ...activeGuard.binds,
      ...adminRemovalGuard.binds,
      ...seatLimitGuard.binds,
      ...promoteNotRemovedGuard.binds,
      ...emailOwnerGuard.binds,
      ...emailActiveGuard.binds,
    ];
    const combinedGuardSql = `${mutationGuardSql}${targetExistsSql}`;
    const combinedGuardBinds = [...mutationGuardBinds, ...targetExistsBinds];

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        body.display_name !== undefined ? 'all' : true,
        combinedGuardSql,
        combinedGuardBinds,
      ),
    );

    const setClauses: string[] = [];
    const setBinds: unknown[] = [];
    if (body.display_name !== undefined || isReactivatingFromRemoved) {
      setClauses.push('display_name = ?');
      setBinds.push(displayName);
    }
    if (body.google_email !== undefined) {
      setClauses.push('google_email = ?');
      setBinds.push(googleEmail);
    }
    if (hasExplicitRole) {
      setClauses.push('role = ?');
      setBinds.push(role);
    }
    if (hasExplicitStatus) {
      setClauses.push('status = ?');
      setBinds.push(status);
    }
    if (modifiesAllocation) {
      if (customReactivationWeight !== null) {
        setClauses.push(
          `share_weight = CASE WHEN status = 'active' AND share_weight > 0 THEN share_weight ELSE ${SQL_SHARE_MODE_REACTIVATION_WEIGHT_EXPR} END`,
        );
        setBinds.push(groupId, customReactivationWeight);
      } else if (!hasExplicitStatus && hasExplicitWeight) {
        setClauses.push(`share_weight = CASE WHEN status = 'active' THEN ? ELSE 0 END`);
        setBinds.push(body.share_weight);
      } else {
        setClauses.push('share_weight = ?');
        setBinds.push(shareWeight);
      }
    }
    if (setClauses.length === 0) {
      setClauses.push('display_name = display_name');
    }

    const updateStmtIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE members
         SET ${setClauses.join(', ')}
         WHERE group_id = ? AND user_id = ?${mutationGuardSql}`,
      ).bind(...setBinds, groupId, userId, ...mutationGuardBinds),
    );

    if (body.display_name !== undefined) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE persons
           SET display_name = ?, name_customized = 1, updated_at = ?
           WHERE person_id = ?${combinedGuardSql}`,
        ).bind(displayName, nowIso, personId, ...combinedGuardBinds),
        c.env.DB.prepare(`${SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON}${combinedGuardSql}`).bind(
          displayName,
          personId,
          ...combinedGuardBinds,
        ),
      );
      for (const otherGid of otherActiveGroupIdsForRename) {
        stmts.push(
          ...buildBumpStateVersionStatements(
            c.env.DB,
            otherGid,
            nowIso,
            'all',
            combinedGuardSql,
            combinedGuardBinds,
          ),
        );
      }
    }

    if (body.google_email !== undefined && googleEmail !== null) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT OR IGNORE INTO person_emails (email, person_id, created_at)
           SELECT ?, ?, ?
           FROM (SELECT 1)
           WHERE EXISTS (
             SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND google_email = ?
           )${sessionGuard.sql}`,
        ).bind(googleEmail, personId, nowIso, groupId, userId, googleEmail, ...sessionGuard.binds),
      );
    }

    if (hasExplicitRole && role === 'admin') {
      stmts.push(
        ...buildSingleAdminCleanupStatements(
          c.env.DB,
          groupId,
          userId,
          personId,
          status,
          nowIso,
          sessionGuard,
        ),
      );
    }

    if (hasExplicitStatus && status === 'removed') {
      stmts.push(
        ...buildRemovedMemberCleanupStatements(c.env.DB, groupId, userId, personId, {
          sql: `${sessionGuard.sql}${adminRemovalGuard.sql}`,
          binds: [...sessionGuard.binds, ...adminRemovalGuard.binds],
        }),
      );
    }

    const diagIdx = stmts.length;
    stmts.push(buildMemberBatchDiagnosticStmt(c.env.DB, groupId, userId));

    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(
          c,
          409,
          'conflict',
          `Person or Google email '${googleEmail ?? ''}' is already assigned in this group`,
        );
      }
      throw err;
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[updateStmtIdx]?.meta?.changes ?? 0) === 0) {
      const diagRow = batchRes[diagIdx]?.results?.[0] as MemberBatchDiagRow | undefined;
      return resolveMemberBatchRejection(c, {
        checkTargetExists: true,
        userId,
        role,
        hasAdminGuard: Boolean(adminRemovalGuard.sql),
        hasSeatGuard: Boolean(seatLimitGuard.sql),
        hasPromoteNotRemovedGuard: Boolean(promoteNotRemovedGuard.sql),
        hasEmailGuard: Boolean(emailOwnerGuard.sql || emailActiveGuard.sql),
        email: googleEmail,
        diagRow,
      });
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
      `SELECT user_id, person_id, role FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ user_id: string; person_id: string; role: MemberRole }>();
    if (!existing) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }
    if (isProtectedAdminMutation(existing.role, existing.role, 'removed')) {
      return jsonError(c, 400, 'protected_admin_removal', ADMIN_REMOVAL_ERROR_MSG);
    }

    const hasUsage = await c.env.DB.prepare(SQL_MEMBER_HAS_USAGE)
      .bind(groupId, userId)
      .first<{ ok: number }>();

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const adminRemovalGuard = buildNotProtectedAdminGuard(
      groupId,
      userId,
      existing.role,
      'removed',
    );
    const deleteGuard = {
      sql: `${sessionGuard.sql}${adminRemovalGuard.sql}`,
      binds: [...sessionGuard.binds, ...adminRemovalGuard.binds],
    };

    const buildDeleteBatch = (softRemove: boolean) => {
      const s: D1PreparedStatement[] = [];
      if (sessionVerify) s.push(sessionVerify);
      if (softRemove) {
        const memberIdx = s.length + 1;
        s.push(
          c.env.DB.prepare(
            `UPDATE devices SET status = 'revoked' WHERE group_id = ? AND user_id = ?${deleteGuard.sql}`,
          ).bind(groupId, userId, ...deleteGuard.binds),
          c.env.DB.prepare(
            `UPDATE members SET status = 'removed', share_weight = 0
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
          c.env.DB.prepare(`${SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP_USER}${deleteGuard.sql}`).bind(
            groupId,
            userId,
            ...deleteGuard.binds,
          ),
          c.env.DB.prepare(
            `${SQL_WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS}${deleteGuard.sql}`,
          ).bind(existing.person_id, existing.person_id, ...deleteGuard.binds),
        );
        const diagIdx = s.length;
        s.push(buildMemberBatchDiagnosticStmt(c.env.DB, groupId, userId));
        return { stmts: s, memberIdx, diagIdx };
      }

      // Hard-delete path: unbind operator sessions, remove devices, orphaned alert:<uid>:*, member seat,
      // and clean up person's member_link sessions if no active memberships remain.
      s.push(
        c.env.DB.prepare(`${SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP_USER}${deleteGuard.sql}`).bind(
          groupId,
          userId,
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
        c.env.DB.prepare(
          `${SQL_WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS}${deleteGuard.sql}`,
        ).bind(existing.person_id, existing.person_id, ...deleteGuard.binds),
        ...buildBumpStateVersionStatements(
          c.env.DB,
          groupId,
          nowIso,
          true,
          deleteGuard.sql,
          deleteGuard.binds,
        ),
      );
      const diagIdx = s.length;
      s.push(buildMemberBatchDiagnosticStmt(c.env.DB, groupId, userId));
      return { stmts: s, memberIdx: hardMemberIdx, diagIdx };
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
      const diagRow = batchRes[plan.diagIdx]?.results?.[0] as MemberBatchDiagRow | undefined;
      if (adminRemovalGuard.sql && Boolean(diagRow?.target_is_admin)) {
        return jsonError(c, 400, 'protected_admin_removal', ADMIN_REMOVAL_ERROR_MSG);
      }
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }

    return c.json({ deleted: !usedSoftRemove, status: usedSoftRemove ? 'removed' : 'deleted' });
  });

  // POST /v1/admin/members/:user_id/web-link (rotates the member's person-level permanent web login link)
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
      `SELECT m.user_id, m.person_id, m.role, m.status, p.is_operator
       FROM members m
       JOIN persons p ON p.person_id = m.person_id
       WHERE m.group_id = ? AND m.user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{
        user_id: string;
        person_id: string;
        role: MemberRole;
        status: MemberStatus;
        is_operator: number;
      }>();
    if (!member) {
      return jsonError(c, 404, 'not_found', `Member '${userId}' not found`);
    }
    if (member.status === 'removed') {
      return jsonError(c, 400, 'bad_request', 'Cannot generate web link for a removed member');
    }
    if (member.role === 'admin' || member.is_operator === 1) {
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
        `UPDATE persons
         SET web_token_hash = ?, updated_at = ?
         WHERE person_id = ? AND is_operator = 0
           AND EXISTS (
             SELECT 1 FROM members WHERE group_id = ? AND user_id = ? AND status != 'removed' AND role != 'admin'
           )${sessionGuard.sql}`,
      ).bind(webTokenHash, nowIso, member.person_id, groupId, userId, ...sessionGuard.binds),
      c.env.DB.prepare(
        `${SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS}
           AND EXISTS (SELECT 1 FROM persons WHERE person_id = ? AND web_token_hash = ?)${sessionGuard.sql}`,
      ).bind(member.person_id, member.person_id, webTokenHash, ...sessionGuard.binds),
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

    return c.json({ user_id: userId, person_id: member.person_id, web_login_url: webLoginUrl });
  });

  // DELETE /v1/admin/members/:user_id/web-link (revokes the member's person-level permanent web login link)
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

    const member = await c.env.DB.prepare(
      `SELECT person_id FROM members WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, userId)
      .first<{ person_id: string }>();

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    if (member) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE persons SET web_token_hash = NULL, updated_at = ?
           WHERE person_id = ? AND is_operator = 0${sessionGuard.sql}`,
        ).bind(nowIso, member.person_id, ...sessionGuard.binds),
        c.env.DB.prepare(
          `${SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS}
             AND EXISTS (SELECT 1 FROM persons WHERE person_id = ? AND web_token_hash IS NULL)${sessionGuard.sql}`,
        ).bind(member.person_id, member.person_id, ...sessionGuard.binds),
      );
    }

    if (stmts.length > 0) {
      const batchRes = await c.env.DB.batch(stmts);
      if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
        return rejectRevokedAdminSession(c, nowIso);
      }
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
