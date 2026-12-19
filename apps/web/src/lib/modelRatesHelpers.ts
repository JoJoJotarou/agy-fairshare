import type {
  BreakdownItem,
  ModelPriceSource,
  ModelRateEntry,
  PoolId,
  UpstreamResolvedPrice,
} from '@/types';

export interface UnpricedModelSummary {
  model: string;
  count: number;
  pool_id: PoolId;
}

const UPSTREAM_EQUIVALENT_IDS: Record<string, string> = {
  'gemini-4-carbon': 'gemini-carbon',
  'gemini-carbon': 'gemini-4-carbon',
  'gemini-4-neon': 'gemini-neon',
  'gemini-neon': 'gemini-4-neon',
  'gemini-4-hydrogen': 'gemini-hydrogen',
  'gemini-hydrogen': 'gemini-4-hydrogen',
};

/**
 * Aggregate unpriced step counts per model from breakdown items,
 * sorted by count descending, then model slug ascending.
 */
export function extractUnpricedModels(items: readonly BreakdownItem[]): UnpricedModelSummary[] {
  const byModel = new Map<string, UnpricedModelSummary>();
  for (const item of items) {
    if (!Number.isFinite(item.unpriced_count) || item.unpriced_count <= 0) continue;
    const model = item.model.trim().toLowerCase();
    if (!model) continue;
    const existing = byModel.get(model);
    if (existing) {
      existing.count += item.unpriced_count;
    } else {
      byModel.set(model, {
        model,
        count: item.unpriced_count,
        pool_id: item.pool_id,
      });
    }
  }
  return Array.from(byModel.values()).sort(
    (a, b) => b.count - a.count || a.model.localeCompare(b.model),
  );
}

/**
 * Look up an upstream price entry by exact lowercased key or `-4-` equivalence
 * (`gemini-4-neon <-> gemini-neon`, `gemini-4-carbon <-> gemini-carbon`,
 * `gemini-4-hydrogen <-> gemini-hydrogen`), guarded with `Object.hasOwn`.
 */
export function lookupUpstreamPrice(
  modelId: string,
  upstreamPrices?: Record<string, UpstreamResolvedPrice> | null,
): UpstreamResolvedPrice | null {
  if (!upstreamPrices) return null;
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return null;
  if (Object.hasOwn(upstreamPrices, normalized)) {
    return upstreamPrices[normalized] ?? null;
  }
  if (Object.hasOwn(UPSTREAM_EQUIVALENT_IDS, normalized)) {
    const equiv = UPSTREAM_EQUIVALENT_IDS[normalized]!;
    if (Object.hasOwn(upstreamPrices, equiv)) {
      return upstreamPrices[equiv] ?? null;
    }
  }
  return null;
}

export type RateSourceBadgeKind = 'custom' | 'upstream' | 'builtin';

export function resolveRateSourceBadge(
  entry: Pick<ModelRateEntry, 'price_source'>,
  modelId: string,
  upstreamPrices?: Record<string, UpstreamResolvedPrice> | null,
): RateSourceBadgeKind {
  if (entry.price_source === 'custom') return 'custom';
  if (lookupUpstreamPrice(modelId, upstreamPrices)) return 'upstream';
  return 'builtin';
}

export function normalizeModelPriceSource(source: ModelPriceSource | undefined): ModelPriceSource {
  return source === 'custom' ? 'custom' : 'upstream';
}
