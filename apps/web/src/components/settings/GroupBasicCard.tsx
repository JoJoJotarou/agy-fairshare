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

  if (section !== 'general') return null;

  return (
    <>
      {/* Basic Info */}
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

      {/* Danger Zone (Operator only) */}
      {isOperator && (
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
    </>
  );
}
