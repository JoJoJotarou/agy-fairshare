import type { AlertStatus, ClientApp, MemberStatus, PlanTier } from './types';

export const PLAN_TIER_OPTIONS: Array<{ value: PlanTier; label: string; hint: string }> = [
  { value: 'ultra_20x', label: 'Google AI Ultra 20x', hint: '默认 Gemini 5h=$600 / 7d=$2400' },
  { value: 'ultra_5x', label: 'Google AI Ultra 5x', hint: '默认 Gemini 5h=$150 / 7d=$600' },
  { value: 'pro_1x', label: 'Google AI Pro 1x', hint: '默认 Gemini 5h=$30 / 7d=$120' },
];

export const PLAN_TIER_LABELS: Record<PlanTier, string> = {
  ultra_20x: 'Ultra 20x',
  ultra_5x: 'Ultra 5x',
  pro_1x: 'Pro 1x',
  custom: '自定义',
};

export const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'UTC',
];

export const MEMBER_STATUS_LABELS: Record<MemberStatus, string> = {
  active: '正常',
  paused: '暂停份额',
  removed: '已移出',
};

export const ALERT_STATUS_META: Record<AlertStatus, { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted' }> = {
  OK: { label: '充裕', tone: 'ok' },
  WARN_80: { label: '接近上限', tone: 'warn' },
  WARN_95: { label: '临界预警', tone: 'warn' },
  OVER_100: { label: '已超额', tone: 'danger' },
  OVER_REPEAT: { label: '持续超额', tone: 'danger' },
  N_A: { label: '不参与分配', tone: 'muted' },
};

export const CLIENT_APP_LABELS: Record<ClientApp, string> = {
  'antigravity-app': 'Antigravity App',
  'antigravity-ide': 'Antigravity IDE',
  'antigravity-cli': 'Antigravity CLI',
  't3-code': 'T3 Code',
  'acp-other': '其他客户端',
};

export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '$0.00';
  if (Math.abs(n) >= 100) return `$${n.toFixed(1)}`;
  return `$${n.toFixed(2)}`;
}

export function formatPct(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '0.0%';
  return `${n.toFixed(1)}%`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatCountdown(resetAt: string | null): string {
  if (!resetAt) return '等待首次计费启动';
  const diffSec = Math.max(0, Math.floor((Date.parse(resetAt) - Date.now()) / 1000));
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

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '尚未同步';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export function buildEnrollCommand(enrollCode: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-hub';
  return `agy-fairshare enroll --hub "${origin}" --code "${enrollCode}"`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(copied);
    } catch {
      return false;
    }
  }
}

export function stripLeadingEmoji(text: string): string {
  // Defensive sanitizer for any legacy cached strings
  return text.replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\s*/u, '');
}
