import { Plus, RefreshCw, RotateCcw, X } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import {
  ActionIconButton,
  ConfirmDialog,
  DialogBody,
  InfoTip,
  NumberInput,
  SimpleSelect,
} from '@/components/shared/AppPrimitives';
import {
  ChannelBrandIcon,
  type NotifierChannelKind,
  PoolBrandIcon,
} from '@/components/shared/BrandIcons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import type { GroupConfig, PlanTier, PoolId, QuotaWindowRecord, WindowType } from '@/types';
import {
  DEFAULT_POOL_LOW_THRESHOLDS,
  formatCapSource,
  normalizePlanTier,
  PLAN_TIER_OPTIONS,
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

interface GroupSettingsViewProps {
  section: 'rules' | 'general';
  groupId: string;
  groupConfig: GroupConfig;
  windows: QuotaWindowRecord[];
  isOperator?: boolean;
  onRefresh: () => Promise<void>;
  onGroupDeleted: () => Promise<void>;
  notify: (msg: string) => void;
}

export function GroupSettingsView({
  section,
  groupId,
  groupConfig,
  windows,
  isOperator = true,
  onRefresh,
  onGroupDeleted,
  notify,
}: GroupSettingsViewProps) {
  const isLegacyCustomTier = (groupConfig.plan_tier as string) === 'custom';

  // Card 1: Basic Info
  const [name, setName] = useState(groupConfig.group_name);
  const [planTier, setPlanTier] = useState<PlanTier>(() =>
    normalizePlanTier(groupConfig.plan_tier),
  );
  const [retentionDays, setRetentionDays] = useState(String(groupConfig.retention_days));
  const [nameErr, setNameErr] = useState<string | null>(null);
  const [retentionErr, setRetentionErr] = useState<string | null>(null);
  const [basicBusy, setBasicBusy] = useState(false);

  // Card 2: Window Caps & Confirmations
  const [capDrafts, setCapDrafts] = useState<Record<string, string>>({});
  const [capErrors, setCapErrors] = useState<Record<string, string>>({});
  const prevSavedCapsRef = useRef<Record<string, string>>({});
  const [winBusyKey, setWinBusyKey] = useState<string | null>(null);
  const [winConfirm, setWinConfirm] = useState<{
    action: 'reset' | 'recalibrate';
    pool: PoolId;
    win: WindowType;
  } | null>(null);

  // Card 3: 7d Surplus Sharing
  const [tail7dOn, setTail7dOn] = useState(Boolean(groupConfig.fairness.tail_7d_enabled));
  const [tail7dHours, setTail7dHours] = useState(String(groupConfig.fairness.tail_7d_hours ?? 24));
  const [tailHoursErr, setTailHoursErr] = useState<string | null>(null);
  const [surplusBusy, setSurplusBusy] = useState(false);

  // Card 4: Thresholds & Notifications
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

  // Card 5: Danger Zone
  const [showArchiveConfirm, setShowArchiveConfirm] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [dangerBusy, setDangerBusy] = useState(false);

  const nameId = useId();
  const nameErrId = useId();
  const planTierId = useId();
  const retentionId = useId();
  const retentionErrId = useId();
  const tailHoursId = useId();
  const tailHoursErrId = useId();
  const warnPctId = useId();
  const warnErrId = useId();
  const nearPctId = useId();
  const nearErrId = useId();
  const poolLowInputId = useId();
  const poolLowErrId = useId();
  const deleteConfirmId = useId();
  const capBaseId = useId();

  const notifiersKey = JSON.stringify(groupConfig.notifiers);

  useEffect(() => {
    setName(groupConfig.group_name);
    setPlanTier(normalizePlanTier(groupConfig.plan_tier));
    setRetentionDays(String(groupConfig.retention_days));
    setNameErr(null);
    setRetentionErr(null);
  }, [groupConfig.group_name, groupConfig.plan_tier, groupConfig.retention_days]);

  useEffect(() => {
    setTail7dOn(Boolean(groupConfig.fairness.tail_7d_enabled));
    setTail7dHours(String(groupConfig.fairness.tail_7d_hours ?? 24));
    setTailHoursErr(null);
  }, [groupConfig.fairness.tail_7d_enabled, groupConfig.fairness.tail_7d_hours]);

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

  const hasBasicChanges =
    name.trim() !== groupConfig.group_name ||
    planTier !== normalizePlanTier(groupConfig.plan_tier) ||
    retentionDays.trim() !== String(groupConfig.retention_days) ||
    isLegacyCustomTier;

  const hasSurplusChanges =
    tail7dOn !== Boolean(groupConfig.fairness.tail_7d_enabled) ||
    (tail7dOn && tail7dHours.trim() !== String(groupConfig.fairness.tail_7d_hours ?? 24));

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

  useEffect(() => {
    const nextSaved: Record<string, string> = {};
    for (const w of windows) {
      nextSaved[`${w.pool_id}:${w.window_type}`] = String(w.cap_usd);
    }
    const prevSaved = prevSavedCapsRef.current;

    setCapDrafts((prevDrafts) => {
      const nextDrafts: Record<string, string> = {};
      for (const [key, savedVal] of Object.entries(nextSaved)) {
        const prevDraft = prevDrafts[key];
        const prevSavedVal = prevSaved[key];
        const isSavedByThisUpdate =
          savedVal !== prevSavedVal &&
          prevDraft !== undefined &&
          prevDraft.trim() !== '' &&
          Number(prevDraft.trim()) === Number(savedVal);
        const isDirty =
          prevDraft !== undefined && prevDraft !== prevSavedVal && !isSavedByThisUpdate;
        nextDrafts[key] = isDirty ? prevDraft : savedVal;
      }
      return nextDrafts;
    });

    setCapErrors((prevErrors) => {
      const nextErrors: Record<string, string> = {};
      for (const [key, errMsg] of Object.entries(prevErrors)) {
        if (key in nextSaved && nextSaved[key] === prevSaved[key]) {
          nextErrors[key] = errMsg;
        }
      }
      return nextErrors;
    });

    prevSavedCapsRef.current = nextSaved;
  }, [windows]);

  const patchDraft = (partial: Partial<NotifierDraft>) =>
    setNotifierDraft((prev) => ({ ...prev, ...partial }));

  async function saveBasic(e: FormEvent) {
    e.preventDefault();
    let hasErr = false;
    if (!name.trim()) {
      setNameErr('家庭组名称不能为空');
      hasErr = true;
    } else {
      setNameErr(null);
    }
    const ret = Number(retentionDays);
    if (!Number.isInteger(ret) || ret < 7 || ret > 90) {
      setRetentionErr('日志保留天数须为 7 到 90 的整数');
      hasErr = true;
    } else {
      setRetentionErr(null);
    }
    if (hasErr) return;

    setBasicBusy(true);
    try {
      await hubApi.updateGroup(groupId, {
        name: name.trim(),
        plan_tier: planTier,
        group_timezone: groupConfig.group_timezone,
        retention_days: ret,
      });
      notify('已保存家庭组基本信息');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '保存失败，请检查网络后重试');
    } finally {
      setBasicBusy(false);
    }
  }

  async function saveCap(pool: PoolId, win: WindowType) {
    const key = `${pool}:${win}`;
    const val = Number(capDrafts[key]);
    if (!Number.isFinite(val) || val <= 0) {
      setCapErrors((prev) => ({ ...prev, [key]: '估算基准金额须大于 0' }));
      return;
    }
    setCapErrors((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setWinBusyKey(key);
    try {
      await hubApi.overrideWindowCap(groupId, pool, win, val);
      notify(`已更新 ${pool === 'gemini' ? 'Gemini' : '3P'} ${win} 估算基准为 $${val}`);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '更新估算基准失败，请稍后重试');
    } finally {
      setWinBusyKey(null);
    }
  }

  async function executeWindowConfirm() {
    if (!winConfirm) return;
    const { action, pool, win } = winConfirm;
    const key = `${pool}:${win}`;
    const label = `${pool === 'gemini' ? 'Gemini' : '3P'} ${win}`;
    setWinBusyKey(key);
    try {
      if (action === 'reset') {
        await hubApi.resetWindow(groupId, pool, win);
        notify(`已重置 ${label} 统计起点`);
      } else {
        await hubApi.recalibrateWindow(groupId, pool, win);
        notify(`已触发 ${label} 自动重新校准`);
      }
      setWinConfirm(null);
      await onRefresh();
    } catch (err) {
      notify(
        err instanceof ApiError
          ? err.message
          : action === 'reset'
            ? '重置失败，请稍后重试'
            : '触发校准失败，请稍后重试',
      );
    } finally {
      setWinBusyKey(null);
    }
  }

  async function saveSurplusSharing(e: FormEvent) {
    e.preventDefault();
    const t7h = Number(tail7dHours);
    if (tail7dOn && (!Number.isInteger(t7h) || t7h < 1 || t7h > 72)) {
      setTailHoursErr('开启时长须为 1 至 72 的整数小时');
      return;
    }
    setTailHoursErr(null);
    setSurplusBusy(true);
    try {
      await hubApi.updateGroup(groupId, {
        fairness: {
          tail_7d_enabled: tail7dOn,
          tail_7d_hours: Number.isInteger(t7h) && t7h >= 1 && t7h <= 72 ? t7h : 24,
        },
      });
      notify('已保存 7 日末期余量共享设置');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '保存失败，请检查网络后重试');
    } finally {
      setSurplusBusy(false);
    }
  }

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

  async function confirmArchive() {
    setDangerBusy(true);
    try {
      await hubApi.updateGroup(groupId, { status: 'archived' });
      notify(`已归档家庭组「${groupConfig.group_name}」`);
      setShowArchiveConfirm(false);
      await onGroupDeleted();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '归档失败，请稍后重试');
    } finally {
      setDangerBusy(false);
    }
  }

  async function handleConfirmDelete(e: FormEvent) {
    e.preventDefault();
    if (deleteConfirm.trim() !== groupConfig.group_name) return;
    setDangerBusy(true);
    try {
      await hubApi.deleteGroup(groupId);
      notify(`已永久删除家庭组「${groupConfig.group_name}」`);
      setShowDeleteModal(false);
      await onGroupDeleted();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '删除失败，请稍后重试');
    } finally {
      setDangerBusy(false);
    }
  }

  const winConfirmLabel = winConfirm
    ? `${winConfirm.pool === 'gemini' ? 'Gemini' : '3P'} ${winConfirm.win}`
    : '';

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          {section === 'rules' ? '配额与通知' : '常规设置'}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {section === 'rules'
            ? '配置各模型池窗口估算基准、7 日末期余量共享及告警通知渠道。'
            : '修改当前家庭组的基本信息、日志保留天数与生命周期操作。'}
        </p>
      </div>

      {/* Card 1: Basic Info */}
      {section === 'general' && (
        <form className="flex flex-col gap-4 rounded-2xl bg-card p-5" onSubmit={saveBasic}>
          <div>
            <h3 className="text-base font-semibold text-foreground">基本信息</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              家庭组名称、套餐档位与保留天数可随时修改。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={nameId} className="text-xs font-medium text-muted-foreground">
                家庭组名称
              </label>
              <Input
                id={nameId}
                type="text"
                value={name}
                aria-invalid={Boolean(nameErr) || undefined}
                aria-describedby={nameErr ? nameErrId : undefined}
                onChange={(e) => {
                  setName(e.target.value);
                  if (nameErr) setNameErr(null);
                }}
                maxLength={64}
              />
              {nameErr && (
                <p id={nameErrId} className="text-xs text-destructive">
                  {nameErr}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <label htmlFor={planTierId} className="text-xs font-medium text-muted-foreground">
                  订阅套餐
                </label>
                <InfoTip
                  content="预设金额仅为初始估算基准（非 Google 官方额度），积累 3 段官方快照后将自动校准，也可随时在设置中手动调整。"
                  label="订阅套餐估算基准说明"
                />
              </div>
              <SimpleSelect
                id={planTierId}
                value={planTier}
                options={[...PLAN_TIER_OPTIONS]}
                onValueChange={(val) => setPlanTier(val as PlanTier)}
                ariaLabel="订阅套餐"
              />
              {isLegacyCustomTier && (
                <p className="text-xs text-warning">
                  该组原为历史自定义档位，已自动映射为标准 Google 套餐，保存后即完成迁移。
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor={retentionId} className="text-xs font-medium text-muted-foreground">
                明细保留天数（7 - 90 天）
              </label>
              <NumberInput
                id={retentionId}
                value={retentionDays}
                onChange={(val) => {
                  setRetentionDays(val);
                  if (retentionErr) setRetentionErr(null);
                }}
                min={7}
                max={90}
                step={1}
                suffix="天"
                ariaLabel="明细保留天数"
                ariaInvalid={Boolean(retentionErr)}
                ariaDescribedBy={retentionErr ? retentionErrId : undefined}
              />
              {retentionErr && (
                <p id={retentionErrId} className="text-xs text-destructive">
                  {retentionErr}
                </p>
              )}
            </div>
          </div>

          <div className="flex justify-end border-t border-border pt-3.5">
            <Button type="submit" size="sm" disabled={basicBusy || !hasBasicChanges}>
              {basicBusy ? '保存中…' : '保存基本信息'}
            </Button>
          </div>
        </form>
      )}

      {/* Card 2: Quota Window Caps */}
      {section === 'rules' && (
        <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
          <div>
            <h3 className="inline-flex items-center gap-1.5 text-base font-semibold text-foreground">
              <span>窗口估算基准与起算点</span>
              <InfoTip
                content="满池基准均为估算值：预设估算为项目经验初值；校准估算在采集 3 段干净官方快照后反推中位数并覆盖预设；手动保存后将锁定为手动基准，不再被自动校准改写。仅在官方异常提前清零时才需点击「重置窗口计数」。"
                label="窗口估算基准与重置说明"
              />
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              调整各模型池的 5 小时 / 7 天估算满池基准（仅用于家庭分摊参考，非 Google
              官方美元额度），或重置窗口计数与自动校准状态。
            </p>
          </div>

          <div className="overflow-x-auto rounded-xl border border-border bg-background">
            <table className="w-full min-w-155 border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">模型池 / 周期</th>
                  <th className="px-4 py-2.5 font-medium">
                    <span className="inline-flex items-center gap-1">
                      <span>基准来源</span>
                      <InfoTip
                        content="预设估算、校准估算与手动基准均为分摊参考值，非 Google 官方公布的美元额度。"
                        label="基准来源说明"
                      />
                    </span>
                  </th>
                  <th className="px-4 py-2.5 font-medium">估算基准 (USD)</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {windows.map((w) => {
                  const key = `${w.pool_id}:${w.window_type}`;
                  const busy = winBusyKey === key;
                  const capErr = capErrors[key];
                  const capErrId = `${capBaseId}-err-${key}`;
                  const capRaw = (capDrafts[key] ?? String(w.cap_usd)).trim();
                  const capParsed = Number(capRaw);
                  const hasCapChanges =
                    capRaw !== String(w.cap_usd) &&
                    (!Number.isFinite(capParsed) || capParsed !== w.cap_usd);
                  return (
                    <tr key={key} className="transition-colors hover:bg-muted/40">
                      <td className="px-4 py-3 font-medium text-foreground">
                        <div className="flex items-center gap-2">
                          <PoolBrandIcon poolId={w.pool_id} className="size-4" />
                          <span>
                            {w.pool_id === 'gemini' ? 'Gemini' : 'Claude / GPT (3P)'} ·{' '}
                            {w.window_type}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant="muted">{formatCapSource(w.cap_source)}</Badge>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center gap-2">
                            <NumberInput
                              value={capDrafts[key] ?? String(w.cap_usd)}
                              onChange={(val) => {
                                setCapDrafts((prev) => ({
                                  ...prev,
                                  [key]: val,
                                }));
                                if (capErr) {
                                  setCapErrors((prev) => {
                                    const next = { ...prev };
                                    delete next[key];
                                    return next;
                                  });
                                }
                              }}
                              min={0.01}
                              step="any"
                              prefix="$"
                              compact
                              className="w-28"
                              ariaLabel={`${w.pool_id === 'gemini' ? 'Gemini' : '3P'} ${w.window_type} 估算基准`}
                              ariaInvalid={Boolean(capErr)}
                              ariaDescribedBy={capErr ? capErrId : undefined}
                            />
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={busy || !hasCapChanges}
                              onClick={() => void saveCap(w.pool_id, w.window_type)}
                            >
                              保存
                            </Button>
                          </div>
                          {capErr && (
                            <p id={capErrId} className="text-xs text-destructive">
                              {capErr}
                            </p>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          <ActionIconButton
                            label="重置窗口计数"
                            disabled={busy}
                            onClick={() =>
                              setWinConfirm({
                                action: 'reset',
                                pool: w.pool_id,
                                win: w.window_type,
                              })
                            }
                          >
                            <RotateCcw className="size-3.5" />
                          </ActionIconButton>
                          <ActionIconButton
                            label="重新校准基准"
                            disabled={busy}
                            onClick={() =>
                              setWinConfirm({
                                action: 'recalibrate',
                                pool: w.pool_id,
                                win: w.window_type,
                              })
                            }
                          >
                            <RefreshCw className="size-3.5" />
                          </ActionIconButton>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Card 3: 7d Surplus Sharing */}
      {section === 'rules' && (
        <form className="flex flex-col gap-4 rounded-2xl bg-card p-5" onSubmit={saveSurplusSharing}>
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <h3 className="inline-flex items-center gap-1.5 text-base font-semibold text-foreground">
                <span>7 日末期余量共享</span>
                <InfoTip
                  content="默认关闭；开启后仅在 7 天周期最后 N 小时允许成员共享剩余额度，且不触发超额提醒。"
                  label="7 天末期共享说明"
                />
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                仅作用于 7 日窗口；周期重置前指定小时内放开个人上限，共同消耗全组余量。
              </p>
            </div>
            <Switch
              checked={tail7dOn}
              onCheckedChange={setTail7dOn}
              aria-label="开启 7 日末期余量共享"
              className="mt-0.5 shrink-0"
            />
          </div>

          {tail7dOn && (
            <div className="flex flex-col gap-1.5 border-t border-border pt-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label htmlFor={tailHoursId} className="text-xs font-medium text-muted-foreground">
                  距离重置前开启时长（1 - 72 小时）
                </label>
                <NumberInput
                  id={tailHoursId}
                  value={tail7dHours}
                  onChange={(val) => {
                    setTail7dHours(val);
                    if (tailHoursErr) setTailHoursErr(null);
                  }}
                  min={1}
                  max={72}
                  step={1}
                  suffix="小时"
                  className="w-40"
                  ariaLabel="距离重置前开启时长"
                  ariaInvalid={Boolean(tailHoursErr)}
                  ariaDescribedBy={tailHoursErr ? tailHoursErrId : undefined}
                />
              </div>
              {tailHoursErr && (
                <p id={tailHoursErrId} className="text-right text-xs text-destructive">
                  {tailHoursErr}
                </p>
              )}
            </div>
          )}

          <div className="flex justify-end border-t border-border pt-3.5">
            <Button type="submit" size="sm" disabled={surplusBusy || !hasSurplusChanges}>
              {surplusBusy ? '保存中…' : '保存共享设置'}
            </Button>
          </div>
        </form>
      )}

      {/* Card 4: Thresholds & Notifications */}
      {section === 'rules' && (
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
                  <label
                    htmlFor={poolLowInputId}
                    className="text-xs font-medium text-muted-foreground"
                  >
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
                    groupConfig.notifiers.wecom_webhook?.has_webhook_url &&
                    !notifierDraft.clearWecomUrl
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
              <span className="text-xs font-medium text-muted-foreground">
                通知配置有未保存更改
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
      )}

      {/* Card 5: Danger Zone (Operator only) */}
      {section === 'general' && isOperator && (
        <div className="flex flex-col gap-4 rounded-2xl bg-destructive/6 p-5 dark:bg-destructive/12">
          <div>
            <h3 className="text-base font-semibold text-destructive">危险操作</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              归档会暂停本组访问与采集但保留数据；永久删除会彻底清空所有记录。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setShowArchiveConfirm(true)}
              disabled={dangerBusy}
            >
              归档家庭组
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => {
                setDeleteConfirm('');
                setShowDeleteModal(true);
              }}
              disabled={dangerBusy}
            >
              永久删除家庭组
            </Button>
          </div>
        </div>
      )}

      {/* Window Reset / Recalibrate Confirm */}
      <ConfirmDialog
        open={Boolean(winConfirm)}
        title={winConfirm?.action === 'reset' ? '重置窗口统计起点' : '重新校准估算基准'}
        description={
          winConfirm?.action === 'reset'
            ? `将从当前时刻重新起算 ${winConfirmLabel} 的成员消耗，仅建议在官方配额异常提前清零时使用。`
            : `将重置 ${winConfirmLabel} 的校准样本，并在采集满 3 段干净官方快照后重新推算满池基准。`
        }
        confirmLabel={winConfirm?.action === 'reset' ? '重置窗口' : '重新校准'}
        danger={winConfirm?.action === 'reset'}
        busy={Boolean(winConfirm && winBusyKey === `${winConfirm.pool}:${winConfirm.win}`)}
        onConfirm={executeWindowConfirm}
        onCancel={() => setWinConfirm(null)}
      />

      {/* Delete Group Dialog */}
      <Dialog
        open={showDeleteModal}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !dangerBusy) setShowDeleteModal(false);
        }}
      >
        <DialogContent className="sm:max-w-110">
          <DialogHeader>
            <DialogTitle>永久删除「{groupConfig.group_name}」？</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={handleConfirmDelete}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <DialogBody className="flex flex-col gap-3">
              <label
                htmlFor={deleteConfirmId}
                className="text-sm leading-relaxed text-muted-foreground"
              >
                请输入家庭组名称{' '}
                <strong className="text-foreground">{groupConfig.group_name}</strong>{' '}
                以确认永久删除所有成员、设备与历史数据：
              </label>
              <Input
                id={deleteConfirmId}
                type="text"
                value={deleteConfirm}
                onChange={(e) => setDeleteConfirm(e.target.value)}
                placeholder={groupConfig.group_name}
                autoFocus
              />
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={dangerBusy}
                onClick={() => setShowDeleteModal(false)}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="destructive"
                size="sm"
                disabled={dangerBusy || deleteConfirm.trim() !== groupConfig.group_name}
              >
                {dangerBusy ? '删除中…' : '永久删除家庭组'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Archive Group Confirm */}
      <ConfirmDialog
        open={showArchiveConfirm}
        title={`归档家庭组「${groupConfig.group_name}」？`}
        description="归档后成员链接与设备上报将暂停，历史数据保留，可随时从顶部家庭组菜单恢复运行。"
        confirmLabel="归档家庭组"
        danger
        busy={dangerBusy}
        onConfirm={confirmArchive}
        onCancel={() => setShowArchiveConfirm(false)}
      />
    </div>
  );
}
