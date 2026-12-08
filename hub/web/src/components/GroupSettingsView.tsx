import { useEffect, useState } from 'preact/hooks';
import { ApiError, hubApi } from '../api';
import type { GroupConfig, PlanTier, PoolId, QuotaWindowRecord, WindowType } from '../types';
import { COMMON_TIMEZONES, PLAN_TIER_OPTIONS } from '../utils';

interface GroupSettingsViewProps {
  groupId: string;
  groupConfig: GroupConfig;
  windows: QuotaWindowRecord[];
  isOperator?: boolean;
  onRefresh: () => Promise<void>;
  onGroupDeleted: () => Promise<void>;
  notify: (msg: string) => void;
}

const CAP_SOURCE_LABEL: Record<string, string> = {
  preset: '套餐预设',
  auto_median: '自动校准',
  admin_override: '手动设定',
};

export function GroupSettingsView({
  groupId,
  groupConfig,
  windows,
  isOperator = true,
  onRefresh,
  onGroupDeleted,
  notify,
}: GroupSettingsViewProps) {
  // Card 1: Basic Info
  const [name, setName] = useState(groupConfig.group_name);
  const [planTier, setPlanTier] = useState<PlanTier>(groupConfig.plan_tier);
  const [timezone, setTimezone] = useState(groupConfig.group_timezone);
  const [retentionDays, setRetentionDays] = useState(String(groupConfig.retention_days));
  const [basicBusy, setBasicBusy] = useState(false);

  // Card 2: Window Caps
  const [capDrafts, setCapDrafts] = useState<Record<string, string>>({});
  const [winBusyKey, setWinBusyKey] = useState<string | null>(null);

  // Card 3: 7d Surplus Sharing
  const [tail7dOn, setTail7dOn] = useState(Boolean(groupConfig.fairness.tail_7d_enabled));
  const [tail7dHours, setTail7dHours] = useState(String(groupConfig.fairness.tail_7d_hours ?? 24));
  const [surplusBusy, setSurplusBusy] = useState(false);

  // Card 4: Thresholds & Notifications
  const [warnPct, setWarnPct] = useState(String(groupConfig.fairness.warn_pct));
  const [nearPct, setNearPct] = useState(String(groupConfig.fairness.near_limit_pct));

  const [wecomOn, setWecomOn] = useState(Boolean(groupConfig.notifiers.wecom_webhook?.enabled));
  const [wecomUrl, setWecomUrl] = useState(groupConfig.notifiers.wecom_webhook?.webhook_url || '');
  const [clearWecomUrl, setClearWecomUrl] = useState(false);

  const [feishuOn, setFeishuOn] = useState(Boolean(groupConfig.notifiers.feishu_webhook?.enabled));
  const [feishuUrl, setFeishuUrl] = useState(groupConfig.notifiers.feishu_webhook?.webhook_url || '');
  const [clearFeishuUrl, setClearFeishuUrl] = useState(false);
  const [feishuSecret, setFeishuSecret] = useState(groupConfig.notifiers.feishu_webhook?.signing_secret || '');
  const [clearFeishuSecret, setClearFeishuSecret] = useState(false);

  const [tgOn, setTgOn] = useState(Boolean(groupConfig.notifiers.telegram_bot?.enabled));
  const [tgBotToken, setTgBotToken] = useState(groupConfig.notifiers.telegram_bot?.bot_token || '');
  const [clearTgToken, setClearTgToken] = useState(false);
  const [tgChatId, setTgChatId] = useState(groupConfig.notifiers.telegram_bot?.chat_id || '');

  const [genericOn, setGenericOn] = useState(Boolean(groupConfig.notifiers.generic_webhook?.enabled));
  const [genericUrl, setGenericUrl] = useState(groupConfig.notifiers.generic_webhook?.url || '');
  const [clearGenericUrl, setClearGenericUrl] = useState(false);

  const [alertBusy, setAlertBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);

  // Card 5: Danger Zone
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [dangerBusy, setDangerBusy] = useState(false);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setShowDeleteModal(false);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const notifiersKey = JSON.stringify(groupConfig.notifiers);

  useEffect(() => {
    setName(groupConfig.group_name);
    setPlanTier(groupConfig.plan_tier);
    setTimezone(groupConfig.group_timezone);
    setRetentionDays(String(groupConfig.retention_days));
  }, [groupConfig.group_name, groupConfig.plan_tier, groupConfig.group_timezone, groupConfig.retention_days]);

  useEffect(() => {
    setTail7dOn(Boolean(groupConfig.fairness.tail_7d_enabled));
    setTail7dHours(String(groupConfig.fairness.tail_7d_hours ?? 24));
  }, [groupConfig.fairness.tail_7d_enabled, groupConfig.fairness.tail_7d_hours]);

  useEffect(() => {
    setWarnPct(String(groupConfig.fairness.warn_pct));
    setNearPct(String(groupConfig.fairness.near_limit_pct));
    setWecomOn(Boolean(groupConfig.notifiers.wecom_webhook?.enabled));
    setWecomUrl(groupConfig.notifiers.wecom_webhook?.webhook_url || '');
    setClearWecomUrl(false);
    setFeishuOn(Boolean(groupConfig.notifiers.feishu_webhook?.enabled));
    setFeishuUrl(groupConfig.notifiers.feishu_webhook?.webhook_url || '');
    setClearFeishuUrl(false);
    setFeishuSecret(groupConfig.notifiers.feishu_webhook?.signing_secret || '');
    setClearFeishuSecret(false);
    setTgOn(Boolean(groupConfig.notifiers.telegram_bot?.enabled));
    setTgBotToken(groupConfig.notifiers.telegram_bot?.bot_token || '');
    setClearTgToken(false);
    setTgChatId(groupConfig.notifiers.telegram_bot?.chat_id || '');
    setGenericOn(Boolean(groupConfig.notifiers.generic_webhook?.enabled));
    setGenericUrl(groupConfig.notifiers.generic_webhook?.url || '');
    setClearGenericUrl(false);
  }, [groupConfig.fairness.warn_pct, groupConfig.fairness.near_limit_pct, notifiersKey]);

  const timezoneOptions = COMMON_TIMEZONES.includes(timezone)
    ? COMMON_TIMEZONES
    : [timezone, ...COMMON_TIMEZONES];

  const hasUnsavedAlerts =
    warnPct !== String(groupConfig.fairness.warn_pct) ||
    nearPct !== String(groupConfig.fairness.near_limit_pct) ||
    wecomOn !== Boolean(groupConfig.notifiers.wecom_webhook?.enabled) ||
    wecomUrl.trim().length > 0 ||
    clearWecomUrl ||
    feishuOn !== Boolean(groupConfig.notifiers.feishu_webhook?.enabled) ||
    feishuUrl.trim().length > 0 ||
    clearFeishuUrl ||
    feishuSecret.trim().length > 0 ||
    clearFeishuSecret ||
    tgOn !== Boolean(groupConfig.notifiers.telegram_bot?.enabled) ||
    tgBotToken.trim().length > 0 ||
    clearTgToken ||
    tgChatId.trim() !== (groupConfig.notifiers.telegram_bot?.chat_id || '') ||
    genericOn !== Boolean(groupConfig.notifiers.generic_webhook?.enabled) ||
    genericUrl.trim().length > 0 ||
    clearGenericUrl;

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const w of windows) {
      next[`${w.pool_id}:${w.window_type}`] = String(w.cap_usd);
    }
    setCapDrafts(next);
  }, [windows]);

  async function saveBasic(e: Event) {
    e.preventDefault();
    if (!name.trim()) {
      notify('家庭组名称不能为空');
      return;
    }
    const ret = Number(retentionDays);
    if (!Number.isInteger(ret) || ret < 7 || ret > 90) {
      notify('日志保留天数须为 7 到 90 的整数');
      return;
    }
    setBasicBusy(true);
    try {
      await hubApi.updateGroup(groupId, {
        name: name.trim(),
        plan_tier: planTier,
        group_timezone: timezone,
        retention_days: ret,
      });
      notify('已保存家庭组基本信息');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '保存失败');
    } finally {
      setBasicBusy(false);
    }
  }

  async function saveCap(pool: PoolId, win: WindowType) {
    const key = `${pool}:${win}`;
    const val = Number(capDrafts[key]);
    if (!Number.isFinite(val) || val <= 0) {
      notify('上限金额必须大于 0');
      return;
    }
    setWinBusyKey(key);
    try {
      await hubApi.overrideWindowCap(groupId, pool, win, val);
      notify(`已更新 ${pool === 'gemini' ? 'Gemini' : '3P'} ${win} 上限为 $${val}`);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '更新上限失败');
    } finally {
      setWinBusyKey(null);
    }
  }

  async function handleResetWindow(pool: PoolId, win: WindowType) {
    const key = `${pool}:${win}`;
    setWinBusyKey(key);
    try {
      await hubApi.resetWindow(groupId, pool, win);
      notify(`已重置 ${pool === 'gemini' ? 'Gemini' : '3P'} ${win} 统计起点`);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '重置失败');
    } finally {
      setWinBusyKey(null);
    }
  }

  async function handleRecalibrate(pool: PoolId, win: WindowType) {
    const key = `${pool}:${win}`;
    setWinBusyKey(key);
    try {
      await hubApi.recalibrateWindow(groupId, pool, win);
      notify(`已触发 ${pool === 'gemini' ? 'Gemini' : '3P'} ${win} 自动重新校准`);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '触发校准失败');
    } finally {
      setWinBusyKey(null);
    }
  }

  async function saveSurplusSharing(e: Event) {
    e.preventDefault();
    const t7h = Number(tail7dHours);
    if (!Number.isInteger(t7h) || t7h < 1 || t7h > 72) {
      notify('开启时长须为 1 - 72 的整数小时');
      return;
    }
    setSurplusBusy(true);
    try {
      await hubApi.updateGroup(groupId, {
        fairness: {
          tail_7d_enabled: tail7dOn,
          tail_7d_hours: t7h,
        },
      });
      notify('已保存 7 日末期余量共享设置');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '保存失败');
    } finally {
      setSurplusBusy(false);
    }
  }

  async function saveAlerts(e: Event) {
    e.preventDefault();
    const w = Number(warnPct);
    const n = Number(nearPct);
    if (!Number.isFinite(w) || !Number.isFinite(n) || w < 70 || w > 89 || n < 90 || n > 99 || w >= n) {
      notify('预警阈值须为 70-89%，临界告警须为 90-99%');
      return;
    }
    setAlertBusy(true);
    try {
      await hubApi.updateGroup(groupId, {
        fairness: {
          warn_pct: w,
          near_limit_pct: n,
        },
        notifiers: {
          wecom_webhook: {
            enabled: wecomOn,
            webhook_url: wecomUrl.trim(),
            clear_webhook_url: clearWecomUrl || undefined,
            webhook_url_env: groupConfig.notifiers.wecom_webhook?.webhook_url_env || '',
          },
          feishu_webhook: {
            enabled: feishuOn,
            webhook_url: feishuUrl.trim(),
            clear_webhook_url: clearFeishuUrl || undefined,
            signing_secret: feishuSecret.trim(),
            clear_signing_secret: clearFeishuSecret || undefined,
            webhook_url_env: groupConfig.notifiers.feishu_webhook?.webhook_url_env || '',
            signing_secret_env: groupConfig.notifiers.feishu_webhook?.signing_secret_env ?? null,
          },
          telegram_bot: {
            enabled: tgOn,
            bot_token: tgBotToken.trim(),
            clear_bot_token: clearTgToken || undefined,
            bot_token_env: groupConfig.notifiers.telegram_bot?.bot_token_env || '',
            chat_id: tgChatId.trim(),
          },
          generic_webhook: {
            enabled: genericOn,
            url: genericUrl.trim(),
            clear_url: clearGenericUrl || undefined,
            url_env: groupConfig.notifiers.generic_webhook?.url_env || '',
          },
        },
      });
      notify('已保存预警阈值与通知配置');
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '保存失败');
    } finally {
      setAlertBusy(false);
    }
  }

  async function handleTestNotify() {
    if (hasUnsavedAlerts) {
      notify('通知配置有未保存修改，请先点击「保存通知设置」再测试');
      return;
    }
    setTestBusy(true);
    try {
      const res = await hubApi.testNotify(groupId);
      if (res.results.length === 0) {
        notify('当前未启用任何通知渠道');
      } else {
        const okCount = res.results.filter((r) => r.ok).length;
        const failed = res.results.filter((r) => !r.ok);
        if (failed.length === 0) {
          notify(`测试通知成功（${okCount}/${res.results.length} 个渠道）`);
        } else {
          const detail = failed.map((f) => `${f.channel}: ${f.error || '失败'}`).join('；');
          notify(`测试通知：${okCount}/${res.results.length} 成功（${detail}）`);
        }
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '发送测试通知失败');
    } finally {
      setTestBusy(false);
    }
  }

  async function handleArchive() {
    if (!window.confirm(`确定要归档「${groupConfig.group_name}」吗？归档后成员链接与设备上报将暂停，历史数据保留。`)) {
      return;
    }
    setDangerBusy(true);
    try {
      await hubApi.updateGroup(groupId, { status: 'archived' });
      notify(`已归档家庭组「${groupConfig.group_name}」`);
      await onGroupDeleted();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '归档失败');
    } finally {
      setDangerBusy(false);
    }
  }

  async function handleConfirmDelete(e: Event) {
    e.preventDefault();
    if (deleteConfirm.trim() !== groupConfig.group_name) return;
    setDangerBusy(true);
    try {
      await hubApi.deleteGroup(groupId);
      notify(`已彻底删除家庭组「${groupConfig.group_name}」`);
      setShowDeleteModal(false);
      await onGroupDeleted();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '删除失败');
    } finally {
      setDangerBusy(false);
    }
  }

  return (
    <div class="view-stage settings-stack">
      <div class="page-head">
        <div>
          <h2 class="page-title">组设置</h2>
          <p class="page-sub">修改当前家庭组的基本信息、周期上限、告警阈值与通知渠道。</p>
        </div>
      </div>

      {/* Card 1: Basic Info */}
      <form class="panel-card settings-card" onSubmit={saveBasic}>
        <div class="settings-card-head">
          <h3>基本信息</h3>
          <p>家庭组名称、套餐档位与统计时区可随时修改。</p>
        </div>
        <div class="settings-grid">
          <div class="field">
            <label>家庭组名称</label>
            <input
              type="text"
              value={name}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
              maxLength={64}
            />
          </div>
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
              {planTier === 'custom' && <option value="custom">自定义档位</option>}
            </select>
          </div>
          <div class="field">
            <label>统计时区</label>
            <select
              value={timezone}
              onChange={(e) => setTimezone((e.target as HTMLSelectElement).value)}
            >
              {timezoneOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </div>
          <div class="field">
            <label>明细保留天数（7 - 90 天）</label>
            <input
              type="number"
              min="7"
              max="90"
              value={retentionDays}
              onInput={(e) => setRetentionDays((e.target as HTMLInputElement).value)}
            />
          </div>
        </div>
        <div class="settings-card-foot">
          <button type="submit" class="btn btn-primary btn-sm" disabled={basicBusy}>
            {basicBusy ? '保存中...' : '保存基本信息'}
          </button>
        </div>
      </form>

      {/* Card 2: Quota Window Caps */}
      <div class="panel-card settings-card">
        <div class="settings-card-head">
          <h3>周期上限与校准</h3>
          <p>直接调整各模型池的 5 小时 / 7 天美元上限（cap_usd），或重置窗口计数与自动校准状态。</p>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>模型池 / 周期</th>
                <th>上限来源</th>
                <th>当前上限 (USD)</th>
                <th class="actions-col">操作</th>
              </tr>
            </thead>
            <tbody>
              {windows.map((w) => {
                const key = `${w.pool_id}:${w.window_type}`;
                const busy = winBusyKey === key;
                return (
                  <tr key={key}>
                    <td>
                      <div class="cell-primary">
                        {w.pool_id === 'gemini' ? 'Gemini' : 'Claude / GPT (3P)'} · {w.window_type}
                      </div>
                    </td>
                    <td>
                      <span class="pill pill-muted">{CAP_SOURCE_LABEL[w.cap_source] || w.cap_source}</span>
                    </td>
                    <td>
                      <div class="inline-num-editor">
                        <span class="prefix-unit">$</span>
                        <input
                          type="number"
                          min="0.01"
                          step="any"
                          class="cap-input tnum"
                          value={capDrafts[key] ?? String(w.cap_usd)}
                          onInput={(e) =>
                            setCapDrafts((prev) => ({
                              ...prev,
                              [key]: (e.target as HTMLInputElement).value,
                            }))
                          }
                        />
                        <button
                          type="button"
                          class="btn btn-primary btn-xs"
                          disabled={busy}
                          onClick={() => saveCap(w.pool_id, w.window_type)}
                        >
                          保存
                        </button>
                      </div>
                    </td>
                    <td class="actions-col">
                      <div class="row-actions">
                        <button
                          type="button"
                          class="btn btn-secondary btn-xs"
                          disabled={busy}
                          onClick={() => handleResetWindow(w.pool_id, w.window_type)}
                        >
                          重置计数
                        </button>
                        <button
                          type="button"
                          class="btn btn-ghost btn-xs"
                          disabled={busy}
                          onClick={() => handleRecalibrate(w.pool_id, w.window_type)}
                        >
                          重新校准
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Card 3: 7d Surplus Sharing */}
      <form class="panel-card settings-card" onSubmit={saveSurplusSharing}>
        <div class="settings-card-head">
          <h3>7 日末期余量共享</h3>
          <p>仅作用于 7 日窗口（5 小时窗口不生效）。开启后，在 7 日周期重置前指定小时内放开个人上限，让成员共同使用全组剩余额度，避免清零浪费。</p>
        </div>
        <div class="notifier-list">
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={tail7dOn}
              onChange={(e) => setTail7dOn((e.target as HTMLInputElement).checked)}
            />
            <span>开启 7 日末期余量共享</span>
          </label>
          {tail7dOn && (
            <div class="field indent-field">
              <label>距离 7 日重置剩余多少小时内开启（1 - 72 小时）</label>
              <input
                type="number"
                min="1"
                max="72"
                value={tail7dHours}
                onInput={(e) => setTail7dHours((e.target as HTMLInputElement).value)}
              />
            </div>
          )}
        </div>
        <div class="settings-card-foot">
          <button type="submit" class="btn btn-primary btn-sm" disabled={surplusBusy}>
            {surplusBusy ? '保存中...' : '保存共享设置'}
          </button>
        </div>
      </form>

      {/* Card 4: Thresholds & Notifications */}
      <form class="panel-card settings-card" onSubmit={saveAlerts}>
        <div class="settings-card-head">
          <h3>预警阈值与通知</h3>
          <p>个人份额触达阈值时触发状态提示，并向已配置的 Webhook / Bot 渠道推送消息。</p>
        </div>
        <div class="settings-grid">
          <div class="field">
            <label>预警阈值（70 - 89%）</label>
            <input
              type="number"
              min="70"
              max="89"
              value={warnPct}
              onInput={(e) => setWarnPct((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="field">
            <label>临界告警阈值（90 - 99%）</label>
            <input
              type="number"
              min="90"
              max="99"
              value={nearPct}
              onInput={(e) => setNearPct((e.target as HTMLInputElement).value)}
            />
          </div>
        </div>

        <div class="notifier-list">
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={wecomOn}
              onChange={(e) => setWecomOn((e.target as HTMLInputElement).checked)}
            />
            <span>启用企业微信 Webhook</span>
          </label>
          {wecomOn && (
            <div class="field indent-field">
              <label>
                企业微信 Webhook URL
                {groupConfig.notifiers.wecom_webhook?.has_webhook_url && !clearWecomUrl && '（已配置）'}
              </label>
              <input
                type="url"
                value={wecomUrl}
                onInput={(e) => {
                  setWecomUrl((e.target as HTMLInputElement).value);
                  setClearWecomUrl(false);
                }}
                placeholder={
                  groupConfig.notifiers.wecom_webhook?.has_webhook_url && !clearWecomUrl
                    ? '已安全保存，留空保持不变；输入新 URL 可覆盖'
                    : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...'
                }
              />
              {groupConfig.notifiers.wecom_webhook?.has_webhook_url && (
                <label class="checkbox-inline" style={{ fontSize: '12px', color: 'var(--ink-2)' }}>
                  <input
                    type="checkbox"
                    checked={clearWecomUrl}
                    onChange={(e) => setClearWecomUrl((e.target as HTMLInputElement).checked)}
                  />
                  <span>清除已保存的 Webhook URL</span>
                </label>
              )}
            </div>
          )}

          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={feishuOn}
              onChange={(e) => setFeishuOn((e.target as HTMLInputElement).checked)}
            />
            <span>启用飞书 Webhook</span>
          </label>
          {feishuOn && (
            <div class="indent-field" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div class="field">
                <label>
                  飞书 Webhook URL
                  {groupConfig.notifiers.feishu_webhook?.has_webhook_url && !clearFeishuUrl && '（已配置）'}
                </label>
                <input
                  type="url"
                  value={feishuUrl}
                  onInput={(e) => {
                    setFeishuUrl((e.target as HTMLInputElement).value);
                    setClearFeishuUrl(false);
                  }}
                  placeholder={
                    groupConfig.notifiers.feishu_webhook?.has_webhook_url && !clearFeishuUrl
                      ? '已安全保存，留空保持不变；输入新 URL 可覆盖'
                      : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'
                  }
                />
                {groupConfig.notifiers.feishu_webhook?.has_webhook_url && (
                  <label class="checkbox-inline" style={{ fontSize: '12px', color: 'var(--ink-2)' }}>
                    <input
                      type="checkbox"
                      checked={clearFeishuUrl}
                      onChange={(e) => setClearFeishuUrl((e.target as HTMLInputElement).checked)}
                    />
                    <span>清除已保存的 Webhook URL</span>
                  </label>
                )}
              </div>
              <div class="field">
                <label>
                  飞书签名密钥（可选）
                  {groupConfig.notifiers.feishu_webhook?.has_signing_secret && !clearFeishuSecret && '（已配置）'}
                </label>
                <input
                  type="password"
                  value={feishuSecret}
                  onInput={(e) => {
                    setFeishuSecret((e.target as HTMLInputElement).value);
                    setClearFeishuSecret(false);
                  }}
                  placeholder={
                    groupConfig.notifiers.feishu_webhook?.has_signing_secret && !clearFeishuSecret
                      ? '已安全保存，留空保持不变'
                      : '留空则不签名'
                  }
                />
                {groupConfig.notifiers.feishu_webhook?.has_signing_secret && (
                  <label class="checkbox-inline" style={{ fontSize: '12px', color: 'var(--ink-2)' }}>
                    <input
                      type="checkbox"
                      checked={clearFeishuSecret}
                      onChange={(e) => setClearFeishuSecret((e.target as HTMLInputElement).checked)}
                    />
                    <span>清除已保存的签名密钥</span>
                  </label>
                )}
              </div>
            </div>
          )}

          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={tgOn}
              onChange={(e) => setTgOn((e.target as HTMLInputElement).checked)}
            />
            <span>启用 Telegram Bot 通知</span>
          </label>
          {tgOn && (
            <div class="indent-field" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div class="field">
                <label>
                  Telegram Bot Token
                  {groupConfig.notifiers.telegram_bot?.has_bot_token && !clearTgToken && '（已配置）'}
                </label>
                <input
                  type="password"
                  value={tgBotToken}
                  onInput={(e) => {
                    setTgBotToken((e.target as HTMLInputElement).value);
                    setClearTgToken(false);
                  }}
                  placeholder={
                    groupConfig.notifiers.telegram_bot?.has_bot_token && !clearTgToken
                      ? '已安全保存，留空保持不变；输入新 Token 可覆盖'
                      : '例如：123456789:ABCdefGHIjklMNO...'
                  }
                />
                {groupConfig.notifiers.telegram_bot?.has_bot_token && (
                  <label class="checkbox-inline" style={{ fontSize: '12px', color: 'var(--ink-2)' }}>
                    <input
                      type="checkbox"
                      checked={clearTgToken}
                      onChange={(e) => setClearTgToken((e.target as HTMLInputElement).checked)}
                    />
                    <span>清除已保存的 Bot Token</span>
                  </label>
                )}
              </div>
              <div class="field">
                <label>Telegram Chat ID</label>
                <input
                  type="text"
                  value={tgChatId}
                  onInput={(e) => setTgChatId((e.target as HTMLInputElement).value)}
                  placeholder="例如：-1001234567890"
                />
              </div>
            </div>
          )}

          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={genericOn}
              onChange={(e) => setGenericOn((e.target as HTMLInputElement).checked)}
            />
            <span>启用通用 Webhook</span>
          </label>
          {genericOn && (
            <div class="field indent-field">
              <label>
                通用 Webhook URL（POST JSON）
                {groupConfig.notifiers.generic_webhook?.has_url && !clearGenericUrl && '（已配置）'}
              </label>
              <input
                type="url"
                value={genericUrl}
                onInput={(e) => {
                  setGenericUrl((e.target as HTMLInputElement).value);
                  setClearGenericUrl(false);
                }}
                placeholder={
                  groupConfig.notifiers.generic_webhook?.has_url && !clearGenericUrl
                    ? '已安全保存，留空保持不变；输入新 URL 可覆盖'
                    : 'https://example.com/webhook/fairshare'
                }
              />
              {groupConfig.notifiers.generic_webhook?.has_url && (
                <label class="checkbox-inline" style={{ fontSize: '12px', color: 'var(--ink-2)' }}>
                  <input
                    type="checkbox"
                    checked={clearGenericUrl}
                    onChange={(e) => setClearGenericUrl((e.target as HTMLInputElement).checked)}
                  />
                  <span>清除已保存的 Webhook URL</span>
                </label>
              )}
            </div>
          )}
        </div>

        <div class="settings-card-foot">
          <button type="button" class="btn btn-secondary btn-sm" onClick={handleTestNotify} disabled={testBusy}>
            {testBusy ? '发送中...' : '发送测试通知'}
          </button>
          <button type="submit" class="btn btn-primary btn-sm" disabled={alertBusy}>
            {alertBusy ? '保存中...' : '保存通知设置'}
          </button>
        </div>
      </form>

      {/* Card 5: Danger Zone (Operator only) */}
      {isOperator && (
      <div class="panel-card settings-card danger-card">
        <div class="settings-card-head">
          <h3>危险操作</h3>
          <p>归档会暂停本组访问与采集但保留数据；彻底删除会永久清空所有记录。</p>
        </div>
        <div class="danger-actions-row">
          <button type="button" class="btn btn-secondary btn-sm" onClick={handleArchive} disabled={dangerBusy}>
            归档此家庭组
          </button>
          <button
            type="button"
            class="btn btn-danger btn-sm"
            onClick={() => {
              setDeleteConfirm('');
              setShowDeleteModal(true);
            }}
            disabled={dangerBusy}
          >
            彻底删除此家庭组
          </button>
        </div>
      </div>
      )}

      {showDeleteModal && (
        <div class="modal-backdrop" onClick={() => setShowDeleteModal(false)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>确认彻底删除</h3>
              <button type="button" class="icon-btn" onClick={() => setShowDeleteModal(false)}>
                ×
              </button>
            </div>
            <form onSubmit={handleConfirmDelete} class="modal-body">
              <p class="danger-copy">
                请输入家庭组名称 <strong>{groupConfig.group_name}</strong> 以确认永久删除所有成员、设备与历史数据：
              </p>
              <div class="field">
                <input
                  type="text"
                  value={deleteConfirm}
                  onInput={(e) => setDeleteConfirm((e.target as HTMLInputElement).value)}
                  placeholder={groupConfig.group_name}
                  autoFocus
                />
              </div>
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" onClick={() => setShowDeleteModal(false)}>
                  取消
                </button>
                <button
                  type="submit"
                  class="btn btn-danger"
                  disabled={dangerBusy || deleteConfirm.trim() !== groupConfig.group_name}
                >
                  {dangerBusy ? '删除中...' : '确认永久删除'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
