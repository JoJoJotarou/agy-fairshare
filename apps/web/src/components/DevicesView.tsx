import { getCliVersionStatus, RECOMMENDED_CLI_VERSION } from '@agy-fairshare/shared';
import { Laptop, Pencil, Unlink } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { EnrollCommandModal } from '@/components/GuideAndEnrollModals';
import { getCliUpgradeCommand } from '@/components/overview/overviewHelpers';
import {
  ActionIconButton,
  ConfirmDialog,
  DialogBody,
  DialogForm,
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNowTick } from '@/hooks/useHubData';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import { formatMonthDayTimeInTimeZone } from '@/lib/timezone';
import type { DeviceRecord, MemberRecord } from '@/types';
import { copyText, formatRelativeTime } from '@/utils';

interface DevicesViewProps {
  mode: 'admin' | 'member';
  groupId: string;
  devices: DeviceRecord[];
  members?: MemberRecord[];
  myGoogleEmail?: string | null;
  selfPaused?: boolean;
  onIssueEnrollCode?: () => Promise<{
    enroll_code: string;
    google_email: string | null;
    enroll_code_expires_at: string;
  }>;
  onRenameDevice?: (deviceId: string, deviceName: string) => Promise<unknown>;
  onRevokeDevice?: (deviceId: string) => Promise<unknown>;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

export function DevicesView({
  mode,
  groupId,
  devices,
  members = [],
  myGoogleEmail,
  selfPaused = false,
  onIssueEnrollCode,
  onRenameDevice,
  onRevokeDevice,
  onRefresh,
  notify,
}: DevicesViewProps) {
  const { locale, t } = useI18n();
  const effectiveTimezone = useOptionalUserPreferences()?.effectiveTimezone;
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
  const visibleDevices = showRevoked ? devices : devices.filter((d) => d.status === 'active');

  async function handleConnectDevice() {
    if (mode !== 'member') return;
    if (selfPaused) {
      notify(t('devices.adminPausedToast'));
      return;
    }
    setEnrollBusy(true);
    try {
      const res = await (onIssueEnrollCode
        ? onIssueEnrollCode()
        : hubApi.issueMyEnrollCode(groupId));
      setEnrollModal({
        code: res.enroll_code,
        email: res.google_email ?? myGoogleEmail ?? null,
        expiresAt: res.enroll_code_expires_at,
      });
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
        if (onRenameDevice) {
          await onRenameDevice(renaming.device_id, trimmed);
        } else {
          await hubApi.renameMyDevice(renaming.device_id, trimmed, groupId);
        }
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
        if (onRevokeDevice) {
          await onRevokeDevice(d.device_id);
        } else {
          await hubApi.revokeMyDevice(d.device_id, groupId);
        }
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

        {mode === 'member' && (
          <div className="flex flex-col items-start gap-1.5 sm:items-end">
            <Button
              type="button"
              size="sm"
              onClick={handleConnectDevice}
              disabled={enrollBusy || selfPaused}
            >
              {enrollBusy ? t('devices.connecting') : t('devices.connectNew')}
            </Button>
            {selfPaused && (
              <p className="text-xs text-muted-foreground">{t('devices.selfPausedHint')}</p>
            )}
          </div>
        )}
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
                ? selfPaused
                  ? t('devices.emptyDescSelfPaused')
                  : t('devices.emptyDescMember')
                : t('devices.emptyDescAdmin')
            }
            action={
              mode === 'member' &&
              !selfPaused && (
                <Button type="button" size="sm" onClick={handleConnectDevice} disabled={enrollBusy}>
                  {enrollBusy ? t('devices.connecting') : t('devices.connectNew')}
                </Button>
              )
            }
            className="rounded-xl bg-background/75 dark:bg-background/45"
          />
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-label={t('devices.tableAria')}
            className="overflow-x-auto rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <table className="w-full min-w-160 border-collapse text-left text-sm">
              <thead>
                <tr className="text-xs font-medium text-muted-foreground">
                  <th className="px-3 py-2 font-medium">{t('devices.colName')}</th>
                  {mode === 'admin' && (
                    <th className="px-3 py-2 font-medium">{t('devices.colOwner')}</th>
                  )}
                  <th className="px-3 py-2 font-medium">{t('devices.colOs')}</th>
                  <th className="px-3 py-2 font-medium">{t('devices.colLastSeen')}</th>
                  <th className="px-3 py-2 font-medium">{t('devices.colStatus')}</th>
                  <th className="px-3 py-2 text-right font-medium">{t('devices.colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {visibleDevices.map((d) => {
                  const ownerName = memberNameById.get(d.user_id) || d.user_id;
                  return (
                    <tr key={d.device_id} className="transition-colors hover:bg-secondary/65">
                      <td className="px-3 py-2.5 first:rounded-l-xl">
                        <div className="flex items-center gap-3">
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-background text-foreground dark:bg-secondary">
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
                        <td className="px-3 py-2.5 text-muted-foreground">
                          <div className="flex items-center gap-2">
                            <UserAvatar name={ownerName} size="sm" />
                            <span className="truncate font-medium text-foreground">
                              {ownerName}
                            </span>
                          </div>
                        </td>
                      )}
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="mono text-xs text-muted-foreground">
                            {d.os} · v{d.agent_version}
                          </span>
                          {d.status === 'active' &&
                            (() => {
                              const cliStatus = getCliVersionStatus(d.agent_version);
                              if (cliStatus === 'current') return null;
                              const badgeLabel = t(
                                cliStatus === 'legacy'
                                  ? 'devices.cliLegacyBadge'
                                  : 'devices.cliOutdatedBadge',
                              );
                              const badgeVariant = cliStatus === 'legacy' ? 'warning' : 'muted';
                              if (mode === 'member') {
                                return (
                                  <Tooltip>
                                    <TooltipTrigger
                                      render={
                                        <Button
                                          type="button"
                                          variant={
                                            cliStatus === 'legacy' ? 'warning-pill' : 'secondary'
                                          }
                                          size="badge-xs"
                                          onClick={async () => {
                                            const ok = await copyText(getCliUpgradeCommand(d.os));
                                            if (ok) {
                                              notify(
                                                t('devices.cliUpgradeCopied', {
                                                  target: RECOMMENDED_CLI_VERSION,
                                                }),
                                              );
                                            }
                                          }}
                                        />
                                      }
                                    >
                                      {badgeLabel}
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      {t('devices.cliUpgradeTip', {
                                        current: d.agent_version.replace(/^v/i, ''),
                                        target: RECOMMENDED_CLI_VERSION,
                                      })}
                                    </TooltipContent>
                                  </Tooltip>
                                );
                              }
                              return (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <span
                                        tabIndex={0}
                                        className="inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                                      />
                                    }
                                  >
                                    <Badge variant={badgeVariant} size="xs">
                                      {badgeLabel}
                                    </Badge>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    {t('devices.cliUpgradeTipReadonly', {
                                      current: d.agent_version.replace(/^v/i, ''),
                                      target: RECOMMENDED_CLI_VERSION,
                                    })}
                                  </TooltipContent>
                                </Tooltip>
                              );
                            })()}
                        </div>
                      </td>
                      <td className="tnum px-3 py-2.5 whitespace-nowrap">
                        <div className="text-sm font-medium text-foreground">
                          {formatRelativeTime(d.last_seen_at, nowMs, locale)}
                        </div>
                        {d.last_seen_at && (
                          <div className="text-xs text-muted-foreground">
                            {formatMonthDayTimeInTimeZone(d.last_seen_at, effectiveTimezone)}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <Badge variant={d.status === 'active' ? 'success' : 'muted'}>
                          {d.status === 'active'
                            ? t('devices.statusActive')
                            : t('devices.statusRevoked')}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 text-right last:rounded-r-xl">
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
          <DialogForm onSubmit={handleSaveRename}>
            <DialogBody className="flex flex-col gap-2">
              <label
                htmlFor={renameInputId}
                className="w-fit text-xs font-medium text-muted-foreground"
              >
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
          </DialogForm>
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
