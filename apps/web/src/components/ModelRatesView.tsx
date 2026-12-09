import { Pencil, Trash2 } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import {
  ActionIconButton,
  ConfirmDialog,
  DialogBody,
  NumberInput,
  SimpleSelect,
} from '@/components/shared/AppPrimitives';
import { ModelBrandIcon } from '@/components/shared/BrandIcons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { ModelRateEntry, ModelRates, PoolId } from '@/types';

interface ModelRatesViewProps {
  groupId?: string;
  rates: ModelRates | null;
  readOnly?: boolean;
  onEditClick?: () => void;
  onSave?: (next: ModelRates) => Promise<void>;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

interface EditModelState {
  isNew: boolean;
  originalId: string;
  modelId: string;
  pool_id: PoolId;
  input_per_1m_usd: string;
  cache_read_per_1m_usd: string;
  cache_creation_per_1m_usd: string;
  output_per_1m_usd: string;
  quota_multiplier: string;
}

function isNumericDraftChanged(draft: string, saved: number): boolean {
  const trimmed = draft.trim();
  if (!trimmed) return true;
  const n = Number(trimmed);
  return !Number.isFinite(n) || n !== saved;
}

export function ModelRatesView({
  groupId,
  rates,
  readOnly = false,
  onEditClick,
  onSave,
  onRefresh,
  notify,
}: ModelRatesViewProps) {
  const [editing, setEditing] = useState<EditModelState | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [deletingModel, setDeletingModel] = useState<{
    modelId: string;
    referencingAliases: string[];
  } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const modelIdFieldId = useId();
  const poolFieldId = useId();
  const inputPriceId = useId();
  const outputPriceId = useId();
  const cacheReadId = useId();
  const cacheWriteId = useId();
  const multiplierId = useId();

  if (!rates) {
    return (
      <div className="flex flex-col gap-5" aria-busy="true" aria-label="正在加载模型费率">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-2">
            <div className="h-6 w-28 rounded bg-muted" />
            <div className="h-4 w-80 rounded bg-muted" />
          </div>
        </div>
        <div className="h-72 rounded-2xl bg-card" />
      </div>
    );
  }

  const entries = Object.entries(rates.models).sort(([a], [b]) => a.localeCompare(b));

  function openNew() {
    setEditing({
      isNew: true,
      originalId: '',
      modelId: '',
      pool_id: 'gemini',
      input_per_1m_usd: '2.0',
      cache_read_per_1m_usd: '0.1',
      cache_creation_per_1m_usd: '2.0',
      output_per_1m_usd: '10.0',
      quota_multiplier: '1.0',
    });
    setErr(null);
  }

  function openEdit(modelId: string, entry: ModelRateEntry) {
    setEditing({
      isNew: false,
      originalId: modelId,
      modelId,
      pool_id: entry.pool_id,
      input_per_1m_usd: String(entry.input_per_1m_usd),
      cache_read_per_1m_usd: String(entry.cache_read_per_1m_usd),
      cache_creation_per_1m_usd: String(entry.cache_creation_per_1m_usd),
      output_per_1m_usd: String(entry.output_per_1m_usd),
      quota_multiplier: String(entry.quota_multiplier),
    });
    setErr(null);
  }

  async function saveModel(e: FormEvent) {
    e.preventDefault();
    if (!editing || !rates) return;
    const id = editing.modelId.trim().toLowerCase();
    if (!id) {
      setErr('请输入模型 ID');
      return;
    }
    const entry: ModelRateEntry = {
      pool_id: editing.pool_id,
      input_per_1m_usd: Number(editing.input_per_1m_usd),
      cache_read_per_1m_usd: Number(editing.cache_read_per_1m_usd),
      cache_creation_per_1m_usd: Number(editing.cache_creation_per_1m_usd),
      output_per_1m_usd: Number(editing.output_per_1m_usd),
      quota_multiplier: Number(editing.quota_multiplier),
    };
    if (
      !Number.isFinite(entry.input_per_1m_usd) ||
      entry.input_per_1m_usd < 0 ||
      !Number.isFinite(entry.cache_read_per_1m_usd) ||
      entry.cache_read_per_1m_usd < 0 ||
      !Number.isFinite(entry.cache_creation_per_1m_usd) ||
      entry.cache_creation_per_1m_usd < 0 ||
      !Number.isFinite(entry.output_per_1m_usd) ||
      entry.output_per_1m_usd < 0 ||
      !Number.isFinite(entry.quota_multiplier) ||
      entry.quota_multiplier <= 0 ||
      entry.quota_multiplier > 20
    ) {
      setErr('单价须不小于 0，且计额倍率须在 0 至 20 之间');
      return;
    }

    const nextModels = { ...rates.models };
    const nextAliases = { ...rates.aliases };
    if (!editing.isNew && editing.originalId !== id) {
      delete nextModels[editing.originalId];
      // Retarget any aliases pointing to the renamed model so they don't dangle
      for (const [aliasKey, target] of Object.entries(nextAliases)) {
        if (target === editing.originalId) {
          nextAliases[aliasKey] = id;
        }
      }
    }
    nextModels[id] = entry;

    setBusy(true);
    setErr(null);
    const nextRates: ModelRates = { ...rates, models: nextModels, aliases: nextAliases };
    try {
      if (onSave) {
        await onSave(nextRates);
      } else if (groupId) {
        await hubApi.updateGroupRates(groupId, nextRates);
      }
      await onRefresh();
      notify(`已保存本组模型「${id}」`);
      setEditing(null);
    } catch (error) {
      setErr(error instanceof ApiError ? error.message : '保存失败，请检查网络后重试');
    } finally {
      setBusy(false);
    }
  }

  function requestDeleteModel(modelId: string) {
    if (!rates) return;
    if (Object.keys(rates.models).length <= 1) {
      notify('至少需保留 1 个模型费率');
      return;
    }
    const referencingAliases = Object.entries(rates.aliases)
      .filter(([, target]) => target === modelId)
      .map(([k]) => k);
    setDeletingModel({ modelId, referencingAliases });
  }

  async function confirmDeleteModel() {
    if (!rates || !deletingModel) return;
    const { modelId, referencingAliases } = deletingModel;
    const nextModels = { ...rates.models };
    delete nextModels[modelId];
    const nextAliases = { ...rates.aliases };
    for (const k of referencingAliases) {
      delete nextAliases[k];
    }
    setDeleteBusy(true);
    const nextRates: ModelRates = { ...rates, models: nextModels, aliases: nextAliases };
    try {
      if (onSave) {
        await onSave(nextRates);
      } else if (groupId) {
        await hubApi.updateGroupRates(groupId, nextRates);
      }
      await onRefresh();
      notify(`已删除模型「${modelId}」`);
      setDeletingModel(null);
    } catch (e) {
      notify(e instanceof ApiError ? e.message : '删除失败，请稍后重试');
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">模型费率</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            本家庭组使用的参考 API 单价与计额倍率（用于将 Token
            折算为估算美元与共享池计额，非官方账单）。
          </p>
        </div>
        {!readOnly ? (
          <Button type="button" size="sm" onClick={openNew}>
            + 新增模型
          </Button>
        ) : (
          onEditClick && (
            <Button type="button" variant="secondary" size="sm" onClick={onEditClick}>
              <Pencil className="size-3.5" />
              编辑费率
            </Button>
          )
        )}
      </div>

      <div className="overflow-x-auto rounded-xl border border-border bg-background">
        <table className="w-full min-w-185 border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
              <th className="px-4 py-2.5 font-medium">模型 ID</th>
              <th className="px-4 py-2.5 font-medium">所属池</th>
              <th className="px-4 py-2.5 text-right font-medium">输入 $/1M</th>
              <th className="px-4 py-2.5 text-right font-medium">缓存读 $/1M</th>
              <th className="px-4 py-2.5 text-right font-medium">缓存写 $/1M</th>
              <th className="px-4 py-2.5 text-right font-medium">输出 $/1M</th>
              <th className="px-4 py-2.5 text-right font-medium">计额倍率</th>
              {!readOnly && <th className="px-4 py-2.5 text-right font-medium">操作</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {entries.map(([id, entry]) => (
              <tr key={id} className="transition-colors hover:bg-muted/40">
                <td className="px-4 py-3 font-medium text-foreground">
                  <div className="flex items-center gap-2.5">
                    <ModelBrandIcon modelId={id} className="size-4" />
                    <span className="mono text-sm">{id}</span>
                  </div>
                </td>
                <td className="px-4 py-3">
                  <Badge variant="muted">{entry.pool_id === 'gemini' ? 'Gemini' : '3P'}</Badge>
                </td>
                <td className="tnum px-4 py-3 text-right text-muted-foreground">
                  ${entry.input_per_1m_usd}
                </td>
                <td className="tnum px-4 py-3 text-right text-muted-foreground">
                  ${entry.cache_read_per_1m_usd}
                </td>
                <td className="tnum px-4 py-3 text-right text-muted-foreground">
                  ${entry.cache_creation_per_1m_usd}
                </td>
                <td className="tnum px-4 py-3 text-right text-muted-foreground">
                  ${entry.output_per_1m_usd}
                </td>
                <td className="tnum px-4 py-3 text-right">
                  <Badge
                    variant={
                      entry.quota_multiplier > 1
                        ? 'warning'
                        : entry.quota_multiplier < 1
                          ? 'success'
                          : 'secondary'
                    }
                    tnum
                  >
                    {entry.quota_multiplier}×
                  </Badge>
                </td>
                {!readOnly && (
                  <td className="px-4 py-3 text-right">
                    <div className="inline-flex items-center justify-end gap-1">
                      <ActionIconButton label="编辑模型" onClick={() => openEdit(id, entry)}>
                        <Pencil className="size-3.5" />
                      </ActionIconButton>
                      <ActionIconButton
                        label="删除模型"
                        destructive
                        onClick={() => requestDeleteModel(id)}
                      >
                        <Trash2 className="size-3.5" />
                      </ActionIconButton>
                    </div>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Add / Edit Model Rate Dialog */}
      {!readOnly && (
        <Dialog
          open={Boolean(editing)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !busy) setEditing(null);
          }}
        >
          <DialogContent className="sm:max-w-130">
            <DialogHeader>
              <DialogTitle>
                {editing?.isNew ? '新增模型费率' : `编辑模型：${editing?.originalId ?? ''}`}
              </DialogTitle>
            </DialogHeader>
            {editing && (
              <form onSubmit={saveModel} className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <DialogBody className="flex flex-col gap-4">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={modelIdFieldId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        模型 ID
                      </label>
                      <Input
                        id={modelIdFieldId}
                        type="text"
                        value={editing.modelId}
                        onChange={(e) => setEditing({ ...editing, modelId: e.target.value })}
                        placeholder="gemini-4-hydrogen"
                        autoFocus
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={poolFieldId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        所属额度池
                      </label>
                      <SimpleSelect
                        id={poolFieldId}
                        value={editing.pool_id}
                        options={[
                          { value: 'gemini', label: 'Gemini' },
                          { value: '3p', label: 'Claude / GPT (3P)' },
                        ]}
                        onValueChange={(val) =>
                          setEditing({
                            ...editing,
                            pool_id: val as PoolId,
                          })
                        }
                        ariaLabel="所属额度池"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={inputPriceId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        输入单价 ($/1M tokens)
                      </label>
                      <NumberInput
                        id={inputPriceId}
                        value={editing.input_per_1m_usd}
                        onChange={(val) =>
                          setEditing({
                            ...editing,
                            input_per_1m_usd: val,
                          })
                        }
                        min={0}
                        step="any"
                        prefix="$"
                        ariaLabel="输入单价"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={outputPriceId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        输出单价 ($/1M tokens)
                      </label>
                      <NumberInput
                        id={outputPriceId}
                        value={editing.output_per_1m_usd}
                        onChange={(val) =>
                          setEditing({
                            ...editing,
                            output_per_1m_usd: val,
                          })
                        }
                        min={0}
                        step="any"
                        prefix="$"
                        ariaLabel="输出单价"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={cacheReadId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        缓存读取 ($/1M tokens)
                      </label>
                      <NumberInput
                        id={cacheReadId}
                        value={editing.cache_read_per_1m_usd}
                        onChange={(val) =>
                          setEditing({
                            ...editing,
                            cache_read_per_1m_usd: val,
                          })
                        }
                        min={0}
                        step="any"
                        prefix="$"
                        ariaLabel="缓存读取单价"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={cacheWriteId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        缓存写入 ($/1M tokens)
                      </label>
                      <NumberInput
                        id={cacheWriteId}
                        value={editing.cache_creation_per_1m_usd}
                        onChange={(val) =>
                          setEditing({
                            ...editing,
                            cache_creation_per_1m_usd: val,
                          })
                        }
                        min={0}
                        step="any"
                        prefix="$"
                        ariaLabel="缓存写入单价"
                      />
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={multiplierId}
                      className="text-xs font-medium text-muted-foreground"
                    >
                      计额倍率（范围 0 ~ 20）
                    </label>
                    <NumberInput
                      id={multiplierId}
                      value={editing.quota_multiplier}
                      onChange={(val) =>
                        setEditing({
                          ...editing,
                          quota_multiplier: val,
                        })
                      }
                      min={0.01}
                      max={20}
                      step="any"
                      suffix="×"
                      ariaLabel="计额倍率"
                    />
                  </div>

                  {err && (
                    <div className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15">
                      {err}
                    </div>
                  )}
                </DialogBody>
                <DialogFooter>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => setEditing(null)}
                  >
                    取消
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={
                      busy ||
                      !editing ||
                      (editing.isNew
                        ? editing.modelId.trim().length === 0
                        : (() => {
                            const orig = rates?.models[editing.originalId];
                            if (!orig) return false;
                            const hasDiff =
                              editing.modelId.trim().toLowerCase() !== editing.originalId ||
                              editing.pool_id !== orig.pool_id ||
                              isNumericDraftChanged(
                                editing.input_per_1m_usd,
                                orig.input_per_1m_usd,
                              ) ||
                              isNumericDraftChanged(
                                editing.cache_read_per_1m_usd,
                                orig.cache_read_per_1m_usd,
                              ) ||
                              isNumericDraftChanged(
                                editing.cache_creation_per_1m_usd,
                                orig.cache_creation_per_1m_usd,
                              ) ||
                              isNumericDraftChanged(
                                editing.output_per_1m_usd,
                                orig.output_per_1m_usd,
                              ) ||
                              isNumericDraftChanged(
                                editing.quota_multiplier,
                                orig.quota_multiplier,
                              );
                            return !hasDiff;
                          })())
                    }
                  >
                    {busy ? '保存中…' : '保存'}
                  </Button>
                </DialogFooter>
              </form>
            )}
          </DialogContent>
        </Dialog>
      )}

      {!readOnly && (
        <ConfirmDialog
          open={Boolean(deletingModel)}
          title={`删除模型「${deletingModel?.modelId ?? ''}」？`}
          description={
            deletingModel
              ? `删除后将按默认回退逻辑估算该模型用量。${
                  deletingModel.referencingAliases.length > 0
                    ? `同时将移除指向该模型的 ${deletingModel.referencingAliases.length} 条别名（${deletingModel.referencingAliases.join('、')}）。`
                    : ''
                }`
              : ''
          }
          confirmLabel="删除模型"
          danger
          busy={deleteBusy}
          onConfirm={confirmDeleteModel}
          onCancel={() => setDeletingModel(null)}
        />
      )}
    </div>
  );
}
