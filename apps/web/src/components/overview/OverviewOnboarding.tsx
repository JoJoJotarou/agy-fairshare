import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function readDismissed(key: string): boolean {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function writeDismissed(key: string) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, '1');
  } catch {
    // ignore storage errors
  }
}

export function OverviewSkeleton() {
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

export function AdminOnboardingCard({
  onOpenHelp,
  onDismiss,
  onNavigateManageMembers,
  onNavigateManageDevices,
}: {
  onOpenHelp?: () => void;
  onDismiss: () => void;
  onNavigateManageMembers?: () => void;
  onNavigateManageDevices?: () => void;
}) {
  return (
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
            onClick={onDismiss}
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
              <Button type="button" variant="secondary" size="xs" onClick={onNavigateManageMembers}>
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
              <Button type="button" variant="secondary" size="xs" onClick={onNavigateManageMembers}>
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
              <Button type="button" variant="secondary" size="xs" onClick={onNavigateManageDevices}>
                绑定设备
              </Button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export function MemberOnboardingBanner({
  myGoogleEmail,
  onNavigateMyDevices,
  onOpenHelp,
  onDismiss,
}: {
  myGoogleEmail?: string | null;
  onNavigateMyDevices?: () => void;
  onOpenHelp?: () => void;
  onDismiss: () => void;
}) {
  return (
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
          onClick={onDismiss}
        >
          <X className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
