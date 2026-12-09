import {
  AlertCircle,
  CalendarDays,
  ChevronDown,
  Clock,
  FilterX,
  RefreshCw,
  Users,
  X,
} from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import {
  EmptyStateCard,
  InfoTip,
  MultiplierBadge,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
import { ClientSourceIcon, ModelBrandIcon, PoolBrandIcon } from '@/components/shared/BrandIcons';
import { ModelRatesView } from '@/components/ModelRatesView';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type BreakdownSubTab, useNowTick } from '@/hooks/useHubData';
import { cn } from '@/lib/utils';
import type {
  AlertStatus,
  BreakdownResponse,
  ClientApp,
  DashboardResponse,
  PoolId,
  RemainingReason,
  TokenStats,
  WindowSnapshot,
  WindowType,
} from '@/types';
import {
  CLIENT_APP_LABELS,
  formatCapSource,
  formatCountdown,
  formatRelativeTime,
  formatTokens,
  formatUsd,
  MEMBER_STATUS_LABELS,
} from '@/utils';

const SEG_COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)'];
const ZERO_TOKENS: TokenStats = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

type Tone = 'ok' | 'warn' | 'danger' | 'tail' | 'muted';

function sumTokens(t?: TokenStats): number {
  if (!t) return 0;
  return t.input_tokens + t.cache_read_tokens + t.cache_creation_tokens + t.output_tokens;
}

function cacheHitPct(t?: TokenStats): number | null {
  if (!t) return null;
  const denom = t.cache_read_tokens + t.input_tokens;
  if (denom <= 0) return null;
  return (t.cache_read_tokens / denom) * 100;
}

function toneTextClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'text-success';
    case 'warn':
      return 'text-warning';
    case 'danger':
      return 'text-destructive';
    case 'tail':
      return 'text-tail';
    default:
      return 'text-muted-foreground';
  }
}

function toneDotClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'bg-success';
    case 'warn':
      return 'bg-warning';
    case 'danger':
      return 'bg-destructive';
    case 'tail':
      return 'bg-tail';
    default:
      return 'bg-muted-foreground/45';
  }
}

function toneBarClass(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'bg-success';
    case 'warn':
      return 'bg-warning';
    case 'danger':
      return 'bg-destructive';
    case 'tail':
      return 'bg-tail';
    default:
      return 'bg-muted-foreground/30';
  }
}

function stateBadge(st: AlertStatus, reason: RemainingReason): { text: string; tone: Tone } {
  if (reason === 'paused_or_zero_weight' || st === 'N_A') {
    return { text: '暂停分配', tone: 'muted' };
  }
  if (reason === 'tail_borrow') {
    return { text: '末期共享已开放', tone: 'tail' };
  }
  if (st === 'OVER_100' || st === 'OVER_REPEAT') {
    return { text: '已超出个人份额', tone: 'danger' };
  }
  if (st === 'WARN_95') {
    return { text: '临近上限', tone: 'danger' };
  }
  if (st === 'WARN_80') {
    return { text: '接近个人份额', tone: 'warn' };
  }
  if (reason === 'pool_squeezed') {
    return { text: '全池偏紧', tone: 'warn' };
  }
  if (reason === 'personal_7d_exhausted') {
    return { text: '本周份额已用完', tone: 'danger' };
  }
  return { text: '余量充裕', tone: 'ok' };
}

function rowStatusLabel(st: AlertStatus, reason: RemainingReason): { text: string; tone: Tone } {
  if (st === 'N_A' || reason === 'paused_or_zero_weight') return { text: '已暂停', tone: 'muted' };
  if (reason === 'tail_borrow') return { text: '末期共享', tone: 'tail' };
  if (st === 'OVER_100' || st === 'OVER_REPEAT') return { text: '已超额', tone: 'danger' };
  if (st === 'WARN_95') return { text: '临近上限', tone: 'danger' };
  if (st === 'WARN_80') return { text: '接近上限', tone: 'warn' };
  if (reason === 'pool_squeezed') return { text: '受全池收紧', tone: 'warn' };
  return { text: '正常', tone: 'muted' };
}

function formatShareHeadline(snap: WindowSnapshot): {
  text: string;
  compactUsedText: string;
  isOver: boolean;
  isPaused: boolean;
  usedPct: number | null;
} {
  const isPaused = snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A';
  if (isPaused) {
    return {
      text: '已暂停',
      compactUsedText: '个人暂停分配',
      isOver: false,
      isPaused: true,
      usedPct: null,
    };
  }
  const pct = snap.user_share_progress_pct;
  if (pct === null) {
    return {
      text: '—',
      compactUsedText: '个人暂无数据',
      isOver: false,
      isPaused: false,
      usedPct: null,
    };
  }
  if (pct > 100) {
    const over = Math.max(1, Math.round(pct - 100));
    return {
      text: `已超额 +${over}%`,
      compactUsedText: `个人超额 +${over}%`,
      isOver: true,
      isPaused: false,
      usedPct: pct,
    };
  }
  return {
    text: `还剩 ${Math.max(0, Math.round(100 - pct))}%`,
    compactUsedText: `个人已用 ${Math.round(pct)}%`,
    isOver: false,
    isPaused: false,
    usedPct: pct,
  };
}

function TokenBuckets({
  stats,
  className,
  itemClassName = 'bg-muted',
}: {
  stats: TokenStats;
  className?: string;
  itemClassName?: string;
}) {
  const buckets = [
    { label: '缓存读取', color: 'var(--chart-1)', value: stats.cache_read_tokens },
    { label: '未缓存输入', color: 'var(--chart-2)', value: stats.input_tokens },
    { label: '输出', color: 'var(--chart-3)', value: stats.output_tokens },
    { label: '缓存写入', color: 'var(--chart-4)', value: stats.cache_creation_tokens },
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

function TokenBar({ stats }: { stats: TokenStats }) {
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
      aria-label="Token 构成比例"
    >
      {segs.map((seg) =>
        seg.pct > 0.2 ? (
          <div
            key={seg.key}
            className="h-full transition-[width] duration-300"
            style={{ width: `${seg.pct}%`, background: seg.color }}
          />
        ) : null,
      )}
    </div>
  );
}

function MultiSelectDropdown({
  label,
  options,
  selected,
  onChange,
  renderIcon,
}: {
  label: string;
  options: Array<{ value: string; label: string }>;
  selected: string[];
  onChange: (next: string[]) => void;
  renderIcon?: (value: string) => ReactNode;
}) {
  const [open, setOpen] = useState(false);

  const hasFilter = selected.length > 0;
  const summary =
    selected.length === 0
      ? `全部${label}`
      : selected.length === 1
        ? (options.find((o) => o.value === selected[0])?.label ?? selected[0])
        : `${label} (${selected.length})`;

  function toggle(val: string) {
    if (selected.includes(val)) {
      onChange(selected.filter((v) => v !== val));
    } else {
      onChange([...selected, val]);
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button type="button" variant={hasFilter ? 'secondary' : 'outline'} size="sm" />}
      >
        <span className="max-w-35 truncate">{summary}</span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-57">
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-xs font-medium tracking-wide text-muted-foreground">
            筛选{label}（可多选）
          </span>
          {hasFilter && (
            <Button type="button" variant="ghost" size="auto" onClick={() => onChange([])}>
              重置
            </Button>
          )}
        </div>
        <div className="mt-0.5 flex max-h-60 flex-col gap-0.5 overflow-y-auto overscroll-contain">
          {options.length === 0 ? (
            <div className="px-2 py-2 text-xs text-muted-foreground">暂无可选项</div>
          ) : (
            options.map((opt) => {
              const checked = selected.includes(opt.value);
              return (
                <label
                  key={opt.value}
                  className={cn(
                    'flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors select-none',
                    checked
                      ? 'bg-muted font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <Checkbox
                    size="sm"
                    checked={checked}
                    onCheckedChange={() => toggle(opt.value)}
                    aria-label={opt.label}
                  />
                  {renderIcon && renderIcon(opt.value)}
                  <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                </label>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function readDismissed(key: string): boolean {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(key: string) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, '1');
  } catch {
    // ignore storage errors
  }
}

function OverviewSkeleton() {
  return (
    <div className="flex flex-col gap-5" aria-busy="true" aria-label="正在加载配额总览">
      <h1 className="sr-only">配额总览</h1>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="h-9 w-48 rounded-full bg-muted" />
        <div className="h-5 w-44 rounded bg-muted" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="h-24 rounded-2xl bg-muted/60" />
        <div className="h-24 rounded-2xl bg-muted/60" />
      </div>
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <div className="h-60 rounded-2xl bg-card" />
        <div className="h-60 rounded-2xl bg-card" />
      </div>
      <div className="flex flex-col gap-2">
        <div className="h-5 w-28 rounded bg-muted" />
        <div className="h-56 rounded-2xl bg-card" />
      </div>
    </div>
  );
}

function BreakdownSkeleton() {
  return (
    <div className="flex flex-col gap-5" aria-busy="true" aria-label="正在加载消费明细">
      <h1 className="sr-only">消费明细</h1>
      <div className="h-9 w-44 rounded-full bg-muted" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="h-24 rounded-2xl bg-card" />
        <div className="h-24 rounded-2xl bg-card" />
        <div className="h-24 rounded-2xl bg-card" />
        <div className="h-24 rounded-2xl bg-card" />
      </div>
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <div className="h-44 rounded-2xl bg-card" />
        <div className="h-44 rounded-2xl bg-card" />
      </div>
      <div className="h-64 rounded-2xl bg-card" />
    </div>
  );
}

interface OverviewViewProps {
  dashboard: DashboardResponse | null;
  isOperator: boolean;
  canManageGroup?: boolean;
  currentUserId?: string | null;
  activeDeviceCount?: number;
  myActiveDeviceCount?: number | null;
  myGoogleEmail?: string | null;
  onNavigateManageMembers?: () => void;
  onNavigateManageDevices?: () => void;
  onNavigateMyDevices?: () => void;
  onOpenHelp?: () => void;
}

export function OverviewView({
  dashboard,
  isOperator,
  canManageGroup = isOperator,
  currentUserId,
  activeDeviceCount,
  myActiveDeviceCount,
  myGoogleEmail,
  onNavigateManageMembers,
  onNavigateManageDevices,
  onNavigateMyDevices,
  onOpenHelp,
}: OverviewViewProps) {
  const [pool, setPool] = useState<PoolId>('gemini');
  const [win, setWin] = useState<WindowType>('5h');
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [dismissedAdminKey, setDismissedAdminKey] = useState<string | null>(null);
  const [dismissedMemberKey, setDismissedMemberKey] = useState<string | null>(null);
  const nowMs = useNowTick();

  if (!dashboard) {
    return <OverviewSkeleton />;
  }

  if (dashboard.empty_members || !dashboard.state) {
    return (
      <div className="mx-auto max-w-130 py-4">
        <h1 className="sr-only">配额总览</h1>
        <EmptyStateCard
          icon={<Users className="size-5" aria-hidden="true" />}
          title="该家庭组还没有成员"
          description="请先在「设置 → 成员与份额」中添加至少 1 位成员并绑定 Google 邮箱，随后即可查看实时配额总览。"
          action={
            canManageGroup &&
            onNavigateManageMembers && (
              <Button type="button" size="sm" onClick={onNavigateManageMembers}>
                前往添加成员
              </Button>
            )
          }
        />
      </div>
    );
  }

  const state = dashboard.state;
  const activePoolState = state.pools[pool];
  const activeSnap = win === '5h' ? activePoolState.w5h : activePoolState.w7d;
  const activeRows = dashboard.member_rows[pool] ?? [];
  const heroState = stateBadge(activeSnap.status, activeSnap.remaining_reason);
  const heroHeadline = formatShareHeadline(activeSnap);
  const myFairUsd = (activeSnap.cap_usd * activeSnap.user_fair_share_pct) / 100;
  const onlineMap = new Map(
    state.members_online.map((m) => [m.user_id, m.logs_flushed_until ?? m.last_seen_at]),
  );

  const adminDismissKey = `fs_onboard_admin_${state.group_id}`;
  const memberDismissKey = `fs_onboard_member_${state.group_id}`;
  const isAdminDismissed = dismissedAdminKey === adminDismissKey || readDismissed(adminDismissKey);
  const isMemberDismissed =
    dismissedMemberKey === memberDismissKey || readDismissed(memberDismissKey);
  const total7dUsd =
    (dashboard.member_rows.gemini ?? []).reduce(
      (s, r) => s + (r.w7d.user_quota_usd || 0) + (r.w7d.user_api_usd || 0),
      0,
    ) +
    (dashboard.member_rows['3p'] ?? []).reduce(
      (s, r) => s + (r.w7d.user_quota_usd || 0) + (r.w7d.user_api_usd || 0),
      0,
    );
  const total7dLoggedPct =
    (state.pools.gemini.w7d.logged_group_used_pct || 0) +
    (state.pools['3p'].w7d.logged_group_used_pct || 0);
  const showAdminZeroState =
    Boolean(canManageGroup) &&
    activeDeviceCount === 0 &&
    total7dUsd === 0 &&
    total7dLoggedPct === 0 &&
    !isAdminDismissed;
  const showMemberZeroState = !canManageGroup && myActiveDeviceCount === 0 && !isMemberDismissed;

  const heroNote =
    activeSnap.remaining_reason === 'paused_or_zero_weight' || activeSnap.status === 'N_A'
      ? '当前成员处于暂停或零权重状态，不参与本周期配额分配。'
      : activeSnap.tail_borrow_open
        ? `7 日末期余量共享已开放，当前可共享全组余量约 ~${formatUsd(activeSnap.shared_borrow_usd)}（${formatCountdown(activeSnap.reset_at, nowMs)}）。`
        : '';

  const progressFillWidth =
    heroHeadline.usedPct === null || heroHeadline.isPaused
      ? 0
      : Math.min(100, Math.max(0, heroHeadline.usedPct));

  return (
    <div className="flex flex-col gap-5">
      <h1 className="sr-only">配额总览</h1>

      {showAdminZeroState && (
        <section className="rounded-2xl bg-card p-5" aria-label="快速上手引导">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">3 步开启家庭组配额协作</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                当前尚无活跃设备，完成以下准备即可自动汇总 4 端用量与官方剩余快照。
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {onOpenHelp && (
                <Button type="button" variant="ghost" size="xs" onClick={onOpenHelp}>
                  使用指南
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="收起引导"
                onClick={() => {
                  writeDismissed(adminDismissKey);
                  setDismissedAdminKey(adminDismissKey);
                }}
              >
                <X className="size-3.5" />
              </Button>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-background p-4">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="tnum inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
                    1
                  </span>
                  <span className="text-sm font-medium text-foreground">添加成员并分配份额</span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  绑定 Google 邮箱并设置均分或自定义占比
                </p>
              </div>
              {onNavigateManageMembers && (
                <div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={onNavigateManageMembers}
                  >
                    成员与份额
                  </Button>
                </div>
              )}
            </div>

            <div className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-background p-4">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="tnum inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
                    2
                  </span>
                  <span className="text-sm font-medium text-foreground">复制专属链接发给家人</span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  成员点开即可免密进入看板并自助绑定
                </p>
              </div>
              {onNavigateManageMembers && (
                <div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={onNavigateManageMembers}
                  >
                    生成链接
                  </Button>
                </div>
              )}
            </div>

            <div className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-background p-4">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="tnum inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
                    3
                  </span>
                  <span className="text-sm font-medium text-foreground">绑定首台电脑开启自启</span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  按 3 步向导安装 CLI、安装插件并开启守护
                </p>
              </div>
              {onNavigateManageDevices && (
                <div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={onNavigateManageDevices}
                  >
                    绑定设备
                  </Button>
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {showMemberZeroState && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-card px-4 py-3"
          role="region"
          aria-label="设备绑定引导"
        >
          <div className="text-sm text-foreground">
            <strong>尚未绑定常用电脑</strong>
            <span className="text-muted-foreground">
              ，绑定后即可自动汇总本机 4 端用量
              {myGoogleEmail ? `（${myGoogleEmail}）` : ''}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {onNavigateMyDevices && (
              <Button type="button" variant="default" size="xs" onClick={onNavigateMyDevices}>
                去连接设备
              </Button>
            )}
            {onOpenHelp && (
              <Button type="button" variant="secondary" size="xs" onClick={onOpenHelp}>
                使用指南
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="忽略提示"
              onClick={() => {
                writeDismissed(memberDismissKey);
                setDismissedMemberKey(memberDismissKey);
              }}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* Top Pool Switcher & Baseline Meta Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={pool} onValueChange={(v) => setPool(v as PoolId)}>
          <TabsList tone={pool} aria-label="额度池">
            <TabsTrigger value="gemini" tone="gemini">
              <PoolBrandIcon poolId="gemini" className="size-3.5" />
              <span>Gemini 池</span>
            </TabsTrigger>
            <TabsTrigger value="3p" tone="3p">
              <PoolBrandIcon poolId="3p" className="size-3.5" />
              <span>3P 池</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="tnum flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            满池估算基准{' '}
            <strong className="font-semibold text-foreground">
              ~{formatUsd(activeSnap.cap_usd)}
            </strong>
          </span>
          <Badge variant="muted">{formatCapSource(activeSnap.cap_source)}</Badge>
          <InfoTip
            content="Google 官方仅公布全池剩余 %，不公布美元额度。满池基准始终是用于家庭公平分摊的估算尺子：初始按套餐经验预设；攒够 3 段干净官方快照后按「本地估算消耗 ÷ 官方降幅」取中位数自动校准（仍为估算）；管理员也可在组配置中手动设定。"
            label="满池估算基准说明"
            align="right"
          />
        </div>
      </div>

      {/* Dual-Window Overview Switcher Strip (5h / 7d) */}
      <section aria-label="统计窗口切换">
        <Tabs value={win} onValueChange={(v) => setWin(v as WindowType)}>
          <TabsList variant="cards" aria-label="时间窗口">
            {(['5h', '7d'] as WindowType[]).map((wt) => {
              const s = wt === '5h' ? activePoolState.w5h : activePoolState.w7d;
              const summary = formatShareHeadline(s);
              const summaryTone = stateBadge(s.status, s.remaining_reason).tone;
              const barW =
                summary.usedPct === null || summary.isPaused
                  ? 0
                  : Math.min(100, Math.max(0, summary.usedPct));
              const PeriodIcon = wt === '5h' ? Clock : CalendarDays;
              const isSelectedWin = win === wt;

              return (
                <TabsTrigger key={wt} value={wt} variant="card" tone={pool}>
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium whitespace-nowrap">
                      <PeriodIcon
                        className={cn(
                          'size-3.5 shrink-0 transition-colors',
                          isSelectedWin &&
                            (pool === 'gemini' ? 'text-pool-gemini' : 'text-pool-3p'),
                        )}
                        aria-hidden="true"
                      />
                      <span>{wt === '5h' ? '5 小时周期' : '7 天周期'}</span>
                    </span>
                    <span className="tnum text-xs whitespace-nowrap text-muted-foreground">
                      {formatCountdown(s.reset_at, nowMs)}
                    </span>
                  </div>

                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                    <div
                      className={cn(
                        'h-full rounded-full transition-[width] duration-300',
                        toneBarClass(summaryTone),
                      )}
                      style={{ width: `${barW}%` }}
                    />
                  </div>

                  <div className="tnum flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span
                      className={cn(
                        'font-medium',
                        summary.isOver
                          ? 'text-destructive'
                          : summary.isPaused || summary.usedPct === null
                            ? 'text-muted-foreground'
                            : summaryTone === 'tail'
                              ? 'text-tail'
                              : summaryTone === 'warn'
                                ? 'text-warning'
                                : 'text-foreground',
                      )}
                    >
                      {summary.compactUsedText}
                    </span>
                    <span className="text-muted-foreground">
                      {s.official_remaining_pct !== null
                        ? `全池剩 ${s.official_remaining_pct.toFixed(1)}%`
                        : '全池待刷新'}
                    </span>
                  </div>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>
      </section>

      {/* Hero Split: Personal Remaining (%) + Shared Pool Composition */}
      <section className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        {/* Left Card: Personal Share Remaining % First */}
        <div className="flex flex-col justify-between gap-5 rounded-2xl bg-card p-5 sm:p-6">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">个人可用额度</span>
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-0.5 text-xs font-medium',
                  toneTextClass(heroState.tone),
                )}
              >
                <span
                  className={cn('size-1.5 rounded-full', toneDotClass(heroState.tone))}
                  aria-hidden="true"
                />
                {heroState.text}
              </span>
            </div>

            <div className="mt-4">
              <div
                className={cn(
                  'tnum text-4xl font-semibold tracking-tight sm:text-5xl',
                  heroHeadline.isOver
                    ? 'text-destructive'
                    : heroHeadline.isPaused || heroHeadline.usedPct === null
                      ? 'text-muted-foreground'
                      : 'text-foreground',
                )}
              >
                {heroHeadline.text}
              </div>

              <div
                className="mt-3.5 h-2 w-full overflow-hidden rounded-full bg-secondary"
                aria-label="个人份额已用进度"
              >
                <div
                  className={cn(
                    'h-full rounded-full transition-[width] duration-300',
                    toneBarClass(heroState.tone),
                  )}
                  style={{ width: `${progressFillWidth}%` }}
                />
              </div>

              <div className="tnum mt-3 flex flex-col gap-1">
                <div className="text-sm font-medium text-muted-foreground">
                  {myFairUsd > 0 && !heroHeadline.isPaused
                    ? `估算约剩 ~${formatUsd(activeSnap.user_remaining_quota_usd)} / ~${formatUsd(myFairUsd)} 约定份额`
                    : '当前不参与本轮分配'}
                </div>
                <div className="text-xs text-muted-foreground">
                  {heroHeadline.isPaused
                    ? `已暂停 · 占全池 ${activeSnap.user_pool_pct.toFixed(1)}%`
                    : heroHeadline.usedPct !== null
                      ? `个人已用 ${heroHeadline.usedPct.toFixed(1)}% · 占全池 ${activeSnap.user_pool_pct.toFixed(1)}%`
                      : `暂无个人份额数据 · 占全池 ${activeSnap.user_pool_pct.toFixed(1)}%`}
                </div>
              </div>
              {heroNote && (
                <p className="tnum mt-3 text-xs leading-relaxed text-muted-foreground">
                  {heroNote}
                </p>
              )}
            </div>
          </div>

          <div className="tnum grid grid-cols-3 gap-3 border-t border-border pt-4">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">约定份额</span>
              <span className="text-sm font-semibold text-foreground">
                {Number.isInteger(activeSnap.user_fair_share_pct)
                  ? `${activeSnap.user_fair_share_pct}%`
                  : `${activeSnap.user_fair_share_pct.toFixed(1)}%`}
              </span>
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">个人已用</span>
              <span
                className={cn(
                  'text-sm font-semibold',
                  heroHeadline.isOver
                    ? 'text-destructive'
                    : heroHeadline.isPaused || heroHeadline.usedPct === null
                      ? 'text-muted-foreground'
                      : heroState.tone === 'warn'
                        ? 'text-warning'
                        : 'text-foreground',
                )}
              >
                {heroHeadline.isPaused || heroHeadline.usedPct === null
                  ? '—'
                  : `${heroHeadline.usedPct.toFixed(1)}%`}
              </span>
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">本窗已耗</span>
              <span className="text-sm font-semibold text-foreground">
                ~{formatUsd(activeSnap.user_quota_usd)}
              </span>
            </div>
          </div>
        </div>

        {/* Right Card: Official Shared Pool Waterline & Stacked Composition */}
        <div className="flex flex-col justify-between gap-5 rounded-2xl bg-card p-5 sm:p-6">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">全组官方共享池</span>
              <span className="tnum text-xs text-muted-foreground">
                官方快照 · {formatRelativeTime(activeSnap.observed_at, nowMs)}
              </span>
            </div>

            <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="tnum text-4xl font-semibold tracking-tight text-foreground sm:text-5xl">
                {activeSnap.official_remaining_pct === null
                  ? '待刷新'
                  : `${activeSnap.official_remaining_pct.toFixed(1)}%`}
              </span>
              <span className="tnum text-sm text-muted-foreground">
                {activeSnap.official_remaining_pct !== null
                  ? `约剩 ~${formatUsd((activeSnap.cap_usd * activeSnap.official_remaining_pct) / 100)} / 估算满池 ~${formatUsd(activeSnap.cap_usd)}`
                  : `估算满池 ~${formatUsd(activeSnap.cap_usd)}`}
              </span>
            </div>

            <div
              className="mt-4 flex h-2.5 w-full overflow-hidden rounded-full bg-secondary"
              aria-label="全池成员占用分布"
            >
              {activeRows.map((r, i) => {
                const pct = (win === '5h' ? r.w5h : r.w7d).user_pool_pct;
                if (pct <= 0.1) return null;
                const segLabel = `${r.display_name} 占池 ${pct.toFixed(1)}%`;
                return (
                  <Tooltip key={r.user_id}>
                    <TooltipTrigger
                      render={
                        <div
                          tabIndex={0}
                          aria-label={segLabel}
                          className="h-full transition-[width] duration-300 focus-visible:outline-none"
                          style={{
                            width: `${Math.min(100, pct)}%`,
                            background: SEG_COLORS[i % SEG_COLORS.length],
                          }}
                        />
                      }
                    />
                    <TooltipContent>{segLabel}</TooltipContent>
                  </Tooltip>
                );
              })}
              {activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 0.4 && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <div
                        tabIndex={0}
                        aria-label={`未同步差额 ${activeSnap.unexplained_pct.toFixed(1)}%`}
                        className="bg-unexplained-stripe h-full transition-[width] duration-300 focus-visible:outline-none"
                        style={{ width: `${Math.min(100, activeSnap.unexplained_pct)}%` }}
                      />
                    }
                  />
                  <TooltipContent>
                    未同步差额 {activeSnap.unexplained_pct.toFixed(1)}%
                  </TooltipContent>
                </Tooltip>
              )}
            </div>

            <div className="tnum mt-3 flex min-h-10 flex-wrap content-start gap-x-3.5 gap-y-1.5 text-xs text-muted-foreground">
              {activeRows.map((r, i) => {
                const pct = (win === '5h' ? r.w5h : r.w7d).user_pool_pct;
                return (
                  <span className="inline-flex items-center gap-1.5" key={r.user_id}>
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ background: SEG_COLORS[i % SEG_COLORS.length] }}
                    />
                    <span>{r.display_name}</span>
                    <span className="text-muted-foreground">{pct.toFixed(0)}%</span>
                  </span>
                );
              })}
              {activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 0.4 && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 shrink-0 rounded-full bg-warning opacity-75" />
                  <span>未同步</span>
                  <span className="text-warning">{activeSnap.unexplained_pct.toFixed(1)}%</span>
                </span>
              )}
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 shrink-0 rounded-full border border-input bg-accent" />
                <span>剩余可用</span>
              </span>
            </div>
          </div>

          <div className="tnum grid grid-cols-3 gap-3 border-t border-border pt-4">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">全组已上报</span>
              <span className="text-sm font-semibold text-foreground">
                {activeSnap.logged_group_used_pct.toFixed(1)}%
              </span>
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <span>未同步差额</span>
                <InfoTip
                  content="官方全池剩余百分比与家庭组已上报消耗之间的差额（可能来自未监控设备、短时预扣或套餐预设误差），绝不会摊派或计入任何已绑定成员的消耗。"
                  label="未同步差额说明"
                />
              </span>
              <span
                className={cn(
                  'text-sm font-semibold',
                  activeSnap.unexplained_pct !== null && activeSnap.unexplained_pct > 15
                    ? 'text-warning'
                    : 'text-foreground',
                )}
              >
                {activeSnap.unexplained_pct === null
                  ? '—'
                  : `${activeSnap.unexplained_pct.toFixed(1)}%`}
              </span>
            </div>
            {win === '7d' ? (
              <div className="flex flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">末期余量共享</span>
                <span
                  className={cn(
                    'text-sm font-semibold',
                    activeSnap.tail_borrow_open ? 'text-tail' : 'text-muted-foreground',
                  )}
                >
                  {activeSnap.tail_borrow_open ? '已开放' : '未开放'}
                </span>
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">距重置</span>
                <span className="text-sm font-semibold text-foreground">
                  {formatCountdown(activeSnap.reset_at, nowMs)}
                </span>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Member Fair-Share Hairline List + Smooth Expandable Token Drawer */}
      <section className="mt-2">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h2 className="text-base font-semibold tracking-tight text-foreground">成员公平配额</h2>
            <InfoTip
              content="「已用」按计额金额（参考单价估算 × 模型倍率，如 Gemini 4 Carbon 按 3× 计入）计入共享池；「剩余」按估算满池基准 × 份额 − 已用推算，美元仅为分摊估算，非官方账单。点击任意成员行可查看 API 估算与 4 类 Token 构成。"
              label="计额说明"
            />
          </div>
          <span className="text-xs text-muted-foreground">点击成员行展开本窗 4 类 Token 构成</span>
        </div>

        <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-background">
          {activeRows.map((row) => {
            const snap = win === '5h' ? row.w5h : row.w7d;
            const isOpen = expandedUserId === row.user_id;
            const isMe = currentUserId
              ? row.user_id === currentUserId
              : !isOperator && row.user_id === state.user_id;
            const flushed = onlineMap.get(row.user_id) ?? null;
            const isStale =
              row.member_status === 'active' &&
              (!flushed || nowMs - new Date(flushed).getTime() > 30 * 60_000);
            const avatarTone: 'ok' | 'warn' | 'muted' =
              row.member_status !== 'active' ? 'muted' : isStale ? 'warn' : 'ok';

            const scale = Math.max(55, snap.user_fair_share_pct * 1.65, snap.user_pool_pct * 1.12);
            const fillW = Math.min(100, (snap.user_pool_pct / scale) * 100);
            const fairX = Math.min(96, (snap.user_fair_share_pct / scale) * 100);
            const fillColor =
              snap.status === 'OVER_100' || snap.status === 'OVER_REPEAT'
                ? 'var(--destructive)'
                : snap.remaining_reason === 'tail_borrow'
                  ? 'var(--tail)'
                  : snap.status === 'WARN_80' || snap.status === 'WARN_95'
                    ? 'var(--warning)'
                    : 'var(--foreground)';

            const st = rowStatusLabel(snap.status, snap.remaining_reason);
            const isRowPaused =
              snap.remaining_reason === 'paused_or_zero_weight' || snap.status === 'N_A';
            const tok = snap.tokens ?? ZERO_TOKENS;
            const tokTotal = sumTokens(tok);
            const hit = cacheHitPct(tok);

            return (
              <div
                key={row.user_id}
                className={cn('overflow-hidden transition-colors', isOpen && 'bg-card/55')}
              >
                <Button
                  type="button"
                  variant={isOpen ? 'list-row-active' : 'list-row'}
                  size="row"
                  aria-expanded={isOpen}
                  onClick={() =>
                    setExpandedUserId((cur) => (cur === row.user_id ? null : row.user_id))
                  }
                  className="grid grid-cols-1 items-center gap-3 md:grid-cols-[156px_minmax(180px,1fr)_136px_104px_16px] md:gap-5 lg:grid-cols-[168px_minmax(180px,1fr)_152px_124px_16px]"
                >
                  {/* Person */}
                  <div className="flex min-w-0 items-center gap-3">
                    <UserAvatar name={row.display_name} statusTone={avatarTone} />
                    <div className="min-w-0">
                      <div className="flex min-w-0 items-center text-sm font-semibold text-foreground">
                        <span className="truncate">{row.display_name}</span>
                        {isMe && (
                          <span className="shrink-0 text-xs font-normal text-muted-foreground">
                            （我）
                          </span>
                        )}
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {row.member_status !== 'active'
                          ? MEMBER_STATUS_LABELS[row.member_status]
                          : formatRelativeTime(flushed, nowMs)}
                      </span>
                    </div>
                  </div>

                  {/* Bullet Track */}
                  <div className="min-w-0">
                    <div className="relative h-2 w-full rounded-full bg-secondary">
                      <div
                        className="h-full rounded-full transition-[width] duration-300"
                        style={{ width: `${fillW}%`, background: fillColor }}
                      />
                      {snap.user_fair_share_pct > 0 && (
                        <div
                          className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground/55"
                          style={{ left: `${fairX}%` }}
                          aria-label={`约定份额 ${snap.user_fair_share_pct.toFixed(1)}%`}
                        />
                      )}
                    </div>
                    <div className="tnum mt-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>
                        {isRowPaused
                          ? `已暂停 · 占全池 ${snap.user_pool_pct.toFixed(1)}%`
                          : snap.user_share_progress_pct !== null
                            ? `个人已用 ${Math.round(snap.user_share_progress_pct)}% · 占全池 ${snap.user_pool_pct.toFixed(1)}%`
                            : `暂无数据 · 占全池 ${snap.user_pool_pct.toFixed(1)}%`}
                      </span>
                      <span>
                        {isRowPaused
                          ? '不参与分配'
                          : `份额 ${snap.user_fair_share_pct.toFixed(0)}%`}
                      </span>
                    </div>
                  </div>

                  {/* Spent & Remaining (side-by-side on mobile, separate cols on desktop) */}
                  <div className="tnum flex items-center justify-between gap-4 md:contents">
                    <div className="flex flex-col md:items-end">
                      <span className="text-sm font-medium text-foreground">
                        已用 ~{formatUsd(snap.user_quota_usd)}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {tokTotal > 0
                          ? `${formatTokens(tokTotal)} tok${hit !== null ? ` · 缓存 ${Math.round(hit)}%` : ''}`
                          : '本窗暂无消耗'}
                      </span>
                    </div>

                    <div className="flex items-center gap-3 md:contents">
                      <div className="flex flex-col items-end">
                        <span className="text-sm font-semibold text-foreground">
                          剩 ~{formatUsd(snap.user_remaining_quota_usd)}
                        </span>
                        <span
                          className={cn(
                            'text-xs font-medium',
                            st.tone === 'muted' ? 'text-muted-foreground' : toneTextClass(st.tone),
                          )}
                        >
                          {st.text}
                        </span>
                      </div>

                      <ChevronDown
                        className={cn(
                          'size-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none',
                          isOpen && 'rotate-180 text-foreground',
                        )}
                        aria-hidden="true"
                      />
                    </div>
                  </div>
                </Button>

                {/* Expandable Token Drawer */}
                <div
                  aria-hidden={!isOpen || undefined}
                  className={cn(
                    'grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none',
                    isOpen ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
                  )}
                >
                  <div className="overflow-hidden">
                    <div className="tnum flex flex-col gap-3 border-t border-border/60 bg-background/70 px-4 py-4 sm:px-5 dark:bg-background/40">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>
                          本窗 4 类 Token 构成（共{' '}
                          <strong className="font-semibold text-foreground">
                            {formatTokens(tokTotal)}
                          </strong>
                          {hit !== null && (
                            <>
                              {' '}
                              · 缓存命中{' '}
                              <strong className="font-semibold text-foreground">
                                {hit.toFixed(1)}%
                              </strong>
                            </>
                          )}
                          ）
                        </span>
                        <span>
                          API 估算{' '}
                          <strong className="font-semibold text-foreground">
                            ~{formatUsd(snap.user_api_usd)}
                          </strong>{' '}
                          · 计额消耗{' '}
                          <strong className="font-semibold text-foreground">
                            ~{formatUsd(snap.user_quota_usd)}
                          </strong>
                        </span>
                      </div>
                      <TokenBar stats={tok} />
                      <TokenBuckets stats={tok} />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

interface BreakdownViewProps {
  breakdown: BreakdownResponse | null;
  breakdownError?: unknown;
  breakdownLoading?: boolean;
  onRetryBreakdown?: () => void | Promise<void>;
  memberNames: Record<string, string>;
  canManageGroup?: boolean;
  activeSubTab?: BreakdownSubTab;
  onSubTabChange?: (sub: BreakdownSubTab) => void;
  onNavigateEditRates?: () => void;
}

export function BreakdownView({
  breakdown,
  breakdownError,
  breakdownLoading = false,
  onRetryBreakdown,
  memberNames,
  canManageGroup = false,
  activeSubTab,
  onSubTabChange,
  onNavigateEditRates,
}: BreakdownViewProps) {
  const [localSubTab, setLocalSubTab] = useState<BreakdownSubTab>('usage');
  const currentSubTab = activeSubTab ?? localSubTab;
  const handleSubTabChange = onSubTabChange ?? setLocalSubTab;

  const [breakdownPool, setBreakdownPool] = useState<'all' | PoolId>('all');
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [selectedClients, setSelectedClients] = useState<ClientApp[]>([]);
  const [shareDim, setShareDim] = useState<'model' | 'client' | 'member'>('model');

  const items = breakdown?.items ?? [];
  const modelRatesMap = breakdown?.model_rates?.models;

  const getModelMultiplier = (model: string): number | null => {
    const m = modelRatesMap?.[model]?.quota_multiplier;
    return typeof m === 'number' && Number.isFinite(m) && m !== 1 ? m : null;
  };

  // All Hooks MUST run unconditionally BEFORE any early return (Rules of Hooks)
  const breakdownMembers = useMemo(
    () =>
      Array.from(new Set(items.map((i) => i.user_id))).map((uid) => ({
        value: uid,
        label: memberNames[uid] || uid,
      })),
    [items, memberNames],
  );

  const breakdownModels = useMemo(
    () =>
      Array.from(new Set(items.map((i) => i.model)))
        .sort()
        .map((m) => ({ value: m, label: m })),
    [items],
  );

  const filteredBreakdown = useMemo(() => {
    return items.filter((item) => {
      if (breakdownPool !== 'all' && item.pool_id !== breakdownPool) return false;
      if (selectedMembers.length > 0 && !selectedMembers.includes(item.user_id)) return false;
      if (selectedModels.length > 0 && !selectedModels.includes(item.model)) return false;
      if (selectedClients.length > 0 && !selectedClients.includes(item.client_app)) return false;
      return true;
    });
  }, [items, breakdownPool, selectedMembers, selectedModels, selectedClients]);

  const {
    totalQuota,
    totalApi,
    multiplierDelta,
    breakdownTokens,
    breakdownTotalTokens,
    breakdownCacheHit,
  } = useMemo(() => {
    let q = 0;
    let a = 0;
    const tok: TokenStats = {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    };
    for (const i of filteredBreakdown) {
      q += i.quota_usd;
      a += i.api_usd;
      tok.input_tokens += i.input_tokens;
      tok.cache_read_tokens += i.cache_read_tokens;
      tok.cache_creation_tokens += i.cache_creation_tokens;
      tok.output_tokens += i.output_tokens;
    }
    return {
      totalQuota: q,
      totalApi: a,
      multiplierDelta: q - a,
      breakdownTokens: tok,
      breakdownTotalTokens: sumTokens(tok),
      breakdownCacheHit: cacheHitPct(tok),
    };
  }, [filteredBreakdown]);

  const shareBreakdown = useMemo(() => {
    const map = new Map<string, { label: string; quotaUsd: number; multiplier: number | null }>();
    for (const item of filteredBreakdown) {
      const key =
        shareDim === 'model' ? item.model : shareDim === 'client' ? item.client_app : item.user_id;
      const label =
        shareDim === 'model'
          ? item.model
          : shareDim === 'client'
            ? CLIENT_APP_LABELS[item.client_app] || item.client_app
            : memberNames[item.user_id] || item.user_id;
      const mult = shareDim === 'model' ? getModelMultiplier(item.model) : null;
      const prev = map.get(key) ?? { label, quotaUsd: 0, multiplier: mult };
      prev.quotaUsd += item.quota_usd;
      map.set(key, prev);
    }
    const sorted = Array.from(map.entries())
      .map(([key, v]) => ({ key, ...v }))
      .sort((a, b) => b.quotaUsd - a.quotaUsd);

    const sum = sorted.reduce((acc, s) => acc + s.quotaUsd, 0);
    if (sum <= 0) return [];
    const top = sorted
      .slice(0, 3)
      .map((s) => ({ ...s, pct: (s.quotaUsd / sum) * 100, isOther: false }));
    if (sorted.length > 3) {
      const restUsd = sorted.slice(3).reduce((acc, s) => acc + s.quotaUsd, 0);
      top.push({
        key: '__other__',
        label: `其余 ${sorted.length - 3} 项`,
        quotaUsd: restUsd,
        pct: (restUsd / sum) * 100,
        multiplier: null,
        isOther: true,
      });
    }
    return top;
  }, [filteredBreakdown, shareDim, memberNames, modelRatesMap]);

  if (!breakdown) {
    if (breakdownError) {
      const errDesc =
        breakdownError instanceof Error && breakdownError.message
          ? breakdownError.message
          : '请检查网络连接后重试加载近 7 天消费明细。';
      return (
        <div className="mx-auto max-w-130 py-4">
          <h1 className="sr-only">消费明细</h1>
          <EmptyStateCard
            icon={<AlertCircle className="size-5 text-destructive" aria-hidden="true" />}
            title="消费明细加载失败"
            description={errDesc}
            action={
              onRetryBreakdown && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={breakdownLoading}
                  onClick={() => void onRetryBreakdown()}
                >
                  <RefreshCw
                    className={cn('size-3.5', breakdownLoading && 'animate-spin')}
                    aria-hidden="true"
                  />
                  {breakdownLoading ? '加载中…' : '重新加载'}
                </Button>
              )
            }
          />
        </div>
      );
    }
    return <BreakdownSkeleton />;
  }

  const hasActiveFilters =
    breakdownPool !== 'all' ||
    selectedMembers.length > 0 ||
    selectedModels.length > 0 ||
    selectedClients.length > 0;

  function clearAllFilters() {
    setBreakdownPool('all');
    setSelectedMembers([]);
    setSelectedModels([]);
    setSelectedClients([]);
  }

  return (
    <div className="flex flex-col gap-5">
      <h1 className="sr-only">消费明细</h1>

      <div>
        <Tabs value={currentSubTab} onValueChange={(v) => handleSubTabChange(v as BreakdownSubTab)}>
          <TabsList aria-label="消费明细子项">
            <TabsTrigger value="usage">用量明细</TabsTrigger>
            <TabsTrigger value="rates">模型费率</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {currentSubTab === 'rates' ? (
        <ModelRatesView
          rates={breakdown.model_rates}
          readOnly
          onEditClick={canManageGroup ? onNavigateEditRates : undefined}
          onRefresh={async () => {}}
          notify={() => {}}
        />
      ) : (
        <>
          {/* 4 KPI Strip */}
          <section className="tnum grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="flex flex-col gap-1 rounded-2xl bg-card p-4">
              <span className="text-xs text-muted-foreground">7 天计额消耗</span>
              <span className="text-2xl font-semibold tracking-tight text-foreground">
                {formatUsd(totalQuota)}
              </span>
              <span className="text-xs text-muted-foreground">
                含倍率差额{' '}
                {multiplierDelta >= 0
                  ? `+${formatUsd(multiplierDelta)}`
                  : `-${formatUsd(Math.abs(multiplierDelta))}`}
              </span>
            </div>
            <div className="flex flex-col gap-1 rounded-2xl bg-card p-4">
              <span className="text-xs text-muted-foreground">总 Token 吞吐</span>
              <span className="text-2xl font-semibold tracking-tight text-foreground">
                {formatTokens(breakdownTotalTokens)}
              </span>
              <span className="text-xs text-muted-foreground">
                未缓存输入 {formatTokens(breakdownTokens.input_tokens)} · 输出{' '}
                {formatTokens(breakdownTokens.output_tokens)}
              </span>
            </div>
            <div className="flex flex-col gap-1 rounded-2xl bg-card p-4">
              <span className="text-xs text-muted-foreground">缓存命中率</span>
              <span className="text-2xl font-semibold tracking-tight text-foreground">
                {breakdownCacheHit === null ? '—' : `${breakdownCacheHit.toFixed(1)}%`}
              </span>
              <span className="text-xs text-muted-foreground">
                缓存读取 {formatTokens(breakdownTokens.cache_read_tokens)}
              </span>
            </div>
            <div className="flex flex-col gap-1 rounded-2xl bg-card p-4">
              <span className="text-xs text-muted-foreground">API 估算</span>
              <span className="text-2xl font-semibold tracking-tight text-foreground">
                {formatUsd(totalApi)}
              </span>
              <span className="text-xs text-muted-foreground">按参考单价折算（非官方账单）</span>
            </div>
          </section>

          {/* Dual Analytics Cards */}
          <section className="tnum grid grid-cols-1 gap-3.5 md:grid-cols-2">
            <div className="flex flex-col justify-between gap-4 rounded-2xl bg-card p-5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">Token 构成</span>
                <span className="text-xs text-muted-foreground">命中越高越省额度</span>
              </div>
              <TokenBar stats={breakdownTokens} />
              <TokenBuckets
                stats={breakdownTokens}
                className="sm:grid-cols-2"
                itemClassName="bg-background"
              />
            </div>

            <div className="flex flex-col gap-3.5 rounded-2xl bg-card p-5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">计额占比</span>
                <Tabs
                  value={shareDim}
                  onValueChange={(v) => setShareDim(v as 'model' | 'client' | 'member')}
                >
                  <TabsList aria-label="占比维度" surface="card" size="sm">
                    <TabsTrigger value="model" size="sm">
                      按模型
                    </TabsTrigger>
                    <TabsTrigger value="client" size="sm">
                      按端
                    </TabsTrigger>
                    <TabsTrigger value="member" size="sm">
                      按成员
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>

              <div
                className="flex h-2 w-full overflow-hidden rounded-full bg-secondary"
                aria-label="计额占比分布"
              >
                {shareBreakdown.map((item, idx) =>
                  item.pct > 0.3 ? (
                    <Tooltip key={item.key}>
                      <TooltipTrigger
                        render={
                          <div
                            tabIndex={0}
                            aria-label={`${item.label} ${item.pct.toFixed(1)}%`}
                            className="h-full transition-[width] duration-300 focus-visible:outline-none"
                            style={{
                              width: `${item.pct}%`,
                              background: SEG_COLORS[idx % SEG_COLORS.length],
                            }}
                          />
                        }
                      />
                      <TooltipContent>
                        {item.label} {item.pct.toFixed(1)}%
                      </TooltipContent>
                    </Tooltip>
                  ) : null,
                )}
              </div>

              <div className="flex flex-col gap-1">
                {shareBreakdown.map((item, idx) => (
                  <Button
                    type="button"
                    key={item.key}
                    variant="filter-row"
                    size="filter-row"
                    disabled={item.isOther}
                    aria-label={item.isOther ? item.label : `按 ${item.label} 快速筛选`}
                    onClick={() => {
                      if (item.isOther) return;
                      if (shareDim === 'model') {
                        setSelectedModels((cur) =>
                          cur.length === 1 && cur[0] === item.key ? [] : [item.key],
                        );
                      } else if (shareDim === 'client') {
                        setSelectedClients((cur) =>
                          cur.length === 1 && cur[0] === item.key ? [] : [item.key as ClientApp],
                        );
                      } else {
                        setSelectedMembers((cur) =>
                          cur.length === 1 && cur[0] === item.key ? [] : [item.key],
                        );
                      }
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{ background: SEG_COLORS[idx % SEG_COLORS.length] }}
                        aria-hidden="true"
                      />
                      {!item.isOther && shareDim === 'model' && (
                        <ModelBrandIcon modelId={item.key} className="size-3.5" />
                      )}
                      {!item.isOther && shareDim === 'client' && (
                        <ClientSourceIcon
                          source={item.key}
                          className="size-3.5 text-muted-foreground"
                        />
                      )}
                      <span
                        className={cn(
                          'truncate',
                          shareDim === 'model' && !item.isOther && 'mono',
                          item.isOther ? 'text-muted-foreground' : 'text-foreground',
                        )}
                      >
                        {item.label}
                      </span>
                      {item.multiplier !== null && (
                        <MultiplierBadge multiplier={item.multiplier} size="xs" />
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-2.5">
                      <span className="font-medium text-foreground">
                        {formatUsd(item.quotaUsd)}
                      </span>
                      <span className="w-9 text-right text-muted-foreground">
                        {item.pct.toFixed(0)}%
                      </span>
                    </span>
                  </Button>
                ))}
                {shareBreakdown.length === 0 && (
                  <span className="py-2 text-xs text-muted-foreground">当前筛选条件下暂无记录</span>
                )}
              </div>
            </div>
          </section>

          {/* Filter Row */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Tabs
              value={breakdownPool}
              onValueChange={(v) => setBreakdownPool(v as 'all' | PoolId)}
            >
              <TabsList
                tone={breakdownPool === 'all' ? 'default' : breakdownPool}
                aria-label="按池筛选"
              >
                <TabsTrigger value="all">全部池</TabsTrigger>
                <TabsTrigger value="gemini" tone="gemini">
                  <PoolBrandIcon poolId="gemini" className="size-3.5" />
                  <span>Gemini 池</span>
                </TabsTrigger>
                <TabsTrigger value="3p" tone="3p">
                  <PoolBrandIcon poolId="3p" className="size-3.5" />
                  <span>3P 池</span>
                </TabsTrigger>
              </TabsList>
            </Tabs>

            <div className="flex flex-wrap items-center gap-2">
              <MultiSelectDropdown
                label="成员"
                options={breakdownMembers}
                selected={selectedMembers}
                onChange={setSelectedMembers}
              />
              <MultiSelectDropdown
                label="模型"
                options={breakdownModels}
                selected={selectedModels}
                onChange={setSelectedModels}
                renderIcon={(val) => <ModelBrandIcon modelId={val} className="size-3.5" />}
              />
              <MultiSelectDropdown
                label="客户端"
                options={Object.entries(CLIENT_APP_LABELS).map(([value, label]) => ({
                  value,
                  label,
                }))}
                selected={selectedClients}
                onChange={(vals) => setSelectedClients(vals as ClientApp[])}
                renderIcon={(val) => (
                  <ClientSourceIcon source={val} className="size-3.5 text-muted-foreground" />
                )}
              />
            </div>
          </div>

          {/* Responsive Breakdown Table or Empty Filter State */}
          {filteredBreakdown.length === 0 ? (
            <EmptyStateCard
              icon={<FilterX className="size-5" aria-hidden="true" />}
              title={items.length === 0 ? '近 7 天暂无消费记录' : '当前筛选条件下暂无消费记录'}
              description={
                items.length === 0
                  ? '设备绑定并同步用量后，这里将按成员、模型与客户端汇总近 7 天明细。'
                  : '可以调整上方的池、成员、模型或客户端筛选，或一键恢复显示全部记录。'
              }
              action={
                hasActiveFilters && (
                  <Button type="button" variant="secondary" size="sm" onClick={clearAllFilters}>
                    清除筛选
                  </Button>
                )
              }
            />
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-border bg-background">
              <table className="tnum w-full min-w-180 border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
                    <th className="px-4 py-2.5 font-medium">成员</th>
                    <th className="px-4 py-2.5 font-medium">模型</th>
                    <th className="px-4 py-2.5 font-medium">客户端</th>
                    <th className="px-4 py-2.5 text-right font-medium">调用次数</th>
                    <th className="px-4 py-2.5 text-right font-medium">总 Token</th>
                    <th className="px-4 py-2.5 text-right font-medium">缓存命中</th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      <span className="inline-flex items-center justify-end gap-1">
                        <span>API 估算</span>
                        <InfoTip
                          content="按参考 API 单价直接折算的估算金额，未乘模型倍率，非官方账单。"
                          label="API 估算说明"
                          align="right"
                        />
                      </span>
                    </th>
                    <th className="px-4 py-2.5 text-right font-medium">
                      <span className="inline-flex items-center justify-end gap-1">
                        <span>计额消耗</span>
                        <InfoTip
                          content="按参考单价 × 模型倍率估算并计入共享池的金额（例如 Gemini 4 Carbon 按 3× 计入，非官方账单）。"
                          label="计额消耗说明"
                          align="right"
                        />
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filteredBreakdown.map((item) => {
                    const rowTok = sumTokens(item);
                    const rowHit = cacheHitPct(item);
                    const rowMult = getModelMultiplier(item.model);
                    const rowKey = `${item.user_id}:${item.pool_id}:${item.client_app}:${item.model}`;
                    return (
                      <tr key={rowKey} className="transition-colors hover:bg-muted/40">
                        <td className="px-4 py-3 font-semibold text-foreground">
                          {memberNames[item.user_id] || item.user_id}
                        </td>
                        <td className="px-4 py-3 text-foreground">
                          <div className="flex items-center gap-2">
                            <ModelBrandIcon modelId={item.model} className="size-4" />
                            <span className="mono">{item.model}</span>
                            {rowMult !== null && <MultiplierBadge multiplier={rowMult} size="xs" />}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">
                          <div className="flex items-center gap-2">
                            <ClientSourceIcon
                              source={item.client_app}
                              className="size-3.5 text-muted-foreground"
                            />
                            <span>{CLIENT_APP_LABELS[item.client_app] || item.client_app}</span>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right text-muted-foreground">
                          {item.step_count}
                        </td>
                        <td className="px-4 py-3 text-right text-foreground">
                          {formatTokens(rowTok)}
                        </td>
                        <td className="px-4 py-3 text-right text-muted-foreground">
                          {rowHit === null ? '—' : `${rowHit.toFixed(0)}%`}
                        </td>
                        <td className="px-4 py-3 text-right text-muted-foreground">
                          {formatUsd(item.api_usd)}
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-foreground">
                          {formatUsd(item.quota_usd)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t border-input bg-muted/60 font-semibold text-foreground">
                    <td colSpan={4} className="px-4 py-3">
                      筛选合计
                    </td>
                    <td className="px-4 py-3 text-right">{formatTokens(breakdownTotalTokens)}</td>
                    <td className="px-4 py-3 text-right">
                      {breakdownCacheHit === null ? '—' : `${breakdownCacheHit.toFixed(0)}%`}
                    </td>
                    <td className="px-4 py-3 text-right">{formatUsd(totalApi)}</td>
                    <td className="px-4 py-3 text-right">{formatUsd(totalQuota)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
