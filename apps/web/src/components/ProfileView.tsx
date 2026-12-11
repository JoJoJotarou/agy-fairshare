import { Check, Cloud, Globe, Lock, Monitor, Moon, RotateCcw, Sun } from 'lucide-react';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { formatSharePct } from '@/components/overview/overviewHelpers';
import { PlanTierBadge, UserAvatar } from '@/components/shared/AppPrimitives';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useNowTick } from '@/hooks/useHubData';
import type { ThemeMode } from '@/hooks/useTheme';
import { useUserPreferences } from '@/hooks/useUserPreferences';
import { type Locale, useI18n } from '@/i18n';
import {
  COMMON_TIMEZONES,
  formatDateInTimeZone,
  formatMonthDayTimeInTimeZone,
  formatTimeZoneOffsetLabel,
  getAllSupportedTimeZones,
  getBrowserTimeZone,
} from '@/lib/timezone';
import type { GroupSummary, MemberRecord, MeProfile } from '@/types';

const AUTO_TZ_VALUE = '__auto__';

export interface ProfileViewProps {
  me: MeProfile | null;
  profile: MeProfile | null;
  profileLoading?: boolean;
  isOperator: boolean;
  canManageGroup: boolean;
  currentGroup: GroupSummary | null;
  adminMember?: MemberRecord | null;
  myDevicesEmail?: string | null;
  onProfileUpdated: () => Promise<void>;
  notify: (msg: string) => void;
}

export function ProfileView({
  me,
  profile,
  profileLoading = false,
  isOperator,
  canManageGroup,
  currentGroup,
  adminMember,
  myDevicesEmail,
  onProfileUpdated,
  notify,
}: ProfileViewProps) {
  const { t } = useI18n();
  const {
    displayTimezone,
    effectiveTimezone,
    themeMode,
    locale,
    savingPrefs,
    setDisplayTimezone,
    updatePreferences,
  } = useUserPreferences();
  const nowMs = useNowTick(15_000);

  const effectiveProfile = profile ?? me;
  const activeGroupId = currentGroup?.group_id ?? effectiveProfile?.group_id ?? null;

  const canEditName = isOperator ? true : Boolean(effectiveProfile?.user_id);

  const serverDisplayName =
    (isOperator
      ? effectiveProfile?.operator_named
        ? effectiveProfile.display_name
        : (adminMember?.display_name ?? effectiveProfile?.display_name)
      : effectiveProfile?.display_name) ?? '';
  const normalizedServerName =
    isOperator && !effectiveProfile?.operator_named && !adminMember
      ? t('header.account.admin')
      : serverDisplayName;

  const [nameDraft, setNameDraft] = useState(normalizedServerName);
  const lastServerNameRef = useRef(normalizedServerName);
  const [nameBusy, setNameBusy] = useState(false);
  const [nameErr, setNameErr] = useState<string | null>(null);

  useEffect(() => {
    if (lastServerNameRef.current !== normalizedServerName) {
      lastServerNameRef.current = normalizedServerName;
      setNameDraft(normalizedServerName);
      setNameErr(null);
    }
  }, [normalizedServerName]);

  const nameInputId = useId();
  const emailFieldId = useId();
  const tzLabelId = useId();

  const tzOffsetTickMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const browserTz = useMemo(() => getBrowserTimeZone(), []);
  const browserOffset = useMemo(
    () => formatTimeZoneOffsetLabel(browserTz, tzOffsetTickMs),
    [browserTz, tzOffsetTickMs],
  );
  const effectiveOffset = useMemo(
    () => formatTimeZoneOffsetLabel(effectiveTimezone, nowMs),
    [effectiveTimezone, nowMs],
  );
  const previewTimeText = useMemo(
    () => formatMonthDayTimeInTimeZone(new Date(nowMs).toISOString(), effectiveTimezone),
    [nowMs, effectiveTimezone],
  );

  const { commonZones, otherZones } = useMemo(() => {
    const commonSet = new Set(COMMON_TIMEZONES);
    const all = getAllSupportedTimeZones();
    const rest = all.filter((tz) => !commonSet.has(tz)).sort((a, b) => a.localeCompare(b));
    return {
      commonZones: COMMON_TIMEZONES,
      otherZones: rest,
    };
  }, []);

  const tzOptionLabels = useMemo(() => {
    const map = new Map<string, string>();
    map.set(
      AUTO_TZ_VALUE,
      t('profile.prefs.timezoneAuto', { tz: browserTz, offset: browserOffset }),
    );
    for (const tz of commonZones) {
      map.set(tz, `${tz} (${formatTimeZoneOffsetLabel(tz, tzOffsetTickMs)})`);
    }
    for (const tz of otherZones) {
      map.set(tz, `${tz} (${formatTimeZoneOffsetLabel(tz, tzOffsetTickMs)})`);
    }
    return map;
  }, [t, browserTz, browserOffset, commonZones, otherZones, tzOffsetTickMs]);

  const resolvedEmail =
    (isOperator ? adminMember?.google_email : null) ??
    effectiveProfile?.google_email ??
    myDevicesEmail ??
    null;

  const resolvedStatus = adminMember?.status ?? effectiveProfile?.status ?? null;
  const resolvedSharePct =
    effectiveProfile?.share_pct ??
    (adminMember?.effective_share_pct !== undefined ? adminMember.effective_share_pct : null);
  const resolvedJoinedAt = effectiveProfile?.joined_at ?? adminMember?.joined_at ?? null;

  const hasBoundMemberSummary = Boolean(
    currentGroup && (!isOperator || adminMember || effectiveProfile?.user_id),
  );

  const trimmedDraft = nameDraft.trim();
  const isNameDirty =
    canEditName && trimmedDraft.length > 0 && trimmedDraft !== normalizedServerName.trim();

  async function handleSaveName(e: FormEvent) {
    e.preventDefault();
    if (!canEditName) return;
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameErr(t('profile.basic.nameRequired'));
      return;
    }
    if (trimmed === normalizedServerName.trim()) {
      return;
    }
    setNameBusy(true);
    setNameErr(null);
    try {
      await hubApi.updateMyProfile({
        display_name: trimmed,
        ...(activeGroupId ? { group_id: activeGroupId } : {}),
      });
      lastServerNameRef.current = trimmed;
      setNameDraft(trimmed);
      notify(t('profile.basic.nameSavedToast'));
      await onProfileUpdated();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : t('profile.basic.nameSaveFailed');
      setNameErr(msg);
      notify(msg);
    } finally {
      setNameBusy(false);
    }
  }

  const roleBadgeText = isOperator
    ? t('header.role.platformOperator')
    : canManageGroup
      ? t('sidebar.groupAdminRole')
      : t('header.role.familyMember');

  const statusBadge =
    resolvedStatus === 'active'
      ? { text: t('memberStatus.active'), variant: 'success' as const }
      : resolvedStatus === 'paused'
        ? { text: t('memberStatus.paused'), variant: 'warning' as const }
        : resolvedStatus === 'removed'
          ? { text: t('memberStatus.removed'), variant: 'destructive' as const }
          : null;

  if (profileLoading && !effectiveProfile) {
    return (
      <div
        className="mx-auto flex max-w-2xl flex-col gap-5"
        aria-busy="true"
        aria-label={t('profile.loadingAria')}
      >
        <div className="h-56 rounded-2xl bg-card" />
        <div className="h-64 rounded-2xl bg-card" />
      </div>
    );
  }

  const selectValue = displayTimezone ?? AUTO_TZ_VALUE;

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-5">
      {/* Card 1: Basic Info */}
      <section className="flex flex-col gap-5 rounded-2xl bg-card p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3.5">
            <UserAvatar
              size="lg"
              name={normalizedServerName}
              isAdmin={isOperator || canManageGroup}
              showAdminBadge={isOperator || canManageGroup}
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-base font-semibold tracking-tight text-foreground">
                  {normalizedServerName || t('profile.basic.title')}
                </h2>
                <Badge variant="secondary">{roleBadgeText}</Badge>
                {statusBadge && <Badge variant={statusBadge.variant}>{statusBadge.text}</Badge>}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{t('profile.basic.desc')}</p>
            </div>
          </div>
        </div>

        {/* Display Name */}
        <form onSubmit={handleSaveName} className="flex flex-col gap-2">
          <label htmlFor={nameInputId} className="w-fit text-xs font-medium text-foreground">
            {t('profile.basic.displayNameLabel')}
          </label>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input
              id={nameInputId}
              surface="card"
              value={nameDraft}
              maxLength={32}
              disabled={!canEditName || nameBusy}
              placeholder={t('profile.basic.displayNamePlaceholder')}
              onChange={(e) => {
                setNameDraft(e.target.value);
                if (nameErr) setNameErr(null);
              }}
              aria-invalid={Boolean(nameErr) || undefined}
              className="sm:flex-1"
            />
            {canEditName && (
              <Button
                type="submit"
                size="default"
                disabled={!isNameDirty || nameBusy}
                className="shrink-0"
              >
                {nameBusy ? t('profile.basic.savingName') : t('profile.basic.saveName')}
              </Button>
            )}
          </div>
          {nameErr && <p className="text-xs text-destructive">{nameErr}</p>}
          {canEditName ? (
            <p className="text-xs text-muted-foreground">{t('profile.basic.globalNameSyncHint')}</p>
          ) : (
            isOperator && (
              <p className="text-xs text-muted-foreground">
                {t('profile.basic.operatorReadonlyNote')}
              </p>
            )
          )}
        </form>

        {/* Google Email (Read-only & Locked) */}
        {(!isOperator || Boolean(activeGroupId) || Boolean(resolvedEmail)) && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={emailFieldId} className="w-fit text-xs font-medium text-foreground">
              {t('profile.basic.emailLabel')}
            </label>
            <div
              id={emailFieldId}
              aria-readonly="true"
              className="flex h-9 items-center justify-between gap-2 rounded-3xl bg-background/70 px-3 text-sm text-muted-foreground select-all dark:bg-secondary/60"
            >
              <span className={resolvedEmail ? 'mono truncate text-foreground/85' : 'truncate'}>
                {resolvedEmail || t('profile.basic.emailUnbound')}
              </span>
              <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </div>
            <p className="text-xs text-muted-foreground">{t('profile.basic.emailLockedHint')}</p>
          </div>
        )}

        {/* Group & Share Summary */}
        {hasBoundMemberSummary && currentGroup && (
          <div className="grid grid-cols-1 gap-3 rounded-xl bg-background/75 p-4 sm:grid-cols-3 dark:bg-secondary/50">
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{t('profile.basic.groupLabel')}</div>
              <div className="mt-1 flex items-center gap-1.5">
                <span className="truncate text-sm font-medium text-foreground">
                  {currentGroup.group_name}
                </span>
                <PlanTierBadge tier={currentGroup.plan_tier} size="xs" />
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{t('profile.basic.shareLabel')}</div>
              <div className="tnum mt-1 text-sm font-semibold text-foreground">
                {resolvedSharePct !== null && resolvedSharePct !== undefined
                  ? formatSharePct(resolvedSharePct)
                  : '—'}
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{t('profile.basic.joinedLabel')}</div>
              <div className="tnum mt-1 text-sm font-medium text-foreground">
                {resolvedJoinedAt
                  ? formatDateInTimeZone(resolvedJoinedAt, effectiveTimezone, locale)
                  : '—'}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Card 2: Cross-Device Display Preferences */}
      <section className="flex flex-col gap-5 rounded-2xl bg-card p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {t('profile.prefs.title')}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">{t('profile.prefs.desc')}</p>
          </div>
          <Badge variant={savingPrefs ? 'secondary' : 'success'}>
            {savingPrefs ? (
              <Cloud className="size-3 animate-pulse" aria-hidden="true" />
            ) : (
              <Check className="size-3" aria-hidden="true" />
            )}
            <span>
              {savingPrefs ? t('profile.prefs.syncingBadge') : t('profile.prefs.syncedBadge')}
            </span>
          </Badge>
        </div>

        {/* Display Timezone */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                id={tzLabelId}
                className="flex w-fit items-center gap-1.5 text-xs font-medium text-foreground"
              >
                <Globe className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span>{t('profile.prefs.timezoneLabel')}</span>
              </span>
              <Badge variant="muted" size="xs">
                {t('profile.prefs.timezoneLocalBadge')}
              </Badge>
            </div>
            {displayTimezone !== null && (
              <Button
                type="button"
                variant="ghost-muted"
                size="xs"
                onClick={() => setDisplayTimezone(null)}
              >
                <RotateCcw className="size-3" />
                <span>{t('profile.prefs.timezoneResetAuto')}</span>
              </Button>
            )}
          </div>

          <Select
            value={selectValue}
            onValueChange={(next) => {
              if (!next) return;
              const nextTz = next === AUTO_TZ_VALUE ? null : next;
              setDisplayTimezone(nextTz);
            }}
          >
            <SelectTrigger surface="card" aria-labelledby={tzLabelId} className="w-full">
              <SelectValue>
                {() => (
                  <span className="tnum truncate">
                    {tzOptionLabels.get(selectValue) ?? selectValue}
                  </span>
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="start" alignItemWithTrigger={false} className="max-h-72">
              <SelectGroup>
                <SelectLabel>{t('profile.prefs.timezoneGroupAuto')}</SelectLabel>
                <SelectItem value={AUTO_TZ_VALUE}>
                  <span className="tnum">
                    {t('profile.prefs.timezoneAuto', { tz: browserTz, offset: browserOffset })}
                  </span>
                </SelectItem>
              </SelectGroup>

              <SelectSeparator />

              <SelectGroup>
                <SelectLabel>{t('profile.prefs.timezoneGroupCommon')}</SelectLabel>
                {commonZones.map((tz) => (
                  <SelectItem key={tz} value={tz}>
                    <span className="tnum">{tzOptionLabels.get(tz) ?? tz}</span>
                  </SelectItem>
                ))}
              </SelectGroup>

              {otherZones.length > 0 && (
                <>
                  <SelectSeparator />
                  <SelectGroup>
                    <SelectLabel>{t('profile.prefs.timezoneGroupAll')}</SelectLabel>
                    {otherZones.map((tz) => (
                      <SelectItem key={tz} value={tz}>
                        <span className="tnum">{tzOptionLabels.get(tz) ?? tz}</span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </>
              )}
            </SelectContent>
          </Select>

          <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            <span className="tnum font-medium text-foreground/85">
              {t('profile.prefs.timezonePreview', {
                time: previewTimeText,
                offset: effectiveOffset,
              })}
            </span>
            <span>{t('profile.prefs.timezoneUtcNote')}</span>
          </div>
        </div>

        {/* Language */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-xs font-medium text-foreground">
            {t('profile.prefs.localeLabel')}
          </span>
          <Tabs
            value={locale}
            onValueChange={(next) => {
              if (next === 'zh-CN' || next === 'en') {
                void updatePreferences({ locale: next as Locale });
              }
            }}
          >
            <TabsList surface="card" aria-label={t('profile.prefs.localeLabel')}>
              <TabsTrigger value="zh-CN">{t('profile.prefs.localeZh')}</TabsTrigger>
              <TabsTrigger value="en">{t('profile.prefs.localeEn')}</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {/* Theme */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-xs font-medium text-foreground">
            {t('profile.prefs.themeLabel')}
          </span>
          <Tabs
            value={themeMode}
            onValueChange={(next) => {
              if (next === 'system' || next === 'light' || next === 'dark') {
                void updatePreferences({ theme: next as ThemeMode });
              }
            }}
          >
            <TabsList surface="card" aria-label={t('profile.prefs.themeLabel')}>
              <TabsTrigger value="system">
                <Monitor className="size-3.5" aria-hidden="true" />
                <span>{t('theme.system')}</span>
              </TabsTrigger>
              <TabsTrigger value="light">
                <Sun className="size-3.5" aria-hidden="true" />
                <span>{t('theme.light')}</span>
              </TabsTrigger>
              <TabsTrigger value="dark">
                <Moon className="size-3.5" aria-hidden="true" />
                <span>{t('theme.dark')}</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      </section>
    </div>
  );
}
