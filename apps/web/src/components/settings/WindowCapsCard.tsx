import { RefreshCw, RotateCcw } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import type { WindowCapsCardProps } from '@/components/settings/types';
import {
  ActionIconButton,
  ConfirmDialog,
  InfoTip,
  NumberInput,
} from '@/components/shared/AppPrimitives';
import { PoolBrandIcon } from '@/components/shared/BrandIcons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { PoolId, WindowType } from '@/types';
import { formatCapSource } from '@/utils';

export function WindowCapsCard({
  section,
  groupId,
  windows,
  onRefresh,
  notify,
}: WindowCapsCardProps) {
  const [capDrafts, setCapDrafts] = useState<Record<string, string>>({});
  const [capErrors, setCapErrors] = useState<Record<string, string>>({});
  const prevSavedCapsRef = useRef<Record<string, string>>({});
  const [winBusyKey, setWinBusyKey] = useState<string | null>(null);
  const [winConfirm, setWinConfirm] = useState<{
    action: 'reset' | 'recalibrate';
    pool: PoolId;
    win: WindowType;
  } | null>(null);

  const capBaseId = useId();

  useEffect(() => {
    const nextSaved: Record<string, string> = {};
    for (const w of windows) {
      nextSaved[`${w.pool_id}:${w.window_type}`] = String(w.cap_usd);
    }
    const prevSaved = prevSavedCapsRef.current;

    setCapDrafts((prevDrafts) => {
      const nextDrafts: Record<string, string> = {};
      for (const [key, savedVal] of Object.entries(nextSaved)) {
        const prevDraft = prevDrafts[key];
        const prevSavedVal = prevSaved[key];
        const isSavedByThisUpdate =
          savedVal !== prevSavedVal &&
          prevDraft !== undefined &&
          prevDraft.trim() !== '' &&
          Number(prevDraft.trim()) === Number(savedVal);
        const isDirty =
          prevDraft !== undefined && prevDraft !== prevSavedVal && !isSavedByThisUpdate;
        nextDrafts[key] = isDirty ? prevDraft : savedVal;
      }
      return nextDrafts;
    });

    setCapErrors((prevErrors) => {
      const nextErrors: Record<string, string> = {};
      for (const [key, errMsg] of Object.entries(prevErrors)) {
        if (key in nextSaved && nextSaved[key] === prevSaved[key]) {
          nextErrors[key] = errMsg;
        }
      }
      return nextErrors;
    });

    prevSavedCapsRef.current = nextSaved;
  }, [windows]);

  async function saveCap(pool: PoolId, win: WindowType) {
    const key = `${pool}:${win}`;
    const val = Number(capDrafts[key]);
    if (!Number.isFinite(val) || val <= 0) {
      setCapErrors((prev) => ({ ...prev, [key]: '估算基准金额须大于 0' }));
      return;
    }
    setCapErrors((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setWinBusyKey(key);
    try {
      await hubApi.overrideWindowCap(groupId, pool, win, val);
      notify(`已更新 ${pool === 'gemini' ? 'Gemini' : '3P'} ${win} 估算基准为 $${val}`);
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '更新估算基准失败，请稍后重试');
    } finally {
      setWinBusyKey(null);
    }
  }

  async function executeWindowConfirm() {
    if (!winConfirm) return;
    const { action, pool, win } = winConfirm;
    const key = `${pool}:${win}`;
    const label = `${pool === 'gemini' ? 'Gemini' : '3P'} ${win}`;
    setWinBusyKey(key);
    try {
      if (action === 'reset') {
        await hubApi.resetWindow(groupId, pool, win);
        notify(`已重置 ${label} 统计起点`);
      } else {
        await hubApi.recalibrateWindow(groupId, pool, win);
        notify(`已触发 ${label} 自动重新校准`);
      }
      setWinConfirm(null);
      await onRefresh();
    } catch (err) {
      notify(
        err instanceof ApiError
          ? err.message
          : action === 'reset'
            ? '重置失败，请稍后重试'
            : '触发校准失败，请稍后重试',
      );
    } finally {
      setWinBusyKey(null);
    }
  }

  const winConfirmLabel = winConfirm
    ? `${winConfirm.pool === 'gemini' ? 'Gemini' : '3P'} ${winConfirm.win}`
    : '';

  if (section !== 'rules') return null;

  return (
    <>
      {/* Quota Window Caps */}
      <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
        <div>
          <h3 className="inline-flex items-center gap-1.5 text-base font-semibold text-foreground">
            <span>窗口估算基准与起算点</span>
            <InfoTip
              content="满池基准均为估算值：预设估算为项目经验初值；校准估算在采集 3 段干净官方快照后反推中位数并覆盖预设；手动保存后将锁定为手动基准，不再被自动校准改写。仅在官方异常提前清零时才需点击「重置窗口计数」。"
              label="窗口估算基准与重置说明"
            />
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            调整各模型池的 5 小时 / 7 天估算满池基准（仅用于家庭分摊参考，非 Google
            官方美元额度），或重置窗口计数与自动校准状态。
          </p>
        </div>

        <div className="overflow-x-auto rounded-xl border border-border bg-background">
          <table className="w-full min-w-155 border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
                <th className="px-4 py-2.5 font-medium">模型池 / 周期</th>
                <th className="px-4 py-2.5 font-medium">
                  <span className="inline-flex items-center gap-1">
                    <span>基准来源</span>
                    <InfoTip
                      content="预设估算、校准估算与手动基准均为分摊参考值，非 Google 官方公布的美元额度。"
                      label="基准来源说明"
                    />
                  </span>
                </th>
                <th className="px-4 py-2.5 font-medium">估算基准 (USD)</th>
                <th className="px-4 py-2.5 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {windows.map((w) => {
                const key = `${w.pool_id}:${w.window_type}`;
                const busy = winBusyKey === key;
                const capErr = capErrors[key];
                const capErrId = `${capBaseId}-err-${key}`;
                const capRaw = (capDrafts[key] ?? String(w.cap_usd)).trim();
                const capParsed = Number(capRaw);
                const hasCapChanges =
                  capRaw !== String(w.cap_usd) &&
                  (!Number.isFinite(capParsed) || capParsed !== w.cap_usd);
                return (
                  <tr key={key} className="transition-colors hover:bg-muted/40">
                    <td className="px-4 py-3 font-medium text-foreground">
                      <div className="flex items-center gap-2">
                        <PoolBrandIcon poolId={w.pool_id} className="size-4" />
                        <span>
                          {w.pool_id === 'gemini' ? 'Gemini' : 'Claude / GPT (3P)'} ·{' '}
                          {w.window_type}
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant="muted">{formatCapSource(w.cap_source)}</Badge>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-2">
                          <NumberInput
                            value={capDrafts[key] ?? String(w.cap_usd)}
                            onChange={(val) => {
                              setCapDrafts((prev) => ({
                                ...prev,
                                [key]: val,
                              }));
                              if (capErr) {
                                setCapErrors((prev) => {
                                  const next = { ...prev };
                                  delete next[key];
                                  return next;
                                });
                              }
                            }}
                            min={0.01}
                            step="any"
                            prefix="$"
                            compact
                            className="w-28"
                            ariaLabel={`${w.pool_id === 'gemini' ? 'Gemini' : '3P'} ${w.window_type} 估算基准`}
                            ariaInvalid={Boolean(capErr)}
                            ariaDescribedBy={capErr ? capErrId : undefined}
                          />
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={busy || !hasCapChanges}
                            onClick={() => void saveCap(w.pool_id, w.window_type)}
                          >
                            保存
                          </Button>
                        </div>
                        {capErr && (
                          <p id={capErrId} className="text-xs text-destructive">
                            {capErr}
                          </p>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1">
                        <ActionIconButton
                          label="重置窗口计数"
                          disabled={busy}
                          onClick={() =>
                            setWinConfirm({
                              action: 'reset',
                              pool: w.pool_id,
                              win: w.window_type,
                            })
                          }
                        >
                          <RotateCcw className="size-3.5" />
                        </ActionIconButton>
                        <ActionIconButton
                          label="重新校准基准"
                          disabled={busy}
                          onClick={() =>
                            setWinConfirm({
                              action: 'recalibrate',
                              pool: w.pool_id,
                              win: w.window_type,
                            })
                          }
                        >
                          <RefreshCw className="size-3.5" />
                        </ActionIconButton>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Window Reset / Recalibrate Confirm */}
      <ConfirmDialog
        open={Boolean(winConfirm)}
        title={winConfirm?.action === 'reset' ? '重置窗口统计起点' : '重新校准估算基准'}
        description={
          winConfirm?.action === 'reset'
            ? `将从当前时刻重新起算 ${winConfirmLabel} 的成员消耗，仅建议在官方配额异常提前清零时使用。`
            : `将重置 ${winConfirmLabel} 的校准样本，并在采集满 3 段干净官方快照后重新推算满池基准。`
        }
        confirmLabel={winConfirm?.action === 'reset' ? '重置窗口' : '重新校准'}
        danger={winConfirm?.action === 'reset'}
        busy={Boolean(winConfirm && winBusyKey === `${winConfirm.pool}:${winConfirm.win}`)}
        onConfirm={executeWindowConfirm}
        onCancel={() => setWinConfirm(null)}
      />
    </>
  );
}
