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
import { useI18n } from '@/i18n';
import type { PoolId, WindowType } from '@/types';

export function WindowCapsCard({
  section,
  groupId,
  windows,
  onRefresh,
  notify,
}: WindowCapsCardProps) {
  const { t } = useI18n();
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
      setCapErrors((prev) => ({ ...prev, [key]: t('settings.caps.capInvalid') }));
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
      notify(
        t('settings.caps.capUpdatedToast', {
          pool: pool === 'gemini' ? 'Gemini' : '3P',
          window: win,
          value: val,
        }),
      );
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('settings.caps.capUpdateFailed'));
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
        notify(t('settings.caps.resetToast', { label }));
      } else {
        await hubApi.recalibrateWindow(groupId, pool, win);
        notify(t('settings.caps.recalibrateToast', { label }));
      }
      setWinConfirm(null);
      await onRefresh();
    } catch (err) {
      notify(
        err instanceof ApiError
          ? err.message
          : action === 'reset'
            ? t('settings.caps.resetFailed')
            : t('settings.caps.recalibrateFailed'),
      );
    } finally {
      setWinBusyKey(null);
    }
  }

  const winConfirmLabel = winConfirm
    ? `${winConfirm.pool === 'gemini' ? 'Gemini' : '3P'} ${winConfirm.win}`
    : '';

  function capSourceLabel(src: string): string {
    if (src === 'auto_median') return t('settings.caps.sourceAutoMedian');
    if (src === 'admin_override') return t('settings.caps.sourceManual');
    return t('settings.caps.sourcePreset');
  }

  if (section !== 'rules') return null;

  return (
    <>
      {/* Quota Window Caps */}
      <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
        <div>
          <h3 className="inline-flex items-center gap-1.5 text-base font-semibold text-foreground">
            <span>{t('settings.caps.title')}</span>
            <InfoTip content={t('settings.caps.tip')} label={t('settings.caps.tipLabel')} />
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('settings.caps.desc')}</p>
        </div>

        <div
          tabIndex={0}
          role="region"
          aria-label={t('settings.caps.tableAria')}
          className="overflow-x-auto rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <table className="w-full min-w-155 border-collapse text-left text-sm">
            <thead>
              <tr className="text-xs font-medium text-muted-foreground">
                <th className="px-3 py-2 font-medium">{t('settings.caps.colPool')}</th>
                <th className="px-3 py-2 font-medium">
                  <span className="inline-flex items-center gap-1">
                    <span>{t('settings.caps.colSource')}</span>
                    <InfoTip
                      content={t('settings.caps.sourceTip')}
                      label={t('settings.caps.sourceTipLabel')}
                    />
                  </span>
                </th>
                <th className="px-3 py-2 font-medium">{t('settings.caps.colCap')}</th>
                <th className="px-3 py-2 text-right font-medium">
                  {t('settings.caps.colActions')}
                </th>
              </tr>
            </thead>
            <tbody>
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
                  <tr key={key} className="transition-colors hover:bg-secondary/65">
                    <td className="px-3 py-2.5 font-medium text-foreground first:rounded-l-xl">
                      <div className="flex items-center gap-2">
                        <PoolBrandIcon poolId={w.pool_id} className="size-4" />
                        <span>
                          {w.pool_id === 'gemini' ? 'Gemini' : 'Claude / GPT (3P)'} ·{' '}
                          {w.window_type}
                        </span>
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge variant="muted">{capSourceLabel(w.cap_source)}</Badge>
                    </td>
                    <td className="px-3 py-2.5">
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
                            className="w-28 bg-background dark:bg-secondary/80"
                            ariaLabel={t('settings.caps.capAria', {
                              pool: w.pool_id === 'gemini' ? 'Gemini' : '3P',
                              window: w.window_type,
                            })}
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
                            {t('settings.caps.save')}
                          </Button>
                        </div>
                        {capErr && (
                          <p id={capErrId} className="text-xs text-destructive">
                            {capErr}
                          </p>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right last:rounded-r-xl">
                      <div className="inline-flex items-center justify-end gap-1">
                        <ActionIconButton
                          label={t('settings.caps.reset')}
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
                          label={t('settings.caps.recalibrate')}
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
        title={
          winConfirm?.action === 'reset'
            ? t('settings.caps.confirmResetTitle')
            : t('settings.caps.confirmRecalibrateTitle')
        }
        description={
          winConfirm?.action === 'reset'
            ? t('settings.caps.confirmResetDesc', { label: winConfirmLabel })
            : t('settings.caps.confirmRecalibrateDesc', { label: winConfirmLabel })
        }
        confirmLabel={
          winConfirm?.action === 'reset'
            ? t('settings.caps.confirmResetBtn')
            : t('settings.caps.confirmRecalibrateBtn')
        }
        danger={winConfirm?.action === 'reset'}
        busy={Boolean(winConfirm && winBusyKey === `${winConfirm.pool}:${winConfirm.win}`)}
        onConfirm={executeWindowConfirm}
        onCancel={() => setWinConfirm(null)}
      />
    </>
  );
}
