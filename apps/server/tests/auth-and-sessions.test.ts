import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/auth.js';
import {
  createDefaultGroupConfig,
  groupNotifierEnvPrefix,
  sanitizeGroupIdForEnv,
  toUtcIso,
} from '../src/defaults.js';
import { dispatchNotifications } from '../src/notify.js';
import { runScheduledCleanup } from '../src/routes/cron.js';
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
      body: JSON.stringify({
        group_id: 'rogue-group',
        name: 'Rogue',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'owner', display_name: 'Owner', role: 'admin' },
      }),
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
      body: JSON.stringify({
        group_id: 'legit-group',
        name: 'Legit',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'owner', display_name: 'Owner', role: 'admin' },
      }),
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

    // Manual override route is deleted (404); recalibrate restores current plan_tier preset ($600) & cap_rel_sd=0.5
    expect(
      (
        await h.req('/v1/admin/windows/override?group_id=home-ultra', {
          method: 'POST',
          cookie: opCookie,
          sameOrigin: true,
          body: JSON.stringify({ pool_id: 'gemini', window_type: '5h', cap_usd: 999 }),
        })
      ).status,
    ).toBe(404);

    h.db.sqlite
      .prepare(
        `UPDATE quota_windows SET cap_usd = 999, cap_source = 'auto_median', cap_rel_sd = 0.03 WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .run();
    expect(getCap()).toBe(999);
    const recalRes = await h.req('/v1/admin/windows/gemini/5h/recalibrate?group_id=home-ultra', {
      method: 'POST',
      cookie: opCookie,
      sameOrigin: true,
    });
    expect(recalRes.status).toBe(200);
    const recalBody = (await recalRes.json()) as {
      window: { cap_usd: number; cap_source: string; cap_rel_sd: number | null };
    };
    expect(recalBody.window.cap_usd).toBe(600);
    expect(recalBody.window.cap_source).toBe('preset');
    expect(recalBody.window.cap_rel_sd).toBeNull();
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

    // Operator transfers admin to Bob (demoting Alice), then removes Alice -> Alice's device revoked; operator session stays 200
    expect(
      (
        await h.req('/v1/admin/members/bob?group_id=home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          sameOrigin: true,
          body: JSON.stringify({ role: 'admin' }),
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
        `SELECT m.role, m.person_id, p.web_token_hash
         FROM members m
         JOIN persons p ON p.person_id = m.person_id
         WHERE m.group_id = 'group-default-admin' AND m.user_id = 'me'`,
      )
      .get() as { role: string; person_id: string; web_token_hash: string | null };
    expect(meRow.role).toBe('admin');
    expect(meRow.person_id).toBe('operator');
    expect(meRow.web_token_hash).toBeNull();

    // Creating a group with missing initial_member or initial_member.role = 'member' MUST return 400
    expect(
      (
        await h.req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'group-missing-init',
            name: 'Group Missing Init',
            plan_tier: 'pro_1x',
          }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'group-member-init',
            name: 'Group Member Init',
            plan_tier: 'pro_1x',
            initial_member: { user_id: 'alice', display_name: 'Alice', role: 'member' },
          }),
        })
      ).status,
    ).toBe(400);

    const gA = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'group-a',
        name: 'Group A',
        plan_tier: 'pro_1x',
        initial_member: {
          user_id: 'owner',
          display_name: 'Owner',
          status: 'paused',
        },
      }),
    });
    expect(gA.status).toBe(201);
    const aliceAdd = await h.req('/v1/admin/members?group_id=group-a', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice',
        google_email: 'alice@gmail.com',
        role: 'member',
      }),
    });
    expect(aliceAdd.status).toBe(200);
    const aliceAddJson = (await aliceAdd.json()) as {
      member: { person_id: string; has_web_link: boolean };
      web_login_url: string | null;
    };
    const aliceRow = h.db.sqlite
      .prepare(
        `SELECT m.role, m.person_id, p.web_token_hash
         FROM members m
         JOIN persons p ON p.person_id = m.person_id
         WHERE m.group_id = 'group-a' AND m.user_id = 'alice'`,
      )
      .get() as { role: string; person_id: string; web_token_hash: string | null };
    expect(aliceRow.role).toBe('member');
    expect(aliceRow.web_token_hash).toBeTruthy();
    expect(aliceAddJson.member.has_web_link).toBe(true);
    expect(aliceAddJson.web_login_url).toContain('/#token=');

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
        `SELECT m.role, m.person_id, p.web_token_hash
         FROM members m
         JOIN persons p ON p.person_id = m.person_id
         WHERE m.group_id = 'group-a' AND m.user_id = 'alice'`,
      )
      .get() as { role: string; person_id: string; web_token_hash: string | null };
    expect(jojoAfter.role).toBe('member');
    expect(aliceAfter.role).toBe('admin');
    expect(aliceAfter.web_token_hash).toBeNull();
    expect((await h.req('/v1/state', { cookie: aliceCookie })).status).toBe(401);

    // Reject role='admin' member magic links at login (401) AND session validation (401)
    const seededToken = 'agy_web_seeded_legacy_admin_test_token_12345';
    const seededHash = await sha256Hex(seededToken);
    h.db.sqlite
      .prepare(`UPDATE persons SET web_token_hash = ? WHERE person_id = ?`)
      .run(seededHash, aliceAfter.person_id);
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
        `INSERT INTO web_sessions (session_hash, person_id, group_id, user_id, auth_method, credential_hash, expires_at, created_at)
         VALUES (?, ?, 'group-a', 'alice', 'member_link', ?, ?, ?)`,
      )
      .run(
        await sha256Hex(preExistingSessionTok),
        aliceAfter.person_id,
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

    const delAdminRes = await h.req('/v1/admin/members/alice?group_id=grp-admin-guard', {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    expect(delAdminRes.status).toBe(400);
    expect(await delAdminRes.json()).toMatchObject({ error: 'protected_admin_removal' });

    const patchAdminRes = await h.req('/v1/admin/members/alice?group_id=grp-admin-guard', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'removed' }),
    });
    expect(patchAdminRes.status).toBe(400);
    expect(await patchAdminRes.json()).toMatchObject({ error: 'protected_admin_removal' });

    const postAdminRoleRes = await h.req('/v1/admin/members?group_id=grp-admin-guard', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice',
        role: 'admin',
        status: 'removed',
        share_weight: 0,
      }),
    });
    expect(postAdminRoleRes.status).toBe(400);
    expect(await postAdminRoleRes.json()).toMatchObject({ error: 'protected_admin_removal' });

    const postAdminDefaultRes = await h.req('/v1/admin/members?group_id=grp-admin-guard', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice',
        status: 'removed',
        share_weight: 0,
      }),
    });
    expect(postAdminDefaultRes.status).toBe(400);
    expect(await postAdminDefaultRes.json()).toMatchObject({ error: 'protected_admin_removal' });

    // POST upsert of existing admin without role preserves role='admin'
    const upsertAdminRes = await h.req('/v1/admin/members?group_id=grp-admin-guard', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice Updated',
        status: 'active',
        share_weight: 1.0,
      }),
    });
    expect(upsertAdminRes.status).toBe(200);
    expect(await upsertAdminRes.json()).toMatchObject({
      member: { user_id: 'alice', display_name: 'Alice Updated', role: 'admin' },
    });

    // Direct demotion (PATCH { role: 'member' }) AND combined demotion+removal (PATCH { role: 'member', status: 'removed' }) MUST fail with 400 protected_admin_removal
    const directDemoteRes = await h.req('/v1/admin/members/alice?group_id=grp-admin-guard', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ role: 'member' }),
    });
    expect(directDemoteRes.status).toBe(400);
    expect(await directDemoteRes.json()).toMatchObject({ error: 'protected_admin_removal' });

    const demoteRemoveRes = await h.req('/v1/admin/members/alice?group_id=grp-admin-guard', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ role: 'member', status: 'removed' }),
    });
    expect(demoteRemoveRes.status).toBe(400);
    expect(await demoteRemoveRes.json()).toMatchObject({ error: 'protected_admin_removal' });

    // Transferring admin to Bob atomically demotes Alice, allowing operator to delete Alice (200)
    expect(
      (
        await h.req('/v1/admin/members/bob?group_id=grp-admin-guard', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ role: 'admin' }),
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
      expect(await delRes.json()).toMatchObject({ error: 'protected_admin_removal' });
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
        `SELECT m.person_id, p.web_token_hash
         FROM members m
         JOIN persons p ON p.person_id = m.person_id
         WHERE m.group_id = 'grp-upsert' AND m.user_id = 'alice'`,
      )
      .get() as { person_id: string; web_token_hash: string | null };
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
      .prepare(`SELECT web_token_hash FROM persons WHERE person_id = ?`)
      .get(aliceRowBefore.person_id) as { web_token_hash: string | null };
    expect(aliceAfterKeep.web_token_hash).toBe(aliceRowBefore.web_token_hash);

    const origBatch = h.db.batch.bind(h.db);
    let revokeOnNextBatch = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (revokeOnNextBatch) {
        revokeOnNextBatch = false;
        h.db.sqlite
          .prepare(`UPDATE persons SET web_token_hash = NULL WHERE person_id = ?`)
          .run(aliceRowBefore.person_id);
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
      .prepare(`SELECT web_token_hash FROM persons WHERE person_id = ?`)
      .get(aliceRowBefore.person_id) as { web_token_hash: string | null };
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

  it('concurrent POST and PATCH member seat races at 4/5 invited members are blocked by SQL guard with 409 family_seat_limit_reached', async () => {
    const createGroupRes = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'grp-seat-race',
        name: 'Seat Race Group',
        plan_tier: 'ultra_20x',
        initial_member: { user_id: 'manager', display_name: 'Manager', role: 'admin' },
      }),
    });
    expect(createGroupRes.status).toBe(201);

    // Seed 4 invited members (4/5 invited seats, 5/6 total seats)
    for (let i = 1; i <= 4; i++) {
      const res = await h.req('/v1/admin/members?group_id=grp-seat-race', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: `m${i}`,
          display_name: `Member ${i}`,
          role: 'member',
        }),
      });
      expect(res.status).toBe(200);
    }

    // Create and remove a 6th user_id so we can also test PATCH reactivation race later
    expect(
      (
        await h.req('/v1/admin/members?group_id=grp-seat-race', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'former',
            display_name: 'Former',
            role: 'member',
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req('/v1/admin/members/former?group_id=grp-seat-race', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'removed' }),
        })
      ).status,
    ).toBe(200);

    const verBefore = (
      h.db.sqlite
        .prepare(
          `SELECT value_json FROM config_kv WHERE group_id = 'grp-seat-race' AND key = 'state_version'`,
        )
        .get() as { value_json: string }
    ).value_json;

    // Concurrent race on POST: inject 5th invited member right before db.batch runs
    const origBatch = h.db.batch.bind(h.db);
    let injectOnPost = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (injectOnPost) {
        injectOnPost = false;
        const ts = toUtcIso(h.getNowMs());
        h.db.sqlite
          .prepare(
            `INSERT INTO persons (person_id, display_name, is_operator, name_customized, created_at, updated_at)
             VALUES ('per_m5_race', 'Member 5 Race', 0, 1, ?, ?)`,
          )
          .run(ts, ts);
        h.db.sqlite
          .prepare(
            `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
             VALUES ('grp-seat-race', 'm5-race', 'per_m5_race', 'Member 5 Race', 'member', 'active', 1.0, ?, ?)`,
          )
          .run(ts, ts);
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const postRaceRes = await h.req('/v1/admin/members?group_id=grp-seat-race', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'm6-loser',
        display_name: 'Member 6 Loser',
        role: 'member',
        issue_enroll_code: true,
      }),
    });
    h.db.batch = origBatch;

    expect(postRaceRes.status).toBe(409);
    expect(await postRaceRes.json()).toMatchObject({ error: 'family_seat_limit_reached' });
    expect(
      h.db.sqlite
        .prepare(
          `SELECT user_id FROM members WHERE group_id = 'grp-seat-race' AND user_id = 'm6-loser'`,
        )
        .get(),
    ).toBeUndefined();
    const enrollCount = h.db.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt FROM config_kv WHERE group_id = 'grp-seat-race' AND key LIKE 'enroll:%'`,
      )
      .get() as { cnt: number };
    expect(enrollCount.cnt).toBe(0);
    const verAfterPost = (
      h.db.sqlite
        .prepare(
          `SELECT value_json FROM config_kv WHERE group_id = 'grp-seat-race' AND key = 'state_version'`,
        )
        .get() as { value_json: string }
    ).value_json;
    expect(verAfterPost).toBe(verBefore);

    // Free seat by removing m5-race, then test concurrent PATCH reactivation race
    h.db.sqlite
      .prepare(`DELETE FROM members WHERE group_id = 'grp-seat-race' AND user_id = 'm5-race'`)
      .run();
    let injectOnPatch = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (injectOnPatch) {
        injectOnPatch = false;
        const ts = toUtcIso(h.getNowMs());
        h.db.sqlite
          .prepare(
            `INSERT INTO persons (person_id, display_name, is_operator, name_customized, created_at, updated_at)
             VALUES ('per_m5_patch', 'Member 5 Patch Race', 0, 1, ?, ?)`,
          )
          .run(ts, ts);
        h.db.sqlite
          .prepare(
            `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
             VALUES ('grp-seat-race', 'm5-patch-race', 'per_m5_patch', 'Member 5 Patch Race', 'member', 'active', 1.0, ?, ?)`,
          )
          .run(ts, ts);
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const patchRaceRes = await h.req('/v1/admin/members/former?group_id=grp-seat-race', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'active' }),
    });
    h.db.batch = origBatch;

    expect(patchRaceRes.status).toBe(409);
    expect(await patchRaceRes.json()).toMatchObject({ error: 'family_seat_limit_reached' });
    const formerRow = h.db.sqlite
      .prepare(`SELECT status FROM members WHERE group_id = 'grp-seat-race' AND user_id = 'former'`)
      .get() as { status: string };
    expect(formerRow.status).toBe('removed');
  });

  it('P1-3: PUT /shares equal mode handles concurrent status flip atomically and custom mode rejects stale membership snapshot with 409 conflict', async () => {
    expect(
      (
        await h.req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'grp-shares-race',
            name: 'Shares Race',
            plan_tier: 'ultra_20x',
            initial_member: { user_id: 'alice', display_name: 'Alice', role: 'admin' },
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.req('/v1/admin/members?group_id=grp-shares-race', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'bob',
            display_name: 'Bob',
            role: 'member',
            status: 'paused',
          }),
        })
      ).status,
    ).toBe(200);

    // Start in custom mode (alice 100%)
    expect(
      (
        await h.req('/v1/admin/groups/grp-shares-race/shares', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            mode: 'custom',
            shares: [{ user_id: 'alice', percent: 100 }],
          }),
        })
      ).status,
    ).toBe(200);

    // 1. Equal mode race: alice pauses and bob activates mid-flight -> atomic SQL sets alice=0, bob=1
    const origBatch = h.db.batch.bind(h.db);
    let flipOnEqual = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (flipOnEqual) {
        flipOnEqual = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET status = 'paused', share_weight = 0 WHERE group_id = 'grp-shares-race' AND user_id = 'alice'`,
          )
          .run();
        h.db.sqlite
          .prepare(
            `UPDATE members SET status = 'active', share_weight = 0 WHERE group_id = 'grp-shares-race' AND user_id = 'bob'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const equalRaceRes = await h.req('/v1/admin/groups/grp-shares-race/shares', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ mode: 'equal' }),
    });
    h.db.batch = origBatch;
    expect(equalRaceRes.status).toBe(200);
    const equalJson = (await equalRaceRes.json()) as {
      share_mode: string;
      members: Array<{
        user_id: string;
        status: string;
        share_weight: number;
        effective_share_pct: number;
      }>;
    };
    expect(equalJson.share_mode).toBe('equal');
    expect(equalJson.members.find((m) => m.user_id === 'alice')).toMatchObject({
      status: 'paused',
      share_weight: 0,
      effective_share_pct: 0,
    });
    expect(equalJson.members.find((m) => m.user_id === 'bob')).toMatchObject({
      status: 'active',
      share_weight: 1,
      effective_share_pct: 100,
    });

    // 2. Custom mode race: alice activates mid-flight -> 409 conflict, DB untouched
    const verBefore = (
      h.db.sqlite
        .prepare(
          `SELECT value_json FROM config_kv WHERE group_id = 'grp-shares-race' AND key = 'state_version'`,
        )
        .get() as { value_json: string }
    ).value_json;

    let activateAliceOnCustom = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (activateAliceOnCustom) {
        activateAliceOnCustom = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET status = 'active', share_weight = 0.5 WHERE group_id = 'grp-shares-race' AND user_id = 'alice'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const customRaceRes = await h.req('/v1/admin/groups/grp-shares-race/shares', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        mode: 'custom',
        shares: [{ user_id: 'bob', percent: 100 }],
      }),
    });
    h.db.batch = origBatch;
    expect(customRaceRes.status).toBe(409);
    expect(await customRaceRes.json()).toMatchObject({ error: 'conflict' });

    const cfgRow = h.db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'grp-shares-race' AND key = 'group_config'`,
      )
      .get() as { value_json: string };
    expect(JSON.parse(cfgRow.value_json)).toMatchObject({ share_mode: 'equal' });
    const verAfter = (
      h.db.sqlite
        .prepare(
          `SELECT value_json FROM config_kv WHERE group_id = 'grp-shares-race' AND key = 'state_version'`,
        )
        .get() as { value_json: string }
    ).value_json;
    expect(verAfter).toBe(verBefore);
  });

  it('P2-1: captures exact rejection reason inside batch for concurrent hard-delete (404) and concurrent seat-full + seat-free race (409 family_seat_limit_reached)', async () => {
    expect(
      (
        await h.req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'grp-p21',
            name: 'P2-1 Batch Diag',
            plan_tier: 'ultra_20x',
            initial_member: { user_id: 'manager', display_name: 'Manager', role: 'admin' },
          }),
        })
      ).status,
    ).toBe(201);

    for (let i = 1; i <= 4; i++) {
      expect(
        (
          await h.req('/v1/admin/members?group_id=grp-p21', {
            method: 'POST',
            bearer: ADMIN_TOKEN,
            body: JSON.stringify({ user_id: `m${i}`, display_name: `M${i}`, role: 'member' }),
          })
        ).status,
      ).toBe(200);
    }

    expect(
      (
        await h.req('/v1/admin/members?group_id=grp-p21', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ user_id: 'target', display_name: 'Target', role: 'member' }),
        })
      ).status,
    ).toBe(200);

    // 1. Concurrent hard-delete of PATCH target before batch -> returns 404 not_found (not 409 active-weight)
    const origBatch = h.db.batch.bind(h.db);
    let deleteTargetOnPatch = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (deleteTargetOnPatch) {
        deleteTargetOnPatch = false;
        h.db.sqlite
          .prepare(`DELETE FROM members WHERE group_id = 'grp-p21' AND user_id = 'target'`)
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const patchDeletedRes = await h.req('/v1/admin/members/target?group_id=grp-p21', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ display_name: 'Target Updated' }),
    });
    h.db.batch = origBatch;
    expect(patchDeletedRes.status).toBe(404);
    expect(await patchDeletedRes.json()).toMatchObject({ error: 'not_found' });

    // 2. Concurrent seat-full inside batch + immediate seat-free right after batch -> still returns 409 family_seat_limit_reached
    let seatRaceOnce = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (seatRaceOnce) {
        seatRaceOnce = false;
        const ts = toUtcIso(h.getNowMs());
        h.db.sqlite
          .prepare(
            `INSERT INTO persons (person_id, display_name, is_operator, name_customized, created_at, updated_at)
             VALUES ('per_m5_tx', 'M5 Tx', 0, 1, ?, ?)`,
          )
          .run(ts, ts);
        h.db.sqlite
          .prepare(
            `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
             VALUES ('grp-p21', 'm5-tx', 'per_m5_tx', 'M5 Tx', 'member', 'active', 1.0, ?, ?)`,
          )
          .run(ts, ts);
        const res = await origBatch<T>(stmts);
        // Simulate seat freed immediately after batch commits before any post-batch check could run
        h.db.sqlite
          .prepare(`DELETE FROM members WHERE group_id = 'grp-p21' AND user_id = 'm5-tx'`)
          .run();
        return res;
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const seatRaceRes = await h.req('/v1/admin/members?group_id=grp-p21', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'm6', display_name: 'M6', role: 'member' }),
    });
    h.db.batch = origBatch;
    expect(seatRaceRes.status).toBe(409);
    expect(await seatRaceRes.json()).toMatchObject({ error: 'family_seat_limit_reached' });
  });

  it('Re-review regressions: role-omitted POST cannot reverse manager transfer, reactivation respects live equal mode & small weights, metadata PATCH preserves concurrent reactivation, and full legacy 6-invitee group allows metadata edits', async () => {
    const nowIso = toUtcIso(h.getNowMs());

    // 1. Role-omitted POST for old manager racing with concurrent manager transfer to bob must NOT demote bob or restore alice as admin
    expect(
      (
        await h.req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'grp-rr',
            name: 'Re-Review Group',
            plan_tier: 'ultra_20x',
            initial_member: { user_id: 'alice', display_name: 'Alice', role: 'admin' },
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.req('/v1/admin/members?group_id=grp-rr', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ user_id: 'bob', display_name: 'Bob', role: 'member' }),
        })
      ).status,
    ).toBe(200);

    const origBatch = h.db.batch.bind(h.db);
    let transferBeforePost = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (transferBeforePost) {
        transferBeforePost = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET role = 'member' WHERE group_id = 'grp-rr' AND user_id = 'alice'`,
          )
          .run();
        h.db.sqlite
          .prepare(
            `UPDATE members SET role = 'admin' WHERE group_id = 'grp-rr' AND user_id = 'bob'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const postNoRole = await h.req('/v1/admin/members?group_id=grp-rr', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'alice', display_name: 'Alice Renamed' }),
    });
    h.db.batch = origBatch;
    expect(postNoRole.status).toBe(200);

    const rolesAfterTransferRace = h.db.sqlite
      .prepare(
        `SELECT user_id, role, display_name FROM members WHERE group_id = 'grp-rr' ORDER BY user_id ASC`,
      )
      .all() as Array<{ user_id: string; role: string; display_name: string }>;
    expect(rolesAfterTransferRace).toEqual([
      { user_id: 'alice', role: 'member', display_name: 'Alice Renamed' },
      { user_id: 'bob', role: 'admin', display_name: 'Bob' },
    ]);

    // 2. Reactivation in custom mode racing with PUT /shares switching to equal mode writes 1.0 (50%/50%, not 20%/80%)
    expect(
      (
        await h.req('/v1/admin/groups/grp-rr/shares', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            mode: 'custom',
            shares: [
              { user_id: 'alice', percent: 75 },
              { user_id: 'bob', percent: 25 },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=grp-rr', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'paused' }),
        })
      ).status,
    ).toBe(200);

    let switchToEqualMidFlight = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (switchToEqualMidFlight) {
        switchToEqualMidFlight = false;
        const cfgRow = h.db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'grp-rr' AND key = 'group_config'`,
          )
          .get() as { value_json: string };
        const cfg = JSON.parse(cfgRow.value_json) as Record<string, unknown>;
        cfg.share_mode = 'equal';
        h.db.sqlite
          .prepare(
            `UPDATE config_kv SET value_json = ? WHERE group_id = 'grp-rr' AND key = 'group_config'`,
          )
          .run(JSON.stringify(cfg));
        h.db.sqlite
          .prepare(
            `UPDATE members SET share_weight = CASE WHEN status = 'active' THEN 1.0 ELSE 0.0 END WHERE group_id = 'grp-rr'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const reactivateRaceRes = await h.req('/v1/admin/members/alice?group_id=grp-rr', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'active' }),
    });
    h.db.batch = origBatch;
    expect(reactivateRaceRes.status).toBe(200);
    const reactivatedAlice = (await reactivateRaceRes.json()) as {
      member: { share_weight: number; effective_share_pct: number };
    };
    expect(reactivatedAlice.member.share_weight).toBe(1);
    expect(reactivatedAlice.member.effective_share_pct).toBe(50);

    // 3. Small active weight (0.001) without 0.01 floor yields 0.001 (50%/50% share) on reactivation
    expect(
      (
        await h.req('/v1/admin/groups/grp-rr/shares', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            mode: 'custom',
            shares: [
              { user_id: 'alice', percent: 50 },
              { user_id: 'bob', percent: 50 },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    h.db.sqlite
      .prepare(
        `UPDATE members SET share_weight = 0.001 WHERE group_id = 'grp-rr' AND user_id = 'bob'`,
      )
      .run();
    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=grp-rr', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'paused' }),
        })
      ).status,
    ).toBe(200);
    const smallReactRes = await h.req('/v1/admin/members/alice?group_id=grp-rr', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'active' }),
    });
    expect(smallReactRes.status).toBe(200);
    const smallReactJson = (await smallReactRes.json()) as {
      member: { share_weight: number; effective_share_pct: number };
    };
    expect(smallReactJson.member.share_weight).toBe(0.001);
    expect(smallReactJson.member.effective_share_pct).toBe(50);

    // 4. Metadata-only PATCH prepared while invitee is paused must NOT overwrite a concurrent reactivation
    expect(
      (
        await h.req('/v1/admin/members/alice?group_id=grp-rr', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'paused' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req('/v1/admin/members/bob?group_id=grp-rr', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'paused' }),
        })
      ).status,
    ).toBe(200);

    let reactivateBeforeRename = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (reactivateBeforeRename) {
        reactivateBeforeRename = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET status = 'active', share_weight = 1.0 WHERE group_id = 'grp-rr' AND user_id = 'alice'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const renameRaceRes = await h.req('/v1/admin/members/alice?group_id=grp-rr', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ display_name: 'Alice V2' }),
    });
    h.db.batch = origBatch;
    expect(renameRaceRes.status).toBe(200);
    expect((await renameRaceRes.json()) as { member: unknown }).toMatchObject({
      member: {
        user_id: 'alice',
        display_name: 'Alice V2',
        status: 'active',
        share_weight: 1,
      },
    });

    // 5. Full legacy managerless group with 6 paused invitees allows metadata rename (200)
    h.db.sqlite
      .prepare(
        `INSERT INTO groups (group_id, name, plan_tier, status, created_at) VALUES ('grp-leg6', 'Legacy 6', 'ultra_20x', 'active', ?)`,
      )
      .run(nowIso);
    for (let i = 1; i <= 6; i++) {
      h.db.sqlite
        .prepare(
          `INSERT INTO persons (person_id, display_name, is_operator, name_customized, created_at, updated_at)
           VALUES (?, ?, 0, 1, ?, ?)`,
        )
        .run(`per_leg_${i}`, `User ${i}`, nowIso, nowIso);
      h.db.sqlite
        .prepare(
          `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
           VALUES ('grp-leg6', ?, ?, ?, 'member', 'paused', 0.0, ?, ?)`,
        )
        .run(`u${i}`, `per_leg_${i}`, `User ${i}`, nowIso, nowIso);
    }
    const legRename = await h.req('/v1/admin/members/u1?group_id=grp-leg6', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ display_name: 'User 1 Renamed' }),
    });
    expect(legRename.status).toBe(200);
    expect(await legRename.json()).toMatchObject({
      member: { user_id: 'u1', display_name: 'User 1 Renamed', status: 'paused', role: 'member' },
    });

    // 6. Role-omitted POST for old manager after concurrent transfer + hard-delete must insert as 'member' (never duplicate 'admin')
    expect(
      (
        await h.req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'grp-rr2',
            name: 'Re-Review Group 2',
            plan_tier: 'ultra_20x',
            initial_member: { user_id: 'alice', display_name: 'Alice', role: 'admin' },
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.req('/v1/admin/members?group_id=grp-rr2', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ user_id: 'bob', display_name: 'Bob', role: 'member' }),
        })
      ).status,
    ).toBe(200);

    let transferAndDeleteAlice = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (transferAndDeleteAlice) {
        transferAndDeleteAlice = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET role = 'admin' WHERE group_id = 'grp-rr2' AND user_id = 'bob'`,
          )
          .run();
        h.db.sqlite
          .prepare(`DELETE FROM members WHERE group_id = 'grp-rr2' AND user_id = 'alice'`)
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const postReinsertRes = await h.req('/v1/admin/members?group_id=grp-rr2', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'alice', display_name: 'Alice Reinsert' }),
    });
    h.db.batch = origBatch;
    expect(postReinsertRes.status).toBe(200);
    const adminsAfterReinsert = h.db.sqlite
      .prepare(`SELECT user_id, role FROM members WHERE group_id = 'grp-rr2' ORDER BY user_id ASC`)
      .all() as Array<{ user_id: string; role: string }>;
    expect(adminsAfterReinsert).toEqual([
      { user_id: 'alice', role: 'member' },
      { user_id: 'bob', role: 'admin' },
    ]);

    // 7. Role-only PATCH promoting alice racing with soft-removing alice -> 409 conflict, bob remains admin and alice stays removed member
    let removeAliceBeforePromote = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (removeAliceBeforePromote) {
        removeAliceBeforePromote = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET status = 'removed', share_weight = 0 WHERE group_id = 'grp-rr2' AND user_id = 'alice'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const promoteRemovedRace = await h.req('/v1/admin/members/alice?group_id=grp-rr2', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ role: 'admin' }),
    });
    h.db.batch = origBatch;
    expect(promoteRemovedRace.status).toBe(409);
    const rolesAfterPromoteRace = h.db.sqlite
      .prepare(
        `SELECT user_id, role, status FROM members WHERE group_id = 'grp-rr2' ORDER BY user_id ASC`,
      )
      .all() as Array<{ user_id: string; role: string; status: string }>;
    expect(rolesAfterPromoteRace).toEqual([
      { user_id: 'alice', role: 'member', status: 'removed' },
      { user_id: 'bob', role: 'admin', status: 'active' },
    ]);

    // 8. Metadata-only PATCH prepared while alice is 'removed', racing with reactivation + new person web_token_hash, must NOT clear her new web_token_hash
    const alicePersonRow = h.db.sqlite
      .prepare(`SELECT person_id FROM members WHERE group_id = 'grp-rr2' AND user_id = 'alice'`)
      .get() as { person_id: string };
    let reactivateAndLinkAlice = true;
    h.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (reactivateAndLinkAlice) {
        reactivateAndLinkAlice = false;
        h.db.sqlite
          .prepare(
            `UPDATE members SET status = 'active', share_weight = 1.0 WHERE group_id = 'grp-rr2' AND user_id = 'alice'`,
          )
          .run();
        h.db.sqlite
          .prepare(`UPDATE persons SET web_token_hash = 'fresh_hash_123' WHERE person_id = ?`)
          .run(alicePersonRow.person_id);
      }
      return origBatch<T>(stmts);
    }) as typeof h.db.batch;

    const renameRemovedRace = await h.req('/v1/admin/members/alice?group_id=grp-rr2', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ display_name: 'Alice Preserved Link' }),
    });
    h.db.batch = origBatch;
    expect(renameRemovedRace.status).toBe(200);
    const aliceLinkRow = h.db.sqlite
      .prepare(
        `SELECT m.display_name, m.status, p.web_token_hash
         FROM members m
         JOIN persons p ON p.person_id = m.person_id
         WHERE m.group_id = 'grp-rr2' AND m.user_id = 'alice'`,
      )
      .get() as { display_name: string; status: string; web_token_hash: string | null };
    expect(aliceLinkRow).toEqual({
      display_name: 'Alice Preserved Link',
      status: 'active',
      web_token_hash: 'fresh_hash_123',
    });
  });

  it('supports single-link multi-group person web sessions, switching across groups, global rename sync, and preference sync', async () => {
    const createGroup = async (groupId: string, groupName: string) => {
      const gRes = await h.req('/v1/admin/groups', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          group_id: groupId,
          name: groupName,
          plan_tier: 'ultra_5x',
          initial_member: {
            user_id: 'owner',
            display_name: 'Owner',
          },
        }),
      });
      expect(gRes.status).toBe(201);
    };

    await createGroup('group-1', 'Family One');
    await createGroup('group-2', 'Family Two');
    await createGroup('group-null', 'Family Null');
    await createGroup('group-3', 'Family Three');

    // Create Alice inline in group-1 -> receives her ONE permanent personal login link
    const m1Res = await h.req('/v1/admin/members?group_id=group-1', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'a-g1',
        display_name: 'Alice',
        google_email: 'a-work@gmail.com',
        role: 'member',
        status: 'active',
        share_weight: 0.5,
      }),
    });
    expect(m1Res.status).toBe(200);
    const m1Json = (await m1Res.json()) as {
      member: { person_id: string };
      web_login_url: string;
    };
    const alicePersonId = m1Json.member.person_id;
    const aliceToken = m1Json.web_login_url.split('#token=')[1]!;

    // Link same person Alice into group-2 (distinct Google email) and group-null (null email) without rotating her link
    const m2Res = await h.req('/v1/admin/members?group_id=group-2', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'a-g2',
        person_id: alicePersonId,
        google_email: 'a-personal@gmail.com',
        role: 'member',
        status: 'active',
        share_weight: 0.5,
      }),
    });
    expect(m2Res.status).toBe(200);
    expect(((await m2Res.json()) as { web_login_url: string | null }).web_login_url).toBeNull();

    const mNullRes = await h.req('/v1/admin/members?group_id=group-null', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'a-null',
        person_id: alicePersonId,
        role: 'member',
        status: 'active',
        share_weight: 0.5,
      }),
    });
    expect(mNullRes.status).toBe(200);

    // Different person in group-3 (unauthorized for Alice)
    const m3Res = await h.req('/v1/admin/members?group_id=group-3', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'other',
        display_name: 'Other User',
        google_email: 'other@gmail.com',
        role: 'member',
        status: 'active',
        share_weight: 0.5,
      }),
    });
    expect(m3Res.status).toBe(200);

    // 1. Single login with Alice's ONE personal token unlocks ALL 3 active groups immediately!
    const loginRes = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: aliceToken }),
    });
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as {
      ok: boolean;
      auth_method: string;
      person_id: string;
      user_id: string;
      group_id: string;
      role: string;
    };
    expect(loginJson).toMatchObject({
      ok: true,
      auth_method: 'member_link',
      person_id: alicePersonId,
      user_id: 'a-g1',
      group_id: 'group-1',
      role: 'member',
    });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    // GET /v1/groups returns all 3 authorized groups in deterministic created_at ASC, group_id ASC order
    const groupsRes = await h.req('/v1/groups', { cookie });
    expect(groupsRes.status).toBe(200);
    const groupsBody = (await groupsRes.json()) as {
      groups: Array<{ group_id: string; group_name: string }>;
      is_operator: boolean;
      me: { person_id: string; group_id: string; user_id: string; display_name: string };
    };
    expect(groupsBody.is_operator).toBe(false);
    expect(groupsBody.groups.map((g) => g.group_id)).toEqual(['group-1', 'group-2', 'group-null']);
    expect(groupsBody.me).toMatchObject({
      person_id: alicePersonId,
      group_id: 'group-1',
      user_id: 'a-g1',
      display_name: 'Alice',
    });

    // GET /v1/groups?group_id=... hydrates me (including each group's distinct google_email) for authorized groups,
    // and falls back to primary for unauthorized group-3
    const groupsG1 = (await (await h.req('/v1/groups?group_id=group-1', { cookie })).json()) as {
      me: { group_id: string; user_id: string; display_name: string; google_email: string | null };
    };
    expect(groupsG1.me).toMatchObject({
      group_id: 'group-1',
      user_id: 'a-g1',
      display_name: 'Alice',
      google_email: 'a-work@gmail.com',
    });
    const groupsG2 = (await (await h.req('/v1/groups?group_id=group-2', { cookie })).json()) as {
      me: { group_id: string; user_id: string; display_name: string; google_email: string | null };
    };
    expect(groupsG2.me).toMatchObject({
      group_id: 'group-2',
      user_id: 'a-g2',
      display_name: 'Alice',
      google_email: 'a-personal@gmail.com',
    });
    const groupsG3 = (await (await h.req('/v1/groups?group_id=group-3', { cookie })).json()) as {
      me: { group_id: string; user_id: string };
    };
    expect(groupsG3.me).toMatchObject({ group_id: 'group-1', user_id: 'a-g1' });

    // Access /v1/state, /v1/dashboard, /v1/breakdown, /v1/events/recent for both group-1 and group-2, 403 for group-3
    for (const [gid, expectedUid] of [
      ['group-1', 'a-g1'],
      ['group-2', 'a-g2'],
    ] as const) {
      const stateRes = await h.req(`/v1/state?group_id=${gid}`, { cookie });
      expect(stateRes.status).toBe(200);
      expect(((await stateRes.json()) as { user_id: string }).user_id).toBe(expectedUid);

      const dashRes = await h.req(`/v1/dashboard?group_id=${gid}`, { cookie });
      expect(dashRes.status).toBe(200);
      expect(((await dashRes.json()) as { state: { user_id: string } }).state.user_id).toBe(
        expectedUid,
      );

      expect((await h.req(`/v1/breakdown?group_id=${gid}`, { cookie })).status).toBe(200);
      expect((await h.req(`/v1/events/recent?group_id=${gid}`, { cookie })).status).toBe(200);
    }

    for (const path of [
      '/v1/state?group_id=group-3',
      '/v1/dashboard?group_id=group-3',
      '/v1/breakdown?group_id=group-3',
      '/v1/events/recent?group_id=group-3',
      '/v1/me/devices?group_id=group-3',
      '/v1/me/profile?group_id=group-3',
    ]) {
      expect((await h.req(path, { cookie })).status).toBe(403);
    }
    expect(
      (
        await h.req('/v1/me/enroll-code?group_id=group-3', {
          method: 'POST',
          cookie,
          sameOrigin: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.req('/v1/me/profile', {
          method: 'PATCH',
          cookie,
          sameOrigin: true,
          body: JSON.stringify({ group_id: 'group-3', display_name: 'Nope' }),
        })
      ).status,
    ).toBe(403);

    // Self-service device flow (/v1/me/enroll-code, /v1/me/devices, PATCH/DELETE /v1/me/devices/:id) in BOTH group-1 and group-2
    for (const [gid, expectedUid, devId] of [
      ['group-1', 'a-g1', 'mac-g1'],
      ['group-2', 'a-g2', 'mac-g2'],
    ] as const) {
      const codeRes = await h.req(`/v1/me/enroll-code?group_id=${gid}`, {
        method: 'POST',
        cookie,
        sameOrigin: true,
      });
      expect(codeRes.status).toBe(200);
      const codeBody = (await codeRes.json()) as {
        group_id: string;
        user_id: string;
        enroll_code: string;
      };
      expect(codeBody.group_id).toBe(gid);
      expect(codeBody.user_id).toBe(expectedUid);

      const enrollRes = await h.req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: codeBody.enroll_code,
          device_id: devId,
          os: 'macos',
          agent_version: '2.1.0',
        }),
      });
      expect(enrollRes.status).toBe(200);

      const listRes = await h.req(`/v1/me/devices?group_id=${gid}`, { cookie });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { devices: Array<{ device_id: string }> };
      expect(listBody.devices.map((d) => d.device_id)).toEqual([devId]);

      const renameRes = await h.req(`/v1/me/devices/${devId}?group_id=${gid}`, {
        method: 'PATCH',
        cookie,
        sameOrigin: true,
        body: JSON.stringify({ device_name: `Renamed ${devId}` }),
      });
      expect(renameRes.status).toBe(200);

      const revokeRes = await h.req(`/v1/me/devices/${devId}?group_id=${gid}`, {
        method: 'DELETE',
        cookie,
        sameOrigin: true,
      });
      expect(revokeRes.status).toBe(200);
    }

    // /v1/me/profile PATCH updates global display_name AND preferences across ALL active groups for this person!
    const profPatch = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie,
      sameOrigin: true,
      body: JSON.stringify({
        group_id: 'group-1',
        display_name: 'Alice Global',
        preferences: { theme: 'dark', locale: 'zh-CN' },
      }),
    });
    expect(profPatch.status).toBe(200);
    expect(await profPatch.json()).toMatchObject({
      person_id: alicePersonId,
      group_id: 'group-1',
      user_id: 'a-g1',
      display_name: 'Alice Global',
      preferences: { theme: 'dark', locale: 'zh-CN' },
    });

    const profG2 = await h.req('/v1/me/profile?group_id=group-2', { cookie });
    expect(profG2.status).toBe(200);
    expect(await profG2.json()).toMatchObject({
      person_id: alicePersonId,
      group_id: 'group-2',
      user_id: 'a-g2',
      display_name: 'Alice Global',
      preferences: { theme: 'dark', locale: 'zh-CN' },
    });
  });

  it('dynamically adds/removes groups on active single-link session and invalidates all groups on person token rotation/revocation', async () => {
    const createGroup = async (groupId: string) => {
      expect(
        (
          await h.req('/v1/admin/groups', {
            method: 'POST',
            bearer: ADMIN_TOKEN,
            body: JSON.stringify({
              group_id: groupId,
              name: `Group ${groupId}`,
              plan_tier: 'pro_1x',
              initial_member: { user_id: 'owner', display_name: 'Owner' },
            }),
          })
        ).status,
      ).toBe(201);
    };

    await createGroup('g-one');
    await createGroup('g-two');
    await createGroup('g-three');

    const m1 = (await (
      await h.req('/v1/admin/members?group_id=g-one', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'alice-1',
          display_name: 'Alice',
          google_email: 'alice-1@gmail.com',
          role: 'member',
          share_weight: 0.5,
        }),
      })
    ).json()) as { member: { person_id: string }; web_login_url: string };
    const alicePersonId = m1.member.person_id;
    const aliceToken = m1.web_login_url.split('#token=')[1]!;

    // Add Alice to g-two before login
    expect(
      (
        await h.req('/v1/admin/members?group_id=g-two', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'alice-2',
            person_id: alicePersonId,
            google_email: 'alice-2@gmail.com',
            role: 'member',
            share_weight: 0.5,
          }),
        })
      ).status,
    ).toBe(200);

    // Login ONCE with Alice's personal link -> sees g-one & g-two
    const loginRes = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: aliceToken }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    // 1. Add Alice to g-three AFTER login -> g-three appears IMMEDIATELY without re-login!
    expect(
      (
        await h.req('/v1/admin/members?group_id=g-three', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'alice-3',
            person_id: alicePersonId,
            google_email: 'alice-3@gmail.com',
            role: 'member',
            share_weight: 0.5,
          }),
        })
      ).status,
    ).toBe(200);
    const afterAddGroups = (await (await h.req('/v1/groups', { cookie })).json()) as {
      groups: Array<{ group_id: string }>;
    };
    expect(afterAddGroups.groups.map((g) => g.group_id)).toEqual(['g-one', 'g-three', 'g-two']);
    expect((await h.req('/v1/dashboard?group_id=g-three', { cookie })).status).toBe(200);

    // 2. Hard-delete alice-1 from g-one -> g-one immediately returns 403 while g-two & g-three keep working!
    expect(
      (
        await h.req('/v1/admin/members/alice-1?group_id=g-one', {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(200);
    expect((await h.req('/v1/dashboard?group_id=g-one', { cookie })).status).toBe(403);
    expect((await h.req('/v1/dashboard?group_id=g-two', { cookie })).status).toBe(200);
    expect((await h.req('/v1/dashboard?group_id=g-three', { cookie })).status).toBe(200);

    // 3. Soft-remove alice-3 from g-three -> g-three returns 403, g-two continues working!
    expect(
      (
        await h.req('/v1/admin/members/alice-3?group_id=g-three', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'removed' }),
        })
      ).status,
    ).toBe(200);
    const afterRemoveGroups = (await (await h.req('/v1/groups', { cookie })).json()) as {
      groups: Array<{ group_id: string }>;
    };
    expect(afterRemoveGroups.groups.map((g) => g.group_id)).toEqual(['g-two']);
    expect((await h.req('/v1/dashboard?group_id=g-three', { cookie })).status).toBe(403);
    expect((await h.req('/v1/dashboard?group_id=g-two', { cookie })).status).toBe(200);

    // 4. Rotate person web token -> old session IMMEDIATELY returns 401 across all groups; new token works!
    const rotRes = await h.req(`/v1/admin/persons/${alicePersonId}`, {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ rotate_web_token: true }),
    });
    expect(rotRes.status).toBe(200);
    const { web_login_url: newUrl } = (await rotRes.json()) as { web_login_url: string };
    expect((await h.req('/v1/groups', { cookie })).status).toBe(401);

    const reloginRes = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: newUrl.split('#token=')[1]! }),
    });
    expect(reloginRes.status).toBe(200);
    const newCookie = reloginRes.headers.get('set-cookie')!.split(';')[0]!;
    expect((await h.req('/v1/dashboard?group_id=g-two', { cookie: newCookie })).status).toBe(200);

    // 5. Revoke web-link in last remaining group -> entire session becomes 401!
    expect(
      (
        await h.req('/v1/admin/members/alice-2/web-link?group_id=g-two', {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(204);
    expect((await h.req('/v1/groups', { cookie: newCookie })).status).toBe(401);
  });

  it('replaces session cleanly when switching users or to admin, and cleans up web_sessions on logout & cron', async () => {
    const createGroup = async (groupId: string) => {
      await h.req('/v1/admin/groups', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          group_id: groupId,
          name: `Group ${groupId}`,
          plan_tier: 'pro_1x',
          initial_member: { user_id: 'owner', display_name: 'Owner' },
        }),
      });
    };
    await createGroup('guard-g1');
    await createGroup('guard-g2');

    const aliceRes = (await (
      await h.req('/v1/admin/members?group_id=guard-g1', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'alice',
          display_name: 'Alice',
          google_email: 'alice-1@gmail.com',
          role: 'member',
          share_weight: 0.5,
        }),
      })
    ).json()) as { member: { person_id: string }; web_login_url: string };
    const tokAlice = aliceRes.web_login_url.split('#token=')[1]!;

    const bobRes = (await (
      await h.req('/v1/admin/members?group_id=guard-g2', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'bob',
          display_name: 'Bob',
          google_email: 'bob@gmail.com',
          role: 'member',
          share_weight: 0.5,
        }),
      })
    ).json()) as { member: { person_id: string }; web_login_url: string };
    const tokBob = bobRes.web_login_url.split('#token=')[1]!;

    // 1. Alice logs in, then Bob logs in with Alice's cookie -> cleanly replaces session (no cross-person leakage!)
    const aliceCookie = (
      await h.req('/v1/auth/session', {
        method: 'POST',
        sameOrigin: true,
        body: JSON.stringify({ token: tokAlice }),
      })
    ).headers
      .get('set-cookie')!
      .split(';')[0]!;
    const aliceSessHash = await sha256Hex(decodeURIComponent(aliceCookie.split('=')[1]!));

    const bobCookie = (
      await h.req('/v1/auth/session', {
        method: 'POST',
        sameOrigin: true,
        cookie: aliceCookie,
        body: JSON.stringify({ token: tokBob }),
      })
    ).headers
      .get('set-cookie')!
      .split(';')[0]!;

    expect(
      h.db.sqlite
        .prepare(`SELECT session_hash FROM web_sessions WHERE session_hash = ?`)
        .get(aliceSessHash),
    ).toBeUndefined();
    const bobGroups = (await (await h.req('/v1/groups', { cookie: bobCookie })).json()) as {
      groups: Array<{ group_id: string }>;
    };
    expect(bobGroups.groups.map((g) => g.group_id)).toEqual(['guard-g2']);
    expect((await h.req('/v1/dashboard?group_id=guard-g1', { cookie: bobCookie })).status).toBe(
      403,
    );

    // 2. Logout clears web_sessions row
    const bobSessHash = await sha256Hex(decodeURIComponent(bobCookie.split('=')[1]!));
    const logoutRes = await h.req('/v1/auth/session', {
      method: 'DELETE',
      cookie: bobCookie,
      sameOrigin: true,
    });
    expect(logoutRes.status).toBe(204);
    expect(
      h.db.sqlite
        .prepare(`SELECT session_hash FROM web_sessions WHERE session_hash = ?`)
        .get(bobSessHash),
    ).toBeUndefined();

    // 3. Cron cleanup prunes expired web_sessions while preserving active ones
    const nowMs = h.getNowMs();
    h.db.sqlite
      .prepare(
        `INSERT INTO web_sessions (session_hash, person_id, group_id, user_id, auth_method, credential_hash, expires_at, created_at)
         VALUES ('expired_p_sess', ?, 'guard-g1', 'alice', 'member_link', 'h', ?, ?)`,
      )
      .run(aliceRes.member.person_id, toUtcIso(nowMs - 1000), toUtcIso(nowMs));
    const stats = await runScheduledCleanup(h.db, nowMs);
    expect(stats.pruned_sessions).toBe(1);
  });
});
