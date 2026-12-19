import type { AdminRatesResponse, AdminRatesSyncResponse } from '@agy-fairshare/shared';
import type {
  AdminCalibrationResponse,
  AdminOverview,
  BreakdownMode,
  BreakdownResponse,
  Calibration5hDetail,
  Calibration7dDetail,
  CalibrationCycleRecord,
  CalibrationDropAlert,
  CalibrationGaps,
  CalibrationPoint,
  CalibrationPriorSource,
  CalibrationQuietStatus,
  CalibrationSample,
  CreatePersonInput,
  CycleEndReason,
  DashboardResponse,
  DeviceRecord,
  GroupConfig,
  GroupsListResponse,
  GroupStatus,
  GroupSummary,
  LocalePreference,
  MemberRecord,
  MemberRole,
  MemberStatus,
  MeProfile,
  ModelRates,
  NotifyResult,
  PersonRecord,
  PersonsListResponse,
  PlanTier,
  PoolId,
  RecentEventsResponse,
  ShareMode,
  ThemePreference,
  UpdateMeProfileInput,
  UpdatePersonInput,
  UpdateWindowCapInput,
  UserPreferences,
  UserPreferencesPatch,
  WindowType,
} from '@agy-fairshare/shared/types';

export type {
  AdminCalibrationResponse,
  Calibration5hDetail,
  Calibration7dDetail,
  CalibrationCycleRecord,
  CalibrationDropAlert,
  CalibrationGaps,
  CalibrationPoint,
  CalibrationPriorSource,
  CalibrationQuietStatus,
  CalibrationSample,
  CycleEndReason,
  LocalePreference,
  ThemePreference,
  UpdateMeProfileInput,
  UpdateWindowCapInput,
  UserPreferences,
  UserPreferencesPatch,
};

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
    requestJson<{
      user_id: string | null;
      group_id?: string | null;
      role: MemberRole;
      expires_at: string;
    }>('/v1/auth/session', { method: 'POST', body: JSON.stringify({ token }) }),

  logout: () => requestJson<void>('/v1/auth/session', { method: 'DELETE' }),

  // Groups
  listGroups: (includeArchived = false, groupId?: string | null) => {
    const qs = new URLSearchParams();
    if (includeArchived) qs.set('include_archived', '1');
    if (groupId) qs.set('group_id', groupId);
    const query = qs.toString();
    return requestJson<GroupsListResponse>(`/v1/groups${query ? `?${query}` : ''}`);
  },

  createGroup: (payload: {
    name: string;
    plan_tier: PlanTier;
    initial_member: {
      display_name?: string;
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

  getBreakdown: (
    groupId: string,
    cycle = 0,
    opts?: { mode?: BreakdownMode; poolId?: PoolId | null },
  ) => {
    const qs = new URLSearchParams();
    qs.set('group_id', groupId);
    qs.set('cycle', String(cycle));
    if (opts?.mode === 'calendar') {
      qs.set('mode', 'calendar');
    } else if (opts?.poolId) {
      qs.set('pool_id', opts.poolId);
    }
    return requestJson<BreakdownResponse>(`/v1/breakdown?${qs.toString()}`);
  },

  getRecentEvents: (params: {
    groupId?: string;
    mode?: BreakdownMode;
    cycle?: number;
    limit?: number;
    cursor?: string;
    userId?: string;
    poolId?: PoolId;
  }) => {
    const qs = new URLSearchParams();
    if (params.groupId) qs.set('group_id', params.groupId);
    if (params.mode === 'calendar') qs.set('mode', 'calendar');
    if (params.cycle !== undefined) qs.set('cycle', String(params.cycle));
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.userId) qs.set('user_id', params.userId);
    if (params.poolId) qs.set('pool_id', params.poolId);
    const query = qs.toString();
    return requestJson<RecentEventsResponse>(`/v1/events/recent${query ? `?${query}` : ''}`);
  },

  getAdminOverview: (groupId: string) =>
    requestJson<AdminOverview>(`/v1/admin/overview?group_id=${encodeURIComponent(groupId)}`),

  getAdminCalibration: (groupId: string) =>
    requestJson<AdminCalibrationResponse>(
      `/v1/admin/calibration?group_id=${encodeURIComponent(groupId)}`,
    ),

  // Global People Directory (Operator)
  listPersons: () => requestJson<PersonsListResponse>('/v1/admin/persons'),

  createPerson: (payload: CreatePersonInput) =>
    requestJson<{ person: PersonRecord; web_login_url?: string | null }>('/v1/admin/persons', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updatePerson: (personId: string, payload: UpdatePersonInput) =>
    requestJson<{ person: PersonRecord; web_login_url?: string | null }>(
      `/v1/admin/persons/${encodeURIComponent(personId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),

  deletePerson: (personId: string) =>
    requestJson<void>(`/v1/admin/persons/${encodeURIComponent(personId)}`, {
      method: 'DELETE',
    }),

  // Members & Shares
  createMember: (
    groupId: string,
    payload: {
      person_id?: string | null;
      display_name?: string;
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
  getMyDevices: (groupId?: string | null) => {
    const query = groupId ? `?group_id=${encodeURIComponent(groupId)}` : '';
    return requestJson<{ devices: DeviceRecord[]; google_email: string | null }>(
      `/v1/me/devices${query}`,
    );
  },

  issueMyEnrollCode: (groupId?: string | null) => {
    const query = groupId ? `?group_id=${encodeURIComponent(groupId)}` : '';
    return requestJson<{
      group_id: string;
      user_id: string;
      google_email: string | null;
      enroll_code: string;
      enroll_code_expires_at: string;
    }>(`/v1/me/enroll-code${query}`, { method: 'POST' });
  },

  renameMyDevice: (deviceId: string, deviceName: string, groupId?: string | null) => {
    const query = groupId ? `?group_id=${encodeURIComponent(groupId)}` : '';
    return requestJson<{ device_id: string; device_name: string }>(
      `/v1/me/devices/${encodeURIComponent(deviceId)}${query}`,
      { method: 'PATCH', body: JSON.stringify({ device_name: deviceName }) },
    );
  },

  revokeMyDevice: (deviceId: string, groupId?: string | null) => {
    const query = groupId ? `?group_id=${encodeURIComponent(groupId)}` : '';
    return requestJson<{ device_id: string; status: string }>(
      `/v1/me/devices/${encodeURIComponent(deviceId)}${query}`,
      { method: 'DELETE' },
    );
  },

  // Self-Profile & Cross-Device Preferences
  getMyProfile: (groupId?: string | null) => {
    const query = groupId ? `?group_id=${encodeURIComponent(groupId)}` : '';
    return requestJson<MeProfile>(`/v1/me/profile${query}`);
  },

  updateMyProfile: (payload: UpdateMeProfileInput) =>
    requestJson<MeProfile>('/v1/me/profile', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  // Windows & Notifications
  updateWindowCap: (
    groupId: string,
    pool: PoolId,
    win: WindowType,
    payload: UpdateWindowCapInput,
  ) =>
    requestJson<{ window: unknown; state_version: number }>(
      `/v1/admin/windows/${pool}/${win}/cap?group_id=${encodeURIComponent(groupId)}`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),

  applyMeasured7dCap: (groupId: string, pool: PoolId) =>
    requestJson<{ window: unknown; state_version: number }>(
      `/v1/admin/windows/${pool}/7d/apply-measured?group_id=${encodeURIComponent(groupId)}`,
      { method: 'POST' },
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
  getGroupRates: (groupId: string): Promise<AdminRatesResponse> =>
    requestJson<AdminRatesResponse>(`/v1/admin/rates?group_id=${encodeURIComponent(groupId)}`),

  syncUpstreamRates: (groupId?: string): Promise<AdminRatesSyncResponse> => {
    const query = groupId ? `?group_id=${encodeURIComponent(groupId)}` : '';
    return requestJson<AdminRatesSyncResponse>(`/v1/admin/rates/sync${query}`, {
      method: 'POST',
    });
  },

  updateGroupRates: (groupId: string, modelRates: ModelRates) =>
    requestJson<{ updated_at: string; state_version: number }>(
      `/v1/admin/rates?group_id=${encodeURIComponent(groupId)}`,
      { method: 'PUT', body: JSON.stringify(modelRates) },
    ),
};
