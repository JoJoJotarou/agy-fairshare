import {
  BreakdownCycleSchema,
  MAX_BREAKDOWN_HISTORY_CYCLES,
  OverrideWindowCapInputSchema,
  PoolIdSchema,
  UtcIsoSchema,
  WindowTypeSchema,
} from '@agy-fairshare/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { authenticateAny } from '../auth.js';
import { calibrationKvKey } from '../calibration.js';
import {
  CYCLE_HISTORY_7D_KEY,
  parsePool7dCycleLedger,
  pickPrimaryPoolTimeline,
  reconcileManualReset7dCycleLedger,
  type Pool7dCycleLedger,
} from '../cycleHistory.js';
import {
  buildConfigKvUpsertWithGuardSql,
  SQL_GROUP_MEMBER_DISPLAY_NAMES,
  SQL_Q8_QUOTA_WINDOW_SINGLE,
  SQL_Q9_CONFIG_KV_GET,
} from '../db/queries.js';
import { normalizePlanTier, parseUtcMs, POOLS, TIER_PRESETS, toUtcIso } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  isWorkerOperator,
  jsonError,
  parseJsonBody,
  rejectRevokedAdminSession,
  requireAdmin,
  resolveMemberBinding,
  resolveTargetGroupId,
  type RouteDeps,
} from '../middleware.js';
import {
  buildBumpStateVersionStatements,
  buildStateEtag,
  type CachedGroupState,
  getGroupConfig,
  getOrComputeBreakdown,
  getOrComputeGroupState,
  loadPool7dTimelines,
  projectUserState,
} from '../state.js';
import {
  floorUtcHour,
  NANO_PER_USD,
  queryRecentEvents,
  type RecentEventPoolBound,
  RecentEventsBudgetError,
} from '../storage/usageStore.js';
import type {
  AuthContext,
  Env,
  FamilyMemberPoolRow,
  PoolId,
  QuotaWindowRecord,
  RecentEventItem,
  RecentEventsResponse,
  WindowType,
} from '../types.js';

const PoolBoundCursorSchema = z.strictObject({
  start: UtcIsoSchema,
  end: UtcIsoSchema,
  end_inclusive: z.boolean(),
});

const EventsCursorSchema = z.strictObject({
  group_id: z.string().min(1).max(64),
  cycle: BreakdownCycleSchema,
  user_id: z.string().nullable(),
  pool_id: PoolIdSchema.nullable(),
  window_start: UtcIsoSchema,
  window_end: UtcIsoSchema,
  query_start: UtcIsoSchema.optional(),
  query_end: UtcIsoSchema,
  end_inclusive: z.boolean(),
  pool_bounds: z
    .strictObject({
      gemini: PoolBoundCursorSchema,
      '3p': PoolBoundCursorSchema,
    })
    .optional(),
  bucket_hour: UtcIsoSchema,
  event_ts: UtcIsoSchema,
  event_id: z.string().max(128),
});

type EventsCursor = z.infer<typeof EventsCursorSchema>;

function encodeEventsCursor(cursor: EventsCursor): string {
  const json = JSON.stringify(cursor);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeEventsCursor(raw: string): EventsCursor | null {
  if (!raw || raw.length > 2048 || !/^[A-Za-z0-9_-]+={0,2}$/.test(raw)) {
    return null;
  }
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (normalized.length % 4 === 1) return null;
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    const parsed = EventsCursorSchema.safeParse(JSON.parse(json));
    if (!parsed.success) return null;
    if (parsed.data.window_start > parsed.data.window_end) return null;
    const envelopeStart = parsed.data.query_start ?? parsed.data.window_start;
    if (envelopeStart > parsed.data.window_start) return null;
    if (parsed.data.window_end > parsed.data.query_end) return null;
    if (parsed.data.pool_id === null && !parsed.data.pool_bounds) return null;
    if (parsed.data.pool_id !== null && parsed.data.pool_bounds !== undefined) return null;
    if (parsed.data.pool_bounds) {
      for (const p of POOLS) {
        const b = parsed.data.pool_bounds[p];
        if (b.start < envelopeStart) return null;
        if (b.end > parsed.data.query_end) return null;
        if (b.end === parsed.data.query_end && b.end_inclusive && !parsed.data.end_inclusive) {
          return null;
        }
      }
    }
    if (floorUtcHour(parsed.data.event_ts) !== parsed.data.bucket_hour) return null;
    if (
      parsed.data.event_ts < envelopeStart ||
      (parsed.data.end_inclusive
        ? parsed.data.event_ts > parsed.data.query_end
        : parsed.data.event_ts >= parsed.data.query_end)
    ) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

function roundUsd6(n: number): number {
  return Math.round((n + Number.EPSILON) * 1_000_000) / 1_000_000;
}

function parseCycleParam(
  raw: string | undefined,
): { ok: true; value: number } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: 0 };
  if (!/^(0|-[1-9]\d*)$/.test(raw)) {
    return {
      ok: false,
      message: `Invalid cycle (must be an integer between -${MAX_BREAKDOWN_HISTORY_CYCLES} and 0)`,
    };
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n > 0 || n < -MAX_BREAKDOWN_HISTORY_CYCLES) {
    return {
      ok: false,
      message: `Invalid cycle (must be an integer between -${MAX_BREAKDOWN_HISTORY_CYCLES} and 0)`,
    };
  }
  return { ok: true, value: n };
}

async function applyWindowOverride(
  c: Context<{ Bindings: Env }>,
  auth: AuthContext,
  groupId: string,
  poolId: PoolId,
  windowType: WindowType,
  opts: {
    capUsd?: number;
    resetAccountingNow?: boolean;
    triggerAutoRecalibrate?: boolean;
  },
  nowIso: string,
) {
  const setClauses: string[] = [];
  const setBinds: unknown[] = [];

  if (opts.capUsd !== undefined) {
    if (typeof opts.capUsd !== 'number' || !Number.isFinite(opts.capUsd) || opts.capUsd <= 0) {
      return jsonError(c, 400, 'bad_request', 'cap_usd must be > 0');
    }
    setClauses.push(`cap_usd = ?`, `cap_source = 'admin_override'`);
    setBinds.push(opts.capUsd);
  }

  if (opts.triggerAutoRecalibrate) {
    if (opts.capUsd === undefined) {
      const gRow = await c.env.DB.prepare(`SELECT plan_tier FROM groups WHERE group_id = ?`)
        .bind(groupId)
        .first<{ plan_tier: string }>();
      const presetCap = TIER_PRESETS[normalizePlanTier(gRow?.plan_tier)][poolId][windowType];
      setClauses.push(`cap_usd = ?`, `cap_source = 'preset'`);
      setBinds.push(presetCap);
    } else {
      setClauses[setClauses.indexOf(`cap_source = 'admin_override'`)] = `cap_source = 'preset'`;
    }
  }

  if (opts.resetAccountingNow) {
    setClauses.push(`accounting_started_at = ?`);
    setBinds.push(nowIso);
  }

  setClauses.push(`updated_at = ?`);
  setBinds.push(nowIso);

  const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, auth, nowIso);
  const sessionGuard = buildAdminSessionGuardClause(auth, nowIso);
  const winExistsSql = ` AND EXISTS (SELECT 1 FROM quota_windows WHERE group_id = ? AND pool_id = ? AND window_type = ?)`;
  const winExistsBinds = [groupId, poolId, windowType];

  const stmts: D1PreparedStatement[] = [];
  if (sessionVerify) stmts.push(sessionVerify);

  const updateIdx = stmts.length;
  stmts.push(
    c.env.DB.prepare(
      `UPDATE quota_windows
       SET ${setClauses.join(', ')}
       WHERE group_id = ? AND pool_id = ? AND window_type = ?${sessionGuard.sql}`,
    ).bind(...setBinds, groupId, poolId, windowType, ...sessionGuard.binds),
  );

  let nextCycleHistoryJson: string | null = null;
  if (windowType === '7d' && opts.resetAccountingNow) {
    const [winRes, ledgerRes] = await c.env.DB.batch([
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '7d'),
      c.env.DB.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, CYCLE_HISTORY_7D_KEY),
    ]);
    const winRow = (winRes?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const ledgerRow = (ledgerRes?.results?.[0] as { value_json?: string } | undefined) ?? null;
    if (winRow) {
      const ledger = parsePool7dCycleLedger(ledgerRow?.value_json);
      const reconciled = reconcileManualReset7dCycleLedger(
        ledger.pools[poolId],
        winRow.reset_at,
        nowIso,
        parseUtcMs(nowIso),
      );
      if (reconciled.changed) {
        const nextLedger: Pool7dCycleLedger = {
          version: 1,
          rev: (ledger.rev ?? 0) + 1,
          pools: {
            ...ledger.pools,
            [poolId]: reconciled.next,
          },
        };
        nextCycleHistoryJson = JSON.stringify(nextLedger);
      }
    }
  }

  // Wipe residual calibration samples whenever cap_source changes (admin_override or recalibrate)
  if (opts.capUsd !== undefined || opts.triggerAutoRecalibrate) {
    stmts.push(
      c.env.DB.prepare(
        `DELETE FROM config_kv WHERE group_id = ? AND key = ?${sessionGuard.sql}${winExistsSql}`,
      ).bind(
        groupId,
        calibrationKvKey(poolId, windowType),
        ...sessionGuard.binds,
        ...winExistsBinds,
      ),
    );
  }

  if (nextCycleHistoryJson !== null) {
    stmts.push(
      c.env.DB.prepare(buildConfigKvUpsertWithGuardSql(`${sessionGuard.sql}${winExistsSql}`)).bind(
        CYCLE_HISTORY_7D_KEY,
        nextCycleHistoryJson,
        nowIso,
        groupId,
        ...sessionGuard.binds,
        ...winExistsBinds,
      ),
    );
  }

  stmts.push(
    ...buildBumpStateVersionStatements(
      c.env.DB,
      groupId,
      nowIso,
      true,
      `${sessionGuard.sql}${winExistsSql}`,
      [...sessionGuard.binds, ...winExistsBinds],
    ),
    c.env.DB.prepare(
      `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
    ).bind(groupId),
    c.env.DB.prepare(
      `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
       FROM quota_windows
       WHERE group_id = ? AND pool_id = ? AND window_type = ?`,
    ).bind(groupId, poolId, windowType),
  );

  const batchRes = await c.env.DB.batch(stmts);
  if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
    return rejectRevokedAdminSession(c, nowIso);
  }
  if ((batchRes[updateIdx]?.meta?.changes ?? 0) === 0) {
    return jsonError(c, 404, 'not_found', `Window ${poolId}/${windowType} not found`);
  }

  const verRow =
    (batchRes[batchRes.length - 2]?.results?.[0] as { v?: number } | undefined) ?? undefined;
  const updated = batchRes[batchRes.length - 1]?.results?.[0] as QuotaWindowRecord | undefined;

  return c.json({
    window: updated!,
    state_version: Number(verRow?.v ?? 1),
  });
}

export const SQL_RESOLVE_GROUP_ADMIN_USER_ID = `SELECT user_id FROM members
 WHERE group_id = ? AND role = 'admin' AND status != 'removed'
 ORDER BY joined_at ASC, user_id ASC
 LIMIT 1`;

async function resolveDefaultTargetUserId(
  db: D1Database,
  groupId: string,
  auth: AuthContext,
  cached: CachedGroupState,
): Promise<string | null> {
  if (!isWorkerOperator(auth)) {
    const targetUserId = resolveMemberBinding(auth, groupId)?.userId ?? auth.userId;
    return targetUserId && cached.per_user[targetUserId] ? targetUserId : null;
  }

  let adminUserId = cached.admin_user_id;
  if (adminUserId === undefined) {
    const adminRow = await db
      .prepare(SQL_RESOLVE_GROUP_ADMIN_USER_ID)
      .bind(groupId)
      .first<{ user_id: string }>();
    adminUserId = adminRow?.user_id ?? null;
  }
  if (adminUserId && cached.per_user[adminUserId]) {
    return adminUserId;
  }

  const firstActive =
    cached.members_online.find((m) => m.status === 'active') ?? cached.members_online[0];
  return firstActive?.user_id ?? null;
}

export function createWindowRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // GET /v1/state (boundary-aware ETag + 304, group cache, admin ?user_id / ?group_id)
  router.get('/v1/state', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const binding = resolveMemberBinding(auth, groupId);
    const effectiveUserId = binding?.userId ?? auth.userId;
    const effectiveRole = binding?.role ?? auth.role;
    const requestedUserId = c.req.query('user_id')?.trim() || null;
    if (requestedUserId && effectiveRole !== 'admin' && requestedUserId !== effectiveUserId) {
      return jsonError(c, 403, 'forbidden', 'Non-admin cannot query another user_id');
    }

    const cached = await getOrComputeGroupState(c.env.DB, groupId, nowMs);
    if (!cached) {
      return jsonError(c, 404, 'not_found', `Active group '${groupId}' not found`);
    }

    const targetUserId = requestedUserId
      ? requestedUserId
      : await resolveDefaultTargetUserId(c.env.DB, groupId, auth, cached);

    if (!targetUserId || !cached.per_user[targetUserId]) {
      return jsonError(
        c,
        404,
        'not_found',
        requestedUserId
          ? `Member '${requestedUserId}' not found in group '${groupId}'`
          : `No members found in group '${groupId}'`,
      );
    }

    let memberEmail = cached.member_emails?.[targetUserId] ?? null;
    if (cached.member_emails === undefined) {
      const memberEmailRow = await c.env.DB.prepare(
        `SELECT google_email FROM members WHERE group_id = ? AND user_id = ?`,
      )
        .bind(groupId, targetUserId)
        .first<{ google_email: string | null }>();
      memberEmail = memberEmailRow?.google_email ?? null;
    }
    if (memberEmail) {
      c.header('X-Fairshare-Member-Email', memberEmail);
    }

    const etag = buildStateEtag(targetUserId, cached);
    c.header('ETag', etag);
    c.header('Cache-Control', 'private, no-cache');
    c.header('Vary', 'Authorization, Cookie');

    const ifNoneMatch = c.req.header('if-none-match')?.trim();
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304);
    }

    const payload = projectUserState(cached, targetUserId)!;
    return c.json(payload);
  });

  // GET /v1/dashboard (Web Dashboard view: state + all family member rows from same cache)
  router.get('/v1/dashboard', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const cached = await getOrComputeGroupState(c.env.DB, groupId, nowMs);
    if (!cached) {
      return jsonError(c, 404, 'not_found', `Active group '${groupId}' not found`);
    }

    const targetUserId = await resolveDefaultTargetUserId(c.env.DB, groupId, auth, cached);
    if (!targetUserId || !cached.per_user[targetUserId]) {
      return c.json({
        empty_members: true,
        group_id: cached.group_id,
        group_name: cached.group_name,
        state: null,
        member_rows: { gemini: [], '3p': [] },
      });
    }

    const etag = `W/"dash-${cached.group_id}-${targetUserId}-v${cached.state_version}-${cached.computed_at}-${cached.valid_until}"`;
    c.header('ETag', etag);
    c.header('Cache-Control', 'private, no-cache');
    c.header('Vary', 'Authorization, Cookie');

    const ifNoneMatch = c.req.header('if-none-match')?.trim();
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304);
    }

    const state = projectUserState(cached, targetUserId)!;
    const memberRows: Record<PoolId, FamilyMemberPoolRow[]> = { gemini: [], '3p': [] };

    for (const poolId of ['gemini', '3p'] as const) {
      for (const m of cached.members_online) {
        const entry = cached.per_user[m.user_id];
        if (!entry) continue;
        const p = entry.pools[poolId];
        if (m.status === 'removed' && p.w5h.user_quota_usd <= 0 && p.w7d.user_quota_usd <= 0) {
          continue;
        }
        memberRows[poolId].push({
          user_id: m.user_id,
          display_name: m.display_name,
          member_status: m.status,
          w5h: p.w5h,
          w7d: p.w7d,
          member_7d_exhausted: p.member_7d_exhausted,
        });
      }
    }

    return c.json({ state, member_rows: memberRows });
  });

  // GET /v1/breakdown (visible to ALL authenticated members; Cache-Control: no-store set by middleware)
  router.get('/v1/breakdown', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const cycleCheck = parseCycleParam(c.req.query('cycle'));
    if (!cycleCheck.ok) {
      return jsonError(c, 400, 'bad_request', cycleCheck.message);
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    const breakdown = await getOrComputeBreakdown(
      c.env.DB,
      groupRes.groupId,
      nowMs,
      false,
      cycleCheck.value,
    );
    if (!breakdown) {
      return jsonError(c, 404, 'not_found', `Active group '${groupRes.groupId}' not found`);
    }

    return c.json(breakdown);
  });

  // GET /v1/events/recent (cursor-paginated usage events; Cache-Control: no-store set by middleware)
  router.get('/v1/events/recent', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const auth = await authenticateAny(c.req.raw, c.env, nowIso);
    if (!auth) {
      return jsonError(c, 401, 'unauthorized', 'Authentication required');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const cycleCheck = parseCycleParam(c.req.query('cycle'));
    if (!cycleCheck.ok) {
      return jsonError(c, 400, 'bad_request', cycleCheck.message);
    }
    const requestedCycle = cycleCheck.value;

    const rawLimit = c.req.query('limit');
    let limit = 30;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit)) {
        return jsonError(c, 400, 'bad_request', 'limit must be an integer between 1 and 100');
      }
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        return jsonError(c, 400, 'bad_request', 'limit must be an integer between 1 and 100');
      }
      limit = parsedLimit;
    }

    const rawPoolId = c.req.query('pool_id');
    let poolId: PoolId | null = null;
    if (rawPoolId !== undefined) {
      const parsedPool = PoolIdSchema.safeParse(rawPoolId);
      if (!parsedPool.success) {
        return jsonError(c, 400, 'bad_request', "Invalid pool_id (must be 'gemini' or '3p')");
      }
      poolId = parsedPool.data;
    }

    const rawUserId = c.req.query('user_id');
    let filterUserId: string | null = null;
    if (rawUserId !== undefined) {
      const trimmed = rawUserId.trim();
      if (!trimmed || trimmed.length > 64) {
        return jsonError(c, 400, 'bad_request', 'Invalid user_id filter');
      }
      filterUserId = trimmed;
    }

    const rawCursor = c.req.query('cursor');
    let cursor: EventsCursor | null = null;
    if (rawCursor !== undefined) {
      cursor = decodeEventsCursor(rawCursor);
      if (!cursor) {
        return jsonError(c, 400, 'bad_request', 'Malformed cursor');
      }
      if (
        cursor.group_id !== groupId ||
        cursor.user_id !== filterUserId ||
        cursor.pool_id !== poolId
      ) {
        return jsonError(c, 400, 'bad_request', 'Cursor filters do not match requested parameters');
      }
    }

    const groupRow = await c.env.DB.prepare(
      `SELECT name, plan_tier FROM groups WHERE group_id = ? AND status = 'active'`,
    )
      .bind(groupId)
      .first<{ name: string; plan_tier: string }>();
    if (!groupRow) {
      return jsonError(c, 404, 'not_found', `Active group '${groupId}' not found`);
    }

    const groupConfig = await getGroupConfig(c.env.DB, groupId, groupRow);

    const windowsRes = await c.env.DB.prepare(
      `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
       FROM quota_windows
       WHERE group_id = ? AND window_type = '7d'`,
    )
      .bind(groupId)
      .all<QuotaWindowRecord>();
    const win7dMap = new Map<PoolId, QuotaWindowRecord>();
    for (const w of windowsRes.results ?? []) {
      win7dMap.set(w.pool_id, w);
    }

    const timelines = await loadPool7dTimelines(
      c.env.DB,
      groupId,
      win7dMap,
      groupConfig.retention_days,
      nowMs,
    );
    const minCycle = poolId
      ? timelines[poolId].minCycle
      : Math.min(timelines.gemini.minCycle, timelines['3p'].minCycle);
    const effectiveCycle = Math.max(requestedCycle, minCycle);

    if (cursor && cursor.cycle !== effectiveCycle) {
      return jsonError(c, 400, 'bad_request', 'Cursor filters do not match requested parameters');
    }

    let windowStartIso: string;
    let windowEndIso: string;
    let queryStartIso: string;
    let queryEndIso: string;
    let endInclusive: boolean;
    let poolBounds: Record<PoolId, RecentEventPoolBound> | undefined;
    if (cursor) {
      windowStartIso = cursor.window_start;
      windowEndIso = cursor.window_end;
      queryStartIso = cursor.query_start ?? cursor.window_start;
      queryEndIso = cursor.query_end;
      endInclusive = cursor.end_inclusive;
      if (cursor.pool_bounds) {
        poolBounds = {
          gemini: {
            startIso: cursor.pool_bounds.gemini.start,
            endIso: cursor.pool_bounds.gemini.end,
            endInclusive: cursor.pool_bounds.gemini.end_inclusive,
          },
          '3p': {
            startIso: cursor.pool_bounds['3p'].start,
            endIso: cursor.pool_bounds['3p'].end,
            endInclusive: cursor.pool_bounds['3p'].end_inclusive,
          },
        };
      }
    } else {
      const effectiveIdx = Math.abs(effectiveCycle);
      const targetPools: readonly PoolId[] = poolId ? [poolId] : POOLS;
      const presentSlots = targetPools
        .map((p) => timelines[p].cyclesNewestFirst[effectiveIdx])
        .filter((s): s is NonNullable<typeof s> => Boolean(s));

      const primaryTimeline = pickPrimaryPoolTimeline(
        targetPools.map((p) => timelines[p]),
        effectiveCycle,
      );
      const primarySlot =
        primaryTimeline.cyclesNewestFirst[effectiveIdx] ?? primaryTimeline.cyclesNewestFirst[0]!;

      windowStartIso = primarySlot.meta.effective_start;
      windowEndIso = effectiveCycle === 0 ? nowIso : primarySlot.meta.cycle_end;
      queryStartIso = presentSlots.reduce(
        (min, cur) => (cur.queryStartIso < min ? cur.queryStartIso : min),
        presentSlots[0]!.queryStartIso,
      );
      queryEndIso = presentSlots.reduce(
        (max, cur) => (cur.queryEndIso > max ? cur.queryEndIso : max),
        presentSlots[0]!.queryEndIso,
      );
      endInclusive = presentSlots.some((t) => t.queryEndIso === queryEndIso && t.endInclusive);
      if (poolId === null) {
        const gSlot = timelines.gemini.cyclesNewestFirst[effectiveIdx];
        const p3Slot = timelines['3p'].cyclesNewestFirst[effectiveIdx];
        poolBounds = {
          gemini: gSlot
            ? {
                startIso: gSlot.queryStartIso,
                endIso: gSlot.queryEndIso,
                endInclusive: gSlot.endInclusive,
              }
            : {
                startIso: queryEndIso,
                endIso: queryEndIso,
                endInclusive: false,
              },
          '3p': p3Slot
            ? {
                startIso: p3Slot.queryStartIso,
                endIso: p3Slot.queryEndIso,
                endInclusive: p3Slot.endInclusive,
              }
            : {
                startIso: queryEndIso,
                endIso: queryEndIso,
                endInclusive: false,
              },
        };
      }
    }

    const effectiveEndIso = cursor && cursor.event_ts < queryEndIso ? cursor.event_ts : queryEndIso;

    let recentRes: Awaited<ReturnType<typeof queryRecentEvents>>;
    let membersRes: D1Result<{ user_id: string; display_name: string }>;
    try {
      [recentRes, membersRes] = await Promise.all([
        queryRecentEvents(c.env.DB, {
          groupId,
          windowStartIso: queryStartIso,
          effectiveEndIso,
          endInclusive,
          poolBounds,
          userId: filterUserId,
          poolId,
          limit,
          cursor: cursor
            ? {
                bucket_hour: cursor.bucket_hour,
                event_ts: cursor.event_ts,
                event_id: cursor.event_id,
              }
            : null,
        }),
        c.env.DB.prepare(SQL_GROUP_MEMBER_DISPLAY_NAMES)
          .bind(groupId)
          .all<{ user_id: string; display_name: string }>(),
      ]);
    } catch (err) {
      if (err instanceof RecentEventsBudgetError) {
        return jsonError(c, 503, 'service_unavailable', err.message);
      }
      throw err;
    }

    const memberDisplayMap = new Map<string, string>();
    for (const m of membersRes.results ?? []) {
      memberDisplayMap.set(m.user_id, m.display_name);
    }

    const pageRows = recentRes.events;
    const hasMore = recentRes.hasMore;
    const nextCursor =
      hasMore && recentRes.nextCursor
        ? encodeEventsCursor({
            group_id: groupId,
            cycle: effectiveCycle,
            user_id: filterUserId,
            pool_id: poolId,
            window_start: windowStartIso,
            window_end: windowEndIso,
            query_start: queryStartIso,
            query_end: queryEndIso,
            end_inclusive: endInclusive,
            ...(poolBounds
              ? {
                  pool_bounds: {
                    gemini: {
                      start: poolBounds.gemini.startIso,
                      end: poolBounds.gemini.endIso,
                      end_inclusive: poolBounds.gemini.endInclusive,
                    },
                    '3p': {
                      start: poolBounds['3p'].startIso,
                      end: poolBounds['3p'].endIso,
                      end_inclusive: poolBounds['3p'].endInclusive,
                    },
                  },
                }
              : {}),
            bucket_hour: recentRes.nextCursor.bucket_hour,
            event_ts: recentRes.nextCursor.event_ts,
            event_id: recentRes.nextCursor.event_id,
          })
        : null;

    const events: RecentEventItem[] = pageRows.map((r) => ({
      event_id: r.event_id,
      event_ts: r.event_ts,
      user_id: r.user_id,
      display_name: memberDisplayMap.get(r.user_id) ?? r.user_id,
      model: r.model,
      pool_id: r.pool_id,
      client_app: r.client_app,
      os: r.os,
      input_tokens: r.input_tokens,
      cache_read_tokens: r.cache_read_tokens,
      cache_creation_tokens: r.cache_creation_tokens,
      output_tokens: r.output_tokens,
      api_usd: roundUsd6(r.api_nano_usd / NANO_PER_USD),
      quota_usd: roundUsd6(r.quota_nano_usd / NANO_PER_USD),
      quota_multiplier: r.quota_multiplier,
    }));

    const resp: RecentEventsResponse = {
      group_id: groupId,
      cycle: effectiveCycle,
      window_start: windowStartIso,
      window_end: windowEndIso,
      events,
      next_cursor: nextCursor,
      has_more: hasMore,
    };

    return c.json(resp);
  });

  // POST /v1/admin/windows/override
  router.post('/v1/admin/windows/override', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c, OverrideWindowCapInputSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      body.pool_id,
      body.window_type,
      {
        capUsd: body.cap_usd,
        resetAccountingNow: body.reset_accounting_now === true,
        triggerAutoRecalibrate: body.trigger_auto_recalibrate === true,
      },
      nowIso,
    );
  });

  // POST /v1/admin/windows/:pool/:win/reset
  router.post('/v1/admin/windows/:pool/:win/reset', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const poolParsed = PoolIdSchema.safeParse(c.req.param('pool'));
    const winParsed = WindowTypeSchema.safeParse(c.req.param('win'));
    if (!poolParsed.success || !winParsed.success) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool or window');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      poolParsed.data,
      winParsed.data,
      { resetAccountingNow: true },
      nowIso,
    );
  });

  // POST /v1/admin/windows/:pool/:win/recalibrate
  router.post('/v1/admin/windows/:pool/:win/recalibrate', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const poolParsed = PoolIdSchema.safeParse(c.req.param('pool'));
    const winParsed = WindowTypeSchema.safeParse(c.req.param('win'));
    if (!poolParsed.success || !winParsed.success) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool or window');
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    return applyWindowOverride(
      c,
      guard.auth,
      groupRes.groupId,
      poolParsed.data,
      winParsed.data,
      { triggerAutoRecalibrate: true },
      nowIso,
    );
  });

  return router;
}
