import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { sha256Hex } from '../src/auth.js';
import {
  createDefaultGroupConfig,
  createTimezoneDateFormatter,
  groupNotifierEnvPrefix,
  toUtcIso,
} from '../src/defaults.js';
import {
  hasEnabledNotifierChannel,
  runInstantUserAlerts,
  runPoolLowAlerts,
} from '../src/notify.js';
import { getOrComputeBreakdown } from '../src/state.js';
import type { Env } from '../src/types.js';
import { createTestD1, type SqliteD1Mock } from './d1Mock.js';

const ADMIN_TOKEN = 'admin_wave1a_secret_token_2026';

function makeEventId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

describe('Wave 1-A Server Fixes & Single-Admin Identity', () => {
  let db: SqliteD1Mock;
  let nowMs: number;
  let webhooks: Array<{ url: string; body: unknown }>;
  let env: Env;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = createTestD1();
    nowMs = Date.parse('2026-12-08T10:00:00Z');
    webhooks = [];
    env = {
      DB: db,
      ADMIN_TOKENS: ADMIN_TOKEN,
    };
    app = createApp({
      now: () => new Date(nowMs),
      fetchImpl: async (input, init) => {
        webhooks.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  async function req(
    path: string,
    init: RequestInit & { bearer?: string; cookie?: string; sameOrigin?: boolean } = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.bearer) headers.set('Authorization', `Bearer ${init.bearer}`);
    if (init.cookie) headers.set('Cookie', init.cookie);
    if (init.sameOrigin) {
      headers.set('Origin', 'https://hub.example.test');
      headers.set('Sec-Fetch-Site', 'same-origin');
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return app.fetch(new Request(`https://hub.example.test${path}`, { ...init, headers }), env);
  }

  async function createGroupAndDevice(groupId = 'home-ultra') {
    expect(
      (
        await req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_id: groupId, name: 'Home', plan_tier: 'pro_1x' }),
        })
      ).status,
    ).toBe(201);

    const mRes = await req(`/v1/admin/members?group_id=${groupId}`, {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice',
        role: 'member',
        status: 'active',
        share_weight: 1.0,
        issue_enroll_code: true,
      }),
    });
    expect(mRes.status).toBe(200);
    const { enroll_code } = (await mRes.json()) as { enroll_code: string };

    const dRes = await req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code,
        device_id: `${groupId}-dev`,
        os: 'macos',
        agent_version: '2.1.0',
      }),
    });
    expect(dRes.status).toBe(200);
    return ((await dRes.json()) as { device_token: string }).device_token;
  }

  function hasKv(groupId: string, key: string): boolean {
    return Boolean(
      db.sqlite.prepare(`SELECT 1 FROM config_kv WHERE group_id = ? AND key = ?`).get(groupId, key),
    );
  }

  // ---------------------------------------------------------------------------
  // 1. 5h anchor must NOT evict breakdown_cache
  // ---------------------------------------------------------------------------
  it('Item 1: 5h anchor invalidates state_cache but preserves breakdown_cache; 7d anchor invalidates both', async () => {
    const deviceToken = await createGroupAndDevice('home-ultra');

    // Warm both state_cache and breakdown_cache
    expect((await req('/v1/state?group_id=home-ultra', { bearer: ADMIN_TOKEN })).status).toBe(200);
    const bdWarm = await req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(bdWarm.status).toBe(200);
    const bdWarmJson = (await bdWarm.json()) as { computed_at: string };

    expect(hasKv('home-ultra', 'state_cache')).toBe(true);
    expect(hasKv('home-ultra', 'breakdown_cache')).toBe(true);

    // 5h anchor update -> invalidates state_cache, MUST preserve breakdown_cache
    nowMs += 10_000;
    const a5h = await req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 70,
            reset_at: toUtcIso(nowMs + 3 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(a5h.status).toBe(200);
    expect(hasKv('home-ultra', 'state_cache')).toBe(false);
    expect(hasKv('home-ultra', 'breakdown_cache')).toBe(true);

    // Subsequent GET /v1/breakdown still returns the cached entry
    const bdAfter5h = (await (
      await req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN })
    ).json()) as { computed_at: string };
    expect(bdAfter5h.computed_at).toBe(bdWarmJson.computed_at);

    // Also: 5h updated + out-of-order 7d ignored -> breakdown_cache MUST still remain
    await req('/v1/state?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    nowMs += 10_000;
    await req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 80,
            reset_at: toUtcIso(nowMs + 5 * 86400_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(hasKv('home-ultra', 'breakdown_cache')).toBe(false);

    // Re-warm breakdown_cache, then send updated 5h + stale/older 7d (ignored)
    await req('/v1/breakdown?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(hasKv('home-ultra', 'breakdown_cache')).toBe(true);
    nowMs += 10_000;
    const mixed = await req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 65,
            reset_at: toUtcIso(nowMs + 3 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 85,
            reset_at: toUtcIso(nowMs + 5 * 86400_000),
            observed_at: toUtcIso(nowMs - 60_000), // older -> ignoredOutOfOrder
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(mixed.status).toBe(200);
    const mixedJson = (await mixed.json()) as {
      updated_windows: number;
      ignored_out_of_order: number;
    };
    expect(mixedJson.updated_windows).toBe(1);
    expect(mixedJson.ignored_out_of_order).toBe(1);
    expect(hasKv('home-ultra', 'state_cache')).toBe(false);
    expect(hasKv('home-ultra', 'breakdown_cache')).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 2. Reuse Intl.DateTimeFormat & remove redundant CAS clause
  // ---------------------------------------------------------------------------
  it('Item 2: createTimezoneDateFormatter constructs ONE Intl.DateTimeFormat per getOrComputeBreakdown call', async () => {
    const fmt = createTimezoneDateFormatter('Asia/Shanghai');
    expect(fmt('2026-12-08T16:30:00Z')).toBe('2026-12-09');
    expect(createTimezoneDateFormatter('Invalid/Zone')('2026-12-08T16:30:00Z')).toBe('2026-12-08');

    const deviceToken = await createGroupAndDevice('home-ultra');
    // Insert multiple events across distinct 15m buckets
    const events = Array.from({ length: 6 }, (_, i) => ({
      schema_version: '2.1.0',
      event_id: makeEventId(10 + i),
      os: 'macos',
      client_app: 't3-code',
      model: i % 2 === 0 ? 'gemini-4-neon' : 'claude-sonnet-5-5',
      input_tokens: 1000,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 500,
      event_ts: toUtcIso(nowMs - (i + 1) * 20 * 60_000),
    }));
    expect(
      (
        await req('/v1/ingest', {
          method: 'POST',
          bearer: deviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            client_sent_at: toUtcIso(nowMs),
            logs_flushed_until: toUtcIso(nowMs),
            agent_version: '2.1.0',
            is_backfill: false,
            events,
          }),
        })
      ).status,
    ).toBe(200);

    const RealDateTimeFormat = Intl.DateTimeFormat;
    let dtfConstructCount = 0;
    const SpyDateTimeFormat = vi.fn(function (
      this: unknown,
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions,
    ) {
      dtfConstructCount += 1;
      return new RealDateTimeFormat(locales, options);
    }) as unknown as typeof Intl.DateTimeFormat;
    vi.stubGlobal('Intl', { ...Intl, DateTimeFormat: SpyDateTimeFormat });

    const bd = await getOrComputeBreakdown(db, 'home-ultra', nowMs, true);
    expect(bd).not.toBeNull();
    expect(bd!.daily.length).toBeGreaterThanOrEqual(1);
    expect(dtfConstructCount).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // 3. Notification jitter dedupe & disabled-channel short-circuit
  // ---------------------------------------------------------------------------
  it('Item 3a: 30s reset_at jitter does NOT double-fire pool_low or personal alerts; true rollover still fires', async () => {
    const deviceToken = await createGroupAndDevice('home-ultra');
    const prefix = groupNotifierEnvPrefix('home-ultra');
    env[`${prefix}GENERIC_WEBHOOK_URL`] = 'https://home-ultra.generic.test/hook';

    const cfg = createDefaultGroupConfig('Home', 'pro_1x', 'home-ultra');
    cfg.fairness.pool_low_thresholds_pct = [50];
    cfg.fairness.pool_low_pct = 50;
    cfg.notifiers = {
      generic_webhook: { enabled: true, url_env: `${prefix}GENERIC_WEBHOOK_URL` },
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

    const reset1 = toUtcIso(nowMs + 3 * 3600_000);
    const reset1Jitter30s = toUtcIso(nowMs + 3 * 3600_000 + 30_000);
    const reset2 = toUtcIso(nowMs + 8 * 3600_000);

    // 1. Pool-low fires once on first 45% anchor
    expect(
      (
        await req('/v1/anchor', {
          method: 'POST',
          bearer: deviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            logs_flushed_until: toUtcIso(nowMs),
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 45,
                reset_at: reset1,
                observed_at: toUtcIso(nowMs),
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    expect(webhooks).toHaveLength(1);

    // 2. 30s reset_at jitter in same cycle MUST NOT double-fire pool_low
    nowMs += 60_000;
    expect(
      (
        await req('/v1/anchor', {
          method: 'POST',
          bearer: deviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            logs_flushed_until: toUtcIso(nowMs),
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 44,
                reset_at: reset1Jitter30s,
                observed_at: toUtcIso(nowMs),
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    expect(webhooks).toHaveLength(1);

    // 3. Personal alert: push Alice to 80% of $30 gemini 5h ($24 = 1.6M output tokens @ $15/M)
    expect(
      (
        await req('/v1/ingest', {
          method: 'POST',
          bearer: deviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            client_sent_at: toUtcIso(nowMs),
            logs_flushed_until: toUtcIso(nowMs),
            agent_version: '2.1.0',
            is_backfill: false,
            events: [
              {
                schema_version: '2.1.0',
                event_id: makeEventId(50),
                os: 'macos',
                client_app: 't3-code',
                model: 'gemini-4-neon',
                input_tokens: 0,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                output_tokens: 1_600_000,
                event_ts: toUtcIso(nowMs - 5_000),
              },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    expect(webhooks).toHaveLength(2); // WARN_80 fired once

    // 30s reset_at jitter + small additional spend (82%) MUST NOT re-fire WARN_80!
    nowMs += 60_000;
    expect(
      (
        await req('/v1/anchor', {
          method: 'POST',
          bearer: deviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            logs_flushed_until: toUtcIso(nowMs),
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 43,
                reset_at: toUtcIso(Date.parse(reset1Jitter30s) + 15_000),
                observed_at: toUtcIso(nowMs),
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req('/v1/ingest', {
          method: 'POST',
          bearer: deviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            client_sent_at: toUtcIso(nowMs),
            logs_flushed_until: toUtcIso(nowMs),
            agent_version: '2.1.0',
            is_backfill: false,
            events: [
              {
                schema_version: '2.1.0',
                event_id: makeEventId(51),
                os: 'macos',
                client_app: 't3-code',
                model: 'gemini-4-neon',
                input_tokens: 0,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                output_tokens: 40_000,
                event_ts: toUtcIso(nowMs - 5_000),
              },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    expect(webhooks).toHaveLength(2);

    // True rollover (> 60s shift) fires pool_low again
    nowMs += 5 * 3600_000;
    expect(
      (
        await req('/v1/anchor', {
          method: 'POST',
          bearer: deviceToken,
          body: JSON.stringify({
            schema_version: '2.1.0',
            logs_flushed_until: toUtcIso(nowMs),
            anchors: [
              {
                pool_id: 'gemini',
                window_type: '5h',
                remaining_pct: 45,
                reset_at: reset2,
                observed_at: toUtcIso(nowMs),
                source: 't3_cache',
                account_verified: true,
              },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    expect(webhooks).toHaveLength(3);
  });

  it('Item 3b: hasEnabledNotifierChannel short-circuits runPoolLowAlerts and runInstantUserAlerts with 0 D1 queries and 0 KV writes', async () => {
    const deviceToken = await createGroupAndDevice('home-ultra');
    const cfg = createDefaultGroupConfig('Home', 'pro_1x', 'home-ultra');
    cfg.fairness.pool_low_thresholds_pct = [50, 20];

    expect(hasEnabledNotifierChannel(cfg, env)).toBe(false);

    // Enabled channel missing env secret -> still false
    const missingSecretCfg = structuredClone(cfg);
    missingSecretCfg.notifiers = {
      generic_webhook: {
        enabled: true,
        url_env: `${groupNotifierEnvPrefix('home-ultra')}GENERIC_WEBHOOK_URL`,
      },
    };
    expect(hasEnabledNotifierChannel(missingSecretCfg, env)).toBe(false);

    // Enabled channel with env secret -> true
    const envWithHook = {
      ...env,
      [`${groupNotifierEnvPrefix('home-ultra')}GENERIC_WEBHOOK_URL`]: 'https://hook.example.test/x',
    };
    expect(hasEnabledNotifierChannel(missingSecretCfg, envWithHook)).toBe(true);

    // Ingest >= 80% & anchor <= 20% WITHOUT any enabled notifier channel
    await req('/v1/anchor', {
      method: 'POST',
      bearer: deviceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 15,
            reset_at: toUtcIso(nowMs + 3 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });

    // No alert:* KV rows should have been marked as fired
    const alertRows = db.sqlite
      .prepare(`SELECT key FROM config_kv WHERE group_id = 'home-ultra' AND key LIKE 'alert:%'`)
      .all();
    expect(alertRows).toHaveLength(0);

    // Direct calls with spy on db.prepare MUST issue 0 D1 queries!
    const prepareSpy = vi.spyOn(db, 'prepare');
    const poolRes = await runPoolLowAlerts(db, env, 'home-ultra', ['gemini'], cfg, nowMs);
    const userRes = await runInstantUserAlerts(
      db,
      env,
      'home-ultra',
      'alice',
      ['gemini'],
      cfg,
      nowMs,
      false,
    );
    expect(poolRes).toEqual([]);
    expect(userRes).toEqual([]);
    expect(prepareSpy).not.toHaveBeenCalled();

    // Once channel IS enabled later, pool_low fires immediately because threshold was NOT prematurely marked!
    prepareSpy.mockRestore();
    const laterRes = await runPoolLowAlerts(
      db,
      envWithHook,
      'home-ultra',
      ['gemini'],
      missingSecretCfg,
      nowMs,
      async (input, init) => {
        webhooks.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return new Response('ok', { status: 200 });
      },
    );
    expect(laterRes).toHaveLength(1);
    expect(webhooks).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // 4. Member self-removal, initial member web_token_hash, single-admin identity, /v1/dashboard
  // ---------------------------------------------------------------------------
  it('Item 4: initial_member has NULL web_token_hash; single-admin auto-demotes others & clears/blocks magic links; self-removal blocked; /v1/dashboard projects admin member', async () => {
    // 4.2: Group creation with initial_member leaves web_token_hash = NULL
    const gA = await req('/v1/admin/groups', {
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
        },
      }),
    });
    expect(gA.status).toBe(201);
    const aliceRow = db.sqlite
      .prepare(
        `SELECT role, web_token_hash FROM members WHERE group_id = 'group-a' AND user_id = 'alice'`,
      )
      .get() as { role: string; web_token_hash: string | null };
    expect(aliceRow.role).toBe('member');
    expect(aliceRow.web_token_hash).toBeNull();

    // Generate magic link for member Alice & log her in
    const aliceLinkRes = await req('/v1/admin/members/alice/web-link?group_id=group-a', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(aliceLinkRes.status).toBe(200);
    const { web_login_url: aliceUrl } = (await aliceLinkRes.json()) as { web_login_url: string };
    const aliceToken = aliceUrl.split('#token=')[1]!;
    const aliceLogin = await req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: aliceToken }),
    });
    expect(aliceLogin.status).toBe(200);
    const aliceCookie = aliceLogin.headers.get('set-cookie')!.split(';')[0];

    // 4.3: Creating JoJo with role: 'admin' & rotate_web_token: true MUST keep web_token_hash = NULL and web_login_url = null
    const jojoCreate = await req('/v1/admin/members?group_id=group-a', {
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

    // 4.4: POST /web-link on admin member MUST return 400 bad_request
    const jojoLinkRes = await req('/v1/admin/members/jojo/web-link?group_id=group-a', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(jojoLinkRes.status).toBe(400);

    // 4.5: GET /v1/dashboard as operator in Group A prefers active admin 'jojo' even though 'alice' joined first!
    const dashA = (await (
      await req('/v1/dashboard?group_id=group-a', { bearer: ADMIN_TOKEN })
    ).json()) as { state: { user_id: string } };
    expect(dashA.state.user_id).toBe('jojo');

    // Also create Group B with bob (member) first and aoao (admin) second
    await req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'group-b',
        name: 'Group B',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'bob', display_name: 'Bob' },
      }),
    });
    await req('/v1/admin/members?group_id=group-b', {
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

    // Operator cookie bound to group-a querying group-b -> projects aoao!
    const opLoginA = await req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: ADMIN_TOKEN, group_id: 'group-a' }),
    });
    expect(opLoginA.status).toBe(200);
    const opCookieA = opLoginA.headers.get('set-cookie')!.split(';')[0];

    const dashB = (await (
      await req('/v1/dashboard?group_id=group-b', { cookie: opCookieA })
    ).json()) as { state: { user_id: string } };
    expect(dashB.state.user_id).toBe('aoao');

    // 4.3 continued: Promote Alice (member with active cookie & web_token_hash) to admin via PATCH ->
    // demotes JoJo to member, clears Alice's web_token_hash, and invalidates Alice's member_link cookie!
    const promoteAlice = await req('/v1/admin/members/alice?group_id=group-a', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(promoteAlice.status).toBe(200);
    const jojoAfter = db.sqlite
      .prepare(`SELECT role FROM members WHERE group_id = 'group-a' AND user_id = 'jojo'`)
      .get() as { role: string };
    const aliceAfter = db.sqlite
      .prepare(
        `SELECT role, web_token_hash FROM members WHERE group_id = 'group-a' AND user_id = 'alice'`,
      )
      .get() as { role: string; web_token_hash: string | null };
    expect(jojoAfter.role).toBe('member');
    expect(aliceAfter.role).toBe('admin');
    expect(aliceAfter.web_token_hash).toBeNull();
    expect((await req('/v1/state', { cookie: aliceCookie })).status).toBe(401);

    // 4.1: Reject role='admin' member magic links at login (401) AND session validation (401)
    const seededToken = 'agy_web_seeded_legacy_admin_test_token_12345';
    const seededHash = await sha256Hex(seededToken);
    db.sqlite
      .prepare(
        `UPDATE members SET web_token_hash = ? WHERE group_id = 'group-a' AND user_id = 'alice'`,
      )
      .run(seededHash);
    const legacyLogin = await req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: seededToken }),
    });
    expect(legacyLogin.status).toBe(401);

    // Pre-existing member_link session for role='admin' is also rejected at session validation
    const preExistingSessionTok = 'pre_existing_admin_member_link_sess_tok_12345';
    db.sqlite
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
      (await req('/v1/state', { cookie: `agy_session=${preExistingSessionTok}` })).status,
    ).toBe(401);
  });

  // ---------------------------------------------------------------------------
  // Wave 1 Review P1 Fixes (P1-1 through P1-5)
  // ---------------------------------------------------------------------------
  it('P1-2: operator cannot remove or delete current role=admin member without demoting first (POST, PATCH, DELETE -> 400)', async () => {
    expect(
      (
        await req('/v1/admin/groups', {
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
        await req('/v1/admin/members?group_id=grp-admin-guard', {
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

    // DELETE, PATCH status='removed', and POST status='removed' on current admin MUST return 400
    const delAdmin = await req('/v1/admin/members/alice?group_id=grp-admin-guard', {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    expect(delAdmin.status).toBe(400);

    const patchRemoveAdmin = await req('/v1/admin/members/alice?group_id=grp-admin-guard', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'removed' }),
    });
    expect(patchRemoveAdmin.status).toBe(400);

    const postRemoveExplicitAdmin = await req('/v1/admin/members?group_id=grp-admin-guard', {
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
    expect(postRemoveExplicitAdmin.status).toBe(400);

    const postRemoveOmittedRole = await req('/v1/admin/members?group_id=grp-admin-guard', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice',
        status: 'removed',
        share_weight: 0,
      }),
    });
    expect(postRemoveOmittedRole.status).toBe(400);

    // After demoting Alice to member, operator CAN remove/delete Alice (200)
    expect(
      (
        await req('/v1/admin/members/alice?group_id=grp-admin-guard', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ role: 'member' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req('/v1/admin/members/alice?group_id=grp-admin-guard', {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(200);
  });

  it('P1-3: POST /v1/admin/members upsert without rotate_web_token preserves current DB web_token_hash and cannot resurrect a concurrently revoked token', async () => {
    await createGroupAndDevice('grp-upsert');
    const linkRes = await req('/v1/admin/members/alice/web-link?group_id=grp-upsert', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(linkRes.status).toBe(200);
    const aliceRowBefore = db.sqlite
      .prepare(
        `SELECT web_token_hash FROM members WHERE group_id = 'grp-upsert' AND user_id = 'alice'`,
      )
      .get() as { web_token_hash: string | null };
    expect(aliceRowBefore.web_token_hash).toBeTruthy();

    // Update non-admin without rotate_web_token -> preserves existing hash
    const keepRes = await req('/v1/admin/members?group_id=grp-upsert', {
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
    const aliceAfterKeep = db.sqlite
      .prepare(
        `SELECT web_token_hash FROM members WHERE group_id = 'grp-upsert' AND user_id = 'alice'`,
      )
      .get() as { web_token_hash: string | null };
    expect(aliceAfterKeep.web_token_hash).toBe(aliceRowBefore.web_token_hash);

    // Simulate concurrent revocation between fetchMemberRow and db.batch commit -> MUST NOT resurrect revoked token!
    const origBatch = db.batch.bind(db);
    let revokeOnNextBatch = true;
    db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
      if (revokeOnNextBatch) {
        revokeOnNextBatch = false;
        db.sqlite
          .prepare(
            `UPDATE members SET web_token_hash = NULL WHERE group_id = 'grp-upsert' AND user_id = 'alice'`,
          )
          .run();
      }
      return origBatch<T>(stmts);
    }) as typeof db.batch;

    const raceRes = await req('/v1/admin/members?group_id=grp-upsert', {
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
    db.batch = origBatch;
    expect(raceRes.status).toBe(200);
    const aliceAfterRace = db.sqlite
      .prepare(
        `SELECT web_token_hash FROM members WHERE group_id = 'grp-upsert' AND user_id = 'alice'`,
      )
      .get() as { web_token_hash: string | null };
    expect(aliceAfterRace.web_token_hash).toBeNull();
  });

  it('P1-4: /v1/dashboard and /v1/state unify default target member to active admin_user_id across admin reassignment & cross-group user_id overlap', async () => {
    await req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'grp-1',
        name: 'Group 1',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'alice', display_name: 'Alice' },
      }),
    });
    await req('/v1/admin/members/alice?group_id=grp-1', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ role: 'admin' }),
    }).then((r) => {
      expect(r.status).toBe(200);
    });
    await req('/v1/admin/members?group_id=grp-1', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'jojo', display_name: 'JoJo', role: 'member' }),
    });

    // Operator logs in scoped to grp-1 -> auth.userId is bound to 'alice' at login time
    const opLogin = await req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: ADMIN_TOKEN, group_id: 'grp-1' }),
    });
    expect(opLogin.status).toBe(200);
    const opCookie = opLogin.headers.get('set-cookie')!.split(';')[0];

    // Group 2 ALSO has ordinary member 'alice' (joined first) and admin 'aoao' (joined second)
    await req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'grp-2',
        name: 'Group 2',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'alice', display_name: 'Alice In Grp2' },
      }),
    });
    await req('/v1/admin/members?group_id=grp-2', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ user_id: 'aoao', display_name: 'AoAo', role: 'admin' }),
    });

    // Cross-group query on grp-2 MUST project 'aoao' (not matching ordinary member 'alice') on BOTH /v1/dashboard and /v1/state
    const dash2 = (await (
      await req('/v1/dashboard?group_id=grp-2', { cookie: opCookie })
    ).json()) as { state: { user_id: string } };
    const state2 = (await (await req('/v1/state?group_id=grp-2', { cookie: opCookie })).json()) as {
      user_id: string;
    };
    expect(dash2.state.user_id).toBe('aoao');
    expect(state2.user_id).toBe('aoao');

    // Reassign admin in grp-1 from 'alice' to 'jojo' -> BOTH /v1/dashboard and /v1/state MUST switch to 'jojo'
    expect(
      (
        await req('/v1/admin/members/jojo?group_id=grp-1', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ role: 'admin' }),
        })
      ).status,
    ).toBe(200);

    const dash1 = (await (
      await req('/v1/dashboard?group_id=grp-1', { cookie: opCookie })
    ).json()) as { state: { user_id: string } };
    const state1 = (await (await req('/v1/state?group_id=grp-1', { cookie: opCookie })).json()) as {
      user_id: string;
    };
    expect(dash1.state.user_id).toBe('jojo');
    expect(state1.user_id).toBe('jojo');

    // Explicit ?user_id=alice is still honored on /v1/state
    const explicit1 = (await (
      await req('/v1/state?group_id=grp-1&user_id=alice', { cookie: opCookie })
    ).json()) as { user_id: string };
    const explicit2 = (await (
      await req('/v1/state?group_id=grp-2&user_id=alice', { cookie: opCookie })
    ).json()) as { user_id: string };
    expect(explicit1.user_id).toBe('alice');
    expect(explicit2.user_id).toBe('alice');
  });

  it('P1-5: backward (+30s -> 0s) and cumulative (+40s -> +80s) reset_at drift do NOT duplicate pool_low or personal alerts; true 5h rollover fires again', async () => {
    const deviceToken = await createGroupAndDevice('home-drift');
    const prefix = groupNotifierEnvPrefix('home-drift');
    env[`${prefix}GENERIC_WEBHOOK_URL`] = 'https://home-drift.generic.test/hook';

    const cfg = createDefaultGroupConfig('Drift', 'pro_1x', 'home-drift');
    cfg.fairness.pool_low_thresholds_pct = [50];
    cfg.fairness.pool_low_pct = 50;
    cfg.notifiers = {
      generic_webhook: { enabled: true, url_env: `${prefix}GENERIC_WEBHOOK_URL` },
    };
    expect(
      (
        await req('/v1/admin/config?group_id=home-drift', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: cfg }),
        })
      ).status,
    ).toBe(200);

    const t0 = nowMs + 3 * 3600_000;
    const postAnchor = async (remainingPct: number, resetAtMs: number) => {
      const r = await req('/v1/anchor', {
        method: 'POST',
        bearer: deviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: toUtcIso(nowMs),
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: remainingPct,
              reset_at: toUtcIso(resetAtMs),
              observed_at: toUtcIso(nowMs),
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      expect(r.status).toBe(200);
    };
    const postIngest = async (eventNum: number, outTok: number) => {
      const r = await req('/v1/ingest', {
        method: 'POST',
        bearer: deviceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          client_sent_at: toUtcIso(nowMs),
          logs_flushed_until: toUtcIso(nowMs),
          agent_version: '2.1.0',
          is_backfill: false,
          events: [
            {
              schema_version: '2.1.0',
              event_id: makeEventId(eventNum),
              os: 'macos',
              client_app: 't3-code',
              model: 'gemini-4-neon',
              input_tokens: 0,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
              output_tokens: outTok,
              event_ts: toUtcIso(nowMs - 2_000),
            },
          ],
        }),
      });
      expect(r.status).toBe(200);
    };

    // 1. Initial anchor at T + 30s -> pool_low fires (1); ingest 80% -> WARN_80 fires (2)
    await postAnchor(45, t0 + 30_000);
    expect(webhooks).toHaveLength(1);
    await postIngest(100, 1_600_000); // $24 / $30 = 80%
    expect(webhooks).toHaveLength(2);

    // 2. Backward jitter (+30s -> 0s -> -35s) MUST NOT re-fire pool_low or WARN_80
    nowMs += 30_000;
    await postAnchor(44, t0);
    await postIngest(101, 20_000);
    expect(webhooks).toHaveLength(2);

    nowMs += 30_000;
    await postAnchor(43, t0 - 35_000);
    await postIngest(102, 20_000);
    expect(webhooks).toHaveLength(2);

    // 3. Cumulative forward drift (0s -> +40s -> +80s), including skipped ingest at +40s, MUST NOT re-fire!
    nowMs += 30_000;
    await postAnchor(42, t0);
    nowMs += 30_000;
    await postAnchor(41, t0 + 40_000);
    nowMs += 30_000;
    await postAnchor(40, t0 + 80_000);
    await postIngest(103, 20_000);
    expect(webhooks).toHaveLength(2);

    // 4. True rollover (T -> T + 5h) MUST fire both pool_low and personal alerts again
    nowMs += 5 * 3600_000;
    await postAnchor(45, t0 + 5 * 3600_000);
    expect(webhooks).toHaveLength(3);
    await postIngest(104, 1_600_000);
    expect(webhooks).toHaveLength(4);
  });

  it('P1-2 race: concurrent promotion before DELETE batch blocks deletion and preserves member & devices', async () => {
    await createGroupAndDevice('home-race');
    const createBob = await req('/v1/admin/members?group_id=home-race', {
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

    // Enroll a real device for bob so we verify cleanup mutations are guarded when promoted concurrently
    const enrollRes = await req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code,
        device_id: 'bob-mac-race',
        os: 'macos',
        agent_version: '2.1.0',
      }),
    });
    expect(enrollRes.status).toBe(200);
    const device_id = 'bob-mac-race';

    // Intercept D1 batch() right before DELETE executes its write batch and promote bob -> admin
    const origBatch = db.batch.bind(db);
    let injected = false;
    db.batch = (async (stmts: D1PreparedStatement[]) => {
      if (!injected) {
        injected = true;
        await db
          .prepare(
            `UPDATE members SET role = 'admin' WHERE group_id = 'home-race' AND user_id = 'bob'`,
          )
          .run();
      }
      return origBatch(stmts);
    }) as typeof db.batch;

    try {
      const delRes = await req('/v1/admin/members/bob?group_id=home-race', {
        method: 'DELETE',
        bearer: ADMIN_TOKEN,
      });
      expect(delRes.status).toBe(400);
    } finally {
      db.batch = origBatch;
    }

    const bobRow = await db
      .prepare(`SELECT role, status FROM members WHERE group_id = 'home-race' AND user_id = 'bob'`)
      .first<{ role: string; status: string }>();
    expect(bobRow).toEqual({ role: 'admin', status: 'active' });

    const devRow = await db
      .prepare(`SELECT status FROM devices WHERE device_id = ?`)
      .bind(device_id)
      .first<{ status: string }>();
    expect(devRow).toEqual({ status: 'active' });
  });
});
