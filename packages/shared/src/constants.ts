import type {
  ClientApp,
  GroupConfig,
  MemberStatus,
  ModelRates,
  PlanTier,
  PoolId,
  WindowType,
} from './types.js';

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_TOKENS_PER_EVENT = 50_000_000;
export const MAX_INGEST_EVENTS = 100;

export const SAFE_EFFORT_SUFFIXES = [
  'extra-low',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'tiered',
  'control',
  'thinking',
  'trial',
  'n',
  'r',
] as const;

export const LEGACY_DEFAULT_EFFORT_SUFFIX_REGEX =
  '-(extra-low|low|medium|high|xhigh|max|tiered|control|thinking|trial|n|r)$';

export const DEFAULT_EFFORT_SUFFIX_REGEX = `-(${SAFE_EFFORT_SUFFIXES.join('|')})$`;

export const BUILTIN_SAFETY_ALIASES: Record<string, string> = {
  'gemini-neon': 'gemini-4-neon',
  'gemini-carbon': 'gemini-4-carbon',
  'gemini-hydrogen': 'gemini-4-hydrogen',
};

export function normalizePlanTier(raw: unknown): PlanTier {
  if (raw === 'pro_1x' || raw === 'ultra_5x' || raw === 'ultra_20x') {
    return raw;
  }
  return 'ultra_5x';
}

export const SCHEMA_VERSION = '2.1.0';
export const CONFIG_SCHEMA_VERSION = '2.0.0';

/** Minimum collector CLI version supporting idle flush-watermark heartbeats & accurate calibration. */
export const MIN_SUPPORTED_CLI_VERSION = '0.1.0-beta.2';
/** Latest recommended collector CLI release advertised gently in the Web UI. */
export const RECOMMENDED_CLI_VERSION = '0.1.0-beta.4';

export type CliVersionStatus = 'current' | 'outdated' | 'legacy';

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
}

function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^v/i, '').split('+')[0] ?? '';
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(trimmed);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

/**
 * SemVer 2.0 comparison for collector CLI `agent_version` strings (`v`-prefix tolerant).
 * Returns -1 if `a < b`, 0 if `a == b`, 1 if `a > b`, or `null` if either string is unparseable.
 */
export function compareCliVersions(
  a: string | null | undefined,
  b: string | null | undefined,
): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  if (pa.prerelease === null && pb.prerelease === null) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else {
      const la = ia.toLowerCase();
      const lb = ib.toLowerCase();
      if (la !== lb) return la < lb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Classifies a device's `agent_version` against `MIN_SUPPORTED_CLI_VERSION` and `RECOMMENDED_CLI_VERSION`.
 * - `legacy`: below `MIN_SUPPORTED_CLI_VERSION` (or unparseable) — missing idle watermark heartbeat.
 * - `outdated`: meets minimum support, but behind `RECOMMENDED_CLI_VERSION`.
 * - `current`: at or above `RECOMMENDED_CLI_VERSION`.
 */
export function getCliVersionStatus(agentVersion: string | null | undefined): CliVersionStatus {
  const cmpMin = compareCliVersions(agentVersion, MIN_SUPPORTED_CLI_VERSION);
  if (cmpMin === null || cmpMin < 0) return 'legacy';
  const cmpRec = compareCliVersions(agentVersion, RECOMMENDED_CLI_VERSION);
  if (cmpRec !== null && cmpRec < 0) return 'outdated';
  return 'current';
}

export const POOLS: readonly PoolId[] = ['gemini', '3p'] as const;
export const WINDOWS: readonly WindowType[] = ['5h', '7d'] as const;

export const WINDOW_DURATION_SECONDS: Record<WindowType, number> = {
  '5h': 5 * 3600,
  '7d': 7 * 86400,
};

export const WINDOW_5H_TO_7D_RATIO: Record<PoolId, number> = {
  gemini: 0.25,
  '3p': 0.5,
};

export const CAL_MILESTONE_STEP_PCT = 15;
export const CAL_MILESTONES_PCT = [15, 30, 45, 60, 75, 90] as const;
export const CAL_QUIET_GAP_MINUTES = 30;
export const CAL_DROP_CONFIRM_THRESHOLD_PCT = 15;
export const CAL_DEVICE_SPREAD_WARN_PP = 2;

export const TIER_PRESETS: Record<PlanTier, Record<PoolId, Record<WindowType, number>>> = {
  pro_1x: {
    gemini: { '5h': 30, '7d': 120 },
    '3p': { '5h': 6, '7d': 12 },
  },
  ultra_5x: {
    gemini: { '5h': 150, '7d': 600 },
    '3p': { '5h': 12.5, '7d': 25 },
  },
  ultra_20x: {
    gemini: { '5h': 600, '7d': 2400 },
    '3p': { '5h': 50, '7d': 100 },
  },
};

export const PLAN_TIER_OPTIONS: ReadonlyArray<{
  value: PlanTier;
  label: string;
  hint: string;
}> = [
  {
    value: 'ultra_20x',
    label: 'Google AI Ultra 20x',
    hint: '初始估算基准 Gemini 5h≈$600 / 7d≈$2400（非官方额度）',
  },
  {
    value: 'ultra_5x',
    label: 'Google AI Ultra 5x',
    hint: '初始估算基准 Gemini 5h≈$150 / 7d≈$600（非官方额度）',
  },
  {
    value: 'pro_1x',
    label: 'Google AI Pro 1x',
    hint: '初始估算基准 Gemini 5h≈$30 / 7d≈$120（非官方额度）',
  },
];

export const PLAN_TIER_LABELS: Record<PlanTier, string> = {
  ultra_20x: 'Ultra 20x',
  ultra_5x: 'Ultra 5x',
  pro_1x: 'Pro 1x',
};

export const MEMBER_STATUS_LABELS: Record<MemberStatus, string> = {
  active: '正常',
  paused: '暂停份额',
  removed: '已移出',
};

export const CLIENT_APP_LABELS: Record<ClientApp, string> = {
  'antigravity-app': 'Antigravity App',
  'antigravity-ide': 'Antigravity IDE',
  'antigravity-cli': 'Antigravity CLI',
  't3-code': 'T3 Code',
  'acp-other': '其他客户端',
};

const CAP_SOURCE_LABELS: Record<string, string> = {
  preset: '预设估算',
  auto_median: '校准估算',
  admin_override: '手动锁定',
};

export function formatCapSource(src: string): string {
  return CAP_SOURCE_LABELS[src] ?? (src || '预设估算');
}

export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '$0.00';
  return `$${n.toFixed(2)}`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatCountdown(resetAt: string | null, nowMs = Date.now()): string {
  if (!resetAt) return '尚未启动';
  const diffSec = Math.max(0, Math.floor((Date.parse(resetAt) - nowMs) / 1000));
  if (!Number.isFinite(diffSec)) return '未知';
  if (diffSec === 0) return '即将重置';
  if (diffSec < 60) return '< 1 分钟后重置';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}天 ${hours}小时后重置`;
  if (hours > 0) return `${hours}小时 ${mins}分钟后重置`;
  return `${mins}分钟后重置`;
}

export function formatRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '尚未同步';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export const DEFAULT_MODEL_RATES: ModelRates = {
  schema_version: '2.0.0',
  updated_at: '2026-12-18T00:00:00Z',
  effort_suffix_regex: DEFAULT_EFFORT_SUFFIX_REGEX,
  ignored_patterns: ['*byom*'],
  fallback_rate: {
    pool_id: 'gemini',
    input_per_1m_usd: 2.0,
    cache_read_per_1m_usd: 0.1,
    cache_creation_per_1m_usd: 2.0,
    output_per_1m_usd: 10.0,
    quota_multiplier: 1.0,
  },
  aliases: {
    'antigravity-default': 'gemini-4-neon',
    'gemini-pro-orchestrator-neon': 'gemini-4-neon',
    'gemini-pro-orchestrator': 'gemini-4-carbon',
    'gemini-4-hydrogen-orchestrator': 'gemini-4-hydrogen',
    'gemini-flash-worker-agy': 'gemini-4-hydrogen',
    ...BUILTIN_SAFETY_ALIASES,
  },
  models: {
    'gemini-4-neon': {
      pool_id: 'gemini',
      input_per_1m_usd: 3.0,
      cache_read_per_1m_usd: 0.15,
      cache_creation_per_1m_usd: 3.0,
      output_per_1m_usd: 15.0,
      quota_multiplier: 1.0,
      price_source: 'upstream',
    },
    'gemini-4-carbon': {
      pool_id: 'gemini',
      input_per_1m_usd: 4.0,
      cache_read_per_1m_usd: 0.2,
      cache_creation_per_1m_usd: 4.0,
      output_per_1m_usd: 20.0,
      quota_multiplier: 3.0,
      price_source: 'upstream',
    },
    'gemini-4-hydrogen': {
      pool_id: 'gemini',
      input_per_1m_usd: 1.5,
      cache_read_per_1m_usd: 0.075,
      cache_creation_per_1m_usd: 1.5,
      output_per_1m_usd: 7.5,
      quota_multiplier: 1.0,
      price_source: 'upstream',
    },
    'gemini-helium': {
      pool_id: 'gemini',
      input_per_1m_usd: 1.5,
      cache_read_per_1m_usd: 0.075,
      cache_creation_per_1m_usd: 1.5,
      output_per_1m_usd: 7.5,
      quota_multiplier: 1.0,
      price_source: 'upstream',
    },
    'claude-opus-5-5': {
      pool_id: '3p',
      input_per_1m_usd: 4.0,
      cache_read_per_1m_usd: 0.2,
      cache_creation_per_1m_usd: 5.0,
      output_per_1m_usd: 20.0,
      quota_multiplier: 1.0,
      price_source: 'upstream',
    },
    'claude-sonnet-5-5': {
      pool_id: '3p',
      input_per_1m_usd: 2.0,
      cache_read_per_1m_usd: 0.1,
      cache_creation_per_1m_usd: 2.5,
      output_per_1m_usd: 10.0,
      quota_multiplier: 1.0,
      price_source: 'upstream',
    },
  },
};

export function sanitizeGroupIdForEnv(groupId: string): string {
  let out = '';
  for (let i = 0; i < groupId.length; i++) {
    const ch = groupId[i];
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
      out += ch.toUpperCase();
    } else if (ch === '_') {
      out += '_U';
    } else if (ch === '-') {
      out += '_D';
    } else {
      out += `_X${groupId.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`;
    }
  }
  return out;
}

export function groupNotifierEnvPrefix(groupId: string): string {
  return `GROUP_${sanitizeGroupIdForEnv(groupId)}__`;
}

export const POOL_LOW_THRESHOLD_MIN = 1;
export const POOL_LOW_THRESHOLD_MAX = 80;
export const POOL_LOW_THRESHOLD_MAX_COUNT = 6;
export const DEFAULT_POOL_LOW_THRESHOLDS = [20, 10] as const;

export function resolvePoolLowThresholds(
  fairness?: { pool_low_thresholds_pct?: number[]; pool_low_pct?: number } | null,
): number[] {
  if (Array.isArray(fairness?.pool_low_thresholds_pct)) {
    const unique = new Set<number>();
    for (const item of fairness.pool_low_thresholds_pct) {
      if (
        typeof item === 'number' &&
        Number.isInteger(item) &&
        item >= POOL_LOW_THRESHOLD_MIN &&
        item <= POOL_LOW_THRESHOLD_MAX
      ) {
        unique.add(item);
      }
    }
    return Array.from(unique)
      .sort((a, b) => b - a)
      .slice(0, POOL_LOW_THRESHOLD_MAX_COUNT);
  }
  if (
    typeof fairness?.pool_low_pct === 'number' &&
    Number.isFinite(fairness.pool_low_pct) &&
    fairness.pool_low_pct > 0
  ) {
    return [
      Math.min(
        POOL_LOW_THRESHOLD_MAX,
        Math.max(POOL_LOW_THRESHOLD_MIN, Math.round(fairness.pool_low_pct)),
      ),
    ];
  }
  return [];
}

export function createDefaultGroupConfig(
  groupName = 'Family Group',
  planTier: PlanTier = 'ultra_5x',
  groupId?: string,
): GroupConfig {
  const prefix = groupId ? groupNotifierEnvPrefix(groupId) : '';
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    group_name: groupName,
    plan_tier: planTier,
    share_mode: 'equal',
    fairness: {
      tail_7d_enabled: false,
      tail_7d_hours: 24,
      pool_low_pct: 20,
      pool_low_thresholds_pct: [...DEFAULT_POOL_LOW_THRESHOLDS],
      warn_pct: 80,
      near_limit_pct: 95,
      overspend_step_pct: 3,
      overspend_repeat_minutes: 10,
      state_cache_seconds: 900,
    },
    retention_days: 30,
    notifiers: {
      wecom_webhook: {
        enabled: false,
        webhook_url: '',
        webhook_url_env: prefix ? `${prefix}WECOM_WEBHOOK_URL` : '',
      },
      feishu_webhook: {
        enabled: false,
        webhook_url: '',
        signing_secret: '',
        webhook_url_env: prefix ? `${prefix}FEISHU_WEBHOOK_URL` : '',
        signing_secret_env: prefix ? `${prefix}FEISHU_SIGNING_SECRET` : null,
      },
      telegram_bot: {
        enabled: false,
        bot_token: '',
        bot_token_env: prefix ? `${prefix}TELEGRAM_BOT_TOKEN` : '',
        chat_id: '',
      },
      generic_webhook: {
        enabled: false,
        url: '',
        url_env: prefix ? `${prefix}GENERIC_WEBHOOK_URL` : '',
      },
    },
  };
}
