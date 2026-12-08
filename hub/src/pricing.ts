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
  const reStr = '^' + pattern.toLowerCase().split('*').map(escapeRegexLiteral).join('.*') + '$';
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

  // 3. Longest-prefix match in aliases (so 'gemini-pro-orchestrator-neon' matches before 'gemini-pro-orchestrator')
  const aliasKeys = Object.keys(rates.aliases).sort((a, b) => b.length - a.length);
  for (const key of aliasKeys) {
    if (normalizedSlug === key || normalizedSlug.startsWith(`${key}-`)) {
      const target = rates.aliases[key];
      return {
        canonicalModel: target,
        entry: Object.hasOwn(rates.models, target) ? rates.models[target] : null,
      };
    }
  }

  // 4. Longest-prefix match in models (e.g. versioned suffix like 'claude-opus-5-5-20261201')
  const modelKeys = Object.keys(rates.models).sort((a, b) => b.length - a.length);
  for (const key of modelKeys) {
    if (normalizedSlug.startsWith(`${key}-`)) {
      return { canonicalModel: key, entry: rates.models[key] };
    }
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
  if (typeof obj.effort_suffix_regex !== 'string' || obj.effort_suffix_regex.length < 1) {
    return { ok: false, message: 'model_rates.effort_suffix_regex must be a non-empty string' };
  }
  try {
    new RegExp(obj.effort_suffix_regex);
  } catch {
    return { ok: false, message: 'model_rates.effort_suffix_regex is not a valid regex' };
  }
  if (
    !Array.isArray(obj.ignored_patterns) ||
    !obj.ignored_patterns.every((p) => typeof p === 'string' && p.length > 0)
  ) {
    return { ok: false, message: 'model_rates.ignored_patterns must be an array of non-empty strings' };
  }
  const fbErr = validateRateEntry(obj.fallback_rate, 'model_rates.fallback_rate');
  if (fbErr) return { ok: false, message: fbErr };

  if (!obj.aliases || typeof obj.aliases !== 'object' || Array.isArray(obj.aliases)) {
    return { ok: false, message: 'model_rates.aliases must be an object' };
  }
  for (const [k, v] of Object.entries(obj.aliases as Record<string, unknown>)) {
    if (typeof v !== 'string' || v.length === 0) {
      return { ok: false, message: `model_rates.aliases[${k}] must be a non-empty string` };
    }
  }

  if (!obj.models || typeof obj.models !== 'object' || Array.isArray(obj.models)) {
    return { ok: false, message: 'model_rates.models must be a non-empty object' };
  }
  const modelEntries = Object.entries(obj.models as Record<string, unknown>);
  if (modelEntries.length === 0) {
    return { ok: false, message: 'model_rates.models must contain at least one model' };
  }
  for (const [k, v] of modelEntries) {
    const err = validateRateEntry(v, `model_rates.models[${k}]`);
    if (err) return { ok: false, message: err };
  }

  return { ok: true, value: raw as ModelRates };
}
