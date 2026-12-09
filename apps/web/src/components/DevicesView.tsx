import { Laptop, Pencil, Unlink } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { EnrollCommandModal } from '@/components/GuideAndEnrollModals';
import {
  ActionIconButton,
  ConfirmDialog,
  DialogBody,
  EmptyStateCard,
  SimpleSelect,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
import { OsPlatformIcon } from '@/components/shared/BrandIcons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useNowTick } from '@/hooks/useHubData';
import type { DeviceRecord, MemberRecord } from '@/types';
import { formatRelativeTime } from '@/utils';

interface DevicesViewProps {
  mode: 'admin' | 'member';
  groupId: string;
  devices: DeviceRecord[];
  members?: MemberRecord[];
  myGoogleEmail?: string | null;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

export function DevicesView({
  mode,
  groupId,
  devices,
  members = [],
  myGoogleEmail,
  onRefresh,
  notify,
}: DevicesViewProps) {
  const [showRevoked, setShowRevoked] = useState(false);
  const [renaming, setRenaming] = useState<DeviceRecord | null>(null);
  const [renameVal, setRenameVal] = useState('');
  const [renameErr, setRenameErr] = useState<string | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const nowMs = useNowTick();

  const [enrollModal, setEnrollModal] = useState<{
    code: string;
    email: string | null;
    memberName?: string;
    expiresAt?: string;
  } | null>(null);
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [selectedMemberId, setSelectedMemberId] = useState<string>('');
  const [revoking, setRevoking] = useState<DeviceRecord | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  const renameInputId = useId();
  const renameErrId = useId();

  const memberNameById = new Map(members.map((m) => [m.user_id, m.display_name]));
  const activeMembers = members.filter((m) => m.status !== 'removed');
  const effectiveSelectedMemberId = activeMembers.some((m) => m.user_id === selectedMemberId)
    ? selectedMemberId
    : (activeMembers[0]?.user_id ?? '');
  const visibleDevices = showRevoked ? devices : devices.filter((d) => d.status === 'active');

  async function handleConnectDevice() {
    setEnrollBusy(true);
    try {
      if (mode === 'member') {
        const res = await hubApi.issueMyEnrollCode();
        setEnrollModal({
          code: res.enroll_code,
          email: res.google_email,
          expiresAt: res.enroll_code_expires_at,
        });
      } else {
        const targetId = effectiveSelectedMemberId;
        if (!targetId) {
          notify('请先在「成员与份额」中添加成员');
          return;
        }
        const res = await hubApi.issueAdminEnrollCode(groupId, targetId, 10);
        setEnrollModal({
          code: res.enroll_code,
          email: res.google_email,
          memberName: memberNameById.get(targetId) || targetId,
          expiresAt: res.enroll_code_expires_at,
        });
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '生成绑定命令失败，请稍后重试');
    } finally {
      setEnrollBusy(false);
    }
  }

  async function handleSaveRename(e: FormEvent) {
    e.preventDefault();
    if (!renaming) return;
    const trimmed = renameVal.trim();
    if (!trimmed) {
      setRenameErr('请输入设备名称');
      return;
    }
    setRenameBusy(true);
    setRenameErr(null);
    try {
      if (mode === 'member') {
        await hubApi.renameMyDevice(renaming.device_id, trimmed);
      } else {
        await hubApi.renameAdminDevice(groupId, renaming.device_id, trimmed);
      }
      notify('已修改设备名称');
      setRenaming(null);
      await onRefresh();
    } catch (err) {
      setRenameErr(err instanceof ApiError ? err.message : '修改设备名称失败，请稍后重试');
    } finally {
      setRenameBusy(false);
    }
  }

  async function confirmRevoke() {
    if (!revoking) return;
    const d = revoking;
    const label = d.device_name || d.device_id;
    setRevokeBusy(true);
    try {
      if (mode === 'member') {
        await hubApi.revokeMyDevice(d.device_id);
      } else {
        await hubApi.revokeAdminDevice(groupId, d.device_id);
      }
      notify(`已解绑设备「${label}」`);
      setRevoking(null);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '解绑设备失败，请稍后重试');
    } finally {
      setRevokeBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            {mode === 'member' ? '我的设备' : '设备管理'}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {mode === 'member'
              ? myGoogleEmail
                ? `绑定 Google 账号：${myGoogleEmail}。支持在多台电脑上同时安装并自动汇总用量。`
                : '在这里自助生成绑定命令，管理已连接的电脑设备。'
              : '查看家庭组内所有已连接设备的心跳状态，支持重命名、解绑或直接签发绑定命令。'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {mode === 'admin' && activeMembers.length > 0 && (
            <SimpleSelect
              variant="compact"
              value={effectiveSelectedMemberId}
              options={activeMembers.map((m) => ({
                value: m.user_id,
                label: `为 ${m.display_name} 绑定`,
              }))}
              onValueChange={setSelectedMemberId}
              ariaLabel="选择要绑定的成员"
              className="w-auto min-w-40"
            />
          )}
          <Button
            type="button"
            size="sm"
            onClick={handleConnectDevice}
            disabled={enrollBusy || (mode === 'admin' && activeMembers.length === 0)}
          >
            {enrollBusy ? '生成中…' : '+ 连接新设备'}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="tnum text-sm text-muted-foreground">
            活跃设备{' '}
            <strong className="font-semibold text-foreground">
              {devices.filter((d) => d.status === 'active').length}
            </strong>{' '}
            台
          </span>
          <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-foreground select-none">
            <Switch checked={showRevoked} onCheckedChange={setShowRevoked} />
            <span className="leading-snug">显示已解绑设备</span>
          </label>
        </div>

        {visibleDevices.length === 0 ? (
          <EmptyStateCard
            icon={<Laptop className="size-5" aria-hidden="true" />}
            title={mode === 'member' ? '尚未连接任何电脑' : '当前家庭组尚无活跃设备'}
            description={
              mode === 'member'
                ? '获取 1 条终端命令并在电脑上执行，即可自动汇总 4 端用量与官方配额快照。'
                : '在右上角选择成员并点击「+ 连接新设备」，即可生成一次性绑定命令。'
            }
            action={
              (mode === 'member' || activeMembers.length > 0) && (
                <Button type="button" size="sm" onClick={handleConnectDevice} disabled={enrollBusy}>
                  {enrollBusy ? '生成中…' : '+ 连接新设备'}
                </Button>
              )
            }
            className="rounded-xl border border-border bg-background"
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border bg-background">
            <table className="w-full min-w-160 border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">设备名称</th>
                  {mode === 'admin' && <th className="px-4 py-2.5 font-medium">所属成员</th>}
                  <th className="px-4 py-2.5 font-medium">系统 / 版本</th>
                  <th className="px-4 py-2.5 font-medium">最近同步</th>
                  <th className="px-4 py-2.5 font-medium">状态</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visibleDevices.map((d) => {
                  const ownerName = memberNameById.get(d.user_id) || d.user_id;
                  return (
                    <tr key={d.device_id} className="transition-colors hover:bg-muted/40">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                            <OsPlatformIcon os={d.os} className="size-4" />
                          </span>
                          <div className="min-w-0">
                            <div className="truncate font-semibold text-foreground">
                              {d.device_name || d.device_id}
                            </div>
                            {d.device_name && (
                              <div className="mono mt-0.5 truncate text-xs text-muted-foreground">
                                {d.device_id}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      {mode === 'admin' && (
                        <td className="px-4 py-3 text-muted-foreground">
                          <div className="flex items-center gap-2">
                            <UserAvatar name={ownerName} size="sm" />
                            <span className="truncate font-medium text-foreground">
                              {ownerName}
                            </span>
                          </div>
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <span className="mono text-xs text-muted-foreground">
                          {d.os} · v{d.agent_version}
                        </span>
                      </td>
                      <td className="tnum px-4 py-3 text-muted-foreground">
                        {formatRelativeTime(d.last_seen_at, nowMs)}
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant={d.status === 'active' ? 'success' : 'muted'}>
                          {d.status === 'active' ? '在线' : '已解绑'}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          <ActionIconButton
                            label="重命名设备"
                            onClick={() => {
                              setRenaming(d);
                              setRenameVal(d.device_name || d.device_id);
                              setRenameErr(null);
                            }}
                          >
                            <Pencil className="size-3.5" />
                          </ActionIconButton>
                          {d.status === 'active' && (
                            <ActionIconButton
                              label="解绑设备"
                              destructive
                              onClick={() => setRevoking(d)}
                            >
                              <Unlink className="size-3.5" />
                            </ActionIconButton>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Rename Device Dialog */}
      <Dialog
        open={Boolean(renaming)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !renameBusy) setRenaming(null);
        }}
      >
        <DialogContent className="sm:max-w-105">
          <DialogHeader>
            <DialogTitle>重命名设备</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={handleSaveRename}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <DialogBody className="flex flex-col gap-2">
              <label htmlFor={renameInputId} className="text-xs font-medium text-muted-foreground">
                设备备注名
              </label>
              <Input
                id={renameInputId}
                type="text"
                value={renameVal}
                aria-invalid={Boolean(renameErr) || undefined}
                aria-describedby={renameErr ? renameErrId : undefined}
                onChange={(e) => {
                  setRenameVal(e.target.value);
                  if (renameErr) setRenameErr(null);
                }}
                maxLength={64}
                autoFocus
              />
              {renameErr && (
                <p id={renameErrId} className="text-xs text-destructive">
                  {renameErr}
                </p>
              )}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={renameBusy}
                onClick={() => setRenaming(null)}
              >
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={
                  renameBusy ||
                  !renaming ||
                  renameVal.trim().length === 0 ||
                  renameVal.trim() === (renaming.device_name ?? '').trim()
                }
              >
                {renameBusy ? '保存中…' : '保存'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <EnrollCommandModal
        open={Boolean(enrollModal)}
        enrollCode={enrollModal?.code ?? ''}
        email={enrollModal?.email ?? null}
        memberName={enrollModal?.memberName}
        expiresAt={enrollModal?.expiresAt}
        onClose={() => setEnrollModal(null)}
        notify={notify}
      />

      <ConfirmDialog
        open={Boolean(revoking)}
        title={`解绑设备「${revoking ? revoking.device_name || revoking.device_id : ''}」？`}
        description="解绑后该电脑将立即停止上报，可在「显示已解绑设备」中查看历史记录。"
        confirmLabel="解绑设备"
        danger
        busy={revokeBusy}
        onConfirm={confirmRevoke}
        onCancel={() => setRevoking(null)}
      />
    </div>
  );
}
