import { useEffect, useState } from 'preact/hooks';
import { ApiError, hubApi } from '../api';
import type { GroupSummary, PlanTier } from '../types';
import { COMMON_TIMEZONES, PLAN_TIER_LABELS, PLAN_TIER_OPTIONS } from '../utils';

interface CreateGroupModalProps {
  onClose: () => void;
  onCreated: (group: GroupSummary) => void;
  notify: (msg: string) => void;
}

export function CreateGroupModal({ onClose, onCreated, notify }: CreateGroupModalProps) {
  const [name, setName] = useState('');
  const [planTier, setPlanTier] = useState<PlanTier>('ultra_20x');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [addSelf, setAddSelf] = useState(true);
  const [selfName, setSelfName] = useState('我');
  const [selfEmail, setSelfEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  async function handleSubmit(e: Event) {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setErr('请输入家庭组名称');
      return;
    }
    if (addSelf) {
      if (!selfName.trim()) {
        setErr('请输入你的成员昵称');
        return;
      }
      if (!selfEmail.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(selfEmail.trim())) {
        setErr('请输入有效的 Google 邮箱（用于 CLI 自动识别账号）');
        return;
      }
    }

    setBusy(true);
    setErr(null);
    try {
      const res = await hubApi.createGroup({
        name: cleanName,
        plan_tier: planTier,
        group_timezone: timezone,
        initial_member: addSelf
          ? { display_name: selfName.trim(), google_email: selfEmail.trim().toLowerCase() }
          : null,
      });
      notify(`已创建家庭组「${res.group.group_name}」`);
      onCreated(res.group);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : '创建家庭组失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <div class="modal-head">
          <h3>新建家庭组</h3>
          <button type="button" class="icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <form onSubmit={handleSubmit} class="modal-body">
          <div class="field">
            <label>家庭组名称</label>
            <input
              type="text"
              value={name}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
              placeholder="例如：我家的 Ultra"
              maxLength={64}
              autoFocus
            />
          </div>

          <div class="field-row">
            <div class="field">
              <label>订阅套餐</label>
              <select
                value={planTier}
                onChange={(e) => setPlanTier((e.target as HTMLSelectElement).value as PlanTier)}
              >
                {PLAN_TIER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <div class="field-hint">
                {PLAN_TIER_OPTIONS.find((o) => o.value === planTier)?.hint}，建完后可在组设置随时调整上限
              </div>
            </div>

            <div class="field">
              <label>统计时区</label>
              <select
                value={timezone}
                onChange={(e) => setTimezone((e.target as HTMLSelectElement).value)}
              >
                {COMMON_TIMEZONES.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div class="divider-line" />

          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={addSelf}
              onChange={(e) => setAddSelf((e.target as HTMLInputElement).checked)}
            />
            <span>同时将我加入为本组成员（方便直接绑定设备统计用量）</span>
          </label>

          {addSelf && (
            <div class="field-row">
              <div class="field">
                <label>我的昵称</label>
                <input
                  type="text"
                  value={selfName}
                  onInput={(e) => setSelfName((e.target as HTMLInputElement).value)}
                  placeholder="例如：Me"
                  maxLength={32}
                />
              </div>
              <div class="field">
                <label>Google 邮箱</label>
                <input
                  type="email"
                  value={selfEmail}
                  onInput={(e) => setSelfEmail((e.target as HTMLInputElement).value)}
                  placeholder="me@gmail.com"
                />
              </div>
            </div>
          )}

          {err && <div class="form-error">{err}</div>}

          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button type="submit" class="btn btn-primary" disabled={busy}>
              {busy ? '创建中...' : '创建家庭组'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface AdminGroupsViewProps {
  groups: GroupSummary[];
  activeGroupId: string | null;
  onEnterGroup: (groupId: string) => void;
  onOpenCreate: () => void;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

export function AdminGroupsView({
  groups,
  activeGroupId,
  onEnterGroup,
  onOpenCreate,
  onRefresh,
  notify,
}: AdminGroupsViewProps) {
  const [editing, setEditing] = useState<GroupSummary | null>(null);
  const [editName, setEditName] = useState('');
  const [editTier, setEditTier] = useState<PlanTier>('ultra_20x');
  const [editTz, setEditTz] = useState('Asia/Shanghai');
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);

  const [deleting, setDeleting] = useState<GroupSummary | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [archivingId, setArchivingId] = useState<string | null>(null);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setEditing(null);
        setDeleting(null);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  function openEdit(g: GroupSummary) {
    setEditing(g);
    setEditName(g.group_name);
    setEditTier(g.plan_tier);
    setEditTz(g.group_timezone || 'Asia/Shanghai');
    setEditErr(null);
  }

  const editTzOptions = COMMON_TIMEZONES.includes(editTz) ? COMMON_TIMEZONES : [editTz, ...COMMON_TIMEZONES];

  async function saveEdit(e: Event) {
    e.preventDefault();
    if (!editing) return;
    if (!editName.trim()) {
      setEditErr('家庭组名称不能为空');
      return;
    }
    setEditBusy(true);
    setEditErr(null);
    try {
      await hubApi.updateGroup(editing.group_id, {
        name: editName.trim(),
        plan_tier: editTier,
        group_timezone: editTz,
      });
      notify(`已更新「${editName.trim()}」`);
      setEditing(null);
      await onRefresh();
    } catch (err) {
      setEditErr(err instanceof ApiError ? err.message : '保存失败');
    } finally {
      setEditBusy(false);
    }
  }

  async function toggleArchive(g: GroupSummary) {
    const nextStatus = g.status === 'archived' ? 'active' : 'archived';
    if (
      nextStatus === 'archived' &&
      !window.confirm(`确定要归档「${g.group_name}」吗？归档后成员链接与设备上报将暂停，历史数据保留。`)
    ) {
      return;
    }
    setArchivingId(g.group_id);
    try {
      await hubApi.updateGroup(g.group_id, { status: nextStatus });
      notify(nextStatus === 'archived' ? `已归档「${g.group_name}」` : `已恢复「${g.group_name}」`);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '操作失败');
    } finally {
      setArchivingId(null);
    }
  }

  async function confirmDelete(e: Event) {
    e.preventDefault();
    if (!deleting || deleteConfirm.trim() !== deleting.group_name) return;
    setDeleteBusy(true);
    try {
      await hubApi.deleteGroup(deleting.group_id);
      notify(`已永久删除「${deleting.group_name}」`);
      setDeleting(null);
      setDeleteConfirm('');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '删除失败');
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div class="view-stage">
      <div class="page-head">
        <div>
          <h2 class="page-title">家庭组列表</h2>
          <p class="page-sub">管理当前 Hub 上托管的所有家庭组，随时新建、编辑或归档删除。</p>
        </div>
        {groups.length > 0 && (
          <button type="button" class="btn btn-primary" onClick={onOpenCreate}>
            + 新建家庭组
          </button>
        )}
      </div>

      {groups.length === 0 ? (
        <div class="empty-card">
          <h3>还没有任何家庭组</h3>
          <p>创建一个家庭组，添加成员的 Google 邮箱并分配配额份额，即可开始实时统计用量。</p>
          <button type="button" class="btn btn-primary" onClick={onOpenCreate}>
            + 创建第一个家庭组
          </button>
        </div>
      ) : (
        <div class="groups-grid">
          {groups.map((g) => {
            const isArchived = g.status === 'archived';
            const isCurrent = g.group_id === activeGroupId;
            return (
              <div key={g.group_id} class={`group-card${isArchived ? ' is-archived' : ''}`}>
                <div class="group-card-top">
                  <div class="group-card-title-row">
                    <span class="group-card-name">{g.group_name}</span>
                    <span class="pill pill-muted">{PLAN_TIER_LABELS[g.plan_tier] || g.plan_tier}</span>
                    {isArchived ? (
                      <span class="pill pill-warn">已归档</span>
                    ) : isCurrent ? (
                      <span class="pill pill-ok">当前选中</span>
                    ) : (
                      <span class="pill pill-subtle">运行中</span>
                    )}
                  </div>
                  <div class="group-card-meta">
                    <span>成员 {g.member_count} 人</span>
                    <span>·</span>
                    <span>设备 {g.device_count ?? 0} 台</span>
                    <span>·</span>
                    <span>{g.share_mode === 'custom' ? '自定义份额' : '自动均分'}</span>
                    <span>·</span>
                    <span>{g.group_timezone || 'Asia/Shanghai'}</span>
                  </div>
                </div>

                <div class="group-card-actions">
                  {!isArchived && (
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      onClick={() => onEnterGroup(g.group_id)}
                    >
                      进入看板
                    </button>
                  )}
                  <button type="button" class="btn btn-secondary btn-sm" onClick={() => openEdit(g)}>
                    编辑
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    disabled={archivingId === g.group_id}
                    onClick={() => toggleArchive(g)}
                  >
                    {archivingId === g.group_id ? '处理中...' : isArchived ? '恢复运行' : '归档'}
                  </button>
                  <button
                    type="button"
                    class="btn btn-danger-ghost btn-sm"
                    onClick={() => {
                      setDeleting(g);
                      setDeleteConfirm('');
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {editing && (
        <div class="modal-backdrop" onClick={() => setEditing(null)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>编辑家庭组</h3>
              <button type="button" class="icon-btn" onClick={() => setEditing(null)}>
                ×
              </button>
            </div>
            <form onSubmit={saveEdit} class="modal-body">
              <div class="field">
                <label>家庭组名称</label>
                <input
                  type="text"
                  value={editName}
                  onInput={(e) => setEditName((e.target as HTMLInputElement).value)}
                  maxLength={64}
                  autoFocus
                />
              </div>
              <div class="field-row">
                <div class="field">
                  <label>订阅套餐</label>
                  <select
                    value={editTier}
                    onChange={(e) => setEditTier((e.target as HTMLSelectElement).value as PlanTier)}
                  >
                    {PLAN_TIER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                    {editTier === 'custom' && <option value="custom">自定义档位</option>}
                  </select>
                </div>
                <div class="field">
                  <label>统计时区</label>
                  <select
                    value={editTz}
                    onChange={(e) => setEditTz((e.target as HTMLSelectElement).value)}
                  >
                    {editTzOptions.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {editErr && <div class="form-error">{editErr}</div>}
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" onClick={() => setEditing(null)}>
                  取消
                </button>
                <button type="submit" class="btn btn-primary" disabled={editBusy}>
                  {editBusy ? '保存中...' : '保存修改'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {deleting && (
        <div class="modal-backdrop" onClick={() => setDeleting(null)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>彻底删除家庭组</h3>
              <button type="button" class="icon-btn" onClick={() => setDeleting(null)}>
                ×
              </button>
            </div>
            <form onSubmit={confirmDelete} class="modal-body">
              <p class="danger-copy">
                此操作不可恢复，将永久清空「<strong>{deleting.group_name}</strong>」下的所有成员、设备和历史用量记录。
              </p>
              <div class="field">
                <label>请输入家庭组名称以确认删除：{deleting.group_name}</label>
                <input
                  type="text"
                  value={deleteConfirm}
                  onInput={(e) => setDeleteConfirm((e.target as HTMLInputElement).value)}
                  placeholder={deleting.group_name}
                  autoFocus
                />
              </div>
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" onClick={() => setDeleting(null)}>
                  取消
                </button>
                <button
                  type="submit"
                  class="btn btn-danger"
                  disabled={deleteBusy || deleteConfirm.trim() !== deleting.group_name}
                >
                  {deleteBusy ? '删除中...' : '确认永久删除'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
