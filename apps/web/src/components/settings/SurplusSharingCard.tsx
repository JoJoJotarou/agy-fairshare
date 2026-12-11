import { type FormEvent, useEffect, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import type { GroupSettingsCardProps } from '@/components/settings/types';
import { InfoTip, NumberInput } from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useI18n } from '@/i18n';

export function SurplusSharingCard({
  section,
  groupId,
  groupConfig,
  onRefresh,
  notify,
}: GroupSettingsCardProps) {
  const { t } = useI18n();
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
      setTailHoursErr(t('settings.surplus.hoursInvalid'));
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
      notify(t('settings.surplus.savedToast'));
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.basic.saveFailed'));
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
            <span>{t('settings.surplus.title')}</span>
            <InfoTip content={t('settings.surplus.tip')} label={t('settings.surplus.tipLabel')} />
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('settings.surplus.desc')}</p>
        </div>
        <Switch
          checked={tail7dOn}
          onCheckedChange={setTail7dOn}
          aria-label={t('settings.surplus.switchAria')}
          className="mt-0.5 shrink-0"
        />
      </div>

      {tail7dOn && (
        <div className="flex flex-col gap-1.5 rounded-xl bg-background/75 px-4 py-3 dark:bg-background/45">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label
              htmlFor={tailHoursId}
              className="w-fit text-xs font-medium text-muted-foreground"
            >
              {t('settings.surplus.hoursLabel')}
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
              suffix={t('settings.surplus.hoursSuffix')}
              className="w-40"
              ariaLabel={t('settings.surplus.hoursAria')}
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

      <div className="flex justify-end pt-2">
        <Button type="submit" size="sm" disabled={surplusBusy || !hasSurplusChanges}>
          {surplusBusy ? t('settings.surplus.saving') : t('settings.surplus.save')}
        </Button>
      </div>
    </form>
  );
}
