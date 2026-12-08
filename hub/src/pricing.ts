import { isValidUtcIso, SCHEMA_VER_RE } from './defaults.js';
import type { ModelRateEntry, ModelRates, PoolId } from './types.js';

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

export function stripEffortSuffix(slug: string, effortSuffixRegex: string): string {
  let out = slug.trim().toLowerCase();
  const re = new RegExp(effortSuffixRegex, 'i');
  // Strip repeated trailing effort suffixes (e.g. "-thinking-high") without touching "-orchestrator"
  for (let i = 0; i < 4; i++) {
    const next = out.replace(re, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

export const MAX_TOKENS_PER_EVENT = 1_000_000_000;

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
    if ((normalizedSlug === key || normalizedSlug.startsWith(`${key}-`)) && key.length > bestPrefixLen) {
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

function validateRateEntry(entry: unknown, ctx: string): string | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return `${ctx} must be an object`;
  }
  const e = entry as Record<string, unknown>;
  if (e.pool_id !== 'gemini' && e.pool_id !== '3p') {
    return `${ctx}.pool_id must be 'gemini' or '3p'`;
  }
  for (const field of [
    'input_per_1m_usd',
    'cache_read_per_1m_usd',
    'cache_creation_per_1m_usd',
    'output_per_1m_usd',
  ]) {
    if (typeof e[field] !== 'number' || !Number.isFinite(e[field] as number) || (e[field] as number) < 0) {
      return `${ctx}.${field} must be a non-negative number`;
    }
  }
  if (
    typeof e.quota_multiplier !== 'number' ||
    !Number.isFinite(e.quota_multiplier) ||
    e.quota_multiplier <= 0 ||
    e.quota_multiplier > 20
  ) {
    return `${ctx}.quota_multiplier must be in (0, 20]`;
  }
  return null;
}

export function validateModelRates(
  raw: unknown,
): { ok: true; value: ModelRates } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'model_rates must be an object' };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.schema_version !== 'string' || !SCHEMA_VER_RE.test(obj.schema_version)) {
    return { ok: false, message: 'model_rates.schema_version must match 2.x.y' };
  }
  if (!isValidUtcIso(obj.updated_at)) {
    return { ok: false, message: 'model_rates.updated_at must be a valid UTC ISO string' };
  }
  if (
    typeof obj.effort_suffix_regex !== 'string' ||
    obj.effort_suffix_regex.length < 1 ||
    obj.effort_suffix_regex.length > 256
  ) {
    return { ok: false, message: 'model_rates.effort_suffix_regex must be a 1..256 char string' };
  }
  // Reject obvious nested quantifiers to guard against catastrophic ReDoS
  if (/\([^)]*[+*][^)]*\)[+*?]/.test(obj.effort_suffix_regex)) {
    return { ok: false, message: 'model_rates.effort_suffix_regex must not contain nested quantifiers' };
  }
  try {
    new RegExp(obj.effort_suffix_regex);
  } catch {
    return { ok: false, message: 'model_rates.effort_suffix_regex is not a valid regex' };
  }
  if (
    !Array.isArray(obj.ignored_patterns) ||
    obj.ignored_patterns.length > 64 ||
    !obj.ignored_patterns.every(
      (p) =>
        typeof p === 'string' &&
        p.length > 0 &&
        p.length <= 128 &&
        p.replace(/\*+/g, '*').split('*').length - 1 <= 4,
    )
  ) {
    return {
      ok: false,
      message: 'model_rates.ignored_patterns must be <= 64 patterns of 1..128 chars with at most 4 wildcards each',
    };
  }
  const fbErr = validateRateEntry(obj.fallback_rate, 'model_rates.fallback_rate');
  if (fbErr) return { ok: false, message: fbErr };

  if (!obj.models || typeof obj.models !== 'object' || Array.isArray(obj.models)) {
    return { ok: false, message: 'model_rates.models must be a non-empty object' };
  }
  const modelEntries = Object.entries(obj.models as Record<string, unknown>);
  if (modelEntries.length === 0) {
    return { ok: false, message: 'model_rates.models must contain at least one model' };
  }
  const normalizedModels: Record<string, ModelRateEntry> = {};
  for (const [k, v] of modelEntries) {
    const normKey = k.trim().toLowerCase();
    if (!normKey || normKey.length > 128) {
      return { ok: false, message: `model_rates.models key '${k}' must be 1..128 chars` };
    }
    const err = validateRateEntry(v, `model_rates.models[${normKey}]`);
    if (err) return { ok: false, message: err };
    normalizedModels[normKey] = v as ModelRateEntry;
  }

  if (!obj.aliases || typeof obj.aliases !== 'object' || Array.isArray(obj.aliases)) {
    return { ok: false, message: 'model_rates.aliases must be an object' };
  }
  const normalizedAliases: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj.aliases as Record<string, unknown>)) {
    const normKey = k.trim().toLowerCase();
    if (!normKey || normKey.length > 128) {
      return { ok: false, message: `model_rates.aliases key '${k}' must be 1..128 chars` };
    }
    if (typeof v !== 'string' || v.trim().length === 0) {
      return { ok: false, message: `model_rates.aliases[${normKey}] must be a non-empty string` };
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
      ...(obj as unknown as ModelRates),
      aliases: normalizedAliases,
      models: normalizedModels,
    },
  };
}
