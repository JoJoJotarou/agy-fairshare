import type {
  AdminOverview,
  BreakdownRange,
  BreakdownResponse,
  DashboardResponse,
  DeviceRecord,
  GroupConfig,
  GroupsListResponse,
  GroupStatus,
  GroupSummary,
  MemberRecord,
  MemberRole,
  MemberStatus,
  ModelRates,
  NotifyResult,
  PlanTier,
  PoolId,
  RecentEventsResponse,
  ShareMode,
  WindowType,
} from '@agy-fairshare/shared';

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
      throw new ApiError(
        res.status,
        body.error || 'http_error',
        body.message || `HTTP ${res.status}`,
      );
    }
    throw new ApiError(res.status, 'http_error', res.statusText || `HTTP ${res.status}`);
  }
  if (!ct.includes('application/json')) {
    throw new ApiError(502, 'non_json', 'Non-JSON response from backend');
  }
  return res.json() as Promise<T>;
}

export const hubApi = {
  // Auth
  loginWithToken: (token: string) =>
    requestJson<{ user_id: string | null; role: MemberRole; expires_at: string }>(
      '/v1/auth/session',
      { method: 'POST', body: JSON.stringify({ token }) },
    ),

  logout: () => requestJson<void>('/v1/auth/session', { method: 'DELETE' }),

  // Groups
  listGroups: (includeArchived = false) =>
    requestJson<GroupsListResponse>(
      includeArchived ? '/v1/groups?include_archived=1' : '/v1/groups',
    ),

  createGroup: (payload: {
    name: string;
    plan_tier: PlanTier;
    group_timezone?: string;
    initial_member: {
      display_name: string;
      google_email?: string | null;
      role?: 'admin';
      status?: 'active' | 'paused';
    };
  }) =>
    requestJson<{ group: GroupSummary }>('/v1/admin/groups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateGroup: (
    groupId: string,
    payload: {
      name?: string;
      plan_tier?: PlanTier;
      status?: GroupStatus;
      group_timezone?: string;
      share_mode?: ShareMode;
      retention_days?: number;
      fairness?: Partial<GroupConfig['fairness']>;
      notifiers?: GroupConfig['notifiers'];
    },
  ) =>
    requestJson<{ group: GroupSummary; group_config: GroupConfig }>(
      `/v1/admin/groups/${encodeURIComponent(groupId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),

  deleteGroup: (groupId: string) =>
    requestJson<void>(`/v1/admin/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' }),

  // Dashboard & Breakdown
  getDashboard: (groupId: string) =>
    requestJson<DashboardResponse>(`/v1/dashboard?group_id=${encodeURIComponent(groupId)}`),

  getBreakdown: (groupId: string, range: BreakdownRange = '7d') =>
    requestJson<BreakdownResponse>(
      `/v1/breakdown?group_id=${encodeURIComponent(groupId)}&range=${encodeURIComponent(range)}`,
    ),

  getRecentEvents: (params: {
    groupId?: string;
    range?: BreakdownRange;
    limit?: number;
    cursor?: string;
    userId?: string;
    poolId?: PoolId;
  }) => {
    const qs = new URLSearchParams();
    if (params.groupId) qs.set('group_id', params.groupId);
    if (params.range) qs.set('range', params.range);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.userId) qs.set('user_id', params.userId);
    if (params.poolId) qs.set('pool_id', params.poolId);
    const query = qs.toString();
    return requestJson<RecentEventsResponse>(`/v1/events/recent${query ? `?${query}` : ''}`);
  },

  getAdminOverview: (groupId: string) =>
    requestJson<AdminOverview>(`/v1/admin/overview?group_id=${encodeURIComponent(groupId)}`),

  // Members & Shares
  createMember: (
    groupId: string,
    payload: {
      display_name: string;
      google_email?: string | null;
      role?: MemberRole;
      status?: MemberStatus;
      share_weight?: number;
      rotate_web_token?: boolean;
    },
  ) =>
    requestJson<{ member: MemberRecord; web_login_url: string | null }>(
      `/v1/admin/members?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  patchMember: (
    groupId: string,
    userId: string,
    payload: {
      display_name?: string;
      google_email?: string | null;
      role?: MemberRole;
      status?: MemberStatus;
      share_weight?: number;
    },
  ) =>
    requestJson<{ member: MemberRecord }>(
      `/v1/admin/members/${encodeURIComponent(userId)}?group_id=${encodeURIComponent(groupId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),

  deleteMember: (groupId: string, userId: string) =>
    requestJson<{ deleted: boolean; status: string }>(
      `/v1/admin/members/${encodeURIComponent(userId)}?group_id=${encodeURIComponent(groupId)}`,
      { method: 'DELETE' },
    ),

  saveGroupShares: (
    groupId: string,
    payload: { mode: ShareMode; shares?: Array<{ user_id: string; percent: number }> },
  ) =>
    requestJson<{ share_mode: ShareMode; members: MemberRecord[] }>(
      `/v1/admin/groups/${encodeURIComponent(groupId)}/shares`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),

  rotateMemberWebLink: (groupId: string, userId: string) =>
    requestJson<{ user_id: string; web_login_url: string }>(
      `/v1/admin/members/${encodeURIComponent(userId)}/web-link?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),

  revokeMemberWebLink: (groupId: string, userId: string) =>
    requestJson<void>(
      `/v1/admin/members/${encodeURIComponent(userId)}/web-link?group_id=${encodeURIComponent(groupId)}`,
      { method: 'DELETE' },
    ),

  issueAdminEnrollCode: (groupId: string, userId: string, ttlMinutes = 10) =>
    requestJson<{
      group_id: string;
      user_id: string;
      google_email: string | null;
      enroll_code: string;
      enroll_code_expires_at: string;
    }>(
      `/v1/admin/members/${encodeURIComponent(userId)}/enroll-code?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST', body: JSON.stringify({ ttl_minutes: ttlMinutes }) },
    ),

  // Admin Device CRUD
  renameAdminDevice: (groupId: string, deviceId: string, deviceName: string) =>
    requestJson<{ device_id: string; device_name: string }>(
      `/v1/admin/devices/${encodeURIComponent(deviceId)}?group_id=${encodeURIComponent(groupId)}`,
      { method: 'PATCH', body: JSON.stringify({ device_name: deviceName }) },
    ),

  revokeAdminDevice: (groupId: string, deviceId: string) =>
    requestJson<{ device_id: string; status: string }>(
      `/v1/admin/devices/${encodeURIComponent(deviceId)}/revoke?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),

  // Member Self-Service Device CRUD
  getMyDevices: () =>
    requestJson<{ devices: DeviceRecord[]; google_email: string | null }>('/v1/me/devices'),

  issueMyEnrollCode: () =>
    requestJson<{
      group_id: string;
      user_id: string;
      google_email: string | null;
      enroll_code: string;
      enroll_code_expires_at: string;
    }>('/v1/me/enroll-code', { method: 'POST' }),

  renameMyDevice: (deviceId: string, deviceName: string) =>
    requestJson<{ device_id: string; device_name: string }>(
      `/v1/me/devices/${encodeURIComponent(deviceId)}`,
      { method: 'PATCH', body: JSON.stringify({ device_name: deviceName }) },
    ),

  revokeMyDevice: (deviceId: string) =>
    requestJson<{ device_id: string; status: string }>(
      `/v1/me/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE' },
    ),

  // Windows & Notifications
  overrideWindowCap: (groupId: string, poolId: PoolId, windowType: WindowType, capUsd: number) =>
    requestJson<{ window: unknown; state_version: number }>(
      `/v1/admin/windows/override?group_id=${encodeURIComponent(groupId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ pool_id: poolId, window_type: windowType, cap_usd: capUsd }),
      },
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
    requestJson<{ results: NotifyResult[] }>(
      `/v1/admin/notify-test?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
    ),

  // Group Model Rates
  getGroupRates: (groupId: string) =>
    requestJson<{ model_rates: ModelRates }>(
      `/v1/admin/rates?group_id=${encodeURIComponent(groupId)}`,
    ),

  updateGroupRates: (groupId: string, modelRates: ModelRates) =>
    requestJson<{ updated_at: string; state_version: number }>(
      `/v1/admin/rates?group_id=${encodeURIComponent(groupId)}`,
      { method: 'PUT', body: JSON.stringify(modelRates) },
    ),
};
