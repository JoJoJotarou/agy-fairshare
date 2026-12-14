import { useId, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import { extractTimeZoneDateParts } from '@/lib/timezone';
import { cn } from '@/lib/utils';
import type { RemainingSeriesPoint, WindowType } from '@/types';

function formatShortTime(iso: string, timeZone?: string | null): string {
  const parts = extractTimeZoneDateParts(iso, timeZone);
  if (!parts) return '';
  return `${parts.hour}:${parts.minute}`;
}

export function WaterlineSparkline({
  series,
  win,
}: {
  series: readonly RemainingSeriesPoint[] | undefined;
  win: WindowType;
}) {
  const { t } = useI18n();
  const effectiveTimezone = useOptionalUserPreferences()?.effectiveTimezone;
  const gradientId = useId();
  const [open, setOpen] = useState(false);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const stats = useMemo(() => {
    if (!series || series.length < 2) return null;
    let minIdx = 0;
    let maxIdx = 0;
    for (let i = 1; i < series.length; i += 1) {
      if (series[i]!.pct < series[minIdx]!.pct) minIdx = i;
      if (series[i]!.pct > series[maxIdx]!.pct) maxIdx = i;
    }
    const first = series[0]!;
    const last = series[series.length - 1]!;
    const minPt = series[minIdx]!;
    const maxPt = series[maxIdx]!;
    const reboundRaw = minIdx < series.length - 1 ? last.pct - minPt.pct : 0;
    const reboundPp = Math.round(reboundRaw * 10) / 10;
    const hasRebound = reboundPp >= 0.3;

    const span = maxPt.pct - minPt.pct;
    const pad = span < 0.2 ? 0.5 : span * 0.15;
    const yMin = Math.max(0, minPt.pct - pad);
    const yMax = Math.min(100, maxPt.pct + pad);
    const ySpan = Math.max(0.2, yMax - yMin);

    const buildCoords = (width: number, height: number, padX: number, padY: number) => {
      const innerW = width - padX * 2;
      const innerH = height - padY * 2;
      return series.map((pt, idx) => {
        const x = padX + (idx / Math.max(1, series.length - 1)) * innerW;
        const y = padY + (1 - (pt.pct - yMin) / ySpan) * innerH;
        return { x, y, pt };
      });
    };

    return {
      first,
      last,
      minIdx,
      minPt,
      maxPt,
      reboundPp,
      hasRebound,
      miniCoords: buildCoords(44, 14, 1.5, 2),
      detailCoords: buildCoords(216, 64, 6, 8),
    };
  }, [series]);

  if (!stats || !series) return null;

  const cancelClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const scheduleClose = () => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      setHoveredIdx(null);
    }, 120);
  };

  const miniPath = stats.miniCoords
    .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(' ');
  const detailPath = stats.detailCoords
    .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(' ');
  const firstD = stats.detailCoords[0]!;
  const lastD = stats.detailCoords[stats.detailCoords.length - 1]!;
  const detailArea = `${detailPath} L${lastD.x.toFixed(1)},60 L${firstD.x.toFixed(1)},60 Z`;
  const minD = stats.detailCoords[stats.minIdx]!;

  const activeIdx = hoveredIdx !== null && hoveredIdx < series.length ? hoveredIdx : null;
  const activePoint = activeIdx !== null ? series[activeIdx]! : null;
  const activeCoord = activeIdx !== null ? stats.detailCoords[activeIdx]! : null;

  const startTime = formatShortTime(stats.first.at, effectiveTimezone);
  const endTime = formatShortTime(stats.last.at, effectiveTimezone);
  const winLabel = win.toUpperCase();
  const strokeToneClass = stats.hasRebound ? 'text-success' : 'text-muted-foreground';

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        cancelClose();
        setOpen(next);
        if (!next) setHoveredIdx(null);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="secondary"
            size="pill-sm"
            aria-label={t('overview.sparkline.aria', {
              min: stats.minPt.pct.toFixed(1),
              max: stats.maxPt.pct.toFixed(1),
            })}
            onMouseEnter={() => {
              cancelClose();
              setOpen(true);
            }}
            onMouseLeave={scheduleClose}
            className="shrink-0"
          />
        }
      >
        <span className={cn('inline-flex items-center gap-1', strokeToneClass)}>
          <svg
            width="44"
            height="14"
            viewBox="0 0 44 14"
            className="overflow-visible"
            aria-hidden="true"
          >
            <path
              d={miniPath}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {stats.hasRebound && (
            <span className="text-xs leading-none font-semibold" aria-hidden="true">
              ↗
            </span>
          )}
        </span>
      </PopoverTrigger>

      <PopoverContent
        align="end"
        sideOffset={8}
        onMouseEnter={cancelClose}
        onMouseLeave={scheduleClose}
        className="w-64"
      >
        <div className="flex flex-col gap-2.5 p-1.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">
              {t('overview.sparkline.title', { win: winLabel })}
            </span>
            <span className="tnum text-muted-foreground">
              {activePoint
                ? `${formatShortTime(activePoint.at, effectiveTimezone)} · ${activePoint.pct.toFixed(1)}%`
                : t('overview.sparkline.samples', { count: series.length })}
            </span>
          </div>

          <svg
            width="216"
            height="64"
            viewBox="0 0 216 64"
            className={cn('w-full overflow-visible', strokeToneClass)}
            role="img"
            aria-label={t('overview.sparkline.aria', {
              min: stats.minPt.pct.toFixed(1),
              max: stats.maxPt.pct.toFixed(1),
            })}
            onMouseLeave={() => setHoveredIdx(null)}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="currentColor" stopOpacity="0.18" />
                <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d={detailArea} fill={`url(#${gradientId})`} />
            <path
              d={detailPath}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {stats.minIdx !== series.length - 1 && (
              <circle
                cx={minD.x}
                cy={minD.y}
                r="2.5"
                className="fill-background stroke-current"
                strokeWidth="1.5"
              />
            )}
            <circle cx={lastD.x} cy={lastD.y} r="3" fill="currentColor" />
            {activeCoord && (
              <>
                <line
                  x1={activeCoord.x}
                  y1="4"
                  x2={activeCoord.x}
                  y2="60"
                  stroke="currentColor"
                  strokeOpacity="0.28"
                  strokeDasharray="2 2"
                />
                <circle cx={activeCoord.x} cy={activeCoord.y} r="3.5" fill="currentColor" />
              </>
            )}
            {stats.detailCoords.map((c, idx) => {
              const prevX = idx === 0 ? 0 : (stats.detailCoords[idx - 1]!.x + c.x) / 2;
              const nextX =
                idx === stats.detailCoords.length - 1
                  ? 216
                  : (c.x + stats.detailCoords[idx + 1]!.x) / 2;
              return (
                <rect
                  key={c.pt.at + idx}
                  x={prevX}
                  y={0}
                  width={Math.max(4, nextX - prevX)}
                  height={64}
                  fill="transparent"
                  onMouseEnter={() => setHoveredIdx(idx)}
                />
              );
            })}
          </svg>

          <div className="tnum flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{startTime && endTime ? `${startTime} – ${endTime}` : ''}</span>
            <span>
              {t('overview.sparkline.range', {
                min: stats.minPt.pct.toFixed(1),
                max: stats.maxPt.pct.toFixed(1),
              })}
            </span>
          </div>

          <div className="tnum grid grid-cols-3 gap-1.5 rounded-lg bg-secondary/70 px-2.5 py-1.5 text-xs">
            <div className="flex flex-col">
              <span className="text-muted-foreground">{t('overview.sparkline.start')}</span>
              <span className="font-medium text-foreground">{stats.first.pct.toFixed(1)}%</span>
            </div>
            <div className="flex flex-col">
              <span className="text-muted-foreground">{t('overview.sparkline.low')}</span>
              <span className="font-medium text-foreground">{stats.minPt.pct.toFixed(1)}%</span>
            </div>
            <div className="flex flex-col text-right">
              <span className="text-muted-foreground">{t('overview.sparkline.now')}</span>
              <span
                className={cn(
                  'font-semibold',
                  stats.hasRebound ? 'text-success' : 'text-foreground',
                )}
              >
                {stats.last.pct.toFixed(1)}%
              </span>
            </div>
          </div>

          {stats.hasRebound && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('overview.sparkline.reboundNote', { pp: stats.reboundPp.toFixed(1) })}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
