import { MAX_FAMILY_MEMBERS, MAX_INVITED_MEMBERS } from '@agy-fairshare/shared';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { STATE_CACHE_ADMIN_LOOKUP_VERSION } from '../src/state.js';
import { buildInitGroupStatements } from '../src/state.js';
import type { Env } from '../src/types.js';
import { SqliteD1Mock } from './d1Mock.js';

const ADMIN_TOKEN = 'test-admin-token-1234567890';
const BASE_URL = 'https://fairshare.test';

function makeHarness() {
  const db = new SqliteD1Mock();
  const now = new Date('2026-12-08T08:00:00Z');
  const app = createApp({ now: () => now });
  const env: Env = { DB: db, ADMIN_TOKENS: ADMIN_TOKEN };

  async function req(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      bearer?: string;
      cookie?: string;
      sameOrigin?: boolean;
    } = {},
  ) {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.bearer) headers['authorization'] = `Bearer ${opts.bearer}`;
    if (opts.cookie) headers['cookie'] = opts.cookie;
    if (opts.sameOrigin) headers['origin'] = BASE_URL;
    return app.fetch(
      new Request(`${BASE_URL}${path}`, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      }),
      env,
    );
  }

  return { db, app, env, req };
}

function extractSessionCookie(res: Response): string {
  const sc = res.headers.get('set-cookie') ?? '';
  return sc.split(';')[0] ?? '';
}

describe('v2.2 Full CRUD, Share Allocation, Member Self-Service & Global Rates', () => {
  it('supports operator login on empty DB, global model rates with 0 groups, auto group_id, edit, archive & delete', async () => {
    const { req } = makeHarness();

    // 1. Operator logs in on empty DB (0 groups) and sees onboarding payload
    const loginRes = await req('/v1/auth/session', {
      method: 'POST',
      body: { token: ADMIN_TOKEN },
      sameOrigin: true,
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);

    const emptyGroupsRes = await req('/v1/groups', { cookie });
    expect(emptyGroupsRes.status).toBe(200);
    expect(await emptyGroupsRes.json()).toMatchObject({ groups: [], is_operator: true });

    // Legacy removed plan_tier='custom' is rejected with 400 on creation
    const badTierCreate = await req('/v1/admin/groups', {
      method: 'POST',
      cookie,
      sameOrigin: true,
      body: {
        name: 'Bad Tier',
        plan_tier: 'custom',
        initial_member: { user_id: 'owner', display_name: 'Owner' },
      },
    });
    expect(badTierCreate.status).toBe(400);

    // Missing initial_member or initial_member.role = 'member' is rejected with 400
    const missingInitCreate = await req('/v1/admin/groups', {
      method: 'POST',
      cookie,
      sameOrigin: true,
      body: { name: 'Missing Init', plan_tier: 'pro_1x' },
    });
    expect(missingInitCreate.status).toBe(400);

    const memberInitCreate = await req('/v1/admin/groups', {
      method: 'POST',
      cookie,
      sameOrigin: true,
      body: {
        name: 'Member Init',
        plan_tier: 'pro_1x',
        initial_member: { display_name: 'Bob', role: 'member' },
      },
    });
    expect(memberInitCreate.status).toBe(400);

    // 2. Global model rates work even with 0 groups
    const ratesGet = await req('/v1/admin/rates', { cookie });
    expect(ratesGet.status).toBe(200);
    const { model_rates } = (await ratesGet.json()) as {
      model_rates: Record<string, unknown> & { models: Record<string, unknown> };
    };
    model_rates.models['gemini-custom-test'] = {
      pool_id: 'gemini',
      input_per_1m_usd: 1.5,
      cache_read_per_1m_usd: 0.1,
      cache_creation_per_1m_usd: 1.5,
      output_per_1m_usd: 6.0,
      quota_multiplier: 1.5,
    };
    const ratesPut = await req('/v1/admin/rates', {
      method: 'PUT',
      cookie,
      sameOrigin: true,
      body: model_rates,
    });
    expect(ratesPut.status).toBe(200);

    // 3. Create group WITHOUT passing group_id (auto-generated) with initial_member (manager)
    const createRes = await req('/v1/admin/groups', {
      method: 'POST',
      cookie,
      sameOrigin: true,
      body: {
        name: '我家的 Ultra',
        plan_tier: 'ultra_20x',
        initial_member: {
          user_id: 'owner',
          display_name: 'Owner',
          role: 'admin',
        },
      },
    });
    expect(createRes.status).toBe(201);
    const { group } = (await createRes.json()) as {
      group: { group_id: string; group_name: string; member_count: number };
    };
    expect(group.group_id).toMatch(/^grp_[0-9a-f]{10}$/);
    expect(group.group_name).toBe('我家的 Ultra');
    expect(group.member_count).toBe(1);

    // 4. Upserting the initial admin member issues enroll_code and NO magic link while preserving role='admin'
    const firstAdminRes = await req(`/v1/admin/members?group_id=${group.group_id}`, {
      method: 'POST',
      cookie,
      sameOrigin: true,
      body: {
        user_id: 'owner',
        display_name: 'Owner',
        issue_enroll_code: true,
        rotate_web_token: true,
      },
    });
    expect(firstAdminRes.status).toBe(200);
    const firstAdminBody = (await firstAdminRes.json()) as {
      member: { role: string };
      enroll_code: string | null;
      web_login_url: string | null;
    };
    expect(firstAdminBody.member.role).toBe('admin');
    expect(firstAdminBody.enroll_code).toMatch(/^agy_enr_/);
    expect(firstAdminBody.web_login_url).toBeNull();

    // Legacy removed plan_tier='custom' is rejected with 400 on update
    const badTierPatch = await req(`/v1/admin/groups/${group.group_id}`, {
      method: 'PATCH',
      cookie,
      sameOrigin: true,
      body: { plan_tier: 'custom' },
    });
    expect(badTierPatch.status).toBe(400);

    // 5. Edit group name, plan_tier & archive (legacy group_timezone field silently ignored)
    const patchRes = await req(`/v1/admin/groups/${group.group_id}`, {
      method: 'PATCH',
      cookie,
      sameOrigin: true,
      body: {
        name: '家庭组升级版',
        plan_tier: 'pro_1x',
        group_timezone: 'Asia/Tokyo',
        status: 'archived',
      },
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      group: { group_name: string; plan_tier: string; status: string; group_timezone?: string };
    };
    expect(patched.group.group_name).toBe('家庭组升级版');
    expect(patched.group.plan_tier).toBe('pro_1x');
    expect(patched.group.status).toBe('archived');
    expect(patched.group.group_timezone).toBeUndefined();

    // Active list hides archived, include_archived=1 reveals it
    const activeList = (await (await req('/v1/groups', { cookie })).json()) as {
      groups: unknown[];
    };
    expect(activeList.groups).toHaveLength(0);
    const allList = (await (await req('/v1/groups?include_archived=1', { cookie })).json()) as {
      groups: unknown[];
    };
    expect(allList.groups).toHaveLength(1);

    // 6. Permanently delete group cleanly (no FK conflict!)
    const delRes = await req(`/v1/admin/groups/${group.group_id}`, {
      method: 'DELETE',
      cookie,
      sameOrigin: true,
    });
    expect(delRes.status).toBe(204);

    const afterDel = (await (await req('/v1/groups?include_archived=1', { cookie })).json()) as {
      groups: unknown[];
    };
    expect(afterDel.groups).toHaveLength(0);
  });

  it('enforces equal vs custom 100% share allocation, member google_email uniqueness, and member self-service device flow', async () => {
    const { req } = makeHarness();

    const loginRes = await req('/v1/auth/session', {
      method: 'POST',
      body: { token: ADMIN_TOKEN },
      sameOrigin: true,
    });
    const adminCookie = extractSessionCookie(loginRes);

    // Create group with initial_member (Me)
    const createRes = await req('/v1/admin/groups', {
      method: 'POST',
      cookie: adminCookie,
      sameOrigin: true,
      body: {
        name: 'Home Ultra',
        plan_tier: 'ultra_20x',
        initial_member: { display_name: 'Me', google_email: 'me@gmail.com' },
      },
    });
    expect(createRes.status).toBe(201);
    const { group } = (await createRes.json()) as {
      group: { group_id: string; member_count: number };
    };
    expect(group.member_count).toBe(1);

    // Add Bob (auto user_id + single web login URL)
    const bobRes = await req(`/v1/admin/members?group_id=${group.group_id}`, {
      method: 'POST',
      cookie: adminCookie,
      sameOrigin: true,
      body: {
        display_name: 'Bob',
        google_email: 'Bob@Gmail.com',
        rotate_web_token: true,
      },
    });
    expect(bobRes.status).toBe(200);
    const bobData = (await bobRes.json()) as {
      member: { user_id: string; google_email: string; effective_share_pct: number };
      web_login_url: string;
    };
    expect(bobData.member.user_id).toMatch(/^usr_[0-9a-f]{8}$/);
    expect(bobData.member.google_email).toBe('bob@gmail.com');
    expect(bobData.member.effective_share_pct).toBe(50);
    expect(bobData.web_login_url).toContain('/#token=');

    // Duplicate google_email in same group -> 409 conflict
    const dupRes = await req(`/v1/admin/members?group_id=${group.group_id}`, {
      method: 'POST',
      cookie: adminCookie,
      sameOrigin: true,
      body: { display_name: 'Bob2', google_email: 'bob@gmail.com' },
    });
    expect(dupRes.status).toBe(409);

    // Fetch admin overview -> normalized shares must sum to 100%, NEVER 125%
    const ov1 = (await (
      await req(`/v1/admin/overview?group_id=${group.group_id}`, { cookie: adminCookie })
    ).json()) as {
      members: Array<{ user_id: string; display_name: string; effective_share_pct: number }>;
    };
    expect(ov1.members).toHaveLength(2);
    const sum1 = ov1.members.reduce((acc, m) => acc + m.effective_share_pct, 0);
    expect(sum1).toBe(100);

    const meUserId = ov1.members.find((m) => m.display_name === 'Me')!.user_id;
    const bobUserId = bobData.member.user_id;

    // Custom shares: reject sum != 100%
    const badShares = await req(`/v1/admin/groups/${group.group_id}/shares`, {
      method: 'PUT',
      cookie: adminCookie,
      sameOrigin: true,
      body: {
        mode: 'custom',
        shares: [
          { user_id: meUserId, percent: 100 },
          { user_id: bobUserId, percent: 25 },
        ],
      },
    });
    expect(badShares.status).toBe(400);

    // Custom shares: accept 70% / 30%
    const goodShares = await req(`/v1/admin/groups/${group.group_id}/shares`, {
      method: 'PUT',
      cookie: adminCookie,
      sameOrigin: true,
      body: {
        mode: 'custom',
        shares: [
          { user_id: meUserId, percent: 70 },
          { user_id: bobUserId, percent: 30 },
        ],
      },
    });
    expect(goodShares.status).toBe(200);
    const savedShares = (await goodShares.json()) as {
      share_mode: string;
      members: Array<{ user_id: string; effective_share_pct: number }>;
    };
    expect(savedShares.share_mode).toBe('custom');
    expect(savedShares.members.find((m) => m.user_id === meUserId)?.effective_share_pct).toBe(70);
    expect(savedShares.members.find((m) => m.user_id === bobUserId)?.effective_share_pct).toBe(30);

    // Member self-service flow: Bob logs in via his single web_login_url
    const bobToken = bobData.web_login_url.split('#token=')[1]!;
    const bobLogin = await req('/v1/auth/session', {
      method: 'POST',
      body: { token: bobToken },
      sameOrigin: true,
    });
    expect(bobLogin.status).toBe(200);
    const bobCookie = extractSessionCookie(bobLogin);

    // Bob's /v1/groups includes his profile (display_name + google_email), share_mode, and is_operator=false (no group_timezone)
    const bobGroups = (await (await req('/v1/groups', { cookie: bobCookie })).json()) as {
      is_operator: boolean;
      groups: Array<{ group_id: string; group_timezone?: string; share_mode?: string }>;
      me: { display_name: string; google_email: string };
    };
    expect(bobGroups.is_operator).toBe(false);
    expect(bobGroups.groups[0]?.group_timezone).toBeUndefined();
    expect(bobGroups.groups[0]?.share_mode).toBe('custom');
    expect(bobGroups.me.display_name).toBe('Bob');
    expect(bobGroups.me.google_email).toBe('bob@gmail.com');

    // Bob's dashboard advisory_markdown MUST contain zero emojis!
    const bobDash = (await (
      await req(`/v1/dashboard?group_id=${group.group_id}`, { cookie: bobCookie })
    ).json()) as {
      state: { advisory_markdown: string };
    };
    expect(bobDash.state.advisory_markdown).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);

    // Bob mints his own 10-min enroll code via POST /v1/me/enroll-code
    const meEnroll = await req('/v1/me/enroll-code', {
      method: 'POST',
      cookie: bobCookie,
      sameOrigin: true,
    });
    expect(meEnroll.status).toBe(200);
    const meCodeData = (await meEnroll.json()) as { enroll_code: string; google_email: string };
    expect(meCodeData.google_email).toBe('bob@gmail.com');

    // CLI enrolls with ONLY enroll_code (no group_id needed!) and receives google_email + group_name
    const enrollRes = await req('/v1/enroll', {
      method: 'POST',
      body: {
        enroll_code: meCodeData.enroll_code,
        device_id: 'bob-mbp',
        os: 'macos',
        agent_version: '2.1.0',
      },
    });
    expect(enrollRes.status).toBe(200);
    const enrolled = (await enrollRes.json()) as {
      group_id: string;
      group_name: string;
      google_email: string;
      device_token: string;
    };
    expect(enrolled.group_id).toBe(group.group_id);
    expect(enrolled.group_name).toBe('Home Ultra');
    expect(enrolled.google_email).toBe('bob@gmail.com');

    // Bob lists, renames, and unbinds his own device
    const myDevs1 = (await (await req('/v1/me/devices', { cookie: bobCookie })).json()) as {
      devices: Array<{ device_id: string; device_name: string | null }>;
    };
    expect(myDevs1.devices).toHaveLength(1);

    const renRes = await req('/v1/me/devices/bob-mbp', {
      method: 'PATCH',
      cookie: bobCookie,
      sameOrigin: true,
      body: { device_name: 'Bob 的主力 MacBook' },
    });
    expect(renRes.status).toBe(200);

    const myDevs2 = (await (await req('/v1/me/devices', { cookie: bobCookie })).json()) as {
      devices: Array<{ device_id: string; device_name: string | null }>;
    };
    expect(myDevs2.devices[0]?.device_name).toBe('Bob 的主力 MacBook');

    const unbindRes = await req('/v1/me/devices/bob-mbp', {
      method: 'DELETE',
      cookie: bobCookie,
      sameOrigin: true,
    });
    expect(unbindRes.status).toBe(200);

    // Same user (Bob) re-enrolling his OWN previously-revoked device_id MUST succeed (no 409!)
    const meEnroll2 = await req('/v1/me/enroll-code', {
      method: 'POST',
      cookie: bobCookie,
      sameOrigin: true,
    });
    const meCode2 = ((await meEnroll2.json()) as { enroll_code: string }).enroll_code;
    const reEnrollRes = await req('/v1/enroll', {
      method: 'POST',
      body: {
        enroll_code: meCode2,
        device_id: 'bob-mbp',
        os: 'macos',
        agent_version: '2.1.0',
      },
    });
    expect(reEnrollRes.status).toBe(200);
    const reEnrolled = (await reEnrollRes.json()) as { device_token: string };

    // GET /v1/state returns X-Fairshare-Member-Email header for automatic CLI email sync!
    const stateRes = await req('/v1/state', { bearer: reEnrolled.device_token });
    expect(stateRes.status).toBe(200);
    expect(stateRes.headers.get('x-fairshare-member-email')).toBe('bob@gmail.com');

    // Different user (Me) trying to claim Bob's device_id -> 409 showing human-readable group name!
    const meAdminCode = await req(
      `/v1/admin/members/${meUserId}/enroll-code?group_id=${group.group_id}`,
      {
        method: 'POST',
        cookie: adminCookie,
        sameOrigin: true,
      },
    );
    const meAdminCodeStr = ((await meAdminCode.json()) as { enroll_code: string }).enroll_code;
    const hijackRes = await req('/v1/enroll', {
      method: 'POST',
      body: {
        enroll_code: meAdminCodeStr,
        device_id: 'bob-mbp',
        os: 'macos',
        agent_version: '2.1.0',
      },
    });
    expect(hijackRes.status).toBe(409);
    const hijackJson = (await hijackRes.json()) as { message: string };
    expect(hijackJson.message).toContain('Home Ultra');
    expect(hijackJson.message).not.toContain(group.group_id);

    // Admin revokes Bob's web link -> Bob's cookie is immediately invalidated
    const revokeLink = await req(
      `/v1/admin/members/${bobUserId}/web-link?group_id=${group.group_id}`,
      {
        method: 'DELETE',
        cookie: adminCookie,
        sameOrigin: true,
      },
    );
    expect(revokeLink.status).toBe(204);
    const bobAfterRevoke = await req('/v1/groups', { cookie: bobCookie });
    expect(bobAfterRevoke.status).toBe(401);

    // Admin deletes Bob (0 usage events -> hard deleted cleanly)
    const delBob = await req(`/v1/admin/members/${bobUserId}?group_id=${group.group_id}`, {
      method: 'DELETE',
      cookie: adminCookie,
      sameOrigin: true,
    });
    expect(delBob.status).toBe(200);
    const delBobJson = (await delBob.json()) as { deleted: boolean };
    expect(delBobJson.deleted).toBe(true);
  });

  it('7d-only end-of-cycle surplus sharing (default OFF, 5h never opens) + direct webhook/bot URL config', async () => {
    const webhooks: Array<{ url: string; body: unknown }> = [];
    const db = new SqliteD1Mock();
    const now = new Date('2026-12-08T12:00:00Z');
    const app = createApp({
      now: () => now,
      fetchImpl: async (input, init) => {
        webhooks.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response('ok', { status: 200 });
      },
    });
    const env: Env = { DB: db, ADMIN_TOKENS: ADMIN_TOKEN };

    async function call(path: string, opts: { method?: string; body?: unknown } = {}) {
      const headers = new Headers({
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        'Content-Type': 'application/json',
      });
      return app.fetch(
        new Request(`https://hub.example.test${path}`, {
          method: opts.method ?? 'GET',
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
        env,
      );
    }

    const createRes = await call('/v1/admin/groups', {
      method: 'POST',
      body: {
        name: 'Direct Notify & 7d Share',
        plan_tier: 'ultra_20x',
        initial_member: { display_name: 'Me', google_email: 'me@gmail.com' },
      },
    });
    expect(createRes.status).toBe(201);
    const { group } = (await createRes.json()) as { group: { group_id: string } };

    // Seed official windows: 5h resets in 10 minutes, 7d resets in 10 hours
    await db
      .prepare(
        `UPDATE quota_windows
         SET remaining_pct = 50.0, reset_at = ?, observed_at = ?
         WHERE group_id = ? AND pool_id = 'gemini' AND window_type = '5h'`,
      )
      .bind('2026-12-08T12:10:00Z', '2026-12-08T11:55:00Z', group.group_id)
      .run();
    await db
      .prepare(
        `UPDATE quota_windows
         SET remaining_pct = 40.0, reset_at = ?, observed_at = ?
         WHERE group_id = ? AND pool_id = 'gemini' AND window_type = '7d'`,
      )
      .bind('2026-12-08T22:00:00Z', '2026-12-08T11:55:00Z', group.group_id)
      .run();

    // 1. Default OFF: neither 5h nor 7d opens surplus sharing
    const dashOff = (await (await call(`/v1/dashboard?group_id=${group.group_id}`)).json()) as {
      state: {
        pools: {
          gemini: { w5h: { tail_borrow_open: boolean }; w7d: { tail_borrow_open: boolean } };
        };
      };
    };
    expect(dashOff.state.pools.gemini.w5h.tail_borrow_open).toBe(false);
    expect(dashOff.state.pools.gemini.w7d.tail_borrow_open).toBe(false);

    // 2. Enable 7d surplus sharing with 8h window (10h left -> still false)
    const patch8h = await call(`/v1/admin/groups/${group.group_id}`, {
      method: 'PATCH',
      body: { fairness: { tail_7d_enabled: true, tail_7d_hours: 8 } },
    });
    expect(patch8h.status).toBe(200);
    const dash8h = (await (await call(`/v1/dashboard?group_id=${group.group_id}`)).json()) as {
      state: {
        pools: {
          gemini: { w5h: { tail_borrow_open: boolean }; w7d: { tail_borrow_open: boolean } };
        };
      };
    };
    expect(dash8h.state.pools.gemini.w5h.tail_borrow_open).toBe(false);
    expect(dash8h.state.pools.gemini.w7d.tail_borrow_open).toBe(false);

    // 3. Raise 7d window to 12h (10h left -> 7d opens, 5h STILL false!)
    const patch12h = await call(`/v1/admin/groups/${group.group_id}`, {
      method: 'PATCH',
      body: { fairness: { tail_7d_enabled: true, tail_7d_hours: 12 } },
    });
    expect(patch12h.status).toBe(200);
    const dash12h = (await (await call(`/v1/dashboard?group_id=${group.group_id}`)).json()) as {
      state: {
        pools: {
          gemini: { w5h: { tail_borrow_open: boolean }; w7d: { tail_borrow_open: boolean } };
        };
      };
    };
    expect(dash12h.state.pools.gemini.w5h.tail_borrow_open).toBe(false);
    expect(dash12h.state.pools.gemini.w7d.tail_borrow_open).toBe(true);

    // 4. Reject non-HTTPS / localhost webhook URLs
    const badUrl = await call(`/v1/admin/groups/${group.group_id}`, {
      method: 'PATCH',
      body: {
        notifiers: {
          wecom_webhook: { enabled: true, webhook_url: 'http://127.0.0.1/hook' },
        },
      },
    });
    expect(badUrl.status).toBe(400);

    // 5. Direct webhook URLs & Telegram bot_token work with zero env vars!
    const directSave = await call(`/v1/admin/groups/${group.group_id}`, {
      method: 'PATCH',
      body: {
        notifiers: {
          wecom_webhook: {
            enabled: true,
            webhook_url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc',
          },
          feishu_webhook: {
            enabled: true,
            webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/xyz',
            signing_secret: 'my-secret',
          },
          telegram_bot: {
            enabled: true,
            bot_token: '123456:DIRECT_TOKEN',
            chat_id: '-100777888',
          },
          generic_webhook: {
            enabled: true,
            url: 'https://hooks.example.org/fairshare',
          },
        },
      },
    });
    expect(directSave.status).toBe(200);

    const testNotify = await call(`/v1/admin/notify-test?group_id=${group.group_id}`, {
      method: 'POST',
    });
    expect(testNotify.status).toBe(200);
    const notifyJson = (await testNotify.json()) as {
      results: Array<{ channel: string; ok: boolean; error: string | null }>;
    };
    expect(notifyJson.results).toHaveLength(4);
    expect(notifyJson.results.every((r) => r.ok && r.error === null)).toBe(true);
    expect(webhooks.map((w) => w.url).sort()).toEqual(
      [
        'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc',
        'https://open.feishu.cn/open-apis/bot/v2/hook/xyz',
        'https://api.telegram.org/bot123456:DIRECT_TOKEN/sendMessage',
        'https://hooks.example.org/fairshare',
      ].sort(),
    );
  });

  it('enforces Google Family Group 6-seat model (paused manager + 5 invited members = 20% each, seat limits, removal frees seat, 0-admin group)', async () => {
    expect(MAX_FAMILY_MEMBERS).toBe(6);
    expect(MAX_INVITED_MEMBERS).toBe(5);
    const { db, req } = makeHarness();

    // (a) Create group with initial_member status: 'paused' -> role='admin', status='paused', share_weight=0
    const g1Res = await req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: {
        group_id: 'grp-fam-paused',
        name: 'Paused Manager Family',
        plan_tier: 'ultra_20x',
        initial_member: {
          user_id: 'mgr',
          display_name: '组长（不参与）',
          google_email: 'mgr@gmail.com',
          status: 'paused',
        },
      },
    });
    expect(g1Res.status).toBe(201);

    const ovInit = (await (
      await req('/v1/admin/overview?group_id=grp-fam-paused', { bearer: ADMIN_TOKEN })
    ).json()) as {
      members: Array<{
        user_id: string;
        role: string;
        status: string;
        share_weight: number;
        effective_share_pct: number;
      }>;
    };
    expect(ovInit.members).toEqual([
      expect.objectContaining({
        user_id: 'mgr',
        role: 'admin',
        status: 'paused',
        share_weight: 0,
        effective_share_pct: 0,
      }),
    ]);

    // Add 5 active invited members -> each gets effective_share_pct = 20
    for (let i = 1; i <= 5; i++) {
      const addRes = await req('/v1/admin/members?group_id=grp-fam-paused', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: {
          user_id: `inv${i}`,
          display_name: `Invited ${i}`,
          role: 'member',
        },
      });
      expect(addRes.status).toBe(200);
    }

    const ovFull = (await (
      await req('/v1/admin/overview?group_id=grp-fam-paused', { bearer: ADMIN_TOKEN })
    ).json()) as {
      members: Array<{
        user_id: string;
        role: string;
        status: string;
        effective_share_pct: number;
      }>;
    };
    expect(ovFull.members).toHaveLength(6);
    for (let i = 1; i <= 5; i++) {
      expect(ovFull.members.find((m) => m.user_id === `inv${i}`)?.effective_share_pct).toBe(20);
    }
    expect(ovFull.members.find((m) => m.user_id === 'mgr')?.effective_share_pct).toBe(0);

    // Dashboard still resolves targetUserId to paused manager and shows all 6 rows cleanly
    const dashPausedMgr = (await (
      await req('/v1/dashboard?group_id=grp-fam-paused', { bearer: ADMIN_TOKEN })
    ).json()) as {
      state: {
        user_id: string;
        pools: {
          gemini: {
            w5h: { remaining_reason: string; status: string };
            w7d: { remaining_reason: string; status: string };
          };
        };
      };
      member_rows: { gemini: Array<{ user_id: string; w7d: { user_fair_share_pct: number } }> };
    };
    expect(dashPausedMgr.state.user_id).toBe('mgr');
    expect(dashPausedMgr.state.pools.gemini.w5h.remaining_reason).toBe('paused_or_zero_weight');
    expect(dashPausedMgr.state.pools.gemini.w5h.status).toBe('N_A');
    expect(dashPausedMgr.state.pools.gemini.w7d.remaining_reason).toBe('paused_or_zero_weight');
    expect(dashPausedMgr.member_rows.gemini).toHaveLength(6);
    expect(
      dashPausedMgr.member_rows.gemini.find((r) => r.user_id === 'inv1')?.w7d.user_fair_share_pct,
    ).toBe(20);

    // 6th invited member rejected with 400 family_seat_limit_reached
    const sixthMemberRes = await req('/v1/admin/members?group_id=grp-fam-paused', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: {
        user_id: 'inv6',
        display_name: 'Invited 6',
        role: 'member',
      },
    });
    expect(sixthMemberRes.status).toBe(400);
    expect(await sixthMemberRes.json()).toMatchObject({ error: 'family_seat_limit_reached' });

    // Direct demotion of admin to member without transfer is rejected (400 protected_admin_removal)
    const demoteAtLimitRes = await req('/v1/admin/members/mgr?group_id=grp-fam-paused', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { role: 'member' },
    });
    expect(demoteAtLimitRes.status).toBe(400);
    expect(await demoteAtLimitRes.json()).toMatchObject({ error: 'protected_admin_removal' });

    // Promoting an existing invited member to admin in a full 6-seat group succeeds (stays 1 admin + 5 members)
    const promoteExistingRes = await req('/v1/admin/members/inv1?group_id=grp-fam-paused', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { role: 'admin' },
    });
    expect(promoteExistingRes.status).toBe(200);
    // Restore mgr back to admin
    expect(
      (
        await req('/v1/admin/members/mgr?group_id=grp-fam-paused', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: { role: 'admin' },
        })
      ).status,
    ).toBe(200);

    // (c) Removing 1 of the 5 invited members frees a seat for a replacement 5th invited member
    const removeInv5 = await req('/v1/admin/members/inv5?group_id=grp-fam-paused', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { status: 'removed' },
    });
    expect(removeInv5.status).toBe(200);
    const replacementRes = await req('/v1/admin/members?group_id=grp-fam-paused', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: {
        user_id: 'inv6',
        display_name: 'Invited 6 Replacement',
        role: 'member',
      },
    });
    expect(replacementRes.status).toBe(200);

    // Reactivating removed inv5 when 5 invited seats are filled is rejected (400 family_seat_limit_reached)
    const reactivateInv5 = await req('/v1/admin/members/inv5?group_id=grp-fam-paused', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { status: 'active' },
    });
    expect(reactivateInv5.status).toBe(400);
    expect(await reactivateInv5.json()).toMatchObject({ error: 'family_seat_limit_reached' });

    // (b) Legacy 0-admin group seeded directly via SQL returns clean empty_members dashboard,
    // allows at most 5 role='member', rejects 6th member, allows 1 admin repair, and rejects 7th member
    await db.batch(
      buildInitGroupStatements(
        db,
        'grp-no-admin',
        'Zero Admin Family',
        'pro_1x',
        '2026-12-08T08:00:00Z',
      ),
    );
    const dashEmpty = await req('/v1/dashboard?group_id=grp-no-admin', { bearer: ADMIN_TOKEN });
    expect(dashEmpty.status).toBe(200);
    expect(await dashEmpty.json()).toMatchObject({ empty_members: true, state: null });

    for (let i = 1; i <= 5; i++) {
      expect(
        (
          await req('/v1/admin/members?group_id=grp-no-admin', {
            method: 'POST',
            bearer: ADMIN_TOKEN,
            body: { user_id: `u${i}`, display_name: `User ${i}`, role: 'member' },
          })
        ).status,
      ).toBe(200);
    }

    const sixthNoAdminMember = await req('/v1/admin/members?group_id=grp-no-admin', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: { user_id: 'u6', display_name: 'User 6', role: 'member' },
    });
    expect(sixthNoAdminMember.status).toBe(400);
    expect(await sixthNoAdminMember.json()).toMatchObject({ error: 'family_seat_limit_reached' });

    // Adding 1 admin in that 6th slot succeeds
    const addAdmin6 = await req('/v1/admin/members?group_id=grp-no-admin', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: { user_id: 'boss', display_name: 'Boss', role: 'admin' },
    });
    expect(addAdmin6.status).toBe(200);

    // Adding a brand-new 7th member (even as admin!) is rejected
    const seventhAdmin = await req('/v1/admin/members?group_id=grp-no-admin', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: { user_id: 'boss2', display_name: 'Boss 2', role: 'admin' },
    });
    expect(seventhAdmin.status).toBe(400);
    expect(await seventhAdmin.json()).toMatchObject({ error: 'family_seat_limit_reached' });
  });

  it('allows Family Manager to pause as sole member, preserves /v1/dashboard & /v1/state target, and unpauses cleanly', async () => {
    const { req } = makeHarness();

    const gRes = await req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: {
        group_id: 'grp-sole-mgr',
        name: 'Sole Manager Family',
        plan_tier: 'ultra_20x',
        initial_member: { user_id: 'boss', display_name: 'Boss', role: 'admin' },
      },
    });
    expect(gRes.status).toBe(201);

    // Manager pauses as sole member -> 200, share_weight=0
    const pauseRes = await req('/v1/admin/members/boss?group_id=grp-sole-mgr', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { status: 'paused' },
    });
    expect(pauseRes.status).toBe(200);
    expect(await pauseRes.json()).toMatchObject({
      member: { user_id: 'boss', role: 'admin', status: 'paused', share_weight: 0 },
    });

    // Regular member CANNOT pause if they are sole active member
    const addRegular = await req('/v1/admin/members?group_id=grp-sole-mgr', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: { user_id: 'kid', display_name: 'Kid', role: 'member' },
    });
    expect(addRegular.status).toBe(200);
    const pauseKid = await req('/v1/admin/members/kid?group_id=grp-sole-mgr', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { status: 'paused' },
    });
    expect(pauseKid.status).toBe(400);
    expect(await pauseKid.json()).toMatchObject({ error: 'bad_request' });

    // Remove kid so boss is once again sole paused member
    expect(
      (
        await req('/v1/admin/members/kid?group_id=grp-sole-mgr', {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(200);

    // /v1/dashboard and /v1/state resolve to boss with paused_or_zero_weight
    const dashRes = await req('/v1/dashboard?group_id=grp-sole-mgr', { bearer: ADMIN_TOKEN });
    expect(dashRes.status).toBe(200);
    expect(await dashRes.json()).toMatchObject({
      state: {
        user_id: 'boss',
        status: 'N_A',
        pools: {
          gemini: {
            w5h: { remaining_reason: 'paused_or_zero_weight', status: 'N_A' },
            w7d: { remaining_reason: 'paused_or_zero_weight', status: 'N_A' },
          },
        },
      },
    });

    const stateRes = await req('/v1/state?group_id=grp-sole-mgr', { bearer: ADMIN_TOKEN });
    expect(stateRes.status).toBe(200);
    expect(await stateRes.json()).toMatchObject({
      user_id: 'boss',
      status: 'N_A',
    });

    // Even in custom share_mode with 0 other active weighted members, unpausing boss restores share_weight = 1.0
    expect(
      (
        await req('/v1/admin/groups/grp-sole-mgr', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: { share_mode: 'custom' },
        })
      ).status,
    ).toBe(200);

    const unpauseRes = await req('/v1/admin/members/boss?group_id=grp-sole-mgr', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { status: 'active' },
    });
    expect(unpauseRes.status).toBe(200);
    expect(await unpauseRes.json()).toMatchObject({
      member: {
        user_id: 'boss',
        status: 'active',
        share_weight: 1.0,
        effective_share_pct: 100,
      },
    });
  });

  it('P1-2/P2-2/P2-3: custom-mode reactivation assigns proportional weight, paused/removed weights normalize to 0, and 0-active-member edits/mode switch succeed', async () => {
    const { db, req } = makeHarness();

    expect(
      (
        await req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: {
            group_id: 'grp-p12',
            name: 'Custom Reactivation',
            plan_tier: 'ultra_20x',
            initial_member: { user_id: 'mgr', display_name: 'Mgr', role: 'admin' },
          },
        })
      ).status,
    ).toBe(201);

    expect(
      (
        await req('/v1/admin/members?group_id=grp-p12', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: { user_id: 'bob', display_name: 'Bob', role: 'member' },
        })
      ).status,
    ).toBe(200);

    // Save 40% / 60% custom shares
    expect(
      (
        await req('/v1/admin/groups/grp-p12/shares', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: {
            mode: 'custom',
            shares: [
              { user_id: 'mgr', percent: 40 },
              { user_id: 'bob', percent: 60 },
            ],
          },
        })
      ).status,
    ).toBe(200);

    // P2-2: Pausing with explicit positive share_weight still normalizes stored share_weight to 0
    const pauseMgr = await req('/v1/admin/members/mgr?group_id=grp-p12', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { status: 'paused', share_weight: 0.8 },
    });
    expect(pauseMgr.status).toBe(200);
    expect(await pauseMgr.json()).toMatchObject({
      member: { user_id: 'mgr', status: 'paused', share_weight: 0, effective_share_pct: 0 },
    });
    const mgrPausedRow = db.sqlite
      .prepare(`SELECT share_weight FROM members WHERE group_id = 'grp-p12' AND user_id = 'mgr'`)
      .get() as { share_weight: number };
    expect(mgrPausedRow.share_weight).toBe(0);

    // P2-2: POST with status='paused' and positive share_weight=0.8 stores share_weight=0
    const postPausedCarol = await req('/v1/admin/members?group_id=grp-p12', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: {
        user_id: 'carol',
        display_name: 'Carol',
        role: 'member',
        status: 'paused',
        share_weight: 0.8,
      },
    });
    expect(postPausedCarol.status).toBe(200);
    expect(await postPausedCarol.json()).toMatchObject({
      member: { user_id: 'carol', status: 'paused', share_weight: 0 },
    });

    // P1-2: Reactivating manager in custom mode without share_weight assigns proportional weight (0.6 -> 50%/50%)
    const reactivateMgr = await req('/v1/admin/members/mgr?group_id=grp-p12', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { status: 'active' },
    });
    expect(reactivateMgr.status).toBe(200);
    expect(await reactivateMgr.json()).toMatchObject({
      member: {
        user_id: 'mgr',
        status: 'active',
        share_weight: 0.6,
        effective_share_pct: 50,
      },
    });

    // P1-2: Reactivating paused invitee via POST upsert without share_weight also assigns proportional weight (0.6 -> 33.33%)
    const reactivateCarolPost = await req('/v1/admin/members?group_id=grp-p12', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: { user_id: 'carol', display_name: 'Carol', status: 'active' },
    });
    expect(reactivateCarolPost.status).toBe(200);
    expect(await reactivateCarolPost.json()).toMatchObject({
      member: {
        user_id: 'carol',
        status: 'active',
        share_weight: 0.6,
        effective_share_pct: 33.33,
      },
    });

    // Remove Carol, pause Bob, then pause Manager -> 0 active members
    expect(
      (
        await req('/v1/admin/members/carol?group_id=grp-p12', {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req('/v1/admin/members/bob?group_id=grp-p12', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: { status: 'paused' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req('/v1/admin/members/mgr?group_id=grp-p12', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: { status: 'paused' },
        })
      ).status,
    ).toBe(200);

    // P2-3: With 0 active members, renaming paused invitee succeeds (200)
    const renamePausedBob = await req('/v1/admin/members/bob?group_id=grp-p12', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: { display_name: 'Bob Vacation' },
    });
    expect(renamePausedBob.status).toBe(200);
    expect(await renamePausedBob.json()).toMatchObject({
      member: { user_id: 'bob', display_name: 'Bob Vacation', status: 'paused', share_weight: 0 },
    });

    // P2-3: Switching share_mode to equal and back to custom with 0 active members succeeds (200)
    expect(
      (
        await req('/v1/admin/groups/grp-p12/shares', {
          method: 'PUT',
          bearer: ADMIN_TOKEN,
          body: { mode: 'equal' },
        })
      ).status,
    ).toBe(200);
    const saveEmptyCustom = await req('/v1/admin/groups/grp-p12/shares', {
      method: 'PUT',
      bearer: ADMIN_TOKEN,
      body: { mode: 'custom', shares: [] },
    });
    expect(saveEmptyCustom.status).toBe(200);
    expect(await saveEmptyCustom.json()).toMatchObject({ share_mode: 'custom' });
  });

  it('P2-4: invalidates pre-deploy state_cache without admin_lookup_version=2 and recomputes paused admin target', async () => {
    const { db, req } = makeHarness();

    expect(
      (
        await req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: {
            group_id: 'grp-p24',
            name: 'Cache Upgrade Group',
            plan_tier: 'pro_1x',
            initial_member: { user_id: 'mgr', display_name: 'Manager', status: 'paused' },
          },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await req('/v1/admin/members?group_id=grp-p24', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: { user_id: 'bob', display_name: 'Bob', role: 'member' },
        })
      ).status,
    ).toBe(200);

    // Warm state_cache cleanly
    const warmState = await req('/v1/state?group_id=grp-p24', { bearer: ADMIN_TOKEN });
    expect(warmState.status).toBe(200);
    expect(await warmState.json()).toMatchObject({ user_id: 'mgr' });

    const kvRow = db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'grp-p24' AND key = 'state_cache'`,
      )
      .get() as { value_json: string };
    const cached = JSON.parse(kvRow.value_json) as Record<string, unknown>;
    expect(cached.admin_lookup_version).toBe(STATE_CACHE_ADMIN_LOOKUP_VERSION);
    expect(cached.admin_user_id).toBe('mgr');

    // Simulate pre-deploy stale cache: admin_user_id = null, missing admin_lookup_version, valid_until in future
    delete cached.admin_lookup_version;
    cached.admin_user_id = null;
    cached.valid_until = '2026-12-09T00:00:00Z';
    db.sqlite
      .prepare(
        `UPDATE config_kv SET value_json = ? WHERE group_id = 'grp-p24' AND key = 'state_cache'`,
      )
      .run(JSON.stringify(cached));

    // Read must treat stale cache as a miss, recompute admin_user_id='mgr', and tag current admin_lookup_version
    const stateAfter = await req('/v1/state?group_id=grp-p24', { bearer: ADMIN_TOKEN });
    expect(stateAfter.status).toBe(200);
    expect(await stateAfter.json()).toMatchObject({ user_id: 'mgr' });

    const kvAfter = db.sqlite
      .prepare(
        `SELECT value_json FROM config_kv WHERE group_id = 'grp-p24' AND key = 'state_cache'`,
      )
      .get() as { value_json: string };
    expect(JSON.parse(kvAfter.value_json)).toMatchObject({
      admin_user_id: 'mgr',
      admin_lookup_version: STATE_CACHE_ADMIN_LOOKUP_VERSION,
    });
  });
});
