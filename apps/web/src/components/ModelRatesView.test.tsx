import { DEFAULT_MODEL_RATES } from '@agy-fairshare/shared/constants';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BreakdownSummaryTab } from '@/components/breakdown/BreakdownSummaryTab';
import { ModelRatesView } from '@/components/ModelRatesView';
import { TooltipProvider } from '@/components/ui/tooltip';
import { I18nProvider, type Locale } from '@/i18n';
import type {
  BreakdownItem,
  BreakdownResponse,
  UpstreamResolvedPrice,
  UpstreamSyncStatus,
} from '@/types';

function makeBreakdownItem(overrides: Partial<BreakdownItem>): BreakdownItem {
  return {
    user_id: 'alice',
    pool_id: 'gemini',
    client_app: 'antigravity-app',
    model: 'gemini-4-neon',
    step_count: 10,
    input_tokens: 1000,
    cache_read_tokens: 500,
    cache_creation_tokens: 0,
    output_tokens: 200,
    api_usd: 0.1,
    quota_usd: 0.1,
    unpriced_count: 0,
    ...overrides,
  };
}

function renderWithLocale(node: React.ReactElement, locale: Locale = 'zh-CN'): string {
  return renderToStaticMarkup(
    <TooltipProvider delay={200}>
      <I18nProvider initialLocale={locale}>{node}</I18nProvider>
    </TooltipProvider>,
  );
}

describe('ModelRatesView & unpriced radar UI', () => {
  it('renders ModelRatesView with upstream sync bar, unpriced radar, source badges, and aliases', () => {
    const upstreamSync: UpstreamSyncStatus = {
      source: 'models.dev/v2.0',
      synced_at: '2026-12-18T20:00:00Z',
      last_attempt_at: '2026-12-18T20:00:00Z',
      model_count: 77,
      providers: [
        {
          provider: 'google',
          pool_id: 'gemini',
          etag: '"g1"',
          fetched_at: '2026-12-18T20:00:00Z',
          model_count: 40,
          status: 'ok',
          error: null,
        },
        {
          provider: 'anthropic',
          pool_id: '3p',
          etag: '"a1"',
          fetched_at: '2026-12-18T20:00:00Z',
          model_count: 37,
          status: 'not_modified',
          error: null,
        },
      ],
    };

    const { 'gemini-helium': _omittedHelium, ...baseModelsWithoutHelium } =
      DEFAULT_MODEL_RATES.models;

    const upstreamPrices: Record<string, UpstreamResolvedPrice> = {
      'gemini-neon': {
        pool_id: 'gemini',
        input_per_1m_usd: 3,
        cache_read_per_1m_usd: 0.3,
        cache_creation_per_1m_usd: 3,
        output_per_1m_usd: 15,
      },
      'gemini-helium': {
        pool_id: 'gemini',
        input_per_1m_usd: 1.25,
        cache_read_per_1m_usd: 0.125,
        cache_creation_per_1m_usd: 1.25,
        output_per_1m_usd: 5,
      },
      'gemini-4-argon': {
        pool_id: 'gemini',
        input_per_1m_usd: 0.5,
        cache_read_per_1m_usd: 0.05,
        cache_creation_per_1m_usd: 0.5,
        output_per_1m_usd: 2,
        deprecated: true,
      },
      'custom-override': {
        pool_id: '3p',
        input_per_1m_usd: 3,
        cache_read_per_1m_usd: 0.3,
        cache_creation_per_1m_usd: 3.75,
        output_per_1m_usd: 15,
        deprecated: true,
      },
    };

    const htmlZh = renderWithLocale(
      <ModelRatesView
        groupId="home-ultra"
        rates={{
          ...DEFAULT_MODEL_RATES,
          models: {
            ...baseModelsWithoutHelium,
            'gemini-4-argon': {
              pool_id: 'gemini',
              input_per_1m_usd: 0.5,
              cache_read_per_1m_usd: 0.05,
              cache_creation_per_1m_usd: 0.5,
              output_per_1m_usd: 2,
              quota_multiplier: 1,
              price_source: 'upstream',
            },
            'custom-override': {
              pool_id: '3p',
              input_per_1m_usd: 5,
              cache_read_per_1m_usd: 0.5,
              cache_creation_per_1m_usd: 5,
              output_per_1m_usd: 25,
              quota_multiplier: 1.5,
              price_source: 'custom',
            },
          },
        }}
        upstreamSync={upstreamSync}
        upstreamPrices={upstreamPrices}
        observedModels={['gemini-helium']}
        unpricedModels={[{ model: 'foo-model', count: 12, pool_id: '3p' }]}
        onSyncUpstream={async () => {}}
        onRefresh={async () => {}}
        notify={() => {}}
      />,
      'zh-CN',
    );

    expect(htmlZh).toContain('models.dev · Google &amp; Anthropic');
    expect(htmlZh).toContain('已缓存 77 个模型');
    expect(htmlZh).toContain('浏览已缓存的 models.dev 上游模型目录（共 77 个）');
    expect(htmlZh).toContain('立即同步');
    expect(htmlZh).toContain('foo-model');
    expect(htmlZh).toContain('× 12');
    expect(htmlZh).toContain('录入费率');
    expect(htmlZh).toContain('添加别名');
    expect(htmlZh).toContain('上游自动');
    expect(htmlZh).toContain('手动单价');
    expect(htmlZh).toContain('内置保底');
    expect(htmlZh).toContain('gemini-helium');
    expect(htmlZh).toContain('近期使用');
    expect(htmlZh).toContain('gemini-4-argon');
    expect(htmlZh).toContain('上游已弃用');
    expect(htmlZh).toContain('模型别名');
    expect(htmlZh).toContain('antigravity-default');

    // Auto-observed row must show unified Edit icon button instead of Configure pill or Delete button
    const heliumRowMatch = htmlZh.match(
      /<tr[^>]*>(?:(?!<\/tr>).)*?gemini-helium(?:(?!<\/tr>).)*?<\/tr>/,
    );
    expect(heliumRowMatch).not.toBeNull();
    expect(heliumRowMatch![0]).toContain('aria-label="编辑模型"');
    expect(heliumRowMatch![0]).not.toContain('设倍率');
    expect(heliumRowMatch![0]).not.toContain('删除模型');

    // Custom price_source models must not show Upstream Deprecated badge
    const customRowMatch = htmlZh.match(
      /<tr[^>]*>(?:(?!<\/tr>).)*?custom-override(?:(?!<\/tr>).)*?<\/tr>/,
    );
    expect(customRowMatch).not.toBeNull();
    expect(customRowMatch![0]).not.toContain('上游已弃用');

    const htmlEnReadOnly = renderWithLocale(
      <ModelRatesView
        rates={{
          ...DEFAULT_MODEL_RATES,
          models: {
            ...baseModelsWithoutHelium,
            'gemini-4-argon': {
              pool_id: 'gemini',
              input_per_1m_usd: 0.5,
              cache_read_per_1m_usd: 0.05,
              cache_creation_per_1m_usd: 0.5,
              output_per_1m_usd: 2,
              quota_multiplier: 1,
              price_source: 'upstream',
            },
          },
        }}
        upstreamSync={{ ...upstreamSync, synced_at: null }}
        upstreamPrices={upstreamPrices}
        observedModels={['gemini-helium']}
        unpricedModels={[{ model: 'foo-model', count: 12, pool_id: '3p' }]}
        readOnly
        onRefresh={async () => {}}
        notify={() => {}}
      />,
      'en',
    );

    expect(htmlEnReadOnly).toContain('Not synced yet');
    expect(htmlEnReadOnly).toContain('77 models cached');
    expect(htmlEnReadOnly).toContain('Browse cached models.dev upstream catalog (77 models)');
    expect(htmlEnReadOnly).toContain('gemini-helium');
    expect(htmlEnReadOnly).toContain('Observed');
    expect(htmlEnReadOnly).toContain('Deprecated');
    expect(htmlEnReadOnly).toContain('12 unpriced call(s) detected');
    expect(htmlEnReadOnly).not.toContain('Sync Now');
    expect(htmlEnReadOnly).not.toContain('>Add<');
    expect(htmlEnReadOnly).not.toContain('aria-label="Edit model"');

    // When upstreamPrices is absent, cached model count should not render as a catalog button
    const htmlNoCatalog = renderWithLocale(
      <ModelRatesView
        rates={DEFAULT_MODEL_RATES}
        upstreamSync={upstreamSync}
        upstreamPrices={null}
        onRefresh={async () => {}}
        notify={() => {}}
      />,
      'zh-CN',
    );
    expect(htmlNoCatalog).toContain('已缓存 77 个模型');
    expect(htmlNoCatalog).not.toContain('浏览已缓存的 models.dev 上游模型目录');
  });

  it('renders BreakdownSummaryTab unpriced banner when unpriced models exist', () => {
    const breakdown: BreakdownResponse = {
      group_id: 'home-ultra',
      mode: 'cycle',
      pool_id: null,
      cycle: 0,
      min_cycle: 0,
      retention_days: 30,
      state_version: 1,
      window_start: '2026-12-14T00:00:00Z',
      window_end: '2026-12-18T12:00:00Z',
      cycle_end: '2026-12-21T00:00:00Z',
      elapsed_seconds: 388800,
      duration_seconds: 604800,
      pools: {
        gemini: {
          cycle_start: '2026-12-14T00:00:00Z',
          cycle_end: '2026-12-21T00:00:00Z',
          scheduled_end: '2026-12-21T00:00:00Z',
          effective_start: '2026-12-14T00:00:00Z',
          elapsed_seconds: 388800,
          duration_seconds: 604800,
          end_reason: 'active',
          is_truncated: false,
          min_cycle: 0,
          has_anchor: true,
        },
        '3p': {
          cycle_start: '2026-12-14T00:00:00Z',
          cycle_end: '2026-12-21T00:00:00Z',
          scheduled_end: '2026-12-21T00:00:00Z',
          effective_start: '2026-12-14T00:00:00Z',
          elapsed_seconds: 388800,
          duration_seconds: 604800,
          end_reason: 'active',
          is_truncated: false,
          min_cycle: 0,
          has_anchor: true,
        },
      },
      computed_at: '2026-12-18T12:00:00Z',
      valid_until: '2026-12-18T12:05:00Z',
      items: [makeBreakdownItem({ model: 'foo-model', pool_id: '3p', unpriced_count: 12 })],
      daily: [],
      comparison: null,
      model_rates: DEFAULT_MODEL_RATES,
    };

    const html = renderWithLocale(
      <BreakdownSummaryTab
        breakdown={breakdown}
        cycle={0}
        memberNames={{ alice: 'Alice' }}
        memberOptions={[{ value: 'alice', label: 'Alice' }]}
        poolFilter="all"
        onPoolFilterChange={() => {}}
        selectedMembers={[]}
        onSelectedMembersChange={() => {}}
        unpricedModels={[{ model: 'foo-model', count: 12, pool_id: '3p' }]}
        onNavigateEditRates={() => {}}
      />,
      'en',
    );

    expect(html).toContain('Unpriced models detected (12 calls estimated with fallback rates)');
    expect(html.replace(/<[^>]+>/g, '')).toContain('foo-model × 12');
    expect(html).toContain('Model Rates');
  });
});
