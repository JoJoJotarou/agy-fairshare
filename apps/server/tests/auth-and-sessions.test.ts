import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/auth.js';
import {
  createDefaultGroupConfig,
  groupNotifierEnvPrefix,
  sanitizeGroupIdForEnv,
  toUtcIso,
} from '../src/defaults.js';
import { dispatchNotifications } from '../src/notify.js';
import type { Env } from '../src/types.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  FRIENDS_PREFIX,
  HOME_PREFIX,
  makeEventId,
  SAME_ORIGIN_HEADERS,
  type ServerTestHarness,
} from './test-helpers.js';

describe('Auth, Sessions, Single-Admin Identity & Notifier Security', () => {
  let h: ServerTestHarness;

  beforeEach(() => {
    h = createServerTestHarness({ nowIso: '2026-12-07T14:30:00Z' });
  });

  afterEach(() => {
    h.close();
  });

  it('blocks login CSRF (cross-origin 403, text/plain 415) and invalidates sessions on web_token_hash & ADMIN_TOKENS rotation', async () => {
    const { bobWebToken } = await h.seedGroupWithMembers('home-ultra');

    // Cross-origin login -> 403
    expect(
      (
        await h.req('/v1/auth/session', {
          method: 'POST',
          headers: { Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' },
          body: JSON.stringify({ token: bobWebToken }),
        })
      ).status,
    ).toBe(403);

    // Missing Origin/Sec-Fetch-Site -> 403
    expect(
      (
        await h.req('/v1/auth/session', {
          method: 'POST',
          body: JSON.stringify({ token: bobWebToken }),
        })
      ).status,
    ).toBe(403);

    // text/plain simple CORS request -> 415
    expect(
      (
        await h.req('/v1/auth/session', {
          method: 'POST',
          headers: { ...SAME_ORIGIN_HEADERS, 'Content-Type': 'text/plain' },
          body: JSON.stringify({ token: bobWebToken }),
        })
      ).status,
    ).toBe(415);

    // Legitimate member login works
    const mLogin = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: bobWebToken }),
    });
    expect(mLogin.status).toBe(200);
    const memberCookie = mLogin.headers.get('set-cookie')!.split(';')[0];
    expect((await h.req('/v1/state', { cookie: memberCookie })).status).toBe(200);

    // Rotate Bob's web_token_hash -> old member session immediately fails with 401!
    const rotRes = await h.req('/v1/admin/members?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'bob',
        display_name: 'Bob',
        role: 'member',
        status: 'active',
        share_weight: 0.5,
        rotate_web_token: true,
      }),
    });
    expect(rotRes.status).toBe(200);
    expect((await h.req('/v1/state', { cookie: memberCookie })).status).toBe(401);

    // Operator admin_token session -> rotate ADMIN_TOKENS -> immediately invalidated (401)!
    const opLogin = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    expect(opLogin.status).toBe(200);
    const opCookie = opLogin.headers.get('set-cookie')!.split(';')[0];
    expect((await h.req('/v1/groups', { cookie: opCookie })).status).toBe(200);

    h.env.ADMIN_TOKENS = 'brand_new_rotated_admin_token_2027';
    expect((await h.req('/v1/groups', { cookie: opCookie })).status).toBe(401);
  });

  it('rejects member session from POST /v1/admin/groups (403) while allowing operator admin_token session (201)', async () => {
    const { bobWebToken } = await h.seedGroupWithMembers('home-ultra');

    const bobLogin = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: bobWebToken }),
    });
    expect(bobLogin.status).toBe(200);
    const bobCookie = bobLogin.headers.get('set-cookie')!.split(';')[0];

    const blocked = await h.req('/v1/admin/groups', {
      method: 'POST',
      cookie: bobCookie,
      sameOrigin: true,
      body: JSON.stringify({ group_id: 'rogue-group', name: 'Rogue', plan_tier: 'pro_1x' }),
    });
    expect(blocked.status).toBe(403);

    const opLogin = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    const opCookie = opLogin.headers.get('set-cookie')!.split(';')[0];

    const allowed = await h.req('/v1/admin/groups', {
      method: 'POST',
      cookie: opCookie,
      sameOrigin: true,
      body: JSON.stringify({ group_id: 'legit-group', name: 'Legit', plan_tier: 'pro_1x' }),
    });
    expect(allowed.status).toBe(201);
  });

  it('rejects short (<16 char) ADMIN_TOKENS on bearer & session exchange, and handles malformed cookies with 401 (never 500)', async () => {
    await h.seedGroupWithMembers('home-ultra');
    h.env.ADMIN_TOKENS = 'short123';

    expect((await h.req('/v1/groups', { bearer: 'short123' })).status).toBe(401);
    expect(
      (
        await h.req('/v1/auth/session', {
          method: 'POST',
          sameOrigin: true,
          body: JSON.stringify({ token: 'short123' }),
        })
      ).status,
    ).toBe(400);

    // Malformed percent-encoding in cookie -> 401 (NOT 500 URIError!)
    const badCookieRes = await h.req('/v1/state', { cookie: 'agy_session=%E0%A4%A' });
    expect(badCookieRes.status).toBe(401);
  });

  it('atomic TOCTOU guard rejects revoked device on concurrent ingest & anchor (401, 0 writes) and revoked admin session on mutations', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await h.seedGroupWithMembers('home-ultra');

    const origBatch = h.db.batch.bind(h.db);
    let revokeOnNextBatch = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (revokeOnNextBatch) {
        revokeOnNextBatch = false;
        h.db.sqlite
          .prepare(
            `UPDATE devices SET status = 'revoked' WHERE group_id = 'home-ultra' AND device_id = ?`,
          )
          .run(aliceDeviceId);
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const nowMs = h.getNowMs();
    const ingRes = await h.req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: [
          {
            schema_version: '2.0.0',
            event_id: makeEventId(501),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-neon',
            input_tokens: 1000,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 500,
            event_ts: toUtcIso(nowMs - 10_000),
          },
        ],
      }),
    });
    expect(ingRes.status).toBe(401);
    const evCount = h.db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM usage_segments`).get() as {
      cnt: number;
    };
    expect(evCount.cnt).toBe(0);
    const rollupCount = h.db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM usage_rollups`).get() as {
      cnt: number;
    };
    expect(rollupCount.cnt).toBe(0);

    // Re-activate device, then test concurrent revocation during POST /v1/anchor commit
    h.db.sqlite
      .prepare(
        `UPDATE devices SET status = 'active' WHERE group_id = 'home-ultra' AND device_id = ?`,
      )
      .run(aliceDeviceId);
    revokeOnNextBatch = true;
    const anchorRes = await h.req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 50,
            reset_at: toUtcIso(nowMs + 3 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(anchorRes.status).toBe(401);
    const win = h.db.sqlite
      .prepare(
        `SELECT observed_at FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .get() as { observed_at: string | null };
    expect(win.observed_at).toBeNull();

    // Concurrent admin session revocation during PUT /v1/admin/config -> 401, 0 writes
    const loginRes = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    expect(loginRes.status).toBe(200);
    const opCookie = loginRes.headers.get('set-cookie')!.split(';')[0];

    let revokeSessionOnNextBatch = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (revokeSessionOnNextBatch) {
        revokeSessionOnNextBatch = false;
        h.db.sqlite.prepare(`DELETE FROM web_sessions`).run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const cfg = createDefaultGroupConfig('Hijacked Name', 'ultra_5x', 'home-ultra');
    const cfgRes = await h.req('/v1/admin/config?group_id=home-ultra', {
      method: 'PUT',
      cookie: opCookie,
      sameOrigin: true,
      body: JSON.stringify({ group_config: cfg }),
    });
    expect(cfgRes.status).toBe(401);
    const gRow = h.db.sqlite
      .prepare(`SELECT name FROM groups WHERE group_id = 'home-ultra'`)
      .get() as { name: string };
    expect(gRow.name).toBe('Group home-ultra');

    // Restore batch and verify DELETE /v1/auth/session clears cookie even if session is already expired/invalid
    h.db.batch = origBatch;
    const delInvalid = await h.req('/v1/auth/session', {
      method: 'DELETE',
      cookie: 'agy_session=nonexistent_expired_token',
      sameOrigin: true,
    });
    expect(delInvalid.status).toBe(401);
    expect(delInvalid.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('SQL EXISTS guard prevents concurrent member removals from leaving 0 active weighted members and preserves sessions on failure', async () => {
    const { bobWebToken } = await h.seedGroupWithMembers('home-ultra');

    const bobLogin = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: bobWebToken }),
    });
    const bobCookie = bobLogin.headers.get('set-cookie')!.split(';')[0];

    const origBatch = h.db.batch.bind(h.db);
    let removeAliceOnNextBatch = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (removeAliceOnNextBatch) {
        removeAliceOnNextBatch = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET status = 'removed' WHERE group_id = 'home-ultra' AND user_id = 'alice'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const bobRemoveRes = await h.req('/v1/admin/members/bob?group_id=home-ultra', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'removed' }),
    });
    h.db.batch = origBatch;

    expect(bobRemoveRes.status).toBe(409);

    const activeCount = h.db.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt FROM members WHERE group_id = 'home-ultra' AND status = 'active' AND share_weight > 0`,
      )
      .get() as { cnt: number };
    expect(activeCount.cnt).toBe(1);
    expect((await h.req('/v1/state', { cookie: bobCookie })).status).toBe(200);
  });

  it('enforces revoked-session DELETE guard, operator survival, member isolation, /v1/me/* & recalibrate', async () => {
    const { aliceDeviceToken, bobWebToken } = await h.seedGroupWithMembers('home-ultra', 'pro_1x');

    const login = async (token: string) =>
      (
        await h.req('/v1/auth/session', {
          method: 'POST',
          sameOrigin: true,
          body: JSON.stringify({ token }),
        })
      ).headers
        .get('set-cookie')!
        .split(';')[0];

    const opCookie = await login(ADMIN_TOKEN);
    const bobCookie = await login(bobWebToken);

    const gBody = (await (await h.req('/v1/groups', { cookie: opCookie })).json()) as {
      is_operator: boolean;
    };
    expect(gBody.is_operator).toBe(true);

    expect(
      (
        await h.req('/v1/admin/groups/home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          sameOrigin: true,
          body: JSON.stringify({ plan_tier: 'ultra_20x' }),
        })
      ).status,
    ).toBe(200);
    const getCap = () =>
      (
        h.db.sqlite
          .prepare(
            `SELECT cap_usd FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
          )
          .get() as { cap_usd: number }
      ).cap_usd;
    expect(getCap()).toBe(600);

    // Override cap -> recalibrate restores current plan_tier preset ($600), not hardcoded default
    expect(
      (
        await h.req('/v1/admin/windows/override?group_id=home-ultra', {
          method: 'POST',
          cookie: opCookie,
          sameOrigin: true,
          body: JSON.stringify({ pool_id: 'gemini', window_type: '5h', cap_usd: 999 }),
        })
      ).status,
    ).toBe(200);
    expect(getCap()).toBe(999);
    expect(
      (
        await h.req('/v1/admin/windows/gemini/5h/recalibrate?group_id=home-ultra', {
          method: 'POST',
          cookie: opCookie,
          sameOrigin: true,
        })
      ).status,
    ).toBe(200);
    expect(getCap()).toBe(600);

    expect(
      (
        await h.req('/v1/admin/groups/home-ultra', {
          method: 'PATCH',
          cookie: bobCookie,
          sameOrigin: true,
          body: JSON.stringify({ status: 'archived' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=home-ultra', {
          method: 'DELETE',
          cookie: opCookie,
          sameOrigin: true,
        })
      ).status,
    ).toBe(400);

    // /v1/me/* rejects device tokens (403); nonexistent device DELETE does not bump state_version
    expect(
      (await h.req('/v1/me/enroll-code', { method: 'POST', bearer: aliceDeviceToken })).status,
    ).toBe(403);
    expect(
      (await h.req('/v1/me/devices/ghost', { method: 'DELETE', bearer: aliceDeviceToken })).status,
    ).toBe(403);
    const getVer = () =>
      (
        h.db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .get() as { value_json: string }
      ).value_json;
    const verBefore = getVer();
    expect(
      (
        await h.req('/v1/me/devices/ghost', {
          method: 'DELETE',
          cookie: bobCookie,
          sameOrigin: true,
        })
      ).status,
    ).toBe(404);
    expect(getVer()).toBe(verBefore);

    // Operator demotes Alice first, then removes Alice -> Alice's device revoked; operator session stays 200
    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          sameOrigin: true,
          body: JSON.stringify({ role: 'member' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          sameOrigin: true,
          body: JSON.stringify({ status: 'removed' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        h.db.sqlite
          .prepare(`SELECT status FROM devices WHERE group_id = 'home-ultra' AND user_id = 'alice'`)
          .get() as { status: string }
      ).status,
    ).toBe('revoked');
    expect((await h.req('/v1/groups', { cookie: opCookie })).status).toBe(200);

    expect(
      (
        await h.req('/v1/admin/groups/home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          sameOrigin: true,
          body: JSON.stringify({ status: 'archived' }),
        })
      ).status,
    ).toBe(200);
    expect((await h.req('/v1/groups?include_archived=1', { cookie: opCookie })).status).toBe(200);

    // Revoked session race on DELETE /v1/admin/groups/:id commits 0 deletes
    const origBatch = h.db.batch.bind(h.db);
    let intercepted = false;
    h.db.batch = (async (stmts) => {
      if (!intercepted) {
        intercepted = true;
        h.db.sqlite.prepare(`DELETE FROM web_sessions`).run();
      }
      return origBatch(stmts);
    }) as typeof h.db.batch;
    const revDel = await h.req('/v1/admin/groups/home-ultra', {
      method: 'DELETE',
      cookie: opCookie,
      sameOrigin: true,
    });
    h.db.batch = origBatch;
    expect(revDel.status).toBe(401);
    expect(
      h.db.sqlite.prepare(`SELECT group_id FROM groups WHERE group_id = 'home-ultra'`).get(),
    ).toBeDefined();
  });

  it('single-admin identity: initial_member defaults to admin with NULL web_token_hash, auto-demotes others, clears/blocks magic links, and projects admin in /v1/dashboard', async () => {
    // Default initial_member ("同时将我加入为本组成员") MUST be role='admin' with NULL web_token_hash
    const gDefault = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'group-default-admin',
        name: 'Group Default Admin',
        plan_tier: 'pro_1x',
        initial_member: {
          user_id: 'me',
          display_name: 'Me',
          google_email: 'me@gmail.com',
        },
      }),
    });
    expect(gDefault.status).toBe(201);
    const meRow = h.db.sqlite
      .prepare(
        `SELECT role, web_token_hash FROM members WHERE group_id = 'group-default-admin' AND user_id = 'me'`,
      )
      .get() as { role: string; web_token_hash: string | null };
    expect(meRow.role).toBe('admin');
    expect(meRow.web_token_hash).toBeNull();

    const gA = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'group-a',
        name: 'Group A',
        plan_tier: 'pro_1x',
        initial_member: {
          user_id: 'alice',
          display_name: 'Alice',
          google_email: 'alice@gmail.com',
          role: 'member',
        },
      }),
    });
    expect(gA.status).toBe(201);
    const aliceRow = h.db.sqlite
      .prepare(
        `SELECT role, web_token_hash FROM members WHERE group_id = 'group-a' AND user_id = 'alice'`,
      )
      .get() as { role: string; web_token_hash: string | null };
    expect(aliceRow.role).toBe('member');
    expect(aliceRow.web_token_hash).toBeNull();

    // Generate magic link for member Alice & log her in
    const aliceLinkRes = await h.req('/v1/admin/members/alice/web-link?group_id=group-a', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(aliceLinkRes.status).toBe(200);
    const { web_login_url: aliceUrl } = (await aliceLinkRes.json()) as { web_login_url: string };
    const aliceToken = aliceUrl.split('#token=')[1]!;
    const aliceLogin = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: aliceToken }),
    });
    expect(aliceLogin.status).toBe(200);
    const aliceCookie = aliceLogin.headers.get('set-cookie')!.split(';')[0];

    // Creating JoJo with role: 'admin' & rotate_web_token: true MUST keep web_token_hash = NULL and web_login_url = null
    const jojoCreate = await h.req('/v1/admin/members?group_id=group-a', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'jojo',
        display_name: 'JoJo',
        role: 'admin',
        status: 'active',
        share_weight: 1.0,
        rotate_web_token: true,
      }),
    });
    expect(jojoCreate.status).toBe(200);
    const jojoJson = (await jojoCreate.json()) as {
      member: { role: string; has_web_link?: boolean };
      web_login_url: string | null;
    };
    expect(jojoJson.member.role).toBe('admin');
    expect(jojoJson.member.has_web_link).toBe(false);
    expect(jojoJson.web_login_url).toBeNull();

    // POST /web-link on admin member MUST return 400 bad_request
    const jojoLinkRes = await h.req('/v1/admin/members/jojo/web-link?group_id=group-a', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(jojoLinkRes.status).toBe(400);

    // GET /v1/dashboard as operator in Group A prefers active admin 'jojo' even though 'alice' joined first
    const dashA = (await (
      await h.req('/v1/dashboard?group_id=group-a', { bearer: ADMIN_TOKEN })
    ).json()) as { state: { user_id: string } };
    expect(dashA.state.user_id).toBe('jojo');

    // Group B with bob (member) first and aoao (admin) second
    await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'group-b',
        name: 'Group B',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'bob', display_name: 'Bob' },
      }),
    });
    await h.req('/v1/admin/members?group_id=group-b', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'aoao',
        display_name: 'AoAo',
        role: 'admin',
        status: 'active',
        share_weight: 1.0,
      }),
    });

    const opLoginA = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: ADMIN_TOKEN, group_id: 'group-a' }),
    });
    expect(opLoginA.status).toBe(200);
    const opCookieA = opLoginA.headers.get('set-cookie')!.split(';')[0];

    const dashB = (await (
      await h.req('/v1/dashboard?group_id=group-b', { cookie: opCookieA })
    ).json()) as { state: { user_id: string } };
    expect(dashB.state.user_id).toBe('aoao');

    // Promote Alice to admin -> demotes JoJo, clears Alice's web_token_hash, invalidates Alice's cookie
    const promoteAlice = await h.req('/v1/admin/members/alice?group_id=group-a', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(promoteAlice.status).toBe(200);
    const jojoAfter = h.db.sqlite
      .prepare(`SELECT role FROM members WHERE group_id = 'group-a' AND user_id = 'jojo'`)
      .get() as { role: string };
    const aliceAfter = h.db.sqlite
      .prepare(
        `SELECT role, web_token_hash FROM members WHERE group_id = 'group-a' AND user_id = 'alice'`,
      )
      .get() as { role: string; web_token_hash: string | null };
    expect(jojoAfter.role).toBe('member');
    expect(aliceAfter.role).toBe('admin');
    expect(aliceAfter.web_token_hash).toBeNull();
    expect((await h.req('/v1/state', { cookie: aliceCookie })).status).toBe(401);

    // Reject role='admin' member magic links at login (401) AND session validation (401)
    const seededToken = 'agy_web_seeded_legacy_admin_test_token_12345';
    const seededHash = await sha256Hex(seededToken);
    h.db.sqlite
      .prepare(
        `UPDATE members SET web_token_hash = ? WHERE group_id = 'group-a' AND user_id = 'alice'`,
      )
      .run(seededHash);
    const legacyLogin = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: seededToken }),
    });
    expect(legacyLogin.status).toBe(401);

    const nowMs = h.getNowMs();
    const preExistingSessionTok = 'pre_existing_admin_member_link_sess_tok_12345';
    h.db.sqlite
      .prepare(
        `INSERT INTO web_sessions (session_hash, group_id, user_id, auth_method, credential_hash, expires_at, created_at)
         VALUES (?, 'group-a', 'alice', 'member_link', ?, ?, ?)`,
      )
      .run(
        await sha256Hex(preExistingSessionTok),
        seededHash,
        toUtcIso(nowMs + 3600_000),
        toUtcIso(nowMs),
      );
    expect(
      (await h.req('/v1/state', { cookie: `agy_session=${preExistingSessionTok}` })).status,
    ).toBe(401);
  });

  it('operator cannot remove or delete current role=admin member without demoting first (POST, PATCH, DELETE -> 400)', async () => {
    expect(
      (
        await h.req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'grp-admin-guard',
            name: 'Admin Guard',
            plan_tier: 'pro_1x',
            initial_member: { user_id: 'bob', display_name: 'Bob' },
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.req('/v1/admin/members?group_id=grp-admin-guard', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'alice',
            display_name: 'Alice',
            role: 'admin',
            status: 'active',
            share_weight: 1.0,
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=grp-admin-guard', {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=grp-admin-guard', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'removed' }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await h.req('/v1/admin/members?group_id=grp-admin-guard', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'alice',
            display_name: 'Alice',
            role: 'admin',
            status: 'removed',
            share_weight: 0,
          }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await h.req('/v1/admin/members?group_id=grp-admin-guard', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'alice',
            display_name: 'Alice',
            status: 'removed',
            share_weight: 0,
          }),
        })
      ).status,
    ).toBe(400);

    // After demoting Alice to member, operator CAN remove/delete Alice (200)
    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=grp-admin-guard', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ role: 'member' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=grp-admin-guard', {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(200);
  });

  it('concurrent promotion before DELETE batch blocks deletion and preserves member & devices', async () => {
    await h.createGroupAndDevice('home-race');
    const createBob = await h.req('/v1/admin/members?group_id=home-race', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'bob',
        display_name: 'Bob',
        role: 'member',
        issue_enroll_code: true,
      }),
    });
    expect(createBob.status).toBe(200);
    const { enroll_code } = (await createBob.json()) as { enroll_code: string };

    const enrollRes = await h.req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code,
        device_id: 'bob-mac-race',
        os: 'macos',
        agent_version: '2.1.0',
      }),
    });
    expect(enrollRes.status).toBe(200);

    const origBatch = h.db.batch.bind(h.db);
    let injected = false;
    h.db.batch = (async (stmts: D1PreparedStatement[]) => {
      if (!injected) {
        injected = true;
        await h.db
          .prepare(
            `UPDATE members SET role = 'admin' WHERE group_id = 'home-race' AND user_id = 'bob'`,
          )
          .run();
      }
      return origBatch(stmts);
    }) as typeof h.db.batch;

    try {
      const delRes = await h.req('/v1/admin/members/bob?group_id=home-race', {
        method: 'DELETE',
        bearer: ADMIN_TOKEN,
      });
      expect(delRes.status).toBe(400);
    } finally {
      h.db.batch = origBatch;
    }

    const bobRow = await h.db
      .prepare(`SELECT role, status FROM members WHERE group_id = 'home-race' AND user_id = 'bob'`)
      .first<{ role: string; status: string }>();
    expect(bobRow).toEqual({ role: 'admin', status: 'active' });

    const devRow = await h.db
      .prepare(`SELECT status FROM devices WHERE device_id = ?`)
      .bind('bob-mac-race')
      .first<{ status: string }>();
    expect(devRow).toEqual({ status: 'active' });
  });

  it('POST /v1/admin/members upsert without rotate_web_token preserves current DB web_token_hash and cannot resurrect a concurrently revoked token', async () => {
    await h.createGroupAndDevice('grp-upsert');
    const linkRes = await h.req('/v1/admin/members/alice/web-link?group_id=grp-upsert', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(linkRes.status).toBe(200);
    const aliceRowBefore = h.db.sqlite
      .prepare(
        `SELECT web_token_hash FROM members WHERE group_id = 'grp-upsert' AND user_id = 'alice'`,
      )
      .get() as { web_token_hash: string | null };
    expect(aliceRowBefore.web_token_hash).toBeTruthy();

    const keepRes = await h.req('/v1/admin/members?group_id=grp-upsert', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice Renamed',
        role: 'member',
        status: 'active',
        share_weight: 1.0,
      }),
    });
    expect(keepRes.status).toBe(200);
    const aliceAfterKeep = h.db.sqlite
      .prepare(
        `SELECT web_token_hash FROM members WHERE group_id = 'grp-upsert' AND user_id = 'alice'`,
      )
      .get() as { web_token_hash: string | null };
    expect(aliceAfterKeep.web_token_hash).toBe(aliceRowBefore.web_token_hash);

    const origBatch = h.db.batch.bind(h.db);
    let revokeOnNextBatch = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (revokeOnNextBatch) {
        revokeOnNextBatch = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET web_token_hash = NULL WHERE group_id = 'grp-upsert' AND user_id = 'alice'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const raceRes = await h.req('/v1/admin/members?group_id=grp-upsert', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice Concurrent',
        role: 'member',
        status: 'active',
        share_weight: 1.0,
      }),
    });
    h.db.batch = origBatch;
    expect(raceRes.status).toBe(200);
    const aliceAfterRace = h.db.sqlite
      .prepare(
        `SELECT web_token_hash FROM members WHERE group_id = 'grp-upsert' AND user_id = 'alice'`,
      )
      .get() as { web_token_hash: string | null };
    expect(aliceAfterRace.web_token_hash).toBeNull();
  });

  it('/v1/dashboard and /v1/state unify default target member to active admin_user_id across admin reassignment & cross-group user_id overlap', async () => {
    await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'grp-1',
        name: 'Group 1',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'alice', display_name: 'Alice' },
      }),
    });
    await h
      .req('/v1/admin/members/alice?group_id=grp-1', {
        method: 'PATCH',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ role: 'admin' }),
      })
      .then((r) => {
        expect(r.status).toBe(200);
      });
    await h.req('/v1/admin/members?group_id=grp-1', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'jojo', display_name: 'JoJo', role: 'member' }),
    });

    const opLogin = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: ADMIN_TOKEN, group_id: 'grp-1' }),
    });
    expect(opLogin.status).toBe(200);
    const opCookie = opLogin.headers.get('set-cookie')!.split(';')[0];

    await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'grp-2',
        name: 'Group 2',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'alice', display_name: 'Alice In Grp2' },
      }),
    });
    await h.req('/v1/admin/members?group_id=grp-2', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'aoao', display_name: 'AoAo', role: 'admin' }),
    });

    const dash2 = (await (
      await h.req('/v1/dashboard?group_id=grp-2', { cookie: opCookie })
    ).json()) as { state: { user_id: string } };
    const state2 = (await (
      await h.req('/v1/state?group_id=grp-2', { cookie: opCookie })
    ).json()) as {
      user_id: string;
    };
    expect(dash2.state.user_id).toBe('aoao');
    expect(state2.user_id).toBe('aoao');

    expect(
      (
        await h.req('/v1/admin/members/jojo?group_id=grp-1', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ role: 'admin' }),
        })
      ).status,
    ).toBe(200);

    const dash1 = (await (
      await h.req('/v1/dashboard?group_id=grp-1', { cookie: opCookie })
    ).json()) as { state: { user_id: string } };
    const state1 = (await (
      await h.req('/v1/state?group_id=grp-1', { cookie: opCookie })
    ).json()) as {
      user_id: string;
    };
    expect(dash1.state.user_id).toBe('jojo');
    expect(state1.user_id).toBe('jojo');

    const explicit1 = (await (
      await h.req('/v1/state?group_id=grp-1&user_id=alice', { cookie: opCookie })
    ).json()) as { user_id: string };
    const explicit2 = (await (
      await h.req('/v1/state?group_id=grp-2&user_id=alice', { cookie: opCookie })
    ).json()) as { user_id: string };
    expect(explicit1.user_id).toBe('alice');
    expect(explicit2.user_id).toBe('alice');
  });

  it('blocks cross-group & bare notifier env bindings + unauthorized Telegram chat_id on config write AND dispatch, while supporting GROUP_NOTIFIER_BINDINGS', async () => {
    await h.seedGroupWithMembers('home-ultra');
    await h.seedGroupWithMembers('friends-pro', 'pro_1x');

    const bareCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    bareCfg.notifiers.wecom_webhook = { enabled: true, webhook_url_env: 'WECOM_WEBHOOK_URL' };
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: bareCfg }),
        })
      ).status,
    ).toBe(403);

    const foreignCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    foreignCfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${FRIENDS_PREFIX}WECOM_WEBHOOK_URL`,
    };
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: foreignCfg }),
        })
      ).status,
    ).toBe(403);

    const evilTgCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    evilTgCfg.notifiers.telegram_bot = {
      enabled: true,
      bot_token_env: `${HOME_PREFIX}TELEGRAM_BOT_TOKEN`,
      chat_id: '-2001',
    };
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: evilTgCfg }),
        })
      ).status,
    ).toBe(403);

    const tamperedResults = await dispatchNotifications(
      {
        ...foreignCfg,
        notifiers: {
          wecom_webhook: { enabled: true, webhook_url_env: `${FRIENDS_PREFIX}WECOM_WEBHOOK_URL` },
          telegram_bot: {
            enabled: true,
            bot_token_env: `${HOME_PREFIX}TELEGRAM_BOT_TOKEN`,
            chat_id: '-2001',
          },
          generic_webhook: { enabled: true, url_env: 'WECOM_WEBHOOK_URL' },
        },
      },
      h.env,
      {
        event: 'test',
        group_id: 'home-ultra',
        group_name: 'Home',
        timestamp: toUtcIso(h.getNowMs()),
        title: 'Test',
        text: 'Body',
        details: {},
      },
      async (input) => {
        h.webhooks.push({ url: String(input), body: null });
        return new Response('ok', { status: 200 });
      },
    );
    expect(tamperedResults.every((r) => r.ok === false)).toBe(true);
    expect(h.webhooks).toHaveLength(0);

    h.env.GROUP_NOTIFIER_BINDINGS = JSON.stringify({
      'home-ultra': {
        wecom_webhook: { webhook_url: 'https://bound.wecom.test/home' },
        telegram_bot: { bot_token: '999:BOUND_BOT', allowed_chat_ids: ['-9001'] },
      },
    });
    const boundCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    boundCfg.notifiers.wecom_webhook = { enabled: true, webhook_url_env: '' };
    boundCfg.notifiers.telegram_bot = { enabled: true, bot_token_env: '', chat_id: '-9001' };
    expect(
      (
        await h.req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: boundCfg }),
        })
      ).status,
    ).toBe(200);

    const notifyRes = await h.req('/v1/admin/notify-test?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(notifyRes.status).toBe(200);
    expect(h.webhooks.map((w) => w.url)).toEqual([
      'https://bound.wecom.test/home',
      'https://api.telegram.org/bot999:BOUND_BOT/sendMessage',
    ]);
  });

  it('validates SSRF/token/chat-id, preserves redacted secrets, emits security headers, HTML Telegram & JSON errcodes', async () => {
    await h.seedGroupWithMembers('home-ultra');
    const patchNotifiers = (notifiers: unknown) =>
      h.req('/v1/admin/groups/home-ultra', {
        method: 'PATCH',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ notifiers }),
      });

    for (const badUrl of [
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:169.254.169.254]/latest',
      'https://[fe90::1]/hook',
      'https://100.64.0.1/hook',
      'https://user:pass@hooks.example.org/hook',
    ]) {
      expect(
        (await patchNotifiers({ wecom_webhook: { enabled: true, webhook_url: badUrl } })).status,
        badUrl,
      ).toBe(400);
    }
    expect(
      (
        await patchNotifiers({
          telegram_bot: { enabled: true, bot_token: '123:bad/path?x=1', chat_id: '-1001' },
        })
      ).status,
    ).toBe(400);
    const savedAllow = h.env[`${HOME_PREFIX}TELEGRAM_CHAT_IDS`];
    delete h.env[`${HOME_PREFIX}TELEGRAM_CHAT_IDS`];
    expect(
      (
        await patchNotifiers({
          telegram_bot: {
            enabled: true,
            bot_token_env: `${HOME_PREFIX}TELEGRAM_BOT_TOKEN`,
            chat_id: '-1001',
          },
        })
      ).status,
    ).toBe(403);
    h.env[`${HOME_PREFIX}TELEGRAM_CHAT_IDS`] = savedAllow;

    const saveOk = await patchNotifiers({
      wecom_webhook: {
        enabled: true,
        webhook_url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=sec1',
      },
      feishu_webhook: {
        enabled: true,
        webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/sec2',
        signing_secret: 'top-secret',
      },
      telegram_bot: { enabled: true, bot_token: '123456:DIRECT_BOT_TOK', chat_id: '-1001' },
    });
    expect(saveOk.status).toBe(200);
    expect(saveOk.headers.get('x-frame-options')).toBe('DENY');
    expect(saveOk.headers.get('x-content-type-options')).toBe('nosniff');
    expect(saveOk.headers.get('cache-control')).toBe('no-store');

    const ov = (await (
      await h.req('/v1/admin/overview?group_id=home-ultra', { bearer: ADMIN_TOKEN })
    ).json()) as {
      group_config: {
        notifiers: {
          wecom_webhook: Record<string, unknown>;
          feishu_webhook: Record<string, unknown>;
          telegram_bot: Record<string, unknown>;
        };
      };
    };
    expect(ov.group_config.notifiers.wecom_webhook).toMatchObject({
      webhook_url: '',
      has_webhook_url: true,
    });
    expect(ov.group_config.notifiers.feishu_webhook).toMatchObject({
      signing_secret: '',
      has_signing_secret: true,
    });
    expect(ov.group_config.notifiers.telegram_bot).toMatchObject({
      bot_token: '',
      has_bot_token: true,
    });

    expect(
      (
        await patchNotifiers({
          wecom_webhook: { enabled: true, webhook_url: '' },
          feishu_webhook: { enabled: true, webhook_url: '', clear_signing_secret: true },
        })
      ).status,
    ).toBe(200);

    const tgPayloads: Array<Record<string, unknown>> = [];
    const redirectModes: Array<string | undefined> = [];
    const storedCfg = JSON.parse(
      (
        h.db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'group_config'`,
          )
          .get() as { value_json: string }
      ).value_json,
    );
    const results = await dispatchNotifications(
      storedCfg,
      h.env,
      {
        event: 'quota_alert',
        group_id: 'home-ultra',
        group_name: 'A_B <Test>',
        timestamp: toUtcIso(h.getNowMs()),
        title: '[A_B] alice_1 GEMINI 5h 达到 85.0% (WARN_80)',
        text: 'used $64 / $75',
        details: {},
      },
      async (input, init) => {
        redirectModes.push(init?.redirect);
        const url = String(input);
        if (url.includes('qyapi.weixin.qq.com'))
          return new Response(JSON.stringify({ errcode: 93000, errmsg: 'bad key' }), {
            status: 200,
          });
        if (url.includes('open.feishu.cn')) {
          expect(JSON.parse(String(init?.body)).sign).toBeUndefined();
          return new Response(JSON.stringify({ code: 19021, msg: 'sign fail' }), { status: 200 });
        }
        tgPayloads.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    expect(results.map((r) => [r.channel, r.ok])).toEqual([
      ['wecom_webhook', false],
      ['feishu_webhook', false],
      ['telegram_bot', true],
    ]);
    expect(tgPayloads[0]?.parse_mode).toBe('HTML');
    expect(String(tgPayloads[0]?.text)).toContain('WARN_80');
    expect(String(tgPayloads[0]?.text)).not.toContain('<Test>');
    expect(redirectModes).toEqual(['manual', 'manual', 'manual']);
  });

  it('uses collision-free group env prefixes and blocks env/binding SSRF & catches Feishu signing errors', async () => {
    expect(sanitizeGroupIdForEnv('grp_a-b')).not.toBe(sanitizeGroupIdForEnv('grp_a_b'));
    const pDash = groupNotifierEnvPrefix('grp_a-b');
    const pUnder = groupNotifierEnvPrefix('grp_a_b');
    const pShort = groupNotifierEnvPrefix('grp_a');
    expect(pDash).not.toBe(pUnder);
    expect(pUnder.startsWith(pShort)).toBe(false);
    expect(pDash.startsWith(pShort)).toBe(false);

    await h.seedGroupWithMembers('grp_a-b');
    await h.seedGroupWithMembers('grp_a_b');
    h.env[`${pDash}WECOM_WEBHOOK_URL`] = 'https://dash-group.wecom.test/hook';
    h.env[`${pUnder}WECOM_WEBHOOK_URL`] = 'https://under-group.wecom.test/hook';

    const crossCfg = createDefaultGroupConfig('Under', 'ultra_5x', 'grp_a_b');
    crossCfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${pDash}WECOM_WEBHOOK_URL`,
    };
    expect(
      (
        await h.req('/v1/admin/config?group_id=grp_a_b', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: crossCfg }),
        })
      ).status,
    ).toBe(403);

    // Env-sourced & GROUP_NOTIFIER_BINDINGS-sourced SSRF URLs blocked at dispatch
    const badEnv: Env = {
      ...h.env,
      [`${HOME_PREFIX}WECOM_WEBHOOK_URL`]: 'http://127.0.0.1/ssrf',
      [`${HOME_PREFIX}GENERIC_WEBHOOK_URL`]: 'https://user:pass@hooks.example.org/hook',
      GROUP_NOTIFIER_BINDINGS: JSON.stringify({
        'home-ultra': {
          feishu_webhook: { webhook_url: 'https://169.254.169.254/latest/meta-data' },
        },
      }),
    };
    const ssrfCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    ssrfCfg.notifiers = {
      wecom_webhook: { enabled: true, webhook_url_env: `${HOME_PREFIX}WECOM_WEBHOOK_URL` },
      feishu_webhook: { enabled: true, webhook_url_env: '' },
      generic_webhook: { enabled: true, url_env: `${HOME_PREFIX}GENERIC_WEBHOOK_URL` },
    };
    let fetchCalled = 0;
    const ssrfRes = await dispatchNotifications(
      ssrfCfg,
      badEnv,
      {
        event: 'test',
        group_id: 'home-ultra',
        group_name: 'Home',
        timestamp: toUtcIso(h.getNowMs()),
        title: 'Test',
        text: 'Body',
        details: {},
      },
      async () => {
        fetchCalled += 1;
        return new Response('ok', { status: 200 });
      },
    );
    expect(fetchCalled).toBe(0);
    expect(ssrfRes).toHaveLength(3);
    expect(ssrfRes.every((r) => r.ok === false)).toBe(true);

    // Feishu signature exception caught cleanly
    const origImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    crypto.subtle.importKey = (async () => {
      throw new Error('simulated hmac failure');
    }) as typeof crypto.subtle.importKey;
    try {
      const feishuCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
      feishuCfg.notifiers = {
        feishu_webhook: {
          enabled: true,
          webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
          signing_secret: 'sec123',
        },
      };
      const signFailRes = await dispatchNotifications(
        feishuCfg,
        h.env,
        {
          event: 'test',
          group_id: 'home-ultra',
          group_name: 'Home',
          timestamp: toUtcIso(h.getNowMs()),
          title: 'Test',
          text: 'Body',
          details: {},
        },
        async () => new Response('ok', { status: 200 }),
      );
      expect(signFailRes).toEqual([
        expect.objectContaining({
          channel: 'feishu_webhook',
          ok: false,
          error: 'simulated hmac failure',
        }),
      ]);
    } finally {
      crypto.subtle.importKey = origImportKey;
    }
  });
});
