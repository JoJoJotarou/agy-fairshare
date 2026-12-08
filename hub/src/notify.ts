import { parseUtcMs, toUtcIso } from './defaults.js';
import { computeWindowEffectiveTiming, evalPersonalAlertStatus, statusSeverity } from './fairness.js';
import type {
  AlertStateMap,
  AlertStatus,
  Env,
  FairnessConfig,
  GroupConfig,
  MemberDbRow,
  NotifyResult,
  PoolId,
  QuotaWindowRecord,
  WindowType,
} from './types.js';

export interface AlertEvaluationInput {
  progressPct: number | null;
  status: AlertStatus;
  tailBorrowOpen: boolean;
  windowKey: string;
  prevState: AlertStateMap[string] | undefined;
  fairness: FairnessConfig;
  nowMs: number;
  isBackfill: boolean;
}

export interface AlertEvaluationOutput {
  shouldNotify: boolean;
  triggeredLevel: AlertStatus | null;
  nextState: AlertStateMap[string];
}

/**
 * Pure strict alert evaluator:
 * - 80% -> WARN_80, 95% -> WARN_95, 100% -> OVER_100
 * - After 100%, repeat OVER_REPEAT every +overspend_step_pct (default 3%) OR +overspend_repeat_minutes (default 10m)
 * - Suppressed completely when tail_borrow_open === true
 * - Backfill advances stored baseline without firing webhook spam
 */
export function evaluateStrictAlertTransition(input: AlertEvaluationInput): AlertEvaluationOutput {
  const {
    progressPct,
    status,
    tailBorrowOpen,
    windowKey,
    prevState,
    fairness,
    nowMs,
    isBackfill,
  } = input;

  const nowIso = toUtcIso(nowMs);
  const currentPct = progressPct ?? 0;

  const base: AlertStateMap[string] =
    prevState && prevState.window_key === windowKey
      ? { ...prevState }
      : {
          window_key: windowKey,
          last_level: 'OK',
          last_pct: 0,
          last_notified_at: null,
        };

  if (tailBorrowOpen || status === 'N_A' || status === 'OK') {
    return { shouldNotify: false, triggeredLevel: null, nextState: base };
  }

  const prevSev = statusSeverity(base.last_level);
  const currSev = statusSeverity(status);

  // Escalation: OK -> WARN_80 -> WARN_95 -> OVER_100
  if (currSev > prevSev) {
    const nextState: AlertStateMap[string] = {
      window_key: windowKey,
      last_level: status,
      last_pct: currentPct,
      last_notified_at: isBackfill ? base.last_notified_at : nowIso,
    };
    return {
      shouldNotify: !isBackfill,
      triggeredLevel: isBackfill ? null : status,
      nextState,
    };
  }

  // Repeat alert while >= 100%
  if (status === 'OVER_100' && prevSev >= statusSeverity('OVER_100')) {
    const pctDelta = currentPct - base.last_pct;
    const elapsedMs = base.last_notified_at ? nowMs - parseUtcMs(base.last_notified_at) : Infinity;
    const repeatIntervalMs = fairness.overspend_repeat_minutes * 60_000;

    if (pctDelta >= fairness.overspend_step_pct || elapsedMs >= repeatIntervalMs) {
      const nextState: AlertStateMap[string] = {
        window_key: windowKey,
        last_level: 'OVER_REPEAT',
        last_pct: currentPct,
        last_notified_at: isBackfill ? base.last_notified_at : nowIso,
      };
      return {
        shouldNotify: !isBackfill,
        triggeredLevel: isBackfill ? null : 'OVER_REPEAT',
        nextState,
      };
    }
  }

  return { shouldNotify: false, triggeredLevel: null, nextState: base };
}

export interface NotificationMessage {
  event: 'quota_alert' | 'test';
  group_id: string;
  group_name: string;
  timestamp: string;
  title: string;
  text: string;
  details: Record<string, unknown>;
}

async function computeFeishuSignature(timestampSec: string, secret: string): Promise<string> {
  const stringToSign = `${timestampSec}\n${secret}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(stringToSign),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new Uint8Array(0));
  const bytes = new Uint8Array(sig);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

function getEnvString(env: Env, key: string | undefined | null): string | null {
  if (!key) return null;
  const val = env[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

export async function dispatchNotifications(
  groupConfig: GroupConfig,
  env: Env,
  message: NotificationMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<NotifyResult[]> {
  const results: NotifyResult[] = [];
  const notifiers = groupConfig.notifiers ?? {};

  // 1. WeCom Webhook
  if (notifiers.wecom_webhook?.enabled) {
    const url = getEnvString(env, notifiers.wecom_webhook.webhook_url_env);
    if (!url) {
      results.push({
        channel: 'wecom_webhook',
        ok: false,
        error: `Missing env secret: ${notifiers.wecom_webhook.webhook_url_env}`,
      });
    } else {
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            msgtype: 'markdown',
            markdown: { content: `**${message.title}**\n${message.text}` },
          }),
        });
        results.push({
          channel: 'wecom_webhook',
          ok: res.ok,
          error: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          channel: 'wecom_webhook',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 2. Feishu Webhook (with optional HMAC-SHA256 signing)
  if (notifiers.feishu_webhook?.enabled) {
    const url = getEnvString(env, notifiers.feishu_webhook.webhook_url_env);
    if (!url) {
      results.push({
        channel: 'feishu_webhook',
        ok: false,
        error: `Missing env secret: ${notifiers.feishu_webhook.webhook_url_env}`,
      });
    } else {
      try {
        const payload: Record<string, unknown> = {
          msg_type: 'text',
          content: { text: `${message.title}\n${message.text}` },
        };
        const secret = getEnvString(env, notifiers.feishu_webhook.signing_secret_env);
        if (secret) {
          const ts = String(Math.floor(Date.now() / 1000));
          payload.timestamp = ts;
          payload.sign = await computeFeishuSignature(ts, secret);
        }
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        results.push({
          channel: 'feishu_webhook',
          ok: res.ok,
          error: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          channel: 'feishu_webhook',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 3. Telegram Bot
  if (notifiers.telegram_bot?.enabled) {
    const botToken = getEnvString(env, notifiers.telegram_bot.bot_token_env);
    const chatId = notifiers.telegram_bot.chat_id?.trim();
    if (!botToken || !chatId) {
      results.push({
        channel: 'telegram_bot',
        ok: false,
        error: !botToken
          ? `Missing env secret: ${notifiers.telegram_bot.bot_token_env}`
          : 'Missing telegram_bot.chat_id',
      });
    } else {
      try {
        const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: `*${message.title}*\n${message.text}`,
            parse_mode: 'Markdown',
          }),
        });
        results.push({
          channel: 'telegram_bot',
          ok: res.ok,
          error: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          channel: 'telegram_bot',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 4. Generic Webhook
  if (notifiers.generic_webhook?.enabled) {
    const url = getEnvString(env, notifiers.generic_webhook.url_env);
    if (!url) {
      results.push({
        channel: 'generic_webhook',
        ok: false,
        error: `Missing env secret: ${notifiers.generic_webhook.url_env}`,
      });
    } else {
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(message),
        });
        results.push({
          channel: 'generic_webhook',
          ok: res.ok,
          error: res.ok ? null : `HTTP ${res.status}`,
        });
      } catch (err) {
        results.push({
          channel: 'generic_webhook',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return results;
}

export async function sendTestNotifications(
  groupId: string,
  groupConfig: GroupConfig,
  env: Env,
  nowIso: string,
  fetchImpl: typeof fetch = fetch,
): Promise<NotifyResult[]> {
  return dispatchNotifications(
    groupConfig,
    env,
    {
      event: 'test',
      group_id: groupId,
      group_name: groupConfig.group_name,
      timestamp: nowIso,
      title: `[agy-fairshare] ${groupConfig.group_name} 测试通知`,
      text: `配置校验成功（UTC ${nowIso}，时区 ${groupConfig.group_timezone}）。`,
      details: { test: true },
    },
    fetchImpl,
  );
}

/**
 * Instant per-user strict alert check on POST /v1/ingest via covering-index query Q3.
 * Decoupled from 5-minute group dashboard cache so alerts fire immediately.
 */
export async function runInstantUserAlerts(
  db: D1Database,
  env: Env,
  groupId: string,
  userId: string,
  touchedPools: PoolId[],
  groupConfig: GroupConfig,
  nowMs: number,
  isBackfill: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<Array<{ pool_id: PoolId; window_type: WindowType; level: AlertStatus }>> {
  if (touchedPools.length === 0) return [];
  const nowIso = toUtcIso(nowMs);

  const [membersRes, windowsRes, alertKv] = await Promise.all([
    db
      .prepare(`SELECT user_id, display_name, status, share_weight FROM members WHERE group_id = ?`)
      .bind(groupId)
      .all<Pick<MemberDbRow, 'user_id' | 'display_name' | 'status' | 'share_weight'>>(),
    db
      .prepare(
        `SELECT pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at
         FROM quota_windows
         WHERE group_id = ?`,
      )
      .bind(groupId)
      .all<QuotaWindowRecord>(),
    db
      .prepare(`SELECT value_json FROM config_kv WHERE group_id = ? AND key = 'alert_state'`)
      .bind(groupId)
      .first<{ value_json: string }>(),
  ]);

  const members = membersRes.results ?? [];
  const targetMember = members.find((m) => m.user_id === userId);
  if (!targetMember || targetMember.status !== 'active' || targetMember.share_weight <= 0) {
    return [];
  }

  let activeWeightSum = 0;
  for (const m of members) {
    if (m.status === 'active' && m.share_weight > 0) {
      activeWeightSum += m.share_weight;
    }
  }
  if (activeWeightSum <= 0) return [];
  const wHat = targetMember.share_weight / activeWeightSum;

  const winMap = new Map<string, QuotaWindowRecord>();
  for (const w of windowsRes.results ?? []) {
    winMap.set(`${w.pool_id}:${w.window_type}`, w);
  }

  let alertState: AlertStateMap = {};
  if (alertKv) {
    try {
      alertState = JSON.parse(alertKv.value_json) as AlertStateMap;
    } catch {
      alertState = {};
    }
  }

  let stateDirty = false;
  const triggered: Array<{ pool_id: PoolId; window_type: WindowType; level: AlertStatus }> = [];

  for (const poolId of touchedPools) {
    const w7 = winMap.get(`${poolId}:7d`);
    const w5 = winMap.get(`${poolId}:5h`);
    if (!w7 || !w5) continue;

    const t7 = computeWindowEffectiveTiming(
      w7,
      '7d',
      nowMs,
      groupConfig.fairness.tail_7d_hours * 3600,
    );
    const t5 = computeWindowEffectiveTiming(
      w5,
      '5h',
      nowMs,
      groupConfig.fairness.tail_5h_minutes * 60,
    );

    const minStartIso =
      t7.effectiveStartIso <= t5.effectiveStartIso ? t7.effectiveStartIso : t5.effectiveStartIso;

    // Q3: covering index user_pool_dual_window_sum
    const sumRow = await db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END), 0.0) AS quota_usd_7d,
                COALESCE(SUM(CASE WHEN event_ts >= ? THEN quota_usd ELSE 0 END), 0.0) AS quota_usd_5h
         FROM usage_events
         WHERE group_id = ? AND user_id = ? AND pool_id = ? AND event_ts >= ?`,
      )
      .bind(t7.effectiveStartIso, t5.effectiveStartIso, groupId, userId, poolId, minStartIso)
      .first<{ quota_usd_7d: number; quota_usd_5h: number }>();

    const checks: Array<{
      windowType: WindowType;
      spent: number;
      capUsd: number;
      tailOpen: boolean;
      windowKey: string;
    }> = [
      {
        windowType: '5h',
        spent: Number(sumRow?.quota_usd_5h ?? 0),
        capUsd: w5.cap_usd,
        tailOpen: t5.tailBorrowOpen,
        windowKey: t5.resetAtIso ?? t5.effectiveStartIso,
      },
      {
        windowType: '7d',
        spent: Number(sumRow?.quota_usd_7d ?? 0),
        capUsd: w7.cap_usd,
        tailOpen: t7.tailBorrowOpen,
        windowKey: t7.resetAtIso ?? t7.effectiveStartIso,
      },
    ];

    for (const chk of checks) {
      const fairCap = wHat * chk.capUsd;
      const evalRes = evalPersonalAlertStatus(
        true,
        chk.spent,
        fairCap,
        chk.tailOpen,
        groupConfig.fairness.warn_pct,
        groupConfig.fairness.near_limit_pct,
      );
      const alertKey = `${userId}:${poolId}:${chk.windowType}`;
      const trans = evaluateStrictAlertTransition({
        progressPct: evalRes.progressPct,
        status: evalRes.status,
        tailBorrowOpen: chk.tailOpen,
        windowKey: chk.windowKey,
        prevState: alertState[alertKey],
        fairness: groupConfig.fairness,
        nowMs,
        isBackfill,
      });

      if (JSON.stringify(alertState[alertKey]) !== JSON.stringify(trans.nextState)) {
        alertState[alertKey] = trans.nextState;
        stateDirty = true;
      }

      if (trans.shouldNotify && trans.triggeredLevel) {
        triggered.push({
          pool_id: poolId,
          window_type: chk.windowType,
          level: trans.triggeredLevel,
        });
        const pct = (evalRes.progressPct ?? 0).toFixed(1);
        await dispatchNotifications(
          groupConfig,
          env,
          {
            event: 'quota_alert',
            group_id: groupId,
            group_name: groupConfig.group_name,
            timestamp: nowIso,
            title: `[${groupConfig.group_name}] ${targetMember.display_name} ${poolId.toUpperCase()} ${chk.windowType} 达到 ${pct}% (${trans.triggeredLevel})`,
            text: `成员 ${targetMember.display_name} (${userId}) 在 ${poolId} ${chk.windowType} 窗口计额已用 $${chk.spent.toFixed(2)} / 个人公平份额 $${fairCap.toFixed(2)} (${pct}%)。`,
            details: {
              user_id: userId,
              display_name: targetMember.display_name,
              pool_id: poolId,
              window_type: chk.windowType,
              level: trans.triggeredLevel,
              spent_quota_usd: chk.spent,
              fair_cap_usd: fairCap,
              progress_pct: evalRes.progressPct,
            },
          },
          fetchImpl,
        );
      }
    }
  }

  if (stateDirty) {
    await db
      .prepare(
        `INSERT INTO config_kv (group_id, key, value_json, updated_at)
         VALUES (?, 'alert_state', ?, ?)
         ON CONFLICT(group_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .bind(groupId, JSON.stringify(alertState), nowIso)
      .run();
  }

  return triggered;
}
