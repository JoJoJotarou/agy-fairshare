import { DeviceOSSchema, GROUP_OR_DEVICE_ID_RE } from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  authenticateWebSession,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  isAdminBearerToken,
  parseCookie,
  randomTokenHex,
  redeemEnrollCodeAtomic,
  SESSION_COOKIE_NAME,
  sha256Hex,
  verifyCsrf,
} from '../auth.js';
import { SQL_MEMBER_WEB_TOKEN_LOOKUP } from '../db/queries.js';
import { toUtcIso } from '../defaults.js';
import { jsonError, parseJsonBody, SESSION_TTL_SECONDS, type RouteDeps } from '../middleware.js';
import type { Env, MemberRole } from '../types.js';

const EnrollRequestSchema = z.strictObject({
  group_id: z.string().regex(GROUP_OR_DEVICE_ID_RE, 'Invalid group_id format').optional(),
  enroll_code: z.string().min(16, 'enroll_code must be a string of at least 16 chars'),
  device_id: z.string().regex(GROUP_OR_DEVICE_ID_RE, 'Invalid device_id format'),
  os: DeviceOSSchema,
  agent_version: z.string().min(1).max(32, 'agent_version must be 1..32 chars'),
});

const CreateSessionRequestSchema = z.object({
  token: z.string().min(16, 'token must be a string of at least 16 chars'),
  group_id: z.string().optional(),
});

export function createAuthRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // POST /v1/enroll (atomic single-use enroll code -> scoped device_token)
  router.post('/v1/enroll', async (c) => {
    const parsed = await parseJsonBody(c, EnrollRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const nowIso = toUtcIso(deps.getNow());
    const result = await redeemEnrollCodeAtomic(c.env.DB, {
      enrollCode: body.enroll_code,
      requestedGroupId: body.group_id,
      deviceId: body.device_id,
      os: body.os,
      agentVersion: body.agent_version,
      nowIso,
    });

    if (!result.ok) {
      return jsonError(c, result.status, result.error, result.message);
    }

    return c.json({
      group_id: result.group_id,
      group_name: result.group_name,
      user_id: result.user_id,
      google_email: result.google_email,
      device_id: result.device_id,
      device_token: result.device_token,
      enrolled_at: result.enrolled_at,
    });
  });

  // POST /v1/auth/session
  router.post('/v1/auth/session', async (c) => {
    // P1-2: Login CSRF protection: require application/json AND same-origin CSRF check
    const contentType = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return jsonError(c, 415, 'bad_request', 'Content-Type must be application/json');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }

    const parsed = await parseJsonBody(c, CreateSessionRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const expiresAt = toUtcIso(nowMs + SESSION_TTL_SECONDS * 1000);
    const requestedGroupId = body.group_id?.trim() || null;
    const credentialHash = await sha256Hex(body.token);

    let sessionGroupId: string | null;
    let sessionUserId: string | null;
    let sessionRole: MemberRole;
    let authMethod: 'admin_token' | 'member_link';

    if (await isAdminBearerToken(c.env, body.token)) {
      let boundGroupId: string | null = null;
      let boundUserId: string | null = null;
      if (requestedGroupId) {
        const adminMember = await c.env.DB.prepare(
          `SELECT m.group_id, m.user_id
           FROM members m
           JOIN groups g ON g.group_id = m.group_id
           WHERE m.group_id = ? AND g.status = 'active' AND m.status != 'removed'
           ORDER BY CASE WHEN m.role = 'admin' THEN 0 ELSE 1 END, m.joined_at ASC
           LIMIT 1`,
        )
          .bind(requestedGroupId)
          .first<{ group_id: string; user_id: string }>();
        boundGroupId = adminMember?.group_id ?? null;
        boundUserId = adminMember?.user_id ?? null;
      }

      sessionGroupId = boundGroupId;
      sessionUserId = boundUserId;
      sessionRole = 'admin';
      authMethod = 'admin_token';
    } else {
      const memberRow = await c.env.DB.prepare(SQL_MEMBER_WEB_TOKEN_LOOKUP)
        .bind(credentialHash)
        .first<{ group_id: string; user_id: string; role: MemberRole }>();

      if (!memberRow || memberRow.role === 'admin') {
        return jsonError(c, 401, 'unauthorized', 'Invalid token or removed member');
      }
      sessionGroupId = memberRow.group_id;
      sessionUserId = memberRow.user_id;
      sessionRole = memberRow.role;
      authMethod = 'member_link';
    }

    const sessionToken = randomTokenHex(32);
    const sessionHash = await sha256Hex(sessionToken);

    await c.env.DB.prepare(
      `INSERT INTO web_sessions (session_hash, group_id, user_id, auth_method, credential_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        sessionHash,
        sessionGroupId,
        sessionUserId,
        authMethod,
        credentialHash,
        expiresAt,
        nowIso,
      )
      .run();

    const isSecure = new URL(c.req.url).protocol === 'https:';
    c.header('Set-Cookie', buildSessionCookieHeader(sessionToken, SESSION_TTL_SECONDS, isSecure));

    return c.json({
      user_id: sessionUserId,
      role: sessionRole,
      expires_at: expiresAt,
    });
  });

  // DELETE /v1/auth/session
  router.delete('/v1/auth/session', async (c) => {
    const cookieToken = parseCookie(c.req.header('cookie') ?? null, SESSION_COOKIE_NAME);
    if (!cookieToken) {
      return jsonError(c, 401, 'unauthorized', 'Active session cookie required');
    }
    if (!verifyCsrf(c.req.raw)) {
      return jsonError(c, 403, 'csrf_rejected', 'Same-origin CSRF check failed');
    }

    const nowIso = toUtcIso(deps.getNow());
    const session = await authenticateWebSession(c.env.DB, cookieToken, nowIso, c.env);
    const sessionHash = await sha256Hex(cookieToken);
    await c.env.DB.prepare(`DELETE FROM web_sessions WHERE session_hash = ?`)
      .bind(sessionHash)
      .run();

    const isSecure = new URL(c.req.url).protocol === 'https:';
    c.header('Set-Cookie', buildClearSessionCookieHeader(isSecure));

    if (!session) {
      return jsonError(c, 401, 'unauthorized', 'Session expired or invalid');
    }
    return c.body(null, 204);
  });

  return router;
}
