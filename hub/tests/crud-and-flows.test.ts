import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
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

    // 1. Operator logs in on empty DB (0 groups)
    const loginRes = await req('/v1/auth/session', {
      method: 'POST',
      body: { token: ADMIN_TOKEN },
      sameOrigin: true,
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);

    // 2. Global model rates work even with 0 groups
    const ratesGet = await req('/v1/admin/rates', { cookie });
    expect(ratesGet.status).toBe(200);
    const { model_rates } = (await ratesGet.json()) as { model_rates: Record<string, unknown> & { models: Record<string, unknown> } };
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

    // 3. Create group WITHOUT passing group_id (auto-generated) and WITHOUT initial_member
    const createRes = await req('/v1/admin/groups', {
      method: 'POST',
      cookie,
      sameOrigin: true,
      body: { name: '我家的 Ultra', plan_tier: 'ultra_20x', group_timezone: 'Asia/Shanghai' },
    });
    expect(createRes.status).toBe(201);
    const { group } = (await createRes.json()) as { group: { group_id: string; group_name: string } };
    expect(group.group_id).toMatch(/^grp_[0-9a-f]{10}$/);
    expect(group.group_name).toBe('我家的 Ultra');

    // 4. Empty-member group returns clean empty_members dashboard instead of 404
    const dashEmpty = await req(`/v1/dashboard?group_id=${group.group_id}`, { cookie });
    expect(dashEmpty.status).toBe(200);
    const dashBody = (await dashEmpty.json()) as { empty_members?: boolean; state: unknown };
    expect(dashBody.empty_members).toBe(true);
    expect(dashBody.state).toBeNull();

    // 5. Edit group name, plan_tier, timezone & archive
    const patchRes = await req(`/v1/admin/groups/${group.group_id}`, {
      method: 'PATCH',
      cookie,
      sameOrigin: true,
      body: { name: '家庭组升级版', plan_tier: 'pro_1x', group_timezone: 'Asia/Tokyo', status: 'archived' },
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { group: { group_name: string; plan_tier: string; status: string } };
    expect(patched.group.group_name).toBe('家庭组升级版');
    expect(patched.group.plan_tier).toBe('pro_1x');
    expect(patched.group.status).toBe('archived');

    // Active list hides archived, include_archived=1 reveals it
    const activeList = (await (await req('/v1/groups', { cookie })).json()) as { groups: unknown[] };
    expect(activeList.groups).toHaveLength(0);
    const allList = (await (await req('/v1/groups?include_archived=1', { cookie })).json()) as { groups: unknown[] };
    expect(allList.groups).toHaveLength(1);

    // 6. Permanently delete group cleanly (no FK conflict!)
    const delRes = await req(`/v1/admin/groups/${group.group_id}`, {
      method: 'DELETE',
      cookie,
      sameOrigin: true,
    });
    expect(delRes.status).toBe(204);

    const afterDel = (await (await req('/v1/groups?include_archived=1', { cookie })).json()) as { groups: unknown[] };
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
    const { group } = (await createRes.json()) as { group: { group_id: string; member_count: number } };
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
    const ov1 = (await (await req(`/v1/admin/overview?group_id=${group.group_id}`, { cookie: adminCookie })).json()) as {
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

    // Bob's /v1/groups includes his profile (display_name + google_email) and is_operator=false
    const bobGroups = (await (await req('/v1/groups', { cookie: bobCookie })).json()) as {
      is_operator: boolean;
      me: { display_name: string; google_email: string };
    };
    expect(bobGroups.is_operator).toBe(false);
    expect(bobGroups.me.display_name).toBe('Bob');
    expect(bobGroups.me.google_email).toBe('bob@gmail.com');

    // Bob's dashboard advisory_markdown MUST contain zero emojis!
    const bobDash = (await (await req(`/v1/dashboard?group_id=${group.group_id}`, { cookie: bobCookie })).json()) as {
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
    const meAdminCode = await req(`/v1/admin/members/${meUserId}/enroll-code?group_id=${group.group_id}`, {
      method: 'POST',
      cookie: adminCookie,
      sameOrigin: true,
    });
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
    const revokeLink = await req(`/v1/admin/members/${bobUserId}/web-link?group_id=${group.group_id}`, {
      method: 'DELETE',
      cookie: adminCookie,
      sameOrigin: true,
    });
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
});
