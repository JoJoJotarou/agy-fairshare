import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { TokenStats } from '@/types';
import { formatTokens } from '@/utils';

export const SEG_COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)'];

export const ZERO_TOKENS: TokenStats = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

export function sumTokens(t?: TokenStats | null): number {
  if (!t) return 0;
  return t.input_tokens + t.cache_read_tokens + t.cache_creation_tokens + t.output_tokens;
}

export function cacheHitPct(t?: TokenStats | null): number | null {
  if (!t) return null;
  const denom = t.cache_read_tokens + t.input_tokens;
  if (denom <= 0) return null;
  return (t.cache_read_tokens / denom) * 100;
}

export function TokenBuckets({
  stats,
  className,
  itemClassName = 'bg-muted',
}: {
  stats: TokenStats;
  className?: string;
  itemClassName?: string;
}) {
  const { t } = useI18n();
  const buckets = [
    { label: t('ui.token.cacheRead'), color: 'var(--chart-1)', value: stats.cache_read_tokens },
    { label: t('ui.token.input'), color: 'var(--chart-2)', value: stats.input_tokens },
    { label: t('ui.token.output'), color: 'var(--chart-3)', value: stats.output_tokens },
    {
      label: t('ui.token.cacheWrite'),
      color: 'var(--chart-4)',
      value: stats.cache_creation_tokens,
    },
  ];
  return (
    <div className={cn('grid grid-cols-2 gap-2.5 sm:grid-cols-4', className)}>
      {buckets.map((b) => (
        <div
          className={cn('flex flex-col gap-0.5 rounded-lg px-3 py-2', itemClassName)}
          key={b.label}
        >
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className="size-2 shrink-0 rounded-full" style={{ background: b.color }} />
            {b.label}
          </span>
          <span className="tnum text-sm font-semibold text-foreground">
            {formatTokens(b.value)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function TokenBar({ stats }: { stats: TokenStats }) {
  const { t } = useI18n();
  const total = sumTokens(stats);
  if (total <= 0) {
    return <div className="h-2 w-full overflow-hidden rounded-full bg-secondary" />;
  }
  const segs = [
    { key: 'cache', pct: (stats.cache_read_tokens / total) * 100, color: 'var(--chart-1)' },
    { key: 'in', pct: (stats.input_tokens / total) * 100, color: 'var(--chart-2)' },
    { key: 'out', pct: (stats.output_tokens / total) * 100, color: 'var(--chart-3)' },
    { key: 'write', pct: (stats.cache_creation_tokens / total) * 100, color: 'var(--chart-4)' },
  ];
  return (
    <div
      className="flex h-2 w-full overflow-hidden rounded-full bg-secondary"
      aria-label={t('ui.tokenBarAria')}
    >
      {segs.map((seg) =>
        seg.pct > 0.2 ? (
          <div
            key={seg.key}
            className="h-full transition-[width] duration-300 motion-reduce:transition-none"
            style={{ width: `${seg.pct}%`, background: seg.color }}
          />
        ) : null,
      )}
    </div>
  );
}
