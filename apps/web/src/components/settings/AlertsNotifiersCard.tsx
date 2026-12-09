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
  const baseId = useId();
  return (
    <div className="rounded-xl border border-border bg-background p-3.5">
      <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-foreground select-none">
        <Switch checked={enabled} onCheckedChange={onEnabledChange} />
        <ChannelBrandIcon channel={channel} className="size-4" />
        <span className="leading-snug font-medium">{title}</span>
      </label>
      {enabled && (
        <div className="mt-3 flex flex-col gap-3 border-t border-border/70 pt-3">
          {fields.map((f) => {
            const inputId = `${baseId}-${f.key}`;
            return (
              <div key={f.key} className="flex flex-col gap-1.5">
                <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
                  {f.label}
                  {f.hasSaved && !f.clearChecked && (
                    <span className="ml-1 text-success">（已配置）</span>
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
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground select-none">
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
      setPoolLowErr(`提醒水位须为 ${POOL_LOW_THRESHOLD_MIN} 至 ${POOL_LOW_THRESHOLD_MAX} 的整数`);
      return;
    }
    if (poolLowThresholds.includes(num)) {
      setPoolLowErr(`${num}% 提醒档位已存在`);
      return;
    }
    if (poolLowThresholds.length >= POOL_LOW_THRESHOLD_MAX_COUNT) {
      setPoolLowErr(`最多配置 ${POOL_LOW_THRESHOLD_MAX_COUNT} 个提醒档位`);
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
      nextWarnErr = '预警阈值须在 70 至 89 之间';
    }
    if (!Number.isFinite(n) || n < 90 || n > 99) {
      nextNearErr = '临界告警阈值须在 90 至 99 之间';
    } else if (Number.isFinite(w) && w >= n) {
      nextNearErr = '临界告警阈值须大于预警阈值';
    }
    if (poolLowEnabled && poolLowThresholds.length === 0) {
      nextPoolLowErr = '请至少保留 1 个提醒档位，或关闭全池低余量提醒';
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
      notify('已保存预警阈值与通知配置');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '保存失败，请检查网络后重试');
    } finally {
      setAlertBusy(false);
    }
  }

  async function handleTestNotify() {
    if (hasUnsavedAlerts) {
      notify('通知配置有未保存修改，请先点击「保存更改」再测试');
      return;
    }
    setTestBusy(true);
    try {
      const res = await hubApi.testNotify(groupId);
      if (res.results.length === 0) {
        notify('当前未启用任何通知渠道');
      } else {
        const okCount = res.results.filter((r) => r.ok).length;
        const failed = res.results.filter((r) => !r.ok);
        if (failed.length === 0) {
          notify(`测试通知成功（${okCount}/${res.results.length} 个渠道）`);
        } else {
          const detail = failed.map((f) => `${f.channel}: ${f.error || '失败'}`).join('；');
          notify(`测试通知：${okCount}/${res.results.length} 成功（${detail}）`);
        }
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '发送测试通知失败，请稍后重试');
    } finally {
      setTestBusy(false);
    }
  }

  if (section !== 'rules') return null;

  return (
    <form className="flex flex-col gap-4 rounded-2xl bg-card p-5" onSubmit={saveAlerts}>
      <div>
        <h3 className="inline-flex items-center gap-1.5 text-base font-semibold text-foreground">
          <span>预警阈值与群机器人通知</span>
          <InfoTip
            content="支持企业微信 / 飞书 / Telegram / 通用 Webhook；飞书可选填加签密钥，Telegram 需填 Bot Token 与群 Chat ID（负整数）。"
            label="群机器人通知说明"
          />
        </h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          个人份额或全池剩余触达阈值时，向已配置的 Webhook / Bot 渠道推送提醒。
        </p>
      </div>

      <div className="flex flex-col gap-3.5">
        <span className="text-xs font-medium text-foreground">告警阈值</span>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <div className="flex min-h-5 items-center">
              <label htmlFor={warnPctId} className="text-xs font-medium text-muted-foreground">
                个人预警阈值（70 - 89%）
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
              ariaLabel="个人预警阈值"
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
              <label htmlFor={nearPctId} className="text-xs font-medium text-muted-foreground">
                个人临界告警（90 - 99%）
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
              ariaLabel="个人临界告警"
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

        <div className="flex flex-col gap-3 border-t border-border/60 pt-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <label htmlFor={poolLowInputId} className="text-xs font-medium text-muted-foreground">
                全池低余量提醒（多档水位）
              </label>
              <InfoTip
                content="当 Gemini 或 3P 共享池的 5h / 7d 总剩余（优先按官方快照，否则按估算消耗）依次跌破以下任一水位时，每档每周期在群内广播 1 次；单次大幅下跌时仅按最低触达档位广播 1 次，窗口重置后自动恢复。"
                label="全池低余量提醒说明"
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
              aria-label="开启全池低余量提醒"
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
                          : 'border border-border bg-background text-foreground shadow-xs',
                      )}
                    >
                      <span>{pct}%</span>
                      <Button
                        type="button"
                        variant={pct <= 10 ? 'ghost-destructive' : 'ghost'}
                        size="icon-xs"
                        aria-label={`移除 ${pct}% 提醒档位`}
                        onClick={() => removePoolLowThreshold(pct)}
                      >
                        <X className="size-3" />
                      </Button>
                    </span>
                  ))}
                  {poolLowThresholds.length === 0 && (
                    <span className="text-xs text-muted-foreground">暂无提醒档位</span>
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
                    placeholder="1–80"
                    compact
                    className="w-28"
                    ariaLabel="新增全池低余量提醒水位"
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
                    添加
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
                  <span className="text-xs text-muted-foreground">快捷添加：</span>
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
                剩余依次跌破各档水位时每周期各广播 1 次（最多 {POOL_LOW_THRESHOLD_MAX_COUNT}{' '}
                档，范围 {POOL_LOW_THRESHOLD_MIN} - {POOL_LOW_THRESHOLD_MAX}%）
              </p>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">已关闭</p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2.5 border-t border-border pt-4">
        <span className="text-xs font-medium text-foreground">推送渠道</span>
        <NotifierChannelCard
          channel="wecom"
          title="启用企业微信 Webhook"
          enabled={notifierDraft.wecomOn}
          onEnabledChange={(wecomOn) => patchDraft({ wecomOn })}
          fields={[
            {
              key: 'wecom-url',
              label: '企业微信 Webhook URL',
              type: 'url',
              value: notifierDraft.wecomUrl,
              onChange: (wecomUrl) => patchDraft({ wecomUrl }),
              hasSaved: Boolean(groupConfig.notifiers.wecom_webhook?.has_webhook_url),
              clearChecked: notifierDraft.clearWecomUrl,
              onClearChange: (clearWecomUrl) => patchDraft({ clearWecomUrl }),
              clearLabel: '清除已保存的 Webhook URL',
              placeholder:
                groupConfig.notifiers.wecom_webhook?.has_webhook_url && !notifierDraft.clearWecomUrl
                  ? '已安全保存，留空保持不变；输入新 URL 可覆盖'
                  : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…',
            },
          ]}
        />

        <NotifierChannelCard
          channel="feishu"
          title="启用飞书 Webhook"
          enabled={notifierDraft.feishuOn}
          onEnabledChange={(feishuOn) => patchDraft({ feishuOn })}
          fields={[
            {
              key: 'feishu-url',
              label: '飞书 Webhook URL',
              type: 'url',
              value: notifierDraft.feishuUrl,
              onChange: (feishuUrl) => patchDraft({ feishuUrl }),
              hasSaved: Boolean(groupConfig.notifiers.feishu_webhook?.has_webhook_url),
              clearChecked: notifierDraft.clearFeishuUrl,
              onClearChange: (clearFeishuUrl) => patchDraft({ clearFeishuUrl }),
              clearLabel: '清除已保存的 Webhook URL',
              placeholder:
                groupConfig.notifiers.feishu_webhook?.has_webhook_url &&
                !notifierDraft.clearFeishuUrl
                  ? '已安全保存，留空保持不变；输入新 URL 可覆盖'
                  : 'https://open.feishu.cn/open-apis/bot/v2/hook/…',
            },
            {
              key: 'feishu-secret',
              label: '飞书签名密钥（可选）',
              type: 'password',
              value: notifierDraft.feishuSecret,
              onChange: (feishuSecret) => patchDraft({ feishuSecret }),
              hasSaved: Boolean(groupConfig.notifiers.feishu_webhook?.has_signing_secret),
              clearChecked: notifierDraft.clearFeishuSecret,
              onClearChange: (clearFeishuSecret) => patchDraft({ clearFeishuSecret }),
              clearLabel: '清除已保存的签名密钥',
              placeholder:
                groupConfig.notifiers.feishu_webhook?.has_signing_secret &&
                !notifierDraft.clearFeishuSecret
                  ? '已安全保存，留空保持不变'
                  : '留空则不签名',
            },
          ]}
        />

        <NotifierChannelCard
          channel="telegram"
          title="启用 Telegram Bot 通知"
          enabled={notifierDraft.tgOn}
          onEnabledChange={(tgOn) => patchDraft({ tgOn })}
          fields={[
            {
              key: 'tg-token',
              label: 'Telegram Bot Token',
              type: 'password',
              value: notifierDraft.tgBotToken,
              onChange: (tgBotToken) => patchDraft({ tgBotToken }),
              hasSaved: Boolean(groupConfig.notifiers.telegram_bot?.has_bot_token),
              clearChecked: notifierDraft.clearTgToken,
              onClearChange: (clearTgToken) => patchDraft({ clearTgToken }),
              clearLabel: '清除已保存的 Bot Token',
              placeholder:
                groupConfig.notifiers.telegram_bot?.has_bot_token && !notifierDraft.clearTgToken
                  ? '已安全保存，留空保持不变；输入新 Token 可覆盖'
                  : '123456789:ABCdefGHIjklMNO…',
            },
            {
              key: 'tg-chat-id',
              label: 'Telegram Chat ID',
              type: 'text',
              value: notifierDraft.tgChatId,
              onChange: (tgChatId) => patchDraft({ tgChatId }),
              placeholder: '-1001234567890',
            },
          ]}
        />

        <NotifierChannelCard
          channel="generic_webhook"
          title="启用通用 Webhook"
          enabled={notifierDraft.genericOn}
          onEnabledChange={(genericOn) => patchDraft({ genericOn })}
          fields={[
            {
              key: 'generic-url',
              label: '通用 Webhook URL（POST JSON）',
              type: 'url',
              value: notifierDraft.genericUrl,
              onChange: (genericUrl) => patchDraft({ genericUrl }),
              hasSaved: Boolean(groupConfig.notifiers.generic_webhook?.has_url),
              clearChecked: notifierDraft.clearGenericUrl,
              onClearChange: (clearGenericUrl) => patchDraft({ clearGenericUrl }),
              clearLabel: '清除已保存的 Webhook URL',
              placeholder:
                groupConfig.notifiers.generic_webhook?.has_url && !notifierDraft.clearGenericUrl
                  ? '已安全保存，留空保持不变；输入新 URL 可覆盖'
                  : 'https://example.com/webhook/fairshare',
            },
          ]}
        />
      </div>

      <div
        className={cn(
          'flex flex-wrap items-center gap-2 transition-all',
          hasUnsavedAlerts
            ? 'sticky bottom-4 z-20 justify-between rounded-xl border border-border bg-card/95 px-4 py-3 shadow-md backdrop-blur'
            : 'justify-end border-t border-border pt-3.5',
        )}
      >
        {hasUnsavedAlerts && (
          <span className="text-xs font-medium text-muted-foreground">通知配置有未保存更改</span>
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
              放弃更改
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleTestNotify}
            disabled={testBusy}
          >
            {testBusy ? '发送中…' : '发送测试通知'}
          </Button>
          <Button type="submit" size="sm" disabled={alertBusy || !hasUnsavedAlerts}>
            {alertBusy ? '保存中…' : '保存更改'}
          </Button>
        </div>
      </div>
    </form>
  );
}
