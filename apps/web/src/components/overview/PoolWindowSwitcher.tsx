import { CalendarDays, Clock } from 'lucide-react';
import { PoolBrandIcon } from '@/components/shared/BrandIcons';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { PoolId, WindowType } from '@/types';

export function PoolWindowSwitcher({
  pool,
  onPoolChange,
  win,
  onWinChange,
  compact = false,
}: {
  pool: PoolId;
  onPoolChange: (pool: PoolId) => void;
  win: WindowType;
  onWinChange: (win: WindowType) => void;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const tabSize = compact ? 'sm' : 'default';
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2',
        compact ? 'justify-end' : 'justify-between gap-2.5',
      )}
    >
      <Tabs value={pool} onValueChange={(v) => onPoolChange(v as PoolId)}>
        <TabsList size={tabSize} tone={pool} aria-label={t('overview.pool.aria')}>
          <TabsTrigger value="gemini" size={tabSize} tone="gemini">
            <PoolBrandIcon poolId="gemini" className="size-3.5" />
            <span>{t('dashboard.pool.gemini')}</span>
          </TabsTrigger>
          <TabsTrigger value="3p" size={tabSize} tone="3p">
            <PoolBrandIcon poolId="3p" className="size-3.5" />
            <span>{t('dashboard.pool.thirdParty')}</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <Tabs value={win} onValueChange={(v) => onWinChange(v as WindowType)}>
        <TabsList size={tabSize} tone={pool} aria-label={t('overview.pool.windowAria')}>
          <TabsTrigger value="5h" size={tabSize} tone={pool}>
            <Clock className="size-3.5" aria-hidden="true" />
            <span>{t('overview.pool.window5h')}</span>
          </TabsTrigger>
          <TabsTrigger value="7d" size={tabSize} tone={pool}>
            <CalendarDays className="size-3.5" aria-hidden="true" />
            <span>{t('overview.pool.window7d')}</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  );
}
