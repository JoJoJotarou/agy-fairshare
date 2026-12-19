import { AlertTriangle, ArrowRight, Pencil, RefreshCw, Search, Trash2 } from 'lucide-react';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import {
  ActionIconButton,
  ConfirmDialog,
  DialogBody,
  DialogForm,
  ErrorMessage,
  MultiplierBadge,
  NumberInput,
  SimpleSelect,
} from '@/components/shared/AppPrimitives';
import { ModelBrandIcon } from '@/components/shared/BrandIcons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNowTick } from '@/hooks/useHubData';
import { useOptionalUserPreferences } from '@/hooks/useUserPreferences';
import { useI18n } from '@/i18n';
import {
  buildDisplayRateRows,
  lookupUpstreamPrice,
  normalizeModelPriceSource,
  type UnpricedModelSummary,
} from '@/lib/modelRatesHelpers';
import { formatMonthDayTimeInTimeZone } from '@/lib/timezone';
import { cn } from '@/lib/utils';
import type {
  AdminRatesSyncResponse,
  ModelPriceSource,
  ModelRateEntry,
  ModelRates,
  PoolId,
  UpstreamProviderId,
  UpstreamProviderSyncMeta,
  UpstreamResolvedPrice,
  UpstreamSyncStatus,
} from '@/types';
import { formatRateUsd, formatRelativeTime } from '@/utils';

interface ModelRatesViewProps {
  groupId?: string;
  rates: ModelRates | null;
  upstreamSync?: UpstreamSyncStatus | null;
  upstreamPrices?: Record<string, UpstreamResolvedPrice> | null;
  observedModels?: readonly string[] | null;
  unpricedModels?: UnpricedModelSummary[];
  readOnly?: boolean;
  onEditClick?: () => void;
  onSave?: (next: ModelRates) => Promise<void>;
  onSyncUpstream?: () => Promise<AdminRatesSyncResponse | void>;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

interface EditModelState {
  isNew: boolean;
  originalId: string;
  modelId: string;
  pool_id: PoolId;
  poolTouched: boolean;
  price_source: ModelPriceSource;
  input_per_1m_usd: string;
  cache_read_per_1m_usd: string;
  cache_creation_per_1m_usd: string;
  output_per_1m_usd: string;
  quota_multiplier: string;
}

interface AddAliasState {
  alias: string;
  target: string;
}

const PROVIDER_ORDER: readonly UpstreamProviderId[] = ['google', 'anthropic'];

function isNumericDraftChanged(draft: string, saved: number): boolean {
  const trimmed = draft.trim();
  if (!trimmed) return true;
  const n = Number(trimmed);
  return !Number.isFinite(n) || n !== saved;
}

export function ModelRatesView({
  groupId,
  rates,
  upstreamSync = null,
  upstreamPrices = null,
  observedModels = null,
  unpricedModels = [],
  readOnly = false,
  onEditClick,
  onSave,
  onSyncUpstream,
  onRefresh,
  notify,
}: ModelRatesViewProps) {
  const { locale, t } = useI18n();
  const nowMs = useNowTick();
  const effectiveTimezone = useOptionalUserPreferences()?.effectiveTimezone;

  const [editing, setEditing] = useState<EditModelState | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [deletingModel, setDeletingModel] = useState<{
    modelId: string;
    referencingAliases: string[];
  } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [addingAlias, setAddingAlias] = useState<AddAliasState | null>(null);
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasErr, setAliasErr] = useState<string | null>(null);
  const [deletingAliasKey, setDeletingAliasKey] = useState<string | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogPool, setCatalogPool] = useState<'all' | PoolId>('all');
  const [catalogHideDeprecated, setCatalogHideDeprecated] = useState(true);

  const modelIdFieldId = useId();
  const poolLabelId = useId();
  const priceSourceLabelId = useId();
  const inputPriceId = useId();
  const outputPriceId = useId();
  const cacheReadId = useId();
  const cacheWriteId = useId();
  const multiplierId = useId();
  const aliasInputId = useId();
  const aliasTargetLabelId = useId();

  const aliasTargetOptions = useMemo(() => {
    const configuredIds = Object.keys(rates?.models ?? {}).sort((a, b) => a.localeCompare(b));
    const configuredSet = new Set(configuredIds);
    const upstreamOnlyIds = Object.keys(upstreamPrices ?? {})
      .filter((id) => !configuredSet.has(id))
      .sort((a, b) => a.localeCompare(b));
    return [
      ...configuredIds.map((id) => ({
        value: id,
        label: id,
        hint: t('rates.aliasTargetConfiguredHint'),
      })),
      ...upstreamOnlyIds.map((id) => ({
        value: id,
        label: id,
        hint: t('rates.aliasTargetUpstreamHint'),
      })),
    ];
  }, [rates?.models, upstreamPrices, t]);

  const allCatalogEntries = useMemo(
    () => Object.entries(upstreamPrices ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    [upstreamPrices],
  );

  const filteredCatalogEntries = useMemo(() => {
    const query = catalogSearch.trim().toLowerCase();
    return allCatalogEntries.filter(([modelId, price]) => {
      if (catalogPool !== 'all' && price.pool_id !== catalogPool) return false;
      if (catalogHideDeprecated && price.deprecated) return false;
      if (query && !modelId.toLowerCase().includes(query)) return false;
      return true;
    });
  }, [allCatalogEntries, catalogPool, catalogHideDeprecated, catalogSearch]);

  if (!rates) {
    return (
      <div className="flex flex-col gap-5" aria-busy="true" aria-label={t('rates.loadingAria')}>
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

  const displayRows = buildDisplayRateRows(rates, upstreamPrices, observedModels);
  const aliasEntries = Object.entries(rates.aliases).sort(([a], [b]) => a.localeCompare(b));
  const totalUnpricedSteps = unpricedModels.reduce((sum, item) => sum + item.count, 0);
  const hasUpstreamCatalog = allCatalogEntries.length > 0;

  async function persistRates(nextRates: ModelRates) {
    if (onSave) {
      await onSave(nextRates);
    } else if (groupId) {
      await hubApi.updateGroupRates(groupId, nextRates);
    }
    await onRefresh();
  }

  async function handleSyncUpstream() {
    if (!onSyncUpstream || syncBusy) return;
    setSyncBusy(true);
    try {
      const res = await onSyncUpstream();
      await onRefresh();
      if (res && 'upstream_sync' in res) {
        const hasError = res.upstream_sync.providers.some((p) => p.status === 'error');
        const repriced = res.repriced_events ?? 0;
        if (hasError) {
          notify(t('rates.syncPartialErrorToast'));
        } else if (repriced > 0) {
          notify(
            t('rates.syncUpdatedRepricedToast', {
              count: res.upstream_sync.model_count,
              repriced,
            }),
          );
        } else if (res.changed) {
          notify(t('rates.syncUpdatedToast', { count: res.upstream_sync.model_count }));
        } else {
          notify(t('rates.syncUpToDateToast', { count: res.upstream_sync.model_count }));
        }
      } else {
        notify(t('rates.syncSuccessToast'));
      }
    } catch (error) {
      notify(error instanceof ApiError ? error.message : t('rates.syncFailedToast'));
    } finally {
      setSyncBusy(false);
    }
  }

  function openNew(preset?: { modelId: string; pool_id: PoolId }) {
    if (preset && Object.hasOwn(rates!.models, preset.modelId)) {
      openEdit(preset.modelId, rates!.models[preset.modelId]!);
      return;
    }
    const matched = preset ? lookupUpstreamPrice(preset.modelId, upstreamPrices) : null;
    const defaultSource: ModelPriceSource = preset ? (matched ? 'upstream' : 'custom') : 'upstream';
    const seed = matched ?? rates!.fallback_rate;
    setEditing({
      isNew: true,
      originalId: '',
      modelId: preset?.modelId ?? '',
      pool_id: matched?.pool_id ?? preset?.pool_id ?? 'gemini',
      poolTouched: false,
      price_source: defaultSource,
      input_per_1m_usd: String(seed.input_per_1m_usd),
      cache_read_per_1m_usd: String(seed.cache_read_per_1m_usd),
      cache_creation_per_1m_usd: String(seed.cache_creation_per_1m_usd),
      output_per_1m_usd: String(seed.output_per_1m_usd),
      quota_multiplier: '1.0',
    });
    setErr(null);
  }

  function openConfigureUpstream(
    modelId: string,
    seed: Pick<
      ModelRateEntry,
      | 'pool_id'
      | 'input_per_1m_usd'
      | 'cache_read_per_1m_usd'
      | 'cache_creation_per_1m_usd'
      | 'output_per_1m_usd'
    >,
  ) {
    if (Object.hasOwn(rates!.models, modelId)) {
      openEdit(modelId, rates!.models[modelId]!);
      return;
    }
    setEditing({
      isNew: true,
      originalId: '',
      modelId,
      pool_id: seed.pool_id,
      poolTouched: false,
      price_source: 'upstream',
      input_per_1m_usd: String(seed.input_per_1m_usd),
      cache_read_per_1m_usd: String(seed.cache_read_per_1m_usd),
      cache_creation_per_1m_usd: String(seed.cache_creation_per_1m_usd),
      output_per_1m_usd: String(seed.output_per_1m_usd),
      quota_multiplier: '1',
    });
    setErr(null);
  }

  function openCatalog() {
    setCatalogSearch('');
    setCatalogPool('all');
    setCatalogHideDeprecated(true);
    setCatalogOpen(true);
  }

  function openEdit(modelId: string, entry: ModelRateEntry) {
    setEditing({
      isNew: false,
      originalId: modelId,
      modelId,
      pool_id: entry.pool_id,
      poolTouched: true,
      price_source: normalizeModelPriceSource(entry.price_source),
      input_per_1m_usd: String(entry.input_per_1m_usd),
      cache_read_per_1m_usd: String(entry.cache_read_per_1m_usd),
      cache_creation_per_1m_usd: String(entry.cache_creation_per_1m_usd),
      output_per_1m_usd: String(entry.output_per_1m_usd),
      quota_multiplier: String(entry.quota_multiplier),
    });
    setErr(null);
  }

  function openAddAlias(presetAlias = '') {
    const defaultTarget = aliasTargetOptions[0]?.value ?? '';
    setAddingAlias({
      alias: presetAlias,
      target: defaultTarget,
    });
    setAliasErr(null);
  }

  const editingMatchedUpstream = editing
    ? lookupUpstreamPrice(editing.modelId, upstreamPrices)
    : null;
  const isUpstreamMode = editing?.price_source === 'upstream';
  const displayedInputUsd =
    isUpstreamMode && editingMatchedUpstream
      ? String(editingMatchedUpstream.input_per_1m_usd)
      : (editing?.input_per_1m_usd ?? '');
  const displayedOutputUsd =
    isUpstreamMode && editingMatchedUpstream
      ? String(editingMatchedUpstream.output_per_1m_usd)
      : (editing?.output_per_1m_usd ?? '');
  const displayedCacheReadUsd =
    isUpstreamMode && editingMatchedUpstream
      ? String(editingMatchedUpstream.cache_read_per_1m_usd)
      : (editing?.cache_read_per_1m_usd ?? '');
  const displayedCacheWriteUsd =
    isUpstreamMode && editingMatchedUpstream
      ? String(editingMatchedUpstream.cache_creation_per_1m_usd)
      : (editing?.cache_creation_per_1m_usd ?? '');

  function handleModelIdChange(nextModelId: string) {
    if (!editing) return;
    const matched = lookupUpstreamPrice(nextModelId, upstreamPrices);
    const shouldAutoSyncPool =
      editing.isNew && !editing.poolTouched && editing.price_source === 'upstream' && matched;
    setEditing({
      ...editing,
      modelId: nextModelId,
      pool_id: shouldAutoSyncPool ? matched.pool_id : editing.pool_id,
    });
  }

  function handlePriceSourceChange(nextSource: ModelPriceSource) {
    if (!editing || nextSource === editing.price_source) return;
    const matched = lookupUpstreamPrice(editing.modelId, upstreamPrices);
    if (nextSource === 'custom') {
      setEditing({
        ...editing,
        price_source: 'custom',
        input_per_1m_usd: matched ? String(matched.input_per_1m_usd) : editing.input_per_1m_usd,
        cache_read_per_1m_usd: matched
          ? String(matched.cache_read_per_1m_usd)
          : editing.cache_read_per_1m_usd,
        cache_creation_per_1m_usd: matched
          ? String(matched.cache_creation_per_1m_usd)
          : editing.cache_creation_per_1m_usd,
        output_per_1m_usd: matched ? String(matched.output_per_1m_usd) : editing.output_per_1m_usd,
      });
      return;
    }
    setEditing({
      ...editing,
      price_source: 'upstream',
      pool_id: editing.isNew && !editing.poolTouched && matched ? matched.pool_id : editing.pool_id,
    });
  }

  async function saveModel(e: FormEvent) {
    e.preventDefault();
    if (!editing || !rates) return;
    const id = editing.modelId.trim().toLowerCase();
    if (!id) {
      setErr(t('rates.errModelId'));
      return;
    }
    if ((editing.isNew || editing.originalId !== id) && Object.hasOwn(rates.models, id)) {
      setErr(t('rates.errDuplicate', { id }));
      return;
    }

    const useMatched = editing.price_source === 'upstream' ? editingMatchedUpstream : null;
    const entry: ModelRateEntry = {
      pool_id: editing.pool_id,
      input_per_1m_usd: useMatched ? useMatched.input_per_1m_usd : Number(editing.input_per_1m_usd),
      cache_read_per_1m_usd: useMatched
        ? useMatched.cache_read_per_1m_usd
        : Number(editing.cache_read_per_1m_usd),
      cache_creation_per_1m_usd: useMatched
        ? useMatched.cache_creation_per_1m_usd
        : Number(editing.cache_creation_per_1m_usd),
      output_per_1m_usd: useMatched
        ? useMatched.output_per_1m_usd
        : Number(editing.output_per_1m_usd),
      quota_multiplier: Number(editing.quota_multiplier),
      price_source: editing.price_source,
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
      setErr(t('rates.errRange'));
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
      await persistRates(nextRates);
      notify(t('rates.savedToast', { id }));
      setEditing(null);
    } catch (error) {
      setErr(error instanceof ApiError ? error.message : t('rates.errSaveFailed'));
    } finally {
      setBusy(false);
    }
  }

  function requestDeleteModel(modelId: string) {
    if (!rates) return;
    if (Object.keys(rates.models).length <= 1) {
      notify(t('rates.keepOneToast'));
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
      await persistRates(nextRates);
      notify(t('rates.deletedToast', { id: modelId }));
      setDeletingModel(null);
    } catch (e) {
      notify(e instanceof ApiError ? e.message : t('rates.deleteFailed'));
    } finally {
      setDeleteBusy(false);
    }
  }

  async function saveAlias(e: FormEvent) {
    e.preventDefault();
    if (!addingAlias || !rates) return;
    const alias = addingAlias.alias.trim().toLowerCase();
    const target = addingAlias.target.trim().toLowerCase();
    if (!alias) {
      setAliasErr(t('rates.errAliasEmpty'));
      return;
    }
    if (Object.hasOwn(rates.models, alias)) {
      setAliasErr(t('rates.errAliasIsModel', { alias }));
      return;
    }
    if (Object.hasOwn(rates.aliases, alias)) {
      setAliasErr(t('rates.errAliasDuplicate', { alias }));
      return;
    }
    if (!target) {
      setAliasErr(t('rates.errAliasTarget'));
      return;
    }

    const nextModels = { ...rates.models };
    if (!Object.hasOwn(nextModels, target)) {
      const upstream =
        upstreamPrices && Object.hasOwn(upstreamPrices, target)
          ? upstreamPrices[target]
          : lookupUpstreamPrice(target, upstreamPrices);
      if (!upstream) {
        setAliasErr(t('rates.errAliasTarget'));
        return;
      }
      nextModels[target] = {
        pool_id: upstream.pool_id,
        input_per_1m_usd: upstream.input_per_1m_usd,
        cache_read_per_1m_usd: upstream.cache_read_per_1m_usd,
        cache_creation_per_1m_usd: upstream.cache_creation_per_1m_usd,
        output_per_1m_usd: upstream.output_per_1m_usd,
        quota_multiplier: 1.0,
        price_source: 'upstream',
      };
    }

    const nextAliases = { ...rates.aliases, [alias]: target };
    setAliasBusy(true);
    setAliasErr(null);
    try {
      await persistRates({ ...rates, models: nextModels, aliases: nextAliases });
      notify(t('rates.aliasSavedToast', { alias, target }));
      setAddingAlias(null);
    } catch (error) {
      setAliasErr(error instanceof ApiError ? error.message : t('rates.errSaveFailed'));
    } finally {
      setAliasBusy(false);
    }
  }

  async function handleDeleteAlias(alias: string) {
    if (!rates || deletingAliasKey) return;
    const nextAliases = { ...rates.aliases };
    delete nextAliases[alias];
    setDeletingAliasKey(alias);
    try {
      await persistRates({ ...rates, aliases: nextAliases });
      notify(t('rates.aliasDeletedToast', { alias }));
    } catch (error) {
      notify(error instanceof ApiError ? error.message : t('rates.aliasDeleteFailed'));
    } finally {
      setDeletingAliasKey(null);
    }
  }

  const providerMetaMap = new Map<UpstreamProviderId, UpstreamProviderSyncMeta>();
  for (const p of upstreamSync?.providers ?? []) {
    providerMetaMap.set(p.provider, p);
  }

  const selectedAliasTargetNeedsAutoAdd = Boolean(
    addingAlias?.target &&
    !Object.hasOwn(rates.models, addingAlias.target) &&
    upstreamPrices &&
    Object.hasOwn(upstreamPrices, addingAlias.target),
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-4 rounded-2xl bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">
              {t('rates.title')}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('rates.desc')}</p>
          </div>
          {!readOnly ? (
            <Button type="button" size="sm" onClick={() => openNew()}>
              {t('rates.add')}
            </Button>
          ) : (
            onEditClick && (
              <Button type="button" variant="secondary" size="sm" onClick={onEditClick}>
                <Pencil className="size-3.5" />
                {t('rates.editRates')}
              </Button>
            )
          )}
        </div>

        {/* Upstream Sync Status Bar */}
        {upstreamSync && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-secondary/55 px-3.5 py-2.5 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="font-medium text-foreground">{t('rates.syncSourceLabel')}</span>
              <span className="text-muted-foreground">
                {upstreamSync.synced_at
                  ? t('rates.syncLastAt', {
                      time: `${formatMonthDayTimeInTimeZone(upstreamSync.synced_at, effectiveTimezone)} (${formatRelativeTime(upstreamSync.synced_at, nowMs, locale)})`,
                    })
                  : t('rates.syncNever')}
              </span>
              {hasUpstreamCatalog ? (
                <Button
                  type="button"
                  variant="outline"
                  size="pill-sm"
                  onClick={openCatalog}
                  aria-label={t('rates.catalogOpenAria', { count: upstreamSync.model_count })}
                >
                  <Search className="size-3 text-muted-foreground" aria-hidden="true" />
                  <span className="tnum">
                    {t('rates.syncModelCount', { count: upstreamSync.model_count })}
                  </span>
                </Button>
              ) : (
                <span className="tnum text-muted-foreground">
                  {t('rates.syncModelCount', { count: upstreamSync.model_count })}
                </span>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                {PROVIDER_ORDER.map((providerId) => {
                  const meta = providerMetaMap.get(providerId);
                  if (!meta) return null;
                  const providerName =
                    providerId === 'google'
                      ? t('rates.syncProviderGoogle')
                      : t('rates.syncProviderAnthropic');
                  const statusLabel =
                    meta.status === 'error'
                      ? t('rates.syncProviderError')
                      : meta.status === 'not_modified'
                        ? t('rates.syncProviderUpToDate')
                        : t('rates.syncProviderOk');
                  const dotClass = meta.status === 'error' ? 'bg-destructive' : 'bg-success';
                  const pill = (
                    <span
                      key={providerId}
                      className="inline-flex items-center gap-1.5 rounded-full bg-background/80 px-2 py-0.5 text-xs text-foreground dark:bg-background/45"
                    >
                      <span className={cn('size-1.5 rounded-full', dotClass)} aria-hidden="true" />
                      <span>
                        {providerName} · {statusLabel}
                      </span>
                    </span>
                  );
                  if (meta.status === 'error' && meta.error) {
                    return (
                      <Tooltip key={providerId}>
                        <TooltipTrigger render={<span className="inline-flex" />}>
                          {pill}
                        </TooltipTrigger>
                        <TooltipContent>{meta.error}</TooltipContent>
                      </Tooltip>
                    );
                  }
                  return pill;
                })}
              </div>
            </div>

            {!readOnly && onSyncUpstream && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={syncBusy}
                onClick={() => void handleSyncUpstream()}
                className="shrink-0"
              >
                <RefreshCw
                  className={cn('size-3.5', syncBusy && 'animate-spin')}
                  aria-hidden="true"
                />
                {syncBusy ? t('rates.syncing') : t('rates.syncNow')}
              </Button>
            )}
          </div>
        )}

        {/* Unpriced Models Radar Banner */}
        {unpricedModels.length > 0 && (
          <div
            role="status"
            className="flex flex-col gap-2.5 rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-3 text-xs"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-foreground">
                  {t('rates.unpricedTitle', { count: totalUnpricedSteps })}
                </div>
                <p className="mt-0.5 text-muted-foreground">{t('rates.unpricedDesc')}</p>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              {unpricedModels.map((item) => (
                <div
                  key={item.model}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/75 px-3 py-2 dark:bg-background/40"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <ModelBrandIcon modelId={item.model} className="size-3.5" />
                    <span className="mono font-medium text-foreground">{item.model}</span>
                    <Badge variant="warning" size="xs" tnum>
                      × {item.count}
                    </Badge>
                    <Badge variant="muted" size="xs">
                      {item.pool_id === 'gemini' ? 'Gemini' : '3P'}
                    </Badge>
                  </div>
                  {!readOnly && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {onSyncUpstream && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={syncBusy}
                          onClick={() => void handleSyncUpstream()}
                        >
                          <RefreshCw
                            className={cn('size-3', syncBusy && 'animate-spin')}
                            aria-hidden="true"
                          />
                          {syncBusy ? t('rates.syncing') : t('rates.syncNow')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        onClick={() => openNew({ modelId: item.model, pool_id: item.pool_id })}
                      >
                        {t('rates.unpricedAddRate')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => openAddAlias(item.model)}
                      >
                        {t('rates.unpricedAddAlias')}
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        <div
          tabIndex={0}
          role="region"
          aria-label={t('rates.tableAria')}
          className="overflow-x-auto rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <table className="w-full min-w-185 border-collapse text-left text-sm">
            <thead>
              <tr className="text-xs font-medium text-muted-foreground">
                <th className="px-3 py-2 font-medium">{t('rates.colModel')}</th>
                <th className="px-3 py-2 font-medium">{t('rates.colPool')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('rates.colInput')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('rates.colCacheRead')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('rates.colCacheWrite')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('rates.colOutput')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('rates.colMultiplier')}</th>
                {!readOnly && (
                  <th className="px-3 py-2 text-right font-medium">{t('rates.colActions')}</th>
                )}
              </tr>
            </thead>
            <tbody>
              {displayRows.map((row) => {
                const { id, entry, sourceBadge: sourceKind, isAutoObserved, isDeprecated } = row;
                const sourceBadge =
                  sourceKind === 'custom'
                    ? { variant: 'secondary' as const, label: t('rates.sourceCustom') }
                    : sourceKind === 'upstream'
                      ? { variant: 'info' as const, label: t('rates.sourceUpstream') }
                      : { variant: 'muted' as const, label: t('rates.sourceBuiltin') };
                return (
                  <tr key={id} className="transition-colors hover:bg-secondary/65">
                    <td className="px-3 py-2.5 font-medium text-foreground first:rounded-l-xl">
                      <div className="flex flex-wrap items-center gap-2">
                        <ModelBrandIcon modelId={id} className="size-4" />
                        <span className="mono text-sm">{id}</span>
                        <Badge variant={sourceBadge.variant} size="xs">
                          {sourceBadge.label}
                        </Badge>
                        {isAutoObserved && (
                          <Badge variant="muted" size="xs">
                            {t('rates.observedBadge')}
                          </Badge>
                        )}
                        {isDeprecated && (
                          <Badge variant="warning" size="xs" title={t('rates.deprecatedTooltip')}>
                            {t('rates.deprecatedBadge')}
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge variant="muted">{entry.pool_id === 'gemini' ? 'Gemini' : '3P'}</Badge>
                    </td>
                    <td className="tnum px-3 py-2.5 text-right text-muted-foreground">
                      {formatRateUsd(entry.input_per_1m_usd)}
                    </td>
                    <td className="tnum px-3 py-2.5 text-right text-muted-foreground">
                      {formatRateUsd(entry.cache_read_per_1m_usd)}
                    </td>
                    <td className="tnum px-3 py-2.5 text-right text-muted-foreground">
                      {formatRateUsd(entry.cache_creation_per_1m_usd)}
                    </td>
                    <td className="tnum px-3 py-2.5 text-right text-muted-foreground">
                      {formatRateUsd(entry.output_per_1m_usd)}
                    </td>
                    <td
                      className={
                        readOnly
                          ? 'tnum px-3 py-2.5 text-right last:rounded-r-xl'
                          : 'tnum px-3 py-2.5 text-right'
                      }
                    >
                      <MultiplierBadge multiplier={entry.quota_multiplier} />
                    </td>
                    {!readOnly && (
                      <td className="px-3 py-2.5 text-right last:rounded-r-xl">
                        <div className="inline-flex items-center justify-end gap-1">
                          <ActionIconButton
                            label={t('rates.editAria')}
                            onClick={() =>
                              isAutoObserved
                                ? openConfigureUpstream(id, entry)
                                : openEdit(id, entry)
                            }
                          >
                            <Pencil className="size-3.5" />
                          </ActionIconButton>
                          {!isAutoObserved && (
                            <ActionIconButton
                              label={t('rates.deleteAria')}
                              destructive
                              onClick={() => requestDeleteModel(id)}
                            >
                              <Trash2 className="size-3.5" />
                            </ActionIconButton>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Compact Model Aliases Card */}
      <div className="flex flex-col gap-3.5 rounded-2xl bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold tracking-tight text-foreground">
              {t('rates.aliasesTitle')}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('rates.aliasesDesc')}</p>
          </div>
          {!readOnly && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={aliasTargetOptions.length === 0}
              onClick={() => openAddAlias()}
            >
              {t('rates.aliasesAdd')}
            </Button>
          )}
        </div>

        {aliasEntries.length === 0 ? (
          <p className="rounded-xl bg-secondary/45 px-3.5 py-2.5 text-xs text-muted-foreground">
            {t('rates.aliasesEmpty')}
          </p>
        ) : (
          <ul
            aria-label={t('rates.aliasesTableAria')}
            className="grid grid-cols-1 gap-1.5 sm:grid-cols-2"
          >
            {aliasEntries.map(([alias, target]) => (
              <li
                key={alias}
                className="flex items-center justify-between gap-2 rounded-xl bg-secondary/45 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <ModelBrandIcon modelId={target} className="size-3.5 shrink-0" />
                  <span className="mono truncate font-medium text-foreground">{alias}</span>
                  <ArrowRight
                    className="size-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="mono truncate text-muted-foreground">{target}</span>
                </div>
                {!readOnly && (
                  <ActionIconButton
                    label={t('rates.aliasDeleteAria', { alias })}
                    size="icon-xs"
                    destructive
                    disabled={deletingAliasKey === alias}
                    onClick={() => void handleDeleteAlias(alias)}
                  >
                    <Trash2 className="size-3" />
                  </ActionIconButton>
                )}
              </li>
            ))}
          </ul>
        )}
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
                {editing?.isNew
                  ? t('rates.newTitle')
                  : t('rates.editTitle', { id: editing?.originalId ?? '' })}
              </DialogTitle>
            </DialogHeader>
            {editing && (
              <DialogForm onSubmit={saveModel}>
                <DialogBody className="flex flex-col gap-4">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={modelIdFieldId}
                        className="w-fit text-xs font-medium text-muted-foreground"
                      >
                        {t('rates.modelIdLabel')}
                      </label>
                      <Input
                        id={modelIdFieldId}
                        type="text"
                        value={editing.modelId}
                        onChange={(e) => handleModelIdChange(e.target.value)}
                        placeholder={t('rates.modelIdPlaceholder')}
                        autoFocus
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <span
                        id={poolLabelId}
                        className="w-fit text-xs font-medium text-muted-foreground"
                      >
                        {t('rates.poolLabel')}
                      </span>
                      <SimpleSelect
                        value={editing.pool_id}
                        options={[
                          { value: 'gemini', label: 'Gemini' },
                          { value: '3p', label: 'Claude / GPT (3P)' },
                        ]}
                        onValueChange={(val) =>
                          setEditing({
                            ...editing,
                            pool_id: val as PoolId,
                            poolTouched: true,
                          })
                        }
                        ariaLabel={t('rates.poolAria')}
                        ariaLabelledBy={poolLabelId}
                      />
                    </div>
                  </div>

                  {/* Price Source Segmented Control */}
                  <div className="flex flex-col gap-1.5">
                    <span
                      id={priceSourceLabelId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('rates.priceSourceLabel')}
                    </span>
                    <Tabs
                      value={editing.price_source}
                      onValueChange={(next) => {
                        if (next === 'upstream' || next === 'custom') {
                          handlePriceSourceChange(next);
                        }
                      }}
                    >
                      <TabsList
                        aria-label={t('rates.priceSourceAria')}
                        aria-labelledby={priceSourceLabelId}
                        className="w-full"
                      >
                        <TabsTrigger value="upstream" className="flex-1">
                          {t('rates.priceSourceUpstream')}
                        </TabsTrigger>
                        <TabsTrigger value="custom" className="flex-1">
                          {t('rates.priceSourceCustom')}
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                    {editing.price_source === 'upstream' && (
                      <p className="rounded-xl bg-muted/60 px-3.5 py-2 text-xs leading-relaxed text-muted-foreground">
                        {editingMatchedUpstream
                          ? t('rates.upstreamMatchedHint')
                          : t('rates.upstreamUnmatchedHint')}
                      </p>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={inputPriceId}
                        className="w-fit text-xs font-medium text-muted-foreground"
                      >
                        {t('rates.inputLabel')}
                      </label>
                      <NumberInput
                        id={inputPriceId}
                        value={displayedInputUsd}
                        disabled={isUpstreamMode}
                        onChange={(val) =>
                          setEditing({
                            ...editing,
                            input_per_1m_usd: val,
                          })
                        }
                        min={0}
                        step="any"
                        prefix="$"
                        ariaLabel={t('rates.inputAria')}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={outputPriceId}
                        className="w-fit text-xs font-medium text-muted-foreground"
                      >
                        {t('rates.outputLabel')}
                      </label>
                      <NumberInput
                        id={outputPriceId}
                        value={displayedOutputUsd}
                        disabled={isUpstreamMode}
                        onChange={(val) =>
                          setEditing({
                            ...editing,
                            output_per_1m_usd: val,
                          })
                        }
                        min={0}
                        step="any"
                        prefix="$"
                        ariaLabel={t('rates.outputAria')}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={cacheReadId}
                        className="w-fit text-xs font-medium text-muted-foreground"
                      >
                        {t('rates.cacheReadLabel')}
                      </label>
                      <NumberInput
                        id={cacheReadId}
                        value={displayedCacheReadUsd}
                        disabled={isUpstreamMode}
                        onChange={(val) =>
                          setEditing({
                            ...editing,
                            cache_read_per_1m_usd: val,
                          })
                        }
                        min={0}
                        step="any"
                        prefix="$"
                        ariaLabel={t('rates.cacheReadAria')}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={cacheWriteId}
                        className="w-fit text-xs font-medium text-muted-foreground"
                      >
                        {t('rates.cacheWriteLabel')}
                      </label>
                      <NumberInput
                        id={cacheWriteId}
                        value={displayedCacheWriteUsd}
                        disabled={isUpstreamMode}
                        onChange={(val) =>
                          setEditing({
                            ...editing,
                            cache_creation_per_1m_usd: val,
                          })
                        }
                        min={0}
                        step="any"
                        prefix="$"
                        ariaLabel={t('rates.cacheWriteAria')}
                      />
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={multiplierId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('rates.multiplierLabel')}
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
                      ariaLabel={t('rates.multiplierAria')}
                    />
                  </div>

                  {err && <ErrorMessage>{err}</ErrorMessage>}
                </DialogBody>
                <DialogFooter>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => setEditing(null)}
                  >
                    {t('rates.cancel')}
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
                            const origSource = normalizeModelPriceSource(orig.price_source);
                            const hasDiff =
                              editing.modelId.trim().toLowerCase() !== editing.originalId ||
                              editing.pool_id !== orig.pool_id ||
                              editing.price_source !== origSource ||
                              isNumericDraftChanged(displayedInputUsd, orig.input_per_1m_usd) ||
                              isNumericDraftChanged(
                                displayedCacheReadUsd,
                                orig.cache_read_per_1m_usd,
                              ) ||
                              isNumericDraftChanged(
                                displayedCacheWriteUsd,
                                orig.cache_creation_per_1m_usd,
                              ) ||
                              isNumericDraftChanged(displayedOutputUsd, orig.output_per_1m_usd) ||
                              isNumericDraftChanged(
                                editing.quota_multiplier,
                                orig.quota_multiplier,
                              );
                            return !hasDiff;
                          })())
                    }
                  >
                    {busy ? t('rates.saving') : t('rates.save')}
                  </Button>
                </DialogFooter>
              </DialogForm>
            )}
          </DialogContent>
        </Dialog>
      )}

      {/* Add Alias Dialog */}
      {!readOnly && (
        <Dialog
          open={Boolean(addingAlias)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !aliasBusy) setAddingAlias(null);
          }}
        >
          <DialogContent className="sm:max-w-115">
            <DialogHeader>
              <DialogTitle>{t('rates.aliasDialogTitle')}</DialogTitle>
            </DialogHeader>
            {addingAlias && (
              <DialogForm onSubmit={saveAlias}>
                <DialogBody className="flex flex-col gap-4">
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={aliasInputId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('rates.aliasInputLabel')}
                    </label>
                    <Input
                      id={aliasInputId}
                      type="text"
                      value={addingAlias.alias}
                      onChange={(e) => {
                        setAddingAlias({ ...addingAlias, alias: e.target.value });
                        if (aliasErr) setAliasErr(null);
                      }}
                      placeholder={t('rates.aliasInputPlaceholder')}
                      autoFocus
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <span
                      id={aliasTargetLabelId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('rates.aliasTargetLabel')}
                    </span>
                    <SimpleSelect
                      value={addingAlias.target}
                      options={aliasTargetOptions}
                      onValueChange={(val) => {
                        setAddingAlias({ ...addingAlias, target: val });
                        if (aliasErr) setAliasErr(null);
                      }}
                      ariaLabel={t('rates.aliasTargetAria')}
                      ariaLabelledBy={aliasTargetLabelId}
                      placeholder={t('rates.aliasTargetPlaceholder')}
                    />
                  </div>
                  {selectedAliasTargetNeedsAutoAdd && (
                    <p className="rounded-xl bg-muted/60 px-3.5 py-2 text-xs leading-relaxed text-muted-foreground">
                      {t('rates.aliasAutoAddHint')}
                    </p>
                  )}
                  {aliasErr && <ErrorMessage>{aliasErr}</ErrorMessage>}
                </DialogBody>
                <DialogFooter>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={aliasBusy}
                    onClick={() => setAddingAlias(null)}
                  >
                    {t('rates.cancel')}
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={
                      aliasBusy ||
                      addingAlias.alias.trim().length === 0 ||
                      addingAlias.target.trim().length === 0
                    }
                  >
                    {aliasBusy ? t('rates.saving') : t('rates.save')}
                  </Button>
                </DialogFooter>
              </DialogForm>
            )}
          </DialogContent>
        </Dialog>
      )}

      {!readOnly && (
        <ConfirmDialog
          open={Boolean(deletingModel)}
          title={t('rates.deleteConfirmTitle', { id: deletingModel?.modelId ?? '' })}
          description={
            deletingModel
              ? `${t('rates.deleteConfirmDesc')}${
                  deletingModel.referencingAliases.length > 0
                    ? t('rates.deleteConfirmDescAliases', {
                        count: deletingModel.referencingAliases.length,
                        aliases: deletingModel.referencingAliases.join(t('rates.aliasSeparator')),
                      })
                    : ''
                }`
              : ''
          }
          confirmLabel={t('rates.deleteConfirmBtn')}
          danger
          busy={deleteBusy}
          onConfirm={confirmDeleteModel}
          onCancel={() => setDeletingModel(null)}
        />
      )}

      {/* Upstream Catalog Explorer Dialog */}
      <Dialog open={catalogOpen} onOpenChange={setCatalogOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('rates.catalogTitle')}</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3.5">
            <div className="flex flex-col gap-2.5">
              <div className="flex h-9 w-full items-center gap-2 rounded-3xl border border-transparent bg-input/50 px-3 transition-[color,box-shadow,background-color] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30">
                <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <Input
                  variant="bare"
                  type="search"
                  value={catalogSearch}
                  onChange={(e) => setCatalogSearch(e.target.value)}
                  placeholder={t('rates.catalogSearchPlaceholder')}
                  aria-label={t('rates.catalogSearchAria')}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-3">
                  <Tabs
                    value={catalogPool}
                    onValueChange={(next) => {
                      if (next === 'all' || next === 'gemini' || next === '3p') {
                        setCatalogPool(next);
                      }
                    }}
                  >
                    <TabsList
                      size="sm"
                      tone={catalogPool === 'all' ? 'default' : catalogPool}
                      aria-label={t('rates.catalogPoolAria')}
                    >
                      <TabsTrigger value="all" size="sm">
                        {t('rates.catalogPoolAll')}
                      </TabsTrigger>
                      <TabsTrigger value="gemini" size="sm" tone="gemini">
                        Gemini
                      </TabsTrigger>
                      <TabsTrigger value="3p" size="sm" tone="3p">
                        3P
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>

                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground select-none">
                    <Checkbox
                      size="sm"
                      checked={catalogHideDeprecated}
                      onCheckedChange={(checked) => setCatalogHideDeprecated(Boolean(checked))}
                    />
                    <span>{t('rates.catalogHideDeprecated')}</span>
                  </label>
                </div>

                <span className="tnum text-xs text-muted-foreground">
                  {t('rates.catalogCountSummary', {
                    shown: filteredCatalogEntries.length,
                    total: allCatalogEntries.length,
                  })}
                </span>
              </div>
            </div>

            {filteredCatalogEntries.length === 0 ? (
              <div className="rounded-xl bg-secondary/45 px-4 py-8 text-center text-xs text-muted-foreground">
                {t('rates.catalogEmpty')}
              </div>
            ) : (
              <div className="flex max-h-[55vh] flex-col gap-1.5 overflow-y-auto overscroll-contain pr-0.5">
                {filteredCatalogEntries.map(([modelId, price]) => {
                  const isConfigured = Object.hasOwn(rates.models, modelId);
                  return (
                    <div
                      key={modelId}
                      className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-secondary/45 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ModelBrandIcon modelId={modelId} className="size-3.5 shrink-0" />
                          <span className="mono truncate text-xs font-medium text-foreground">
                            {modelId}
                          </span>
                          <Badge variant="muted" size="xs">
                            {price.pool_id === 'gemini' ? 'Gemini' : '3P'}
                          </Badge>
                          {price.deprecated && (
                            <Badge variant="warning" size="xs" title={t('rates.deprecatedTooltip')}>
                              {t('rates.deprecatedBadge')}
                            </Badge>
                          )}
                        </div>
                        <div className="tnum mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                          <span>
                            {t('rates.catalogPriceIn', {
                              price: formatRateUsd(price.input_per_1m_usd),
                            })}
                          </span>
                          <span>
                            {t('rates.catalogPriceCr', {
                              price: formatRateUsd(price.cache_read_per_1m_usd),
                            })}
                          </span>
                          <span>
                            {t('rates.catalogPriceCw', {
                              price: formatRateUsd(price.cache_creation_per_1m_usd),
                            })}
                          </span>
                          <span>
                            {t('rates.catalogPriceOut', {
                              price: formatRateUsd(price.output_per_1m_usd),
                            })}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {isConfigured ? (
                          <>
                            <Badge variant="success" size="xs">
                              {t('rates.catalogConfigured')}
                            </Badge>
                            {!readOnly && (
                              <ActionIconButton
                                label={t('rates.editAria')}
                                size="icon-xs"
                                onClick={() => {
                                  setCatalogOpen(false);
                                  openEdit(modelId, rates.models[modelId]!);
                                }}
                              >
                                <Pencil className="size-3" />
                              </ActionIconButton>
                            )}
                          </>
                        ) : (
                          !readOnly && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              onClick={() => {
                                setCatalogOpen(false);
                                openConfigureUpstream(modelId, price);
                              }}
                            >
                              {t('rates.catalogConfigureAction')}
                            </Button>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </DialogBody>
          <DialogFooter showCloseButton />
        </DialogContent>
      </Dialog>
    </div>
  );
}
