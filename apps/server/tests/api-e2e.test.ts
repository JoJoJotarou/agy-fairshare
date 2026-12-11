import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, runScheduledCleanup } from '../src/app.js';
import { createDefaultGroupConfig, groupNotifierEnvPrefix, toUtcIso } from '../src/defaults.js';
import type { Env } from '../src/types.js';
import { createTestD1, type SqliteD1Mock } from './d1Mock.js';
import { insertTestSegment } from './test-helpers.js';

const ADMIN_TOKEN = 'admin_super_secret_token_2026';

function makeEventId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

describe('Hub API end-to-end against real SQLite D1 schema', () => {
  let db: SqliteD1Mock;
  let nowMs: number;
  let webhooks: Array<{ url: string; body: unknown }>;
  let env: Env;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = createTestD1();
    nowMs = Date.parse('2026-12-07T14:30:00Z');
    webhooks = [];
    const homePrefix = groupNotifierEnvPrefix('home-ultra');
    env = {
      DB: db,
      ADMIN_TOKENS: ADMIN_TOKEN,
      [`${homePrefix}WECOM_WEBHOOK_URL`]: 'https://wecom.example.test/hook',
      [`${homePrefix}GENERIC_WEBHOOK_URL`]: 'https://generic.example.test/hook',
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

  async function seedTwoGroups() {
    // Group 1: home-ultra (ultra_5x -> Gemini 5h=$150, 7d=$600)
    const g1 = await req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'home-ultra',
        name: '主家庭组',
        plan_tier: 'ultra_5x',
        initial_member: { user_id: 'alice', display_name: 'Alice', role: 'admin' },
      }),
    });
    expect(g1.status).toBe(201);

    // Group 2: friends-pro (pro_1x -> Gemini 5h=$30, 7d=$120)
    const g2 = await req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'friends-pro',
        name: '朋友拼车组',
        plan_tier: 'pro_1x',
        initial_member: {
          user_id: 'friends-admin',
          display_name: 'Friends Admin',
          role: 'admin',
          status: 'paused',
        },
      }),
    });
    expect(g2.status).toBe(201);

    // Add Alice (admin) & Bob (member) to home-ultra
    const aliceRes = await req('/v1/admin/members?group_id=home-ultra', {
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
    });
    expect(aliceRes.status).toBe(200);
    const aliceData = (await aliceRes.json()) as {
      enroll_code: string;
      web_login_url: string;
    };

    expect(aliceData.web_login_url).toBeNull();

    const bobRes = await req('/v1/admin/members?group_id=home-ultra', {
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
    });
    expect(bobRes.status).toBe(200);
    const bobData = (await bobRes.json()) as {
      enroll_code: string;
      web_login_url: string;
    };

    // Add Dave to friends-pro
    const daveRes = await req('/v1/admin/members?group_id=friends-pro', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'dave',
        display_name: 'Dave',
        role: 'member',
        status: 'active',
        share_weight: 1.0,
        issue_enroll_code: true,
        rotate_web_token: true,
      }),
    });
    expect(daveRes.status).toBe(200);
    const daveData = (await daveRes.json()) as {
      enroll_code: string;
      web_login_url: string;
    };

    return {
      aliceEnroll: aliceData.enroll_code,
      bobEnroll: bobData.enroll_code,
      bobWebToken: bobData.web_login_url.split('#token=')[1],
      daveEnroll: daveData.enroll_code,
      daveWebToken: daveData.web_login_url.split('#token=')[1],
    };
  }

  it('health endpoint responds with service metadata', async () => {
    const res = await req('/v1/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; version: string; server_time_utc: string };
    expect(body.ok).toBe(true);
    expect(body.version).toBe('2.1.0');
    expect(body.server_time_utc).toBe('2026-12-07T14:30:00Z');
  });

  it('enforces atomic single-use enroll code & preserves enroll code on 409 device_id conflict', async () => {
    const { aliceEnroll, bobEnroll } = await seedTwoGroups();

    // Alice enrolls mac-1 -> 200
    const r1 = await req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: aliceEnroll,
        device_id: 'mac-1',
        os: 'macos',
        agent_version: '0.2.0',
      }),
    });
    expect(r1.status).toBe(200);
    const r1Body = (await r1.json()) as { group_id: string; user_id: string; device_token: string };
    expect(r1Body.group_id).toBe('home-ultra');
    expect(r1Body.user_id).toBe('alice');
    expect(r1Body.device_token).toMatch(/^agy_dev_/);

    // Replay of Alice's used enroll code -> 401
    const replay = await req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: aliceEnroll,
        device_id: 'mac-2',
        os: 'macos',
        agent_version: '0.2.0',
      }),
    });
    expect(replay.status).toBe(401);

    // Bob attempts to enroll with duplicate device_id 'mac-1' -> 409 conflict AND Bob's code MUST be preserved!
    const conflict = await req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnroll,
        device_id: 'mac-1',
        os: 'linux',
        agent_version: '0.2.0',
      }),
    });
    expect(conflict.status).toBe(409);

    // Bob retries with unique device_id 'bob-linux' using the SAME preserved enroll_code -> 200!
    const retry = await req('/v1/enroll', {
      method: 'POST',
      body: JSON.stringify({
        enroll_code: bobEnroll,
        device_id: 'bob-linux',
        os: 'linux',
        agent_version: '0.2.0',
      }),
    });
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as { user_id: string; device_id: string };
    expect(retryBody.user_id).toBe('bob');
    expect(retryBody.device_id).toBe('bob-linux');
  });

  it('enforces strict cross-group isolation between home-ultra and friends-pro', async () => {
    const { aliceEnroll, daveEnroll } = await seedTwoGroups();

    const aDev = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: aliceEnroll,
          device_id: 'alice-mac',
          os: 'macos',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    const dDev = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: daveEnroll,
          device_id: 'dave-win',
          os: 'windows',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    // Dave ingests a huge $60 event into friends-pro
    const ingDave = await req('/v1/ingest', {
      method: 'POST',
      bearer: dDev.device_token,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: [
          {
            schema_version: '2.0.0',
            event_id: makeEventId(101),
            os: 'windows',
            client_app: 't3-code',
            model: 'gemini-4-carbon-high',
            input_tokens: 1_000_000,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 800_000,
            event_ts: toUtcIso(nowMs - 60_000),
          },
        ],
      }),
    });
    expect(ingDave.status).toBe(200);

    // Dave cannot access home-ultra state or breakdown -> 403
    expect((await req('/v1/state?group_id=home-ultra', { bearer: dDev.device_token })).status).toBe(
      403,
    );
    expect(
      (await req('/v1/breakdown?group_id=home-ultra', { bearer: dDev.device_token })).status,
    ).toBe(403);

    // Alice's state in home-ultra sees $0 spent (zero leakage from friends-pro!)
    const aStateRes = await req('/v1/state', { bearer: aDev.device_token });
    expect(aStateRes.status).toBe(200);
    const aState = (await aStateRes.json()) as {
      group_id: string;
      pools: { gemini: { w5h: { user_quota_usd: number; logged_group_used_pct: number } } };
    };
    expect(aState.group_id).toBe('home-ultra');
    expect(aState.pools.gemini.w5h.user_quota_usd).toBe(0);
    expect(aState.pools.gemini.w5h.logged_group_used_pct).toBe(0);

    // GET /v1/groups lists only Dave's scoped group for Dave, and both for Admin
    const dGroups = (await (await req('/v1/groups', { bearer: dDev.device_token })).json()) as {
      groups: Array<{ group_id: string }>;
    };
    expect(dGroups.groups.map((g) => g.group_id)).toEqual(['friends-pro']);

    const admGroups = (await (await req('/v1/groups', { bearer: ADMIN_TOKEN })).json()) as {
      groups: Array<{ group_id: string }>;
    };
    expect(admGroups.groups.map((g) => g.group_id).sort()).toEqual(['friends-pro', 'home-ultra']);
  });

  it('handles ingest batch, dedup, BYOM ignore, per-item rejection, 413 limit, backfill vs live instant alert', async () => {
    const { aliceEnroll } = await seedTwoGroups();

    // Enable WeCom webhook on home-ultra using strictly group-scoped env var
    const homePrefix = groupNotifierEnvPrefix('home-ultra');
    const cfg = createDefaultGroupConfig('主家庭组', 'ultra_5x', 'home-ultra');
    cfg.notifiers.wecom_webhook = {
      enabled: true,
      webhook_url_env: `${homePrefix}WECOM_WEBHOOK_URL`,
    };
    const cfgRes = await req('/v1/admin/config?group_id=home-ultra', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ group_config: cfg }),
    });
    expect(cfgRes.status).toBe(200);

    const { device_token } = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: aliceEnroll,
          device_id: 'alice-mac',
          os: 'macos',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    // >100 events -> 413
    const tooMany = await req('/v1/ingest', {
      method: 'POST',
      bearer: device_token,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: Array.from({ length: 101 }, () => ({})),
      }),
    });
    expect(tooMany.status).toBe(413);

    // Mixed batch: 1 valid Carbon event ($60 quota_usd -> 80% of Alice's $75 5h share!), 1 BYOM ignored, 1 future rejected, 1 too_old rejected, 1 bad schema rejected
    const batchPayload = {
      schema_version: '2.0.0',
      client_sent_at: toUtcIso(nowMs),
      logs_flushed_until: toUtcIso(nowMs),
      agent_version: '0.2.0',
      is_backfill: false,
      events: [
        {
          schema_version: '2.0.0',
          event_id: makeEventId(1),
          os: 'macos',
          client_app: 't3-code',
          model: 'gemini-4-carbon-high', // $4/M in + $20/M out * 3x -> 1M out = $20 api, $60 quota (80% of $75!)
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 1_000_000,
          event_ts: toUtcIso(nowMs - 60_000),
        },
        {
          schema_version: '2.0.0',
          event_id: makeEventId(2),
          os: 'macos',
          client_app: 't3-code',
          model: 'custom-BYOM-model',
          input_tokens: 1000,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 1000,
          event_ts: toUtcIso(nowMs - 30_000),
        },
        {
          schema_version: '2.0.0',
          event_id: makeEventId(3),
          os: 'macos',
          client_app: 't3-code',
          model: 'gemini-4-neon',
          input_tokens: 1000,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 1000,
          event_ts: toUtcIso(nowMs + 300_000), // future > +120s
        },
        {
          schema_version: '2.0.0',
          event_id: makeEventId(4),
          os: 'macos',
          client_app: 't3-code',
          model: 'gemini-4-neon',
          input_tokens: 1000,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 1000,
          event_ts: '2026-10-01T00:00:00Z', // > 30d old
        },
        {
          schema_version: '2.0.0',
          event_id: 'not-a-hex-id',
          os: 'macos',
          client_app: 't3-code',
          model: 'gemini-4-neon',
          input_tokens: 1000,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 1000,
          event_ts: toUtcIso(nowMs - 10_000),
        },
      ],
    };

    const ingRes = await req('/v1/ingest', {
      method: 'POST',
      bearer: device_token,
      body: JSON.stringify(batchPayload),
    });
    expect(ingRes.status).toBe(200);
    const ingBody = (await ingRes.json()) as {
      accepted_count: number;
      duplicate_count: number;
      ignored_count: number;
      rejected: Array<{ index: number; error_code: string }>;
    };
    expect(ingBody.accepted_count).toBe(1);
    expect(ingBody.duplicate_count).toBe(0);
    expect(ingBody.ignored_count).toBe(1);
    expect(ingBody.rejected.map((r) => [r.index, r.error_code])).toEqual([
      [2, 'future_timestamp'],
      [3, 'too_old'],
      [4, 'invalid_schema'],
    ]);

    // Instant Q3 strict alert fired WARN_80 to WeCom!
    expect(webhooks).toHaveLength(1);
    expect(webhooks[0].url).toBe('https://wecom.example.test/hook');

    // Re-ingesting the same valid event is idempotent (duplicate_count=1, no duplicate webhook)
    const dupRes = await req('/v1/ingest', {
      method: 'POST',
      bearer: device_token,
      body: JSON.stringify({ ...batchPayload, events: [batchPayload.events[0]] }),
    });
    const dupBody = (await dupRes.json()) as { accepted_count: number; duplicate_count: number };
    expect(dupBody.accepted_count).toBe(0);
    expect(dupBody.duplicate_count).toBe(1);
    expect(webhooks).toHaveLength(1);

    // Backfill event pushing Alice from 80% to 100% MUST NOT fire historical webhook spam
    const backfillRes = await req('/v1/ingest', {
      method: 'POST',
      bearer: device_token,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: true,
        events: [
          {
            schema_version: '2.0.0',
            event_id: makeEventId(5),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-neon', // $15/M out -> 1M out = $15 quota -> total $75 = 100%
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 1_000_000,
            event_ts: toUtcIso(nowMs - 20_000),
          },
        ],
      }),
    });
    expect(backfillRes.status).toBe(200);
    expect(webhooks).toHaveLength(1); // still 1 — no backfill spam!
  });

  it('supports POST /v1/anchor, GET /v1/state ETag 304, and non-admin GET /v1/breakdown with model_rates & daily[]', async () => {
    const { aliceEnroll, bobEnroll } = await seedTwoGroups();

    const aDev = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: aliceEnroll,
          device_id: 'alice-mac',
          os: 'macos',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    const bDev = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: bobEnroll,
          device_id: 'bob-mac',
          os: 'macos',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    // Reject unverified anchor -> 400
    const badAnchor = await req('/v1/anchor', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.0.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 64.0,
            reset_at: '2026-12-07T17:07:13Z',
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: false,
          },
        ],
      }),
    });
    expect(badAnchor.status).toBe(400);

    // Valid anchor batch
    const okAnchor = await req('/v1/anchor', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.0.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 64.0,
            reset_at: '2026-12-07T17:07:13Z',
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
          {
            pool_id: 'gemini',
            window_type: '7d',
            remaining_pct: 62.0,
            reset_at: '2026-12-13T08:07:13Z',
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(okAnchor.status).toBe(200);
    const anchorBody = (await okAnchor.json()) as {
      updated_windows: number;
      ignored_out_of_order: number;
    };
    expect(anchorBody.updated_windows).toBe(2);
    expect(anchorBody.ignored_out_of_order).toBe(0);

    // Out-of-order anchor is cleanly ignored
    const staleAnchor = await req('/v1/anchor', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.0.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 80.0,
            reset_at: '2026-12-07T17:07:13Z',
            observed_at: toUtcIso(nowMs - 60_000),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(staleAnchor.status).toBe(200);
    expect(
      ((await staleAnchor.json()) as { ignored_out_of_order: number }).ignored_out_of_order,
    ).toBe(1);

    // Ingest an event for Alice so breakdown has items & daily trend
    await req('/v1/ingest', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: [
          {
            schema_version: '2.0.0',
            event_id: makeEventId(42),
            os: 'macos',
            client_app: 'antigravity-ide',
            model: 'gemini-4-carbon-high',
            input_tokens: 100_000,
            cache_read_tokens: 500_000,
            cache_creation_tokens: 0,
            output_tokens: 50_000,
            event_ts: toUtcIso(nowMs - 30_000),
          },
        ],
      }),
    });

    // GET /v1/state returns ETag and second request with If-None-Match returns 304
    const s1 = await req('/v1/state', { bearer: bDev.device_token });
    expect(s1.status).toBe(200);
    const etag = s1.headers.get('etag');
    expect(etag).toMatch(/^W\/"home-ultra-bob-v\d+-/);
    expect(s1.headers.get('cache-control')).toBe('private, no-cache');

    const s2 = await req('/v1/state', {
      bearer: bDev.device_token,
      headers: { 'If-None-Match': etag! },
    });
    expect(s2.status).toBe(304);

    // Non-admin Bob cannot query Alice's ?user_id=alice -> 403
    expect((await req('/v1/state?user_id=alice', { bearer: bDev.device_token })).status).toBe(403);
    // Admin bearer CAN query ?user_id=alice -> 200
    expect(
      (await req('/v1/state?group_id=home-ultra&user_id=alice', { bearer: ADMIN_TOKEN })).status,
    ).toBe(200);

    // Non-admin Bob CAN access GET /v1/breakdown with 4-bucket tokens, daily[], and public model_rates!
    const bdRes = await req('/v1/breakdown', { bearer: bDev.device_token });
    expect(bdRes.status).toBe(200);
    const bd = (await bdRes.json()) as {
      group_id: string;
      items: Array<{
        user_id: string;
        model: string;
        input_tokens: number;
        cache_read_tokens: number;
        output_tokens: number;
        api_usd: number;
        quota_usd: number;
      }>;
      daily: Array<{
        day_index: number;
        slot_start: string;
        slot_end: string;
        pool_id: string;
        user_id: string;
        total_tokens: number;
      }>;
      model_rates: { models: Record<string, { quota_multiplier: number }> };
    };
    expect(bd.group_id).toBe('home-ultra');
    expect(bd.items).toHaveLength(1);
    expect(bd.items[0].model).toBe('gemini-4-carbon');
    expect(bd.items[0].input_tokens).toBe(100_000);
    expect(bd.items[0].cache_read_tokens).toBe(500_000);
    expect(bd.items[0].quota_usd).toBeCloseTo(bd.items[0].api_usd * 3, 2);
    expect(bd.daily).toEqual([
      expect.objectContaining({
        day_index: 2,
        slot_start: '2026-12-07T08:07:13Z',
        slot_end: '2026-12-08T08:07:13Z',
        pool_id: 'gemini',
        user_id: 'alice',
        total_tokens: 650_000,
      }),
    ]);
    expect(bd.model_rates.models['gemini-4-carbon'].quota_multiplier).toBe(3.0);
  });

  it('immediately revokes BOTH device token and web session on member removal, and enforces CSRF on cookie mutations', async () => {
    const { bobEnroll, bobWebToken } = await seedTwoGroups();

    // Enroll Bob's device
    const bDev = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: bobEnroll,
          device_id: 'bob-pc',
          os: 'windows',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    // Bob logs in via passwordless web token (with same-origin CSRF headers) -> gets session cookie
    const bobLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: { Origin: 'https://hub.example.test', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ token: bobWebToken }),
    });
    expect(bobLogin.status).toBe(200);
    const bobCookie = bobLogin.headers.get('set-cookie')!.split(';')[0];

    // Operator logs in via ADMIN_TOKEN (with same-origin CSRF headers)
    const adminLogin = await req('/v1/auth/session', {
      method: 'POST',
      headers: { Origin: 'https://hub.example.test', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ token: ADMIN_TOKEN, group_id: 'home-ultra' }),
    });
    expect(adminLogin.status).toBe(200);
    const adminCookie = adminLogin.headers.get('set-cookie')!.split(';')[0];

    // Cookie-authenticated mutation WITHOUT Origin / Sec-Fetch-Site -> 403 csrf_rejected!
    const csrfBad = await req('/v1/admin/members/bob?group_id=home-ultra', {
      method: 'PATCH',
      cookie: adminCookie,
      body: JSON.stringify({ status: 'removed' }),
    });
    expect(csrfBad.status).toBe(403);
    expect(((await csrfBad.json()) as { error: string }).error).toBe('csrf_rejected');

    // Cross-origin CSRF attempt -> 403 csrf_rejected!
    const csrfEvil = await req('/v1/admin/members/bob?group_id=home-ultra', {
      method: 'PATCH',
      cookie: adminCookie,
      headers: { Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ status: 'removed' }),
    });
    expect(csrfEvil.status).toBe(403);

    // Valid same-origin admin cookie removes Bob -> 200
    const removeOk = await req('/v1/admin/members/bob?group_id=home-ultra', {
      method: 'PATCH',
      cookie: adminCookie,
      headers: { Origin: 'https://hub.example.test', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ status: 'removed' }),
    });
    expect(removeOk.status).toBe(200);

    // Bob's device token AND Bob's web session MUST IMMEDIATELY return 401!
    expect((await req('/v1/state', { bearer: bDev.device_token })).status).toBe(401);
    expect((await req('/v1/state', { cookie: bobCookie })).status).toBe(401);
    expect(
      (
        await req('/v1/ingest', {
          method: 'POST',
          bearer: bDev.device_token,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(401);

    // Admin overview, window reset/recalibrate, notify-test work cleanly
    const ov = await req('/v1/admin/overview?group_id=home-ultra', { bearer: ADMIN_TOKEN });
    expect(ov.status).toBe(200);

    const resetWin = await req('/v1/admin/windows/gemini/5h/reset?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(resetWin.status).toBe(200);

    const recalWin = await req('/v1/admin/windows/gemini/5h/recalibrate?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(recalWin.status).toBe(200);

    const notifyTest = await req('/v1/admin/notify-test?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(notifyTest.status).toBe(200);

    // Legacy alias /v1/admin/notify/test is removed -> 404
    const oldNotifyAlias = await req('/v1/admin/notify/test?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(oldNotifyAlias.status).toBe(404);
  });

  it('Cron scheduled cleanup prunes old events (Q10), expired sessions (Q11), and expired enroll codes', async () => {
    const { aliceEnroll } = await seedTwoGroups();
    const { device_token } = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: aliceEnroll,
          device_id: 'alice-mac',
          os: 'macos',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    // Insert 1 fresh event + 1 expired event directly in SQLite + 1 expired web_session
    await req('/v1/ingest', {
      method: 'POST',
      bearer: device_token,
      body: JSON.stringify({
        schema_version: '2.0.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: [
          {
            schema_version: '2.0.0',
            event_id: makeEventId(900),
            os: 'macos',
            client_app: 't3-code',
            model: 'gemini-4-neon',
            input_tokens: 1000,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 500,
            event_ts: toUtcIso(nowMs - 60_000),
          },
        ],
      }),
    });

    insertTestSegment(db, {
      groupId: 'home-ultra',
      userId: 'alice',
      deviceId: 'alice-mac',
      ingestedAt: '2026-10-01T00:00:00Z',
      events: [
        {
          eventId: makeEventId(901),
          eventTs: '2026-10-01T00:00:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          inputTokens: 100,
          outputTokens: 100,
          apiUsd: 0.01,
          quotaUsd: 0.01,
        },
      ],
    });

    await db
      .prepare(
        `INSERT INTO web_sessions (session_hash, person_id, group_id, user_id, auth_method, expires_at)
         VALUES ('expired_sess_hash', 'operator', 'home-ultra', 'alice', 'member_link', '2026-12-01T00:00:00Z')`,
      )
      .run();

    const stats = await runScheduledCleanup(db, nowMs);
    expect(stats.pruned_events).toBe(1);
    expect(stats.pruned_sessions).toBe(1);

    const remainingEvents = await db
      .prepare(`SELECT COALESCE(SUM(event_count), 0) AS cnt FROM usage_segments`)
      .first<{ cnt: number }>();
    expect(remainingEvents?.cnt).toBe(1);
  });

  it('concurrent enroll code redemption succeeds at most once; device delete, rates update, session logout, and 4 webhook channels work', async () => {
    const { bobWebToken } = await seedTwoGroups();

    // Issue fresh enroll code via POST /v1/admin/members/:user_id/enroll-code
    const codeRes = await req('/v1/admin/members/alice/enroll-code?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(codeRes.status).toBe(200);
    const { enroll_code } = (await codeRes.json()) as { enroll_code: string };

    // Concurrent race for the same single-use enroll code -> strictly one 200 and one 401
    const [race1, race2] = await Promise.all([
      req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code,
          device_id: 'race-dev-1',
          os: 'macos',
          agent_version: '0.2.0',
        }),
      }),
      req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code,
          device_id: 'race-dev-2',
          os: 'linux',
          agent_version: '0.2.0',
        }),
      }),
    ]);
    const statuses = [race1.status, race2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);

    const winnerBody = (await (race1.status === 200 ? race1 : race2).json()) as {
      device_id: string;
      device_token: string;
    };

    // Legacy alias DELETE /v1/admin/devices/:device_id is removed -> 404
    const oldDeleteAlias = await req(
      `/v1/admin/devices/${winnerBody.device_id}?group_id=home-ultra`,
      {
        method: 'DELETE',
        bearer: ADMIN_TOKEN,
      },
    );
    expect(oldDeleteAlias.status).toBe(404);

    // POST /v1/admin/devices/:device_id/revoke revokes device immediately -> 401 on subsequent call
    const delRes = await req(
      `/v1/admin/devices/${winnerBody.device_id}/revoke?group_id=home-ultra`,
      {
        method: 'POST',
        bearer: ADMIN_TOKEN,
      },
    );
    expect(delRes.status).toBe(200);
    expect((await req('/v1/state', { bearer: winnerBody.device_token })).status).toBe(401);

    // PUT /v1/admin/rates updates model_rates cleanly
    const ratesRes = await req('/v1/admin/rates?group_id=home-ultra', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        schema_version: '2.0.0',
        updated_at: '2026-12-07T14:30:00Z',
        effort_suffix_regex: '-(low|medium|high)$',
        ignored_patterns: ['*byom*'],
        fallback_rate: {
          pool_id: 'gemini',
          input_per_1m_usd: 2,
          cache_read_per_1m_usd: 0.1,
          cache_creation_per_1m_usd: 2,
          output_per_1m_usd: 10,
          quota_multiplier: 1,
        },
        aliases: { 'antigravity-default': 'gemini-4-neon' },
        models: {
          'gemini-4-neon': {
            pool_id: 'gemini',
            input_per_1m_usd: 3,
            cache_read_per_1m_usd: 0.15,
            cache_creation_per_1m_usd: 3,
            output_per_1m_usd: 15,
            quota_multiplier: 1,
          },
        },
      }),
    });
    expect(ratesRes.status).toBe(200);

    // Enable all 4 webhook channels (group-scoped env vars + allowed Telegram chat_ids) and test via POST /v1/admin/notify-test
    const homePrefix = groupNotifierEnvPrefix('home-ultra');
    env[`${homePrefix}FEISHU_WEBHOOK_URL`] = 'https://feishu.example.test/hook';
    env[`${homePrefix}FEISHU_SIGNING_SECRET`] = 'feishu-secret-key';
    env[`${homePrefix}TELEGRAM_BOT_TOKEN`] = '123456:TEST_BOT_TOKEN';
    env[`${homePrefix}TELEGRAM_CHAT_IDS`] = '-100999';

    const cfg = createDefaultGroupConfig('主家庭组', 'ultra_5x', 'home-ultra');
    cfg.notifiers = {
      wecom_webhook: { enabled: true, webhook_url_env: `${homePrefix}WECOM_WEBHOOK_URL` },
      feishu_webhook: {
        enabled: true,
        webhook_url_env: `${homePrefix}FEISHU_WEBHOOK_URL`,
        signing_secret_env: `${homePrefix}FEISHU_SIGNING_SECRET`,
      },
      telegram_bot: {
        enabled: true,
        bot_token_env: `${homePrefix}TELEGRAM_BOT_TOKEN`,
        chat_id: '-100999',
      },
      generic_webhook: { enabled: true, url_env: `${homePrefix}GENERIC_WEBHOOK_URL` },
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

    const testNotifyRes = await req('/v1/admin/notify-test?group_id=home-ultra', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
    });
    expect(testNotifyRes.status).toBe(200);
    const notifyBody = (await testNotifyRes.json()) as {
      results: Array<{ channel: string; ok: boolean; error: string | null }>;
    };
    expect(notifyBody.results).toHaveLength(4);
    expect(notifyBody.results.every((r) => r.ok && r.error === null)).toBe(true);
    expect(webhooks).toHaveLength(4);

    // DELETE /v1/auth/session enforces CSRF and invalidates cookie
    const loginRes = await req('/v1/auth/session', {
      method: 'POST',
      headers: { Origin: 'https://hub.example.test', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ token: bobWebToken }),
    });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0];
    expect((await req('/v1/auth/session', { method: 'DELETE', cookie })).status).toBe(403);
    const logoutOk = await req('/v1/auth/session', {
      method: 'DELETE',
      cookie,
      headers: { Origin: 'https://hub.example.test', 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(logoutOk.status).toBe(204);
    expect((await req('/v1/state', { cookie })).status).toBe(401);
  });

  it('tags backfill batches with backfill_id, supports device/admin rollback preserving live rows, busts cache, resets alert baseline, and allows re-backfill', async () => {
    const { aliceEnroll, bobEnroll } = await seedTwoGroups();

    // Enable webhook so we can verify alert baseline resets properly after rollback
    const homePrefix = groupNotifierEnvPrefix('home-ultra');
    const cfg = createDefaultGroupConfig('主家庭组', 'ultra_5x', 'home-ultra');
    cfg.notifiers = {
      generic_webhook: { enabled: true, url_env: `${homePrefix}GENERIC_WEBHOOK_URL` },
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

    const aDev = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: aliceEnroll,
          device_id: 'alice-mac',
          os: 'macos',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    const bDev = (await (
      await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code: bobEnroll,
          device_id: 'bob-mac',
          os: 'macos',
          agent_version: '0.2.0',
        }),
      })
    ).json()) as { device_token: string };

    // 1. Reject backfill_id on live (is_backfill=false) batches and malformed backfill_id -> 400
    const badLive = await req('/v1/ingest', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        backfill_id: 'bf_20261208T070000Z_deadbeef',
        events: [
          {
            schema_version: '2.1.0',
            event_id: makeEventId(100),
            os: 'macos',
            client_app: 'antigravity-app',
            model: 'gemini-4-neon',
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 1000,
            event_ts: toUtcIso(nowMs - 10_000),
          },
        ],
      }),
    });
    expect(badLive.status).toBe(400);

    const badFormat = await req('/v1/ingest', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: true,
        backfill_id: 'invalid-id',
        events: [
          {
            schema_version: '2.1.0',
            event_id: makeEventId(100),
            os: 'macos',
            client_app: 'antigravity-app',
            model: 'gemini-4-neon',
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 1000,
            event_ts: toUtcIso(nowMs - 10_000),
          },
        ],
      }),
    });
    expect(badFormat.status).toBe(400);

    // 2. Insert a pre-existing LIVE event ($15 quota = 20% of Alice's $75 share)
    const liveEvent = {
      schema_version: '2.1.0',
      event_id: makeEventId(101),
      os: 'macos',
      client_app: 'antigravity-app',
      model: 'gemini-4-neon',
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 1_000_000, // $15
      event_ts: toUtcIso(nowMs - 60_000),
    };
    const liveRes = await req('/v1/ingest', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: [liveEvent],
      }),
    });
    expect(liveRes.status).toBe(200);
    expect(webhooks).toHaveLength(0);

    // 3. Backfill 2 chunks sharing ONE backfill_id:
    //    - chunk 1 includes liveEvent (duplicate -> must keep backfill_id=NULL!) + new bfEvent1 ($30)
    //    - chunk 2 includes new bfEvent2 ($45) -> pushes Alice to $90 (>100% OVER_100 baseline, no webhook!)
    const bfId = 'bf_20261208T070000Z_a1b2c3d4';
    const bfEvent1 = {
      schema_version: '2.1.0',
      event_id: makeEventId(102),
      os: 'macos',
      client_app: 'antigravity-app',
      model: 'gemini-4-neon',
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 2_000_000, // $30
      event_ts: toUtcIso(nowMs - 120_000),
    };
    const bfEvent2 = {
      schema_version: '2.1.0',
      event_id: makeEventId(103),
      os: 'macos',
      client_app: 'antigravity-app',
      model: 'gemini-4-neon',
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 3_000_000, // $45
      event_ts: toUtcIso(nowMs - 90_000),
    };

    const bf1 = await req('/v1/ingest', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs - 60_000),
        agent_version: '0.2.0',
        is_backfill: true,
        backfill_id: bfId,
        events: [liveEvent, bfEvent1],
      }),
    });
    expect(bf1.status).toBe(200);
    const bf1Body = (await bf1.json()) as {
      accepted_count: number;
      duplicate_count: number;
      backfill_id?: string;
    };
    expect(bf1Body.accepted_count).toBe(1);
    expect(bf1Body.duplicate_count).toBe(1);
    expect(bf1Body.backfill_id).toBe(bfId);

    const bf2 = await req('/v1/ingest', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs - 60_000),
        agent_version: '0.2.0',
        is_backfill: true,
        backfill_id: bfId,
        events: [bfEvent2],
      }),
    });
    expect(bf2.status).toBe(200);
    expect(webhooks).toHaveLength(0); // backfill never spams webhooks

    // Verify state reflects $90 spend
    const stateBeforeRb = (await (
      await req('/v1/state', { bearer: aDev.device_token })
    ).json()) as { pools: { gemini: { w5h: { user_quota_usd: number } } } };
    expect(stateBeforeRb.pools.gemini.w5h.user_quota_usd).toBeCloseTo(90, 2);

    // 4. Bob's device MUST NOT be able to delete Alice's backfill (scoped to user_id + device_id -> deleted_count=0)
    const bobRb = await req(`/v1/backfill/${bfId}`, {
      method: 'DELETE',
      bearer: bDev.device_token,
    });
    expect(bobRb.status).toBe(200);
    expect(((await bobRb.json()) as { deleted_count: number }).deleted_count).toBe(0);

    // 5. Alice rolls back her backfill -> deletes ONLY the 2 newly inserted rows (preserves liveEvent!)
    const aliceRb = await req(`/v1/backfill/${bfId}`, {
      method: 'DELETE',
      bearer: aDev.device_token,
    });
    expect(aliceRb.status).toBe(200);
    const aliceRbBody = (await aliceRb.json()) as { backfill_id: string; deleted_count: number };
    expect(aliceRbBody.backfill_id).toBe(bfId);
    expect(aliceRbBody.deleted_count).toBe(2);

    // State cache MUST be busted immediately and drop back to live $15!
    const stateAfterRb = (await (await req('/v1/state', { bearer: aDev.device_token })).json()) as {
      pools: { gemini: { w5h: { user_quota_usd: number } } };
    };
    expect(stateAfterRb.pools.gemini.w5h.user_quota_usd).toBeCloseTo(15, 2);

    // Idempotent second rollback returns deleted_count=0
    const aliceRb2 = await req(`/v1/backfill/${bfId}`, {
      method: 'DELETE',
      bearer: aDev.device_token,
    });
    expect(aliceRb2.status).toBe(200);
    expect(((await aliceRb2.json()) as { deleted_count: number }).deleted_count).toBe(0);

    // 6. Alert baseline MUST have been reset on rollback: a new live event pushing Alice to $60 (80% WARN_80)
    //    MUST now fire a webhook instead of being suppressed by the rolled-back OVER_100 baseline!
    const liveWarnRes = await req('/v1/ingest', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: false,
        events: [
          {
            schema_version: '2.1.0',
            event_id: makeEventId(104),
            os: 'macos',
            client_app: 'antigravity-app',
            model: 'gemini-4-neon',
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 3_000_000, // +$45 -> total $60 = 80% WARN_80
            event_ts: toUtcIso(nowMs - 10_000),
          },
        ],
      }),
    });
    expect(liveWarnRes.status).toBe(200);
    expect(webhooks).toHaveLength(1);

    // 7. Re-backfilling bfEvent1 with a NEW backfill_id MUST succeed (not rejected as duplicate!),
    //    and Admin DELETE /v1/admin/backfills/:id MUST roll it back!
    const bfId2 = 'bf_20261208T071500Z_11223344';
    const reBf = await req('/v1/ingest', {
      method: 'POST',
      bearer: aDev.device_token,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '0.2.0',
        is_backfill: true,
        backfill_id: bfId2,
        events: [bfEvent1],
      }),
    });
    expect(reBf.status).toBe(200);
    expect(((await reBf.json()) as { accepted_count: number }).accepted_count).toBe(1);

    const adminRb = await req(`/v1/admin/backfills/${bfId2}?group_id=home-ultra`, {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    expect(adminRb.status).toBe(200);
    expect(((await adminRb.json()) as { deleted_count: number }).deleted_count).toBe(1);
  });
});
