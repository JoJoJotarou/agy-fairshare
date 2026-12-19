import { Hono } from 'hono';
import { z } from 'zod';
import { QUERY_GROUP_OBSERVED_MODELS_SQL, SQL_GROUP_MEMBERS_WITH_PERSON } from '../db/queries.js';
import { normalizePlanTier, toUtcIso, validateGroupConfig } from '../defaults.js';
import {
  buildAdminSessionGuardClause,
  buildAdminSessionVerifyStmt,
  buildPresetCapSyncStatements,
  isWorkerOperator,
  jsonError,
  parseJsonBody,
  rejectRevokedAdminSession,
  requireAdmin,
  resolveTargetGroupId,
  toMemberRecordsWithNormalizedShares,
  type RouteDeps,
} from '../middleware.js';
import {
  mergeNotifiersConfig,
  redactGroupConfigForClient,
  sendTestNotifications,
  validateNotifierConfigForGroup,
} from '../notify.js';
import { materializeEffectiveModelRates, validateModelRates } from '../pricing.js';
import { repriceActiveGroupsUnpricedEvents, repriceGroupUnpricedEvents } from '../reprice.js';
import {
  buildBumpStateVersionStatements,
  getGlobalModelRates,
  getGroupConfig,
  getModelRates,
  getStateVersion,
} from '../state.js';
import { floorUtcHour } from '../storage/usageStore.js';
import type {
  DeviceRecord,
  Env,
  GroupConfig,
  MemberDbRow,
  ModelRates,
  QuotaWindowRecord,
} from '../types.js';
import {
  buildUpstreamResolvedPrices,
  buildUpstreamSyncStatus,
  getUpstreamPriceCatalog,
  syncUpstreamModelPrices,
} from '../upstreamPrices.js';

const UpdateConfigBodySchema = z
  .object({
    group_config: z.unknown().optional(),
    model_rates: z.unknown().optional(),
  })
  .refine((d) => d.group_config !== undefined || d.model_rates !== undefined, {
    message: 'Provide group_config and/or model_rates',
  });

const RawObjectSchema = z.record(z.string(), z.unknown());

async function listGroupObservedModels(
  db: D1Database,
  groupId: string,
  nowMs: number,
): Promise<string[]> {
  const sinceHour = floorUtcHour(toUtcIso(nowMs - 30 * 86400 * 1000));
  const res = await db
    .prepare(QUERY_GROUP_OBSERVED_MODELS_SQL)
    .bind(groupId, sinceHour)
    .all<{ model: string }>();
  return (res.results ?? [])
    .map((r) => r.model)
    .filter((m) => typeof m === 'string' && m.length > 0);
}

export function createConfigRoutes(deps: RouteDeps) {
  const router = new Hono<{ Bindings: Env }>();

  // GET /v1/admin/overview
  router.get('/v1/admin/overview', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const guard = await requireAdmin(c, nowIso, false);
    if (!guard.ok) return guard.response;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const [
      membersRes,
      devicesRes,
      windowsRes,
      groupConfig,
      modelRates,
      upstreamCatalog,
      observedModels,
    ] = await Promise.all([
      c.env.DB.prepare(SQL_GROUP_MEMBERS_WITH_PERSON).bind(groupId).all<MemberDbRow>(),
      c.env.DB.prepare(
        `SELECT device_id, device_name, user_id, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms
         FROM devices
         WHERE group_id = ?
         ORDER BY last_seen_at DESC`,
      )
        .bind(groupId)
        .all<DeviceRecord>(),
      c.env.DB.prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, cap_rel_sd, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?
         ORDER BY pool_id ASC, window_type ASC`,
      )
        .bind(groupId)
        .all<QuotaWindowRecord>(),
      getGroupConfig(c.env.DB, groupId),
      getModelRates(c.env.DB, groupId),
      getUpstreamPriceCatalog(c.env.DB),
      listGroupObservedModels(c.env.DB, groupId, nowMs),
    ]);

    const windows = windowsRes.results ?? [];
    const nowDateUtc = nowIso.slice(0, 10);

    return c.json({
      members: toMemberRecordsWithNormalizedShares(membersRes.results ?? []),
      devices: devicesRes.results ?? [],
      windows,
      group_config: redactGroupConfigForClient(groupConfig),
      model_rates: materializeEffectiveModelRates(modelRates, upstreamCatalog, nowDateUtc),
      upstream_sync: buildUpstreamSyncStatus(upstreamCatalog, nowDateUtc),
      upstream_prices: buildUpstreamResolvedPrices(upstreamCatalog, nowDateUtc),
      observed_models: observedModels,
    });
  });

  // PUT /v1/admin/config
  router.put('/v1/admin/config', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c, UpdateConfigBodySchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);

    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);

    if (body.group_config !== undefined) {
      const check = validateGroupConfig(body.group_config);
      if (!check.ok) {
        return jsonError(c, 400, 'bad_request', check.message);
      }
      const existingGroup = await c.env.DB.prepare(
        `SELECT plan_tier, name FROM groups WHERE group_id = ?`,
      )
        .bind(groupId)
        .first<{ plan_tier: string; name: string }>();
      const currentCfg = await getGroupConfig(c.env.DB, groupId, existingGroup);
      const mergedNotifiers = mergeNotifiersConfig(currentCfg.notifiers, check.value.notifiers);
      const cfg: GroupConfig = {
        ...check.value,
        group_name: check.value.group_name.trim(),
        notifiers: mergedNotifiers,
      };
      if (Array.isArray(cfg.fairness.pool_low_thresholds_pct)) {
        const normalized = [...cfg.fairness.pool_low_thresholds_pct].sort((a, b) => b - a);
        cfg.fairness.pool_low_thresholds_pct = normalized;
        cfg.fairness.pool_low_pct = normalized[0] ?? 0;
      } else if (typeof cfg.fairness.pool_low_pct === 'number') {
        const rounded = Math.round(cfg.fairness.pool_low_pct);
        cfg.fairness.pool_low_pct = rounded;
        cfg.fairness.pool_low_thresholds_pct = rounded > 0 ? [rounded] : [];
      }
      // P0-1 & S-P0-3: Strictly enforce group-scoped notifier env bindings & URL validation
      const notifierCheck = validateNotifierConfigForGroup(groupId, cfg.notifiers, c.env);
      if (!notifierCheck.ok) {
        return jsonError(c, notifierCheck.status, notifierCheck.error, notifierCheck.message);
      }
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, 'group_config', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(groupId, JSON.stringify(cfg), nowIso, ...sessionGuard.binds),
        c.env.DB.prepare(
          `UPDATE groups SET name = ?, plan_tier = ? WHERE group_id = ?${sessionGuard.sql}`,
        ).bind(cfg.group_name, cfg.plan_tier, groupId, ...sessionGuard.binds),
      );
      if (existingGroup && cfg.plan_tier !== normalizePlanTier(existingGroup.plan_tier)) {
        stmts.push(
          ...buildPresetCapSyncStatements(
            c.env.DB,
            groupId,
            cfg.plan_tier,
            nowIso,
            sessionGuard.sql,
            sessionGuard.binds,
          ),
        );
      }
    }

    let validatedRates: ModelRates | null = null;
    if (body.model_rates !== undefined) {
      const check = validateModelRates(body.model_rates);
      if (!check.ok) {
        return jsonError(c, 400, 'bad_request', check.message);
      }
      validatedRates = check.value;
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO config_kv (group_id, key, value_json, updated_at)
           SELECT ?, 'model_rates', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}
           ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(groupId, JSON.stringify(validatedRates), nowIso, ...sessionGuard.binds),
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
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    const verRow =
      (batchRes[batchRes.length - 1]?.results?.[0] as { v?: number } | undefined) ?? undefined;
    let stateVersion = Number(verRow?.v ?? 1);
    let repricedEvents: number | undefined;

    if (validatedRates !== null) {
      const estimatedUsedD1Calls =
        (guard.auth.kind === 'web_session' ? 1 : 0) +
        1 /* resolveTargetGroupId */ +
        (body.group_config !== undefined ? 2 : 0) +
        stmts.length +
        2; /* reserve getUpstreamPriceCatalog + getStateVersion */
      const remainingRepriceBudget = Math.max(0, 46 - estimatedUsedD1Calls);
      if (remainingRepriceBudget >= 8) {
        const upstreamCatalog = await getUpstreamPriceCatalog(c.env.DB);
        const repriceRes = await repriceGroupUnpricedEvents(c.env.DB, groupId, {
          nowMs,
          modelRates: validatedRates,
          upstreamCatalog,
          maxD1Calls: remainingRepriceBudget,
          adminSessionGuard: sessionVerify ? { auth: guard.auth, nowIso } : undefined,
        });
        if (repriceRes.sessionRevoked) {
          return rejectRevokedAdminSession(c, nowIso);
        }
        repricedEvents = repriceRes.repricedEvents;
        if (repriceRes.stateVersionBumped) {
          stateVersion = await getStateVersion(c.env.DB, groupId);
        }
      } else {
        repricedEvents = 0;
      }
    }

    return c.json({
      updated_at: nowIso,
      state_version: stateVersion,
      ...(repricedEvents !== undefined ? { repriced_events: repricedEvents } : {}),
    });
  });

  // GET /v1/admin/rates
  router.get('/v1/admin/rates', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const nowDateUtc = nowIso.slice(0, 10);
    const guard = await requireAdmin(c, nowIso, false);
    if (!guard.ok) return guard.response;

    const requestedGroupId = c.req.query('group_id')?.trim();
    if (requestedGroupId) {
      const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, requestedGroupId);
      if (!groupRes.ok) {
        return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
      }
      const [rates, upstreamCatalog, observedModels] = await Promise.all([
        getModelRates(c.env.DB, groupRes.groupId),
        getUpstreamPriceCatalog(c.env.DB),
        listGroupObservedModels(c.env.DB, groupRes.groupId, nowMs),
      ]);
      return c.json({
        model_rates: materializeEffectiveModelRates(rates, upstreamCatalog, nowDateUtc),
        upstream_sync: buildUpstreamSyncStatus(upstreamCatalog, nowDateUtc),
        upstream_prices: buildUpstreamResolvedPrices(upstreamCatalog, nowDateUtc),
        observed_models: observedModels,
      });
    }

    const [rates, upstreamCatalog] = await Promise.all([
      getGlobalModelRates(c.env.DB),
      getUpstreamPriceCatalog(c.env.DB),
    ]);
    return c.json({
      model_rates: materializeEffectiveModelRates(rates, upstreamCatalog, nowDateUtc),
      upstream_sync: buildUpstreamSyncStatus(upstreamCatalog, nowDateUtc),
      upstream_prices: buildUpstreamResolvedPrices(upstreamCatalog, nowDateUtc),
    });
  });

  // POST /v1/admin/rates/sync
  router.post('/v1/admin/rates/sync', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const nowDateUtc = nowIso.slice(0, 10);
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const requestedGroupId = c.req.query('group_id')?.trim();
    let targetGroupId: string | null = null;
    if (requestedGroupId) {
      const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, requestedGroupId);
      if (!groupRes.ok) {
        return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
      }
      targetGroupId = groupRes.groupId;
    }

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const adminSessionGuard = sessionVerify
      ? {
          verifyStmt: sessionVerify,
          guardClause: sessionGuard.sql,
          guardBinds: sessionGuard.binds,
        }
      : undefined;

    const syncRes = await syncUpstreamModelPrices(c.env.DB, {
      nowMs,
      force: true,
      fetchImpl: c.env.UPSTREAM_PRICE_SYNC_FETCH,
      adminSessionGuard,
    });

    if (syncRes.sessionRevoked) {
      return rejectRevokedAdminSession(c, nowIso);
    }

    const repriceSessionGuard = sessionVerify ? { auth: guard.auth, nowIso } : undefined;
    let rawRates: ModelRates;
    let observedModels: string[] | undefined;
    let repricedEvents = 0;

    if (targetGroupId) {
      rawRates = await getModelRates(c.env.DB, targetGroupId);
      const repriceRes = await repriceGroupUnpricedEvents(c.env.DB, targetGroupId, {
        nowMs,
        modelRates: rawRates,
        upstreamCatalog: syncRes.catalog,
        maxD1Calls: 28,
        adminSessionGuard: repriceSessionGuard,
      });
      if (repriceRes.sessionRevoked) {
        return rejectRevokedAdminSession(c, nowIso);
      }
      repricedEvents = repriceRes.repricedEvents;
      observedModels = await listGroupObservedModels(c.env.DB, targetGroupId, nowMs);
    } else {
      const repriceRes = await repriceActiveGroupsUnpricedEvents(c.env.DB, {
        nowMs,
        upstreamCatalog: syncRes.catalog,
        maxD1Calls: 30,
        adminSessionGuard: repriceSessionGuard,
      });
      if (repriceRes.sessionRevoked) {
        return rejectRevokedAdminSession(c, nowIso);
      }
      repricedEvents = repriceRes.repricedEvents;
      rawRates = await getGlobalModelRates(c.env.DB);
    }

    return c.json({
      synced_at: syncRes.catalog.synced_at,
      changed: syncRes.changed,
      repriced_events: repricedEvents,
      upstream_sync: buildUpstreamSyncStatus(syncRes.catalog, nowDateUtc),
      upstream_prices: buildUpstreamResolvedPrices(syncRes.catalog, nowDateUtc),
      model_rates: materializeEffectiveModelRates(rawRates, syncRes.catalog, nowDateUtc),
      ...(observedModels !== undefined ? { observed_models: observedModels } : {}),
    });
  });

  // PUT /v1/admin/rates
  router.put('/v1/admin/rates', async (c) => {
    const nowMs = deps.getNow().getTime();
    const nowIso = toUtcIso(nowMs);
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const parsed = await parseJsonBody(c, RawObjectSchema);
    if (!parsed.ok) return parsed.response;
    const raw = parsed.data;
    const ratesCandidate = raw.model_rates !== undefined ? raw.model_rates : raw;
    const check = validateModelRates(ratesCandidate);
    if (!check.ok) {
      return jsonError(c, 400, 'bad_request', check.message);
    }

    const validatedRates: ModelRates = { ...check.value, updated_at: nowIso };
    const requestedGroupId = c.req.query('group_id')?.trim();

    // Global Hub-wide model_rates mode when operator omits ?group_id=
    if (!requestedGroupId && isWorkerOperator(guard.auth)) {
      const allGroupsRes = await c.env.DB.prepare(
        `SELECT group_id FROM groups WHERE status IN ('active', 'archived')`,
      ).all<{ group_id: string }>();
      const groupIds = (allGroupsRes.results ?? []).map((r) => r.group_id);

      const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
      const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
      const ratesJson = JSON.stringify(validatedRates);

      const headStmts: D1PreparedStatement[] = [];
      if (sessionVerify) headStmts.push(sessionVerify);
      headStmts.push(
        c.env.DB.prepare(
          `INSERT INTO global_kv (key, value_json, updated_at)
           SELECT 'model_rates', ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${sessionGuard.sql}
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).bind(ratesJson, nowIso, ...sessionGuard.binds),
      );
      const headRes = await c.env.DB.batch(headStmts);
      if (sessionVerify && (headRes[0]?.meta?.changes ?? 0) === 0) {
        return rejectRevokedAdminSession(c, nowIso);
      }

      let estimatedUsedD1Calls = (guard.auth.kind === 'web_session' ? 1 : 0) + 1 + headStmts.length;

      const GROUPS_PER_BATCH = 10;
      for (let i = 0; i < groupIds.length; i += GROUPS_PER_BATCH) {
        const slice = groupIds.slice(i, i + GROUPS_PER_BATCH);
        const chunkStmts: D1PreparedStatement[] = [];
        for (const gid of slice) {
          chunkStmts.push(
            c.env.DB.prepare(
              `INSERT INTO config_kv (group_id, key, value_json, updated_at)
               SELECT ?, 'model_rates', ?, ?
               FROM (SELECT 1)
               WHERE 1 = 1${sessionGuard.sql}
               ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
            ).bind(gid, ratesJson, nowIso, ...sessionGuard.binds),
            ...buildBumpStateVersionStatements(
              c.env.DB,
              gid,
              nowIso,
              true,
              sessionGuard.sql,
              sessionGuard.binds,
            ),
          );
        }
        if (chunkStmts.length > 0) {
          await c.env.DB.batch(chunkStmts);
          estimatedUsedD1Calls += chunkStmts.length;
        }
      }

      let repricedEvents = 0;
      // Reserve 1 D1 call for getUpstreamPriceCatalog + at least 8 calls for repricing
      const remainingBudget = Math.max(0, 44 - estimatedUsedD1Calls - 1);
      if (remainingBudget >= 8) {
        const upstreamCatalog = await getUpstreamPriceCatalog(c.env.DB);
        const repriceRes = await repriceActiveGroupsUnpricedEvents(c.env.DB, {
          nowMs,
          upstreamCatalog,
          sharedModelRates: validatedRates,
          maxD1Calls: remainingBudget,
          adminSessionGuard: sessionVerify ? { auth: guard.auth, nowIso } : undefined,
        });
        if (repriceRes.sessionRevoked) {
          return rejectRevokedAdminSession(c, nowIso);
        }
        repricedEvents = repriceRes.repricedEvents;
      }

      return c.json({
        updated_at: nowIso,
        updated_groups: groupIds.length,
        state_version: 1,
        repriced_events: repricedEvents,
      });
    }

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, requestedGroupId);
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }
    const groupId = groupRes.groupId;

    const sessionVerify = buildAdminSessionVerifyStmt(c.env.DB, guard.auth, nowIso);
    const sessionGuard = buildAdminSessionGuardClause(guard.auth, nowIso);
    const ratesJson = JSON.stringify(validatedRates);
    const stmts: D1PreparedStatement[] = [];
    if (sessionVerify) stmts.push(sessionVerify);
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         SELECT ?, 'model_rates', ?, ?
         FROM (SELECT 1)
         WHERE 1 = 1${sessionGuard.sql}
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).bind(groupId, ratesJson, nowIso, ...sessionGuard.binds),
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
    );

    const batchRes = await c.env.DB.batch(stmts);
    if (sessionVerify && (batchRes[0]?.meta?.changes ?? 0) === 0) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    const verRow =
      (batchRes[batchRes.length - 1]?.results?.[0] as { v?: number } | undefined) ?? undefined;
    let stateVersion = Number(verRow?.v ?? 1);

    const upstreamCatalog = await getUpstreamPriceCatalog(c.env.DB);
    const repriceRes = await repriceGroupUnpricedEvents(c.env.DB, groupId, {
      nowMs,
      modelRates: validatedRates,
      upstreamCatalog,
      maxD1Calls: 28,
      adminSessionGuard: sessionVerify ? { auth: guard.auth, nowIso } : undefined,
    });
    if (repriceRes.sessionRevoked) {
      return rejectRevokedAdminSession(c, nowIso);
    }
    if (repriceRes.stateVersionBumped) {
      stateVersion = await getStateVersion(c.env.DB, groupId);
    }

    return c.json({
      updated_at: nowIso,
      state_version: stateVersion,
      repriced_events: repriceRes.repricedEvents,
    });
  });

  // POST /v1/admin/notify-test (canonical single route; /v1/admin/notify/test alias removed)
  router.post('/v1/admin/notify-test', async (c) => {
    const nowIso = toUtcIso(deps.getNow());
    const guard = await requireAdmin(c, nowIso, true);
    if (!guard.ok) return guard.response;

    const groupRes = await resolveTargetGroupId(c.env.DB, guard.auth, c.req.query('group_id'));
    if (!groupRes.ok) {
      return jsonError(c, groupRes.status, groupRes.error, groupRes.message);
    }

    const groupConfig = await getGroupConfig(c.env.DB, groupRes.groupId);
    const results = await sendTestNotifications(
      groupRes.groupId,
      groupConfig,
      c.env,
      nowIso,
      deps.fetchImpl,
    );
    return c.json({ results });
  });

  return router;
}
