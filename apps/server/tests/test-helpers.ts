import { expect } from 'vitest';
import { createApp } from '../src/app.js';
import { groupNotifierEnvPrefix } from '../src/defaults.js';
import type { Env } from '../src/types.js';
import { createTestD1, type SqliteD1Mock } from './d1Mock.js';

export const ADMIN_TOKEN = 'admin_operator_secret_token_2026';

export const SAME_ORIGIN_HEADERS = {
  Origin: 'https://hub.example.test',
  'Sec-Fetch-Site': 'same-origin',
};

export const HOME_PREFIX = groupNotifierEnvPrefix('home-ultra');
export const FRIENDS_PREFIX = groupNotifierEnvPrefix('friends-pro');

export function makeEventId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

export function makeTestUsageEvent(id: number, model: string, outTok: number, ts: string) {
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

export interface ServerTestHarness {
  db: SqliteD1Mock;
  env: Env;
  app: ReturnType<typeof createApp>;
  webhooks: Array<{ url: string; body: unknown }>;
  getNowMs: () => number;
  setNowMs: (ms: number) => void;
  advanceNowMs: (deltaMs: number) => number;
  req: (
    path: string,
    init?: RequestInit & { bearer?: string; cookie?: string; sameOrigin?: boolean },
  ) => Promise<Response>;
  seedGroupWithMembers: (
    groupId?: string,
    tier?: string,
  ) => Promise<{
    bobWebToken: string;
    aliceDeviceToken: string;
    aliceDeviceId: string;
    bobEnrollCode: string;
  }>;
  createGroupAndDevice: (groupId?: string, tier?: string) => Promise<string>;
  hasKv: (groupId: string, key: string) => boolean;
  close: () => void;
}

export function createServerTestHarness(
  options: { nowIso?: string; envOverrides?: Record<string, string> } = {},
): ServerTestHarness {
  const db = createTestD1();
  let nowMs = Date.parse(options.nowIso ?? '2026-12-07T14:30:00Z');
  const webhooks: Array<{ url: string; body: unknown }> = [];
  const env: Env = {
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
    ...options.envOverrides,
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    webhooks.push({ url, body });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const app = createApp({ now: () => new Date(nowMs), fetchImpl: mockFetch });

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

  async function createGroupAndDevice(groupId = 'home-ultra', tier = 'pro_1x'): Promise<string> {
    expect(
      (
        await req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ group_id: groupId, name: 'Home', plan_tier: tier }),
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

  return {
    db,
    env,
    app,
    webhooks,
    getNowMs: () => nowMs,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    advanceNowMs: (deltaMs: number) => {
      nowMs += deltaMs;
      return nowMs;
    },
    req,
    seedGroupWithMembers,
    createGroupAndDevice,
    hasKv,
    close: () => db.close(),
  };
}
