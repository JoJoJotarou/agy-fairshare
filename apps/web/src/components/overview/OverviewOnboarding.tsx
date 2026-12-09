import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/i18n';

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
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-5" aria-busy="true" aria-label={t('overview.loading')}>
      <h1 className="sr-only">{t('overview.title')}</h1>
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
  const { t } = useI18n();
  return (
    <section className="rounded-2xl bg-card p-5" aria-label={t('overview.onboarding.aria')}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {t('overview.onboarding.title')}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('overview.onboarding.description')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onOpenHelp && (
            <Button type="button" variant="ghost" size="xs" onClick={onOpenHelp}>
              {t('overview.onboarding.guide')}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('overview.onboarding.dismissAria')}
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
              <span className="text-sm font-medium text-foreground">
                {t('overview.onboarding.step1.title')}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('overview.onboarding.step1.description')}
            </p>
          </div>
          {onNavigateManageMembers && (
            <div>
              <Button type="button" variant="secondary" size="xs" onClick={onNavigateManageMembers}>
                {t('overview.onboarding.step1.cta')}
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
              <span className="text-sm font-medium text-foreground">
                {t('overview.onboarding.step2.title')}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('overview.onboarding.step2.description')}
            </p>
          </div>
          {onNavigateManageMembers && (
            <div>
              <Button type="button" variant="secondary" size="xs" onClick={onNavigateManageMembers}>
                {t('overview.onboarding.step2.cta')}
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
              <span className="text-sm font-medium text-foreground">
                {t('overview.onboarding.step3.title')}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('overview.onboarding.step3.description')}
            </p>
          </div>
          {onNavigateManageDevices && (
            <div>
              <Button type="button" variant="secondary" size="xs" onClick={onNavigateManageDevices}>
                {t('overview.onboarding.step3.cta')}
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
  const { t } = useI18n();
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-card px-4 py-3"
      role="region"
      aria-label={t('overview.memberBanner.aria')}
    >
      <div className="text-sm text-foreground">
        <strong>{t('overview.memberBanner.title')}</strong>
        <span className="text-muted-foreground">
          {t('overview.memberBanner.body')}
          {myGoogleEmail ? t('overview.memberBanner.withEmail', { email: myGoogleEmail }) : ''}
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        {onNavigateMyDevices && (
          <Button type="button" variant="default" size="xs" onClick={onNavigateMyDevices}>
            {t('overview.memberBanner.cta')}
          </Button>
        )}
        {onOpenHelp && (
          <Button type="button" variant="secondary" size="xs" onClick={onOpenHelp}>
            {t('overview.onboarding.guide')}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('overview.memberBanner.dismissAria')}
          onClick={onDismiss}
        >
          <X className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
