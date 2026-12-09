import { NotificationEventSchema } from '@agy-fairshare/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, runScheduledCleanup } from '../src/app.js';
import { sha256Hex } from '../src/auth.js';
import { processAnchorForWindow } from '../src/calibration.js';
import {
  createDefaultGroupConfig,
  DEFAULT_MODEL_RATES,
  groupNotifierEnvPrefix,
  MAX_TOKENS_PER_EVENT,
  roundPositiveCapUsd,
  sanitizeGroupIdForEnv,
  toUtcIso,
} from '../src/defaults.js';
import {
  conserveRoundAllocations,
  dualWindowAllocate,
  waterFillRemaining,
} from '../src/fairness.js';
import {
  buildAlertDedupeKey,
  dispatchNotifications,
  evaluateStrictAlertTransition,
  runInstantUserAlerts,
} from '../src/notify.js';
import { priceUsageEvent } from '../src/pricing.js';
import { bumpStateVersion, getOrComputeBreakdown, getOrComputeGroupState } from '../src/state.js';
import type { Env, NotificationEvent } from '../src/types.js';
import { createTestD1, type SqliteD1Mock } from './d1Mock.js';

const ADMIN_TOKEN = 'admin_operator_secret_token_2026';
const SAME_ORIGIN_HEADERS = {
  Origin: 'https://hub.example.test',
  'Sec-Fetch-Site': 'same-origin',
};

function makeEventId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

function makeTestUsageEvent(id: number, model: string, outTok: number, ts: string) {
  return {
    schema_version: '2.0.0',
    event_id: makeEventId(id),
    os: 'macos',
    client_app: 't3-code',
    model,
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: outTok,
    event_ts: ts,
  };
}

const HOME_PREFIX = groupNotifierEnvPrefix('home-ultra');
const FRIENDS_PREFIX = groupNotifierEnvPrefix('friends-pro');

describe('Codex 6.2 Sol Audit Regressions (P0, P1, P2)', () => {
  let db: SqliteD1Mock;
  let nowMs: number;
  let webhooks: Array<{ url: string; body: unknown }>;
  let env: Env;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = createTestD1();
    nowMs = Date.parse('2026-12-07T14:30:00Z');
    webhooks = [];
    env = {
      DB: db,
      ADMIN_TOKENS: ADMIN_TOKEN,
      WECOM_WEBHOOK_URL: 'https://bare-secret.example.test/should-never-be-called',
      [`${HOME_PREFIX}WECOM_WEBHOOK_URL`]: 'https://home-ultra.wecom.test/hook',
      [`${HOME_PREFIX}GENERIC_WEBHOOK_URL`]: 'https://home-ultra.generic.test/hook',
      [`${HOME_PREFIX}TELEGRAM_BOT_TOKEN`]: '111:HOME_BOT',
      [`${HOME_PREFIX}TELEGRAM_CHAT_IDS`]: '-1001,-1002',
      [`${FRIENDS_PREFIX}WECOM_WEBHOOK_URL`]: 'https://friends-pro.wecom.test/hook',
      [`${FRIENDS_PREFIX}TELEGRAM_BOT_TOKEN`]: '222:FRIENDS_BOT',
      [`${FRIENDS_PREFIX}TELEGRAM_CHAT_IDS`]: '-2001',
    };
    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      webhooks.push({ url, body });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    app = createApp({ now: () => new Date(nowMs), fetchImpl: mockFetch });
  });

  afterEach(() => {
    db.close();
  });

  async function req(
    path: string,
    init: RequestInit & { bearer?: string; cookie?: string } = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.bearer) headers.set('Authorization', `Bearer ${init.bearer}`);
    if (init.cookie) headers.set('Cookie', init.cookie);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const request = new Request(`https://hub.example.test${path}`, {
      ...init,
      headers,
    });
    return app.fetch(request, env);
  }

  async function seedGroupWithMembers(groupId = 'home-ultra', tier = 'ultra_5x') {
    expect(
      (
        await req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_id: groupId, name: `Group ${groupId}`, plan_tier: tier }),
        })
      ).status,
    ).toBe(201);

    const alice = (await (
      await req(`/v1/admin/members?group_id=${groupId}`, {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'alice',
          display_name: 'Alice',
          role: 'admin',
          status: 'active',
          share_weight: 0.5,
          issue_enroll_code: true,
          rotate_web_token: true,
        }),
      })
    ).json()) as { enroll_code: string; web_login_url: string | null };
    expect(alice.web_login_url).toBeNull();

    const bob = (await (
      await req(`/v1/admin/members?group_id=${groupId}`, {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'bob',
          display_name: 'Bob',
          role: 'member',
          status: 'active',
          share_weight: 0.5,
          issue_enroll_code: true,
          rotate_web_token: true,
        }),
      })
    ).json()) as { enroll_code: string; web_login_url: string };

    const aliceDev = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: alice.enroll_code,
          device_id: `${groupId}-alice-mac`,
          os: 'macos',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string; device_id: string };

    return {
      bobWebToken: bob.web_login_url.split('#token=')[1],
      aliceDeviceToken: aliceDev.device_token,
      aliceDeviceId: aliceDev.device_id,
      bobEnrollCode: bob.enroll_code,
    };
  }

  // -------------------------------------------------------------------------
  // P0-1: Cross-group notification credential leakage
  // -------------------------------------------------------------------------
  it('P0-1: blocks cross-group & bare notifier env bindings + unauthorized Telegram chat_id on config write AND dispatch, while supporting GROUP_NOTIFIER_BINDINGS', async () => {
    await seedGroupWithMembers('home-ultra');
    await seedGroupWithMembers('friends-pro', 'pro_1x');

    // 1. Bare env var WECOM_WEBHOOK_URL -> 403
    const bareCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    bareCfg.notifiers.wecom_webhook = { enabled: true, webhook_url_env: 'WECOM_WEBHOOK_URL' };
    expect(
      (
        await req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: bareCfg }),
        })
      ).status,
    ).toBe(403);

    // 2. Foreign group env var -> 403
    const foreignCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    foreignCfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${FRIENDS_PREFIX}WECOM_WEBHOOK_URL`,
    };
    expect(
      (
        await req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: foreignCfg }),
        })
      ).status,
    ).toBe(403);

    // 3. Unauthorized Telegram chat_id (trying to target friends-pro's -2001) -> 403
    const evilTgCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    evilTgCfg.notifiers.telegram_bot = {
      enabled: true,
      bot_token_env: `${HOME_PREFIX}TELEGRAM_BOT_TOKEN`,
      chat_id: '-2001',
    };
    expect(
      (
        await req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: evilTgCfg }),
        })
      ).status,
    ).toBe(403);

    // 4. Even if config in DB were tampered directly, dispatchNotifications re-validates and NEVER fetches!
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
      env,
      {
        event: 'test',
        group_id: 'home-ultra',
        group_name: 'Home',
        timestamp: toUtcIso(nowMs),
        title: 'Test',
        text: 'Body',
        details: {},
      },
      async (input) => {
        webhooks.push({ url: String(input), body: null });
        return new Response('ok', { status: 200 });
      },
    );
    expect(tamperedResults.every((r) => r.ok === false)).toBe(true);
    expect(webhooks).toHaveLength(0);

    // 5. Operator JSON map env.GROUP_NOTIFIER_BINDINGS works for bound group & rejects unbound chat_id
    env.GROUP_NOTIFIER_BINDINGS = JSON.stringify({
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
        await req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: boundCfg }),
        })
      ).status,
    ).toBe(200);

    const notifyRes = await req('/v1/admin/notify-test?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(notifyRes.status).toBe(200);
    expect(webhooks.map((w) => w.url)).toEqual([
      'https://bound.wecom.test/home',
      'https://api.telegram.org/bot999:BOUND_BOT/sendMessage',
    ]);
  });

  // -------------------------------------------------------------------------
  // P1-1: TOCTOU after device revocation / member removal / admin session revoke
  // -------------------------------------------------------------------------
  it('P1-1: atomic TOCTOU guard rejects revoked device on concurrent ingest & anchor (401, 0 writes) and revoked admin session on mutations', async () => {
    const { aliceDeviceToken, aliceDeviceId } = await seedGroupWithMembers('home-ultra');

    // Intercept db.batch to simulate device revocation racing AFTER authenticateDevice() but BEFORE batch commit!
    const origBatch = db.batch.bind(db);
    let revokeOnNextBatch = true;
    db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (revokeOnNextBatch) {
        revokeOnNextBatch = false;
        db.sqlite
          .prepare(
            `UPDATE devices SET status = 'revoked' WHERE group_id = 'home-ultra' AND device_id = ?`,
          )
          .run(aliceDeviceId);
      }
      return origBatch<T>(stmts);
    }) as typeof db.batch;

    const ingRes = await req('/v1/ingest', {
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
    const evCount = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM usage_events`).get() as {
      cnt: number;
    };
    expect(evCount.cnt).toBe(0);

    // Re-activate device, then test concurrent revocation during POST /v1/anchor commit
    db.sqlite
      .prepare(
        `UPDATE devices SET status = 'active' WHERE group_id = 'home-ultra' AND device_id = ?`,
      )
      .run(aliceDeviceId);
    revokeOnNextBatch = true;
    const anchorRes = await req('/v1/anchor', {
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
    const win = db.sqlite
      .prepare(
        `SELECT observed_at FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .get() as { observed_at: string | null };
    expect(win.observed_at).toBeNull();

    // Test member_link login rejection for role='admin' AND concurrent admin session revocation during PUT /v1/admin/config -> 401, 0 writes
    const seededAdminToken = 'agy_web_p1_1_legacy_admin_test_token';
    db.sqlite
      .prepare(
        `UPDATE members SET web_token_hash = ? WHERE group_id = 'home-ultra' AND user_id = 'alice'`,
      )
      .run(await sha256Hex(seededAdminToken));
    const blockedAdminLinkLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: seededAdminToken }),
    });
    expect(blockedAdminLinkLogin.status).toBe(401);

    const loginRes = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    expect(loginRes.status).toBe(200);
    const opCookie = loginRes.headers.get('set-cookie')!.split(';')[0];

    let revokeSessionOnNextBatch = true;
    db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (revokeSessionOnNextBatch) {
        revokeSessionOnNextBatch = false;
        db.sqlite.prepare(`DELETE FROM web_sessions`).run();
      }
      return origBatch<T>(stmts);
    }) as typeof db.batch;

    const cfg = createDefaultGroupConfig('Hijacked Name', 'ultra_5x', 'home-ultra');
    const cfgRes = await req('/v1/admin/config?group_id=home-ultra', {
      method: 'PUT',
      cookie: opCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ group_config: cfg }),
    });
    expect(cfgRes.status).toBe(401);
    const gRow = db.sqlite
      .prepare(`SELECT name FROM groups WHERE group_id = 'home-ultra'`)
      .get() as { name: string };
    expect(gRow.name).toBe('Group home-ultra');

    // Restore batch and verify DELETE /v1/auth/session clears cookie even if session is already expired/invalid
    db.batch = origBatch;
    const delInvalid = await req('/v1/auth/session', {
      method: 'DELETE',
      cookie: 'agy_session=nonexistent_expired_token',
      headers: SAME_ORIGIN_HEADERS,
    });
    expect(delInvalid.status).toBe(401);
    expect(delInvalid.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  // -------------------------------------------------------------------------
  // P1-2: Login CSRF & session invalidation on credential rotation
  // -------------------------------------------------------------------------
  it('P1-2: blocks login CSRF (cross-origin 403, text/plain 415) and invalidates sessions on web_token_hash & ADMIN_TOKENS rotation', async () => {
    const { bobWebToken } = await seedGroupWithMembers('home-ultra');

    // Cross-origin login -> 403
    expect(
      (
        await req('/v1/auth/session', {
          method: 'POST',
          headers: { Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' },
          body: JSON.stringify({ token: bobWebToken }),
        })
      ).status,
    ).toBe(403);

    // Missing Origin/Sec-Fetch-Site -> 403
    expect(
      (
        await req('/v1/auth/session', {
          method: 'POST',
          body: JSON.stringify({ token: bobWebToken }),
        })
      ).status,
    ).toBe(403);

    // text/plain simple CORS request -> 415
    expect(
      (
        await req('/v1/auth/session', {
          method: 'POST',
          headers: { ...SAME_ORIGIN_HEADERS, 'Content-Type': 'text/plain' },
          body: JSON.stringify({ token: bobWebToken }),
        })
      ).status,
    ).toBe(415);

    // Legitimate member login works
    const mLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: bobWebToken }),
    });
    expect(mLogin.status).toBe(200);
    const memberCookie = mLogin.headers.get('set-cookie')!.split(';')[0];
    expect((await req('/v1/state', { cookie: memberCookie })).status).toBe(200);

    // Rotate Bob's web_token_hash -> old member session immediately fails with 401!
    const rotRes = await req('/v1/admin/members?group_id=home-ultra', {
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
    expect((await req('/v1/state', { cookie: memberCookie })).status).toBe(401);

    // Operator admin_token session -> rotate ADMIN_TOKENS -> immediately invalidated (401)!
    const opLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    expect(opLogin.status).toBe(200);
    const opCookie = opLogin.headers.get('set-cookie')!.split(';')[0];
    expect((await req('/v1/groups', { cookie: opCookie })).status).toBe(200);

    env.ADMIN_TOKENS = 'brand_new_rotated_admin_token_2027';
    expect((await req('/v1/groups', { cookie: opCookie })).status).toBe(401);
  });

  // -------------------------------------------------------------------------
  // P1-3: Group-scoped admin blocked from POST /v1/admin/groups
  // -------------------------------------------------------------------------
  it('P1-3: rejects member_link login for role=admin (401) and member session from POST /v1/admin/groups (403) while allowing operator admin_token session (201)', async () => {
    const { bobWebToken } = await seedGroupWithMembers('home-ultra');
    const seededAdminToken = 'agy_web_p1_3_legacy_admin_test_token';
    db.sqlite
      .prepare(
        `UPDATE members SET web_token_hash = ? WHERE group_id = 'home-ultra' AND user_id = 'alice'`,
      )
      .run(await sha256Hex(seededAdminToken));

    const aliceLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: seededAdminToken }),
    });
    expect(aliceLogin.status).toBe(401);

    const bobLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: bobWebToken }),
    });
    expect(bobLogin.status).toBe(200);
    const bobCookie = bobLogin.headers.get('set-cookie')!.split(';')[0];

    const blocked = await req('/v1/admin/groups', {
      method: 'POST',
      cookie: bobCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ group_id: 'rogue-group', name: 'Rogue', plan_tier: 'pro_1x' }),
    });
    expect(blocked.status).toBe(403);

    const opLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    const opCookie = opLogin.headers.get('set-cookie')!.split(';')[0];

    const allowed = await req('/v1/admin/groups', {
      method: 'POST',
      cookie: opCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ group_id: 'legit-group', name: 'Legit', plan_tier: 'pro_1x' }),
    });
    expect(allowed.status).toBe(201);
  });

  // -------------------------------------------------------------------------
  // P1-4: Atomic state_version, CAS cache publish, cross-group ETag isolation
  // -------------------------------------------------------------------------
  it('P1-4: atomic state_version, CAS state/breakdown cache retry on concurrent bump, and distinct cross-group ETags for same user_id', async () => {
    await seedGroupWithMembers('home-ultra');
    await seedGroupWithMembers('friends-pro', 'pro_1x');

    // Cross-group ETag non-collision for same user_id 'alice'
    const s1 = await req('/v1/state?group_id=home-ultra&user_id=alice', { bearer: ADMIN_TOKEN });
    const s2 = await req('/v1/state?group_id=friends-pro&user_id=alice', { bearer: ADMIN_TOKEN });
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    const etag1 = s1.headers.get('etag')!;
    const etag2 = s2.headers.get('etag')!;
    expect(etag1).toContain('home-ultra-alice-v');
    expect(etag2).toContain('friends-pro-alice-v');
    expect(etag1).not.toBe(etag2);

    // Concurrent bumpStateVersion never loses updates
    const beforeVer = Number(
      (
        db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .get() as { value_json: string }
      ).value_json,
    );
    await Promise.all([
      bumpStateVersion(db, 'home-ultra', toUtcIso(nowMs), false),
      bumpStateVersion(db, 'home-ultra', toUtcIso(nowMs), false),
      bumpStateVersion(db, 'home-ultra', toUtcIso(nowMs), false),
    ]);
    const afterVer = Number(
      (
        db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .get() as { value_json: string }
      ).value_json,
    );
    expect(afterVer).toBe(beforeVer + 3);

    // Simulate concurrent state_version bump mid-computation -> CAS discards stale cache and recomputes with new version!
    const origPrepare = db.prepare.bind(db);
    let bumpOnceDuringCas = true;
    db.prepare = ((sql: string) => {
      if (bumpOnceDuringCas && sql.includes("'state_cache'") && sql.includes('ON CONFLICT')) {
        bumpOnceDuringCas = false;
        db.sqlite
          .prepare(
            `UPDATE config_kv SET value_json = CAST(CAST(value_json AS INTEGER) + 1 AS TEXT) WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .run();
      }
      return origPrepare(sql);
    }) as typeof db.prepare;

    const recomputed = await getOrComputeGroupState(db, 'home-ultra', nowMs, true);
    db.prepare = origPrepare;
    expect(recomputed?.state_version).toBe(afterVer + 1);

    // Same CAS verification for breakdown_cache
    let bumpOnceBreakdown = true;
    db.prepare = ((sql: string) => {
      if (bumpOnceBreakdown && sql.includes("'breakdown_cache'") && sql.includes('ON CONFLICT')) {
        bumpOnceBreakdown = false;
        db.sqlite
          .prepare(
            `UPDATE config_kv SET value_json = CAST(CAST(value_json AS INTEGER) + 1 AS TEXT) WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .run();
      }
      return origPrepare(sql);
    }) as typeof db.prepare;
    const bd = await getOrComputeBreakdown(db, 'home-ultra', nowMs, true);
    db.prepare = origPrepare;
    expect(bd?.group_id).toBe('home-ultra');
  });

  // -------------------------------------------------------------------------
  // P1-5 & P1-6: Anchor validation, backfill watermark, CAS ordering, quiet2 flush, non-clobbering /reset
  // -------------------------------------------------------------------------
  it('P1-5 & P1-6: rejects future/implausible anchor timestamps, preserves backfill watermark, enforces quiet2 flush, CAS anchor ordering, and non-clobbering /reset', async () => {
    const { aliceDeviceToken, aliceDeviceId, bobEnrollCode } =
      await seedGroupWithMembers('home-ultra');

    // Enroll Bob so group has 2 active members with active devices
    await req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnrollCode,
        device_id: 'home-ultra-bob-mac',
        os: 'macos',
        agent_version: '0.2.0',
      }),
    });

    // Future logs_flushed_until (> now + 5m) -> 400 on ingest AND anchor
    expect(
      (
        await req('/v1/ingest', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.0.0',
            client_sent_at: toUtcIso(nowMs),
            logs_flushed_until: toUtcIso(nowMs + 10 * 60_000),
            agent_version: '0.2.0',
            is_backfill: false,
            events: [
              {
                schema_version: '2.0.0',
                event_id: makeEventId(600),
                os: 'macos',
                client_app: 't3-code',
                model: 'gemini-4-neon',
                input_tokens: 100,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                output_tokens: 100,
                event_ts: toUtcIso(nowMs - 10_000),
              },
            ],
          }),
        })
      ).status,
    ).toBe(400);

    // Future observed_at (> now + 5m) -> 400
    expect(
      (
        await req('/v1/anchor', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.0.0',
            logs_flushed_until: toUtcIso(nowMs),
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 90,
                reset_at: toUtcIso(nowMs + 3 * 3600_000),
                observed_at: toUtcIso(nowMs + 10 * 60_000),
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        })
      ).status,
    ).toBe(400);

    // Implausible 5h reset_at (> observed_at + 6h) -> 400
    expect(
      (
        await req('/v1/anchor', {
          method: 'POST',
          bearer: aliceDeviceToken,
          body: JSON.stringify({
            schema_version: '2.0.0',
            logs_flushed_until: toUtcIso(nowMs),
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 90,
                reset_at: toUtcIso(nowMs + 7 * 3600_000),
                observed_at: toUtcIso(nowMs),
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        })
      ).status,
    ).toBe(400);

    // Backfill ingest MUST NOT advance devices.logs_flushed_until!
    const beforeFlush = (
      db.sqlite
        .prepare(
          `SELECT logs_flushed_until FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .get(aliceDeviceId) as { logs_flushed_until: string }
    ).logs_flushed_until;
    nowMs += 60_000;
    const bfRes = await req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: true,
        events: [
          {
            schema_version: '2.0.0',
            event_id: makeEventId(601),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-neon',
            input_tokens: 100,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 100,
            event_ts: toUtcIso(nowMs - 60_000),
          },
        ],
      }),
    });
    expect(bfRes.status).toBe(200);
    const afterBackfillFlush = (
      db.sqlite
        .prepare(
          `SELECT logs_flushed_until FROM devices WHERE group_id = 'home-ultra' AND device_id = ?`,
        )
        .get(aliceDeviceId) as { logs_flushed_until: string }
    ).logs_flushed_until;
    expect(afterBackfillFlush).toBe(beforeFlush);

    // Calibration requires ALL active devices flushed >= t2 + quiet_margin_seconds (NOT just t2!)
    const calConfig = createDefaultGroupConfig().calibration; // quiet_margin = 120s
    const resetAt = '2026-12-07T19:00:00Z';
    // Set both devices flushed to t2 (15:10:00Z) — NOT yet t2 + 120s (15:12:00Z)
    db.sqlite
      .prepare(
        `UPDATE devices SET logs_flushed_until = '2026-12-07T15:10:00Z' WHERE group_id = 'home-ultra'`,
      )
      .run();

    await processAnchorForWindow(
      db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '5h',
        remaining_pct: 100,
        reset_at: resetAt,
        observed_at: '2026-12-07T15:00:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      calConfig,
      Date.parse('2026-12-07T15:00:05Z'),
    );

    db.sqlite
      .prepare(
        `INSERT INTO usage_events (group_id, event_id, user_id, device_id, client_app, model, pool_id, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ingested_at)
         VALUES ('home-ultra', ?, 'alice', ?, 't3-code', 'gemini-4-neon', 'gemini', 1000, 0, 0, 100, 20.0, 1.0, 20.0, 0, '2026-12-07T15:05:00Z', '2026-12-07T15:05:00Z')`,
      )
      .run(makeEventId(602), aliceDeviceId);

    // At 15:13:00Z, devices are only flushed up to 15:10:00Z (< 15:12:00Z quiet2 end) -> MUST wait, NOT confirm!
    const waitRes = await processAnchorForWindow(
      db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '5h',
        remaining_pct: 90,
        reset_at: resetAt,
        observed_at: '2026-12-07T15:10:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      calConfig,
      Date.parse('2026-12-07T15:13:00Z'),
    );
    expect(waitRes.sampleRecorded).toBe(false);

    // Now flush ALL active devices past 15:12:00Z -> next anchor confirms the pending sample!
    db.sqlite
      .prepare(
        `UPDATE devices SET logs_flushed_until = '2026-12-07T15:12:30Z' WHERE group_id = 'home-ultra'`,
      )
      .run();
    const confirmRes = await processAnchorForWindow(
      db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '5h',
        remaining_pct: 90,
        reset_at: resetAt,
        observed_at: '2026-12-07T15:13:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      calConfig,
      Date.parse('2026-12-07T15:13:05Z'),
    );
    expect(confirmRes.sampleRecorded).toBe(true);

    // CAS out-of-order anchor (15:11:00Z racing against already-committed 15:13:00Z) cannot overwrite
    const outOfOrder = await processAnchorForWindow(
      db,
      'home-ultra',
      {
        pool_id: 'gemini',
        window_type: '5h',
        remaining_pct: 99,
        reset_at: resetAt,
        observed_at: '2026-12-07T15:11:00Z',
        source: 't3_cache',
        account_verified: true,
      },
      calConfig,
      Date.parse('2026-12-07T15:13:10Z'),
    );
    expect(outOfOrder.ignoredOutOfOrder).toBe(true);

    // Admin /reset ONLY updates accounting_started_at & updated_at (never clobbers cap_usd/cap_source/remaining_pct!)
    db.sqlite
      .prepare(
        `UPDATE quota_windows SET cap_usd = 215.5, cap_source = 'auto_median', remaining_pct = 77.0 WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .run();
    const resetRes = await req('/v1/admin/windows/gemini/5h/reset?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as {
      window: {
        cap_usd: number;
        cap_source: string;
        remaining_pct: number;
        accounting_started_at: string;
      };
    };
    expect(resetBody.window.cap_usd).toBe(215.5);
    expect(resetBody.window.cap_source).toBe('auto_median');
    expect(resetBody.window.remaining_pct).toBe(77.0);
    expect(resetBody.window.accounting_started_at).toBe(toUtcIso(nowMs));
  });

  // -------------------------------------------------------------------------
  // P1-7: Per-window alert CAS, stable anchorless cycle_id, backfill baseline & OVER_REPEAT spend guard
  // -------------------------------------------------------------------------
  it('P1-7: stable anchorless cycle_id prevents duplicate WARN_80 spam; backfill sets last_notified_at; OVER_REPEAT requires new spend in window; CAS prevents double-send', async () => {
    const { aliceDeviceToken } = await seedGroupWithMembers('home-ultra');
    const cfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    cfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${HOME_PREFIX}WECOM_WEBHOOK_URL`,
    };
    expect(
      (
        await req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: cfg }),
        })
      ).status,
    ).toBe(200);

    // Event 1 pushes Alice to 80% ($60 of $75 5h share) on anchorless window -> fires WARN_80 ONCE
    await req('/v1/ingest', {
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
            event_id: makeEventId(701),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-carbon',
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 1_000_000, // $60 quota = 80%
            event_ts: toUtcIso(nowMs - 30_000),
          },
        ],
      }),
    });
    expect(webhooks).toHaveLength(1);

    // Advance clock 60s and send tiny event ($1 -> 81.3%) on same anchorless window -> MUST NOT re-fire WARN_80!
    nowMs += 60_000;
    await req('/v1/ingest', {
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
            event_id: makeEventId(702),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-neon',
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 66_667,
            event_ts: toUtcIso(nowMs - 5_000),
          },
        ],
      }),
    });
    expect(webhooks).toHaveLength(1);

    // Verify per-window alert key exists in config_kv
    const kvRow = db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:alice:gemini:5h'`,
      )
      .get() as { value_json: string } | undefined;
    expect(kvRow).toBeDefined();

    // Pure check: backfill records BOTH last_pct and last_notified_at = nowIso, and OVER_REPEAT requires acceptedDeltaQuotaUsd > 0
    const fairness = cfg.fairness;
    const bfTrans = evaluateStrictAlertTransition({
      progressPct: 105,
      status: 'OVER_100',
      tailBorrowOpen: false,
      windowKey: 'win-1',
      prevState: undefined,
      fairness,
      nowMs,
      isBackfill: true,
      acceptedDeltaQuotaUsd: 0,
    });
    expect(bfTrans.shouldNotify).toBe(false);
    expect(bfTrans.nextState.last_pct).toBe(105);
    expect(bfTrans.nextState.last_notified_at).toBe(toUtcIso(nowMs));

    // Even 20 minutes later, if acceptedDeltaQuotaUsd === 0 in that window, OVER_REPEAT MUST NOT fire!
    const noSpendRepeat = evaluateStrictAlertTransition({
      progressPct: 105,
      status: 'OVER_100',
      tailBorrowOpen: false,
      windowKey: 'win-1',
      prevState: bfTrans.nextState,
      fairness,
      nowMs: nowMs + 20 * 60_000,
      isBackfill: false,
      acceptedDeltaQuotaUsd: 0,
    });
    expect(noSpendRepeat.shouldNotify).toBe(false);

    // Concurrent alert runs racing for the same OVER_100 transition -> webhook sent strictly ONCE via rev CAS!
    webhooks = [];
    db.sqlite
      .prepare(`DELETE FROM config_kv WHERE group_id = 'home-ultra' AND key LIKE 'alert:%'`)
      .run();
    const mockFetch: typeof fetch = async (input, init) => {
      webhooks.push({
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response('ok', { status: 200 });
    };
    const [a1, a2] = await Promise.all([
      runInstantUserAlerts(
        db,
        env,
        'home-ultra',
        'alice',
        ['gemini'],
        cfg,
        nowMs,
        false,
        mockFetch,
      ),
      runInstantUserAlerts(
        db,
        env,
        'home-ultra',
        'alice',
        ['gemini'],
        cfg,
        nowMs,
        false,
        mockFetch,
      ),
    ]);
    expect(a1.length + a2.length).toBe(1);
    expect(webhooks).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // P1-8: Pricing prototype pollution, token overflow, ON CONFLICT precision
  // -------------------------------------------------------------------------
  it('P1-8: immune to model="constructor"/"toString"/"__proto__", rejects token overflow > 1B, and does not mask real FK errors', async () => {
    for (const protoModel of [
      'constructor',
      'toString',
      '__proto__',
      'valueOf',
      'hasOwnProperty',
    ]) {
      const res = priceUsageEvent(
        protoModel,
        { input_tokens: 1000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 100 },
        DEFAULT_MODEL_RATES,
      );
      expect(res.ignored).toBe(false);
      if (!res.ignored) {
        expect(res.is_unpriced).toBe(1);
        expect(res.pool_id).toBe('gemini');
        expect(Number.isFinite(res.api_usd)).toBe(true);
        expect(Number.isFinite(res.quota_usd)).toBe(true);
      }
    }

    const { aliceDeviceToken } = await seedGroupWithMembers('home-ultra');
    const ingRes = await req('/v1/ingest', {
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
            event_id: makeEventId(801),
            os: 'macos',
            client_app: 't3-code',
            model: 'constructor',
            input_tokens: 1000,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 100,
            event_ts: toUtcIso(nowMs - 10_000),
          },
          {
            schema_version: '2.0.0',
            event_id: makeEventId(802),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-neon',
            input_tokens: 5_000_000_000, // > 1B overflow cap -> rejected!
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 100,
            event_ts: toUtcIso(nowMs - 10_000),
          },
        ],
      }),
    });
    expect(ingRes.status).toBe(200);
    const body = (await ingRes.json()) as {
      accepted_count: number;
      rejected: Array<{ index: number; error_code: string }>;
    };
    expect(body.accepted_count).toBe(1);
    expect(body.rejected).toEqual([
      expect.objectContaining({ index: 1, error_code: 'invalid_schema' }),
    ]);

    // Verify ON CONFLICT(group_id, event_id) DO NOTHING throws on FK violation (unlike INSERT OR IGNORE)
    await expect(
      db
        .prepare(
          `INSERT INTO usage_events (group_id, event_id, user_id, device_id, client_app, model, pool_id, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ingested_at)
           VALUES ('home-ultra', ?, 'nonexistent_user', 'nonexistent_dev', 't3-code', 'gemini-4-neon', 'gemini', 100, 0, 0, 100, 0.01, 1.0, 0.01, 0, ?, ?)
           ON CONFLICT(group_id, event_id) DO NOTHING`,
        )
        .bind(makeEventId(803), toUtcIso(nowMs), toUtcIso(nowMs))
        .run(),
    ).rejects.toThrow(/FOREIGN KEY/i);
  });

  // -------------------------------------------------------------------------
  // P1-9: Reset-to-idle never resurrects previous cycle spend
  // -------------------------------------------------------------------------
  it('P1-9: expired window transitioning to idle (reset_at: null) preserves accounting_started_at = prev_reset_at and never resurrects old spend', async () => {
    const { aliceDeviceToken } = await seedGroupWithMembers('home-ultra');

    // Cycle 1: [09:30, 14:30], Alice spends $60 at 13:00
    const anchor1 = await req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        logs_flushed_until: '2026-12-07T14:00:00Z',
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 60,
            reset_at: '2026-12-07T14:30:00Z',
            observed_at: '2026-12-07T14:00:00Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(anchor1.status).toBe(200);

    await req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: '2026-12-07T14:00:00Z',
        logs_flushed_until: '2026-12-07T14:00:00Z',
        agent_version: '0.2.0',
        is_backfill: false,
        events: [
          {
            schema_version: '2.0.0',
            event_id: makeEventId(901),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-carbon',
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 1_000_000, // $60 quota at 13:00
            event_ts: '2026-12-07T13:00:00Z',
          },
        ],
      }),
    });

    // Advance past prev_reset_at (14:30) to 14:35 and send idle anchor (reset_at: null, remaining_pct: 100)
    nowMs = Date.parse('2026-12-07T14:35:00Z');
    const idleAnchor = await req('/v1/anchor', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.0.0',
        logs_flushed_until: '2026-12-07T14:35:00Z',
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 100,
            reset_at: null,
            observed_at: '2026-12-07T14:35:00Z',
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(idleAnchor.status).toBe(200);

    // accounting_started_at MUST be preserved as '2026-12-07T14:30:00Z', and GET /v1/state MUST show $0 spent!
    const winRow = db.sqlite
      .prepare(
        `SELECT accounting_started_at, reset_at FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .get() as { accounting_started_at: string | null; reset_at: string | null };
    expect(winRow.reset_at).toBeNull();
    expect(winRow.accounting_started_at).toBe('2026-12-07T14:30:00Z');

    const stateRes = await req('/v1/state', { bearer: aliceDeviceToken });
    const state = (await stateRes.json()) as {
      pools: { gemini: { w5h: { idle: boolean; user_quota_usd: number } } };
    };
    expect(state.pools.gemini.w5h.idle).toBe(true);
    expect(state.pools.gemini.w5h.user_quota_usd).toBe(0);
  });

  // -------------------------------------------------------------------------
  // P1-10: Concurrent member edits cannot leave 0 active weighted members
  // -------------------------------------------------------------------------
  it('P1-10: SQL EXISTS guard prevents concurrent member removals from leaving 0 active weighted members and preserves sessions on failure', async () => {
    const { bobWebToken } = await seedGroupWithMembers('home-ultra');

    const bobLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: bobWebToken }),
    });
    const bobCookie = bobLogin.headers.get('set-cookie')!.split(';')[0];

    // Simulate race: Alice is removed AFTER pre-check of Bob's removal, right before Bob's committing batch!
    const origBatch = db.batch.bind(db);
    let removeAliceOnNextBatch = true;
    db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (removeAliceOnNextBatch) {
        removeAliceOnNextBatch = false;
        db.sqlite
          .prepare(
            `UPDATE members SET status = 'removed' WHERE group_id = 'home-ultra' AND user_id = 'alice'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof db.batch;

    const bobRemoveRes = await req('/v1/admin/members/bob?group_id=home-ultra', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'removed' }),
    });
    db.batch = origBatch;

    expect(bobRemoveRes.status).toBe(409);

    // Bob MUST still be active AND Bob's session MUST still work!
    const activeCount = db.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt FROM members WHERE group_id = 'home-ultra' AND status = 'active' AND share_weight > 0`,
      )
      .get() as { cnt: number };
    expect(activeCount.cnt).toBe(1);
    expect((await req('/v1/state', { cookie: bobCookie })).status).toBe(200);
  });

  // -------------------------------------------------------------------------
  // P1-11: Cron D1 Free <= 50 call budget & archived groups
  // -------------------------------------------------------------------------
  it('P1-11: Cron stays strictly <= 40 D1 calls (< 50), cleans sessions & enroll codes FIRST, and prunes archived groups', async () => {
    await seedGroupWithMembers('home-ultra');
    await seedGroupWithMembers('old-archived', 'pro_1x');

    // Configure old-archived with retention_days=7 and archive it
    const archCfg = createDefaultGroupConfig('Archived', 'pro_1x', 'old-archived');
    archCfg.retention_days = 7;
    await req('/v1/admin/config?group_id=old-archived', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ group_config: archCfg }),
    });
    db.sqlite
      .prepare(`UPDATE groups SET status = 'archived' WHERE group_id = 'old-archived'`)
      .run();

    // Insert 1 expired session, 1 expired enroll code, 1 10-day-old event in archived group, and 2500 very old events
    db.sqlite
      .prepare(
        `INSERT INTO web_sessions (session_hash, group_id, user_id, auth_method, credential_hash, expires_at)
         VALUES ('exp_sess', 'home-ultra', 'alice', 'member_link', 'h', '2026-12-01T00:00:00Z')`,
      )
      .run();
    db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'enroll:deadbeef', '{"user_id":"alice","expires_at":"2026-12-01T00:00:00Z"}', '2026-12-01T00:00:00Z')`,
      )
      .run();

    const insertEv = db.sqlite.prepare(
      `INSERT INTO usage_events (group_id, event_id, user_id, device_id, client_app, model, pool_id, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ingested_at)
       VALUES (?, ?, 'alice', ?, 't3-code', 'gemini-4-neon', 'gemini', 100, 0, 0, 100, 0.01, 1.0, 0.01, 0, ?, ?)`,
    );
    // 10-day-old event in archived group (retention_days=7 -> MUST be pruned even though global max is 30!)
    insertEv.run(
      'old-archived',
      makeEventId(99000),
      'old-archived-alice-mac',
      '2026-11-27T00:00:00Z',
      '2026-11-27T00:00:00Z',
    );
    // Bulk 2500 ancient events to verify Cron stays strictly within <= 40 D1 calls
    db.sqlite.exec('BEGIN');
    for (let i = 0; i < 2500; i++) {
      insertEv.run(
        'home-ultra',
        makeEventId(10_000 + i),
        'home-ultra-alice-mac',
        '2026-10-01T00:00:00Z',
        '2026-10-01T00:00:00Z',
      );
    }
    db.sqlite.exec('COMMIT');

    db.queryCount = 0;
    const stats = await runScheduledCleanup(db, nowMs);
    expect(db.queryCount).toBeLessThanOrEqual(40);
    expect(stats.d1_calls).toBeLessThanOrEqual(40);
    expect(stats.pruned_sessions).toBe(1);
    expect(stats.pruned_enroll_codes).toBe(1);
    expect(stats.pruned_events).toBe(2501);

    const archivedRemaining = db.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM usage_events WHERE group_id = 'old-archived'`)
      .get() as { cnt: number };
    expect(archivedRemaining.cnt).toBe(0);
  });

  // -------------------------------------------------------------------------
  // P2-1: Zero-SCAN EXPLAIN QUERY PLAN on ALL runtime queries
  // -------------------------------------------------------------------------
  it('P2-1: every runtime SQL query hits an index with ZERO full-table SCANs', async () => {
    await seedGroupWithMembers('home-ultra');
    const runtimeQueries = [
      // GET /v1/groups (operator)
      `SELECT g.group_id, g.name, g.plan_tier, COUNT(CASE WHEN m.status != 'removed' THEN 1 END)
       FROM groups g LEFT JOIN members m ON m.group_id = g.group_id
       WHERE g.status = 'active' GROUP BY g.group_id, g.name, g.plan_tier ORDER BY g.created_at ASC, g.group_id ASC`,
      // resolveTargetGroupId default group
      `SELECT group_id FROM groups WHERE status = 'active' ORDER BY created_at ASC, group_id ASC LIMIT 1`,
      // POST /v1/auth/session admin default member
      `SELECT m.group_id, m.user_id FROM members m JOIN groups g ON g.group_id = m.group_id
       WHERE g.status = 'active' AND m.status != 'removed'
       ORDER BY CASE WHEN m.role = 'admin' THEN 0 ELSE 1 END, g.created_at ASC, m.joined_at ASC LIMIT 1`,
      // POST /v1/enroll without group_id
      `SELECT group_id, value_json FROM config_kv WHERE key = 'enroll:abc' LIMIT 1`,
      // Session cleanup on member removal / token rotation
      `DELETE FROM web_sessions WHERE group_id = 'home-ultra' AND user_id = 'alice'`,
      // Cron group config scan (active + archived)
      `SELECT g.group_id, kv.value_json FROM groups g
       LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config'
       WHERE g.status IN ('active', 'archived')`,
      // Cron expired enroll range scan
      `DELETE FROM config_kv WHERE key >= 'enroll:' AND key < 'enroll;' AND json_extract(value_json, '$.expires_at') <= '2026-12-07T00:00:00Z'`,
      // Cron per-group retention delete
      `DELETE FROM usage_events WHERE rowid IN (SELECT rowid FROM usage_events WHERE group_id = 'home-ultra' AND event_ts < '2026-11-07T00:00:00Z' LIMIT 500)`,
      // Q6 web session auth with credential_hash
      `SELECT s.group_id, s.user_id, s.auth_method, s.credential_hash FROM web_sessions s
       JOIN members m ON m.group_id = s.group_id AND m.user_id = s.user_id
       JOIN groups g ON g.group_id = s.group_id
       WHERE s.session_hash = 's1' AND s.expires_at > '2026-12-07T00:00:00Z' AND m.status != 'removed' AND g.status = 'active'`,
      // Q12 timezone-aware 15m bucket daily breakdown
      `SELECT substr(event_ts, 1, 14) || CASE WHEN CAST(substr(event_ts, 15, 2) AS INTEGER) < 15 THEN '00' ELSE '15' END || ':00Z' AS bucket_utc,
              SUM(api_usd), SUM(quota_usd)
       FROM usage_events WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND event_ts >= '2026-12-01T00:00:00Z' GROUP BY bucket_utc`,
      // Batched per-user alert KV range scan & Cron alert:* prune
      `SELECT key, value_json FROM config_kv WHERE group_id = 'home-ultra' AND key >= 'alert:alice:' AND key < 'alert:alice;'`,
      `DELETE FROM config_kv WHERE key >= 'alert:' AND key < 'alert;' AND updated_at <= '2026-11-01T00:00:00Z'`,
    ];

    for (const sql of runtimeQueries) {
      const rows = db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
        detail: string;
      }>;
      const plan = rows.map((r) => r.detail).join(' | ');
      expect(plan, `Query had SCAN: ${sql}\nPlan: ${plan}`).not.toContain('SCAN');
      expect(plan, `Query missing SEARCH: ${sql}\nPlan: ${plan}`).toContain('SEARCH');
    }
  });

  // -------------------------------------------------------------------------
  // P2-2: Auth hardening (short ADMIN_TOKENS, malformed cookies -> 401 not 500)
  // -------------------------------------------------------------------------
  it('P2-2: rejects short (<16 char) ADMIN_TOKENS on bearer & session exchange, and handles malformed cookies with 401 (never 500)', async () => {
    await seedGroupWithMembers('home-ultra');
    env.ADMIN_TOKENS = 'short123';

    expect((await req('/v1/groups', { bearer: 'short123' })).status).toBe(401);
    expect(
      (
        await req('/v1/auth/session', {
          method: 'POST',
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ token: 'short123' }),
        })
      ).status,
    ).toBe(400);

    // Malformed percent-encoding in cookie -> 401 (NOT 500 URIError!)
    const badCookieRes = await req('/v1/state', { cookie: 'agy_session=%E0%A4%A' });
    expect(badCookieRes.status).toBe(401);
  });

  // -------------------------------------------------------------------------
  // P2-5: Conserving 4-decimal precision, non-zero positive cap_usd, tiny weight safety
  // -------------------------------------------------------------------------
  it('P2-5: conserves sum(remaining) <= physicalRemaining on $20/3 split, never rounds tiny positive cap_usd to 0, and avoids NaN/Infinity on tiny weights', () => {
    // 3 equal members splitting $20.00 -> sum MUST be <= 20.0000 (not 20.01!)
    const rounded = conserveRoundAllocations(
      { alice: 20 / 3, bob: 20 / 3, carol: 20 / 3 },
      20.0,
      4,
    );
    const total = Number((rounded.alice + rounded.bob + rounded.carol).toFixed(6));
    expect(total).toBeLessThanOrEqual(20.0);
    expect(total).toBeCloseTo(20.0, 4);

    // Positive cap_usd never rounds to 0
    expect(roundPositiveCapUsd(0.00001)).toBeGreaterThan(0);
    expect(roundPositiveCapUsd(0.001)).toBe(0.001);

    // Tiny weights never produce NaN or Infinity
    const wf = waterFillRemaining({ a: 1, b: 1e-320 }, { a: 5, b: 1 }, { a: 50, b: 50 }, 40);
    expect(Number.isFinite(wf.a)).toBe(true);
    expect(Number.isFinite(wf.b)).toBe(true);

    const alloc = dualWindowAllocate({
      memberMeta: {
        a: { status: 'active', weight: 1 },
        b: { status: 'active', weight: 1e-305 },
      },
      spent7d: { a: 10, b: 1 },
      spent5h: { a: 5, b: 0 },
      cap7d: 100,
      cap5h: 50,
    });
    expect(Number.isFinite(alloc.wRem.a)).toBe(true);
    expect(Number.isFinite(alloc.wRem.b)).toBe(true);
    expect(Number.isFinite(alloc.aRem.a)).toBe(true);
    expect(Number.isFinite(alloc.aRem.b)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // P2-6: Canonical notification-event.schema.json payload & IANA timezone validation
  // -------------------------------------------------------------------------
  it('P2-6: validates IANA group_timezone and emits canonical notification-event.schema.json payload with local-formatted time & UTC created_at', async () => {
    await seedGroupWithMembers('home-ultra');

    // Invalid IANA timezone rejected on POST /v1/admin/groups & PUT /v1/admin/config
    expect(
      (
        await req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'bad-tz',
            name: 'Bad TZ',
            group_timezone: 'Mars/Olympus_Mons',
          }),
        })
      ).status,
    ).toBe(400);

    const badTzCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    badTzCfg.group_timezone = 'Not/A_Timezone';
    expect(
      (
        await req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: badTzCfg }),
        })
      ).status,
    ).toBe(400);

    // Valid timezone + generic webhook emits canonical notification-event.schema.json payload
    const validCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    validCfg.group_timezone = 'Asia/Shanghai';
    validCfg.notifiers.generic_webhook = {
      enabled: true,
      url_env: `${HOME_PREFIX}GENERIC_WEBHOOK_URL`,
    };
    expect(
      (
        await req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: validCfg }),
        })
      ).status,
    ).toBe(200);

    const testRes = await req('/v1/admin/notify-test?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(testRes.status).toBe(200);
    expect(webhooks).toHaveLength(1);

    const payload = webhooks[0].body as NotificationEvent;
    const parsed = NotificationEventSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    // Exact schema property set (strictObject / additionalProperties: false)
    expect(Object.keys(payload).sort()).toEqual(Object.keys(NotificationEventSchema.shape).sort());
    expect(payload.created_at).toBe('2026-12-07T14:30:00Z'); // UTC on wire
    expect(payload.summary_markdown).toContain('2026-12-07 22:30:00 (Asia/Shanghai)'); // Local time formatted in group_timezone
  });

  it('Empty D1 cold-start: operator logs in via Web UI with ADMIN_TOKENS (0 groups/members) and creates first group + member without curl', async () => {
    // 1. Fresh empty DB: login with ADMIN_TOKENS succeeds (200) instead of failing with "No active group member"
    const loginRes = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toContain('agy_session=');

    // 2. GET /v1/groups reports empty groups + is_operator=true so Web UI shows onboarding wizard
    const g0 = await req('/v1/groups', { cookie });
    expect(g0.status).toBe(200);
    const g0Body = (await g0.json()) as { groups: unknown[]; is_operator: boolean };
    expect(g0Body.groups).toEqual([]);
    expect(g0Body.is_operator).toBe(true);

    // 3. Operator creates first family group & admin member purely with Web session cookie
    const createG = await req('/v1/admin/groups', {
      method: 'POST',
      cookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ group_id: 'my-family', name: '我的家庭组', plan_tier: 'ultra_20x' }),
    });
    expect(createG.status).toBe(201);

    const createM = await req('/v1/admin/members?group_id=my-family', {
      method: 'POST',
      cookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({
        user_id: 'me',
        display_name: 'Me',
        role: 'admin',
        status: 'active',
        share_weight: 1.0,
        issue_enroll_code: true,
        rotate_web_token: true,
      }),
    });
    expect(createM.status).toBe(200);
    const mBody = (await createM.json()) as {
      enroll_code: string | null;
      web_login_url: string | null;
    };
    expect(mBody.enroll_code).toBeTruthy();
    expect(mBody.web_login_url).toBeNull();

    // 4. Removing ADMIN_TOKENS from env STILL immediately revokes the operator session!
    env.ADMIN_TOKENS = 'different_admin_token_1234567890';
    const afterRotate = await req('/v1/groups', { cookie });
    expect(afterRotate.status).toBe(401);
  });

  // -------------------------------------------------------------------------
  // Deep Audit Regressions (Session Guards, Admin Isolation, Notifiers, D1 Budget, State & Shares)
  // -------------------------------------------------------------------------
  it('Audit-1: revoked-session DELETE guard, operator survival, member isolation, /v1/me/* & recalibrate', async () => {
    const { aliceDeviceToken, bobWebToken } = await seedGroupWithMembers('home-ultra', 'pro_1x');
    const seededAdminToken = 'agy_web_audit1_legacy_admin_test_token';
    db.sqlite
      .prepare(
        `UPDATE members SET web_token_hash = ? WHERE group_id = 'home-ultra' AND user_id = 'alice'`,
      )
      .run(await sha256Hex(seededAdminToken));
    const blockedAdminLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ token: seededAdminToken }),
    });
    expect(blockedAdminLogin.status).toBe(401);

    const login = async (token: string) =>
      (
        await req('/v1/auth/session', {
          method: 'POST',
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ token }),
        })
      ).headers
        .get('set-cookie')!
        .split(';')[0];

    const opCookie = await login(ADMIN_TOKEN);
    const bobCookie = await login(bobWebToken);

    // Operator PATCH syncs preset caps, overrides & recalibrates; member cannot archive or manage members (403)
    const gBody = (await (await req('/v1/groups', { cookie: opCookie })).json()) as {
      is_operator: boolean;
    };
    expect(gBody.is_operator).toBe(true);

    expect(
      (
        await req('/v1/admin/groups/home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ plan_tier: 'ultra_20x' }),
        })
      ).status,
    ).toBe(200);
    const getCap = () =>
      (
        db.sqlite
          .prepare(
            `SELECT cap_usd FROM quota_windows WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
          )
          .get() as { cap_usd: number }
      ).cap_usd;
    expect(getCap()).toBe(600);

    // Override cap -> recalibrate restores current plan_tier preset ($600), not hardcoded default
    expect(
      (
        await req('/v1/admin/windows/override?group_id=home-ultra', {
          method: 'POST',
          cookie: opCookie,
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ pool_id: 'gemini', window_type: '5h', cap_usd: 999 }),
        })
      ).status,
    ).toBe(200);
    expect(getCap()).toBe(999);
    expect(
      (
        await req('/v1/admin/windows/gemini/5h/recalibrate?group_id=home-ultra', {
          method: 'POST',
          cookie: opCookie,
          headers: SAME_ORIGIN_HEADERS,
        })
      ).status,
    ).toBe(200);
    expect(getCap()).toBe(600);

    expect(
      (
        await req('/v1/admin/groups/home-ultra', {
          method: 'PATCH',
          cookie: bobCookie,
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ status: 'archived' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req('/v1/admin/members/alice?group_id=home-ultra', {
          method: 'DELETE',
          cookie: opCookie,
          headers: SAME_ORIGIN_HEADERS,
        })
      ).status,
    ).toBe(400);

    // /v1/me/* rejects device tokens (403); nonexistent device DELETE does not bump state_version
    expect(
      (await req('/v1/me/enroll-code', { method: 'POST', bearer: aliceDeviceToken })).status,
    ).toBe(403);
    expect(
      (await req('/v1/me/devices/ghost', { method: 'DELETE', bearer: aliceDeviceToken })).status,
    ).toBe(403);
    const getVer = () =>
      (
        db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .get() as { value_json: string }
      ).value_json;
    const verBefore = getVer();
    expect(
      (
        await req('/v1/me/devices/ghost', {
          method: 'DELETE',
          cookie: bobCookie,
          headers: SAME_ORIGIN_HEADERS,
        })
      ).status,
    ).toBe(404);
    expect(getVer()).toBe(verBefore);

    // Operator demotes Alice first, then removes Alice -> Alice's device revoked; operator session stays 200
    expect(
      (
        await req('/v1/admin/members/alice?group_id=home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ role: 'member' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req('/v1/admin/members/alice?group_id=home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ status: 'removed' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        db.sqlite
          .prepare(`SELECT status FROM devices WHERE group_id = 'home-ultra' AND user_id = 'alice'`)
          .get() as { status: string }
      ).status,
    ).toBe('revoked');
    expect((await req('/v1/groups', { cookie: opCookie })).status).toBe(200);

    expect(
      (
        await req('/v1/admin/groups/home-ultra', {
          method: 'PATCH',
          cookie: opCookie,
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ status: 'archived' }),
        })
      ).status,
    ).toBe(200);
    expect((await req('/v1/groups?include_archived=1', { cookie: opCookie })).status).toBe(200);

    // Revoked session race on DELETE /v1/admin/groups/:id commits 0 deletes
    const origBatch = db.batch.bind(db);
    let intercepted = false;
    db.batch = (async (stmts) => {
      if (!intercepted) {
        intercepted = true;
        db.sqlite.prepare(`DELETE FROM web_sessions`).run();
      }
      return origBatch(stmts);
    }) as typeof db.batch;
    const revDel = await req('/v1/admin/groups/home-ultra', {
      method: 'DELETE',
      cookie: opCookie,
      headers: SAME_ORIGIN_HEADERS,
    });
    db.batch = origBatch;
    expect(revDel.status).toBe(401);
    expect(
      db.sqlite.prepare(`SELECT group_id FROM groups WHERE group_id = 'home-ultra'`).get(),
    ).toBeDefined();
  });

  it('Audit-2: SSRF/token/chat-id validation, redacted secret preservation, security headers, HTML Telegram & JSON errcodes', async () => {
    await seedGroupWithMembers('home-ultra');
    const patchNotifiers = (notifiers: unknown) =>
      req('/v1/admin/groups/home-ultra', {
        method: 'PATCH',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ notifiers }),
      });

    // SSRF, malformed bot_token, and env-mode Telegram without allowed_chat_ids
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
    const savedAllow = env[`${HOME_PREFIX}TELEGRAM_CHAT_IDS`];
    delete env[`${HOME_PREFIX}TELEGRAM_CHAT_IDS`];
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
    env[`${HOME_PREFIX}TELEGRAM_CHAT_IDS`] = savedAllow;

    // Save direct secrets -> response has security headers & overview redacts plaintext secrets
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
      await req('/v1/admin/overview?group_id=home-ultra', { bearer: ADMIN_TOKEN })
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

    // Empty fields preserve stored secrets; clear_signing_secret clears only Feishu secret
    expect(
      (
        await patchNotifiers({
          wecom_webhook: { enabled: true, webhook_url: '' },
          feishu_webhook: { enabled: true, webhook_url: '', clear_signing_secret: true },
        })
      ).status,
    ).toBe(200);

    // Dispatch catches HTTP 200 JSON errcodes (WeCom/Feishu) & uses HTML parse_mode for Telegram
    const tgPayloads: Array<Record<string, unknown>> = [];
    const redirectModes: Array<string | undefined> = [];
    const storedCfg = JSON.parse(
      (
        db.sqlite
          .prepare(
            `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'group_config'`,
          )
          .get() as { value_json: string }
      ).value_json,
    );
    const results = await dispatchNotifications(
      storedCfg,
      env,
      {
        event: 'quota_alert',
        group_id: 'home-ultra',
        group_name: 'A_B <Test>',
        timestamp: toUtcIso(nowMs),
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
    // 'manual' (not 'error'): Workers' fetch rejects 'error' without a compat flag.
    expect(redirectModes).toEqual(['manual', 'manual', 'manual']);
  });

  it('Audit-3: 100-event ingest <50 SQL, 101-event 413, /v1/state 404, tz daily[], equal-mode resume, /reset alert cycle, 18-group global rates', async () => {
    const { aliceDeviceToken } = await seedGroupWithMembers('home-ultra');
    const postIngest = (events: unknown[], isBackfill = false) =>
      req('/v1/ingest', {
        method: 'POST',
        bearer: aliceDeviceToken,
        body: JSON.stringify({
          schema_version: '2.0.0',
          client_sent_at: toUtcIso(nowMs),
          logs_flushed_until: toUtcIso(nowMs),
          agent_version: '2.1.0',
          is_backfill: isBackfill,
          events,
        }),
      });

    // 1. 100-event dual-pool max batch ingest stays strictly < 50 D1 SQL statements; 101 events -> 413
    db.queryCount = 0;
    const ing100 = await postIngest(
      Array.from({ length: 100 }, (_, i) =>
        makeTestUsageEvent(
          5000 + i,
          i % 2 === 0 ? 'gemini-4-neon' : 'claude-sonnet-5-5',
          50,
          toUtcIso(nowMs - 60_000 + i * 100),
        ),
      ),
    );
    expect(ing100.status).toBe(200);
    expect(db.queryCount).toBeLessThan(50);

    const ing101 = await postIngest(
      Array.from({ length: 101 }, (_, i) =>
        makeTestUsageEvent(6000 + i, 'gemini-4-neon', 10, toUtcIso(nowMs - 10_000)),
      ),
    );
    expect(ing101.status).toBe(413);

    // 2. GET /v1/state returns 404 for unknown user_id
    expect(
      (await req('/v1/state?group_id=home-ultra&user_id=ghost', { bearer: ADMIN_TOKEN })).status,
    ).toBe(404);

    // 3. Timezone-aware daily[] (2026-12-07T18:00:00Z = 2026-12-08 02:00 Asia/Shanghai) + Cache-Control: no-store
    nowMs = Date.parse('2026-12-07T18:05:00Z');
    await postIngest(
      [makeTestUsageEvent(9901, 'gemini-4-neon', 10_000, '2026-12-07T18:00:00Z')],
      true,
    );
    const bdRes = await req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(bdRes.headers.get('cache-control')).toBe('no-store');
    const bd = (await bdRes.json()) as {
      daily: Array<{ day: string; pool_id: string }>;
    };
    expect(bd.daily.some((d) => d.day === '2026-12-08' && d.pool_id === 'gemini')).toBe(true);

    // 4. Pause in equal mode (weight=0) then resume restores weight=1.0 (50% share)
    await req('/v1/admin/members/bob?group_id=home-ultra', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'paused' }),
    });
    await req('/v1/admin/groups/home-ultra/shares', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ mode: 'equal' }),
    });
    const resumed = (await (
      await req('/v1/admin/members/bob?group_id=home-ultra', {
        method: 'PATCH',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ status: 'active' }),
      })
    ).json()) as { member: { share_weight: number; effective_share_pct: number } };
    expect(resumed.member).toMatchObject({ share_weight: 1.0, effective_share_pct: 50 });

    // 5. Window /reset resets alert cycle so post-reset spend re-triggers alert
    const cfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    cfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${HOME_PREFIX}WECOM_WEBHOOK_URL`,
    };
    await req('/v1/admin/config?group_id=home-ultra', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ group_config: cfg }),
    });
    db.sqlite
      .prepare(
        `UPDATE quota_windows SET reset_at = ?, observed_at = ?, remaining_pct = 50.0 WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .run(toUtcIso(nowMs + 3 * 3600_000), toUtcIso(nowMs));
    webhooks.length = 0;
    await postIngest([
      makeTestUsageEvent(9910, 'gemini-4-carbon', 1_100_000, toUtcIso(nowMs - 1000)),
    ]);
    expect(webhooks).toHaveLength(1);
    nowMs += 10_000;
    expect(
      (
        await req('/v1/admin/windows/gemini/5h/reset?group_id=home-ultra', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(200);
    nowMs += 5_000;
    await postIngest([
      makeTestUsageEvent(9911, 'gemini-4-carbon', 1_100_000, toUtcIso(nowMs - 1000)),
    ]);
    expect(webhooks).toHaveLength(2);

    // 6. Global PUT /v1/admin/rates chunks cleanly across 18 groups
    for (let g = 0; g < 17; g++) {
      await req('/v1/admin/groups', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ group_id: `scale-grp-${g}`, name: `G${g}`, plan_tier: 'pro_1x' }),
      });
    }
    const globalPut = await req('/v1/admin/rates', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify(DEFAULT_MODEL_RATES),
    });
    expect(globalPut.status).toBe(200);
    expect(((await globalPut.json()) as { updated_groups: number }).updated_groups).toBe(18);
  });

  // -------------------------------------------------------------------------
  // Wave 3B Regressions: Shared contract, S-P0-2, S-P0-3, CAS 404 fix, dedupe_key, backfill/member cleanup, Cron resilience
  // -------------------------------------------------------------------------
  it('Wave3B-1 (S-P0-2 & Shared): collision-free group env prefixes (grp_a-b vs grp_a_b vs grp_a), 50M token cap, custom tier read-compat/write-reject, pool_low_pct persisted', async () => {
    // 1. S-P0-2: Injective & prefix-free env encoding
    expect(sanitizeGroupIdForEnv('grp_a-b')).not.toBe(sanitizeGroupIdForEnv('grp_a_b'));
    const pDash = groupNotifierEnvPrefix('grp_a-b');
    const pUnder = groupNotifierEnvPrefix('grp_a_b');
    const pShort = groupNotifierEnvPrefix('grp_a');
    expect(pDash).not.toBe(pUnder);
    expect(pUnder.startsWith(pShort)).toBe(false);
    expect(pDash.startsWith(pShort)).toBe(false);

    await seedGroupWithMembers('grp_a-b');
    await seedGroupWithMembers('grp_a_b');
    env[`${pDash}WECOM_WEBHOOK_URL`] = 'https://dash-group.wecom.test/hook';
    env[`${pUnder}WECOM_WEBHOOK_URL`] = 'https://under-group.wecom.test/hook';

    // grp_a_b CANNOT bind grp_a-b's env var -> 403!
    const crossCfg = createDefaultGroupConfig('Under', 'ultra_5x', 'grp_a_b');
    crossCfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${pDash}WECOM_WEBHOOK_URL`,
    };
    expect(
      (
        await req('/v1/admin/config?group_id=grp_a_b', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: crossCfg }),
        })
      ).status,
    ).toBe(403);

    // 2. Shared MAX_TOKENS_PER_EVENT = 50_000_000
    expect(MAX_TOKENS_PER_EVENT).toBe(50_000_000);
    const { aliceDeviceToken } = await seedGroupWithMembers('home-ultra');
    const tokRes = await req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: false,
        events: [
          makeTestUsageEvent(9101, 'gemini-4-neon', 50_000_000, toUtcIso(nowMs - 5_000)),
          makeTestUsageEvent(9102, 'gemini-4-neon', 50_000_001, toUtcIso(nowMs - 4_000)),
        ],
      }),
    });
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as {
      accepted_count: number;
      rejected: Array<{ index: number; error_code: string }>;
    };
    expect(tokJson.accepted_count).toBe(1);
    expect(tokJson.rejected).toEqual([
      expect.objectContaining({ index: 1, error_code: 'invalid_schema' }),
    ]);

    // 3. plan_tier: 'custom' rejected on write, normalized cleanly on legacy D1 read; pool_low_pct persisted & validated
    expect(
      (
        await req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_id: 'custom-tier', name: 'Bad', plan_tier: 'custom' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('/v1/admin/groups/home-ultra', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ plan_tier: 'custom' }),
        })
      ).status,
    ).toBe(400);

    // Inject legacy 'custom' tier + pool_low_pct directly into D1 -> read paths normalize tier cleanly & preserve pool_low_pct!
    db.sqlite.prepare(`UPDATE groups SET plan_tier = 'custom' WHERE group_id = 'home-ultra'`).run();
    const legacyCfg = {
      ...createDefaultGroupConfig('Legacy Group', 'ultra_5x', 'home-ultra'),
      plan_tier: 'custom',
      fairness: {
        ...createDefaultGroupConfig('Legacy Group', 'ultra_5x', 'home-ultra').fairness,
        pool_low_pct: 20,
      },
    };
    db.sqlite
      .prepare(
        `UPDATE config_kv SET value_json = ? WHERE group_id = 'home-ultra' AND key = 'group_config'`,
      )
      .run(JSON.stringify(legacyCfg));

    const ovRes = await req('/v1/admin/overview?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(ovRes.status).toBe(200);
    const ovJson = (await ovRes.json()) as {
      group_config: { plan_tier: string; fairness: Record<string, unknown> };
    };
    expect(ovJson.group_config.plan_tier).toBe('ultra_5x');
    expect(ovJson.group_config.fairness.pool_low_pct).toBe(20);

    const groupsRes = await req('/v1/groups', { bearer: ADMIN_TOKEN });
    expect(groupsRes.status).toBe(200);
    const groupsJson = (await groupsRes.json()) as {
      groups: Array<{ group_id: string; plan_tier: string }>;
    };
    expect(groupsJson.groups.find((g) => g.group_id === 'home-ultra')?.plan_tier).toBe('ultra_5x');
  });

  it('Wave3B-2 (S-P0-3 & dedupe_key): env/binding SSRF blocked, Feishu sign errors caught, all-channel failure rolls back alert baseline, stable dedupe_key without :r<rev>', async () => {
    const { aliceDeviceToken } = await seedGroupWithMembers('home-ultra');

    // 1. Env-sourced AND GROUP_NOTIFIER_BINDINGS-sourced private/http/credential URLs MUST be blocked at dispatch!
    const badEnv: Env = {
      ...env,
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
        timestamp: toUtcIso(nowMs),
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

    // 2. Feishu signature exception inside computeFeishuSignature is caught cleanly (never throws out of dispatchNotifications)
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
        env,
        {
          event: 'test',
          group_id: 'home-ultra',
          group_name: 'Home',
          timestamp: toUtcIso(nowMs),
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

    // 3. All enabled channels failing rolls back alert:* state so next ingest retries instead of silently losing the alert
    const alertCfg = createDefaultGroupConfig('Home', 'ultra_5x', 'home-ultra');
    alertCfg.notifiers = {
      generic_webhook: { enabled: true, url_env: `${HOME_PREFIX}GENERIC_WEBHOOK_URL` },
    };
    expect(
      (
        await req('/v1/admin/config?group_id=home-ultra', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: alertCfg }),
        })
      ).status,
    ).toBe(200);

    // Push Alice to 80% ($60 of $75 5h share)
    await req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeTestUsageEvent(9201, 'gemini-4-carbon', 1_000_000, toUtcIso(nowMs - 10_000))],
      }),
    });
    // Clear alert row and run runInstantUserAlerts with a failing fetch (HTTP 502)
    db.sqlite
      .prepare(`DELETE FROM config_kv WHERE group_id = 'home-ultra' AND key LIKE 'alert:%'`)
      .run();
    const failTriggered = await runInstantUserAlerts(
      db,
      env,
      'home-ultra',
      'alice',
      ['gemini'],
      alertCfg,
      nowMs,
      false,
      async () => new Response('Bad Gateway', { status: 502 }),
    );
    expect(failTriggered).toHaveLength(0);
    // Alert row MUST have been rolled back (deleted since no prior row existed)!
    const rolledBackRow = db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:alice:gemini:5h'`,
      )
      .get();
    expect(rolledBackRow).toBeUndefined();

    // Retry with working fetch -> alert delivers & emits stable dedupe_key WITHOUT :r<rev>!
    const deliveredPayloads: NotificationEvent[] = [];
    const retryTriggered = await runInstantUserAlerts(
      db,
      env,
      'home-ultra',
      'alice',
      ['gemini'],
      alertCfg,
      nowMs,
      false,
      async (_input, init) => {
        deliveredPayloads.push(JSON.parse(String(init?.body)) as NotificationEvent);
        return new Response('ok', { status: 200 });
      },
    );
    expect(retryTriggered).toHaveLength(1);
    expect(deliveredPayloads).toHaveLength(1);
    expect(deliveredPayloads[0].dedupe_key).not.toMatch(/:r\d+$/);
    expect(deliveredPayloads[0].dedupe_key).toContain(':WARN_80');
    expect(
      buildAlertDedupeKey('home-ultra', 'alice', 'gemini', '5h', 'win1', 'OVER_REPEAT', 2),
    ).toBe('home-ultra:alice:gemini:5h:win1:OVER_REPEAT:step2');
  });

  it('Wave3B-3 (P1 Reliability): 2x state CAS failure never returns 404, hard-delete cleans alert KV, backfill rollback only clears affected pool, Cron json_valid & step-5 anti-starvation', async () => {
    const { aliceDeviceToken } = await seedGroupWithMembers('home-ultra');

    // 1. Two consecutive CAS conflicts in getOrComputeGroupState return fresh snapshot (NEVER null / false 404!)
    const origPrepare = db.prepare.bind(db);
    let bumpCount = 0;
    db.prepare = ((sql: string) => {
      if (bumpCount < 2 && sql.includes("'state_cache'") && sql.includes('ON CONFLICT')) {
        bumpCount += 1;
        db.sqlite
          .prepare(
            `UPDATE config_kv SET value_json = CAST(CAST(value_json AS INTEGER) + 1 AS TEXT) WHERE group_id = 'home-ultra' AND key = 'state_version'`,
          )
          .run();
      }
      return origPrepare(sql);
    }) as typeof db.prepare;
    const freshState = await getOrComputeGroupState(db, 'home-ultra', nowMs, true);
    db.prepare = origPrepare;
    expect(bumpCount).toBe(2);
    expect(freshState).not.toBeNull();
    expect(freshState?.group_id).toBe('home-ultra');

    // 2. Hard-deleting a member cleans up alert:<uid>:* in config_kv
    await req('/v1/admin/members?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'carol', display_name: 'Carol', share_weight: 0.2 }),
    });
    db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'alert:carol:gemini:5h', '{"window_key":"w","last_level":"WARN_80","last_pct":81,"last_notified_at":null,"rev":1}', ?)`,
      )
      .run(toUtcIso(nowMs));
    const delCarol = await req('/v1/admin/members/carol?group_id=home-ultra', {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    expect(delCarol.status).toBe(200);
    expect(((await delCarol.json()) as { deleted: boolean }).deleted).toBe(true);
    expect(
      db.sqlite
        .prepare(
          `SELECT key FROM config_kv WHERE group_id = 'home-ultra' AND key >= 'alert:carol:' AND key < 'alert:carol;'`,
        )
        .get(),
    ).toBeUndefined();

    // 3. Backfill rollback clears ONLY affected pool's alert baseline (leaves 3p alert intact when rolling back gemini!)
    db.sqlite
      .prepare(
        `INSERT OR REPLACE INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'alert:alice:gemini:5h', '{"window_key":"w","last_level":"WARN_80","last_pct":85,"last_notified_at":null,"rev":1}', ?),
                ('home-ultra', 'alert:alice:3p:5h', '{"window_key":"w","last_level":"WARN_80","last_pct":85,"last_notified_at":null,"rev":1}', ?)`,
      )
      .run(toUtcIso(nowMs), toUtcIso(nowMs));
    const bfId = 'bf_20261208T100000Z_poolonly';
    await req('/v1/ingest', {
      method: 'POST',
      bearer: aliceDeviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: true,
        backfill_id: bfId,
        events: [makeTestUsageEvent(9301, 'gemini-4-neon', 500_000, toUtcIso(nowMs - 20_000))],
      }),
    });
    const rbRes = await req(`/v1/backfill/${bfId}`, {
      method: 'DELETE',
      bearer: aliceDeviceToken,
    });
    expect(rbRes.status).toBe(200);
    expect(
      db.sqlite
        .prepare(
          `SELECT key FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:alice:gemini:5h'`,
        )
        .get(),
    ).toBeUndefined();
    expect(
      db.sqlite
        .prepare(
          `SELECT key FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:alice:3p:5h'`,
        )
        .get(),
    ).toBeDefined();

    // 4. Cron json_valid() guard survives corrupted enroll:* row AND step 4 backlog does NOT starve step 5!
    await seedGroupWithMembers('short-ret', 'pro_1x');
    const shortCfg = createDefaultGroupConfig('Short', 'pro_1x', 'short-ret');
    shortCfg.retention_days = 7;
    await req('/v1/admin/config?group_id=short-ret', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ group_config: shortCfg }),
    });

    // Inject 1 corrupted non-JSON enroll:* row + 1 valid expired enroll:* row
    db.sqlite
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES ('home-ultra', 'enroll:corrupted_row', '{not-valid-json', '2026-12-01T00:00:00Z'),
                ('home-ultra', 'enroll:valid_expired', '{"user_id":"alice","expires_at":"2026-12-01T00:00:00Z"}', '2026-12-01T00:00:00Z')`,
      )
      .run();

    // Insert 20,000 ancient events (> 36 batches of 500 = would starve step 5 without quota split!)
    // + 10 10-day-old events in short-ret (retention_days=7 < maxRetentionDays=30)
    const insertEv = db.sqlite.prepare(
      `INSERT INTO usage_events (group_id, event_id, user_id, device_id, client_app, model, pool_id, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ingested_at)
       VALUES (?, ?, 'alice', ?, 't3-code', 'gemini-4-neon', 'gemini', 10, 0, 0, 10, 0.01, 1.0, 0.01, 0, ?, ?)`,
    );
    db.sqlite.exec('BEGIN');
    for (let i = 0; i < 20_000; i++) {
      insertEv.run(
        'home-ultra',
        makeEventId(50_000 + i),
        'home-ultra-alice-mac',
        '2026-10-01T00:00:00Z',
        '2026-10-01T00:00:00Z',
      );
    }
    for (let i = 0; i < 10; i++) {
      insertEv.run(
        'short-ret',
        makeEventId(90_000 + i),
        'short-ret-alice-mac',
        '2026-11-27T00:00:00Z',
        '2026-11-27T00:00:00Z',
      );
    }
    db.sqlite.exec('COMMIT');

    db.queryCount = 0;
    const cronStats = await runScheduledCleanup(db, nowMs);
    expect(cronStats.d1_calls).toBeLessThanOrEqual(40);
    expect(db.queryCount).toBeLessThanOrEqual(40);
    expect(cronStats.pruned_enroll_codes).toBe(1); // valid expired deleted; corrupted row didn't crash Cron!
    // short-ret's 10-day-old events MUST have been pruned despite 20,000 global backlog!
    const shortRem = db.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM usage_events WHERE group_id = 'short-ret'`)
      .get() as { cnt: number };
    expect(shortRem.cnt).toBe(0);
  });
});
