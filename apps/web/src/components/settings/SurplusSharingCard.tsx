import { type FormEvent, useEffect, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import type { GroupSettingsCardProps } from '@/components/settings/types';
import { InfoTip, NumberInput } from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';

export function SurplusSharingCard({
  section,
  groupId,
  groupConfig,
  onRefresh,
  notify,
}: GroupSettingsCardProps) {
  const [tail7dOn, setTail7dOn] = useState(Boolean(groupConfig.fairness.tail_7d_enabled));
  const [tail7dHours, setTail7dHours] = useState(String(groupConfig.fairness.tail_7d_hours ?? 24));
  const [tailHoursErr, setTailHoursErr] = useState<string | null>(null);
  const [surplusBusy, setSurplusBusy] = useState(false);

  const tailHoursId = useId();
  const tailHoursErrId = useId();

  useEffect(() => {
    setTail7dOn(Boolean(groupConfig.fairness.tail_7d_enabled));
    setTail7dHours(String(groupConfig.fairness.tail_7d_hours ?? 24));
    setTailHoursErr(null);
  }, [groupConfig.fairness.tail_7d_enabled, groupConfig.fairness.tail_7d_hours]);

  const hasSurplusChanges =
    tail7dOn !== Boolean(groupConfig.fairness.tail_7d_enabled) ||
    (tail7dOn && tail7dHours.trim() !== String(groupConfig.fairness.tail_7d_hours ?? 24));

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

  if (section !== 'rules') return null;

  return (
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
  );
}
