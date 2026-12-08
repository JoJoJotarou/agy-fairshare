import { useEffect, useState } from 'preact/hooks';
import { ApiError, hubApi } from '../api';
import type { DeviceRecord, MemberRecord } from '../types';
import { buildEnrollCommand, copyText, formatRelativeTime } from '../utils';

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
  const [renameBusy, setRenameBusy] = useState(false);

  const [enrollModal, setEnrollModal] = useState<{
    code: string;
    email: string | null;
    memberName?: string;
  } | null>(null);
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [selectedMemberId, setSelectedMemberId] = useState<string>('');

  const memberNameById = new Map(members.map((m) => [m.user_id, m.display_name]));
  const activeMembers = members.filter((m) => m.status !== 'removed');
  const effectiveSelectedMemberId = activeMembers.some((m) => m.user_id === selectedMemberId)
    ? selectedMemberId
    : (activeMembers[0]?.user_id ?? '');
  const visibleDevices = showRevoked ? devices : devices.filter((d) => d.status === 'active');

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setRenaming(null);
        setEnrollModal(null);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  async function handleConnectDevice() {
    setEnrollBusy(true);
    try {
      if (mode === 'member') {
        const res = await hubApi.issueMyEnrollCode();
        setEnrollModal({ code: res.enroll_code, email: res.google_email });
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
        });
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '生成绑定命令失败');
    } finally {
      setEnrollBusy(false);
    }
  }

  async function handleSaveRename(e: Event) {
    e.preventDefault();
    if (!renaming || !renameVal.trim()) return;
    setRenameBusy(true);
    try {
      if (mode === 'member') {
        await hubApi.renameMyDevice(renaming.device_id, renameVal.trim());
      } else {
        await hubApi.renameAdminDevice(groupId, renaming.device_id, renameVal.trim());
      }
      notify('已修改设备名称');
      setRenaming(null);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '修改设备名称失败');
    } finally {
      setRenameBusy(false);
    }
  }

  async function handleRevoke(d: DeviceRecord) {
    const label = d.device_name || d.device_id;
    if (!window.confirm(`确定要解绑设备「${label}」吗？解绑后该电脑将立即停止上报。`)) {
      return;
    }
    try {
      if (mode === 'member') {
        await hubApi.revokeMyDevice(d.device_id);
      } else {
        await hubApi.revokeAdminDevice(groupId, d.device_id);
      }
      notify(`已解绑设备「${label}」`);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '解绑设备失败');
    }
  }

  return (
    <div class="view-stage">
      <div class="page-head">
        <div>
          <h2 class="page-title">{mode === 'member' ? '我的设备' : '设备管理'}</h2>
          <p class="page-sub">
            {mode === 'member'
              ? myGoogleEmail
                ? `绑定 Google 账号：${myGoogleEmail}。支持在多台电脑上同时安装并自动汇总用量。`
                : '在这里自助生成绑定命令，管理已连接的电脑设备。'
              : '查看家庭组内所有已连接设备的心跳状态，支持重命名、解绑或直接签发绑定命令。'}
          </p>
        </div>

        <div class="page-head-actions">
          {mode === 'admin' && activeMembers.length > 0 && (
            <select
              class="compact-select"
              value={effectiveSelectedMemberId}
              onChange={(e) => setSelectedMemberId((e.target as HTMLSelectElement).value)}
              aria-label="选择要绑定的成员"
            >
              {activeMembers.map((m) => (
                <option key={m.user_id} value={m.user_id}>
                  为 {m.display_name} 绑定
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            class="btn btn-primary"
            onClick={handleConnectDevice}
            disabled={enrollBusy || (mode === 'admin' && activeMembers.length === 0)}
          >
            {enrollBusy ? '生成中...' : '+ 连接新设备'}
          </button>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-toolbar">
          <span class="toolbar-meta">
            活跃设备 <strong>{devices.filter((d) => d.status === 'active').length}</strong> 台
          </span>
          <label class="checkbox-inline">
            <input
              type="checkbox"
              checked={showRevoked}
              onChange={(e) => setShowRevoked((e.target as HTMLInputElement).checked)}
            />
            <span>显示已解绑设备</span>
          </label>
        </div>

        {visibleDevices.length === 0 ? (
          <div class="empty-inline">
            <p>
              {mode === 'member'
                ? '尚未连接任何电脑。点击右上角「+ 连接新设备」获取 1 条终端命令即可完成绑定。'
                : '当前家庭组尚无活跃设备。'}
            </p>
          </div>
        ) : (
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>设备名称</th>
                  {mode === 'admin' && <th>所属成员</th>}
                  <th>系统 / 版本</th>
                  <th>最近同步</th>
                  <th>状态</th>
                  <th class="actions-col">操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleDevices.map((d) => (
                  <tr key={d.device_id}>
                    <td>
                      <div class="cell-primary">{d.device_name || d.device_id}</div>
                      {d.device_name && <div class="cell-sub mono">{d.device_id}</div>}
                    </td>
                    {mode === 'admin' && <td>{memberNameById.get(d.user_id) || d.user_id}</td>}
                    <td>
                      <span class="mono cell-muted">
                        {d.os} · v{d.agent_version}
                      </span>
                    </td>
                    <td>{formatRelativeTime(d.last_seen_at)}</td>
                    <td>
                      <span class={`pill ${d.status === 'active' ? 'pill-ok' : 'pill-muted'}`}>
                        {d.status === 'active' ? '在线' : '已解绑'}
                      </span>
                    </td>
                    <td class="actions-col">
                      <div class="row-actions">
                        <button
                          type="button"
                          class="btn btn-secondary btn-xs"
                          onClick={() => {
                            setRenaming(d);
                            setRenameVal(d.device_name || d.device_id);
                          }}
                        >
                          改名
                        </button>
                        {d.status === 'active' && (
                          <button
                            type="button"
                            class="btn btn-danger-ghost btn-xs"
                            onClick={() => handleRevoke(d)}
                          >
                            解绑
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Rename Device Modal */}
      {renaming && (
        <div class="modal-backdrop" onClick={() => setRenaming(null)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>修改设备名称</h3>
              <button type="button" class="icon-btn" onClick={() => setRenaming(null)}>
                ×
              </button>
            </div>
            <form onSubmit={handleSaveRename} class="modal-body">
              <div class="field">
                <label>设备备注名</label>
                <input
                  type="text"
                  value={renameVal}
                  onInput={(e) => setRenameVal((e.target as HTMLInputElement).value)}
                  maxLength={64}
                  autoFocus
                />
              </div>
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" onClick={() => setRenaming(null)}>
                  取消
                </button>
                <button type="submit" class="btn btn-primary" disabled={renameBusy || !renameVal.trim()}>
                  {renameBusy ? '保存中...' : '保存'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Connect New Device Modal */}
      {enrollModal && (
        <div class="modal-backdrop" onClick={() => setEnrollModal(null)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>
                {enrollModal.memberName
                  ? `为「${enrollModal.memberName}」连接设备`
                  : '连接设备'}
              </h3>
              <button type="button" class="icon-btn" onClick={() => setEnrollModal(null)}>
                ×
              </button>
            </div>
            <div class="modal-body">
              <p class="modal-desc">
                在要统计用量的电脑终端运行下面这 1 条命令（10 分钟内有效，仅限使用一次）：
              </p>
              <div class="code-box">
                <code class="mono">{buildEnrollCommand(enrollModal.code)}</code>
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  onClick={async () => {
                    const ok = await copyText(buildEnrollCommand(enrollModal.code));
                    notify(ok ? '已复制绑定命令' : '复制失败，请手动选中复制');
                  }}
                >
                  复制命令
                </button>
              </div>
              <div class="field-hint">
                {enrollModal.email
                  ? `CLI 将自动识别该设备上登录的 ${enrollModal.email}，自动忽略其他个人账号；同时加入其他家庭组时可在同一台电脑重复执行对方命令，互不冲突。`
                  : '绑定完成后执行 agy-fairshare run 即可自动同步用量。'}
              </div>
              <div class="modal-actions">
                <button type="button" class="btn btn-primary" onClick={() => setEnrollModal(null)}>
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
