import type { AuthContext, DeviceOS, Env, MemberRole, MemberStatus } from './types.js';

export const SESSION_COOKIE_NAME = 'agy_session';

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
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

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export function parseAdminTokens(env: Env): string[] {
  if (!env.ADMIN_TOKENS || typeof env.ADMIN_TOKENS !== 'string') return [];
  return env.ADMIN_TOKENS.split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

export function isAdminBearerToken(env: Env, token: string): boolean {
  const tokens = parseAdminTokens(env);
  if (tokens.length === 0 || token.length === 0) return false;
  let matched = false;
  for (const candidate of tokens) {
    if (constantTimeEqual(token, candidate)) {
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
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function buildSessionCookieHeader(token: string, maxAgeSeconds: number, secure = true): string {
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
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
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
  const row = await db
    .prepare(
      `SELECT d.group_id, d.device_id, d.user_id, d.status AS device_status, m.status AS member_status, m.role, g.name AS group_name
       FROM devices d
       JOIN members m ON m.group_id = d.group_id AND m.user_id = d.user_id
       JOIN groups g  ON g.group_id = d.group_id
       WHERE d.token_hash = ?
         AND d.status = 'active'
         AND m.status != 'removed'
         AND g.status = 'active'`,
    )
    .bind(tokenHash)
    .first<{
      group_id: string;
      device_id: string;
      user_id: string;
      device_status: string;
      member_status: MemberStatus;
      role: MemberRole;
      group_name: string;
    }>();

  if (!row) return null;
  return {
    kind: 'device',
    role: row.role,
    groupId: row.group_id,
    userId: row.user_id,
    deviceId: row.device_id,
    memberStatus: row.member_status,
  };
}

/**
 * Q6: Authenticate WebSessionCookieAuth cookie AND verify member is not removed AND group is active.
 */
export async function authenticateWebSession(
  db: D1Database,
  sessionToken: string,
  nowIso: string,
): Promise<AuthContext | null> {
  const sessionHash = await sha256Hex(sessionToken);
  const row = await db
    .prepare(
      `SELECT s.group_id, s.user_id, s.auth_method, s.expires_at, m.status AS member_status, m.role, g.name AS group_name
       FROM web_sessions s
       JOIN members m ON m.group_id = s.group_id AND m.user_id = s.user_id
       JOIN groups g  ON g.group_id = s.group_id
       WHERE s.session_hash = ?
         AND s.expires_at > ?
         AND m.status != 'removed'
         AND g.status = 'active'`,
    )
    .bind(sessionHash, nowIso)
    .first<{
      group_id: string;
      user_id: string;
      auth_method: 'admin_token' | 'member_link';
      expires_at: string;
      member_status: MemberStatus;
      role: MemberRole;
      group_name: string;
    }>();

  if (!row) return null;
  return {
    kind: 'web_session',
    role: row.auth_method === 'admin_token' ? 'admin' : row.role,
    groupId: row.group_id,
    userId: row.user_id,
    authMethod: row.auth_method,
    memberStatus: row.member_status,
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
    if (isAdminBearerToken(env, bearer)) {
      return {
        kind: 'admin_bearer',
        role: 'admin',
        groupId: null,
        userId: null,
      };
    }
    return authenticateDevice(env.DB, bearer);
  }

  const cookieToken = parseCookie(req.headers.get('cookie'), SESSION_COOKIE_NAME);
  if (cookieToken) {
    return authenticateWebSession(env.DB, cookieToken, nowIso);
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
      user_id: string;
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
        .prepare(`SELECT group_id, value_json FROM config_kv WHERE group_id = ? AND key = ?`)
        .bind(params.requestedGroupId, enrollKey)
        .first<{ group_id: string; value_json: string }>()
    : await db
        .prepare(`SELECT group_id, value_json FROM config_kv WHERE key = ? LIMIT 1`)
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
             WHERE group_id = ? AND key = ? AND json_extract(value_json, '$.expires_at') > ?
           )
           AND EXISTS (
             SELECT 1 FROM members
             WHERE group_id = ? AND user_id = ? AND status != 'removed'
           )
           AND EXISTS (
             SELECT 1 FROM groups
             WHERE group_id = ? AND status = 'active'
           )`,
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
           WHERE group_id = ? AND key = ?
             AND EXISTS (
               SELECT 1 FROM devices
               WHERE group_id = ? AND device_id = ? AND token_hash = ?
             )`,
        )
        .bind(groupId, enrollKey, groupId, params.deviceId, deviceTokenHash),
    ]);

    const insertedChanges = results[0]?.meta?.changes ?? 0;
    if (insertedChanges !== 1) {
      return {
        ok: false,
        status: 401,
        error: 'unauthorized',
        message: 'Enroll code already used, expired, or member removed',
      };
    }

    return {
      ok: true,
      group_id: groupId,
      user_id: userId,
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
