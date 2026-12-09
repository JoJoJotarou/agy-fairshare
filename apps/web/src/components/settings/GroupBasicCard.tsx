import { type FormEvent, useEffect, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import type { GroupBasicCardProps } from '@/components/settings/types';
import {
  ConfirmDialog,
  DialogBody,
  InfoTip,
  NumberInput,
  SimpleSelect,
} from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/i18n';
import type { PlanTier } from '@/types';
import { normalizePlanTier, PLAN_TIER_OPTIONS } from '@/utils';

export function GroupBasicCard({
  section,
  groupId,
  groupConfig,
  isOperator = true,
  onRefresh,
  onGroupDeleted,
  notify,
}: GroupBasicCardProps) {
  const { t } = useI18n();
  const isLegacyCustomTier = (groupConfig.plan_tier as string) === 'custom';

  const [name, setName] = useState(groupConfig.group_name);
  const [planTier, setPlanTier] = useState<PlanTier>(() =>
    normalizePlanTier(groupConfig.plan_tier),
  );
  const [retentionDays, setRetentionDays] = useState(String(groupConfig.retention_days));
  const [nameErr, setNameErr] = useState<string | null>(null);
  const [retentionErr, setRetentionErr] = useState<string | null>(null);
  const [basicBusy, setBasicBusy] = useState(false);

  const [showArchiveConfirm, setShowArchiveConfirm] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [dangerBusy, setDangerBusy] = useState(false);

  const nameId = useId();
  const nameErrId = useId();
  const planTierId = useId();
  const retentionId = useId();
  const retentionErrId = useId();
  const deleteConfirmId = useId();

  useEffect(() => {
    setName(groupConfig.group_name);
    setPlanTier(normalizePlanTier(groupConfig.plan_tier));
    setRetentionDays(String(groupConfig.retention_days));
    setNameErr(null);
    setRetentionErr(null);
  }, [groupConfig.group_name, groupConfig.plan_tier, groupConfig.retention_days]);

  const hasBasicChanges =
    name.trim() !== groupConfig.group_name ||
    planTier !== normalizePlanTier(groupConfig.plan_tier) ||
    retentionDays.trim() !== String(groupConfig.retention_days) ||
    isLegacyCustomTier;

  async function saveBasic(e: FormEvent) {
    e.preventDefault();
    let hasErr = false;
    if (!name.trim()) {
      setNameErr(t('settings.basic.nameRequired'));
      hasErr = true;
    } else {
      setNameErr(null);
    }
    const ret = Number(retentionDays);
    if (!Number.isInteger(ret) || ret < 7 || ret > 90) {
      setRetentionErr(t('settings.basic.retentionInvalid'));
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
      notify(t('settings.basic.savedToast'));
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.basic.saveFailed'));
    } finally {
      setBasicBusy(false);
    }
  }

  async function confirmArchive() {
    setDangerBusy(true);
    try {
      await hubApi.updateGroup(groupId, { status: 'archived' });
      notify(t('settings.danger.archiveToast', { name: groupConfig.group_name }));
      setShowArchiveConfirm(false);
      await onGroupDeleted();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.danger.archiveFailed'));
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
      notify(t('settings.danger.deleteToast', { name: groupConfig.group_name }));
      setShowDeleteModal(false);
      await onGroupDeleted();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.danger.deleteFailed'));
    } finally {
      setDangerBusy(false);
    }
  }

  if (section !== 'general') return null;

  return (
    <>
      {/* Basic Info */}
      <form className="flex flex-col gap-4 rounded-2xl bg-card p-5" onSubmit={saveBasic}>
        <div>
          <h3 className="text-base font-semibold text-foreground">{t('settings.basic.title')}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('settings.basic.desc')}</p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={nameId} className="text-xs font-medium text-muted-foreground">
              {t('settings.basic.nameLabel')}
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
                {t('settings.basic.planLabel')}
              </label>
              <InfoTip
                content={t('settings.basic.planTip')}
                label={t('settings.basic.planTipLabel')}
              />
            </div>
            <SimpleSelect
              id={planTierId}
              value={planTier}
              options={[...PLAN_TIER_OPTIONS]}
              onValueChange={(val) => setPlanTier(val as PlanTier)}
              ariaLabel={t('settings.basic.planAria')}
            />
            {isLegacyCustomTier && (
              <p className="text-xs text-warning">{t('settings.basic.planLegacy')}</p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor={retentionId} className="text-xs font-medium text-muted-foreground">
              {t('settings.basic.retentionLabel')}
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
              suffix={t('settings.basic.retentionSuffix')}
              ariaLabel={t('settings.basic.retentionAria')}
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
            {basicBusy ? t('settings.basic.saving') : t('settings.basic.save')}
          </Button>
        </div>
      </form>

      {/* Danger Zone (Operator only) */}
      {isOperator && (
        <div className="flex flex-col gap-4 rounded-2xl bg-destructive/6 p-5 dark:bg-destructive/12">
          <div>
            <h3 className="text-base font-semibold text-destructive">
              {t('settings.danger.title')}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('settings.danger.desc')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setShowArchiveConfirm(true)}
              disabled={dangerBusy}
            >
              {t('settings.danger.archive')}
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
              {t('settings.danger.delete')}
            </Button>
          </div>
        </div>
      )}

      {/* Delete Group Dialog */}
      <Dialog
        open={showDeleteModal}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !dangerBusy) setShowDeleteModal(false);
        }}
      >
        <DialogContent className="sm:max-w-110">
          <DialogHeader>
            <DialogTitle>
              {t('settings.danger.deleteTitle', { name: groupConfig.group_name })}
            </DialogTitle>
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
                {t('settings.danger.deletePromptPre')}
                <strong className="text-foreground">{groupConfig.group_name}</strong>
                {t('settings.danger.deletePromptPost')}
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
                {t('action.cancel')}
              </Button>
              <Button
                type="submit"
                variant="destructive"
                size="sm"
                disabled={dangerBusy || deleteConfirm.trim() !== groupConfig.group_name}
              >
                {dangerBusy ? t('settings.danger.deleting') : t('settings.danger.delete')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Archive Group Confirm */}
      <ConfirmDialog
        open={showArchiveConfirm}
        title={t('settings.danger.archiveConfirmTitle', { name: groupConfig.group_name })}
        description={t('settings.danger.archiveConfirmDesc')}
        confirmLabel={t('settings.danger.archive')}
        danger
        busy={dangerBusy}
        onConfirm={confirmArchive}
        onCancel={() => setShowArchiveConfirm(false)}
      />
    </>
  );
}
