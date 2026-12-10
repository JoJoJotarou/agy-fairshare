import { Laptop, Pencil, Unlink } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { EnrollCommandModal } from '@/components/GuideAndEnrollModals';
import {
  ActionIconButton,
  ConfirmDialog,
  DialogBody,
  EmptyStateCard,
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
import { useI18n } from '@/i18n';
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
  const { locale, t } = useI18n();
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
  const [revoking, setRevoking] = useState<DeviceRecord | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  const renameInputId = useId();
  const renameErrId = useId();

  const memberNameById = new Map(members.map((m) => [m.user_id, m.display_name]));
  const adminMember =
    mode === 'admin'
      ? (members.find((m) => m.status !== 'removed' && m.role === 'admin') ?? null)
      : null;
  const canAdminConnect = Boolean(adminMember && adminMember.status === 'active');
  const isAdminPaused = Boolean(adminMember && adminMember.status === 'paused');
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
        if (!adminMember) {
          notify(t('devices.adminRequiredToast'));
          return;
        }
        if (adminMember.status !== 'active') {
          notify(t('devices.adminPausedToast'));
          return;
        }
        const res = await hubApi.issueAdminEnrollCode(groupId, adminMember.user_id, 10);
        setEnrollModal({
          code: res.enroll_code,
          email: res.google_email ?? adminMember.google_email ?? null,
          memberName: adminMember.display_name,
          expiresAt: res.enroll_code_expires_at,
        });
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('devices.enrollFailed'));
    } finally {
      setEnrollBusy(false);
    }
  }

  async function handleSaveRename(e: FormEvent) {
    e.preventDefault();
    if (!renaming) return;
    const trimmed = renameVal.trim();
    if (!trimmed) {
      setRenameErr(t('devices.renameRequired'));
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
      notify(t('devices.renamedToast'));
      setRenaming(null);
      await onRefresh();
    } catch (err) {
      setRenameErr(err instanceof ApiError ? err.message : t('devices.renameFailed'));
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
      notify(t('devices.revokedToast', { name: label }));
      setRevoking(null);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('devices.revokeFailed'));
    } finally {
      setRevokeBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            {mode === 'member' ? t('devices.titleMember') : t('devices.titleAdmin')}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {mode === 'member'
              ? myGoogleEmail
                ? t('devices.descMemberEmail', { email: myGoogleEmail })
                : t('devices.descMemberNoEmail')
              : t('devices.descAdmin')}
          </p>
        </div>

        <div className="flex flex-col items-start gap-1.5 sm:items-end">
          <Button
            type="button"
            size="sm"
            onClick={handleConnectDevice}
            disabled={enrollBusy || (mode === 'admin' && !canAdminConnect)}
          >
            {enrollBusy
              ? t('devices.connecting')
              : mode === 'admin'
                ? t('devices.connectMine')
                : t('devices.connectNew')}
          </Button>
          {mode === 'admin' && isAdminPaused && (
            <p className="text-xs text-muted-foreground">{t('devices.adminPausedHint')}</p>
          )}
          {mode === 'admin' && !adminMember && (
            <p className="text-xs text-muted-foreground">{t('devices.adminHint')}</p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="tnum text-sm text-muted-foreground">
            {t('devices.activeCount', {
              count: devices.filter((d) => d.status === 'active').length,
            })}
          </span>
          <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-foreground select-none">
            <Switch checked={showRevoked} onCheckedChange={setShowRevoked} />
            <span className="leading-snug">{t('devices.showRevoked')}</span>
          </label>
        </div>

        {visibleDevices.length === 0 ? (
          <EmptyStateCard
            icon={<Laptop className="size-5" aria-hidden="true" />}
            title={mode === 'member' ? t('devices.emptyTitleMember') : t('devices.emptyTitleAdmin')}
            description={
              mode === 'member'
                ? t('devices.emptyDescMember')
                : canAdminConnect
                  ? t('devices.emptyDescAdminHasAdmin')
                  : isAdminPaused
                    ? t('devices.emptyDescAdminPaused')
                    : t('devices.emptyDescAdminNoAdmin')
            }
            action={
              (mode === 'member' || canAdminConnect) && (
                <Button type="button" size="sm" onClick={handleConnectDevice} disabled={enrollBusy}>
                  {enrollBusy
                    ? t('devices.connecting')
                    : mode === 'admin'
                      ? t('devices.connectMine')
                      : t('devices.connectNew')}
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
                  <th className="px-4 py-2.5 font-medium">{t('devices.colName')}</th>
                  {mode === 'admin' && (
                    <th className="px-4 py-2.5 font-medium">{t('devices.colOwner')}</th>
                  )}
                  <th className="px-4 py-2.5 font-medium">{t('devices.colOs')}</th>
                  <th className="px-4 py-2.5 font-medium">{t('devices.colLastSeen')}</th>
                  <th className="px-4 py-2.5 font-medium">{t('devices.colStatus')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('devices.colActions')}</th>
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
                        {formatRelativeTime(d.last_seen_at, nowMs, locale)}
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant={d.status === 'active' ? 'success' : 'muted'}>
                          {d.status === 'active'
                            ? t('devices.statusActive')
                            : t('devices.statusRevoked')}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          <ActionIconButton
                            label={t('devices.renameAria')}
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
                              label={t('devices.revokeAria')}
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
            <DialogTitle>{t('devices.renameTitle')}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={handleSaveRename}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <DialogBody className="flex flex-col gap-2">
              <label htmlFor={renameInputId} className="text-xs font-medium text-muted-foreground">
                {t('devices.renameLabel')}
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
                {t('action.cancel')}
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
                {renameBusy ? t('devices.saving') : t('devices.renameSave')}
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
        title={t('devices.revokeConfirmTitle', {
          name: revoking ? revoking.device_name || revoking.device_id : '',
        })}
        description={t('devices.revokeConfirmDesc')}
        confirmLabel={t('devices.revokeConfirmBtn')}
        danger
        busy={revokeBusy}
        onConfirm={confirmRevoke}
        onCancel={() => setRevoking(null)}
      />
    </div>
  );
}
