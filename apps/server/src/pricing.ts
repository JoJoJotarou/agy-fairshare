import {
  DEFAULT_EFFORT_SUFFIX_REGEX,
  isSafeEffortSuffixRegex,
  MAX_TOKENS_PER_EVENT,
  ModelRatesSchema,
} from '@agy-fairshare/shared';
import type { ModelRateEntry, ModelRates, PoolId } from './types.js';

export { MAX_TOKENS_PER_EVENT };

export interface TokenCounts {
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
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
 */
export function stripEffortSuffix(slug: string, effortSuffixRegex: string): string {
  let out = slug.trim().toLowerCase();
  const safePattern = isSafeEffortSuffixRegex(effortSuffixRegex)
    ? effortSuffixRegex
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

  // 3. Longest-prefix match across BOTH models and aliases (ties prefer models over aliases)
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
): PriceResult {
  const trimmedLower = rawModel.trim().toLowerCase();
  if (isIgnoredModel(trimmedLower, rates)) {
    return { ignored: true, normalized_model: trimmedLower };
  }

  const stripped = stripEffortSuffix(trimmedLower, rates.effort_suffix_regex);
  if (isIgnoredModel(stripped, rates)) {
    return { ignored: true, normalized_model: stripped };
  }

  const { canonicalModel, entry } = resolveModelAlias(stripped, rates);
  const isUnpriced: 0 | 1 = entry ? 0 : 1;
  const effective = entry ?? rates.fallback_rate;

  const apiUsd =
    (tokens.input_tokens * effective.input_per_1m_usd +
      tokens.cache_read_tokens * effective.cache_read_per_1m_usd +
      tokens.cache_creation_tokens * effective.cache_creation_per_1m_usd +
      tokens.output_tokens * effective.output_per_1m_usd) /
    1_000_000;

  const quotaUsd = apiUsd * effective.quota_multiplier;

  return {
    ignored: false,
    canonical_model: canonicalModel,
    pool_id: effective.pool_id,
    api_usd: apiUsd,
    quota_multiplier: effective.quota_multiplier,
    quota_usd: quotaUsd,
    is_unpriced: isUnpriced,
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
