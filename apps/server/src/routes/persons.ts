import {
  CreatePersonInputSchema,
  PERSON_ID_RE,
  UpdatePersonInputSchema,
} from '@agy-fairshare/shared';
import { Hono } from 'hono';
import { randomTokenHex, sha256Hex } from '../auth.js';
import {
  buildGroupActiveWeightsSumSql,
  buildPersonEmailsOwnerInSql,
  SQL_ACTIVE_EMAIL_CONFLICT,
  SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON,
  SQL_PERSON_ACTIVE_GROUP_IDS,
  SQL_PERSON_ALL_SEATS,
  SQL_PERSON_BY_ID,
  SQL_PERSON_DELETE_REMOVED_SEATS,
  SQL_PERSON_EMAILS_BY_PERSON,
  SQL_PERSON_NON_REMOVED_MEMBERSHIPS,
  SQL_PERSON_REMOVED_SEAT_HAS_DEVICE,
  SQL_PERSON_REMOVED_SEAT_HAS_ROLLUP_USAGE,
  SQL_PERSON_REMOVED_SEAT_HAS_USAGE,
  SQL_PERSONS_ALL_EMAILS,
  SQL_PERSONS_ALL_NON_REMOVED_MEMBERSHIPS,
  SQL_PERSONS_LIST,
  SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS,
} from '../db/queries.js';
import { normalizeGoogleEmail, round2, toUtcIso } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  generatePersonId,
  isForeignKeyConstraintError,
  isUniqueConstraintError,
  isWorkerOperator,
  jsonError,
  parseJsonBody,
  rejectRevokedAdminSession,
  requireAdmin,
  type RouteDeps,
} from '../middleware.js';
import { buildBumpStateVersionStatements } from '../state.js';
import type {
  Env,
  GroupStatus,
  MemberRole,
  MemberStatus,
  PersonEmailRecord,
  PersonMembershipSummary,
  PersonRecord,
} from '../types.js';

export interface PersonDbRow {
  person_id: string;
  display_name: string;
  is_operator: number;
  name_customized: number;
  web_token_hash: string | null;
  prefs_json: string;
  created_at: string;
  updated_at: string;
}

interface PersonEmailDbRow {
  person_id: string;
  email: string;
  created_at: string;
}

interface PersonMembershipDbRow {
  person_id: string;
  group_id: string;
  user_id: string;
  google_email: string | null;
  role: MemberRole;
  status: MemberStatus;
  share_weight: number;
  group_name: string;
  group_status: GroupStatus;
}

function hydratePersonRecord(
  person: PersonDbRow,
  emailRows: Array<{ email: string }>,
  membershipRows: PersonMembershipDbRow[],
  activeWeightSumByGroup: Map<string, number>,
): PersonRecord {
  const activeSeatByEmail = new Map<string, PersonMembershipDbRow>();
  const memberships: PersonMembershipSummary[] = [];

  for (const m of membershipRows) {
    const activeSum = activeWeightSumByGroup.get(m.group_id) ?? 0;
    const sharePct =
      m.status === 'active' && m.share_weight > 0 && activeSum > 0
        ? round2((m.share_weight / activeSum) * 100)
        : 0;
    memberships.push({
      group_id: m.group_id,
      group_name: m.group_name,
      group_status: m.group_status,
      user_id: m.user_id,
      google_email: m.google_email ?? null,
      role: m.role,
      status: m.status,
      share_pct: sharePct,
    });
    if (m.group_status === 'active' && m.status !== 'removed' && m.google_email) {
      activeSeatByEmail.set(m.google_email, m);
    }
  }

  const emails: PersonEmailRecord[] = emailRows.map((e) => {
    const bound = activeSeatByEmail.get(e.email);
    return {
      email: e.email,
      active_group_id: bound ? bound.group_id : null,
      active_group_name: bound ? bound.group_name : null,
      active_user_id: bound ? bound.user_id : null,
      active_member_status: bound ? bound.status : null,
    };
  });

  return {
    person_id: person.person_id,
    display_name: person.display_name,
    is_operator: person.is_operator === 1,
    has_web_link: person.is_operator === 0 && Boolean(person.web_token_hash),
    emails,
    memberships,
    created_at: person.created_at,
    updated_at: person.updated_at,
  };
}

export async function listAllPersons(db: D1Database): Promise<PersonRecord[]> {
  const [personsRes, emailsRes, membershipsRes] = await db.batch([
    db.prepare(SQL_PERSONS_LIST),
    db.prepare(SQL_PERSONS_ALL_EMAILS),
    db.prepare(SQL_PERSONS_ALL_NON_REMOVED_MEMBERSHIPS),
  ]);

  const persons = (personsRes?.results ?? []) as PersonDbRow[];
  const allEmails = (emailsRes?.results ?? []) as PersonEmailDbRow[];
  const allMemberships = (membershipsRes?.results ?? []) as PersonMembershipDbRow[];

  const emailsByPerson = new Map<string, PersonEmailDbRow[]>();
  for (const e of allEmails) {
    const list = emailsByPerson.get(e.person_id) ?? [];
    list.push(e);
    emailsByPerson.set(e.person_id, list);
  }

  const membershipsByPerson = new Map<string, PersonMembershipDbRow[]>();
  const activeWeightSumByGroup = new Map<string, number>();
  for (const m of allMemberships) {
    const list = membershipsByPerson.get(m.person_id) ?? [];
    list.push(m);
    membershipsByPerson.set(m.person_id, list);
    if (m.status === 'active' && m.share_weight > 0) {
      activeWeightSumByGroup.set(
        m.group_id,
        (activeWeightSumByGroup.get(m.group_id) ?? 0) + m.share_weight,
      );
    }
  }

  return persons.map((p) =>
    hydratePersonRecord(
      p,
      emailsByPerson.get(p.person_id) ?? [],
      membershipsByPerson.get(p.person_id) ?? [],
      activeWeightSumByGroup,
    ),
  );
}

export async function getPersonById(
  db: D1Database,
  personId: string,
): Promise<PersonRecord | null> {
  const [personRes, emailsRes, membershipsRes] = await db.batch([
    db.prepare(SQL_PERSON_BY_ID).bind(personId),
    db.prepare(SQL_PERSON_EMAILS_BY_PERSON).bind(personId),
    db.prepare(SQL_PERSON_NON_REMOVED_MEMBERSHIPS).bind(personId),
  ]);

  const person = (personRes?.results?.[0] as PersonDbRow | undefined) ?? null;
  if (!person) return null;

  const emails = (emailsRes?.results ?? []) as Array<{ email: string; created_at: string }>;
  const memberships = (membershipsRes?.results ?? []) as PersonMembershipDbRow[];

  const activeWeightSumByGroup = new Map<string, number>();
  const groupIds = Array.from(new Set(memberships.map((m) => m.group_id)));
  if (groupIds.length > 0) {
    const sumRes = await db
      .prepare(buildGroupActiveWeightsSumSql(groupIds.length))
      .bind(...groupIds)
      .all<{ group_id: string; active_weight_sum: number }>();
    for (const row of sumRes.results ?? []) {
      activeWeightSumByGroup.set(row.group_id, Number(row.active_weight_sum ?? 0));
    }
  }

  return hydratePersonRecord(person, emails, memberships, activeWeightSumByGroup);
}

function normalizeEmailList(
  rawList: string[] | undefined,
): { ok: true; emails: string[] } | { ok: false; message: string } {
  const emails: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawList ?? []) {
    const check = normalizeGoogleEmail(raw);
    if (!check.ok || !check.value) {
      return { ok: false, message: check.ok ? 'Invalid google_email format' : check.message };
    }
    if (!seen.has(check.value)) {
      seen.add(check.value);
      emails.push(check.value);
    }
  }
  return { ok: true, emails };
}

export function createPersonRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // GET /v1/admin/persons
  router.get('/v1/admin/persons', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, false);
    if (!guard.ok) return guard.response;
    if (!isWorkerOperator(guard.auth)) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Worker-wide operator authentication required to view people directory',
      );
    }

    const persons = await listAllPersons(c.env.DB);
    return c.json({ persons });
  });

  // POST /v1/admin/persons
  router.post('/v1/admin/persons', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;
    if (!isWorkerOperator(guard.auth)) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Worker-wide operator authentication required to create people',
      );
    }

    const parsed = await parseJsonBody(c, CreatePersonInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const emailsCheck = normalizeEmailList(body.emails);
    if (!emailsCheck.ok) {
      return jsonError(c, 400, 'bad_request', emailsCheck.message);
    }
    const normalizedEmails = emailsCheck.emails;

    if (normalizedEmails.length > 0) {
      const existingOwners = await c.env.DB.prepare(
        buildPersonEmailsOwnerInSql(normalizedEmails.length),
      )
        .bind(...normalizedEmails)
        .all<{ email: string; person_id: string }>();
      const conflict = existingOwners.results?.[0];
      if (conflict) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${conflict.email}' already belongs to another person`,
        );
      }
    }

    const personId = generatePersonId();
    const shouldIssueLink = body.issue_web_link !== false;
    let webTokenHash: string | null = null;
    let webLoginUrl: string | null = null;
    if (shouldIssueLink) {
      const rawToken = `agy_web_${randomTokenHex(24)}`;
      webTokenHash = await sha256Hex(rawToken);
      const origin = new URL(c.req.url).origin;
      webLoginUrl = `${origin}/#token=${rawToken}`;
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO persons (
           person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json, created_at, updated_at
         )
         SELECT ?, ?, 0, 1, ?, '{}', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${sessionGuard.sql}`,
      ).bind(personId, body.display_name, webTokenHash, nowIso, nowIso, ...sessionGuard.binds),
    );

    for (const email of normalizedEmails) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO person_emails (email, person_id, created_at)
           SELECT ?, ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}`,
        ).bind(email, personId, nowIso, ...sessionGuard.binds),
      );
    }

    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return jsonError(
          c,
          409,
          'conflict',
          'One or more Google emails already belong to another person',
        );
      }
      throw err;
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    const person = await getPersonById(c.env.DB, personId);
    return c.json({ person, web_login_url: webLoginUrl }, 201);
  });

  // PATCH /v1/admin/persons/:person_id
  router.patch('/v1/admin/persons/:person_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;
    if (!isWorkerOperator(guard.auth)) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Worker-wide operator authentication required to modify people',
      );
    }

    const personId = c.req.param('person_id');
    if (!PERSON_ID_RE.test(personId)) {
      return jsonError(c, 400, 'bad_request', 'Invalid person_id format');
    }

    const parsed = await parseJsonBody(c, UpdatePersonInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const existing = await c.env.DB.prepare(SQL_PERSON_BY_ID).bind(personId).first<PersonDbRow>();
    if (!existing) {
      return jsonError(c, 404, 'not_found', `Person '${personId}' not found`);
    }

    if (body.rotate_web_token === true && existing.is_operator === 1) {
      return jsonError(
        c,
        400,
        'bad_request',
        'Operator authenticates with ADMIN_TOKENS and cannot use magic login links',
      );
    }

    const addCheck = normalizeEmailList(body.add_emails);
    if (!addCheck.ok) {
      return jsonError(c, 400, 'bad_request', addCheck.message);
    }
    const removeCheck = normalizeEmailList(body.remove_emails);
    if (!removeCheck.ok) {
      return jsonError(c, 400, 'bad_request', removeCheck.message);
    }
    const addEmails = addCheck.emails;
    const removeEmails = removeCheck.emails;
    const removeSet = new Set(removeEmails);
    for (const e of addEmails) {
      if (removeSet.has(e)) {
        return jsonError(
          c,
          400,
          'bad_request',
          `Email '${e}' cannot be in both add_emails and remove_emails`,
        );
      }
    }

    // Check add_emails ownership
    const existingOwnEmailRows = await c.env.DB.prepare(SQL_PERSON_EMAILS_BY_PERSON)
      .bind(personId)
      .all<{ email: string }>();
    const ownEmails = new Set((existingOwnEmailRows.results ?? []).map((r) => r.email));

    const newEmailsToInsert = addEmails.filter((e) => !ownEmails.has(e));
    if (newEmailsToInsert.length > 0) {
      const ownerRes = await c.env.DB.prepare(buildPersonEmailsOwnerInSql(newEmailsToInsert.length))
        .bind(...newEmailsToInsert)
        .all<{ email: string; person_id: string }>();
      const conflict = (ownerRes.results ?? []).find((r) => r.person_id !== personId);
      if (conflict) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${conflict.email}' already belongs to another person`,
        );
      }
    }

    // Check remove_emails are not currently bound to a non-removed seat in an active group
    const emailsToDelete = removeEmails.filter((e) => ownEmails.has(e));
    for (const email of emailsToDelete) {
      const activeSeat = await c.env.DB.prepare(SQL_ACTIVE_EMAIL_CONFLICT)
        .bind(email, '', '')
        .first<{ group_id: string; user_id: string; group_name: string }>();
      if (activeSeat) {
        return jsonError(
          c,
          409,
          'conflict',
          `Google email '${email}' is currently bound to an active seat in group '${activeSeat.group_name}'`,
        );
      }
    }

    let activeGroupIds: string[] = [];
    if (body.display_name !== undefined) {
      const grpRes = await c.env.DB.prepare(SQL_PERSON_ACTIVE_GROUP_IDS)
        .bind(personId)
        .all<{ group_id: string }>();
      activeGroupIds = (grpRes.results ?? []).map((r) => r.group_id);
    }

    let rotatedHash: string | null = null;
    let webLoginUrl: string | null = null;
    if (body.rotate_web_token === true) {
      const rawToken = `agy_web_${randomTokenHex(24)}`;
      rotatedHash = await sha256Hex(rawToken);
      const origin = new URL(c.req.url).origin;
      webLoginUrl = `${origin}/#token=${rawToken}`;
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    const setClauses: string[] = [];
    const setBinds: unknown[] = [];
    if (body.display_name !== undefined) {
      setClauses.push('display_name = ?', 'name_customized = 1');
      setBinds.push(body.display_name);
    }
    if (rotatedHash !== null) {
      setClauses.push('web_token_hash = ?');
      setBinds.push(rotatedHash);
    }

    if (setClauses.length > 0) {
      setClauses.push('updated_at = ?');
      setBinds.push(nowIso);
      stmts.push(
        c.env.DB.prepare(
          `UPDATE persons SET ${setClauses.join(', ')} WHERE person_id = ?${sessionGuard.sql}`,
        ).bind(...setBinds, personId, ...sessionGuard.binds),
      );
    } else if (newEmailsToInsert.length > 0 || emailsToDelete.length > 0) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE persons SET updated_at = ? WHERE person_id = ?${sessionGuard.sql}`,
        ).bind(nowIso, personId, ...sessionGuard.binds),
      );
    }

    if (body.display_name !== undefined) {
      stmts.push(
        c.env.DB.prepare(`${SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON}${sessionGuard.sql}`).bind(
          body.display_name,
          personId,
          ...sessionGuard.binds,
        ),
      );
      for (const gid of activeGroupIds) {
        stmts.push(
          ...buildBumpStateVersionStatements(
            c.env.DB,
            gid,
            nowIso,
            'all',
            sessionGuard.sql,
            sessionGuard.binds,
          ),
        );
      }
    }

    for (const email of newEmailsToInsert) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO person_emails (email, person_id, created_at)
           SELECT ?, ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}`,
        ).bind(email, personId, nowIso, ...sessionGuard.binds),
      );
    }

    const deleteEmailChecks: Array<{ idx: number; email: string }> = [];
    for (const email of emailsToDelete) {
      const idx = stmts.length;
      stmts.push(
        c.env.DB.prepare(
          `DELETE FROM person_emails
           WHERE email = ? AND person_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM members m
               JOIN groups g ON g.group_id = m.group_id
               WHERE m.google_email = ? AND m.status != 'removed' AND g.status = 'active'
             )${sessionGuard.sql}`,
        ).bind(email, personId, email, ...sessionGuard.binds),
      );
      deleteEmailChecks.push({ idx, email });
    }

    if (rotatedHash !== null) {
      stmts.push(
        c.env.DB.prepare(`${SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS}${sessionGuard.sql}`).bind(
          personId,
          ...sessionGuard.binds,
        ),
      );
    }

    if (stmts.length > 0) {
      let batchRes: D1Result[];
      try {
        batchRes = await c.env.DB.batch(stmts);
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          return jsonError(
            c,
            409,
            'conflict',
            'One or more Google emails already belong to another person',
          );
        }
        throw err;
      }
      if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
        return rejectRevokedAdminSession(c, nowIso);
      }
      for (const chk of deleteEmailChecks) {
        if ((batchRes[chk.idx]?.meta?.changes ?? 0) === 0) {
          return jsonError(
            c,
            409,
            'conflict',
            `Google email '${chk.email}' is currently bound to an active group seat`,
          );
        }
      }
    }

    const person = await getPersonById(c.env.DB, personId);
    if (!person) {
      return jsonError(c, 404, 'not_found', `Person '${personId}' not found`);
    }
    return c.json({ person, web_login_url: webLoginUrl });
  });

  // DELETE /v1/admin/persons/:person_id
  router.delete('/v1/admin/persons/:person_id', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;
    if (!isWorkerOperator(guard.auth)) {
      return jsonError(
        c,
        403,
        'forbidden',
        'Worker-wide operator authentication required to delete people',
      );
    }

    const personId = c.req.param('person_id');
    if (!PERSON_ID_RE.test(personId)) {
      return jsonError(c, 400, 'bad_request', 'Invalid person_id format');
    }

    const existing = await c.env.DB.prepare(SQL_PERSON_BY_ID).bind(personId).first<PersonDbRow>();
    if (!existing) {
      return jsonError(c, 404, 'not_found', `Person '${personId}' not found`);
    }
    if (existing.is_operator === 1) {
      return jsonError(c, 400, 'bad_request', 'Cannot delete the built-in operator person');
    }

    const seatsRes = await c.env.DB.prepare(SQL_PERSON_ALL_SEATS)
      .bind(personId)
      .all<{ group_id: string; user_id: string; status: MemberStatus }>();
    const seats = seatsRes.results ?? [];

    if (seats.some((s) => s.status !== 'removed')) {
      return jsonError(
        c,
        409,
        'conflict',
        'Cannot delete a person who still has active or paused group seats; remove them from all groups first',
      );
    }

    if (seats.length > 0) {
      const [segRow, rollRow, devRow] = await c.env.DB.batch([
        c.env.DB.prepare(SQL_PERSON_REMOVED_SEAT_HAS_USAGE).bind(personId),
        c.env.DB.prepare(SQL_PERSON_REMOVED_SEAT_HAS_ROLLUP_USAGE).bind(personId),
        c.env.DB.prepare(SQL_PERSON_REMOVED_SEAT_HAS_DEVICE).bind(personId),
      ]);
      if (
        (segRow?.results?.length ?? 0) > 0 ||
        (rollRow?.results?.length ?? 0) > 0 ||
        (devRow?.results?.length ?? 0) > 0
      ) {
        return jsonError(
          c,
          409,
          'conflict',
          'Cannot delete a person with historical usage or devices; historical records must be preserved',
        );
      }
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    stmts.push(
      c.env.DB.prepare(`${SQL_PERSON_DELETE_REMOVED_SEATS}${sessionGuard.sql}`).bind(
        personId,
        ...sessionGuard.binds,
      ),
    );

    const deletePersonIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `DELETE FROM persons
         WHERE person_id = ? AND is_operator = 0
           AND NOT EXISTS (
             SELECT 1 FROM members WHERE person_id = ? AND status IN ('active', 'paused', 'removed')
           )${sessionGuard.sql}`,
      ).bind(personId, personId, ...sessionGuard.binds),
    );

    let batchRes: D1Result[];
    try {
      batchRes = await c.env.DB.batch(stmts);
    } catch (err) {
      if (isForeignKeyConstraintError(err)) {
        return jsonError(
          c,
          409,
          'conflict',
          'Cannot delete a person who still has group seats or historical records',
        );
      }
      throw err;
    }
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[deletePersonIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(
        c,
        409,
        'conflict',
        'Cannot delete person because active seats or historical records were added concurrently',
      );
    }

    return c.body(null, 204);
  });

  return router;
}
