import { NotificationEventSchema } from '@agy-fairshare/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  createDefaultGroupConfig,
  groupNotifierEnvPrefix,
  resolvePoolLowThresholds,
  toUtcIso,
  validateGroupConfig,
} from '../src/defaults.js';
import { evaluatePoolLowTransition, poolLowAlertKvKey, runPoolLowAlerts } from '../src/notify.js';
import type { Env, NotificationEvent } from '../src/types.js';
import { createTestD1, type SqliteD1Mock } from './d1Mock.js';

const ADMIN_TOKEN = 'admin_pool_low_secret_token_2026';
const HOME_PREFIX = groupNotifierEnvPrefix('home-ultra');

function makeEventId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

function makeUsageEvent(id: number, model: string, outTok: number, ts: string) {
  return {
    schema_version: '2.1.0',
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

describe('Pool-Low Group Alerts (fairness.pool_low_thresholds_pct)', () => {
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
      [`${HOME_PREFIX}GENERIC_WEBHOOK_URL`]: 'https://home-ultra.generic.test/hook',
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
    init: RequestInit & { bearer?: string } = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.bearer) headers.set('Authorization', `Bearer ${init.bearer}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return app.fetch(new Request(`https://hub.example.test${path}`, { ...init, headers }), env);
  }

  async function seedGroupWithTwoMembers(
    groupId = 'home-ultra',
    tier: 'pro_1x' | 'ultra_5x' = 'pro_1x',
    thresholdsPct: number[] = [20, 10],
  ) {
    expect(
      (
        await req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: groupId,
            name: `Group ${groupId}`,
            plan_tier: tier,
            initial_member: { user_id: 'alice', display_name: 'Alice', role: 'admin' },
          }),
        })
      ).status,
    ).toBe(201);

    const cfg = createDefaultGroupConfig(`Group ${groupId}`, tier, groupId);
    cfg.fairness.pool_low_thresholds_pct = thresholdsPct;
    cfg.fairness.pool_low_pct = thresholdsPct[0] ?? 0;
    cfg.notifiers = {
      generic_webhook: {
        enabled: true,
        url_env: `${groupNotifierEnvPrefix(groupId)}GENERIC_WEBHOOK_URL`,
      },
    };
    expect(
      (
        await req(`/v1/admin/config?group_id=${groupId}`, {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_config: cfg }),
        })
      ).status,
    ).toBe(200);

    const enrollMember = async (userId: string, deviceId: string) => {
      const mRes = await req(`/v1/admin/members?group_id=${groupId}`, {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: userId,
          display_name: userId.toUpperCase(),
          role: userId === 'alice' ? 'admin' : 'member',
          status: 'active',
          share_weight: 0.5,
          issue_enroll_code: true,
        }),
      });
      expect(mRes.status).toBe(200);
      const { enroll_code } = (await mRes.json()) as { enroll_code: string };

      const dRes = await req('/v1/enroll', {
        method: 'POST',
        body: JSON.stringify({
          enroll_code,
          device_id: deviceId,
          os: 'macos',
          agent_version: '2.1.0',
        }),
      });
      expect(dRes.status).toBe(200);
      return ((await dRes.json()) as { device_token: string }).device_token;
    };

    const aliceToken = await enrollMember('alice', 'alice-mac');
    const bobToken = await enrollMember('bob', 'bob-mac');
    return { aliceToken, bobToken, cfg };
  }

  it('validates pool_low_thresholds_pct & legacy pool_low_pct defaults and schema bounds', () => {
    const def = createDefaultGroupConfig('Test', 'ultra_5x', 'test-grp');
    expect(def.fairness.pool_low_pct).toBe(20);
    expect(def.fairness.pool_low_thresholds_pct).toEqual([20, 10]);
    expect(validateGroupConfig(def).ok).toBe(true);

    // Valid pool_low_thresholds_pct values
    for (const validArr of [
      [],
      [1],
      [80],
      [20, 10],
      [80, 60, 40, 20, 10, 5],
      [10, 50],
      undefined,
    ]) {
      const candidate = structuredClone(def);
      if (validArr === undefined) {
        delete candidate.fairness.pool_low_thresholds_pct;
      } else {
        candidate.fairness.pool_low_thresholds_pct = validArr;
      }
      expect(validateGroupConfig(candidate).ok, `expected ${String(validArr)} to pass`).toBe(true);
    }

    // Invalid pool_low_thresholds_pct values
    for (const invalidArr of [[20, 20], [0], [81], [-5], [10.5], [70, 60, 50, 40, 30, 20, 10]]) {
      const candidate = structuredClone(def);
      candidate.fairness.pool_low_thresholds_pct = invalidArr;
      expect(
        validateGroupConfig(candidate).ok,
        `expected ${JSON.stringify(invalidArr)} to fail`,
      ).toBe(false);
    }

    // Widened legacy pool_low_pct bounds: 0 or int 1..80
    for (const validVal of [0, 1, 5, 20, 50, 80, undefined]) {
      const candidate = structuredClone(def);
      if (validVal === undefined) {
        delete candidate.fairness.pool_low_pct;
      } else {
        candidate.fairness.pool_low_pct = validVal;
      }
      expect(validateGroupConfig(candidate).ok, `expected ${String(validVal)} to pass`).toBe(true);
    }

    for (const invalidVal of [-1, 4.9, 81, 100]) {
      const candidate = structuredClone(def);
      candidate.fairness.pool_low_pct = invalidVal;
      expect(validateGroupConfig(candidate).ok, `expected ${invalidVal} to fail`).toBe(false);
    }

    // resolvePoolLowThresholds helper
    expect(resolvePoolLowThresholds(null)).toEqual([]);
    expect(resolvePoolLowThresholds({})).toEqual([]);
    expect(resolvePoolLowThresholds({ pool_low_pct: 20 })).toEqual([20]);
    expect(resolvePoolLowThresholds({ pool_low_pct: 0 })).toEqual([]);
    expect(resolvePoolLowThresholds({ pool_low_thresholds_pct: [], pool_low_pct: 20 })).toEqual([]);
    expect(
      resolvePoolLowThresholds({ pool_low_thresholds_pct: [10, 50, 20, 10, 0, 99, 5] }),
    ).toEqual([50, 20, 10, 5]);
    expect(
      resolvePoolLowThresholds({ pool_low_thresholds_pct: [5, 10, 20, 30, 40, 50, 60] }),
    ).toEqual([60, 50, 40, 30, 20, 10]);
  });

  it('evaluates pure multi-threshold state transitions (gradual drop, jump suppression, legacy KV row, window reset)', () => {
    expect(poolLowAlertKvKey('gemini', '5h')).toBe('alert:__pool__:gemini:5h');
    expect(poolLowAlertKvKey('3p', '7d')).toBe('alert:__pool__:3p:7d');

    const nowIso = toUtcIso(nowMs);
    expect(evaluatePoolLowTransition(null, 'w1', 15, 0, nowIso).shouldFire).toBe(false);
    expect(evaluatePoolLowTransition(null, 'w1', 15, [], nowIso).shouldFire).toBe(false);
    expect(evaluatePoolLowTransition(null, 'w1', 55, [50, 20, 10], nowIso).shouldFire).toBe(false);

    // Gradual drop across [50, 20, 10]
    const s1 = evaluatePoolLowTransition(null, 'w1', 48, [50, 20, 10], nowIso);
    expect(s1.shouldFire).toBe(true);
    expect(s1.triggeredThresholdPct).toBe(50);
    expect(s1.nextState.fired_thresholds).toEqual([50]);
    expect(s1.nextState.lowest_fired_threshold_pct).toBe(50);

    const s2 = evaluatePoolLowTransition(s1.nextState, 'w1', 42, [50, 20, 10], nowIso);
    expect(s2.shouldFire).toBe(false);
    expect(s2.triggeredThresholdPct).toBeNull();

    const s3 = evaluatePoolLowTransition(s1.nextState, 'w1', 18, [50, 20, 10], nowIso);
    expect(s3.shouldFire).toBe(true);
    expect(s3.triggeredThresholdPct).toBe(20);
    expect(s3.nextState.fired_thresholds).toEqual([50, 20]);
    expect(s3.nextState.lowest_fired_threshold_pct).toBe(20);

    const s4 = evaluatePoolLowTransition(s3.nextState, 'w1', 9, [50, 20, 10], nowIso);
    expect(s4.shouldFire).toBe(true);
    expect(s4.triggeredThresholdPct).toBe(10);
    expect(s4.nextState.fired_thresholds).toEqual([50, 20, 10]);
    expect(s4.nextState.lowest_fired_threshold_pct).toBe(10);

    const s5 = evaluatePoolLowTransition(s4.nextState, 'w1', 4, [50, 20, 10], nowIso);
    expect(s5.shouldFire).toBe(false);

    // Sudden jump 80% -> 8%: fires ONCE for lowest crossed threshold (10)
    const jump = evaluatePoolLowTransition(null, 'w1', 8, [50, 20, 10], nowIso);
    expect(jump.shouldFire).toBe(true);
    expect(jump.triggeredThresholdPct).toBe(10);
    expect(jump.nextState.fired_thresholds).toEqual([50, 20, 10]);
    expect(jump.nextState.lowest_fired_threshold_pct).toBe(10);
    expect(
      evaluatePoolLowTransition(jump.nextState, 'w1', 7, [50, 20, 10], nowIso).shouldFire,
    ).toBe(false);

    // Legacy single-threshold KV row without lowest_fired_threshold_pct
    const legacyState = {
      window_key: 'w1',
      fired: true,
      fired_at: nowIso,
      last_remaining_pct: 18,
      rev: 1,
    };
    expect(evaluatePoolLowTransition(legacyState, 'w1', 15, [20], nowIso).shouldFire).toBe(false);
    const legacyLower = evaluatePoolLowTransition(legacyState, 'w1', 9, [20, 10], nowIso);
    expect(legacyLower.shouldFire).toBe(true);
    expect(legacyLower.triggeredThresholdPct).toBe(10);

    // New window resets and fires again
    const nextWin = evaluatePoolLowTransition(s4.nextState, 'w2', 45, [50, 20, 10], nowIso);
    expect(nextWin.shouldFire).toBe(true);
    expect(nextWin.triggeredThresholdPct).toBe(50);
    expect(nextWin.nextState.window_key).toBe('w2');
  });

  it('fires per-tier alerts on gradual drop [50, 20, 10], suppresses duplicates, and resets on new window', async () => {
    const { aliceToken } = await seedGroupWithTwoMembers('home-ultra', 'pro_1x', [50, 20, 10]);
    const reset1 = toUtcIso(nowMs + 3 * 3600_000);

    const postAnchor = async (remainingPct: number, resetAt: string) => {
      const res = await req('/v1/anchor', {
        method: 'POST',
        bearer: aliceToken,
        body: JSON.stringify({
          schema_version: '2.1.0',
          logs_flushed_until: toUtcIso(nowMs),
          anchors: [
            {
              pool_id: 'gemini',
              window_type: '5h',
              remaining_pct: remainingPct,
              reset_at: resetAt,
              observed_at: toUtcIso(nowMs),
              source: 't3_cache',
              account_verified: true,
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      nowMs += 60_000;
    };

    // 55% -> 0 alerts
    await postAnchor(55, reset1);
    expect(webhooks).toHaveLength(0);

    // 48% -> fires 1 alert (threshold 50, warning)
    await postAnchor(48, reset1);
    expect(webhooks).toHaveLength(1);
    const ev50 = NotificationEventSchema.parse(webhooks[0].body) as NotificationEvent;
    expect(ev50.category).toBe('pool_low');
    expect(ev50.target_user_id).toBeNull();
    expect(ev50.severity).toBe('warning');
    expect(ev50.dedupe_key).toMatch(/:t50$/);
    expect(ev50.summary_markdown).toContain('50%');

    // 42% -> 0 new alerts (50 already fired)
    await postAnchor(42, reset1);
    expect(webhooks).toHaveLength(1);

    // 18% -> fires 1 alert (threshold 20, warning)
    await postAnchor(18, reset1);
    expect(webhooks).toHaveLength(2);
    const ev20 = NotificationEventSchema.parse(webhooks[1].body) as NotificationEvent;
    expect(ev20.severity).toBe('warning');
    expect(ev20.dedupe_key).toMatch(/:t20$/);
    expect(ev20.summary_markdown).toContain('20%');

    // 9% -> fires 1 alert (threshold 10, urgent)
    await postAnchor(9, reset1);
    expect(webhooks).toHaveLength(3);
    const ev10 = NotificationEventSchema.parse(webhooks[2].body) as NotificationEvent;
    expect(ev10.severity).toBe('urgent');
    expect(ev10.dedupe_key).toMatch(/:t10$/);
    expect(ev10.summary_markdown).toContain('10%');

    // 4% -> 0 new alerts (all thresholds fired)
    await postAnchor(4, reset1);
    expect(webhooks).toHaveLength(3);

    // New window -> resets and fires again
    nowMs += 4 * 3600_000;
    const reset2 = toUtcIso(nowMs + 4 * 3600_000);
    await postAnchor(45, reset2);
    expect(webhooks).toHaveLength(4);
    const evNewWin = NotificationEventSchema.parse(webhooks[3].body) as NotificationEvent;
    expect(evNewWin.severity).toBe('warning');
    expect(evNewWin.dedupe_key).toMatch(/:t50$/);
    expect(evNewWin.dedupe_key).not.toBe(ev50.dedupe_key);
  });

  it('fires ONLY 1 alert for the lowest crossed tier on a sudden drop jump (80% -> 8%)', async () => {
    const { aliceToken } = await seedGroupWithTwoMembers('home-ultra', 'pro_1x', [50, 20, 10]);
    const reset1 = toUtcIso(nowMs + 3 * 3600_000);

    const a1 = await req('/v1/anchor', {
      method: 'POST',
      bearer: aliceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 80,
            reset_at: reset1,
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(a1.status).toBe(200);
    expect(webhooks).toHaveLength(0);

    nowMs += 60_000;
    const a2 = await req('/v1/anchor', {
      method: 'POST',
      bearer: aliceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 8,
            reset_at: reset1,
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(a2.status).toBe(200);
    expect(webhooks).toHaveLength(1);
    const ev = NotificationEventSchema.parse(webhooks[0].body) as NotificationEvent;
    expect(ev.severity).toBe('urgent');
    expect(ev.dedupe_key).toMatch(/:t10$/);
    expect(ev.summary_markdown).toContain('10%');

    // Subsequent drop to 7% fires 0
    nowMs += 60_000;
    const a3 = await req('/v1/anchor', {
      method: 'POST',
      bearer: aliceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 7,
            reset_at: reset1,
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(a3.status).toBe(200);
    expect(webhooks).toHaveLength(1);
  });

  it('suppresses pool-low alerts when pool_low_thresholds_pct is empty [] or legacy pool_low_pct is 0', async () => {
    const { aliceToken } = await seedGroupWithTwoMembers('home-ultra', 'pro_1x', []);

    const a1 = await req('/v1/anchor', {
      method: 'POST',
      bearer: aliceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: '3p',
            window_type: '5h',
            remaining_pct: 5,
            reset_at: toUtcIso(nowMs + 2 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(a1.status).toBe(200);
    expect(webhooks).toHaveLength(0);

    // Also verify legacy pool_low_pct: 0 via PATCH disables alerts
    const patchRes = await req('/v1/admin/groups/home-ultra', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ fairness: { pool_low_pct: 0 } }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      group_config: { fairness: { pool_low_pct?: number; pool_low_thresholds_pct?: number[] } };
    };
    expect(patchJson.group_config.fairness.pool_low_pct).toBe(0);
    expect(patchJson.group_config.fairness.pool_low_thresholds_pct).toEqual([]);
  });

  it('persists normalized descending thresholds via PATCH, rejects invalid inputs (400), and supports legacy D1/API writes', async () => {
    const { aliceToken } = await seedGroupWithTwoMembers('home-ultra', 'pro_1x', [20, 10]);

    // 1. Invalid duplicate / out-of-range -> 400
    for (const bad of [[20, 20], [0], [81], [10, 20, 30, 40, 50, 60, 70]]) {
      const badRes = await req('/v1/admin/groups/home-ultra', {
        method: 'PATCH',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({ fairness: { pool_low_thresholds_pct: bad } }),
      });
      expect(badRes.status).toBe(400);
    }

    // 2. Unsorted valid array -> normalized descending & synced pool_low_pct
    const okRes = await req('/v1/admin/groups/home-ultra', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ fairness: { pool_low_thresholds_pct: [10, 75, 30] } }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      group_config: { fairness: { pool_low_pct?: number; pool_low_thresholds_pct?: number[] } };
    };
    expect(okJson.group_config.fairness.pool_low_thresholds_pct).toEqual([75, 30, 10]);
    expect(okJson.group_config.fairness.pool_low_pct).toBe(75);

    // 3. Legacy PATCH with ONLY pool_low_pct -> syncs pool_low_thresholds_pct
    const legacyPatch = await req('/v1/admin/groups/home-ultra', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ fairness: { pool_low_pct: 25 } }),
    });
    expect(legacyPatch.status).toBe(200);
    const legacyJson = (await legacyPatch.json()) as {
      group_config: { fairness: { pool_low_pct?: number; pool_low_thresholds_pct?: number[] } };
    };
    expect(legacyJson.group_config.fairness.pool_low_pct).toBe(25);
    expect(legacyJson.group_config.fairness.pool_low_thresholds_pct).toEqual([25]);

    // 4. Legacy D1 row with only pool_low_pct (no pool_low_thresholds_pct) triggers alert seamlessly
    const legacyCfg = createDefaultGroupConfig('Group home-ultra', 'pro_1x', 'home-ultra');
    delete legacyCfg.fairness.pool_low_thresholds_pct;
    legacyCfg.fairness.pool_low_pct = 35;
    legacyCfg.notifiers = {
      generic_webhook: {
        enabled: true,
        url_env: `${HOME_PREFIX}GENERIC_WEBHOOK_URL`,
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
      group_config: { fairness: { pool_low_pct?: number; pool_low_thresholds_pct?: number[] } };
    };
    expect(ovJson.group_config.fairness.pool_low_pct).toBe(35);
    expect(ovJson.group_config.fairness.pool_low_thresholds_pct).toBeUndefined();

    const aRes = await req('/v1/anchor', {
      method: 'POST',
      bearer: aliceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        logs_flushed_until: toUtcIso(nowMs),
        anchors: [
          {
            pool_id: 'gemini',
            window_type: '5h',
            remaining_pct: 30,
            reset_at: toUtcIso(nowMs + 3 * 3600_000),
            observed_at: toUtcIso(nowMs),
            source: 't3_cache',
            account_verified: true,
          },
        ],
      }),
    });
    expect(aRes.status).toBe(200);
    expect(webhooks).toHaveLength(1);
    const ev = NotificationEventSchema.parse(webhooks[0].body) as NotificationEvent;
    expect(ev.dedupe_key).toMatch(/:t35$/);
  });

  it('triggers estimated pool_low alert on ingest even when no member hits 80% personal share', async () => {
    // pro_1x 3p 5h cap = $6.00 (equal 2 members -> $3.00 each, 80% personal warn = $2.40).
    // Configure [30]: Alice spends $2.25 (75% < 80%) and Bob spends $2.25 (75% < 80%).
    // Total pool spent = $4.50 / $6.00 -> remaining = 25% <= 30% -> fires pool_low WITHOUT any personal WARN_80!
    const { aliceToken, bobToken } = await seedGroupWithTwoMembers('home-ultra', 'pro_1x', [30]);

    // claude-sonnet-5-5 output = $10/M -> 225,000 tokens = $2.25 quota
    const r1 = await req('/v1/ingest', {
      method: 'POST',
      bearer: aliceToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeUsageEvent(1, 'claude-sonnet-5-5', 225_000, toUtcIso(nowMs - 5_000))],
      }),
    });
    expect(r1.status).toBe(200);
    expect(webhooks).toHaveLength(0);

    nowMs += 10_000;
    const r2 = await req('/v1/ingest', {
      method: 'POST',
      bearer: bobToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeUsageEvent(2, 'claude-sonnet-5-5', 225_000, toUtcIso(nowMs - 5_000))],
      }),
    });
    expect(r2.status).toBe(200);
    expect(webhooks).toHaveLength(1);
    const ev = NotificationEventSchema.parse(webhooks[0].body) as NotificationEvent;
    expect(ev.category).toBe('pool_low');
    expect(ev.target_user_id).toBeNull();
    expect(ev.pool_id).toBe('3p');
    expect(ev.window_type).toBe('5h');
    expect(ev.summary_markdown).toContain('估算消耗');

    // Follow-up ingest in same anchorless window must NOT duplicate-send
    nowMs += 10_000;
    const r3 = await req('/v1/ingest', {
      method: 'POST',
      bearer: bobToken,
      body: JSON.stringify({
        schema_version: '2.1.0',
        client_sent_at: toUtcIso(nowMs),
        logs_flushed_until: toUtcIso(nowMs),
        agent_version: '2.1.0',
        is_backfill: false,
        events: [makeUsageEvent(3, 'claude-sonnet-5-5', 10_000, toUtcIso(nowMs - 2_000))],
      }),
    });
    expect(r3.status).toBe(200);
    expect(webhooks).toHaveLength(1);
  });

  it('rolls back CAS baseline when all enabled channels fail and retries on next event, and deduplicates concurrent runs', async () => {
    const { cfg } = await seedGroupWithTwoMembers('home-ultra', 'pro_1x', [20, 10]);
    const resetAt = toUtcIso(nowMs + 3 * 3600_000);
    db.sqlite
      .prepare(
        `UPDATE quota_windows
         SET remaining_pct = 12, reset_at = ?, observed_at = ?, source = 't3_cache'
         WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .run(resetAt, toUtcIso(nowMs));

    // 1. Failing delivery (HTTP 502) -> rolls back alert:__pool__:gemini:5h
    const failed = await runPoolLowAlerts(
      db,
      env,
      'home-ultra',
      ['gemini'],
      cfg,
      nowMs,
      async () => new Response('Bad Gateway', { status: 502 }),
    );
    expect(failed).toHaveLength(0);
    const rowAfterFail = db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'home-ultra' AND key = 'alert:__pool__:gemini:5h'`,
      )
      .get();
    expect(rowAfterFail).toBeUndefined();

    // 2. Retry with concurrent callers -> CAS guarantees exactly 1 delivery!
    const delivered: NotificationEvent[] = [];
    const okFetch: typeof fetch = async (_input, init) => {
      delivered.push(JSON.parse(String(init?.body)) as NotificationEvent);
      return new Response('ok', { status: 200 });
    };
    const [rA, rB] = await Promise.all([
      runPoolLowAlerts(db, env, 'home-ultra', ['gemini'], cfg, nowMs, okFetch),
      runPoolLowAlerts(db, env, 'home-ultra', ['gemini'], cfg, nowMs, okFetch),
    ]);
    expect(rA.length + rB.length).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].category).toBe('pool_low');
    expect(delivered[0].target_user_id).toBeNull();
    expect(delivered[0].dedupe_key).toMatch(/:t20$/);
  });
});
