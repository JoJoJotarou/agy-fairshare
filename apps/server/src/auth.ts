import { OPERATOR_PERSON_ID } from '@agy-fairshare/shared';
import {
  SQL_ENROLL_LOOKUP_BY_KEY,
  SQL_PERSON_ACTIVE_MEMBER_SESSIONS,
  SQL_Q5_AUTH_DEVICE,
  SQL_Q6_AUTH_WEB_SESSION,
  SQL_Q9_CONFIG_KV_GET,
} from './db/queries.js';
import { buildBumpStateVersionStatements } from './state.js';
import type {
  AuthContext,
  DeviceOS,
  Env,
  MemberRole,
  MemberSessionBinding,
  MemberStatus,
} from './types.js';

export const SESSION_COOKIE_NAME = 'agy_session';
export const MIN_ADMIN_TOKEN_LENGTH = 16;
export const MAX_SESSION_MEMBERSHIPS = 20;

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = await sha256Bytes(input);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function randomTokenHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function parseAdminTokens(env: Env): string[] {
  if (!env.ADMIN_TOKENS || typeof env.ADMIN_TOKENS !== 'string') return [];
  return env.ADMIN_TOKENS.split(',')
    .map((t) => t.trim())
    .filter((t) => t.length >= MIN_ADMIN_TOKEN_LENGTH);
}

export async function isAdminBearerToken(env: Env, token: string): Promise<boolean> {
  const tokens = parseAdminTokens(env);
  if (tokens.length === 0 || token.length < MIN_ADMIN_TOKEN_LENGTH) return false;
  const tokenDigest = await sha256Bytes(token);
  let matched = false;
  for (const candidate of tokens) {
    const candidateDigest = await sha256Bytes(candidate);
    if (constantTimeEqualBytes(tokenDigest, candidateDigest)) {
      matched = true;
    }
  }
  return matched;
}

export async function isAdminTokenHash(env: Env, tokenHashHex: string): Promise<boolean> {
  const tokens = parseAdminTokens(env);
  if (tokens.length === 0 || !/^[0-9a-f]{64}$/.test(tokenHashHex)) return false;
  const targetBytes = new TextEncoder().encode(tokenHashHex);
  let matched = false;
  for (const candidate of tokens) {
    const candidateHex = await sha256Hex(candidate);
    if (constantTimeEqualBytes(targetBytes, new TextEncoder().encode(candidateHex))) {
      matched = true;
    }
  }
  return matched;
}

export function extractBearerToken(req: Request): string | null {
  const auth = req.headers.get('authorization');
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1].trim() : null;
}

export function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function buildSessionCookieHeader(
  token: string,
  maxAgeSeconds: number,
  secure = true,
): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookieHeader(secure = true): string {
  const attrs = [`${SESSION_COOKIE_NAME}=`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * Enforce Origin / Sec-Fetch-Site same-origin CSRF check on cookie-authenticated mutations.
 */
export function verifyCsrf(req: Request): boolean {
  const reqOrigin = new URL(req.url).origin;
  const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase() ?? null;
  const origin = req.headers.get('origin')?.trim() ?? null;
  const referer = req.headers.get('referer')?.trim() ?? null;

  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }

  if (origin) {
    return origin === reqOrigin;
  }

  if (secFetchSite === 'same-origin') {
    return true;
  }

  if (referer) {
    try {
      return new URL(referer).origin === reqOrigin;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Q5: Authenticate DeviceBearerAuth token AND verify member is not removed AND group is active.
 */
export async function authenticateDevice(
  db: D1Database,
  bearerToken: string,
): Promise<AuthContext | null> {
  const tokenHash = await sha256Hex(bearerToken);
  const row = await db.prepare(SQL_Q5_AUTH_DEVICE).bind(tokenHash).first<{
    group_id: string;
    device_id: string;
    user_id: string;
    person_id: string;
    device_status: string;
    os: DeviceOS;
    last_seen_at: string;
    logs_flushed_until: string;
    clock_skew_ms: number;
    member_status: MemberStatus;
    role: MemberRole;
    group_name: string;
  }>();

  if (!row) return null;
  return {
    kind: 'device',
    role: row.role,
    personId: row.person_id,
    groupId: row.group_id,
    userId: row.user_id,
    deviceId: row.device_id,
    deviceOs: row.os,
    lastSeenAt: row.last_seen_at,
    logsFlushedUntil: row.logs_flushed_until,
    clockSkewMs: Number(row.clock_skew_ms ?? 0),
    tokenHash,
    memberStatus: row.member_status,
  };
}

/**
 * Q6: Authenticate WebSessionCookieAuth cookie against persons + live memberships.
 * - admin_token: verifies credential_hash against current ADMIN_TOKENS and binds personId='operator'.
 * - member_link: verifies persons.web_token_hash === credential_hash (is_operator = 0) and
 *   dynamically loads all active non-admin memberships for that person across active groups.
 */
export async function authenticateWebSession(
  db: D1Database,
  sessionToken: string,
  nowIso: string,
  env?: Env,
): Promise<AuthContext | null> {
  const sessionHash = await sha256Hex(sessionToken);
  const row = await db.prepare(SQL_Q6_AUTH_WEB_SESSION).bind(sessionHash, nowIso).first<{
    person_id: string | null;
    group_id: string | null;
    user_id: string | null;
    auth_method: 'admin_token' | 'member_link';
    credential_hash: string;
    expires_at: string;
    person_is_operator: number | null;
    person_web_token_hash: string | null;
  }>();

  if (!row) return null;

  if (row.auth_method === 'admin_token') {
    if (!env || !(await isAdminTokenHash(env, row.credential_hash))) {
      return null;
    }
    return {
      kind: 'web_session',
      role: 'admin',
      personId: row.person_id ?? OPERATOR_PERSON_ID,
      groupId: row.group_id,
      userId: row.user_id,
      sessionHash,
      credentialHash: row.credential_hash,
      authMethod: 'admin_token',
    };
  }

  if (
    !row.person_id ||
    row.person_is_operator !== 0 ||
    !row.credential_hash ||
    !row.person_web_token_hash ||
    row.credential_hash !== row.person_web_token_hash
  ) {
    return null;
  }

  const membershipsRes = await db
    .prepare(SQL_PERSON_ACTIVE_MEMBER_SESSIONS)
    .bind(row.person_id)
    .all<{
      group_id: string;
      user_id: string;
      role: MemberRole;
      member_status: MemberStatus;
    }>();

  const memberships: MemberSessionBinding[] = [];
  const seenGroups = new Set<string>();
  for (const m of membershipsRes.results ?? []) {
    if (seenGroups.has(m.group_id)) continue;
    seenGroups.add(m.group_id);
    memberships.push({
      groupId: m.group_id,
      userId: m.user_id,
      role: m.role,
      memberStatus: m.member_status,
    });
    if (memberships.length >= MAX_SESSION_MEMBERSHIPS) break;
  }

  if (memberships.length === 0) {
    return null;
  }

  const primary = memberships[0]!;
  return {
    kind: 'web_session',
    role: primary.role,
    personId: row.person_id,
    groupId: primary.groupId,
    userId: primary.userId,
    sessionHash,
    credentialHash: row.credential_hash,
    authMethod: 'member_link',
    memberStatus: primary.memberStatus,
    memberships,
  };
}

/**
 * Authenticate caller via AdminBearerAuth, DeviceBearerAuth, or WebSessionCookie.
 */
export async function authenticateAny(
  req: Request,
  env: Env,
  nowIso: string,
): Promise<AuthContext | null> {
  const bearer = extractBearerToken(req);
  if (bearer) {
    if (await isAdminBearerToken(env, bearer)) {
      return {
        kind: 'admin_bearer',
        role: 'admin',
        personId: OPERATOR_PERSON_ID,
        groupId: null,
        userId: null,
      };
    }
    return authenticateDevice(env.DB, bearer);
  }

  const cookieToken = parseCookie(req.headers.get('cookie'), SESSION_COOKIE_NAME);
  if (cookieToken) {
    return authenticateWebSession(env.DB, cookieToken, nowIso, env);
  }

  return null;
}

export interface EnrollRedemptionParams {
  enrollCode: string;
  requestedGroupId?: string;
  deviceId: string;
  os: DeviceOS;
  agentVersion: string;
  nowIso: string;
}

export type EnrollRedemptionResult =
  | {
      ok: true;
      group_id: string;
      group_name: string;
      user_id: string;
      google_email: string | null;
      device_id: string;
      device_token: string;
      enrolled_at: string;
    }
  | {
      ok: false;
      status: 401 | 409;
      error: 'unauthorized' | 'conflict';
      message: string;
    };

/**
 * Atomically redeem a single-use enroll code ('enroll:<sha256>' in config_kv) and create the device
 * in ONE D1 db.batch() transaction.
 * - Concurrent redemptions succeed at most once (INSERT ... SELECT WHERE EXISTS).
 * - Duplicate device_id triggers UNIQUE constraint error, rolling back the entire batch and preserving enroll:<sha256>!
 */
export async function redeemEnrollCodeAtomic(
  db: D1Database,
  params: EnrollRedemptionParams,
): Promise<EnrollRedemptionResult> {
  const codeHash = await sha256Hex(params.enrollCode);
  const enrollKey = `enroll:${codeHash}`;

  const kvRow = params.requestedGroupId
    ? await db
        .prepare(SQL_Q9_CONFIG_KV_GET)
        .bind(params.requestedGroupId, enrollKey)
        .first<{ value_json: string }>()
        .then((r) => (r ? { group_id: params.requestedGroupId!, value_json: r.value_json } : null))
    : await db
        .prepare(SQL_ENROLL_LOOKUP_BY_KEY)
        .bind(enrollKey)
        .first<{ group_id: string; value_json: string }>();

  if (!kvRow) {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Invalid, expired, or already-used enroll code',
    };
  }

  let parsed: { user_id?: string; expires_at?: string };
  try {
    parsed = JSON.parse(kvRow.value_json) as { user_id?: string; expires_at?: string };
  } catch {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Corrupted enroll code record',
    };
  }

  if (!parsed.user_id || !parsed.expires_at || parsed.expires_at <= params.nowIso) {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Enroll code has expired',
    };
  }

  const groupId = kvRow.group_id;
  const userId = parsed.user_id;
  const deviceToken = `agy_dev_${randomTokenHex(32)}`;
  const deviceTokenHash = await sha256Hex(deviceToken);

  const enrolledDeviceGuardSql = ` AND EXISTS (
    SELECT 1 FROM devices
    WHERE group_id = ? AND device_id = ? AND token_hash = ?
  )`;
  const enrolledDeviceGuardBinds = [groupId, params.deviceId, deviceTokenHash];

  try {
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO devices (
             group_id, device_id, user_id, token_hash, status, os, agent_version,
             enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms
           )
           SELECT ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 0
           WHERE EXISTS (
             SELECT 1 FROM config_kv
             WHERE group_id = ? AND key = ? AND json_valid(value_json) = 1 AND json_extract(value_json, '$.expires_at') > ?
           )
           AND EXISTS (
             SELECT 1 FROM members
             WHERE group_id = ? AND user_id = ? AND status != 'removed'
           )
           AND EXISTS (
             SELECT 1 FROM groups
             WHERE group_id = ? AND status = 'active'
           )
           ON CONFLICT(group_id, device_id) DO UPDATE SET
             token_hash = excluded.token_hash,
             status = 'active',
             os = excluded.os,
             agent_version = excluded.agent_version,
             enrolled_at = excluded.enrolled_at,
             last_seen_at = excluded.last_seen_at
           WHERE devices.user_id = excluded.user_id`,
        )
        .bind(
          groupId,
          params.deviceId,
          userId,
          deviceTokenHash,
          params.os,
          params.agentVersion,
          params.nowIso,
          params.nowIso,
          params.nowIso,
          groupId,
          enrollKey,
          params.nowIso,
          groupId,
          userId,
          groupId,
        ),
      db
        .prepare(
          `DELETE FROM config_kv
           WHERE group_id = ? AND key = ?${enrolledDeviceGuardSql}`,
        )
        .bind(groupId, enrollKey, ...enrolledDeviceGuardBinds),
      ...buildBumpStateVersionStatements(
        db,
        groupId,
        params.nowIso,
        'state_only',
        enrolledDeviceGuardSql,
        enrolledDeviceGuardBinds,
      ),
    ]);

    const insertedChanges = results[0]?.meta?.changes ?? 0;
    if (insertedChanges !== 1) {
      // Distinguish conflict with another member's device_id (preserve enroll code -> 409)
      const ownerRow = await db
        .prepare(
          `SELECT d.user_id, g.name AS group_name
           FROM devices d
           JOIN groups g ON g.group_id = d.group_id
           WHERE d.group_id = ? AND d.device_id = ?`,
        )
        .bind(groupId, params.deviceId)
        .first<{ user_id: string; group_name: string }>();
      if (ownerRow && ownerRow.user_id !== userId) {
        return {
          ok: false,
          status: 409,
          error: 'conflict',
          message: `device_id '${params.deviceId}' is already registered by another member in group '${ownerRow.group_name}' (enroll code preserved)`,
        };
      }
      return {
        ok: false,
        status: 401,
        error: 'unauthorized',
        message: 'Enroll code already used, expired, or member removed',
      };
    }

    const metaRow = await db
      .prepare(
        `SELECT g.name AS group_name, m.google_email
         FROM groups g
         JOIN members m ON m.group_id = g.group_id
         WHERE g.group_id = ? AND m.user_id = ?`,
      )
      .bind(groupId, userId)
      .first<{ group_name: string; google_email: string | null }>();

    return {
      ok: true,
      group_id: groupId,
      group_name: metaRow?.group_name ?? groupId,
      user_id: userId,
      google_email: metaRow?.google_email ?? null,
      device_id: params.deviceId,
      device_token: deviceToken,
      enrolled_at: params.nowIso,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('UNIQUE') || msg.includes('PRIMARY KEY') || msg.includes('constraint')) {
      return {
        ok: false,
        status: 409,
        error: 'conflict',
        message: `device_id '${params.deviceId}' is already registered in group '${groupId}' (enroll code preserved)`,
      };
    }
    throw err;
  }
}
