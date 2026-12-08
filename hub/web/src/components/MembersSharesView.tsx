import { useEffect, useMemo, useState } from 'preact/hooks';
import { ApiError, hubApi } from '../api';
import type { GroupConfig, MemberRecord, MemberStatus, ShareMode } from '../types';
import { buildEnrollCommand, copyText, MEMBER_STATUS_LABELS } from '../utils';

interface MembersSharesViewProps {
  groupId: string;
  members: MemberRecord[];
  groupConfig: GroupConfig;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

export function MembersSharesView({
  groupId,
  members,
  groupConfig,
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
  const [addBusy, setAddBusy] = useState(false);
  const [addErr, setAddErr] = useState<string | null>(null);

  // Edit member modal
  const [editing, setEditing] = useState<MemberRecord | null>(null);
  const [editName, setEditName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editStatus, setEditStatus] = useState<MemberStatus>('active');
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);

  // Member link modal (single link)
  const [linkModal, setLinkModal] = useState<{ member: MemberRecord; url: string | null } | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);

  // Direct bind-device modal (for admin binding own machine without switching accounts)
  const [bindModal, setBindModal] = useState<{
    member: MemberRecord;
    code: string;
    expiresAt: string;
  } | null>(null);

  const visibleMembers = useMemo(
    () => members.filter((m) => m.status !== 'removed'),
    [members],
  );
  const activeMembers = useMemo(
    () => visibleMembers.filter((m) => m.status === 'active'),
    [visibleMembers],
  );

  // Close open modals on Escape
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setShowAdd(false);
        setEditing(null);
        setLinkModal(null);
        setBindModal(null);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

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

  function applyEqualDraft() {
    const n = activeMembers.length;
    if (n === 0) return;
    const base = Math.floor((1000 / n)) / 10;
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
        const pct = Math.round(((item.val / total) * 100) * 10) / 10;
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
          setShareErr(err instanceof ApiError ? err.message : '保存失败');
        } finally {
          setShareBusy(false);
        }
      }
    }
  }

  async function saveCustomShares() {
    if (!isCustomSumValid) {
      setShareErr(`活跃成员份额合计必须为 100.0%（当前为 ${draftSum.toFixed(1)}%）`);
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
      setShareErr(err instanceof ApiError ? err.message : '保存份额失败');
    } finally {
      setShareBusy(false);
    }
  }

  async function handleAddMember(e: Event) {
    e.preventDefault();
    const dn = addName.trim();
    const em = addEmail.trim().toLowerCase();
    if (!dn) {
      setAddErr('请输入成员昵称');
      return;
    }
    if (!em || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) {
      setAddErr('请输入有效的 Google 邮箱');
      return;
    }
    setAddBusy(true);
    setAddErr(null);
    try {
      // In custom mode, assign proportional 1/(N+1) share weight rather than 1.0 (which would grab 50%)
      const activeWeightSum = activeMembers.reduce((sum, m) => sum + (m.share_weight > 0 ? m.share_weight : 0), 0);
      const initialWeight =
        serverShareMode === 'custom' && activeMembers.length > 0 && activeWeightSum > 0
          ? Math.min(1.0, Math.max(0.01, Math.round((activeWeightSum / activeMembers.length) * 10000) / 10000))
          : 1.0;

      const res = await hubApi.createMember(groupId, {
        display_name: dn,
        google_email: em,
        status: 'active',
        share_weight: initialWeight,
        rotate_web_token: true,
      });
      // If group is in equal mode, automatically rebalance equal weights cleanly
      if (serverShareMode === 'equal') {
        await hubApi.saveGroupShares(groupId, { mode: 'equal' });
      }
      setShowAdd(false);
      setAddName('');
      setAddEmail('');
      await onRefresh();
      setLinkModal({ member: res.member, url: res.web_login_url });
      notify(
        serverShareMode === 'custom'
          ? `已添加成员「${dn}」（已按默认均分比例接入，可在下方微调自定义份额）`
          : `已添加成员「${dn}」`,
      );
    } catch (err) {
      setAddErr(err instanceof ApiError ? err.message : '添加成员失败');
    } finally {
      setAddBusy(false);
    }
  }

  function openEditMember(m: MemberRecord) {
    setEditing(m);
    setEditName(m.display_name);
    setEditEmail(m.google_email || '');
    setEditStatus(m.status);
    setEditErr(null);
  }

  async function handleSaveMember(e: Event) {
    e.preventDefault();
    if (!editing) return;
    const dn = editName.trim();
    const em = editEmail.trim().toLowerCase();
    if (!dn) {
      setEditErr('昵称不能为空');
      return;
    }
    if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) {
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
        status: editStatus,
      });
      if (statusChanged && serverShareMode === 'equal') {
        await hubApi.saveGroupShares(groupId, { mode: 'equal' });
      }
      notify(`已更新成员「${dn}」`);
      setEditing(null);
      await onRefresh();
    } catch (err) {
      setEditErr(err instanceof ApiError ? err.message : '保存失败');
    } finally {
      setEditBusy(false);
    }
  }

  async function handleDeleteMember(m: MemberRecord) {
    if (!window.confirm(`确定要移除成员「${m.display_name}」吗？其专属链接和设备权限将立即失效。`)) {
      return;
    }
    setEditBusy(true);
    setEditErr(null);
    try {
      await hubApi.deleteMember(groupId, m.user_id);
      notify(`已移除成员「${m.display_name}」`);
      setEditing(null);
      await onRefresh();
    } catch (err) {
      setEditErr(err instanceof ApiError ? err.message : '移除失败');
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
      notify(err instanceof ApiError ? err.message : '生成链接失败');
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
      notify(err instanceof ApiError ? err.message : '作废失败');
    } finally {
      setLinkBusy(false);
    }
  }

  async function handleDirectBind(m: MemberRecord) {
    try {
      const res = await hubApi.issueAdminEnrollCode(groupId, m.user_id, 10);
      setBindModal({
        member: m,
        code: res.enroll_code,
        expiresAt: res.enroll_code_expires_at,
      });
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '签发绑定码失败');
    }
  }

  return (
    <div class="view-stage">
      <div class="page-head">
        <div>
          <h2 class="page-title">成员与份额</h2>
          <p class="page-sub">
            为每位成员绑定 Google 邮箱并管理配额占比；发给家人仅需 1 个专属链接，成员可在看板内自助连接设备。
          </p>
        </div>
        <button type="button" class="btn btn-primary" onClick={() => setShowAdd(true)}>
          + 添加成员
        </button>
      </div>

      <div class="panel-card">
        <div class="share-mode-bar">
          <div class="share-mode-label">份额分配模式</div>
          <div class="seg-control">
            <button
              type="button"
              class={`seg-btn${shareMode === 'equal' ? ' is-active' : ''}`}
              onClick={() => switchShareMode('equal')}
              disabled={shareBusy}
            >
              自动均分（活跃成员平分 100%）
            </button>
            <button
              type="button"
              class={`seg-btn${shareMode === 'custom' ? ' is-active' : ''}`}
              onClick={() => switchShareMode('custom')}
              disabled={shareBusy}
            >
              自定义份额
            </button>
          </div>
        </div>

        {visibleMembers.length === 0 ? (
          <div class="empty-inline">
            <p>该家庭组还没有成员。点击右上角「+ 添加成员」添加家人或你自己。</p>
          </div>
        ) : (
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>成员</th>
                  <th>Google 邮箱</th>
                  <th>状态</th>
                  <th class="num">份额占比</th>
                  <th class="actions-col">操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleMembers.map((m) => {
                  const isActive = m.status === 'active';
                  const displayPct =
                    shareMode === 'equal'
                      ? (m.effective_share_pct ?? 0).toFixed(1)
                      : (draftPcts[m.user_id] ?? '0.0');

                  return (
                    <tr key={m.user_id}>
                      <td>
                        <div class="cell-primary">{m.display_name}</div>
                      </td>
                      <td>
                        {m.google_email ? (
                          <span class="mono cell-muted">{m.google_email}</span>
                        ) : (
                          <span class="pill pill-warn">未绑定邮箱</span>
                        )}
                      </td>
                      <td>
                        <span class={`pill ${isActive ? 'pill-ok' : 'pill-muted'}`}>
                          {MEMBER_STATUS_LABELS[m.status]}
                        </span>
                      </td>
                      <td class="num">
                        {shareMode === 'custom' && isActive ? (
                          <div class="pct-input-wrap">
                            <input
                              type="number"
                              min="0"
                              max="100"
                              step="0.1"
                              class="pct-input tnum"
                              value={draftPcts[m.user_id] ?? '0'}
                              onInput={(e) =>
                                setDraftPcts((prev) => ({
                                  ...prev,
                                  [m.user_id]: (e.target as HTMLInputElement).value,
                                }))
                              }
                            />
                            <span class="pct-unit">%</span>
                          </div>
                        ) : (
                          <span class="tnum">{displayPct}%</span>
                        )}
                      </td>
                      <td class="actions-col">
                        <div class="row-actions">
                          <button
                            type="button"
                            class="btn btn-secondary btn-xs"
                            onClick={() => openEditMember(m)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            class="btn btn-secondary btn-xs"
                            onClick={() => openLinkModal(m)}
                          >
                            专属链接
                          </button>
                          <button
                            type="button"
                            class="btn btn-ghost btn-xs"
                            onClick={() => handleDirectBind(m)}
                          >
                            绑定设备
                          </button>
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
          <div class="share-footer">
            <div class={`share-sum${isCustomSumValid ? ' is-ok' : ' is-bad'}`}>
              活跃成员合计：<strong class="tnum">{draftSum.toFixed(1)}%</strong>
              {!isCustomSumValid && <span class="share-sum-hint">（必须等于 100.0% 才能保存）</span>}
            </div>
            <div class="share-footer-actions">
              <button type="button" class="btn btn-ghost btn-sm" onClick={applyEqualDraft}>
                一键均分
              </button>
              <button type="button" class="btn btn-secondary btn-sm" onClick={normalizeDraftTo100}>
                按比例折算为 100%
              </button>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                onClick={saveCustomShares}
                disabled={shareBusy || !isCustomSumValid}
              >
                {shareBusy ? '保存中...' : '保存份额'}
              </button>
            </div>
          </div>
        )}
        {shareErr && <div class="form-error panel-error">{shareErr}</div>}
      </div>

      {/* Add Member Modal */}
      {showAdd && (
        <div class="modal-backdrop" onClick={() => setShowAdd(false)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>添加家庭成员</h3>
              <button type="button" class="icon-btn" onClick={() => setShowAdd(false)}>
                ×
              </button>
            </div>
            <form onSubmit={handleAddMember} class="modal-body">
              <div class="field">
                <label>成员昵称</label>
                <input
                  type="text"
                  value={addName}
                  onInput={(e) => setAddName((e.target as HTMLInputElement).value)}
                  placeholder="例如：Bob"
                  maxLength={32}
                  autoFocus
                />
              </div>
              <div class="field">
                <label>Google 邮箱</label>
                <input
                  type="email"
                  value={addEmail}
                  onInput={(e) => setAddEmail((e.target as HTMLInputElement).value)}
                  placeholder="bob@gmail.com"
                />
                <div class="field-hint">
                  成员在电脑上运行 CLI 绑定后，将自动锁定并只采集此 Google 邮箱的用量，忽略其个人账号。
                </div>
              </div>
              {addErr && <div class="form-error">{addErr}</div>}
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" onClick={() => setShowAdd(false)}>
                  取消
                </button>
                <button type="submit" class="btn btn-primary" disabled={addBusy}>
                  {addBusy ? '添加中...' : '添加并生成专属链接'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Member Modal */}
      {editing && (
        <div class="modal-backdrop" onClick={() => setEditing(null)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>编辑成员</h3>
              <button type="button" class="icon-btn" onClick={() => setEditing(null)}>
                ×
              </button>
            </div>
            <form onSubmit={handleSaveMember} class="modal-body">
              <div class="field">
                <label>成员昵称</label>
                <input
                  type="text"
                  value={editName}
                  onInput={(e) => setEditName((e.target as HTMLInputElement).value)}
                  maxLength={32}
                  autoFocus
                />
              </div>
              <div class="field">
                <label>Google 邮箱</label>
                <input
                  type="email"
                  value={editEmail}
                  onInput={(e) => setEditEmail((e.target as HTMLInputElement).value)}
                  placeholder="member@gmail.com"
                />
              </div>
              <div class="field">
                <label>配额状态</label>
                <select
                  value={editStatus}
                  onChange={(e) => setEditStatus((e.target as HTMLSelectElement).value as MemberStatus)}
                >
                  <option value="active">正常（参与配额分配）</option>
                  <option value="paused">暂停份额（保留成员与查看权限，本周期份额为 0%）</option>
                </select>
              </div>
              {editErr && <div class="form-error">{editErr}</div>}
              <div class="modal-actions modal-actions-split">
                <button
                  type="button"
                  class="btn btn-danger-ghost"
                  onClick={() => handleDeleteMember(editing)}
                  disabled={editBusy}
                >
                  移除该成员
                </button>
                <div class="modal-actions-right">
                  <button type="button" class="btn btn-ghost" onClick={() => setEditing(null)}>
                    取消
                  </button>
                  <button type="submit" class="btn btn-primary" disabled={editBusy}>
                    {editBusy ? '保存中...' : '保存修改'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Member Single Login Link Modal */}
      {linkModal && (
        <div class="modal-backdrop" onClick={() => setLinkModal(null)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>{linkModal.member.display_name} 的专属链接</h3>
              <button type="button" class="icon-btn" onClick={() => setLinkModal(null)}>
                ×
              </button>
            </div>
            <div class="modal-body">
              <p class="modal-desc">
                发给成员这 <strong>1 个链接</strong>即可。打开后自动免密进入看板，可在「我的设备」里自助绑定电脑设备。
              </p>

              {linkModal.url ? (
                <div class="code-box">
                  <code class="mono">{linkModal.url}</code>
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    onClick={async () => {
                      const ok = await copyText(linkModal.url!);
                      notify(ok ? '已复制成员专属链接' : '复制失败，请手动选中复制');
                    }}
                  >
                    复制链接
                  </button>
                </div>
              ) : (
                <div class="info-banner">
                  {linkModal.member.has_web_link
                    ? '出于安全考虑，旧链接仅在生成当次完整显示。如需重新发送，请点击下方「重新生成链接」（旧链接将立即失效）。'
                    : '当前未启用专属链接，点击下方按钮立即生成。'}
                </div>
              )}

              <div class="modal-actions modal-actions-split">
                {linkModal.member.has_web_link ? (
                  <button
                    type="button"
                    class="btn btn-danger-ghost"
                    onClick={() => handleRevokeLink(linkModal.member)}
                    disabled={linkBusy}
                  >
                    作废链接
                  </button>
                ) : (
                  <span />
                )}
                <div class="modal-actions-right">
                  <button
                    type="button"
                    class="btn btn-secondary"
                    onClick={() => handleRotateLink(linkModal.member)}
                    disabled={linkBusy}
                  >
                    {linkBusy ? '处理中...' : linkModal.member.has_web_link ? '重新生成链接' : '生成链接'}
                  </button>
                  <button type="button" class="btn btn-primary" onClick={() => setLinkModal(null)}>
                    完成
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Direct Bind Device Modal */}
      {bindModal && (
        <div class="modal-backdrop" onClick={() => setBindModal(null)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>为「{bindModal.member.display_name}」绑定设备</h3>
              <button type="button" class="icon-btn" onClick={() => setBindModal(null)}>
                ×
              </button>
            </div>
            <div class="modal-body">
              <p class="modal-desc">
                在要统计用量的电脑终端运行下面这 1 条命令（10 分钟内有效，仅限使用一次）：
              </p>
              <div class="code-box">
                <code class="mono">{buildEnrollCommand(bindModal.code)}</code>
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  onClick={async () => {
                    const ok = await copyText(buildEnrollCommand(bindModal.code));
                    notify(ok ? '已复制绑定命令' : '复制失败，请手动选中复制');
                  }}
                >
                  复制命令
                </button>
              </div>
              <div class="field-hint">
                {bindModal.member.google_email
                  ? `CLI 将自动锁定该设备上登录的 ${bindModal.member.google_email}，自动忽略其他个人账号；同时加入多个家庭组时也不会冲突。`
                  : '建议先在「编辑」中为该成员填写 Google 邮箱，以便 CLI 自动匹配账号。'}
              </div>
              <div class="modal-actions">
                <button type="button" class="btn btn-primary" onClick={() => setBindModal(null)}>
                  完成
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
