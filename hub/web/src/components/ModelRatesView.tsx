import { useEffect, useState } from 'preact/hooks';
import { ApiError, hubApi } from '../api';
import type { ModelRateEntry, ModelRates, PoolId } from '../types';
import { ConfirmDialog, NumberInput, Select } from './ui';

interface ModelRatesViewProps {
  rates: ModelRates | null;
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

export function ModelRatesView({ rates, onRefresh, notify }: ModelRatesViewProps) {
  const [editing, setEditing] = useState<EditModelState | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [deletingModel, setDeletingModel] = useState<{
    modelId: string;
    referencingAliases: string[];
  } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setEditing(null);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  if (!rates) {
    return (
      <div class="view-stage">
        <div class="empty-card">
          <h3>正在加载模型倍率表...</h3>
        </div>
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

  async function saveModel(e: Event) {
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
      setErr('单价须 >= 0 且计额倍率须在 (0, 20] 之间');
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
    try {
      await hubApi.updateGlobalRates({ ...rates, models: nextModels, aliases: nextAliases });
      notify(`已保存模型「${id}」并同步至全部家庭组`);
      setEditing(null);
      await onRefresh();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  }

  function requestDeleteModel(modelId: string) {
    if (!rates) return;
    if (Object.keys(rates.models).length <= 1) {
      notify('至少需保留 1 个模型费率配置');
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
    try {
      await hubApi.updateGlobalRates({ ...rates, models: nextModels, aliases: nextAliases });
      notify(`已删除模型「${modelId}」`);
      setDeletingModel(null);
      await onRefresh();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : '删除失败');
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div class="view-stage">
      <div class="page-head">
        <div>
          <h2 class="page-title">模型倍率（全局）</h2>
          <p class="page-sub">
            全 Hub 共用的官方 API 单价与计额倍率表；修改后立即同步应用到所有活跃家庭组。
          </p>
        </div>
        <button type="button" class="btn btn-primary" onClick={openNew}>
          + 新增模型
        </button>
      </div>

      <div class="panel-card">
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>模型 ID</th>
                <th>所属池</th>
                <th class="num">输入 $/1M</th>
                <th class="num">缓存读 $/1M</th>
                <th class="num">缓存写 $/1M</th>
                <th class="num">输出 $/1M</th>
                <th class="num">计额倍率</th>
                <th class="actions-col">操作</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(([id, entry]) => (
                <tr key={id}>
                  <td class="mono">{id}</td>
                  <td>
                    <span class="pill pill-muted">
                      {entry.pool_id === 'gemini' ? 'Gemini' : '3P'}
                    </span>
                  </td>
                  <td class="num tnum">${entry.input_per_1m_usd}</td>
                  <td class="num tnum">${entry.cache_read_per_1m_usd}</td>
                  <td class="num tnum">${entry.cache_creation_per_1m_usd}</td>
                  <td class="num tnum">${entry.output_per_1m_usd}</td>
                  <td class="num tnum">
                    <strong>{entry.quota_multiplier}x</strong>
                  </td>
                  <td class="actions-col">
                    <div class="row-actions">
                      <button
                        type="button"
                        class="btn btn-secondary btn-xs"
                        onClick={() => openEdit(id, entry)}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        class="btn btn-danger-ghost btn-xs"
                        onClick={() => requestDeleteModel(id)}
                      >
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {editing && (
        <div class="modal-backdrop" onClick={() => setEditing(null)}>
          <div class="modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div class="modal-head">
              <h3>{editing.isNew ? '新增模型费率' : `编辑模型：${editing.originalId}`}</h3>
              <button type="button" class="icon-btn" onClick={() => setEditing(null)}>
                ×
              </button>
            </div>
            <form onSubmit={saveModel} class="modal-body">
              <div class="field-row">
                <div class="field">
                  <label>模型 ID</label>
                  <input
                    type="text"
                    value={editing.modelId}
                    onInput={(e) =>
                      setEditing({ ...editing, modelId: (e.target as HTMLInputElement).value })
                    }
                    placeholder="例如：gemini-3.5-pro"
                    autoFocus
                  />
                </div>
                <div class="field">
                  <label>所属额度池</label>
                  <Select
                    value={editing.pool_id}
                    options={[
                      { value: 'gemini', label: 'Gemini' },
                      { value: '3p', label: 'Claude / GPT (3P)' },
                    ]}
                    onChange={(val) =>
                      setEditing({
                        ...editing,
                        pool_id: val as PoolId,
                      })
                    }
                    ariaLabel="所属额度池"
                  />
                </div>
              </div>

              <div class="field-row">
                <div class="field">
                  <label>输入单价 ($/1M tokens)</label>
                  <NumberInput
                    value={editing.input_per_1m_usd}
                    onInput={(val) =>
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
                <div class="field">
                  <label>输出单价 ($/1M tokens)</label>
                  <NumberInput
                    value={editing.output_per_1m_usd}
                    onInput={(val) =>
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

              <div class="field-row">
                <div class="field">
                  <label>缓存读取 ($/1M tokens)</label>
                  <NumberInput
                    value={editing.cache_read_per_1m_usd}
                    onInput={(val) =>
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
                <div class="field">
                  <label>缓存写入 ($/1M tokens)</label>
                  <NumberInput
                    value={editing.cache_creation_per_1m_usd}
                    onInput={(val) =>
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

              <div class="field">
                <label>计额倍率（quota_multiplier，范围 0 ~ 20）</label>
                <NumberInput
                  value={editing.quota_multiplier}
                  onInput={(val) =>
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

              {err && <div class="form-error">{err}</div>}
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" onClick={() => setEditing(null)}>
                  取消
                </button>
                <button type="submit" class="btn btn-primary" disabled={busy}>
                  {busy ? '保存中...' : '保存'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deletingModel)}
        title="删除模型费率"
        description={
          deletingModel
            ? `确定删除模型「${deletingModel.modelId}」的自定义费率吗？${
                deletingModel.referencingAliases.length > 0
                  ? `\n同时将移除指向该模型的 ${deletingModel.referencingAliases.length} 条别名（${deletingModel.referencingAliases.join('、')}）。`
                  : ''
              }`
            : ''
        }
        confirmLabel="确认删除"
        danger
        busy={deleteBusy}
        onConfirm={confirmDeleteModel}
        onCancel={() => setDeletingModel(null)}
      />
    </div>
  );
}
