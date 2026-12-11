import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MeProfile, PersonRecord, PersonsListResponse } from '../src/types.js';
import {
  ADMIN_TOKEN,
  createServerTestHarness,
  makeEventId,
  insertTestSegment,
  SAME_ORIGIN_HEADERS,
  type ServerTestHarness,
} from './test-helpers.js';

describe('M2-A Global Persons, Person Emails, Active-Group Email Exclusivity & Single-Link Auth', () => {
  let h: ServerTestHarness;

  beforeEach(() => {
    h = createServerTestHarness({ nowIso: '2026-12-08T10:00:00Z' });
  });

  afterEach(() => {
    h.close();
  });

  async function loginSession(token: string): Promise<string> {
    const res = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(200);
    return res.headers.get('set-cookie')!.split(';')[0]!;
  }

  it('manages built-in operator naming lifecycle before and across multiple group creations', async () => {
    const opCookie = await loginSession(ADMIN_TOKEN);

    // 1. Fresh Hub with 0 groups: operator starts unnamed with default '管理员'
    const initProfRes = await h.req('/v1/me/profile', { cookie: opCookie });
    expect(initProfRes.status).toBe(200);
    expect((await initProfRes.json()) as MeProfile).toMatchObject({
      person_id: 'operator',
      display_name: '管理员',
      is_operator: true,
      operator_named: false,
      group_id: null,
      user_id: null,
    });

    // 2. First group creation auto-names operator when name_customized = 0
    const g1 = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'fam-1',
        name: 'Family 1',
        plan_tier: 'ultra_20x',
        initial_member: {
          user_id: 'op1',
          display_name: 'JoJo',
          google_email: 'jojo-1@gmail.com',
        },
      }),
    });
    expect(g1.status).toBe(201);

    const afterG1Prof = (await (
      await h.req('/v1/me/profile?group_id=fam-1', { cookie: opCookie })
    ).json()) as MeProfile;
    expect(afterG1Prof).toMatchObject({
      person_id: 'operator',
      display_name: 'JoJo',
      operator_named: true,
      google_email: 'jojo-1@gmail.com',
    });

    // 3. Second group creation WITHOUT display_name reuses operator's global nickname 'JoJo'
    const g2 = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'fam-2',
        name: 'Family 2',
        plan_tier: 'pro_1x',
        initial_member: {
          user_id: 'op2',
          google_email: 'jojo-2@gmail.com',
        },
      }),
    });
    expect(g2.status).toBe(201);

    // 4. Third group creation with a different display_name still keeps global 'JoJo' consistent
    const g3 = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'fam-3',
        name: 'Family 3',
        plan_tier: 'pro_1x',
        initial_member: {
          user_id: 'op3',
          display_name: 'IgnoredAlias',
          google_email: 'jojo-3@gmail.com',
        },
      }),
    });
    expect(g3.status).toBe(201);

    for (const gid of ['fam-1', 'fam-2', 'fam-3']) {
      const ov = (await (
        await h.req(`/v1/admin/overview?group_id=${gid}`, { bearer: ADMIN_TOKEN })
      ).json()) as { members: Array<{ display_name: string; person_id: string }> };
      expect(ov.members[0]).toMatchObject({ person_id: 'operator', display_name: 'JoJo' });
      // Warm state_cache on every group
      expect((await h.req(`/v1/state?group_id=${gid}`, { bearer: ADMIN_TOKEN })).status).toBe(200);
      expect(h.hasKv(gid, 'state_cache')).toBe(true);
    }

    // 5. Operator rename via PATCH /v1/me/profile updates ALL 3 groups & invalidates all 3 state_caches
    const renameRes = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: opCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ display_name: 'JoJo Boss' }),
    });
    expect(renameRes.status).toBe(200);
    expect((await renameRes.json()) as MeProfile).toMatchObject({
      person_id: 'operator',
      display_name: 'JoJo Boss',
      operator_named: true,
    });

    for (const gid of ['fam-1', 'fam-2', 'fam-3']) {
      expect(h.hasKv(gid, 'state_cache')).toBe(false);
      const ov = (await (
        await h.req(`/v1/admin/overview?group_id=${gid}`, { bearer: ADMIN_TOKEN })
      ).json()) as { members: Array<{ display_name: string }> };
      expect(ov.members[0]?.display_name).toBe('JoJo Boss');
    }

    // 6. Operator email vault automatically collected all 3 emails
    const personsBody = (await (
      await h.req('/v1/admin/persons', { bearer: ADMIN_TOKEN })
    ).json()) as PersonsListResponse;
    expect(personsBody.persons[0]).toMatchObject({
      person_id: 'operator',
      display_name: 'JoJo Boss',
      is_operator: true,
      has_web_link: false,
    });
    expect(personsBody.persons[0]!.emails.map((e) => e.email)).toEqual([
      'jojo-1@gmail.com',
      'jojo-2@gmail.com',
      'jojo-3@gmail.com',
    ]);
  });

  it('allows operator to set global display_name via PATCH /v1/me/profile before any group exists', async () => {
    const opCookie = await loginSession(ADMIN_TOKEN);
    const renameRes = await h.req('/v1/me/profile', {
      method: 'PATCH',
      cookie: opCookie,
      headers: SAME_ORIGIN_HEADERS,
      body: JSON.stringify({ display_name: 'Early Operator' }),
    });
    expect(renameRes.status).toBe(200);
    expect((await renameRes.json()) as MeProfile).toMatchObject({
      person_id: 'operator',
      display_name: 'Early Operator',
      operator_named: true,
    });

    const g1 = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'early-g1',
        name: 'Early Group',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'op' },
      }),
    });
    expect(g1.status).toBe(201);
    const ov = (await (
      await h.req('/v1/admin/overview?group_id=early-g1', { bearer: ADMIN_TOKEN })
    ).json()) as { members: Array<{ display_name: string }> };
    expect(ov.members[0]?.display_name).toBe('Early Operator');
  });

  it('enforces global persons CRUD, email vault rules, active-group email exclusivity, and archive/restore conflict checks', async () => {
    // 1. Create two groups
    for (const [gid, email] of [
      ['g-alpha', 'op-alpha@gmail.com'],
      ['g-beta', 'op-beta@gmail.com'],
    ] as const) {
      expect(
        (
          await h.req('/v1/admin/groups', {
            method: 'POST',
            bearer: ADMIN_TOKEN,
            body: JSON.stringify({
              group_id: gid,
              name: `Group ${gid}`,
              plan_tier: 'pro_1x',
              initial_member: { user_id: 'op', display_name: 'Owner', google_email: email },
            }),
          })
        ).status,
      ).toBe(201);
    }

    // Cannot create a 3rd group using an already-active email -> 409
    expect(
      (
        await h.req('/v1/admin/groups', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            group_id: 'g-conflict',
            name: 'Conflict',
            plan_tier: 'pro_1x',
            initial_member: { user_id: 'op', google_email: 'op-alpha@gmail.com' },
          }),
        })
      ).status,
    ).toBe(409);

    // 2. Create Person Alice with 2 emails via POST /v1/admin/persons
    const pAliceRes = await h.req('/v1/admin/persons', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        display_name: 'Alice',
        emails: ['Alice-1@Gmail.com', 'alice-2@gmail.com', 'alice-1@gmail.com'],
      }),
    });
    expect(pAliceRes.status).toBe(201);
    const pAliceBody = (await pAliceRes.json()) as {
      person: PersonRecord;
      web_login_url: string;
    };
    const aliceId = pAliceBody.person.person_id;
    expect(pAliceBody.person.display_name).toBe('Alice');
    expect(pAliceBody.person.has_web_link).toBe(true);
    expect(pAliceBody.web_login_url).toContain('/#token=');
    expect(pAliceBody.person.emails.map((e) => e.email)).toEqual([
      'alice-1@gmail.com',
      'alice-2@gmail.com',
    ]);

    // Duplicate email on another person -> 409
    expect(
      (
        await h.req('/v1/admin/persons', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            display_name: 'Bob',
            emails: ['alice-1@gmail.com'],
          }),
        })
      ).status,
    ).toBe(409);

    // Create Person Bob without web link
    const pBobRes = await h.req('/v1/admin/persons', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        display_name: 'Bob',
        emails: ['bob@gmail.com'],
        issue_web_link: false,
      }),
    });
    expect(pBobRes.status).toBe(201);
    const pBobBody = (await pBobRes.json()) as {
      person: PersonRecord;
      web_login_url: string | null;
    };
    const bobId = pBobBody.person.person_id;
    expect(pBobBody.person.has_web_link).toBe(false);
    expect(pBobBody.web_login_url).toBeNull();

    // Operator protections: cannot rotate operator link (400) or delete operator (400)
    expect(
      (
        await h.req('/v1/admin/persons/operator', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ rotate_web_token: true }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.req('/v1/admin/persons/operator', {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(400);

    // Cannot add operator as regular member -> 400
    expect(
      (
        await h.req('/v1/admin/members?group_id=g-alpha', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            person_id: 'operator',
            role: 'member',
          }),
        })
      ).status,
    ).toBe(400);

    // 3. Link Alice into g-alpha with alice-1@gmail.com (keeps existing web token untouched)
    const seat1Res = await h.req('/v1/admin/members?group_id=g-alpha', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice-a',
        person_id: aliceId,
        google_email: 'alice-1@gmail.com',
        role: 'member',
      }),
    });
    expect(seat1Res.status).toBe(200);
    const seat1Json = (await seat1Res.json()) as {
      member: { person_id: string; display_name: string; has_web_link: boolean };
      web_login_url: string | null;
    };
    expect(seat1Json.member).toMatchObject({
      person_id: aliceId,
      display_name: 'Alice',
      has_web_link: true,
    });
    expect(seat1Json.web_login_url).toBeNull();

    // Non-operator member session cannot access /v1/admin/persons -> 403
    const aliceCookie = await loginSession(pAliceBody.web_login_url.split('#token=')[1]!);
    expect((await h.req('/v1/admin/persons', { cookie: aliceCookie })).status).toBe(403);

    // Cannot add same person twice into same group -> 409
    expect(
      (
        await h.req('/v1/admin/members?group_id=g-alpha', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'alice-dup',
            person_id: aliceId,
            google_email: 'alice-2@gmail.com',
            role: 'member',
          }),
        })
      ).status,
    ).toBe(409);

    // Cannot bind Alice's active email alice-1@gmail.com into active g-beta -> 409
    expect(
      (
        await h.req('/v1/admin/members?group_id=g-beta', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'alice-b',
            person_id: aliceId,
            google_email: 'alice-1@gmail.com',
            role: 'member',
          }),
        })
      ).status,
    ).toBe(409);

    // Cannot bind Bob's email to Alice -> 409
    expect(
      (
        await h.req('/v1/admin/members?group_id=g-beta', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'alice-b',
            person_id: aliceId,
            google_email: 'bob@gmail.com',
            role: 'member',
          }),
        })
      ).status,
    ).toBe(409);

    // Cannot remove actively bound email alice-1@gmail.com from Alice's email vault -> 409
    expect(
      (
        await h.req(`/v1/admin/persons/${aliceId}`, {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ remove_emails: ['alice-1@gmail.com'] }),
        })
      ).status,
    ).toBe(409);

    // Can remove unbound email alice-2@gmail.com & add alice-3@gmail.com
    const patchEmailsRes = await h.req(`/v1/admin/persons/${aliceId}`, {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        add_emails: ['alice-3@gmail.com'],
        remove_emails: ['alice-2@gmail.com'],
      }),
    });
    expect(patchEmailsRes.status).toBe(200);
    const patchedAlice = ((await patchEmailsRes.json()) as { person: PersonRecord }).person;
    expect(patchedAlice.emails.map((e) => e.email)).toEqual([
      'alice-1@gmail.com',
      'alice-3@gmail.com',
    ]);
    expect(patchedAlice.emails[0]).toMatchObject({
      email: 'alice-1@gmail.com',
      active_group_id: 'g-alpha',
      active_user_id: 'alice-a',
      active_member_status: 'active',
    });
    expect(patchedAlice.emails[1]).toMatchObject({
      email: 'alice-3@gmail.com',
      active_group_id: null,
    });

    // 4. Archive g-alpha -> frees alice-1@gmail.com so Alice can bind it in g-beta!
    expect(
      (
        await h.req('/v1/admin/groups/g-alpha', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'archived' }),
        })
      ).status,
    ).toBe(200);

    const bindInBeta = await h.req('/v1/admin/members?group_id=g-beta', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        user_id: 'alice-b',
        person_id: aliceId,
        google_email: 'alice-1@gmail.com',
        role: 'member',
      }),
    });
    expect(bindInBeta.status).toBe(200);

    // 5. Restoring archived g-alpha while alice-1@gmail.com is active in g-beta -> 409 conflict naming the email!
    const restoreBlocked = await h.req('/v1/admin/groups/g-alpha', {
      method: 'PATCH',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ status: 'active' }),
    });
    expect(restoreBlocked.status).toBe(409);
    const restoreBlockedBody = (await restoreBlocked.json()) as { error: string; message: string };
    expect(restoreBlockedBody.error).toBe('conflict');
    expect(restoreBlockedBody.message).toContain('alice-1@gmail.com');

    // Reassign alice-b in g-beta to alice-3@gmail.com -> now restoring g-alpha succeeds!
    expect(
      (
        await h.req('/v1/admin/members/alice-b?group_id=g-beta', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ google_email: 'alice-3@gmail.com' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req('/v1/admin/groups/g-alpha', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'active' }),
        })
      ).status,
    ).toBe(200);

    // 6. Global nickname sync via PATCH /v1/admin/persons/:id AND PATCH /v1/admin/members/:id
    expect((await h.req('/v1/state?group_id=g-alpha', { bearer: ADMIN_TOKEN })).status).toBe(200);
    expect((await h.req('/v1/state?group_id=g-beta', { bearer: ADMIN_TOKEN })).status).toBe(200);

    expect(
      (
        await h.req(`/v1/admin/persons/${aliceId}`, {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ display_name: 'Alice Prime' }),
        })
      ).status,
    ).toBe(200);
    expect(h.hasKv('g-alpha', 'state_cache')).toBe(false);
    expect(h.hasKv('g-beta', 'state_cache')).toBe(false);

    for (const [gid, uid] of [
      ['g-alpha', 'alice-a'],
      ['g-beta', 'alice-b'],
    ] as const) {
      const ov = (await (
        await h.req(`/v1/admin/overview?group_id=${gid}`, { bearer: ADMIN_TOKEN })
      ).json()) as { members: Array<{ user_id: string; display_name: string }> };
      expect(ov.members.find((m) => m.user_id === uid)?.display_name).toBe('Alice Prime');
    }

    // Admin PATCH on member in g-alpha mirrors globally to g-beta & persons too!
    expect((await h.req('/v1/state?group_id=g-beta', { bearer: ADMIN_TOKEN })).status).toBe(200);
    expect(
      (
        await h.req('/v1/admin/members/alice-a?group_id=g-alpha', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ display_name: 'Alice Synced' }),
        })
      ).status,
    ).toBe(200);
    expect(h.hasKv('g-beta', 'state_cache')).toBe(false);
    const betaOv = (await (
      await h.req('/v1/admin/overview?group_id=g-beta', { bearer: ADMIN_TOKEN })
    ).json()) as { members: Array<{ user_id: string; display_name: string }> };
    expect(betaOv.members.find((m) => m.user_id === 'alice-b')?.display_name).toBe('Alice Synced');

    // 7. DELETE /v1/admin/persons/:id guards:
    // - Alice has active seats -> 409
    expect(
      (await h.req(`/v1/admin/persons/${aliceId}`, { method: 'DELETE', bearer: ADMIN_TOKEN }))
        .status,
    ).toBe(409);

    // - Bob has 0 seats -> 204 (cascades person_emails)
    expect(
      (await h.req(`/v1/admin/persons/${bobId}`, { method: 'DELETE', bearer: ADMIN_TOKEN })).status,
    ).toBe(204);
    expect(
      h.db.sqlite.prepare(`SELECT email FROM person_emails WHERE email = 'bob@gmail.com'`).get(),
    ).toBeUndefined();

    // - Person Carol with historical usage (soft-removed seat) -> DELETE blocked with 409!
    const carolRes = (await (
      await h.req('/v1/admin/members?group_id=g-alpha', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'carol',
          display_name: 'Carol',
          google_email: 'carol@gmail.com',
          issue_enroll_code: true,
        }),
      })
    ).json()) as { member: { person_id: string }; enroll_code: string };
    expect(
      (
        await h.req('/v1/enroll', {
          method: 'POST',
          body: JSON.stringify({
            enroll_code: carolRes.enroll_code,
            device_id: 'carol-mac',
            os: 'macos',
            agent_version: '2.1.0',
          }),
        })
      ).status,
    ).toBe(200);
    insertTestSegment(h.db, {
      groupId: 'g-alpha',
      userId: 'carol',
      deviceId: 'carol-mac',
      ingestedAt: '2026-12-08T10:00:00Z',
      events: [
        {
          eventId: makeEventId(901),
          eventTs: '2026-12-08T09:30:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.0,
          quotaUsd: 1.0,
        },
      ],
    });
    // Soft-remove Carol
    const carolDelSeat = await h.req('/v1/admin/members/carol?group_id=g-alpha', {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    expect(carolDelSeat.status).toBe(200);
    expect(await carolDelSeat.json()).toMatchObject({ deleted: false, status: 'removed' });
    // Deleting Carol person is STILL blocked (409) because historical usage & device exist
    expect(
      (
        await h.req(`/v1/admin/persons/${carolRes.member.person_id}`, {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(409);

    // - Person Dave with only a removed seat and 0 usage/devices -> DELETE cleans up removed seat & succeeds (204)
    const daveRes = (await (
      await h.req('/v1/admin/members?group_id=g-alpha', {
        method: 'POST',
        bearer: ADMIN_TOKEN,
        body: JSON.stringify({
          user_id: 'dave',
          display_name: 'Dave',
          google_email: 'dave@gmail.com',
        }),
      })
    ).json()) as { member: { person_id: string } };
    expect(
      (
        await h.req('/v1/admin/members/dave?group_id=g-alpha', {
          method: 'PATCH',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({ status: 'removed' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req(`/v1/admin/persons/${daveRes.member.person_id}`, {
          method: 'DELETE',
          bearer: ADMIN_TOKEN,
        })
      ).status,
    ).toBe(204);
  });

  it('revokes magic link when POST /v1/admin/groups assigns a person as initial_member admin unless they hold another active non-admin seat', async () => {
    // 1. Create Alice with a magic link
    const pAliceRes = await h.req('/v1/admin/persons', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        display_name: 'Alice',
        emails: ['alice-admin@gmail.com'],
      }),
    });
    expect(pAliceRes.status).toBe(201);
    const pAliceBody = (await pAliceRes.json()) as {
      person: PersonRecord;
      web_login_url: string;
    };
    const aliceId = pAliceBody.person.person_id;
    const aliceToken = pAliceBody.web_login_url.split('#token=')[1]!;
    expect(pAliceBody.person.has_web_link).toBe(true);

    // 2. Create a group assigning Alice as initial_member with role='admin'
    const g1Res = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'alice-owned-g1',
        name: 'Alice Owned Group',
        plan_tier: 'pro_1x',
        initial_member: {
          user_id: 'alice',
          person_id: aliceId,
          google_email: 'alice-admin@gmail.com',
          role: 'admin',
        },
      }),
    });
    expect(g1Res.status).toBe(201);

    // Verify GET /v1/admin/persons reports has_web_link === false
    const personsAfterG1 = (await (
      await h.req('/v1/admin/persons', { bearer: ADMIN_TOKEN })
    ).json()) as PersonsListResponse;
    const aliceRecord = personsAfterG1.persons.find((p) => p.person_id === aliceId);
    expect(aliceRecord?.has_web_link).toBe(false);

    // Verify Alice's old magic token fails with 401
    const loginOldRes = await h.req('/v1/auth/session', {
      method: 'POST',
      sameOrigin: true,
      body: JSON.stringify({ token: aliceToken }),
    });
    expect(loginOldRes.status).toBe(401);

    // 3. Now create Bob with a magic link and a non-admin seat in a base group first
    const baseGroupRes = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'base-group',
        name: 'Base Group',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'op', display_name: 'Owner' },
      }),
    });
    expect(baseGroupRes.status).toBe(201);

    const pBobRes = await h.req('/v1/admin/persons', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        display_name: 'Bob',
        emails: ['bob-member@gmail.com', 'bob-admin@gmail.com'],
      }),
    });
    expect(pBobRes.status).toBe(201);
    const pBobBody = (await pBobRes.json()) as {
      person: PersonRecord;
      web_login_url: string;
    };
    const bobId = pBobBody.person.person_id;
    const bobToken = pBobBody.web_login_url.split('#token=')[1]!;

    expect(
      (
        await h.req('/v1/admin/members?group_id=base-group', {
          method: 'POST',
          bearer: ADMIN_TOKEN,
          body: JSON.stringify({
            user_id: 'bob-m',
            person_id: bobId,
            google_email: 'bob-member@gmail.com',
            role: 'member',
          }),
        })
      ).status,
    ).toBe(200);

    // Bob logs in via his magic link before being made initial_member admin of a second group
    const bobCookie = await loginSession(bobToken);

    // Create a second group with Bob as initial_member (role: 'admin')
    const g2Res = await h.req('/v1/admin/groups', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({
        group_id: 'bob-owned-g2',
        name: 'Bob Owned Group',
        plan_tier: 'pro_1x',
        initial_member: {
          user_id: 'bob-a',
          person_id: bobId,
          google_email: 'bob-admin@gmail.com',
          role: 'admin',
        },
      }),
    });
    expect(g2Res.status).toBe(201);

    // Bob still holds a non-admin seat in base-group, so his magic link & session are preserved!
    const personsAfterG2 = (await (
      await h.req('/v1/admin/persons', { bearer: ADMIN_TOKEN })
    ).json()) as PersonsListResponse;
    const bobRecord = personsAfterG2.persons.find((p) => p.person_id === bobId);
    expect(bobRecord?.has_web_link).toBe(true);

    const bobMeRes = await h.req('/v1/me/profile', { cookie: bobCookie });
    expect(bobMeRes.status).toBe(200);
  });

  it('deletes a person with >= 15 removed usage-free seats in constant SQL count and still returns 409 when any removed seat has usage or device', async () => {
    const pRes = await h.req('/v1/admin/persons', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ display_name: 'ManySeats', issue_web_link: false }),
    });
    expect(pRes.status).toBe(201);
    const personId = ((await pRes.json()) as { person: PersonRecord }).person.person_id;

    // Seed 16 groups and 16 removed seats for this person without usage/devices
    const nowIso = '2026-12-08T10:00:00Z';
    for (let i = 1; i <= 16; i++) {
      const gid = `g-hist-${i}`;
      expect(
        (
          await h.req('/v1/admin/groups', {
            method: 'POST',
            bearer: ADMIN_TOKEN,
            body: JSON.stringify({
              group_id: gid,
              name: `Hist ${i}`,
              plan_tier: 'pro_1x',
              initial_member: { user_id: 'op', display_name: 'Owner' },
            }),
          })
        ).status,
      ).toBe(201);
      h.db.sqlite
        .prepare(
          `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
           VALUES (?, ?, ?, 'ManySeats', 'member', 'removed', 0.0, ?, ?)`,
        )
        .run(gid, `seat-${i}`, personId, nowIso, nowIso);
    }

    // Track D1 batch sizes during DELETE /v1/admin/persons/:person_id to ensure constant SQL count
    const origBatch = h.db.batch.bind(h.db);
    const batchSizes: number[] = [];
    h.db.batch = (async (stmts: D1PreparedStatement[]) => {
      batchSizes.push(stmts.length);
      return origBatch(stmts);
    }) as typeof h.db.batch;

    const delOk = await h.req(`/v1/admin/persons/${personId}`, {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    h.db.batch = origBatch;
    expect(delOk.status).toBe(204);
    // Constant SQL counts: 1 batch of 3 usage/device checks + 1 batch of 2 deletes (members + persons)
    expect(batchSizes).toEqual([3, 2]);
    const remainingSeats = h.db.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM members WHERE person_id = ?`)
      .get(personId) as { cnt: number };
    expect(remainingSeats.cnt).toBe(0);

    // Now test a person with 15 removed seats where 1 seat has historical usage -> 409
    const p2Res = await h.req('/v1/admin/persons', {
      method: 'POST',
      bearer: ADMIN_TOKEN,
      body: JSON.stringify({ display_name: 'ManySeatsBlocked', issue_web_link: false }),
    });
    expect(p2Res.status).toBe(201);
    const person2Id = ((await p2Res.json()) as { person: PersonRecord }).person.person_id;

    for (let i = 1; i <= 15; i++) {
      h.db.sqlite
        .prepare(
          `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
           VALUES (?, ?, ?, 'ManySeatsBlocked', 'member', 'removed', 0.0, ?, ?)`,
        )
        .run(`g-hist-${i}`, `blocked-seat-${i}`, person2Id, nowIso, nowIso);
    }
    // Add a device + usage on seat 15
    h.db.sqlite
      .prepare(
        `INSERT INTO devices (group_id, device_id, user_id, token_hash, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms)
         VALUES ('g-hist-15', 'hist-dev-15', 'blocked-seat-15', 'hist_tok_15', 'revoked', 'macos', '2.1.0', ?, ?, ?, 0)`,
      )
      .run(nowIso, nowIso, nowIso);
    insertTestSegment(h.db, {
      groupId: 'g-hist-15',
      userId: 'blocked-seat-15',
      deviceId: 'hist-dev-15',
      ingestedAt: nowIso,
      events: [
        {
          eventId: makeEventId(950),
          eventTs: '2026-12-08T09:30:00Z',
          model: 'gemini-4-neon',
          poolId: 'gemini',
          apiUsd: 1.0,
          quotaUsd: 1.0,
        },
      ],
    });

    const delBlocked = await h.req(`/v1/admin/persons/${person2Id}`, {
      method: 'DELETE',
      bearer: ADMIN_TOKEN,
    });
    expect(delBlocked.status).toBe(409);
  });
});
