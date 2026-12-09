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
import { cn } from '@/lib/utils';
import type { GroupConfig, MemberRecord, MemberStatus, ShareMode } from '@/types';
import { EMAIL_RE, MEMBER_STATUS_LABELS } from '@/utils';

interface MembersSharesViewProps {
  groupId: string;
  members: MemberRecord[];
  groupConfig: GroupConfig;
  currentUserId?: string | null;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

export function MembersSharesView({
  groupId,
  members,
  groupConfig,
  currentUserId,
  onRefresh,
  notify,
}: MembersSharesViewProps) {
  const serverShareMode: ShareMode = groupConfig.share_mode === 'custom' ? 'custom' : 'equal';
  const [shareMode, setShareMode] = useState<ShareMode>(serverShareMode);
  const [draftPcts, setDraftPcts] = useState<Record<string, string>>({});
  const [shareBusy, setShareBusy] = useState(false);
  const [shareErr, setShareErr] = useState<string | null>(null);

  // Add member modal
  const [showAdd, setShowAdd] = useState(false);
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

  const addNameId = useId();
  const addEmailId = useId();
  const addIsAdminId = useId();
  const editNameId = useId();
  const editEmailId = useId();
  const editStatusId = useId();
  const editIsAdminId = useId();

  const visibleMembers = useMemo(() => members.filter((m) => m.status !== 'removed'), [members]);
  const activeMembers = useMemo(
    () => visibleMembers.filter((m) => m.status === 'active'),
    [visibleMembers],
  );

  // Sync draft percentages whenever members or server share mode changes
  useEffect(() => {
    setShareMode(serverShareMode);
    const next: Record<string, string> = {};
    for (const m of visibleMembers) {
      if (m.status !== 'active') {
        next[m.user_id] = '0';
      } else {
        const eff = m.effective_share_pct ?? 0;
        next[m.user_id] = eff.toFixed(1);
      }
    }
    setDraftPcts(next);
    setShareErr(null);
  }, [members, serverShareMode]);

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

  const hasEditChanges = Boolean(
    editing &&
    (editName.trim() !== editing.display_name.trim() ||
      editEmail.trim().toLowerCase() !== (editing.google_email ?? '').trim().toLowerCase() ||
      editStatus !== editing.status ||
      editIsAdmin !== (editing.role === 'admin')),
  );

  function applyEqualDraft() {
    const n = activeMembers.length;
    if (n === 0) return;
    const base = Math.floor(1000 / n) / 10;
    const next: Record<string, string> = {};
    let rem = 100;
    activeMembers.forEach((m, idx) => {
      if (idx === n - 1) {
        next[m.user_id] = Math.max(0, Math.round(rem * 10) / 10).toFixed(1);
      } else {
        next[m.user_id] = base.toFixed(1);
        rem -= base;
      }
    });
    for (const m of visibleMembers) {
      if (m.status !== 'active') next[m.user_id] = '0';
    }
    setDraftPcts(next);
    setShareErr(null);
  }

  function normalizeDraftTo100() {
    if (activeMembers.length === 0) return;
    let total = 0;
    const vals = activeMembers.map((m) => {
      const v = Math.max(0, Number(draftPcts[m.user_id] ?? 0));
      const clean = Number.isFinite(v) ? v : 0;
      total += clean;
      return { uid: m.user_id, val: clean };
    });
    if (total <= 0) {
      applyEqualDraft();
      return;
    }
    const next: Record<string, string> = {};
    let rem = 100;
    vals.forEach((item, idx) => {
      if (idx === vals.length - 1) {
        next[item.uid] = Math.max(0, Math.round(rem * 10) / 10).toFixed(1);
      } else {
        const pct = Math.round((item.val / total) * 100 * 10) / 10;
        next[item.uid] = pct.toFixed(1);
        rem -= pct;
      }
    });
    for (const m of visibleMembers) {
      if (m.status !== 'active') next[m.user_id] = '0';
    }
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
          notify('已切换为自动均分模式');
          await onRefresh();
        } catch (err) {
          setShareMode(serverShareMode);
          setShareErr(err instanceof ApiError ? err.message : '保存失败，请检查网络后重试');
        } finally {
          setShareBusy(false);
        }
      }
    }
  }

  async function saveCustomShares() {
    if (!isCustomSumValid) {
      setShareErr(`活跃成员合计必须为 100.0%（当前为 ${draftSum.toFixed(1)}%）`);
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
      notify('已保存自定义份额分配');
      await onRefresh();
    } catch (err) {
      setShareErr(err instanceof ApiError ? err.message : '保存份额失败，请检查网络后重试');
    } finally {
      setShareBusy(false);
    }
  }

  async function handleAddMember(e: FormEvent) {
    e.preventDefault();
    const dn = addName.trim();
    const em = addEmail.trim().toLowerCase();
    if (!dn) {
      setAddErr('请输入成员昵称');
      return;
    }
    if (!em || !EMAIL_RE.test(em)) {
      setAddErr('请输入有效的 Google 邮箱');
      return;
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

      const res = await hubApi.createMember(groupId, {
        display_name: dn,
        google_email: em,
        role: addIsAdmin ? 'admin' : 'member',
        status: 'active',
        share_weight: initialWeight,
        rotate_web_token: !addIsAdmin,
      });
      // If group is in equal mode, automatically rebalance equal weights cleanly
      if (serverShareMode === 'equal') {
        await hubApi.saveGroupShares(groupId, { mode: 'equal' });
      }
      setShowAdd(false);
      setAddName('');
      setAddEmail('');
      setAddIsAdmin(false);
      await onRefresh();
      if (!addIsAdmin && res.web_login_url) {
        setLinkModal({ member: res.member, url: res.web_login_url });
      }
      notify(
        serverShareMode === 'custom'
          ? `已添加成员「${dn}」（已按默认均分比例接入，可在下方微调自定义份额）`
          : `已添加成员「${dn}」`,
      );
    } catch (err) {
      setAddErr(err instanceof ApiError ? err.message : '添加成员失败，请检查网络后重试');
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
      setEditErr('昵称不能为空');
      return;
    }
    if (em && !EMAIL_RE.test(em)) {
      setEditErr('Google 邮箱格式不正确');
      return;
    }
    setEditBusy(true);
    setEditErr(null);
    try {
      const statusChanged = editing.status !== editStatus;
      await hubApi.patchMember(groupId, editing.user_id, {
        display_name: dn,
        google_email: em || null,
        role: editIsAdmin ? 'admin' : 'member',
        status: editStatus,
      });
      if (statusChanged && serverShareMode === 'equal') {
        await hubApi.saveGroupShares(groupId, { mode: 'equal' });
      }
      notify(`已更新成员「${dn}」`);
      setEditing(null);
      await onRefresh();
    } catch (err) {
      setEditErr(err instanceof ApiError ? err.message : '保存失败，请检查网络后重试');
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
      notify(`已移除成员「${m.display_name}」`);
      setDeletingMember(null);
      setEditing(null);
      await onRefresh();
    } catch (err) {
      setEditErr(err instanceof ApiError ? err.message : '移除失败，请稍后重试');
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
      notify('已生成新的专属登录链接，旧链接已自动作废');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '生成链接失败，请稍后重试');
    } finally {
      setLinkBusy(false);
    }
  }

  async function handleRevokeLink(m: MemberRecord) {
    setLinkBusy(true);
    try {
      await hubApi.revokeMemberWebLink(groupId, m.user_id);
      setLinkModal({ member: { ...m, has_web_link: false }, url: null });
      notify('已作废该成员的专属登录链接');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '作废链接失败，请稍后重试');
    } finally {
      setLinkBusy(false);
    }
  }

  function openAddModal() {
    setAddName('');
    setAddEmail('');
    setAddIsAdmin(false);
    setAddErr(null);
    setShowAdd(true);
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-foreground">成员与份额</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            为每位成员绑定 Google 邮箱并管理配额占比；发给家人仅需 1
            个专属链接，成员可在看板内自助连接设备。
          </p>
        </div>
        <Button type="button" size="sm" onClick={openAddModal}>
          + 添加成员
        </Button>
      </div>

      <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm font-medium text-foreground">份额分配模式</span>
          <Tabs
            value={shareMode}
            onValueChange={(v) => {
              if (!shareBusy) void switchShareMode(v as ShareMode);
            }}
          >
            <TabsList aria-label="份额分配模式" surface="card">
              <TabsTrigger value="equal" disabled={shareBusy}>
                自动均分（活跃成员平分 100%）
              </TabsTrigger>
              <TabsTrigger value="custom" disabled={shareBusy}>
                自定义份额
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {visibleMembers.length === 0 ? (
          <EmptyStateCard
            icon={<Users className="size-5" aria-hidden="true" />}
            title="该家庭组还没有成员"
            description="添加家庭成员的 Google 邮箱并分配份额，随后可分享专属链接或绑定设备。"
            action={
              <Button type="button" size="sm" onClick={openAddModal}>
                + 添加成员
              </Button>
            }
            className="rounded-xl border border-border bg-background"
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border bg-background">
            <table className="w-full min-w-170 border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">成员</th>
                  <th className="px-4 py-2.5 font-medium">Google 邮箱</th>
                  <th className="px-4 py-2.5 font-medium">
                    <span className="inline-flex items-center gap-1">
                      <span>状态</span>
                      <InfoTip
                        content="暂停份额：休假时临时暂停分配（份额置为 0%），不吊销权限；移出家庭组：立即吊销专属链接与设备，但本周期已用额度保留在物理总消耗中以防虚高。"
                        label="状态说明"
                      />
                    </span>
                  </th>
                  <th className="px-4 py-2.5 text-right font-medium">份额占比</th>
                  <th className="px-4 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visibleMembers.map((m) => {
                  const isActive = m.status === 'active';
                  const isMe = Boolean(currentUserId && m.user_id === currentUserId);
                  const displayPct =
                    shareMode === 'equal'
                      ? (m.effective_share_pct ?? 0).toFixed(1)
                      : (draftPcts[m.user_id] ?? '0.0');

                  return (
                    <tr key={m.user_id} className="transition-colors hover:bg-muted/40">
                      <td className="px-4 py-3 font-semibold text-foreground">
                        <div className="flex items-center gap-2.5">
                          <UserAvatar name={m.display_name} size="sm" />
                          <div className="flex min-w-0 items-center">
                            <span className="truncate">{m.display_name}</span>
                            {isMe && (
                              <span className="shrink-0 text-xs font-normal text-muted-foreground">
                                （我）
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {m.google_email ? (
                          <span className="mono text-xs text-muted-foreground">
                            {m.google_email}
                          </span>
                        ) : (
                          <Badge variant="warning">未绑定邮箱</Badge>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant={isActive ? 'success' : 'muted'}>
                          {MEMBER_STATUS_LABELS[m.status]}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-right">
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
                              className="w-24"
                              ariaLabel={`${m.display_name} 份额占比`}
                            />
                          </div>
                        ) : (
                          <span className="tnum font-medium text-foreground">{displayPct}%</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          {m.role !== 'admin' && (
                            <ActionIconButton
                              label="专属链接"
                              onClick={() => void openLinkModal(m)}
                            >
                              <Link2 className="size-3.5" />
                            </ActionIconButton>
                          )}
                          <ActionIconButton label="编辑成员" onClick={() => openEditMember(m)}>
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

        {shareMode === 'custom' && activeMembers.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3.5">
            <div className={cn('text-sm', isCustomSumValid ? 'text-success' : 'text-destructive')}>
              活跃成员合计：<strong className="tnum font-semibold">{draftSum.toFixed(1)}%</strong>
              {!isCustomSumValid && (
                <span className="ml-1 text-xs">（必须等于 100.0% 才能保存）</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={applyEqualDraft}>
                一键均分
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={normalizeDraftTo100}>
                按比例折算为 100%
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={saveCustomShares}
                disabled={shareBusy || !isCustomSumValid || !hasShareChanges}
              >
                {shareBusy ? '保存中…' : '保存份额'}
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
            <DialogTitle>添加家庭成员</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleAddMember} className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <DialogBody className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label htmlFor={addNameId} className="text-xs font-medium text-muted-foreground">
                  成员昵称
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
                <label htmlFor={addEmailId} className="text-xs font-medium text-muted-foreground">
                  Google 邮箱
                </label>
                <Input
                  id={addEmailId}
                  type="email"
                  value={addEmail}
                  onChange={(e) => setAddEmail(e.target.value)}
                  placeholder="bob@gmail.com"
                />
                <p className="text-xs leading-relaxed text-muted-foreground">
                  成员在电脑上运行 CLI 绑定后，将自动锁定并只采集此 Google
                  邮箱的用量，忽略其个人账号。
                </p>
              </div>
              <div className="flex items-start justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <label htmlFor={addIsAdminId} className="text-sm font-medium text-foreground">
                    标记为我（管理员本组账号）
                  </label>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    开启后右上角与看板将以此成员显示你的个人配额
                  </p>
                </div>
                <Switch
                  id={addIsAdminId}
                  size="sm"
                  checked={addIsAdmin}
                  onCheckedChange={setAddIsAdmin}
                  className="mt-0.5 shrink-0"
                />
              </div>
              {addErr && (
                <div className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15">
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
                取消
              </Button>
              <Button type="submit" size="sm" disabled={addBusy || addName.trim().length === 0}>
                {addBusy ? '添加中…' : addIsAdmin ? '添加成员' : '添加并生成专属链接'}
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
            <DialogTitle>编辑成员</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={handleSaveMember}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <DialogBody className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label htmlFor={editNameId} className="text-xs font-medium text-muted-foreground">
                  成员昵称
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
                <label htmlFor={editEmailId} className="text-xs font-medium text-muted-foreground">
                  Google 邮箱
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
                <label htmlFor={editStatusId} className="text-xs font-medium text-muted-foreground">
                  配额状态
                </label>
                <SimpleSelect
                  id={editStatusId}
                  value={editStatus}
                  options={[
                    { value: 'active', label: '正常（参与配额分配）' },
                    {
                      value: 'paused',
                      label: '暂停份额',
                      hint: '保留成员与查看权限，本周期份额为 0%',
                    },
                  ]}
                  onValueChange={(val) => setEditStatus(val as MemberStatus)}
                  ariaLabel="配额状态"
                />
              </div>
              <div className="flex items-start justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <label htmlFor={editIsAdminId} className="text-sm font-medium text-foreground">
                    标记为我（管理员本组账号）
                  </label>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    开启后右上角与看板将以此成员显示你的个人配额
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
              {editErr && (
                <div className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15">
                  {editErr}
                </div>
              )}
            </DialogBody>
            <DialogFooter className="sm:justify-between">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => {
                  if (editing) setDeletingMember(editing);
                }}
                disabled={editBusy}
              >
                移除该成员
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={editBusy}
                  onClick={() => setEditing(null)}
                >
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={editBusy || !hasEditChanges}>
                  {editBusy ? '保存中…' : '保存修改'}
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
            <DialogTitle>{linkModal?.member.display_name} 的专属链接</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            <p className="text-sm leading-relaxed text-muted-foreground">
              发给成员这 <strong className="text-foreground">1 个链接</strong>
              即可。打开后自动免密进入看板，可在「我的设备」里自助绑定电脑设备。
            </p>

            {linkModal?.url ? (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-2 pr-2 pl-3">
                <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                  {linkModal.url}
                </code>
                <CopyIconButton
                  text={linkModal.url}
                  label="复制专属链接"
                  variant="secondary"
                  size="icon-xs"
                  onCopied={(ok) => notify(ok ? '已复制成员专属链接' : '复制失败，请手动选中复制')}
                />
              </div>
            ) : (
              <div className="rounded-xl border border-border bg-muted/70 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                {linkModal?.member.has_web_link
                  ? '出于安全考虑，旧链接仅在生成当次完整显示。如需重新发送，请点击下方「重新生成链接」（旧链接将立即失效）。'
                  : '当前未启用专属链接，点击下方按钮立即生成。'}
              </div>
            )}
          </DialogBody>
          <DialogFooter className="sm:justify-between">
            {linkModal?.member.has_web_link ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => linkModal && handleRevokeLink(linkModal.member)}
                disabled={linkBusy}
              >
                作废链接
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
                  ? '处理中…'
                  : linkModal?.member.has_web_link
                    ? '重新生成链接'
                    : '生成链接'}
              </Button>
              <Button type="button" size="sm" onClick={() => setLinkModal(null)}>
                完成
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deletingMember)}
        title={`移除成员「${deletingMember?.display_name ?? ''}」？`}
        description="移除后其专属链接和设备权限将立即失效，本周期已用额度保留在全池总消耗中。"
        confirmLabel="移除成员"
        danger
        busy={editBusy}
        onConfirm={confirmDeleteMember}
        onCancel={() => setDeletingMember(null)}
      />
    </div>
  );
}
