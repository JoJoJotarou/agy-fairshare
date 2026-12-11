import { MAX_FAMILY_MEMBERS, MAX_INVITED_MEMBERS } from '@agy-fairshare/shared';
import { Link2, Pencil, Users } from 'lucide-react';
import { type FormEvent, useEffect, useId, useMemo, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import {
  ActionIconButton,
  ConfirmDialog,
  CopyIconButton,
  DialogBody,
  EmptyStateCard,
  InfoTip,
  NumberInput,
  SimpleSelect,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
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
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { type MessageKey, useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { GroupConfig, MemberRecord, MemberStatus, PersonRecord, ShareMode } from '@/types';
import { buildEqualMemberShares, EMAIL_RE, normalizeMemberSharesTo100 } from '@/utils';

interface MembersSharesViewProps {
  groupId: string;
  members: MemberRecord[];
  persons?: PersonRecord[];
  groupConfig: GroupConfig;
  currentUserId?: string | null;
  autoOpenAddNonce?: number;
  onAutoOpenAddConsumed?: () => void;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

const PROTECTED_ADMIN_REMOVAL_MSG = '不能直接移除管理员本人，请先取消或转移管理员标识';

function formatMemberMutationError(
  err: unknown,
  fallback: string,
  t: (key: MessageKey) => string,
): string {
  if (err instanceof ApiError) {
    if (err.code === 'family_seat_limit_reached') {
      return t('members.err.familySeatLimit');
    }
    if (err.code === 'protected_admin_removal' || err.message === PROTECTED_ADMIN_REMOVAL_MSG) {
      return t('members.err.protectedAdminRemoval');
    }
    return err.message;
  }
  return fallback;
}

export function MembersSharesView({
  groupId,
  members,
  persons = [],
  groupConfig,
  currentUserId,
  autoOpenAddNonce = 0,
  onAutoOpenAddConsumed,
  onRefresh,
  notify,
}: MembersSharesViewProps) {
  const { t } = useI18n();
  const serverShareMode: ShareMode = groupConfig.share_mode === 'custom' ? 'custom' : 'equal';
  const [shareMode, setShareMode] = useState<ShareMode>(serverShareMode);
  const [draftPcts, setDraftPcts] = useState<Record<string, string>>({});
  const [shareBusy, setShareBusy] = useState(false);
  const [shareErr, setShareErr] = useState<string | null>(null);

  // Add member modal
  const [showAdd, setShowAdd] = useState(false);
  const [addMode, setAddMode] = useState<'new' | 'existing'>('new');
  const [addPersonId, setAddPersonId] = useState('');
  const [addName, setAddName] = useState('');
  const [addEmail, setAddEmail] = useState('');
  const [addIsAdmin, setAddIsAdmin] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addErr, setAddErr] = useState<string | null>(null);

  // Edit member modal
  const [editing, setEditing] = useState<MemberRecord | null>(null);
  const [editName, setEditName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editStatus, setEditStatus] = useState<MemberStatus>('active');
  const [editIsAdmin, setEditIsAdmin] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);
  const [deletingMember, setDeletingMember] = useState<MemberRecord | null>(null);

  // Member link modal (single link)
  const [linkModal, setLinkModal] = useState<{ member: MemberRecord; url: string | null } | null>(
    null,
  );
  const [linkBusy, setLinkBusy] = useState(false);
  const [revokingLinkMember, setRevokingLinkMember] = useState<MemberRecord | null>(null);

  const addPersonLabelId = useId();
  const addNameId = useId();
  const addEmailId = useId();
  const addIsAdminId = useId();
  const editNameId = useId();
  const editEmailId = useId();
  const editStatusLabelId = useId();
  const editIsAdminId = useId();

  const visibleMembers = useMemo(() => {
    const nonRemoved = members.filter((m) => m.status !== 'removed');
    return [...nonRemoved].sort((a, b) => {
      const aIsAdmin = a.role === 'admin' ? 0 : 1;
      const bIsAdmin = b.role === 'admin' ? 0 : 1;
      return aIsAdmin - bIsAdmin;
    });
  }, [members]);
  const activeMembers = useMemo(
    () => visibleMembers.filter((m) => m.status === 'active'),
    [visibleMembers],
  );
  const adminMember = visibleMembers.find((m) => m.role === 'admin') ?? null;
  const hasAdmin = Boolean(adminMember);
  const invitedCount = visibleMembers.filter((m) => m.role !== 'admin').length;
  const remainingInvites = Math.max(0, MAX_INVITED_MEMBERS - invitedCount);
  const canAddMember = hasAdmin
    ? visibleMembers.length < MAX_FAMILY_MEMBERS && remainingInvites > 0
    : visibleMembers.length < MAX_FAMILY_MEMBERS;
  const mustAddAsAdmin = !hasAdmin && invitedCount >= MAX_INVITED_MEMBERS;

  const availablePersons = useMemo(() => {
    const activePersonIds = new Set<string>();
    for (const m of visibleMembers) {
      if (m.person_id) activePersonIds.add(m.person_id);
    }
    return persons.filter((p) => !p.is_operator && !activePersonIds.has(p.person_id));
  }, [persons, visibleMembers]);

  const canLinkExisting = availablePersons.length > 0 && !mustAddAsAdmin;
  const effectiveAddMode: 'new' | 'existing' = canLinkExisting ? addMode : 'new';
  const selectedExistingPerson = useMemo(
    () => availablePersons.find((p) => p.person_id === addPersonId) ?? availablePersons[0] ?? null,
    [availablePersons, addPersonId],
  );
  const selectedExistingFreeEmails = useMemo(
    () => (selectedExistingPerson?.emails ?? []).filter((e) => !e.active_group_id),
    [selectedExistingPerson],
  );
  const existingPersonOptions = useMemo(
    () =>
      availablePersons.map((p) => {
        const activeGroupCount = p.memberships.filter(
          (m) => m.group_status === 'active' && m.status !== 'removed',
        ).length;
        const freeEmailCount = p.emails.filter((e) => !e.active_group_id).length;
        return {
          value: p.person_id,
          label: p.display_name,
          hint: t('members.personOptionHint', {
            groups: activeGroupCount,
            freeEmails: freeEmailCount,
          }),
        };
      }),
    [availablePersons, t],
  );

  const shareSyncKey = useMemo(
    () =>
      JSON.stringify({
        mode: serverShareMode,
        members: visibleMembers.map((m) => [
          m.user_id,
          m.status,
          m.status !== 'active' ? '0' : (m.effective_share_pct ?? 0).toFixed(1),
        ]),
      }),
    [serverShareMode, visibleMembers],
  );

  // Sync draft percentages only when server share mode or member share values change
  useEffect(() => {
    const parsed = JSON.parse(shareSyncKey) as {
      mode: ShareMode;
      members: Array<[string, MemberStatus, string]>;
    };
    setShareMode(parsed.mode);
    const next: Record<string, string> = {};
    for (const [userId, , pct] of parsed.members) {
      next[userId] = pct;
    }
    setDraftPcts(next);
    setShareErr(null);
  }, [shareSyncKey]);

  const draftSum = useMemo(() => {
    let sum = 0;
    for (const m of activeMembers) {
      const v = Number(draftPcts[m.user_id] ?? 0);
      if (Number.isFinite(v) && v >= 0) sum += v;
    }
    return Math.round(sum * 10) / 10;
  }, [activeMembers, draftPcts]);

  const isCustomSumValid = activeMembers.length === 0 || Math.abs(draftSum - 100) <= 0.15;

  const hasShareChanges =
    shareMode !== serverShareMode ||
    activeMembers.some((m) => {
      const savedPct = (m.effective_share_pct ?? 0).toFixed(1);
      const draftRaw = (draftPcts[m.user_id] ?? savedPct).trim();
      const draftNum = Number(draftRaw);
      return !Number.isFinite(draftNum) || Math.abs(draftNum - Number(savedPct)) > 0.01;
    });

  const effectiveEditRole = editing
    ? editing.role === 'admin'
      ? 'admin'
      : !hasAdmin && editIsAdmin
        ? 'admin'
        : 'member'
    : 'member';

  const hasEditChanges = Boolean(
    editing &&
    (editName.trim() !== editing.display_name.trim() ||
      editEmail.trim().toLowerCase() !== (editing.google_email ?? '').trim().toLowerCase() ||
      editStatus !== editing.status ||
      effectiveEditRole !== editing.role),
  );

  function memberStatusLabel(m: MemberRecord): string {
    if (m.role === 'admin' && m.status === 'paused') return t('members.managerPausedBadge');
    if (m.status === 'active') return t('memberStatus.active');
    if (m.status === 'paused') return t('memberStatus.paused');
    return t('memberStatus.removed');
  }

  function applyEqualDraft() {
    if (activeMembers.length === 0) return;
    const next = buildEqualMemberShares(
      activeMembers.map((m) => m.user_id),
      visibleMembers.filter((m) => m.status !== 'active').map((m) => m.user_id),
    );
    setDraftPcts(next);
    setShareErr(null);
  }

  function normalizeDraftTo100() {
    if (activeMembers.length === 0) return;
    const next = normalizeMemberSharesTo100(
      activeMembers.map((m) => m.user_id),
      draftPcts,
      visibleMembers.filter((m) => m.status !== 'active').map((m) => m.user_id),
    );
    setDraftPcts(next);
    setShareErr(null);
  }

  async function switchShareMode(nextMode: ShareMode) {
    setShareMode(nextMode);
    setShareErr(null);
    if (nextMode === 'equal') {
      applyEqualDraft();
      if (serverShareMode !== 'equal') {
        setShareBusy(true);
        try {
          await hubApi.saveGroupShares(groupId, { mode: 'equal' });
          notify(t('members.switchedEqualToast'));
          await onRefresh();
        } catch (err) {
          setShareMode(serverShareMode);
          setShareErr(err instanceof ApiError ? err.message : t('members.shareSaveFailed'));
        } finally {
          setShareBusy(false);
        }
      }
    }
  }

  async function saveCustomShares() {
    if (!isCustomSumValid) {
      setShareErr(t('members.shareSumInvalid', { sum: draftSum.toFixed(1) }));
      return;
    }
    setShareBusy(true);
    setShareErr(null);
    try {
      await hubApi.saveGroupShares(groupId, {
        mode: 'custom',
        shares: activeMembers.map((m) => ({
          user_id: m.user_id,
          percent: Number(draftPcts[m.user_id] ?? 0),
        })),
      });
      notify(t('members.customSavedToast'));
      await onRefresh();
    } catch (err) {
      setShareErr(err instanceof ApiError ? err.message : t('members.shareSaveFailed'));
    } finally {
      setShareBusy(false);
    }
  }

  function handleSelectExistingPerson(nextPersonId: string) {
    setAddPersonId(nextPersonId);
    const target = availablePersons.find((p) => p.person_id === nextPersonId) ?? null;
    const firstFree = target?.emails.find((e) => !e.active_group_id)?.email ?? '';
    setAddEmail(firstFree);
    setAddErr(null);
  }

  function handleAddModeChange(nextMode: 'new' | 'existing') {
    setAddMode(nextMode);
    setAddErr(null);
    if (nextMode === 'existing') {
      const target =
        availablePersons.find((p) => p.person_id === addPersonId) ?? availablePersons[0] ?? null;
      setAddPersonId(target?.person_id ?? '');
      const firstFree = target?.emails.find((e) => !e.active_group_id)?.email ?? '';
      setAddEmail(firstFree);
      setAddIsAdmin(false);
    } else {
      setAddEmail('');
    }
  }

  async function handleAddMember(e: FormEvent) {
    e.preventDefault();
    const em = addEmail.trim().toLowerCase();

    if (effectiveAddMode === 'existing') {
      if (!selectedExistingPerson) {
        setAddErr(t('members.addErrSelectPerson'));
        return;
      }
      if (!em || !EMAIL_RE.test(em)) {
        setAddErr(t('members.addErrEmail'));
        return;
      }
    } else {
      const dn = addName.trim();
      if (!dn) {
        setAddErr(t('members.addErrName'));
        return;
      }
      if (!em || !EMAIL_RE.test(em)) {
        setAddErr(t('members.addErrEmail'));
        return;
      }
    }

    setAddBusy(true);
    setAddErr(null);
    try {
      // In custom mode, assign proportional 1/(N+1) share weight rather than 1.0 (which would grab 50%)
      const activeWeightSum = activeMembers.reduce(
        (sum, m) => sum + (m.share_weight > 0 ? m.share_weight : 0),
        0,
      );
      const initialWeight =
        serverShareMode === 'custom' && activeMembers.length > 0 && activeWeightSum > 0
          ? Math.min(
              1.0,
              Math.max(0.01, Math.round((activeWeightSum / activeMembers.length) * 10000) / 10000),
            )
          : 1.0;

      if (effectiveAddMode === 'existing' && selectedExistingPerson) {
        await hubApi.createMember(groupId, {
          person_id: selectedExistingPerson.person_id,
          google_email: em,
          role: 'member',
          status: 'active',
          share_weight: initialWeight,
        });
        if (serverShareMode === 'equal') {
          await hubApi.saveGroupShares(groupId, { mode: 'equal' });
        }
        const linkedName = selectedExistingPerson.display_name;
        setShowAdd(false);
        setAddMode('new');
        setAddPersonId('');
        setAddName('');
        setAddEmail('');
        setAddIsAdmin(false);
        await onRefresh();
        notify(
          serverShareMode === 'custom'
            ? t('members.addedToastCustom', { name: linkedName })
            : t('members.addedToast', { name: linkedName }),
        );
      } else {
        const dn = addName.trim();
        const effectiveIsAdmin = !hasAdmin && (mustAddAsAdmin || addIsAdmin);
        const res = await hubApi.createMember(groupId, {
          display_name: dn,
          google_email: em,
          role: effectiveIsAdmin ? 'admin' : 'member',
          status: 'active',
          share_weight: initialWeight,
          rotate_web_token: !effectiveIsAdmin,
        });
        // If group is in equal mode, automatically rebalance equal weights cleanly
        if (serverShareMode === 'equal') {
          await hubApi.saveGroupShares(groupId, { mode: 'equal' });
        }
        setShowAdd(false);
        setAddMode('new');
        setAddPersonId('');
        setAddName('');
        setAddEmail('');
        setAddIsAdmin(false);
        await onRefresh();
        if (!effectiveIsAdmin && res.web_login_url) {
          setLinkModal({ member: res.member, url: res.web_login_url });
        }
        notify(
          serverShareMode === 'custom'
            ? t('members.addedToastCustom', { name: dn })
            : t('members.addedToast', { name: dn }),
        );
      }
    } catch (err) {
      setAddErr(formatMemberMutationError(err, t('members.addFailed'), t));
    } finally {
      setAddBusy(false);
    }
  }

  function openEditMember(m: MemberRecord) {
    setEditing(m);
    setEditName(m.display_name);
    setEditEmail(m.google_email || '');
    setEditStatus(m.status);
    setEditIsAdmin(m.role === 'admin');
    setEditErr(null);
  }

  async function handleSaveMember(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const dn = editName.trim();
    const em = editEmail.trim().toLowerCase();
    if (!dn) {
      setEditErr(t('members.editErrName'));
      return;
    }
    if (em && !EMAIL_RE.test(em)) {
      setEditErr(t('members.editErrEmail'));
      return;
    }
    setEditBusy(true);
    setEditErr(null);
    try {
      const statusChanged = editing.status !== editStatus;
      const wasReactivated = editing.status !== 'active' && editStatus === 'active';
      const nextRole =
        editing.role === 'admin' ? 'admin' : !hasAdmin && editIsAdmin ? 'admin' : 'member';
      const patchPayload: {
        display_name?: string;
        google_email?: string | null;
        role?: 'admin' | 'member';
        status?: MemberStatus;
      } = {};
      if (dn !== editing.display_name.trim()) {
        patchPayload.display_name = dn;
      }
      if (em !== (editing.google_email ?? '').trim().toLowerCase()) {
        patchPayload.google_email = em || null;
      }
      if (nextRole !== editing.role) {
        patchPayload.role = nextRole;
      }
      if (statusChanged) {
        patchPayload.status = editStatus;
      }
      await hubApi.patchMember(groupId, editing.user_id, patchPayload);
      if (statusChanged && serverShareMode === 'equal') {
        await hubApi.saveGroupShares(groupId, { mode: 'equal' });
      }
      notify(
        wasReactivated && serverShareMode === 'custom'
          ? t('members.reactivatedToastCustom', { name: dn })
          : t('members.updatedToast', { name: dn }),
      );
      setEditing(null);
      await onRefresh();
    } catch (err) {
      setEditErr(formatMemberMutationError(err, t('members.editFailed'), t));
    } finally {
      setEditBusy(false);
    }
  }

  async function confirmDeleteMember() {
    if (!deletingMember) return;
    const m = deletingMember;
    setEditBusy(true);
    setEditErr(null);
    try {
      await hubApi.deleteMember(groupId, m.user_id);
      notify(t('members.removedToast', { name: m.display_name }));
      setDeletingMember(null);
      setEditing(null);
      await onRefresh();
    } catch (err) {
      setEditErr(formatMemberMutationError(err, t('members.removeFailed'), t));
      setDeletingMember(null);
    } finally {
      setEditBusy(false);
    }
  }

  async function openLinkModal(m: MemberRecord) {
    setLinkModal({ member: m, url: null });
    if (!m.has_web_link) {
      await handleRotateLink(m);
    }
  }

  async function handleRotateLink(m: MemberRecord) {
    setLinkBusy(true);
    try {
      const res = await hubApi.rotateMemberWebLink(groupId, m.user_id);
      setLinkModal({ member: { ...m, has_web_link: true }, url: res.web_login_url });
      notify(t('members.linkRotatedToast'));
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('members.linkRotateFailed'));
    } finally {
      setLinkBusy(false);
    }
  }

  async function handleRevokeLink(m: MemberRecord) {
    setLinkBusy(true);
    try {
      await hubApi.revokeMemberWebLink(groupId, m.user_id);
      setLinkModal({ member: { ...m, has_web_link: false }, url: null });
      notify(t('members.linkRevokedToast'));
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('members.linkRevokeFailed'));
    } finally {
      setLinkBusy(false);
    }
  }

  function openAddModal() {
    setAddMode('new');
    setAddPersonId(availablePersons[0]?.person_id ?? '');
    setAddName('');
    setAddEmail('');
    setAddIsAdmin(!hasAdmin);
    setAddErr(null);
    setShowAdd(true);
  }

  useEffect(() => {
    if (autoOpenAddNonce <= 0) return;
    if (canAddMember) {
      setAddMode('new');
      setAddPersonId(availablePersons[0]?.person_id ?? '');
      setAddName('');
      setAddEmail('');
      setAddIsAdmin(!hasAdmin);
      setAddErr(null);
      setShowAdd(true);
    }
    onAutoOpenAddConsumed?.();
  }, [autoOpenAddNonce, canAddMember, hasAdmin, availablePersons, onAutoOpenAddConsumed]);

  const seatSummaryText = hasAdmin
    ? canAddMember
      ? t('members.seatSummaryWithAdmin', {
          used: visibleMembers.length,
          max: MAX_FAMILY_MEMBERS,
          remaining: remainingInvites,
        })
      : t('members.seatSummaryFull', {
          used: visibleMembers.length,
          max: MAX_FAMILY_MEMBERS,
          invited: invitedCount,
        })
    : visibleMembers.length >= MAX_FAMILY_MEMBERS
      ? t('members.seatSummaryNoAdminFull', {
          used: visibleMembers.length,
          max: MAX_FAMILY_MEMBERS,
        })
      : mustAddAsAdmin
        ? t('members.seatSummaryNoAdminInvitesFull', {
            used: visibleMembers.length,
            max: MAX_FAMILY_MEMBERS,
          })
        : t('members.seatSummaryNoAdmin', {
            used: visibleMembers.length,
            max: MAX_FAMILY_MEMBERS,
            remaining: remainingInvites,
          });

  const addButtonLabel = hasAdmin ? t('members.invite') : t('members.add');

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            {t('members.title')}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('members.desc')}</p>
          <div className="mt-2">
            <Badge variant={canAddMember ? 'muted' : 'warning'} tnum>
              {seatSummaryText}
            </Badge>
          </div>
        </div>
        <div className="flex flex-col items-start gap-1.5 sm:items-end">
          <Button type="button" size="sm" onClick={openAddModal} disabled={!canAddMember}>
            {addButtonLabel}
          </Button>
          {!canAddMember && (
            <p className="text-xs text-muted-foreground">{t('members.seatLimitHint')}</p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm font-medium text-foreground">{t('members.modeLabel')}</span>
          <Tabs
            value={shareMode}
            onValueChange={(v) => {
              if (!shareBusy) void switchShareMode(v as ShareMode);
            }}
          >
            <TabsList aria-label={t('members.modeAria')} surface="card">
              <TabsTrigger value="equal" disabled={shareBusy}>
                {t('members.modeEqual')}
              </TabsTrigger>
              <TabsTrigger value="custom" disabled={shareBusy}>
                {t('members.modeCustom')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {visibleMembers.length === 0 ? (
          <EmptyStateCard
            icon={<Users className="size-5" aria-hidden="true" />}
            title={t('members.emptyTitle')}
            description={t('members.emptyDesc')}
            action={
              <Button type="button" size="sm" onClick={openAddModal} disabled={!canAddMember}>
                {addButtonLabel}
              </Button>
            }
            className="rounded-xl bg-background/75 dark:bg-background/45"
          />
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-label={t('members.tableAria')}
            className="overflow-x-auto rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <table className="w-full min-w-170 border-collapse text-left text-sm">
              <thead>
                <tr className="text-xs font-medium text-muted-foreground">
                  <th className="px-3 py-2 font-medium">{t('members.colMember')}</th>
                  <th className="px-3 py-2 font-medium">{t('members.colEmail')}</th>
                  <th className="px-3 py-2 font-medium">
                    <span className="inline-flex items-center gap-1">
                      <span>{t('members.colStatus')}</span>
                      <InfoTip
                        content={t('members.statusTip')}
                        label={t('members.statusTipLabel')}
                      />
                    </span>
                  </th>
                  <th className="px-3 py-2 text-right font-medium">{t('members.colShare')}</th>
                  <th className="px-3 py-2 text-right font-medium">{t('members.colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {visibleMembers.map((m) => {
                  const isActive = m.status === 'active';
                  const isMe = Boolean(currentUserId && m.user_id === currentUserId);
                  const displayPct =
                    shareMode === 'equal'
                      ? (m.effective_share_pct ?? 0).toFixed(1)
                      : (draftPcts[m.user_id] ?? '0.0');

                  return (
                    <tr key={m.user_id} className="transition-colors hover:bg-secondary/65">
                      <td className="px-3 py-2.5 font-semibold text-foreground first:rounded-l-xl">
                        <div className="flex items-center gap-2.5">
                          <UserAvatar name={m.display_name} size="sm" />
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate">{m.display_name}</span>
                            {m.role === 'admin' && (
                              <Badge variant="secondary" size="xs" className="shrink-0">
                                {t('members.managerBadge')}
                              </Badge>
                            )}
                            {isMe && (
                              <span className="shrink-0 whitespace-pre text-xs font-normal text-muted-foreground">
                                {t('members.meSuffix')}
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        {m.google_email ? (
                          <span className="mono text-xs text-muted-foreground">
                            {m.google_email}
                          </span>
                        ) : (
                          <Badge variant="warning">{t('members.emailUnbound')}</Badge>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <Badge variant={isActive ? 'success' : 'muted'}>
                          {memberStatusLabel(m)}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {shareMode === 'custom' && isActive ? (
                          <div className="inline-flex justify-end">
                            <NumberInput
                              value={draftPcts[m.user_id] ?? '0'}
                              onChange={(val) =>
                                setDraftPcts((prev) => ({
                                  ...prev,
                                  [m.user_id]: val,
                                }))
                              }
                              min={0}
                              max={100}
                              step={0.1}
                              suffix="%"
                              compact
                              className="w-24 bg-background dark:bg-secondary/80"
                              ariaLabel={t('members.shareAria', { name: m.display_name })}
                            />
                          </div>
                        ) : (
                          <span className="tnum font-medium text-foreground">{displayPct}%</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right last:rounded-r-xl">
                        <div className="inline-flex items-center justify-end gap-1">
                          {m.role !== 'admin' && (
                            <ActionIconButton
                              label={t('members.linkAria')}
                              onClick={() => void openLinkModal(m)}
                            >
                              <Link2 className="size-3.5" />
                            </ActionIconButton>
                          )}
                          <ActionIconButton
                            label={t('members.editAria')}
                            onClick={() => openEditMember(m)}
                          >
                            <Pencil className="size-3.5" />
                          </ActionIconButton>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {shareMode === 'custom' && (activeMembers.length > 0 || hasShareChanges) && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-secondary/55 px-4 py-3">
            {activeMembers.length > 0 ? (
              <div
                className={cn('text-sm', isCustomSumValid ? 'text-success' : 'text-destructive')}
              >
                {t('members.sumPrefix')}
                <strong className="tnum font-semibold">{draftSum.toFixed(1)}%</strong>
                {!isCustomSumValid && (
                  <span className="ml-1 text-xs">{t('members.sumMustBe100')}</span>
                )}
              </div>
            ) : (
              <span />
            )}
            <div className="flex flex-wrap items-center gap-2">
              {activeMembers.length > 0 && (
                <>
                  <Button type="button" variant="ghost" size="sm" onClick={applyEqualDraft}>
                    {t('members.equalize')}
                  </Button>
                  <Button type="button" variant="secondary" size="sm" onClick={normalizeDraftTo100}>
                    {t('members.normalize')}
                  </Button>
                </>
              )}
              <Button
                type="button"
                size="sm"
                onClick={saveCustomShares}
                disabled={shareBusy || !isCustomSumValid || !hasShareChanges}
              >
                {shareBusy ? t('members.saving') : t('members.saveShare')}
              </Button>
            </div>
          </div>
        )}

        {shareErr && (
          <div className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15">
            {shareErr}
          </div>
        )}
      </div>

      {/* Add Member Dialog */}
      <Dialog
        open={showAdd}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !addBusy) setShowAdd(false);
        }}
      >
        <DialogContent className="sm:max-w-115">
          <DialogHeader>
            <DialogTitle>{hasAdmin ? t('members.inviteTitle') : t('members.addTitle')}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleAddMember} className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <DialogBody className="flex flex-col gap-4">
              {hasAdmin && (
                <p className="rounded-xl bg-muted/60 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                  {t('members.inviteSeatsHint', { count: remainingInvites })}
                </p>
              )}

              {canLinkExisting && (
                <Tabs
                  value={effectiveAddMode}
                  onValueChange={(next) => {
                    if (next === 'new' || next === 'existing') {
                      handleAddModeChange(next);
                    }
                  }}
                >
                  <TabsList aria-label={t('members.addModeAria')} className="w-full">
                    <TabsTrigger value="new" className="flex-1">
                      {t('members.addModeNew')}
                    </TabsTrigger>
                    <TabsTrigger value="existing" className="flex-1">
                      {t('members.addModeExisting')}
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              )}

              {effectiveAddMode === 'existing' ? (
                <>
                  <div className="flex flex-col gap-1.5">
                    <span
                      id={addPersonLabelId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('members.selectPersonLabel')}
                    </span>
                    <SimpleSelect
                      value={selectedExistingPerson?.person_id ?? ''}
                      options={existingPersonOptions}
                      onValueChange={handleSelectExistingPerson}
                      ariaLabel={t('members.selectPersonAria')}
                      ariaLabelledBy={addPersonLabelId}
                      placeholder={t('members.selectPersonPlaceholder')}
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={addEmailId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('members.emailLabel')}
                    </label>
                    <Input
                      id={addEmailId}
                      type="email"
                      value={addEmail}
                      onChange={(e) => setAddEmail(e.target.value)}
                      placeholder="bob@gmail.com"
                    />
                    {selectedExistingFreeEmails.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <span className="text-xs text-muted-foreground">
                          {t('members.availableEmailsLabel')}
                        </span>
                        {selectedExistingFreeEmails.map((item) => {
                          const isSelected = addEmail.trim().toLowerCase() === item.email;
                          return (
                            <Button
                              key={item.email}
                              type="button"
                              size="xs"
                              variant={isSelected ? 'pill-toggle-active' : 'surface-chip'}
                              onClick={() => {
                                setAddEmail(item.email);
                                if (addErr) setAddErr(null);
                              }}
                            >
                              <span className="mono">{item.email}</span>
                            </Button>
                          );
                        })}
                      </div>
                    )}
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {t('members.existingEmailHint')}
                    </p>
                  </div>

                  <p className="rounded-xl bg-muted/60 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                    {t('members.existingLinkReuseNote')}
                  </p>
                </>
              ) : (
                <>
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={addNameId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('members.nameLabel')}
                    </label>
                    <Input
                      id={addNameId}
                      type="text"
                      value={addName}
                      onChange={(e) => setAddName(e.target.value)}
                      placeholder="Bob"
                      maxLength={32}
                      autoFocus
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={addEmailId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('members.emailLabel')}
                    </label>
                    <Input
                      id={addEmailId}
                      type="email"
                      value={addEmail}
                      onChange={(e) => setAddEmail(e.target.value)}
                      placeholder="bob@gmail.com"
                    />
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {t('members.emailHint')}
                    </p>
                  </div>
                  {!hasAdmin && (
                    <div className="flex items-start justify-between gap-3 rounded-xl bg-muted/60 px-3.5 py-3">
                      <div className="min-w-0 flex-1">
                        <label
                          htmlFor={addIsAdminId}
                          className="cursor-pointer text-sm font-medium text-foreground"
                        >
                          {t('members.setAsManager')}
                        </label>
                        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                          {mustAddAsAdmin
                            ? t('members.setAsManagerForcedHint')
                            : t('members.setAsManagerHint')}
                        </p>
                      </div>
                      <Switch
                        id={addIsAdminId}
                        size="sm"
                        checked={mustAddAsAdmin ? true : addIsAdmin}
                        disabled={mustAddAsAdmin}
                        onCheckedChange={(checked) =>
                          setAddIsAdmin(mustAddAsAdmin ? true : checked)
                        }
                        className="mt-0.5 shrink-0"
                      />
                    </div>
                  )}
                </>
              )}

              {addErr && (
                <div
                  role="alert"
                  className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15"
                >
                  {addErr}
                </div>
              )}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={addBusy}
                onClick={() => setShowAdd(false)}
              >
                {t('members.addCancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={
                  addBusy ||
                  (effectiveAddMode === 'existing'
                    ? !selectedExistingPerson || addEmail.trim().length === 0
                    : addName.trim().length === 0)
                }
              >
                {addBusy
                  ? t('members.addBusy')
                  : effectiveAddMode === 'existing'
                    ? t('members.addExistingSubmit')
                    : !hasAdmin && (mustAddAsAdmin || addIsAdmin)
                      ? t('members.addManagerSubmit')
                      : t('members.addAndLink')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Edit Member Dialog */}
      <Dialog
        open={Boolean(editing)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !editBusy) setEditing(null);
        }}
      >
        <DialogContent className="sm:max-w-115">
          <DialogHeader>
            <DialogTitle>{t('members.editTitle')}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={handleSaveMember}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <DialogBody className="flex flex-col gap-4">
              {editing?.role === 'admin' && (
                <div className="rounded-xl bg-muted/60 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                  {t('members.editManagerBanner')}
                </div>
              )}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={editNameId}
                  className="w-fit text-xs font-medium text-muted-foreground"
                >
                  {t('members.nameLabel')}
                </label>
                <Input
                  id={editNameId}
                  type="text"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  maxLength={32}
                  autoFocus
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={editEmailId}
                  className="w-fit text-xs font-medium text-muted-foreground"
                >
                  {t('members.emailLabel')}
                </label>
                <Input
                  id={editEmailId}
                  type="email"
                  value={editEmail}
                  onChange={(e) => setEditEmail(e.target.value)}
                  placeholder="member@gmail.com"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <span
                  id={editStatusLabelId}
                  className="w-fit text-xs font-medium text-muted-foreground"
                >
                  {t('members.statusLabel')}
                </span>
                <SimpleSelect
                  value={editStatus}
                  options={
                    editing?.role === 'admin'
                      ? [
                          { value: 'active', label: t('members.managerStatusActiveOption') },
                          {
                            value: 'paused',
                            label: t('members.managerStatusPausedOption'),
                            hint: t('members.managerStatusPausedHint'),
                          },
                        ]
                      : [
                          { value: 'active', label: t('members.statusActiveOption') },
                          {
                            value: 'paused',
                            label: t('memberStatus.paused'),
                            hint: t('members.statusPausedHint'),
                          },
                        ]
                  }
                  onValueChange={(val) => setEditStatus(val as MemberStatus)}
                  ariaLabel={t('members.statusAria')}
                  ariaLabelledBy={editStatusLabelId}
                />
              </div>
              {editing?.role === 'member' && !hasAdmin && (
                <div className="flex items-start justify-between gap-3 rounded-xl bg-muted/60 px-3.5 py-3">
                  <div className="min-w-0 flex-1">
                    <label
                      htmlFor={editIsAdminId}
                      className="cursor-pointer text-sm font-medium text-foreground"
                    >
                      {t('members.setAsManager')}
                    </label>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      {t('members.setAsManagerHint')}
                    </p>
                  </div>
                  <Switch
                    id={editIsAdminId}
                    size="sm"
                    checked={editIsAdmin}
                    onCheckedChange={setEditIsAdmin}
                    className="mt-0.5 shrink-0"
                  />
                </div>
              )}
              {editErr && (
                <div
                  role="alert"
                  className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15"
                >
                  {editErr}
                </div>
              )}
            </DialogBody>
            <DialogFooter className={editing?.role === 'admin' ? undefined : 'sm:justify-between'}>
              {editing?.role !== 'admin' && (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    if (editing) setDeletingMember(editing);
                  }}
                  disabled={editBusy}
                >
                  {t('members.remove')}
                </Button>
              )}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={editBusy}
                  onClick={() => setEditing(null)}
                >
                  {t('members.addCancel')}
                </Button>
                <Button type="submit" size="sm" disabled={editBusy || !hasEditChanges}>
                  {editBusy ? t('members.saving') : t('members.saveEdit')}
                </Button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Member Single Login Link Dialog */}
      <Dialog
        open={Boolean(linkModal)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !linkBusy) setLinkModal(null);
        }}
      >
        <DialogContent className="sm:max-w-130">
          <DialogHeader>
            <DialogTitle>
              {t('members.linkTitle', { name: linkModal?.member.display_name ?? '' })}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            <p className="text-sm leading-relaxed text-muted-foreground">
              {t('members.linkDescPre')}
              <strong className="text-foreground">{t('members.linkAmount')}</strong>
              {t('members.linkDescPost')}
            </p>
            <p className="rounded-xl bg-muted/60 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
              {t('members.linkGlobalScopeNote')}
            </p>

            {linkModal?.url ? (
              <div className="flex items-center justify-between gap-2 rounded-xl bg-muted py-2 pr-2 pl-3">
                <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                  {linkModal.url}
                </code>
                <CopyIconButton
                  text={linkModal.url}
                  label={t('members.linkCopyAria')}
                  variant="secondary"
                  size="icon-xs"
                  onCopied={(ok) =>
                    notify(ok ? t('members.linkCopiedToast') : t('members.copyFailedToast'))
                  }
                />
              </div>
            ) : (
              <div className="rounded-xl bg-muted/70 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                {linkModal?.member.has_web_link
                  ? t('members.linkHidden')
                  : t('members.linkDisabled')}
              </div>
            )}
          </DialogBody>
          <DialogFooter className="sm:justify-between">
            {linkModal?.member.has_web_link ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => {
                  if (linkModal) setRevokingLinkMember(linkModal.member);
                }}
                disabled={linkBusy}
              >
                {t('members.revokeLink')}
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => linkModal && handleRotateLink(linkModal.member)}
                disabled={linkBusy}
              >
                {linkBusy
                  ? t('members.processing')
                  : linkModal?.member.has_web_link
                    ? t('members.regenerateLink')
                    : t('members.generateLink')}
              </Button>
              <Button type="button" size="sm" onClick={() => setLinkModal(null)}>
                {t('members.done')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deletingMember)}
        title={t('members.removeConfirmTitle', { name: deletingMember?.display_name ?? '' })}
        description={t('members.removeConfirmDesc')}
        confirmLabel={t('members.removeConfirmBtn')}
        danger
        busy={editBusy}
        onConfirm={confirmDeleteMember}
        onCancel={() => setDeletingMember(null)}
      />

      <ConfirmDialog
        open={Boolean(revokingLinkMember)}
        title={t('members.revokeLinkConfirmTitle', {
          name: revokingLinkMember?.display_name ?? '',
        })}
        description={t('members.revokeLinkConfirmDesc')}
        confirmLabel={t('members.revokeLinkConfirmBtn')}
        danger
        busy={linkBusy}
        onConfirm={async () => {
          if (!revokingLinkMember) return;
          const target = revokingLinkMember;
          await handleRevokeLink(target);
          setRevokingLinkMember(null);
        }}
        onCancel={() => setRevokingLinkMember(null)}
      />
    </div>
  );
}
