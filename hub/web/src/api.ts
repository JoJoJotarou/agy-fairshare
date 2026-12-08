import type {
  AdminOverview,
  BreakdownResponse,
  DashboardResponse,
  GroupSummary,
  LocalStateCache,
  MemberRole,
  MemberStatus,
  ModelRates,
  PoolId,
  WindowType,
} from './types';

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') || '';
  if (!res.ok) {
    if (ct.includes('application/json')) {
      const body = await res.json().catch(() => ({ error: 'http_error', message: res.statusText }));
      throw new ApiError(res.status, body.error || 'http_error', body.message || `HTTP ${res.status}`);
    }
    throw new ApiError(res.status, 'http_error', res.statusText || `HTTP ${res.status}`);
  }
  if (!ct.includes('application/json')) {
    throw new ApiError(502, 'non_json', 'Non-JSON response from backend');
  }
  return res.json() as Promise<T>;
}

export const hubApi = {
  listGroups: () => requestJson<{ groups: GroupSummary[]; is_operator?: boolean }>('/v1/groups'),

  createGroup: (payload: { group_id: string; name: string; plan_tier: GroupSummary['plan_tier'] }) =>
    requestJson<{ group: { group_id: string; name: string; plan_tier: GroupSummary['plan_tier'] } }>(
      '/v1/admin/groups',
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  getDashboard: (groupId: string) =>
    requestJson<DashboardResponse>(`/v1/dashboard?group_id=${encodeURIComponent(groupId)}`),

  getState: (groupId: string, userId?: string) => {
    const q = new URLSearchParams({ group_id: groupId });
    if (userId) q.set('user_id', userId);
    return requestJson<LocalStateCache>(`/v1/state?${q.toString()}`);
  },

  getBreakdown: (groupId: string) =>
    requestJson<BreakdownResponse>(`/v1/breakdown?group_id=${encodeURIComponent(groupId)}`),

  loginWithToken: (token: string) =>
    requestJson<{ group_id: string | null; user_id: string; role: MemberRole; expires_at: string }>(
      '/v1/auth/session',
      {
        method: 'POST',
        body: JSON.stringify({ token }),
      },
    ),

  logout: () => requestJson<void>('/v1/auth/session', { method: 'DELETE' }),

  getAdminOverview: (groupId: string) =>
    requestJson<AdminOverview>(`/v1/admin/overview?group_id=${encodeURIComponent(groupId)}`),

  createMember: (
    groupId: string,
    payload: {
      user_id: string;
      display_name: string;
      role: MemberRole;
      status: MemberStatus;
      share_weight: number;
      issue_enroll_code?: boolean;
      rotate_web_token?: boolean;
    },
  ) =>
    requestJson<{ member: unknown; enroll_code: string | null; web_login_url: string | null }>(
      `/v1/admin/members?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  patchMember: (
    groupId: string,
    userId: string,
    payload: { display_name?: string; role?: MemberRole; status?: MemberStatus; share_weight?: number },
  ) =>
    requestJson<{ member: unknown }>(
      `/v1/admin/members/${encodeURIComponent(userId)}?group_id=${encodeURIComponent(groupId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),

  issueEnrollCode: (groupId: string, userId: string, rotateWebToken = true) =>
    requestJson<{ enroll_code: string; web_login_url: string | null; expires_at: string }>(
      `/v1/admin/members/${encodeURIComponent(userId)}/enroll-code?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST', body: JSON.stringify({ rotate_web_token: rotateWebToken }) },
    ),

  revokeDevice: (groupId: string, deviceId: string) =>
    requestJson<{ device_id: string; status: string }>(
      `/v1/admin/devices/${encodeURIComponent(deviceId)}/revoke?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),

  updateRates: (groupId: string, modelRates: ModelRates) =>
    requestJson<{ updated_at: string; state_version: number }>(
      `/v1/admin/rates?group_id=${encodeURIComponent(groupId)}`,
      { method: 'PUT', body: JSON.stringify(modelRates) },
    ),

  resetWindow: (groupId: string, pool: PoolId, win: WindowType) =>
    requestJson<{ window: unknown; state_version: number }>(
      `/v1/admin/windows/${pool}/${win}/reset?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),

  recalibrateWindow: (groupId: string, pool: PoolId, win: WindowType) =>
    requestJson<{ window: unknown; state_version: number }>(
      `/v1/admin/windows/${pool}/${win}/recalibrate?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),

  testNotify: (groupId: string) =>
    requestJson<{ results: Array<{ channel: string; ok: boolean; error: string | null }> }>(
      `/v1/admin/notify/test?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),
};
