import type { Context, MiddlewareHandler } from 'hono';
import type { z } from 'zod';
import {
  authenticateAny,
  authenticateWebSession,
  parseCookie,
  randomTokenHex,
  SESSION_COOKIE_NAME,
  verifyCsrf,
} from './auth.js';
import { calKvKey, LEGACY_REL_SD_SENTINEL } from './calEstimator.js';
import { SQL_GROUP_FIRST_ACTIVE } from './db/queries.js';
import { POOLS, round2, TIER_PRESETS, WINDOWS } from './defaults.js';
import type {
  AuthContext,
  Env,
  ErrorCode,
  MemberDbRow,
  MemberRecord,
  MemberSessionBinding,
  PlanTier,
} from './types.js';

export interface RouteDeps {
  getNow: () => Date;
  fetchImpl: typeof fetch;
}

export type HttpStatus =
  | 200
  | 201
  | 204
  | 304
  | 400
  | 401
  | 403
  | 404
  | 409
  | 413
  | 415
  | 500
  | 503;

export const MAX_FUTURE_WATERMARK_MS = 5 * 60_000; // 5 minutes
export const SESSION_TTL_SECONDS = 7 * 86400;
export const ENROLL_TTL_SECONDS = 24 * 3600;

export function jsonError(
  c: Context<{ Bindings: Env }>,
  status: HttpStatus,
  error: ErrorCode,
  message: string,
): Response {
  return c.json({ error, message }, status as 400);
}

/**
 * Parse and validate a JSON request body against a Zod schema.
 */
export async function parseJsonBody<T extends z.ZodType>(
  c: Context<{ Bindings: Env }>,
  schema: T,
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, response: jsonError(c, 400, 'bad_request', 'Invalid JSON body') };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path?.length ? `${first.path.join('.')}: ` : '';
    const msg = first ? `${path}${first.message}` : 'Invalid request body';
    return { ok: false, response: jsonError(c, 400, 'bad_request', msg) };
  }
  return { ok: true, data: parsed.data };
}

/**
 * Security headers across all responses + strict Cache-Control: no-store on sensitive endpoints
 * (including GET /v1/breakdown).
 */
export const securityHeadersMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  const p = c.req.path;
  if (
    p.startsWith('/v1/admin/') ||
    p.startsWith('/v1/auth/') ||
    p.startsWith('/v1/me/') ||
    p === '/v1/groups' ||
    p === '/v1/breakdown' ||
    p === '/v1/events/recent'
  ) {
    c.header('Cache-Control', 'no-store');
  }
};

export function isWorkerOperator(auth: AuthContext): boolean {
  return (
    auth.kind === 'admin_bearer' ||
    (auth.kind === 'web_session' && auth.authMethod === 'admin_token')
  );
}

export async function resolveTargetGroupId(
  db: D1Database,
  auth: AuthContext,
  requestedGroupId: string | null | undefined,
): Promise<
  | { ok: true; groupId: string }
  | { ok: false; status: 403 | 404; error: ErrorCode; message: string }
> {
  const reqId = requestedGroupId?.trim() || null;

  if (auth.kind === 'device') {
    if (reqId && reqId !== auth.groupId) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: 'Device token is strictly scoped to its enrolled group',
      };
    }
    return { ok: true, groupId: auth.groupId! };
  }

  if (auth.kind === 'web_session' && auth.authMethod !== 'admin_token') {
    if (reqId) {
      const authorized =
        auth.memberships?.some((m) => m.groupId === reqId) || reqId === auth.groupId;
      if (!authorized) {
        return {
          ok: false,
          status: 403,
          error: 'forbidden',
          message: 'Member session is not authorized for requested group',
        };
      }
      return { ok: true, groupId: reqId };
    }
    return { ok: true, groupId: auth.groupId! };
  }

  // AdminBearerAuth or admin_token web session
  const candidateId = reqId ?? auth.groupId;
  if (candidateId) {
    const row = await db
      .prepare(`SELECT group_id FROM groups WHERE group_id = ? AND status = 'active'`)
      .bind(candidateId)
      .first<{ group_id: string }>();
    if (!row) {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: `Active group '${candidateId}' not found`,
      };
    }
    return { ok: true, groupId: row.group_id };
  }

  const firstGroup = await db.prepare(SQL_GROUP_FIRST_ACTIVE).first<{ group_id: string }>();
  if (!firstGroup) {
    return {
      ok: false,
      status: 404,
      error: 'not_found',
      message: 'No active family group exists yet',
    };
  }
  return { ok: true, groupId: firstGroup.group_id };
}

export function resolveMemberBinding(
  auth: AuthContext,
  groupId: string,
): MemberSessionBinding | null {
  const fromMemberships = auth.memberships?.find((m) => m.groupId === groupId);
  if (fromMemberships) return fromMemberships;
  if (auth.groupId === groupId && auth.userId) {
    return {
      groupId: auth.groupId,
      userId: auth.userId,
      role: auth.role,
      memberStatus: auth.memberStatus ?? 'active',
    };
  }
  return null;
}

export async function requireAdmin(
  c: Context<{ Bindings: Env }>,
  nowIso: string,
  mutating: boolean,
): Promise<{ ok: true; auth: AuthContext } | { ok: false; response: Response }> {
  const auth = await authenticateAny(c.req.raw, c.env, nowIso);
  if (!auth) {
    return { ok: false, response: jsonError(c, 401, 'unauthorized', 'Authentication required') };
  }
  if (auth.kind === 'device' || auth.role !== 'admin') {
    return { ok: false, response: jsonError(c, 403, 'forbidden', 'Admin privileges required') };
  }
  if (mutating && auth.kind === 'web_session' && !verifyCsrf(c.req.raw)) {
    return {
      ok: false,
      response: jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed'),
    };
  }
  return { ok: true, auth };
}

/**
 * P1-1: Atomic SQL guard for cookie-authenticated admin mutations inside db.batch().
 */
export function buildAdminSessionGuardClause(
  auth: AuthContext,
  nowIso: string,
): { sql: string; binds: unknown[] } {
  if (auth.kind !== 'web_session' || !auth.sessionHash) {
    return { sql: '', binds: [] };
  }
  return {
    sql: ` AND EXISTS (
      SELECT 1 FROM web_sessions s
      WHERE s.session_hash = ?
        AND s.expires_at > ?
        AND s.auth_method = 'admin_token'
    )`,
    binds: [auth.sessionHash, nowIso],
  };
}

export function buildAdminSessionVerifyStmt(
  db: D1Database,
  auth: AuthContext,
  nowIso: string,
): D1PreparedStatement | null {
  if (auth.kind !== 'web_session' || !auth.sessionHash) {
    return null;
  }
  return db
    .prepare(
      `UPDATE web_sessions
       SET expires_at = expires_at
       WHERE session_hash = ?
         AND expires_at > ?
         AND auth_method = 'admin_token'`,
    )
    .bind(auth.sessionHash, nowIso);
}

export async function rejectRevokedAdminSession(
  c: Context<{ Bindings: Env }>,
  nowIso: string,
): Promise<Response> {
  const cookieToken = parseCookie(c.req.header('cookie') ?? null, SESSION_COOKIE_NAME);
  if (cookieToken) {
    const stillValid = await authenticateWebSession(c.env.DB, cookieToken, nowIso, c.env);
    if (stillValid && stillValid.role !== 'admin') {
      return jsonError(c, 403, 'forbidden', 'Admin privileges revoked');
    }
  }
  return jsonError(c, 401, 'unauthorized', 'Session expired, rotated, or member removed');
}

export function toMemberRecord(row: MemberDbRow, activeWeightSum = 0): MemberRecord {
  const effectiveSharePct =
    row.status === 'active' && row.share_weight > 0 && activeWeightSum > 0
      ? round2((row.share_weight / activeWeightSum) * 100)
      : 0;
  return {
    user_id: row.user_id,
    person_id: row.person_id,
    display_name: row.display_name,
    google_email: row.google_email ?? null,
    role: row.role,
    status: row.status,
    share_weight: row.share_weight,
    effective_share_pct: effectiveSharePct,
    has_web_link: row.role !== 'admin' && Boolean(row.web_token_hash),
    joined_at: row.joined_at,
  };
}

export function toMemberRecordsWithNormalizedShares(rows: MemberDbRow[]): MemberRecord[] {
  let total = 0;
  for (const r of rows) {
    if (r.status === 'active' && r.share_weight > 0) {
      total += r.share_weight;
    }
  }
  return rows.map((r) => toMemberRecord(r, total));
}

export function generateGroupId(): string {
  return `grp_${randomTokenHex(5)}`;
}

export function generateUserId(): string {
  return `usr_${randomTokenHex(4)}`;
}

export function generatePersonId(): string {
  return `per_${randomTokenHex(6)}`;
}

/**
 * Sync preset window caps on plan_tier change AND reset preset calibration state
 * so old-tier priors never pollute new-tier calibration.
 */
export function buildPresetCapSyncStatements(
  db: D1Database,
  groupId: string,
  planTier: PlanTier,
  nowIso: string,
  guardSql = '',
  guardBinds: unknown[] = [],
): D1PreparedStatement[] {
  const preset = TIER_PRESETS[planTier] ?? TIER_PRESETS.ultra_5x;
  const stmts: D1PreparedStatement[] = [];
  for (const pool of POOLS) {
    for (const win of WINDOWS) {
      const capUsd = preset[pool][win];
      stmts.push(
        db
          .prepare(
            `UPDATE quota_windows
             SET cap_usd = ?, cap_rel_sd = NULL, updated_at = ?
             WHERE group_id = ? AND pool_id = ? AND window_type = ? AND cap_source = 'preset'${guardSql}`,
          )
          .bind(capUsd, nowIso, groupId, pool, win, ...guardBinds),
        db
          .prepare(
            `UPDATE cap_cycles
             SET prior_cap_usd = ?, prior_rel_sd = ?, cap_usd = ?, rel_sd = ?, updated_at = ?
             WHERE group_id = ? AND pool_id = ? AND window_type = ?
               AND finalized_at IS NULL AND prior_source = 'preset'${guardSql}`,
          )
          .bind(
            capUsd,
            LEGACY_REL_SD_SENTINEL,
            capUsd,
            LEGACY_REL_SD_SENTINEL,
            nowIso,
            groupId,
            pool,
            win,
            ...guardBinds,
          ),
        db
          .prepare(
            `DELETE FROM config_kv
             WHERE group_id = ? AND key IN (?, ?, ?, ?)
               AND EXISTS (
                 SELECT 1 FROM quota_windows
                 WHERE group_id = ? AND pool_id = ? AND window_type = ? AND cap_source = 'preset'
               )${guardSql}`,
          )
          .bind(
            groupId,
            calKvKey(pool, win),
            `cal3:${pool}:${win}`,
            `cal2:${pool}:${win}`,
            `cal:${pool}:${win}`,
            groupId,
            pool,
            win,
            ...guardBinds,
          ),
      );
    }
  }
  return stmts;
}

export function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('UNIQUE') || msg.includes('PRIMARY KEY');
}

export function isForeignKeyConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('FOREIGN KEY');
}
