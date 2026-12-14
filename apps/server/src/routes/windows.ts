import {
  BreakdownCycleSchema,
  BreakdownModeSchema,
  MAX_BREAKDOWN_HISTORY_CYCLES,
  PoolIdSchema,
  UpdateWindowCapInputSchema,
  UtcIsoSchema,
  WindowTypeSchema,
} from '@agy-fairshare/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { authenticateAny } from '../auth.js';
import {
  calKvKey,
  derive5hCapFrom7d,
  deserializeCalV4State,
  LEGACY_REL_SD_SENTINEL,
  milestoneStepForPct,
  serializeCalV4State,
} from '../calEstimator.js';
import {
  buildClosingMetaFromCalState,
  getAdminCalibrationResponse,
  resolveImmediatePrevFinalizedCap,
} from '../calibration.js';
import {
  CYCLE_HISTORY_7D_KEY,
  parsePool7dCycleLedger,
  pickPrimaryPoolTimeline,
  reconcileManualReset7dCycleLedger,
  type Pool7dCycleLedger,
} from '../cycleHistory.js';
import {
  buildApplyMeasuredCapCycleSql,
  buildConfigKvUpsertWithGuardSql,
  buildDeleteLegacyCalKeysSql,
  buildResetLiveCapCycleSql,
  buildWindowCapUpdateSql,
  SQL_GROUP_MEMBER_DISPLAY_NAMES,
  SQL_Q8_QUOTA_WINDOW_SINGLE,
  SQL_Q9_CONFIG_KV_GET,
} from '../db/queries.js';
import {
  normalizePlanTier,
  parseUtcMs,
  POOLS,
  roundPositiveCapUsd,
  TIER_PRESETS,
  toUtcIso,
} from '../defaults.js';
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
  loadCalendar7dTimelines,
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
  BreakdownMode,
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
  mode: BreakdownModeSchema.optional(),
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

async function applyWindowAction(
  c: Context<{ Bindings: Env }>,
  auth: AuthContext,
  groupId: string,
  poolId: PoolId,
  windowType: WindowType,
  opts: {
    resetAccountingNow?: boolean;
    triggerAutoRecalibrate?: boolean;
  },
  nowIso: string,
) {
  const nowMs = parseUtcMs(nowIso);
  const calKey = calKvKey(poolId, windowType);

  for (let attempt = 0; attempt < 2; attempt++) {
    const readStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(`SELECT plan_tier FROM groups WHERE group_id = ?`).bind(groupId),
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, windowType),
      c.env.DB.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, calKey),
    ];
    if (windowType === '7d') {
      readStmts.push(
        c.env.DB.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, CYCLE_HISTORY_7D_KEY),
        c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '5h'),
      );
    } else {
      readStmts.push(c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '7d'));
    }

    const readRes = await c.env.DB.batch(readStmts);
    const gRow = (readRes[0]?.results?.[0] as { plan_tier?: string } | undefined) ?? null;
    const winRow = (readRes[1]?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const calRow = (readRes[2]?.results?.[0] as { value_json?: string } | undefined) ?? null;
    const ledgerRow =
      windowType === '7d'
        ? ((readRes[3]?.results?.[0] as { value_json?: string } | undefined) ?? null)
        : null;
    const siblingWin =
      windowType === '7d'
        ? ((readRes[4]?.results?.[0] as QuotaWindowRecord | undefined) ?? null)
        : ((readRes[3]?.results?.[0] as QuotaWindowRecord | undefined) ?? null);

    const currentCal = deserializeCalV4State(calRow?.value_json);
    const setClauses: string[] = [];
    const setBinds: unknown[] = [];

    let nextCalJson: string | null = null;
    let resetLiveCyclePrior: { capUsd: number; cycleStartAt: string | null } | null = null;
    let syncLinked5hCapUsd: number | null = null;

    if (opts.triggerAutoRecalibrate) {
      const planTier = normalizePlanTier(gRow?.plan_tier);
      const presetCap = TIER_PRESETS[planTier][poolId][windowType];
      if (windowType === '7d') {
        const currentCycleStart =
          currentCal.cycle_start_at ?? winRow?.accounting_started_at ?? '9999-12-31T23:59:59Z';
        const poolLedgerEntries = parsePool7dCycleLedger(ledgerRow?.value_json).pools[poolId];
        const prevFinalRes = await resolveImmediatePrevFinalizedCap(
          c.env.DB,
          groupId,
          poolId,
          currentCycleStart,
          poolLedgerEntries,
        );
        const targetCap = prevFinalRes.capUsd ?? presetCap;
        const nextCapSource = prevFinalRes.capUsd !== null ? 'auto_median' : 'preset';
        setClauses.push(`cap_usd = ?`, `cap_source = ?`, `cap_rel_sd = NULL`);
        setBinds.push(targetCap, nextCapSource);
        if (siblingWin && siblingWin.cap_source !== 'admin_override') {
          syncLinked5hCapUsd = derive5hCapFrom7d(poolId, targetCap);
        }
        nextCalJson = serializeCalV4State({
          ...currentCal,
          rev: currentCal.rev + 1,
          is_full_cycle: false,
          trust_start_at: null,
          p_trust_pct: null,
          trust_start_by_device: {},
          median_ring: [],
          last_calibrated_step: 0,
          last_sample: null,
          drop_alert: null,
          prev_final_cap_usd: prevFinalRes.capUsd,
          last_eval_at_ms: null,
          fin_token: null,
        });
        resetLiveCyclePrior = {
          capUsd: targetCap,
          cycleStartAt: currentCal.cycle_start_at ?? winRow?.accounting_started_at ?? null,
        };
      } else {
        const base7dCap = siblingWin?.cap_usd ?? TIER_PRESETS[planTier][poolId]['7d'];
        const linked5h = derive5hCapFrom7d(poolId, base7dCap);
        const next5hSource = siblingWin?.cap_source === 'preset' ? 'preset' : 'auto_median';
        setClauses.push(`cap_usd = ?`, `cap_source = ?`, `cap_rel_sd = NULL`);
        setBinds.push(linked5h, next5hSource);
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

    const willWriteCal = Boolean(
      (opts.triggerAutoRecalibrate && windowType === '7d') || (opts.resetAccountingNow && winRow),
    );
    let calCycleGuardSql = '';
    let calCycleGuardBinds: unknown[] = [];
    if (willWriteCal) {
      if (calRow === null) {
        calCycleGuardSql = ` AND NOT EXISTS (SELECT 1 FROM config_kv WHERE group_id = ? AND key = ?)`;
        calCycleGuardBinds = [groupId, calKey];
      } else if (currentCal.cycle_start_at !== null) {
        calCycleGuardSql = ` AND EXISTS (SELECT 1 FROM config_kv WHERE group_id = ? AND key = ? AND json_extract(value_json, '$.cycle_start_at') = ?)`;
        calCycleGuardBinds = [groupId, calKey, currentCal.cycle_start_at];
      } else {
        calCycleGuardSql = ` AND EXISTS (SELECT 1 FROM config_kv WHERE group_id = ? AND key = ? AND json_extract(value_json, '$.cycle_start_at') IS NULL)`;
        calCycleGuardBinds = [groupId, calKey];
      }
    }

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    const updateIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(
        `UPDATE quota_windows
         SET ${setClauses.join(', ')}
         WHERE group_id = ? AND pool_id = ? AND window_type = ?${sessionGuard.sql}${calCycleGuardSql}`,
      ).bind(
        ...setBinds,
        groupId,
        poolId,
        windowType,
        ...sessionGuard.binds,
        ...calCycleGuardBinds,
      ),
    );

    if (syncLinked5hCapUsd !== null) {
      stmts.push(
        c.env.DB.prepare(
          buildWindowCapUpdateSql(`${sessionGuard.sql}${calCycleGuardSql}`, true),
        ).bind(
          syncLinked5hCapUsd,
          'auto_median',
          nowIso,
          groupId,
          poolId,
          '5h',
          ...sessionGuard.binds,
          ...calCycleGuardBinds,
        ),
      );
    }

    let nextCycleHistoryJson: string | null = null;
    if (opts.resetAccountingNow && winRow) {
      if (windowType === '7d') {
        const closingMeta = buildClosingMetaFromCalState(currentCal, winRow);
        const ledger = parsePool7dCycleLedger(ledgerRow?.value_json);
        const reconciled = reconcileManualReset7dCycleLedger(
          ledger.pools[poolId],
          winRow.reset_at,
          nowIso,
          nowMs,
          closingMeta,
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

      if (!opts.triggerAutoRecalibrate) {
        nextCalJson = serializeCalV4State({
          ...currentCal,
          rev: currentCal.rev + 1,
          cycle_start_at: nowIso,
          cycle_end_at: winRow.reset_at,
          is_full_cycle: false,
          trust_start_at: null,
          p_trust_pct: null,
          trust_start_by_device: {},
          median_ring: [],
          last_calibrated_step: 0,
          last_sample: null,
          drop_alert: null,
          last_eval_at_ms: null,
          fin_token: null,
        });
      }
    }

    if (opts.triggerAutoRecalibrate) {
      stmts.push(
        c.env.DB.prepare(
          buildDeleteLegacyCalKeysSql(`${sessionGuard.sql}${winExistsSql}${calCycleGuardSql}`),
        ).bind(
          groupId,
          `cal3:${poolId}:${windowType}`,
          `cal2:${poolId}:${windowType}`,
          `cal:${poolId}:${windowType}`,
          ...sessionGuard.binds,
          ...winExistsBinds,
          ...calCycleGuardBinds,
        ),
      );
      if (resetLiveCyclePrior?.cycleStartAt) {
        stmts.push(
          c.env.DB.prepare(
            buildResetLiveCapCycleSql(`${sessionGuard.sql}${calCycleGuardSql}`),
          ).bind(
            resetLiveCyclePrior.capUsd,
            LEGACY_REL_SD_SENTINEL,
            nowIso,
            groupId,
            poolId,
            resetLiveCyclePrior.cycleStartAt,
            ...sessionGuard.binds,
            ...calCycleGuardBinds,
          ),
        );
      }
    }

    if (nextCycleHistoryJson !== null) {
      stmts.push(
        c.env.DB.prepare(
          buildConfigKvUpsertWithGuardSql(`${sessionGuard.sql}${winExistsSql}${calCycleGuardSql}`),
        ).bind(
          CYCLE_HISTORY_7D_KEY,
          nextCycleHistoryJson,
          nowIso,
          groupId,
          ...sessionGuard.binds,
          ...winExistsBinds,
          ...calCycleGuardBinds,
        ),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        `${sessionGuard.sql}${winExistsSql}${calCycleGuardSql}`,
        [...sessionGuard.binds, ...winExistsBinds, ...calCycleGuardBinds],
      ),
    );

    if (nextCalJson !== null) {
      stmts.push(
        c.env.DB.prepare(
          buildConfigKvUpsertWithGuardSql(`${sessionGuard.sql}${winExistsSql}${calCycleGuardSql}`),
        ).bind(
          calKey,
          nextCalJson,
          nowIso,
          groupId,
          ...sessionGuard.binds,
          ...winExistsBinds,
          ...calCycleGuardBinds,
        ),
      );
    }

    stmts.push(
      c.env.DB.prepare(
        `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
      ).bind(groupId),
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, windowType),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[updateIdx]?.meta?.changes ?? 0) === 0) {
      if (!winRow) {
        return jsonError(c, 404, 'not_found', `Window ${poolId}/${windowType} not found`);
      }
      if (attempt === 0) continue;
      return jsonError(
        c,
        409,
        'conflict',
        `Window ${poolId}/${windowType} changed concurrently; please retry`,
      );
    }

    const verRow =
      (batchRes[batchRes.length - 2]?.results?.[0] as { v?: number } | undefined) ?? undefined;
    const updated = batchRes[batchRes.length - 1]?.results?.[0] as QuotaWindowRecord | undefined;

    return c.json({
      window: updated!,
      state_version: Number(verRow?.v ?? 1),
    });
  }

  return jsonError(
    c,
    409,
    'conflict',
    `Window ${poolId}/${windowType} changed concurrently; please retry`,
  );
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

    const rawMode = c.req.query('mode');
    let mode: BreakdownMode = 'cycle';
    if (rawMode !== undefined) {
      const parsedMode = BreakdownModeSchema.safeParse(rawMode);
      if (!parsedMode.success) {
        return jsonError(c, 400, 'bad_request', "Invalid mode (must be 'cycle' or 'calendar')");
      }
      mode = parsedMode.data;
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

    if (mode === 'calendar' && poolId !== null) {
      return jsonError(
        c,
        400,
        'bad_request',
        'pool_id cannot be combined with mode=calendar on /v1/breakdown',
      );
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
      { mode, poolId },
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

    const rawMode = c.req.query('mode');
    let mode: BreakdownMode = 'cycle';
    if (rawMode !== undefined) {
      const parsedMode = BreakdownModeSchema.safeParse(rawMode);
      if (!parsedMode.success) {
        return jsonError(c, 400, 'bad_request', "Invalid mode (must be 'cycle' or 'calendar')");
      }
      mode = parsedMode.data;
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
        (cursor.mode ?? 'cycle') !== mode ||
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

    let timelines: Awaited<ReturnType<typeof loadPool7dTimelines>>;
    if (mode === 'calendar') {
      timelines = await loadCalendar7dTimelines(
        c.env.DB,
        groupId,
        groupConfig.retention_days,
        nowMs,
      );
    } else {
      const windowsRes = await c.env.DB.prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ? AND window_type = '7d'`,
      )
        .bind(groupId)
        .all<QuotaWindowRecord>();
      const win7dMap = new Map<PoolId, QuotaWindowRecord>();
      for (const w of windowsRes.results ?? []) {
        win7dMap.set(w.pool_id, w);
      }

      timelines = await loadPool7dTimelines(
        c.env.DB,
        groupId,
        win7dMap,
        groupConfig.retention_days,
        nowMs,
      );
    }
    const minCycle =
      mode === 'calendar'
        ? timelines.gemini.minCycle
        : poolId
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
            ...(mode === 'calendar' ? { mode } : {}),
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
      mode,
      cycle: effectiveCycle,
      window_start: windowStartIso,
      window_end: windowEndIso,
      events,
      next_cursor: nextCursor,
      has_more: hasMore,
    };

    return c.json(resp);
  });

  // GET /v1/admin/calibration (D10: per pool x window current estimate, gaps, alert, points[], last <=12 finalized cycles)
  router.get('/v1/admin/calibration', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const guard = await requireAdmin(c, nowIso, false);
    if (!guard.ok) return guard.response;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    const payload = await getAdminCalibrationResponse(c.env.DB, groupRes.groupId, nowMs);
    if (!payload) {
      return jsonError(c, 404, 'not_found', `Active group '${groupRes.groupId}' not found`);
    }
    return c.json(payload);
  });

  // PUT /v1/admin/windows/:pool/:win/cap — manual lock/set fixed cap or unlock back to auto
  router.put('/v1/admin/windows/:pool/:win/cap', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const poolParsed = PoolIdSchema.safeParse(c.req.param('pool'));
    const winParsed = WindowTypeSchema.safeParse(c.req.param('win'));
    if (!poolParsed.success || !winParsed.success) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool or window');
    }
    const poolId = poolParsed.data;
    const windowType = winParsed.data;

    const bodyParsed = await parseJsonBody(c, UpdateWindowCapInputSchema);
    if (!bodyParsed.ok) return bodyParsed.response;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const calKey = calKvKey(poolId, '7d');
    const [gRes, win7Res, win5Res, calRes, ledgerRes] = await c.env.DB.batch([
      c.env.DB.prepare(`SELECT plan_tier FROM groups WHERE group_id = ?`).bind(groupId),
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '7d'),
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '5h'),
      c.env.DB.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, calKey),
      c.env.DB.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, CYCLE_HISTORY_7D_KEY),
    ]);
    const gRow = (gRes?.results?.[0] as { plan_tier?: string } | undefined) ?? null;
    const win7 = (win7Res?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const win5 = (win5Res?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const targetWin = windowType === '7d' ? win7 : win5;
    if (!targetWin) {
      return jsonError(c, 404, 'not_found', `Window ${poolId}/${windowType} not found`);
    }

    const calRow = (calRes?.results?.[0] as { value_json?: string } | undefined) ?? null;
    const cal7 = deserializeCalV4State(calRow?.value_json);
    const planTier = normalizePlanTier(gRow?.plan_tier);
    const preset7d = TIER_PRESETS[planTier][poolId]['7d'];

    let nextCapUsd: number;
    let nextCapSource: 'admin_override' | 'auto_median' | 'preset';
    let sync5hUsd: number | null = null;
    let nextCal7Json: string | null = null;

    if (bodyParsed.data.mode === 'manual') {
      nextCapUsd = roundPositiveCapUsd(bodyParsed.data.cap_usd);
      nextCapSource = 'admin_override';
      if (windowType === '7d') {
        if (win5 && win5.cap_source !== 'admin_override') {
          sync5hUsd = derive5hCapFrom7d(poolId, nextCapUsd);
        }
        if (cal7.drop_alert !== null) {
          nextCal7Json = serializeCalV4State({
            ...cal7,
            rev: cal7.rev + 1,
            drop_alert: null,
          });
        }
      }
    } else if (windowType === '5h') {
      const cap7d = win7?.cap_usd ?? preset7d;
      nextCapUsd = derive5hCapFrom7d(poolId, cap7d);
      nextCapSource = win7?.cap_source === 'preset' ? 'preset' : 'auto_median';
    } else {
      const ledgerEntries = parsePool7dCycleLedger(
        (ledgerRes?.results?.[0] as { value_json?: string } | undefined)?.value_json,
      ).pools[poolId];
      const currentCycleStart =
        cal7.cycle_start_at ?? win7?.accounting_started_at ?? '9999-12-31T23:59:59Z';
      const prevFinal = await resolveImmediatePrevFinalizedCap(
        c.env.DB,
        groupId,
        poolId,
        currentCycleStart,
        ledgerEntries,
      );
      if (cal7.last_sample && cal7.drop_alert === null) {
        nextCapUsd = roundPositiveCapUsd(cal7.last_sample.implied_cap_usd);
        nextCapSource = 'auto_median';
      } else if (prevFinal.capUsd !== null) {
        nextCapUsd = roundPositiveCapUsd(prevFinal.capUsd);
        nextCapSource = 'auto_median';
      } else {
        nextCapUsd = preset7d;
        nextCapSource = 'preset';
      }
      if (win5 && win5.cap_source !== 'admin_override') {
        sync5hUsd = derive5hCapFrom7d(poolId, nextCapUsd);
      }
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    const winIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(buildWindowCapUpdateSql(sessionGuard.sql, false)).bind(
        nextCapUsd,
        nextCapSource,
        nowIso,
        groupId,
        poolId,
        windowType,
        ...sessionGuard.binds,
      ),
    );

    if (sync5hUsd !== null) {
      stmts.push(
        c.env.DB.prepare(buildWindowCapUpdateSql(sessionGuard.sql, true)).bind(
          sync5hUsd,
          nextCapSource === 'preset' ? 'preset' : 'auto_median',
          nowIso,
          groupId,
          poolId,
          '5h',
          ...sessionGuard.binds,
        ),
      );
    }

    if (nextCal7Json !== null) {
      stmts.push(
        c.env.DB.prepare(buildConfigKvUpsertWithGuardSql(sessionGuard.sql)).bind(
          calKey,
          nextCal7Json,
          nowIso,
          groupId,
          ...sessionGuard.binds,
        ),
      );
    }

    stmts.push(
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        sessionGuard.sql,
        sessionGuard.binds,
      ),
      c.env.DB.prepare(
        `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
      ).bind(groupId),
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, windowType),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[winIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Window ${poolId}/${windowType} not found`);
    }

    const verRow =
      (batchRes[batchRes.length - 2]?.results?.[0] as { v?: number } | undefined) ?? undefined;
    const updated = batchRes[batchRes.length - 1]?.results?.[0] as QuotaWindowRecord | undefined;
    return c.json({
      window: updated!,
      state_version: Number(verRow?.v ?? 1),
    });
  });

  // POST /v1/admin/windows/:pool/7d/apply-measured — one-click apply pending measured 7D cap
  router.post('/v1/admin/windows/:pool/7d/apply-measured', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const poolParsed = PoolIdSchema.safeParse(c.req.param('pool'));
    if (!poolParsed.success) {
      return jsonError(c, 400, 'bad_request', 'Invalid pool');
    }
    const poolId = poolParsed.data;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const calKey = calKvKey(poolId, '7d');
    const [win7Res, win5Res, calRes] = await c.env.DB.batch([
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '7d'),
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '5h'),
      c.env.DB.prepare(SQL_Q9_CONFIG_KV_GET).bind(groupId, calKey),
    ]);
    const win7 = (win7Res?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    const win5 = (win5Res?.results?.[0] as QuotaWindowRecord | undefined) ?? null;
    if (!win7) {
      return jsonError(c, 404, 'not_found', `Window ${poolId}/7d not found`);
    }
    const cal7 = deserializeCalV4State(
      (calRes?.results?.[0] as { value_json?: string } | undefined)?.value_json,
    );
    const measuredCap = cal7.drop_alert?.measured_cap_usd ?? cal7.last_sample?.implied_cap_usd;
    const measuredPct = cal7.drop_alert?.p_used_pct ?? cal7.last_sample?.p_used_pct ?? 0;
    const measuredUsd = cal7.drop_alert?.u_usd ?? cal7.last_sample?.u_usd ?? 0;
    if (!measuredCap || !Number.isFinite(measuredCap) || measuredCap <= 0) {
      return jsonError(c, 400, 'bad_request', 'No measured calibration sample available to apply');
    }

    const appliedCap = roundPositiveCapUsd(measuredCap);
    const nextStep = Math.max(cal7.last_calibrated_step, milestoneStepForPct(measuredPct));
    const nextCal7Json = serializeCalV4State({
      ...cal7,
      rev: cal7.rev + 1,
      last_calibrated_step: nextStep,
      drop_alert: null,
    });

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    const winIdx = stmts.length;
    stmts.push(
      c.env.DB.prepare(buildWindowCapUpdateSql(sessionGuard.sql, false)).bind(
        appliedCap,
        'auto_median',
        nowIso,
        groupId,
        poolId,
        '7d',
        ...sessionGuard.binds,
      ),
    );

    if (win5 && win5.cap_source !== 'admin_override') {
      stmts.push(
        c.env.DB.prepare(buildWindowCapUpdateSql(sessionGuard.sql, true)).bind(
          derive5hCapFrom7d(poolId, appliedCap),
          'auto_median',
          nowIso,
          groupId,
          poolId,
          '5h',
          ...sessionGuard.binds,
        ),
      );
    }

    const cycleStart = cal7.cycle_start_at ?? win7.accounting_started_at;
    if (cycleStart) {
      stmts.push(
        c.env.DB.prepare(buildApplyMeasuredCapCycleSql(sessionGuard.sql)).bind(
          appliedCap,
          measuredUsd,
          measuredPct,
          nowIso,
          groupId,
          poolId,
          cycleStart,
          ...sessionGuard.binds,
        ),
      );
    }

    stmts.push(
      c.env.DB.prepare(buildConfigKvUpsertWithGuardSql(sessionGuard.sql)).bind(
        calKey,
        nextCal7Json,
        nowIso,
        groupId,
        ...sessionGuard.binds,
      ),
      ...buildBumpStateVersionStatements(
        c.env.DB,
        groupId,
        nowIso,
        true,
        sessionGuard.sql,
        sessionGuard.binds,
      ),
      c.env.DB.prepare(
        `SELECT CAST(value_json AS INTEGER) AS v FROM config_kv WHERE group_id = ? AND key = 'state_version'`,
      ).bind(groupId),
      c.env.DB.prepare(SQL_Q8_QUOTA_WINDOW_SINGLE).bind(groupId, poolId, '7d'),
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if ((batchRes[winIdx]?.meta?.changes ?? 0) === 0) {
      return jsonError(c, 404, 'not_found', `Window ${poolId}/7d not found`);
    }

    const verRow =
      (batchRes[batchRes.length - 2]?.results?.[0] as { v?: number } | undefined) ?? undefined;
    const updated = batchRes[batchRes.length - 1]?.results?.[0] as QuotaWindowRecord | undefined;
    return c.json({
      window: updated!,
      state_version: Number(verRow?.v ?? 1),
    });
  });

  const windowActions = {
    reset: { resetAccountingNow: true },
    recalibrate: { triggerAutoRecalibrate: true },
  };
  for (const [action, options] of Object.entries(windowActions)) {
    router.post(`/v1/admin/windows/:pool/:win/${action}`, async (c) => {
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

      return applyWindowAction(
        c,
        guard.auth,
        groupRes.groupId,
        poolParsed.data,
        winParsed.data,
        options,
        nowIso,
      );
    });
  }

  return router;
}
