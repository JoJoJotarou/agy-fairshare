import {
  BUILTIN_SAFETY_ALIASES,
  DEFAULT_EFFORT_SUFFIX_REGEX,
  DEFAULT_MODEL_RATES,
  isSafeEffortSuffixRegex,
  LEGACY_DEFAULT_EFFORT_SUFFIX_REGEX,
  MAX_TOKENS_PER_EVENT,
  ModelRatesSchema,
} from '@agy-fairshare/shared';
import type {
  ModelRateEntry,
  ModelRates,
  PoolId,
  UpstreamPriceCatalog,
  UpstreamResolvedPrice,
} from './types.js';
import { resolveUpstreamEntryAtDate } from './upstreamPrices.js';

export { MAX_TOKENS_PER_EVENT };

export interface TokenCounts {
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
}

export interface PriceUsageEventOptions {
  upstreamCatalog?: UpstreamPriceCatalog | null;
  eventDateUtc?: string;
  allowBuiltinDefaults?: boolean;
}

export type PriceResult =
  | { ignored: true; normalized_model: string }
  | {
      ignored: false;
      canonical_model: string;
      pool_id: PoolId;
      api_usd: number;
      quota_multiplier: number;
      quota_usd: number;
      is_unpriced: 0 | 1;
    };

const UPSTREAM_EQUIVALENT_IDS: Record<string, string> = {
  'gemini-4-carbon': 'gemini-carbon',
  'gemini-carbon': 'gemini-4-carbon',
  'gemini-4-neon': 'gemini-neon',
  'gemini-neon': 'gemini-4-neon',
  'gemini-4-hydrogen': 'gemini-hydrogen',
  'gemini-hydrogen': 'gemini-4-hydrogen',
};

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesWildcard(value: string, pattern: string): boolean {
  const collapsed = pattern.toLowerCase().replace(/\*+/g, '*');
  const reStr = '^' + collapsed.split('*').map(escapeRegexLiteral).join('.*') + '$';
  return new RegExp(reStr, 'i').test(value.toLowerCase());
}

export function isIgnoredModel(rawModel: string, rates: ModelRates): boolean {
  const lower = rawModel.trim().toLowerCase();
  return rates.ignored_patterns.some((pat) => matchesWildcard(lower, pat));
}

/**
 * S-P0-1: Always re-verify `effortSuffixRegex` via `isSafeEffortSuffixRegex` before
 * compiling a RegExp, falling back safely to `DEFAULT_EFFORT_SUFFIX_REGEX` if corrupted/unsafe.
 * Legacy default regex rows transparently upgrade to `DEFAULT_EFFORT_SUFFIX_REGEX` so `-minimal` is stripped.
 */
export function stripEffortSuffix(slug: string, effortSuffixRegex: string): string {
  let out = slug.trim().toLowerCase();
  const upgradedPattern =
    effortSuffixRegex === LEGACY_DEFAULT_EFFORT_SUFFIX_REGEX
      ? DEFAULT_EFFORT_SUFFIX_REGEX
      : effortSuffixRegex;
  const safePattern = isSafeEffortSuffixRegex(upgradedPattern)
    ? upgradedPattern
    : DEFAULT_EFFORT_SUFFIX_REGEX;
  const re = new RegExp(safePattern, 'i');
  // Strip repeated trailing effort suffixes (e.g. "-thinking-high") without touching "-orchestrator"
  for (let i = 0; i < 4; i++) {
    const next = out.replace(re, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

export function inferFallbackPoolId(canonicalSlug: string, defaultPoolId: PoolId): PoolId {
  if (
    /claude|anthropic/i.test(canonicalSlug) ||
    /^(gpt|o[134]|codex|openai)/i.test(canonicalSlug)
  ) {
    return '3p';
  }
  return defaultPoolId;
}

export function lookupUpstreamPriceForModel(
  canonicalModel: string,
  upstreamCatalog: UpstreamPriceCatalog | null | undefined,
  nowDateUtc: string,
): UpstreamResolvedPrice | null {
  if (!upstreamCatalog) return null;
  const dateYmd = nowDateUtc.slice(0, 10);
  if (Object.hasOwn(upstreamCatalog.models, canonicalModel)) {
    return resolveUpstreamEntryAtDate(upstreamCatalog.models[canonicalModel]!, dateYmd);
  }
  if (Object.hasOwn(UPSTREAM_EQUIVALENT_IDS, canonicalModel)) {
    const alt = UPSTREAM_EQUIVALENT_IDS[canonicalModel]!;
    if (Object.hasOwn(upstreamCatalog.models, alt)) {
      return resolveUpstreamEntryAtDate(upstreamCatalog.models[alt]!, dateYmd);
    }
  }
  return null;
}

export function resolveModelAlias(
  normalizedSlug: string,
  rates: ModelRates,
): { canonicalModel: string; entry: ModelRateEntry | null } {
  // 1. Direct exact own-property match in models (immune to Object.prototype keys like 'constructor')
  if (Object.hasOwn(rates.models, normalizedSlug)) {
    return { canonicalModel: normalizedSlug, entry: rates.models[normalizedSlug] };
  }

  // 2. Exact own-property match in aliases
  if (Object.hasOwn(rates.aliases, normalizedSlug)) {
    const target = rates.aliases[normalizedSlug];
    return {
      canonicalModel: target,
      entry: Object.hasOwn(rates.models, target) ? rates.models[target] : null,
    };
  }

  // 3. Built-in safety aliases (ONLY if not overridden in rates.models or rates.aliases)
  if (Object.hasOwn(BUILTIN_SAFETY_ALIASES, normalizedSlug)) {
    const target = BUILTIN_SAFETY_ALIASES[normalizedSlug]!;
    if (Object.hasOwn(rates.models, target)) {
      return { canonicalModel: target, entry: rates.models[target] };
    }
  }

  // 4. Longest-prefix match across BOTH models and aliases (ties prefer models over aliases)
  let bestPrefixLen = -1;
  let bestMatch: { canonicalModel: string; entry: ModelRateEntry | null } | null = null;

  for (const key of Object.keys(rates.models)) {
    if (normalizedSlug.startsWith(`${key}-`) && key.length > bestPrefixLen) {
      bestPrefixLen = key.length;
      bestMatch = { canonicalModel: key, entry: rates.models[key] };
    }
  }
  for (const key of Object.keys(rates.aliases)) {
    if (
      (normalizedSlug === key || normalizedSlug.startsWith(`${key}-`)) &&
      key.length > bestPrefixLen
    ) {
      const target = rates.aliases[key];
      bestPrefixLen = key.length;
      bestMatch = {
        canonicalModel: target,
        entry: Object.hasOwn(rates.models, target) ? rates.models[target] : null,
      };
    }
  }
  if (bestMatch) {
    return bestMatch;
  }

  return { canonicalModel: normalizedSlug, entry: null };
}

export function priceUsageEvent(
  rawModel: string,
  tokens: TokenCounts,
  rates: ModelRates,
  opts?: PriceUsageEventOptions,
): PriceResult {
  const trimmedLower = rawModel.trim().toLowerCase();
  if (isIgnoredModel(trimmedLower, rates)) {
    return { ignored: true, normalized_model: trimmedLower };
  }

  const stripped = stripEffortSuffix(trimmedLower, rates.effort_suffix_regex);
  if (isIgnoredModel(stripped, rates)) {
    return { ignored: true, normalized_model: stripped };
  }

  const eventDateUtc = (opts?.eventDateUtc ?? new Date().toISOString()).slice(0, 10);
  const upstreamCatalog = opts?.upstreamCatalog ?? null;

  const { canonicalModel: localCanonical, entry: localEntry } = resolveModelAlias(stripped, rates);

  let canonicalModel = localCanonical;
  let poolId: PoolId;
  let inputRate: number;
  let cacheReadRate: number;
  let cacheCreationRate: number;
  let outputRate: number;
  let quotaMultiplier: number;
  let isUnpriced: 0 | 1 = 0;

  if (localEntry) {
    poolId = localEntry.pool_id;
    quotaMultiplier = localEntry.quota_multiplier;
    const live =
      localEntry.price_source === 'custom'
        ? null
        : lookupUpstreamPriceForModel(localCanonical, upstreamCatalog, eventDateUtc);
    if (live) {
      inputRate = live.input_per_1m_usd;
      cacheReadRate = live.cache_read_per_1m_usd;
      cacheCreationRate = live.cache_creation_per_1m_usd;
      outputRate = live.output_per_1m_usd;
    } else {
      inputRate = localEntry.input_per_1m_usd;
      cacheReadRate = localEntry.cache_read_per_1m_usd;
      cacheCreationRate = localEntry.cache_creation_per_1m_usd;
      outputRate = localEntry.output_per_1m_usd;
    }
  } else if (upstreamCatalog && Object.hasOwn(upstreamCatalog.models, stripped)) {
    // Strictly exact match in upstream catalog (no prefix matching)
    const live = resolveUpstreamEntryAtDate(upstreamCatalog.models[stripped]!, eventDateUtc);
    canonicalModel = stripped;
    poolId = live.pool_id;
    inputRate = live.input_per_1m_usd;
    cacheReadRate = live.cache_read_per_1m_usd;
    cacheCreationRate = live.cache_creation_per_1m_usd;
    outputRate = live.output_per_1m_usd;
    quotaMultiplier = 1.0;
  } else {
    let builtinMatch: { canonicalModel: string; entry: ModelRateEntry } | null = null;
    if (opts?.allowBuiltinDefaults === true) {
      if (Object.hasOwn(DEFAULT_MODEL_RATES.models, stripped)) {
        builtinMatch = {
          canonicalModel: stripped,
          entry: DEFAULT_MODEL_RATES.models[stripped]!,
        };
      } else if (Object.hasOwn(BUILTIN_SAFETY_ALIASES, stripped)) {
        const target = BUILTIN_SAFETY_ALIASES[stripped]!;
        if (Object.hasOwn(DEFAULT_MODEL_RATES.models, target)) {
          builtinMatch = {
            canonicalModel: target,
            entry: DEFAULT_MODEL_RATES.models[target]!,
          };
        }
      }
    }

    if (builtinMatch) {
      canonicalModel = builtinMatch.canonicalModel;
      poolId = builtinMatch.entry.pool_id;
      quotaMultiplier = builtinMatch.entry.quota_multiplier;
      const live = lookupUpstreamPriceForModel(canonicalModel, upstreamCatalog, eventDateUtc);
      if (live) {
        inputRate = live.input_per_1m_usd;
        cacheReadRate = live.cache_read_per_1m_usd;
        cacheCreationRate = live.cache_creation_per_1m_usd;
        outputRate = live.output_per_1m_usd;
      } else {
        inputRate = builtinMatch.entry.input_per_1m_usd;
        cacheReadRate = builtinMatch.entry.cache_read_per_1m_usd;
        cacheCreationRate = builtinMatch.entry.cache_creation_per_1m_usd;
        outputRate = builtinMatch.entry.output_per_1m_usd;
      }
    } else {
      isUnpriced = 1;
      canonicalModel = stripped;
      poolId = inferFallbackPoolId(stripped, rates.fallback_rate.pool_id);
      inputRate = rates.fallback_rate.input_per_1m_usd;
      cacheReadRate = rates.fallback_rate.cache_read_per_1m_usd;
      cacheCreationRate = rates.fallback_rate.cache_creation_per_1m_usd;
      outputRate = rates.fallback_rate.output_per_1m_usd;
      quotaMultiplier = rates.fallback_rate.quota_multiplier;
    }
  }

  const apiUsd =
    (tokens.input_tokens * inputRate +
      tokens.cache_read_tokens * cacheReadRate +
      tokens.cache_creation_tokens * cacheCreationRate +
      tokens.output_tokens * outputRate) /
    1_000_000;

  const quotaUsd = apiUsd * quotaMultiplier;

  return {
    ignored: false,
    canonical_model: canonicalModel,
    pool_id: poolId,
    api_usd: apiUsd,
    quota_multiplier: quotaMultiplier,
    quota_usd: quotaUsd,
    is_unpriced: isUnpriced,
  };
}

export function materializeEffectiveModelRates(
  rates: ModelRates,
  upstreamCatalog: UpstreamPriceCatalog | null,
  nowDateUtc: string,
): ModelRates {
  const dateYmd = nowDateUtc.slice(0, 10);
  const models: Record<string, ModelRateEntry> = {};

  for (const key of Object.keys(rates.models)) {
    if (!Object.hasOwn(rates.models, key)) continue;
    const entry = rates.models[key]!;
    if (entry.price_source === 'custom') {
      models[key] = { ...entry };
      continue;
    }
    const live = lookupUpstreamPriceForModel(key, upstreamCatalog, dateYmd);
    if (!live) {
      models[key] = { ...entry };
      continue;
    }
    models[key] = {
      pool_id: entry.pool_id,
      input_per_1m_usd: live.input_per_1m_usd,
      cache_read_per_1m_usd: live.cache_read_per_1m_usd,
      cache_creation_per_1m_usd: live.cache_creation_per_1m_usd,
      output_per_1m_usd: live.output_per_1m_usd,
      quota_multiplier: entry.quota_multiplier,
      ...(entry.price_source !== undefined ? { price_source: entry.price_source } : {}),
    };
  }

  return {
    schema_version: rates.schema_version,
    updated_at: rates.updated_at,
    effort_suffix_regex: rates.effort_suffix_regex,
    ignored_patterns: [...rates.ignored_patterns],
    fallback_rate: { ...rates.fallback_rate },
    aliases: { ...rates.aliases },
    models,
  };
}

/**
 * S-P0-1: Validate ModelRates strictly via @agy-fairshare/shared `ModelRatesSchema`
 * (which enforces `isSafeEffortSuffixRegex` against nested quantifiers, quantified alternations,
 * `{n}` repetitions, and numeric backreferences), and normalize model/alias keys to lowercase.
 */
export function validateModelRates(
  raw: unknown,
): { ok: true; value: ModelRates } | { ok: false; message: string } {
  const parsed = ModelRatesSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path?.length ? `model_rates.${first.path.join('.')}: ` : '';
    return { ok: false, message: first ? `${path}${first.message}` : 'Invalid model_rates' };
  }

  const data = parsed.data;
  if (!isSafeEffortSuffixRegex(data.effort_suffix_regex)) {
    return {
      ok: false,
      message: 'model_rates.effort_suffix_regex failed ReDoS safety check',
    };
  }

  const normalizedModels: Record<string, ModelRateEntry> = {};
  for (const [k, v] of Object.entries(data.models)) {
    const normKey = k.trim().toLowerCase();
    if (!normKey || normKey.length > 128) {
      return { ok: false, message: `model_rates.models key '${k}' must be 1..128 chars` };
    }
    normalizedModels[normKey] = v;
  }

  const normalizedAliases: Record<string, string> = {};
  for (const [k, v] of Object.entries(data.aliases)) {
    const normKey = k.trim().toLowerCase();
    if (!normKey || normKey.length > 128) {
      return { ok: false, message: `model_rates.aliases key '${k}' must be 1..128 chars` };
    }
    const normTarget = v.trim().toLowerCase();
    if (!Object.hasOwn(normalizedModels, normTarget)) {
      return {
        ok: false,
        message: `model_rates.aliases[${normKey}] references unknown model '${normTarget}'`,
      };
    }
    normalizedAliases[normKey] = normTarget;
  }

  return {
    ok: true,
    value: {
      ...data,
      aliases: normalizedAliases,
      models: normalizedModels,
    },
  };
}
