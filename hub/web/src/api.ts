import type { AdminOverview, BreakdownResponse, GroupSummary, LocalStateCache, PoolId, WindowType } from './types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: 'http_error', message: res.statusText }));
    throw new Error(body.message || `HTTP ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const hubApi = {
  listGroups: () => requestJson<{ groups: GroupSummary[] }>('/v1/groups'),

  getState: (groupId: string, userId?: string) => {
    const q = new URLSearchParams({ group_id: groupId });
    if (userId) q.set('user_id', userId);
    return requestJson<LocalStateCache>(`/v1/state?${q.toString()}`);
  },

  getBreakdown: (groupId: string) =>
    requestJson<BreakdownResponse>(`/v1/breakdown?group_id=${encodeURIComponent(groupId)}`),

  loginWithToken: (token: string) =>
    requestJson<{ user_id: string; role: 'admin' | 'member'; expires_at: string }>('/v1/auth/session', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  logout: () => requestJson<void>('/v1/auth/session', { method: 'DELETE' }),

  getAdminOverview: (groupId: string) =>
    requestJson<AdminOverview>(`/v1/admin/overview?group_id=${encodeURIComponent(groupId)}`),

  saveMember: (groupId: string, payload: Record<string, unknown>) =>
    requestJson<{ member: unknown; enroll_code: string | null; web_login_url: string | null }>(
      `/v1/admin/members?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  revokeDevice: (groupId: string, deviceId: string) =>
    requestJson<{ device_id: string; status: string }>(
      `/v1/admin/devices/${encodeURIComponent(deviceId)}/revoke?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),

  updateConfig: (groupId: string, payload: Record<string, unknown>) =>
    requestJson<{ updated_at: string; state_version: number }>(
      `/v1/admin/config?group_id=${encodeURIComponent(groupId)}`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),

  overrideWindow: (
    groupId: string,
    payload: {
      pool_id: PoolId;
      window_type: WindowType;
      cap_usd?: number;
      reset_accounting_now?: boolean;
      trigger_auto_recalibrate?: boolean;
    },
  ) =>
    requestJson<{ window: unknown; state_version: number }>(
      `/v1/admin/windows/override?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  testNotify: (groupId: string) =>
    requestJson<{ results: Array<{ channel: string; ok: boolean; error: string | null }> }>(
      `/v1/admin/notify-test?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),
};
