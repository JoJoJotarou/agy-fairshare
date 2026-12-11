import { Plus, X } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import type { GroupSettingsCardProps } from '@/components/settings/types';
import { InfoTip, NumberInput } from '@/components/shared/AppPrimitives';
import { ChannelBrandIcon, type NotifierChannelKind } from '@/components/shared/BrandIcons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { GroupConfig } from '@/types';
import {
  DEFAULT_POOL_LOW_THRESHOLDS,
  POOL_LOW_THRESHOLD_MAX,
  POOL_LOW_THRESHOLD_MAX_COUNT,
  POOL_LOW_THRESHOLD_MIN,
  resolvePoolLowThresholds,
} from '@/utils';

const POOL_LOW_PRESET_OPTIONS = [50, 30, 20, 10, 5] as const;

interface NotifierFieldConfig {
  key: string;
  label: string;
  type: 'url' | 'password' | 'text';
  value: string;
  onChange: (val: string) => void;
  placeholder: string;
  hasSaved?: boolean;
  clearChecked?: boolean;
  onClearChange?: (checked: boolean) => void;
  clearLabel?: string;
}

interface NotifierChannelCardProps {
  channel: NotifierChannelKind;
  title: string;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  fields: NotifierFieldConfig[];
}

function NotifierChannelCard({
  channel,
  title,
  enabled,
  onEnabledChange,
  fields,
}: NotifierChannelCardProps) {
  const { t } = useI18n();
  const baseId = useId();
  return (
    <div className="rounded-xl bg-background p-4 dark:bg-background/55">
      <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-foreground select-none">
        <Switch checked={enabled} onCheckedChange={onEnabledChange} />
        <ChannelBrandIcon channel={channel} className="size-4" />
        <span className="leading-snug font-medium">{title}</span>
      </label>
      {enabled && (
        <div className="mt-3 flex flex-col gap-3 pt-1">
          {fields.map((f) => {
            const inputId = `${baseId}-${f.key}`;
            return (
              <div key={f.key} className="flex flex-col gap-1.5">
                <label
                  htmlFor={inputId}
                  className="w-fit text-xs font-medium text-muted-foreground"
                >
                  {f.label}
                  {f.hasSaved && !f.clearChecked && (
                    <span className="ml-1 text-success">{t('settings.alerts.configured')}</span>
                  )}
                </label>
                <Input
                  id={inputId}
                  type={f.type}
                  value={f.value}
                  onChange={(e) => {
                    f.onChange(e.target.value);
                    f.onClearChange?.(false);
                  }}
                  placeholder={f.placeholder}
                />
                {f.hasSaved && f.onClearChange && f.clearLabel && (
                  <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-foreground select-none">
                    <Checkbox
                      checked={Boolean(f.clearChecked)}
                      onCheckedChange={(checked) => f.onClearChange?.(Boolean(checked))}
                    />
                    <span className="leading-snug">{f.clearLabel}</span>
                  </label>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface NotifierDraft {
  wecomOn: boolean;
  wecomUrl: string;
  clearWecomUrl: boolean;
  feishuOn: boolean;
  feishuUrl: string;
  clearFeishuUrl: boolean;
  feishuSecret: string;
  clearFeishuSecret: boolean;
  tgOn: boolean;
  tgBotToken: string;
  clearTgToken: boolean;
  tgChatId: string;
  genericOn: boolean;
  genericUrl: string;
  clearGenericUrl: boolean;
}

function buildNotifierDraft(notifiers: GroupConfig['notifiers']): NotifierDraft {
  return {
    wecomOn: Boolean(notifiers.wecom_webhook?.enabled),
    wecomUrl: notifiers.wecom_webhook?.webhook_url || '',
    clearWecomUrl: false,
    feishuOn: Boolean(notifiers.feishu_webhook?.enabled),
    feishuUrl: notifiers.feishu_webhook?.webhook_url || '',
    clearFeishuUrl: false,
    feishuSecret: notifiers.feishu_webhook?.signing_secret || '',
    clearFeishuSecret: false,
    tgOn: Boolean(notifiers.telegram_bot?.enabled),
    tgBotToken: notifiers.telegram_bot?.bot_token || '',
    clearTgToken: false,
    tgChatId: notifiers.telegram_bot?.chat_id || '',
    genericOn: Boolean(notifiers.generic_webhook?.enabled),
    genericUrl: notifiers.generic_webhook?.url || '',
    clearGenericUrl: false,
  };
}

export function AlertsNotifiersCard({
  section,
  groupId,
  groupConfig,
  onRefresh,
  notify,
}: GroupSettingsCardProps) {
  const { t } = useI18n();
  const savedPoolLowThresholds = resolvePoolLowThresholds(groupConfig.fairness);
  const savedPoolLowKey = savedPoolLowThresholds.join(',');
  const [warnPct, setWarnPct] = useState(String(groupConfig.fairness.warn_pct));
  const [nearPct, setNearPct] = useState(String(groupConfig.fairness.near_limit_pct));
  const [poolLowEnabled, setPoolLowEnabled] = useState(savedPoolLowThresholds.length > 0);
  const [poolLowThresholds, setPoolLowThresholds] = useState<number[]>(savedPoolLowThresholds);
  const [poolLowDraft, setPoolLowDraft] = useState('');
  const [warnErr, setWarnErr] = useState<string | null>(null);
  const [nearErr, setNearErr] = useState<string | null>(null);
  const [poolLowErr, setPoolLowErr] = useState<string | null>(null);
  const [notifierDraft, setNotifierDraft] = useState<NotifierDraft>(() =>
    buildNotifierDraft(groupConfig.notifiers),
  );
  const [alertBusy, setAlertBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);

  const warnPctId = useId();
  const warnErrId = useId();
  const nearPctId = useId();
  const nearErrId = useId();
  const poolLowInputId = useId();
  const poolLowErrId = useId();

  const notifiersKey = JSON.stringify(groupConfig.notifiers);

  function discardAlerts() {
    setWarnPct(String(groupConfig.fairness.warn_pct));
    setNearPct(String(groupConfig.fairness.near_limit_pct));
    const nextThresholds = savedPoolLowKey ? savedPoolLowKey.split(',').map(Number) : [];
    setPoolLowEnabled(nextThresholds.length > 0);
    setPoolLowThresholds(nextThresholds);
    setPoolLowDraft('');
    setWarnErr(null);
    setNearErr(null);
    setPoolLowErr(null);
    setNotifierDraft(buildNotifierDraft(groupConfig.notifiers));
  }

  useEffect(() => {
    setWarnPct(String(groupConfig.fairness.warn_pct));
    setNearPct(String(groupConfig.fairness.near_limit_pct));
    const nextThresholds = savedPoolLowKey ? savedPoolLowKey.split(',').map(Number) : [];
    setPoolLowEnabled(nextThresholds.length > 0);
    setPoolLowThresholds(nextThresholds);
    setPoolLowDraft('');
    setWarnErr(null);
    setNearErr(null);
    setPoolLowErr(null);
    setNotifierDraft(buildNotifierDraft(groupConfig.notifiers));
  }, [
    groupConfig.fairness.warn_pct,
    groupConfig.fairness.near_limit_pct,
    savedPoolLowKey,
    notifiersKey,
  ]);

  const savedPoolLowEnabled = savedPoolLowThresholds.length > 0;
  const currentPoolLowKey = [...poolLowThresholds].sort((a, b) => b - a).join(',');

  const hasUnsavedAlerts =
    warnPct !== String(groupConfig.fairness.warn_pct) ||
    nearPct !== String(groupConfig.fairness.near_limit_pct) ||
    poolLowEnabled !== savedPoolLowEnabled ||
    (poolLowEnabled && currentPoolLowKey !== savedPoolLowKey) ||
    notifierDraft.wecomOn !== Boolean(groupConfig.notifiers.wecom_webhook?.enabled) ||
    notifierDraft.wecomUrl.trim().length > 0 ||
    notifierDraft.clearWecomUrl ||
    notifierDraft.feishuOn !== Boolean(groupConfig.notifiers.feishu_webhook?.enabled) ||
    notifierDraft.feishuUrl.trim().length > 0 ||
    notifierDraft.clearFeishuUrl ||
    notifierDraft.feishuSecret.trim().length > 0 ||
    notifierDraft.clearFeishuSecret ||
    notifierDraft.tgOn !== Boolean(groupConfig.notifiers.telegram_bot?.enabled) ||
    notifierDraft.tgBotToken.trim().length > 0 ||
    notifierDraft.clearTgToken ||
    notifierDraft.tgChatId.trim() !== (groupConfig.notifiers.telegram_bot?.chat_id || '') ||
    notifierDraft.genericOn !== Boolean(groupConfig.notifiers.generic_webhook?.enabled) ||
    notifierDraft.genericUrl.trim().length > 0 ||
    notifierDraft.clearGenericUrl;

  const patchDraft = (partial: Partial<NotifierDraft>) =>
    setNotifierDraft((prev) => ({ ...prev, ...partial }));

  function addPoolLowThreshold(presetPct?: number) {
    const num = presetPct !== undefined ? presetPct : Number(poolLowDraft.trim());
    if (
      (presetPct === undefined && poolLowDraft.trim() === '') ||
      !Number.isInteger(num) ||
      num < POOL_LOW_THRESHOLD_MIN ||
      num > POOL_LOW_THRESHOLD_MAX
    ) {
      setPoolLowErr(
        t('settings.alerts.poolLowMinInvalid', {
          min: POOL_LOW_THRESHOLD_MIN,
          max: POOL_LOW_THRESHOLD_MAX,
        }),
      );
      return;
    }
    if (poolLowThresholds.includes(num)) {
      setPoolLowErr(t('settings.alerts.poolLowDup', { pct: num }));
      return;
    }
    if (poolLowThresholds.length >= POOL_LOW_THRESHOLD_MAX_COUNT) {
      setPoolLowErr(t('settings.alerts.poolLowMax', { count: POOL_LOW_THRESHOLD_MAX_COUNT }));
      return;
    }
    setPoolLowThresholds((prev) => [...prev, num].sort((a, b) => b - a));
    if (presetPct === undefined) {
      setPoolLowDraft('');
    }
    setPoolLowErr(null);
  }

  function removePoolLowThreshold(pct: number) {
    setPoolLowThresholds((prev) => prev.filter((item) => item !== pct));
    if (poolLowErr) setPoolLowErr(null);
  }

  function handlePoolLowDraftKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      addPoolLowThreshold();
    }
  }

  async function saveAlerts(e: FormEvent) {
    e.preventDefault();
    const w = Number(warnPct);
    const n = Number(nearPct);
    let nextWarnErr: string | null = null;
    let nextNearErr: string | null = null;
    let nextPoolLowErr: string | null = null;

    if (!Number.isFinite(w) || w < 70 || w > 89) {
      nextWarnErr = t('settings.alerts.warnInvalid');
    }
    if (!Number.isFinite(n) || n < 90 || n > 99) {
      nextNearErr = t('settings.alerts.nearInvalid');
    } else if (Number.isFinite(w) && w >= n) {
      nextNearErr = t('settings.alerts.nearMustExceed');
    }
    if (poolLowEnabled && poolLowThresholds.length === 0) {
      nextPoolLowErr = t('settings.alerts.poolLowRequired');
    }

    setWarnErr(nextWarnErr);
    setNearErr(nextNearErr);
    setPoolLowErr(nextPoolLowErr);
    if (nextWarnErr || nextNearErr || nextPoolLowErr) return;

    const sortedThresholds = [...poolLowThresholds].sort((a, b) => b - a);

    setAlertBusy(true);
    try {
      await hubApi.updateGroup(groupId, {
        fairness: {
          warn_pct: w,
          near_limit_pct: n,
          pool_low_thresholds_pct: poolLowEnabled ? sortedThresholds : [],
          pool_low_pct: poolLowEnabled ? (sortedThresholds[0] ?? 0) : 0,
        },
        notifiers: {
          wecom_webhook: {
            enabled: notifierDraft.wecomOn,
            webhook_url: notifierDraft.wecomUrl.trim(),
            clear_webhook_url: notifierDraft.clearWecomUrl || undefined,
            webhook_url_env: groupConfig.notifiers.wecom_webhook?.webhook_url_env || '',
          },
          feishu_webhook: {
            enabled: notifierDraft.feishuOn,
            webhook_url: notifierDraft.feishuUrl.trim(),
            clear_webhook_url: notifierDraft.clearFeishuUrl || undefined,
            signing_secret: notifierDraft.feishuSecret.trim(),
            clear_signing_secret: notifierDraft.clearFeishuSecret || undefined,
            webhook_url_env: groupConfig.notifiers.feishu_webhook?.webhook_url_env || '',
            signing_secret_env: groupConfig.notifiers.feishu_webhook?.signing_secret_env ?? null,
          },
          telegram_bot: {
            enabled: notifierDraft.tgOn,
            bot_token: notifierDraft.tgBotToken.trim(),
            clear_bot_token: notifierDraft.clearTgToken || undefined,
            bot_token_env: groupConfig.notifiers.telegram_bot?.bot_token_env || '',
            chat_id: notifierDraft.tgChatId.trim(),
          },
          generic_webhook: {
            enabled: notifierDraft.genericOn,
            url: notifierDraft.genericUrl.trim(),
            clear_url: notifierDraft.clearGenericUrl || undefined,
            url_env: groupConfig.notifiers.generic_webhook?.url_env || '',
          },
        },
      });
      notify(t('settings.alerts.savedToast'));
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.alerts.saveFailed'));
    } finally {
      setAlertBusy(false);
    }
  }

  async function handleTestNotify() {
    if (hasUnsavedAlerts) {
      notify(t('settings.alerts.testDirty'));
      return;
    }
    setTestBusy(true);
    try {
      const res = await hubApi.testNotify(groupId);
      if (res.results.length === 0) {
        notify(t('settings.alerts.testNone'));
      } else {
        const okCount = res.results.filter((r) => r.ok).length;
        const failed = res.results.filter((r) => !r.ok);
        if (failed.length === 0) {
          notify(t('settings.alerts.testOk', { ok: okCount, total: res.results.length }));
        } else {
          const detail = failed
            .map((f) => `${f.channel}: ${f.error || t('settings.alerts.testFailFallback')}`)
            .join(t('settings.alerts.testJoin'));
          notify(
            t('settings.alerts.testPartial', {
              ok: okCount,
              total: res.results.length,
              detail,
            }),
          );
        }
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.alerts.testFailed'));
    } finally {
      setTestBusy(false);
    }
  }

  if (section !== 'rules') return null;

  return (
    <form className="flex flex-col gap-4 rounded-2xl bg-card p-5" onSubmit={saveAlerts}>
      <div>
        <h3 className="inline-flex items-center gap-1.5 text-base font-semibold text-foreground">
          <span>{t('settings.alerts.title')}</span>
          <InfoTip content={t('settings.alerts.tip')} label={t('settings.alerts.tipLabel')} />
        </h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('settings.alerts.desc')}</p>
      </div>

      <div className="flex flex-col gap-3.5">
        <span className="text-xs font-medium text-foreground">
          {t('settings.alerts.thresholds')}
        </span>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <div className="flex min-h-5 items-center">
              <label
                htmlFor={warnPctId}
                className="w-fit text-xs font-medium text-muted-foreground"
              >
                {t('settings.alerts.warnLabel')}
              </label>
            </div>
            <NumberInput
              id={warnPctId}
              value={warnPct}
              onChange={(val) => {
                setWarnPct(val);
                if (warnErr) setWarnErr(null);
              }}
              min={70}
              max={89}
              step={1}
              suffix="%"
              ariaLabel={t('settings.alerts.warnAria')}
              ariaInvalid={Boolean(warnErr)}
              ariaDescribedBy={warnErr ? warnErrId : undefined}
            />
            {warnErr && (
              <p id={warnErrId} className="text-xs text-destructive">
                {warnErr}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex min-h-5 items-center">
              <label
                htmlFor={nearPctId}
                className="w-fit text-xs font-medium text-muted-foreground"
              >
                {t('settings.alerts.nearLabel')}
              </label>
            </div>
            <NumberInput
              id={nearPctId}
              value={nearPct}
              onChange={(val) => {
                setNearPct(val);
                if (nearErr) setNearErr(null);
              }}
              min={90}
              max={99}
              step={1}
              suffix="%"
              ariaLabel={t('settings.alerts.nearAria')}
              ariaInvalid={Boolean(nearErr)}
              ariaDescribedBy={nearErr ? nearErrId : undefined}
            />
            {nearErr && (
              <p id={nearErrId} className="text-xs text-destructive">
                {nearErr}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-3 rounded-xl bg-background/75 p-4 dark:bg-background/45">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <label
                htmlFor={poolLowInputId}
                className="w-fit text-xs font-medium text-muted-foreground"
              >
                {t('settings.alerts.poolLowLabel')}
              </label>
              <InfoTip
                content={t('settings.alerts.poolLowTip')}
                label={t('settings.alerts.poolLowTipLabel')}
              />
            </div>
            <Switch
              size="sm"
              checked={poolLowEnabled}
              onCheckedChange={(checked) => {
                setPoolLowEnabled(checked);
                setPoolLowErr(null);
                if (checked && poolLowThresholds.length === 0) {
                  setPoolLowThresholds([...DEFAULT_POOL_LOW_THRESHOLDS]);
                }
              }}
              aria-label={t('settings.alerts.poolLowSwitchAria')}
            />
          </div>

          {poolLowEnabled ? (
            <div className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {poolLowThresholds.map((pct) => (
                    <span
                      key={pct}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full py-1 pr-1.5 pl-2.5 text-xs font-medium tabular-nums',
                        pct <= 10
                          ? 'bg-destructive/10 text-destructive dark:bg-destructive/20'
                          : 'bg-background text-foreground',
                      )}
                    >
                      <span>{pct}%</span>
                      <Button
                        type="button"
                        variant={pct <= 10 ? 'ghost-destructive' : 'ghost'}
                        size="icon-xs"
                        aria-label={t('settings.alerts.poolLowRemoveAria', { pct })}
                        onClick={() => removePoolLowThreshold(pct)}
                      >
                        <X className="size-3" />
                      </Button>
                    </span>
                  ))}
                  {poolLowThresholds.length === 0 && (
                    <span className="text-xs text-muted-foreground">
                      {t('settings.alerts.poolLowEmpty')}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <NumberInput
                    id={poolLowInputId}
                    value={poolLowDraft}
                    onChange={(val) => {
                      setPoolLowDraft(val);
                      if (poolLowErr) setPoolLowErr(null);
                    }}
                    onKeyDown={handlePoolLowDraftKeyDown}
                    min={POOL_LOW_THRESHOLD_MIN}
                    max={POOL_LOW_THRESHOLD_MAX}
                    step={1}
                    suffix="%"
                    placeholder={t('settings.alerts.poolLowPlaceholder')}
                    compact
                    className="w-28"
                    ariaLabel={t('settings.alerts.poolLowInputAria')}
                    ariaInvalid={Boolean(poolLowErr)}
                    ariaDescribedBy={poolLowErr ? poolLowErrId : undefined}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={poolLowThresholds.length >= POOL_LOW_THRESHOLD_MAX_COUNT}
                    onClick={() => addPoolLowThreshold()}
                  >
                    <Plus className="size-3.5" />
                    {t('settings.alerts.poolLowAdd')}
                  </Button>
                </div>
              </div>

              {poolLowErr && (
                <p id={poolLowErrId} className="text-xs text-destructive">
                  {poolLowErr}
                </p>
              )}

              {POOL_LOW_PRESET_OPTIONS.some((p) => !poolLowThresholds.includes(p)) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">
                    {t('settings.alerts.poolLowQuickAdd')}
                  </span>
                  {POOL_LOW_PRESET_OPTIONS.filter((p) => !poolLowThresholds.includes(p)).map(
                    (preset) => (
                      <Button
                        key={preset}
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={poolLowThresholds.length >= POOL_LOW_THRESHOLD_MAX_COUNT}
                        onClick={() => addPoolLowThreshold(preset)}
                      >
                        +{preset}%
                      </Button>
                    ),
                  )}
                </div>
              )}

              <p className="text-xs text-muted-foreground">
                {t('settings.alerts.poolLowRangeHint', {
                  count: POOL_LOW_THRESHOLD_MAX_COUNT,
                  min: POOL_LOW_THRESHOLD_MIN,
                  max: POOL_LOW_THRESHOLD_MAX,
                })}
              </p>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('settings.alerts.poolLowOff')}</p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2.5 pt-2">
        <span className="text-xs font-medium text-foreground">{t('settings.alerts.channels')}</span>
        <NotifierChannelCard
          channel="wecom"
          title={t('settings.alerts.wecom.title')}
          enabled={notifierDraft.wecomOn}
          onEnabledChange={(wecomOn) => patchDraft({ wecomOn })}
          fields={[
            {
              key: 'wecom-url',
              label: t('settings.alerts.wecom.urlLabel'),
              type: 'url',
              value: notifierDraft.wecomUrl,
              onChange: (wecomUrl) => patchDraft({ wecomUrl }),
              hasSaved: Boolean(groupConfig.notifiers.wecom_webhook?.has_webhook_url),
              clearChecked: notifierDraft.clearWecomUrl,
              onClearChange: (clearWecomUrl) => patchDraft({ clearWecomUrl }),
              clearLabel: t('settings.alerts.clearUrl'),
              placeholder:
                groupConfig.notifiers.wecom_webhook?.has_webhook_url && !notifierDraft.clearWecomUrl
                  ? t('settings.alerts.urlPlaceholderSaved')
                  : t('settings.alerts.wecom.placeholder'),
            },
          ]}
        />

        <NotifierChannelCard
          channel="feishu"
          title={t('settings.alerts.feishu.title')}
          enabled={notifierDraft.feishuOn}
          onEnabledChange={(feishuOn) => patchDraft({ feishuOn })}
          fields={[
            {
              key: 'feishu-url',
              label: t('settings.alerts.feishu.urlLabel'),
              type: 'url',
              value: notifierDraft.feishuUrl,
              onChange: (feishuUrl) => patchDraft({ feishuUrl }),
              hasSaved: Boolean(groupConfig.notifiers.feishu_webhook?.has_webhook_url),
              clearChecked: notifierDraft.clearFeishuUrl,
              onClearChange: (clearFeishuUrl) => patchDraft({ clearFeishuUrl }),
              clearLabel: t('settings.alerts.clearUrl'),
              placeholder:
                groupConfig.notifiers.feishu_webhook?.has_webhook_url &&
                !notifierDraft.clearFeishuUrl
                  ? t('settings.alerts.urlPlaceholderSaved')
                  : t('settings.alerts.feishu.placeholder'),
            },
            {
              key: 'feishu-secret',
              label: t('settings.alerts.feishu.secretLabel'),
              type: 'password',
              value: notifierDraft.feishuSecret,
              onChange: (feishuSecret) => patchDraft({ feishuSecret }),
              hasSaved: Boolean(groupConfig.notifiers.feishu_webhook?.has_signing_secret),
              clearChecked: notifierDraft.clearFeishuSecret,
              onClearChange: (clearFeishuSecret) => patchDraft({ clearFeishuSecret }),
              clearLabel: t('settings.alerts.clearSecret'),
              placeholder:
                groupConfig.notifiers.feishu_webhook?.has_signing_secret &&
                !notifierDraft.clearFeishuSecret
                  ? t('settings.alerts.feishu.secretPlaceholderSaved')
                  : t('settings.alerts.feishu.secretPlaceholder'),
            },
          ]}
        />

        <NotifierChannelCard
          channel="telegram"
          title={t('settings.alerts.telegram.title')}
          enabled={notifierDraft.tgOn}
          onEnabledChange={(tgOn) => patchDraft({ tgOn })}
          fields={[
            {
              key: 'tg-token',
              label: t('settings.alerts.telegram.tokenLabel'),
              type: 'password',
              value: notifierDraft.tgBotToken,
              onChange: (tgBotToken) => patchDraft({ tgBotToken }),
              hasSaved: Boolean(groupConfig.notifiers.telegram_bot?.has_bot_token),
              clearChecked: notifierDraft.clearTgToken,
              onClearChange: (clearTgToken) => patchDraft({ clearTgToken }),
              clearLabel: t('settings.alerts.clearToken'),
              placeholder:
                groupConfig.notifiers.telegram_bot?.has_bot_token && !notifierDraft.clearTgToken
                  ? t('settings.alerts.telegram.tokenPlaceholderSaved')
                  : t('settings.alerts.telegram.tokenPlaceholder'),
            },
            {
              key: 'tg-chat-id',
              label: t('settings.alerts.telegram.chatLabel'),
              type: 'text',
              value: notifierDraft.tgChatId,
              onChange: (tgChatId) => patchDraft({ tgChatId }),
              placeholder: '-1001234567890',
            },
          ]}
        />

        <NotifierChannelCard
          channel="generic_webhook"
          title={t('settings.alerts.generic.title')}
          enabled={notifierDraft.genericOn}
          onEnabledChange={(genericOn) => patchDraft({ genericOn })}
          fields={[
            {
              key: 'generic-url',
              label: t('settings.alerts.generic.urlLabel'),
              type: 'url',
              value: notifierDraft.genericUrl,
              onChange: (genericUrl) => patchDraft({ genericUrl }),
              hasSaved: Boolean(groupConfig.notifiers.generic_webhook?.has_url),
              clearChecked: notifierDraft.clearGenericUrl,
              onClearChange: (clearGenericUrl) => patchDraft({ clearGenericUrl }),
              clearLabel: t('settings.alerts.clearUrl'),
              placeholder:
                groupConfig.notifiers.generic_webhook?.has_url && !notifierDraft.clearGenericUrl
                  ? t('settings.alerts.urlPlaceholderSaved')
                  : t('settings.alerts.generic.placeholder'),
            },
          ]}
        />
      </div>

      <div
        className={cn(
          'flex flex-wrap items-center gap-2 transition-all',
          hasUnsavedAlerts
            ? 'sticky bottom-4 z-20 justify-between rounded-xl bg-secondary/95 px-4 py-3 shadow-pop backdrop-blur'
            : 'justify-end pt-2',
        )}
      >
        {hasUnsavedAlerts && (
          <span className="text-xs font-medium text-muted-foreground">
            {t('settings.alerts.dirtyHint')}
          </span>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {hasUnsavedAlerts && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={discardAlerts}
              disabled={alertBusy}
            >
              {t('settings.alerts.discard')}
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleTestNotify}
            disabled={testBusy}
          >
            {testBusy ? t('settings.alerts.testBusy') : t('settings.alerts.sendTest')}
          </Button>
          <Button type="submit" size="sm" disabled={alertBusy || !hasUnsavedAlerts}>
            {alertBusy ? t('settings.alerts.saving') : t('settings.alerts.saveChanges')}
          </Button>
        </div>
      </div>
    </form>
  );
}
