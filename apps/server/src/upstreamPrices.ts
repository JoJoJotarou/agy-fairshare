import { UpstreamPriceCatalogSchema } from '@agy-fairshare/shared';
import {
  DELETE_ALL_BREAKDOWN_CACHE_SQL,
  SQL_GLOBAL_KV_GET,
  SQL_GLOBAL_KV_UPSERT,
} from './db/queries.js';
import { toUtcIso } from './defaults.js';
import type {
  PoolId,
  UpstreamModelPriceEntry,
  UpstreamPriceCatalog,
  UpstreamProviderId,
  UpstreamProviderSyncMeta,
  UpstreamResolvedPrice,
  UpstreamScheduledOverride,
  UpstreamSyncStatus,
} from './types.js';

export const UPSTREAM_PRICE_KV_KEY = 'upstream_model_prices';
export const UPSTREAM_PARSER_VERSION = 2;
export const ON_DEMAND_SYNC_COOLDOWN_MS = 60 * 60 * 1000;
export const FETCH_TIMEOUT_MS = 8_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export const UPSTREAM_PROVIDERS = [
  {
    provider: 'google' as const,
    pool_id: 'gemini' as const,
    url: 'https://models.dev/experimental/v2.0/providers/google.json',
  },
  {
    provider: 'anthropic' as const,
    pool_id: '3p' as const,
    url: 'https://models.dev/experimental/v2.0/providers/anthropic.json',
  },
] as const;

const UTC_DATE_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORBIDDEN_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function finiteNonNeg(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

function isValidYmdDate(ymd: string): boolean {
  if (!UTC_DATE_YMD_RE.test(ymd)) return false;
  const ms = Date.parse(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === ymd;
}

function extractCacheWritePrice(rawWrite: unknown): number | null {
  const direct = finiteNonNeg(rawWrite);
  if (direct !== null) return direct;
  if (!isPlainObject(rawWrite)) return null;
  if (Object.hasOwn(rawWrite, '5m')) {
    const fiveMin = finiteNonNeg(rawWrite['5m']);
    if (fiveMin !== null) return fiveMin;
  }
  let minVal: number | null = null;
  for (const key of Object.keys(rawWrite)) {
    const num = finiteNonNeg(rawWrite[key]);
    if (num !== null && (minVal === null || num < minVal)) {
      minVal = num;
    }
  }
  return minVal;
}

/**
 * Strictly accept ONLY pure date-gated standard-tier overrides:
 * - `when.date.gte` matches YYYY-MM-DD (and no other date bounds)
 * - `when` has NO `context`, `service_tier`, `region`, `batch`, or other keys
 * - Allows `when.not` ONLY when it excludes `{ batch: { equals: true } }`
 */
function extractPureDateEffectiveFrom(when: unknown): string | null {
  if (!isPlainObject(when)) return null;
  const keys = Object.keys(when);
  if (keys.length === 0) return null;

  for (const k of keys) {
    if (k === 'date') continue;
    if (k === 'not') {
      const notObj = when.not;
      if (!isPlainObject(notObj)) return null;
      const notKeys = Object.keys(notObj);
      if (notKeys.length !== 1 || notKeys[0] !== 'batch') return null;
      const batchObj = notObj.batch;
      if (
        !isPlainObject(batchObj) ||
        Object.keys(batchObj).length !== 1 ||
        batchObj.equals !== true
      ) {
        return null;
      }
      continue;
    }
    return null;
  }

  const dateObj = when.date;
  if (!isPlainObject(dateObj)) return null;
  const dateKeys = Object.keys(dateObj);
  if (dateKeys.length !== 1 || dateKeys[0] !== 'gte') return null;
  const gte = dateObj.gte;
  if (typeof gte !== 'string' || !isValidYmdDate(gte)) return null;
  return gte;
}

export function parseModelsDevV2Provider(
  raw: unknown,
  poolId: PoolId,
): { ok: true; models: Record<string, UpstreamModelPriceEntry> } | { ok: false; error: string } {
  if (!isPlainObject(raw) || !isPlainObject(raw.models)) {
    return { ok: false, error: 'invalid_provider_schema' };
  }

  const parsedEntries: Array<[string, UpstreamModelPriceEntry]> = [];
  const rawModels = raw.models;

  for (const rawKey of Object.keys(rawModels)) {
    if (!Object.hasOwn(rawModels, rawKey)) continue;
    const modelKey = rawKey.trim().toLowerCase();
    if (!modelKey || modelKey.length > 128 || FORBIDDEN_MODEL_KEYS.has(modelKey)) {
      continue;
    }

    const item = rawModels[rawKey];
    if (!isPlainObject(item) || !isPlainObject(item.cost) || !isPlainObject(item.cost.text)) {
      continue;
    }

    const textCost = item.cost.text;
    const inputObj = textCost.input;
    const outputObj = textCost.output;
    if (!isPlainObject(inputObj) || !isPlainObject(outputObj)) {
      continue;
    }

    const inputPrice = finiteNonNeg(inputObj.price);
    const outputPrice = finiteNonNeg(outputObj.price);
    if (inputPrice === null || outputPrice === null) {
      continue;
    }

    const cacheObj = isPlainObject(inputObj.cache) ? inputObj.cache : null;
    const cacheRead = (cacheObj ? finiteNonNeg(cacheObj.read) : null) ?? inputPrice;
    const cacheCreation = (cacheObj ? extractCacheWritePrice(cacheObj.write) : null) ?? inputPrice;

    const overridesByDate = new Map<string, UpstreamScheduledOverride>();

    if (Array.isArray(inputObj.overrides)) {
      for (const rawOv of inputObj.overrides) {
        if (!isPlainObject(rawOv)) continue;
        const effectiveFrom = extractPureDateEffectiveFrom(rawOv.when);
        if (!effectiveFrom) continue;

        const ovInput = finiteNonNeg(rawOv.price);
        const ovCacheObj = isPlainObject(rawOv.cache) ? rawOv.cache : null;
        const ovCacheRead = ovCacheObj ? finiteNonNeg(ovCacheObj.read) : null;
        const ovCacheWrite = ovCacheObj ? extractCacheWritePrice(ovCacheObj.write) : null;

        if (ovInput === null && ovCacheRead === null && ovCacheWrite === null) {
          continue;
        }
        const cur = overridesByDate.get(effectiveFrom) ?? { effective_from: effectiveFrom };
        if (ovInput !== null) cur.input_per_1m_usd = ovInput;
        if (ovCacheRead !== null) cur.cache_read_per_1m_usd = ovCacheRead;
        if (ovCacheWrite !== null) cur.cache_creation_per_1m_usd = ovCacheWrite;
        overridesByDate.set(effectiveFrom, cur);
      }
    }

    if (Array.isArray(outputObj.overrides)) {
      for (const rawOv of outputObj.overrides) {
        if (!isPlainObject(rawOv)) continue;
        const effectiveFrom = extractPureDateEffectiveFrom(rawOv.when);
        if (!effectiveFrom) continue;

        const ovOutput = finiteNonNeg(rawOv.price);
        if (ovOutput === null) continue;

        const cur = overridesByDate.get(effectiveFrom) ?? { effective_from: effectiveFrom };
        cur.output_per_1m_usd = ovOutput;
        overridesByDate.set(effectiveFrom, cur);
      }
    }

    const scheduledOverrides = Array.from(overridesByDate.values()).sort((a, b) =>
      a.effective_from.localeCompare(b.effective_from),
    );

    const entry: UpstreamModelPriceEntry = {
      pool_id: poolId,
      input_per_1m_usd: inputPrice,
      cache_read_per_1m_usd: cacheRead,
      cache_creation_per_1m_usd: cacheCreation,
      output_per_1m_usd: outputPrice,
      ...(item.status === 'deprecated' ? { deprecated: true } : {}),
      ...(scheduledOverrides.length > 0 ? { scheduled_overrides: scheduledOverrides } : {}),
    };
    parsedEntries.push([modelKey, entry]);
  }

  if (parsedEntries.length === 0) {
    return { ok: false, error: 'empty_catalog' };
  }

  parsedEntries.sort((a, b) => a[0].localeCompare(b[0]));
  const models: Record<string, UpstreamModelPriceEntry> = {};
  for (const [k, v] of parsedEntries) {
    models[k] = v;
  }
  return { ok: true, models };
}

export async function readBoundedJson(
  res: Response,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore stream cancellation failures
      }
      return { ok: false, error: `response_too_large:${declared}` };
    }
  }

  let bytes: Uint8Array;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors
          }
          return { ok: false, error: 'response_too_large' };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      return { ok: false, error: 'response_too_large' };
    }
    bytes = new Uint8Array(buf);
  }

  try {
    const text = new TextDecoder().decode(bytes);
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
}

export function resolveUpstreamEntryAtDate(
  entry: UpstreamModelPriceEntry,
  dateUtcYmd: string,
): UpstreamResolvedPrice {
  const dateYmd = dateUtcYmd.slice(0, 10);
  let input_per_1m_usd = entry.input_per_1m_usd;
  let cache_read_per_1m_usd = entry.cache_read_per_1m_usd;
  let cache_creation_per_1m_usd = entry.cache_creation_per_1m_usd;
  let output_per_1m_usd = entry.output_per_1m_usd;

  if (entry.scheduled_overrides && entry.scheduled_overrides.length > 0) {
    const sorted = [...entry.scheduled_overrides].sort((a, b) =>
      a.effective_from.localeCompare(b.effective_from),
    );
    for (const ov of sorted) {
      if (ov.effective_from <= dateYmd) {
        if (ov.input_per_1m_usd !== undefined) input_per_1m_usd = ov.input_per_1m_usd;
        if (ov.cache_read_per_1m_usd !== undefined)
          cache_read_per_1m_usd = ov.cache_read_per_1m_usd;
        if (ov.cache_creation_per_1m_usd !== undefined) {
          cache_creation_per_1m_usd = ov.cache_creation_per_1m_usd;
        }
        if (ov.output_per_1m_usd !== undefined) output_per_1m_usd = ov.output_per_1m_usd;
      }
    }
  }

  return {
    pool_id: entry.pool_id,
    input_per_1m_usd,
    cache_read_per_1m_usd,
    cache_creation_per_1m_usd,
    output_per_1m_usd,
    ...(entry.deprecated ? { deprecated: true } : {}),
  };
}

export async function getUpstreamPriceCatalog(
  db: D1Database,
): Promise<UpstreamPriceCatalog | null> {
  try {
    const row = await db
      .prepare(SQL_GLOBAL_KV_GET)
      .bind(UPSTREAM_PRICE_KV_KEY)
      .first<{ value_json: string }>();
    if (!row?.value_json) return null;
    const raw: unknown = JSON.parse(row.value_json);
    const parsed = UpstreamPriceCatalogSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function shouldTriggerOnDemandSync(
  catalog: UpstreamPriceCatalog | null,
  nowMs: number,
): boolean {
  if (!catalog?.last_attempt_at) return true;
  const lastMs = Date.parse(catalog.last_attempt_at);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= ON_DEMAND_SYNC_COOLDOWN_MS;
}

function stableSortModels(
  models: Record<string, UpstreamModelPriceEntry>,
): Record<string, UpstreamModelPriceEntry> {
  const sorted: Record<string, UpstreamModelPriceEntry> = {};
  for (const key of Object.keys(models).sort()) {
    if (!Object.hasOwn(models, key) || FORBIDDEN_MODEL_KEYS.has(key)) continue;
    sorted[key] = models[key]!;
  }
  return sorted;
}

function extractExistingProviderModels(
  catalog: UpstreamPriceCatalog | null,
  poolId: PoolId,
): Record<string, UpstreamModelPriceEntry> {
  const out: Record<string, UpstreamModelPriceEntry> = {};
  if (!catalog) return out;
  for (const key of Object.keys(catalog.models)) {
    if (!Object.hasOwn(catalog.models, key) || FORBIDDEN_MODEL_KEYS.has(key)) continue;
    const entry = catalog.models[key]!;
    if (entry.pool_id === poolId) {
      out[key] = entry;
    }
  }
  return out;
}

function maxIso(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

export interface AdminSessionSyncGuard {
  verifyStmt: D1PreparedStatement;
  guardClause: string;
  guardBinds: unknown[];
}

export interface SyncUpstreamPricesOptions {
  nowMs?: number;
  force?: boolean;
  timeoutMs?: number;
  existingCatalog?: UpstreamPriceCatalog | null;
  fetchImpl?: typeof fetch;
  adminSessionGuard?: AdminSessionSyncGuard;
}

export async function syncUpstreamModelPrices(
  db: D1Database,
  opts?: SyncUpstreamPricesOptions,
): Promise<{
  catalog: UpstreamPriceCatalog;
  changed: boolean;
  d1Calls: number;
  sessionRevoked?: boolean;
}> {
  const nowMs = opts?.nowMs ?? Date.now();
  const nowIso = toUtcIso(nowMs);
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : FETCH_TIMEOUT_MS;

  let d1Calls = 0;
  let existing: UpstreamPriceCatalog | null;
  if (opts && opts.existingCatalog !== undefined) {
    existing = opts.existingCatalog;
  } else {
    existing = await getUpstreamPriceCatalog(db);
    d1Calls += 1;
  }

  const providerResults = await Promise.all(
    UPSTREAM_PROVIDERS.map(async (spec) => {
      const preservedModels = extractExistingProviderModels(existing, spec.pool_id);
      const preservedCount = Object.keys(preservedModels).length;
      const prevMeta = existing?.providers[spec.provider];

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const headers = new Headers({ Accept: 'application/json' });
        if (
          !opts?.force &&
          existing?.parser_version === UPSTREAM_PARSER_VERSION &&
          prevMeta?.etag
        ) {
          headers.set('If-None-Match', prevMeta.etag);
        }

        const res = await fetchFn(spec.url, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });

        if (res.status === 304) {
          try {
            await res.body?.cancel();
          } catch {
            // ignore
          }
          const meta: UpstreamProviderSyncMeta = {
            provider: spec.provider,
            pool_id: spec.pool_id,
            etag: res.headers.get('etag') ?? prevMeta?.etag ?? null,
            fetched_at: nowIso,
            model_count: preservedCount,
            status: 'not_modified',
            error: null,
          };
          return { provider: spec.provider, models: preservedModels, meta };
        }

        if (res.status !== 200) {
          try {
            await res.body?.cancel();
          } catch {
            // ignore
          }
          const meta: UpstreamProviderSyncMeta = {
            provider: spec.provider,
            pool_id: spec.pool_id,
            etag: prevMeta?.etag ?? null,
            fetched_at: nowIso,
            model_count: preservedCount,
            status: 'error',
            error: `http_${res.status}`,
          };
          return { provider: spec.provider, models: preservedModels, meta };
        }

        const jsonRes = await readBoundedJson(res, MAX_RESPONSE_BYTES);
        if (!jsonRes.ok) {
          const meta: UpstreamProviderSyncMeta = {
            provider: spec.provider,
            pool_id: spec.pool_id,
            etag: prevMeta?.etag ?? null,
            fetched_at: nowIso,
            model_count: preservedCount,
            status: 'error',
            error: jsonRes.error,
          };
          return { provider: spec.provider, models: preservedModels, meta };
        }

        const parsed = parseModelsDevV2Provider(jsonRes.data, spec.pool_id);
        if (!parsed.ok) {
          const meta: UpstreamProviderSyncMeta = {
            provider: spec.provider,
            pool_id: spec.pool_id,
            etag: prevMeta?.etag ?? null,
            fetched_at: nowIso,
            model_count: preservedCount,
            status: 'error',
            error: parsed.error,
          };
          return { provider: spec.provider, models: preservedModels, meta };
        }

        const meta: UpstreamProviderSyncMeta = {
          provider: spec.provider,
          pool_id: spec.pool_id,
          etag: res.headers.get('etag') ?? null,
          fetched_at: nowIso,
          model_count: Object.keys(parsed.models).length,
          status: 'ok',
          error: null,
        };
        return { provider: spec.provider, models: parsed.models, meta };
      } catch (err) {
        const errMsg =
          err instanceof Error
            ? err.name === 'AbortError'
              ? 'timeout'
              : err.message.slice(0, 160) || 'fetch_error'
            : 'fetch_error';
        const meta: UpstreamProviderSyncMeta = {
          provider: spec.provider,
          pool_id: spec.pool_id,
          etag: prevMeta?.etag ?? null,
          fetched_at: nowIso,
          model_count: preservedCount,
          status: 'error',
          error: errMsg,
        };
        return { provider: spec.provider, models: preservedModels, meta };
      } finally {
        clearTimeout(timeoutId);
      }
    }),
  );

  // Concurrency guard: if any provider errored during this sync, re-read the latest
  // global_kv catalog so a slow failing sync NEVER overwrites a concurrent fast success.
  const anyErrored = providerResults.some((r) => r.meta.status === 'error');
  let freshExisting: UpstreamPriceCatalog | null = null;
  if (anyErrored) {
    freshExisting = await getUpstreamPriceCatalog(db);
    d1Calls += 1;
  }

  const mergedModelsRaw: Record<string, UpstreamModelPriceEntry> = {};
  const providersMap: Partial<Record<UpstreamProviderId, UpstreamProviderSyncMeta>> = {};
  let anySucceeded = false;

  for (const res of providerResults) {
    let chosenModels = res.models;
    let chosenMeta = res.meta;

    if (res.meta.status === 'error' && freshExisting) {
      const freshProviderModels = extractExistingProviderModels(freshExisting, res.meta.pool_id);
      const freshCount = Object.keys(freshProviderModels).length;
      const initialCount = Object.keys(res.models).length;
      const freshMeta = freshExisting.providers[res.provider];
      const initialMeta = existing?.providers[res.provider];
      const freshIsSuccess =
        freshMeta !== undefined &&
        (freshMeta.status === 'ok' || freshMeta.status === 'not_modified');
      const freshMetaNewer =
        freshIsSuccess &&
        (!initialMeta ||
          freshMeta.fetched_at > initialMeta.fetched_at ||
          (freshMeta.fetched_at === initialMeta.fetched_at && initialMeta.status === 'error'));
      const freshHasNewerModels =
        freshCount > 0 &&
        (initialCount === 0 ||
          (freshIsSuccess &&
            JSON.stringify(stableSortModels(freshProviderModels)) !==
              JSON.stringify(stableSortModels(res.models))));

      if (freshMetaNewer || freshHasNewerModels) {
        chosenModels = freshProviderModels;
        chosenMeta = freshMeta ?? { ...res.meta, model_count: freshCount };
      }
    }

    providersMap[res.provider] = chosenMeta;
    if (res.meta.status === 'ok' || res.meta.status === 'not_modified') {
      anySucceeded = true;
    }
    for (const key of Object.keys(chosenModels)) {
      if (!Object.hasOwn(chosenModels, key) || FORBIDDEN_MODEL_KEYS.has(key)) continue;
      mergedModelsRaw[key] = chosenModels[key]!;
    }
  }

  const baseline = freshExisting ?? existing;
  const nextModels = stableSortModels(mergedModelsRaw);
  const prevModels = baseline ? stableSortModels(baseline.models) : {};
  const changed = JSON.stringify(prevModels) !== JSON.stringify(nextModels);
  const hasModels = Object.keys(nextModels).length > 0;
  const computedSyncedAt = anySucceeded && hasModels ? nowIso : (existing?.synced_at ?? null);
  const syncedAt = maxIso(computedSyncedAt, freshExisting?.synced_at ?? null);
  const lastAttemptAt = maxIso(nowIso, freshExisting?.last_attempt_at ?? null) ?? nowIso;

  const alreadyCurrentParser =
    existing?.parser_version === UPSTREAM_PARSER_VERSION ||
    freshExisting?.parser_version === UPSTREAM_PARSER_VERSION;
  const allProvidersSucceeded = providerResults.every((r) => r.meta.status !== 'error');
  const nextParserVersion =
    alreadyCurrentParser || allProvidersSucceeded
      ? UPSTREAM_PARSER_VERSION
      : (freshExisting?.parser_version ?? existing?.parser_version);

  const nextCatalog: UpstreamPriceCatalog = {
    schema_version: '1.0.0',
    ...(nextParserVersion !== undefined ? { parser_version: nextParserVersion } : {}),
    source: 'models.dev/v2.0',
    synced_at: syncedAt,
    last_attempt_at: lastAttemptAt,
    providers: providersMap,
    models: nextModels,
  };

  const serializedCatalog = JSON.stringify(nextCatalog);

  if (opts?.adminSessionGuard) {
    const { verifyStmt, guardClause, guardBinds } = opts.adminSessionGuard;
    const stmts: D1PreparedStatement[] = [
      verifyStmt,
      db
        .prepare(
          `INSERT INTO global_kv (key, value_json, updated_at)
           SELECT ?, ?, ?
           FROM (SELECT 1)
           WHERE 1 = 1${guardClause}
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .bind(UPSTREAM_PRICE_KV_KEY, serializedCatalog, lastAttemptAt, ...guardBinds),
    ];
    if (changed) {
      stmts.push(db.prepare(`${DELETE_ALL_BREAKDOWN_CACHE_SQL}${guardClause}`).bind(...guardBinds));
    }
    const batchRes = await db.batch(stmts);
    d1Calls += stmts.length;
    if ((batchRes[0]?.meta?.changes ?? 0) === 0) {
      return {
        catalog: baseline ?? nextCatalog,
        changed: false,
        d1Calls,
        sessionRevoked: true,
      };
    }
  } else {
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(SQL_GLOBAL_KV_UPSERT)
        .bind(UPSTREAM_PRICE_KV_KEY, serializedCatalog, lastAttemptAt),
    ];
    if (changed) {
      stmts.push(db.prepare(DELETE_ALL_BREAKDOWN_CACHE_SQL));
    }
    await db.batch(stmts);
    d1Calls += stmts.length;
  }

  return { catalog: nextCatalog, changed, d1Calls };
}

export function buildUpstreamSyncStatus(
  catalog: UpstreamPriceCatalog | null,
  _nowDateUtc?: string,
): UpstreamSyncStatus {
  if (!catalog) {
    return {
      source: 'models.dev/v2.0',
      synced_at: null,
      last_attempt_at: null,
      model_count: 0,
      providers: [],
    };
  }
  const providers: UpstreamProviderSyncMeta[] = [];
  for (const spec of UPSTREAM_PROVIDERS) {
    const meta = catalog.providers[spec.provider];
    if (meta) providers.push(meta);
  }
  return {
    source: catalog.source,
    synced_at: catalog.synced_at,
    last_attempt_at: catalog.last_attempt_at,
    model_count: Object.keys(catalog.models).length,
    providers,
  };
}

export function buildUpstreamResolvedPrices(
  catalog: UpstreamPriceCatalog | null,
  nowDateUtc: string,
): Record<string, UpstreamResolvedPrice> {
  if (!catalog) return {};
  const out: Record<string, UpstreamResolvedPrice> = {};
  for (const key of Object.keys(catalog.models)) {
    if (!Object.hasOwn(catalog.models, key) || FORBIDDEN_MODEL_KEYS.has(key)) continue;
    out[key] = resolveUpstreamEntryAtDate(catalog.models[key]!, nowDateUtc);
  }
  return out;
}
